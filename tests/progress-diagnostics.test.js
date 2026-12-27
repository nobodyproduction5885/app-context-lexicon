import test from "node:test";
import assert from "node:assert/strict";
import { deriveProgressDiagnostics } from "../app/src/domain/progressDiagnostics.js";
import { validateProgressDiagnosticRequest } from "../app/src/domain/progressDiagnosticContracts.js";

const learner = "learner:default";
const startAt = "2026-01-01T00:00:00.000Z";
const endAt = "2026-04-01T00:00:00.000Z";
function request(overrides = {}) {
  return {
    schemaVersion: "context-lexicon.progress-diagnostic-request/1.0", learnerProfileId: learner, startAt, endAt,
    minimumCalibrationSamples: 5, testedEvidenceThreshold: "tested", readinessTargetLevel: 3, freshnessThreshold: 0.7,
    dimensions: ["capture-cohort","capture-source","personal-tag","canonical-tag","domain","practice-mode"], ...overrides
  };
}
function node(id, tags = []) { return { id, kind: "concept", canonicalLabel: id.toUpperCase(), tags, status: "accepted" }; }
function domain(id) { return { id, kind: "domain", canonicalLabel: "Domain " + id, tags: [], status: "accepted" }; }
function entry(id, nodeId, personalTags = []) { return { id, nodeId, status: "active", preferredDefinitionVersionId: "def:" + id, personalTags }; }
function definition(entryId, nodeId) { return { id: "def:" + entryId, glossaryEntryId: entryId, nodeId, status: "accepted" }; }
function projection(nodeId, overrides = {}) { return {
  id: "projection:" + nodeId, learnerProfileId: learner, nodeId, evidenceStatus: "tested", currentLevel: 3, currentReadiness: 80,
  historicalBest: 3, freshness: 0.9, lastPracticedAt: "2026-03-15T12:00:00.000Z", nextPracticeAt: "2026-04-15T00:00:00.000Z", ...overrides
}; }
function answer(id, nodeId, mode = "definition-recognition", overrides = {}) { return {
  id, learnerProfileId: learner, nodeId, answeredAt: "2026-03-15T12:00:00.000Z", mode, outcome: "correct", repeatSuppressed: false,
  interaction: "single", optionIds: ["a","b","c","d"], correctOptionIds: ["a"], ...overrides
}; }
function baseInput(count = 1) {
  const nodes = [], edges = [], glossaryEntries = [], definitionVersions = [], questionBank = [], practiceProjections = [], learningStates = [];
  for (let i = 0; i < count; i++) {
    const nodeId = "node:" + i, entryId = "entry:" + i, domainId = "domain:" + i;
    nodes.push(node(nodeId, ["canon:" + (i % 2)]), domain(domainId));
    edges.push({ id: "edge:" + i, sourceNodeId: nodeId, targetNodeId: domainId, relationType: "IN_DOMAIN", status: "accepted" });
    glossaryEntries.push(entry(entryId, nodeId, ["tag:" + (i % 2)]));
    definitionVersions.push(definition(entryId, nodeId));
    questionBank.push({ id: "question:" + i, nodeId, sourceDefinitionVersionId: "def:" + entryId, status: "active" });
    practiceProjections.push(projection(nodeId));
    learningStates.push({ id: "learning:" + i, learnerProfileId: learner, nodeId, selfLevel: 5 });
  }
  return { nodes, edges, glossaryEntries, definitionVersions, questionBank, practiceProjections, learningStates, captureBatches: [], captureItems: [], practiceAnswers: [] };
}

test("diagnostic requests are explicit start-inclusive/end-exclusive contracts", () => {
  assert.deepEqual(validateProgressDiagnosticRequest(request()), request());
  for (const suffix of ["Z", ".1Z", ".12Z", ".123Z"])
    assert.equal(validateProgressDiagnosticRequest(request({ startAt: "2026-01-01T00:00:00" + suffix })).startAt, "2026-01-01T00:00:00" + suffix);
  for (const startAt of ["2026-01-01", "2026-01-01T00:00:00+00:00", "2026-01-01T00:00:00x123Z", "2026-02-30T00:00:00.000Z"])
    assert.throws(() => validateProgressDiagnosticRequest(request({ startAt })), { code: "PROGRESS_DIAGNOSTIC_TIME" });
  assert.throws(() => validateProgressDiagnosticRequest(request({ startAt: endAt })), /start before end/);
  assert.throws(() => validateProgressDiagnosticRequest(request({ testedEvidenceThreshold: "magic" })));
  assert.throws(() => validateProgressDiagnosticRequest(request({ readinessTargetLevel: 6 })));
  assert.throws(() => validateProgressDiagnosticRequest(request({ freshnessThreshold: 1.1 })));
});

test("capture cohorts and sources deduplicate repeated candidates inside each group", () => {
  const input = baseInput(1);
  input.captureBatches = [
    { id: "batch:a", source: { kind: "manual-paste" } },
    { id: "batch:b", source: { kind: "browser-selection" } }
  ];
  input.captureItems = [
    { id: "cap:1", externalId: "1", batchId: "batch:a", language: "en", normalizedCandidate: "alpha", identityStatus: "linked-to-existing-node", processingStatus: "complete", glossaryEntryId: "entry:0", nodeId: "node:0", createdAt: "2026-01-10T00:00:00.000Z" },
    { id: "cap:2", externalId: "2", batchId: "batch:a", language: "en", normalizedCandidate: "alpha", identityStatus: "linked-to-existing-node", processingStatus: "complete", glossaryEntryId: "entry:0", nodeId: "node:0", createdAt: "2026-01-20T00:00:00.000Z" },
    { id: "cap:3", externalId: "3", batchId: "batch:b", language: "en", normalizedCandidate: "beta", identityStatus: "deferred", processingStatus: "deferred", glossaryEntryId: null, nodeId: null, createdAt: "2026-02-05T00:00:00.000Z" },
    { id: "cap:4", externalId: "4", batchId: "batch:b", language: "en", normalizedCandidate: "outside", identityStatus: "captured", processingStatus: "captured", glossaryEntryId: null, nodeId: null, createdAt: "2026-04-01T00:00:00.000Z" }
  ];
  input.practiceAnswers = [answer("answer:1", "node:0", "definition-recognition", { answeredAt: "2026-03-01T00:00:00.000Z" })];
  const result = deriveProgressDiagnostics(input, request());
  assert.deepEqual(result.captureCohorts, [
    { key: "2026-01", captured: 1, identityResolved: 1, defined: 1, firstPracticeEvidence: 1, currentlyFresh: 1 },
    { key: "2026-02", captured: 1, identityResolved: 1, defined: 0, firstPracticeEvidence: 0, currentlyFresh: 0 }
  ]);
  assert.deepEqual(result.captureSources, [
    { key: "browser-selection", captured: 1, identityResolved: 1, defined: 0, firstPracticeEvidence: 0, currentlyFresh: 0 },
    { key: "manual-paste", captured: 1, identityResolved: 1, defined: 1, firstPracticeEvidence: 1, currentlyFresh: 1 }
  ]);
});

test("knowledge groups keep personal tags, canonical tags and domains distinct", () => {
  const input = baseInput(2);
  input.glossaryEntries[1].personalTags = ["tag:0"];
  input.nodes.find(row => row.id === "node:1").tags = ["canon:0"];
  input.edges[1].targetNodeId = "domain:0";
  input.practiceProjections[1] = projection("node:1", { evidenceStatus: "lightly-tested", currentLevel: 2, currentReadiness: 45 });
  const result = deriveProgressDiagnostics(input, request());
  assert.deepEqual(result.personalTags, [{ key: "tag:0", entries: 2, eligible: 2, tested: 1, ready: 1, readiness: 0.4 }]);
  assert.deepEqual(result.canonicalTags, [{ key: "canon:0", entries: 2, eligible: 2, tested: 1, ready: 1, readiness: 0.4 }]);
  assert.deepEqual(result.domains, [{ key: "Domain domain:0", entries: 2, eligible: 2, tested: 1, ready: 1, readiness: 0.4 }]);
});


test("missing normalized capture identity is excluded instead of manufacturing cohort keys", () => {
  const input = baseInput(1);
  input.captureBatches = [{ id: "batch:a", source: { kind: "manual-paste" } }];
  input.captureItems = [{ id: "cap:missing", externalId: "opaque", batchId: "batch:a", language: "en", normalizedCandidate: "", identityStatus: "linked-to-existing-node", processingStatus: "complete", glossaryEntryId: "entry:0", nodeId: "node:0", createdAt: "2026-02-01T00:00:00.000Z" }];
  const result = deriveProgressDiagnostics(input, request());
  assert.deepEqual(result.captureCohorts, []);
  assert.deepEqual(result.captureSources, []);
  assert.ok(result.warnings.includes("PROGRESS_DIAGNOSTIC_CAPTURE_IDENTITIES_UNAVAILABLE"));
});

test("capture-source warning is scoped to in-range captures whose batch metadata is unavailable", () => {
  const input = baseInput(1);
  input.captureItems = [
    { id:"cap:missing-batch", batchId:"batch:missing", language:"en", normalizedCandidate:"alpha", identityStatus:"linked-to-existing-node", processingStatus:"complete", glossaryEntryId:"entry:0", nodeId:"node:0", createdAt:"2026-02-01T00:00:00.000Z" },
    { id:"cap:outside", batchId:"batch:outside", language:"en", normalizedCandidate:"beta", identityStatus:"linked-to-existing-node", processingStatus:"complete", glossaryEntryId:"entry:0", nodeId:"node:0", createdAt:endAt }
  ];
  const result = deriveProgressDiagnostics(input, request());
  assert.ok(result.warnings.includes("PROGRESS_CAPTURE_SOURCE_UNAVAILABLE"));
  const outside = deriveProgressDiagnostics(input, request({ startAt:"2026-03-01T00:00:00.000Z" }));
  assert.ok(!outside.warnings.includes("PROGRESS_CAPTURE_SOURCE_UNAVAILABLE"));
});

test("Practice eligibility requires the active question to match the preferred definition version", () => {
  for (const substitute of [
    input => { input.questionBank[0].sourceDefinitionVersionId = "def:substituted"; },
    input => { input.questionBank[0].status = "retired"; },
    input => { input.glossaryEntries[0].preferredDefinitionVersionId = null; },
    input => { input.definitionVersions = []; },
    input => { input.definitionVersions[0].status = "rejected"; },
    input => { input.definitionVersions[0].glossaryEntryId = "entry:other"; },
    input => { input.definitionVersions[0].nodeId = "node:other"; }
  ]) {
    const input = baseInput(1); substitute(input);
    const result = deriveProgressDiagnostics(input, request());
    assert.deepEqual(result.personalTags, [{ key: "tag:0", entries: 1, eligible: 0, tested: 0, ready: 0, readiness: null }]);
  }
});

test("capture, Practice and calibration windows include the start and exclude the end", () => {
  const input = baseInput(3), times = ["2025-12-31T23:59:59.999Z", startAt, endAt];
  input.captureBatches = [{ id: "batch:range", source: { kind: "manual-paste" } }];
  input.captureItems = times.map((createdAt, i) => ({ id:"capture:" + i, batchId:"batch:range", language:"en", normalizedCandidate:"candidate:" + i,
    identityStatus:"linked-to-existing-node", glossaryEntryId:"entry:" + i, nodeId:"node:" + i, createdAt }));
  input.practiceAnswers = times.map((answeredAt, i) => answer("answer:" + i, "node:" + i, "definition-recognition", { answeredAt }));
  input.practiceProjections.forEach((row, i) => { row.lastPracticedAt = times[i]; });
  const result = deriveProgressDiagnostics(input, request());
  assert.equal(result.captureCohorts.length, 1);
  assert.equal(result.captureCohorts[0].captured, 1);
  assert.equal(result.captureSources[0].captured, 1);
  assert.equal(result.practiceModes[0].answers, 1);
  assert.equal(result.calibration.sampleSize, 1);
  assert.equal(result.calibration.direction, "insufficient-data");
});

test("capture funnels cannot use Practice evidence at or beyond the analysis end", () => {
  const input = baseInput(1);
  input.captureBatches = [{ id:"batch:range", source:{ kind:"manual-paste" } }];
  input.captureItems = [{ id:"capture:range", batchId:"batch:range", language:"en", normalizedCandidate:"candidate",
    identityStatus:"linked-to-existing-node", glossaryEntryId:"entry:0", nodeId:"node:0", createdAt:startAt }];
  for (const [answeredAt, expected] of [["2026-03-31T23:59:59.999Z", 1], [endAt, 0], ["2026-04-02T00:00:00.000Z", 0]]) {
    input.practiceAnswers = [answer("answer:range", "node:0", "definition-recognition", { answeredAt })];
    const result = deriveProgressDiagnostics(input, request());
    assert.equal(result.captureCohorts[0].firstPracticeEvidence, expected, answeredAt);
    assert.equal(result.captureSources[0].firstPracticeEvidence, expected, answeredAt);
  }
});
test("Practice-mode diagnostics honor range boundaries and chance correction", () => {
  const input = baseInput(1);
  input.practiceAnswers = [
    answer("a1", "node:0"),
    answer("a2", "node:0", "definition-recognition", { outcome: "incorrect", answeredAt: "2026-03-16T00:00:00.000Z" }),
    answer("a3", "node:0", "definition-recognition", { outcome: "unsure", answeredAt: "2026-03-17T00:00:00.000Z" }),
    answer("a4", "node:0", "applied-scenario", { answeredAt: endAt })
  ];
  const result = deriveProgressDiagnostics(input, request());
  assert.equal(result.practiceModes.length, 1);
  assert.equal(result.practiceModes[0].answers, 3);
  assert.equal(result.practiceModes[0].rawAccuracy, 0.5);
  assert.ok(result.practiceModes[0].chanceAdjustedAccuracy < 0.5);
});

test("calibration compares self-rating with evidence-only historical best", () => {
  const input = baseInput(5);
  for (const row of input.practiceProjections) {
    row.currentLevel = 5;
    row.historicalBest = 2;
  }
  const result = deriveProgressDiagnostics(input, request());
  assert.equal(result.calibration.status, "sufficient");
  assert.equal(result.calibration.meanGap, 3);
  assert.equal(result.calibration.direction, "overestimated");
});

test("calibration refuses directional claims below the configured sample floor", () => {
  const result = deriveProgressDiagnostics(baseInput(4), request());
  assert.equal(result.calibration.status, "insufficient-data");
  assert.equal(result.calibration.sampleSize, 4);
  assert.equal(result.calibration.direction, "insufficient-data");
  assert.equal(result.calibration.meanGap, null);
  assert.ok(result.warnings.includes("PROGRESS_CALIBRATION_INSUFFICIENT_DATA"));
});

test("calibration reports sample size, direction and uncertainty when sufficiently supported", () => {
  const input = baseInput(6);
  const result = deriveProgressDiagnostics(input, request());
  assert.equal(result.calibration.status, "sufficient");
  assert.equal(result.calibration.sampleSize, 6);
  assert.equal(result.calibration.direction, "overestimated");
  assert.equal(result.calibration.meanGap, 2);
  assert.equal(result.calibration.meanAbsoluteGap, 2);
  assert.equal(result.calibration.confidenceLow, 2);
  assert.equal(result.calibration.confidenceHigh, 2);
  const personal = result.calibrationGroups.find(row => row.dimension === "personal-tag" && row.key === "tag:0");
  assert.equal(personal.status, "insufficient-data");
  const domainGroup = result.calibrationGroups.find(row => row.dimension === "domain" && row.key === "Domain domain:0");
  assert.equal(domainGroup.sampleSize, 1);
});

test("duplicate group memberships never double-count one entry", () => {
  const input = baseInput(1);
  input.glossaryEntries[0].personalTags = ["tag:0", "tag:0"];
  input.nodes.find(row => row.id === "node:0").tags = ["canon:0", "canon:0"];
  input.edges.push({ ...input.edges[0], id:"edge:duplicate" });
  const result = deriveProgressDiagnostics(input, request());
  assert.equal(result.personalTags[0].entries, 1);
  assert.equal(result.canonicalTags[0].entries, 1);
  assert.equal(result.domains[0].entries, 1);
});

test("repeated calibration memberships cannot manufacture sufficient samples or directional claims", () => {
  const input = baseInput(3);
  for (const entry of input.glossaryEntries) entry.personalTags = ["shared", "shared"];
  for (const edge of input.edges) edge.targetNodeId = "domain:0";
  input.edges.push({ ...input.edges[0], id:"edge:duplicate" });
  const before = structuredClone(input), result = deriveProgressDiagnostics(input, request());
  assert.equal(result.personalTags[0].entries, 3);
  assert.equal(result.domains[0].entries, 3);
  for (const group of result.calibrationGroups) {
    assert.equal(group.sampleSize, 3, group.dimension);
    assert.equal(group.status, "insufficient-data", group.dimension);
    assert.equal(group.direction, "insufficient-data", group.dimension);
    assert.equal(group.meanGap, null, group.dimension);
  }
  assert.deepEqual(input, before);
});

test("diagnostic dimensions bound grouped output and reject unsupported dimensions", () => {
  const input = baseInput(1);
  const tables = { "capture-cohort":"captureCohorts", "capture-source":"captureSources", "personal-tag":"personalTags", "canonical-tag":"canonicalTags", domain:"domains", "practice-mode":"practiceModes" };
  for (const dimensions of [[], ...Object.keys(tables).map(dimension => [dimension])]) {
    const result = deriveProgressDiagnostics(input, request({ dimensions }));
    for (const [dimension, table] of Object.entries(tables)) if (!dimensions.includes(dimension)) assert.deepEqual(result[table], [], dimension);
    assert.ok(result.calibrationGroups.every(group => dimensions.includes(group.dimension)));
    assert.equal(result.calibration.sampleSize, 1);
  }
  assert.throws(() => deriveProgressDiagnostics(input, request({ dimensions: ["public-leaderboard"] })));
});
