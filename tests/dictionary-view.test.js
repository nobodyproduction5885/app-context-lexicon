import test from "node:test";
import assert from "node:assert/strict";
import { DictionaryViewRepository } from "../app/src/data/dictionaryViewRepository.js";
import { deriveGlossaryIndexes } from "../app/src/data/storeCatalog.js";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";
const now = Date.parse("2026-09-08T12:00:00.000Z"), recent = "2026-09-01T12:00:00.000Z", old = "2026-01-01T12:00:00.000Z";
const label = i => `${i % 2 ? "Beta" : "Alpha"} shared label ${String(i).padStart(4, "0")}`;
function fixture(count = 16) {
  const seed = { nodes: [], glossaryEntries: [], learningStates: [], captureItems: [], definitionVersions: [], definitionProposals: [], activityEvents: [] };
  for (let i = 0; i < count; i++) {
    const nodeId = `node:${i}`, entryId = `entry:${i}`;
    seed.nodes.push({ id: nodeId, canonicalLabel: label(i), kind: i % 2 ? "lexeme" : "concept", tags: i % 3 ? [] : ["canonical"], status: "accepted" });
    seed.glossaryEntries.push(deriveGlossaryIndexes({ schemaVersion: "context-lexicon.glossary-entry/1.0", id: entryId, nodeId, language: "en", status: "active", favorite: i % 3 === 0,
      personalTags: i % 4 ? [] : ["personal"], preferredDefinitionVersionId: i % 2 ? null : `version:${i}`, createdAt: old, updatedAt: old }, label(i)));
    if (i !== 0) seed.learningStates.push({ id: `state:${i}`, learnerProfileId: "learner:default", nodeId, selfLevel: i % 6, evidenceStatus: "untested" });
    seed.captureItems.push({ id: `capture:${i}`, nodeId, createdAt: i % 3 ? old : recent });
    if (i % 4 === 0) seed.captureItems.push({ id: `repeat:${i}`, nodeId, createdAt: recent });
    if (i % 2 === 0) seed.definitionVersions.push({ id: `version:${i}`, glossaryEntryId: entryId, nodeId, versionNumber: 1, createdAt: i % 4 ? old : recent });
    if (i % 5 === 0) seed.definitionProposals.push({ id: `proposal:${i}`, nodeId, reviewStatus: "deferred", payload: { ambiguityNotes: ["Which sense?"] } });
  }
  const db = new DictionaryMemoryDatabase(seed), repo = new DictionaryViewRepository(db, { clock: () => now });
  return { db, repo };
}
async function all(repo, options) {
  let cursor = null;
  const result = [];
  do { const page = await repo.getPage({ ...options, cursor }); result.push(...page.records); cursor = page.nextCursor; assert.ok(page.scanned <= 250); } while (cursor);
  assert.equal(new Set(result.map(x => x.entry.id)).size, result.length);
  return result;
}

test("Dictionary contains search, A-Z and canonical/personal filters preserve stable complete pagination", async () => {
  const { db, repo } = fixture(300);
  const selected = await all(repo, { query: "shared label", letter: "b", kind: "lexeme", canonicalTag: "canonical", selfLevel: 3, limit: 7 });
  const expected = Array.from({ length: 300 }, (_, i) => i).filter(i => i % 2 && i % 3 === 0 && i % 6 === 3).map(i => `entry:${i}`).sort();
  assert.deepEqual(selected.map(x => x.entry.id).sort(), expected);
  const personal = await all(repo, { personalTag: "personal", favorite: true, limit: 7 });
  assert.equal(personal.length, 25);
  assert.ok(personal.every(x => x.entry.personalTags.includes("personal") && x.entry.favorite));
  assert.ok(db.queryReads.every(read => read.opens === 1 && read.reads <= 250));
  assert.deepEqual(db.getAllReads, []);
});

test("joined-filter cursor rejects changed filters and sparse continuation never omits a match", async () => {
  const { repo } = fixture(300);
  const first = await repo.getPage({ canonicalTag: "canonical", limit: 3 });
  await assert.rejects(() => repo.getPage({ canonicalTag: "changed", limit: 3, cursor: first.nextCursor }), { code: "DICT_CONFLICT_CURSOR" });
  await assert.rejects(() => repo.getPage({ selfLevel: 0, limit: 3, cursor: first.nextCursor }), { code: "DICT_CONFLICT_CURSOR" });
  const absent = await repo.getPage({ canonicalTag: "absent", limit: 50 });
  assert.equal(absent.records.length, 0); assert.equal(absent.scanned, 250); assert.ok(absent.nextCursor);
  assert.equal((await repo.getPage({ canonicalTag: "absent", limit: 50, cursor: absent.nextCursor })).scanned, 50);
});

test("untested includes absent learner state; self-level zero is distinct from no selection", async () => {
  const { repo } = fixture();
  assert.equal((await all(repo, { evidenceStatus: "untested" })).length, 16);
  const zero = await all(repo, { selfLevel: 0 });
  assert.deepEqual(zero.map(x => x.node.id).sort(), ["node:12", "node:6"]);
  for (let level = 1; level <= 5; level++) assert.ok((await all(repo, { selfLevel: level })).every(x => x.learningState.selfLevel === level));
  assert.ok((await all(repo, { missingDefinition: true })).every(x => !x.definition));
});

test("recent capture uses capture time; latest accepted nonpreferred version defines recency", async () => {
  const { db, repo } = fixture();
  db.stores.activityEvents.set("event:noise", { id: "event:noise", nodeId: "node:1", occurredAt: recent, eventType: "self_level_selected" });
  db.stores.definitionVersions.set("version:revisit", { id: "version:revisit", nodeId: "node:2", glossaryEntryId: "entry:2", versionNumber: 2, createdAt: recent });
  db.stores.captureItems.set("capture:future", { id: "capture:future", nodeId: "node:1", createdAt: "2099-01-01T00:00:00.000Z" });
  const captured = await all(repo, { recentlyCaptured: true });
  assert.ok(captured.every(x => x.node.id !== "node:1"));
  assert.ok(captured.some(x => x.node.id === "node:4"));
  assert.ok((await all(repo, { recentlyDefined: true })).some(x => x.node.id === "node:2"));
  assert.equal((await repo.getEntry("node:2")).definition.id, "version:2");
  assert.ok((await all(repo, { repeatedEncounter: true })).every(x => x.encounterCount >= 2));
});

test("unresolved ambiguity requires a live proposal; accepted and rejected notes do not count", async () => {
  const { db, repo } = fixture();
  db.stores.definitionProposals.get("proposal:0").reviewStatus = "accepted";
  db.stores.definitionProposals.get("proposal:5").reviewStatus = "rejected";
  db.stores.definitionProposals.set("proposal:empty", { id: "proposal:empty", nodeId: "node:1", reviewStatus: "pending-review", payload: { ambiguityNotes: [] } });
  const ambiguous = await all(repo, { unresolvedAmbiguity: true });
  assert.deepEqual(ambiguous.map(x => x.node.id).sort(), ["node:10", "node:15"]);
  assert.ok(db.queryReads.filter(x => x.store === "definitionProposals").every(x => x.reads <= 1));
});

test("stable canonical-ID lookup handles non-English entries and rejects missing identities", async () => {
  const { db, repo } = fixture();
  db.stores.glossaryEntries.get("entry:1").language = "fr";
  assert.equal((await repo.getEntry("node:1")).entry.language, "fr");
  assert.equal((await repo.getEntry("node:1", "fr")).node.id, "node:1");
  assert.equal(await repo.getEntry("node:1", "en"), null);
  assert.equal(await repo.getEntry("absent"), null);
});

test("Dictionary filter boundary fails closed for malformed and undeclared filters", async () => {
  const { repo } = fixture();
  for (const filters of [{ query: {} }, { query: "x".repeat(513) }, { letter: "ab" }, { evidenceStatus: "tested" }, { selfLevel: -1 }, { selfLevel: 6 }, { recentlyCaptured: 1 }, { unknown: true }, { limit: 251 }]) await assert.rejects(() => repo.getPage(filters));
});


test("Dictionary async render generation prevents same-route search races and navigation repaint", async () => {
  const { renderDictionary } = await import("../app/src/features/dictionary.js");
  const oldDocument = globalThis.document, oldLocation = globalThis.location;
  globalThis.document = { activeElement: null };
  globalThis.location = { hash: "#/dictionary", href: "http://localhost/#/dictionary" };
  const container = { isConnected: true, innerHTML: "", contains: () => false, querySelector: () => null, querySelectorAll: () => [] };
  const waiting = [];
  let active = true;
  const app = { snapshot: { nodes: [], edges: [] }, state: { dictionaryViewRepository: { getPage: () => new Promise(resolve => waiting.push(resolve)) } }, isRenderCurrent: () => active };
  const empty = { records: [], nextCursor: null, scanned: 0 };
  try {
    const slow = renderDictionary(container, app);
    app.state.dictionaryFilters.query = "new search";
    const fast = renderDictionary(container, app);
    waiting[1](empty); await fast;
    const latest = container.innerHTML;
    assert.match(latest, /new search/);
    waiting[0]({ ...empty, scanned: 123 }); await slow;
    assert.equal(container.innerHTML, latest);
    const navigation = renderDictionary(container, app);
    active = false; container.innerHTML = "Graph Explorer";
    waiting[2](empty); await navigation;
    assert.equal(container.innerHTML, "Graph Explorer");
  } finally {
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
  }
});


test("Dictionary row-cell selection preserves the language-qualified canonical-ID link", async () => {
  const { renderDictionary } = await import("../app/src/features/dictionary.js");
  const oldDocument = globalThis.document, oldLocation = globalThis.location;
  globalThis.document = { activeElement: null };
  globalThis.location = { hash: "#/dictionary", href: "http://localhost/#/dictionary" };
  const node = { id: "node:shared-sense", canonicalLabel: "Shared sense", kind: "concept" };
  const record = { node, entry: { id: "entry:french", nodeId: node.id, language: "fr", personalTags: [], favorite: false }, definition: null, learningState: null, encounterCount: 0, lastEncounteredAt: null };
  const container = { isConnected: true, innerHTML: "", contains: () => false, querySelector: () => null, querySelectorAll: () => [] };
  const app = { repository: { practice: { familiarity: async () => null, getQuestionPage: async () => ({records:[]}) } }, snapshot: { nodes: [node], edges: [] }, state: { dictionaryViewRepository: { getPage: async () => ({ records: [record], nextCursor: null, scanned: 1 }), getEntry: async () => null } }, isRenderCurrent: () => true };
  try {
    await renderDictionary(container, app);
    // Model the browser-decoded href from the actual rendered row, then click
    // a non-link cell. This exercises the same dispatcher used by pointer input.
    const href = container.innerHTML.match(/href="([^"]*language=fr)"/)[1].replaceAll("&amp;", "&");
    const row = { dataset: { dictionaryNode: node.id }, querySelector: () => ({ getAttribute: () => href }) };
    await container.onclick({ target: { closest: selector => selector === "[data-dictionary-node]" ? row : null } });
    assert.equal(globalThis.location.hash, "#/dictionary?node=node%3Ashared-sense&language=fr");
    assert.equal(app.state.dictionarySelectedNodeId, node.id);
  } finally {
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
  }
});


async function renderDictionaryDetailFixture({ canonicalTags = [], personalTags = [], canonicalLabel = "Rendering fixture", learningState = null } = {}) {
  const { renderDictionary } = await import("../app/src/features/dictionary.js");
  const oldDocument = globalThis.document, oldLocation = globalThis.location;
  globalThis.document = { activeElement: null };
  globalThis.location = { hash: "#/dictionary?node=node%3Arendering", href: "http://localhost/#/dictionary?node=node%3Arendering" };
  const node = { id: "node:rendering", canonicalLabel, normalizedLabel: canonicalLabel.toLowerCase(), kind: "concept", tags: canonicalTags };
  const entry = { id: "entry:rendering", nodeId: node.id, language: "en", personalTags, favorite: false, status: "active", preferredDefinitionVersionId: null };
  const detail = { node, entry, definition: null, learningState, encounterCount: 0, lastEncounteredAt: null, history: [], activity: [] };
  const container = { isConnected: true, innerHTML: "", contains: () => false, querySelector: () => null, querySelectorAll: () => [] };
  const app = { repository: { practice: { familiarity: async () => null, getQuestionPage: async () => ({records:[]}) } }, snapshot: { nodes: [node], edges: [] }, state: { dictionaryViewRepository: {
    getPage: async () => ({ records: [detail], nextCursor: null, scanned: 1 }), getEntry: async () => detail
  } }, isRenderCurrent: () => true };
  try {
    await renderDictionary(container, app);
    return container.innerHTML;
  } finally {
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
  }
}

for (const { name, canonicalTags, personalTags, expected } of [
  { name: "canonical only", canonicalTags: ["canonical"], personalTags: [], expected: '<span class="badge blue">canonical</span>' },
  { name: "personal only", canonicalTags: [], personalTags: ["personal"], expected: '<span class="badge ">personal</span>' },
  { name: "both", canonicalTags: ["canonical"], personalTags: ["personal"], expected: '<span class="badge blue">canonical</span><span class="badge ">personal</span>' },
  { name: "neither", canonicalTags: [], personalTags: [], expected: '<span class="muted">No tags</span>' }
]) test("Dictionary detail tags use the combined canonical and personal inventory: " + name, async () => {
  const html = await renderDictionaryDetailFixture({ canonicalTags, personalTags });
  const tags = html.match(/<span class="field-label">Tags<\/span><div class="tag-list mt-2">([\s\S]*?)<\/div><\/div>/);
  assert.ok(tags, "The Dictionary detail includes its tag inventory.");
  assert.equal(tags[1], expected);
});

test("Dictionary detail preserves Unicode, escapes tag text, and displays the missing-learning badge", async () => {
  const html = await renderDictionaryDetailFixture({ canonicalLabel: "Caf\u00e9 \u2014 \u9053", canonicalTags: ["M\u00e9decine <canon>"], personalTags: ["\u5b66\u7fd2 & notes"] });
  assert.ok(html.includes("<h2>Caf\u00e9 \u2014 \u9053</h2>"));
  assert.ok(html.includes('<span class="badge ">Self \u2014 \u00b7 Untested</span>'));
  assert.ok(html.includes('<span class="badge blue">M\u00e9decine &lt;canon&gt;</span>'));
  assert.ok(html.includes('<span class="badge ">\u5b66\u7fd2 &amp; notes</span>'));
  assert.ok(!html.includes("\ufffd"));
  assert.ok(!html.includes("No tags"));
});

test("Dictionary source decodes as strict UTF-8 and round-trips every byte without replacement", async () => {
  const { readFile } = await import("node:fs/promises");
  const bytes = await readFile(new URL("../app/src/features/dictionary.js", import.meta.url));
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  assert.ok(!source.includes("\ufffd"));
  assert.deepEqual(Buffer.from(source, "utf8"), bytes);
});
