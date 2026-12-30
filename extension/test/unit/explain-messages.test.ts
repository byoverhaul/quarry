import { describe, expect, it } from "vitest";
import { parseExplainFromWebview } from "../../src/shared/explain-messages";

describe("explain webview message validation", () => {
  it("accepts well-formed messages", () => {
    expect(parseExplainFromWebview({ type: "ready" })).toEqual({ type: "ready" });
    expect(parseExplainFromWebview({ type: "cancel" })).toEqual({ type: "cancel" });
    expect(parseExplainFromWebview({ type: "rerun", analyze: true })).toEqual({
      type: "rerun",
      analyze: true,
    });
    expect(parseExplainFromWebview({ type: "copyText", label: "raw plan", text: "{}" })).toEqual({
      type: "copyText",
      label: "raw plan",
      text: "{}",
    });
    expect(parseExplainFromWebview({ type: "openSql", sql: "SELECT 1" })).toEqual({
      type: "openSql",
      sql: "SELECT 1",
    });
  });

  it("rejects malformed or unknown payloads", () => {
    expect(parseExplainFromWebview(null)).toBeUndefined();
    expect(parseExplainFromWebview("ready")).toBeUndefined();
    expect(parseExplainFromWebview({ type: "unknown" })).toBeUndefined();
    expect(parseExplainFromWebview({ type: "rerun", analyze: "yes" })).toBeUndefined();
    expect(parseExplainFromWebview({ type: "copyText", label: "", text: "x" })).toBeUndefined();
    expect(parseExplainFromWebview({ type: "openSql", sql: "" })).toBeUndefined();
  });
});
