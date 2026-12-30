import * as vscode from "vscode";
import type { Environment, Profile } from "../connections/connection-store";
import type { Sessions } from "../connections/sessions";
import type { CoreClient } from "../core/core-client";
import { toCoreError } from "../core/core-error";
import { type ExplainParams, type ExplainResult, Methods } from "../protocol/generated";
import { attachSurfaceWebview } from "../results/webview-panel";
import { type ConfirmWarning, confirmWarning } from "../shared/confirm-warning";
import {
  type ExplainFromWebview,
  type ExplainToWebview,
  parseExplainFromWebview,
} from "../shared/explain-messages";
import { panelIconPath } from "../shared/panel-icons";
import { statementPreview } from "./execute-params";
import type { QueryRunner } from "./query-runner";

export const EXPLAIN_LENS_COMMAND = "dbclient.explainCodeLens";

interface LastRequest {
  profile: Profile;
  sql: string;
  cursorOffset?: number | undefined;
}

/**
 * Owns the editor-area EXPLAIN Plan Viewer panel.
 *
 * Uses `retainContextWhenHidden: false`, validates all webview messages at the
 * boundary, and cancels any running `db/explain` request via LSP
 * `$/cancelRequest` whenever superseded or when the tab closes.
 */
export class ExplainPanelManager implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  private latestMessage: ExplainToWebview | undefined;
  private lastRequest: LastRequest | undefined;
  private inFlight: vscode.CancellationTokenSource | undefined;
  private requestSeq = 0;
  private readonly subscriptions: vscode.Disposable;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly core: CoreClient,
    private readonly sessions: Sessions,
    private readonly runner: QueryRunner,
    private readonly confirm: ConfirmWarning = confirmWarning,
  ) {
    this.subscriptions = core.onDidLoseState(() => {
      this.cancelInFlight();
    });
  }

  dispose(): void {
    this.cancelInFlight();
    this.panel?.dispose();
    this.panel = undefined;
    this.subscriptions.dispose();
  }

  async explainEditor(analyze: boolean, editor = vscode.window.activeTextEditor): Promise<void> {
    if (!editor) {
      void vscode.window.showInformationMessage("Open a SQL editor to explain a statement.");
      return;
    }
    const selection = editor.selection;
    const text = editor.document.getText();
    const sql = selection.isEmpty ? text : editor.document.getText(selection);
    const cursorOffset = selection.isEmpty ? editor.document.offsetAt(selection.active) : undefined;
    await this.explainDocument(editor.document, sql, cursorOffset, analyze);
  }

  async explainAtOffset(
    editor: vscode.TextEditor,
    offset: number,
    analyze: boolean,
  ): Promise<void> {
    await this.explainDocument(editor.document, editor.document.getText(), offset, analyze);
  }

  private async explainDocument(
    document: vscode.TextDocument,
    sql: string,
    cursorOffset: number | undefined,
    analyze: boolean,
  ): Promise<void> {
    let profile = this.sessions.boundProfile(document.uri);
    if (!profile) {
      profile = await this.runner.selectConnection(document);
      if (!profile) {
        return;
      }
    }
    await this.runExplain({ profile, sql, cursorOffset }, analyze);
  }

  private async runExplain(request: LastRequest, analyze: boolean): Promise<void> {
    this.cancelInFlight();
    const seq = ++this.requestSeq;
    this.lastRequest = request;
    const environment: Environment = request.profile.environment ?? "dev";

    const panel = this.ensurePanel(
      analyze ? `Explain Analyze: ${request.profile.label}` : `Explain: ${request.profile.label}`,
    );
    panel.reveal(vscode.ViewColumn.Beside, true);

    this.post({
      type: "loading",
      profileLabel: request.profile.label,
      driver: request.profile.driver,
      environment,
      analyze,
      statementPreview: statementPreview(request.sql),
    });

    const cts = new vscode.CancellationTokenSource();
    this.inFlight = cts;

    try {
      const sessionId = await this.sessions.session(request.profile);
      if (cts.token.isCancellationRequested || seq !== this.requestSeq) {
        return;
      }
      const policy = vscode.workspace
        .getConfiguration("dbclient")
        .get<string>("confirmDestructive", "productionOnly");
      const confirmDestructive =
        analyze &&
        (policy === "always" || (policy === "productionOnly" && environment === "production"));

      const baseParams: ExplainParams = {
        sessionId,
        sql: request.sql,
        analyze,
        ...(request.cursorOffset !== undefined ? { cursorOffset: request.cursorOffset } : {}),
        ...(confirmDestructive ? { confirmDestructive: true } : {}),
      };

      const plan = await this.executeExplainWithConfirmation(
        request.profile,
        baseParams,
        cts.token,
      );
      if (!plan || cts.token.isCancellationRequested || seq !== this.requestSeq) {
        return;
      }
      this.post({
        type: "plan",
        profileLabel: request.profile.label,
        environment,
        plan,
      });
    } catch (err) {
      if (seq !== this.requestSeq) {
        return;
      }
      const coreError = toCoreError(err);
      this.post({
        type: "error",
        profileLabel: request.profile.label,
        driver: request.profile.driver,
        environment,
        analyze,
        message: coreError.message,
        code: coreError.code,
      });
    } finally {
      if (this.inFlight === cts) {
        this.inFlight = undefined;
      }
      cts.dispose();
    }
  }

  private async executeExplainWithConfirmation(
    profile: Profile,
    params: ExplainParams,
    token: vscode.CancellationToken,
  ): Promise<ExplainResult | undefined> {
    try {
      return await this.core.request<ExplainResult>(Methods.explain, params, token);
    } catch (err) {
      const coreError = toCoreError(err);
      if (coreError.code !== "CONFIRMATION_REQUIRED") {
        throw err;
      }
      const approved = await this.confirm(
        `Run EXPLAIN ANALYZE on ${profile.label}?`,
        "Run Explain Analyze",
        "EXPLAIN ANALYZE actually executes this statement and may modify data.",
      );
      if (!approved) {
        return undefined;
      }
      return await this.core.request<ExplainResult>(
        Methods.explain,
        { ...params, confirmed: true },
        token,
      );
    }
  }

  private ensurePanel(title: string): vscode.WebviewPanel {
    if (this.panel) {
      this.panel.title = title;
      return this.panel;
    }
    const panel = vscode.window.createWebviewPanel(
      "quarry.explainPlan",
      title,
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
      },
    );
    panel.iconPath = panelIconPath(this.extensionUri, "explain");
    attachSurfaceWebview(panel.webview, this.extensionUri, "explain", title);
    this.panel = panel;
    this.ready = false;

    panel.onDidDispose(() => {
      if (this.panel === panel) {
        this.panel = undefined;
        this.ready = false;
      }
      this.cancelInFlight();
    });

    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseExplainFromWebview(raw);
      if (!message) {
        return;
      }
      void this.handleMessage(message);
    });

    return panel;
  }

  private async handleMessage(message: ExplainFromWebview): Promise<void> {
    switch (message.type) {
      case "ready": {
        this.ready = true;
        if (this.latestMessage && this.panel) {
          void this.panel.webview.postMessage(this.latestMessage);
        }
        break;
      }
      case "cancel": {
        this.cancelInFlight();
        break;
      }
      case "rerun": {
        if (this.lastRequest) {
          await this.runExplain(this.lastRequest, message.analyze);
        }
        break;
      }
      case "copyText": {
        await vscode.env.clipboard.writeText(message.text);
        void vscode.window.setStatusBarMessage(`Copied ${message.label}`, 2500);
        break;
      }
      case "openSql": {
        const profile = this.lastRequest?.profile;
        const document = await vscode.workspace.openTextDocument({
          language: "sql",
          content: message.sql,
        });
        if (profile) {
          await this.sessions.bind(document.uri, profile.id);
        }
        await vscode.window.showTextDocument(document, { preview: false });
        break;
      }
    }
  }

  private post(message: ExplainToWebview): void {
    this.latestMessage = message;
    if (this.ready && this.panel) {
      void this.panel.webview.postMessage(message);
    }
  }

  private cancelInFlight(): void {
    if (this.inFlight) {
      this.inFlight.cancel();
      this.inFlight = undefined;
    }
  }
}
