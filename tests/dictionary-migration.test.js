import test from "node:test";
import assert from "node:assert/strict";
import { BrowserDatabase, DATABASE_VERSION, STORE_NAMES } from "../app/src/data/db.js";
import { ALL_TRANSACTIONAL_STORES, FOUNDATION_INDEXES } from "../app/src/data/storeCatalog.js";
import { migrateDictionaryData, FOUNDATION_MIGRATION_KEY } from "../app/src/data/migrations/indexedDbV2.js";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";
import { clock } from "./helpers/dictionaryFixtures.js";
import { CURATION_STORES } from "../app/src/domain/curationContracts.js";
import { PRACTICE_STORES, PRACTICE_INDEXES } from "../app/src/data/practiceStoreCatalog.js";
import { PROGRESS_STORES, PROGRESS_INDEXES, PROGRESS_SOURCE_INDEXES } from "../app/src/data/progressStoreCatalog.js";
function schemaFactory(version = 0, { blocked = false } = {}) {
  const names = (version >= 2 ? ALL_TRANSACTIONAL_STORES : STORE_NAMES).filter(name => (version >= 6 || !PROGRESS_STORES.includes(name)) && (version >= 5 || !CURATION_STORES.includes(name)) && (version >= 4 || !PRACTICE_STORES.includes(name)));
  const state = { version, stores: new Map(version ? names.map(name => [name, { records: new Map([["old:" + name, { id: "old:" + name, unchanged: name }]]), indexes: new Map(version >= 2 ? ([...FOUNDATION_INDEXES[name] ?? [], ...(version >= 4 ? PRACTICE_INDEXES[name] ?? [] : [])]).filter(index => version >= 3 || !(name === "captureItems" && index.name === "nodePage") && index.name !== "ambiguityPage").map(index => [index.name, { keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry }]) : []) }]) : []), closed: false };
  const factory = { state, open(name, requestedVersion) {
    const request = {}, old = structuredClone(state);
    queueMicrotask(() => {
      if (blocked) { request.onblocked(); return; }
      if (state.version > requestedVersion) { request.error = { name: "VersionError" }; request.onerror(); return; }
      let aborted = false;
      const store = name => ({ indexNames: { contains: key => state.stores.get(name).indexes.has(key) },
        createIndex: (index, keyPath, options) => state.stores.get(name).indexes.set(index, { keyPath, ...options }),
        put: value => state.stores.get(name).records.set(value.id, value) });
      request.result = { version: requestedVersion, objectStoreNames: { contains: name => state.stores.has(name) },
        createObjectStore: name => { state.stores.set(name, { records: new Map(), indexes: new Map() }); return store(name); }, close: () => { state.closed = true; } };
      request.transaction = { objectStore: store, abort: () => { aborted = true; } };
      if (state.version < requestedVersion) request.onupgradeneeded({ oldVersion: state.version });
      if (aborted) { state.stores = old.stores; state.version = old.version; request.onerror(); }
      else { state.version = requestedVersion; request.onsuccess(); }
    });
    return request;
  } };
  return factory;
}
test("clean and populated version-1 schema upgrades create the exact additive store catalog and indexes", async () => {
  for (const version of [0, 1]) {
    const factory = schemaFactory(version), before = structuredClone(factory.state.stores);
    const db = new BrowserDatabase("fixture", { indexedDB: factory, clock });
    await db.open(); assert.equal(factory.state.version, DATABASE_VERSION); assert.equal(DATABASE_VERSION, 6);
    assert.deepEqual([...factory.state.stores.keys()].sort(), [...ALL_TRANSACTIONAL_STORES].sort());
    for (const [name, indexes] of Object.entries(FOUNDATION_INDEXES)) for (const index of indexes)
      assert.deepEqual(factory.state.stores.get(name).indexes.get(index.name), { keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry });
    for (const [name, old] of before) for (const [id, record] of old.records) assert.deepEqual(factory.state.stores.get(name).records.get(id), record);
    assert.equal(factory.state.stores.get("settings").records.get(FOUNDATION_MIGRATION_KEY).status, "pending");
    assert.equal(FOUNDATION_INDEXES.glossaryEntries.find(x => x.name === "favoriteRank").keyPath, "favoriteRank");
    assert.deepEqual(FOUNDATION_INDEXES.learningStates.find(x => x.name === "learnerNodeKey").keyPath, ["learnerProfileId", "nodeId"]);
    db.database.onversionchange(); assert.equal(factory.state.closed, true);
  }
});
test("schema-stage failures abort the entire version-change transaction and retain version 1", async () => {
  for (const stage of ["store", "index", "schema-marker"]) {
    const factory = schemaFactory(1), before = structuredClone(factory.state);
    const db = new BrowserDatabase("fixture", { indexedDB: factory, clock, upgradeInjection: current => { if (stage === current) throw new Error("fixture failure"); } });
    await assert.rejects(() => db.open(), { code: "DICT_MIGRATION_ABORTED" });
    assert.deepEqual(factory.state, before);
    db.options.upgradeInjection = () => {}; await db.open(); assert.equal(factory.state.version, DATABASE_VERSION);
  }
});
test("blocked upgrades and unsupported future versions retain data and return safe recovery instructions", async () => {
  const factory = schemaFactory(1, { blocked: true }), before = structuredClone(factory.state);
  await assert.rejects(() => new BrowserDatabase("blocked", { indexedDB: factory }).open(), error => error.code === "DICT_MIGRATION_BLOCKED" && /Close other Context Lexicon/.test(error.message));
  assert.deepEqual(factory.state, before);
  await assert.rejects(() => new BrowserDatabase("future", { indexedDB: schemaFactory(DATABASE_VERSION + 1) }).open(), { code: "DICT_MIGRATION_UNSUPPORTED_VERSION" });
});
test("post-open failure retains schema 2, rolls back data changes and records an idempotent retry", async () => {
  const entry = { id: "entry", nodeId: "node", favorite: true, personalTags: ["tag"], favoriteRank: 0, sortLabel: "stale" };
  const db = new DictionaryMemoryDatabase({ nodes: [{ id: "node", canonicalLabel: "Updated" }], glossaryEntries: [entry] });
  const nodes = await db.getAll("nodes");
  await assert.rejects(() => migrateDictionaryData(db, { clock, inject: stage => { if (stage === "post-open-record") throw new Error("data failure"); } }), { code: "DICT_MIGRATION_POST_OPEN_FAILED" });
  assert.deepEqual(await db.get("glossaryEntries", "entry"), entry);
  const failed = await db.get("settings", FOUNDATION_MIGRATION_KEY); assert.equal(failed.toVersion, 2); assert.equal(failed.status, "failed");
  const complete = await migrateDictionaryData(db, { clock }); assert.equal(complete.attempts, 2); assert.equal(complete.status, "complete");
  const derived = await db.get("glossaryEntries", "entry"); assert.equal(derived.favoriteRank, 1); assert.equal(derived.sortLabel, "updated");
  const before = db.digest(); await migrateDictionaryData(db, { clock }); assert.equal(db.digest(), before); assert.deepEqual(await db.getAll("nodes"), nodes);
});


test("index-only version-2 upgrade preserves every record and the completed foundation marker", async () => {
  const factory = schemaFactory(2);
  const marker = { id: FOUNDATION_MIGRATION_KEY, status: "complete", attempts: 1, toVersion: 2 };
  factory.state.stores.get("settings").records.set(marker.id, marker);
  const before = structuredClone(factory.state.stores);
  const db = new BrowserDatabase("v2-fixture", { indexedDB: factory, clock });
  await db.open();
  assert.equal(factory.state.version, DATABASE_VERSION);
  for (const [name, state] of before) assert.deepEqual(factory.state.stores.get(name).records, state.records);
  assert.ok(factory.state.stores.get("captureItems").indexes.has("nodePage"));
  assert.ok(factory.state.stores.get("definitionProposals").indexes.has("ambiguityPage"));
});

test("version-3 index failure rolls back to unchanged version 2 and retries without data migration", async () => {
  const factory = schemaFactory(2), before = structuredClone(factory.state);
  const db = new BrowserDatabase("v2-abort", { indexedDB: factory, upgradeInjection: stage => { if (stage === "dictionary-view-index") throw new Error("index failure"); } });
  await assert.rejects(() => db.open(), { code: "DICT_MIGRATION_ABORTED" });
  assert.deepEqual(factory.state, before);
  db.options.upgradeInjection = () => {};
  await db.open();
  assert.equal(factory.state.version, DATABASE_VERSION);
  for (const [name, state] of before.stores) assert.deepEqual(factory.state.stores.get(name).records, state.records);
});

test("version-3 Practice migration preserves every prior byte and rolls back either new schema stage", async () => {
  for (const stage of [null,"practice-store","practice-index"]) {
    const factory=schemaFactory(3),before=structuredClone(factory.state);
    const db=new BrowserDatabase("practice-v3",{indexedDB:factory,upgradeInjection:current=>{if(stage===current)throw new Error("injected");}});
    if(stage) {await assert.rejects(()=>db.open(),{code:"DICT_MIGRATION_ABORTED"});assert.deepEqual(factory.state,before);db.options.upgradeInjection=()=>{};}
    await db.open();assert.equal(factory.state.version,DATABASE_VERSION);
    for(const [name,store] of before.stores) assert.deepEqual(factory.state.stores.get(name).records,store.records);
    assert.equal(factory.state.stores.size,ALL_TRANSACTIONAL_STORES.length);
  }
});

test("version-4 curation migration is additive and abort/retry preserves all 25 stores exactly", async () => {
  for (const stage of [null, "curation-store", "curation-schema-ready"]) {
    const factory = schemaFactory(4), before = structuredClone(factory.state);
    assert.equal(before.stores.size, 25);
    const db = new BrowserDatabase("curation-v4", { indexedDB: factory, upgradeInjection: point => { if (point === stage) throw new Error("interrupted upgrade"); } });
    if (stage) { await assert.rejects(() => db.open(), { code: "DICT_MIGRATION_ABORTED" }); assert.deepEqual(factory.state, before); db.options.upgradeInjection = () => {}; }
    await db.open(); assert.equal(factory.state.version, DATABASE_VERSION); assert.equal(factory.state.stores.size, ALL_TRANSACTIONAL_STORES.length);
    for (const [name, store] of before.stores) {
      assert.deepEqual(factory.state.stores.get(name).records, store.records);
      for (const [key, value] of store.indexes) assert.deepEqual(factory.state.stores.get(name).indexes.get(key), value);
    }
    for (const name of CURATION_STORES) assert.equal(factory.state.stores.get(name).records.size, 0);
  }
});

test("version-5 Progress upgrade is additive, aborts each schema stage, preserves markers, and retries", async () => {
  for (const stage of [null, "progress-store", "progress-index", "progress-source-index", "progress-schema-ready"]) {
    const factory = schemaFactory(5), before = structuredClone(factory.state);
    const db = new BrowserDatabase("progress-v5", { indexedDB: factory, upgradeInjection: point => { if (point === stage) throw new Error("Progress migration interrupted"); } });
    if (stage) { await assert.rejects(() => db.open(), { code: "DICT_MIGRATION_ABORTED" }); assert.deepEqual(factory.state, before); db.options.upgradeInjection = () => {}; }
    await db.open(); assert.equal(factory.state.version, 6); assert.equal(factory.state.stores.size, 36);
    for (const [name, old] of before.stores) {
      assert.deepEqual(factory.state.stores.get(name).records, old.records);
      for (const [key, value] of old.indexes) assert.deepEqual(factory.state.stores.get(name).indexes.get(key), value);
    }
    for (const name of PROGRESS_STORES) assert.equal(factory.state.stores.get(name).records.size, 0);
    for (const [name, indexes] of Object.entries({ ...PROGRESS_INDEXES, ...PROGRESS_SOURCE_INDEXES })) for (const index of indexes)
      assert.deepEqual(factory.state.stores.get(name).indexes.get(index.name), { keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry });
  }
});
