import test from "node:test";
import assert from "node:assert/strict";
import { deriveLexicalFeatures, estimateSyllables, inferNodeKind, normalizeLabel, textSimilarity } from "../app/src/domain/normalize.js";

test("normalization unifies whitespace, case, and dash variants", () => {
  assert.equal(normalizeLabel("  Revenue—Recognition  "), "revenue-recognition");
});

test("node kind inference recognizes phrases and morphemes", () => {
  assert.equal(inferNodeKind("neuro-"), "prefix");
  assert.equal(inferNodeKind("-itis"), "suffix");
  assert.equal(inferNodeKind("ASC606"), "acronym");
  assert.equal(inferNodeKind("ventricular remodeling"), "phrase");
});

test("lexical features derive affixes and nonzero complexity", () => {
  const features = deriveLexicalFeatures("neuroendocrinology", { technicality: 0.95 });
  assert.ok(features.letterCount >= 18);
  assert.ok(features.syllableCount >= 5);
  assert.ok(features.prefixes.includes("neuro"));
  assert.equal(features.technicality, 0.95);
});

test("syllable estimator remains deterministic", () => {
  assert.equal(estimateSyllables("electrophysiology"), estimateSyllables("electrophysiology"));
  assert.ok(estimateSyllables("cardiomyopathy") >= 4);
});

test("text similarity identifies near duplicates", () => {
  assert.ok(textSimilarity("interoperability", "inter-operability") > 0.85);
  assert.ok(textSimilarity("finance", "cardiology") < 0.5);
});
