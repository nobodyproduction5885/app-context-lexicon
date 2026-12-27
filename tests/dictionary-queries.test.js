import test from "node:test";
import assert from "node:assert/strict";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";
import { DictionaryRepository } from "../app/src/data/dictionaryRepository.js";
import { LearningRepository } from "../app/src/data/learningRepository.js";
import { deriveGlossaryIndexes } from "../app/src/data/storeCatalog.js";
import { clock, timestamp } from "./helpers/dictionaryFixtures.js";
const padded = number => String(number).padStart(6, "0");
function glossary(i) {
  return deriveGlossaryIndexes({ schemaVersion: "context-lexicon.glossary-entry/1.0", id: "entry:" + padded(i), nodeId: "node:" + i,
    language: i % 2 ? "fr" : "en", preferredDefinitionVersionId: null, status: "active", personalTags: i % 3 ? [] : ["tag"],
    favorite: i % 2 === 0, createdAt: timestamp, updatedAt: timestamp }, "same label");
}
test("compound glossary cursors read at most 250 records, tie-break by ID, and survive insertion", async () => {
  const db = new DictionaryMemoryDatabase({ glossaryEntries: Array.from({ length: 10_000 }, (_, i) => glossary(i)) });
  const repo = new DictionaryRepository(db, { clock });
  const first = await repo.getDictionaryPage();
  assert.equal(first.records.length, 50); assert.equal(db.queryReads.at(-1).reads, 50);
  db.stores.glossaryEntries.set("entry:000020a", { ...glossary(20), id: "entry:000020a" });
  const next = await repo.getDictionaryPage({ cursor: first.nextCursor });
  assert.equal(next.records[0].id, "entry:000050"); assert.equal(new Set([...first.records, ...next.records].map(x => x.id)).size, 100);
  const filtered = await repo.getDictionaryPage({ language: "en", tag: "absent" });
  assert.equal(filtered.records.length, 0); assert.equal(filtered.visited, 250); assert.ok(filtered.nextCursor);
  const favorites = await repo.getDictionaryPage({ favorite: true, limit: 250 });
  assert.equal(favorites.records.length, 250); assert.ok(favorites.records.every(x => x.favorite && !Object.hasOwn(x, "favoriteRank")));
  assert.ok(db.queryReads.every(e => e.opens === 1 && e.reads <= 250 && e.continues <= 249)); assert.deepEqual(db.getAllReads, []);
  await assert.rejects(() => repo.getDictionaryPage({ limit: 251 }), { code: "DICT_LIMIT_PAGE" });
  await assert.rejects(() => repo.getDictionaryPage({ language: "en", cursor: first.nextCursor }), { code: "DICT_CONFLICT_CURSOR" });
  const narrowed = await repo.getDictionaryPage({ query: "same" });
  await assert.rejects(() => repo.getDictionaryPage({ query: "same", cursor: { ...narrowed.nextCursor, key: ["aaaa", "entry:1"] } }), { code: "DICT_CONFLICT_CURSOR" });
});
test("capture prefix queries and definition histories remain bounded with tied sort keys", async () => {
  const db = new DictionaryMemoryDatabase({
    captureItems: Array.from({ length: 5000 }, (_, i) => ({ id: "capture:" + padded(i), batchId: "batch:one", normalizedCandidate: i % 2 ? "alpha term" : "beta term", processingStatus: "captured", createdAt: timestamp })),
    definitionVersions: Array.from({ length: 600 }, (_, i) => ({ id: "version:" + padded(i), glossaryEntryId: "entry:one", versionNumber: i + 1 }))
  });
  const repo = new DictionaryRepository(db, { clock });
  const page = await repo.getCapturePage({ query: "alpha", limit: 250 });
  assert.equal(page.records.length, 250); assert.ok(page.records.every(x => x.normalizedCandidate.startsWith("alpha")));
  const next = await repo.getCapturePage({ query: "alpha", cursor: page.nextCursor, limit: 250 });
  assert.equal(new Set([...page.records, ...next.records].map(x => x.id)).size, 500);
  const history = await repo.getDefinitionHistory("entry:one");
  assert.equal(history.records[0].versionNumber, 600);
  assert.equal((await repo.getDefinitionHistory("entry:one", { cursor: history.nextCursor })).records[0].versionNumber, 550);
  assert.ok(db.queryReads.every(e => e.reads <= 250)); assert.deepEqual(db.getAllReads, []);
});
test("100000 activity records use a single bounded index cursor and never getAll", async () => {
  const db = new DictionaryMemoryDatabase({ activityEvents: Array.from({ length: 100_000 }, (_, i) => ({ id: "event:" + padded(i), nodeId: "node:" + i % 5,
    learnerProfileId: "learner:default", eventType: "self_level_selected", occurredAt: timestamp })) });
  const repo = new LearningRepository(db, { clock });
  const page = await repo.getActivityEventPage({ nodeId: "node:1" });
  assert.equal(page.records.length, 50); assert.equal(db.queryReads.at(-1).reads, 50);
  const next = await repo.getActivityEventPage({ nodeId: "node:1", cursor: page.nextCursor });
  assert.equal(new Set([...page.records, ...next.records].map(x => x.id)).size, 100);
  assert.deepEqual(db.getAllReads, []);
});
