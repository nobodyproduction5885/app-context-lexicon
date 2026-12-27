import { PROGRESS_SCHEMAS, PROGRESS_POLICY, PROGRESS_PROJECTION_VERSION } from "./progressContracts.js";
import { PRACTICE_SCORING_VERSION } from "./practiceScoring.js";
import { canonicalJson, checkSchema, fail, inspectJson } from "./dictionaryValidation.js";
import { originalCanonicalRecord } from "./curationContracts.js";
import { PROGRESS_DIAGNOSTICS_VERSION } from "./progressDiagnosticContracts.js";
import { PROGRESS_COMPARISON_VERSION } from "./progressComparisonContracts.js";
import { PROGRESS_QUALITY_VERSION } from "./progressQualityContracts.js";
import { PROGRESS_TIME_VERSION } from "./progressTimeContracts.js";

export const PROGRESS_MATERIALIZATION_VERSION = "context-lexicon.progress-materialization/1.0";
export const PROGRESS_AWARD_POLICY_VERSION = "context-lexicon.xp-policy/1.1";
export const PROGRESS_FRESHNESS_VERSION = "context-lexicon.cached-evidence-decay/1.0";
export const PROGRESS_REBUILD_LIMIT = 3_000_000;
const text = (maxLength = 512, minLength = 0) => ({ type: "string", minLength, maxLength });
const id = { ...text(512, 1), pattern: "^[^\\s\\u0000-\\u001f\\u007f]+$" };
const time = { ...text(30, 20), format: "date-time" };
const number = (minimum = 0, maximum = 1_000_000_000) => ({ type: "number", minimum, maximum });
const integer = (minimum = 0, maximum = 1_000_000_000) => ({ type: "integer", minimum, maximum });
const nullable = schema => ({ anyOf: [schema, { type: "null" }] });
const list = (items, maxItems = 100, uniqueItems = false) => ({ type: "array", items, maxItems, ...(uniqueItems ? { uniqueItems: true } : {}) });
const object = (properties, optional = []) => ({ type: "object", properties, required: Object.keys(properties).filter(k => !optional.includes(k)), additionalProperties: false });
const version = name => ({ const: "context-lexicon." + name + "/1.0" });
const settings = PROGRESS_SCHEMAS["progress-snapshot"].properties.settings;
export function progressSettings(raw = {}) {
  const clean = inspectJson(raw);
  const result = Object.fromEntries(Object.keys(settings.properties).map(key => [key, clean[key] ?? PROGRESS_POLICY[key]]));
  if (Object.keys(clean).some(key => !Object.hasOwn(result, key))) fail("PROGRESS_POLICY", "Unknown Progress setting.");
  checkSchema(result, settings);
  return result;
}
const policy = object({
  schemaVersion: version("progress-policy-record"), id, learnerProfileId: id,
  materializationVersion: { const: PROGRESS_MATERIALIZATION_VERSION },
  xpPolicyVersion: { const: PROGRESS_AWARD_POLICY_VERSION }, practiceScoringVersion: { const: PRACTICE_SCORING_VERSION },
  revision: integer(), settings, resetAt: nullable(time), resetOperationIds: list(id, 10_000, true), updatedAt: time
});
const award = object({
  ...PROGRESS_SCHEMAS["xp-ledger-entry"].properties,
  schemaVersion: version("progress-xp-award"), policyVersion: { const: PROGRESS_AWARD_POLICY_VERSION },
  points: integer(1, 20), rewardKey: text(1024, 1), daySerial: integer(-10_000_000, 10_000_000),
  timezoneOffsetMinutes: integer(-840, 840), dayBoundaryHour: integer(0, 23)
});
export const PROGRESS_DURABLE_SCHEMAS = {
  xpLedger: award,
  achievementGrants: structuredClone(PROGRESS_SCHEMAS["achievement-grant"]),
  personalRecords: structuredClone(PROGRESS_SCHEMAS["personal-record"]),
  progressPolicies: policy
};
const { ledger, ...xpSummary } = PROGRESS_SCHEMAS["progress-snapshot"].properties.xp.properties;
const { achievementCandidates, personalRecords, ...summaryProperties } = PROGRESS_SCHEMAS["progress-snapshot"].properties;
const summary = object({
  ...summaryProperties, schemaVersion: version("progress-summary"),
  materializationVersion: { const: PROGRESS_MATERIALIZATION_VERSION }, freshnessVersion: { const: PROGRESS_FRESHNESS_VERSION },
  xp: object(xpSummary), achievementCount: integer(0, 1000),
  captureToKnowledge: object({ ...PROGRESS_SCHEMAS["progress-snapshot"].properties.captureToKnowledge.properties,
    availability: { enum: ["complete", "source-identities-unavailable"] } })
});
const rowBase = { schemaVersion: version("progress-row"), id, generationId: id, learnerProfileId: id, key: text(2048, 1), sortKey: { anyOf: [text(2048), integer(-1e15, 1e15)] } };
const outcomes = { correct: integer(), incorrect: integer(), unsure: integer(), skip: integer() };
const streakFlags = { practice: { type: "boolean" }, learning: { type: "boolean" }, capture: { type: "boolean" }, "inbox-clearing": { type: "boolean" } };
const rowData = {
  "answer-source": object({
    sourceId: id, answeredAt: time, nodeId: id, questionId: id, sessionId: id, mode: text(128, 1),
    outcome: { enum: ["correct", "incorrect", "unsure", "skip"] },
    signal: nullable(number(-1, 1)), repeatSuppressed: { type: "boolean" },
    difficulty: number(0, 1), qualityConfidence: number(0, 1),
    interaction: { enum: ["single", "multiple", "ordering", "matching", "categorization"] },
    optionCount: integer(2, 12),
    confidence: nullable({ enum: ["guessing", "somewhat-sure", "certain"] }),
    scoringVersion: { const: PRACTICE_SCORING_VERSION }
  }, ["answeredAt", "nodeId", "questionId", "sessionId", "mode", "outcome", "signal", "repeatSuppressed", "difficulty", "qualityConfidence", "interaction", "optionCount", "confidence", "scoringVersion"]),
  "event-source": object({ sourceId: id }),
  capture: object({ converted: { type: "boolean" } }),
  counter: object({ count: integer(), points: integer() }),
  entry: object({ nodeId: id, glossaryEntryId: id, defined: { type: "boolean" }, eligible: { type: "boolean" }, tested: { type: "boolean" }, ready: { type: "boolean" }, readiness: number(0, 1), freshness: { enum: ["fresh", "due", "stale", "untested", "unavailable"] } }),
  domain: object({ nodeId: id, entries: integer(), eligible: integer(), tested: integer(), ready: integer(), readiness: number(0, 1_000_000) }),
  day: object({ daySerial: integer(-10_000_000, 10_000_000), xp: integer(), ...outcomes, ...streakFlags }),
  week: object({ weekSerial: integer(-10_000_000, 10_000_000), xp: integer() }),
  "diagnostic-capture": object({
    candidateId: id, createdAt: time, sourceKind: text(128, 1),
    nodeId: nullable(id), glossaryEntryId: nullable(id), identityResolved: { type: "boolean" }
  }),
  "diagnostic-capture-missing": object({ createdAt: time, sourceKind: text(128, 1) }),
  "diagnostic-entry": object({
    nodeId: id, glossaryEntryId: id, defined: { type: "boolean" }, eligible: { type: "boolean" }, hasProjection: { type: "boolean" },
    personalTags: list(text(512, 1), 250, true), canonicalTags: list(text(512, 1), 250, true),
    domains: list(text(512, 1), 250, true), evidenceStatus: { enum: ["untested", "lightly-tested", "tested", "validated"] },
    currentLevel: integer(0, 5), currentReadiness: number(0, 100), freshness: number(0, 1),
    historicalBest: nullable(integer(0, 5)), selfLevel: nullable(integer(0, 5)),
    selfLevelUpdatedAt: nullable(time), lastPracticedAt: nullable(time), nextPracticeAt: nullable(time)
  }, ["selfLevelUpdatedAt"]),
  "diagnostic-node-practice": object({ nodeId: id, firstPracticeAt: time }),
  "diagnostic-meta": object({ diagnosticsVersion: { const: PROGRESS_DIAGNOSTICS_VERSION }, captureIdentitiesUnavailable: { type: "boolean" } }),
  "comparison-self": object({ nodeId: id, occurredAt: time, selfLevel: nullable(integer(0, 5)) }),
  "comparison-definition": object({ occurredAt: time }),
  "comparison-meta": object({ comparisonVersion: { const: PROGRESS_COMPARISON_VERSION } }),
  "quality-capture": object({
    captureItemId: id, candidateId: nullable(id), createdAt: time, updatedAt: time,
    identityStatus: text(128, 1), processingStatus: text(128, 1)
  }),
  "quality-job": object({ exportedAt: time, captureItemIds: list(id, 2000, true) }),
  "quality-proposal": object({
    captureItemId: id, importedAt: time, reviewedAt: nullable(time), reviewStatus: text(128, 1), acceptedAt: nullable(time)
  }),
  "quality-question": object({
    questionId: id, nodeId: id, mode: text(128, 1), status: text(128, 1),
    qualityConfidence: number(0, 1), reviewRequired: { type: "boolean" },
    acceptedAt: nullable(time), retiredAt: nullable(time)
  }),
  "quality-prerequisite": object({
    prerequisiteNodeId: id, dependentNodeId: id,
    sources: list({ enum: ["definition", "graph"] }, 2, true)
  }),
  "quality-meta": object({ qualityVersion: { const: PROGRESS_QUALITY_VERSION } }),
  "time-domain": object({ sourceNodeId: id, domainNodeId: id }),
  "time-event": object({ occurredAt: time, nodeId: nullable(id), eventType: { enum: ["definition_accepted", "capture_created"] } }),
  "time-meta": object({ timeVersion: { const: PROGRESS_TIME_VERSION } }),
  award
};
const row = object({ ...rowBase, kind: { enum: Object.keys(rowData) }, data: { type: "object" } });
row.anyOf = Object.entries(rowData).map(([kind, data]) => object({ ...rowBase, kind: { const: kind }, data }));
const run = object({ last: nullable(integer(-10_000_000, 10_000_000)), run: integer(), best: integer() });
const accumulator = object({
  captureIdentityUnavailable: { type: "boolean" },
  uniqueCaptures: integer(), converted: integer(), defined: integer(), eligible: integer(), tested: integer(), ready: integer(),
  readiness: number(0, 1_000_000), freshness: summary.properties.freshness,
  answers: integer(), ...outcomes, signalSum: number(-1_000_000, 1_000_000), signalCount: integer(),
  modeSources: list(object({ mode: text(128, 1), sourceId: id }), 12),
  firstPracticeId: nullable(id), testedSources: list(id, 10, true), definedSources: list(id, 10, true),
  xp: integer(), weekXp: integer(), bestWeekXp: integer(), bestWeek: nullable(integer(-10_000_000, 10_000_000)),
  streaks: object(Object.fromEntries(Object.keys(streakFlags).map(k => [k, run])))
});
const cursor = nullable(object({
  schemaVersion: version("pagination-cursor"), index: text(128, 1), direction: { enum: ["next", "prev"] },
  query: text(8192), key: list({ anyOf: [text(8192), number(-1e15, 1e15)] }, 8)
}));
const job = object({
  schemaVersion: version("progress-rebuild"), id, learnerProfileId: id, startedAt: time, policy,
  materializationVersion: { const: PROGRESS_MATERIALIZATION_VERSION }, projectionVersion: { const: PROGRESS_PROJECTION_VERSION },
  sourceRevision: integer(0, Number.MAX_SAFE_INTEGER), baseGenerationId: nullable(id),
  status: { enum: ["building", "ready", "promoted", "cancelled", "stale"] },
  stage: { enum: ["captures", "entries", "quality-edges", "quality-jobs", "quality-proposals", "quality-questions", "answer-index", "event-index", "answers", "events", "ledger", "awards", "capture-summary", "days", "weeks", "ready"] },
  cursor, processed: integer(0, PROGRESS_REBUILD_LIMIT), accumulator, summary: nullable(summary)
});
const head = object({
  schemaVersion: version("progress-head"), id, learnerProfileId: id, generationId: id,
  sourceRevision: integer(0, Number.MAX_SAFE_INTEGER), policyRevision: integer(), summary
});
const revision = object({ schemaVersion: version("progress-source-revision"), id: { const: "progress:sources" }, revision: integer(0, Number.MAX_SAFE_INTEGER) });
export const PROGRESS_STORE_SCHEMAS = { ...PROGRESS_DURABLE_SCHEMAS, progressJobs: job, progressHeads: head, progressRows: row, progressMeta: revision };
const { learnerProfileId, schemaVersion, warnings, ...exportProperties } = summary.properties;
const redacted = object({
  ...exportProperties, schemaVersion: version("progress-export"), disclosure: { const: "aggregate-only" }
});
export const PROGRESS_PERSISTENCE_SCHEMAS = Object.freeze(Object.fromEntries([
  ...Object.values(PROGRESS_STORE_SCHEMAS), summary, redacted
].map(schema => {
  const name = schema.properties.schemaVersion.const.replace("context-lexicon.", "").replace("/1.0", "");
  return [name, { $schema: "https://json-schema.org/draft/2020-12/schema", $id: "https://context-lexicon.local/schemas/" + name + "-v1.schema.json", ...schema }];
})));
export function validateProgressStore(store, raw) {
  const schema = PROGRESS_STORE_SCHEMAS[store];
  if (!schema) fail("PROGRESS_STORE", "Unsupported Progress store.");
  const clean = inspectJson(raw, { maxBytes: 1_000_000, maxEntries: 50_000, maxDepth: 24 });
  checkSchema(clean, schema);
  if (clean.canonicalResolution) originalCanonicalRecord(clean);
  return clean;
}
export function redactedProgressExport(raw) {
  const clean = inspectJson(raw);
  checkSchema(clean, summary);
  const { learnerProfileId, schemaVersion, warnings, ...aggregates } = clean;
  const result = { ...aggregates, schemaVersion: "context-lexicon.progress-export/1.0", disclosure: "aggregate-only" };
  checkSchema(result, redacted);
  return result;
}
// This is a bounded local identity, not an authenticity digest. Every write
// checks the full logical key too; even a collision fails closed.
export function progressId(prefix, parts) {
  let hash = 14695981039346656037n;
  for (const char of canonicalJson(parts)) hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 1099511628211n);
  return prefix + ":" + hash.toString(16).padStart(16, "0");
}
