import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const bundle = new URL("../dist/webview/", import.meta.url);
const dir = await mkdtemp(join(tmpdir(), "quarry-explain-"));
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
<link rel="stylesheet" href="${new URL("explain.css", bundle)}">
</head><body class="vscode-dark"><div id="root"></div>
<script src="${new URL("explain.js", bundle)}"></script></body></html>`,
  );

  const page = await browser.newPage({ viewport: { width: 1080, height: 740 } });
  const failures = [];
  page.on("pageerror", (error) => failures.push(error.message));

  await page.addInitScript(() => {
    const outbox = [];
    window.quarryTestOutbox = outbox;
    const send = (data) => window.postMessage(data, "*");
    const samplePlan = (analyzed) => ({
      driver: "postgres",
      analyzed,
      statement: "SELECT * FROM events WHERE status = 'open' ORDER BY created_at DESC",
      explainSql: analyzed
        ? "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, VERBOSE) SELECT * FROM events WHERE status = 'open' ORDER BY created_at DESC"
        : "EXPLAIN (FORMAT JSON, VERBOSE) SELECT * FROM events WHERE status = 'open' ORDER BY created_at DESC",
      planningTimeMs: 0.42,
      executionTimeMs: analyzed ? 18.5 : undefined,
      totalCost: 600.0,
      totalActualTimeMs: analyzed ? 18.5 : undefined,
      root: {
        id: "n0",
        operator: "Sort",
        startupCost: 512.0,
        totalCost: 600.0,
        costSharePct: 100.0,
        estimatedRows: 100,
        actualRows: analyzed ? 25000 : undefined,
        actualLoops: analyzed ? 1 : undefined,
        actualTotalMs: analyzed ? 18.0 : undefined,
        selfTimeMs: analyzed ? 8.0 : undefined,
        timeSharePct: analyzed ? 43.2 : undefined,
        details: [{ key: "Sort Space Type", value: "Disk" }],
        children: [
          {
            id: "n1",
            operator: "Seq Scan",
            relation: "events",
            startupCost: 0.0,
            totalCost: 450.0,
            costSharePct: 75.0,
            estimatedRows: 100,
            actualRows: analyzed ? 25000 : undefined,
            actualLoops: analyzed ? 1 : undefined,
            actualTotalMs: analyzed ? 10.0 : undefined,
            selfTimeMs: analyzed ? 10.0 : undefined,
            timeSharePct: analyzed ? 54.1 : undefined,
            filter: "(status = 'open')",
            buffers: analyzed ? { sharedHit: 50, sharedRead: 200 } : undefined,
            details: [{ key: "Schema", value: "public" }],
            children: [],
          },
        ],
      },
      warnings: [
        {
          severity: "critical",
          nodeId: "n0",
          code: "EXTERNAL_SORT",
          message: "Sort spilled to disk; consider increasing work_mem.",
        },
        {
          severity: "critical",
          nodeId: "n1",
          code: "SEQ_SCAN",
          message: "Full table scan on `events`.",
        },
      ],
      rawFormat: "json",
      rawPlan: '[{"Plan":{"Node Type":"Sort"}}]',
    });

    window.acquireVsCodeApi = () => ({
      getState: () => null,
      setState: () => {},
      postMessage: (message) => {
        outbox.push(message);
        if (message.type === "ready") {
          send({
            type: "plan",
            profileLabel: "Prod Analytics",
            environment: "production",
            plan: samplePlan(false),
          });
        } else if (message.type === "rerun") {
          send({
            type: "plan",
            profileLabel: "Prod Analytics",
            environment: "production",
            plan: samplePlan(message.analyze),
          });
        }
      },
    });
  });

  await page.goto(pathToFileURL(harness).href);
  await page.getByRole("heading", { name: "Execution Plan" }).waitFor();
  await page.getByText("EXTERNAL_SORT").waitFor();

  // Trigger Explain Analyze and verify actual metrics + buffers render.
  await page.getByRole("button", { name: "Explain Analyze" }).click();
  await page.getByText("Analyzed").waitFor();

  // Click the SEQ_SCAN warning to jump to node n1 and inspect its buffers.
  await page.getByRole("button", { name: /SEQ_SCAN/ }).click();
  await page.getByText("Shared Read").waitFor();
  await page.getByText("(status = 'open')").waitFor();

  // Switch to Operator Summary and Raw tabs.
  await page.getByRole("tab", { name: /Operator Summary/ }).click();
  await page.getByRole("columnheader", { name: /Self Time/ }).waitFor();
  await page.getByRole("tab", { name: /Raw \(JSON\)/ }).click();
  await page.getByRole("button", { name: "Copy Raw Plan" }).click();

  const outbox = await page.evaluate(() => window.quarryTestOutbox);
  assert.ok(outbox.some((m) => m.type === "rerun" && m.analyze === true));
  assert.ok(outbox.some((m) => m.type === "copyText" && m.label === "raw plan"));

  for (const theme of ["vscode-light", "vscode-dark", "vscode-high-contrast"]) {
    await page.evaluate((themeClass) => {
      document.body.className = themeClass;
    }, theme);
    const scheme = await page.evaluate(() => getComputedStyle(document.body).colorScheme);
    assert.equal(scheme, theme === "vscode-light" ? "light" : "dark");
  }

  assert.deepEqual(failures, []);
  process.stdout.write(`Explain Plan Viewer smoke passed for ${fileURLToPath(bundle)}\n`);
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}
