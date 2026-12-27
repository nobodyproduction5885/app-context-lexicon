import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { deriveProgress, buildXpLedger, localDaySerial } from "../app/src/domain/progressMetrics.js";
import { PROGRESS_POLICY, validateProgress } from "../app/src/domain/progressContracts.js";
import { ROUTES } from "../app/src/app/router.js";
import { progressComparisonRange, progressDayLabel, progressDiagnosticRange, progressQualityRange, progressQualityReviewRows, progressDictionaryLink } from "../app/src/features/progress.js";

test("required Progress workflow retains bounded personal comparison UI acceptance", () => {
  const source = readFileSync(new URL("../scripts/progress-workflow.mjs", import.meta.url), "utf8");
  for (const marker of [
    'const comparisonForm = "#progress-comparison-form"',
    "async function installComparisonProbe()",
    "async function comparisonRequest(",
    "async function comparisonUiWorkflow(",
    "Comparison UI query attempted a raw source read",
    "finalOfflineReloadAndLocalQuery"
  ]) assert.ok(source.includes(marker), "Missing required comparison workflow marker: " + marker);
});

test("required Progress workflow retains bounded time-preview UI acceptance", () => {
  const source = readFileSync(new URL("../scripts/progress-workflow.mjs", import.meta.url), "utf8");
  for (const marker of [
    'const timeForm = "#progress-time-form"',
    "async function installTimeProbe()",
    "async function timeRequest(",
    "async function timeUiWorkflow(",
    'data-action="progress-time-clear"',
    "timeUiProbe.paused",
    "Time UI query attempted a raw source read",
    "finalOfflineReloadAndLocalQuery"
  ]) assert.ok(source.includes(marker), "Missing required time-preview workflow marker: " + marker);
});

test("required Progress workflow retains bounded quality-review UI acceptance", () => {
  const source = readFileSync(new URL("../scripts/progress-workflow.mjs", import.meta.url), "utf8");
  for (const marker of [
    'const qualityForm = "#progress-quality-form"',
    "async function installQualityProbe()",
    "async function qualityRequest(",
    "async function qualityUiWorkflow(",
    "async function qualityFilterUiWorkflow(",
    "Quality UI query attempted a raw source read",
    "finalOfflineReloadAndLocalQuery"
  ]) assert.ok(source.includes(marker), "Missing required quality workflow marker: " + marker);
});

test("quality-review detail filtering uses only loaded rows, preserves order and rejects unknown filters", () => {
  const quality = {
    questionReviewCandidates: [
      { questionId: "q3", reasons: ["low-construction-confidence", "review-required"] },
      { questionId: "q1", reasons: ["low-observed-accuracy"] },
      { questionId: "q2", reasons: ["review-required"] }
    ],
    prerequisites: [
      { prerequisiteNodeId: "n3", classification: "both-ready" },
      { prerequisiteNodeId: "n1", classification: "dependent-ready-prerequisite-gap" },
      { prerequisiteNodeId: "n2", classification: "prerequisite-unavailable" }
    ]
  };
  const snapshot = JSON.stringify(quality);
  assert.strictEqual(progressQualityReviewRows(quality, "questionReviewCandidates"), quality.questionReviewCandidates);
  assert.deepEqual(progressQualityReviewRows(quality, "questionReviewCandidates", "review-required").map(row => row.questionId), ["q3", "q2"]);
  assert.deepEqual(progressQualityReviewRows(quality, "questionReviewCandidates", "high-unsure-rate"), []);
  assert.deepEqual(progressQualityReviewRows(quality, "prerequisites", "prerequisite-unavailable").map(row => row.prerequisiteNodeId), ["n2"]);
  assert.deepEqual(progressQualityReviewRows(quality, "prerequisites", "both-ready").map(row => row.prerequisiteNodeId), ["n3"]);
  assert.throws(() => progressQualityReviewRows(quality, "unknown", "all"), /Unsupported/);
  assert.throws(() => progressQualityReviewRows(quality, "constructor", "all"), /Unsupported/);
  assert.throws(() => progressQualityReviewRows(quality, "toString", "all"), /Unsupported/);
  assert.throws(() => progressQualityReviewRows(quality, "questionReviewCandidates", "injected"), /Unsupported/);
  assert.throws(() => progressQualityReviewRows({}, "prerequisites"), /unavailable/);
  assert.equal(JSON.stringify(quality), snapshot, "Filtering must not mutate source or totals");
});

test("Progress Dictionary links encode exact identity and refuse absent or rejected nodes", () => {
  const nodeId = 'node:exact &" /?# <img>';
  assert.equal(progressDictionaryLink({ id: nodeId, kind: "concept", status: "accepted" }),
    "#/dictionary?node=" + encodeURIComponent(nodeId));
  for (const node of [null, {}, { id: "", kind: "concept" },
    { id: "node:rejected", status: "rejected" }, { id: "node:domain", kind: "domain" }])
    assert.equal(progressDictionaryLink(node), null);
});

test("Progress quality-review lookbacks end exactly at the active projection timestamp", () => {
  const generatedAt = "2026-10-07T04:00:00.000Z";
  for (const days of [30, 90, 365]) {
    const range = progressQualityRange(generatedAt, String(days));
    assert.equal(range.endAt, generatedAt);
    assert.equal(Date.parse(range.endAt) - Date.parse(range.startAt), days * 86_400_000);
  }
  assert.deepEqual(progressQualityRange(generatedAt, "all"), {
    startAt: "1970-01-01T00:00:00.000Z",
    endAt: generatedAt
  });
  assert.throws(() => progressQualityRange(generatedAt, "7"));
  assert.throws(() => progressQualityRange("not-a-time", "90"));
  assert.throws(() => progressQualityRange("1970-01-20T00:00:00.000Z", "30"));
});

test("Progress comparison windows are adjacent equal-length periods ending at the active projection", () => {
  const generatedAt = "2026-10-06T09:00:00.000Z";
  const thirty = progressComparisonRange(generatedAt, "30");
  assert.equal(thirty.currentEndAt, generatedAt);
  assert.equal(thirty.previousEndAt, thirty.currentStartAt);
  assert.equal(Date.parse(thirty.currentEndAt) - Date.parse(thirty.currentStartAt), 30 * 86_400_000);
  assert.equal(Date.parse(thirty.previousEndAt) - Date.parse(thirty.previousStartAt), 30 * 86_400_000);
  for (const days of [7, 30, 90, 365]) {
    const range = progressComparisonRange(generatedAt, String(days));
    assert.equal(Date.parse(range.currentEndAt) - Date.parse(range.currentStartAt), days * 86_400_000);
    assert.equal(Date.parse(range.previousEndAt) - Date.parse(range.previousStartAt), days * 86_400_000);
    assert.equal(range.previousEndAt, range.currentStartAt);
  }
  assert.throws(() => progressComparisonRange(generatedAt, "14"));
  assert.throws(() => progressComparisonRange("not-a-time", "30"));
  assert.throws(() => progressComparisonRange("1970-01-20T00:00:00.000Z", "30"));
});

test("Progress diagnostic lookbacks end exactly at the active projection timestamp", () => {
  const generatedAt = "2026-10-05T01:00:00.000Z";
  assert.deepEqual(progressDiagnosticRange(generatedAt, "30"), {
    startAt: "2026-09-05T01:00:00.000Z",
    endAt: generatedAt
  });
  assert.deepEqual(progressDiagnosticRange(generatedAt, "all"), {
    startAt: "1970-01-01T00:00:00.000Z",
    endAt: generatedAt
  });
  assert.throws(() => progressDiagnosticRange("not-a-time", "90"));
  assert.throws(() => progressDiagnosticRange(generatedAt, "0"));
  assert.throws(() => progressDiagnosticRange(generatedAt, "3651"));
});

test("Progress day captions retain the policy calendar day independently of the host timezone", () => {
  for (const [time, expected] of [["2026-03-08T00:00:00Z", "Mar 8, 2026"], ["2026-11-01T00:00:00Z", "Nov 1, 2026"]]) {
    assert.equal(progressDayLabel(Date.parse(time) / 86400000, "en-US"), expected);
  }
  assert.equal(progressDayLabel(null, "en-US"), "—");
});

const learner = "learner:default";
const now = "2026-09-30T12:00:00.000Z";

function answer(id, {
  nodeId = "node:a",
  outcome = "correct",
  answeredAt = "2026-09-30T10:00:00.000Z",
  mode = "definition-recognition",
  difficulty = 0.5,
  qualityConfidence = 1,
  repeatSuppressed = false,
  interaction = "single",
  optionIds = ["a", "b", "c", "d"]
} = {}) {
  return {
    id,
    learnerProfileId: learner,
    nodeId,
    outcome,
    answeredAt,
    mode,
    difficulty,
    qualityConfidence,
    repeatSuppressed,
    interaction,
    optionIds,
    correctOptionIds: ["a"]
  };
}

function projection(nodeId, {
  evidenceStatus = "tested",
  currentLevel = 3,
  currentReadiness = 80,
  freshness = 0.9,
  nextPracticeAt = "2026-10-02T00:00:00.000Z"
} = {}) {
  return {
    id: "projection:" + nodeId,
    learnerProfileId: learner,
    nodeId,
    evidenceStatus,
    currentLevel,
    currentReadiness,
    freshness,
    nextPracticeAt
  };
}

test("primary metrics preserve explicit denominators and fresh readiness", () => {
  const result = deriveProgress({
    captureItems: [
      { id: "capture:1", externalId: "1", language: "en", normalizedCandidate: "alpha", identityStatus: "linked-to-existing-node", processingStatus: "complete", glossaryEntryId: "entry:a" },
      { id: "capture:2", externalId: "2", language: "en", normalizedCandidate: "beta", identityStatus: "needs-decision", processingStatus: "ready-to-define", glossaryEntryId: null },
      { id: "capture:3", externalId: "3", language: "en", normalizedCandidate: "alpha", identityStatus: "linked-to-existing-node", processingStatus: "complete", glossaryEntryId: "entry:a" }
    ],
    glossaryEntries: [
      { id: "entry:a", nodeId: "node:a", status: "active", preferredDefinitionVersionId: "def:a" },
      { id: "entry:b", nodeId: "node:b", status: "active", preferredDefinitionVersionId: "def:b" }
    ],
    questionBank: [
      { id: "question:a", nodeId: "node:a", status: "active" },
      { id: "question:b", nodeId: "node:b", status: "active" }
    ],
    practiceProjections: [
      projection("node:a"),
      projection("node:b", { evidenceStatus: "untested", currentLevel: 5, currentReadiness: 100, freshness: 1 })
    ]
  }, { now });

  assert.deepEqual(result.captureToKnowledge, { numerator: 1, denominator: 2, ratio: 0.5 });
  assert.deepEqual(result.evidenceCoverage, { numerator: 1, denominator: 2, ratio: 0.5 });
  assert.equal(result.readinessCoverage.numerator, 1);
  assert.equal(result.readinessCoverage.denominator, 2);
  assert.equal(result.readinessCoverage.ratio, 0.5);
  assert.equal(result.readinessCoverage.weightedRatio, 0.4);
  assert.deepEqual(result.freshness, { fresh: 1, due: 0, stale: 0, untested: 1, unavailable: 0 });
  validateProgress("progress-snapshot", result);
});

test("empty denominators stay null instead of manufacturing a percentage", () => {
  const result = deriveProgress({}, { now });
  assert.equal(result.captureToKnowledge.ratio, null);
  assert.equal(result.evidenceCoverage.ratio, null);
  assert.equal(result.readinessCoverage.ratio, null);
  assert.equal(result.readinessCoverage.weightedRatio, null);
});

test("capture conversion uses candidate identities for both numerator and denominator", () => {
  const captures = [
    { id: "capture:1", language: "en", normalizedCandidate: "bank", glossaryEntryId: "entry:river" },
    { id: "capture:2", language: "en", normalizedCandidate: "bank", glossaryEntryId: "entry:finance" },
    { id: "capture:3", language: "en", normalizedCandidate: "shore", glossaryEntryId: "entry:river" }
  ];
  const entries = ["river", "finance"].map(id => ({ id: `entry:${id}`, nodeId: `node:${id}`, status: "active", preferredDefinitionVersionId: `def:${id}` }));
  const result = deriveProgress({ captureItems: captures, glossaryEntries: entries }, { now });
  assert.deepEqual(result.captureToKnowledge, { numerator: 2, denominator: 2, ratio: 1 });
  assert.deepEqual(deriveProgress({ captureItems: captures.slice(0, 2), glossaryEntries: entries }, { now }).captureToKnowledge, { numerator: 1, denominator: 1, ratio: 1 });
});

test("XP is replay-resistant and capped with diminishing same-node/day rewards", () => {
  const answers = [
    answer("answer:1"),
    answer("answer:1"),
    answer("answer:2", { answeredAt: "2026-09-30T11:00:00.000Z" }),
    answer("answer:3", { answeredAt: "2026-09-30T11:30:00.000Z" }),
    answer("answer:4", { nodeId: "node:b", repeatSuppressed: true })
  ];
  const events = [{
    id: "event:def",
    eventType: "definition_accepted",
    learnerProfileId: learner,
    nodeId: "node:a",
    occurredAt: "2026-09-30T09:00:00.000Z"
  }];
  const settings = { ...PROGRESS_POLICY, timezoneOffsetMinutes: 0, dayBoundaryHour: 0 };
  const ledger = buildXpLedger(answers, events, learner, settings);
  assert.equal(ledger.filter(row => row.sourceKind === "practice-answer").length, 2);
  assert.equal(new Set(ledger.map(row => row.sourceId)).size, ledger.length);
  assert.equal(ledger.reduce((sum, row) => sum + row.points, 0), 20);
  assert.ok(ledger.every(row => row.points >= 0));
});

test("practice diagnostics distinguish raw and chance-adjusted accuracy", () => {
  const result = deriveProgress({
    practiceAnswers: [
      answer("a1", { outcome: "correct" }),
      answer("a2", { outcome: "incorrect" }),
      answer("a3", { outcome: "unsure" }),
      answer("a4", { outcome: "skip" })
    ]
  }, { now });
  assert.equal(result.practice.answers, 4);
  assert.equal(result.practice.rawAccuracy, 0.5);
  assert.ok(result.practice.chanceAdjustedAccuracy < result.practice.rawAccuracy);
  assert.equal(result.practice.unsure, 1);
  assert.equal(result.practice.skip, 1);
});

test("local day boundaries are explicit and deterministic", () => {
  const settings = { timezoneOffsetMinutes: 0, dayBoundaryHour: 4 };
  assert.equal(
    localDaySerial("2026-09-30T03:30:00.000Z", settings),
    localDaySerial("2026-09-29T23:30:00.000Z", settings)
  );
  assert.equal(
    localDaySerial("2026-09-30T04:30:00.000Z", settings),
    localDaySerial("2026-09-30T03:30:00.000Z", settings) + 1
  );
});

test("streaks reward meaningful activity rather than app opening", () => {
  const result = deriveProgress({
    practiceAnswers: [
      answer("a1", { answeredAt: "2026-09-28T12:00:00.000Z", outcome: "incorrect" }),
      answer("a2", { answeredAt: "2026-09-29T12:00:00.000Z", outcome: "unsure" }),
      answer("a3", { answeredAt: "2026-09-30T12:00:00.000Z", outcome: "skip" })
    ],
    activityEvents: [
      { id: "open:1", eventType: "app_opened", occurredAt: "2026-09-30T12:00:00.000Z" }
    ]
  }, { now });
  const practice = result.streaks.find(row => row.kind === "practice");
  assert.equal(practice.bestDays, 2);
  assert.equal(practice.currentDays, 2);
  assert.equal(result.xp.total, 0);
});

test("achievement candidates are deterministic evidence thresholds, not click rewards", () => {
  const modes = ["definition-recognition", "reverse-recognition", "example-identification", "similar-term-distinction", "applied-scenario"];
  const result = deriveProgress({
    glossaryEntries: Array.from({ length: 10 }, (_, i) => ({ id: `entry:${i}`, nodeId: `node:${i}`, status: "active", preferredDefinitionVersionId: `def:${i}` })),
    practiceAnswers: modes.map((mode, i) => answer(`answer:${i}`, { nodeId: `node:${i}`, mode })),
    practiceProjections: Array.from({ length: 10 }, (_, i) => projection(`node:${i}`, { evidenceStatus: "tested" }))
  }, { now });
  const ids = result.achievementCandidates.map(row => row.ruleId).sort();
  assert.deepEqual(ids, ["accepted-definition-10", "first-practice-evidence", "mode-diversity-5", "tested-coverage-10"]);
  assert.equal(new Set(result.achievementCandidates.map(row => row.id)).size, 4);
});

test("current readiness excludes due and stale entries while preserving evidence coverage", () => {
  const result = deriveProgress({
    glossaryEntries: [
      { id: "entry:a", nodeId: "node:a", status: "active", preferredDefinitionVersionId: "def:a" },
      { id: "entry:b", nodeId: "node:b", status: "active", preferredDefinitionVersionId: "def:b" }
    ],
    questionBank: [
      { id: "q:a", nodeId: "node:a", status: "active" },
      { id: "q:b", nodeId: "node:b", status: "active" }
    ],
    practiceProjections: [
      projection("node:a", { nextPracticeAt: "2026-09-29T00:00:00.000Z" }),
      projection("node:b", { freshness: 0.69, nextPracticeAt: "2026-10-02T00:00:00.000Z" })
    ]
  }, { now });
  assert.equal(result.evidenceCoverage.numerator, 2);
  assert.equal(result.readinessCoverage.numerator, 0);
  assert.equal(result.freshness.due, 1);
  assert.equal(result.freshness.stale, 1);
});

test("achievement attribution is independent of source enumeration order", () => {
  const input = {
    glossaryEntries: Array.from({ length: 12 }, (_, i) => ({ id: "entry:" + i, nodeId: "node:" + i, status: "active", preferredDefinitionVersionId: "def:" + i })),
    practiceAnswers: [answer("answer:b"), answer("answer:a")],
    practiceProjections: Array.from({ length: 12 }, (_, i) => projection("node:" + i))
  };
  const reversed = Object.fromEntries(Object.entries(input).map(([key, values]) => [key, [...values].reverse()]));
  assert.deepEqual(deriveProgress(input, { now }).achievementCandidates, deriveProgress(reversed, { now }).achievementCandidates);
});
test("other learners' activity cannot create this learner's streak or reward", () => {
  const result = deriveProgress({ activityEvents: [{ id: "other-definition", eventType: "definition_accepted", learnerProfileId: "learner:other", nodeId: "node:other", occurredAt: now }] }, { now });
  assert.equal(result.xp.total, 0);
  assert.equal(result.streaks.find(row => row.kind === "learning").currentDays, 0);
  assert.equal(result.streaks.find(row => row.kind === "inbox-clearing").bestDays, 0);
});


test("Progress route is an explicit first-class workspace", () => {
  assert.equal(ROUTES.progress.title, "Progress");
  assert.equal(ROUTES.progress.eyebrow, "Learn");
});
