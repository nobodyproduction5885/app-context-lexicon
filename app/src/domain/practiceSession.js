import { PRACTICE_MODES, PRACTICE_SCORING_VERSION } from "./practiceScoring.js";
import { deterministicOrder } from "./practiceQuestions.js";
import { inheritNodeResolution } from "./curationContracts.js";

export const PRACTICE_SESSION_VERSION = "context-lexicon.practice-session/1.0";
export const PRACTICE_ANSWER_VERSION = "context-lexicon.practice-answer/1.0";
export const PRACTICE_SESSION_SIZES = Object.freeze([5, 10, 20]);

function priorityForProjection(projection = {}, now) {
  if (projection.evidenceStatus === "untested") return 100;
  if (projection.nextPracticeAt && Date.parse(projection.nextPracticeAt) <= now) return 90;
  if ((projection.freshness ?? 1) < 0.7) return 80;
  return 50 - (projection.currentReadiness ?? 50) / 2;
}

function preferredFamilies(level = 0) {
  if (level <= 1) return ["recognition"];
  if (level === 2) return ["recognition", "explain"];
  if (level === 3) return ["explain", "distinction"];
  if (level === 4) return ["apply", "distinction"];
  return ["teach", "apply", "distinction"];
}

export function selectionFilter(candidate, selection = {}) {
  if (selection.kind === "nodes" && !selection.nodeIds?.includes(candidate.nodeId)) return false;
  const projection = candidate.projection ?? {};
  if (selection.kind === "node" && candidate.nodeId !== selection.value) return false;
  if (selection.kind === "due" && !(projection.nextPracticeAt && Date.parse(projection.nextPracticeAt) <= selection.now)) return false;
  if (selection.kind === "untested" && projection.evidenceStatus !== "untested") return false;
  if (selection.kind === "stale" && (projection.freshness ?? 1) >= 0.7) return false;
  if (selection.kind === "favorites" && !candidate.favorite) return false;
  if (selection.kind === "domain" && !candidate.domains?.includes(selection.value)) return false;
  if (selection.kind === "tag" && !candidate.tags?.includes(selection.value)) return false;
  if (selection.kind === "neighborhood" && !candidate.neighborhoodNodeIds?.includes(selection.value) && candidate.nodeId !== selection.value) return false;
  return true;
}

export function candidateRank(candidate, now) {
  const projection = candidate.projection ?? {};
  const preferred = preferredFamilies(projection.currentLevel ?? projection.selfLevel ?? 0);
  const mode = PRACTICE_MODES[candidate.question.mode];
  const familyBonus = preferred.includes(mode?.family) ? 30 : 0;
  const dueBonus = projection.nextPracticeAt && Date.parse(projection.nextPracticeAt) <= now ? 35 : 0;
  const untestedBonus = projection.evidenceStatus === "untested" ? 25 : 0;
  const staleBonus = (projection.freshness ?? 1) < 0.7 ? 20 : 0;
  return familyBonus + dueBonus + untestedBonus + staleBonus + priorityForProjection(projection, now);
}

export function seededTie(seed, id) {
  let hash = 2166136261;
  for (const character of `${seed}\u0000${id}`) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function createPracticeSessionPlan({ id, learnerProfileId = "learner:default", seed, size = 10, candidates = [], selection = { kind: "mixed" }, feedbackMode = "immediate", now = Date.now() }) {
  if (!id || !seed) throw new Error("A stable session id and seed are required.");
  if (!PRACTICE_SESSION_SIZES.includes(size)) throw new Error("Practice session size must be 5, 10, or 20.");
  if (!["immediate", "end-of-session"].includes(feedbackMode)) throw new Error("Choose a supported feedback mode.");
  const nowMs = typeof now === "number" ? now : Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new Error("now must be a valid timestamp.");
  const filtered = candidates.filter((candidate) => candidate?.question?.id && candidate.question.status === "active"
      && selectionFilter(candidate, { ...selection, now: nowMs }));
  if (filtered.length < size) throw new Error(`Only ${filtered.length} active Practice questions match this selection; ${size} are required.`);
  const ranked = [...filtered].sort((left, right) => candidateRank(right, nowMs) - candidateRank(left, nowMs)
    || seededTie(seed, left.question.id) - seededTie(seed, right.question.id)
    || left.question.id.localeCompare(right.question.id));
  const chosen = ranked.slice(0, size);
  const questionRefs = chosen.map((candidate, index) => {
    const optionOrder = deterministicOrder(candidate.question.options, `${seed}:question:${index}:${candidate.question.id}`, (option) => option.id).map((option) => option.id);
    return Object.freeze({ questionId: candidate.question.id, questionVersion: candidate.question.version, nodeId: candidate.question.nodeId,
      sourceDefinitionVersionId: candidate.question.sourceDefinitionVersionId, mode: candidate.question.mode, optionOrder });
  });
  return Object.freeze({
    schemaVersion: PRACTICE_SESSION_VERSION,
    id,
    learnerProfileId,
    seed,
    selection: { ...selection },
    feedbackMode,
    status: "active",
    questionRefs,
    currentIndex: 0,
    completedAnswerIds: [],
    startedAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
    completedAt: null,
    abandonedAt: null
  });
}

function sameSet(left = [], right = []) {
  const a = [...left].sort(), b = [...right].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function evaluatePracticeAnswer({ id, session, question, action = "answer", selectedOptionIds = [], confidence = null, answeredAt = new Date().toISOString() }) {
  if (!id || !session?.id || !question?.id) throw new Error("Answer, session, and question identity are required.");
  if (!["answer", "unsure", "skip"].includes(action)) throw new Error("Choose answer, unsure, or skip.");
  if (![null, "guessing", "somewhat-sure", "certain"].includes(confidence)) throw new Error("Choose a supported confidence value.");
  const ref = session.questionRefs[session.currentIndex];
  if (!ref || ref.questionId !== question.id || ref.questionVersion !== question.version || ref.nodeId !== question.nodeId || ref.sourceDefinitionVersionId !== question.sourceDefinitionVersionId) throw new Error("The answer does not match the current persisted session question.");
  const known = new Set(question.options.map((option) => option.id));
  if (!Array.isArray(selectedOptionIds) || new Set(selectedOptionIds).size !== selectedOptionIds.length || selectedOptionIds.some((idValue) => !known.has(idValue))) throw new Error("Selected option IDs must be distinct options from this question.");
  if (action !== "answer" && selectedOptionIds.length) throw new Error("Skip and I’m not sure do not carry selected options.");
  const interaction = question.interaction ?? (question.correctOptionIds.length === 1 ? "single" : "multiple");
  if (action === "answer" && (!selectedOptionIds.length || (interaction === "single" && selectedOptionIds.length !== 1)
    || (interaction === "ordering" && selectedOptionIds.length !== known.size))) throw new Error("The selection does not match this question's interaction.");
  const correct = action === "answer" ? (interaction === "ordering" ? selectedOptionIds.length === question.correctOptionIds.length && selectedOptionIds.every((value, index) => value === question.correctOptionIds[index]) : sameSet(selectedOptionIds, question.correctOptionIds)) : false;
  return Object.freeze(inheritNodeResolution({
    schemaVersion: PRACTICE_ANSWER_VERSION,
    id,
    learnerProfileId: session.learnerProfileId,
    sessionId: session.id,
    nodeId: question.nodeId,
    questionId: question.id,
    questionVersion: question.version,
    sourceDefinitionVersionId: question.sourceDefinitionVersionId,
    mode: question.mode,
    difficulty: question.difficulty,
    qualityConfidence: question.qualityConfidence,
    interaction,
    optionIds: [...ref.optionOrder],
    selectedOptionIds: [...selectedOptionIds],
    correctOptionIds: [...question.correctOptionIds],
    outcome: action === "skip" ? "skip" : action === "unsure" ? "unsure" : correct ? "correct" : "incorrect",
    confidence,
    scoringVersion: PRACTICE_SCORING_VERSION,
    answeredAt
  }, question));
}

export function advancePracticeSession(session, answer, timestamp = answer.answeredAt) {
  if (session.status !== "active") throw new Error("Only an active Practice session can advance.");
  if (answer.sessionId !== session.id) throw new Error("The answer belongs to another Practice session.");
  const completedAnswerIds = [...session.completedAnswerIds, answer.id];
  const nextIndex = session.currentIndex + 1;
  const complete = nextIndex >= session.questionRefs.length;
  return Object.freeze({ ...session, completedAnswerIds, currentIndex: nextIndex, status: complete ? "completed" : "active",
    updatedAt: timestamp, completedAt: complete ? timestamp : null });
}

export function abandonPracticeSession(session, timestamp = new Date().toISOString()) {
  if (session.status !== "active") throw new Error("Only an active Practice session can be abandoned.");
  return Object.freeze({ ...session, status: "abandoned", updatedAt: timestamp, abandonedAt: timestamp });
}
