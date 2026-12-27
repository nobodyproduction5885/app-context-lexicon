import test from "node:test";
import assert from "node:assert/strict";
import { PRACTICE_SCORING_VERSION, recomputeFamiliarity } from "../app/src/domain/practiceScoring.js";

const day = 86_400_000;
const now = Date.parse("2026-09-08T12:00:00.000Z");
let sequence = 0;
const answer = (overrides = {}) => ({
  id: `answer:${sequence++}`, sessionId: "session:1", nodeId: "node:1", questionId: "question:1", mode: "definition-recognition",
  difficulty: 0.5, qualityConfidence: 1, optionCount: 4, outcome: "correct", confidence: "somewhat-sure",
  answeredAt: new Date(now - day).toISOString(), ...overrides
});

test("self assessment remains untested and is not historical demonstrated mastery", () => {
  const projection = recomputeFamiliarity({ selfLevel: 4, answers: [], now });
  assert.equal(projection.scoringVersion, PRACTICE_SCORING_VERSION);
  assert.equal(projection.evidenceStatus, "untested");
  assert.equal(projection.currentLevel, 4);
  assert.equal(projection.historicalBest, null);
  assert.equal(projection.testedMastery, 0);
});

test("option-count chance correction makes random four-choice guessing neutral", () => {
  const answers = [
    answer({ id: "guess:correct", outcome: "correct", confidence: "guessing" }),
    answer({ id: "guess:wrong1", outcome: "incorrect", confidence: "guessing" }),
    answer({ id: "guess:wrong2", outcome: "incorrect", confidence: "guessing" }),
    answer({ id: "guess:wrong3", outcome: "incorrect", confidence: "guessing" })
  ];
  assert.equal(recomputeFamiliarity({ selfLevel: null, answers, now }).testedMastery, 0);
});

test("recognition evidence cannot certify Apply or Teach", () => {
  const answers = Array.from({ length: 20 }, (_, index) => answer({ id: `a:${index}`, sessionId: `s:${Math.floor(index / 5)}`, answeredAt: new Date(now - index * day).toISOString() }));
  const projection = recomputeFamiliarity({ selfLevel: 5, answers, now });
  assert.ok(projection.currentLevel <= 2);
  assert.ok(projection.historicalBest <= 2);
  assert.notEqual(projection.evidenceStatus, "untested");
});

test("applied evidence can reach Apply but Teach requires broader advanced sessions", () => {
  const answers = [
    answer({ id: "a1", mode: "applied-scenario", sessionId: "s1" }),
    answer({ id: "a2", mode: "relationship-reasoning", sessionId: "s2" }),
    answer({ id: "a3", mode: "non-example-identification", sessionId: "s2" }),
    answer({ id: "a4", mode: "applied-scenario", sessionId: "s3" })
  ];
  const projection = recomputeFamiliarity({ selfLevel: 4, answers, now });
  assert.ok(projection.currentLevel <= 4);
  assert.ok(projection.historicalBest <= 4);
  assert.ok(projection.modeCoverage.includes("applied-scenario"));
});

test("Teach estimate needs multiple advanced sessions and mode families", () => {
  const answers = [
    answer({ id: "a1", mode: "misconception-challenge", sessionId: "s1", difficulty: 1 }),
    answer({ id: "a2", mode: "relationship-reasoning", sessionId: "s2", difficulty: 1 }),
    answer({ id: "a3", mode: "similar-term-distinction", sessionId: "s3", difficulty: 1 }),
    answer({ id: "a4", mode: "misconception-challenge", sessionId: "s4", difficulty: 1 }),
    answer({ id: "a5", mode: "applied-scenario", sessionId: "s4", difficulty: 1 }),
    ...Array.from({ length: 12 }, (_, index) => answer({ id: `extra:${index}`, mode: index % 2 ? "relationship-reasoning" : "misconception-challenge", sessionId: `extra-session:${index % 4}`, difficulty: 1 }))
  ];
  const projection = recomputeFamiliarity({ selfLevel: 5, answers, now });
  assert.equal(projection.currentLevel, 5);
  assert.equal(projection.historicalBest, 5);
});

test("skip is retained but does not change tested mastery", () => {
  const base = [answer({ id: "correct" })];
  const withSkip = [...base, answer({ id: "skip", outcome: "skip" })];
  const left = recomputeFamiliarity({ selfLevel: 2, answers: base, now });
  const right = recomputeFamiliarity({ selfLevel: 2, answers: withSkip, now });
  assert.equal(left.testedMastery, right.testedMastery);
  assert.equal(right.skippedCount, 1);
});

test("I'm not sure is honest low evidence rather than a forced guess", () => {
  const unsure = recomputeFamiliarity({ selfLevel: 3, answers: [answer({ outcome: "unsure" })], now });
  const correct = recomputeFamiliarity({ selfLevel: 3, answers: [answer({ outcome: "correct" })], now });
  assert.ok(unsure.testedMastery < correct.testedMastery);
  assert.equal(unsure.unsureCount, 1);
});

test("failure reduces mastery and stability without erasing historical evidence peak", () => {
  const good = Array.from({ length: 8 }, (_, index) => answer({ id: `good:${index}`, mode: "applied-scenario", sessionId: `s:${index % 3}` }));
  const before = recomputeFamiliarity({ selfLevel: 4, answers: good, now });
  const after = recomputeFamiliarity({ selfLevel: 4, answers: [...good, answer({ id: "fail", mode: "applied-scenario", outcome: "incorrect", answeredAt: new Date(now).toISOString() })], now });
  assert.ok(after.testedMastery < before.testedMastery);
  assert.ok(after.stabilityDays < before.stabilityDays);
  assert.equal(after.historicalBest, before.historicalBest);
});

test("staleness lowers current readiness but preserves tested mastery and historical best", () => {
  const answers = Array.from({ length: 6 }, (_, index) => answer({ id: `a:${index}`, mode: "applied-scenario", sessionId: `s:${index % 2}`, answeredAt: new Date(now - 2 * day).toISOString() }));
  const fresh = recomputeFamiliarity({ selfLevel: 4, answers, now });
  const stale = recomputeFamiliarity({ selfLevel: 4, answers, now: now + 365 * day });
  assert.equal(stale.testedMastery, fresh.testedMastery);
  assert.equal(stale.historicalBest, fresh.historicalBest);
  assert.ok(stale.currentReadiness < fresh.currentReadiness);
  assert.ok(stale.freshness >= 0.55);
  assert.match(stale.explanation, /overdue/);
});

test("fake clock recomputation is deterministic", () => {
  const answers = [answer({ id: "one", mode: "reverse-recognition" }), answer({ id: "two", mode: "example-identification", sessionId: "s2" })];
  assert.deepEqual(recomputeFamiliarity({ selfLevel: 2, answers, now }), recomputeFamiliarity({ selfLevel: 2, answers, now }));
});


test("chance correction cancels uniform single, subset and permutation guessing without negative bias", () => {
  for (const [interaction, optionCount, possibilities] of [["single", 4, 4], ["multiple", 4, 15], ["matching", 4, 15], ["categorization", 4, 15], ["ordering", 3, 6]]) {
    const samples = Array.from({length: possibilities}, (_, index) => answer({id: `${interaction}:${index}`, interaction, optionCount, outcome: index === 0 ? "correct" : "incorrect"}));
    // A correct anchor exposes negative bias that a final zero floor could hide.
    const projection = recomputeFamiliarity({answers: [answer({id: `${interaction}:anchor`, interaction, optionCount}), ...samples], now});
    assert.equal(projection.testedMastery, Math.round(1000 / (possibilities + 1)) / 10, interaction);
  }
});

test("one advanced family cannot unlock Teach using basic-family padding", () => {
  const answers = [
    ...Array.from({length: 12}, (_, index) => answer({id: `advanced:${index}`, mode: "misconception-challenge", sessionId: `advanced-session:${index}`, answeredAt: new Date(now).toISOString()})),
    answer({id: "basic:recognition", mode: "definition-recognition", sessionId: "basic:1"}),
    answer({id: "basic:explain", mode: "example-identification", sessionId: "basic:2"})
  ];
  const projection = recomputeFamiliarity({selfLevel: 5, answers, now});
  assert.ok(projection.currentLevel <= 3);
  assert.ok(projection.historicalBest <= 3);
});
