import test from "node:test";
import assert from "node:assert/strict";
import { DictionaryIntegrationRepository } from "../app/src/data/dictionaryIntegrationRepository.js";

test("Overview uses native counts and only two bounded recent-activity cursors", async () => {
  const reads = [];
  const counts = { "captureItems::": 5000, "captureItems:processingStatus:complete": 100, "captureItems:processingStatus:rejected": 50,
    "glossaryEntries::": 10000, "glossaryEntries:preferredDefinitionVersionId:": 7000, "learningStates:evidenceStatus:untested": 9500 };
  const database = { async runTransaction(names, callback, options) {
    assert.equal(options.mode, "readonly");
    return callback({ count: async (name, index = "", key = "") => counts[`${name}:${index}:${key}`],
      page: async (name, options) => { reads.push({ name, options }); return { records: Array.from({ length: 6 }, (_, i) => ({ id: `${options.prefix[0]}:${i}`, occurredAt: `2026-09-0${i + 1}T00:00:00.000Z`, eventType: options.prefix[0] })) }; } });
  } };
  const result = await new DictionaryIntegrationRepository(database).getOverviewSummary();
  assert.deepEqual({ ...result, recent: undefined }, { backlog: 4850, entries: 10000, defined: 7000, undefined: 3000, untested: 9500, recent: undefined });
  assert.equal(result.recent.length, 6); assert.ok(result.recent[0].occurredAt >= result.recent[5].occurredAt);
  assert.equal(reads.length, 2); assert.ok(reads.every(read => read.options.limit === 6 && read.options.index === "typePage"));
});
test("Library joins only the visible page, preserves canonical IDs, and rejects an unbounded request", async () => {
  const calls = [];
  const database = { async runTransaction(names, callback, options) {
    assert.equal(options.mode, "readonly"); return callback({ getByIndex: async (store, index, key) => {
      calls.push({ store, index, key });
      return store === "glossaryEntries" ? { id: "entry", nodeId: key[0], preferredDefinitionVersionId: null } : { nodeId: key[1], selfLevel: 0, evidenceStatus: "untested" };
    } });
  } };
  const service = new DictionaryIntegrationRepository(database);
  const result = await service.getNodeIndicators([{ id: "node:one", language: "en" }, { id: "node:two", language: "en" }]);
  assert.equal(result.size, 2); assert.equal(result.get("node:two").entry.nodeId, "node:two");
  assert.equal(result.get("node:one").learningState.selfLevel, 0); assert.equal(calls.length, 4);
  await assert.rejects(() => service.getNodeIndicators(Array.from({ length: 52 }, (_, i) => ({ id: `node:${i}` }))), { code: "DICT_LIMIT_PAGE" });
});

test("Library renders the chosen language link and retains every graph column", async () => {
  const { renderLibrary } = await import("../app/src/features/library.js");
  const previousDocument = globalThis.document;
  globalThis.document = { activeElement: null };
  const node = { id: "node:same-id", canonicalLabel: "Sens", normalizedLabel: "sens", kind: "concept", language: "fr", description: "Graph description", tags: [], features: {} };
  const container = { innerHTML: "", contains: () => false, querySelector: () => null };
  const app = { state: {}, snapshot: { nodes: [node], edges: [] }, isRenderCurrent: () => true,
    repository: { database: { get: async () => null, runTransaction: async (names, callback) => callback({ getByIndex: async (store, index, key) => {
      if (store === "learningStates") return null;
      assert.deepEqual(key, [node.id, "fr"]);
      return { id: "entry:fr", nodeId: node.id, language: "fr", preferredDefinitionVersionId: "definition:fr" };
    } }) } } };
  try {
    await renderLibrary(container, app);
    assert.match(container.innerHTML, /#\/dictionary\?node=node%3Asame-id&amp;language=fr/);
    for (const column of ["Term or concept", "Type", "Letters", "Syllables", "Technicality", "Edges", "Definition", "Familiarity / evidence"]) assert.ok(container.innerHTML.includes(`<th>${column}</th>`), column);
    assert.ok(container.innerHTML.includes('id="library-node-node:same-id"'));
  } finally { globalThis.document = previousDocument; }
});
