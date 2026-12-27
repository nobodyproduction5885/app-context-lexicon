import test from "node:test";
import assert from "node:assert/strict";
import { ProgressRepository } from "../app/src/data/progressRepository.js";
import { PROGRESS_STORES, PROGRESS_DERIVED_STORES } from "../app/src/data/progressStoreCatalog.js";
import { PROGRESS_PERSISTENCE_SCHEMAS, validateProgressStore, redactedProgressExport } from "../app/src/domain/progressPersistenceContracts.js";
import { sourceRevision } from "../app/src/data/progressRevision.js";
import { deriveProgressDiagnostics } from "../app/src/domain/progressDiagnostics.js";
import { deriveProgressComparison } from "../app/src/domain/progressComparisons.js";
import { deriveProgressQuality } from "../app/src/domain/progressQuality.js";
import { deriveProgressTime } from "../app/src/domain/progressTime.js";
import { PersonalDataService } from "../app/src/data/personalBackup.js";
import { LexiconRepository } from "../app/src/data/repository.js";
import { CurationRepository } from "../app/src/data/curationRepository.js";
import { ResetService } from "../app/src/data/resetService.js";
import { LearningRepository } from "../app/src/data/learningRepository.js";
import { originalCanonicalRecord } from "../app/src/domain/curationContracts.js";
import { validatePersonalBackup, backupHashPayload } from "../app/src/domain/personalBackupValidation.js";
import { canonicalJson, sha256 } from "../app/src/domain/dictionaryValidation.js";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";
import { progressFixture, completeRebuild } from "./helpers/progressFixtures.js";
const learner = "learner:default";
const byId = rows => [...rows].sort((a, b) => a.id.localeCompare(b.id));
const dataWithoutProgress = db => Object.fromEntries(Object.entries(db.snapshot()).filter(([name]) => !PROGRESS_STORES.includes(name)));
async function ready(repo, id = "pending", limit = 2) {
  let job = await repo.startRebuild({ id });
  while (job.status === "building") job = await repo.advanceRebuild(id, { limit });
  return job;
}
test("persisted projection resumes across repositories, promotes atomically and queries only bounded private indexes", async () => {
  const f = await progressFixture(), before = dataWithoutProgress(f.db);
  const first = new ProgressRepository(f.db, { clock: f.clock });
  const job = await first.startRebuild({ id: "resume" });
  await assert.rejects(() => first.promoteRebuild(job.id), { code: "PROGRESS_INCOMPLETE" });
  const step = await first.advanceRebuild(job.id, { limit: 1, expectedProcessed: 0 });
  const second = new ProgressRepository(f.db, { clock: f.clock });
  assert.deepEqual(await second.getRebuild(job.id), step);
  await assert.rejects(() => second.advanceRebuild(job.id, { expectedProcessed: 0 }), { code: "PROGRESS_STALE_STEP" });
  let state = step;
  while (state.status === "building") state = await second.advanceRebuild(job.id, { limit: 2 });
  assert.equal((await second.getSummary()).status, "missing");
  assert.equal(await f.db.count("xpLedger"), 0);
  const head = await second.promoteRebuild(job.id);
  assert.equal(head.summary.xp.total, 20);
  assert.equal(head.summary.practice.answers, 5);
  assert.equal(head.summary.captureToKnowledge.ratio, 1);
  assert.deepEqual(await second.promoteRebuild(job.id), head);
  const readStart = f.db.queryReads.length;
  const page = await second.getProjectionPage("entry", { limit: 1 });
  assert.equal(page.status, "ready"); assert.equal(page.records.length, 1);
  assert.ok(f.db.queryReads.slice(readStart).every(query => query.store === "progressRows" && query.reads <= 250));
  assert.ok(!f.db.getAllReads.some(store => ["activityEvents", "practiceAnswers", "xpLedger"].includes(store)));
  assert.deepEqual(dataWithoutProgress(f.db), before);
});
test("materialized diagnostic query matches the accepted raw reference and rejects legacy generations", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  const head = await completeRebuild(repo, "diagnostic-parity", 2);
  const request = {
    schemaVersion: "context-lexicon.progress-diagnostic-request/1.0",
    learnerProfileId: learner,
    startAt: "2026-01-01T00:00:00.000Z",
    endAt: head.summary.generatedAt,
    minimumCalibrationSamples: 5,
    testedEvidenceThreshold: head.summary.settings.testedEvidenceThreshold,
    readinessTargetLevel: head.summary.settings.readinessTargetLevel,
    freshnessThreshold: head.summary.settings.freshnessThreshold,
    dimensions: ["capture-cohort","capture-source","personal-tag","canonical-tag","domain","practice-mode"]
  };
  const expected = deriveProgressDiagnostics(f.db.snapshot(), request);
  const sourceAnswers = await f.db.getAll("practiceAnswers");
  assert.ok(sourceAnswers.some(answer => !Object.hasOwn(answer, "repeatSuppressed")));
  for (const answer of sourceAnswers) {
    const row = await f.db.getByIndex("progressRows", "generationKey", [head.generationId, "answer-source", answer.id]);
    assert.equal(row.data.repeatSuppressed, Boolean(answer.repeatSuppressed));
  }
  const readStart = f.db.queryReads.length, getAllStart = f.db.getAllReads.length;
  const actual = await repo.getDiagnostics(request);
  assert.equal(actual.status, "ready");
  assert.deepEqual(actual.diagnostics, expected);
  assert.ok(f.db.queryReads.slice(readStart).every(read => read.store === "progressRows"));
  assert.equal(f.db.getAllReads.length, getAllStart);

  const afterEnd = { ...request, endAt: new Date(Date.parse(head.summary.generatedAt) + 1).toISOString() };
  await assert.rejects(() => repo.getDiagnostics(afterEnd), { code: "PROGRESS_DIAGNOSTIC_RANGE" });

  const marker = await f.db.getByIndex("progressRows", "generationKey", [head.generationId, "diagnostic-meta", "complete"]);
  await f.db.delete("progressRows", marker.id);
  assert.deepEqual(await repo.getDiagnostics(request), { status: "diagnostics-unavailable", diagnostics: null });
  const answerRow = await f.db.getByIndex("progressRows", "generationKey", [head.generationId, "answer-source", sourceAnswers[0].id]);
  const legacyRow = { ...answerRow, data: { sourceId: answerRow.data.sourceId } };
  assert.deepEqual(validateProgressStore("progressRows", legacyRow), legacyRow);
  await f.db.put("progressRows", legacyRow);
  assert.deepEqual(await repo.getDiagnostics(request), { status: "diagnostics-unavailable", diagnostics: null });
  await f.db.put("progressRows", marker);
  for (const dimensions of [request.dimensions, []])
    await assert.rejects(() => repo.getDiagnostics({ ...request, dimensions }), { code: "PROGRESS_DIAGNOSTIC_MATERIALIZATION" });
  for (const key of ["nodeId", "signal"]) {
    const incomplete = structuredClone(answerRow); delete incomplete.data[key];
    await f.db.put("progressRows", incomplete);
    await assert.rejects(() => repo.getDiagnostics({ ...request, dimensions: [] }), { code: "PROGRESS_DIAGNOSTIC_MATERIALIZATION" });
  }
});

test("materialized missing-capture warning is scoped to the requested diagnostic range", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  const capture = (await f.db.getAll("captureItems"))[0];
  await f.db.put("captureItems", { ...capture, normalizedCandidate: "" });
  const head = await completeRebuild(repo, "diagnostic-missing-range", 2);
  const base = {
    schemaVersion: "context-lexicon.progress-diagnostic-request/1.0",
    learnerProfileId: learner,
    endAt: head.summary.generatedAt,
    minimumCalibrationSamples: 5,
    testedEvidenceThreshold: head.summary.settings.testedEvidenceThreshold,
    readinessTargetLevel: head.summary.settings.readinessTargetLevel,
    freshnessThreshold: head.summary.settings.freshnessThreshold,
    dimensions: ["capture-cohort","capture-source"]
  };
  const including = await repo.getDiagnostics({ ...base, startAt: capture.createdAt });
  assert.ok(including.diagnostics.warnings.includes("PROGRESS_DIAGNOSTIC_CAPTURE_IDENTITIES_UNAVAILABLE"));
  const laterStart = new Date(Date.parse(capture.createdAt) + 1).toISOString();
  const excluding = await repo.getDiagnostics({ ...base, startAt: laterStart });
  assert.ok(!excluding.diagnostics.warnings.includes("PROGRESS_DIAGNOSTIC_CAPTURE_IDENTITIES_UNAVAILABLE"));
});

test("diagnostic materialization preserves rejected funnel outcomes and tracks capture-batch source changes", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  const capture = (await f.db.getAll("captureItems"))[0];
  await f.db.put("captureItems", { ...capture, identityStatus: "rejected", processingStatus: "rejected" });
  const head = await completeRebuild(repo, "diagnostic-rejected", 2);
  const request = {
    schemaVersion: "context-lexicon.progress-diagnostic-request/1.0",
    learnerProfileId: learner,
    startAt: capture.createdAt,
    endAt: head.summary.generatedAt,
    minimumCalibrationSamples: 5,
    testedEvidenceThreshold: head.summary.settings.testedEvidenceThreshold,
    readinessTargetLevel: head.summary.settings.readinessTargetLevel,
    freshnessThreshold: head.summary.settings.freshnessThreshold,
    dimensions: ["capture-cohort","capture-source"]
  };
  const expected = deriveProgressDiagnostics(f.db.snapshot(), request);
  const actual = await repo.getDiagnostics(request);
  assert.deepEqual(actual.diagnostics, expected);
  assert.equal(actual.diagnostics.captureCohorts[0].captured, 1);
  assert.equal(head.summary.captureToKnowledge.denominator, 0);

  const batch = (await f.db.getAll("captureBatches"))[0];
  await f.db.put("captureBatches", { ...batch, source: { ...batch.source, kind: "changed-source-kind" } });
  assert.equal((await repo.getSummary()).status, "stale");
});

test("materialized diagnostics preserve missing identity and preferred-definition eligibility semantics", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  const entry = (await f.db.getAll("glossaryEntries"))[0], capture = (await f.db.getAll("captureItems"))[0];
  await f.db.put("glossaryEntries", { ...entry, preferredDefinitionVersionId: null });
  const head = await completeRebuild(repo, "diagnostic-ineligible");
  const request = { schemaVersion: "context-lexicon.progress-diagnostic-request/1.0", learnerProfileId: learner,
    startAt: capture.createdAt, endAt: head.summary.generatedAt, minimumCalibrationSamples: 5,
    testedEvidenceThreshold: "tested", readinessTargetLevel: 3, freshnessThreshold: 0.7, dimensions: ["capture-cohort", "capture-source"] };
  assert.deepEqual((await repo.getDiagnostics(request)).diagnostics, deriveProgressDiagnostics(f.db.snapshot(), request));
  await f.db.put("captureItems", { ...capture, normalizedCandidate: "   " });
  await completeRebuild(repo, "diagnostic-blank-identity");
  assert.deepEqual((await repo.getDiagnostics(request)).diagnostics, deriveProgressDiagnostics(f.db.snapshot(), request));
});

test("materialized quality diagnostics match raw reference, remain private, and fail closed for legacy rows", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  const head = await completeRebuild(repo, "quality-parity", 2);
  const request = {
    schemaVersion: "context-lexicon.progress-quality-request/1.0",
    learnerProfileId: learner,
    startAt: "2026-09-30T09:00:00.000Z",
    endAt: head.summary.generatedAt,
    testedEvidenceThreshold: head.summary.settings.testedEvidenceThreshold,
    readinessTargetLevel: head.summary.settings.readinessTargetLevel,
    freshnessThreshold: head.summary.settings.freshnessThreshold
  };
  const expected = deriveProgressQuality(f.db.snapshot(), request);
  const readStart = f.db.queryReads.length, getAllStart = f.db.getAllReads.length;
  const actual = await repo.getQuality(request);
  assert.deepEqual(actual, { status: "ready", quality: expected });
  assert.ok(f.db.queryReads.slice(readStart).every(read => read.store === "progressRows"));
  assert.equal(f.db.getAllReads.length, getAllStart);

  const rows = (await f.db.page("progressRows", { index: "generationKind", prefix: [head.generationId], limit: 250 })).records;
  const qualityRows = rows.filter(row => row.kind.startsWith("quality-") || row.kind === "answer-source");
  const forbidden = new Set(["rawCandidate","normalizedCandidate","prompt","options","optionIds","selectedOptionIds","correctOptionIds",
    "shortDefinition","standardDefinition","technicalDefinition","surroundingContext","sourceContext","rawText"]);
  const inspect = value => {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      assert.equal(forbidden.has(key), false, "private quality field leaked: " + key);
      inspect(child);
    }
  };
  inspect(qualityRows);
  assert.equal(JSON.stringify(qualityRows).includes("PRIVATE_QUESTION"), false);
  assert.equal(JSON.stringify(qualityRows).includes("PRIVATE_CORRECT"), false);

  await assert.rejects(() => repo.getQuality({ ...request,
    endAt: new Date(Date.parse(head.summary.generatedAt) + 1).toISOString()
  }), { code: "PROGRESS_QUALITY_RANGE" });

  const marker = await f.db.getByIndex("progressRows", "generationKey", [head.generationId, "quality-meta", "complete"]);
  await f.db.delete("progressRows", marker.id);
  assert.deepEqual(await repo.getQuality(request), { status: "quality-unavailable", quality: null });

  const answer = (await f.db.page("progressRows", { index: "generationKind", prefix: [head.generationId, "answer-source"], limit: 1 })).records[0];
  const legacy = structuredClone(answer); delete legacy.data.questionId; delete legacy.data.signal;
  assert.deepEqual(validateProgressStore("progressRows", legacy), legacy);
  await f.db.put("progressRows", legacy);
  await f.db.put("progressRows", marker);
  await assert.rejects(() => repo.getQuality(request), { code: "PROGRESS_QUALITY_MATERIALIZATION" });
  const incomplete = structuredClone(answer); delete incomplete.data.optionCount;
  assert.deepEqual(validateProgressStore("progressRows", incomplete), incomplete);
  await f.db.put("progressRows", incomplete);
  await assert.rejects(() => repo.getQuality(request), { code: "PROGRESS_QUALITY_MATERIALIZATION" });
  await f.db.put("progressRows", answer);
  assert.deepEqual(await repo.getQuality(request), { status: "ready", quality: expected });
});

test("quality rebuild resumes across more than 250 graph prerequisites sharing a dependent", async () => {
  const f = await progressFixture(), node = await f.db.get("nodes", f.nodeId);
  const entry = (await f.db.getAll("glossaryEntries"))[0];
  const definition = await f.db.get("definitionVersions", entry.preferredDefinitionVersionId);
  for (let i = 0; i < 251; i++) {
    const sourceNodeId = "quality:prerequisite:" + String(i).padStart(3, "0");
    await f.db.put("nodes", { ...node, id: sourceNodeId });
    await f.db.put("edges", { id: "quality:edge:" + i, sourceNodeId, targetNodeId: f.nodeId,
      relationType: "PREREQUISITE_FOR", status: "accepted", confidence: 1, weight: 1, sourceIds: [], createdAt: f.clock(), updatedAt: f.clock() });
  }
  await f.db.put("definitionVersions", { ...definition, prerequisiteNodeIds: ["quality:prerequisite:000"] });
  const before = dataWithoutProgress(f.db), getAllBefore = f.db.getAllReads.length;
  let repo = new ProgressRepository(f.db, { clock: f.clock }), job = await repo.startRebuild({ id: "quality:paged-edges" }), resumed = false;
  while (job.status === "building") {
    job = await repo.advanceRebuild(job.id, { limit: 250 });
    if (job.stage === "quality-edges" && job.cursor) { repo = new ProgressRepository(f.db, { clock: f.clock }); resumed = true; }
  }
  assert.equal(resumed, true);
  await repo.promoteRebuild(job.id);
  const request = { schemaVersion: "context-lexicon.progress-quality-request/1.0", learnerProfileId: learner,
    startAt: "2026-09-30T09:00:00.000Z", endAt: f.clock(), testedEvidenceThreshold: "tested", readinessTargetLevel: 3, freshnessThreshold: 0.7 };
  const expected = deriveProgressQuality(f.db.snapshot(), request), actual = await repo.getQuality(request);
  assert.equal(expected.prerequisiteSummary.relationships, 251);
  assert.deepEqual(actual, { status: "ready", quality: expected });
  assert.deepEqual(actual.quality.prerequisites.find(row => row.prerequisiteNodeId === "quality:prerequisite:000").sources, ["definition", "graph"]);
  assert.equal(f.db.getAllReads.length, getAllBefore);
  assert.deepEqual(dataWithoutProgress(f.db), before);
});

test("event indexing avoids learner-profile reads for unrelated or explicitly attributed history", async () => {
  const f = await progressFixture(), events = await f.db.getAll("activityEvents");
  const source = events.find(event => event.eventType === "definition_job_exported");
  await f.db.bulkPut("activityEvents", Array.from({ length: 500 }, (_,i) => ({ ...source,
    id: "unrelated:" + i, correlationId: "unrelated:" + i, idempotencyKey: "unrelated:" + i, learnerProfileId: learner })));
  const expectedReads = events.filter(event => event.learnerProfileId === null && event.eventType === "capture_created").length;
  const run = f.db.runTransaction.bind(f.db);
  let scanningEvents = false, profileReads = 0, visited = 0;
  f.db.runTransaction = (names, callback, options) => run(names, tx => callback({ ...tx,
    get: (name, id) => { if (scanningEvents && name === "learnerProfiles") profileReads++; return tx.get(name, id); }
  }), options);
  const repo = new ProgressRepository(f.db, { clock: f.clock });
  let job = await repo.startRebuild({ id: "indexed-event-reads" });
  while (job.status === "building") {
    scanningEvents = job.stage === "event-index";
    const before = job.processed;
    job = await repo.advanceRebuild(job.id, { limit: 250 });
    if (scanningEvents) visited += job.processed - before;
  }
  assert.ok(visited >= 500);
  assert.equal(profileReads, expectedReads);
});

test("definition workflow sources invalidate a quality-capable active generation", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  await completeRebuild(repo, "quality-source-revision", 2);
  const before = await f.db.get("progressMeta", "progress:sources");

  const job = (await f.db.getAll("definitionJobs"))[0];
  await f.db.put("definitionJobs", { ...job, exportedAt: new Date(Date.parse(job.exportedAt) + 1).toISOString() });
  const afterJob = await f.db.get("progressMeta", "progress:sources");
  assert.equal(afterJob.revision, before.revision + 1);
  assert.equal((await repo.getSummary()).status, "stale");
  await completeRebuild(repo, "quality-proposal-source-revision", 2);
  assert.equal((await repo.getSummary()).status, "ready");
  const beforeProposal = await f.db.get("progressMeta", "progress:sources");

  const proposal = (await f.db.getAll("definitionProposals"))[0];
  const reviewedAt = proposal.reviewedAt ?? proposal.importedAt;
  await f.db.put("definitionProposals", { ...proposal, reviewedAt: new Date(Date.parse(reviewedAt) + 1).toISOString() });
  const afterProposal = await f.db.get("progressMeta", "progress:sources");
  assert.equal(afterProposal.revision, beforeProposal.revision + 1);
  assert.equal((await repo.getSummary()).status, "stale");
});

test("indexed time preview matches raw DST/grace reference without raw evidence reads",async()=>{
  const f=await progressFixture(),repo=new ProgressRepository(f.db,{clock:f.clock});
  const head=await completeRebuild(repo,"time-parity",2);
  const request={
    schemaVersion:"context-lexicon.progress-time-request/1.0",
    learnerProfileId:learner,generatedAt:head.summary.generatedAt,
    timeZone:"America/Chicago",dayBoundaryHour:4,graceDaysPerRun:1
  };
  const expected=deriveProgressTime(f.db.snapshot(),request);
  const readStart=f.db.queryReads.length,getAllStart=f.db.getAllReads.length;
  assert.deepEqual(await repo.getTimePreview(request),{status:"ready",time:expected});
  assert.ok(f.db.queryReads.slice(readStart).every(read=>read.store==="progressRows"&&read.reads<=250));
  assert.equal(f.db.getAllReads.length,getAllStart);
  const marker=await f.db.getByIndex("progressRows","generationKey",[head.generationId,"time-meta","complete"]);
  assert.ok(marker);
  await assert.rejects(()=>repo.getTimePreview({...request,
    generatedAt:new Date(Date.parse(head.summary.generatedAt)+1).toISOString()
  }),{code:"PROGRESS_TIME_RANGE"});
  await f.db.delete("progressRows",marker.id);
  assert.deepEqual(await repo.getTimePreview(request),{status:"time-unavailable",time:null});
  await f.db.put("progressRows",marker);
  const answer=(await f.db.page("progressRows",{index:"generationKind",prefix:[head.generationId,"answer-source"],limit:1})).records[0];
  const legacy=structuredClone(answer);delete legacy.data.answeredAt;
  assert.deepEqual(validateProgressStore("progressRows",legacy),legacy);
  await f.db.put("progressRows",legacy);
  await assert.rejects(()=>repo.getTimePreview(request),{code:"PROGRESS_TIME_MATERIALIZATION"});
  await f.db.put("progressRows",answer);
  assert.deepEqual(await repo.getTimePreview(request),{status:"ready",time:expected});
});

test("analytics reset cannot erase preview learning evidence or reprice earned reward days",async()=>{
  const f=await progressFixture(),repo=new ProgressRepository(f.db,{clock:f.clock});
  const first=await completeRebuild(repo,"time-before-reset",2);
  const beforeLedger=await f.db.getAll("xpLedger");
  const request={
    schemaVersion:"context-lexicon.progress-time-request/1.0",learnerProfileId:learner,
    generatedAt:first.summary.generatedAt,timeZone:"America/Chicago",dayBoundaryHour:4,graceDaysPerRun:0
  };
  const before=(await repo.getTimePreview(request)).time;
  f.advanceClock(1000);
  const plan=await repo.planAnalyticsReset(learner,{operationId:"time-reset"});
  await repo.commitAnalyticsReset(plan,plan.confirmation);
  f.advanceClock(1000);
  const second=await completeRebuild(repo,"time-after-reset",2);
  const afterReq={...request,generatedAt:second.summary.generatedAt};
  const after=(await repo.getTimePreview(afterReq)).time;
  assert.deepEqual(after,deriveProgressTime(f.db.snapshot(),afterReq));
  assert.equal(after.activityStreaks.find(row=>row.kind==="practice").evidenceDays,
    before.activityStreaks.find(row=>row.kind==="practice").evidenceDays);
  assert.ok(beforeLedger.length>0);
  assert.equal((await f.db.getAll("xpLedger")).filter(row=>row.learnerProfileId===learner).length,0);
  assert.equal(afterReq.timeZone,"America/Chicago");
});

test("materialized personal comparison matches raw reference and fails closed for legacy generations", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  const head = await completeRebuild(repo, "comparison-parity", 2);
  const request = {
    schemaVersion: "context-lexicon.progress-comparison-request/1.0",
    learnerProfileId: learner,
    previousStartAt: "2026-09-30T09:00:00.000Z",
    previousEndAt: "2026-09-30T10:00:00.000Z",
    currentStartAt: "2026-09-30T10:00:00.000Z",
    currentEndAt: head.summary.generatedAt,
    testedEvidenceThreshold: "lightly-tested",
    readinessTargetLevel: 1,
    freshnessThreshold: 0.7,
    dimensions: ["personal-tag","canonical-tag","domain"]
  };
  const expected = deriveProgressComparison(f.db.snapshot(), request);
  const reads = f.db.queryReads.length, getAll = f.db.getAllReads.length;
  const actual = await repo.getComparison(request);
  assert.equal(actual.status, "ready");
  assert.deepEqual(actual.comparison, expected);
  assert.ok(f.db.queryReads.slice(reads).every(read => ["progressRows","xpLedger"].includes(read.store)));
  assert.equal(f.db.getAllReads.length, getAll);

  await assert.rejects(() => repo.getComparison({
    ...request,
    currentEndAt: new Date(Date.parse(head.summary.generatedAt) + 1).toISOString()
  }), { code: "PROGRESS_COMPARISON_RANGE" });

  const marker = await f.db.getByIndex("progressRows", "generationKey", [head.generationId, "comparison-meta", "complete"]);
  await f.db.delete("progressRows", marker.id);
  assert.deepEqual(await repo.getComparison(request), { status: "comparison-unavailable", comparison: null });

  const answer = (await f.db.page("progressRows", { index:"generationKind", prefix:[head.generationId,"answer-source"], limit:1 })).records[0];
  const legacy = structuredClone(answer);
  for (const key of ["sessionId","difficulty","qualityConfidence","interaction","optionCount","confidence","scoringVersion"]) delete legacy.data[key];
  assert.deepEqual(validateProgressStore("progressRows", legacy), legacy);
  await f.db.put("progressRows", legacy);
  await f.db.put("progressRows", marker);
  await assert.rejects(() => repo.getComparison(request), { code: "PROGRESS_COMPARISON_MATERIALIZATION" });
});

test("comparison materialization retains learning evidence across analytics reset without restoring cleared XP", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  const before = await completeRebuild(repo, "comparison-before-reset", 2);
  const request = {
    schemaVersion: "context-lexicon.progress-comparison-request/1.0",
    learnerProfileId: learner,
    previousStartAt: "2026-09-30T09:00:00.000Z",
    previousEndAt: "2026-09-30T10:00:00.000Z",
    currentStartAt: "2026-09-30T10:00:00.000Z",
    currentEndAt: before.summary.generatedAt,
    testedEvidenceThreshold: "lightly-tested",
    readinessTargetLevel: 1,
    freshnessThreshold: 0.7,
    dimensions: []
  };
  const beforeComparison = (await repo.getComparison(request)).comparison;
  assert.ok(beforeComparison.currentPeriod.practiceAnswers > 0);
  assert.ok(beforeComparison.currentPeriod.xp > 0);

  f.advanceClock(1000);
  const plan = await repo.planAnalyticsReset(learner, { operationId: "comparison-reset" });
  await repo.commitAnalyticsReset(plan, plan.confirmation);
  f.advanceClock(1000);
  const after = await completeRebuild(repo, "comparison-after-reset", 2);
  const afterRequest = { ...request, currentEndAt: after.summary.generatedAt };
  const expected = deriveProgressComparison(f.db.snapshot(), afterRequest);
  const actual = (await repo.getComparison(afterRequest)).comparison;
  assert.deepEqual(actual, expected);
  assert.ok(actual.currentPeriod.practiceAnswers > 0);
  assert.equal(actual.currentPeriod.xp, 0);
});

test("materialized comparison reconstructs historical self-assessment events without future-state leakage", async () => {
  const f = await progressFixture(), learning = new LearningRepository(f.db, { clock: f.clock });
  await learning.setInitialSelfLevel(learner, f.nodeId, 4, "comparison-self-level");
  const selfEvent = (await f.db.getAll("activityEvents"))
    .filter(event => event.eventType === "self_level_selected" && event.nodeId === f.nodeId)
    .sort((a,b) => a.occurredAt.localeCompare(b.occurredAt)).at(-1);
  f.advanceClock(86_400_000);
  const repo = new ProgressRepository(f.db, { clock: f.clock });
  const head = await completeRebuild(repo, "comparison-self-history", 2);
  const currentStart = new Date(Date.parse(selfEvent.occurredAt) + 1).toISOString();
  const request = {
    schemaVersion: "context-lexicon.progress-comparison-request/1.0",
    learnerProfileId: learner,
    previousStartAt: "2026-09-29T00:00:00.000Z",
    previousEndAt: selfEvent.occurredAt,
    currentStartAt: currentStart,
    currentEndAt: head.summary.generatedAt,
    testedEvidenceThreshold: "lightly-tested",
    readinessTargetLevel: 1,
    freshnessThreshold: 0.7,
    dimensions: []
  };
  assert.deepEqual((await repo.getComparison(request)).comparison, deriveProgressComparison(f.db.snapshot(), request));

  const state = await f.db.getByIndex("learningStates", "learnerNodeKey", [learner, f.nodeId]);
  await f.db.put("learningStates", { ...state, selfLevel: 5, updatedAt: head.summary.generatedAt });
  f.advanceClock(1000);
  const newer = await completeRebuild(repo, "comparison-self-future", 2);
  const earlierEnd = new Date(Date.parse(head.summary.generatedAt) - 1).toISOString();
  const earlierRequest = { ...request, currentEndAt: earlierEnd };
  assert.deepEqual((await repo.getComparison(earlierRequest)).comparison, deriveProgressComparison(f.db.snapshot(), earlierRequest));
  assert.ok((await repo.getComparison(earlierRequest)).comparison.warnings.every(w => w !== "PROGRESS_COMPARISON_SELF_HISTORY_UNAVAILABLE"));
  assert.equal((await repo.getSummary()).summary.generatedAt, newer.summary.generatedAt);
});

test("same source and policy produce equal metrics and frozen rewards across input order, page sizes and replays", async () => {
  const f = await progressFixture(), seed = f.db.snapshot();
  const reverse = Object.fromEntries(Object.entries(seed).map(([k, v]) => [k, [...v].reverse()]));
  const db = new DictionaryMemoryDatabase(reverse), a = new ProgressRepository(f.db, { clock: f.clock }), b = new ProgressRepository(db, { clock: f.clock });
  const first = await completeRebuild(a, "one", 1), second = await completeRebuild(b, "two", 250);
  assert.deepEqual(first.summary, second.summary);
  const rewards = await f.db.getAll("xpLedger"), grants = await f.db.getAll("achievementGrants"), records = await f.db.getAll("personalRecords");
  f.advanceClock(86400000);
  await completeRebuild(a, "replay", 2);
  assert.deepEqual(await f.db.getAll("xpLedger"), rewards);
  assert.deepEqual(await f.db.getAll("achievementGrants"), grants);
  assert.deepEqual(await f.db.getAll("personalRecords"), records);
  assert.equal((await a.getSummary()).summary.xp.total, 20);
  assert.equal(await f.db.get("progressJobs", "one"), undefined);
  assert.equal((await f.db.page("progressRows", { index: "generationKind", prefix: ["one"] })).records.length, 0);
});
test("rebuild checkpoints and promotion failures roll back without rewards, partial summaries or loss of the active generation", async () => {
  for (const stage of ["rebuild-record", "rebuild-checkpoint", "promote-award", "promote-grant", "promote-record", "promote-head"]) {
    const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
    await completeRebuild(repo, "active");
    const job = stage.startsWith("rebuild") ? await repo.startRebuild({ id: "next" }) : await ready(repo, "next");
    const before = f.db.digest();
    repo.inject = current => { if (current === stage) throw new Error("injected Progress failure"); };
    await assert.rejects(() => stage.startsWith("rebuild") ? repo.advanceRebuild(job.id, { limit: 1 }) : repo.promoteRebuild(job.id), /injected/);
    assert.equal(f.db.digest(), before);
    assert.equal((await repo.getSummary()).status, "ready");
  }
});
test("source changes and competing promotion block stale generations; cancellation is terminal and never changes source history", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  await completeRebuild(repo, "active");
  const pending = await ready(repo, "pending");
  const source = await f.db.get("nodes", f.nodeId);
  await f.db.put("nodes", { ...source, description: "Changed after snapshot" });
  assert.equal((await repo.getSummary()).status, "stale");
  await assert.rejects(() => repo.promoteRebuild(pending.id), { code: "PROGRESS_STALE" });
  const afterWrite = dataWithoutProgress(f.db);
  await repo.cancelRebuild(pending.id);
  assert.equal((await repo.getRebuild(pending.id)).status, "cancelled");
  assert.equal((await f.db.page("progressRows", { index: "generationKind", prefix: [pending.id] })).records.length, 0);
  assert.deepEqual(dataWithoutProgress(f.db), afterWrite);
  await assert.rejects(() => repo.cancelRebuild("active"), { code: "PROGRESS_ACTIVE_GENERATION" });
  const building = await repo.startRebuild({ id: "drift" });
  await f.db.put("nodes", source);
  assert.equal((await repo.advanceRebuild(building.id)).status, "stale");
  await ready(repo, "competing-a"); await ready(repo, "competing-b");
  await repo.promoteRebuild("competing-a");
  await assert.rejects(() => repo.promoteRebuild("competing-b"), { code: "PROGRESS_STALE" });
});
test("replaying acceptance under a second event identity cannot duplicate the definition reward; rapid correct answers earn no Practice XP", async () => {
  const f = await progressFixture({ rapid: true }), repo = new ProgressRepository(f.db, { clock: f.clock });
  const accepted = (await f.db.getAll("activityEvents")).find(row => row.eventType === "definition_accepted");
  await f.db.put("activityEvents", { ...accepted, id: "replayed-definition-event", idempotencyKey: "replayed-definition-event" });
  const head = await completeRebuild(repo);
  assert.equal(head.summary.xp.total, 5);
  assert.equal((await f.db.getAll("xpLedger")).length, 1);
  assert.equal(head.summary.practice.answers, 5);
});
test("analytics-only reset is atomic, explicit, replay safe, learner scoped, and old evidence cannot regrant cleared rewards", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  await completeRebuild(repo, "before-reset");
  const sourceBefore = dataWithoutProgress(f.db), plan = await repo.planAnalyticsReset(learner, { operationId: "reset:one" });
  await assert.rejects(() => repo.commitAnalyticsReset(structuredClone(plan), plan.confirmation), { code: "PROGRESS_RESET_AUTHORITY" });
  await assert.rejects(() => repo.commitAnalyticsReset(plan, "Reset entire application"), { code: "PROGRESS_RESET_AUTHORITY" });
  const before = f.db.digest(); repo.inject = current => { if (current === "analytics-reset-store") throw new Error("reset interrupted"); };
  await assert.rejects(() => repo.commitAnalyticsReset(plan, plan.confirmation), /interrupted/); assert.equal(f.db.digest(), before);
  repo.inject = () => {};
  assert.equal((await repo.commitAnalyticsReset(plan, plan.confirmation)).replayed, false);
  assert.equal((await repo.commitAnalyticsReset(plan, plan.confirmation)).replayed, true);
  assert.deepEqual(dataWithoutProgress(f.db), sourceBefore);
  for (const store of ["xpLedger", "achievementGrants", "personalRecords", ...PROGRESS_DERIVED_STORES]) assert.equal(await f.db.count(store), 0);
  f.advanceClock(2000);
  const head = await completeRebuild(repo, "after-reset");
  assert.equal(head.summary.xp.total, 0); assert.equal(head.summary.practice.answers, 0); assert.equal(head.summary.achievementCount, 0);
  assert.equal(head.summary.captureToKnowledge.ratio, 1);
});
test("policy changes invalidate staged generations, and earned local-day boundaries require an explicit analytics reset", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  assert.deepEqual(await repo.getSettings(learner), {
    testedEvidenceThreshold: "tested", readinessTargetLevel: 3, freshnessThreshold: 0.7,
    timezoneOffsetMinutes: 0, dayBoundaryHour: 0
  });
  await completeRebuild(repo, "first");
  await assert.rejects(() => repo.changeSettings(learner, { timezoneOffsetMinutes: -300 }), { code: "PROGRESS_CLOCK_HISTORY" });
  const job = await repo.startRebuild({ id: "policy-drift" });
  const before = await repo.getSettings(learner);
  await repo.changeSettings(learner, { ...before, readinessTargetLevel: 4, testedEvidenceThreshold: "validated", freshnessThreshold: 0.8 });
  assert.deepEqual(await repo.getSettings(learner), { ...before, readinessTargetLevel: 4, testedEvidenceThreshold: "validated", freshnessThreshold: 0.8 });
  assert.equal((await repo.advanceRebuild(job.id)).status, "stale");
  await assert.rejects(() => repo.startRebuild({ id: job.id }), { code: "PROGRESS_REPLAY_CONFLICT" });
  await assert.rejects(() => repo.changeSettings(learner, { unknown: true }), { code: "PROGRESS_POLICY" });
});
test("personal backup 5.0 carries source and earned history, excludes rebuild state, invalidates caches on restore, and retains immutable conflict guards", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock }), service = new PersonalDataService(f.db, { clock: f.clock });
  await completeRebuild(repo);
  const backup = await service.exportPersonalBackup();
  assert.equal(backup.schemaVersion, "context-lexicon.personal-backup/5.0");
  assert.equal(backup.storageSchemaVersion, "context-lexicon.storage/6.0");
  for (const store of PROGRESS_DERIVED_STORES) assert.equal(Object.hasOwn(backup.data, store), false);
  await validatePersonalBackup(backup);
  const clone = new DictionaryMemoryDatabase({ nodes: await f.db.getAll("nodes") });
  const receiver = new PersonalDataService(clone, { clock: f.clock });
  await receiver.commitPersonalBackupRestore(await receiver.planPersonalBackupRestore(backup));
  assert.deepEqual(byId(await clone.getAll("xpLedger")), byId(await f.db.getAll("xpLedger")));
  const restored = new ProgressRepository(clone, { clock: f.clock });
  assert.equal((await restored.getSummary()).status, "missing");
  const head = await completeRebuild(restored, "restored"); assert.equal(head.summary.xp.total, 20);
  assert.equal(head.summary.captureToKnowledge.availability, "source-identities-unavailable");
  assert.equal(head.summary.captureToKnowledge.ratio, null);
  const changed = structuredClone(backup); changed.data.xpLedger[0].points += 1;
  changed.integrity.contentHash = await sha256(canonicalJson(backupHashPayload(changed)));
  await assert.rejects(() => receiver.planPersonalBackupRestore(changed));
  const incomplete = structuredClone(backup); incomplete.data.progressPolicies = []; incomplete.inventory.progressPolicies = 0;
  incomplete.integrity.contentHash = await sha256(canonicalJson(backupHashPayload(incomplete)));
  await assert.rejects(() => validatePersonalBackup(incomplete), { code: "PROGRESS_BACKUP_REFERENCE" });
  for (const store of ["progressPolicies", "achievementGrants", "personalRecords"]) {
    const wrongId = structuredClone(backup); wrongId.data[store][0].id = "forged:progress-identity";
    wrongId.integrity.contentHash = await sha256(canonicalJson(backupHashPayload(wrongId)));
    await assert.rejects(() => validatePersonalBackup(wrongId), { code: "PROGRESS_BACKUP_IDENTITY" });
  }
  const before = f.db.digest(), plan = await service.planPersonalBackupRestore(backup);
  service.inject = stage => { if (stage === "restore-store") throw new Error("restore interrupted"); };
  await assert.rejects(() => service.commitPersonalBackupRestore(plan), /interrupted/); assert.equal(f.db.digest(), before);
});
test("legacy personal replacement preserves Progress receipts and cutoffs without silently upgrading the old envelope", async () => {
  const f = await progressFixture(), service = new PersonalDataService(f.db, { clock: f.clock });
  const legacy = await service.exportPersonalBackup(); assert.equal(legacy.schemaVersion, "context-lexicon.personal-backup/2.0");
  const repo = new ProgressRepository(f.db, { clock: f.clock }); await completeRebuild(repo);
  const ledger = await f.db.getAll("xpLedger");
  await service.commitPersonalBackupRestore(await service.planPersonalBackupRestore(legacy));
  assert.deepEqual(byId(await f.db.getAll("xpLedger")), byId(ledger));
  assert.equal((await repo.getSummary()).status, "missing");
});
test("aggregate export omits identities, terms, answer bodies, source context, and arbitrary warning text", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  await completeRebuild(repo);
  const exported = await repo.exportRedactedProgress();
  assert.equal(exported.disclosure, "aggregate-only");
  for (const forbidden of [learner, f.nodeId, "PRIVATE_", "idempotency", "progress-answer:", "xp:", "sourceIds", "ledger", "generationId"])
    assert.equal(JSON.stringify(exported).includes(forbidden), false, forbidden);
  assert.equal(Object.hasOwn(exported, "learnerProfileId"), false);
  const summary = (await repo.getSummary()).summary;
  assert.equal(JSON.stringify(redactedProgressExport({ ...summary, warnings: ["PRIVATE_WARNING"] })).includes("PRIVATE_WARNING"), false);
  assert.throws(() => redactedProgressExport({ ...summary, rawAnswer: "PRIVATE" }));
  assert.ok(PROGRESS_PERSISTENCE_SCHEMAS["progress-export"]);
});
test("earned XP follows explicit curation routing while retaining original identity/points; private projections and audit inventories remain separate", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  await completeRebuild(repo);
  const earned = await f.db.getAll("xpLedger");
  const source = await f.db.get("nodes", f.nodeId), target = { ...source, id: "node:progress-target", canonicalLabel: "Target", normalizedLabel: "target" };
  await f.db.put("nodes", target);
  const curation = new CurationRepository(f.db, { clock: f.clock });
  const plan = await curation.preview({ kind: "merge", sourceIds: [f.nodeId], destinationIds: [target.id], reason: "Explicit sense consolidation", operationId: "progress-merge" });
  assert.equal(plan.blocking, false, JSON.stringify(plan.blockers));
  assert.ok(plan.affected.some(row => row.store === "xpLedger" && row.action === "preserve-and-resolve"));
  await curation.commit(plan);
  for (const row of await f.db.getAll("xpLedger")) {
    assert.equal(row.nodeId, target.id);
    assert.deepEqual(originalCanonicalRecord(row), earned.find(old => old.id === row.id));
  }
  for (const store of PROGRESS_DERIVED_STORES) assert.equal(await f.db.count(store), 0);
  const audit = JSON.stringify(await f.db.getAll("curationHistory"));
  for (const row of earned) assert.equal(audit.includes(row.id), false);
  await completeRebuild(repo, "remapped");
  assert.equal((await repo.getSummary()).summary.xp.total, 20);
  const graph = new LexiconRepository(f.db);
  const snapshot = await graph.getSnapshot();
  for (const store of PROGRESS_STORES) assert.equal(Object.hasOwn(snapshot, store), false);
  const backup = await new PersonalDataService(f.db, { clock: f.clock }).exportPersonalBackup();
  await validatePersonalBackup(backup);
});
test("malformed or unsupported persisted rows fail closed; failed source transactions keep their revision unchanged", async () => {
  const f = await progressFixture(), revision = await f.db.runTransaction(["progressMeta"], sourceRevision, { mode: "readonly" });
  const before = f.db.digest(); f.db.failAfter = 1;
  await assert.rejects(() => f.db.put("nodes", { ...(f.db.snapshot().nodes[0]), description: "discard" }), /Injected/);
  assert.equal(f.db.digest(), before); f.db.failAfter = null;
  assert.equal(await f.db.runTransaction(["progressMeta"], sourceRevision, { mode: "readonly" }), revision);
  assert.throws(() => validateProgressStore("progressRows", { schemaVersion: "context-lexicon.progress-row/1.0", id: "row", generationId: "gen", learnerProfileId: learner, kind: "day", key: "1", sortKey: 1, data: { privateAnswer: "bad" } }));
  const repo = new ProgressRepository(f.db, { clock: f.clock }), job = await ready(repo);
  await f.db.put("progressJobs", { ...job, materializationVersion: "context-lexicon.progress-materialization/999.0" });
  await assert.rejects(() => repo.promoteRebuild(job.id));
});

test("activity clearing removes earned analytics and stores a cutoff without clearing dictionary knowledge", async () => {
  const f = await progressFixture(), repo = new ProgressRepository(f.db, { clock: f.clock });
  await completeRebuild(repo);
  const definitions = await f.db.getAll("definitionVersions");
  const resets = new ResetService(f.db, { clock: f.clock }), { plan } = await resets.planReset("clear-personal-activity");
  await resets.commitReset(plan, plan.confirmation);
  for (const store of ["xpLedger", "achievementGrants", "personalRecords", ...PROGRESS_DERIVED_STORES]) assert.equal(await f.db.count(store), 0);
  assert.deepEqual(await f.db.getAll("definitionVersions"), definitions);
  f.advanceClock(2000);
  assert.equal((await completeRebuild(repo, "after-clear")).summary.achievementCount, 0);
});
test("UTC timestamp precision cannot reorder equal-time rewards or omit evidence inside the closed clock", async () => {
  const f = await progressFixture({ answers: 2 });
  await f.db.put("practiceAnswers", { ...(await f.db.get("practiceAnswers", "progress-answer:0")), answeredAt: "2026-09-30T10:00:02Z" });
  await f.db.put("practiceAnswers", { ...(await f.db.get("practiceAnswers", "progress-answer:1")), answeredAt: "2026-09-30T10:00:02.000Z" });
  const now = "2026-09-30T10:00:02.100Z";
  await f.practice.familiarity(f.nodeId, learner, { persist: true, now });
  const repo = new ProgressRepository(f.db, { clock: () => now });
  const result = await completeRebuild(repo, "precision", 1);
  assert.equal(result.summary.practice.answers, 2);
  assert.equal(result.summary.xp.total, 15);
  const award = (await f.db.getAll("xpLedger")).find(row => row.sourceKind === "practice-answer");
  assert.equal(award.sourceId, "progress-answer:0"); assert.equal(award.points, 10);
});

test("analytics reset cannot overlook future evidence hidden by UTC timestamp string precision", async () => {
  const f = await progressFixture({ answers: 2 });
  await f.db.put("practiceAnswers", { ...(await f.db.get("practiceAnswers", "progress-answer:0")), answeredAt: "2026-09-30T10:00:02Z" });
  await f.db.put("practiceAnswers", { ...(await f.db.get("practiceAnswers", "progress-answer:1")), answeredAt: "2026-09-30T10:00:02.900Z" });
  for (const event of await f.db.getAll("activityEvents")) if (event.eventType === "practice_answered") {
    const answer = await f.db.get("practiceAnswers", event.entityId);
    await f.db.put("activityEvents", { ...event, occurredAt: answer.answeredAt, recordedAt: answer.answeredAt });
  }
  const repo = new ProgressRepository(f.db, { clock: () => "2026-09-30T10:00:02.100Z" });
  await repo.startRebuild({ id: "reset-clock" });
  await assert.rejects(() => repo.planAnalyticsReset(), { code: "PROGRESS_CLOCK" });
});

test("equal-time evidence is ordered by source identity independently of the disposable generation ID", async () => {
  const f = await progressFixture({ answers: 2 });
  for (const answer of await f.db.getAll("practiceAnswers")) await f.db.put("practiceAnswers", { ...answer, answeredAt: "2026-09-30T10:00:02.000Z" });
  for (const event of await f.db.getAll("activityEvents")) if (event.eventType === "practice_answered")
    await f.db.put("activityEvents", { ...event, occurredAt: "2026-09-30T10:00:02.000Z", recordedAt: "2026-09-30T10:00:02.000Z" });
  const other = new DictionaryMemoryDatabase(f.db.snapshot());
  const first = await completeRebuild(new ProgressRepository(f.db, { clock: f.clock }), "rebuild:1", 1);
  const second = await completeRebuild(new ProgressRepository(other, { clock: f.clock }), "rebuild:2", 250);
  assert.deepEqual(first.summary, second.summary);
  assert.deepEqual(byId(await f.db.getAll("xpLedger")), byId(await other.getAll("xpLedger")));
  assert.equal(first.summary.xp.total, 15);
});

test("analytics reset preserves another learner's immutable rewards, grants, records and policy", async () => {
  const f = await progressFixture(), other = "learner:other";
  await new LearningRepository(f.db, { clock: f.clock }).createLearnerProfile({ id: other, displayName: "Other local learner" });
  let session = await f.practice.createSession({ id: "other-session", learnerProfileId: other, size: 5, seed: "other" });
  for (let i = 0; i < 5; i++) {
    f.advanceClock(2000);
    session = (await f.practice.commitAnswer({ sessionId: session.id, expectedIndex: i, expectedRevision: session.revision,
      id: "other-answer:" + i, action: "answer", selectedOptionIds: ["yes"], confidence: null })).session;
  }
  const repo = new ProgressRepository(f.db, { clock: f.clock });
  await completeRebuild(repo, "default-generation");
  let job = await repo.startRebuild({ id: "other-generation", learnerProfileId: other });
  while (job.status === "building") job = await repo.advanceRebuild(job.id);
  assert.equal((await repo.promoteRebuild(job.id)).summary.xp.total, 15);
  const stores = ["xpLedger", "achievementGrants", "personalRecords", "progressPolicies"];
  const before = Object.fromEntries(await Promise.all(stores.map(async store => [store, (await f.db.getAll(store)).filter(row => row.learnerProfileId === other)])));
  const sources = dataWithoutProgress(f.db), plan = await repo.planAnalyticsReset(learner, { operationId: "reset-one-learner" });
  await repo.commitAnalyticsReset(plan, plan.confirmation);
  for (const store of stores) assert.deepEqual((await f.db.getAll(store)).filter(row => row.learnerProfileId === other), before[store]);
  assert.deepEqual(dataWithoutProgress(f.db), sources);
  assert.equal((await f.db.getAll("xpLedger")).filter(row => row.learnerProfileId === learner).length, 0);
});
