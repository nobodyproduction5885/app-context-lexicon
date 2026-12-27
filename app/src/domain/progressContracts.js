import { PRACTICE_SCORING_VERSION } from "./practiceScoring.js";
import { checkSchema, fail, inspectJson } from "./dictionaryValidation.js";

export const PROGRESS_VERSION = "context-lexicon.progress/1.0";
export const PROGRESS_PROJECTION_VERSION = "context-lexicon.progress-projection/1.0";
export const XP_POLICY_VERSION = "context-lexicon.xp-policy/1.0";
export const ACHIEVEMENT_RULE_VERSION = "context-lexicon.achievement-rules/1.0";

const deepFreeze = (value) => {
  for (const child of Object.values(value)) if (child && typeof child === "object") deepFreeze(child);
  return Object.freeze(value);
};

export const PROGRESS_POLICY = deepFreeze({
  schemaVersion: "context-lexicon.progress-policy/1.0",
  projectionVersion: PROGRESS_PROJECTION_VERSION,
  practiceScoringVersion: PRACTICE_SCORING_VERSION,
  testedEvidenceThreshold: "tested",
  readinessTargetLevel: 3,
  freshnessThreshold: 0.7,
  timezoneOffsetMinutes: 0,
  dayBoundaryHour: 0,
  minimumCalibrationSamples: 5,
  xp: {
    version: XP_POLICY_VERSION,
    correctPracticeBase: 10,
    definitionAccepted: 5,
    repeatedNodeDayMultipliers: [1, 0.5, 0],
    perNodeDayCap: 20
  }
});

const text = (maximum = 4096, minimum = 0) => ({ type: "string", minLength: minimum, maxLength: maximum });
const id = { ...text(512, 1), pattern: "^[^\\s\\u0000-\\u001f\\u007f]+$" };
const time = { ...text(30, 20), format: "date-time" };
const nullable = schema => ({ anyOf: [schema, { type: "null" }] });
const integer = (minimum, maximum) => ({ type: "integer", minimum, maximum });
const number = (minimum, maximum) => ({ type: "number", minimum, maximum });
const list = (items, maximum = 1000, uniqueItems = false) => ({ type: "array", items, maxItems: maximum, uniqueItems });
const object = (properties, optional = []) => ({
  type: "object",
  properties,
  required: Object.keys(properties).filter(key => !optional.includes(key)),
  additionalProperties: false
});

const ratio = nullable(number(0, 1));
const countRatio = object({ numerator: integer(0, 1_000_000), denominator: integer(0, 1_000_000), ratio });
const streak = object({
  kind: { enum: ["practice", "learning", "capture", "inbox-clearing"] },
  currentDays: integer(0, 100_000),
  bestDays: integer(0, 100_000),
  lastDaySerial: nullable(integer(-10_000_000, 10_000_000))
});
const achievement = object({
  schemaVersion: { const: "context-lexicon.achievement-grant/1.0" },
  id,
  learnerProfileId: id,
  ruleId: id,
  ruleVersion: { const: ACHIEVEMENT_RULE_VERSION },
  grantedAt: time,
  sourceIds: list(id, 10_000, true)
});
const personalRecord = object({
  schemaVersion: { const: "context-lexicon.personal-record/1.0" },
  id,
  learnerProfileId: id,
  metric: { enum: ["weekly-xp", "longest-practice-streak", "mode-diversity"] },
  value: number(0, 1_000_000_000),
  periodStart: nullable(time),
  periodEnd: nullable(time),
  recordedAt: time
});
const xpEntry = object({
  schemaVersion: { const: "context-lexicon.xp-ledger-entry/1.0" },
  id,
  learnerProfileId: id,
  sourceKind: { enum: ["practice-answer", "definition-accepted"] },
  sourceId: id,
  nodeId: nullable(id),
  occurredAt: time,
  points: integer(0, 100),
  policyVersion: { const: XP_POLICY_VERSION },
  reason: { enum: ["correct-practice", "accepted-definition"] }
});
const diagnostics = object({
  answers: integer(0, 1_000_000),
  correct: integer(0, 1_000_000),
  incorrect: integer(0, 1_000_000),
  unsure: integer(0, 1_000_000),
  skip: integer(0, 1_000_000),
  rawAccuracy: ratio,
  chanceAdjustedAccuracy: nullable(number(-1, 1)),
  modeCount: integer(0, 1000)
});
const settings = object({
  testedEvidenceThreshold: { enum: ["lightly-tested", "tested", "validated"] },
  readinessTargetLevel: integer(0, 5),
  freshnessThreshold: number(0, 1),
  timezoneOffsetMinutes: integer(-840, 840),
  dayBoundaryHour: integer(0, 23)
});
const snapshot = object({
  schemaVersion: { const: PROGRESS_VERSION },
  projectionVersion: { const: PROGRESS_PROJECTION_VERSION },
  generatedAt: time,
  learnerProfileId: id,
  settings,
  captureToKnowledge: countRatio,
  evidenceCoverage: countRatio,
  readinessCoverage: object({
    numerator: integer(0, 1_000_000),
    denominator: integer(0, 1_000_000),
    ratio,
    weightedRatio: ratio
  }),
  freshness: object({
    fresh: integer(0, 1_000_000),
    due: integer(0, 1_000_000),
    stale: integer(0, 1_000_000),
    untested: integer(0, 1_000_000),
    unavailable: integer(0, 1_000_000)
  }),
  practice: diagnostics,
  xp: object({
    total: integer(0, 1_000_000_000),
    currentWeek: integer(0, 1_000_000_000),
    ledger: list(xpEntry, 250_000)
  }),
  streaks: list(streak, 4),
  achievementCandidates: list(achievement, 1000),
  personalRecords: list(personalRecord, 1000),
  warnings: list(text(1000, 1), 100)
});

export const PROGRESS_SCHEMAS = Object.freeze({
  "progress-snapshot": snapshot,
  "xp-ledger-entry": xpEntry,
  "achievement-grant": achievement,
  "personal-record": personalRecord
});

export function validateProgress(name, raw) {
  const schema = PROGRESS_SCHEMAS[name];
  if (!schema) fail("PROGRESS_VERSION", "Unsupported Progress contract.");
  const copy = inspectJson(raw, { maxBytes: 50_000_000, maxEntries: 1_000_000, maxDepth: 24 });
  checkSchema(copy, schema);
  return copy;
}
