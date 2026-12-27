import { inspectJson, fail } from "./dictionaryValidation.js";

export const PROGRESS_DIAGNOSTICS_VERSION = "context-lexicon.progress-diagnostics/1.0";
export const PROGRESS_DIAGNOSTIC_REQUEST_VERSION = "context-lexicon.progress-diagnostic-request/1.0";

const EVIDENCE_THRESHOLDS = new Set(["lightly-tested", "tested", "validated"]);
const DIMENSIONS = new Set(["personal-tag", "canonical-tag", "domain", "capture-cohort", "capture-source", "practice-mode"]);

function timestamp(value, path) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString().slice(0, 19) !== value.slice(0, 19))
    fail("PROGRESS_DIAGNOSTIC_TIME", "Progress diagnostic ranges require UTC timestamps.", path);
  return value;
}

export function validateProgressDiagnosticRequest(raw = {}) {
  const value = inspectJson(raw, { maxBytes: 100_000, maxEntries: 5_000, maxDepth: 12 });
  const allowed = new Set(["schemaVersion", "learnerProfileId", "startAt", "endAt", "minimumCalibrationSamples", "testedEvidenceThreshold", "readinessTargetLevel", "freshnessThreshold", "dimensions"]);
  for (const key of Object.keys(value)) if (!allowed.has(key)) fail("PROGRESS_DIAGNOSTIC_REQUEST", "Unknown Progress diagnostic request field.", "/" + key);
  if (value.schemaVersion !== PROGRESS_DIAGNOSTIC_REQUEST_VERSION) fail("PROGRESS_DIAGNOSTIC_VERSION", "Unsupported Progress diagnostic request version.");
  if (typeof value.learnerProfileId !== "string" || !value.learnerProfileId) fail("PROGRESS_DIAGNOSTIC_REQUEST", "A learner profile is required.", "/learnerProfileId");
  timestamp(value.startAt, "/startAt"); timestamp(value.endAt, "/endAt");
  if (Date.parse(value.startAt) >= Date.parse(value.endAt)) fail("PROGRESS_DIAGNOSTIC_RANGE", "Progress diagnostic ranges are start-inclusive and end-exclusive with start before end.");
  if (!Number.isInteger(value.minimumCalibrationSamples) || value.minimumCalibrationSamples < 3 || value.minimumCalibrationSamples > 1000)
    fail("PROGRESS_DIAGNOSTIC_REQUEST", "Calibration minimum samples must be an integer from 3 to 1000.", "/minimumCalibrationSamples");
  if (!EVIDENCE_THRESHOLDS.has(value.testedEvidenceThreshold))
    fail("PROGRESS_DIAGNOSTIC_REQUEST", "Choose a supported evidence threshold.", "/testedEvidenceThreshold");
  if (!Number.isInteger(value.readinessTargetLevel) || value.readinessTargetLevel < 0 || value.readinessTargetLevel > 5)
    fail("PROGRESS_DIAGNOSTIC_REQUEST", "Readiness target must be an integer from 0 to 5.", "/readinessTargetLevel");
  if (!Number.isFinite(value.freshnessThreshold) || value.freshnessThreshold < 0 || value.freshnessThreshold > 1)
    fail("PROGRESS_DIAGNOSTIC_REQUEST", "Freshness threshold must be from 0 to 1.", "/freshnessThreshold");
  if (!Array.isArray(value.dimensions) || value.dimensions.length > 12 || new Set(value.dimensions).size !== value.dimensions.length || value.dimensions.some(d => !DIMENSIONS.has(d)))
    fail("PROGRESS_DIAGNOSTIC_REQUEST", "Diagnostic dimensions must be unique supported values.", "/dimensions");
  return value;
}

function finite(value, path) {
  if (value !== null && !Number.isFinite(value)) fail("PROGRESS_DIAGNOSTIC_RESULT", "A diagnostic numeric value must be finite or null.", path);
}
function count(value, path) {
  if (!Number.isSafeInteger(value) || value < 0) fail("PROGRESS_DIAGNOSTIC_RESULT", "A diagnostic count must be a nonnegative safe integer.", path);
}
function rows(value, path) {
  if (!Array.isArray(value) || value.length > 10_000) fail("PROGRESS_DIAGNOSTIC_RESULT", "A diagnostic table is invalid or too large.", path);
}

export function validateProgressDiagnostics(raw) {
  const value = inspectJson(raw, { maxBytes: 10_000_000, maxEntries: 250_000, maxDepth: 20 });
  if (value.schemaVersion !== PROGRESS_DIAGNOSTICS_VERSION) fail("PROGRESS_DIAGNOSTIC_VERSION", "Unsupported Progress diagnostic result version.");
  validateProgressDiagnosticRequest(value.request);
  if (value.generatedAt !== value.request.endAt) fail("PROGRESS_DIAGNOSTIC_RESULT", "Reference diagnostics are evaluated exactly at the request end.", "/generatedAt");
  for (const key of ["captureCohorts", "captureSources", "personalTags", "canonicalTags", "domains", "practiceModes", "calibrationGroups"]) rows(value[key], "/" + key);
  const expectedKeys = ["schemaVersion","request","generatedAt","captureCohorts","captureSources","personalTags","canonicalTags","domains","practiceModes","calibration","calibrationGroups","warnings"];
  if (Object.keys(value).some(key => !expectedKeys.includes(key))) fail("PROGRESS_DIAGNOSTIC_RESULT", "Unknown Progress diagnostic result field.");

  for (const [index, row] of value.captureCohorts.entries()) {
    if (typeof row.key !== "string" || !/^\d{4}-\d{2}$/.test(row.key)) fail("PROGRESS_DIAGNOSTIC_RESULT", "Capture cohort keys use YYYY-MM.", "/captureCohorts/" + index);
    for (const field of ["captured","identityResolved","defined","firstPracticeEvidence","currentlyFresh"]) count(row[field], "/captureCohorts/" + index + "/" + field);
  }
  for (const [index,row] of value.captureSources.entries()) {
    if (typeof row.key !== "string" || !row.key) fail("PROGRESS_DIAGNOSTIC_RESULT", "Capture source keys cannot be empty.", "/captureSources/" + index + "/key");
    for (const field of ["captured","identityResolved","defined","firstPracticeEvidence","currentlyFresh"]) count(row[field], "/captureSources/" + index + "/" + field);
  }
  for (const table of ["personalTags","canonicalTags","domains"]) for (const [index,row] of value[table].entries()) {
    if (typeof row.key !== "string" || !row.key) fail("PROGRESS_DIAGNOSTIC_RESULT", "Diagnostic group keys cannot be empty.", "/" + table + "/" + index + "/key");
    for (const field of ["entries","eligible","tested","ready"]) count(row[field], "/" + table + "/" + index + "/" + field);
    finite(row.readiness, "/" + table + "/" + index + "/readiness");
  }
  for (const [index,row] of value.practiceModes.entries()) {
    if (typeof row.key !== "string" || !row.key) fail("PROGRESS_DIAGNOSTIC_RESULT", "Practice mode keys cannot be empty.", "/practiceModes/" + index + "/key");
    for (const field of ["answers","correct","incorrect","unsure","skip"]) count(row[field], "/practiceModes/" + index + "/" + field);
    finite(row.rawAccuracy, "/practiceModes/" + index + "/rawAccuracy");
    finite(row.chanceAdjustedAccuracy, "/practiceModes/" + index + "/chanceAdjustedAccuracy");
  }
  for (const [index, calibration] of value.calibrationGroups.entries()) {
    if (!["personal-tag","domain"].includes(calibration.dimension) || typeof calibration.key !== "string" || !calibration.key)
      fail("PROGRESS_DIAGNOSTIC_RESULT", "Calibration groups require an explicit dimension and key.", "/calibrationGroups/" + index);
  }
  for (const calibration of [value.calibration, ...value.calibrationGroups]) {
    if (!["sufficient","insufficient-data"].includes(calibration.status)) fail("PROGRESS_DIAGNOSTIC_RESULT", "Calibration status is invalid.");
    count(calibration.sampleSize, "/calibration/sampleSize");
    for (const field of ["meanGap","meanAbsoluteGap","confidenceLow","confidenceHigh"]) finite(calibration[field], "/calibration/" + field);
    if (!["overestimated","underestimated","balanced","insufficient-data"].includes(calibration.direction)) fail("PROGRESS_DIAGNOSTIC_RESULT", "Calibration direction is invalid.");
  }
  if (!Array.isArray(value.warnings) || value.warnings.length > 100 || value.warnings.some(x => typeof x !== "string" || !x))
    fail("PROGRESS_DIAGNOSTIC_RESULT", "Diagnostic warnings are invalid.");
  return value;
}
