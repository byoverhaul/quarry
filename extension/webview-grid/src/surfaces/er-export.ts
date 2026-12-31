import type {
  SchemaGraphEdge,
  SchemaGraphResult,
  SchemaGraphTable,
} from "../../../src/protocol/generated";
import {
  columnAnchorY,
  HEADER_HEIGHT,
  MAX_VISIBLE_COLUMNS,
  type Rect,
  ROW_HEIGHT,
} from "./er-layout";

function mermaidIdent(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `t_${cleaned}`;
}

function mermaidType(dataType: string): string {
  const compact = dataType
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^A-Za-z0-9_()]/g, "");
  return compact || "unknown";
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function edgeIsNullable(edge: SchemaGraphEdge, tablesById: Map<string, SchemaGraphTable>): boolean {
  const child = tablesById.get(edge.fromTable);
  if (!child) return true;
  return edge.fromColumns.some(
    (colName) => child.columns.find((c) => c.name === colName)?.nullable === true,
  );
}

/** Generates GitHub-compatible Mermaid `erDiagram` source from a SchemaGraph. */
export function generateMermaidErDiagram(
  graph: SchemaGraphResult,
  visibleIds?: ReadonlySet<string>,
): string {
  const tables = visibleIds ? graph.tables.filter((t) => visibleIds.has(t.id)) : graph.tables;
  const tableById = new Map(tables.map((t) => [t.id, t]));
  const edges = graph.edges.filter((e) => tableById.has(e.fromTable) && tableById.has(e.toTable));

  const lines: string[] = ["erDiagram"];
  for (const table of tables) {
    lines.push(`    ${mermaidIdent(table.name)} {`);
    for (const col of table.columns) {
      const keys: string[] = [];
      if (col.isPrimaryKey) keys.push("PK");
      if (col.isForeignKey) keys.push("FK");
      if (col.isUnique && !col.isPrimaryKey) keys.push("UK");
      const keyPart = keys.length > 0 ? ` ${keys.join(",")}` : "";
      const comment = col.nullable ? ' "nullable"' : "";
      lines.push(
        `        ${mermaidType(col.dataType)} ${mermaidIdent(col.name)}${keyPart}${comment}`,
      );
    }
    lines.push("    }");
  }

  for (const edge of edges) {
    const parent = tableById.get(edge.toTable);
    const child = tableById.get(edge.fromTable);
    if (!parent || !child) continue;
    const nullable = edgeIsNullable(edge, tableById);
    const connector =
      edge.cardinality === "oneToOne"
        ? nullable
          ? "||--o|"
          : "||--||"
        : nullable
          ? "||--o{"
          : "||--|{";
    const label = `${edge.fromColumns.join(", ")} -> ${edge.toColumns.join(", ")}`.replaceAll(
      '"',
      "'",
    );
    lines.push(
      `    ${mermaidIdent(parent.name)} ${connector} ${mermaidIdent(child.name)} : "${label}"`,
    );
  }

  return `${lines.join("\n")}\n`;
}

export interface EdgeGeometry {
  path: string;
  labelX: number;
  labelY: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  startDir: -1 | 1;
  endDir: -1 | 1;
}

/** Computes a smooth Bezier path between a child FK column and parent referenced column. */
export function computeEdgeGeometry(
  edge: SchemaGraphEdge,
  tablesById: Map<string, SchemaGraphTable>,
  positions: Record<string, Rect>,
): EdgeGeometry | undefined {
  const fromTable = tablesById.get(edge.fromTable);
  const toTable = tablesById.get(edge.toTable);
  const fromRect = positions[edge.fromTable];
  const toRect = positions[edge.toTable];
  if (!fromTable || !toTable || !fromRect || !toRect) {
    return undefined;
  }

  const startY = columnAnchorY(fromTable, fromRect, edge.fromColumns[0]);
  const endY = columnAnchorY(toTable, toRect, edge.toColumns[0]);

  if (edge.fromTable === edge.toTable) {
    // Self-referential loop out the right edge of the table card.
    const x = fromRect.x + fromRect.width;
    const loopW = 54;
    const y2 = Math.abs(endY - startY) < 16 ? startY - 22 : endY;
    const path = `M ${x} ${startY} C ${x + loopW} ${startY}, ${x + loopW} ${y2}, ${x} ${y2}`;
    return {
      path,
      labelX: x + loopW + 6,
      labelY: (startY + y2) / 2,
      startX: x,
      startY,
      endX: x,
      endY: y2,
      startDir: 1,
      endDir: 1,
    };
  }

  const fromCenterX = fromRect.x + fromRect.width / 2;
  const toCenterX = toRect.x + toRect.width / 2;
  const goRight = toCenterX >= fromCenterX;
  const startX = goRight ? fromRect.x + fromRect.width : fromRect.x;
  const endX = goRight ? toRect.x : toRect.x + toRect.width;
  const startDir: -1 | 1 = goRight ? 1 : -1;
  const endDir: -1 | 1 = goRight ? -1 : 1;
  const dx = Math.max(48, Math.abs(endX - startX) * 0.45);
  const c1x = startX + startDir * dx;
  const c2x = endX + endDir * dx;
  const path = `M ${startX} ${startY} C ${c1x} ${startY}, ${c2x} ${endY}, ${endX} ${endY}`;

  return {
    path,
    labelX: (startX + endX) / 2,
    labelY: (startY + endY) / 2 - 6,
    startX,
    startY,
    endX,
    endY,
    startDir,
    endDir,
  };
}

/** Generates a self-contained SVG file for saving outside VS Code. */
export function generateStandaloneSvg(
  tables: readonly SchemaGraphTable[],
  edges: readonly SchemaGraphEdge[],
  positions: Record<string, Rect>,
  isLight: boolean,
): string {
  const palette = isLight
    ? {
        bg: "#ffffff",
        cardBg: "#f8f9fa",
        headerBg: "#e9ecef",
        border: "#c8cdd2",
        text: "#1f2328",
        muted: "#57606a",
        edge: "#57606a",
        pk: "#0969da",
        fk: "#9a6700",
      }
    : {
        bg: "#1e1e1e",
        cardBg: "#252526",
        headerBg: "#2d2d30",
        border: "#454545",
        text: "#e0e0e0",
        muted: "#9d9d9d",
        edge: "#8b949e",
        pk: "#4fc1ff",
        fk: "#e3b341",
      };

  const tablesById = new Map(tables.map((t) => [t.id, t]));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const table of tables) {
    const r = positions[table.id];
    if (!r) continue;
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width + 70);
    maxY = Math.max(maxY, r.y + r.height);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 600;
    maxY = 400;
  }
  const pad = 32;
  const vbX = Math.floor(minX - pad);
  const vbY = Math.floor(minY - pad);
  const width = Math.ceil(maxX - minX + pad * 2);
  const height = Math.ceil(maxY - minY + pad * 2);

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${vbX} ${vbY} ${width} ${height}">`,
    `<rect x="${vbX}" y="${vbY}" width="${width}" height="${height}" fill="${palette.bg}"/>`,
  ];

  // Edges first so cards render cleanly on top.
  for (const edge of edges) {
    const geom = computeEdgeGeometry(edge, tablesById, positions);
    if (!geom) continue;
    parts.push(`<path d="${geom.path}" fill="none" stroke="${palette.edge}" stroke-width="1.5"/>`);
    // Crow's foot at child (start) for ManyToOne; bar at parent (end).
    if (edge.cardinality === "manyToOne") {
      const fx = geom.startX + geom.startDir * 10;
      parts.push(
        `<path d="M ${fx} ${geom.startY} L ${geom.startX} ${geom.startY - 6} M ${fx} ${geom.startY} L ${geom.startX} ${geom.startY + 6}" stroke="${palette.edge}" stroke-width="1.5"/>`,
      );
    } else {
      const fx = geom.startX + geom.startDir * 8;
      parts.push(
        `<line x1="${fx}" y1="${geom.startY - 6}" x2="${fx}" y2="${geom.startY + 6}" stroke="${palette.edge}" stroke-width="1.5"/>`,
      );
    }
    const px = geom.endX + geom.endDir * 8;
    parts.push(
      `<line x1="${px}" y1="${geom.endY - 6}" x2="${px}" y2="${geom.endY + 6}" stroke="${palette.edge}" stroke-width="1.5"/>`,
    );
  }

  for (const table of tables) {
    const r = positions[table.id];
    if (!r) continue;
    parts.push(
      `<g font-family="system-ui, -apple-system, sans-serif" font-size="12">`,
      `<rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" rx="6" fill="${palette.cardBg}" stroke="${palette.border}" stroke-width="1.2"/>`,
      `<rect x="${r.x}" y="${r.y}" width="${r.width}" height="${HEADER_HEIGHT}" rx="6" fill="${palette.headerBg}"/>`,
      `<line x1="${r.x}" y1="${r.y + HEADER_HEIGHT}" x2="${r.x + r.width}" y2="${r.y + HEADER_HEIGHT}" stroke="${palette.border}" stroke-width="1"/>`,
      `<text x="${r.x + 10}" y="${r.y + 21}" font-weight="600" fill="${palette.text}">${escapeXml(table.name)}</text>`,
    );
    const visible = table.columns.slice(0, MAX_VISIBLE_COLUMNS);
    visible.forEach((col, i) => {
      const cy = r.y + HEADER_HEIGHT + i * ROW_HEIGHT + 16;
      const badge = col.isPrimaryKey ? "PK" : col.isForeignKey ? "FK" : "";
      const badgeColor = col.isPrimaryKey ? palette.pk : palette.fk;
      if (badge) {
        parts.push(
          `<text x="${r.x + 10}" y="${cy}" font-size="10" font-weight="700" fill="${badgeColor}">${badge}</text>`,
        );
      }
      parts.push(
        `<text x="${r.x + 34}" y="${cy}" fill="${palette.text}">${escapeXml(col.name)}</text>`,
        `<text x="${r.x + r.width - 10}" y="${cy}" text-anchor="end" font-size="11" fill="${palette.muted}">${escapeXml(col.dataType)}</text>`,
      );
    });
    if (table.columns.length > MAX_VISIBLE_COLUMNS) {
      const cy = r.y + HEADER_HEIGHT + MAX_VISIBLE_COLUMNS * ROW_HEIGHT + 16;
      parts.push(
        `<text x="${r.x + 10}" y="${cy}" font-size="11" fill="${palette.muted}">+${table.columns.length - MAX_VISIBLE_COLUMNS} more columns</text>`,
      );
    }
    parts.push("</g>");
  }

  parts.push("</svg>");
  return parts.join("\n");
}
