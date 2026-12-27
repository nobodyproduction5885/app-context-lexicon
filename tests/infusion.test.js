import test from "node:test";
import assert from "node:assert/strict";
import { compileInfusion, DEFAULT_PROFILES } from "../app/src/domain/infusion.js";
import { createDemoData } from "../app/src/data/seed.js";

function compile(overrides = {}) {
  const data = createDemoData();
  return compileInfusion({
    nodes: data.nodes,
    edges: data.edges,
    scaffolds: data.scaffolds,
    profile: DEFAULT_PROFILES.find((profile) => profile.id === (overrides.profileId ?? "balanced-specialist")),
    request: {
      prompt: "Analyze sophisticated cardiology diagnostic reasoning and electrophysiological dysfunction.",
      seedNodeIds: ["domain:cardiology"],
      scaffoldIds: ["scaffold:long-medical"],
      radius: 3,
      maximumTerms: 20,
      maximumTokens: 90,
      outputFormat: "comma",
      ...overrides.request
    }
  });
}

test("compiler returns relevant, bounded, explainable selections", () => {
  const result = compile();
  assert.ok(result.selected.length > 0 && result.selected.length <= 20);
  assert.ok(result.estimatedTokens <= 90);
  assert.ok(result.selected.some((item) => item.label === "arrhythmogenesis" || item.label === "electrophysiology"));
  assert.ok(result.selected.every((item) => item.selectionReason && Number.isFinite(item.score)));
});

test("compiler is deterministic for the same graph and request", () => {
  assert.deepEqual(compile().selected.map((item) => item.label), compile().selected.map((item) => item.label));
});

test("strict term budget is respected", () => {
  const result = compile({ request: { maximumTerms: 3, maximumTokens: 500 } });
  assert.equal(result.selected.length, 3);
});

test("prompt-block medical profile appends its guardrail", () => {
  const result = compile({ profileId: "medical-guarded", request: { outputFormat: "prompt-block" } });
  assert.match(result.output, /Behavioral guardrail:/);
});
