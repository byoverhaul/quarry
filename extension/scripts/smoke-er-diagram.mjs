import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const bundle = new URL("../dist/webview/", import.meta.url);
const dir = await mkdtemp(join(tmpdir(), "quarry-er-"));
const browser = await chromium.launch({
  executablePath: process.env["QUARRY_CHROMIUM"] || undefined,
  headless: true,
});

try {
  const harness = join(dir, "index.html");
  await writeFile(
    harness,
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src file:; script-src file:; img-src file: data:; font-src file:;">
<link rel="stylesheet" href="${new URL("er-diagram.css", bundle)}">
</head><body class="vscode-dark"><div id="root"></div>
<script src="${new URL("er-diagram.js", bundle)}"></script></body></html>`,
  );

  const page = await browser.newPage({ viewport: { width: 1120, height: 740 } });
  const failures = [];
  page.on("pageerror", (error) => failures.push(error.message));

  await page.addInitScript(() => {
    const outbox = [];
    window.quarryTestOutbox = outbox;
    const send = (data) => window.postMessage(data, "*");
    const graph = {
      driver: "postgres",
      scopeLabel: "public",
      totalTables: 3,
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
          name: "orders_customer_id_fkey",
          fromTable: "public.orders",
          fromColumns: ["customer_id"],
          toTable: "public.customers",
          toColumns: ["id"],
          cardinality: "manyToOne",
          onDelete: "CASCADE",
        },
      ],
    };

    window.acquireVsCodeApi = () => ({
      getState: () => null,
      setState: () => {},
      postMessage: (message) => {
        outbox.push(message);
        if (message.type === "ready" || message.type === "refresh") {
          send({
            type: "graph",
            profileLabel: "Local PG",
            environment: "dev",
            graph,
          });
        }
      },
    });
  });

  await page.goto(pathToFileURL(harness).href);
  await page.getByRole("heading", { name: "ER Diagram" }).waitFor();
  await page.getByText("3 tables · 1 relations").waitFor();

  // Select orders table via search and focus its 1-hop neighborhood (excludes audit_logs).
  await page.getByLabel("Search tables or columns").fill("orders");
  await page.getByRole("button", { name: "Focus Neighborhood" }).click();
  await page.getByText("2 tables · 1 relations").waitFor();
  await page.getByRole("button", { name: "Show All Tables" }).click();
  await page.getByText("3 tables · 1 relations").waitFor();

  // Exercise inspector actions and Mermaid/SVG exports.
  await page.getByRole("button", { name: "Open Data" }).click();
  await page.getByRole("button", { name: "Copy Mermaid" }).click();
  await page.getByRole("button", { name: "Export SVG" }).click();

  const outbox = await page.evaluate(() => window.quarryTestOutbox);
  assert.ok(outbox.some((m) => m.type === "openTableData" && m.table === "orders"));
  assert.ok(
    outbox.some(
      (m) =>
        m.type === "copyText" &&
        m.label === "Mermaid erDiagram" &&
        m.text.includes("erDiagram") &&
        m.text.includes("customers ||--|{ orders"),
    ),
  );
  assert.ok(
    outbox.some(
      (m) =>
        m.type === "saveSvg" &&
        m.suggestedName === "public-er-diagram.svg" &&
        m.svg.startsWith("<svg "),
    ),
  );

  for (const theme of ["vscode-light", "vscode-dark", "vscode-high-contrast"]) {
    await page.evaluate((themeClass) => {
      document.body.className = themeClass;
    }, theme);
    const scheme = await page.evaluate(() => getComputedStyle(document.body).colorScheme);
    assert.equal(scheme, theme === "vscode-light" ? "light" : "dark");
  }

  assert.deepEqual(failures, []);
  process.stdout.write(`ER Diagram smoke passed for ${fileURLToPath(bundle)}\n`);
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}
