import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  INTENT_CHARACTERISTICS_VERSION, MAX_INTENT_CHARACTERISTICS,
  MAX_INTENT_CHARACTERISTICS_CHARACTERS, previewIntentCharacteristics
} from "../app/src/domain/intentCharacteristics.js";

const node = (id, label, kind = "lexeme", status = "accepted") => ({
  id, canonicalLabel: label, kind, status, description: "Reviewed meaning"
});
const edge = (id, from, to, type, status = "accepted") => ({
  id, sourceNodeId: from, targetNodeId: to, relationType: type,
  confidence: 0.9, status, sourceIds: ["source:reviewed"]
});
const graph = () => ({
  nodes: [
    node("lex:simple", "simple"), node("lex:clear", "clear"),
    node("lex:precise", "precise"), node("lex:exact", "exact"),
    node("lex:empty", "empty"), node("lex:rejected", "secret", "lexeme", "rejected")
  ],
  edges: [
    edge("edge:1", "lex:simple", "lex:clear", "SYNONYM_OF"),
    edge("edge:2", "lex:precise", "lex:exact", "RELATED_TO"),
    edge("edge:3", "lex:simple", "lex:rejected", "SYNONYM_OF")
  ]
});

test("a short ordered characteristics list reports exact evidence and missing terms, without changing its graph", () => {
  const input = graph(), before = JSON.stringify(input);
  const plan = previewIntentCharacteristics({ ...input, text: "simple, precise, encompassing" });
  assert.equal(plan.schemaVersion, INTENT_CHARACTERISTICS_VERSION);
  assert.deepEqual(plan.items.map(row => row.phrase), ["simple", "precise", "encompassing"]);
  assert.deepEqual(plan.items.map(row => row.status), ["ready", "ready", "no-match"]);
  assert.deepEqual(plan.items.map(row => row.availableCount), [1, 1, 0]);
  assert.deepEqual(plan.items.map(row => row.canonicalNodeId), ["lex:simple", "lex:precise", null]);
  assert.deepEqual(plan.items.map(row => row.previewGroups), [["synonym"], ["related"], []]);
  assert.equal(JSON.stringify(input), before, "Planning must not mutate canonical state.");
  assert.equal("sourceIds" in plan.items[0], false, "Only bounded status data is shown in the plan.");
});

test("a canonical phrase without enough direct evidence is not expanded, even when the node exists", () => {
  const input = graph();
  const plan = previewIntentCharacteristics({ ...input, text: "empty, secret" });
  assert.deepEqual(plan.items.map(item => item.status), ["no-evidence", "no-match"]);
  assert.ok(plan.items.every(item => item.availableCount === 0));
});

test("homonymous phrases retain ambiguous status until a user explicitly picks a canonical sense", () => {
  const input = graph();
  input.nodes.push(node("concept:simple", "simple", "concept"));
  const plan = previewIntentCharacteristics({ ...input, text: "simple, precise" });
  assert.equal(plan.items[0].status, "ambiguous");
  assert.equal(plan.items[0].canonicalNodeId, null);
  assert.equal(plan.items[0].listedSenseCount, 2);
  assert.equal(plan.items[0].availableCount, 0);
  assert.equal(plan.items[1].status, "ready");
});

test("characteristic limits, Unicode-normalized duplicates, separators and unexpected fields fail closed", () => {
  const input = graph();
  const check = text => previewIntentCharacteristics({ ...input, text });
  assert.equal(MAX_INTENT_CHARACTERISTICS, 4);
  assert.equal(MAX_INTENT_CHARACTERISTICS_CHARACTERS, 643);
  for (const invalid of [
    "", "simple,", ", simple", "simple,,precise",
    "simple, SIMPLE", "simple, ｓｉｍｐｌｅ",
    "one,two,three,four,five", "x".repeat(161),
    "simple\nprecise", "simple\u0000precise", "x".repeat(644)
  ]) {
    assert.throws(() => check(invalid), { code: "INTENT_CHARACTERISTICS" }, invalid);
  }
  assert.throws(() => previewIntentCharacteristics({ ...input, text: "simple", invented: true }),
    { code: "INTENT_CHARACTERISTICS" });
  assert.throws(() => previewIntentCharacteristics({ ...input, text: "simple", minimumConfidence: 2 }),
    { code: "INTENT_CONFIDENCE" });
  assert.throws(() => previewIntentCharacteristics({ ...input, text: "simple", maximumResults: 25 }),
    { code: "INTENT_LIMIT" });
  assert.throws(() => previewIntentCharacteristics(null),
    { code: "INTENT_CHARACTERISTICS" });
});

test("a characteristics preview never treats contrast as synonym or inferred phrase replacement", () => {
  const input = graph();
  input.nodes.push(node("lex:verbose", "verbose"));
  input.edges.push(edge("edge:contrast", "lex:simple", "lex:verbose", "CONTRASTS_WITH"));
  const plan = previewIntentCharacteristics({ ...input, text: "simple" });
  assert.deepEqual(plan.items[0].previewGroups, ["synonym", "avoid"]);
  assert.equal(plan.items[0].hasConflictingEvidence, false);
  assert.equal(plan.items[0].availableCount, 2);
});

test("the UI keeps planning transient, invalidates stale data and requires explicit inspection", () => {
  const ui = readFileSync(new URL("../app/src/features/intentComposer.js", import.meta.url), "utf8");
  assert.match(ui, /previewIntentCharacteristics/);
  assert.match(ui, /id="intent-characteristics-form"/);
  assert.match(ui, /data-intent-characteristic=/);
  assert.match(ui, /state\.sourceNodeId = null;\s*\/\/ never implicitly choose/);
  assert.match(ui, /state\.characteristicsPlan = null;/);
  assert.match(ui, /escapeHtml\(item\.phrase\)/);
  assert.match(ui, /characteristicsMarkup\(state\)/);
});
