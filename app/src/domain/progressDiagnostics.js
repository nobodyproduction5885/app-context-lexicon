import { chanceAdjustedSignal, eligibleCaptureKey, freshnessState } from "./progressMetrics.js";
import { isActiveEdge } from "./graph.js";
import { PROGRESS_DIAGNOSTICS_VERSION, validateProgressDiagnosticRequest, validateProgressDiagnostics } from "./progressDiagnosticContracts.js";
import { fail } from "./dictionaryValidation.js";

const EVIDENCE_RANK = Object.freeze({ untested: 0, "lightly-tested": 1, tested: 2, validated: 3 });
const UNRESOLVED_IDENTITY = new Set(["captured", "identity-analysis", "needs-decision"]);

function inRange(value, start, end) {
  const time = Date.parse(value);
  return Number.isFinite(time) && time >= start && time < end;
}
function ratio(numerator, denominator) { return denominator ? numerator / denominator : null; }
function compareKey(a, b) { return String(a.key).localeCompare(String(b.key)); }
function monthKey(value) { return String(value).slice(0, 7); }

function entryFacts(input, request) {
  const projections = new Map((input.practiceProjections ?? []).filter(row => row.learnerProfileId === request.learnerProfileId).map(row => [row.nodeId, row]));
  const definitions = new Map((input.definitionVersions ?? []).map(row => [row.id, row]));
  const questions = input.questionBank ?? [];
  const facts = new Map();
  const now = Date.parse(request.endAt);
  for (const entry of input.glossaryEntries ?? []) {
    const projection = projections.get(entry.nodeId) ?? null;
    const definition = entry.preferredDefinitionVersionId ? definitions.get(entry.preferredDefinitionVersionId) : null;
    const defined = entry.status === "active" && definition?.status === "accepted" && definition.glossaryEntryId === entry.id && definition.nodeId === entry.nodeId;
    const eligible = Boolean(defined && questions.some(question => question.status === "active" && question.nodeId === entry.nodeId && question.sourceDefinitionVersionId === entry.preferredDefinitionVersionId));
    const tested = eligible && EVIDENCE_RANK[projection?.evidenceStatus ?? "untested"] >= EVIDENCE_RANK[request.testedEvidenceThreshold];
    const fresh = eligible && freshnessState(projection, now, request.freshnessThreshold) === "fresh";
    const ready = Boolean(fresh && Number(projection?.currentLevel) >= request.readinessTargetLevel);
    facts.set(entry.id, { entry, projection, defined, eligible, tested, fresh, ready, readiness: ready ? Math.max(0, Math.min(1, Number(projection?.currentReadiness ?? 0) / 100)) : 0 });
  }
  return facts;
}

function captureFunnel(input, request, facts, groupFor) {
  const start = Date.parse(request.startAt), end = Date.parse(request.endAt);
  const batches = new Map((input.captureBatches ?? []).map(row => [row.id, row]));
  const answersByNode = new Map();
  for (const answer of input.practiceAnswers ?? []) {
    if (answer.learnerProfileId !== request.learnerProfileId || answer.repeatSuppressed || answer.outcome === "skip") continue;
    const time = Date.parse(answer.answeredAt);
    if (!Number.isFinite(time) || time >= end) continue;
    const old = answersByNode.get(answer.nodeId);
    if (old === undefined || time < old) answersByNode.set(answer.nodeId, time);
  }
  const groups = new Map();
  for (const item of input.captureItems ?? []) {
    if (!inRange(item.createdAt, start, end)) continue;
    if (!String(item.normalizedCandidate ?? "").trim()) continue;
    const group = groupFor(item, batches.get(item.batchId));
    if (!group) continue;
    if (!groups.has(group)) groups.set(group, new Map());
    const key = eligibleCaptureKey(item);
    const old = groups.get(group).get(key) ?? { captured: true, identityResolved: false, defined: false, firstPracticeEvidence: false, currentlyFresh: false };
    const fact = item.glossaryEntryId ? facts.get(item.glossaryEntryId) : null;
    const firstPractice = item.nodeId ? answersByNode.get(item.nodeId) : undefined;
    old.identityResolved ||= !UNRESOLVED_IDENTITY.has(item.identityStatus);
    old.defined ||= Boolean(fact?.defined);
    old.firstPracticeEvidence ||= firstPractice !== undefined && firstPractice >= Date.parse(item.createdAt);
    old.currentlyFresh ||= Boolean(fact?.fresh);
    groups.get(group).set(key, old);
  }
  return [...groups.entries()].map(([key, values]) => {
    const rows = [...values.values()];
    return {
      key, captured: rows.length,
      identityResolved: rows.filter(row => row.identityResolved).length,
      defined: rows.filter(row => row.defined).length,
      firstPracticeEvidence: rows.filter(row => row.firstPracticeEvidence).length,
      currentlyFresh: rows.filter(row => row.currentlyFresh).length
    };
  }).sort(compareKey);
}

function knowledgeGroups(input, request, facts, memberships) {
  const groups = new Map();
  for (const [entryId, fact] of facts) {
    if (fact.entry.status !== "active") continue;
    for (const key of new Set(memberships(fact.entry, input) ?? [])) {
      if (typeof key !== "string" || !key) continue;
      const row = groups.get(key) ?? { key, entries: 0, eligible: 0, tested: 0, ready: 0, readinessTotal: 0 };
      row.entries += 1;
      row.eligible += Number(fact.eligible);
      row.tested += Number(fact.tested);
      row.ready += Number(fact.ready);
      row.readinessTotal += fact.readiness;
      groups.set(key, row);
    }
  }
  return [...groups.values()].map(row => ({
    key: row.key, entries: row.entries, eligible: row.eligible, tested: row.tested, ready: row.ready,
    readiness: row.eligible ? row.readinessTotal / row.eligible : null
  })).sort(compareKey);
}

function domainMemberships(input) {
  const map = new Map();
  const nodes = new Map((input.nodes ?? []).map(row => [row.id, row]));
  for (const edge of input.edges ?? []) {
    if (edge.relationType !== "IN_DOMAIN" || !isActiveEdge(edge)) continue;
    const target = nodes.get(edge.targetNodeId);
    if (!target || target.kind !== "domain") continue;
    if (!map.has(edge.sourceNodeId)) map.set(edge.sourceNodeId, new Set());
    map.get(edge.sourceNodeId).add(target.canonicalLabel || target.id);
  }
  return map;
}

function practiceModes(input, request) {
  const start = Date.parse(request.startAt), end = Date.parse(request.endAt), groups = new Map();
  for (const answer of input.practiceAnswers ?? []) {
    if (answer.learnerProfileId !== request.learnerProfileId || answer.repeatSuppressed || !inRange(answer.answeredAt, start, end)) continue;
    const row = groups.get(answer.mode) ?? { key: answer.mode, answers: 0, correct: 0, incorrect: 0, unsure: 0, skip: 0, signalSum: 0, signalCount: 0 };
    row.answers += 1;
    if (Object.hasOwn(row, answer.outcome)) row[answer.outcome] += 1;
    const signal = chanceAdjustedSignal(answer);
    if (signal !== null) { row.signalSum += signal; row.signalCount += 1; }
    groups.set(answer.mode, row);
  }
  return [...groups.values()].map(row => ({
    key: row.key, answers: row.answers, correct: row.correct, incorrect: row.incorrect, unsure: row.unsure, skip: row.skip,
    rawAccuracy: ratio(row.correct, row.correct + row.incorrect),
    chanceAdjustedAccuracy: row.signalCount ? row.signalSum / row.signalCount : null
  })).sort(compareKey);
}

function calibrationSummary(values, minimum, extras = {}) {
  if (values.length < minimum) return { ...extras, status: "insufficient-data", sampleSize: values.length, direction: "insufficient-data", meanGap: null, meanAbsoluteGap: null, confidenceLow: null, confidenceHigh: null };
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const meanAbsolute = values.reduce((sum, value) => sum + Math.abs(value), 0) / values.length;
  const variance = values.length > 1 ? values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1) : 0;
  const margin = 1.96 * Math.sqrt(variance / values.length);
  const direction = mean >= 0.75 ? "overestimated" : mean <= -0.75 ? "underestimated" : "balanced";
  return { ...extras, status: "sufficient", sampleSize: values.length, direction, meanGap: mean, meanAbsoluteGap: meanAbsolute, confidenceLow: mean - margin, confidenceHigh: mean + margin };
}

function calibration(input, request, facts, domains) {
  const start = Date.parse(request.startAt), end = Date.parse(request.endAt);
  const learning = new Map((input.learningStates ?? []).filter(row => row.learnerProfileId === request.learnerProfileId && row.selfLevel !== null).map(row => [row.nodeId, row]));
  const all = [], tagGroups = new Map(), domainGroups = new Map();
  for (const fact of facts.values()) {
    const self = learning.get(fact.entry.nodeId), projection = fact.projection;
    if (!self || !projection || EVIDENCE_RANK[projection.evidenceStatus ?? "untested"] < EVIDENCE_RANK[request.testedEvidenceThreshold]) continue;
    if (!projection.lastPracticedAt || !inRange(projection.lastPracticedAt, start, end)) continue;
    const testedLevel = projection.historicalBest;
    if (!Number.isInteger(testedLevel)) continue;
    const gap = Number(self.selfLevel) - testedLevel;
    if (!Number.isFinite(gap)) continue;
    all.push(gap);
    for (const tag of new Set(fact.entry.personalTags ?? [])) { if (!tagGroups.has(tag)) tagGroups.set(tag, []); tagGroups.get(tag).push(gap); }
    for (const domain of domains.get(fact.entry.nodeId) ?? []) { if (!domainGroups.has(domain)) domainGroups.set(domain, []); domainGroups.get(domain).push(gap); }
  }
  const groups = [
    ...(request.dimensions.includes("personal-tag") ? [...tagGroups.entries()].map(([key, values]) => calibrationSummary(values, request.minimumCalibrationSamples, { dimension: "personal-tag", key })) : []),
    ...(request.dimensions.includes("domain") ? [...domainGroups.entries()].map(([key, values]) => calibrationSummary(values, request.minimumCalibrationSamples, { dimension: "domain", key })) : [])
  ].sort((a, b) => a.dimension.localeCompare(b.dimension) || a.key.localeCompare(b.key));
  return { overall: calibrationSummary(all, request.minimumCalibrationSamples), groups };
}

export function deriveProgressDiagnostics(input = {}, rawRequest) {
  const request = validateProgressDiagnosticRequest(rawRequest);
  const facts = entryFacts(input, request);
  const nodes = new Map((input.nodes ?? []).map(row => [row.id, row]));
  const domains = domainMemberships(input);
  const captureCohorts = request.dimensions.includes("capture-cohort") ? captureFunnel(input, request, facts, item => monthKey(item.createdAt)) : [];
  const captureSources = request.dimensions.includes("capture-source") ? captureFunnel(input, request, facts, (item, batch) => batch?.source?.kind ?? "unknown") : [];
  const personalTags = request.dimensions.includes("personal-tag") ? knowledgeGroups(input, request, facts, entry => entry.personalTags ?? []) : [];
  const canonicalTags = request.dimensions.includes("canonical-tag") ? knowledgeGroups(input, request, facts, entry => nodes.get(entry.nodeId)?.tags ?? []) : [];
  const domainRows = request.dimensions.includes("domain") ? knowledgeGroups(input, request, facts, entry => [...(domains.get(entry.nodeId) ?? [])]) : [];
  const modeRows = request.dimensions.includes("practice-mode") ? practiceModes(input, request) : [];
  const calibrationResult = calibration(input, request, facts, domains);
  const warnings = [];
  if (calibrationResult.overall.status === "insufficient-data") warnings.push("PROGRESS_CALIBRATION_INSUFFICIENT_DATA");
  const rangeStart = Date.parse(request.startAt), rangeEnd = Date.parse(request.endAt);
  const captureBatches = new Set((input.captureBatches ?? []).map(batch => batch.id));
  const rangedCaptures = (input.captureItems ?? []).filter(item => inRange(item.createdAt, rangeStart, rangeEnd));
  if (rangedCaptures.some(item => !String(item.normalizedCandidate ?? "").trim())) warnings.push("PROGRESS_DIAGNOSTIC_CAPTURE_IDENTITIES_UNAVAILABLE");
  if (rangedCaptures.some(item => !captureBatches.has(item.batchId))) warnings.push("PROGRESS_CAPTURE_SOURCE_UNAVAILABLE");
  return validateProgressDiagnostics({
    schemaVersion: PROGRESS_DIAGNOSTICS_VERSION, request, generatedAt: request.endAt,
    captureCohorts, captureSources, personalTags, canonicalTags, domains: domainRows, practiceModes: modeRows,
    calibration: calibrationResult.overall, calibrationGroups: calibrationResult.groups, warnings
  });
}


function materializedEntryFacts(rows, request) {
  const facts = new Map(), now = Date.parse(request.endAt);
  for (const row of rows) {
    const value = row.data ?? row;
    const projection = value.hasProjection ? {
      evidenceStatus: value.evidenceStatus,
      freshness: value.freshness,
      nextPracticeAt: value.nextPracticeAt
    } : null;
    const state = freshnessState(projection, now, request.freshnessThreshold);
    const tested = value.eligible && EVIDENCE_RANK[value.evidenceStatus] >= EVIDENCE_RANK[request.testedEvidenceThreshold];
    const ready = Boolean(value.eligible && state === "fresh" && value.currentLevel >= request.readinessTargetLevel);
    facts.set(value.glossaryEntryId, {
      ...value,
      tested,
      fresh: value.eligible && state === "fresh",
      ready,
      readiness: ready ? Math.max(0, Math.min(1, value.currentReadiness / 100)) : 0
    });
  }
  return facts;
}

function materializedCaptureFunnel(rows, request, facts, firstPractice, groupField) {
  const start = Date.parse(request.startAt), end = Date.parse(request.endAt), groups = new Map();
  for (const row of rows) {
    const value = row.data ?? row;
    if (!inRange(value.createdAt, start, end)) continue;
    const group = groupField === "cohort" ? monthKey(value.createdAt) : value.sourceKind;
    if (!group) continue;
    if (!groups.has(group)) groups.set(group, new Map());
    const old = groups.get(group).get(value.candidateId) ?? { captured: true, identityResolved: false, defined: false, firstPracticeEvidence: false, currentlyFresh: false };
    const fact = value.glossaryEntryId ? facts.get(value.glossaryEntryId) : null;
    const first = value.nodeId ? firstPractice.get(value.nodeId) : null;
    old.identityResolved ||= Boolean(value.identityResolved);
    old.defined ||= Boolean(fact?.defined);
    old.firstPracticeEvidence ||= Boolean(first && Date.parse(first) >= Date.parse(value.createdAt) && Date.parse(first) < end);
    old.currentlyFresh ||= Boolean(fact?.fresh);
    groups.get(group).set(value.candidateId, old);
  }
  return [...groups.entries()].map(([key, values]) => {
    const items = [...values.values()];
    return {
      key,
      captured: items.length,
      identityResolved: items.filter(item => item.identityResolved).length,
      defined: items.filter(item => item.defined).length,
      firstPracticeEvidence: items.filter(item => item.firstPracticeEvidence).length,
      currentlyFresh: items.filter(item => item.currentlyFresh).length
    };
  }).sort(compareKey);
}

function materializedKnowledgeGroups(facts, field) {
  const groups = new Map();
  for (const fact of facts.values()) {
    for (const key of new Set(fact[field] ?? [])) {
      if (typeof key !== "string" || !key) continue;
      const item = groups.get(key) ?? { key, entries: 0, eligible: 0, tested: 0, ready: 0, readinessTotal: 0 };
      item.entries += 1;
      item.eligible += Number(fact.eligible);
      item.tested += Number(fact.tested);
      item.ready += Number(fact.ready);
      item.readinessTotal += fact.readiness;
      groups.set(key, item);
    }
  }
  return [...groups.values()].map(item => ({
    key: item.key,
    entries: item.entries,
    eligible: item.eligible,
    tested: item.tested,
    ready: item.ready,
    readiness: item.eligible ? item.readinessTotal / item.eligible : null
  })).sort(compareKey);
}

function materializedPracticeModes(rows, request) {
  const start = Date.parse(request.startAt), end = Date.parse(request.endAt), groups = new Map();
  for (const row of rows) {
    const value = row.data ?? row;
    if (value.repeatSuppressed || !inRange(value.answeredAt, start, end)) continue;
    const item = groups.get(value.mode) ?? { key: value.mode, answers: 0, correct: 0, incorrect: 0, unsure: 0, skip: 0, signalSum: 0, signalCount: 0 };
    item.answers += 1;
    item[value.outcome] += 1;
    if (value.signal !== null) { item.signalSum += value.signal; item.signalCount += 1; }
    groups.set(value.mode, item);
  }
  return [...groups.values()].map(item => ({
    key: item.key,
    answers: item.answers,
    correct: item.correct,
    incorrect: item.incorrect,
    unsure: item.unsure,
    skip: item.skip,
    rawAccuracy: ratio(item.correct, item.correct + item.incorrect),
    chanceAdjustedAccuracy: item.signalCount ? item.signalSum / item.signalCount : null
  })).sort(compareKey);
}

function materializedCalibration(facts, request) {
  const start = Date.parse(request.startAt), end = Date.parse(request.endAt);
  const all = [], tagGroups = new Map(), domainGroups = new Map();
  for (const fact of facts.values()) {
    if (fact.selfLevel === null || fact.historicalBest === null || EVIDENCE_RANK[fact.evidenceStatus] < EVIDENCE_RANK[request.testedEvidenceThreshold]) continue;
    if (!fact.lastPracticedAt || !inRange(fact.lastPracticedAt, start, end)) continue;
    const gap = fact.selfLevel - fact.historicalBest;
    all.push(gap);
    for (const tag of new Set(fact.personalTags ?? [])) {
      if (!tagGroups.has(tag)) tagGroups.set(tag, []);
      tagGroups.get(tag).push(gap);
    }
    for (const domain of new Set(fact.domains ?? [])) {
      if (!domainGroups.has(domain)) domainGroups.set(domain, []);
      domainGroups.get(domain).push(gap);
    }
  }
  const groups = [
    ...(request.dimensions.includes("personal-tag") ? [...tagGroups.entries()].map(([key, values]) => calibrationSummary(values, request.minimumCalibrationSamples, { dimension: "personal-tag", key })) : []),
    ...(request.dimensions.includes("domain") ? [...domainGroups.entries()].map(([key, values]) => calibrationSummary(values, request.minimumCalibrationSamples, { dimension: "domain", key })) : [])
  ].sort((a, b) => a.dimension.localeCompare(b.dimension) || a.key.localeCompare(b.key));
  return { overall: calibrationSummary(all, request.minimumCalibrationSamples), groups };
}

export function deriveMaterializedProgressDiagnostics(materialized = {}, rawRequest) {
  const request = validateProgressDiagnosticRequest(rawRequest);
  // Completion is a property of the generation, independent of requested tables.
  for (const row of materialized.answers ?? []) {
    const value = row.data ?? row;
    if (["sourceId", "answeredAt", "nodeId", "mode", "outcome", "signal", "repeatSuppressed"].some(key => value[key] === undefined))
      fail("PROGRESS_DIAGNOSTIC_MATERIALIZATION", "A diagnostic generation contains a legacy or incomplete answer row.");
  }
  const facts = materializedEntryFacts(materialized.entries ?? [], request);
  const firstPractice = new Map((materialized.firstPractice ?? []).map(row => {
    const value = row.data ?? row;
    return [value.nodeId, value.firstPracticeAt];
  }));
  const captureCohorts = request.dimensions.includes("capture-cohort")
    ? materializedCaptureFunnel(materialized.captures ?? [], request, facts, firstPractice, "cohort") : [];
  const captureSources = request.dimensions.includes("capture-source")
    ? materializedCaptureFunnel(materialized.captures ?? [], request, facts, firstPractice, "source") : [];
  const personalTags = request.dimensions.includes("personal-tag") ? materializedKnowledgeGroups(facts, "personalTags") : [];
  const canonicalTags = request.dimensions.includes("canonical-tag") ? materializedKnowledgeGroups(facts, "canonicalTags") : [];
  const domains = request.dimensions.includes("domain") ? materializedKnowledgeGroups(facts, "domains") : [];
  const practiceModes = request.dimensions.includes("practice-mode") ? materializedPracticeModes(materialized.answers ?? [], request) : [];
  const calibrationResult = materializedCalibration(facts, request);
  const warnings = [];
  if (calibrationResult.overall.status === "insufficient-data") warnings.push("PROGRESS_CALIBRATION_INSUFFICIENT_DATA");
  if ((materialized.missingCaptures ?? []).length) warnings.push("PROGRESS_DIAGNOSTIC_CAPTURE_IDENTITIES_UNAVAILABLE");
  if ((materialized.captures ?? []).some(row => (row.data ?? row).sourceKind === "unknown")) warnings.push("PROGRESS_CAPTURE_SOURCE_UNAVAILABLE");
  return validateProgressDiagnostics({
    schemaVersion: PROGRESS_DIAGNOSTICS_VERSION,
    request,
    generatedAt: request.endAt,
    captureCohorts,
    captureSources,
    personalTags,
    canonicalTags,
    domains,
    practiceModes,
    calibration: calibrationResult.overall,
    calibrationGroups: calibrationResult.groups,
    warnings
  });
}
