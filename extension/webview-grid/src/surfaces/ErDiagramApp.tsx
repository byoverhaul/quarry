import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Environment } from "../../../src/connections/connection-store";
import type {
  DriverName,
  SchemaGraphResult,
  SchemaGraphTable,
} from "../../../src/protocol/generated";
import type {
  ErDiagramFromWebview,
  ErDiagramToWebview,
} from "../../../src/shared/er-diagram-messages";
import { Badge, Banner, Button, TextInput } from "../ui/primitives";
import { createWebviewBridge } from "../ui/vscode-bridge";
import { computeEdgeGeometry, generateMermaidErDiagram, generateStandaloneSvg } from "./er-export";
import {
  computeErLayout,
  HEADER_HEIGHT,
  MAX_VISIBLE_COLUMNS,
  neighborhoodTableIds,
  type Rect,
  ROW_HEIGHT,
} from "./er-layout";

interface PersistedErState {
  selectedTableId?: string;
  focusOnly?: boolean;
  showLabels?: boolean;
}

type DragState =
  | { kind: "pan"; startX: number; startY: number; origPanX: number; origPanY: number }
  | { kind: "card"; tableId: string; startX: number; startY: number; origX: number; origY: number };

const bridge = createWebviewBridge<PersistedErState, ErDiagramFromWebview>();

export function ErDiagramApp() {
  const initialState = useMemo(() => bridge.getState(), []);
  const [view, setView] = useState<ErDiagramToWebview | undefined>(undefined);
  const [selectedTableId, setSelectedTableId] = useState<string | undefined>(
    initialState?.selectedTableId,
  );
  const [search, setSearch] = useState("");
  const [focusOnly, setFocusOnly] = useState<boolean>(initialState?.focusOnly ?? false);
  const [showLabels, setShowLabels] = useState<boolean>(initialState?.showLabels ?? true);
  const [overrides, setOverrides] = useState<Record<string, { x: number; y: number }>>({});
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [drag, setDrag] = useState<DragState | undefined>(undefined);
  const canvasRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent<ErDiagramToWebview>) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object" || !("type" in msg)) {
        return;
      }
      setView(msg);
      if (msg.type === "graph") {
        setOverrides({});
        setSelectedTableId((prev) =>
          prev && msg.graph.tables.some((t) => t.id === prev) ? prev : msg.graph.tables[0]?.id,
        );
      }
    };
    window.addEventListener("message", onMessage);
    bridge.post({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    bridge.setState({
      ...(selectedTableId ? { selectedTableId } : {}),
      focusOnly,
      showLabels,
    });
  }, [selectedTableId, focusOnly, showLabels]);

  const graph: SchemaGraphResult | undefined = view?.type === "graph" ? view.graph : undefined;

  const visibleTableIds = useMemo(() => {
    if (!graph) return undefined;
    if (!focusOnly || !selectedTableId) {
      return undefined;
    }
    return neighborhoodTableIds(graph.edges, selectedTableId, 1);
  }, [graph, focusOnly, selectedTableId]);

  const visibleTables = useMemo(() => {
    if (!graph) return [];
    return visibleTableIds ? graph.tables.filter((t) => visibleTableIds.has(t.id)) : graph.tables;
  }, [graph, visibleTableIds]);

  const visibleEdges = useMemo(() => {
    if (!graph) return [];
    const visibleSet = new Set(visibleTables.map((t) => t.id));
    return graph.edges.filter((e) => visibleSet.has(e.fromTable) && visibleSet.has(e.toTable));
  }, [graph, visibleTables]);

  const baseLayout = useMemo(
    () => computeErLayout(visibleTables, visibleEdges),
    [visibleTables, visibleEdges],
  );

  const positions = useMemo(() => {
    const merged: Record<string, Rect> = {};
    for (const [id, rect] of Object.entries(baseLayout.positions)) {
      const ov = overrides[id];
      merged[id] = ov ? { ...rect, x: ov.x, y: ov.y } : rect;
    }
    return merged;
  }, [baseLayout.positions, overrides]);

  const tablesById = useMemo(() => new Map(visibleTables.map((t) => [t.id, t])), [visibleTables]);

  const searchLower = search.trim().toLowerCase();
  const matchedIds = useMemo(() => {
    if (!searchLower) return new Set<string>();
    const set = new Set<string>();
    for (const table of visibleTables) {
      if (
        table.name.toLowerCase().includes(searchLower) ||
        table.columns.some((c) => c.name.toLowerCase().includes(searchLower))
      ) {
        set.add(table.id);
      }
    }
    return set;
  }, [visibleTables, searchLower]);

  const selectedTable: SchemaGraphTable | undefined =
    (selectedTableId ? tablesById.get(selectedTableId) : undefined) ?? visibleTables[0];

  const fitView = () => {
    const el = canvasRef.current;
    if (!el || visibleTables.length === 0) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    const { clientWidth, clientHeight } = el;
    const scaleX = clientWidth / Math.max(baseLayout.width, 1);
    const scaleY = clientHeight / Math.max(baseLayout.height, 1);
    const nextZoom = Math.max(0.25, Math.min(1.25, Math.min(scaleX, scaleY) * 0.95));
    const offsetX = (clientWidth - baseLayout.width * nextZoom) / 2;
    const offsetY = (clientHeight - baseLayout.height * nextZoom) / 2;
    setZoom(nextZoom);
    setPan({ x: offsetX, y: offsetY });
  };

  const centerOnTable = (tableId: string) => {
    setSelectedTableId(tableId);
    const el = canvasRef.current;
    const rect = positions[tableId];
    if (!el || !rect) return;
    setPan({
      x: el.clientWidth / 2 - (rect.x + rect.width / 2) * zoom,
      y: el.clientHeight / 2 - (rect.y + rect.height / 2) * zoom,
    });
  };

  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({
      kind: "pan",
      startX: event.clientX,
      startY: event.clientY,
      origPanX: pan.x,
      origPanY: pan.y,
    });
  };

  const handleCardPointerDown = (event: ReactPointerEvent<SVGGElement>, tableId: string) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    setSelectedTableId(tableId);
    const rect = positions[tableId];
    if (!rect) return;
    canvasRef.current?.setPointerCapture(event.pointerId);
    setDrag({
      kind: "card",
      tableId,
      startX: event.clientX,
      startY: event.clientY,
      origX: rect.x,
      origY: rect.y,
    });
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (drag.kind === "pan") {
      setPan({ x: drag.origPanX + dx, y: drag.origPanY + dy });
    } else {
      setOverrides((prev) => ({
        ...prev,
        [drag.tableId]: {
          x: drag.origX + dx / zoom,
          y: drag.origY + dy / zoom,
        },
      }));
    }
  };

  const handlePointerUp = () => setDrag(undefined);

  const exportMermaid = () => {
    if (!graph) return;
    bridge.post({
      type: "copyText",
      label: "Mermaid erDiagram",
      text: generateMermaidErDiagram(graph, visibleTableIds),
    });
  };

  const exportSvg = () => {
    if (!graph) return;
    const isLight = document.body.classList.contains("vscode-light");
    const svg = generateStandaloneSvg(visibleTables, visibleEdges, positions, isLight);
    const safeScope = graph.scopeLabel.replace(/[^A-Za-z0-9_-]/g, "_") || "schema";
    bridge.post({
      type: "saveSvg",
      suggestedName: `${safeScope}-er-diagram.svg`,
      svg,
    });
  };

  const incomingEdges = useMemo(
    () => (selectedTable ? visibleEdges.filter((e) => e.toTable === selectedTable.id) : []),
    [selectedTable, visibleEdges],
  );
  const outgoingEdges = useMemo(
    () => (selectedTable ? visibleEdges.filter((e) => e.fromTable === selectedTable.id) : []),
    [selectedTable, visibleEdges],
  );

  const driver: DriverName | undefined = view?.type === "graph" ? view.graph.driver : view?.driver;
  const environment: Environment | undefined = view?.environment;
  const profileLabel = view?.profileLabel ?? "ER Diagram";
  const isLoading = view?.type === "loading";

  return (
    <div className="er-shell">
      <header className="er-header">
        <div className="er-title-group">
          <h1 className="er-title">ER Diagram</h1>
          <Badge>{profileLabel}</Badge>
          {driver ? <Badge>{driver.toUpperCase()}</Badge> : null}
          {environment ? <Badge tone={environment}>{environment}</Badge> : null}
          {graph ? <Badge>{graph.scopeLabel}</Badge> : null}
          {graph ? (
            <span className="er-mono">
              {visibleTables.length} tables · {visibleEdges.length} relations
            </span>
          ) : null}
        </div>
        <div className="er-toolbar">
          {isLoading ? (
            <Button variant="danger" size="sm" onClick={() => bridge.post({ type: "cancel" })}>
              Cancel
            </Button>
          ) : (
            <>
              <TextInput
                aria-label="Search tables or columns"
                placeholder="Search tables or columns…"
                value={search}
                onChange={(event) => {
                  const next = event.target.value;
                  setSearch(next);
                  const lowered = next.trim().toLowerCase();
                  if (lowered && graph) {
                    const hit = visibleTables.find(
                      (t) =>
                        t.name.toLowerCase().includes(lowered) ||
                        t.columns.some((c) => c.name.toLowerCase().includes(lowered)),
                    );
                    if (hit) centerOnTable(hit.id);
                  }
                }}
              />
              <Button
                size="sm"
                variant={focusOnly ? "primary" : "secondary"}
                disabled={!selectedTable}
                onClick={() => setFocusOnly((v) => !v)}
              >
                {focusOnly ? "Show All Tables" : "Focus Neighborhood"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setShowLabels((v) => !v)}>
                {showLabels ? "Hide Labels" : "Show Labels"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setOverrides({});
                  fitView();
                }}
              >
                Reset Layout
              </Button>
              <Button size="sm" onClick={exportMermaid} disabled={!graph}>
                Copy Mermaid
              </Button>
              <Button size="sm" onClick={exportSvg} disabled={!graph}>
                Export SVG
              </Button>
              <Button size="sm" variant="ghost" onClick={() => bridge.post({ type: "refresh" })}>
                Refresh
              </Button>
            </>
          )}
        </div>
      </header>

      {view === undefined ? <div className="er-empty">Loading schema graph…</div> : null}

      {view?.type === "loading" ? (
        <Banner tone="info" title={`Reading catalog metadata for ${view.scopeLabel}…`}>
          Fetching tables, keys, and foreign-key relationships on the metadata connection.
        </Banner>
      ) : null}

      {view?.type === "error" ? (
        <Banner
          tone="error"
          title={view.code ? `ER diagram failed (${view.code})` : "ER diagram failed"}
        >
          {view.message}
        </Banner>
      ) : null}

      {graph?.truncated ? (
        <Banner tone="warning" title="Diagram capped at 250 tables">
          Showing the first {graph.tables.length} of {graph.totalTables} tables in{" "}
          {graph.scopeLabel}.
        </Banner>
      ) : null}

      {graph ? (
        graph.tables.length === 0 ? (
          <div className="er-empty">No tables found in {graph.scopeLabel}.</div>
        ) : (
          <div className="er-workspace">
            <div
              ref={canvasRef}
              className={`er-canvas-wrap ${drag ? "er-dragging" : ""}`}
              onPointerDown={handleCanvasPointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onWheel={(event) => {
                event.preventDefault();
                const factor = event.deltaY < 0 ? 1.1 : 0.9;
                setZoom((z) => Math.max(0.2, Math.min(2.5, Number((z * factor).toFixed(2)))));
              }}
            >
              <svg className="er-svg" role="img" aria-label={`ER diagram for ${graph.scopeLabel}`}>
                <g transform={`translate(${pan.x} ${pan.y}) scale(${zoom})`}>
                  {visibleEdges.map((edge) => {
                    const geom = computeEdgeGeometry(edge, tablesById, positions);
                    if (!geom) return null;
                    const active =
                      selectedTable?.id === edge.fromTable || selectedTable?.id === edge.toTable;
                    const cls = active ? "er-edge er-edge-active" : "er-edge";
                    const fx = geom.startX + geom.startDir * 10;
                    const px = geom.endX + geom.endDir * 8;
                    return (
                      <g key={edge.id}>
                        <path d={geom.path} className={cls} />
                        {edge.cardinality === "manyToOne" ? (
                          <path
                            d={`M ${fx} ${geom.startY} L ${geom.startX} ${geom.startY - 6} M ${fx} ${geom.startY} L ${geom.startX} ${geom.startY + 6}`}
                            className={cls}
                          />
                        ) : (
                          <line
                            x1={geom.startX + geom.startDir * 8}
                            y1={geom.startY - 6}
                            x2={geom.startX + geom.startDir * 8}
                            y2={geom.startY + 6}
                            className={cls}
                          />
                        )}
                        <line
                          x1={px}
                          y1={geom.endY - 6}
                          x2={px}
                          y2={geom.endY + 6}
                          className={cls}
                        />
                        {showLabels ? (
                          <text
                            x={geom.labelX}
                            y={geom.labelY}
                            textAnchor="middle"
                            className="er-edge-label"
                          >
                            {edge.fromColumns.join(",")}
                          </text>
                        ) : null}
                      </g>
                    );
                  })}

                  {visibleTables.map((table) => {
                    const r = positions[table.id];
                    if (!r) return null;
                    const isSelected = selectedTable?.id === table.id;
                    const isMatch = matchedIds.has(table.id);
                    const cls = [
                      "er-card",
                      isSelected ? "er-card-selected" : "",
                      isMatch ? "er-card-match" : "",
                    ]
                      .filter(Boolean)
                      .join(" ");
                    const visibleCols = table.columns.slice(0, MAX_VISIBLE_COLUMNS);
                    return (
                      <g
                        key={table.id}
                        className={cls}
                        data-table-id={table.id}
                        onPointerDown={(event) => handleCardPointerDown(event, table.id)}
                      >
                        <rect
                          x={r.x}
                          y={r.y}
                          width={r.width}
                          height={r.height}
                          rx={6}
                          className="er-card-bg"
                        />
                        <rect
                          x={r.x}
                          y={r.y}
                          width={r.width}
                          height={HEADER_HEIGHT}
                          rx={6}
                          className="er-card-header"
                        />
                        <text x={r.x + 10} y={r.y + 21} className="er-card-title">
                          {table.name}
                        </text>
                        {visibleCols.map((col, idx) => {
                          const cy = r.y + HEADER_HEIGHT + idx * ROW_HEIGHT + 16;
                          return (
                            <g key={col.name}>
                              {col.isPrimaryKey ? (
                                <text x={r.x + 10} y={cy} className="er-badge-pk">
                                  PK
                                </text>
                              ) : col.isForeignKey ? (
                                <text x={r.x + 10} y={cy} className="er-badge-fk">
                                  FK
                                </text>
                              ) : col.isUnique ? (
                                <text x={r.x + 10} y={cy} className="er-badge-uq">
                                  UQ
                                </text>
                              ) : null}
                              <text x={r.x + 34} y={cy} className="er-col-name">
                                {col.name}
                                {col.nullable ? "?" : ""}
                              </text>
                              <text
                                x={r.x + r.width - 10}
                                y={cy}
                                textAnchor="end"
                                className="er-col-type"
                              >
                                {col.dataType.length > 16
                                  ? `${col.dataType.slice(0, 15)}…`
                                  : col.dataType}
                              </text>
                            </g>
                          );
                        })}
                        {table.columns.length > MAX_VISIBLE_COLUMNS ? (
                          <text
                            x={r.x + 10}
                            y={r.y + HEADER_HEIGHT + MAX_VISIBLE_COLUMNS * ROW_HEIGHT + 16}
                            className="er-col-type"
                          >
                            +{table.columns.length - MAX_VISIBLE_COLUMNS} more columns
                          </text>
                        ) : null}
                      </g>
                    );
                  })}
                </g>
              </svg>

              <div className="er-zoom-hud">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="Zoom out"
                  onClick={() => setZoom((z) => Math.max(0.2, Number((z - 0.15).toFixed(2))))}
                >
                  −
                </Button>
                <span>{Math.round(zoom * 100)}%</span>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="Zoom in"
                  onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.15).toFixed(2))))}
                >
                  +
                </Button>
                <Button size="sm" variant="ghost" onClick={fitView}>
                  Fit
                </Button>
              </div>
            </div>

            <aside className="er-inspector" aria-label="Table inspector">
              {selectedTable ? (
                <>
                  <div className="er-inspector-header">
                    <strong>{selectedTable.name}</strong>
                    <div className="er-toolbar">
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() =>
                          bridge.post({
                            type: "openTableData",
                            ...(selectedTable.schema ? { schema: selectedTable.schema } : {}),
                            table: selectedTable.name,
                          })
                        }
                      >
                        Open Data
                      </Button>
                      <Button
                        size="sm"
                        onClick={() =>
                          bridge.post({
                            type: "designTable",
                            ...(selectedTable.schema ? { schema: selectedTable.schema } : {}),
                            table: selectedTable.name,
                          })
                        }
                      >
                        Design Table
                      </Button>
                    </div>
                  </div>
                  <div className="er-inspector-body">
                    <div>
                      <strong>Columns ({selectedTable.columns.length})</strong>
                      <ul className="er-list" style={{ marginTop: 4 }}>
                        {selectedTable.columns.map((col) => (
                          <li key={col.name} className="er-list-item">
                            <span>
                              {col.isPrimaryKey ? <Badge>PK</Badge> : null}{" "}
                              {col.isForeignKey ? <Badge tone="staging">FK</Badge> : null}{" "}
                              {col.name}
                            </span>
                            <span className="er-mono">
                              {col.dataType}
                              {col.nullable ? " ?" : ""}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    {outgoingEdges.length > 0 ? (
                      <div>
                        <strong>References ({outgoingEdges.length})</strong>
                        <ul className="er-list" style={{ marginTop: 4 }}>
                          {outgoingEdges.map((edge) => (
                            <li key={edge.id}>
                              <button
                                type="button"
                                className="er-rel-btn"
                                onClick={() => centerOnTable(edge.toTable)}
                              >
                                <span>
                                  → {tablesById.get(edge.toTable)?.name ?? edge.toTable} (
                                  {edge.cardinality === "oneToOne" ? "1:1" : "N:1"})
                                </span>
                                <span className="er-mono">
                                  ({edge.fromColumns.join(", ")}) → ({edge.toColumns.join(", ")})
                                  {edge.onDelete ? ` · ON DELETE ${edge.onDelete}` : ""}
                                </span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    {incomingEdges.length > 0 ? (
                      <div>
                        <strong>Referenced By ({incomingEdges.length})</strong>
                        <ul className="er-list" style={{ marginTop: 4 }}>
                          {incomingEdges.map((edge) => (
                            <li key={edge.id}>
                              <button
                                type="button"
                                className="er-rel-btn"
                                onClick={() => centerOnTable(edge.fromTable)}
                              >
                                <span>
                                  ← {tablesById.get(edge.fromTable)?.name ?? edge.fromTable} (
                                  {edge.cardinality === "oneToOne" ? "1:1" : "1:N"})
                                </span>
                                <span className="er-mono">
                                  ({edge.fromColumns.join(", ")}) → ({edge.toColumns.join(", ")})
                                </span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                </>
              ) : (
                <div className="er-empty">Select a table to inspect columns and keys.</div>
              )}
            </aside>
          </div>
        )
      ) : null}
    </div>
  );
}
