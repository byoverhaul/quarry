import * as vscode from "vscode";
import type { Environment, Profile } from "../connections/connection-store";
import type { Sessions } from "../connections/sessions";
import type { CoreClient } from "../core/core-client";
import { toCoreError } from "../core/core-error";
import { Methods, type SchemaGraphParams, type SchemaGraphResult } from "../protocol/generated";
import { attachSurfaceWebview } from "../results/webview-panel";
import {
  type ErDiagramFromWebview,
  type ErDiagramToWebview,
  parseErDiagramFromWebview,
} from "../shared/er-diagram-messages";
import { panelIconPath } from "../shared/panel-icons";

interface DiagramTab {
  readonly key: string;
  readonly profile: Profile;
  readonly scope: string[];
  readonly panel: vscode.WebviewPanel;
  ready: boolean;
  latestMessage?: ErDiagramToWebview | undefined;
  inFlight?: vscode.CancellationTokenSource | undefined;
  requestSeq: number;
}

export interface ErDiagramActions {
  openTableData(profile: Profile, path: string[]): Promise<void>;
  designTable(profile: Profile, path: string[]): Promise<void>;
}

/**
 * Manages read-only ER Diagram webview tabs backed by batched `db/schemaGraph`
 * catalog queries on the session's separate metadata connection.
 */
export class ErDiagramManager implements vscode.Disposable {
  private readonly tabs = new Map<string, DiagramTab>();
  private readonly subscriptions: vscode.Disposable;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly core: CoreClient,
    private readonly sessions: Sessions,
    private readonly actions: ErDiagramActions,
  ) {
    this.subscriptions = core.onDidLoseState(() => {
      for (const tab of this.tabs.values()) {
        this.cancelTab(tab);
      }
    });
  }

  dispose(): void {
    for (const tab of [...this.tabs.values()]) {
      this.cancelTab(tab);
      tab.panel.dispose();
    }
    this.tabs.clear();
    this.subscriptions.dispose();
  }

  async open(profile: Profile, scope: string[] = []): Promise<void> {
    const key = `${profile.id}:${JSON.stringify(scope)}`;
    const existing = this.tabs.get(key);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Active);
      await this.loadTab(existing);
      return;
    }

    const scopeTitle = scope.length > 0 ? scope.join(".") : profile.label;
    const title = `ER: ${scopeTitle}`;
    const panel = vscode.window.createWebviewPanel(
      "quarry.erDiagram",
      title,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
      },
    );
    panel.iconPath = panelIconPath(this.extensionUri, "er-diagram");
    attachSurfaceWebview(panel.webview, this.extensionUri, "er-diagram", title);

    const tab: DiagramTab = {
      key,
      profile,
      scope: [...scope],
      panel,
      ready: false,
      requestSeq: 0,
    };
    this.tabs.set(key, tab);

    panel.onDidDispose(() => {
      this.cancelTab(tab);
      this.tabs.delete(key);
    });

    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseErDiagramFromWebview(raw);
      if (!message) {
        return;
      }
      void this.handleMessage(tab, message);
    });

    await this.loadTab(tab);
  }

  private async loadTab(tab: DiagramTab): Promise<void> {
    this.cancelTab(tab);
    const seq = ++tab.requestSeq;
    const environment: Environment = tab.profile.environment ?? "dev";
    const scopeLabel = tab.scope.length > 0 ? tab.scope.join(".") : tab.profile.label;

    this.post(tab, {
      type: "loading",
      profileLabel: tab.profile.label,
      driver: tab.profile.driver,
      environment,
      scopeLabel,
    });

    const cts = new vscode.CancellationTokenSource();
    tab.inFlight = cts;

    try {
      const sessionId = await this.sessions.session(tab.profile);
      if (cts.token.isCancellationRequested || seq !== tab.requestSeq) {
        return;
      }
      const params: SchemaGraphParams = {
        sessionId,
        scope: tab.scope,
      };
      const graph = await this.core.request<SchemaGraphResult>(
        Methods.schemaGraph,
        params,
        cts.token,
      );
      if (cts.token.isCancellationRequested || seq !== tab.requestSeq) {
        return;
      }
      tab.panel.title = `ER: ${graph.scopeLabel}`;
      this.post(tab, {
        type: "graph",
        profileLabel: tab.profile.label,
        environment,
        graph,
      });
    } catch (err) {
      if (seq !== tab.requestSeq) {
        return;
      }
      const coreError = toCoreError(err);
      this.post(tab, {
        type: "error",
        profileLabel: tab.profile.label,
        driver: tab.profile.driver,
        environment,
        message: coreError.message,
        code: coreError.code,
      });
    } finally {
      if (tab.inFlight === cts) {
        tab.inFlight = undefined;
      }
      cts.dispose();
    }
  }

  private async handleMessage(tab: DiagramTab, message: ErDiagramFromWebview): Promise<void> {
    switch (message.type) {
      case "ready": {
        tab.ready = true;
        if (tab.latestMessage) {
          void tab.panel.webview.postMessage(tab.latestMessage);
        }
        break;
      }
      case "refresh": {
        await this.loadTab(tab);
        break;
      }
      case "cancel": {
        this.cancelTab(tab);
        break;
      }
      case "openTableData": {
        const path = tablePath(tab.profile, message.schema, message.table);
        await this.actions.openTableData(tab.profile, path);
        break;
      }
      case "designTable": {
        const path = tablePath(tab.profile, message.schema, message.table);
        await this.actions.designTable(tab.profile, path);
        break;
      }
      case "copyText": {
        await vscode.env.clipboard.writeText(message.text);
        void vscode.window.setStatusBarMessage(`Copied ${message.label}`, 2500);
        break;
      }
      case "saveSvg": {
        const target = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.file(message.suggestedName),
          filters: { "SVG image": ["svg"] },
          saveLabel: "Export ER Diagram",
        });
        if (!target) {
          return;
        }
        await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(message.svg));
        void vscode.window.setStatusBarMessage(`Exported ER diagram to ${target.fsPath}`, 3000);
        break;
      }
    }
  }

  private post(tab: DiagramTab, message: ErDiagramToWebview): void {
    tab.latestMessage = message;
    if (tab.ready) {
      void tab.panel.webview.postMessage(message);
    }
  }

  private cancelTab(tab: DiagramTab): void {
    if (tab.inFlight) {
      tab.inFlight.cancel();
      tab.inFlight = undefined;
    }
  }
}

function tablePath(profile: Profile, schema: string | undefined, table: string): string[] {
  if (profile.driver === "sqlite") {
    return [table];
  }
  return schema ? [schema, table] : [table];
}
