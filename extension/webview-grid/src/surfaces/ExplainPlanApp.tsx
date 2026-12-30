import { useEffect, useMemo, useState } from "react";
import type { Environment } from "../../../src/connections/connection-store";
import type {
  DriverName,
  ExplainResult,
  PlanNode,
  PlanWarning,
} from "../../../src/protocol/generated";
import type { ExplainFromWebview, ExplainToWebview } from "../../../src/shared/explain-messages";
import { Badge, Banner, Button, SqlPreviewBlock, Tabs, TextInput } from "../ui/primitives";
import { createWebviewBridge } from "../ui/vscode-bridge";

type ViewTab = "tree" | "summary" | "raw";
type SortKey = "cost" | "selfTime" | "actualRows" | "estimatedRows";

interface PersistedExplainState {
  activeTab?: ViewTab;
  selectedNodeId?: string;
  collapsedIds?: string[];
}

interface FlatNode {
  node: PlanNode;
  depth: number;
}

const bridge = createWebviewBridge<PersistedExplainState, ExplainFromWebview>();

function flattenNodes(root: PlanNode, collapsed: Set<string>, filter: string): FlatNode[] {
  const query = filter.trim().toLowerCase();
  const out: FlatNode[] = [];
  const visit = (node: PlanNode, depth: number): boolean => {
    const matchesSelf =
      query.length === 0 ||
      node.operator.toLowerCase().includes(query) ||
      (node.relation?.toLowerCase().includes(query) ?? false) ||
      (node.index?.toLowerCase().includes(query) ?? false) ||
      (node.filter?.toLowerCase().includes(query) ?? false) ||
      (node.condition?.toLowerCase().includes(query) ?? false);

    if (query.length === 0) {
      out.push({ node, depth });
      if (!collapsed.has(node.id)) {
        for (const child of node.children) {
          visit(child, depth + 1);
        }
      }
      return true;
    }

    const startIndex = out.length;
    out.push({ node, depth });
    let childMatched = false;
    for (const child of node.children) {
      if (visit(child, depth + 1)) {
        childMatched = true;
      }
    }
    if (!matchesSelf && !childMatched) {
      out.splice(startIndex, 1);
      return false;
    }
    return true;
  };
  visit(root, 0);
  return out;
}

function collectAllNodes(root: PlanNode): PlanNode[] {
  const all: PlanNode[] = [];
  const walk = (node: PlanNode) => {
    all.push(node);
    for (const child of node.children) {
      walk(child);
    }
  };
  walk(root);
  return all;
}

function formatNumber(value: number | undefined, digits = 0): string {
  if (value === undefined || !Number.isFinite(value)) {
    return "—";
  }
  return value.toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function formatMs(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) {
    return "—";
  }
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${value.toFixed(2)} ms`;
}

function rowSkew(node: PlanNode): number | undefined {
  if (node.estimatedRows === undefined || node.actualRows === undefined) {
    return undefined;
  }
  if (Math.max(node.estimatedRows, node.actualRows) < 100) {
    return undefined;
  }
  const ratio = Math.max(node.estimatedRows, 1) / Math.max(node.actualRows, 1);
  const skew = Math.max(ratio, 1 / ratio);
  return skew >= 10 ? skew : undefined;
}

function formatRawPlan(plan: ExplainResult): string {
  if (plan.rawFormat === "json") {
    try {
      return JSON.stringify(JSON.parse(plan.rawPlan), null, 2);
    } catch {
      return plan.rawPlan;
    }
  }
  return plan.rawPlan;
}

function heatClass(share: number): string {
  if (share >= 50) return "explain-heat-bar explain-heat-high";
  if (share >= 20) return "explain-heat-bar explain-heat-med";
  return "explain-heat-bar";
}

export function ExplainPlanApp() {
  const initialState = useMemo(() => bridge.getState(), []);
  const [view, setView] = useState<ExplainToWebview | undefined>(undefined);
  const [activeTab, setActiveTab] = useState<ViewTab>(initialState?.activeTab ?? "tree");
  const [selectedNodeId, setSelectedNodeId] = useState<string | undefined>(
    initialState?.selectedNodeId,
  );
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(
    () => new Set(initialState?.collapsedIds ?? []),
  );
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("selfTime");

  useEffect(() => {
    const onMessage = (event: MessageEvent<ExplainToWebview>) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object" || !("type" in msg)) {
        return;
      }
      setView(msg);
      if (msg.type === "plan") {
        setSelectedNodeId((prev) => prev ?? msg.plan.root.id);
        setSortKey(msg.plan.analyzed ? "selfTime" : "cost");
      }
    };
    window.addEventListener("message", onMessage);
    bridge.post({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    bridge.setState({
      activeTab,
      ...(selectedNodeId ? { selectedNodeId } : {}),
      collapsedIds: Array.from(collapsedIds),
    });
  }, [activeTab, selectedNodeId, collapsedIds]);

  const plan = view?.type === "plan" ? view.plan : undefined;
  const allNodes = useMemo(() => (plan ? collectAllNodes(plan.root) : []), [plan]);
  const nodeMap = useMemo(() => new Map(allNodes.map((node) => [node.id, node])), [allNodes]);
  const visibleNodes = useMemo(
    () => (plan ? flattenNodes(plan.root, collapsedIds, search) : []),
    [plan, collapsedIds, search],
  );
  const warningsByNode = useMemo(() => {
    const map = new Map<string, PlanWarning[]>();
    for (const warning of plan?.warnings ?? []) {
      if (!warning.nodeId) continue;
      const list = map.get(warning.nodeId) ?? [];
      list.push(warning);
      map.set(warning.nodeId, list);
    }
    return map;
  }, [plan]);

  const selectedNode = (selectedNodeId ? nodeMap.get(selectedNodeId) : undefined) ?? plan?.root;

  const sortedSummaryNodes = useMemo(() => {
    const copy = [...allNodes];
    copy.sort((a, b) => {
      const metric = (n: PlanNode): number => {
        switch (sortKey) {
          case "selfTime":
            return n.selfTimeMs ?? n.actualTotalMs ?? -1;
          case "cost":
            return n.totalCost ?? -1;
          case "actualRows":
            return n.actualRows ?? -1;
          case "estimatedRows":
            return n.estimatedRows ?? -1;
        }
      };
      return metric(b) - metric(a);
    });
    return copy;
  }, [allNodes, sortKey]);

  const toggleCollapse = (id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const collapseAll = () => {
    const withChildren = allNodes.filter((n) => n.children.length > 0).map((n) => n.id);
    setCollapsedIds(new Set(withChildren));
  };

  const expandAll = () => setCollapsedIds(new Set());

  const jumpToNode = (nodeId: string | undefined) => {
    if (!nodeId) return;
    setSelectedNodeId(nodeId);
    setCollapsedIds(new Set());
    setActiveTab("tree");
  };

  const driver: DriverName | undefined = view?.type === "plan" ? view.plan.driver : view?.driver;
  const profileLabel = view?.profileLabel ?? "Execution Plan";
  const environment: Environment | undefined = view?.environment;
  const isLoading = view?.type === "loading";
  const supportsAnalyze = driver !== "sqlite";

  return (
    <div className="explain-shell">
      <header className="explain-header">
        <div className="explain-title-group">
          <h1 className="explain-title">Execution Plan</h1>
          <Badge>{profileLabel}</Badge>
          {driver ? <Badge>{driver.toUpperCase()}</Badge> : null}
          {environment ? <Badge tone={environment}>{environment}</Badge> : null}
          {plan ? <Badge>{plan.analyzed ? "Analyzed" : "Estimated"}</Badge> : null}
        </div>
        <div className="explain-actions">
          {isLoading ? (
            <Button variant="danger" size="sm" onClick={() => bridge.post({ type: "cancel" })}>
              Cancel
            </Button>
          ) : (
            <>
              <Button size="sm" onClick={() => bridge.post({ type: "rerun", analyze: false })}>
                Explain (Estimate)
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!supportsAnalyze}
                title={
                  supportsAnalyze
                    ? "Run EXPLAIN ANALYZE (executes the query and measures actual timings)"
                    : "SQLite does not support EXPLAIN ANALYZE"
                }
                onClick={() => bridge.post({ type: "rerun", analyze: true })}
              >
                Explain Analyze
              </Button>
              {plan ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => bridge.post({ type: "openSql", sql: plan.statement })}
                >
                  Open SQL
                </Button>
              ) : null}
            </>
          )}
        </div>
      </header>

      {view === undefined ? (
        <div className="explain-empty">Waiting for an execution plan…</div>
      ) : null}

      {view?.type === "loading" ? (
        <Banner tone="info" title={view.analyze ? "Running EXPLAIN ANALYZE…" : "Planning query…"}>
          <code>{view.statementPreview}</code>
        </Banner>
      ) : null}

      {view?.type === "error" ? (
        <Banner tone="error" title={view.code ? `Explain failed (${view.code})` : "Explain failed"}>
          {view.message}
        </Banner>
      ) : null}

      {plan ? (
        <>
          <section className="explain-kpis" aria-label="Plan summary">
            <div className="explain-kpi">
              <div className="explain-kpi-label">Execution Time</div>
              <div className="explain-kpi-value">{formatMs(plan.executionTimeMs)}</div>
            </div>
            <div className="explain-kpi">
              <div className="explain-kpi-label">Planning Time</div>
              <div className="explain-kpi-value">{formatMs(plan.planningTimeMs)}</div>
            </div>
            <div className="explain-kpi">
              <div className="explain-kpi-label">Total Cost</div>
              <div className="explain-kpi-value">{formatNumber(plan.totalCost, 2)}</div>
            </div>
            <div className="explain-kpi">
              <div className="explain-kpi-label">Operators</div>
              <div className="explain-kpi-value">{allNodes.length}</div>
            </div>
            <div className="explain-kpi">
              <div className="explain-kpi-label">Insights</div>
              <div className="explain-kpi-value">{plan.warnings.length}</div>
            </div>
          </section>

          {plan.warnings.length > 0 ? (
            <section className="explain-warnings" aria-label="Plan insights">
              {plan.warnings.map((warning, idx) => (
                <button
                  key={`${warning.code}-${warning.nodeId ?? idx}`}
                  type="button"
                  className={`explain-warning-item explain-warning-${warning.severity}`}
                  onClick={() => jumpToNode(warning.nodeId)}
                >
                  <Badge>{warning.code}</Badge>
                  <span>{warning.message}</span>
                </button>
              ))}
            </section>
          ) : null}

          <main className="explain-main">
            <Tabs
              ariaLabel="Execution plan views"
              active={activeTab}
              onSelect={setActiveTab}
              items={[
                { id: "tree", label: "Plan Tree", badge: allNodes.length },
                { id: "summary", label: "Operator Summary" },
                { id: "raw", label: `Raw (${plan.rawFormat.toUpperCase()})` },
              ]}
            />

            {activeTab === "tree" ? (
              <div className="explain-split">
                <div className="explain-pane">
                  <div className="explain-pane-toolbar">
                    <TextInput
                      aria-label="Filter plan nodes"
                      placeholder="Filter operators, tables, indexes…"
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                    />
                    <Button size="sm" variant="ghost" onClick={expandAll}>
                      Expand All
                    </Button>
                    <Button size="sm" variant="ghost" onClick={collapseAll}>
                      Collapse All
                    </Button>
                  </div>
                  <div className="explain-tree-scroll" role="tree" aria-label="Execution plan tree">
                    {visibleNodes.map(({ node, depth }) => {
                      const hasChildren = node.children.length > 0;
                      const collapsed = collapsedIds.has(node.id);
                      const share = plan.analyzed
                        ? (node.timeSharePct ?? node.costSharePct ?? 0)
                        : (node.costSharePct ?? 0);
                      const skew = rowSkew(node);
                      const nodeWarnings = warningsByNode.get(node.id) ?? [];
                      const isSelected = selectedNode?.id === node.id;

                      return (
                        <div
                          key={node.id}
                          role="treeitem"
                          tabIndex={0}
                          aria-selected={isSelected}
                          aria-expanded={hasChildren ? !collapsed : undefined}
                          className={`explain-node ${isSelected ? "explain-node-selected" : ""}`}
                          style={{ paddingLeft: `${10 + depth * 18}px` }}
                          onClick={() => setSelectedNodeId(node.id)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              setSelectedNodeId(node.id);
                            }
                          }}
                        >
                          <div className="explain-node-top">
                            <div className="explain-node-left">
                              {hasChildren ? (
                                <button
                                  type="button"
                                  className="explain-toggle"
                                  aria-label={collapsed ? "Expand node" : "Collapse node"}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    toggleCollapse(node.id);
                                  }}
                                >
                                  {collapsed ? "▸" : "▾"}
                                </button>
                              ) : (
                                <span className="explain-toggle-spacer" />
                              )}
                              <span className="explain-operator">{node.operator}</span>
                              {node.relation ? (
                                <span className="explain-chip">{node.relation}</span>
                              ) : null}
                              {node.index ? (
                                <span className="explain-chip">idx: {node.index}</span>
                              ) : null}
                              {nodeWarnings.length > 0 ? (
                                <Badge tone="staging">{nodeWarnings.length}!</Badge>
                              ) : null}
                            </div>

                            <div className="explain-metrics">
                              {node.selfTimeMs !== undefined ? (
                                <span title="Exclusive self time">{formatMs(node.selfTimeMs)}</span>
                              ) : null}
                              {node.totalCost !== undefined ? (
                                <span title="Total cost">
                                  cost {formatNumber(node.totalCost, 1)}
                                </span>
                              ) : null}
                              {node.actualRows !== undefined ? (
                                <span title="Actual rows">
                                  {formatNumber(node.actualRows)} rows
                                </span>
                              ) : node.estimatedRows !== undefined ? (
                                <span title="Estimated rows">
                                  ~{formatNumber(node.estimatedRows)} rows
                                </span>
                              ) : null}
                              {skew !== undefined ? (
                                <span className="explain-skew" title="Estimated vs actual row skew">
                                  {skew.toFixed(0)}× skew
                                </span>
                              ) : null}
                            </div>
                          </div>

                          {share > 0 ? (
                            <div className="explain-heat-track" aria-hidden="true">
                              <div className={heatClass(share)} style={{ width: `${share}%` }} />
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>

                <aside className="explain-pane" aria-label="Node inspector">
                  <div className="explain-pane-toolbar">
                    <strong>{selectedNode ? selectedNode.operator : "Node Details"}</strong>
                  </div>
                  <div className="explain-inspector-scroll">
                    {selectedNode ? (
                      <>
                        <div className="explain-kv-grid">
                          <span className="explain-kv-key">Operator</span>
                          <span className="explain-kv-val">{selectedNode.operator}</span>
                          {selectedNode.relation ? (
                            <>
                              <span className="explain-kv-key">Relation</span>
                              <span className="explain-kv-val">{selectedNode.relation}</span>
                            </>
                          ) : null}
                          {selectedNode.index ? (
                            <>
                              <span className="explain-kv-key">Index</span>
                              <span className="explain-kv-val">{selectedNode.index}</span>
                            </>
                          ) : null}
                          {selectedNode.joinType ? (
                            <>
                              <span className="explain-kv-key">Join Type</span>
                              <span className="explain-kv-val">{selectedNode.joinType}</span>
                            </>
                          ) : null}
                          {selectedNode.startupCost !== undefined ||
                          selectedNode.totalCost !== undefined ? (
                            <>
                              <span className="explain-kv-key">Cost</span>
                              <span className="explain-kv-val">
                                {formatNumber(selectedNode.startupCost, 2)} ..{" "}
                                {formatNumber(selectedNode.totalCost, 2)}
                                {selectedNode.costSharePct !== undefined
                                  ? ` (${selectedNode.costSharePct.toFixed(1)}%)`
                                  : ""}
                              </span>
                            </>
                          ) : null}
                          {selectedNode.estimatedRows !== undefined ? (
                            <>
                              <span className="explain-kv-key">Estimated Rows</span>
                              <span className="explain-kv-val">
                                {formatNumber(selectedNode.estimatedRows)}
                              </span>
                            </>
                          ) : null}
                          {selectedNode.actualRows !== undefined ? (
                            <>
                              <span className="explain-kv-key">Actual Rows</span>
                              <span className="explain-kv-val">
                                {formatNumber(selectedNode.actualRows)}
                                {selectedNode.actualLoops !== undefined
                                  ? ` × ${formatNumber(selectedNode.actualLoops)} loops`
                                  : ""}
                              </span>
                            </>
                          ) : null}
                          {selectedNode.actualTotalMs !== undefined ? (
                            <>
                              <span className="explain-kv-key">Inclusive Time</span>
                              <span className="explain-kv-val">
                                {formatMs(selectedNode.actualTotalMs)}
                              </span>
                            </>
                          ) : null}
                          {selectedNode.selfTimeMs !== undefined ? (
                            <>
                              <span className="explain-kv-key">Self Time</span>
                              <span className="explain-kv-val">
                                {formatMs(selectedNode.selfTimeMs)}
                                {selectedNode.timeSharePct !== undefined
                                  ? ` (${selectedNode.timeSharePct.toFixed(1)}%)`
                                  : ""}
                              </span>
                            </>
                          ) : null}
                          {selectedNode.condition ? (
                            <>
                              <span className="explain-kv-key">Condition</span>
                              <span className="explain-kv-val">{selectedNode.condition}</span>
                            </>
                          ) : null}
                          {selectedNode.filter ? (
                            <>
                              <span className="explain-kv-key">Filter</span>
                              <span className="explain-kv-val">{selectedNode.filter}</span>
                            </>
                          ) : null}
                        </div>

                        {selectedNode.buffers ? (
                          <div>
                            <strong>Buffers (blocks)</strong>
                            <div className="explain-kv-grid" style={{ marginTop: 4 }}>
                              {selectedNode.buffers.sharedHit !== undefined ? (
                                <>
                                  <span className="explain-kv-key">Shared Hit</span>
                                  <span className="explain-kv-val">
                                    {formatNumber(selectedNode.buffers.sharedHit)}
                                  </span>
                                </>
                              ) : null}
                              {selectedNode.buffers.sharedRead !== undefined ? (
                                <>
                                  <span className="explain-kv-key">Shared Read</span>
                                  <span className="explain-kv-val">
                                    {formatNumber(selectedNode.buffers.sharedRead)}
                                  </span>
                                </>
                              ) : null}
                              {selectedNode.buffers.sharedDirtied !== undefined ? (
                                <>
                                  <span className="explain-kv-key">Shared Dirtied</span>
                                  <span className="explain-kv-val">
                                    {formatNumber(selectedNode.buffers.sharedDirtied)}
                                  </span>
                                </>
                              ) : null}
                              {selectedNode.buffers.sharedWritten !== undefined ? (
                                <>
                                  <span className="explain-kv-key">Shared Written</span>
                                  <span className="explain-kv-val">
                                    {formatNumber(selectedNode.buffers.sharedWritten)}
                                  </span>
                                </>
                              ) : null}
                              {selectedNode.buffers.tempRead !== undefined ? (
                                <>
                                  <span className="explain-kv-key">Temp Read</span>
                                  <span className="explain-kv-val">
                                    {formatNumber(selectedNode.buffers.tempRead)}
                                  </span>
                                </>
                              ) : null}
                              {selectedNode.buffers.tempWritten !== undefined ? (
                                <>
                                  <span className="explain-kv-key">Temp Written</span>
                                  <span className="explain-kv-val">
                                    {formatNumber(selectedNode.buffers.tempWritten)}
                                  </span>
                                </>
                              ) : null}
                            </div>
                          </div>
                        ) : null}

                        {selectedNode.details.length > 0 ? (
                          <div>
                            <strong>Engine Details</strong>
                            <div className="explain-kv-grid" style={{ marginTop: 4 }}>
                              {selectedNode.details.map((detail) => (
                                <div
                                  key={`${detail.key}:${detail.value}`}
                                  style={{ display: "contents" }}
                                >
                                  <span className="explain-kv-key">{detail.key}</span>
                                  <span className="explain-kv-val">{detail.value}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </aside>
              </div>
            ) : null}

            {activeTab === "summary" ? (
              <div className="explain-pane">
                <div className="explain-table-scroll">
                  <table className="explain-table">
                    <thead>
                      <tr>
                        <th>Operator</th>
                        <th>Relation / Index</th>
                        <th className="explain-num" onClick={() => setSortKey("cost")}>
                          Cost {sortKey === "cost" ? "▾" : ""}
                        </th>
                        <th className="explain-num" onClick={() => setSortKey("estimatedRows")}>
                          Est. Rows {sortKey === "estimatedRows" ? "▾" : ""}
                        </th>
                        <th className="explain-num" onClick={() => setSortKey("actualRows")}>
                          Actual Rows {sortKey === "actualRows" ? "▾" : ""}
                        </th>
                        <th className="explain-num" onClick={() => setSortKey("selfTime")}>
                          Self Time {sortKey === "selfTime" ? "▾" : ""}
                        </th>
                        <th className="explain-num">Total Time</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedSummaryNodes.map((node) => (
                        <tr key={node.id} onClick={() => jumpToNode(node.id)}>
                          <td>{node.operator}</td>
                          <td>
                            {[node.relation, node.index ? `idx:${node.index}` : undefined]
                              .filter(Boolean)
                              .join(" · ") || "—"}
                          </td>
                          <td className="explain-num">{formatNumber(node.totalCost, 2)}</td>
                          <td className="explain-num">{formatNumber(node.estimatedRows)}</td>
                          <td className="explain-num">{formatNumber(node.actualRows)}</td>
                          <td className="explain-num">{formatMs(node.selfTimeMs)}</td>
                          <td className="explain-num">{formatMs(node.actualTotalMs)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {activeTab === "raw" ? (
              <div className="explain-pane">
                <div className="explain-pane-toolbar">
                  <Button
                    size="sm"
                    onClick={() =>
                      bridge.post({
                        type: "copyText",
                        label: "raw plan",
                        text: formatRawPlan(plan),
                      })
                    }
                  >
                    Copy Raw Plan
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      bridge.post({
                        type: "copyText",
                        label: "EXPLAIN SQL",
                        text: plan.explainSql,
                      })
                    }
                  >
                    Copy EXPLAIN SQL
                  </Button>
                </div>
                <div className="explain-raw-scroll">
                  <div>
                    <strong>EXPLAIN SQL</strong>
                    <SqlPreviewBlock sql={plan.explainSql} />
                  </div>
                  <div>
                    <strong>Raw Output ({plan.rawFormat.toUpperCase()})</strong>
                    <SqlPreviewBlock sql={formatRawPlan(plan)} />
                  </div>
                </div>
              </div>
            ) : null}
          </main>
        </>
      ) : null}
    </div>
  );
}
