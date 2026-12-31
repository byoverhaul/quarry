import { describe, expect, it } from "vitest";
import type { SchemaGraphResult } from "../../src/protocol/generated";
import { generateMermaidErDiagram, generateStandaloneSvg } from "./surfaces/er-export";
import { computeErLayout, neighborhoodTableIds } from "./surfaces/er-layout";

const SAMPLE_GRAPH: SchemaGraphResult = {
  driver: "postgres",
  scopeLabel: "public",
  totalTables: 4,
  truncated: false,
  tables: [
    {
      id: "public.customers",
      schema: "public",
      name: "customers",
      primaryKey: ["id"],
      columns: [
        {
          name: "id",
          dataType: "bigint",
          nullable: false,
          isPrimaryKey: true,
          isForeignKey: false,
          isUnique: true,
        },
        {
          name: "email",
          dataType: "text",
          nullable: false,
          isPrimaryKey: false,
          isForeignKey: false,
          isUnique: true,
        },
      ],
    },
    {
      id: "public.customer_profiles",
      schema: "public",
      name: "customer_profiles",
      primaryKey: ["customer_id"],
      columns: [
        {
          name: "customer_id",
          dataType: "bigint",
          nullable: false,
          isPrimaryKey: true,
          isForeignKey: true,
          isUnique: true,
        },
      ],
    },
    {
      id: "public.orders",
      schema: "public",
      name: "orders",
      primaryKey: ["id"],
      columns: [
        {
          name: "id",
          dataType: "bigint",
          nullable: false,
          isPrimaryKey: true,
          isForeignKey: false,
          isUnique: true,
        },
        {
          name: "customer_id",
          dataType: "bigint",
          nullable: false,
          isPrimaryKey: false,
          isForeignKey: true,
          isUnique: false,
        },
      ],
    },
    {
      id: "public.audit_logs",
      schema: "public",
      name: "audit_logs",
      primaryKey: ["id"],
      columns: [
        {
          name: "id",
          dataType: "bigint",
          nullable: false,
          isPrimaryKey: true,
          isForeignKey: false,
          isUnique: true,
        },
      ],
    },
  ],
  edges: [
    {
      id: "e1",
      name: "orders_customer_fkey",
      fromTable: "public.orders",
      fromColumns: ["customer_id"],
      toTable: "public.customers",
      toColumns: ["id"],
      cardinality: "manyToOne",
      onDelete: "CASCADE",
    },
    {
      id: "e2",
      name: "profiles_customer_fkey",
      fromTable: "public.customer_profiles",
      fromColumns: ["customer_id"],
      toTable: "public.customers",
      toColumns: ["id"],
      cardinality: "oneToOne",
    },
  ],
};

describe("ER diagram layout and exporters", () => {
  it("layers parents left of children and separates isolated tables", () => {
    const layout = computeErLayout(SAMPLE_GRAPH.tables, SAMPLE_GRAPH.edges);
    const customers = layout.positions["public.customers"];
    const orders = layout.positions["public.orders"];
    const audit = layout.positions["public.audit_logs"];
    expect(customers).toBeDefined();
    expect(orders).toBeDefined();
    expect(audit).toBeDefined();
    if (!customers || !orders || !audit) return;

    expect(customers.x).toBeLessThan(orders.x);
    expect(audit.y).toBeGreaterThan(orders.y);
  });

  it("computes undirected neighborhood hops cleanly", () => {
    const oneHop = neighborhoodTableIds(SAMPLE_GRAPH.edges, "public.orders", 1);
    expect(Array.from(oneHop).sort()).toEqual(["public.customers", "public.orders"]);
    const twoHops = neighborhoodTableIds(SAMPLE_GRAPH.edges, "public.orders", 2);
    expect(Array.from(twoHops).sort()).toEqual([
      "public.customer_profiles",
      "public.customers",
      "public.orders",
    ]);
  });

  it("generates Mermaid erDiagram syntax with accurate crow-foot cardinality", () => {
    const mermaid = generateMermaidErDiagram(SAMPLE_GRAPH);
    expect(mermaid).toContain("erDiagram");
    expect(mermaid).toContain('customers ||--|{ orders : "customer_id -> id"');
    expect(mermaid).toContain('customers ||--|| customer_profiles : "customer_id -> id"');
    expect(mermaid).toContain("bigint customer_id PK,FK");
  });

  it("escapes XML special characters in standalone SVG export", () => {
    const xssGraph: SchemaGraphResult = {
      ...SAMPLE_GRAPH,
      tables: [
        {
          id: "main.bad",
          name: "<script>alert(1)</script>",
          primaryKey: [],
          columns: [
            {
              name: "a&b",
              dataType: "text",
              nullable: true,
              isPrimaryKey: false,
              isForeignKey: false,
              isUnique: false,
            },
          ],
        },
      ],
      edges: [],
    };
    const layout = computeErLayout(xssGraph.tables, xssGraph.edges);
    const svg = generateStandaloneSvg(xssGraph.tables, xssGraph.edges, layout.positions, false);
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(svg).toContain("a&amp;b");
  });
});
