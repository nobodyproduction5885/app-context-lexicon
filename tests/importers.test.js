import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeImportDraft,
  detectImportFormat,
  parseImport,
  resolveImportDecisions
} from "../app/src/domain/importers.js";
import { createDemoData } from "../app/src/data/seed.js";

test("detects supported universal input formats", () => {
  assert.equal(detectImportFormat("cardiology"), "plain");
  assert.equal(detectImportFormat("one, two, three"), "delimited");
  assert.equal(detectImportFormat("# Domain\n- term"), "markdown");
  assert.equal(detectImportFormat('{"terms":["one"]}'), "json");
  assert.equal(detectImportFormat("term,kind\none,lexeme"), "csv");
});

test("parses a delimited list and removes duplicate input terms", () => {
  const draft = parseImport("idempotency, observability, idempotency", "delimited");
  assert.equal(draft.candidateNodes.length, 2);
  assert.equal(draft.diagnostics[0].code, "DUPLICATE_INPUT");
});

test("Markdown headings create domains and hierarchy edges", () => {
  const draft = parseImport("# Medicine\n## Cardiology\n- arrhythmogenesis", "markdown");
  assert.equal(draft.candidateNodes.length, 3);
  assert.ok(draft.candidateEdges.some((edge) => edge.relationType === "SPECIALIZES"));
  assert.ok(draft.candidateEdges.some((edge) => edge.relationType === "IN_DOMAIN"));
});

test("JSON accepts an empty scaffold without nodes", () => {
  const draft = parseImport(JSON.stringify({ kind: "scaffold", name: "Future terms", rule: { op: "all", rules: [] } }), "json");
  assert.equal(draft.candidateNodes.length, 0);
  assert.equal(draft.candidateScaffolds.length, 1);
});

test("analysis reuses exact existing objects and flags ambiguous labels", () => {
  const demo = createDemoData();
  const exact = analyzeImportDraft(parseImport("reconciliation", "plain"), demo.nodes);
  assert.equal(exact.summary.exactMatches, 1);
  assert.equal(exact.decisions.values().next().value.action, "reuse");

  const ambiguousExisting = [...demo.nodes, { ...demo.nodes[0], id: "concept:finance", kind: "concept" }];
  const ambiguous = analyzeImportDraft(parseImport(JSON.stringify({ nodes: [{ label: "Finance", kind: "lexeme" }] }), "json"), ambiguousExisting);
  assert.ok(ambiguous.conflicts.some((conflict) => conflict.type === "AMBIGUOUS_LABEL"));
});

test("detects and parses JSON Lines node and edge records", () => {
  const raw = [
    JSON.stringify({ recordType: "node", id: "term:a", label: "chronobiological entrainment", kind: "phrase" }),
    JSON.stringify({ recordType: "node", id: "domain:a", label: "Chronobiology", kind: "domain" }),
    JSON.stringify({ recordType: "edge", source: "term:a", target: "domain:a", relationType: "IN_DOMAIN", confidence: 0.91 })
  ].join("\n");
  assert.equal(detectImportFormat(raw), "jsonl");
  const draft = parseImport(raw, "auto");
  assert.equal(draft.format, "jsonl");
  assert.equal(draft.candidateNodes.length, 2);
  assert.equal(draft.candidateEdges.length, 1);
  assert.equal(draft.candidateEdges[0].relationType, "IN_DOMAIN");
});

test("graph imports preserve distinct explicit identities even when labels and kinds match", () => {
  const draft = parseImport(JSON.stringify({
    nodes: [
      { id: "a", label: "Interoperability", kind: "lexeme" },
      { id: "b", label: " interoperability ", kind: "lexeme" },
      { id: "c", label: "Architecture", kind: "domain" }
    ],
    edges: [
      { source: "b", target: "c", relationType: "supports" }
    ]
  }), "json");
  assert.equal(draft.candidateNodes.length, 3);
  assert.equal(draft.candidateEdges.length, 1);
  assert.equal(draft.candidateEdges[0].sourceRef, "b");
  assert.equal(draft.candidateEdges[0].relationType, "RELATED_TO");
  assert.ok(draft.diagnostics.some((item) => item.code === "UNKNOWN_RELATIONSHIP"));
});

test("graph JSON preserves supported source metadata while retaining local raw input", () => {
  const raw = JSON.stringify({
    source: {
      kind: "llm",
      provider: "local-provider",
      model: "specialist-model",
      title: "Cardiology vocabulary",
      capturedAt: "2026-08-17T00:00:00.000Z",
      metadata: { requestId: "request-1" }
    },
    nodes: [{ id: "term:a", label: "arrhythmogenesis", kind: "lexeme" }]
  });
  const draft = parseImport(raw, "json");
  assert.equal(draft.source.kind, "llm");
  assert.equal(draft.source.provider, "local-provider");
  assert.equal(draft.source.model, "specialist-model");
  assert.equal(draft.source.title, "Cardiology vocabulary");
  assert.deepEqual(draft.source.metadata, { requestId: "request-1" });
  assert.equal(draft.source.raw, raw);
});

test("valid JSON scalars return deterministic fatal diagnostics rather than throwing", () => {
  for (const raw of ["null", "42", "true"]) {
    const draft = parseImport(raw, "json");
    assert.equal(draft.candidateNodes.length, 0);
    assert.ok(draft.diagnostics.some((item) => item.code === "UNSUPPORTED_JSON_SCALAR" && item.severity === "error"));
  }
});

test("malformed string tags are normalized with a visible warning", () => {
  const draft = parseImport(JSON.stringify({
    nodes: [{ id: "term:a", label: "transactional integrity", kind: "phrase", tags: "finance;development" }]
  }), "json");
  assert.deepEqual(draft.candidateNodes[0].tags, ["finance", "development"]);
  assert.ok(draft.diagnostics.some((item) => item.code === "NORMALIZED_STRING_LIST"));
});

test("pack-shaped JSON is routed away from the graph import path", () => {
  const draft = parseImport(JSON.stringify({
    schemaVersion: "context-lexicon.pack/1.0",
    nodes: [], edges: [], scaffolds: [], collections: [], profiles: []
  }), "json");
  assert.equal(draft.candidateNodes.length, 0);
  assert.ok(draft.diagnostics.some((item) => item.code === "PACK_IMPORT_REQUIRES_PACKS_WORKSPACE" && item.severity === "error"));
});

test("analysis reports every unresolved graph and structure reference before commit", () => {
  const draft = parseImport(JSON.stringify({
    nodes: [{ id: "term:a", label: "idempotency", kind: "concept" }],
    edges: [{ source: "term:a", target: "missing:node", relationType: "RELATED_TO" }],
    collections: [{ name: "Broken", members: ["term:a", "missing:member"] }],
    scaffolds: [{
      name: "Broken scaffold",
      rule: { op: "relatedTo", nodeId: "missing:rule", maxDepth: 2 },
      pinnedIncludes: ["missing:pin"]
    }]
  }), "json");
  const analysis = analyzeImportDraft(draft, []);
  const unresolved = analysis.referenceDiagnostics.filter((item) => item.code === "UNRESOLVED_REFERENCE");
  assert.equal(unresolved.length, 4);
  assert.ok(unresolved.every((item) => item.severity === "error"));
});

test("distinct explicit identities remain distinct through nested relatedTo scaffold rules", () => {
  const draft = parseImport(JSON.stringify({
    nodes: [
      { id: "a", label: "Interoperability", kind: "concept" },
      { id: "b", label: " interoperability ", kind: "concept" }
    ],
    scaffolds: [{
      name: "Near interoperability",
      rule: { op: "all", rules: [{ op: "relatedTo", nodeId: "b", maxDepth: 2 }] }
    }]
  }), "json");
  assert.equal(draft.candidateNodes.length, 2);
  assert.equal(draft.candidateScaffolds[0].rule.rules[0].nodeId, "b");
});

test("equivalent repeated explicit identities consolidate but conflicting claims are fatal", () => {
  const equivalent = parseImport(JSON.stringify({ nodes: [
    { id: "bank-finance", label: "Bank", kind: "concept", description: "Financial institution" },
    { id: "bank-finance", label: "Bank", kind: "concept", description: "Financial institution" }
  ] }), "json");
  assert.equal(equivalent.candidateNodes.length, 1);
  assert.ok(equivalent.diagnostics.some((item) => item.code === "DUPLICATE_EXPLICIT_IDENTITY"));

  const conflicting = parseImport(JSON.stringify({ nodes: [
    { id: "bank", label: "Bank", kind: "concept", description: "Financial institution" },
    { id: "bank", label: "Bank", kind: "concept", description: "River edge" }
  ] }), "json");
  assert.ok(conflicting.diagnostics.some((item) => item.code === "CONFLICTING_EXPLICIT_IDENTITY" && item.severity === "error"));
});

test("staged features and scaffold rules fail closed on malformed canonical values", () => {
  const malformedFeatures = parseImport(JSON.stringify({ nodes: [{
    id: "example", label: "Example", features: { letterCount: "not-a-number", syllableCount: -42, prefixes: { unexpected: true }, suffixes: "ology" }
  }] }), "json");
  assert.ok(malformedFeatures.diagnostics.some((item) => item.severity === "error" && item.path?.includes("features")));

  for (const rule of [
    { op: "all", rules: "not-an-array" },
    { op: "any", rules: {} },
    { op: "not" },
    { op: "execute" },
    { op: "compare", field: "unknown", comparator: "gte", value: 1 },
    { op: "compare", field: "features.rarity", comparator: "approximately", value: 1 },
    { op: "tag", value: {} },
    { op: "relatedTo", nodeId: {}, relationTypes: "RELATED_TO" }
  ]) {
    const draft = parseImport(JSON.stringify({ kind: "scaffold", name: "Malformed", rule }), "json");
    assert.ok(draft.diagnostics.some((item) => item.severity === "error"), JSON.stringify(rule));
  }
});

test("scaffold validation bounds depth and rule-node count while preserving valid nesting", () => {
  const valid = parseImport(JSON.stringify({ kind: "scaffold", name: "Valid nested", rule: { op: "not", rule: { op: "any", rules: [{ op: "tag", value: "finance" }] } } }), "json");
  assert.equal(valid.diagnostics.some((item) => item.severity === "error"), false);

  let tooDeep = { op: "tag", value: "end" };
  for (let index = 0; index < 18; index += 1) tooDeep = { op: "not", rule: tooDeep };
  const depthDraft = parseImport(JSON.stringify({ kind: "scaffold", name: "Too deep", rule: tooDeep }), "json");
  assert.ok(depthDraft.diagnostics.some((item) => item.code === "RULE_DEPTH_LIMIT"));

  const nodeDraft = parseImport(JSON.stringify({ kind: "scaffold", name: "Too many", rule: { op: "all", rules: Array.from({ length: 513 }, () => ({ op: "tag", value: "x" })) } }), "json");
  assert.ok(nodeDraft.diagnostics.some((item) => item.code === "RULE_NODE_LIMIT"));
});

test("final decision summaries use overrides rather than initial recommendations", () => {
  const demo = createDemoData();
  const analysis = analyzeImportDraft(parseImport("reconciliation, entirely new term", "delimited"), demo.nodes);
  const exactCandidate = analysis.draft.candidateNodes.find((node) => node.normalizedLabel === "reconciliation");
  const newCandidate = analysis.draft.candidateNodes.find((node) => node.normalizedLabel === "entirely new term");
  const resolved = resolveImportDecisions(analysis, {
    [exactCandidate.tempId]: { action: "skip" },
    [newCandidate.tempId]: { action: "create" }
  });
  assert.deepEqual(resolved.summary, { create: 1, reuse: 0, skip: 1, unresolvedReviews: 0 });
});

test("generated LLM requests embed the interchange contract and scale controls", async () => {
  const { generateLlmImportPrompt } = await import("../app/src/domain/importers.js");
  const prompt = generateLlmImportPrompt({
    categories: ["finance", "distributed systems"],
    targetNodeCount: 400,
    expansion: "aggressive"
  });
  assert.match(prompt, /context-lexicon\.graph-import\/1\.0/);
  assert.match(prompt, /approximately 400 nonduplicate nodes/);
  assert.match(prompt, /Allowed relationship types:/);
  assert.match(prompt, /Return only valid JSON/);
});
