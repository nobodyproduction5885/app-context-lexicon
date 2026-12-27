import test from "node:test";
import assert from "node:assert/strict";
import { analyzeImportDraft, parseImport, summarizeImportPlan } from "../app/src/domain/importers.js";
import { LexiconRepository, validatePack } from "../app/src/data/repository.js";
import { ALL_TRANSACTIONAL_STORES as STORE_NAMES } from "../app/src/data/storeCatalog.js";
import { normalizeLabel, deriveLexicalFeatures } from "../app/src/domain/normalize.js";

const TIMESTAMP = "2026-08-16T12:00:00.000Z";

function node(id, label, kind = "lexeme", sourceIds = ["source:original"]) {
  return {
    id,
    canonicalLabel: label,
    normalizedLabel: normalizeLabel(label),
    kind,
    language: "en",
    description: "",
    tags: [],
    features: deriveLexicalFeatures(label),
    confidence: 0.9,
    status: "accepted",
    sourceIds,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP
  };
}

class MemoryDatabase {
  constructor(seed = {}, failAfterPuts = null) {
    this.stores = Object.fromEntries(STORE_NAMES.map((name) => [name, new Map()]));
    for (const [name, records] of Object.entries(seed)) {
      for (const record of records) this.stores[name].set(record.id, structuredClone(record));
    }
    this.failAfterPuts = failAfterPuts;
  }

  async getAll(name) {
    return [...this.stores[name].values()].map((record) => structuredClone(record));
  }

  async runTransaction(names, callback) {
    const staged = Object.fromEntries(names.map((name) => [name, new Map(
      [...this.stores[name].entries()].map(([id, value]) => [id, structuredClone(value)])
    )]));
    let puts = 0;
    const api = {
      get: async (name, id) => structuredClone(staged[name].get(id)),
      getAll: async (name) => [...staged[name].values()].map((record) => structuredClone(record)),
      page: async (name) => { const records = [...staged[name].values()]; assert.equal(records.length, 0, "Legacy graph fixtures contain no personal records"); return { records: [], nextCursor: null, visited: 0 }; },
      put: async (name, value) => {
        puts += 1;
        if (this.failAfterPuts !== null && puts > this.failAfterPuts) throw new Error("Injected transaction failure");
        staged[name].set(value.id, structuredClone(value));
      },
      delete: async (name, id) => staged[name].delete(id),
      clear: async (name) => staged[name].clear()
    };
    const result = await callback(api);
    for (const name of names) this.stores[name] = staged[name];
    return result;
  }
}

function repositorySeed() {
  const alpha = node("node:alpha", "Alpha");
  const beta = node("node:beta", "Beta", "concept");
  return {
    nodes: [alpha, beta],
    edges: [{
      id: "edge:alpha-beta",
      sourceNodeId: alpha.id,
      targetNodeId: beta.id,
      relationType: "RELATED_TO",
      confidence: 0.8,
      weight: 1,
      status: "accepted",
      sourceIds: ["source:original"],
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP
    }],
    sources: [{
      id: "source:original",
      kind: "manual",
      title: "Original",
      provider: "local",
      model: "none",
      contentHash: "original",
      createdAt: TIMESTAMP
    }]
  };
}

test("structured JSON preserves provenance and diagnoses valid unsupported scalars", () => {
  const draft = parseImport(JSON.stringify({
    source: { kind: "llm", provider: "Provider", model: "Model", title: "Imported graph", metadata: { run: 7 } },
    nodes: [{ id: "term:x", label: "xenobiological inference", tags: "medicine;reasoning" }]
  }), "json");
  assert.equal(draft.source.kind, "llm");
  assert.equal(draft.source.provider, "Provider");
  assert.equal(draft.source.title, "Imported graph");
  assert.deepEqual(draft.source.metadata, { run: 7 });
  assert.deepEqual(draft.candidateNodes[0].tags, ["medicine", "reasoning"]);
  assert.ok(draft.diagnostics.some((item) => item.code === "NORMALIZED_STRING_LIST"));

  for (const scalar of ["null", "42", "true"]) {
    const scalarDraft = parseImport(scalar, "json");
    assert.ok(scalarDraft.diagnostics.some((item) => item.code === "UNSUPPORTED_JSON_SCALAR"));
  }
});

test("pack-shaped JSON is routed away from graph import", () => {
  const draft = parseImport(JSON.stringify({ schemaVersion: "context-lexicon.pack/1.0", nodes: [] }), "json");
  assert.ok(draft.diagnostics.some((item) => item.code === "PACK_IMPORT_REQUIRES_PACKS_WORKSPACE" && item.severity === "error"));
});

test("plan reflects final create, reuse, and skip overrides", () => {
  const existing = repositorySeed().nodes;
  const draft = parseImport(JSON.stringify({ nodes: [
    { id: "a", label: "Alpha", kind: "lexeme" },
    { id: "b", label: "Brand new", kind: "lexeme" },
    { id: "c", label: "Discarded", kind: "lexeme" }
  ] }), "json");
  const analysis = analyzeImportDraft(draft, existing);
  const plan = summarizeImportPlan(analysis, {
    b: { action: "create" },
    c: { action: "skip" }
  }, existing);
  assert.deepEqual(plan.counts, {
    createdNodes: 1,
    reusedNodes: 1,
    skippedNodes: 1,
    candidateEdges: 0,
    createdEdges: 0,
    reusedEdges: 0,
    deduplicatedEdges: 0,
    skippedEdges: 0,
    candidateScaffolds: 0,
    candidateCollections: 0,
    reviewItems: 0,
    unresolvedReferences: 0
  });
});

test("references to skipped or missing candidates block commit planning", () => {
  const draft = parseImport(JSON.stringify({
    nodes: [{ id: "a", label: "Alpha new" }],
    edges: [{ source: "a", target: "missing", relationType: "RELATED_TO" }],
    collections: [{ name: "Selection", members: ["a"] }]
  }), "json");
  const analysis = analyzeImportDraft(draft, []);
  let plan = summarizeImportPlan(analysis, {}, []);
  assert.ok(plan.diagnostics.some((item) => item.code === "UNRESOLVED_REFERENCE"));
  plan = summarizeImportPlan(analysis, { a: { action: "skip" } }, []);
  assert.ok(plan.diagnostics.some((item) => item.code === "REFERENCE_TO_SKIPPED_CANDIDATE"));
});

test("commit attaches source evidence to reused nodes and duplicate edges", async () => {
  const seed = repositorySeed();
  const database = new MemoryDatabase(seed);
  const repository = new LexiconRepository(database);
  const draft = parseImport(JSON.stringify({
    source: { kind: "llm", provider: "Provider", model: "Model", title: "Evidence import" },
    nodes: [
      { id: "alpha", label: "Alpha", kind: "lexeme" },
      { id: "beta", label: "Beta", kind: "concept" }
    ],
    edges: [{ source: "alpha", target: "beta", relationType: "RELATED_TO" }]
  }), "json");
  const analysis = analyzeImportDraft(draft, seed.nodes, seed.edges);
  const batch = await repository.commitImport(analysis);
  assert.equal(batch.summary.createdNodes, 0);
  assert.equal(batch.summary.reusedNodes, 2);
  assert.equal(batch.summary.reusedEdges, 1);
  assert.equal(batch.summary.reviewItems, 0);

  const sources = await database.getAll("sources");
  const importedSource = sources.find((source) => source.title === "Evidence import");
  assert.ok(importedSource);
  const nodes = await database.getAll("nodes");
  assert.ok(nodes.every((record) => record.sourceIds.includes(importedSource.id)));
  const edge = (await database.getAll("edges"))[0];
  assert.ok(edge.sourceIds.includes(importedSource.id));
});

test("nested metadata is detached and round-trips for every canonical import record", async () => {
  const database = new MemoryDatabase(repositorySeed());
  const repository = new LexiconRepository(database);
  const nested = { semantic: { values: [null, false, 0, "preserved"] } };
  const draft = parseImport(JSON.stringify({
    source: { kind: "test", provider: "local", model: "metadata", title: "Nested metadata", metadata: nested },
    nodes: [{ id: "new", label: "Nested metadata node", kind: "concept", metadata: nested }],
    edges: [{ source: "new", target: "node:alpha", relationType: "RELATED_TO", metadata: nested }],
    scaffolds: [{ name: "Nested metadata scaffold", rule: { op: "relatedTo", nodeId: "new" }, metadata: nested }],
    collections: [{ name: "Nested metadata collection", members: ["new"], metadata: nested }]
  }), "json");
  const analysis = analyzeImportDraft(draft, await database.getAll("nodes"), await database.getAll("edges"));
  await repository.commitImport(analysis);
  const exported = validatePack(await repository.exportPack());
  for (const record of [exported.sources.at(-1), exported.nodes.at(-1), exported.edges.at(-1), exported.scaffolds.at(-1), exported.collections.at(-1)]) {
    assert.deepEqual(record.metadata, nested);
  }
  const target = new LexiconRepository(new MemoryDatabase(repositorySeed()));
  await target.replaceFromPack(exported);
  const reexported = validatePack(await target.exportPack());
  for (const storeName of ["sources", "nodes", "edges", "scaffolds", "collections"]) assert.deepEqual(reexported[storeName], exported[storeName]);
});

test("nested dangerous and hand-constructed non-JSON metadata block imports without writes", async () => {
  const placements = [
    ["source", (metadata) => ({ source: { kind: "test", metadata }, nodes: [{ id: "new", label: "Safe node" }] })],
    ["node", (metadata) => ({ nodes: [{ id: "new", label: "Safe node", metadata }] })],
    ["edge", (metadata) => ({ nodes: [{ id: "new", label: "Safe node" }], edges: [{ source: "new", target: "node:alpha", metadata }] })],
    ["scaffold", (metadata) => ({ nodes: [{ id: "new", label: "Safe node" }], scaffolds: [{ name: "Safe scaffold", rule: { op: "all", rules: [] }, metadata }] })],
    ["collection", (metadata) => ({ nodes: [{ id: "new", label: "Safe node" }], collections: [{ name: "Safe collection", members: ["new"], metadata }] })]
  ];
  for (const dangerousKey of ["__proto__", "prototype", "constructor"]) {
    const metadata = JSON.parse(`{"outer":{"${dangerousKey}":true}}`);
    for (const [name, makePayload] of placements) {
      const database = new MemoryDatabase(repositorySeed());
      const repository = new LexiconRepository(database);
      const before = await snapshotStores(database);
      const draft = parseImport(JSON.stringify(makePayload(metadata)), "json");
      assert.ok(draft.diagnostics.some((item) => item.severity === "error" && item.path?.includes(dangerousKey)), `${name} ${dangerousKey}`);
      const analysis = analyzeImportDraft(draft, await database.getAll("nodes"), await database.getAll("edges"));
      await assert.rejects(() => repository.commitImport(analysis), /fatal diagnostic/);
      assert.deepEqual(await snapshotStores(database), before);
    }
  }

  const database = new MemoryDatabase(repositorySeed());
  const repository = new LexiconRepository(database);
  const before = await snapshotStores(database);
  const draft = parseImport(JSON.stringify({ nodes: [{ id: "new", label: "Hand constructed" }] }), "json");
  draft.candidateNodes[0].metadata = { callback: () => true };
  const analysis = analyzeImportDraft(draft, await database.getAll("nodes"), await database.getAll("edges"));
  await assert.rejects(() => repository.commitImport(analysis), /fatal diagnostic/);
  assert.deepEqual(await snapshotStores(database), before);
});

test("canonical node projection excludes staging fields through export, validation, and replacement", async () => {
  const database = new MemoryDatabase();
  const repository = new LexiconRepository(database);
  const analysis = analyzeImportDraft(parseImport(JSON.stringify({
    nodes: [{ id: "external:projected", label: "Projected node", metadata: { retainedExtension: { value: 7 } } }]
  }), "json"), []);
  analysis.draft.candidateNodes[0].syntheticUnknownStagingField = "must-not-survive";
  await repository.commitImport(analysis);

  const forbidden = ["tempId", "externalId", "identityKind", "importPath", "syntheticUnknownStagingField"];
  const committed = (await database.getAll("nodes"))[0];
  for (const field of forbidden) assert.equal(Object.hasOwn(committed, field), false, field);
  assert.deepEqual(committed.metadata.retainedExtension, { value: 7 });

  const exported = await repository.exportPack();
  for (const field of forbidden) assert.equal(Object.hasOwn(exported.nodes[0], field), false, `export:${field}`);
  exported.nodes[0].importPath = "synthetic-pack-staging-path";
  exported.nodes[0].syntheticUnknownStagingField = "synthetic-pack-field";
  await repository.replaceFromPack(exported);
  const restored = (await database.getAll("nodes"))[0];
  for (const field of forbidden) assert.equal(Object.hasOwn(restored, field), false, `replace:${field}`);
  assert.deepEqual(restored.metadata.retainedExtension, { value: 7 });
});

test("reused-node updates retain canonical semantics and remove legacy staging properties", async () => {
  const existing = {
    ...node("node:legacy", "Legacy projected"),
    description: "Retained description",
    metadata: { retained: true },
    identityKind: "legacy-staging",
    importPath: "legacy-path",
    syntheticUnknownStagingField: true
  };
  const database = new MemoryDatabase({
    nodes: [existing],
    sources: [{ id: "source:original", kind: "test", title: "Original", provider: "tests", model: "fixture", contentHash: "original", createdAt: existing.createdAt }]
  });
  const repository = new LexiconRepository(database);
  const analysis = analyzeImportDraft(parseImport(JSON.stringify({ nodes: [
    { id: "candidate:legacy", label: "Legacy projected", kind: "lexeme" }
  ] }), "json"), [existing]);
  await repository.commitImport(analysis);
  const updated = (await database.getAll("nodes"))[0];
  assert.equal(updated.description, "Retained description");
  assert.deepEqual(updated.metadata, { retained: true });
  assert.equal(Object.hasOwn(updated, "identityKind"), false);
  assert.equal(Object.hasOwn(updated, "importPath"), false);
  assert.equal(Object.hasOwn(updated, "syntheticUnknownStagingField"), false);
});

test("scaffold import and pack replacement preserve omitted, null, and empty relation filters", async () => {
  const database = new MemoryDatabase();
  const repository = new LexiconRepository(database);
  const analysis = analyzeImportDraft(parseImport(JSON.stringify({
    nodes: [{ id: "anchor", label: "Anchor" }],
    scaffolds: [
      { name: "Omitted", rule: { op: "relatedTo", nodeId: "anchor", maxDepth: 1 } },
      { name: "Null", rule: { op: "relatedTo", nodeId: "anchor", maxDepth: 1, relationTypes: null } },
      { name: "Empty", rule: { op: "relatedTo", nodeId: "anchor", maxDepth: 1, relationTypes: [] } }
    ]
  }), "json"), []);
  await repository.commitImport(analysis);
  const assertStates = (scaffolds) => {
    const byName = new Map(scaffolds.map((entry) => [entry.name, entry.rule]));
    assert.equal(Object.hasOwn(byName.get("Omitted"), "relationTypes"), false);
    assert.equal(byName.get("Null").relationTypes, null);
    assert.deepEqual(byName.get("Empty").relationTypes, []);
  };
  assertStates(await database.getAll("scaffolds"));
  const pack = await repository.exportPack();
  assertStates(pack.scaffolds);
  await repository.replaceFromPack(pack);
  assertStates(await database.getAll("scaffolds"));
});

test("commit preserves explicit same-label identities across edges, collections, pins, and relatedTo rules", async () => {
  const database = new MemoryDatabase();
  const repository = new LexiconRepository(database);
  const draft = parseImport(JSON.stringify({
    nodes: [
      { id: "a", label: "Interoperability", kind: "lexeme", description: "Protocol sense" },
      { id: "b", label: " interoperability ", kind: "lexeme", description: "Organizational sense" },
      { id: "c", label: "Architecture", kind: "domain" }
    ],
    edges: [{ source: "b", target: "c", relationType: "RELATED_TO" }],
    collections: [{ name: "Collection", members: ["b", "c", "b"] }],
    scaffolds: [{
      name: "Scaffold",
      pinnedIncludes: ["b", "b"],
      rule: { op: "relatedTo", nodeId: "b", maxDepth: 2 }
    }]
  }), "json");
  const analysis = analyzeImportDraft(draft, []);
  const batch = await repository.commitImport(analysis);
  assert.equal(batch.summary.createdNodes, 3);
  const createdNodes = await database.getAll("nodes");
  const interoperability = createdNodes.find((record) => record.description === "Organizational sense");
  const collection = (await database.getAll("collections"))[0];
  const scaffold = (await database.getAll("scaffolds"))[0];
  assert.equal(collection.memberNodeIds.filter((id) => id === interoperability.id).length, 1);
  assert.deepEqual(scaffold.pinnedIncludes, [interoperability.id]);
  assert.equal(scaffold.rule.nodeId, interoperability.id);
});

test("bank senses retain separate references independent of structured input order", async () => {
  const payload = {
    nodes: [
      { id: "bank-finance", label: "Bank", kind: "concept", description: "Financial institution", metadata: { sense: "finance" } },
      { id: "bank-river", label: "Bank", kind: "concept", description: "River edge", metadata: { sense: "river" } },
      { id: "money", label: "Money", kind: "concept" },
      { id: "river", label: "River", kind: "concept" }
    ],
    edges: [
      { source: "bank-finance", target: "money", relationType: "RELATED_TO" },
      { source: "bank-river", target: "river", relationType: "RELATED_TO" }
    ],
    collections: [{ name: "Both banks", members: ["bank-finance", "bank-river"] }],
    scaffolds: [{ name: "Bank senses", pinnedIncludes: ["bank-finance", "bank-river"], rule: { op: "all", rules: [{ op: "relatedTo", nodeId: "bank-river" }] } }]
  };
  for (const nodes of [payload.nodes, [...payload.nodes].reverse()]) {
    const database = new MemoryDatabase();
    const repository = new LexiconRepository(database);
    const analysis = analyzeImportDraft(parseImport(JSON.stringify({ ...payload, nodes }), "json"), []);
    const batch = await repository.commitImport(analysis);
    assert.equal(batch.summary.createdNodes, 4);
    const created = await database.getAll("nodes");
    const finance = created.find((record) => record.metadata.sense === "finance");
    const riverBank = created.find((record) => record.metadata.sense === "river");
    assert.ok(finance && riverBank && finance.id !== riverBank.id);
    const collection = (await database.getAll("collections"))[0];
    assert.deepEqual(new Set(collection.memberNodeIds), new Set([finance.id, riverBank.id]));
    const scaffold = (await database.getAll("scaffolds"))[0];
    assert.deepEqual(new Set(scaffold.pinnedIncludes), new Set([finance.id, riverBank.id]));
    assert.equal(scaffold.rule.rules[0].nodeId, riverBank.id);
    const edges = await database.getAll("edges");
    assert.equal(edges.filter((edge) => edge.sourceNodeId === finance.id).length, 1);
    assert.equal(edges.filter((edge) => edge.sourceNodeId === riverBank.id).length, 1);
  }
});

test("reference ownership collisions are fatal and leave every store unchanged", async () => {
  const seed = repositorySeed();
  const database = new MemoryDatabase(seed);
  const repository = new LexiconRepository(database);
  const before = await snapshotStores(database);
  const canonicalCollision = analyzeImportDraft(parseImport(JSON.stringify({ nodes: [
    { id: "node:alpha", label: "Different alpha", kind: "concept" }
  ] }), "json"), seed.nodes, seed.edges);
  const collisionPlan = summarizeImportPlan(canonicalCollision, {}, seed.nodes, seed.edges);
  assert.ok(collisionPlan.diagnostics.some((item) => item.code === "CANDIDATE_CANONICAL_ID_COLLISION" && item.path));
  await assert.rejects(() => repository.commitImport(canonicalCollision), /fatal diagnostic/);
  assert.deepEqual(await snapshotStores(database), before);

  const duplicateOwner = analyzeImportDraft(parseImport(JSON.stringify({ nodes: [
    { id: "first", label: "First" }, { id: "second", label: "Second" }
  ] }), "json"), seed.nodes, seed.edges);
  duplicateOwner.draft.candidateNodes[1].externalId = "first";
  const duplicatePlan = summarizeImportPlan(duplicateOwner, {}, seed.nodes, seed.edges);
  assert.ok(duplicatePlan.diagnostics.some((item) => item.code === "DUPLICATE_CANDIDATE_ID" && item.path));
  await assert.rejects(() => repository.commitImport(duplicateOwner), /fatal diagnostic/);
  assert.deepEqual(await snapshotStores(database), before);

  const duplicateTemporaryId = analyzeImportDraft(parseImport(JSON.stringify({ nodes: [
    { id: "first", label: "First" }, { id: "second", label: "Second" }
  ] }), "json"), seed.nodes, seed.edges);
  duplicateTemporaryId.draft.candidateNodes[1].tempId = "first";
  duplicateTemporaryId.draft.candidateNodes[1].externalId = "first";
  const duplicateTemporaryPlan = summarizeImportPlan(duplicateTemporaryId, {}, seed.nodes, seed.edges);
  assert.ok(duplicateTemporaryPlan.diagnostics.some((item) => item.code === "DUPLICATE_CANDIDATE_ID" && item.path));
  await assert.rejects(() => repository.commitImport(duplicateTemporaryId), /fatal diagnostic/);
  assert.deepEqual(await snapshotStores(database), before);
});

test("commit preparation defensively rejects malformed hand-constructed features and rules", async () => {
  const database = new MemoryDatabase();
  const repository = new LexiconRepository(database);
  for (const mutate of [
    (analysis) => { analysis.draft.candidateNodes[0].features.prefixes = "bad"; },
    (analysis) => { analysis.draft.candidateScaffolds[0].rule = { op: "all", rules: "bad" }; }
  ]) {
    const analysis = analyzeImportDraft(parseImport(JSON.stringify({
      nodes: [{ id: "safe", label: "Safe" }],
      scaffolds: [{ name: "Safe scaffold", rule: { op: "all", rules: [] } }]
    }), "json"), []);
    mutate(analysis);
    await assert.rejects(() => repository.commitImport(analysis), /fatal diagnostic/);
    assert.deepEqual(await snapshotStores(database), Object.fromEntries(STORE_NAMES.map((name) => [name, []])));
  }
});


test("plan detects self-edges created by reuse decisions", () => {
  const existing = [node("node:alpha", "Alpha")];
  const draft = parseImport(JSON.stringify({
    nodes: [
      { id: "a", label: "Alpha", kind: "lexeme" },
      { id: "b", label: "Alpha variant", kind: "lexeme" }
    ],
    edges: [{ source: "a", target: "b", relationType: "RELATED_TO" }]
  }), "json");
  const analysis = analyzeImportDraft(draft, existing);
  const plan = summarizeImportPlan(analysis, {
    b: { action: "reuse", existingNodeId: "node:alpha" }
  }, existing);
  assert.ok(plan.diagnostics.some((item) => item.code === "RESOLVED_SELF_EDGE"));
});

test("plan and commit deterministically collapse duplicate edges after node resolution", async () => {
  const seed = repositorySeed();
  const database = new MemoryDatabase(seed);
  const repository = new LexiconRepository(database);
  const draft = parseImport(JSON.stringify({
    nodes: [
      { id: "a", label: "Alpha", kind: "lexeme" },
      { id: "alpha-alias", label: "Alpha alias", kind: "lexeme" },
      { id: "b", label: "Beta", kind: "concept" }
    ],
    edges: [
      { source: "a", target: "b", relationType: "RELATED_TO" },
      { source: "alpha-alias", target: "b", relationType: "RELATED_TO" }
    ]
  }), "json");
  const analysis = analyzeImportDraft(draft, seed.nodes, seed.edges);
  const overrides = { "alpha-alias": { action: "reuse", existingNodeId: "node:alpha" } };
  const plan = summarizeImportPlan(analysis, overrides, seed.nodes, seed.edges);
  assert.equal(plan.counts.reusedEdges, 1);
  assert.equal(plan.counts.createdEdges, 0);
  assert.equal(plan.counts.deduplicatedEdges, 0);
  const batch = await repository.commitImport(analysis, overrides);
  assert.equal(batch.summary.reusedEdges, 1);
  assert.equal((await database.getAll("edges")).length, 1);
});

test("transaction failure leaves every store unchanged", async () => {
  const seed = repositorySeed();
  const database = new MemoryDatabase(seed, 2);
  const repository = new LexiconRepository(database);
  const before = structuredClone(Object.fromEntries(await Promise.all(STORE_NAMES.map(async (name) => [name, await database.getAll(name)]))));
  const draft = parseImport(JSON.stringify({ nodes: [{ id: "new", label: "New term" }] }), "json");
  const analysis = analyzeImportDraft(draft, seed.nodes, seed.edges);
  await assert.rejects(() => repository.commitImport(analysis), /Injected transaction failure/);
  const after = Object.fromEntries(await Promise.all(STORE_NAMES.map(async (name) => [name, await database.getAll(name)])));
  assert.deepEqual(after, before);
});

async function snapshotStores(database) {
  return Object.fromEntries(await Promise.all(STORE_NAMES.map(async (name) => [name, await database.getAll(name)])));
}
