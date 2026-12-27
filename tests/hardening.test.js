import test from "node:test";
import assert from "node:assert/strict";
import { graphRevision, projectGraph } from "../app/src/domain/graph.js";
import { evaluateScaffold } from "../app/src/domain/scaffold.js";
import { compileInfusion, DEFAULT_PROFILES } from "../app/src/domain/infusion.js";

function node(id, canonicalLabel, kind = "lexeme", overrides = {}) {
  return {
    id,
    canonicalLabel,
    kind,
    status: "accepted",
    confidence: 0.9,
    tags: [],
    features: {
      letterCount: canonicalLabel.replace(/\s/g, "").length,
      syllableCount: 4,
      wordCount: canonicalLabel.split(/\s+/).length,
      technicality: 0.8,
      rarity: 0.6,
      specificity: 0.85,
      ambiguity: 0.1,
      ...overrides.features
    },
    ...overrides
  };
}

function edge(id, sourceNodeId, targetNodeId, relationType = "RELATED_TO", confidence = 0.9, status = "accepted") {
  return { id, sourceNodeId, targetNodeId, relationType, confidence, status };
}

test("unseeded and seeded graph projections enforce the same edge policy", () => {
  const nodes = [
    node("a", "Alpha"),
    node("b", "Beta"),
    node("c", "Gamma"),
    node("d", "Delta")
  ];
  const edges = [
    edge("accepted", "a", "b", "RELATED_TO", 0.9),
    edge("low", "a", "c", "RELATED_TO", 0.2),
    edge("rejected", "b", "c", "RELATED_TO", 0.99, "rejected"),
    edge("wrong-type", "b", "d", "IN_DOMAIN", 0.95)
  ];
  const options = { maxNodes: 10, minimumConfidence: 0.5, relationTypes: ["RELATED_TO"] };

  const unseeded = projectGraph(nodes, edges, options);
  const seeded = projectGraph(nodes, edges, { ...options, seedNodeIds: ["a"], radius: 3 });

  assert.deepEqual(unseeded.edges.map((entry) => entry.id), ["accepted"]);
  assert.deepEqual(seeded.edges.map((entry) => entry.id), ["accepted"]);
  assert.deepEqual(new Set(seeded.nodes.map((entry) => entry.id)), new Set(["a", "b"]));
});

test("graph revision is order-independent and content-sensitive", () => {
  const nodes = [node("a", "Alpha"), node("b", "Beta")];
  const edges = [edge("ab", "a", "b", "RELATED_TO", 0.9)];
  const baseline = graphRevision(nodes, edges);

  assert.equal(graphRevision([...nodes].reverse(), [...edges].reverse()), baseline);
  assert.notEqual(graphRevision(nodes, [{ ...edges[0], confidence: 0.8 }]), baseline);
  assert.match(baseline, /^v2-2-1-[0-9a-f]{16}$/);
});

test("scaffold graph-distance cache separates confidence thresholds", () => {
  const nodes = [node("anchor", "Anchor", "concept"), node("low", "Low confidence term")];
  const edges = [edge("low-edge", "anchor", "low", "RELATED_TO", 0.4)];
  const scaffold = {
    pinnedIncludes: [],
    pinnedExcludes: [],
    rule: {
      op: "all",
      rules: [
        { op: "relatedTo", nodeId: "anchor", maxDepth: 1, relationTypes: ["RELATED_TO"], minimumConfidence: 0 },
        { op: "relatedTo", nodeId: "anchor", maxDepth: 1, relationTypes: ["RELATED_TO"], minimumConfidence: 0.9 }
      ]
    }
  };

  assert.deepEqual(evaluateScaffold(scaffold, nodes, edges).map((entry) => entry.id), ["anchor"]);
});

function infusionFixture(edgeOrder = "forward") {
  const nodes = [
    node("alpha", "Alpha terminology", "phrase"),
    node("beta", "Beta terminology", "phrase"),
    node("trusted", "Trusted Context", "concept"),
    node("low", "Low Confidence Context", "concept"),
    node("rejected", "Rejected Context", "concept")
  ];
  const edges = [
    edge("trusted-alpha", "alpha", "trusted", "RELATED_TO", 0.95),
    edge("low-alpha", "alpha", "low", "RELATED_TO", 0.2),
    edge("rejected-alpha", "alpha", "rejected", "RELATED_TO", 0.99, "rejected"),
    edge("trusted-beta", "beta", "trusted", "RELATED_TO", 0.9)
  ];
  return { nodes, edges: edgeOrder === "reverse" ? [...edges].reverse() : edges };
}

test("relationship-aware infusions budget rendered context and ignore ineligible edges", () => {
  const data = infusionFixture();
  const result = compileInfusion({
    ...data,
    profile: DEFAULT_PROFILES[0],
    request: {
      prompt: "alpha terminology",
      minimumConfidence: 0.5,
      maximumTerms: 10,
      maximumTokens: 18,
      outputFormat: "relationship-aware"
    }
  });

  assert.ok(result.estimatedTokens <= 18);
  assert.doesNotMatch(result.output, /Low Confidence Context|Rejected Context/);
  assert.deepEqual(result.selected.find((entry) => entry.nodeId === "alpha")?.contextLabels, ["Trusted Context"]);
});

test("relationship-aware output is deterministic when edge storage order changes", () => {
  const request = {
    prompt: "terminology",
    minimumConfidence: 0.5,
    maximumTerms: 10,
    maximumTokens: 100,
    outputFormat: "relationship-aware"
  };
  const forward = compileInfusion({ ...infusionFixture("forward"), profile: DEFAULT_PROFILES[0], request });
  const reverse = compileInfusion({ ...infusionFixture("reverse"), profile: DEFAULT_PROFILES[0], request });

  assert.equal(forward.output, reverse.output);
  assert.deepEqual(forward.selected, reverse.selected);
  assert.equal(forward.manifest.graphRevision, reverse.manifest.graphRevision);
});

test("prompt-block output never exceeds a budget smaller than fixed guardrail overhead", () => {
  const data = infusionFixture();
  const result = compileInfusion({
    ...data,
    profile: DEFAULT_PROFILES.find((entry) => entry.id === "medical-guarded"),
    request: {
      prompt: "alpha",
      maximumTerms: 10,
      maximumTokens: 8,
      outputFormat: "prompt-block"
    }
  });

  assert.equal(result.output, "");
  assert.equal(result.estimatedTokens, 0);
  assert.deepEqual(result.selected, []);
});

test("compiler normalizes partial profiles and records reproducibility inputs", () => {
  const data = infusionFixture();
  const result = compileInfusion({
    ...data,
    profile: { id: "custom", name: "Custom", weights: { queryRelevance: 2 } },
    request: {
      prompt: "alpha",
      minimumConfidence: "invalid",
      maximumTerms: "invalid",
      maximumTokens: "invalid",
      outputFormat: "not-a-format"
    }
  });

  assert.equal(result.manifest.compilerVersion, "deterministic-v1.1");
  assert.equal(result.manifest.request.minimumConfidence, 0.45);
  assert.equal(result.manifest.request.maximumTerms, 80);
  assert.equal(result.manifest.request.maximumTokens, 320);
  assert.equal(result.manifest.request.outputFormat, "comma");
  assert.ok(Object.values(result.manifest.profile.weights).every(Number.isFinite));
  assert.equal(result.manifest.profile.weights.queryRelevance, 2);
  assert.equal(result.manifest.profile.weights.graphProximity, DEFAULT_PROFILES[0].weights.graphProximity);
  assert.ok(result.selected.every((entry) => Number.isFinite(entry.score)));
});
