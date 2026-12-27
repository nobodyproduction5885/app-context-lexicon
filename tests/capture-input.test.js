import test from "node:test";
import assert from "node:assert/strict";
import { splitCaptureTerms, extractPassageCandidates, classifyCapturePayload } from "../app/src/domain/captureInput.js";

test("capture term parsing deduplicates normalized delimiters without splitting phrases on spaces", () => {
  assert.deepEqual(splitCaptureTerms("Idempotency, schema evolution\nIdempotency; bounded pagination\ttransactional integrity"), [
    "Idempotency", "schema evolution", "bounded pagination", "transactional integrity"
  ]);
});

test("passage mode produces deterministic checkbox candidates without committing the whole passage", () => {
  const passage = "The team adopted Idempotent Processing with PostgreSQL and observability-driven reconciliation. `projection hash` remained explicit.";
  const candidates = extractPassageCandidates(passage);
  assert.ok(candidates.some((item) => item.term === "Idempotent Processing"));
  assert.ok(candidates.some((item) => item.term === "PostgreSQL"));
  assert.ok(candidates.some((item) => item.term === "projection hash"));
  assert.ok(candidates.every((item) => item.sourceContext && item.sourceContext.length <= 8000));
  assert.equal(candidates.some((item) => item.term === passage), false);
});

test("definition results and future question results never fall through as vocabulary", () => {
  const definition = classifyCapturePayload(JSON.stringify({ schemaVersion: "context-lexicon.definition-result/1.0", jobId: "job:1" }), { filename: "result.json" });
  assert.equal(definition.kind, "definition-result");
  const question = classifyCapturePayload(JSON.stringify({ schemaVersion: "context-lexicon.question-result/1.0" }), { filename: "questions.json" });
  assert.equal(question.kind, "question-result");
});

test("structured files collect declared term-like fields and CSV chooses a term column", () => {
  const json = classifyCapturePayload(JSON.stringify({ items: [{ term: "reconciliation" }, { canonicalLabel: "idempotency" }, { ignored: "not a term" }] }), { filename: "terms.json" });
  assert.deepEqual(json.terms, ["reconciliation", "idempotency"]);
  const csv = classifyCapturePayload("notes,term\nfoo,projection hash\nbar,schema evolution", { filename: "terms.csv" });
  assert.deepEqual(csv.terms, ["projection hash", "schema evolution"]);
});
