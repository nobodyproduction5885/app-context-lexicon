import { inspectJson, fail } from "./dictionaryValidation.js";

export const PROGRESS_COMPARISON_REQUEST_VERSION = "context-lexicon.progress-comparison-request/1.0";
export const PROGRESS_COMPARISON_VERSION = "context-lexicon.progress-comparison/1.0";

const DIMENSIONS = new Set(["personal-tag", "canonical-tag", "domain"]);
const EVIDENCE = new Set(["lightly-tested", "tested", "validated"]);

function utc(value, path) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value))
    fail("PROGRESS_COMPARISON_TIME", "Comparison periods require canonical UTC timestamps.", path);
  const parsed = Date.parse(value);
  const canonical = value.includes(".")
    ? value.replace(/\.(\d{1,3})Z$/, (_, digits) => "." + digits.padEnd(3, "0") + "Z")
    : value.replace(/Z$/, ".000Z");
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== canonical)
    fail("PROGRESS_COMPARISON_TIME", "Comparison timestamps must identify real UTC instants.", path);
  return parsed;
}

export function validateProgressComparisonRequest(raw = {}) {
  const value = inspectJson(raw, { maxBytes: 100_000, maxEntries: 5_000, maxDepth: 12 });
  const allowed = new Set(["schemaVersion","learnerProfileId","previousStartAt","previousEndAt","currentStartAt","currentEndAt","testedEvidenceThreshold","readinessTargetLevel","freshnessThreshold","dimensions"]);
  for (const key of Object.keys(value)) if (!allowed.has(key)) fail("PROGRESS_COMPARISON_REQUEST", "Unknown Progress comparison request field.", "/" + key);
  if (value.schemaVersion !== PROGRESS_COMPARISON_REQUEST_VERSION) fail("PROGRESS_COMPARISON_VERSION", "Unsupported Progress comparison request version.");
  if (typeof value.learnerProfileId !== "string" || !value.learnerProfileId) fail("PROGRESS_COMPARISON_REQUEST", "A learner profile is required.", "/learnerProfileId");
  const previousStart = utc(value.previousStartAt, "/previousStartAt"), previousEnd = utc(value.previousEndAt, "/previousEndAt");
  const currentStart = utc(value.currentStartAt, "/currentStartAt"), currentEnd = utc(value.currentEndAt, "/currentEndAt");
  if (!(previousStart < previousEnd && currentStart < currentEnd)) fail("PROGRESS_COMPARISON_RANGE", "Both comparison periods must have a positive duration.");
  if (previousEnd > currentStart) fail("PROGRESS_COMPARISON_RANGE", "Previous and current comparison periods cannot overlap.");
  if (!EVIDENCE.has(value.testedEvidenceThreshold)) fail("PROGRESS_COMPARISON_REQUEST", "Choose a supported evidence threshold.", "/testedEvidenceThreshold");
  if (!Number.isInteger(value.readinessTargetLevel) || value.readinessTargetLevel < 0 || value.readinessTargetLevel > 5)
    fail("PROGRESS_COMPARISON_REQUEST", "Readiness target must be an integer from 0 to 5.", "/readinessTargetLevel");
  if (!Number.isFinite(value.freshnessThreshold) || value.freshnessThreshold < 0 || value.freshnessThreshold > 1)
    fail("PROGRESS_COMPARISON_REQUEST", "Freshness threshold must be from 0 to 1.", "/freshnessThreshold");
  if (!Array.isArray(value.dimensions) || value.dimensions.length > 3 || new Set(value.dimensions).size !== value.dimensions.length || value.dimensions.some(item => !DIMENSIONS.has(item)))
    fail("PROGRESS_COMPARISON_REQUEST", "Comparison dimensions must be unique supported values.", "/dimensions");
  return value;
}

function finite(value, path) { if (value !== null && !Number.isFinite(value)) fail("PROGRESS_COMPARISON_RESULT", "Comparison numeric values must be finite or null.", path); }
function count(value, path) { if (!Number.isSafeInteger(value) || value < 0) fail("PROGRESS_COMPARISON_RESULT", "Comparison counts must be nonnegative safe integers.", path); }

export function validateProgressComparison(raw) {
  const value = inspectJson(raw, { maxBytes: 5_000_000, maxEntries: 150_000, maxDepth: 20 });
  if (value.schemaVersion !== PROGRESS_COMPARISON_VERSION) fail("PROGRESS_COMPARISON_VERSION", "Unsupported Progress comparison result version.");
  validateProgressComparisonRequest(value.request);
  if (value.generatedAt !== value.request.currentEndAt) fail("PROGRESS_COMPARISON_RESULT", "Comparison results are evaluated at the current period end.");
  for (const periodName of ["previousPeriod","currentPeriod"]) {
    const period=value[periodName];
    for (const field of ["xp","practiceAnswers","correct","incorrect","unsure","skip","capturesCreated","definitionsAccepted"]) count(period[field], "/" + periodName + "/" + field);
  }
  for (const field of ["eligibleEntries","readyAtStart","readyAtEnd","retained","declined","recoverableAtStart","recovered","newlyReady","improvedLevel","declinedLevel","meaningfulPracticeEntries"]) count(value.knowledge[field], "/knowledge/" + field);
  for (const field of ["retentionRate","recoveryRate"]) finite(value.knowledge[field], "/knowledge/" + field);
  if (!Array.isArray(value.groups) || value.groups.length > 10_000) fail("PROGRESS_COMPARISON_RESULT", "Comparison groups are invalid or too large.", "/groups");
  for (const [index,row] of value.groups.entries()) {
    if (!DIMENSIONS.has(row.dimension) || typeof row.key !== "string" || !row.key) fail("PROGRESS_COMPARISON_RESULT", "Comparison groups require an explicit dimension and key.", "/groups/" + index);
    for (const field of ["entries","readyAtStart","readyAtEnd","retained","declined","recoverableAtStart","recovered","newlyReady"]) count(row[field], "/groups/" + index + "/" + field);
    for (const field of ["retentionRate","recoveryRate","meanLevelDelta","meanReadinessDelta"]) finite(row[field], "/groups/" + index + "/" + field);
  }
  if (!Array.isArray(value.entries) || value.entries.length > 25_000) fail("PROGRESS_COMPARISON_RESULT", "Entry comparison rows are invalid or too large.", "/entries");
  for (const [index,row] of value.entries.entries()) {
    if (typeof row.nodeId !== "string" || !row.nodeId || typeof row.glossaryEntryId !== "string" || !row.glossaryEntryId) fail("PROGRESS_COMPARISON_RESULT", "Entry comparison identities are required.", "/entries/" + index);
    if (!["retained","declined","recovered","newly-ready","unchanged-not-ready","improved-not-ready"].includes(row.classification)) fail("PROGRESS_COMPARISON_RESULT", "Entry comparison classification is invalid.", "/entries/" + index + "/classification");
    for (const field of ["startLevel","endLevel","historicalBestAtStart"]) if (row[field] !== null && (!Number.isInteger(row[field]) || row[field] < 0 || row[field] > 5)) fail("PROGRESS_COMPARISON_RESULT", "Entry comparison levels must be null or 0-5.", "/entries/" + index + "/" + field);
    for (const field of ["startReadiness","endReadiness"]) finite(row[field], "/entries/" + index + "/" + field);
  }
  if (!Array.isArray(value.warnings) || value.warnings.length > 100 || value.warnings.some(item => typeof item !== "string" || !item)) fail("PROGRESS_COMPARISON_RESULT", "Comparison warnings are invalid.");
  return value;
}
