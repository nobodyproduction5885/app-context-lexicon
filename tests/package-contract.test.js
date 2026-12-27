import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));

test("verify retains the required production import and pack browser safety gate", async () => {
  const manifest = JSON.parse(await readFile(packagePath, "utf8"));
  assert.equal(manifest.scripts["test:browser-import-safety"], "node scripts/browser-import-safety.mjs");
  assert.equal(manifest.scripts["test:service-worker-lifecycle"], "node scripts/service-worker-lifecycle-smoke.mjs");
  assert.match(manifest.scripts.verify, /npm run test:browser-import-safety/);
  assert.match(manifest.scripts.verify, /npm run test:service-worker-lifecycle/);
});
