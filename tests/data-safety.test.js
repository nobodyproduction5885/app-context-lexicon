import test from "node:test";
import assert from "node:assert/strict";
import { ALL_TRANSACTIONAL_STORES as STORE_NAMES } from "../app/src/data/storeCatalog.js";
import { LexiconRepository, validatePack } from "../app/src/data/repository.js";
import { analyzeImportDraft, parseImport } from "../app/src/domain/importers.js";
import { createDemoData } from "../app/src/data/seed.js";
import { normalizeLabel } from "../app/src/domain/normalize.js";

function clone(value) {
  return structuredClone(value);
}

class MemoryDatabase {
  constructor(seed = {}) {
    this.stores = new Map(STORE_NAMES.map((name) => [name, new Map()]));
    for (const [storeName, records] of Object.entries(seed)) {
      if (!this.stores.has(storeName)) continue;
      for (const record of records ?? []) this.stores.get(storeName).set(record.id, clone(record));
    }
    this.failure = null;
    this.writeCount = 0;
    this.beforeTransaction = null;
  }

  async open() {
    return this;
  }

  async count(storeName) {
    return this.stores.get(storeName).size;
  }

  async getAll(storeName) {
    return [...this.stores.get(storeName).values()].map(clone);
  }

  async get(storeName, id) {
    const value = this.stores.get(storeName).get(id);
    return value ? clone(value) : null;
  }

  async put(storeName, value) {
    this.maybeFail(storeName, "put");
    this.stores.get(storeName).set(value.id, clone(value));
    return value;
  }

  async bulkPut(storeName, values) {
    for (const value of values) await this.put(storeName, value);
    return values;
  }

  async delete(storeName, id) {
    this.maybeFail(storeName, "delete");
    this.stores.get(storeName).delete(id);
  }

  async clear(storeName) {
    this.maybeFail(storeName, "clear");
    this.stores.get(storeName).clear();
  }

  setFailure({ storeName = null, operation = null, afterWrites = 0, message = "Injected transaction failure" } = {}) {
    this.failure = { storeName, operation, afterWrites, message };
    this.writeCount = 0;
  }

  clearFailure() {
    this.failure = null;
    this.writeCount = 0;
  }

  setBeforeTransaction(callback) {
    this.beforeTransaction = callback;
  }

  maybeFail(storeName, operation) {
    if (!this.failure) return;
    const matchesStore = !this.failure.storeName || this.failure.storeName === storeName;
    const matchesOperation = !this.failure.operation || this.failure.operation === operation;
    if (matchesStore && matchesOperation && this.writeCount >= this.failure.afterWrites) throw new Error(this.failure.message);
    this.writeCount += 1;
  }

  async runTransaction(storeNames, callback) {
    if (this.beforeTransaction) {
      const interleave = this.beforeTransaction;
      this.beforeTransaction = null;
      await interleave(this);
    }
    const snapshot = new Map(storeNames.map((name) => [name, new Map([...this.stores.get(name).entries()].map(([id, value]) => [id, clone(value)]))]));
    const api = {
      get: (storeName, id) => this.get(storeName, id),
      getAll: (storeName) => this.getAll(storeName),
      page: async (name) => { const records = await this.getAll(name); assert.equal(records.length, 0, "Legacy graph fixtures contain no personal records"); return { records: [], nextCursor: null, visited: 0 }; },
      put: (storeName, value) => this.put(storeName, value),
      delete: (storeName, id) => this.delete(storeName, id),
      clear: (storeName) => this.clear(storeName)
    };
    try {
      return await callback(api);
    } catch (error) {
      for (const [storeName, records] of snapshot) this.stores.set(storeName, records);
      throw error;
    }
  }

  async snapshot() {
    return Object.fromEntries(await Promise.all(STORE_NAMES.map(async (name) => [name, await this.getAll(name)])));
  }
}

function seedWithOperationalStores() {
  const data = createDemoData();
  return {
    ...data,
    importBatches: [],
    reviewItems: [],
    generatedInfusions: []
  };
}

function minimalSeed() {
  const createdAt = "2026-08-17T00:00:00.000Z";
  return {
    nodes: [
      {
        id: "node:alpha",
        canonicalLabel: "alpha terminology",
        normalizedLabel: normalizeLabel("alpha terminology"),
        kind: "phrase",
        description: "Existing alpha term",
        language: "en",
        tags: ["test"],
        features: { technicality: 0.7, rarity: 0.4, specificity: 0.8, ambiguity: 0.1 },
        confidence: 0.9,
        status: "accepted",
        sourceIds: ["source:old"],
        createdAt,
        updatedAt: createdAt
      },
      {
        id: "node:domain",
        canonicalLabel: "Test domain",
        normalizedLabel: normalizeLabel("Test domain"),
        kind: "domain",
        description: "Existing domain",
        language: "en",
        tags: ["test"],
        features: { technicality: 0.5, rarity: 0.2, specificity: 0.6, ambiguity: 0.1 },
        confidence: 0.9,
        status: "accepted",
        sourceIds: ["source:old"],
        createdAt,
        updatedAt: createdAt
      }
    ],
    edges: [
      {
        id: "edge:existing",
        sourceNodeId: "node:alpha",
        targetNodeId: "node:domain",
        relationType: "IN_DOMAIN",
        confidence: 0.9,
        weight: 1,
        status: "accepted",
        sourceIds: ["source:old"],
        metadata: {},
        createdAt,
        updatedAt: createdAt
      }
    ],
    scaffolds: [],
    collections: [],
    profiles: [],
    sources: [{
      id: "source:old",
      kind: "test",
      title: "Existing source",
      provider: "tests",
      model: "hand-curated",
      contentHash: "old",
      createdAt
    }],
    importBatches: [],
    reviewItems: [],
    generatedInfusions: [],
    settings: []
  };
}

async function analyze(raw, database, format = "json") {
  const draft = parseImport(typeof raw === "string" ? raw : JSON.stringify(raw), format);
  return analyzeImportDraft(draft, await database.getAll("nodes"), await database.getAll("edges"));
}

test("final create reuse and skip decisions drive the committed summary", async () => {
  const database = new MemoryDatabase(seedWithOperationalStores());
  const repository = new LexiconRepository(database);
  const analysis = await analyze({
    source: { kind: "llm", provider: "local", model: "test-model", title: "Decision import" },
    nodes: [
      { id: "reuse", label: "reconciliation", kind: "lexeme" },
      { id: "skip", label: "skip this specialist term", kind: "phrase" },
      { id: "create", label: "novel reconciliation topology", kind: "phrase" }
    ],
    edges: [{ source: "create", target: "reuse", relationType: "RELATED_TO" }]
  }, database);
  const skipCandidate = analysis.draft.candidateNodes.find((node) => node.externalId === "skip");
  const batch = await repository.commitImport(analysis, {
    [skipCandidate.tempId]: { action: "skip" }
  });

  assert.equal(batch.summary.createdNodes, 1);
  assert.equal(batch.summary.reusedNodes, 1);
  assert.equal(batch.summary.skippedNodes, 1);
  assert.equal(batch.summary.createdEdges, 1);
  assert.equal(batch.summary.reviewItems, 0);
  const sources = await database.getAll("sources");
  const importedSource = sources.find((source) => source.title === "Decision import");
  assert.equal(importedSource.kind, "llm");
  assert.equal(importedSource.provider, "local");
  assert.equal(importedSource.model, "test-model");
  const reused = await database.get("nodes", "term:reconciliation");
  assert.ok(reused.sourceIds.includes(importedSource.id));
});

test("reused edges gain source evidence instead of silently dropping provenance", async () => {
  const seed = minimalSeed();
  seed.edges[0].metadata = {
    evidence: [{ sourceId: "source:old", importedConfidence: 0.7, importedWeight: 1, importedMetadata: { assertion: "original" } }]
  };
  const database = new MemoryDatabase(seed);
  const repository = new LexiconRepository(database);
  const analysis = await analyze({
    source: { kind: "llm", provider: "test", model: "evidence-model", title: "Edge evidence" },
    nodes: [
      { id: "alpha", label: "alpha terminology", kind: "phrase" },
      { id: "domain", label: "Test domain", kind: "domain" }
    ],
    edges: [{ source: "alpha", target: "domain", relationType: "IN_DOMAIN", confidence: 0.81, metadata: { assertion: "confirmed" } }]
  }, database);
  const batch = await repository.commitImport(analysis);
  assert.equal(batch.summary.reusedNodes, 2);
  assert.equal(batch.summary.reusedEdges, 1);
  assert.equal(batch.summary.createdEdges, 0);

  const source = (await database.getAll("sources")).find((entry) => entry.title === "Edge evidence");
  const edge = await database.get("edges", "edge:existing");
  assert.ok(edge.sourceIds.includes(source.id));
  assert.equal(edge.metadata.evidence.length, 2);
  assert.equal(edge.metadata.evidence[0].sourceId, "source:old");
  assert.equal(edge.metadata.evidence[1].sourceId, source.id);
  assert.equal(edge.metadata.evidence[1].importedConfidence, 0.81);
  assert.equal(edge.metadata.evidence[1].importedWeight, 1);
  assert.deepEqual(edge.metadata.evidence[1].importedMetadata, { assertion: "confirmed" });
});

test("resolved self-edges are omitted after final reuse decisions", async () => {
  const database = new MemoryDatabase(minimalSeed());
  const repository = new LexiconRepository(database);
  const analysis = await analyze({
    nodes: [
      { id: "first", label: "first candidate", kind: "phrase" },
      { id: "second", label: "second candidate", kind: "phrase" }
    ],
    edges: [{ source: "first", target: "second", relationType: "RELATED_TO" }]
  }, database);
  const overrides = Object.fromEntries(analysis.draft.candidateNodes.map((node) => [node.tempId, { action: "reuse", existingNodeId: "node:alpha" }]));
  const batch = await repository.commitImport(analysis, overrides);
  assert.equal(batch.summary.reusedNodes, 2);
  assert.equal(batch.summary.createdEdges, 0);
  assert.equal(batch.summary.skippedEdges, 1);
  assert.ok(batch.diagnostics.some((item) => item.code === "RESOLVED_SELF_EDGE"));
});

test("duplicate edges created only after final reuse decisions are committed once", async () => {
  const seed = minimalSeed();
  seed.edges = [];
  const database = new MemoryDatabase(seed);
  const repository = new LexiconRepository(database);
  const analysis = await analyze({
    nodes: [
      { id: "source", label: "source candidate", kind: "phrase" },
      { id: "target-one", label: "target candidate one", kind: "phrase" },
      { id: "target-two", label: "target candidate two", kind: "phrase" }
    ],
    edges: [
      { source: "source", target: "target-one", relationType: "RELATED_TO" },
      { source: "source", target: "target-two", relationType: "RELATED_TO" }
    ]
  }, database);
  const byExternal = new Map(analysis.draft.candidateNodes.map((node) => [node.externalId, node]));
  const batch = await repository.commitImport(analysis, {
    [byExternal.get("source").tempId]: { action: "reuse", existingNodeId: "node:alpha" },
    [byExternal.get("target-one").tempId]: { action: "reuse", existingNodeId: "node:domain" },
    [byExternal.get("target-two").tempId]: { action: "reuse", existingNodeId: "node:domain" }
  });
  assert.equal(batch.summary.createdEdges, 1);
  assert.equal(batch.summary.skippedEdges, 1);
  assert.equal((await database.getAll("edges")).length, 1);
  assert.ok(batch.diagnostics.some((item) => item.code === "DUPLICATE_RESOLVED_EDGE"));
});

test("skipped candidates are removed from collections and edge plans without dangling ids", async () => {
  const database = new MemoryDatabase(minimalSeed());
  const repository = new LexiconRepository(database);
  const analysis = await analyze({
    nodes: [{ id: "skip", label: "temporary candidate", kind: "phrase" }],
    edges: [{ source: "skip", target: "node:domain", relationType: "IN_DOMAIN" }],
    collections: [{ name: "Selection", members: ["skip", "node:domain"] }],
    scaffolds: [{ name: "Pinned selection", rule: { op: "all", rules: [] }, pinnedIncludes: ["skip", "node:domain"] }]
  }, database);
  const candidate = analysis.draft.candidateNodes[0];
  const batch = await repository.commitImport(analysis, { [candidate.tempId]: { action: "skip" } });
  assert.equal(batch.summary.skippedNodes, 1);
  assert.equal(batch.summary.skippedEdges, 1);
  const collection = (await database.getAll("collections"))[0];
  const scaffold = (await database.getAll("scaffolds"))[0];
  assert.deepEqual(collection.memberNodeIds, ["node:domain"]);
  assert.deepEqual(scaffold.pinnedIncludes, ["node:domain"]);
  assert.ok(!JSON.stringify({ collection, scaffold }).includes("skip"));
});

test("relatedTo rules resolve through final reuse decisions", async () => {
  const database = new MemoryDatabase(minimalSeed());
  const repository = new LexiconRepository(database);
  const analysis = await analyze({
    nodes: [{ id: "anchor", label: "anchor candidate", kind: "phrase" }],
    scaffolds: [{
      name: "Resolved proximity",
      rule: { op: "all", rules: [{ op: "relatedTo", nodeId: "anchor", maxDepth: 2, relationTypes: ["RELATED_TO"] }] }
    }]
  }, database);
  const candidate = analysis.draft.candidateNodes[0];
  await repository.commitImport(analysis, { [candidate.tempId]: { action: "reuse", existingNodeId: "node:alpha" } });
  const scaffold = (await database.getAll("scaffolds"))[0];
  assert.equal(scaffold.rule.rules[0].nodeId, "node:alpha");
});

test("unresolved ambiguity creates review only until the user makes an explicit decision", async () => {
  const seed = minimalSeed();
  seed.nodes.push({ ...clone(seed.nodes[0]), id: "node:alpha-concept", kind: "concept" });

  const unresolvedDatabase = new MemoryDatabase(seed);
  const unresolvedRepository = new LexiconRepository(unresolvedDatabase);
  const unresolvedAnalysis = await analyze({ nodes: [{ id: "candidate", label: "alpha terminology", kind: "lexeme" }] }, unresolvedDatabase);
  const unresolvedBatch = await unresolvedRepository.commitImport(unresolvedAnalysis);
  assert.equal(unresolvedBatch.summary.reviewItems, 1);

  const explicitDatabase = new MemoryDatabase(seed);
  const explicitRepository = new LexiconRepository(explicitDatabase);
  const explicitAnalysis = await analyze({ nodes: [{ id: "candidate", label: "alpha terminology", kind: "lexeme" }] }, explicitDatabase);
  const candidate = explicitAnalysis.draft.candidateNodes[0];
  const explicitBatch = await explicitRepository.commitImport(explicitAnalysis, { [candidate.tempId]: { action: "create" } });
  assert.equal(explicitBatch.summary.reviewItems, 0);
});

test("fatal reference diagnostics leave every store unchanged", async () => {
  const database = new MemoryDatabase(minimalSeed());
  const repository = new LexiconRepository(database);
  const before = await database.snapshot();
  const analysis = await analyze({
    nodes: [{ id: "candidate", label: "valid candidate", kind: "phrase" }],
    edges: [{ source: "candidate", target: "missing:node", relationType: "RELATED_TO" }]
  }, database);
  await assert.rejects(() => repository.commitImport(analysis), /blocked by 1 fatal diagnostic/);
  assert.deepEqual(await database.snapshot(), before);
});

test("an injected import write failure rolls the complete transaction back", async () => {
  const database = new MemoryDatabase(minimalSeed());
  const repository = new LexiconRepository(database);
  const before = await database.snapshot();
  const analysis = await analyze({ nodes: [{ id: "candidate", label: "new atomic candidate", kind: "phrase" }] }, database);
  database.setFailure({ afterWrites: 2, message: "forced import failure" });
  await assert.rejects(() => repository.commitImport(analysis), /forced import failure/);
  database.clearFailure();
  assert.deepEqual(await database.snapshot(), before);
});

test("an injected pack replacement failure preserves the exact previous workspace", async () => {
  const database = new MemoryDatabase(seedWithOperationalStores());
  const repository = new LexiconRepository(database);
  const before = await database.snapshot();
  const pack = validatePack(await repository.exportPack());
  pack.nodes[0].canonicalLabel = "Changed but valid label";
  pack.nodes[0].normalizedLabel = normalizeLabel(pack.nodes[0].canonicalLabel);
  database.setFailure({ operation: "put", afterWrites: 3, message: "forced replacement failure" });
  await assert.rejects(() => repository.replaceFromPack(pack), /forced replacement failure/);
  database.clearFailure();
  assert.deepEqual(await database.snapshot(), before);
});

test("export validate replace export is a stable portable round trip", async () => {
  const sourceDatabase = new MemoryDatabase(seedWithOperationalStores());
  const sourceRepository = new LexiconRepository(sourceDatabase);
  const exported = validatePack(await sourceRepository.exportPack());

  const targetDatabase = new MemoryDatabase(minimalSeed());
  const targetRepository = new LexiconRepository(targetDatabase);
  await targetRepository.replaceFromPack(exported);
  const roundTrip = validatePack(await targetRepository.exportPack());

  for (const storeName of ["nodes", "edges", "scaffolds", "collections", "profiles", "sources", "generatedInfusions"]) {
    assert.deepEqual(roundTrip[storeName], exported[storeName]);
  }
});

test("startup migration atomically projects legacy nodes and remains idempotent", async () => {
  const seed = minimalSeed();
  const original = seed.nodes[0];
  original.tempId = "candidate:legacy";
  original.externalId = "external:legacy";
  original.identityKind = "explicit";
  original.importPath = "nodes[0]";
  original.futureStagingField = "must-not-survive";
  original.metadata = { semantic: { nested: [true, 0, null, "kept"] } };
  seed.nodes[1].metadata = { retained: "keep", legacyDate: new Date("2026-08-17T00:00:00.000Z") };
  seed.nodes[1].features = { technicality: 0.9, letterCount: NaN };
  const timestamps = { createdAt: original.createdAt, updatedAt: original.updatedAt };
  const database = new MemoryDatabase(seed);
  assert.equal(Object.hasOwn(await database.get("nodes", original.id), "tempId"), true);

  const repository = await new LexiconRepository(database).initialize();
  const stored = await database.get("nodes", original.id);
  for (const key of ["tempId", "externalId", "identityKind", "importPath", "futureStagingField"]) assert.equal(Object.hasOwn(stored, key), false);
  assert.deepEqual(stored.metadata, original.metadata);
  assert.deepEqual({ createdAt: stored.createdAt, updatedAt: stored.updatedAt }, timestamps);
  const marker = await database.get("settings", "migration:canonical-node-projection-v1");
  assert.equal(marker.migrationId, "canonical-node-projection-v1");
  assert.equal(marker.counts.rewritten, 1);
  const portableMarker = await database.get("settings", "migration:portable-canonical-sanitization-v2");
  assert.equal(portableMarker.migrationId, "portable-canonical-sanitization-v2");
  assert.equal(portableMarker.counts.byStore.nodes.rewritten, 2);
  const sanitizedLegacy = await database.get("nodes", seed.nodes[1].id);
  assert.deepEqual(sanitizedLegacy.metadata, { retained: "keep" });
  assert.equal(sanitizedLegacy.features.technicality, 0.9);
  assert.equal(Number.isInteger(sanitizedLegacy.features.letterCount), true);

  const afterFirst = await database.snapshot();
  const secondCounts = await repository.migratePortableCanonicalState();
  assert.equal(secondCounts.rewritten, 0);
  assert.deepEqual(await database.snapshot(), afterFirst);

  const snapshot = await repository.getSnapshot();
  const exported = await repository.exportPack();
  for (const nodeValue of [snapshot.nodes[0], exported.nodes[0]]) {
    for (const key of ["tempId", "externalId", "identityKind", "importPath", "futureStagingField"]) assert.equal(Object.hasOwn(nodeValue, key), false);
  }
  const validated = validatePack(exported);
  await repository.replaceFromPack(validated);
  await repository.initialize();
  assert.equal(Object.hasOwn(await database.get("nodes", original.id), "tempId"), false);

  const reinjected = { ...(await database.get("nodes", original.id)), importPath: "late-contamination" };
  await database.put("nodes", reinjected);
  assert.equal(Object.hasOwn(await database.get("nodes", original.id), "importPath"), true);
  const defensive = validatePack(await repository.exportPack());
  assert.equal(Object.hasOwn(defensive.nodes.find((entry) => entry.id === original.id), "importPath"), false);
});

test("direct repository mutations enforce references, uniqueness, metadata, and export validity atomically", async () => {
  const database = new MemoryDatabase(minimalSeed());
  const repository = new LexiconRepository(database);
  const unchangedAfter = async (operation, pattern) => {
    const before = await database.snapshot();
    await assert.rejects(operation, pattern);
    assert.deepEqual(await database.snapshot(), before);
  };

  const metadata = { nested: { values: [null, false, 0, "preserved"] } };
  const created = await repository.saveNode({
    canonicalLabel: " Direct canonical node ", kind: "concept", language: "en", description: "Created through repository",
    tags: ["direct"], confidence: 0.8, features: { technicality: 0.4 }, metadata,
    tempId: "no", externalId: "no", identityKind: "no", importPath: "no", futureStagingField: "no", sourceIds: []
  });
  assert.equal(created.normalizedLabel, normalizeLabel(created.canonicalLabel));
  for (const key of ["tempId", "externalId", "identityKind", "importPath", "futureStagingField"]) assert.equal(Object.hasOwn(created, key), false);
  metadata.nested.values.push("mutated-after-save");
  assert.deepEqual((await database.get("nodes", created.id)).metadata, { nested: { values: [null, false, 0, "preserved"] } });
  validatePack(await repository.exportPack());

  await unchangedAfter(() => repository.saveNode({ canonicalLabel: "bad kind", kind: "unsupported", sourceIds: [] }), /Unknown node kind/);
  await unchangedAfter(() => repository.saveNode({ canonicalLabel: "bad confidence", kind: "concept", confidence: Infinity, sourceIds: [] }), /finite.*number/i);
  await unchangedAfter(() => repository.saveNode({ canonicalLabel: "bad features", kind: "concept", features: { extension: undefined }, sourceIds: [] }), /JSON cannot contain undefined/);
  await unchangedAfter(() => repository.saveNode({ canonicalLabel: "bad metadata", kind: "concept", metadata: { when: new Date() }, sourceIds: [] }), /plain JSON object or array/);
  await unchangedAfter(() => repository.saveEdge({ sourceNodeId: created.id, targetNodeId: "missing", relationType: "RELATED_TO", sourceIds: [] }), /Missing target node/);
  await unchangedAfter(() => repository.saveEdge({ sourceNodeId: created.id, targetNodeId: created.id, relationType: "RELATED_TO", sourceIds: [] }), /Self-referential/);
  await unchangedAfter(() => repository.saveEdge({ sourceNodeId: created.id, targetNodeId: "node:domain", relationType: "UNSUPPORTED", sourceIds: [] }), /Unknown relationship/);
  await unchangedAfter(() => repository.saveEdge({ sourceNodeId: created.id, targetNodeId: "node:domain", relationType: "RELATED_TO", confidence: NaN, sourceIds: [] }), /finite.*number/i);
  await unchangedAfter(() => repository.saveEdge({ sourceNodeId: created.id, targetNodeId: "node:domain", relationType: "RELATED_TO", weight: Infinity, sourceIds: [] }), /finite.*number/i);
  await unchangedAfter(() => repository.saveEdge({ sourceNodeId: created.id, targetNodeId: "node:domain", relationType: "RELATED_TO", metadata: { invalid: new Map() }, sourceIds: [] }), /plain JSON object or array/);

  const edge = await repository.saveEdge({ sourceNodeId: created.id, targetNodeId: "node:domain", relationType: "RELATED_TO", confidence: 0.7, weight: 1, metadata: { valid: true }, sourceIds: [] });
  validatePack(await repository.exportPack());
  await unchangedAfter(() => repository.saveEdge({ sourceNodeId: created.id, targetNodeId: "node:domain", relationType: "RELATED_TO", sourceIds: [] }), /Duplicate canonical edge/);
  const updatedEdge = await repository.saveEdge({ ...edge, confidence: 0.75 });
  assert.equal(updatedEdge.id, edge.id);
  validatePack(await repository.exportPack());

  await unchangedAfter(() => repository.saveCollection({ name: "Missing member", memberNodeIds: ["missing"], sourceIds: [] }), /does not exist/);
  await unchangedAfter(() => repository.saveCollection({ name: "Bad metadata", memberNodeIds: [], metadata: { invalid: new Set() }, sourceIds: [] }), /plain JSON object or array/);
  const collection = await repository.saveCollection({ name: "Direct collection", description: "Valid", memberNodeIds: [created.id], metadata: { nested: [1] }, sourceIds: [] });
  assert.deepEqual(collection.memberNodeIds, [created.id]);
  validatePack(await repository.exportPack());

  await unchangedAfter(() => repository.saveScaffold({ name: "Missing pin", rule: { op: "all", rules: [] }, pinnedIncludes: ["missing"], sourceIds: [] }), /does not exist/);
  await unchangedAfter(() => repository.saveScaffold({ name: "Missing anchor", rule: { op: "relatedTo", nodeId: "missing" }, sourceIds: [] }), /missing node/);
  await unchangedAfter(() => repository.saveScaffold({ name: "Malformed rule", rule: { op: "all", rules: [null] }, sourceIds: [] }), /plain JSON object/);
  await unchangedAfter(() => repository.saveScaffold({ name: "Bad metadata", rule: { op: "all", rules: [] }, metadata: { invalid: new Uint8Array() }, sourceIds: [] }), /plain JSON object or array/);
  await unchangedAfter(() => repository.saveScaffold({ name: "Overlap", rule: { op: "all", rules: [] }, pinnedIncludes: [created.id], pinnedExcludes: [created.id], sourceIds: [] }), /both included and excluded/);
  const scaffold = await repository.saveScaffold({
    name: "Dependent scaffold", mode: "live", rule: { op: "all", rules: [{ op: "relatedTo", nodeId: created.id }, { op: "relatedTo", nodeId: "node:domain", relationTypes: [] }, { op: "relatedTo", nodeId: "node:alpha", relationTypes: null }] },
    pinnedIncludes: [], pinnedExcludes: [], metadata: { nested: { okay: true } }, sourceIds: []
  });
  assert.equal(Object.hasOwn(scaffold.rule.rules[0], "relationTypes"), false);
  assert.deepEqual(scaffold.rule.rules[1].relationTypes, []);
  assert.equal(scaffold.rule.rules[2].relationTypes, null);
  validatePack(await repository.exportPack());
  await unchangedAfter(() => repository.deleteNode(created.id), /scaffold rules depend/);
  const dependencyError = await repository.deleteNode(created.id).catch((error) => error);
  assert.equal(dependencyError.code, "SCAFFOLD_RULE_DEPENDENCY");
  assert.deepEqual(dependencyError.details, [{ id: scaffold.id, name: scaffold.name }]);

  await repository.deleteScaffold(scaffold.id);
  await repository.deleteNode(created.id);
  assert.equal(await database.get("nodes", created.id), null);
  assert.equal(await database.get("edges", edge.id), null);
  assert.deepEqual((await database.get("collections", collection.id)).memberNodeIds, []);
  validatePack(await repository.exportPack());
});

test("portable v2 migration preserves valid legacy siblings across every canonical metadata store", async () => {
  const seed = minimalSeed();
  const timestamp = seed.nodes[0].createdAt;
  seed.settings = [{
    id: "migration:canonical-node-projection-v1",
    migrationId: "canonical-node-projection-v1",
    version: 1,
    counts: { scanned: 2, rewritten: 0 }
  }];
  seed.nodes[0].metadata = { retained: "keep", invalid: new Date(timestamp), nested: { okay: true } };
  seed.nodes[0].features = { technicality: 0.9, letterCount: NaN, retainedExtension: { okay: true, invalid: new Map() } };
  seed.sources[0].rawContent = "private-local-body";
  seed.sources[0].metadata = { retained: "source", invalid: new Date(timestamp) };
  seed.edges[0].metadata = { retained: "edge", invalid: new Set() };
  seed.scaffolds = [{
    id: "scaffold:legacy", name: "Legacy scaffold", description: "", mode: "live",
    rule: { op: "relatedTo", nodeId: "node:alpha", extension: { retained: true, invalid: new Date(timestamp) } },
    pinnedIncludes: [], pinnedExcludes: [], sourceIds: ["source:old"],
    metadata: { retained: "scaffold", invalid: new Date(timestamp) }, createdAt: timestamp, updatedAt: timestamp
  }];
  seed.collections = [{
    id: "collection:legacy", name: "Legacy collection", description: "", memberNodeIds: ["node:alpha"],
    sourceIds: ["source:old"], metadata: { retained: "collection", nested: { invalid: new Date(timestamp), okay: 1 } },
    createdAt: timestamp, updatedAt: timestamp
  }];
  const originalTimestamps = Object.fromEntries(["nodes", "edges", "scaffolds", "collections", "sources"].map((store) => [store, seed[store][0].updatedAt ?? seed[store][0].createdAt]));
  const database = new MemoryDatabase(seed);
  const repository = await new LexiconRepository(database).initialize();

  assert.deepEqual((await database.get("nodes", "node:alpha")).metadata, { retained: "keep", nested: { okay: true } });
  assert.equal((await database.get("nodes", "node:alpha")).features.technicality, 0.9);
  assert.equal(Number.isInteger((await database.get("nodes", "node:alpha")).features.letterCount), true);
  assert.deepEqual((await database.get("nodes", "node:alpha")).features.retainedExtension, { okay: true });
  assert.deepEqual((await database.get("edges", "edge:existing")).metadata, { retained: "edge" });
  assert.deepEqual((await database.get("scaffolds", "scaffold:legacy")).metadata, { retained: "scaffold" });
  assert.deepEqual((await database.get("scaffolds", "scaffold:legacy")).rule.extension, { retained: true });
  assert.deepEqual((await database.get("collections", "collection:legacy")).metadata, { retained: "collection", nested: { okay: 1 } });
  assert.deepEqual((await database.get("sources", "source:old")).metadata, { retained: "source" });
  assert.equal((await database.get("sources", "source:old")).rawContent, "private-local-body");
  for (const store of ["nodes", "edges", "scaffolds", "collections", "sources"]) {
    const record = (await database.getAll(store))[0];
    assert.equal(record.updatedAt ?? record.createdAt, originalTimestamps[store]);
  }
  const marker = await database.get("settings", "migration:portable-canonical-sanitization-v2");
  assert.equal(marker.migrationId, "portable-canonical-sanitization-v2");
  assert.ok(marker.counts.removedValues >= 6);
  assert.equal(JSON.stringify(marker).includes("private-local-body"), false);
  const afterFirst = await database.snapshot();
  const second = await repository.migratePortableCanonicalState();
  assert.equal(second.rewritten, 0);
  assert.deepEqual(await database.snapshot(), afterFirst);

  const exported = validatePack(await repository.exportPack());
  assert.equal(Object.hasOwn(exported.sources[0], "rawContent"), false);
  const target = new LexiconRepository(new MemoryDatabase(minimalSeed()));
  await target.replaceFromPack(exported);
  await target.initialize();
  assert.deepEqual(validatePack(await target.exportPack()).nodes, exported.nodes);
});

test("portable v2 migration writes validated canonical arrays and conservatively repairs legacy derived records", async () => {
  const seed = minimalSeed();
  const timestamp = seed.nodes[0].createdAt;
  const profile = clone(createDemoData().profiles[0]);
  profile.id = "profile:legacy-normalization";
  profile.instruction = undefined;
  profile.weights.queryRelevance = "1";
  seed.profiles = [profile];
  seed.nodes[0].normalizedLabel = "stale-normalized-label";
  seed.nodes[0].tags = ["test", "test"];
  seed.nodes[0].features = { ...seed.nodes[0].features, prefixes: ["alpha", "alpha"], suffixes: ["ology", "ology"] };
  seed.scaffolds = [{
    id: "scaffold:legacy-normalization", name: "Legacy normalization", description: "", mode: "live",
    rule: { op: "relatedTo", nodeId: "node:alpha", relationTypes: ["RELATED_TO", "RELATED_TO"] },
    pinnedIncludes: ["node:alpha", "node:alpha"], pinnedExcludes: [], sourceIds: ["source:old"], metadata: {},
    createdAt: timestamp, updatedAt: timestamp
  }];
  seed.collections = [{
    id: "collection:legacy-normalization", name: "Legacy normalization", description: "",
    memberNodeIds: ["node:alpha", "node:alpha"], sourceIds: ["source:old"], metadata: {},
    createdAt: timestamp, updatedAt: timestamp
  }];
  const complete = {
    id: "infusion:complete", manifest: { schemaVersion: "context-lexicon.infusion/1.0", privateOptional: { retained: true } },
    output: "private generated output", selected: [{ nodeId: "node:alpha", score: 0 }], createdAt: timestamp
  };
  const sparseSelected = [];
  sparseSelected[1] = { nodeId: "node:alpha", score: 1 };
  seed.generatedInfusions = [
    complete,
    { id: "infusion:missing-output", manifest: { schemaVersion: "context-lexicon.infusion/1.0" }, selected: [{}], createdAt: timestamp },
    { id: "infusion:missing-selected", manifest: { schemaVersion: "context-lexicon.infusion/1.0" }, output: "kept", createdAt: timestamp },
    { id: "infusion:undefined-optionals", manifest: { schemaVersion: "context-lexicon.infusion/1.0", ignored: undefined }, output: undefined, selected: undefined, createdAt: timestamp },
    { id: "infusion:primitive-selected", manifest: { schemaVersion: "context-lexicon.infusion/1.0" }, output: "kept", selected: [1, "term", null, [], {}, { nodeId: "node:alpha" }], createdAt: timestamp },
    { id: "infusion:legacy-json", manifest: { schemaVersion: "context-lexicon.infusion/1.0", retained: true, date: new Date(timestamp), map: new Map() }, output: "kept", selected: sparseSelected, createdAt: timestamp },
    { id: "infusion:invalid-schema", manifest: { schemaVersion: "unsupported/1.0", secret: "must-not-enter-marker" }, output: "private invalid output", selected: [], createdAt: timestamp },
    { id: "infusion:oversized", manifest: { schemaVersion: "context-lexicon.infusion/1.0" }, output: "x".repeat(1_000_001), selected: [], createdAt: timestamp },
    { id: "infusion:invalid-time", manifest: { schemaVersion: "context-lexicon.infusion/1.0" }, output: "private invalid time", selected: [], createdAt: "not-a-date" }
  ];
  seed.sources[0].rawContent = "local-only-source-body";
  const database = new MemoryDatabase(seed);
  const repository = await new LexiconRepository(database).initialize();

  const storedNode = await database.get("nodes", "node:alpha");
  assert.equal(storedNode.normalizedLabel, normalizeLabel(storedNode.canonicalLabel));
  assert.deepEqual(storedNode.tags, ["test"]);
  assert.deepEqual(storedNode.features.prefixes, ["alpha"]);
  assert.deepEqual(storedNode.features.suffixes, ["ology"]);
  assert.deepEqual((await database.get("collections", "collection:legacy-normalization")).memberNodeIds, ["node:alpha"]);
  const storedScaffold = await database.get("scaffolds", "scaffold:legacy-normalization");
  assert.deepEqual(storedScaffold.pinnedIncludes, ["node:alpha"]);
  assert.deepEqual(storedScaffold.rule.relationTypes, ["RELATED_TO"]);
  const storedProfile = await database.get("profiles", profile.id);
  assert.equal(Object.hasOwn(storedProfile, "instruction"), false);
  assert.equal(storedProfile.weights.queryRelevance, 1);
  const storedInfusions = await database.getAll("generatedInfusions");
  assert.deepEqual(storedInfusions.map((record) => record.id), [
    "infusion:complete", "infusion:missing-output", "infusion:missing-selected", "infusion:undefined-optionals",
    "infusion:primitive-selected", "infusion:legacy-json"
  ]);
  assert.equal(storedInfusions.find((record) => record.id === "infusion:missing-output").output, "");
  assert.deepEqual(storedInfusions.find((record) => record.id === "infusion:missing-selected").selected, []);
  assert.deepEqual(storedInfusions.find((record) => record.id === "infusion:primitive-selected").selected, [{}, { nodeId: "node:alpha" }]);
  assert.deepEqual(storedInfusions.find((record) => record.id === "infusion:legacy-json").manifest, {
    schemaVersion: "context-lexicon.infusion/1.0", retained: true
  });
  assert.deepEqual(storedInfusions.find((record) => record.id === "infusion:legacy-json").selected, [{ nodeId: "node:alpha", score: 1 }]);
  assert.equal((await database.get("sources", "source:old")).rawContent, "local-only-source-body");
  const marker = await database.get("settings", "migration:portable-canonical-sanitization-v2");
  assert.equal(marker.counts.droppedGeneratedInfusions, 3);
  assert.deepEqual(marker.counts.generatedInfusionIssues.map(({ code }) => code), ["INVALID_MANIFEST_SCHEMA", "INVALID_OUTPUT", "INVALID_TIMESTAMP"]);
  const markerText = JSON.stringify(marker);
  for (const privateValue of ["local-only-source-body", "private generated output", "private invalid output", "must-not-enter-marker"]) {
    assert.equal(markerText.includes(privateValue), false);
  }

  const exported = await repository.exportPack();
  assert.equal(Object.hasOwn(exported, "validation"), false);
  assert.equal(Object.hasOwn(exported.sources[0], "rawContent"), false);
  const revalidated = validatePack(exported);
  for (const store of ["nodes", "edges", "scaffolds", "collections", "profiles", "sources", "generatedInfusions"]) {
    assert.deepEqual(exported[store], revalidated[store], store);
  }
  const afterFirst = await database.snapshot();
  assert.equal((await repository.migratePortableCanonicalState()).rewritten, 0);
  assert.deepEqual(await database.snapshot(), afterFirst);

  await database.put("nodes", { ...storedNode, normalizedLabel: "post-marker-stale", tags: ["test", "test"] });
  await repository.migratePortableCanonicalState();
  assert.deepEqual((await database.get("nodes", storedNode.id)).tags, ["test"]);
  assert.equal((await database.get("nodes", storedNode.id)).normalizedLabel, normalizeLabel(storedNode.canonicalLabel));

  const target = new LexiconRepository(new MemoryDatabase(minimalSeed()));
  await target.replaceFromPack(exported);
  assert.deepEqual((await target.exportPack()).generatedInfusions, exported.generatedInfusions);
  await target.restoreLastPackRecovery();
  validatePack(await target.exportPack());
  await target.replaceFromPack(exported);
  await target.initialize();
  assert.deepEqual((await target.exportPack()).generatedInfusions, exported.generatedInfusions);
});

test("portable v2 migration aborts atomically when legacy semantics cannot be repaired", async () => {
  const seed = minimalSeed();
  const timestamp = seed.nodes[0].createdAt;
  seed.settings = [{ id: "migration:canonical-node-projection-v1", migrationId: "canonical-node-projection-v1", version: 1, counts: {} }];
  seed.nodes[0].metadata = { retained: true, invalid: new Date(timestamp) };
  seed.scaffolds = [{
    id: "scaffold:invalid-anchor", name: "Invalid legacy anchor", description: "", mode: "live",
    rule: { op: "relatedTo", nodeId: "node:missing" }, pinnedIncludes: [], pinnedExcludes: [], sourceIds: ["source:old"],
    metadata: {}, createdAt: timestamp, updatedAt: timestamp
  }];
  const database = new MemoryDatabase(seed);
  const before = await database.snapshot();
  const error = await new LexiconRepository(database).initialize().catch((caught) => caught);
  assert.equal(error.code, "PORTABLE_MIGRATION_ABORTED");
  assert.deepEqual(error.details, [{ path: "scaffolds[0].rule.nodeId", code: "PackValidationError" }]);
  assert.deepEqual(await database.snapshot(), before);
});

test("portable validation excludes local source bodies through the full direct mutation boundary", async () => {
  for (const length of [1_000_000, 1_000_001, 4_999_999]) {
    const seed = minimalSeed();
    seed.sources[0].rawContent = "x".repeat(length);
    const database = new MemoryDatabase(seed);
    const repository = new LexiconRepository(database);
    const created = await repository.saveNode({ canonicalLabel: `Raw boundary ${length}`, kind: "concept", sourceIds: ["source:old"] });
    await repository.saveEdge({ sourceNodeId: created.id, targetNodeId: "node:domain", relationType: "RELATED_TO", sourceIds: ["source:old"] });
    await repository.saveScaffold({ name: `Raw scaffold ${length}`, rule: { op: "relatedTo", nodeId: "node:alpha" }, sourceIds: ["source:old"] });
    await repository.saveCollection({ name: `Raw collection ${length}`, memberNodeIds: ["node:alpha"], sourceIds: ["source:old"] });
    await repository.deleteNode(created.id);
    assert.equal((await database.get("sources", "source:old")).rawContent.length, length);
    const exported = await repository.exportPack();
    assert.equal(Object.hasOwn(exported.sources[0], "rawContent"), false);
    validatePack(exported);
  }
});

test("saved infusions are strict transactional portable records", async () => {
  const database = new MemoryDatabase(minimalSeed());
  const repository = new LexiconRepository(database);
  const valid = {
    manifest: { schemaVersion: "context-lexicon.infusion/1.0", request: { query: "portable" } },
    output: "Deterministic output",
    selected: [{ nodeId: "node:alpha", score: 0 }],
    createdAt: "2026-08-17T01:00:00.000Z",
    ignoredTopLevel: "excluded"
  };
  const failures = [
    { ...valid, manifest: undefined },
    { ...valid, manifest: { schemaVersion: "unsupported/1" } },
    { ...valid, manifest: { schemaVersion: "context-lexicon.infusion/1.0", callback: () => true } },
    { ...valid, output: "x".repeat(1_000_001) },
    { ...valid, createdAt: "not-a-date" },
    { ...valid, selected: {} },
    { ...valid, selected: [undefined] },
    { ...valid, selected: [() => true] },
    { ...valid, selected: [1n] },
    { ...valid, selected: [new Date()] },
    { ...valid, selected: [1] },
    { ...valid, selected: ["term"] },
    { ...valid, selected: [null] },
    { ...valid, selected: [[]] },
    { ...valid, selected: Array(2) }
  ];
  const circular = {};
  circular.self = circular;
  failures.push({ ...valid, selected: [circular] });
  for (const invalid of failures) {
    const before = await database.getAll("generatedInfusions");
    await assert.rejects(() => repository.saveInfusion(invalid));
    assert.deepEqual(await database.getAll("generatedInfusions"), before);
  }

  const saved = await repository.saveInfusion(valid);
  assert.equal(Object.hasOwn(saved, "ignoredTopLevel"), false);
  const updated = await repository.saveInfusion({ ...valid, id: saved.id, output: "Updated", createdAt: "2026-08-18T00:00:00.000Z" });
  assert.equal(updated.createdAt, valid.createdAt);
  const reloaded = new LexiconRepository(database);
  assert.equal((await database.get("generatedInfusions", saved.id)).output, "Updated");
  const exported = validatePack(await reloaded.exportPack());
  const target = new LexiconRepository(new MemoryDatabase(minimalSeed()));
  await target.replaceFromPack(exported);
  assert.deepEqual(validatePack(await target.exportPack()).generatedInfusions, exported.generatedInfusions);
});

test("every import commit requires a supported current node-and-edge revision", async () => {
  const cases = [
    ["missing", null, "MISSING_CANONICAL_REVISION"],
    ["malformed", "legacy", "UNSUPPORTED_CANONICAL_REVISION"],
    ["unsupported schema", { schemaVersion: "context-lexicon.canonical-revision/9.0", includesEdges: true, value: "canonical-graph-v1:2:1:00000000" }, "UNSUPPORTED_CANONICAL_REVISION"],
    ["node only", { schemaVersion: "context-lexicon.canonical-revision/1.0", includesEdges: false, value: "canonical-graph-v1:2:1:00000000" }, "UNSUPPORTED_CANONICAL_REVISION"],
    ["empty", { schemaVersion: "context-lexicon.canonical-revision/1.0", includesEdges: true, value: "" }, "UNSUPPORTED_CANONICAL_REVISION"],
    ["malformed value", { schemaVersion: "context-lexicon.canonical-revision/1.0", includesEdges: true, value: "legacy-node-only" }, "UNSUPPORTED_CANONICAL_REVISION"]
  ];
  for (const [name, revision, expectedCode] of cases) {
    const database = new MemoryDatabase(minimalSeed());
    const repository = new LexiconRepository(database);
    const analysis = await analyze({ nodes: [{ id: "candidate", label: `revision candidate ${name}`, kind: "concept" }] }, database);
    if (revision === null) delete analysis.canonicalRevision;
    else analysis.canonicalRevision = revision;
    const before = await database.snapshot();
    const error = await repository.commitImport(analysis).catch((caught) => caught);
    assert.equal(error.diagnostics?.[0]?.code, expectedCode, name);
    assert.deepEqual(await database.snapshot(), before, name);
    assert.equal(JSON.stringify(error.diagnostics).includes(`revision candidate ${name}`), false, name);
  }

  const database = new MemoryDatabase(minimalSeed());
  const repository = new LexiconRepository(database);
  const current = await analyze({ nodes: [{ id: "current", label: "current revision candidate", kind: "concept" }] }, database);
  await repository.commitImport(current);
  assert.ok((await repository.exportPack()).nodes.some((node) => node.canonicalLabel === "current revision candidate"));
});

test("stale import analysis fails closed for deterministic graph interleavings", async () => {
  const timestamp = "2026-08-17T00:00:00.000Z";
  const cases = [
    {
      name: "deleted reuse target",
      payload: { nodes: [{ id: "candidate", label: "alpha terminology", kind: "phrase" }] },
      interleave: async (database) => {
        await database.delete("edges", "edge:existing");
        await database.delete("nodes", "node:alpha");
      }
    },
    {
      name: "matching semantic edge inserted",
      payload: {
        nodes: [{ id: "alpha", label: "alpha terminology", kind: "phrase" }, { id: "domain", label: "Test domain", kind: "domain" }],
        edges: [{ source: "alpha", target: "domain", relationType: "RELATED_TO" }]
      },
      interleave: async (database) => database.put("edges", {
        id: "edge:concurrent", sourceNodeId: "node:alpha", targetNodeId: "node:domain", relationType: "RELATED_TO",
        confidence: 0.8, weight: 1, status: "accepted", sourceIds: ["source:old"], metadata: {}, createdAt: timestamp, updatedAt: timestamp
      })
    },
    {
      name: "exact candidate inserted",
      payload: { nodes: [{ id: "candidate", label: "Concurrent exact", kind: "concept" }] },
      interleave: async (database) => database.put("nodes", {
        id: "node:concurrent", canonicalLabel: "Concurrent exact", normalizedLabel: normalizeLabel("Concurrent exact"), kind: "concept",
        description: "", language: "en", tags: [], features: {}, confidence: 0.8, status: "accepted", sourceIds: ["source:old"],
        createdAt: timestamp, updatedAt: timestamp
      })
    },
    {
      name: "unrelated graph change",
      payload: { nodes: [{ id: "candidate", label: "Fresh candidate", kind: "concept" }] },
      interleave: async (database) => database.put("nodes", { ...(await database.get("nodes", "node:domain")), description: "Concurrent change" })
    }
  ];
  for (const scenario of cases) {
    const database = new MemoryDatabase(minimalSeed());
    const repository = new LexiconRepository(database);
    const analysis = await analyze(scenario.payload, database);
    let postInterleave;
    database.setBeforeTransaction(async (adapter) => {
      await scenario.interleave(adapter);
      postInterleave = await adapter.snapshot();
    });
    const error = await repository.commitImport(analysis).catch((caught) => caught);
    assert.equal(error.diagnostics?.[0]?.code, "STALE_IMPORT_ANALYSIS", scenario.name);
    assert.deepEqual(await database.snapshot(), postInterleave, scenario.name);
    assert.equal((await database.getAll("sources")).length, postInterleave.sources.length, scenario.name);
    assert.equal((await database.getAll("importBatches")).length, 0, scenario.name);
    assert.equal((await database.getAll("reviewItems")).length, 0, scenario.name);
    const refreshed = await analyze(scenario.payload, database);
    await repository.commitImport(refreshed);
    validatePack(await repository.exportPack());
  }
});
