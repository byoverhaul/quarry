import type { Environment } from "../connections/connection-store";
import type { DriverName, ExplainResult } from "../protocol/generated";

export type ExplainToWebview =
  | {
      type: "loading";
      profileLabel: string;
      driver: DriverName;
      environment: Environment;
      analyze: boolean;
      statementPreview: string;
    }
  | {
      type: "plan";
      profileLabel: string;
      environment: Environment;
      plan: ExplainResult;
    }
  | {
      type: "error";
      profileLabel: string;
      driver: DriverName;
      environment: Environment;
      analyze: boolean;
      message: string;
      code?: string | undefined;
    };

export type ExplainFromWebview =
  | { type: "ready" }
  | { type: "rerun"; analyze: boolean }
  | { type: "cancel" }
  | { type: "copyText"; label: string; text: string }
  | { type: "openSql"; sql: string };

const MAX_TEXT_BYTES = 16 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates messages arriving from the EXPLAIN Plan Viewer webview. */
export function parseExplainFromWebview(value: unknown): ExplainFromWebview | undefined {
  if (!isRecord(value) || typeof value["type"] !== "string") {
    return undefined;
  }
  switch (value["type"]) {
    case "ready":
      return { type: "ready" };
    case "cancel":
      return { type: "cancel" };
    case "rerun":
      return typeof value["analyze"] === "boolean"
        ? { type: "rerun", analyze: value["analyze"] }
        : undefined;
    case "copyText": {
      const label = value["label"];
      const text = value["text"];
      if (
        typeof label === "string" &&
        label.length > 0 &&
        label.length <= 128 &&
        typeof text === "string" &&
        text.length <= MAX_TEXT_BYTES
      ) {
        return { type: "copyText", label, text };
      }
      return undefined;
    }
    case "openSql": {
      const sql = value["sql"];
      if (typeof sql === "string" && sql.length > 0 && sql.length <= MAX_TEXT_BYTES) {
        return { type: "openSql", sql };
      }
      return undefined;
    }
    default:
      return undefined;
  }
}
