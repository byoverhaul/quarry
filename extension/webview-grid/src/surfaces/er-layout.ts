import type { SchemaGraphEdge, SchemaGraphTable } from "../../../src/protocol/generated";

export const CARD_WIDTH = 248;
export const HEADER_HEIGHT = 34;
export const ROW_HEIGHT = 24;
export const CARD_FOOTER_PAD = 10;
export const MAX_VISIBLE_COLUMNS = 18;
const RANK_GAP_X = 116;
const CARD_GAP_Y = 34;
const CANVAS_PAD = 40;
const ISOLATED_COLUMNS = 4;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ErLayoutResult {
  positions: Record<string, Rect>;
  width: number;
  height: number;
}

export function cardHeight(table: SchemaGraphTable): number {
  const visible = Math.min(table.columns.length, MAX_VISIBLE_COLUMNS);
  const overflowRow = table.columns.length > MAX_VISIBLE_COLUMNS ? 1 : 0;
  return HEADER_HEIGHT + Math.max(visible + overflowRow, 1) * ROW_HEIGHT + CARD_FOOTER_PAD;
}

export function columnAnchorY(table: SchemaGraphTable, rect: Rect, columnName?: string): number {
  if (!columnName) {
    return rect.y + HEADER_HEIGHT / 2;
  }
  const index = table.columns.findIndex((col) => col.name === columnName);
  if (index < 0) {
    return rect.y + HEADER_HEIGHT / 2;
  }
  const clamped = Math.min(index, MAX_VISIBLE_COLUMNS - 1);
  return rect.y + HEADER_HEIGHT + clamped * ROW_HEIGHT + ROW_HEIGHT / 2;
}

/**
 * Computes a deterministic layered layout: parent (referenced) tables flow
 * left-to-right toward child (referencing) tables, cycles break gracefully,
 * and isolated tables without relationships pack into a neat grid below.
 */
export function computeErLayout(
  tables: readonly SchemaGraphTable[],
  edges: readonly SchemaGraphEdge[],
): ErLayoutResult {
  if (tables.length === 0) {
    return { positions: {}, width: 400, height: 300 };
  }

  const tableById = new Map(tables.map((t) => [t.id, t]));
  const intraEdges = edges.filter((e) => tableById.has(e.fromTable) && tableById.has(e.toTable));

  const connectedIds = new Set<string>();
  const childrenByParent = new Map<string, Set<string>>();
  const parentsByChild = new Map<string, Set<string>>();
  for (const edge of intraEdges) {
    connectedIds.add(edge.fromTable);
    connectedIds.add(edge.toTable);
    if (edge.fromTable === edge.toTable) {
      continue;
    }
    const children = childrenByParent.get(edge.toTable) ?? new Set<string>();
    children.add(edge.fromTable);
    childrenByParent.set(edge.toTable, children);

    const parents = parentsByChild.get(edge.fromTable) ?? new Set<string>();
    parents.add(edge.toTable);
    parentsByChild.set(edge.fromTable, parents);
  }

  const connected = tables
    .filter((t) => connectedIds.has(t.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const isolated = tables
    .filter((t) => !connectedIds.has(t.id))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Assign topological ranks (parent -> child) with cycle breaking.
  const rank = new Map<string, number>();
  const inDegree = new Map<string, number>();
  for (const table of connected) {
    inDegree.set(table.id, parentsByChild.get(table.id)?.size ?? 0);
  }

  const remaining = new Set(connected.map((t) => t.id));
  while (remaining.size > 0) {
    let queue = Array.from(remaining)
      .filter((id) => (inDegree.get(id) ?? 0) === 0)
      .sort((a, b) => (tableById.get(a)?.name ?? a).localeCompare(tableById.get(b)?.name ?? b));

    if (queue.length === 0) {
      // Break cycle deterministically: pick lowest remaining in-degree, then name.
      const next = Array.from(remaining).sort((a, b) => {
        const diff = (inDegree.get(a) ?? 0) - (inDegree.get(b) ?? 0);
        if (diff !== 0) return diff;
        return (tableById.get(a)?.name ?? a).localeCompare(tableById.get(b)?.name ?? b);
      })[0];
      if (!next) break;
      queue = [next];
    }

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current || !remaining.has(current)) continue;
      remaining.delete(current);
      const currentRank = rank.get(current) ?? 0;
      rank.set(current, currentRank);

      const children = Array.from(childrenByParent.get(current) ?? []).sort();
      for (const child of children) {
        if (!remaining.has(child)) continue;
        const nextRank = Math.max(rank.get(child) ?? 0, currentRank + 1);
        rank.set(child, nextRank);
        const deg = Math.max(0, (inDegree.get(child) ?? 1) - 1);
        inDegree.set(child, deg);
        if (deg === 0) {
          queue.push(child);
        }
      }
    }
  }

  // Group connected nodes into rank columns.
  const maxRank = Math.max(0, ...Array.from(rank.values()));
  const columns: SchemaGraphTable[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (const table of connected) {
    const r = rank.get(table.id) ?? 0;
    columns[r]?.push(table);
  }

  // Two passes of barycenter ordering to reduce edge crossings.
  const orderIndex = () => {
    const idx = new Map<string, number>();
    for (const col of columns) {
      col.forEach((t, i) => {
        idx.set(t.id, i);
      });
    }
    return idx;
  };
  for (let pass = 0; pass < 2; pass += 1) {
    const idx = orderIndex();
    for (let r = 1; r < columns.length; r += 1) {
      columns[r]?.sort((a, b) => {
        const score = (t: SchemaGraphTable) => {
          const parents = Array.from(parentsByChild.get(t.id) ?? []);
          if (parents.length === 0) return idx.get(t.id) ?? 0;
          const sum = parents.reduce((acc, p) => acc + (idx.get(p) ?? 0), 0);
          return sum / parents.length;
        };
        const diff = score(a) - score(b);
        return diff !== 0 ? diff : a.name.localeCompare(b.name);
      });
    }
  }

  const positions: Record<string, Rect> = {};
  const colHeights = columns.map((col) =>
    col.reduce((sum, t, i) => sum + cardHeight(t) + (i > 0 ? CARD_GAP_Y : 0), 0),
  );
  const maxConnectedHeight = colHeights.length > 0 ? Math.max(0, ...colHeights) : 0;

  let maxRight = CANVAS_PAD;
  let maxBottom = CANVAS_PAD;

  columns.forEach((col, r) => {
    const x = CANVAS_PAD + r * (CARD_WIDTH + RANK_GAP_X);
    const totalH = colHeights[r] ?? 0;
    let y = CANVAS_PAD + Math.max(0, Math.floor((maxConnectedHeight - totalH) / 2));
    for (const table of col) {
      const height = cardHeight(table);
      positions[table.id] = { x, y, width: CARD_WIDTH, height };
      maxRight = Math.max(maxRight, x + CARD_WIDTH);
      maxBottom = Math.max(maxBottom, y + height);
      y += height + CARD_GAP_Y;
    }
  });

  // Pack isolated tables into a clean grid below the connected cluster.
  if (isolated.length > 0) {
    const startY = connected.length > 0 ? maxBottom + CARD_GAP_Y * 2 : CANVAS_PAD;
    const cols = Math.min(ISOLATED_COLUMNS, Math.max(1, isolated.length));
    const colY = Array.from({ length: cols }, () => startY);
    for (const table of isolated) {
      let bestCol = 0;
      for (let c = 1; c < cols; c += 1) {
        if ((colY[c] ?? 0) < (colY[bestCol] ?? 0)) {
          bestCol = c;
        }
      }
      const x = CANVAS_PAD + bestCol * (CARD_WIDTH + 44);
      const y = colY[bestCol] ?? startY;
      const height = cardHeight(table);
      positions[table.id] = { x, y, width: CARD_WIDTH, height };
      colY[bestCol] = y + height + CARD_GAP_Y;
      maxRight = Math.max(maxRight, x + CARD_WIDTH);
      maxBottom = Math.max(maxBottom, y + height);
    }
  }

  return {
    positions,
    width: maxRight + CANVAS_PAD,
    height: maxBottom + CANVAS_PAD,
  };
}

/** Returns table IDs within `hops` of `rootTableId` (undirected). */
export function neighborhoodTableIds(
  edges: readonly SchemaGraphEdge[],
  rootTableId: string,
  hops = 1,
): Set<string> {
  const visited = new Set<string>([rootTableId]);
  let frontier = new Set<string>([rootTableId]);
  for (let step = 0; step < hops; step += 1) {
    const next = new Set<string>();
    for (const edge of edges) {
      if (frontier.has(edge.fromTable) && !visited.has(edge.toTable)) {
        visited.add(edge.toTable);
        next.add(edge.toTable);
      }
      if (frontier.has(edge.toTable) && !visited.has(edge.fromTable)) {
        visited.add(edge.fromTable);
        next.add(edge.fromTable);
      }
    }
    frontier = next;
    if (frontier.size === 0) break;
  }
  return visited;
}
