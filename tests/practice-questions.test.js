import test from "node:test";
import assert from "node:assert/strict";
import {
  PRACTICE_QUESTION_VERSION,
  deterministicOrder,
  generateDefinitionRecognition,
  generateExampleIdentification,
  generateLocalQuestionSet,
  generateReverseRecognition
} from "../app/src/domain/practiceQuestions.js";

const node = { id: "node:target", canonicalLabel: "Revenue recognition", kind: "concept" };
const definition = {
  id: "definition:target", shortDefinition: "The accounting process for determining when revenue is recorded.",
  examples: ["Recognizing subscription revenue over the service period", "Recognizing delivered implementation work"],
  nonExamples: ["Recording a customer payment as revenue regardless of performance", "Ignoring contract obligations"]
};
const candidate = (id, label, text, kind = "concept") => ({
  node: { id: `node:${id}`, canonicalLabel: label, kind }, definition: { id: `definition:${id}`, shortDefinition: text }
});
const candidates = [
  candidate("deferred", "Deferred revenue", "A liability for consideration received before performance."),
  candidate("receivable", "Accounts receivable", "An asset representing amounts owed by customers."),
  candidate("matching", "Matching principle", "An accounting concept for associating expenses with related activity."),
  candidate("recognition-other", "Revenue recognizer", "A deliberately similar but distinct canonical concept."),
  candidate("same-label", "Revenue recognition", "An alternate sense with the exact same label.")
];

test("deterministic option order is stable for the same seed", () => {
  const options = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  assert.deepEqual(deterministicOrder(options, "seed").map(x => x.id), deterministicOrder(options, "seed").map(x => x.id));
  assert.deepEqual(new Set(deterministicOrder(options, "seed").map(x => x.id)), new Set(options.map(x => x.id)));
});

test("definition recognition uses stable option IDs and excludes equal-label ambiguity", () => {
  const question = generateDefinitionRecognition({ node, definition, candidates, seed: "session:1", optionCount: 4 });
  assert.equal(question.schemaVersion, PRACTICE_QUESTION_VERSION);
  assert.equal(question.mode, "definition-recognition");
  assert.equal(question.options.length, 4);
  assert.deepEqual(question.correctOptionIds, ["definition:definition:target"]);
  assert.ok(!question.options.some(option => option.nodeId === "node:same-label"));
  assert.deepEqual(question, generateDefinitionRecognition({ node, definition, candidates, seed: "session:1", optionCount: 4 }));
});

test("reverse recognition keeps canonical option identity separate from display order", () => {
  const question = generateReverseRecognition({ node, definition, candidates, seed: "session:2" });
  assert.equal(question.correctOptionIds[0], "node:node:target");
  const correct = question.options.find(option => option.id === question.correctOptionIds[0]);
  assert.equal(correct.label, node.canonicalLabel);
  assert.ok(question.options.every(option => option.id.startsWith("node:")));
});

test("example identification uses accepted examples and non-examples only", () => {
  const question = generateExampleIdentification({ node, definition, seed: "session:3" });
  assert.equal(question.mode, "example-identification");
  assert.equal(question.options.length, 4);
  assert.equal(question.correctOptionIds.length, 2);
  assert.ok(question.correctOptionIds.every(id => id.startsWith("example:")));
});

test("local generation returns only modes supported by available accepted data", () => {
  const complete = generateLocalQuestionSet({ node, definition, candidates, seed: "session:4" });
  assert.deepEqual(complete.map(question => question.mode), ["definition-recognition", "reverse-recognition", "example-identification"]);
  const sparse = generateLocalQuestionSet({ node, definition: { ...definition, examples: [], nonExamples: [] }, candidates, seed: "session:4" });
  assert.deepEqual(sparse.map(question => question.mode), ["definition-recognition", "reverse-recognition"]);
});

test("generation fails closed when plausible distractors are insufficient", () => {
  assert.equal(generateDefinitionRecognition({ node, definition, candidates: candidates.slice(0, 1), optionCount: 4 }), null);
  assert.equal(generateReverseRecognition({ node, definition, candidates: [], optionCount: 4 }), null);
});
