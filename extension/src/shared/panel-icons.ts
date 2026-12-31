import * as vscode from "vscode";

/**
 * Editor-tab icons for Quarry webview panels. `WebviewPanel.iconPath` does not
 * accept a `ThemeIcon`, and VS Code draws tab icons as images, so `currentColor`
 * cannot follow the theme. Each name therefore ships a light and a dark SVG in
 * `media/panel-icons/`, drawn to match the codicons used in the tree and menus.
 */
export const PANEL_ICON_NAMES = [
  "backup",
  "connection",
  "er-diagram",
  "explain",
  "export",
  "history",
  "import",
  "table-data",
  "table-designer",
] as const;

export type PanelIconName = (typeof PANEL_ICON_NAMES)[number];

export interface PanelIconPath {
  readonly light: vscode.Uri;
  readonly dark: vscode.Uri;
}

export function panelIconPath(extensionUri: vscode.Uri, name: PanelIconName): PanelIconPath {
  return {
    light: vscode.Uri.joinPath(extensionUri, "media", "panel-icons", `${name}-light.svg`),
    dark: vscode.Uri.joinPath(extensionUri, "media", "panel-icons", `${name}-dark.svg`),
  };
}
