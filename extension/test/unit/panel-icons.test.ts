import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  Uri: {
    joinPath: (base: { path: string }, ...parts: string[]) => ({
      path: [base.path, ...parts].join("/"),
    }),
  },
}));

import { PANEL_ICON_NAMES, panelIconPath } from "../../src/shared/panel-icons";

const EXTENSION_ROOT = join(__dirname, "../..");
const ICON_DIR = join(EXTENSION_ROOT, "media/panel-icons");
const SRC_DIR = join(EXTENSION_ROOT, "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      return sourceFiles(path);
    }
    return path.endsWith(".ts") ? [path] : [];
  });
}

describe("webview panel icons", () => {
  it("ships a light and dark SVG with an explicit color for every icon name", () => {
    for (const name of PANEL_ICON_NAMES) {
      for (const theme of ["light", "dark"]) {
        const svg = readFileSync(join(ICON_DIR, `${name}-${theme}.svg`), "utf8");
        expect(svg).toMatch(/^<svg [^>]*viewBox="0 0 16 16"/);
        // Tab icons render as images, so currentColor would not follow the theme.
        expect(svg).not.toContain("currentColor");
      }
    }
  });

  it("resolves both theme variants under the bundled media folder", () => {
    const icon = panelIconPath({ path: "/ext" } as never, "table-data");
    expect(icon.light).toEqual({ path: "/ext/media/panel-icons/table-data-light.svg" });
    expect(icon.dark).toEqual({ path: "/ext/media/panel-icons/table-data-dark.svg" });
  });

  it("assigns an icon wherever the extension creates a webview panel", () => {
    const owners = sourceFiles(SRC_DIR).filter((file) =>
      readFileSync(file, "utf8").includes("createWebviewPanel("),
    );
    expect(owners.length).toBeGreaterThan(0);
    for (const file of owners) {
      const code = readFileSync(file, "utf8");
      const created = code.split("createWebviewPanel(").length - 1;
      const iconed = code.split("panel.iconPath = panelIconPath(").length - 1;
      expect(iconed, relative(EXTENSION_ROOT, file)).toBeGreaterThanOrEqual(created);
    }
  });
});
