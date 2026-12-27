import { ALL_TRANSACTIONAL_STORES } from "./storeCatalog.js";
import { PROGRESS_DERIVED_STORES } from "./progressStoreCatalog.js";
import { sourceRevision } from "./progressRevision.js";
import { createId, nowIso } from "../domain/model.js";
import { validateRecord, publicGlossary } from "../domain/dictionaryContracts.js";
import { validatePractice } from "../domain/practiceContracts.js";
import { familiarityAt } from "../domain/personalization.js";
import { PROGRESS_POLICY, PROGRESS_PROJECTION_VERSION, ACHIEVEMENT_RULE_VERSION } from "../domain/progressContracts.js";
import { eligibleCaptureKey, chanceAdjustedSignal, freshnessState, localDaySerial, weekSerial } from "../domain/progressMetrics.js";
import { PROGRESS_MATERIALIZATION_VERSION, PROGRESS_FRESHNESS_VERSION, PROGRESS_AWARD_POLICY_VERSION, PROGRESS_REBUILD_LIMIT, progressSettings, progressId, validateProgressStore, redactedProgressExport } from "../domain/progressPersistenceContracts.js";
import { PRACTICE_SCORING_VERSION } from "../domain/practiceScoring.js";
import { canonicalJson, equivalent, fail, inspectJson } from "../domain/dictionaryValidation.js";
import { isActiveEdge } from "../domain/graph.js";
import { PROGRESS_DIAGNOSTICS_VERSION, validateProgressDiagnosticRequest } from "../domain/progressDiagnosticContracts.js";
import { PROGRESS_COMPARISON_VERSION, validateProgressComparisonRequest } from "../domain/progressComparisonContracts.js";
import { deriveMaterializedProgressComparison } from "../domain/progressComparisons.js";
import { deriveMaterializedProgressDiagnostics } from "../domain/progressDiagnostics.js";
import { PROGRESS_QUALITY_VERSION, validateProgressQualityRequest } from "../domain/progressQualityContracts.js";
import { deriveMaterializedProgressQuality } from "../domain/progressQuality.js";
import { PROGRESS_TIME_VERSION, validateProgressTimeRequest } from "../domain/progressTimeContracts.js";
import { deriveMaterializedProgressTime } from "../domain/progressTime.js";

const ranks = { untested: 0, "lightly-tested": 1, tested: 2, validated: 3 };
const unresolvedIdentityStates = new Set(["captured", "identity-analysis", "needs-decision"]);
const uniqueStrings = values => [...new Set((values ?? []).filter(value => typeof value === "string" && value))].sort();
const stages = ["captures", "entries", "quality-edges", "quality-jobs", "quality-proposals", "quality-questions", "answer-index", "event-index", "answers", "events", "ledger", "awards", "capture-summary", "days", "weeks", "ready"];
const resetPlans = new WeakMap();
const ratio = (n, d) => d ? n / d : null;
const policyId = learner => progressId("progress-policy", [learner]);
const headId = learner => progressId("progress-head", [learner]);
function accumulator() {
  return {
    captureIdentityUnavailable: false,
    uniqueCaptures: 0, converted: 0, defined: 0, eligible: 0, tested: 0, ready: 0, readiness: 0,
    freshness: { fresh: 0, due: 0, stale: 0, untested: 0, unavailable: 0 },
    answers: 0, correct: 0, incorrect: 0, unsure: 0, skip: 0, signalSum: 0, signalCount: 0,
    modeSources: [], firstPracticeId: null, testedSources: [], definedSources: [],
    xp: 0, weekXp: 0, bestWeekXp: 0, bestWeek: null,
    streaks: Object.fromEntries(["practice", "learning", "capture", "inbox-clearing"].map(k => [k, { last: null, run: 0, best: 0 }]))
  };
}
async function save(tx, store, record, add = false) {
  const value = validateProgressStore(store, record);
  await tx[add ? "add" : "put"](store, value);
  return value;
}
async function pages(tx, store, options, visit, maximum = PROGRESS_REBUILD_LIMIT) {
  let cursor = null, count = 0;
  do {
    const page = await tx.page(store, { ...options, limit: 250, cursor });
    for (const record of page.records) {
      if (++count > maximum) fail("PROGRESS_LIMIT", "Progress inventory exceeds its supported limit.");
      await visit(record);
    }
    cursor = page.nextCursor;
  } while (cursor);
}
async function removeGeneration(tx, id) {
  await pages(tx, "progressRows", { index: "generationKind", prefix: [id] }, row => tx.delete("progressRows", row.id));
}
export async function invalidateProgressInTransaction(tx) {
  for (const store of PROGRESS_DERIVED_STORES) await tx.clear(store);
}
async function learnerPolicy(tx, learner, timestamp, settings = null) {
  const profile = await tx.get("learnerProfiles", learner);
  if (!profile) fail("PROGRESS_LEARNER", "Progress requires an existing local learner.");
  validateRecord("learnerProfiles", profile);
  const old = await tx.get("progressPolicies", policyId(learner));
  if (old) {
    validateProgressStore("progressPolicies", old);
    if (old.learnerProfileId !== learner) fail("PROGRESS_IDENTITY", "Progress policy identity collision.");
    if (settings && !equivalent(old.settings, progressSettings(settings))) fail("PROGRESS_POLICY", "Change the saved policy explicitly before rebuilding.");
    return old;
  }
  return save(tx, "progressPolicies", {
    schemaVersion: "context-lexicon.progress-policy-record/1.0", id: policyId(learner), learnerProfileId: learner,
    materializationVersion: PROGRESS_MATERIALIZATION_VERSION, xpPolicyVersion: PROGRESS_AWARD_POLICY_VERSION,
    practiceScoringVersion: PRACTICE_SCORING_VERSION, revision: 0, settings: progressSettings(settings ?? {}),
    resetAt: null, resetOperationIds: [], updatedAt: timestamp
  }, true);
}
function sourceOptions(job) {
  const learner = job.learnerProfileId, lowerTime = job.policy.resetAt;
  return { index: "learnerTime", lower: lowerTime ? [learner, lowerTime.slice(0, 19)] : [learner, ""], upper: [learner, job.startedAt.slice(0, 19) + "\uffff", []] };
}
export async function recordAnalyticsResetForAll(tx, timestamp, operationId) {
  await pages(tx, "learnerProfiles", {}, async profile => {
    const policy = await learnerPolicy(tx, profile.id, timestamp);
    if (Date.parse(timestamp) < Date.parse(policy.updatedAt)) fail("PROGRESS_CLOCK", "Activity reset time precedes saved analytics policy.");
    await save(tx, "progressPolicies", { ...policy, resetAt: timestamp, revision: policy.revision + 1,
      resetOperationIds: [...policy.resetOperationIds, operationId], updatedAt: timestamp
    });
  }, 100);
}
function liveAt(time, job, { afterReset = true } = {}) {
  return Date.parse(time) <= Date.parse(job.startedAt) && (!afterReset || !job.policy.resetAt || Date.parse(time) > Date.parse(job.policy.resetAt));
}
async function row(tx, job, kind, key, data, sortKey = key) {
  const id = progressId("progress-row", [job.id, kind, key]);
  const old = await tx.get("progressRows", id);
  if (old && (old.generationId !== job.id || old.kind !== kind || old.key !== key || old.learnerProfileId !== job.learnerProfileId))
    fail("PROGRESS_IDENTITY", "Progress row identity collision.");
  return save(tx, "progressRows", { schemaVersion: "context-lexicon.progress-row/1.0", id, generationId: job.id, learnerProfileId: job.learnerProfileId, kind, key, sortKey, data });
}
async function oldRow(tx, job, kind, key) {
  const found = await tx.getByIndex("progressRows", "generationKey", [job.id, kind, key]);
  return found ? validateProgressStore("progressRows", found) : null;
}
async function qualityPrerequisite(tx, job, prerequisiteNodeId, dependentNodeId, source) {
  if (!prerequisiteNodeId || !dependentNodeId || prerequisiteNodeId === dependentNodeId) return;
  const key = canonicalJson([prerequisiteNodeId, dependentNodeId]);
  const previous = (await oldRow(tx, job, "quality-prerequisite", key))?.data;
  const sources = uniqueStrings([...(previous?.sources ?? []), source]);
  await row(tx, job, "quality-prerequisite", key, { prerequisiteNodeId, dependentNodeId, sources });
}
async function day(tx, job, serial, updates = {}) {
  const key = String(serial), previous = (await oldRow(tx, job, "day", key))?.data;
  const data = previous ?? { daySerial: serial, xp: 0, correct: 0, incorrect: 0, unsure: 0, skip: 0, practice: false, learning: false, capture: false, "inbox-clearing": false };
  for (const [k, value] of Object.entries(updates)) data[k] = typeof value === "boolean" ? data[k] || value : data[k] + value;
  return row(tx, job, "day", key, data, serial);
}
async function stageAward(tx, job, award) {
  validateProgressStore("xpLedger", award);
  const existing = await oldRow(tx, job, "award", award.rewardKey);
  if (existing && !equivalent(existing.data, award)) fail("PROGRESS_AWARD_CONFLICT", "An earned reward has conflicting immutable content.");
  if (!existing) await row(tx, job, "award", award.rewardKey, award);
}
function awardRecord(job, source, kind, rewardKey, points) {
  const occurredAt = kind === "practice-answer" ? source.answeredAt : source.occurredAt;
  return {
    schemaVersion: "context-lexicon.progress-xp-award/1.0", id: progressId("xp", [job.learnerProfileId, rewardKey]),
    learnerProfileId: job.learnerProfileId, sourceKind: kind, sourceId: source.id, nodeId: source.nodeId,
    occurredAt, points, policyVersion: PROGRESS_AWARD_POLICY_VERSION, rewardKey,
    reason: kind === "practice-answer" ? "correct-practice" : "accepted-definition",
    daySerial: localDaySerial(occurredAt, job.policy.settings), timezoneOffsetMinutes: job.policy.settings.timezoneOffsetMinutes,
    dayBoundaryHour: job.policy.settings.dayBoundaryHour
  };
}
async function capture(tx, job, raw) {
  const item = validateRecord("captureItems", raw);
  if (!liveAt(item.createdAt, job, { afterReset: false })) return;
  const batch = await tx.get("captureBatches", item.batchId);
  if (batch) validateRecord("captureBatches", batch);
  const sourceKind = batch?.source?.kind ?? "unknown";
  const normalized = item.normalizedCandidate.trim();
  await row(tx, job, "quality-capture", item.id, {
    captureItemId: item.id,
    candidateId: normalized ? progressId("quality-candidate", [item.language ?? "", normalized]) : null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    identityStatus: item.identityStatus,
    processingStatus: item.processingStatus
  }, Date.parse(item.createdAt));
  if (!normalized) {
    job.accumulator.captureIdentityUnavailable = true;
    await row(tx, job, "diagnostic-capture-missing", item.id, { createdAt: item.createdAt, sourceKind }, Date.parse(item.createdAt));
  } else {
    const key = eligibleCaptureKey(item);
    await row(tx, job, "diagnostic-capture", item.id, {
      candidateId: progressId("diagnostic-candidate", [key]),
      createdAt: item.createdAt,
      sourceKind,
      nodeId: item.nodeId ?? null,
      glossaryEntryId: item.glossaryEntryId ?? null,
      identityResolved: !unresolvedIdentityStates.has(item.identityStatus)
    }, Date.parse(item.createdAt));
  }

  if (item.identityStatus === "rejected" || item.processingStatus === "rejected") return;
  const key = eligibleCaptureKey(item);
  const entry = item.glossaryEntryId ? await tx.get("glossaryEntries", item.glossaryEntryId) : null;
  const definition = entry?.preferredDefinitionVersionId ? await tx.get("definitionVersions", entry.preferredDefinitionVersionId) : null;
  const converted = Boolean(entry?.status === "active" && definition?.status === "accepted" && definition.glossaryEntryId === entry.id && entry.nodeId === item.nodeId);
  const old = await oldRow(tx, job, "capture", key);
  await row(tx, job, "capture", key, { converted: converted || Boolean(old?.data.converted) });
}
async function entry(tx, job, raw) {
  const value = validateRecord("glossaryEntries", publicGlossary(raw));
  const node = await tx.get("nodes", value.nodeId);
  if (!node || node.status === "rejected") fail("PROGRESS_REFERENCE", "A dictionary entry requires its live canonical sense.");
  const definition = value.preferredDefinitionVersionId ? await tx.get("definitionVersions", value.preferredDefinitionVersionId) : null;
  if (definition && (definition.glossaryEntryId !== value.id || definition.nodeId !== value.nodeId)) fail("PROGRESS_REFERENCE", "Preferred definition identity differs from its entry.");
  const defined = value.status === "active" && definition?.status === "accepted";
  const questions = defined ? await tx.page("questionBank", { index: "definitionPage", prefix: [definition.id, "active"], limit: 1 }) : { records: [] };
  const eligible = Boolean(defined && questions.records.length);
  if (questions.records.length) {
    const q = validatePractice("practice-question", questions.records[0]);
    if (q.nodeId !== value.nodeId || q.sourceDefinitionVersionId !== definition.id)
      fail("PROGRESS_REFERENCE", "A Practice question has a substituted canonical sense or definition.");
  }
  const projection = await tx.getByIndex("practiceProjections", "learnerNode", [job.learnerProfileId, value.nodeId]);
  if (projection) validatePractice("practice-projection", projection);
  if (projection && Date.parse(projection.computedAt) > Date.parse(job.startedAt)) fail("PROGRESS_CLOCK", "The rebuild clock precedes saved familiarity evidence.");
  const prior = await tx.getByIndex("learningStates", "learnerNodeKey", [job.learnerProfileId, value.nodeId]);
  const learning = familiarityAt(projection, prior?.selfLevel ?? null, job.startedAt);
  const state = freshnessState(learning, Date.parse(job.startedAt), job.policy.settings.freshnessThreshold);
  const tested = eligible && ranks[learning?.evidenceStatus] >= ranks[job.policy.settings.testedEvidenceThreshold];
  const ready = eligible && state === "fresh" && learning.currentLevel >= job.policy.settings.readinessTargetLevel;
  const data = { nodeId: value.nodeId, glossaryEntryId: value.id, defined: Boolean(defined), eligible, tested: Boolean(tested), ready: Boolean(ready), readiness: ready ? learning.currentReadiness / 100 : 0, freshness: state };
  await row(tx, job, "entry", value.id, data);
  const acc = job.accumulator;
  if (defined) { acc.defined++; if (acc.definedSources.length < 10 && liveAt(definition.createdAt, job)) acc.definedSources.push(value.id); }
  if (eligible) { acc.eligible++; acc.freshness[state]++; acc.tested += tested ? 1 : 0; acc.ready += ready ? 1 : 0; acc.readiness += data.readiness; }
  if (tested && acc.testedSources.length < 10 && learning.lastPracticedAt && liveAt(learning.lastPracticedAt, job)) acc.testedSources.push(value.id);

  const domainIds = new Set(), domainLabels = [];
  await pages(tx, "edges", { index: "sourceRelationPage", prefix: [value.nodeId, "IN_DOMAIN"] }, async edge => {
    if (!isActiveEdge(edge) || domainIds.has(edge.targetNodeId)) return;
    const target = await tx.get("nodes", edge.targetNodeId);
    if (!target || target.status === "rejected") return;
    domainIds.add(target.id);
    domainLabels.push(target.canonicalLabel || target.id);
    if (!defined) return;
    const old = (await oldRow(tx, job, "domain", target.id))?.data ?? { nodeId: target.id, entries: 0, eligible: 0, tested: 0, ready: 0, readiness: 0 };
    await row(tx, job, "domain", target.id, { ...old, entries: old.entries + 1, eligible: old.eligible + Number(eligible), tested: old.tested + Number(tested), ready: old.ready + Number(ready), readiness: old.readiness + data.readiness });
  }, 25_000);

  if (eligible) {
    for (const prerequisiteNodeId of uniqueStrings(definition?.prerequisiteNodeIds))
      await qualityPrerequisite(tx, job, prerequisiteNodeId, value.nodeId, "definition");
  }

  if (value.status === "active") {
    await row(tx, job, "diagnostic-entry", value.id, {
      nodeId: value.nodeId,
      glossaryEntryId: value.id,
      defined: Boolean(defined),
      eligible,
      hasProjection: Boolean(projection),
      personalTags: uniqueStrings(value.personalTags),
      canonicalTags: uniqueStrings(node.tags),
      domains: uniqueStrings(domainLabels),
      evidenceStatus: projection?.evidenceStatus ?? "untested",
      currentLevel: projection?.currentLevel ?? (prior?.selfLevel ?? 0),
      currentReadiness: projection?.currentReadiness ?? 0,
      freshness: projection?.freshness ?? 0,
      historicalBest: projection?.historicalBest ?? null,
      selfLevel: prior?.selfLevel ?? null,
      selfLevelUpdatedAt: prior?.updatedAt ?? null,
      lastPracticedAt: projection?.lastPracticedAt ?? null,
      nextPracticeAt: projection?.nextPracticeAt ?? null
    });
  }
}
async function practiceAnswer(tx, job, raw) {
  const answer = validatePractice("practice-answer", raw);
  if (answer.learnerProfileId !== job.learnerProfileId || !liveAt(answer.answeredAt, job) || answer.repeatSuppressed) return;
  const session = await tx.get("practiceSessions", answer.sessionId), question = await tx.get("questionBank", answer.questionId);
  if (!session || !question || session.learnerProfileId !== answer.learnerProfileId || session.completedAnswerIds[answer.sessionIndex] !== answer.id ||
      question.nodeId !== answer.nodeId || question.version !== answer.questionVersion || question.sourceDefinitionVersionId !== answer.sourceDefinitionVersionId)
    fail("PROGRESS_REFERENCE", "Practice evidence has a missing or substituted immutable source.");
  const acc = job.accumulator;
  acc.answers++; acc[answer.outcome]++;
  const signal = chanceAdjustedSignal(answer);
  if (signal !== null) { acc.signalSum += signal; acc.signalCount++; }
  const serial = localDaySerial(answer.answeredAt, job.policy.settings);
  const meaningful = answer.outcome !== "skip";
  await day(tx, job, serial, { [answer.outcome]: 1, practice: meaningful, learning: meaningful });
  if (meaningful) {
    acc.firstPracticeId ??= answer.id;
    if (!acc.modeSources.some(row => row.mode === answer.mode)) acc.modeSources.push({ mode: answer.mode, sourceId: answer.id });
    const previous = (await oldRow(tx, job, "diagnostic-node-practice", answer.nodeId))?.data;
    if (!previous || Date.parse(answer.answeredAt) < Date.parse(previous.firstPracticeAt))
      await row(tx, job, "diagnostic-node-practice", answer.nodeId, { nodeId: answer.nodeId, firstPracticeAt: answer.answeredAt });
  }
  if (answer.outcome !== "correct") return;
  const key = "practice:" + answer.id;
  const earned = await tx.getByIndex("xpLedger", "learnerReward", [job.learnerProfileId, key]);
  const counterKey = canonicalJson([answer.nodeId, serial]);
  const counter = (await oldRow(tx, job, "counter", counterKey))?.data ?? { count: 0, points: 0 };
  const previousId = session.completedAnswerIds[answer.sessionIndex - 1];
  const previousTime = previousId ? (await tx.get("practiceAnswers", previousId))?.answeredAt : session.startedAt;
  const elapsed = Date.parse(answer.answeredAt) - Date.parse(previousTime);
  const multiplier = PROGRESS_POLICY.xp.repeatedNodeDayMultipliers[Math.min(counter.count, 2)];
  const difficulty = 0.75 + 0.5 * answer.difficulty, quality = 0.75 + 0.25 * answer.qualityConfidence;
  const points = earned?.points ?? (elapsed >= 1000 && multiplier ? Math.max(0, Math.min(Math.max(1, Math.round(10 * difficulty * quality * multiplier)), 20 - counter.points)) : 0);
  await row(tx, job, "counter", counterKey, { count: counter.count + 1, points: counter.points + points });
  if (points) await stageAward(tx, job, earned ?? awardRecord(job, answer, "practice-answer", key, points));
}
async function event(tx, job, raw) {
  const value = validateRecord("activityEvents", raw);
  if (!liveAt(value.occurredAt, job)) return;
  const profile = await tx.get("learnerProfiles", job.learnerProfileId);
  const attributed = value.learnerProfileId === job.learnerProfileId;
  if (!attributed && !(value.learnerProfileId === null && profile.isDefault && value.eventType === "capture_created")) return;
  const serial = localDaySerial(value.occurredAt, job.policy.settings);
  if (value.eventType === "capture_created") await day(tx, job, serial, { capture: true });
  if (value.eventType !== "definition_accepted" || !attributed) return;
  await day(tx, job, serial, { learning: true, "inbox-clearing": true });
  const definition = await tx.get("definitionVersions", value.entityId);
  if (!definition) return; // Historical attribution can outlive a deliberately cleared definition.
  if (value.entityType !== "definition-version" || definition.status !== "accepted" || definition.nodeId !== value.nodeId || definition.provenance.acceptedBy !== job.learnerProfileId)
    fail("PROGRESS_REFERENCE", "Definition reward attribution differs from its accepted immutable version.");
  const key = "definition:" + definition.id;
  const earned = await tx.getByIndex("xpLedger", "learnerReward", [job.learnerProfileId, key]);
  const staged = await oldRow(tx, job, "award", key);
  if (!staged) await stageAward(tx, job, earned ?? awardRecord(job, value, "definition-accepted", key, 5));
}
async function sumAward(tx, job, record) {
  const award = record.data, acc = job.accumulator;
  acc.xp += award.points;
  if (weekSerial(award.daySerial) === weekSerial(localDaySerial(job.startedAt, job.policy.settings))) acc.weekXp += award.points;
  await day(tx, job, award.daySerial, { xp: award.points });
  const serial = weekSerial(award.daySerial), key = String(serial);
  const old = (await oldRow(tx, job, "week", key))?.data ?? { weekSerial: serial, xp: 0 };
  await row(tx, job, "week", key, { ...old, xp: old.xp + award.points }, serial);
}
function summary(job) {
  const acc = job.accumulator, nowDay = localDaySerial(job.startedAt, job.policy.settings);
  return {
    schemaVersion: "context-lexicon.progress-summary/1.0", projectionVersion: PROGRESS_PROJECTION_VERSION,
    materializationVersion: PROGRESS_MATERIALIZATION_VERSION, freshnessVersion: PROGRESS_FRESHNESS_VERSION,
    generatedAt: job.startedAt, learnerProfileId: job.learnerProfileId, settings: job.policy.settings,
    captureToKnowledge: acc.captureIdentityUnavailable
      ? { numerator: 0, denominator: 0, ratio: null, availability: "source-identities-unavailable" }
      : { numerator: acc.converted, denominator: acc.uniqueCaptures, ratio: ratio(acc.converted, acc.uniqueCaptures), availability: "complete" },
    evidenceCoverage: { numerator: acc.tested, denominator: acc.eligible, ratio: ratio(acc.tested, acc.eligible) },
    readinessCoverage: { numerator: acc.ready, denominator: acc.eligible, ratio: ratio(acc.ready, acc.eligible), weightedRatio: ratio(acc.readiness, acc.eligible) },
    freshness: acc.freshness,
    practice: { answers: acc.answers, correct: acc.correct, incorrect: acc.incorrect, unsure: acc.unsure, skip: acc.skip, rawAccuracy: ratio(acc.correct, acc.correct + acc.incorrect), chanceAdjustedAccuracy: ratio(acc.signalSum, acc.signalCount), modeCount: acc.modeSources.length },
    xp: { total: acc.xp, currentWeek: acc.weekXp },
    streaks: Object.entries(acc.streaks).map(([kind, s]) => ({ kind, currentDays: s.last === nowDay || s.last === nowDay - 1 ? s.run : 0, bestDays: s.best, lastDaySerial: s.last })),
    achievementCount: 0, warnings: acc.captureIdentityUnavailable ? ["PROGRESS_CAPTURE_IDENTITIES_UNAVAILABLE"] : []
  };
}
function grants(job) {
  const acc = job.accumulator, result = [];
  const add = (ruleId, sources) => result.push({
    schemaVersion: "context-lexicon.achievement-grant/1.0", id: progressId("achievement", [job.learnerProfileId, ACHIEVEMENT_RULE_VERSION, ruleId]),
    learnerProfileId: job.learnerProfileId, ruleId, ruleVersion: ACHIEVEMENT_RULE_VERSION, grantedAt: job.startedAt, sourceIds: [...new Set(sources)].sort()
  });
  if (acc.firstPracticeId) add("first-practice-evidence", [acc.firstPracticeId]);
  if (acc.testedSources.length >= 10) add("tested-coverage-10", acc.testedSources);
  if (acc.modeSources.length >= 5) add("mode-diversity-5", acc.modeSources.slice(0, 5).map(row => row.sourceId));
  if (acc.definedSources.length >= 10) add("accepted-definition-10", acc.definedSources);
  return result;
}
function records(job) {
  const acc = job.accumulator, settings = job.policy.settings;
  const start = acc.bestWeek === null ? null : new Date((acc.bestWeek * 7 - 3) * 86400000 - settings.timezoneOffsetMinutes * 60000 + settings.dayBoundaryHour * 3600000).toISOString();
  return [
    { metric: "weekly-xp", value: acc.bestWeekXp, periodStart: start, periodEnd: start === null ? null : new Date(Date.parse(start) + 7 * 86400000).toISOString() },
    { metric: "longest-practice-streak", value: acc.streaks.practice.best, periodStart: null, periodEnd: null },
    { metric: "mode-diversity", value: acc.modeSources.length, periodStart: null, periodEnd: null }
  ].map(record => ({ ...record, schemaVersion: "context-lexicon.personal-record/1.0", id: progressId("personal-record", [job.learnerProfileId, record.metric]), learnerProfileId: job.learnerProfileId, recordedAt: job.startedAt }));
}

export class ProgressRepository {
  constructor(database, { clock = nowIso, inject = () => {} } = {}) { this.database = database; this.clock = clock; this.inject = inject; }
  transaction(callback, mode = "readwrite") { return this.database.runTransaction(ALL_TRANSACTIONAL_STORES, callback, { mode }); }
  async startRebuild({ id = createId("progress-rebuild"), learnerProfileId = "learner:default", settings = null } = {}) {
    inspectJson({ id, learnerProfileId, settings });
    const timestamp = this.clock();
    await this.transaction(tx => learnerPolicy(tx, learnerProfileId, timestamp, settings));
    return this.transaction(async tx => {
      const policy = await learnerPolicy(tx, learnerProfileId, timestamp, settings);
      const previous = await tx.get("progressJobs", id);
      if (previous) {
        validateProgressStore("progressJobs", previous);
        if (previous.learnerProfileId !== learnerProfileId || !equivalent(previous.policy, policy)) fail("PROGRESS_REPLAY_CONFLICT", "The rebuild identity was already used for a different learner or policy.");
        return previous;
      }
      if (Date.parse(timestamp) < Date.parse(policy.updatedAt)) fail("PROGRESS_CLOCK", "The rebuild clock precedes the saved policy.");
      let open = 0;
      for (const status of ["building", "ready"]) open += (await tx.page("progressJobs", { index: "learnerStatus", prefix: [learnerProfileId, status], limit: 4 })).records.length;
      if (open >= 4) fail("PROGRESS_LIMIT", "Resume or cancel a pending rebuild before starting another.");
      const head = await tx.get("progressHeads", headId(learnerProfileId));
      return save(tx, "progressJobs", { schemaVersion: "context-lexicon.progress-rebuild/1.0", id, learnerProfileId, startedAt: timestamp, policy,
        materializationVersion: PROGRESS_MATERIALIZATION_VERSION, projectionVersion: PROGRESS_PROJECTION_VERSION,
        sourceRevision: await sourceRevision(tx), baseGenerationId: head?.generationId ?? null,
        status: "building", stage: "captures", cursor: null, processed: 0, accumulator: accumulator(), summary: null
      }, true);
    });
  }
  async getRebuild(id) {
    const value = await this.database.get("progressJobs", id);
    return value ? validateProgressStore("progressJobs", value) : null;
  }
  async getPendingRebuild(learnerProfileId = "learner:default") {
    return this.transaction(async tx => {
      const rows = [];
      for (const status of ["ready", "building"]) {
        const page = await tx.page("progressJobs", { index: "learnerStatus", prefix: [learnerProfileId, status], limit: 4 });
        for (const raw of page.records) rows.push(validateProgressStore("progressJobs", raw));
      }
      rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
      return rows[0] ?? null;
    }, "readonly");
  }
  async advanceRebuild(id, { limit = 250, expectedProcessed = null } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 250) fail("PROGRESS_PAGE", "Progress rebuild pages contain from 1 to 250 records.");
    return this.transaction(async tx => {
      const value = await tx.get("progressJobs", id);
      if (!value) fail("PROGRESS_JOB", "The saved Progress rebuild is missing.");
      const job = validateProgressStore("progressJobs", value);
      if (expectedProcessed !== null && expectedProcessed !== job.processed) fail("PROGRESS_STALE_STEP", "Reload the saved rebuild checkpoint before advancing.");
      if (job.status !== "building") return job;
      const policy = await tx.get("progressPolicies", job.policy.id);
      if (await sourceRevision(tx) !== job.sourceRevision || !equivalent(policy, job.policy)) return save(tx, "progressJobs", { ...job, status: "stale" });
      const stage = job.stage;
      let store, options = {};
      if (stage === "captures") store = "captureItems";
      else if (stage === "entries") store = "glossaryEntries";
      else if (stage === "quality-edges") store = "edges";
      else if (stage === "quality-jobs") store = "definitionJobs";
      else if (stage === "quality-proposals") store = "definitionProposals";
      else if (stage === "quality-questions") store = "questionBank";
      else if (stage === "answer-index") store = "practiceAnswers";
      else if (stage === "event-index") store = "activityEvents";
      else if (stage === "ledger") { store = "xpLedger"; options = sourceOptions(job); }
      else { store = "progressRows"; options = { index: ["answers", "events"].includes(stage) ? "generationSource" : "generationKind", prefix: [job.id, { answers: "answer-source", events: "event-source", awards: "award", "capture-summary": "capture", days: "day", weeks: "week" }[stage]] }; }
      const page = await tx.page(store, { ...options, limit, cursor: job.cursor });
      job.processed += page.visited;
      if (job.processed > PROGRESS_REBUILD_LIMIT) fail("PROGRESS_LIMIT", "The rebuild exceeds three million scanned source and projection records.");
      for (const raw of page.records) {
        if (stage === "captures") await capture(tx, job, raw);
        else if (stage === "entries") await entry(tx, job, raw);
        else if (stage === "quality-edges") {
          // Primary-key paging preserves every duplicate-target edge.
          if (raw.relationType === "PREREQUISITE_FOR" && isActiveEdge(raw))
            await qualityPrerequisite(tx, job, raw.sourceNodeId, raw.targetNodeId, "graph");
          if (raw.relationType === "IN_DOMAIN" && isActiveEdge(raw)) {
            const source = await tx.get("nodes", raw.sourceNodeId);
            const target = await tx.get("nodes", raw.targetNodeId);
            if (source && source.status !== "rejected" && target && target.kind === "domain" && target.status !== "rejected") {
              const key = progressId("time-membership", [raw.sourceNodeId, raw.targetNodeId]);
              await row(tx, job, "time-domain", key, { sourceNodeId: raw.sourceNodeId, domainNodeId: raw.targetNodeId });
            }
          }
        }
        else if (stage === "quality-jobs") {
          const source = validateRecord("definitionJobs", raw);
          if (liveAt(source.exportedAt, job, { afterReset: false })) {
            const captureItemIds = uniqueStrings((source.job?.items ?? []).map(item => item.captureItemId));
            await row(tx, job, "quality-job", source.id, { exportedAt: source.exportedAt, captureItemIds }, Date.parse(source.exportedAt));
          }
        } else if (stage === "quality-proposals") {
          const source = validateRecord("definitionProposals", raw);
          if (liveAt(source.importedAt, job, { afterReset: false })) {
            let acceptedAt = null;
            if (source.acceptedVersionId) {
              const version = await tx.get("definitionVersions", source.acceptedVersionId);
              if (version) {
                validateRecord("definitionVersions", version);
                acceptedAt = version.createdAt;
              }
            }
            await row(tx, job, "quality-proposal", source.id, {
              captureItemId: source.captureItemId,
              importedAt: source.importedAt,
              reviewedAt: source.reviewedAt,
              reviewStatus: source.reviewStatus,
              acceptedAt
            }, Date.parse(source.importedAt));
          }
        } else if (stage === "quality-questions") {
          const source = validatePractice("practice-question", raw);
          const acceptedAt = source.provenance?.acceptedAt ?? source.provenance?.generatedAt ?? null;
          if (!acceptedAt || Date.parse(acceptedAt) <= Date.parse(job.startedAt)) {
            await row(tx, job, "quality-question", source.id, {
              questionId: source.id,
              nodeId: source.nodeId,
              mode: source.mode,
              status: source.status,
              qualityConfidence: source.qualityConfidence,
              reviewRequired: Boolean(source.reviewRequired),
              acceptedAt,
              retiredAt: source.retiredAt ?? null
            });
          }
        } else if (stage === "answer-index") {
          const source = validatePractice("practice-answer", raw);
          if (source.learnerProfileId === job.learnerProfileId && liveAt(source.answeredAt, job, { afterReset: false }))
            await row(tx, job, "answer-source", source.id, {
              sourceId: source.id,
              answeredAt: source.answeredAt,
              nodeId: source.nodeId,
              questionId: source.questionId,
              sessionId: source.sessionId,
              mode: source.mode,
              outcome: source.outcome,
              signal: chanceAdjustedSignal(source),
              repeatSuppressed: Boolean(source.repeatSuppressed),
              difficulty: source.difficulty,
              qualityConfidence: source.qualityConfidence,
              interaction: source.interaction,
              optionCount: source.optionIds.length,
              confidence: source.confidence,
              scoringVersion: source.scoringVersion
            }, Date.parse(source.answeredAt));
        } else if (stage === "event-index") {
          const source = validateRecord("activityEvents", raw);
          const insideClock = liveAt(source.occurredAt, job, { afterReset: false });
          if (insideClock && source.eventType === "self_level_selected" && source.learnerProfileId === job.learnerProfileId && source.nodeId) {
            await row(tx, job, "comparison-self", source.id, {
              nodeId: source.nodeId,
              occurredAt: source.occurredAt,
              selfLevel: source.payload?.selfLevel ?? null
            }, Date.parse(source.occurredAt));
          }
          if (insideClock && source.eventType === "definition_accepted" && source.learnerProfileId === job.learnerProfileId)
            await row(tx, job, "comparison-definition", source.id, { occurredAt: source.occurredAt }, Date.parse(source.occurredAt));
          if (insideClock && ["definition_accepted", "capture_created"].includes(source.eventType) &&
              (source.learnerProfileId === job.learnerProfileId ||
                (source.learnerProfileId === null && job.learnerProfileId === "learner:default")))
            await row(tx, job, "time-event", source.id,
              { occurredAt: source.occurredAt, nodeId: source.nodeId ?? null, eventType: source.eventType },
              Date.parse(source.occurredAt));
          if (liveAt(source.occurredAt, job) && ["definition_accepted", "capture_created"].includes(source.eventType) &&
              (source.learnerProfileId === job.learnerProfileId || source.learnerProfileId === null && source.eventType === "capture_created" &&
                (await tx.get("learnerProfiles", job.learnerProfileId)).isDefault))
            await row(tx, job, "event-source", source.id, { sourceId: source.id }, Date.parse(source.occurredAt));
        } else if (stage === "answers" || stage === "events") {
          const sourceId = validateProgressStore("progressRows", raw).data.sourceId;
          const source = await tx.get(stage === "answers" ? "practiceAnswers" : "activityEvents", sourceId);
          if (!source) fail("PROGRESS_REFERENCE", "A staged source identity is missing.");
          if (stage === "answers") await practiceAnswer(tx, job, source); else await event(tx, job, source);
        } else if (stage === "ledger") {
          const award = validateProgressStore("xpLedger", raw);
          if (liveAt(award.occurredAt, job)) await stageAward(tx, job, award);
        }
        else {
          const item = validateProgressStore("progressRows", raw);
          if (stage === "awards") await sumAward(tx, job, item);
          if (stage === "capture-summary") { job.accumulator.uniqueCaptures++; job.accumulator.converted += Number(item.data.converted); }
          if (stage === "days") for (const [kind, state] of Object.entries(job.accumulator.streaks)) {
            if (!item.data[kind]) continue;
            state.run = state.last !== null && item.data.daySerial === state.last + 1 ? state.run + 1 : 1;
            state.last = item.data.daySerial; state.best = Math.max(state.best, state.run);
          }
          if (stage === "weeks" && (item.data.xp > job.accumulator.bestWeekXp || job.accumulator.bestWeek === null)) {
            job.accumulator.bestWeekXp = item.data.xp; job.accumulator.bestWeek = item.data.weekSerial;
          }
        }
        this.inject("rebuild-record", stage);
      }
      job.cursor = page.nextCursor;
      if (!job.cursor) {
        job.stage = stages[stages.indexOf(stage) + 1];
        if (job.stage === "ready") {
          await row(tx, job, "diagnostic-meta", "complete", { diagnosticsVersion: PROGRESS_DIAGNOSTICS_VERSION, captureIdentitiesUnavailable: job.accumulator.captureIdentityUnavailable });
          await row(tx, job, "comparison-meta", "complete", { comparisonVersion: PROGRESS_COMPARISON_VERSION });
          await row(tx, job, "quality-meta", "complete", { qualityVersion: PROGRESS_QUALITY_VERSION });
          await row(tx, job, "time-meta", "complete", { timeVersion: PROGRESS_TIME_VERSION });
          job.status = "ready"; job.summary = summary(job);
        }
      }
      this.inject("rebuild-checkpoint", stage);
      return save(tx, "progressJobs", job);
    });
  }
  async promoteRebuild(id) {
    return this.transaction(async tx => {
      const raw = await tx.get("progressJobs", id);
      if (!raw) fail("PROGRESS_JOB", "The saved Progress rebuild is missing.");
      const job = validateProgressStore("progressJobs", raw), key = headId(job.learnerProfileId);
      const head = await tx.get("progressHeads", key);
      if (job.status === "promoted" && head?.generationId === id) return head;
      if (job.status !== "ready" || !job.summary) fail("PROGRESS_INCOMPLETE", "Only a completely rebuilt generation can become active.");
      if (await sourceRevision(tx) !== job.sourceRevision || !equivalent(await tx.get("progressPolicies", job.policy.id), job.policy) || (head?.generationId ?? null) !== job.baseGenerationId)
        fail("PROGRESS_STALE", "Source evidence, policy or the active generation changed. Start a fresh rebuild.");
      await pages(tx, "progressRows", { index: "generationKind", prefix: [id, "award"] }, async raw => {
        const award = validateProgressStore("progressRows", raw).data;
        const old = await tx.getByIndex("xpLedger", "learnerReward", [job.learnerProfileId, award.rewardKey]);
        if (old && !equivalent(old, award)) fail("PROGRESS_AWARD_CONFLICT", "A historical reward differs from the staged award.");
        if (!old) {
          const collision = await tx.get("xpLedger", award.id);
          if (collision) fail("PROGRESS_IDENTITY", "XP identity collision.");
          await save(tx, "xpLedger", award, true);
        }
        this.inject("promote-award");
      });
      for (const candidate of grants(job)) {
        const old = await tx.getByIndex("achievementGrants", "learnerRule", [job.learnerProfileId, candidate.ruleVersion, candidate.ruleId]);
        if (!old) await save(tx, "achievementGrants", candidate, true);
        this.inject("promote-grant");
      }
      for (const candidate of records(job)) {
        const old = await tx.getByIndex("personalRecords", "learnerMetric", [job.learnerProfileId, candidate.metric]);
        if (!old || candidate.value > old.value) await save(tx, "personalRecords", candidate, !old);
        this.inject("promote-record");
      }
      let achievementCount = 0;
      await pages(tx, "achievementGrants", { index: "learnerPage", prefix: [job.learnerProfileId] }, () => { achievementCount++; }, 1000);
      // A promotion always advances the revision, including a replay-only rebuild.
      await save(tx, "progressPolicies", job.policy);
      const revision = await tx.flushProgressRevision();
      const result = await save(tx, "progressHeads", { schemaVersion: "context-lexicon.progress-head/1.0", id: key,
        learnerProfileId: job.learnerProfileId, generationId: id, sourceRevision: revision, policyRevision: job.policy.revision,
        summary: { ...job.summary, achievementCount }
      });
      await save(tx, "progressJobs", { ...job, status: "promoted" });
      if (head && head.generationId !== id) { await removeGeneration(tx, head.generationId); await tx.delete("progressJobs", head.generationId); }
      this.inject("promote-head");
      return result;
    });
  }
  async cancelRebuild(id) {
    return this.transaction(async tx => {
      const raw = await tx.get("progressJobs", id);
      if (!raw) fail("PROGRESS_JOB", "The saved Progress rebuild is missing.");
      const job = validateProgressStore("progressJobs", raw);
      if (job.status === "promoted") fail("PROGRESS_ACTIVE_GENERATION", "The active generation cannot be cancelled.");
      if (job.status === "cancelled") return job;
      await removeGeneration(tx, id);
      return save(tx, "progressJobs", { ...job, status: "cancelled", summary: null });
    });
  }
  async active(tx, learner) {
    const raw = await tx.get("progressHeads", headId(learner));
    if (!raw) return { status: "missing", head: null };
    const head = validateProgressStore("progressHeads", raw);
    if (head.learnerProfileId !== learner) fail("PROGRESS_IDENTITY", "Progress head identity collision.");
    const policy = await tx.get("progressPolicies", policyId(learner));
    return { status: await sourceRevision(tx) === head.sourceRevision && policy?.revision === head.policyRevision ? "ready" : "stale", head };
  }
  async getSummary(learner = "learner:default") {
    return this.transaction(async tx => { const { status, head } = await this.active(tx, learner); return { status, summary: status === "ready" ? head.summary : null }; }, "readonly");
  }
  async getDiagnostics(rawRequest) {
    const request = validateProgressDiagnosticRequest(rawRequest);
    return this.transaction(async tx => {
      const { status, head } = await this.active(tx, request.learnerProfileId);
      if (status !== "ready") return { status, diagnostics: null };
      if (Date.parse(request.endAt) > Date.parse(head.summary.generatedAt))
        fail("PROGRESS_DIAGNOSTIC_RANGE", "Diagnostic analysis cannot extend beyond the active generation timestamp.");
      const markerRaw = await tx.getByIndex("progressRows", "generationKey", [head.generationId, "diagnostic-meta", "complete"]);
      if (!markerRaw) return { status: "diagnostics-unavailable", diagnostics: null };
      const marker = validateProgressStore("progressRows", markerRaw);
      if (marker.data.diagnosticsVersion !== PROGRESS_DIAGNOSTICS_VERSION)
        fail("PROGRESS_DIAGNOSTIC_VERSION", "The active generation uses an unsupported diagnostic materialization.");

      const materialized = {
        entries: [],
        captures: [],
        missingCaptures: [],
        answers: [],
        firstPractice: [],
        captureIdentitiesUnavailable: marker.data.captureIdentitiesUnavailable
      };
      await pages(tx, "progressRows", { index: "generationKind", prefix: [head.generationId, "diagnostic-entry"] },
        raw => materialized.entries.push(validateProgressStore("progressRows", raw)), 25_000);
      await pages(tx, "progressRows", {
        index: "generationSource",
        lower: [head.generationId, "diagnostic-capture", Date.parse(request.startAt)],
        upper: [head.generationId, "diagnostic-capture", Date.parse(request.endAt)]
      }, raw => materialized.captures.push(validateProgressStore("progressRows", raw)), 100_000);
      await pages(tx, "progressRows", {
        index: "generationSource",
        lower: [head.generationId, "diagnostic-capture-missing", Date.parse(request.startAt)],
        upper: [head.generationId, "diagnostic-capture-missing", Date.parse(request.endAt)]
      }, raw => materialized.missingCaptures.push(validateProgressStore("progressRows", raw)), 100_000);
      await pages(tx, "progressRows", {
        index: "generationSource",
        lower: [head.generationId, "answer-source", Date.parse(request.startAt)],
        upper: [head.generationId, "answer-source", Date.parse(request.endAt)]
      }, raw => materialized.answers.push(validateProgressStore("progressRows", raw)), 100_000);
      await pages(tx, "progressRows", { index: "generationKind", prefix: [head.generationId, "diagnostic-node-practice"] },
        raw => materialized.firstPractice.push(validateProgressStore("progressRows", raw)), 100_000);

      return { status: "ready", diagnostics: deriveMaterializedProgressDiagnostics(materialized, request) };
    }, "readonly");
  }
  async getComparison(rawRequest) {
    const request = validateProgressComparisonRequest(rawRequest);
    return this.transaction(async tx => {
      const { status, head } = await this.active(tx, request.learnerProfileId);
      if (status !== "ready") return { status, comparison: null };
      if (Date.parse(request.currentEndAt) > Date.parse(head.summary.generatedAt))
        fail("PROGRESS_COMPARISON_RANGE", "Comparison analysis cannot extend beyond the active generation timestamp.");
      const markerRaw = await tx.getByIndex("progressRows", "generationKey", [head.generationId, "comparison-meta", "complete"]);
      if (!markerRaw) return { status: "comparison-unavailable", comparison: null };
      const marker = validateProgressStore("progressRows", markerRaw);
      if (marker.data.comparisonVersion !== PROGRESS_COMPARISON_VERSION)
        fail("PROGRESS_COMPARISON_VERSION", "The active generation uses an unsupported comparison materialization.");

      const materialized = {
        entries: [],
        answers: [],
        selfEvents: [],
        definitions: [],
        captures: [],
        missingCaptures: [],
        xp: []
      };
      await pages(tx, "progressRows", { index: "generationKind", prefix: [head.generationId, "diagnostic-entry"] },
        raw => materialized.entries.push(validateProgressStore("progressRows", raw)), 25_000);
      await pages(tx, "progressRows", {
        index: "generationSource",
        lower: [head.generationId, "answer-source", -1e15],
        upper: [head.generationId, "answer-source", Date.parse(request.currentEndAt)]
      }, raw => materialized.answers.push(validateProgressStore("progressRows", raw)), 100_000);
      await pages(tx, "progressRows", {
        index: "generationSource",
        lower: [head.generationId, "comparison-self", -1e15],
        upper: [head.generationId, "comparison-self", Date.parse(request.currentEndAt)]
      }, raw => materialized.selfEvents.push(validateProgressStore("progressRows", raw)), 100_000);
      await pages(tx, "progressRows", {
        index: "generationSource",
        lower: [head.generationId, "comparison-definition", Date.parse(request.previousStartAt)],
        upper: [head.generationId, "comparison-definition", Date.parse(request.currentEndAt)]
      }, raw => materialized.definitions.push(validateProgressStore("progressRows", raw)), 100_000);
      for (const kind of ["diagnostic-capture", "diagnostic-capture-missing"]) {
        await pages(tx, "progressRows", {
          index: "generationSource",
          lower: [head.generationId, kind, Date.parse(request.previousStartAt)],
          upper: [head.generationId, kind, Date.parse(request.currentEndAt)]
        }, raw => (kind === "diagnostic-capture" ? materialized.captures : materialized.missingCaptures)
          .push(validateProgressStore("progressRows", raw)), 100_000);
      }
      await pages(tx, "xpLedger", {
        index: "learnerTime",
        lower: [request.learnerProfileId, request.previousStartAt],
        upper: [request.learnerProfileId, request.currentEndAt]
      }, raw => materialized.xp.push(validateProgressStore("xpLedger", raw)), 250_000);

      return { status: "ready", comparison: deriveMaterializedProgressComparison(materialized, request) };
    }, "readonly");
  }

  async getTimePreview(rawRequest) {
    const request = validateProgressTimeRequest(rawRequest);
    return this.transaction(async tx => {
      const { status, head } = await this.active(tx, request.learnerProfileId);
      if (status !== "ready") return { status, time: null };
      const end = Date.parse(request.generatedAt);
      if (end > Date.parse(head.summary.generatedAt))
        fail("PROGRESS_TIME_RANGE", "Time preview cannot extend beyond the active generation timestamp.");
      const markerRaw = await tx.getByIndex("progressRows", "generationKey", [head.generationId, "time-meta", "complete"]);
      if (!markerRaw) return { status: "time-unavailable", time: null };
      const marker = validateProgressStore("progressRows", markerRaw);
      if (marker.data.timeVersion !== PROGRESS_TIME_VERSION)
        fail("PROGRESS_TIME_VERSION", "The active generation uses an unsupported time-preview materialization.");

      const materialized = { answers: [], events: [], domains: [] };
      // The exclusive composite upper key is one millisecond past the inclusive
      // frozen preview instant. All scans use the existing indexed 250-row cursor.
      const inclusiveUpper = end + 1;
      await pages(tx, "progressRows", { index: "generationSource",
        lower: [head.generationId, "answer-source", -1e15],
        upper: [head.generationId, "answer-source", inclusiveUpper]
      }, raw => materialized.answers.push(validateProgressStore("progressRows", raw)), 100_000);
      await pages(tx, "progressRows", { index: "generationSource",
        lower: [head.generationId, "time-event", -1e15],
        upper: [head.generationId, "time-event", inclusiveUpper]
      }, raw => materialized.events.push(validateProgressStore("progressRows", raw)), 100_000);
      await pages(tx, "progressRows", { index: "generationKind", prefix: [head.generationId, "time-domain"] },
        raw => materialized.domains.push(validateProgressStore("progressRows", raw)), 250_000);

      return { status: "ready", time: deriveMaterializedProgressTime(materialized, request) };
    }, "readonly");
  }

  async getQuality(rawRequest) {
    const request = validateProgressQualityRequest(rawRequest);
    return this.transaction(async tx => {
      const { status, head } = await this.active(tx, request.learnerProfileId);
      if (status !== "ready") return { status, quality: null };
      if (Date.parse(request.endAt) > Date.parse(head.summary.generatedAt))
        fail("PROGRESS_QUALITY_RANGE", "Quality analysis cannot extend beyond the active generation timestamp.");
      const markerRaw = await tx.getByIndex("progressRows", "generationKey", [head.generationId, "quality-meta", "complete"]);
      if (!markerRaw) return { status: "quality-unavailable", quality: null };
      const marker = validateProgressStore("progressRows", markerRaw);
      if (marker.data.qualityVersion !== PROGRESS_QUALITY_VERSION)
        fail("PROGRESS_QUALITY_VERSION", "The active generation uses an unsupported quality materialization.");

      const materialized = { captures: [], jobs: [], proposals: [], questions: [], answers: [], entries: [], selfEvents: [], prerequisites: [] };
      await pages(tx, "progressRows", { index: "generationSource",
        lower: [head.generationId, "quality-capture", Date.parse(request.startAt)],
        upper: [head.generationId, "quality-capture", Date.parse(request.endAt)]
      }, raw => materialized.captures.push(validateProgressStore("progressRows", raw)), 100000);
      for (const [kind, target, maximum] of [["quality-job","jobs",10000],["quality-proposal","proposals",100000]]) {
        await pages(tx, "progressRows", { index: "generationKind", prefix: [head.generationId, kind] },
          raw => materialized[target].push(validateProgressStore("progressRows", raw)), maximum);
      }
      await pages(tx, "progressRows", { index: "generationKind", prefix: [head.generationId, "quality-question"] },
        raw => materialized.questions.push(validateProgressStore("progressRows", raw)), 50000);
      await pages(tx, "progressRows", { index: "generationSource",
        lower: [head.generationId, "answer-source", -1e15],
        upper: [head.generationId, "answer-source", Date.parse(request.endAt)]
      }, raw => materialized.answers.push(validateProgressStore("progressRows", raw)), 100000);
      await pages(tx, "progressRows", { index: "generationKind", prefix: [head.generationId, "diagnostic-entry"] },
        raw => materialized.entries.push(validateProgressStore("progressRows", raw)), 25000);
      await pages(tx, "progressRows", { index: "generationSource",
        lower: [head.generationId, "comparison-self", -1e15],
        upper: [head.generationId, "comparison-self", Date.parse(request.endAt)]
      }, raw => materialized.selfEvents.push(validateProgressStore("progressRows", raw)), 100000);
      await pages(tx, "progressRows", { index: "generationKind", prefix: [head.generationId, "quality-prerequisite"] },
        raw => materialized.prerequisites.push(validateProgressStore("progressRows", raw)), 250000);

      return { status: "ready", quality: deriveMaterializedProgressQuality(materialized, request) };
    }, "readonly");
  }

  async getProjectionPage(kind, { learnerProfileId = "learner:default", cursor = null, limit = 50, direction = "next" } = {}) {
    if (!["entry", "domain", "day", "week"].includes(kind)) fail("PROGRESS_QUERY", "Choose a materialized Progress view.");
    if (!["next", "prev"].includes(direction)) fail("PROGRESS_QUERY", "Choose a supported Progress page direction.");
    return this.transaction(async tx => {
      const { status, head } = await this.active(tx, learnerProfileId);
      if (status !== "ready") return { status, records: [], nextCursor: null, visited: 0 };
      const page = await tx.page("progressRows", { index: "generationKind", prefix: [head.generationId, kind], cursor, limit, direction });
      return { status, ...page, records: page.records.map(raw => validateProgressStore("progressRows", raw)) };
    }, "readonly");
  }
  getXpPage(learner, { cursor = null, limit = 50, direction = "next" } = {}) { return this.database.page("xpLedger", { index: "learnerTime", prefix: [learner], cursor, limit, direction }); }
  getGrantPage(learner, { cursor = null, limit = 50, direction = "next" } = {}) { return this.database.page("achievementGrants", { index: "learnerPage", prefix: [learner], cursor, limit, direction }); }
  getPersonalRecordPage(learner, { cursor = null, limit = 50, direction = "next" } = {}) { return this.database.page("personalRecords", { index: "learnerPage", prefix: [learner], cursor, limit, direction }); }
  async exportRedactedProgress(learner = "learner:default") {
    const result = await this.getSummary(learner);
    if (result.status !== "ready") fail("PROGRESS_UNAVAILABLE", "Rebuild a complete current Progress projection before exporting aggregates.");
    return redactedProgressExport(result.summary);
  }
  async getSettings(learner = "learner:default") {
    const raw = await this.database.get("progressPolicies", policyId(learner));
    if (!raw) return progressSettings({});
    const policy = validateProgressStore("progressPolicies", raw);
    if (policy.learnerProfileId !== learner) fail("PROGRESS_IDENTITY", "Progress policy identity collision.");
    return structuredClone(policy.settings);
  }
  async changeSettings(learner, rawSettings) {
    const settings = progressSettings(rawSettings), timestamp = this.clock();
    return this.transaction(async tx => {
      const old = await learnerPolicy(tx, learner, timestamp);
      if (equivalent(old.settings, settings)) return old;
      if (Date.parse(timestamp) < Date.parse(old.updatedAt)) fail("PROGRESS_CLOCK", "Policy time must not move backwards.");
      if ((old.settings.timezoneOffsetMinutes !== settings.timezoneOffsetMinutes || old.settings.dayBoundaryHour !== settings.dayBoundaryHour) &&
          (await tx.page("xpLedger", { index: "learnerTime", prefix: [learner], limit: 1 })).records.length)
        fail("PROGRESS_CLOCK_HISTORY", "Clear personal analytics explicitly before changing the earned-history day boundary.");
      return save(tx, "progressPolicies", { ...old, settings, revision: old.revision + 1, updatedAt: timestamp });
    });
  }
  async planAnalyticsReset(learner = "learner:default", { operationId = createId("analytics-reset") } = {}) {
    inspectJson({ learner, operationId });
    const resetAt = this.clock(), resetTime = Date.parse(resetAt);
    if (!Number.isFinite(resetTime)) fail("PROGRESS_CLOCK", "Analytics reset requires a valid closed clock.");
    const plan = await this.transaction(async tx => {
      const policy = await tx.get("progressPolicies", policyId(learner));
      if (!policy) fail("PROGRESS_POLICY", "Create a local Progress policy before resetting its analytics.");
      validateProgressStore("progressPolicies", policy);
      for (const [store, index] of [["practiceAnswers", "learnerTime"], ["activityEvents", "profilePage"]]) {
        const last = (await tx.page(store, { index, prefix: [learner], direction: "prev", limit: 1 })).records[0];
        const field = store === "practiceAnswers" ? "answeredAt" : "occurredAt", lastTime = last ? Date.parse(last[field]) : null;
        if (last && (!Number.isFinite(lastTime) || lastTime > resetTime))
          fail("PROGRESS_CLOCK", "Analytics reset time precedes saved source evidence.");
        // UTC strings with and without fractional seconds have different lexical
        // order inside one second. Inspect that bounded range numerically too.
        if (last && Math.floor(lastTime / 1000) === Math.floor(resetTime / 1000)) {
          const second = new Date(resetTime).toISOString().slice(0, 19);
          await pages(tx, store, { index, lower: [learner, second], upper: [learner, second + "\uffff", []] }, record => {
            if (Date.parse(record[field]) > resetTime) fail("PROGRESS_CLOCK", "Analytics reset time precedes saved source evidence.");
          });
        }
      }
      return { schemaVersion: "context-lexicon.analytics-reset-plan/1.0", learnerProfileId: learner, operationId, confirmation: "Clear personal analytics", sourceRevision: await sourceRevision(tx), resetAt, policy };
    }, "readonly");
    if (Date.parse(plan.resetAt) < Date.parse(plan.policy.updatedAt) || !Number.isFinite(Date.parse(plan.resetAt))) fail("PROGRESS_CLOCK", "Analytics reset time must not move backwards.");
    resetPlans.set(plan, canonicalJson(plan));
    return plan;
  }
  async commitAnalyticsReset(plan, confirmation) {
    if (!resetPlans.has(plan) || resetPlans.get(plan) !== canonicalJson(plan) || confirmation !== "Clear personal analytics")
      fail("PROGRESS_RESET_AUTHORITY", "Use the unchanged local analytics reset preview and its separate confirmation.");
    const result = await this.transaction(async tx => {
      const old = await tx.get("progressPolicies", policyId(plan.learnerProfileId));
      if (old?.resetOperationIds.includes(plan.operationId)) return { replayed: true, resetAt: old.resetAt };
      if (!equivalent(old, plan.policy) || await sourceRevision(tx) !== plan.sourceRevision) fail("PROGRESS_RESET_STALE", "Personal evidence changed after the analytics reset preview.");
      for (const [store, index] of [["xpLedger", "learnerTime"], ["achievementGrants", "learnerPage"], ["personalRecords", "learnerPage"], ["progressJobs", "learnerPage"]]) {
        await pages(tx, store, { index, prefix: [plan.learnerProfileId] }, async record => {
          if (store === "progressJobs") await removeGeneration(tx, record.id);
          await tx.delete(store, record.id);
          this.inject("analytics-reset-store", store);
        });
      }
      await tx.delete("progressHeads", headId(plan.learnerProfileId));
      await save(tx, "progressPolicies", { ...old, revision: old.revision + 1, resetAt: plan.resetAt,
        resetOperationIds: [...old.resetOperationIds, plan.operationId], updatedAt: plan.resetAt
      });
      this.inject("analytics-reset-complete");
      return { replayed: false, resetAt: plan.resetAt };
    });
    return result;
  }
}
