import { PROGRESS_POLICY, PROGRESS_VERSION, PROGRESS_PROJECTION_VERSION, ACHIEVEMENT_RULE_VERSION, XP_POLICY_VERSION, validateProgress } from "./progressContracts.js";

const DAY_MS = 86_400_000;
const EVIDENCE_RANK = Object.freeze({ untested: 0, "lightly-tested": 1, tested: 2, validated: 3 });

function ratio(numerator, denominator) {
  return denominator ? numerator / denominator : null;
}

function asTime(value) {
  const time = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function localDaySerial(value, { timezoneOffsetMinutes, dayBoundaryHour }) {
  const time = asTime(value);
  if (time === null) return null;
  return Math.floor((time + timezoneOffsetMinutes * 60_000 - dayBoundaryHour * 3_600_000) / DAY_MS);
}

function weekSerial(daySerial) {
  if (!Number.isInteger(daySerial)) return null;
  // 1970-01-01 was a Thursday. Shift so Monday starts each seven-day bucket.
  return Math.floor((daySerial + 3) / 7);
}

function freshnessState(projection, now, threshold) {
  if (!projection) return "unavailable";
  if (projection.evidenceStatus === "untested") return "untested";
  if (Number(projection.freshness) < threshold) return "stale";
  const due = projection.nextPracticeAt && asTime(projection.nextPracticeAt) !== null && asTime(projection.nextPracticeAt) <= now;
  return due ? "due" : "fresh";
}

function chanceForAnswer(answer) {
  const count = Math.max(2, answer.optionIds?.length ?? 2);
  const interaction = answer.interaction ?? (answer.correctOptionIds?.length > 1 ? "multiple" : "single");
  if (interaction === "ordering") {
    let possibilities = 1;
    for (let i = 2; i <= count; i += 1) possibilities *= i;
    return 1 / possibilities;
  }
  if (interaction === "single") return 1 / count;
  return 1 / (2 ** count - 1);
}

function chanceAdjustedSignal(answer) {
  if (!["correct", "incorrect"].includes(answer.outcome)) return null;
  const correct = answer.outcome === "correct" ? 1 : 0;
  const chance = chanceForAnswer(answer);
  return Math.max(-1, Math.min(1, (correct - chance) / (1 - chance)));
}

function eligibleCaptureKey(item) {
  const normalized = String(item.normalizedCandidate ?? "").trim();
  return normalized ? JSON.stringify([item.language ?? "", normalized]) : String(item.externalId ?? item.id);
}

function streak(kind, days, nowDay) {
  const ordered = [...new Set(days.filter(Number.isInteger))].sort((a, b) => a - b);
  let best = 0, run = 0, previous = null;
  for (const day of ordered) {
    run = previous !== null && day === previous + 1 ? run + 1 : 1;
    best = Math.max(best, run);
    previous = day;
  }
  const last = ordered.at(-1) ?? null;
  let current = 0;
  if (last !== null && (last === nowDay || last === nowDay - 1)) {
    current = 1;
    for (let index = ordered.length - 2; index >= 0 && ordered[index] === ordered[index + 1] - 1; index -= 1) current += 1;
  }
  return { kind, currentDays: current, bestDays: best, lastDaySerial: last };
}

function currentWeekXp(ledger, settings, now) {
  const current = weekSerial(localDaySerial(now, settings));
  return ledger.filter(entry => weekSerial(localDaySerial(entry.occurredAt, settings)) === current)
    .reduce((sum, entry) => sum + entry.points, 0);
}

function bestWeeklyXp(ledger, settings) {
  const buckets = new Map();
  for (const entry of ledger) {
    const week = weekSerial(localDaySerial(entry.occurredAt, settings));
    if (week === null) continue;
    buckets.set(week, (buckets.get(week) ?? 0) + entry.points);
  }
  let bestWeek = null, value = 0;
  for (const [week, points] of buckets) if (points > value || points === value && (bestWeek === null || week < bestWeek)) {
    bestWeek = week; value = points;
  }
  if (bestWeek === null) return { value: 0, start: null, end: null };
  const startDay = bestWeek * 7 - 3;
  const startMs = startDay * DAY_MS - settings.timezoneOffsetMinutes * 60_000 + settings.dayBoundaryHour * 3_600_000;
  return { value, start: new Date(startMs).toISOString(), end: new Date(startMs + 7 * DAY_MS).toISOString() };
}

function buildXpLedger(practiceAnswers, activityEvents, learnerProfileId, settings) {
  const rows = [];
  const seenSources = new Set();
  const nodeDayEarned = new Map();
  const nodeDayCount = new Map();
  const answers = practiceAnswers
    .filter(answer => answer.learnerProfileId === learnerProfileId && !answer.repeatSuppressed)
    .sort((a, b) => (asTime(a.answeredAt) ?? 0) - (asTime(b.answeredAt) ?? 0) || String(a.id).localeCompare(String(b.id)));

  for (const answer of answers) {
    if (answer.outcome !== "correct" || seenSources.has(answer.id)) continue;
    const day = localDaySerial(answer.answeredAt, settings);
    if (day === null) continue;
    const nodeId = answer.nodeId ?? null;
    const key = JSON.stringify([nodeId, day]);
    const repeatIndex = nodeDayCount.get(key) ?? 0;
    const repeatMultiplier = PROGRESS_POLICY.xp.repeatedNodeDayMultipliers[Math.min(repeatIndex, PROGRESS_POLICY.xp.repeatedNodeDayMultipliers.length - 1)];
    nodeDayCount.set(key, repeatIndex + 1);
    if (!repeatMultiplier) continue;

    const difficulty = 0.75 + 0.5 * Math.max(0, Math.min(1, Number(answer.difficulty) || 0));
    const quality = 0.75 + 0.25 * Math.max(0, Math.min(1, Number(answer.qualityConfidence) || 0));
    const raw = Math.max(1, Math.round(PROGRESS_POLICY.xp.correctPracticeBase * difficulty * quality * repeatMultiplier));
    const already = nodeDayEarned.get(key) ?? 0;
    const points = Math.max(0, Math.min(raw, PROGRESS_POLICY.xp.perNodeDayCap - already));
    if (!points) continue;
    nodeDayEarned.set(key, already + points);
    seenSources.add(answer.id);
    rows.push({
      schemaVersion: "context-lexicon.xp-ledger-entry/1.0",
      id: `xp:practice:${answer.id}`,
      learnerProfileId,
      sourceKind: "practice-answer",
      sourceId: answer.id,
      nodeId,
      occurredAt: answer.answeredAt,
      points,
      policyVersion: XP_POLICY_VERSION,
      reason: "correct-practice"
    });
  }

  for (const event of [...activityEvents].sort((a, b) => (asTime(a.occurredAt) ?? 0) - (asTime(b.occurredAt) ?? 0) || String(a.id).localeCompare(String(b.id)))) {
    if (event.eventType !== "definition_accepted" || event.learnerProfileId && event.learnerProfileId !== learnerProfileId || seenSources.has(event.id)) continue;
    seenSources.add(event.id);
    rows.push({
      schemaVersion: "context-lexicon.xp-ledger-entry/1.0",
      id: `xp:event:${event.id}`,
      learnerProfileId,
      sourceKind: "definition-accepted",
      sourceId: event.id,
      nodeId: event.nodeId ?? null,
      occurredAt: event.occurredAt,
      points: PROGRESS_POLICY.xp.definitionAccepted,
      policyVersion: XP_POLICY_VERSION,
      reason: "accepted-definition"
    });
  }
  return rows.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
}

function achievementCandidates({ learnerProfileId, generatedAt, glossaryEntries, practiceAnswers, practiceProjections }) {
  const compareId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  glossaryEntries = [...glossaryEntries].sort(compareId);
  practiceProjections = [...practiceProjections].sort(compareId);
  practiceAnswers = [...practiceAnswers].sort((a, b) => Date.parse(a.answeredAt) - Date.parse(b.answeredAt) || compareId(a, b));
  const grants = [];
  const add = (ruleId, sources) => grants.push({
    schemaVersion: "context-lexicon.achievement-grant/1.0",
    id: `achievement:${learnerProfileId}:${ruleId}:1`,
    learnerProfileId,
    ruleId,
    ruleVersion: ACHIEVEMENT_RULE_VERSION,
    grantedAt: generatedAt,
    sourceIds: [...new Set(sources)].sort()
  });

  const meaningfulAnswers = practiceAnswers.filter(answer => answer.learnerProfileId === learnerProfileId && !answer.repeatSuppressed && answer.outcome !== "skip");
  if (meaningfulAnswers.length) add("first-practice-evidence", [meaningfulAnswers[0].id]);
  const tested = practiceProjections.filter(row => row.learnerProfileId === learnerProfileId && EVIDENCE_RANK[row.evidenceStatus] >= EVIDENCE_RANK.tested);
  if (tested.length >= 10) add("tested-coverage-10", tested.slice(0, 10).map(row => row.id));
  const modes = [...new Set(meaningfulAnswers.map(answer => answer.mode))];
  if (modes.length >= 5) add("mode-diversity-5", meaningfulAnswers.filter(answer => modes.slice(0, 5).includes(answer.mode)).map(answer => answer.id).slice(0, 100));
  const defined = glossaryEntries.filter(entry => entry.status === "active" && entry.preferredDefinitionVersionId);
  if (defined.length >= 10) add("accepted-definition-10", defined.slice(0, 10).map(entry => entry.id));
  return grants;
}

export function deriveProgress(input = {}, options = {}) {
  const now = asTime(options.now ?? Date.now());
  if (now === null) throw new Error("Progress now must be a valid timestamp.");
  const learnerProfileId = options.learnerProfileId ?? "learner:default";
  const settings = {
    testedEvidenceThreshold: options.testedEvidenceThreshold ?? PROGRESS_POLICY.testedEvidenceThreshold,
    readinessTargetLevel: options.readinessTargetLevel ?? PROGRESS_POLICY.readinessTargetLevel,
    freshnessThreshold: options.freshnessThreshold ?? PROGRESS_POLICY.freshnessThreshold,
    timezoneOffsetMinutes: options.timezoneOffsetMinutes ?? PROGRESS_POLICY.timezoneOffsetMinutes,
    dayBoundaryHour: options.dayBoundaryHour ?? PROGRESS_POLICY.dayBoundaryHour
  };
  if (!Object.hasOwn(EVIDENCE_RANK, settings.testedEvidenceThreshold)) throw new Error("Unsupported Progress evidence threshold.");
  if (!Number.isInteger(settings.readinessTargetLevel) || settings.readinessTargetLevel < 0 || settings.readinessTargetLevel > 5) throw new Error("Progress readiness target must be 0-5.");
  if (!Number.isFinite(settings.freshnessThreshold) || settings.freshnessThreshold < 0 || settings.freshnessThreshold > 1) throw new Error("Progress freshness threshold must be 0-1.");
  if (!Number.isInteger(settings.timezoneOffsetMinutes) || settings.timezoneOffsetMinutes < -840 || settings.timezoneOffsetMinutes > 840) throw new Error("Progress timezone offset is unsupported.");
  if (!Number.isInteger(settings.dayBoundaryHour) || settings.dayBoundaryHour < 0 || settings.dayBoundaryHour > 23) throw new Error("Progress day boundary must be 0-23.");

  const captureItems = input.captureItems ?? [];
  const glossaryEntries = input.glossaryEntries ?? [];
  const questionBank = input.questionBank ?? [];
  const practiceProjections = input.practiceProjections ?? [];
  const practiceAnswers = input.practiceAnswers ?? [];
  const activityEvents = input.activityEvents ?? [];

  const eligibleCaptures = captureItems.filter(item => item.identityStatus !== "rejected" && item.processingStatus !== "rejected");
  const uniqueCaptureKeys = new Set(eligibleCaptures.map(eligibleCaptureKey));
  const glossary = new Map(glossaryEntries.map(entry => [entry.id, entry]));
  const convertedCaptureKeys = new Set(eligibleCaptures.filter(item => {
    const entry = glossary.get(item.glossaryEntryId);
    return entry?.status === "active" && Boolean(entry.preferredDefinitionVersionId);
  }).map(eligibleCaptureKey));

  const activeQuestionNodes = new Set(questionBank.filter(question => question.status === "active").map(question => question.nodeId));
  const eligibleEntries = glossaryEntries.filter(entry => entry.status === "active" && entry.preferredDefinitionVersionId && activeQuestionNodes.has(entry.nodeId));
  const eligibleNodeIds = new Set(eligibleEntries.map(entry => entry.nodeId));
  const projectionByNode = new Map(practiceProjections.filter(row => row.learnerProfileId === learnerProfileId).map(row => [row.nodeId, row]));
  const threshold = EVIDENCE_RANK[settings.testedEvidenceThreshold];
  const evidenced = [...eligibleNodeIds].filter(nodeId => EVIDENCE_RANK[projectionByNode.get(nodeId)?.evidenceStatus] >= threshold);

  const freshness = { fresh: 0, due: 0, stale: 0, untested: 0, unavailable: 0 };
  let ready = 0, weighted = 0;
  for (const nodeId of eligibleNodeIds) {
    const projection = projectionByNode.get(nodeId);
    const state = freshnessState(projection, now, settings.freshnessThreshold);
    freshness[state] += 1;
    if (state === "fresh" && Number(projection?.currentLevel) >= settings.readinessTargetLevel) {
      ready += 1;
      weighted += Math.max(0, Math.min(100, Number(projection.currentReadiness) || 0)) / 100;
    }
  }

  const answers = practiceAnswers.filter(answer => answer.learnerProfileId === learnerProfileId && !answer.repeatSuppressed);
  const outcomeCounts = { correct: 0, incorrect: 0, unsure: 0, skip: 0 };
  for (const answer of answers) if (Object.hasOwn(outcomeCounts, answer.outcome)) outcomeCounts[answer.outcome] += 1;
  const scored = answers.map(chanceAdjustedSignal).filter(value => value !== null);
  const rawDenominator = outcomeCounts.correct + outcomeCounts.incorrect;

  const ledger = buildXpLedger(practiceAnswers, activityEvents, learnerProfileId, settings);
  const nowDay = localDaySerial(now, settings);
  const practiceDays = answers.filter(answer => answer.outcome !== "skip").map(answer => localDaySerial(answer.answeredAt, settings));
  const learnerEvents = activityEvents.filter(event => event.learnerProfileId === learnerProfileId || event.learnerProfileId == null && learnerProfileId === "learner:default");
  const definitionDays = learnerEvents.filter(event => event.eventType === "definition_accepted").map(event => localDaySerial(event.occurredAt, settings));
  const captureDays = learnerEvents.filter(event => event.eventType === "capture_created").map(event => localDaySerial(event.occurredAt, settings));
  const streaks = [
    streak("practice", practiceDays, nowDay),
    streak("learning", [...practiceDays, ...definitionDays], nowDay),
    streak("capture", captureDays, nowDay),
    streak("inbox-clearing", definitionDays, nowDay)
  ];

  const bestXp = bestWeeklyXp(ledger, settings);
  const modeCount = new Set(answers.filter(answer => answer.outcome !== "skip").map(answer => answer.mode)).size;
  const generatedAt = new Date(now).toISOString();
  const achievements = achievementCandidates({ learnerProfileId, generatedAt, glossaryEntries, practiceAnswers, practiceProjections });

  const personalRecords = [
    {
      schemaVersion: "context-lexicon.personal-record/1.0",
      id: `record:${learnerProfileId}:weekly-xp`,
      learnerProfileId,
      metric: "weekly-xp",
      value: bestXp.value,
      periodStart: bestXp.start,
      periodEnd: bestXp.end,
      recordedAt: generatedAt
    },
    {
      schemaVersion: "context-lexicon.personal-record/1.0",
      id: `record:${learnerProfileId}:longest-practice-streak`,
      learnerProfileId,
      metric: "longest-practice-streak",
      value: streaks[0].bestDays,
      periodStart: null,
      periodEnd: null,
      recordedAt: generatedAt
    },
    {
      schemaVersion: "context-lexicon.personal-record/1.0",
      id: `record:${learnerProfileId}:mode-diversity`,
      learnerProfileId,
      metric: "mode-diversity",
      value: modeCount,
      periodStart: null,
      periodEnd: null,
      recordedAt: generatedAt
    }
  ];

  return validateProgress("progress-snapshot", {
    schemaVersion: PROGRESS_VERSION,
    projectionVersion: PROGRESS_PROJECTION_VERSION,
    generatedAt,
    learnerProfileId,
    settings,
    captureToKnowledge: {
      numerator: convertedCaptureKeys.size,
      denominator: uniqueCaptureKeys.size,
      ratio: ratio(convertedCaptureKeys.size, uniqueCaptureKeys.size)
    },
    evidenceCoverage: {
      numerator: evidenced.length,
      denominator: eligibleNodeIds.size,
      ratio: ratio(evidenced.length, eligibleNodeIds.size)
    },
    readinessCoverage: {
      numerator: ready,
      denominator: eligibleNodeIds.size,
      ratio: ratio(ready, eligibleNodeIds.size),
      weightedRatio: ratio(weighted, eligibleNodeIds.size)
    },
    freshness,
    practice: {
      answers: answers.length,
      ...outcomeCounts,
      rawAccuracy: ratio(outcomeCounts.correct, rawDenominator),
      chanceAdjustedAccuracy: scored.length ? scored.reduce((sum, value) => sum + value, 0) / scored.length : null,
      modeCount
    },
    xp: {
      total: ledger.reduce((sum, entry) => sum + entry.points, 0),
      currentWeek: currentWeekXp(ledger, settings, now),
      ledger
    },
    streaks,
    achievementCandidates: achievements,
    personalRecords,
    warnings: []
  });
}

export { localDaySerial, freshnessState, buildXpLedger, eligibleCaptureKey, chanceAdjustedSignal, weekSerial };
