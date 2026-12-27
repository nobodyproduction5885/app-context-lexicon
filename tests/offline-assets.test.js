import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createOfflineBuild,
  injectServiceWorkerRevision,
  SERVICE_WORKER_REVISION_TOKEN
} from "../scripts/offline-assets.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "context-lexicon-offline-"));
  await mkdir(join(root, "src", "offline"), { recursive: true });
  await writeFile(join(root, "index.html"), "<!doctype html><script src='./src/main.js'></script>");
  await writeFile(join(root, "src", "main.js"), "console.log('main');\n");
  await writeFile(join(root, "src", "offline", "policy.js"), "self.policy = true;\n");
  await writeFile(join(root, "sw.js"), `const REVISION = "${SERVICE_WORKER_REVISION_TOKEN}";\n`);
  return root;
}

test("offline build manifest is complete, sorted, and excludes generated worker files", async (context) => {
  const root = await fixture();
  context.after(() => rm(root, { recursive: true, force: true }));
  const template = `const REVISION = "${SERVICE_WORKER_REVISION_TOKEN}";\n`;
  const first = await createOfflineBuild({ destination: root, appVersion: "0.1.0", serviceWorkerTemplate: template });
  const second = await createOfflineBuild({ destination: root, appVersion: "0.1.0", serviceWorkerTemplate: template });
  assert.equal(first.revision, second.revision);
  assert.deepEqual(first.manifest.assets, [...first.manifest.assets].sort((left, right) => left.localeCompare(right)));
  assert.ok(first.manifest.assets.includes("./index.html"));
  assert.ok(first.manifest.assets.includes("./src/main.js"));
  assert.ok(first.manifest.assets.includes("./src/offline/policy.js"));
  assert.ok(first.manifest.assets.includes("./version.json"));
  assert.ok(!first.manifest.assets.includes("./sw.js"));
  assert.ok(!first.manifest.assets.includes("./asset-manifest.json"));
});

test("offline revision changes when shell content or worker policy changes", async (context) => {
  const root = await fixture();
  context.after(() => rm(root, { recursive: true, force: true }));
  const template = `const REVISION = "${SERVICE_WORKER_REVISION_TOKEN}";\n`;
  const initial = await createOfflineBuild({ destination: root, appVersion: "0.1.0", serviceWorkerTemplate: template });
  await writeFile(join(root, "src", "main.js"), "console.log('changed');\n");
  const contentChanged = await createOfflineBuild({ destination: root, appVersion: "0.1.0", serviceWorkerTemplate: template });
  const workerChanged = await createOfflineBuild({ destination: root, appVersion: "0.1.0", serviceWorkerTemplate: `${template}// policy change\n` });
  assert.notEqual(initial.revision, contentChanged.revision);
  assert.notEqual(contentChanged.revision, workerChanged.revision);
});

test("service-worker revision injection requires exactly one token", () => {
  assert.equal(
    injectServiceWorkerRevision(`const value = "${SERVICE_WORKER_REVISION_TOKEN}";`, "revision-1"),
    'const value = "revision-1";'
  );
  assert.throws(() => injectServiceWorkerRevision("const value = 1;", "revision-1"), /exactly one/);
  assert.throws(() => injectServiceWorkerRevision(`${SERVICE_WORKER_REVISION_TOKEN} ${SERVICE_WORKER_REVISION_TOKEN}`, "revision-1"), /found 2/);
});
