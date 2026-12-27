import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("complete verification requires the large-import browser workflow", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const workflow = await readFile(new URL("../scripts/import-performance-smoke.mjs", import.meta.url), "utf8");
  assert.equal(packageJson.scripts["test:import-performance"], "node scripts/import-performance-smoke.mjs");
  assert.equal(packageJson.scripts["benchmark:duplicates"], "node scripts/benchmark-duplicate-analysis.mjs");
  assert.equal(packageJson.scripts["benchmark:duplicates:quick"], "node scripts/benchmark-duplicate-analysis.mjs --quick --enforce");
  assert.match(packageJson.scripts.verify, /npm run test:import-performance/);
  const defaultPort = Number(workflow.match(/IMPORT_PERFORMANCE_PORT \?\? (\d+)/)?.[1]);
  assert.equal(defaultPort, 4191);
  try {
    await fetch(`http://127.0.0.1:${defaultPort}/__health`);
  } catch (error) {
    assert.doesNotMatch(`${error.message} ${error.cause?.message ?? ""}`, /bad port/i);
  }
  const stateExpression = workflow.slice(workflow.indexOf("const state = await evaluate"), workflow.indexOf("responsivePolls +="));
  assert.doesNotMatch(stateExpression, /\}\)\(\)/);
  assert.match(workflow, /const cancelled = await evaluate\(client, `\(\(\) => \{/);
  assert.match(workflow, /__cancelHeartbeat = 0;[\s\S]*?return true;\s*\}\)\(\)`\);/);
  assert.match(workflow, /__cancelHeartbeatTimer/);
});
