import test from "node:test";
import assert from "node:assert/strict";
import { ContextLexiconApp } from "../app/src/app/shell.js";

const turn = () => new Promise(resolve => setImmediate(resolve));
function harness(renderers) {
  const previousDocument = globalThis.document, previousLocation = globalThis.location;
  let workspace;
  const make = () => ({ isConnected: false, innerHTML: "", replaceWith(next) { this.isConnected = false; next.isConnected = true; workspace = next; } });
  workspace = make(); workspace.isConnected = true;
  globalThis.document = { createElement: make };
  globalThis.location = { hash: "#/inbox" };
  const app = new ContextLexiconApp({ querySelector: () => workspace }, {}, renderers);
  app.snapshot = {}; app.notify = () => assert.fail("A stale render must not notify");
  return { app, current: () => workspace, restore() { globalThis.document = previousDocument; globalThis.location = previousLocation; } };
}
test("a delayed Inbox query cannot replace a later route or a new Inbox generation", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const h = harness({ inbox: async container => { if (++calls === 1) await pending; container.innerHTML = `inbox ${calls}`; }, graph: container => { container.innerHTML = "graph"; } });
  try {
    h.app.renderRoute(); await turn(); const old = h.current();
    h.app.route = "graph"; h.app.renderRoute(); await turn();
    assert.equal(h.current().innerHTML, "graph"); assert.equal(h.app.isRenderCurrent(old), false);
    h.app.route = "inbox"; h.app.renderRoute(); await turn(); const latest = h.current();
    release(); await turn();
    assert.equal(h.current(), latest); assert.equal(h.current().innerHTML, "inbox 2"); assert.equal(old.isConnected, false);
  } finally { h.restore(); }
});
test("superseded queued renderers do not run and late failures do not replace a route", async () => {
  let reject;
  const pending = new Promise((resolve, fail) => { reject = fail; });
  let inboxCalls = 0;
  const h = harness({ inbox: async () => { inboxCalls++; await pending; }, graph: container => { container.innerHTML = "graph"; } });
  try {
    h.app.renderRoute(); h.app.route = "graph"; h.app.renderRoute(); await turn();
    assert.equal(inboxCalls, 0); assert.equal(h.current().innerHTML, "graph");
    h.app.route = "inbox"; h.app.renderRoute(); await turn();
    h.app.route = "graph"; h.app.renderRoute(); await turn();
    reject(new Error("late query failure")); await turn();
    assert.equal(h.current().innerHTML, "graph");
  } finally { h.restore(); }
});
