import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

async function loadPolicy() {
  const source = await readFile(new URL("../app/src/offline/policy.js", import.meta.url), "utf8");
  const context = { self: {}, URL };
  vm.runInNewContext(source, context, { filename: "policy.js" });
  return context.self.ContextLexiconOfflinePolicy;
}

function request(overrides = {}) {
  return {
    method: "GET",
    url: "https://example.test/app/src/main.js",
    mode: "cors",
    destination: "script",
    cache: "default",
    ...overrides
  };
}

test("offline policy separates navigation, asset, network-only, and ignored requests", async () => {
  const policy = await loadPolicy();
  const scope = "https://example.test/app/";
  assert.equal(policy.classifyRequest(request({ url: "https://example.test/app/dashboard", mode: "navigate", destination: "document" }), scope), "navigation");
  assert.equal(policy.classifyRequest(request(), scope), "asset");
  assert.equal(policy.classifyRequest(request({ url: "https://example.test/app/version.json", cache: "no-store", destination: "" }), scope), "network-only");
  assert.equal(policy.classifyRequest(request({ url: "https://example.test/app/asset-manifest.json", destination: "" }), scope), "network-only");
  assert.equal(policy.classifyRequest(request({ url: "https://example.test/app/__health", destination: "" }), scope), "network-only");
  assert.equal(policy.classifyRequest(request({ url: "https://example.test/app/sw.js", destination: "worker" }), scope), "network-only");
  assert.equal(policy.classifyRequest(request({ method: "POST" }), scope), "ignore");
  assert.equal(policy.classifyRequest(request({ url: "https://other.test/app/main.js" }), scope), "ignore");
  assert.equal(policy.classifyRequest(request({ url: "https://example.test/outside/main.js" }), scope), "ignore");
});

test("offline policy caches only successful same-runtime responses", async () => {
  const policy = await loadPolicy();
  const response = (overrides = {}) => ({
    ok: true,
    type: "basic",
    headers: { get: () => "public, max-age=0" },
    ...overrides
  });
  assert.equal(policy.responseCanBeCached(response()), true);
  assert.equal(policy.responseCanBeCached(response({ ok: false })), false);
  assert.equal(policy.responseCanBeCached(response({ type: "cors" })), false);
  assert.equal(policy.responseCanBeCached(response({ headers: { get: () => "no-store" } })), false);
});

test("offline manifest validation rejects unsafe, repeated, and mismatched entries", async () => {
  const policy = await loadPolicy();
  const valid = {
    schemaVersion: policy.MANIFEST_SCHEMA,
    revision: "0.1.0-abc123",
    navigationFallback: "./index.html",
    assets: ["./index.html", "./src/main.js"]
  };
  assert.deepEqual([...policy.validateManifest(valid, valid.revision).assets], valid.assets);
  assert.throws(() => policy.validateManifest({ ...valid, revision: "other" }, valid.revision), /does not match/);
  assert.throws(() => policy.validateManifest({ ...valid, assets: ["./index.html", "./index.html"] }), /repeats/);
  assert.throws(() => policy.validateManifest({ ...valid, assets: ["./index.html", "../secret"] }), /unsafe/);
  assert.throws(() => policy.validateManifest({ ...valid, navigationFallback: "./missing.html" }), /must be part/);
});

test("cache names are namespaced and revision constrained", async () => {
  const policy = await loadPolicy();
  assert.equal(policy.cacheName("0.1.0-deadbeef"), "context-lexicon-shell-0.1.0-deadbeef");
  assert.throws(() => policy.cacheName("../bad"), /Invalid/);
  assert.throws(() => policy.cacheName(""), /Invalid/);
});
