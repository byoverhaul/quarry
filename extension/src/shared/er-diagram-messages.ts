import type { Environment } from "../connections/connection-store";
import type { DriverName, SchemaGraphResult } from "../protocol/generated";

export type ErDiagramToWebview =
  | {
      type: "loading";
      profileLabel: string;
      driver: DriverName;
      environment: Environment;
      scopeLabel: string;
    }
  | {
      type: "graph";
      profileLabel: string;
      environment: Environment;
      graph: SchemaGraphResult;
    }
  | {
      type: "error";
      profileLabel: string;
      driver: DriverName;
      environment: Environment;
      message: string;
      code?: string | undefined;
    };

export type ErDiagramFromWebview =
  | { type: "ready" }
  | { type: "refresh" }
  | { type: "cancel" }
  | { type: "openTableData"; schema?: string | undefined; table: string }
  | { type: "designTable"; schema?: string | undefined; table: string }
  | { type: "copyText"; label: string; text: string }
  | { type: "saveSvg"; suggestedName: string; svg: string };

const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates messages arriving from the ER Diagram webview. */
export function parseErDiagramFromWebview(value: unknown): ErDiagramFromWebview | undefined {
  if (!isRecord(value) || typeof value["type"] !== "string") {
    return undefined;
  }
  switch (value["type"]) {
    case "ready":
      return { type: "ready" };
    case "refresh":
      return { type: "refresh" };
    case "cancel":
      return { type: "cancel" };
    case "openTableData":
    case "designTable": {
      const table = value["table"];
      const schema = value["schema"];
      if (
        typeof table === "string" &&
        table.length > 0 &&
        table.length <= 256 &&
        (schema === undefined || (typeof schema === "string" && schema.length <= 256))
      ) {
        return { type: value["type"], table, ...(schema !== undefined ? { schema } : {}) };
      }
      return undefined;
    }
    case "copyText": {
      const label = value["label"];
      const text = value["text"];
      if (
        typeof label === "string" &&
        label.length > 0 &&
        label.length <= 128 &&
        typeof text === "string" &&
        text.length <= MAX_PAYLOAD_BYTES
      ) {
        return { type: "copyText", label, text };
      }
      return undefined;
    }
    case "saveSvg": {
      const suggestedName = value["suggestedName"];
      const svg = value["svg"];
      if (
        typeof suggestedName === "string" &&
        suggestedName.length > 0 &&
        suggestedName.length <= 128 &&
        typeof svg === "string" &&
        svg.length > 0 &&
        svg.length <= MAX_PAYLOAD_BYTES
      ) {
        return { type: "saveSvg", suggestedName, svg };
      }
      return undefined;
    }
    default:
      return undefined;
  }
}
