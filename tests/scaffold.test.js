import test from "node:test";
import assert from "node:assert/strict";
import { describeRule, evaluateRule, evaluateScaffold, simpleFiltersToRule } from "../app/src/domain/scaffold.js";
import { createDemoData } from "../app/src/data/seed.js";

test("intentional empty scaffolds evaluate successfully", () => {
  const { nodes, edges, scaffolds } = createDemoData();
  const empty = scaffolds.find((scaffold) => scaffold.id === "scaffold:empty-future-neuro");
  assert.deepEqual(evaluateScaffold(empty, nodes, edges), []);
});

test("complex medical scaffold selects relevant high-syllable terms", () => {
  const { nodes, edges, scaffolds } = createDemoData();
  const medical = scaffolds.find((scaffold) => scaffold.id === "scaffold:long-medical");
  const labels = evaluateScaffold(medical, nodes, edges).map((node) => node.canonicalLabel);
  assert.ok(labels.includes("arrhythmogenesis"));
  assert.ok(labels.includes("neuroendocrinology"));
  assert.ok(!labels.includes("working capital"));
});

test("simple filter builder creates executable rules", () => {
  const { nodes, edges } = createDemoData();
  const rule = simpleFiltersToRule({ minimumLetters: 14, minimumTechnicality: 0.9, tag: "medicine" }, nodes);
  const matches = evaluateScaffold({ rule, pinnedIncludes: [], pinnedExcludes: [] }, nodes, edges);
  assert.ok(matches.length > 0);
  assert.ok(matches.every((node) => node.features.letterCount >= 14 && node.features.technicality >= 0.9 && node.tags.includes("medicine")));
});

test("relatedTo distinguishes omitted, null, empty, selected, and unrelated relationship filters", () => {
  const nodes = [
    { id: "a", canonicalLabel: "A", tags: [], features: {} },
    { id: "b", canonicalLabel: "B", tags: [], features: {} }
  ];
  const edges = [{
    id: "a-b",
    sourceNodeId: "a",
    targetNodeId: "b",
    relationType: "RELATED_TO",
    confidence: 1,
    status: "accepted"
  }];
  const matches = (rule) => evaluateScaffold({ rule }, nodes, edges).map((entry) => entry.id);
  assert.deepEqual(matches({ op: "relatedTo", nodeId: "a", maxDepth: 1 }), ["a", "b"]);
  assert.deepEqual(matches({ op: "relatedTo", nodeId: "a", maxDepth: 1, relationTypes: null }), ["a", "b"]);
  assert.deepEqual(matches({ op: "relatedTo", nodeId: "a", maxDepth: 1, relationTypes: [] }), ["a"]);
  assert.deepEqual(matches({ op: "relatedTo", nodeId: "a", maxDepth: 1, relationTypes: ["RELATED_TO"] }), ["a", "b"]);
  assert.deepEqual(matches({ op: "relatedTo", nodeId: "a", maxDepth: 1, relationTypes: ["IS_A"] }), ["a"]);
});

test("relatedTo cache identity and descriptions preserve each relationship-filter state", () => {
  const nodes = [{ id: "a", canonicalLabel: "A" }, { id: "b", canonicalLabel: "B" }];
  const edges = [{ sourceNodeId: "a", targetNodeId: "b", relationType: "RELATED_TO", confidence: 1, status: "accepted" }];
  const context = { nodes, edges, distanceCache: new Map() };
  const rules = [
    { op: "relatedTo", nodeId: "a", maxDepth: 1 },
    { op: "relatedTo", nodeId: "a", maxDepth: 1, relationTypes: null },
    { op: "relatedTo", nodeId: "a", maxDepth: 1, relationTypes: [] },
    { op: "relatedTo", nodeId: "a", maxDepth: 1, relationTypes: ["RELATED_TO"] }
  ];
  for (const rule of rules) evaluateRule(rule, nodes[1], context);
  assert.equal(context.distanceCache.size, 4);
  const descriptions = rules.map((rule) => describeRule(rule, new Map([["a", nodes[0]]])));
  assert.match(descriptions[0], /filter omitted/);
  assert.match(descriptions[1], /null filter/);
  assert.match(descriptions[2], /no relationship types selected/);
  assert.match(descriptions[3], /via RELATED_TO/);
});
