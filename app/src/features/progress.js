import { button, downloadFilename, escapeHtml, formatDate, formatNumber, formatPercent, pageHeader } from "../ui/components.js";
import { downloadJson } from "../data/export.js";
import { confirmDialog } from "../ui/dialog.js";

const LEARNER = "learner:default";
const PAGE_SIZE = 25;
const DIAGNOSTIC_PAGE_SIZE = 25;
const COMPARISON_PAGE_SIZE = 25;
const QUALITY_PAGE_SIZE = 25;
const QUALITY_REVIEW_OPTIONS = Object.freeze({
  questionReviewCandidates: [
    ["all", "All question-review reasons"],
    ["review-required", "Marked for review"],
    ["low-construction-confidence", "Low construction confidence"],
    ["low-observed-accuracy", "Low observed accuracy"],
    ["high-unsure-rate", "High unsure rate"]
  ],
  prerequisites: [
    ["all", "All prerequisite classifications"],
    ["dependent-ready-prerequisite-gap", "Dependent ready, prerequisite gap"],
    ["prerequisite-unavailable", "Prerequisite unavailable"],
    ["prerequisite-ready-dependent-not-ready", "Prerequisite ready, dependent not ready"],
    ["both-not-ready", "Neither ready"],
    ["both-ready", "Both ready"]
  ]
});
const COMPARISON_DIMENSIONS = Object.freeze([
  ["personal-tag", "Personal tags"],
  ["canonical-tag", "Canonical tags"],
  ["domain", "Domains"]
]);
const DIAGNOSTIC_DIMENSIONS = Object.freeze([
  ["capture-cohort", "Capture cohorts"],
  ["capture-source", "Capture sources"],
  ["personal-tag", "Personal tags"],
  ["canonical-tag", "Canonical tags"],
  ["domain", "Domains"],
  ["practice-mode", "Practice modes"]
]);
export function progressDiagnosticRange(generatedAt, lookback = "90") {
  const end = Date.parse(generatedAt);
  if (!Number.isFinite(end)) throw new Error("Diagnostics require a valid active projection timestamp.");
  const days = lookback === "all" ? null : Number(lookback);
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new Error("Choose a supported diagnostic lookback.");
  const start = days === null ? 0 : Math.max(0, end - days * 86_400_000);
  return { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() };
}

export function progressComparisonRange(generatedAt, windowDays = "30") {
  const end = Date.parse(generatedAt);
  const days = Number(windowDays);
  if (!Number.isFinite(end)) throw new Error("Comparisons require a valid active projection timestamp.");
  if (!Number.isInteger(days) || ![7, 30, 90, 365].includes(days)) throw new Error("Choose a supported comparison window.");
  const duration = days * 86_400_000;
  const currentStart = end - duration;
  const previousEnd = currentStart;
  const previousStart = previousEnd - duration;
  if (previousStart < 0 || previousEnd <= previousStart || end <= currentStart) throw new Error("The active projection is too early for the selected comparison window.");
  return {
    previousStartAt: new Date(previousStart).toISOString(),
    previousEndAt: new Date(previousEnd).toISOString(),
    currentStartAt: new Date(currentStart).toISOString(),
    currentEndAt: new Date(end).toISOString()
  };
}

export function progressQualityRange(generatedAt, lookback = "90") {
  const end = Date.parse(generatedAt);
  if (!Number.isFinite(end)) throw new Error("Quality review requires a valid active projection timestamp.");
  const days = lookback === "all" ? null : Number(lookback);
  if (days !== null && ![30, 90, 365].includes(days)) throw new Error("Choose a supported quality-review lookback.");
  const start = days === null ? 0 : end - days * 86_400_000;
  if (start < 0 || end <= start) throw new Error("The active projection is too early for the selected quality-review lookback.");
  return { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() };
}
const pct = value => value === null || value === undefined ? "—" : formatPercent(value, 0);
const label = value => String(value ?? "").replaceAll("-", " ").replace(/\b\w/g, ch => ch.toUpperCase());

function metric(title, value, detail) {
  return `<article class="metric progress-metric"><span>${escapeHtml(title)}</span><strong>${escapeHtml(value)}</strong><small>${escapeHtml(detail)}</small></article>`;
}

export function progressDayLabel(serial, locale) {
  if (!Number.isInteger(serial)) return "—";
  // The serial already identifies the policy's local calendar day. Converting
  // its boundary instant through the browser timezone would shift the label.
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(serial * 86_400_000));
}

// Filter only the bounded, already-materialized detail inventory. Complete
// counts remain in the original result summary even when detail is truncated.
export function progressQualityReviewRows(quality, kind, filter = "all") {
  const options = Object.hasOwn(QUALITY_REVIEW_OPTIONS, kind) ? QUALITY_REVIEW_OPTIONS[kind] : null;
  if (!options || !options.some(([value]) => value === filter))
    throw new Error("Unsupported Progress quality-review filter.");
  const rows = quality?.[kind];
  if (!Array.isArray(rows)) throw new Error("Progress quality detail rows are unavailable.");
  return filter === "all" ? rows : rows.filter(row => kind === "questionReviewCandidates"
    ? row.reasons.includes(filter) : row.classification === filter);
}

export function progressDictionaryLink(node) {
  if (!node || typeof node.id !== "string" || !node.id ||
      node.status === "rejected" || node.kind === "domain") return null;
  return "#/dictionary?node=" + encodeURIComponent(node.id);
}

function progressConceptCell(node, fallback) {
  const title = escapeHtml(node?.canonicalLabel ?? fallback);
  const link = progressDictionaryLink(node);
  return link ? `<a href="${escapeHtml(link)}">${title}</a>` : title;
}

function qualityReviewFilterControl(state, kind) {
  const selected = state.qualityFilters?.[kind] ?? "all";
  const title = kind === "questionReviewCandidates" ? "Question review reason" : "Prerequisite classification";
  return `<label class="field progress-quality-filter"><span>${title}</span>
    <select class="select" data-progress-quality-filter="${kind}" aria-label="${title}">
      ${QUALITY_REVIEW_OPTIONS[kind].map(([value, name]) =>
        `<option value="${escapeHtml(value)}" ${selected === value ? "selected" : ""}>${escapeHtml(name)}</option>`).join("")}
    </select><span class="field-help">Filters loaded detailed rows only; no additional query.</span>
  </label>`;
}

function pager(key, page) {
  return `<div class="page-actions progress-pager">
    <button class="btn" data-progress-page="first:${key}" ${page?.nextCursor || page?.records?.length ? "" : "disabled"}>First page</button>
    <button class="btn" data-progress-page="next:${key}" ${page?.nextCursor ? "" : "disabled"}>Next page</button>
  </div>`;
}

function entryTable(page, app) {
  const nodes = new Map(app.snapshot.nodes.map(node => [node.id, node]));
  return `<div class="progress-table-wrap" tabindex="0" role="region" aria-label="Entry readiness table"><table class="data-table progress-table">
    <caption>Entry readiness — bounded page of ${page.records.length}</caption>
    <thead><tr><th scope="col">Entry</th><th scope="col">Definition</th><th scope="col">Practice</th><th scope="col">Freshness</th><th scope="col">Readiness</th></tr></thead>
    <tbody>${page.records.map(row => {
      const item = row.data, node = nodes.get(item.nodeId);
      return `<tr><th scope="row">${escapeHtml(node?.canonicalLabel ?? item.nodeId)}</th><td>${item.defined ? "Defined" : "Undefined"}</td><td>${item.eligible ? (item.tested ? "Tested" : "Eligible, below threshold") : "Not eligible"}</td><td>${escapeHtml(label(item.freshness))}</td><td>${item.eligible ? pct(item.readiness) : "—"}</td></tr>`;
    }).join("") || '<tr><td colspan="5">No entry projection rows.</td></tr>'}</tbody>
  </table></div>${pager("entry", page)}`;
}

function domainTable(page, app) {
  const nodes = new Map(app.snapshot.nodes.map(node => [node.id, node]));
  return `<div class="progress-table-wrap" tabindex="0" role="region" aria-label="Domain performance table"><table class="data-table progress-table">
    <caption>Domain performance — bounded page of ${page.records.length}</caption>
    <thead><tr><th scope="col">Domain</th><th scope="col">Entries</th><th scope="col">Eligible</th><th scope="col">Tested</th><th scope="col">Ready</th><th scope="col">Weighted readiness</th></tr></thead>
    <tbody>${page.records.map(row => {
      const item = row.data, node = nodes.get(item.nodeId);
      return `<tr><th scope="row">${escapeHtml(node?.canonicalLabel ?? item.nodeId)}</th><td>${formatNumber(item.entries)}</td><td>${formatNumber(item.eligible)}</td><td>${formatNumber(item.tested)}</td><td>${formatNumber(item.ready)}</td><td>${item.eligible ? pct(item.readiness / item.eligible) : "—"}</td></tr>`;
    }).join("") || '<tr><td colspan="6">No domain projection rows.</td></tr>'}</tbody>
  </table></div>${pager("domain", page)}`;
}

function dayTable(page) {
  return `<div class="progress-table-wrap" tabindex="0" role="region" aria-label="Daily activity table"><table class="data-table progress-table">
    <caption>Daily meaningful activity — newest page first</caption>
    <thead><tr><th scope="col">Local day</th><th scope="col">XP</th><th scope="col">Correct</th><th scope="col">Incorrect</th><th scope="col">Unsure</th><th scope="col">Skip</th><th scope="col">Meaningful activity</th></tr></thead>
    <tbody>${page.records.map(row => {
      const item = row.data;
      const active = [["Practice", item.practice], ["Learning", item.learning], ["Capture", item.capture], ["Inbox clearing", item["inbox-clearing"]]].filter(([,yes]) => yes).map(([name]) => name).join(", ") || "None";
      return `<tr><th scope="row">${escapeHtml(progressDayLabel(item.daySerial))}</th><td>${formatNumber(item.xp)}</td><td>${formatNumber(item.correct)}</td><td>${formatNumber(item.incorrect)}</td><td>${formatNumber(item.unsure)}</td><td>${formatNumber(item.skip)}</td><td>${escapeHtml(active)}</td></tr>`;
    }).join("") || '<tr><td colspan="7">No daily activity rows.</td></tr>'}</tbody>
  </table></div>${pager("day", page)}`;
}

function xpTable(page, app) {
  const nodes = new Map(app.snapshot.nodes.map(node => [node.id, node]));
  return `<div class="progress-table-wrap" tabindex="0" role="region" aria-label="Earned XP table"><table class="data-table progress-table">
    <caption>Earned XP ledger — newest page first</caption>
    <thead><tr><th scope="col">When</th><th scope="col">Evidence</th><th scope="col">Concept</th><th scope="col">XP</th></tr></thead>
    <tbody>${page.records.map(item => `<tr><th scope="row">${escapeHtml(formatDate(item.occurredAt))}</th><td>${escapeHtml(label(item.reason))}</td><td>${escapeHtml(nodes.get(item.nodeId)?.canonicalLabel ?? (item.nodeId ? "Retired or unavailable concept" : "Definition evidence"))}</td><td>+${formatNumber(item.points)}</td></tr>`).join("") || '<tr><td colspan="4">No earned XP.</td></tr>'}</tbody>
  </table></div>${pager("xp", page)}`;
}

function grantTable(page) {
  return `<div class="progress-table-wrap" tabindex="0" role="region" aria-label="Achievement grants table"><table class="data-table progress-table">
    <caption>Achievement grants — newest page first</caption>
    <thead><tr><th scope="col">Achievement</th><th scope="col">Granted</th><th scope="col">Evidence records</th><th scope="col">Rule version</th></tr></thead>
    <tbody>${page.records.map(item => `<tr><th scope="row">${escapeHtml(label(item.ruleId))}</th><td>${escapeHtml(formatDate(item.grantedAt))}</td><td>${formatNumber(item.sourceIds.length)}</td><td>${escapeHtml(item.ruleVersion)}</td></tr>`).join("") || '<tr><td colspan="4">No achievements granted.</td></tr>'}</tbody>
  </table></div>${pager("grants", page)}`;
}

function recordsTable(page) {
  return `<div class="progress-table-wrap" tabindex="0" role="region" aria-label="Personal records table"><table class="data-table progress-table">
    <caption>Personal records — local self-comparison only</caption>
    <thead><tr><th scope="col">Record</th><th scope="col">Best value</th><th scope="col">Period</th><th scope="col">Recorded</th></tr></thead>
    <tbody>${page.records.map(item => {
      const period = item.periodStart ? `${formatDate(item.periodStart)} – ${formatDate(item.periodEnd)}` : "All-time";
      return `<tr><th scope="row">${escapeHtml(label(item.metric))}</th><td>${formatNumber(item.value)}</td><td>${escapeHtml(period)}</td><td>${escapeHtml(formatDate(item.recordedAt))}</td></tr>`;
    }).join("") || '<tr><td colspan="4">No personal records yet.</td></tr>'}</tbody>
  </table></div>${pager("records", page)}`;
}

async function loadPages(repo, state) {
  const cursor = key => state.cursors[key] ?? null;
  const [entry, domain, day, xp, grants, records] = await Promise.all([
    repo.getProjectionPage("entry", { learnerProfileId: LEARNER, cursor: cursor("entry"), limit: PAGE_SIZE }),
    repo.getProjectionPage("domain", { learnerProfileId: LEARNER, cursor: cursor("domain"), limit: PAGE_SIZE }),
    repo.getProjectionPage("day", { learnerProfileId: LEARNER, cursor: cursor("day"), limit: PAGE_SIZE, direction: "prev" }),
    repo.getXpPage(LEARNER, { cursor: cursor("xp"), limit: PAGE_SIZE, direction: "prev" }),
    repo.getGrantPage(LEARNER, { cursor: cursor("grants"), limit: PAGE_SIZE, direction: "prev" }),
    repo.getPersonalRecordPage(LEARNER, { cursor: cursor("records"), limit: PAGE_SIZE })
  ]);
  return { entry, domain, day, xp, grants, records };
}

function clearDiagnostics(state) {
  state.diagnostics = null;
  state.diagnosticRequest = null;
  state.diagnosticStatus = null;
  state.diagnosticPages = {};
}

function clearComparison(state) {
  state.comparison = null;
  state.comparisonRequest = null;
  state.comparisonStatus = null;
  state.comparisonPages = {};
}

function clearQuality(state) {
  state.quality = null;
  state.qualityRequest = null;
  state.qualityStatus = null;
  state.qualityPages = {};
  state.qualityFilters = { questionReviewCandidates: "all", prerequisites: "all" };
}

function clearTimePreview(state) {
  state.timePreview = null;
  state.timeRequest = null;
  state.timeStatus = null;
  state.timePageIndex = 0;
}

function diagnosticPage(rows, key, state) {
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / DIAGNOSTIC_PAGE_SIZE));
  const index = Math.max(0, Math.min(state.diagnosticPages[key] ?? 0, pages - 1));
  state.diagnosticPages[key] = index;
  return { index, pages, total, rows: rows.slice(index * DIAGNOSTIC_PAGE_SIZE, (index + 1) * DIAGNOSTIC_PAGE_SIZE) };
}

function diagnosticPager(key, page) {
  if (page.total <= DIAGNOSTIC_PAGE_SIZE) return "";
  return `<div class="page-actions progress-pager" aria-label="${escapeHtml(label(key))} diagnostic pages">
    <button class="btn" data-progress-diagnostic-page="prev:${key}" ${page.index === 0 ? "disabled" : ""}>Previous</button>
    <span class="muted">Page ${page.index + 1} of ${page.pages} · ${formatNumber(page.total)} rows</span>
    <button class="btn" data-progress-diagnostic-page="next:${key}" ${page.index >= page.pages - 1 ? "disabled" : ""}>Next</button>
  </div>`;
}

function funnelDiagnosticTable(title, rows, key, state) {
  const page = diagnosticPage(rows, key, state);
  return `<article class="panel"><div class="panel-header"><div><h3>${escapeHtml(title)}</h3><p>Start-inclusive, end-exclusive funnel counts for unique candidate identities.</p></div></div>
    <div class="panel-body"><div class="progress-table-wrap" tabindex="0" role="region" aria-label="${escapeHtml(title)} table"><table class="data-table progress-table">
      <caption>${escapeHtml(title)} — ${formatNumber(page.total)} groups</caption>
      <thead><tr><th scope="col">Group</th><th scope="col">Captured</th><th scope="col">Identity resolved</th><th scope="col">Defined</th><th scope="col">First Practice</th><th scope="col">Currently fresh</th></tr></thead>
      <tbody>${page.rows.map(row => `<tr><th scope="row">${escapeHtml(row.key)}</th><td>${formatNumber(row.captured)}</td><td>${formatNumber(row.identityResolved)}</td><td>${formatNumber(row.defined)}</td><td>${formatNumber(row.firstPracticeEvidence)}</td><td>${formatNumber(row.currentlyFresh)}</td></tr>`).join("") || '<tr><td colspan="6">No matching funnel groups in this range.</td></tr>'}</tbody>
    </table></div>${diagnosticPager(key, page)}</div></article>`;
}

function knowledgeDiagnosticTable(title, rows, key, state) {
  const page = diagnosticPage(rows, key, state);
  return `<article class="panel"><div class="panel-header"><div><h3>${escapeHtml(title)}</h3><p>Coverage and readiness derived from the active materialized generation.</p></div></div>
    <div class="panel-body"><div class="progress-table-wrap" tabindex="0" role="region" aria-label="${escapeHtml(title)} table"><table class="data-table progress-table">
      <caption>${escapeHtml(title)} — ${formatNumber(page.total)} groups</caption>
      <thead><tr><th scope="col">Group</th><th scope="col">Entries</th><th scope="col">Eligible</th><th scope="col">Tested</th><th scope="col">Ready</th><th scope="col">Weighted readiness</th></tr></thead>
      <tbody>${page.rows.map(row => `<tr><th scope="row">${escapeHtml(row.key)}</th><td>${formatNumber(row.entries)}</td><td>${formatNumber(row.eligible)}</td><td>${formatNumber(row.tested)}</td><td>${formatNumber(row.ready)}</td><td>${pct(row.readiness)}</td></tr>`).join("") || '<tr><td colspan="6">No matching knowledge groups.</td></tr>'}</tbody>
    </table></div>${diagnosticPager(key, page)}</div></article>`;
}

function practiceDiagnosticTable(rows, state) {
  const page = diagnosticPage(rows, "practiceModes", state);
  return `<article class="panel"><div class="panel-header"><div><h3>Practice modes</h3><p>Raw and chance-adjusted outcomes inside the selected analysis range.</p></div></div>
    <div class="panel-body"><div class="progress-table-wrap" tabindex="0" role="region" aria-label="Practice mode diagnostics table"><table class="data-table progress-table">
      <caption>Practice mode diagnostics — ${formatNumber(page.total)} modes</caption>
      <thead><tr><th scope="col">Mode</th><th scope="col">Answers</th><th scope="col">Correct</th><th scope="col">Incorrect</th><th scope="col">Unsure</th><th scope="col">Skip</th><th scope="col">Raw accuracy</th><th scope="col">Chance-adjusted</th></tr></thead>
      <tbody>${page.rows.map(row => `<tr><th scope="row">${escapeHtml(label(row.key))}</th><td>${formatNumber(row.answers)}</td><td>${formatNumber(row.correct)}</td><td>${formatNumber(row.incorrect)}</td><td>${formatNumber(row.unsure)}</td><td>${formatNumber(row.skip)}</td><td>${pct(row.rawAccuracy)}</td><td>${row.chanceAdjustedAccuracy === null ? "—" : formatPercent(row.chanceAdjustedAccuracy, 0)}</td></tr>`).join("") || '<tr><td colspan="8">No Practice evidence in this range.</td></tr>'}</tbody>
    </table></div>${diagnosticPager("practiceModes", page)}</div></article>`;
}

function calibrationSummaryPanel(calibration, request) {
  if (calibration.status === "insufficient-data") {
    return `<div class="callout"><strong>Calibration: insufficient data</strong><p>${formatNumber(calibration.sampleSize)} supported samples in this range; at least ${formatNumber(request.minimumCalibrationSamples)} are required before making an over/under-estimation claim.</p></div>`;
  }
  const interval = calibration.confidenceLow === null ? "—" : `${calibration.confidenceLow.toFixed(2)} to ${calibration.confidenceHigh.toFixed(2)} levels`;
  return `<div class="callout"><strong>Calibration: ${escapeHtml(label(calibration.direction))}</strong><p>${formatNumber(calibration.sampleSize)} samples · mean self-rating gap ${calibration.meanGap.toFixed(2)} levels · mean absolute gap ${calibration.meanAbsoluteGap.toFixed(2)} · approximate 95% interval ${escapeHtml(interval)}.</p></div>`;
}

function calibrationDiagnosticTable(rows, state) {
  const page = diagnosticPage(rows, "calibrationGroups", state);
  return `<article class="panel"><div class="panel-header"><div><h3>Calibration by group</h3><p>Directional claims remain suppressed until each group reaches the configured sample floor.</p></div></div>
    <div class="panel-body"><div class="progress-table-wrap" tabindex="0" role="region" aria-label="Calibration groups table"><table class="data-table progress-table">
      <caption>Calibration groups — ${formatNumber(page.total)} groups</caption>
      <thead><tr><th scope="col">Dimension</th><th scope="col">Group</th><th scope="col">Samples</th><th scope="col">Direction</th><th scope="col">Mean gap</th><th scope="col">95% interval</th></tr></thead>
      <tbody>${page.rows.map(row => {
        const interval = row.confidenceLow === null ? "—" : `${row.confidenceLow.toFixed(2)} to ${row.confidenceHigh.toFixed(2)}`;
        return `<tr><td>${escapeHtml(label(row.dimension))}</td><th scope="row">${escapeHtml(row.key)}</th><td>${formatNumber(row.sampleSize)}</td><td>${escapeHtml(label(row.direction))}</td><td>${row.meanGap === null ? "—" : row.meanGap.toFixed(2)}</td><td>${escapeHtml(interval)}</td></tr>`;
      }).join("") || '<tr><td colspan="6">No calibration groups requested.</td></tr>'}</tbody>
    </table></div>${diagnosticPager("calibrationGroups", page)}</div></article>`;
}

function diagnosticWarningLabel(value) {
  return ({
    PROGRESS_CALIBRATION_INSUFFICIENT_DATA: "Calibration has insufficient data",
    PROGRESS_DIAGNOSTIC_CAPTURE_IDENTITIES_UNAVAILABLE: "Some capture identities are unavailable in this range",
    PROGRESS_CAPTURE_SOURCE_UNAVAILABLE: "Some capture-source metadata is unavailable in this range"
  })[value] ?? label(String(value).replaceAll("_", "-"));
}

function diagnosticsResultPanel(state) {
  if (state.diagnosticStatus === "diagnostics-unavailable") {
    return '<div class="callout warning"><strong>Diagnostics need one fresh rebuild</strong><p>This active Progress generation predates diagnostic materialization. Rebuild Progress; the app will not fall back to raw history.</p></div>';
  }
  if (state.diagnosticStatus && state.diagnosticStatus !== "ready") {
    return `<div class="callout warning"><strong>Diagnostics unavailable</strong><p>The active projection is ${escapeHtml(label(state.diagnosticStatus))}. Refresh Progress before running diagnostics.</p></div>`;
  }
  const d = state.diagnostics;
  if (!d) return '<p class="muted mb-0">Choose a lookback and groups, then run diagnostics. Diagnostic queries use only the active bounded materialized generation.</p>';
  return `<div class="stack progress-diagnostic-results">
    <p class="muted">Range: ${escapeHtml(formatDate(d.request.startAt))} through ${escapeHtml(formatDate(d.request.endAt))} (end exclusive) · tested threshold ${escapeHtml(d.request.testedEvidenceThreshold)} · readiness level ${formatNumber(d.request.readinessTargetLevel)}+.</p>
    ${calibrationSummaryPanel(d.calibration, d.request)}
    ${d.warnings.length ? `<div class="callout warning"><strong>Diagnostic caveats</strong><ul>${d.warnings.map(item => `<li>${escapeHtml(diagnosticWarningLabel(item))}</li>`).join("")}</ul></div>` : ""}
    ${d.captureCohorts.length ? funnelDiagnosticTable("Capture cohorts", d.captureCohorts, "captureCohorts", state) : ""}
    ${d.captureSources.length ? funnelDiagnosticTable("Capture sources", d.captureSources, "captureSources", state) : ""}
    ${d.personalTags.length ? knowledgeDiagnosticTable("Personal tags", d.personalTags, "personalTags", state) : ""}
    ${d.canonicalTags.length ? knowledgeDiagnosticTable("Canonical tags", d.canonicalTags, "canonicalTags", state) : ""}
    ${d.domains.length ? knowledgeDiagnosticTable("Domains", d.domains, "domains", state) : ""}
    ${d.practiceModes.length ? practiceDiagnosticTable(d.practiceModes, state) : ""}
    ${d.calibrationGroups.length ? calibrationDiagnosticTable(d.calibrationGroups, state) : ""}
  </div>`;
}

function diagnosticsPanel(summary, state) {
  const selected = new Set(state.diagnosticDimensions);
  const dimensionControls = DIAGNOSTIC_DIMENSIONS.map(([value, name]) =>
    `<label><input type="checkbox" name="diagnosticDimension" value="${value}" ${selected.has(value) ? "checked" : ""}/> <span>${escapeHtml(name)}</span></label>`).join("");
  return `<article class="panel" aria-labelledby="progress-diagnostics-title">
    <div class="panel-header"><div><h2 id="progress-diagnostics-title" tabindex="-1">Diagnostic analysis</h2><p>Run bounded cohort, tag, domain, Practice-mode and calibration analysis from the active materialized generation.</p></div></div>
    <div class="panel-body stack">
      <form id="progress-diagnostics-form" class="stack">
        <div class="form-grid-3">
          <label class="field"><span>Lookback ending at projection</span><select class="select" name="lookback" ${state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning ? "disabled" : ""}>
            ${[["30","30 days"],["90","90 days"],["365","1 year"],["all","All local history"]].map(([value,name]) => `<option value="${value}" ${state.diagnosticLookback === value ? "selected" : ""}>${name}</option>`).join("")}
          </select><span class="field-help">The active projection timestamp is the exact exclusive range end.</span></label>
          <label class="field"><span>Calibration minimum samples</span><input class="input" type="number" name="minimumCalibrationSamples" min="3" max="1000" step="1" required value="${escapeHtml(state.diagnosticMinimumSamples)}" ${state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning ? "disabled" : ""}/><span class="field-help">No directional claim is shown below this sample count.</span></label>
          <div class="field"><span>Projection time</span><strong>${escapeHtml(formatDate(summary.generatedAt))}</strong><span class="field-help">Diagnostics cannot extend beyond this generation.</span></div>
        </div>
        <fieldset class="progress-diagnostic-dimensions" ${state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning ? "disabled" : ""}><legend>Grouped tables</legend>${dimensionControls}</fieldset>
        <div class="page-actions"><button class="btn btn-primary" type="submit" ${state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning ? "disabled" : ""}>${state.diagnosticRunning ? "Running diagnostics…" : "Run diagnostics"}</button></div>
      </form>
      <p id="progress-diagnostics-status" class="muted mb-0" role="status" aria-live="polite">${state.diagnosticRunning ? "Running bounded local diagnostics…" : state.diagnosticStatus === "ready" ? "Diagnostic results are available below." : state.diagnosticStatus === "diagnostics-unavailable" ? "Diagnostics require one fresh Progress rebuild." : "Diagnostics run only when requested."}</p>
      <div class="progress-diagnostics-output">${diagnosticsResultPanel(state)}</div>
    </div>
  </article>`;
}

function comparisonPage(rows, key, state) {
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / COMPARISON_PAGE_SIZE));
  const index = Math.max(0, Math.min(state.comparisonPages[key] ?? 0, pages - 1));
  state.comparisonPages[key] = index;
  return { index, pages, total, rows: rows.slice(index * COMPARISON_PAGE_SIZE, (index + 1) * COMPARISON_PAGE_SIZE) };
}

function comparisonPager(key, page) {
  if (page.total <= COMPARISON_PAGE_SIZE) return "";
  return `<div class="page-actions progress-pager" aria-label="${escapeHtml(label(key))} comparison pages">
    <button class="btn" data-progress-comparison-page="prev:${key}" ${page.index === 0 ? "disabled" : ""}>Previous</button>
    <span class="muted">Page ${page.index + 1} of ${page.pages} · ${formatNumber(page.total)} rows</span>
    <button class="btn" data-progress-comparison-page="next:${key}" ${page.index >= page.pages - 1 ? "disabled" : ""}>Next</button>
  </div>`;
}

function signedCount(value) {
  return value > 0 ? "+" + formatNumber(value) : formatNumber(value);
}

function periodComparisonTable(comparison) {
  const previous = comparison.previousPeriod, current = comparison.currentPeriod;
  const rows = [
    ["XP", "xp"],
    ["Practice answers", "practiceAnswers"],
    ["Correct", "correct"],
    ["Incorrect", "incorrect"],
    ["Unsure", "unsure"],
    ["Skip", "skip"],
    ["Captures created", "capturesCreated"],
    ["Definitions accepted", "definitionsAccepted"]
  ];
  return `<article class="panel"><div class="panel-header"><div><h3>Period activity</h3><p>Equal-length adjacent periods; all boundaries are start-inclusive and end-exclusive.</p></div></div>
    <div class="panel-body"><div class="progress-table-wrap" tabindex="0" role="region" aria-label="Period activity comparison table"><table class="data-table progress-table">
      <caption>Previous versus current period activity</caption>
      <thead><tr><th scope="col">Measure</th><th scope="col">Previous</th><th scope="col">Current</th><th scope="col">Change</th></tr></thead>
      <tbody>${rows.map(([name,key]) => `<tr><th scope="row">${escapeHtml(name)}</th><td>${formatNumber(previous[key])}</td><td>${formatNumber(current[key])}</td><td>${signedCount(current[key]-previous[key])}</td></tr>`).join("")}</tbody>
    </table></div></div></article>`;
}

function comparisonGroupTable(rows, state) {
  const page = comparisonPage(rows, "groups", state);
  return `<article class="panel"><div class="panel-header"><div><h3>Retention and recovery by group</h3><p>Current personal tags, canonical tags and domains; each entry contributes at most once per group.</p></div></div>
    <div class="panel-body"><div class="progress-table-wrap" tabindex="0" role="region" aria-label="Retention and recovery group comparison table"><table class="data-table progress-table">
      <caption>Group comparisons — ${formatNumber(page.total)} groups</caption>
      <thead><tr><th scope="col">Dimension</th><th scope="col">Group</th><th scope="col">Entries</th><th scope="col">Ready start</th><th scope="col">Ready end</th><th scope="col">Retained</th><th scope="col">Declined</th><th scope="col">Recoverable</th><th scope="col">Recovered</th><th scope="col">Newly ready</th><th scope="col">Retention</th><th scope="col">Recovery</th><th scope="col">Mean level Δ</th><th scope="col">Mean readiness Δ</th></tr></thead>
      <tbody>${page.rows.map(row => `<tr><td>${escapeHtml(label(row.dimension))}</td><th scope="row">${escapeHtml(row.key)}</th><td>${formatNumber(row.entries)}</td><td>${formatNumber(row.readyAtStart)}</td><td>${formatNumber(row.readyAtEnd)}</td><td>${formatNumber(row.retained)}</td><td>${formatNumber(row.declined)}</td><td>${formatNumber(row.recoverableAtStart)}</td><td>${formatNumber(row.recovered)}</td><td>${formatNumber(row.newlyReady)}</td><td>${pct(row.retentionRate)}</td><td>${pct(row.recoveryRate)}</td><td>${row.meanLevelDelta === null ? "—" : row.meanLevelDelta.toFixed(2)}</td><td>${row.meanReadinessDelta === null ? "—" : formatPercent(row.meanReadinessDelta, 0)}</td></tr>`).join("") || '<tr><td colspan="14">No comparison groups requested.</td></tr>'}</tbody>
    </table></div>${comparisonPager("groups", page)}</div></article>`;
}

function comparisonEntryTable(rows, state, app) {
  const page = comparisonPage(rows, "entries", state);
  const nodes = new Map(app.snapshot.nodes.map(node => [node.id, node]));
  return `<article class="panel"><div class="panel-header"><div><h3>Entry changes</h3><p>Per-entry classifications use the current Practice-eligible curriculum and authoritative historical Practice scoring.</p></div></div>
    <div class="panel-body"><div class="progress-table-wrap" tabindex="0" role="region" aria-label="Entry retention and recovery comparison table"><table class="data-table progress-table">
      <caption>Entry comparisons — ${formatNumber(page.total)} entries</caption>
      <thead><tr><th scope="col">Entry</th><th scope="col">Classification</th><th scope="col">Start level</th><th scope="col">End level</th><th scope="col">Historical best at start</th><th scope="col">Start readiness</th><th scope="col">End readiness</th><th scope="col">Readiness Δ</th></tr></thead>
      <tbody>${page.rows.map(row => {
        const name = nodes.get(row.nodeId)?.canonicalLabel ?? row.nodeId;
        return `<tr><th scope="row">${progressConceptCell(nodes.get(row.nodeId), row.nodeId)}</th><td>${escapeHtml(label(row.classification))}</td><td>${row.startLevel === null ? "—" : formatNumber(row.startLevel)}</td><td>${row.endLevel === null ? "—" : formatNumber(row.endLevel)}</td><td>${row.historicalBestAtStart === null ? "—" : formatNumber(row.historicalBestAtStart)}</td><td>${pct(row.startReadiness)}</td><td>${pct(row.endReadiness)}</td><td>${formatPercent(row.endReadiness-row.startReadiness,0)}</td></tr>`;
      }).join("") || '<tr><td colspan="8">No Practice-eligible entries in the current curriculum.</td></tr>'}</tbody>
    </table></div>${comparisonPager("entries", page)}</div></article>`;
}

function comparisonWarningLabel(value) {
  return ({
    PROGRESS_COMPARISON_SELF_HISTORY_UNAVAILABLE: "Some historical self-assessment could not be reconstructed; future self-ratings were not used"
  })[value] ?? label(String(value).replaceAll("_", "-"));
}

function comparisonResultPanel(state, app) {
  if (state.comparisonStatus === "comparison-unavailable") {
    return '<div class="callout warning"><strong>Comparisons need one fresh rebuild</strong><p>This active Progress generation predates comparison materialization. Rebuild Progress; the app will not fall back to raw history.</p></div>';
  }
  if (state.comparisonStatus && state.comparisonStatus !== "ready") {
    return `<div class="callout warning"><strong>Comparisons unavailable</strong><p>The active projection is ${escapeHtml(label(state.comparisonStatus))}. Refresh Progress before comparing periods.</p></div>`;
  }
  const comparison = state.comparison;
  if (!comparison) return '<p class="muted mb-0">Choose a period length and optional grouping dimensions, then compare. Queries use only bounded materialized Progress evidence.</p>';
  const k = comparison.knowledge;
  return `<div class="stack progress-comparison-results">
    <p class="muted">Previous: ${escapeHtml(formatDate(comparison.request.previousStartAt))} through ${escapeHtml(formatDate(comparison.request.previousEndAt))} · Current: ${escapeHtml(formatDate(comparison.request.currentStartAt))} through ${escapeHtml(formatDate(comparison.request.currentEndAt))} (ends exclusive).</p>
    <section class="metric-grid progress-summary" aria-label="Retention and recovery summary">
      ${metric("Retention", pct(k.retentionRate), `${formatNumber(k.retained)} retained / ${formatNumber(k.readyAtStart)} ready at period start`)}
      ${metric("Recovery", pct(k.recoveryRate), `${formatNumber(k.recovered)} recovered / ${formatNumber(k.recoverableAtStart)} recoverable at period start`)}
      ${metric("Ready now", formatNumber(k.readyAtEnd), `${formatNumber(k.readyAtStart)} ready at start · ${formatNumber(k.declined)} declined`)}
      ${metric("Newly ready", formatNumber(k.newlyReady), "Became ready without meeting the recovery-history condition")}
      ${metric("Level improvement", formatNumber(k.improvedLevel), `${formatNumber(k.declinedLevel)} entries declined in current level`)}
      ${metric("Meaningful Practice", formatNumber(k.meaningfulPracticeEntries), `${formatNumber(k.eligibleEntries)} currently Practice-eligible entries`)}
    </section>
    ${comparison.warnings.length ? `<div class="callout warning"><strong>Comparison caveats</strong><ul>${comparison.warnings.map(item => `<li>${escapeHtml(comparisonWarningLabel(item))}</li>`).join("")}</ul></div>` : ""}
    ${periodComparisonTable(comparison)}
    ${comparison.groups.length ? comparisonGroupTable(comparison.groups, state) : ""}
    ${comparisonEntryTable(comparison.entries, state, app)}
  </div>`;
}

function comparisonPanel(summary, state, app) {
  const selected = new Set(state.comparisonDimensions);
  const dimensions = COMPARISON_DIMENSIONS.map(([value,name]) =>
    `<label><input type="checkbox" name="comparisonDimension" value="${value}" ${selected.has(value) ? "checked" : ""}/> <span>${escapeHtml(name)}</span></label>`).join("");
  return `<article class="panel" aria-labelledby="progress-comparison-title">
    <div class="panel-header"><div><h2 id="progress-comparison-title" tabindex="-1">Period comparison</h2><p>Compare adjacent equal-length periods and distinguish retained, declined, recovered and newly ready knowledge.</p></div></div>
    <div class="panel-body stack">
      <form id="progress-comparison-form" class="stack">
        <div class="form-grid-3">
          <label class="field"><span>Period length</span><select class="select" name="comparisonWindow" ${state.running || state.comparisonRunning || state.diagnosticRunning || state.qualityRunning || state.timeRunning ? "disabled" : ""}>
            ${[["7","7 days"],["30","30 days"],["90","90 days"],["365","1 year"]].map(([value,name]) => `<option value="${value}" ${state.comparisonWindow === value ? "selected" : ""}>${name}</option>`).join("")}
          </select><span class="field-help">The current period ends exactly at the active projection; the previous period is immediately before it.</span></label>
          <div class="field"><span>Evidence threshold</span><strong>${escapeHtml(summary.settings.testedEvidenceThreshold)}</strong><span class="field-help">Recovery history must meet this evidence threshold.</span></div>
          <div class="field"><span>Readiness rule</span><strong>Level ${formatNumber(summary.settings.readinessTargetLevel)}+ and fresh</strong><span class="field-help">Uses the same current Progress readiness policy.</span></div>
        </div>
        <fieldset class="progress-diagnostic-dimensions progress-comparison-dimensions" ${state.running || state.comparisonRunning || state.diagnosticRunning || state.qualityRunning || state.timeRunning ? "disabled" : ""}><legend>Grouped comparison tables</legend>${dimensions}</fieldset>
        <div class="page-actions"><button class="btn btn-primary" type="submit" ${state.running || state.comparisonRunning || state.diagnosticRunning || state.qualityRunning || state.timeRunning ? "disabled" : ""}>${state.comparisonRunning ? "Comparing…" : "Compare periods"}</button></div>
      </form>
      <p id="progress-comparison-status" class="muted mb-0" role="status" aria-live="polite">${state.comparisonRunning ? "Running bounded local comparison…" : state.comparisonStatus === "ready" ? "Comparison results are available below." : state.comparisonStatus === "comparison-unavailable" ? "Comparisons require one fresh Progress rebuild." : "Comparisons run only when requested."}</p>
      <div class="progress-comparison-output">${comparisonResultPanel(state, app)}</div>
    </div>
  </article>`;
}


function qualityPage(rows, key, state) {
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / QUALITY_PAGE_SIZE));
  const index = Math.max(0, Math.min(state.qualityPages[key] ?? 0, pages - 1));
  state.qualityPages[key] = index;
  return { index, pages, total, rows: rows.slice(index * QUALITY_PAGE_SIZE, (index + 1) * QUALITY_PAGE_SIZE) };
}

function qualityPager(key, page) {
  if (page.total <= QUALITY_PAGE_SIZE) return "";
  return `<div class="page-actions progress-pager" aria-label="${escapeHtml(label(key))} quality-review pages">
    <button class="btn" data-progress-quality-page="prev:${key}" ${page.index === 0 ? "disabled" : ""}>Previous</button>
    <span class="muted">Page ${page.index + 1} of ${page.pages} · ${formatNumber(page.total)} rows</span>
    <button class="btn" data-progress-quality-page="next:${key}" ${page.index >= page.pages - 1 ? "disabled" : ""}>Next</button>
  </div>`;
}

function qualityDuration(value) {
  if (value === null || value === undefined) return "—";
  if (value < 1000) return Math.round(value) + " ms";
  if (value < 60_000) return (value / 1000).toFixed(value < 10_000 ? 1 : 0) + " s";
  if (value < 3_600_000) return (value / 60_000).toFixed(value < 600_000 ? 1 : 0) + " min";
  if (value < 86_400_000) return (value / 3_600_000).toFixed(value < 36_000_000 ? 1 : 0) + " hr";
  return (value / 86_400_000).toFixed(value < 864_000_000 ? 1 : 0) + " days";
}

function qualityReasonLabel(value) {
  return ({
    "review-required": "Marked for review",
    "low-construction-confidence": "Low construction confidence",
    "low-observed-accuracy": "Low observed accuracy",
    "high-unsure-rate": "High unsure rate"
  })[value] ?? label(value);
}

function qualityWarningLabel(value) {
  return ({
    PROGRESS_QUALITY_CAPTURE_IDENTITY_UNAVAILABLE: "Some capture identities were unavailable; repeat-delivery counts exclude them",
    PROGRESS_QUALITY_CAPTURE_STATE_HISTORY_UNAVAILABLE: "Some capture states changed after this range; future state was not projected backward"
  })[value] ?? label(String(value).replaceAll("_", "-"));
}

function processingStateTable(processing) {
  return `<article class="panel"><div class="panel-header"><div><h3>Processing states</h3><p>Current state is shown only when that state was already known before the analysis end.</p></div></div>
    <div class="panel-body"><div class="progress-table-wrap" tabindex="0" role="region" aria-label="Processing quality states table"><table class="data-table progress-table">
      <caption>Known processing states — ${formatNumber(processing.stateKnownCaptures)} of ${formatNumber(processing.captures)} captures</caption>
      <thead><tr><th scope="col">State</th><th scope="col">Captures</th></tr></thead>
      <tbody>${processing.states.map(row => `<tr><th scope="row">${escapeHtml(label(row.key))}</th><td>${formatNumber(row.count)}</td></tr>`).join("") || '<tr><th scope="row">No known capture states in this range</th><td>0</td></tr>'}</tbody>
    </table></div></div></article>`;
}

function processingLatencyTable(processing) {
  return `<article class="panel"><div class="panel-header"><div><h3>Processing latency</h3><p>Only observed milestones after capture and before the exclusive range end are included.</p></div></div>
    <div class="panel-body"><div class="progress-table-wrap" tabindex="0" role="region" aria-label="Processing quality latency table"><table class="data-table progress-table">
      <caption>Capture-to-stage latency</caption>
      <thead><tr><th scope="col">Stage</th><th scope="col">Samples</th><th scope="col">Median</th><th scope="col">P90</th></tr></thead>
      <tbody>${processing.latencies.map(row => `<tr><th scope="row">${escapeHtml(label(row.stage))}</th><td>${formatNumber(row.samples)}</td><td>${escapeHtml(qualityDuration(row.medianMs))}</td><td>${escapeHtml(qualityDuration(row.p90Ms))}</td></tr>`).join("")}</tbody>
    </table></div></div></article>`;
}

function questionReviewTable(quality, state, app) {
  const matching = progressQualityReviewRows(quality, "questionReviewCandidates",
    state.qualityFilters?.questionReviewCandidates ?? "all");
  const page = qualityPage(matching, "questionReviewCandidates", state);
  const nodes = new Map(app.snapshot.nodes.map(node => [node.id, node]));
  return `<article class="panel"><div class="panel-header"><div><h3>Question review candidates</h3><p>These are review signals only. Learner outcomes never retire or rewrite a question automatically.</p></div></div>
    <div class="panel-body stack-sm">
      ${quality.questionReviewCandidatesTruncated ? `<div class="callout warning"><strong>Detail capped</strong><p>Showing the first 10,000 deterministically sorted candidates; summary counts remain complete.</p></div>` : ""}
      ${qualityReviewFilterControl(state, "questionReviewCandidates")}
      <p class="muted mb-0">${formatNumber(matching.length)} of ${formatNumber(quality.questionReviewCandidates.length)} loaded detail rows match · ${formatNumber(quality.questionReviewSummary.candidates)} total candidates in the unfiltered summary.${quality.questionReviewCandidatesTruncated ? " Detail was capped before filtering." : ""}</p>
      <div class="progress-table-wrap" tabindex="0" role="region" aria-label="Question quality review table"><table class="data-table progress-table">
        <caption>Question review — ${formatNumber(page.total)} matching loaded rows / ${formatNumber(quality.questionReviewSummary.candidates)} total candidates</caption>
        <thead><tr><th scope="col">Question</th><th scope="col">Concept</th><th scope="col">Mode</th><th scope="col">Status</th><th scope="col">Construction confidence</th><th scope="col">Answers</th><th scope="col">Scored</th><th scope="col">Sessions</th><th scope="col">Raw accuracy</th><th scope="col">Chance-adjusted</th><th scope="col">Unsure rate</th><th scope="col">Review reasons</th></tr></thead>
        <tbody>${page.rows.map(row => `<tr><th scope="row">${escapeHtml(row.questionId)}</th><td>${progressConceptCell(nodes.get(row.nodeId), row.nodeId)}</td><td>${escapeHtml(label(row.mode))}</td><td>${escapeHtml(label(row.status))}</td><td>${formatPercent(row.qualityConfidence,0)}</td><td>${formatNumber(row.answers)}</td><td>${formatNumber(row.scored)}</td><td>${formatNumber(row.distinctSessions)}</td><td>${pct(row.rawAccuracy)}</td><td>${row.chanceAdjustedAccuracy === null ? "—" : formatPercent(row.chanceAdjustedAccuracy,0)}</td><td>${pct(row.unsureRate)}</td><td>${escapeHtml(row.reasons.map(qualityReasonLabel).join("; "))}</td></tr>`).join("") || '<tr><th scope="row" colspan="12">No loaded question-review rows match this filter.</th></tr>'}</tbody>
      </table></div>
      ${qualityPager("questionReviewCandidates", page)}
    </div></article>`;
}

function prerequisiteReviewTable(quality, state, app) {
  const matching = progressQualityReviewRows(quality, "prerequisites",
    state.qualityFilters?.prerequisites ?? "all");
  const page = qualityPage(matching, "prerequisites", state);
  const nodes = new Map(app.snapshot.nodes.map(node => [node.id, node]));
  return `<article class="panel"><div class="panel-header"><div><h3>Prerequisite review signals</h3><p>These classifications describe current evidence only; they do not prove causality or mutate graph relationships.</p></div></div>
    <div class="panel-body stack-sm">
      ${quality.prerequisitesTruncated ? `<div class="callout warning"><strong>Detail capped</strong><p>Showing the first 25,000 deterministically sorted relationships; summary counts remain complete.</p></div>` : ""}
      ${qualityReviewFilterControl(state, "prerequisites")}
      <p class="muted mb-0">${formatNumber(matching.length)} of ${formatNumber(quality.prerequisites.length)} loaded detail rows match · ${formatNumber(quality.prerequisiteSummary.relationships)} total relationships in the unfiltered summary.${quality.prerequisitesTruncated ? " Detail was capped before filtering." : ""}</p>
      <div class="progress-table-wrap" tabindex="0" role="region" aria-label="Prerequisite quality review table"><table class="data-table progress-table">
        <caption>Prerequisites — ${formatNumber(page.total)} matching loaded rows / ${formatNumber(quality.prerequisiteSummary.relationships)} total relationships</caption>
        <thead><tr><th scope="col">Prerequisite</th><th scope="col">Dependent</th><th scope="col">Sources</th><th scope="col">Prerequisite state</th><th scope="col">Dependent state</th><th scope="col">Review classification</th></tr></thead>
        <tbody>${page.rows.map(row => `<tr><th scope="row">${progressConceptCell(row.prerequisiteState === "unavailable" ? null : nodes.get(row.prerequisiteNodeId), nodes.get(row.prerequisiteNodeId)?.canonicalLabel ?? "Unavailable prerequisite")}</th><td>${progressConceptCell(nodes.get(row.dependentNodeId), row.dependentNodeId)}</td><td>${escapeHtml(row.sources.map(label).join(", "))}</td><td>${escapeHtml(label(row.prerequisiteState))}</td><td>${escapeHtml(label(row.dependentState))}</td><td>${escapeHtml(label(row.classification))}</td></tr>`).join("") || '<tr><th scope="row" colspan="6">No loaded prerequisite rows match this filter.</th></tr>'}</tbody>
      </table></div>
      ${qualityPager("prerequisites", page)}
    </div></article>`;
}

function qualityResultPanel(state, app) {
  if (state.qualityStatus === "quality-unavailable") {
    return '<div class="callout warning"><strong>Quality review needs one fresh rebuild</strong><p>This active Progress generation predates quality materialization. Rebuild Progress; the app will not fall back to raw history.</p></div>';
  }
  if (state.qualityStatus && state.qualityStatus !== "ready") {
    return `<div class="callout warning"><strong>Quality review unavailable</strong><p>The active projection is ${escapeHtml(label(state.qualityStatus))}. Refresh Progress before reviewing quality signals.</p></div>`;
  }
  const quality = state.quality;
  if (!quality) return '<p class="muted mb-0">Choose a lookback and run quality review. The query uses only bounded private Progress materialization.</p>';
  const p = quality.processing, q = quality.questionReviewSummary, r = quality.prerequisiteSummary;
  return `<div class="stack progress-quality-results">
    <p class="muted">Range: ${escapeHtml(formatDate(quality.request.startAt))} through ${escapeHtml(formatDate(quality.request.endAt))} (end exclusive) · review signals do not mutate Dictionary, Practice, or graph data.</p>
    <section class="metric-grid progress-summary" aria-label="Progress quality-review summary">
      ${metric("Captures", formatNumber(p.captures), `${formatNumber(p.stateKnownCaptures)} have historically known state`)}
      ${metric("Repeat deliveries", formatNumber(p.repeatDeliveries), "Repeated opaque candidate identity inside this range; not duplicate-concept claims")}
      ${metric("Repair / validation", formatNumber(p.capturesNeedingRepair + p.failedValidationCaptures), `${formatNumber(p.proposalRepairRequests)} proposal repair requests · ${formatNumber(p.proposalRejections)} proposal rejections`)}
      ${metric("Question review", formatNumber(q.candidates), `${formatNumber(q.lowConstructionConfidence)} low construction confidence · ${formatNumber(q.lowObservedAccuracy)} low observed accuracy`)}
      ${metric("Prerequisite gaps", formatNumber(r.dependentReadyPrerequisiteGap), `${formatNumber(r.relationships)} reviewed relationships · ${formatNumber(r.prerequisiteUnavailable)} unavailable prerequisites`)}
      ${metric("Ambiguity / defer", formatNumber(p.ambiguousCaptures + p.deferredCaptures), `${formatNumber(p.rejectedCaptures)} rejected captures`)}
    </section>
    ${quality.warnings.length ? `<div class="callout warning"><strong>Quality-review caveats</strong><ul>${quality.warnings.map(item => `<li>${escapeHtml(qualityWarningLabel(item))}</li>`).join("")}</ul></div>` : ""}
    <section class="grid-2 progress-detail-grid">
      ${processingStateTable(p)}
      ${processingLatencyTable(p)}
    </section>
    ${questionReviewTable(quality, state, app)}
    ${prerequisiteReviewTable(quality, state, app)}
  </div>`;
}

function qualityPanel(summary, state, app) {
  return `<article class="panel" aria-labelledby="progress-quality-title">
    <div class="panel-header"><div><h2 id="progress-quality-title" tabindex="-1">Quality review</h2><p>Review processing friction, question construction/outcome signals, and prerequisite evidence without changing scoring or canonical data.</p></div></div>
    <div class="panel-body stack">
      <form id="progress-quality-form" class="stack">
        <div class="form-grid-3">
          <label class="field"><span>Lookback</span><select class="select" name="qualityLookback" ${state.running || state.qualityRunning || state.timeRunning || state.diagnosticRunning || state.comparisonRunning ? "disabled" : ""}>
            ${[["30","30 days"],["90","90 days"],["365","1 year"],["all","All available history"]].map(([value,name]) => `<option value="${value}" ${state.qualityLookback === value ? "selected" : ""}>${name}</option>`).join("")}
          </select><span class="field-help">Start-inclusive and end-exclusive; the end is the active Progress generation timestamp.</span></label>
          <div class="field"><span>Question review policy</span><strong>5 scored answers / 2 non-Skip sessions</strong><span class="field-help">Observed low-accuracy or high-unsure signals require both floors.</span></div>
          <div class="field"><span>Prerequisite readiness</span><strong>${escapeHtml(summary.settings.testedEvidenceThreshold)} · level ${formatNumber(summary.settings.readinessTargetLevel)}+</strong><span class="field-help">Uses the active Progress evidence/readiness/freshness policy and authoritative Practice scoring.</span></div>
        </div>
        <div class="page-actions"><button class="btn btn-primary" type="submit" ${state.running || state.qualityRunning || state.timeRunning || state.diagnosticRunning || state.comparisonRunning ? "disabled" : ""}>${state.qualityRunning ? "Reviewing…" : "Run quality review"}</button></div>
      </form>
      <p id="progress-quality-status" class="muted mb-0" role="status" aria-live="polite">${state.qualityRunning ? "Running bounded local quality review…" : state.qualityStatus === "ready" ? "Quality-review results are available below." : state.qualityStatus === "quality-unavailable" ? "Quality review requires one fresh Progress rebuild." : "Quality review runs only when requested."}</p>
      <div class="progress-quality-output">${qualityResultPanel(state, app)}</div>
    </div>
  </article>`;
}


function timeZoneOptions(selected) {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const featured = [...new Set([local, "UTC", "America/Chicago", "America/New_York",
    "America/Denver", "America/Los_Angeles", "Europe/London", "Asia/Tokyo",
    "Australia/Sydney", selected])];
  const rest = (typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [])
    .filter(zone => !featured.includes(zone)).sort();
  const options = zones => zones.map(zone =>
    `<option value="${escapeHtml(zone)}" ${zone === selected ? "selected" : ""}>${escapeHtml(zone === local ? zone + " (device)" : zone)}</option>`).join("");
  return `<optgroup label="Common and device timezones">${options(featured)}</optgroup>${rest.length ?
    `<optgroup label="Other supported IANA timezones">${options(rest)}</optgroup>` : ""}`;
}

function timePreviewPage(preview, state) {
  const total = preview.domainStreaks.length, pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const index = Math.max(0, Math.min(state.timePageIndex ?? 0, pages - 1));
  state.timePageIndex = index;
  return { total, pages, index, rows: preview.domainStreaks.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE) };
}

function timeStreakCells(row) {
  return `<td>${formatNumber(row.evidenceDays)}</td><td>${formatNumber(row.currentActiveDays)}</td>
    <td>${formatNumber(row.currentSpanDays)}</td><td>${formatNumber(row.currentGraceDaysUsed)}</td>
    <td>${formatNumber(row.bestActiveDays)}</td><td>${formatNumber(row.bestSpanDays)}</td>
    <td>${formatNumber(row.bestGraceDaysUsed)}</td><td>${escapeHtml(label(row.currentState))}</td>
    <td>${escapeHtml(progressDayLabel(row.lastActiveDaySerial))}</td>`;
}

function timePreviewResults(state, app) {
  if (state.timeStatus === "time-unavailable")
    return '<div class="callout warning"><strong>Time preview needs one fresh rebuild</strong><p>This active Progress generation predates bounded timezone/grace materialization. No raw-history fallback is permitted.</p></div>';
  if (state.timeStatus && state.timeStatus !== "ready")
    return `<div class="callout warning"><strong>Time preview unavailable</strong><p>The projection is ${escapeHtml(label(state.timeStatus))}. Rebuild before previewing a different timezone policy.</p></div>`;
  const result = state.timePreview;
  if (!result) return '<p class="muted mb-0">Run a read-only preview to compare IANA calendar days, grace and domain streaks. No XP, earned days or saved settings are changed.</p>';
  const request = result.request, offset = result.clock.utcOffsetMinutes, abs = Math.abs(offset);
  const offsetLabel = `UTC${offset < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  const page = timePreviewPage(result, state), nodes = new Map(app.snapshot.nodes.map(node => [node.id, node]));
  const warnings = result.warnings.map(w => w === "PROGRESS_TIME_CURRENT_DOMAIN_MEMBERSHIP" ?
    "Domain attribution uses current accepted graph membership, not historical graph topology." : label(w.replaceAll("_", "-")));
  const headings = '<th scope="col">Evidence days</th><th scope="col">Current active days</th><th scope="col">Current span</th><th scope="col">Grace used</th><th scope="col">Best active days</th><th scope="col">Best span</th><th scope="col">Best grace</th><th scope="col">Current state</th><th scope="col">Latest evidence day</th>';
  return `<div class="stack progress-time-results">
    <p class="muted">Evaluated at exact UTC projection clock <code>${escapeHtml(request.generatedAt)}</code>. Zone ${escapeHtml(request.timeZone)} · ${escapeHtml(offsetLabel)} at that instant · local policy day ${escapeHtml(progressDayLabel(result.clock.currentDaySerial))} · boundary ${formatNumber(request.dayBoundaryHour)}:00 · grace ${formatNumber(request.graceDaysPerRun)}.</p>
    <p class="muted">This is a comparison preview, not the earned XP calendar. Grace bridges a missed day but never creates evidence, XP or an achievement.</p>
    <section class="metric-grid progress-summary" aria-label="Time preview domain summary">
      ${metric("Current domains", formatNumber(result.domainSummary.domains), "Unique domains linked through accepted IN_DOMAIN relationships")}
      ${metric("Domains with evidence", formatNumber(result.domainSummary.withActivity), "Learning evidence on at least one local policy day")}
      ${metric("Current domain streaks", formatNumber(result.domainSummary.current), "Active/open domain runs at the selected evaluation clock")}
    </section>
    ${warnings.length ? `<div class="callout warning"><strong>Time preview caveats</strong><ul>${warnings.map(w => `<li>${escapeHtml(w)}</li>`).join("")}</ul></div>` : ""}
    <article class="panel"><div class="panel-header"><div><h3>Meaningful activity streak preview</h3><p>Evidence days and calendar span remain distinct, including when grace is used.</p></div></div>
      <div class="panel-body"><div class="progress-table-wrap" tabindex="0" role="region" aria-label="Time preview activity streaks table"><table class="data-table progress-table">
        <caption>Time preview — four meaningful activity streaks</caption><thead><tr><th scope="col">Streak</th>${headings}</tr></thead>
        <tbody>${result.activityStreaks.map(row => `<tr><th scope="row">${escapeHtml(label(row.kind))}</th>${timeStreakCells(row)}</tr>`).join("")}</tbody>
      </table></div></div></article>
    <article class="panel"><div class="panel-header"><div><h3>Domain streak preview</h3><p>Current topology only; domain detail is paged locally without recomputing the preview.</p></div></div>
      <div class="panel-body stack-sm">
        <p class="muted">${formatNumber(result.domainSummary.domains)} domains · ${formatNumber(page.total)} detail rows${result.domainStreaksTruncated ? " (first 25,000 by canonical ID; complete summary counts above)" : ""}.</p>
        <div class="progress-table-wrap" tabindex="0" role="region" aria-label="Time preview domain streaks table"><table class="data-table progress-table">
          <caption>Time preview domains — page ${page.index + 1} of ${page.pages}</caption><thead><tr><th scope="col">Domain</th>${headings}</tr></thead>
          <tbody>${page.rows.map(row => `<tr><th scope="row">${escapeHtml(nodes.get(row.domainNodeId)?.canonicalLabel ?? row.domainNodeId)}</th>${timeStreakCells(row)}</tr>`).join("") || '<tr><th scope="row" colspan="10">No accepted domain memberships in this preview.</th></tr>'}</tbody>
        </table></div>
        ${page.pages > 1 ? `<div class="page-actions progress-pager" aria-label="Time preview domain pages">
          <button class="btn" data-progress-time-page="prev" ${page.index === 0 ? "disabled" : ""}>Previous</button>
          <span class="muted">Page ${page.index + 1} of ${page.pages} · ${formatNumber(page.total)} rows</span>
          <button class="btn" data-progress-time-page="next" ${page.index >= page.pages - 1 ? "disabled" : ""}>Next</button>
        </div>` : ""}
      </div></article>
  </div>`;
}

function timePreviewPanel(summary, state, app) {
  const busy = state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning;
  const hours = Array.from({length:24},(_,hour)=>`<option value="${hour}" ${state.timeBoundaryHour === hour ? "selected" : ""}>${String(hour).padStart(2,"0")}:00</option>`).join("");
  return `<article class="panel" aria-labelledby="progress-time-title">
    <div class="panel-header"><div><h2 id="progress-time-title" tabindex="-1">Timezone and streak preview</h2><p>Explore DST-aware local days and one-day grace without changing historical XP, persisted policy, or recorded streaks.</p></div></div>
    <div class="panel-body stack">
      <form id="progress-time-form" class="stack">
        <div class="form-grid-3">
          <label class="field"><span>IANA timezone</span><select class="select" name="timeZone" required ${busy ? "disabled" : ""}>${timeZoneOptions(state.timeZone)}</select><span class="field-help">Defaults to this device's timezone; explicitly evaluated at the frozen projection clock.</span></label>
          <label class="field"><span>Local day boundary</span><select class="select" name="dayBoundaryHour" ${busy ? "disabled" : ""}>${hours}</select><span class="field-help">Local wall-clock hour 00:00–23:00, including DST transition days.</span></label>
          <label class="field"><span>Grace days per run</span><select class="select" name="graceDaysPerRun" ${busy ? "disabled" : ""}><option value="0" ${state.timeGraceDays === 0 ? "selected" : ""}>None</option><option value="1" ${state.timeGraceDays === 1 ? "selected" : ""}>One completed missed day</option></select><span class="field-help">At most one missed day bridges a run; no grace day earns a reward.</span></label>
        </div>
        <p class="muted mb-0">Read-only hypothetical policy. The saved earned-day rule remains fixed UTC offset ${formatNumber(summary.settings.timezoneOffsetMinutes)} minutes / boundary ${formatNumber(summary.settings.dayBoundaryHour)}:00. This form never saves or migrates it.</p>
        <div class="page-actions">
          <button class="btn btn-primary" type="submit" ${busy ? "disabled" : ""}>${state.timeRunning ? "Evaluating preview…" : "Preview streaks"}</button>
          <button class="btn" type="button" data-action="progress-time-clear" ${busy || (!state.timePreview && !state.timeStatus) ? "disabled" : ""}>Clear preview</button>
        </div>
      </form>
      <p id="progress-time-status" class="muted mb-0" role="status" aria-live="polite">${state.timeRunning ? "Evaluating bounded local streak preview…" : state.timeStatus === "ready" ? "Time preview results are available below." : state.timeStatus === "time-unavailable" ? "Time preview requires a fresh Progress rebuild." : "Time preview runs only when requested."}</p>
      <div class="progress-time-output">${timePreviewResults(state, app)}</div>
    </div>
  </article>`;
}

function analysisSettingsPanel(settings, state) {
  const evidenceOptions = ["lightly-tested", "tested", "validated"]
    .map(value => `<option value="${value}" ${settings.testedEvidenceThreshold === value ? "selected" : ""}>${escapeHtml(label(value))}</option>`).join("");
  const levelOptions = Array.from({ length: 6 }, (_, value) =>
    `<option value="${value}" ${settings.readinessTargetLevel === value ? "selected" : ""}>Level ${value}</option>`).join("");
  return `<article class="panel" aria-labelledby="progress-analysis-settings-title">
    <div class="panel-header"><div><h2 id="progress-analysis-settings-title">Analysis thresholds</h2><p>Change how the local Progress projection classifies tested evidence and current readiness. These controls never change Practice scoring or canonical graph data.</p></div></div>
    <div class="panel-body">
      <form id="progress-analysis-settings" class="stack">
        <div class="form-grid-3">
          <label class="field"><span>Evidence threshold</span><select class="select" name="testedEvidenceThreshold" ${state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning ? "disabled" : ""}>${evidenceOptions}</select><span class="field-help">Minimum evidence status counted as evidence-backed coverage.</span></label>
          <label class="field"><span>Readiness target</span><select class="select" name="readinessTargetLevel" ${state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning ? "disabled" : ""}>${levelOptions}</select><span class="field-help">Minimum current familiarity level counted as ready when also fresh.</span></label>
          <label class="field"><span>Freshness threshold</span><input class="input" type="number" name="freshnessThreshold" min="0" max="1" step="0.05" required value="${escapeHtml(settings.freshnessThreshold)}" ${state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning ? "disabled" : ""}/><span class="field-help">Freshness below this 0–1 threshold is stale.</span></label>
        </div>
        <p class="muted mb-0">Saving thresholds invalidates the current materialized projection and requires a rebuild. Local-day policy remains UTC offset ${escapeHtml(settings.timezoneOffsetMinutes)} minutes with day boundary ${escapeHtml(settings.dayBoundaryHour)}:00; timezone/DST controls are intentionally deferred.</p>
        <div class="page-actions"><button class="btn btn-primary" type="submit" ${state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning ? "disabled" : ""}>Save analysis thresholds</button></div>
      </form>
    </div>
  </article>`;
}

function rebuildPanel(status, pending, state) {
  const tone = status === "ready" ? "" : "warning";
  const description = status === "ready"
    ? "The active materialized projection matches current local evidence and policy."
    : status === "stale"
      ? "Local evidence or policy changed after the active projection. Rebuild before relying on Progress metrics."
      : "No active Progress projection is available yet.";
  const pendingText = pending ? ` Persisted rebuild: ${pending.status}, stage ${pending.stage}, ${formatNumber(pending.processed)} records visited.` : "";
  const action = pending?.status === "ready" ? "Promote rebuilt Progress" : pending?.status === "building" ? "Resume rebuild" : "Rebuild Progress";
  return `<div class="callout ${tone}" role="status" aria-live="polite"><strong>Projection status: ${escapeHtml(label(status))}</strong><p>${escapeHtml(description + pendingText)}</p>
    <div class="page-actions">
      ${button({ label: action, iconName: "refresh", action: "progress-rebuild", style: status === "ready" ? "" : "primary", disabled: state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning })}
      ${["building", "ready"].includes(pending?.status) ? button({ label: "Cancel rebuild", action: "progress-cancel", disabled: state.cancelRequested }) : ""}
    </div>
    <p class="muted mb-0" id="progress-rebuild-status">${state.running ? "Rebuild is advancing in bounded transactions. You can leave this route; the checkpoint remains resumable." : "Rebuilds are local, bounded, resumable and atomically promoted only when complete."}</p>
  </div>`;
}

async function runRebuild(container, app, state, pending) {
  if (state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning) return;
  state.running = true; state.cancelRequested = false;
  const repo = app.repository.progress;
  const statusNode = () => container.querySelector("#progress-rebuild-status");
  try {
    let job = pending ?? (state.jobId ? await repo.getRebuild(state.jobId) : null);
    if (!job || ["promoted", "cancelled", "stale"].includes(job.status)) job = await repo.startRebuild({ learnerProfileId: LEARNER });
    state.jobId = job.id;
    if (!app.isRenderCurrent(container)) return;
    await renderProgress(container, app);
    if (job.status === "ready") {
      await repo.promoteRebuild(job.id);
      state.jobId = null; state.cursors = {}; clearDiagnostics(state); clearComparison(state); clearQuality(state); clearTimePreview(state);
      app.notify("Progress rebuilt", "The complete local projection is now active.", "success");
      return;
    }
    let steps = 0;
    while (job.status === "building" && app.isRenderCurrent(container)) {
      if (state.cancelRequested) {
        await repo.cancelRebuild(job.id);
        state.jobId = null;
        app.notify("Progress rebuild cancelled", "Source evidence and the active projection were unchanged.");
        return;
      }
      job = await repo.advanceRebuild(job.id, { limit: 250, expectedProcessed: job.processed });
      steps += 1;
      if (steps % 4 === 0 && statusNode()) statusNode().textContent = `Stage ${job.stage}; ${formatNumber(job.processed)} records visited. Checkpoint saved.`;
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    if (state.cancelRequested) {
      await repo.cancelRebuild(job.id);
      state.jobId = null;
      app.notify("Progress rebuild cancelled", "Source evidence and the active projection were unchanged.");
      return;
    }
    if (!app.isRenderCurrent(container)) return;
    if (job.status === "ready") {
      await repo.promoteRebuild(job.id);
      state.jobId = null; state.cursors = {}; clearDiagnostics(state); clearComparison(state); clearQuality(state); clearTimePreview(state);
      app.notify("Progress rebuilt", "The complete local projection is now active.", "success");
    } else if (job.status === "stale") {
      state.jobId = null;
      app.notify("Progress rebuild became stale", "Local evidence changed. Start a fresh rebuild.", "error");
    }
  } catch (error) {
    app.notify("Progress rebuild blocked", error.message, "error");
    if (statusNode()) statusNode().textContent = error.message;
  } finally {
    state.running = false;
    state.cancelRequested = false;
    // Navigation stops the loop, not the persisted job. A quick return to this
    // route may already have rendered while the old transaction was finishing.
    const current = app.isRenderCurrent(container) ? container : app.route === "progress" ? app.activeWorkspace : null;
    if (current) await renderProgress(current, app);
  }
}

export async function renderProgress(container, app) {
  const repo = app.repository.progress;
  const state = app.state.progress ??= { cursors: {}, jobId: null, running: false, cancelRequested: false };
  state.diagnosticLookback ??= "90";
  state.diagnosticMinimumSamples ??= 5;
  state.diagnosticDimensions ??= DIAGNOSTIC_DIMENSIONS.map(([value]) => value);
  state.diagnosticPages ??= {};
  state.diagnosticRunning ??= false;
  state.diagnosticStatus ??= null;
  state.diagnostics ??= null;
  state.diagnosticRequest ??= null;
  state.comparisonWindow ??= "30";
  state.comparisonDimensions ??= COMPARISON_DIMENSIONS.map(([value]) => value);
  state.comparisonPages ??= {};
  state.comparisonRunning ??= false;
  state.comparisonStatus ??= null;
  state.comparison ??= null;
  state.comparisonRequest ??= null;
  state.qualityLookback ??= "90";
  state.qualityPages ??= {};
  state.qualityFilters ??= { questionReviewCandidates: "all", prerequisites: "all" };
  state.qualityRunning ??= false;
  state.qualityStatus ??= null;
  state.quality ??= null;
  state.qualityRequest ??= null;
  state.timeZone ??= Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  state.timeGraceDays ??= 0;
  state.timePageIndex ??= 0;
  state.timeRunning ??= false;
  state.timeStatus ??= null;
  state.timePreview ??= null;
  state.timeRequest ??= null;
  let pending = state.jobId ? await repo.getRebuild(state.jobId) : null;
  if (!pending || ["promoted", "cancelled", "stale"].includes(pending.status)) pending = await repo.getPendingRebuild(LEARNER);
  if (pending) state.jobId = pending.id;

  const [current, settings] = await Promise.all([repo.getSummary(LEARNER), repo.getSettings(LEARNER)]);
  if (!app.isRenderCurrent(container)) return;
  const summary = current.summary;
  state.timeBoundaryHour ??= settings.dayBoundaryHour;
  if (current.status === "ready" && state.timeRequest && state.timeRequest.generatedAt !== summary.generatedAt)
    clearTimePreview(state);
  if (current.status !== "ready") {
    if (state.diagnostics || state.diagnosticStatus) clearDiagnostics(state);
    if (state.comparison || state.comparisonStatus) clearComparison(state);
    if (state.quality || state.qualityStatus) clearQuality(state);
    if (state.timePreview || state.timeStatus) clearTimePreview(state);
  }
  const pages = current.status === "ready" ? await loadPages(repo, state) : null;
  if (!app.isRenderCurrent(container)) return;

  const previousSections = [...container.querySelectorAll(".progress-workspace details")];
  const openSections = previousSections.map(section => section.open);
  const focused = container.contains(document.activeElement) ? document.activeElement : null;
  const focusAction = focused?.dataset.action;
  const focusPage = focused?.dataset.progressPage;
  const focusDiagnosticPage = focused?.dataset.progressDiagnosticPage;
  const focusComparisonPage = focused?.dataset.progressComparisonPage;
  const focusQualityPage = focused?.dataset.progressQualityPage;
  const focusQualityFilter = focused?.dataset.progressQualityFilter;
  const focusTimePage = focused?.dataset.progressTimePage;
  const focusSection = focused?.matches("summary") ? previousSections.indexOf(focused.parentElement) : -1;
  const headerActions = `${button({ label: "Refresh projection", iconName: "refresh", action: "progress-rebuild", disabled: state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning })}${summary ? button({ label: "Export aggregate summary", iconName: "download", action: "progress-export" }) : ""}`;
  container.innerHTML = `${pageHeader("Progress", "Local, evidence-backed analytics and restrained gamification. Metrics are derived from versioned Dictionary and Practice evidence; canonical graph scores never change.", headerActions)}
    <section class="progress-workspace stack">
      ${rebuildPanel(current.status, pending, state)}
      ${analysisSettingsPanel(settings, state)}
      ${summary ? `
      <section class="metric-grid progress-summary" aria-label="Primary Progress metrics">
        ${metric("Capture → knowledge", summary.captureToKnowledge.availability === "complete" ? pct(summary.captureToKnowledge.ratio) : "Unavailable", `${formatNumber(summary.captureToKnowledge.numerator)} converted / ${formatNumber(summary.captureToKnowledge.denominator)} unique eligible captures`)}
        ${metric("Evidence-backed coverage", pct(summary.evidenceCoverage.ratio), `${formatNumber(summary.evidenceCoverage.numerator)} / ${formatNumber(summary.evidenceCoverage.denominator)} Practice-eligible entries at ${summary.settings.testedEvidenceThreshold}+`)}
        ${metric("Current readiness", pct(summary.readinessCoverage.ratio), `Fresh level ${summary.settings.readinessTargetLevel}+; weighted ${pct(summary.readinessCoverage.weightedRatio)}`)}
        ${metric("XP this week", formatNumber(summary.xp.currentWeek), `${formatNumber(summary.xp.total)} historical earned XP`)}
        ${metric("Achievements", formatNumber(summary.achievementCount), "Versioned, idempotent local grants")}
        ${metric("Practice accuracy", pct(summary.practice.rawAccuracy), `${formatNumber(summary.practice.answers)} answers · chance-adjusted ${summary.practice.chanceAdjustedAccuracy === null ? "—" : pct((summary.practice.chanceAdjustedAccuracy + 1) / 2)} normalized display`)}
      </section>
      <section class="grid-2 progress-detail-grid">
        <article class="panel"><div class="panel-header"><div><h2>Knowledge state</h2><p>Current freshness is separate from historical evidence.</p></div></div><div class="panel-body stack-sm">
          <dl class="foundation-inventory">
            <div><dt>Fresh</dt><dd>${formatNumber(summary.freshness.fresh)}</dd></div>
            <div><dt>Due</dt><dd>${formatNumber(summary.freshness.due)}</dd></div>
            <div><dt>Stale</dt><dd>${formatNumber(summary.freshness.stale)}</dd></div>
            <div><dt>Untested</dt><dd>${formatNumber(summary.freshness.untested)}</dd></div>
            <div><dt>Unavailable</dt><dd>${formatNumber(summary.freshness.unavailable)}</dd></div>
          </dl>
        </div></article>
        <article class="panel"><div class="panel-header"><div><h2>Meaningful streaks</h2><p>Application opening never earns a streak day.</p></div></div><div class="panel-body">
          <div class="progress-table-wrap" tabindex="0" role="region" aria-label="Meaningful streaks table"><table class="data-table progress-table"><caption>Current and personal-best streaks</caption><thead><tr><th scope="col">Streak</th><th scope="col">Current</th><th scope="col">Best</th></tr></thead>
          <tbody>${summary.streaks.map(item => `<tr><th scope="row">${escapeHtml(label(item.kind))}</th><td>${formatNumber(item.currentDays)} days</td><td>${formatNumber(item.bestDays)} days</td></tr>`).join("")}</tbody></table></div>
        </div></article>
      </section>
      ${diagnosticsPanel(summary, state)}
      ${qualityPanel(summary, state, app)}
      ${comparisonPanel(summary, state, app)}
      ${timePreviewPanel(summary, state, app)}
      <details open><summary><strong>Entry readiness</strong></summary>${entryTable(pages.entry, app)}</details>
      <details><summary><strong>Domain performance</strong></summary>${domainTable(pages.domain, app)}</details>
      <details><summary><strong>Daily activity</strong></summary>${dayTable(pages.day)}</details>
      <details><summary><strong>XP ledger</strong></summary>${xpTable(pages.xp, app)}</details>
      <details><summary><strong>Achievements</strong></summary>${grantTable(pages.grants)}</details>
      <details><summary><strong>Personal records</strong></summary>${recordsTable(pages.records)}</details>
      <article class="panel"><div class="panel-header"><div><h2>Privacy and reset</h2><p>Progress is private local data. Aggregate export omits identities and source evidence.</p></div></div>
        <div class="panel-body stack-sm"><p>Projection ${escapeHtml(summary.projectionVersion)} · materialization ${escapeHtml(summary.materializationVersion)} · generated ${escapeHtml(formatDate(summary.generatedAt))}.</p>
        ${summary.warnings.length ? `<div class="callout warning"><strong>Projection caveat</strong><ul>${summary.warnings.map(item => `<li>${escapeHtml(item)}</li>`).join("")}</ul></div>` : ""}
        <button class="btn btn-danger" data-action="progress-reset">Clear personal analytics</button></div></article>
      ` : '<article class="panel"><div class="panel-body"><p>No current materialized Progress view is available. Build it from local evidence; partial generations never replace a valid prior projection.</p></div></article>'}
    </section>`;

  container.onsubmit = async event => {
    if (event.target?.id === "progress-time-form") {
      event.preventDefault();
      if (!summary || current.status !== "ready" || state.running || state.qualityRunning ||
          state.diagnosticRunning || state.comparisonRunning || state.timeRunning) return;
      const data = new FormData(event.target);
      const request = {
        schemaVersion: "context-lexicon.progress-time-request/1.0",
        learnerProfileId: LEARNER,
        generatedAt: summary.generatedAt,
        timeZone: String(data.get("timeZone")),
        dayBoundaryHour: Number(data.get("dayBoundaryHour")),
        graceDaysPerRun: Number(data.get("graceDaysPerRun"))
      };
      state.timeZone = request.timeZone;
      state.timeBoundaryHour = request.dayBoundaryHour;
      state.timeGraceDays = request.graceDaysPerRun;
      state.timeRunning = true;
      // The IndexedDB query can take seconds on large histories. Freeze every
      // workspace control immediately so changes cannot be silently discarded
      // while the saved, read-only preview request is still evaluating.
      for (const control of container.querySelectorAll("button, select, input"))
        control.disabled = true;
      event.target.setAttribute("aria-busy", "true");
      if (event.submitter) event.submitter.textContent = "Evaluating preview…";
      const statusNode = container.querySelector("#progress-time-status");
      if (statusNode) statusNode.textContent = "Evaluating bounded local streak preview…";
      try {
        const result = await repo.getTimePreview(request);
        state.timeStatus = result.status;
        state.timePreview = result.time;
        state.timeRequest = request;
        state.timePageIndex = 0;
        app.notify(result.status === "ready" ? "Time preview ready" : "Time preview unavailable",
          result.status === "ready" ? "Read-only timezone and streak preview is available." : "Rebuild Progress to create a time-preview generation.",
          result.status === "ready" ? "success" : "error");
      } catch (error) {
        clearTimePreview(state);
        app.notify("Time preview blocked", error.message, "error");
      } finally {
        state.timeRunning = false;
        if (app.isRenderCurrent(container)) {
          await renderProgress(container, app);
          container.querySelector("#progress-time-title")?.scrollIntoView({block:"nearest"});
          container.querySelector("#progress-time-form select")?.focus();
        }
      }
      return;
    }
    if (event.target?.id === "progress-quality-form") {
      event.preventDefault();
      if (!summary || current.status !== "ready" || state.running || state.qualityRunning || state.timeRunning || state.diagnosticRunning || state.comparisonRunning) return;
      const data = new FormData(event.target);
      const lookback = String(data.get("qualityLookback"));
      let range;
      try { range = progressQualityRange(summary.generatedAt, lookback); }
      catch (error) { app.notify("Quality review blocked", error.message, "error"); return; }
      const request = {
        schemaVersion: "context-lexicon.progress-quality-request/1.0",
        learnerProfileId: LEARNER,
        ...range,
        testedEvidenceThreshold: summary.settings.testedEvidenceThreshold,
        readinessTargetLevel: summary.settings.readinessTargetLevel,
        freshnessThreshold: summary.settings.freshnessThreshold
      };
      state.qualityRunning = true;
      state.qualityLookback = lookback;
      if (event.submitter) { event.submitter.disabled = true; event.submitter.textContent = "Reviewing…"; }
      const statusNode = container.querySelector("#progress-quality-status");
      if (statusNode) statusNode.textContent = "Running bounded local quality review…";
      try {
        const result = await repo.getQuality(request);
        state.qualityStatus = result.status;
        state.quality = result.quality;
        state.qualityRequest = request;
        state.qualityPages = {};
        state.qualityFilters = { questionReviewCandidates: "all", prerequisites: "all" };
        app.notify(result.status === "ready" ? "Quality review ready" : "Quality review unavailable",
          result.status === "ready" ? "Bounded local quality-review signals are available." : "Rebuild Progress to create a quality-capable generation.",
          result.status === "ready" ? "success" : "error");
      } catch (error) {
        state.qualityStatus = null; state.quality = null; state.qualityRequest = null;
        app.notify("Quality review blocked", error.message, "error");
      } finally {
        state.qualityRunning = false;
        if (app.isRenderCurrent(container)) {
          await renderProgress(container, app);
          container.querySelector("#progress-quality-title")?.scrollIntoView({ block: "nearest" });
          container.querySelector("#progress-quality-form select")?.focus();
        }
      }
      return;
    }
    if (event.target?.id === "progress-comparison-form") {
      event.preventDefault();
      if (!summary || current.status !== "ready" || state.running || state.comparisonRunning || state.diagnosticRunning || state.qualityRunning || state.timeRunning) return;
      const data = new FormData(event.target);
      const windowDays = String(data.get("comparisonWindow"));
      const dimensions = data.getAll("comparisonDimension").map(String);
      let range;
      try { range = progressComparisonRange(summary.generatedAt, windowDays); }
      catch (error) { app.notify("Comparison blocked", error.message, "error"); return; }
      const request = {
        schemaVersion: "context-lexicon.progress-comparison-request/1.0",
        learnerProfileId: LEARNER,
        ...range,
        testedEvidenceThreshold: summary.settings.testedEvidenceThreshold,
        readinessTargetLevel: summary.settings.readinessTargetLevel,
        freshnessThreshold: summary.settings.freshnessThreshold,
        dimensions
      };
      state.comparisonRunning = true;
      state.comparisonWindow = windowDays;
      state.comparisonDimensions = dimensions;
      if (event.submitter) { event.submitter.disabled = true; event.submitter.textContent = "Comparing…"; }
      const statusNode = container.querySelector("#progress-comparison-status");
      if (statusNode) statusNode.textContent = "Running bounded local comparison…";
      try {
        const result = await repo.getComparison(request);
        state.comparisonStatus = result.status;
        state.comparison = result.comparison;
        state.comparisonRequest = request;
        state.comparisonPages = {};
        app.notify(result.status === "ready" ? "Comparison ready" : "Comparison unavailable",
          result.status === "ready" ? "Bounded local period comparison is available." : "Rebuild Progress to create a comparison-capable generation.",
          result.status === "ready" ? "success" : "error");
      } catch (error) {
        state.comparisonStatus = null; state.comparison = null; state.comparisonRequest = null;
        app.notify("Comparison blocked", error.message, "error");
      } finally {
        state.comparisonRunning = false;
        if (app.isRenderCurrent(container)) {
          await renderProgress(container, app);
          container.querySelector("#progress-comparison-title")?.scrollIntoView({ block: "nearest" });
          container.querySelector("#progress-comparison-form select, #progress-comparison-form input")?.focus();
        }
      }
      return;
    }
    if (event.target?.id === "progress-diagnostics-form") {
      event.preventDefault();
      if (!summary || current.status !== "ready" || state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning) return;
      const data = new FormData(event.target);
      const lookback = String(data.get("lookback"));
      const minimumCalibrationSamples = event.target.elements.namedItem("minimumCalibrationSamples").valueAsNumber;
      const dimensions = data.getAll("diagnosticDimension").map(String);
      let range;
      try { range = progressDiagnosticRange(summary.generatedAt, lookback); }
      catch (error) { app.notify("Diagnostics blocked", error.message, "error"); return; }
      const request = {
        schemaVersion: "context-lexicon.progress-diagnostic-request/1.0",
        learnerProfileId: LEARNER,
        ...range,
        minimumCalibrationSamples,
        testedEvidenceThreshold: summary.settings.testedEvidenceThreshold,
        readinessTargetLevel: summary.settings.readinessTargetLevel,
        freshnessThreshold: summary.settings.freshnessThreshold,
        dimensions
      };
      state.diagnosticRunning = true;
      if (event.submitter) { event.submitter.disabled = true; event.submitter.textContent = "Running diagnostics…"; }
      const statusNode = container.querySelector("#progress-diagnostics-status");
      if (statusNode) statusNode.textContent = "Running bounded local diagnostics…";
      state.diagnosticLookback = lookback;
      state.diagnosticMinimumSamples = minimumCalibrationSamples;
      state.diagnosticDimensions = dimensions;
      try {
        const result = await repo.getDiagnostics(request);
        state.diagnosticStatus = result.status;
        state.diagnostics = result.diagnostics;
        state.diagnosticRequest = request;
        state.diagnosticPages = {};
        app.notify(result.status === "ready" ? "Diagnostics ready" : "Diagnostics unavailable",
          result.status === "ready" ? "Bounded local diagnostic tables are available." : "Rebuild Progress to create a diagnostic-capable generation.",
          result.status === "ready" ? "success" : "error");
      } catch (error) {
        state.diagnosticStatus = null; state.diagnostics = null; state.diagnosticRequest = null;
        app.notify("Diagnostics blocked", error.message, "error");
      } finally {
        state.diagnosticRunning = false;
        if (app.isRenderCurrent(container)) {
          await renderProgress(container, app);
          container.querySelector("#progress-diagnostics-title")?.scrollIntoView({ block: "nearest" });
          container.querySelector("#progress-diagnostics-form select, #progress-diagnostics-form input")?.focus();
        }
      }
      return;
    }
    if (event.target?.id !== "progress-analysis-settings") return;
    event.preventDefault();
    if (state.running || state.diagnosticRunning || state.comparisonRunning || state.qualityRunning || state.timeRunning) return;
    const data = new FormData(event.target);
    const next = {
      ...settings,
      testedEvidenceThreshold: String(data.get("testedEvidenceThreshold")),
      readinessTargetLevel: Number(data.get("readinessTargetLevel")),
      freshnessThreshold: event.target.elements.namedItem("freshnessThreshold").valueAsNumber
    };
    try {
      await repo.changeSettings(LEARNER, next);
      if (pending && ["building", "ready"].includes(pending.status)) await repo.cancelRebuild(pending.id);
      state.jobId = null; state.cursors = {}; clearDiagnostics(state); clearComparison(state); clearQuality(state); clearTimePreview(state);
      app.notify("Analysis thresholds saved", "The previous Progress projection is now stale. Rebuild to apply the new thresholds.", "success");
      if (app.isRenderCurrent(container)) {
        await renderProgress(container, app);
        container.querySelector("#progress-analysis-settings select, #progress-analysis-settings input")?.focus();
      }
    } catch (error) {
      app.notify("Analysis thresholds blocked", error.message, "error");
    }
  };

  container.onchange = event => {
    const field = event.target;
    const reviewKind = field?.dataset.progressQualityFilter;
    if (reviewKind) {
      if (!state.quality || current.status !== "ready" || state.running ||
          state.timeRunning || state.qualityRunning || state.diagnosticRunning ||
          state.comparisonRunning || !Object.hasOwn(QUALITY_REVIEW_OPTIONS, reviewKind) ||
          !QUALITY_REVIEW_OPTIONS[reviewKind].some(([name]) => name === field.value)) return;
      state.qualityFilters[reviewKind] = field.value;
      state.qualityPages[reviewKind] = 0;
      const output = container.querySelector(".progress-quality-output");
      if (output) output.innerHTML = qualityResultPanel(state, app);
      output?.querySelector(`[data-progress-quality-filter="${reviewKind}"]`)?.focus();
      const status = container.querySelector("#progress-quality-status");
      if (status) status.textContent = "Local quality detail filter updated; complete summary counts are unchanged.";
      return;
    }
    if (!field?.closest("#progress-time-form") || state.timeRunning) return;
    if (field.name === "timeZone") state.timeZone = field.value;
    else if (field.name === "dayBoundaryHour") state.timeBoundaryHour = Number(field.value);
    else if (field.name === "graceDaysPerRun") state.timeGraceDays = Number(field.value);
    else return;
    clearTimePreview(state);
    const output = container.querySelector(".progress-time-output");
    if (output) output.innerHTML = timePreviewResults(state, app);
    const status = container.querySelector("#progress-time-status");
    if (status) status.textContent = "Preview options changed. Run the read-only preview to refresh results.";
    const clear = container.querySelector('[data-action="progress-time-clear"]');
    if (clear) clear.disabled = true;
  };

  container.onclick = async event => {
    if (state.timeRunning) return;
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "progress-time-clear") {
      if (!state.timePreview && !state.timeStatus) return;
      clearTimePreview(state);
      if (app.isRenderCurrent(container)) {
        const output = container.querySelector(".progress-time-output");
        if (output) output.innerHTML = timePreviewResults(state, app);
        const status = container.querySelector("#progress-time-status");
        if (status) status.textContent = "Time preview cleared; saved policy and learning evidence are unchanged.";
        const clear = container.querySelector('[data-action="progress-time-clear"]');
        if (clear) clear.disabled = true;
        container.querySelector('#progress-time-form [name="timeZone"]')?.focus();
      }
      return;
    }
    if (action === "progress-rebuild") await runRebuild(container, app, state, pending);
    if (action === "progress-cancel") {
      if (state.running) {
        state.cancelRequested = true;
        const node = container.querySelector("#progress-rebuild-status");
        if (node) node.textContent = "Cancellation requested; the current bounded transaction will finish first.";
      } else if (pending) {
        try {
          await repo.cancelRebuild(pending.id);
          state.jobId = null;
          app.notify("Progress rebuild cancelled", "Source evidence and the active projection were unchanged.");
          if (app.isRenderCurrent(container)) await renderProgress(container, app);
        } catch (error) { app.notify("Progress cancellation blocked", error.message, "error"); }
      }
    }
    if (action === "progress-export") {
      try {
        const value = await repo.exportRedactedProgress(LEARNER);
        downloadJson(downloadFilename("context-lexicon-progress-aggregate"), value);
        app.notify("Progress exported", "Aggregate-only summary downloaded.", "success");
      } catch (error) { app.notify("Progress export blocked", error.message, "error"); }
    }
    if (action === "progress-reset") {
      try {
        const plan = await repo.planAnalyticsReset(LEARNER);
        const approved = await confirmDialog({ title: "Clear personal analytics?", description: "This clears earned XP, achievements, personal records and derived Progress generations for this learner. Dictionary, graph, Practice source evidence and self-assessment remain. Older evidence cannot regrant cleared rewards.", confirmLabel: plan.confirmation, danger: true });
        if (!approved) return;
        await repo.commitAnalyticsReset(plan, plan.confirmation);
        state.cursors = {}; state.jobId = null; clearDiagnostics(state); clearComparison(state); clearQuality(state); clearTimePreview(state);
        app.notify("Personal analytics cleared", "Source learning evidence remains intact.", "success");
        if (app.isRenderCurrent(container)) await renderProgress(container, app);
      } catch (error) { app.notify("Analytics reset blocked", error.message, "error"); }
    }

    const timePageAction = event.target.closest("[data-progress-time-page]")?.dataset.progressTimePage;
    if (timePageAction && state.timePreview) {
      const pages = Math.max(1, Math.ceil(state.timePreview.domainStreaks.length / PAGE_SIZE));
      state.timePageIndex = Math.max(0, Math.min(pages - 1, state.timePageIndex + (timePageAction === "next" ? 1 : -1)));
      if (app.isRenderCurrent(container)) {
        await renderProgress(container, app);
        const target = container.querySelector(`[data-progress-time-page="${timePageAction}"]`);
        if (target && !target.disabled) target.focus();
        else container.querySelector("#progress-time-title")?.focus();
        app.notify("Time preview page updated", `Domain page ${state.timePageIndex + 1} of ${pages} is available.`);
      }
    }
    const pageAction = event.target.closest("[data-progress-page]")?.dataset.progressPage;
    if (pageAction) {
      const [kind, key] = pageAction.split(":");
      if (kind === "first") state.cursors[key] = null;
      if (kind === "next" && pages?.[key]?.nextCursor) state.cursors[key] = pages[key].nextCursor;
      if (app.isRenderCurrent(container)) {
        await renderProgress(container, app);
        app.notify("Progress page updated", `${label(key)} ${kind === "first" ? "first" : "next"} page is available.`);
      }
    }
    const diagnosticPageAction = event.target.closest("[data-progress-diagnostic-page]")?.dataset.progressDiagnosticPage;
    if (diagnosticPageAction && state.diagnostics) {
      const [direction, key] = diagnosticPageAction.split(":");
      const rows = state.diagnostics[key] ?? [];
      const pages = Math.max(1, Math.ceil(rows.length / DIAGNOSTIC_PAGE_SIZE));
      const currentPage = state.diagnosticPages[key] ?? 0;
      state.diagnosticPages[key] = Math.max(0, Math.min(pages - 1, currentPage + (direction === "next" ? 1 : -1)));
      if (app.isRenderCurrent(container)) {
        await renderProgress(container, app);
        const target = container.querySelector(`[data-progress-diagnostic-page="${diagnosticPageAction}"]`);
        if (target && !target.disabled) target.focus();
        else container.querySelector("#progress-diagnostics-title")?.focus?.();
        app.notify("Diagnostic page updated", `${label(key)} page ${state.diagnosticPages[key] + 1} of ${pages} is available.`);
      }
    }
    const comparisonPageAction = event.target.closest("[data-progress-comparison-page]")?.dataset.progressComparisonPage;
    if (comparisonPageAction && state.comparison) {
      const [direction, key] = comparisonPageAction.split(":");
      const rows = state.comparison[key] ?? [];
      const pages = Math.max(1, Math.ceil(rows.length / COMPARISON_PAGE_SIZE));
      const currentPage = state.comparisonPages[key] ?? 0;
      state.comparisonPages[key] = Math.max(0, Math.min(pages - 1, currentPage + (direction === "next" ? 1 : -1)));
      if (app.isRenderCurrent(container)) {
        await renderProgress(container, app);
        const target = container.querySelector(`[data-progress-comparison-page="${comparisonPageAction}"]`);
        if (target && !target.disabled) target.focus();
        else container.querySelector("#progress-comparison-title")?.focus?.();
        app.notify("Comparison page updated", `${label(key)} page ${state.comparisonPages[key] + 1} of ${pages} is available.`);
      }
    }
    const qualityPageAction = event.target.closest("[data-progress-quality-page]")?.dataset.progressQualityPage;
    if (qualityPageAction && state.quality) {
      const [direction, key] = qualityPageAction.split(":");
      const rows = progressQualityReviewRows(state.quality, key, state.qualityFilters?.[key] ?? "all");
      const pages = Math.max(1, Math.ceil(rows.length / QUALITY_PAGE_SIZE));
      const currentPage = state.qualityPages[key] ?? 0;
      state.qualityPages[key] = Math.max(0, Math.min(pages - 1, currentPage + (direction === "next" ? 1 : -1)));
      if (app.isRenderCurrent(container)) {
        await renderProgress(container, app);
        const target = container.querySelector(`[data-progress-quality-page="${qualityPageAction}"]`);
        if (target && !target.disabled) target.focus();
        else container.querySelector("#progress-quality-title")?.focus?.();
        app.notify("Quality-review page updated", `${label(key)} page ${state.qualityPages[key] + 1} of ${pages} is available.`);
      }
    }
  };
  const sections = [...container.querySelectorAll(".progress-workspace details")];
  openSections.forEach((open, index) => { if (sections[index]) sections[index].open = open; });
  if (focused) {
    let target = focusTimePage ? container.querySelector(`[data-progress-time-page="${focusTimePage}"]`) :
      focusQualityPage ? container.querySelector(`[data-progress-quality-page="${focusQualityPage}"]`) :
      focusQualityFilter ? container.querySelector(`[data-progress-quality-filter="${focusQualityFilter}"]`) :
      focusComparisonPage ? container.querySelector(`[data-progress-comparison-page="${focusComparisonPage}"]`) :
      focusDiagnosticPage ? container.querySelector(`[data-progress-diagnostic-page="${focusDiagnosticPage}"]`) :
      focusPage ? container.querySelector(`[data-progress-page="${focusPage}"]`) :
      focusAction ? container.querySelector(`[data-action="${focusAction}"]`) : sections[focusSection]?.querySelector("summary");
    if (target?.disabled && focusPage) target = container.querySelector(`[data-progress-page="first:${focusPage.split(":")[1]}"]`);
    if (!target || target.disabled) target = container.querySelector('[data-action="progress-cancel"]:not(:disabled), [data-action="progress-rebuild"]:not(:disabled)');
    target?.focus();
  }
  container.dataset.progressReady = "true";
}
