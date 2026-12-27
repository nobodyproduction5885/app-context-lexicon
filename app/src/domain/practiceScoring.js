export const PRACTICE_SCORING_VERSION = "context-lexicon.practice-scoring/1.1";

export const PRACTICE_MODES = Object.freeze({
  "definition-recognition": { weight: 0.75, maxLevel: 2, family: "recognition" },
  "reverse-recognition": { weight: 0.9, maxLevel: 3, family: "recognition" },
  "example-identification": { weight: 1.0, maxLevel: 3, family: "explain" },
  "non-example-identification": { weight: 1.05, maxLevel: 3, family: "explain" },
  "similar-term-distinction": { weight: 1.15, maxLevel: 4, family: "distinction" },
  "applied-scenario": { weight: 1.35, maxLevel: 4, family: "apply" },
  "relationship-reasoning": { weight: 1.3, maxLevel: 5, family: "apply" },
  categorization: { weight: 1.05, maxLevel: 4, family: "explain" },
  "pair-matching": { weight: 0.95, maxLevel: 3, family: "recognition" },
  "process-ordering": { weight: 1.3, maxLevel: 4, family: "apply" },
  "misconception-challenge": { weight: 1.45, maxLevel: 5, family: "teach" }
});

const SELF_PRIOR = Object.freeze([0, 20, 40, 60, 80, 100]);
const DAY_MS = 86_400_000;
const FRESHNESS_FLOOR = 0.55;

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, Number(value) || 0));
}

function asTime(value) {
  const time = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function answerSignal(answer) {
  if (answer.outcome === "skip") return null;
  if (answer.outcome === "unsure") return 0.15;
  const correct = answer.outcome === "correct" ? 1 : 0;
  const optionCount = Math.max(2, Number(answer.optionCount) || Number(answer.optionIds?.length) || 2);
  const interaction = answer.interaction ?? (answer.correctOptionIds?.length > 1 ? "multiple" : "single");
  // Uniform guessing among the choices actually available to this interaction:
  // one option, one nonempty subset, or one complete permutation.
  const possibilities = interaction === "ordering"
    ? Array.from({ length: optionCount }, (_, index) => index + 1).reduce((total, n) => total * n, 1)
    : interaction === "single" ? optionCount : 2 ** optionCount - 1;
  const chance = 1 / possibilities;
  // Incorrect choices retain a bounded negative contribution so the expected
  // score of random guessing is zero rather than the raw chance rate.
  return clamp((correct - chance) / (1 - chance), -1, 1);
}

function confidenceMultiplier(value) {
  return value === "certain" ? 1.05 : value === "somewhat-sure" ? 1 : value === "guessing" ? 0.9 : 1;
}

function difficultyMultiplier(value) {
  return 0.75 + 0.5 * clamp(value ?? 0.5, 0, 1);
}

function evidenceRows(answers = []) {
  return answers.flatMap((answer) => {
    if (answer.scoringVersion && answer.scoringVersion !== PRACTICE_SCORING_VERSION) throw new Error("Unsupported Practice scoring version.");
    if (answer.repeatSuppressed) return [];
    const mode = PRACTICE_MODES[answer.mode];
    const signal = mode ? answerSignal(answer) : null;
    if (!mode || signal === null) return [];
    const quality = clamp(answer.qualityConfidence ?? 1, 0.25, 1);
    const weight = mode.weight * difficultyMultiplier(answer.difficulty) * quality * confidenceMultiplier(answer.confidence);
    return [{ answer, mode, signal, weight }];
  });
}

function evidenceStatus(rows) {
  if (!rows.length) return "untested";
  const sessions = new Set(rows.map(({ answer }) => answer.sessionId).filter(Boolean)).size;
  const families = new Set(rows.map(({ mode }) => mode.family).filter(Boolean)).size;
  const weight = rows.reduce((sum, row) => sum + row.weight, 0);
  if (weight >= 16 && sessions >= 4 && families >= 4) return "validated";
  if (weight >= 7 && sessions >= 2 && families >= 2) return "tested";
  return "lightly-tested";
}

function evidenceGate(rows) {
  if (!rows.length) return 0;
  const successful = rows.filter((row) => row.signal >= 0.65);
  const sessions = new Set(successful.map(({ answer }) => answer.sessionId).filter(Boolean));
  const families = new Set(successful.map(({ mode }) => mode.family));
  let level = successful.length ? 2 : 1;
  if (successful.some(({ mode }) => mode.maxLevel >= 3)) level = Math.max(level, 3);
  if (successful.some(({ mode }) => mode.maxLevel >= 4 && mode.family === "apply")) level = Math.max(level, 4);
  const advancedSessions = new Set(successful.filter(({ mode }) => mode.maxLevel >= 5).map(({ answer }) => answer.sessionId).filter(Boolean));
  const advancedFamilies = new Set(successful.filter(({ mode }) => mode.maxLevel >= 5).map(({ mode }) => mode.family));
  if (advancedSessions.size >= 2 && advancedFamilies.size >= 2 && families.size >= 3 && sessions.size >= 3) level = 5;
  return level;
}

function masteryScore(rows) {
  const totalWeight = rows.reduce((sum, row) => sum + row.weight, 0);
  if (!totalWeight) return 0;
  return clamp(100 * rows.reduce((sum, row) => sum + row.signal * row.weight, 0) / totalWeight, 0, 100);
}

function stabilityDays(rows) {
  let stability = 2;
  const ordered = [...rows].sort((left, right) => (asTime(left.answer.answeredAt) ?? 0) - (asTime(right.answer.answeredAt) ?? 0));
  for (const row of ordered) {
    if (row.signal >= 0.8 && row.mode.maxLevel >= 3) stability = Math.min(180, stability * 1.45 + 1);
    else if (row.signal < 0.35) stability = Math.max(1, stability * 0.55);
    else stability = Math.min(180, stability * 1.08);
  }
  return Math.round(stability * 10) / 10;
}

function freshness(rows, stability, now) {
  const last = rows.reduce((latest, row) => Math.max(latest, asTime(row.answer.answeredAt) ?? 0), 0);
  if (!last) return { value: FRESHNESS_FLOOR, lastPracticedAt: null, nextPracticeAt: null, overdue: false };
  const elapsedDays = Math.max(0, (now - last) / DAY_MS);
  const ratio = elapsedDays / Math.max(1, stability);
  const value = clamp(Math.max(FRESHNESS_FLOOR, Math.exp(-0.55 * ratio)), FRESHNESS_FLOOR, 1);
  const next = last + stability * DAY_MS;
  return { value, lastPracticedAt: new Date(last).toISOString(), nextPracticeAt: new Date(next).toISOString(), overdue: now > next };
}

function levelFromReadiness(readiness, gate) {
  const numeric = clamp(readiness, 0, 100);
  const level = numeric < 10 ? 0 : numeric < 30 ? 1 : numeric < 50 ? 2 : numeric < 70 ? 3 : numeric < 88 ? 4 : 5;
  return Math.min(level, gate || 0);
}

function historicalEvidenceBest(rows) {
  if (!rows.length) return null;
  const ordered = [...rows].sort((left, right) => (asTime(left.answer.answeredAt) ?? 0) - (asTime(right.answer.answeredAt) ?? 0));
  let best = 0, weight = 0, signal = 0, gate = 1;
  const sessions = new Set(), families = new Set(), advanced = new Set(), advancedFamilies = new Set();
  // Evaluate demonstrated prefixes with linear accumulation rather than
  // rebuilding every prefix (which was quadratic for long evidence histories).
  for (const row of ordered) {
    weight += row.weight; signal += row.signal * row.weight;
    if (row.signal >= 0.65) {
      gate = Math.max(gate, 2);
      if (row.answer.sessionId) sessions.add(row.answer.sessionId);
      families.add(row.mode.family);
      if (row.mode.maxLevel >= 3) gate = Math.max(gate, 3);
      if (row.mode.maxLevel >= 4 && row.mode.family === "apply") gate = Math.max(gate, 4);
      if (row.mode.maxLevel >= 5 && row.answer.sessionId) advanced.add(row.answer.sessionId);
      if (row.mode.maxLevel >= 5) advancedFamilies.add(row.mode.family);
      if (advanced.size >= 2 && advancedFamilies.size >= 2 && families.size >= 3 && sessions.size >= 3) gate = 5;
    }
    best = Math.max(best, levelFromReadiness(clamp(100 * signal / weight, 0, 100), gate));
  }
  return best;
}

export function recomputeFamiliarity({ selfLevel = null, answers = [], now = Date.now() } = {}) {
  if (selfLevel !== null && (!Number.isInteger(selfLevel) || selfLevel < 0 || selfLevel > 5)) throw new Error("selfLevel must be null or an integer from 0 to 5.");
  const nowMs = asTime(now);
  if (nowMs === null) throw new Error("now must be a valid timestamp.");
  const rows = evidenceRows([...answers].sort((a,b)=>(asTime(a.answeredAt)??0)-(asTime(b.answeredAt)??0)||String(a.id).localeCompare(String(b.id))));
  const totalWeight = rows.reduce((sum, row) => sum + row.weight, 0);
  const testedMastery = masteryScore(rows);
  const prior = selfLevel === null ? 40 : SELF_PRIOR[selfLevel];
  const evidenceShare = totalWeight ? clamp(totalWeight / (totalWeight + 4), 0, 0.94) : 0;
  const blendedMastery = prior * (1 - evidenceShare) + testedMastery * evidenceShare;
  const stability = stabilityDays(rows);
  const freshnessState = freshness(rows, stability, nowMs);
  const currentReadiness = rows.length ? blendedMastery * freshnessState.value : prior;
  const gate = rows.length ? evidenceGate(rows) : (selfLevel ?? 0);
  const currentLevel = rows.length ? levelFromReadiness(currentReadiness, gate) : (selfLevel ?? 0);
  const historicalBest = historicalEvidenceBest(rows);
  const modeCoverage = [...new Set(rows.map(({ answer }) => answer.mode))].sort();
  const failures = rows.filter((row) => row.signal < 0.35).length;
  const reason = !rows.length ? "Self-assessment only; no demonstrated evidence yet."
    : freshnessState.overdue && failures ? "Failure evidence and overdue Practice both reduce current readiness."
    : freshnessState.overdue ? "Current readiness is lower because the evidence is overdue for Practice."
    : failures ? "Demonstrated failures reduce tested mastery."
    : "Current readiness reflects demonstrated evidence and freshness.";
  return Object.freeze({
    scoringVersion: PRACTICE_SCORING_VERSION,
    selfLevel,
    evidenceStatus: evidenceStatus(rows),
    testedMastery: Math.round(testedMastery * 10) / 10,
    freshness: Math.round(freshnessState.value * 1000) / 1000,
    currentReadiness: Math.round(currentReadiness * 10) / 10,
    currentLevel,
    historicalBest,
    modeCoverage,
    stabilityDays: stability,
    lastPracticedAt: freshnessState.lastPracticedAt,
    nextPracticeAt: freshnessState.nextPracticeAt,
    evidenceCount: rows.length,
    skippedCount: answers.filter((answer) => answer.outcome === "skip").length,
    unsureCount: answers.filter((answer) => answer.outcome === "unsure").length,
    explanation: reason
  });
}
