import { readFileSync } from "node:fs";
import { INTENT_EXPRESSION_EXAMPLE_TEXT } from "../app/src/domain/intentExpressionExample.js";
import { parseImport, analyzeImportDraft } from "../app/src/domain/importers.js";
import { createDemoData } from "../app/src/data/seed.js";
import test from "node:test";
import assert from "node:assert/strict";
import {
  INTENT_REQUEST_VERSION, INTENT_RESULT_VERSION, INTENT_SELECTION_VERSION,
  INTENT_LIMITS, INTENT_GROUPS, suggestIntentTerms, composeIntentSelection,
  INTENT_COVERAGE_VERSION, surveyIntentGraph
} from "../app/src/domain/intentSuggestions.js";

const base = (id, label, kind = "lexeme", extra = {}) => ({
  id, canonicalLabel: label, normalizedLabel: label.toLowerCase(), kind,
  status: "accepted", description: "Meaning for " + label, ...extra
});
const link = (id, sourceNodeId, targetNodeId, relationType, confidence = 0.9, extra = {}) => ({
  id, sourceNodeId, targetNodeId, relationType, confidence,
  status: "accepted", sourceIds: ["source:manual-reviewed"], ...extra
});
const request = (query = "simple", extra = {}) => ({
  schemaVersion: INTENT_REQUEST_VERSION, query, ...extra
});
const seed = base("node:simple", "simple");
const clear = base("node:clear", "clear");
const precise = base("node:precise", "precise");
const related = base("node:accessible", "accessible");
const broad = base("node:general", "general");
const opposite = base("node:ornate", "ornate");

function reference() {
  return {
    nodes: [seed, clear, precise, related, broad, opposite],
    edges: [
      link("edge:syn", seed.id, clear.id, "SYNONYM_OF", 0.9),
      link("edge:precise", seed.id, precise.id, "BROADER_THAN", 0.8),
      link("edge:related", seed.id, related.id, "RELATED_TO", 0.7),
      link("edge:general", seed.id, broad.id, "IS_A", 0.78),
      link("edge:avoid", seed.id, opposite.id, "ANTONYM_OF", 0.8)
    ]
  };
}
function run(graph = reference(), req = request()) {
  return suggestIntentTerms({ ...graph, request: req });
}

test("Intent Composer uses versioned, direct curated evidence and explicit non-synonym groups", () => {
  const graph = reference(), frozen = JSON.stringify(graph);
  const result = run(graph);
  assert.equal(result.schemaVersion, INTENT_RESULT_VERSION);
  assert.equal(result.status, "ready");
  assert.equal(result.source.nodeId, seed.id);
  assert.deepEqual(result.suggestions.map(row => [row.nodeId, row.group]), [
    [clear.id, "synonym"], [precise.id, "precise"], [related.id, "related"],
    [broad.id, "broader"], [opposite.id, "avoid"]
  ]);
  assert.equal(result.suggestions.find(row => row.nodeId === related.id).relationType, "RELATED_TO");
  assert.match(result.suggestions.find(row => row.nodeId === related.id).why, /not necessarily|association/i);
  assert.deepEqual(result.suggestions[0].provenanceSourceIds, ["source:manual-reviewed"]);
  assert.equal(result.suggestions[0].edgeId, "edge:syn");
  assert.equal(JSON.stringify(graph), frozen, "Suggestions must never change canonical data");
  assert.equal(result.request.schemaVersion, INTENT_REQUEST_VERSION);
  assert.deepEqual(INTENT_GROUPS.map(g => g.id), ["synonym", "precise", "related", "specialist", "broader", "avoid"]);
});

test("Intent Composer never invents words from an absent or non-linked phrase", () => {
  assert.deepEqual(run(reference(), request("simple, precise, encompassing")).suggestions, []);
  assert.equal(run(reference(), request("simple, precise, encompassing")).status, "no-match");
  assert.equal(run({ nodes: [seed], edges: [] }).status, "no-evidence");
  assert.equal(run({ nodes: [seed, clear], edges: [link("r", seed.id, clear.id, "SYNONYM_OF", 0.1)] }).status, "no-evidence");
  assert.equal(run({ nodes: [seed, clear], edges: [link("r", seed.id, clear.id, "IN_DOMAIN", 0.9)] }).suggestions[0].group, "related");
});

test("Ambiguous homonyms require explicit stable-ID sense selection", () => {
  const duplicate = base("sense:2", "simple", "concept", { description: "Different meaning" });
  const graph = {
    nodes: [seed, duplicate, clear],
    edges: [link("syn1", seed.id, clear.id, "SYNONYM_OF", 0.9)]
  };
  const result = run(graph);
  assert.equal(result.status, "ambiguous");
  assert.deepEqual(result.senses.map(row => row.nodeId), [seed.id, duplicate.id].sort());
  assert.equal(result.source, null);
  assert.deepEqual(result.suggestions, []);
  const resolved = run(graph, request("simple", { sourceNodeId: seed.id }));
  assert.equal(resolved.status, "ready");
  assert.deepEqual(resolved.suggestions.map(row => row.nodeId), [clear.id]);
  const other = run(graph, request("simple", { sourceNodeId: duplicate.id }));
  assert.equal(other.status, "no-evidence");
  assert.throws(() => run(graph, request("simple", { sourceNodeId: clear.id })), /does not match/);
});

test("Direction changes specialization and broader/narrower meaning without claiming synonymy", () => {
  const domain = base("domain:systems", "Systems", "domain");
  const particular = base("concept:distributed", "Distributed", "concept");
  const relation = link("subclass", particular.id, domain.id, "SPECIALIZES");
  assert.equal(run({ nodes: [domain, particular], edges: [relation] }, request("Distributed")).suggestions[0].group, "broader");
  assert.equal(run({ nodes: [domain, particular], edges: [relation] }, request("Systems")).suggestions[0].group, "precise");
  const domainEdge = link("membership", particular.id, domain.id, "IN_DOMAIN");
  const result = run({ nodes: [domain, particular], edges: [domainEdge] }, request("Systems"));
  assert.equal(result.suggestions[0].group, "specialist");
  assert.equal(result.suggestions[0].relationType, "IN_DOMAIN");
  const reverse = run({ nodes: [domain, particular], edges: [domainEdge] }, request("Distributed"));
  assert.equal(reverse.suggestions[0].group, "related");
});

test("Rejected, retired and missing nodes and edges never create suggestions", () => {
  const graph = reference();
  graph.nodes.push(base("node:retired", "retired", "concept", { status: "retired" }));
  graph.edges.push(link("retired", seed.id, "node:retired", "SYNONYM_OF"));
  graph.edges.push(link("missing", seed.id, "node:missing", "SYNONYM_OF"));
  graph.edges.push(link("disabled", seed.id, clear.id, "SYNONYM_OF", 1, { status: "rejected" }));
  graph.edges.push(link("unsupported", seed.id, clear.id, "X_UNTRUSTED_TYPE", 1));
  const result = run(graph);
  assert.equal(result.suggestions.length, 5);
  assert.ok(result.suggestions.every(row => row.nodeId !== "node:retired"));
  assert.equal(run({ nodes: [base("x", "simple", "lexeme", { status: "rejected" }), clear], edges: graph.edges }).status, "no-match");
  assert.equal(run({ nodes: [base("x", "simple", "lexeme", { status: "candidate" }), clear], edges: graph.edges }).status, "no-match");
  assert.equal(run({ nodes: [seed, clear], edges: [link("pending", seed.id, clear.id, "SYNONYM_OF", 1, { status: "pending" })] }).status, "no-evidence");
});

test("Sorted, bounded results choose highest-confidence evidence and stable ID tie-breaks", () => {
  const graph = reference();
  graph.edges.push(link("edge:lower", seed.id, clear.id, "SYNONYM_OF", 0.6));
  graph.edges.push(link("edge:better", seed.id, clear.id, "SYNONYM_OF", 0.99));
  const result = run(graph, request("simple", { maximumResults: 2 }));
  assert.equal(result.suggestions.length, 2);
  assert.equal(result.suggestions[0].edgeId, "edge:better");
  assert.equal(result.availableCount, 5);
  assert.equal(result.truncated, true);
  assert.deepEqual(run(graph, request("simple", { maximumResults: 2 })).suggestions, result.suggestions);
  const reversed = run({ nodes: [...graph.nodes].reverse(), edges: [...graph.edges].reverse() }, request("simple", { maximumResults: 2 }));
  assert.deepEqual(reversed.suggestions, result.suggestions, "Input order must not affect output");
});

test("Specificity and evidence, never rarity or syllable count, determine local ranking", () => {
  const rare = base("b:rare", "polysyllabic-reconditeness", "lexeme", { features: { rarity: 1, syllableCount: 13 } });
  const ordinary = base("a:common", "direct", "lexeme", { features: { rarity: 0, syllableCount: 2 } });
  const graph = {
    nodes: [seed, rare, ordinary],
    edges: [
      link("edge:rare", seed.id, rare.id, "SYNONYM_OF", 0.5),
      link("edge:common", seed.id, ordinary.id, "SYNONYM_OF", 0.9)
    ]
  };
  assert.deepEqual(run(graph).suggestions.map(row => row.nodeId), [ordinary.id, rare.id]);
});

test("Contradictory synonym and contrast edges are surfaced and unselectable", () => {
  const graph = {
    nodes: [seed, clear],
    edges: [
      link("edge:syn", seed.id, clear.id, "SYNONYM_OF"),
      link("edge:contrast", seed.id, clear.id, "CONTRASTS_WITH")
    ]
  };
  const result = run(graph);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.warnings, ["CONFLICTING_SYNONYM_AND_CONTRAST"]);
  assert.equal(result.suggestions.length, 2);
  assert.ok(result.suggestions.every(row => row.conflict));
  assert.throws(() => composeIntentSelection([result.suggestions[0]]), /reviewed/);
});

test("No hidden two-hop inference or mistaken co-occurrence synonymy", () => {
  const graph = {
    nodes: [seed, related, clear],
    edges: [
      link("edge:one", seed.id, related.id, "CO_OCCURS_WITH"),
      link("edge:two", related.id, clear.id, "SYNONYM_OF")
    ]
  };
  const result = run(graph);
  assert.deepEqual(result.suggestions.map(row => [row.nodeId, row.group]), [[related.id, "related"]]);
});

test("Optional group filters are closed enumerations and preserve group order", () => {
  const result = run(reference(), request("simple", { groups: ["avoid", "synonym"] }));
  assert.deepEqual(result.suggestions.map(row => row.group), ["synonym", "avoid"]);
  for (const groups of [[], ["bogus"], ["synonym", "synonym"]])
    assert.throws(() => run(reference(), request("simple", { groups })), /supported suggestion groups/);
});

test("Malformed queries, policy options, graph sizes and confidence are rejected", () => {
  const invalids = [
    request(""), request("\u0000"), request("a".repeat(161)),
    request("simple", { schemaVersion: "intent-v0" }),
    request("simple", { maximumResults: 25 }), request("simple", { maximumResults: 0 }),
    request("simple", { minimumConfidence: NaN }), request("simple", { minimumConfidence: 2 }),
    request("simple", { evilOption: true }), request("simple", { sourceNodeId: "" })
  ];
  for (const entry of invalids) assert.throws(() => run(reference(), entry));
  assert.throws(() => run({ nodes: new Array(INTENT_LIMITS.maximumNodes + 1), edges: [] }), /bounded/);
  assert.throws(() => run({ nodes: [seed], edges: new Array(INTENT_LIMITS.maximumEdges + 1) }), /bounded/);
  assert.throws(() => run({ nodes: [seed, { ...seed }], edges: [] }), /Duplicate canonical/);
  assert.equal(run({ nodes: [seed, clear], edges: [link("bad", seed.id, clear.id, "SYNONYM_OF", 2)] }).status, "no-evidence");
});

test("Accepted source-ID provenance is bounded and labels remain inert text", () => {
  const hostile = base("node:hostile<&", '<img src=x onerror="alert(1)">', "lexeme");
  const result = run({
    nodes: [seed, hostile],
    edges: [link("edge:<&", seed.id, hostile.id, "RELATED_TO", 0.8, {
      sourceIds: ["source:z", "source:b", "source:b", "source:a"]
    })]
  });
  const row = result.suggestions[0];
  assert.equal(row.label, hostile.canonicalLabel);
  assert.equal(row.edgeId, "edge:<&");
  assert.deepEqual(row.provenanceSourceIds, ["source:a", "source:b", "source:z"]);
  assert.doesNotMatch(JSON.stringify(result), /<script/);
});

test("Manual selection exports explicit ordered IDs, relation evidence and plain text without editing graph", () => {
  const graph = reference(), before = JSON.stringify(graph);
  const rows = run(graph).suggestions;
  const reviewed = composeIntentSelection([rows[2], rows[0]]);
  assert.equal(reviewed.schemaVersion, INTENT_SELECTION_VERSION);
  assert.equal(reviewed.text, "accessible, clear");
  assert.deepEqual(reviewed.items.map(row => row.nodeId), [related.id, clear.id]);
  assert.equal(reviewed.items[0].sourceNodeId, seed.id);
  assert.equal(reviewed.items[0].relationType, "RELATED_TO");
  assert.deepEqual(reviewed.items[0].provenanceSourceIds, ["source:manual-reviewed"]);
  assert.equal(JSON.stringify(graph), before);
  assert.throws(() => composeIntentSelection([]));
  assert.throws(() => composeIntentSelection([rows[0], rows[0]]), /distinct/);
  assert.throws(() => composeIntentSelection([rows[0], { ...rows[1], group: "injected" }]), /reviewed/);
  assert.throws(() => composeIntentSelection([{ ...rows[0], group: "related" }]), /reviewed/);
  assert.throws(() => composeIntentSelection([{ ...rows[0], confidence: 2 }]), /reviewed/);
  assert.throws(() => composeIntentSelection([{ ...rows[0], provenanceSourceIds: ["source:one", "source:one"] }]), /reviewed/);
  assert.throws(() => composeIntentSelection([{ ...rows[0], provenanceSourceIds: ["source:ok", "<unsafe>\n"] }]), /reviewed/);
});

test("Input normalization is NFKC-stable without guessing nearby spellings", () => {
  const n = base("concept:cafe", "Café", "concept");
  const target = base("concept:coffee", "coffee", "concept");
  const graph = { nodes: [n, target], edges: [link("e", n.id, target.id, "RELATED_TO")] };
  assert.equal(run(graph, request("Cafe\u0301")).status, "ready");
  assert.equal(run(graph, request("cafes")).status, "no-match");
});

test("Zero-confidence edges are only eligible after an explicit zero confidence request", () => {
  const graph = { nodes: [seed, clear], edges: [link("edge:zero", seed.id, clear.id, "SYNONYM_OF", 0)] };
  assert.equal(run(graph).status, "no-evidence");
  const result = run(graph, request("simple", { minimumConfidence: 0 }));
  assert.equal(result.suggestions[0].confidence, 0);
});

test("Intent Composer is mandatory in package verification, not an optional browser smoke", () => {
  const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const workflow = readFileSync(new URL("../scripts/intent-workflow.mjs", import.meta.url), "utf8");
  assert.equal(packageJson.scripts["test:intent"], "node scripts/intent-workflow.mjs");
  assert.equal(packageJson.scripts["benchmark:intent"], "node scripts/benchmark-intent.mjs");
  assert.match(packageJson.scripts.verify, /npm run test:progress && npm run test:intent$/);
  assert.match(workflow, /runBrowserHarness\("intent-workflow"/);
  for (const marker of ["context-lexicon.intent-selection/1.0",
    "contextLexicon.state.intentComposer.selected", "intent-external-draft",
    "noExternalLookup:true", "sourceUnchanged:true"]) {
    assert.ok(workflow.includes(marker), "Missing mandatory intent workflow marker: " + marker);
  }
});


test("read-only current graph coverage reports evidenced anchor counts without inventing synonyms", () => {
  const graph = reference();
  const before = JSON.stringify(graph);
  const result = surveyIntentGraph({ ...graph, maximumAnchors: 2 });
  assert.equal(result.schemaVersion, INTENT_COVERAGE_VERSION);
  assert.equal(result.acceptedNodes, 6);
  assert.equal(result.anchorsWithEvidence, 6);
  assert.equal(result.anchorsWithSynonyms, 2);
  assert.equal(result.synonymEdges, 1);
  assert.equal(result.acceptedDirectEdges, 5);
  assert.equal(result.anchors.length, 2);
  assert.equal(result.truncated, true);
  assert.ok(result.anchors.every(row => row.availableCount > 0 && row.groupCount > 0));
  assert.equal(JSON.stringify(graph), before, "Coverage survey must be read-only");
  assert.deepEqual(
    surveyIntentGraph({ nodes: graph.nodes.slice().reverse(), edges: graph.edges.slice().reverse(), maximumAnchors: 2 }),
    result,
    "Coverage and starting concepts must not depend on row order"
  );
  const demo = createDemoData();
  const existing = surveyIntentGraph({ nodes: demo.nodes, edges: demo.edges });
  assert.equal(existing.synonymEdges, 0, "Original demo graph must not be silently enriched");
  assert.ok(existing.anchorsWithEvidence > 0);
  assert.ok(existing.anchors.length > 0);
});

test("coverage survey excludes rejected, retired, unsupported and insufficiently confident edges", () => {
  const graph = reference();
  graph.nodes.push(base("node:hidden", "hidden", "lexeme", { status: "candidate" }));
  graph.edges.push(link("edge:pending", seed.id, clear.id, "SYNONYM_OF", 1, {status:"pending"}));
  graph.edges.push(link("edge:untrusted", seed.id, "node:hidden", "SYNONYM_OF", 1));
  graph.edges.push(link("edge:unknown", seed.id, clear.id, "X_UNSUPPORTED", 1));
  graph.edges.push(link("edge:missing", seed.id, "node:missing", "SYNONYM_OF", 1));
  graph.edges.push(link("edge:low", seed.id, clear.id, "SYNONYM_OF", 0.2));
  graph.edges.push(link("edge:self", seed.id, seed.id, "SYNONYM_OF", 1));
  const current = surveyIntentGraph(graph);
  assert.equal(current.acceptedNodes, 6);
  assert.equal(current.synonymEdges, 1);
  assert.equal(current.acceptedDirectEdges, 5);
  assert.equal(surveyIntentGraph({ ...graph, minimumConfidence: 0.95 }).synonymEdges, 0);
  assert.equal(surveyIntentGraph({ nodes:[seed], edges:[] }).anchorsWithEvidence, 0);
  assert.throws(() => surveyIntentGraph({ ...graph, maximumAnchors: 0 }), /1–24/);
  assert.throws(() => surveyIntentGraph({ ...graph, minimumConfidence: NaN }), /confidence/);
  assert.throws(() => surveyIntentGraph({ nodes:[seed, { ...seed }], edges:[] }), /Duplicate canonical/);
  assert.throws(() => surveyIntentGraph({ nodes:new Array(INTENT_LIMITS.maximumNodes + 1), edges:[] }), /bounded/);
});

test("optional expression example is a staged graph, never a built-in canonical mutation", () => {
  const sample = JSON.parse(INTENT_EXPRESSION_EXAMPLE_TEXT);
  assert.equal(sample.schemaVersion, "context-lexicon.graph-import/1.0");
  assert.equal(sample.source.kind, "example");
  assert.match(sample.source.title, /review before commit/i);
  assert.equal(sample.nodes.length, 30);
  assert.equal(sample.edges.length, 36);
  const ids = new Set(sample.nodes.map(row => row.id));
  assert.equal(ids.size, sample.nodes.length);
  assert.ok(sample.edges.every(edge => ids.has(edge.source) && ids.has(edge.target) && edge.source !== edge.target));
  assert.ok(sample.edges.some(edge => edge.relationType === "SYNONYM_OF"));
  assert.ok(sample.edges.some(edge => edge.relationType === "ANTONYM_OF"));
  assert.ok(sample.edges.every(edge => edge.confidence < 1), "Proposed relationships are not proven facts");
  assert.ok(sample.edges.filter(edge => edge.source.endsWith(":deep")).every(edge =>
    edge.relationType !== "SYNONYM_OF"), "Deep's analytical neighbors must not be passed off as synonyms");
  const demo = createDemoData(), prior = JSON.stringify(demo);
  assert.equal(surveyIntentGraph(demo).synonymEdges, 0);
  const draft = parseImport(INTENT_EXPRESSION_EXAMPLE_TEXT, "json");
  assert.equal(draft.candidateNodes.length, 30);
  assert.equal(draft.candidateEdges.length, 36);
  assert.equal(draft.format, "json");
  assert.equal(draft.source.kind, "example");
  assert.equal(draft.diagnostics.filter(x => x.severity === "error").length, 0);
  const analysis = analyzeImportDraft(draft, demo.nodes, demo.edges);
  assert.ok(analysis);
  assert.equal(analysis.summary.candidateNodes, 30);
  assert.equal(JSON.stringify(demo), prior, "Staging and analysis must never mutate current graph");
});

test("coverage UI and optional import sample cannot bypass explicit staged user review", () => {
  const ui = readFileSync(new URL("../app/src/features/intentComposer.js", import.meta.url), "utf8");
  const studio = readFileSync(new URL("../app/src/features/importStudio.js", import.meta.url), "utf8");
  const workflow = readFileSync(new URL("../scripts/intent-workflow.mjs", import.meta.url), "utf8");
  assert.match(ui, /data-intent-anchor/);
  assert.match(ui, /surveyIntentGraph/);
  assert.match(ui, /href="#\/import"/);
  assert.match(studio, /data-sample="intent"/);
  assert.match(studio, /INTENT_EXPRESSION_EXAMPLE_TEXT/);
  assert.match(studio, /if \(!Object\.hasOwn\(SAMPLES, sample\)\) return/);
  assert.match(studio, /sample === "intent" && app\.state\.importRaw\?\.trim\(\)/);
  assert.match(workflow, /intent-coverage/);
  assert.match(workflow, /data-sample="intent"/);
  assert.match(workflow, /samplePreviewNonMutating/);
});
