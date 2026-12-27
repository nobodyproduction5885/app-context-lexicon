import test from "node:test";
import assert from "node:assert/strict";
import { createPracticeSessionPlan, evaluatePracticeAnswer, advancePracticeSession, abandonPracticeSession } from "../app/src/domain/practiceSession.js";

const now = Date.parse("2026-09-08T12:00:00.000Z");
const question = (id, mode = "definition-recognition") => ({
  id, version: 1, nodeId: `node:${id}`, sourceDefinitionVersionId: `definition:${id}`, mode, status: "active",
  prompt: id, difficulty: 0.5, qualityConfidence: 1,
  options: [{ id: `${id}:a` }, { id: `${id}:b` }, { id: `${id}:c` }, { id: `${id}:d` }], correctOptionIds: [`${id}:a`]
});
const candidate = (id, projection = {}, extra = {}) => ({
  question: question(id, extra.mode), nodeId: `node:${id}`, projection: { evidenceStatus: "tested", freshness: 1, currentLevel: 2, currentReadiness: 60, ...projection }, ...extra
});
const fillers = (prefix, count = 4) => Array.from({ length: count }, (_, index) => candidate(`${prefix}:${index}`, { currentLevel: 1, currentReadiness: 80 }));
const sessionWithQuestion = (id = "q") => createPracticeSessionPlan({
  id: `session:${id}`, seed: id, size: 5,
  candidates: [candidate(id, { evidenceStatus: "untested", currentLevel: 2 }), ...fillers(`filler:${id}`)], now
});

test("session creation persists exact deterministic question and option order", () => {
  const candidates = Array.from({ length: 20 }, (_, index) => candidate(`q${index}`));
  const left = createPracticeSessionPlan({ id: "session:1", seed: "seed", size: 10, candidates, now });
  const right = createPracticeSessionPlan({ id: "session:1", seed: "seed", size: 10, candidates, now });
  assert.deepEqual(left, right);
  assert.equal(left.questionRefs.length, 10);
  assert.equal(new Set(left.questionRefs.map(ref => ref.questionId)).size, 10);
  assert.ok(left.questionRefs.every(ref => ref.optionOrder.length === 4));
});

test("requested 5/10/20 size is exact and insufficient inventory fails closed", () => {
  for (const size of [5, 10, 20]) {
    const candidates = Array.from({ length: size + 3 }, (_, index) => candidate(`size:${size}:${index}`));
    assert.equal(createPracticeSessionPlan({ id: `session:${size}`, seed: `size:${size}`, size, candidates, now }).questionRefs.length, size);
  }
  assert.throws(() => createPracticeSessionPlan({ id: "session:short", seed: "short", size: 5, candidates: fillers("short", 4), now }), /5 are required/);
});

test("untested Apply-rated entries prefer applied evidence over trivial recognition", () => {
  const applied = candidate("applied", { evidenceStatus: "untested", currentLevel: 4 }, { mode: "applied-scenario" });
  const simple = candidate("simple", { evidenceStatus: "untested", currentLevel: 4 }, { mode: "definition-recognition" });
  const lowPriority = Array.from({ length: 8 }, (_, index) => candidate(`fill:${index}`, { currentLevel: 1, currentReadiness: 90 }));
  const session = createPracticeSessionPlan({ id: "session:apply", seed: "apply", size: 5, candidates: [simple, applied, ...lowPriority], now });
  assert.equal(session.questionRefs[0].questionId, "applied");
});

test("selection filters support due, untested, stale, favorite, domain, tag and neighborhood", () => {
  const dueGroup = Array.from({ length: 5 }, (_, index) => candidate(`due:${index}`, { nextPracticeAt: new Date(now - 1).toISOString() }, {
    favorite: true, domains: ["finance"], tags: ["accounting"], neighborhoodNodeIds: ["node:anchor"]
  }));
  const futureGroup = Array.from({ length: 5 }, (_, index) => candidate(`future:${index}`, {
    nextPracticeAt: new Date(now + 86_400_000).toISOString(), evidenceStatus: "untested", freshness: 0.5
  }));
  for (const selection of [
    { kind: "due" }, { kind: "favorites" }, { kind: "domain", value: "finance" }, { kind: "tag", value: "accounting" }, { kind: "neighborhood", value: "node:anchor" }
  ]) {
    const session = createPracticeSessionPlan({ id: `session:${selection.kind}`, seed: selection.kind, size: 5, candidates: [...dueGroup, ...futureGroup], selection, now });
    assert.ok(session.questionRefs.every(ref => ref.questionId.startsWith("due:")));
  }
  assert.ok(createPracticeSessionPlan({ id: "session:untested", seed: "untested", size: 5, candidates: [...dueGroup, ...futureGroup], selection: { kind: "untested" }, now }).questionRefs.every(ref => ref.questionId.startsWith("future:")));
  assert.ok(createPracticeSessionPlan({ id: "session:stale", seed: "stale", size: 5, candidates: [...dueGroup, ...futureGroup], selection: { kind: "stale" }, now }).questionRefs.every(ref => ref.questionId.startsWith("future:")));
});

test("answer stores displayed option order and distinguishes correct incorrect unsure and skip", () => {
  const q = question("q"), session = sessionWithQuestion("q");
  assert.equal(session.questionRefs[0].questionId, "q");
  const correct = evaluatePracticeAnswer({ id: "answer:correct", session, question: q, selectedOptionIds: ["q:a"], answeredAt: new Date(now).toISOString() });
  assert.equal(correct.outcome, "correct");
  assert.deepEqual(correct.optionIds, session.questionRefs[0].optionOrder);
  assert.equal(evaluatePracticeAnswer({ id: "answer:wrong", session, question: q, selectedOptionIds: ["q:b"] }).outcome, "incorrect");
  assert.equal(evaluatePracticeAnswer({ id: "answer:unsure", session, question: q, action: "unsure" }).outcome, "unsure");
  assert.equal(evaluatePracticeAnswer({ id: "answer:skip", session, question: q, action: "skip" }).outcome, "skip");
});

test("answer evaluation rejects stale questions, unknown options and forced choices for skip", () => {
  const q = question("q"), session = sessionWithQuestion("q");
  assert.throws(() => evaluatePracticeAnswer({ id: "a", session, question: { ...q, version: 2 }, selectedOptionIds: ["q:a"] }));
  assert.throws(() => evaluatePracticeAnswer({ id: "a", session, question: q, selectedOptionIds: ["unknown"] }));
  assert.throws(() => evaluatePracticeAnswer({ id: "a", session, question: q, action: "skip", selectedOptionIds: ["q:a"] }));
});

test("advancing and abandoning preserve completed evidence rather than resetting it", () => {
  const q = question("q"), session = sessionWithQuestion("q");
  const answer = evaluatePracticeAnswer({ id: "answer:1", session, question: q, selectedOptionIds: ["q:a"], answeredAt: new Date(now).toISOString() });
  const advanced = advancePracticeSession(session, answer);
  assert.equal(advanced.status, "active");
  assert.equal(advanced.currentIndex, 1);
  assert.deepEqual(advanced.completedAnswerIds, ["answer:1"]);
  const abandoned = abandonPracticeSession(advanced, new Date(now + 1).toISOString());
  assert.equal(abandoned.status, "abandoned");
  assert.deepEqual(abandoned.completedAnswerIds, ["answer:1"]);
});


test("answer interaction is retained and malformed selection cardinality fails closed", () => {
  const q = question("q"), session = sessionWithQuestion("q");
  const input = {id: "answer:interaction", session, question: q};
  assert.equal(evaluatePracticeAnswer({...input, selectedOptionIds: ["q:a"]}).interaction, "single");
  assert.throws(() => evaluatePracticeAnswer({...input, selectedOptionIds: []}), /interaction/);
  assert.throws(() => evaluatePracticeAnswer({...input, selectedOptionIds: ["q:a", "q:b"]}), /interaction/);
  const ordered = {...q, interaction: "ordering", correctOptionIds: q.options.map(o => o.id)};
  assert.throws(() => evaluatePracticeAnswer({...input, question: ordered, selectedOptionIds: ["q:a"]}), /interaction/);
  assert.equal(evaluatePracticeAnswer({...input, question: ordered, selectedOptionIds: ordered.correctOptionIds}).interaction, "ordering");
});
