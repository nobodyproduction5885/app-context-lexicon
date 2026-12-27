import test from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import {
  cacheControlFor,
  isNavigationRequest,
  mimeTypeFor,
  requestPathname,
  safeRequestPath
} from "../scripts/server-policy.mjs";

const root = resolve("test-server-root");

test("server path policy preserves safe application assets", () => {
  assert.equal(safeRequestPath(root, "/src/main.js"), join(root, "src", "main.js"));
  assert.equal(safeRequestPath(root, "/"), join(root, "index.html"));
});

test("only extensionless HTML requests are navigation fallbacks", () => {
  const html = { method: "GET", url: "/deep-link", headers: { accept: "text/html,application/xhtml+xml" } };
  assert.equal(isNavigationRequest(html), true);
  assert.equal(isNavigationRequest({ ...html, url: "/missing.js" }), false);
  assert.equal(isNavigationRequest({ ...html, headers: { accept: "application/json" } }), false);
  assert.equal(isNavigationRequest({ ...html, method: "POST" }), false);
});

test("server MIME and cache policies keep worker metadata revalidated", () => {
  assert.equal(requestPathname("/route?x=1"), "/route");
  assert.equal(mimeTypeFor("file.js"), "text/javascript; charset=utf-8");
  assert.equal(mimeTypeFor("file.jsonl"), "application/x-ndjson; charset=utf-8");
  assert.equal(cacheControlFor("/sw.js", true), "no-cache");
  assert.equal(cacheControlFor("/asset-manifest.json", true), "no-cache");
  assert.equal(cacheControlFor("/src/main.js", true), "public, max-age=0, must-revalidate");
  assert.equal(cacheControlFor("/src/main.js", false), "no-store");
});
