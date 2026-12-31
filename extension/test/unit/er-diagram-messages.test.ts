import { describe, expect, it } from "vitest";
import { parseErDiagramFromWebview } from "../../src/shared/er-diagram-messages";

describe("ER diagram webview message validation", () => {
  it("accepts valid messages", () => {
    expect(parseErDiagramFromWebview({ type: "ready" })).toEqual({ type: "ready" });
    expect(parseErDiagramFromWebview({ type: "refresh" })).toEqual({ type: "refresh" });
    expect(parseErDiagramFromWebview({ type: "cancel" })).toEqual({ type: "cancel" });
    expect(
      parseErDiagramFromWebview({ type: "openTableData", schema: "public", table: "orders" }),
    ).toEqual({
      type: "openTableData",
      schema: "public",
      table: "orders",
    });
    expect(parseErDiagramFromWebview({ type: "designTable", table: "orders" })).toEqual({
      type: "designTable",
      table: "orders",
    });
    expect(
      parseErDiagramFromWebview({ type: "copyText", label: "Mermaid", text: "erDiagram\n" }),
    ).toEqual({
      type: "copyText",
      label: "Mermaid",
      text: "erDiagram\n",
    });
    expect(
      parseErDiagramFromWebview({
        type: "saveSvg",
        suggestedName: "public-er-diagram.svg",
        svg: "<svg></svg>",
      }),
    ).toEqual({
      type: "saveSvg",
      suggestedName: "public-er-diagram.svg",
      svg: "<svg></svg>",
    });
  });

  it("rejects malformed or unknown messages", () => {
    expect(parseErDiagramFromWebview(null)).toBeUndefined();
    expect(parseErDiagramFromWebview({ type: "unknown" })).toBeUndefined();
    expect(parseErDiagramFromWebview({ type: "openTableData", table: "" })).toBeUndefined();
    expect(
      parseErDiagramFromWebview({ type: "designTable", table: "orders", schema: 42 }),
    ).toBeUndefined();
    expect(
      parseErDiagramFromWebview({ type: "saveSvg", suggestedName: "", svg: "<svg/>" }),
    ).toBeUndefined();
    expect(
      parseErDiagramFromWebview({ type: "saveSvg", suggestedName: "a.svg", svg: "" }),
    ).toBeUndefined();
  });
});
