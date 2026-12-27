import test from "node:test";
import assert from "node:assert/strict";
import { LexiconRepository, validatePack } from "../app/src/data/repository.js";
import { ALL_TRANSACTIONAL_STORES as STORE_NAMES } from "../app/src/data/storeCatalog.js";

const TIMESTAMP = "2026-08-16T12:00:00.000Z";
const WEIGHTS = Object.freeze({
  queryRelevance: 1,
  graphProximity: 1,
  specificity: 1,
  technicality: 1,
  rarity: 1,
  lexicalComplexity: 1,
  connectivity: 1,
  sourceConfidence: 1,
  ambiguityPenalty: 1
});

function validPack(label = "Alpha") {
  return {
    schemaVersion: "context-lexicon.pack/1.0",
    exportedAt: TIMESTAMP,
    appVersion: "0.1.0",
    nodes: [{
      id: "node:alpha",
      canonicalLabel: label,
      normalizedLabel: "wrong",
      kind: "lexeme",
      language: "en",
      description: "",
      tags: ["test", "test"],
      features: {
        letterCount: 5,
        syllableCount: 2,
        technicality: 0.5,
        rarity: 0.5,
        specificity: 0.5,
        ambiguity: 0.2,
        academicRegister: 0.5,
        prefixes: [],
        suffixes: []
      },
      confidence: 0.9,
      status: "accepted",
      sourceIds: ["source:one"],
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP
    }],
    edges: [],
    scaffolds: [{
      id: "scaffold:one",
      name: "Scaffold",
      description: "",
      mode: "live",
      rule: {
        op: "relatedTo",
        nodeId: "node:alpha",
        maxDepth: 2,
        relationTypes: ["RELATED_TO"],
        minimumConfidence: 0.4
      },
      pinnedIncludes: ["node:alpha", "node:alpha"],
      pinnedExcludes: [],
      sourceIds: ["source:one"],
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP
    }],
    collections: [{
      id: "collection:one",
      name: "Collection",
      description: "",
      memberNodeIds: ["node:alpha", "node:alpha"],
      sourceIds: ["source:one"],
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP
    }],
    profiles: [{
      id: "profile:one",
      name: "Profile",
      description: "",
      weights: { ...WEIGHTS },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP
    }],
    sources: [{
      id: "source:one",
      kind: "llm",
      title: "Source",
      provider: "provider",
      model: "model",
      contentHash: "hash",
      rawContent: "private raw body",
      createdAt: TIMESTAMP
    }],
    generatedInfusions: []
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
        if (this.failAfterPuts !== null && puts > this.failAfterPuts) throw new Error("Injected pack write failure");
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

function snapshot(database) {
  return Promise.all(STORE_NAMES.map(async (name) => [name, await database.getAll(name)]))
    .then((entries) => Object.fromEntries(entries));
}

test("pack validation normalizes safe derived fields and strips raw sources", () => {
  const pack = validatePack(validPack());
  assert.equal(pack.nodes[0].normalizedLabel, "alpha");
  assert.deepEqual(pack.nodes[0].tags, ["test"]);
  assert.deepEqual(pack.collections[0].memberNodeIds, ["node:alpha"]);
  assert.deepEqual(pack.scaffolds[0].pinnedIncludes, ["node:alpha"]);
  assert.equal("rawContent" in pack.sources[0], false);
  assert.ok(pack.validation.warnings.some((item) => item.code === "NORMALIZED_LABEL_RECOMPUTED"));
  assert.ok(pack.validation.warnings.some((item) => item.code === "RAW_SOURCE_REMOVED"));
});

test("pack validation rejects duplicate ids, semantic edges, and dangling references", () => {
  const duplicate = validPack();
  duplicate.collections.push({ ...duplicate.collections[0] });
  assert.throws(() => validatePack(duplicate), /Duplicate id/);

  const dangling = validPack();
  dangling.edges = [{
    id: "edge:one",
    sourceNodeId: "node:alpha",
    targetNodeId: "node:missing",
    relationType: "RELATED_TO",
    confidence: 0.9,
    weight: 1,
    status: "accepted",
    sourceIds: ["source:one"],
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP
  }];
  assert.throws(() => validatePack(dangling), /Missing target node/);

  const semanticDuplicate = validPack();
  semanticDuplicate.nodes.push({ ...semanticDuplicate.nodes[0], id: "node:beta", canonicalLabel: "Beta" });
  const edge = {
    id: "edge:one",
    sourceNodeId: "node:alpha",
    targetNodeId: "node:beta",
    relationType: "RELATED_TO",
    confidence: 0.9,
    weight: 1,
    status: "accepted",
    sourceIds: ["source:one"],
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP
  };
  semanticDuplicate.edges = [edge, { ...edge, id: "edge:two" }];
  assert.throws(() => validatePack(semanticDuplicate), /Duplicate canonical edge key/);
});

test("pack validation bounds rule vocabulary and complete profile weights", () => {
  const badRule = validPack();
  badRule.scaffolds[0].rule = { op: "execute", command: "anything" };
  assert.throws(() => validatePack(badRule), /Unsupported rule operator/);

  const badComparator = validPack();
  badComparator.scaffolds[0].rule = {
    op: "compare",
    field: "features.technicality",
    comparator: "approximately",
    value: 0.5
  };
  assert.throws(() => validatePack(badComparator), /Unsupported comparator/);

  const incompleteProfile = validPack();
  delete incompleteProfile.profiles[0].weights.queryRelevance;
  assert.throws(() => validatePack(incompleteProfile), /Missing compiler weight/);
});

test("generated infusion pack defaults and selected-object contract match pack 1.0", () => {
  const legacy = validPack();
  legacy.generatedInfusions = [{
    id: "infusion:legacy",
    manifest: { schemaVersion: "context-lexicon.infusion/1.0" },
    createdAt: TIMESTAMP
  }];
  const normalized = validatePack(legacy).generatedInfusions[0];
  assert.equal(normalized.output, "");
  assert.deepEqual(normalized.selected, []);

  for (const selected of [[1], ["term"], [null], [[]]]) {
    const invalid = validPack();
    invalid.generatedInfusions = [{ ...legacy.generatedInfusions[0], output: "", selected }];
    assert.throws(() => validatePack(invalid), /plain JSON object/i);
  }
  for (const selected of [[{}], [{ nodeId: "node:alpha", score: 0, reasons: ["query"] }]]) {
    const valid = validPack();
    valid.generatedInfusions = [{ ...legacy.generatedInfusions[0], output: "", selected }];
    assert.deepEqual(validatePack(valid).generatedInfusions[0].selected, selected);
  }
  const excessive = validPack();
  excessive.generatedInfusions = [{ ...legacy.generatedInfusions[0], output: "", selected: Array.from({ length: 25_001 }, () => ({})) }];
  assert.throws(() => validatePack(excessive), /25,000/);
});

test("pack and staged import share lexical feature validation and safe partial normalization", async () => {
  const staged = await import("../app/src/domain/importers.js");
  const partialPack = validPack("Neurobiology");
  partialPack.nodes[0].features = { technicality: 0.8, prefixes: ["neuro"] };
  const packedFeatures = validatePack(partialPack).nodes[0].features;
  const draft = staged.parseImport(JSON.stringify({ nodes: [{ id: "node", label: "Neurobiology", features: { technicality: 0.8, prefixes: ["neuro"] } }] }), "json");
  assert.deepEqual(draft.candidateNodes[0].features, packedFeatures);

  const malformed = { letterCount: "not-a-number", syllableCount: -42, prefixes: { unexpected: true }, suffixes: "ology" };
  const malformedPack = validPack();
  malformedPack.nodes[0].features = malformed;
  assert.throws(() => validatePack(malformedPack), (error) => error.code === "INVALID_NUMBER" && error.path?.includes("features.letterCount"));
  const malformedDraft = staged.parseImport(JSON.stringify({ nodes: [{ id: "node", label: "Example", features: malformed }] }), "json");
  assert.ok(malformedDraft.diagnostics.some((item) => item.code === "INVALID_NUMBER" && item.path?.includes("features.letterCount")));
});

test("failed destructive replacement preserves the prior workspace", async () => {
  const existing = validatePack(validPack("Existing"));
  const database = new MemoryDatabase({
    nodes: existing.nodes,
    edges: existing.edges,
    scaffolds: existing.scaffolds,
    collections: existing.collections,
    profiles: existing.profiles,
    sources: existing.sources,
    generatedInfusions: existing.generatedInfusions
  }, 2);
  const repository = new LexiconRepository(database);
  const before = await snapshot(database);
  await assert.rejects(() => repository.replaceFromPack(validPack("Replacement")), /Injected pack write failure/);
  assert.deepEqual(await snapshot(database), before);
});

test("successful replacement can be undone from the in-memory recovery snapshot", async () => {
  const existing = validatePack(validPack("Existing"));
  const database = new MemoryDatabase({
    nodes: existing.nodes,
    edges: existing.edges,
    scaffolds: existing.scaffolds,
    collections: existing.collections,
    profiles: existing.profiles,
    sources: existing.sources,
    generatedInfusions: existing.generatedInfusions
  });
  const repository = new LexiconRepository(database);
  const before = await snapshot(database);
  const result = await repository.replaceFromPack(validPack("Replacement"));
  assert.equal(result.recoveryAvailable, true);
  assert.equal((await database.getAll("nodes"))[0].canonicalLabel, "Replacement");
  await repository.restoreLastPackRecovery();
  assert.deepEqual(await snapshot(database), before);
  await assert.rejects(() => repository.restoreLastPackRecovery(), /No in-memory pack recovery snapshot/);
});
