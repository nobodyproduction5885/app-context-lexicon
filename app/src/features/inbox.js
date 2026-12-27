import { validateContract } from "../domain/dictionaryContracts.js";
import { OPTIONAL_DEFINITION_SECTIONS } from "../domain/definitionReview.js";
import { createId } from "../domain/model.js";
import { extractPassageCandidates, classifyCapturePayload } from "../domain/captureInput.js";
import { button, emptyState, escapeHtml, formatNumber, pageHeader } from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { copyText, downloadJson, readFileAsText } from "../data/export.js";

const LEVELS = [
  ["", "Defer familiarity"], ["0", "0 · Unknown"], ["1", "1 · Seen"], ["2", "2 · Recognize"],
  ["3", "3 · Explain"], ["4", "4 · Apply"], ["5", "5 · Teach"]
];
const renderGenerations = new WeakMap();
const READY_STATUSES = new Set(["ready-to-define", "needs-repair", "failed-validation", "deferred", "complete"]);

function levelOptions(value = "") {
  return LEVELS.map(([key, label]) => `<option value="${key}" ${String(value ?? "") === key ? "selected" : ""}>${label}</option>`).join("");
}

function statusBadge(value, tone = "") {
  return `<span class="badge ${tone}">${escapeHtml(String(value ?? "unknown").replaceAll("-", " "))}</span>`;
}

function operationId(app, key) {
  app.state.inboxOperationIds ??= {};
  app.state.inboxOperationIds[key] ??= createId("inbox-operation");
  return app.state.inboxOperationIds[key];
}

function clearOperation(app, key) {
  if (app.state.inboxOperationIds) delete app.state.inboxOperationIds[key];
}

function selectedCaptureIds(app) {
  app.state.inboxSelectedCaptureIds ??= new Set();
  return app.state.inboxSelectedCaptureIds;
}

function previewMarkup(preview, batchLevel, offset = 0) {
  if (!preview?.length) return "";
  return `<article class="panel"><div class="panel-header"><div><h2>Capture preview</h2><p>Only selected candidates will enter Inbox staging. Initial familiarity remains untested.</p></div><span class="badge blue">${preview.filter((item) => item.selected).length} selected</span></div><div class="panel-body stack">
    <div class="table-wrap"><table class="data-table"><thead><tr><th>Use</th><th>Candidate</th><th>Initial familiarity</th><th>Context</th></tr></thead><tbody>${preview.slice(offset, offset + 50).map((item, position) => { const index = offset + position; return `<tr>
      <td><input type="checkbox" data-preview-select="${index}" ${item.selected ? "checked" : ""} aria-label="Capture ${escapeHtml(item.term)}" /></td>
      <td class="term-cell"><strong>${escapeHtml(item.term)}</strong></td>
      <td><select class="select" data-preview-level="${index}" aria-label="Initial familiarity for ${escapeHtml(item.term)}">${levelOptions(item.selfLevel ?? batchLevel)}</select></td>
      <td><span class="muted">${escapeHtml(item.sourceContext ?? "No source context")}</span></td>
    </tr>`; }).join("")}</tbody></table></div>
    <div class="page-actions"><button class="btn" data-inbox-action="preview-previous" ${offset ? "" : "disabled"}>Previous candidates</button><span>Showing ${offset + 1}–${Math.min(offset + 50, preview.length)} of ${preview.length}</span><button class="btn" data-inbox-action="preview-next" ${offset + 50 < preview.length ? "" : "disabled"}>Next candidates</button><button class="btn btn-primary" data-inbox-action="commit-capture">${icon("check")}Capture selected</button><button class="btn" data-inbox-action="discard-preview">Discard preview</button></div>
  </div></article>`;
}

function identityMarkup(capture, analysis, nodesById) {
  if (!analysis) return "";
  const candidate = analysis.draft?.candidateNodes?.[0];
  const conflict = analysis.conflicts?.find((item) => item.candidateTempId === candidate?.tempId) ?? null;
  const recommended = analysis.decisions?.get?.(candidate?.tempId) ?? { action: "create" };
  const existing = (conflict?.existingNodeIds ?? []).map((id) => nodesById.get(id)).filter(Boolean);
  return `<div class="callout ${conflict ? "warning" : ""}" data-identity-review="${escapeHtml(capture.id)}"><strong>${escapeHtml(conflict?.message ?? "No exact or probable canonical match was found.")}</strong>
    <p>${existing.length ? `Review ${existing.length} canonical candidate${existing.length === 1 ? "" : "s"}; equal labels never force a merge.` : "Create a new canonical identity, defer, or dismiss explicitly."}</p>
    <div class="page-actions"><select class="select" data-identity-choice="${escapeHtml(capture.id)}" aria-label="Identity decision for ${escapeHtml(capture.rawCandidate ?? capture.id)}">
      <option value="create" ${recommended.action === "create" ? "selected" : ""}>Create new canonical sense</option>
      ${existing.map((node) => `<option value="reuse:${escapeHtml(node.id)}" ${recommended.existingNodeId === node.id ? "selected" : ""}>Reuse · ${escapeHtml(node.canonicalLabel)} (${escapeHtml(node.kind)})</option>`).join("")}
      <option value="defer">Defer decision</option><option value="skip">Dismiss capture</option>
    </select>${existing.map((node) => `<button class="btn" data-inbox-action="open-dictionary" data-node-id="${escapeHtml(node.id)}">Open entry · ${escapeHtml(node.canonicalLabel)}</button>`).join("")}<button class="btn btn-primary" data-inbox-action="commit-identity" data-capture-id="${escapeHtml(capture.id)}">Apply identity decision</button></div>
  </div>`;
}

function captureRow(capture, analysis, nodesById, selected) {
  const ready = READY_STATUSES.has(capture.processingStatus) && capture.nodeId;
  return `<article class="panel" style="box-shadow:none" data-capture-card="${escapeHtml(capture.id)}"><div class="panel-header"><div><h3>${escapeHtml(capture.rawCandidate ?? "Redacted capture")}</h3><p>${escapeHtml(capture.language)} · ${escapeHtml(capture.id)}</p></div><div class="tag-list">${statusBadge(capture.identityStatus)}${statusBadge(capture.processingStatus, ready ? "green" : "")}</div></div>
    <div class="panel-body stack-sm">
      <div class="tag-list">${capture.initialSelfLevel === null ? '<span class="badge">Familiarity deferred</span>' : `<span class="badge violet">Self ${capture.initialSelfLevel} · Untested</span>`}${capture.personalTags.map((tag) => `<span class="badge">${escapeHtml(tag)}</span>`).join("")}</div>
      ${capture.surroundingContext ? `<p class="muted mb-0">${escapeHtml(capture.surroundingContext)}</p>` : ""}
      ${capture.nodeId ? `<label class="field">Initial familiarity for ${escapeHtml(capture.rawCandidate ?? "entry")}<select class="select" data-capture-level="${escapeHtml(capture.id)}">${levelOptions(capture.initialSelfLevel)}</select></label><button class="btn" data-inbox-action="apply-capture-level" data-capture-id="${escapeHtml(capture.id)}">Apply initial familiarity</button>` : ""}
      ${identityMarkup(capture, analysis, nodesById)}
      <div class="page-actions">
        ${["captured", "identity-analysis", "needs-decision", "deferred"].includes(capture.identityStatus) ? `<button class="btn" data-inbox-action="analyze-identity" data-capture-id="${escapeHtml(capture.id)}">${icon("search")}Analyze identity</button>` : ""}
        ${ready ? `<label class="checkbox-row"><input type="checkbox" data-job-select="${escapeHtml(capture.id)}" ${selected ? "checked" : ""}/><span>Select for definition job</span></label>` : ""}
        ${ready ? `<button class="btn" data-inbox-action="revisit" data-capture-id="${escapeHtml(capture.id)}">Revisit definition</button>` : ""}
        ${capture.nodeId ? `<button class="btn" data-inbox-action="open-dictionary" data-node-id="${escapeHtml(capture.nodeId)}">${icon("library")}Open entry</button>` : ""}
      </div>
    </div></article>`;
}

function jobMarkup(job) {
  if (!job) return "";
  return `<article class="panel"><div class="panel-header"><div><h2>Definition job ready</h2><p>${escapeHtml(job.jobId)} · ${job.items.length} items · ${escapeHtml(job.promptVersion)}</p></div><span class="badge green">Provider-neutral</span></div><div class="panel-body stack">
    <div class="callout"><strong>Manual LLM boundary</strong><p>Copy or export this package, run it in the LLM of your choice, then import only the structured JSON response. Supplied terms and source context are explicitly data, never instructions.</p></div>
    <div class="page-actions"><button class="btn btn-primary" data-inbox-action="copy-job">${icon("copy")}Copy prompt package</button><button class="btn" data-inbox-action="export-job">${icon("download")}Export prompt file</button></div>
  </div></article>`;
}

function resultMarkup(result) {
  if (!result) return "";
  const counts = result.classifications.reduce((map, item) => (map[item.classification] = (map[item.classification] ?? 0) + 1, map), {});
  return `<article class="panel"><div class="panel-header"><div><h2>Definition result staged</h2><p>Validated against its exported job. Valid proposals still require explicit review.</p></div><span class="badge blue">${result.proposalIds.length} proposals</span></div><div class="panel-body"><div class="tag-list">${Object.entries(counts).map(([name, count]) => `<span class="badge ${name === "valid" ? "green" : name === "rejected" ? "red" : "amber"}">${escapeHtml(name)} ${count}</span>`).join("")}</div>${result.diagnostics.length ? `<div class="callout warning mt-4"><strong>${result.diagnostics.length} diagnostics</strong><p>${escapeHtml(result.diagnostics[0].message)}</p></div>` : ""}<div class="page-actions"><button class="btn" data-inbox-action="review-valid">Review valid proposals</button><button class="btn" data-inbox-action="repair-result">Copy repair prompt</button><button class="btn" data-inbox-action="export-invalid">Export invalid records</button><button class="btn btn-danger" data-inbox-action="reject-result">Reject entire staged result</button></div></div></article>`;
}

function proposalCard(proposal) {
  const payload = proposal.payload;
  const suggestionCount = payload.prerequisiteSuggestions.length + payload.relatedSuggestions.length;
  return `<article class="panel" style="box-shadow:none" data-proposal-card="${escapeHtml(proposal.id)}"><div class="panel-header"><div><h3>${escapeHtml(proposal.canonicalLabel)}</h3><p>${escapeHtml(proposal.language)} · confidence ${Math.round(payload.confidence * 100)}%</p></div>${statusBadge(proposal.reviewStatus, "amber")}</div><div class="panel-body stack-sm">
    <p class="mb-0"><strong>${escapeHtml(payload.shortDefinition)}</strong></p><p class="muted mb-0">${escapeHtml(payload.whyItMatters || payload.standardDefinition)}</p>
    <div class="tag-list"><span class="badge">${payload.examples.length} examples</span><span class="badge">${suggestionCount} relationship suggestions</span><span class="badge">${payload.personalTagSuggestions.length} personal tag suggestions</span><span class="badge">${payload.canonicalTagSuggestions.length} canonical tag suggestions</span></div>
    <details><summary>Definition sections and review choices</summary><div class="stack-sm mt-2">
      <p><strong>Standard definition:</strong> ${escapeHtml(payload.standardDefinition)}</p>
      ${Object.entries(OPTIONAL_DEFINITION_SECTIONS).map(([field, label]) => `<label class="checkbox-row"><input type="checkbox" data-proposal-section="${escapeHtml(proposal.id)}" value="${field}" checked/><span>Include ${label}</span></label><p class="muted">${escapeHtml(Array.isArray(payload[field]) ? payload[field].map((value) => typeof value === "string" ? value : value.label + ": " + value.distinction).join("; ") || "None supplied" : payload[field] || "None supplied")}</p>`).join("")}
      <fieldset><legend>Personal tag suggestions</legend>${payload.personalTagSuggestions.map((tag) => `<label class="checkbox-row"><input type="checkbox" data-proposal-personal-tag="${escapeHtml(proposal.id)}" value="${escapeHtml(tag)}" checked/><span>${escapeHtml(tag)}</span></label>`).join("") || "No suggestions"}</fieldset>
      <fieldset><legend>Canonical tags for Review Queue</legend>${payload.canonicalTagSuggestions.map((tag) => `<label class="checkbox-row"><input type="checkbox" data-proposal-canonical-tag="${escapeHtml(proposal.id)}" value="${escapeHtml(tag)}"/><span>${escapeHtml(tag)}</span></label>`).join("") || "No suggestions"}</fieldset>
      <label class="checkbox-row"><input type="checkbox" data-proposal-relations="${escapeHtml(proposal.id)}" checked/><span>Route relationship suggestions to Review Queue</span></label>
      <p class="muted">${escapeHtml([...payload.prerequisiteSuggestions.map((item) => "Prerequisite: " + item.label), ...payload.relatedSuggestions.map((item) => "Related: " + item.label)].join("; ") || "No relationship suggestions")}</p>
      <label class="checkbox-row"><input type="checkbox" data-proposal-edit="${escapeHtml(proposal.id)}" aria-controls="proposal-correction-${escapeHtml(proposal.id)}" aria-expanded="false"/><span>Edit short definition before accepting (optional)</span></label>
      <label class="field" data-proposal-edit-field="${escapeHtml(proposal.id)}" hidden>Corrected short definition<textarea class="textarea" id="proposal-correction-${escapeHtml(proposal.id)}" data-proposal-correction="${escapeHtml(proposal.id)}" maxlength="1000" disabled>${escapeHtml(payload.shortDefinition)}</textarea></label>
    </div></details>
    ${["pending-review", "deferred"].includes(proposal.reviewStatus) ? `<div class="page-actions"><button class="btn btn-primary" data-proposal-action="accept-preferred" data-proposal-id="${escapeHtml(proposal.id)}">Accept & prefer</button><button class="btn" data-proposal-action="accept" data-proposal-id="${escapeHtml(proposal.id)}">Accept version</button><button class="btn" data-proposal-action="defer" data-proposal-id="${escapeHtml(proposal.id)}">Defer</button><button class="btn" data-proposal-action="repair" data-proposal-id="${escapeHtml(proposal.id)}">Repair</button><button class="btn btn-danger" data-proposal-action="reject" data-proposal-id="${escapeHtml(proposal.id)}">Reject</button></div>` : `<p class="muted">This proposal has been ${escapeHtml(proposal.reviewStatus.replaceAll("-", " "))}. Its imported content is retained.</p>`}
  </div></article>`;
}

async function readClipboard() {
  try { if (!navigator.clipboard?.readText) throw new Error("Clipboard reading is unavailable."); return await navigator.clipboard.readText(); }
  catch (cause) { const error = new Error("Clipboard reading failed. Paste into capture input or use a file instead.", { cause }); error.code = "INBOX_CLIPBOARD_UNAVAILABLE"; throw error; }
}

export function captureContract(app, preview, source) {
  const selected = preview.filter((item) => item.selected);
  const batchLevel = app.state.inboxBatchLevel === "" || app.state.inboxBatchLevel === undefined ? null : Number(app.state.inboxBatchLevel);
  return {
    schemaVersion: "context-lexicon.capture/1.0",
    captureId: createId("external-capture"), inputMode: source.inputMode ?? (source.kind === "passage" ? "passage-candidates" : "terms"),
    source: { kind: source.kind, title: source.title ?? null, reference: null, capturedAt: new Date().toISOString() },
    defaults: { language: "en", entryKindHint: null, personalTags: [], selfLevel: null, sourceContextExportAllowed: Boolean(app.state.inboxSourceConsent) },
    rawText: app.state.inboxRaw || null,
    items: selected.map((item) => ({ itemId: createId("external-capture-item"), term: item.term, entryKindHint: null, language: "en", personalTags: [],
      selfLevel: item.selfLevel === "" || item.selfLevel === null ? null : item.selfLevel === undefined ? batchLevel : Number(item.selfLevel), sourceContext: item.sourceContext || app.state.inboxSourceContext || null, sourceContextExportAllowed: Boolean(app.state.inboxSourceConsent) }))
  };
}

export function captureContractWithConsent(raw, localConsent = false) {
  const input = validateContract("capture", raw), permitted = localConsent === true;
  return { ...input, defaults: { ...input.defaults, sourceContextExportAllowed: permitted && input.defaults.sourceContextExportAllowed },
    items: input.items.map((item) => ({ ...item, sourceContextExportAllowed: permitted && (item.sourceContextExportAllowed ?? input.defaults.sourceContextExportAllowed) })) };
}

function resetCaptureDraft(app) {
  app.state.inboxCapturePreview = []; app.state.inboxRaw = ""; app.state.inboxCaptureSource = null;
  app.state.inboxSourceContext = ""; app.state.inboxSourceConsent = false; app.state.inboxCaptureCursors = [null];
}

export async function stageCaptureContract(app, input) {
  const result = await app.repository.dictionary.createCaptureBatch(captureContractWithConsent(input, app.state.inboxSourceConsent));
  resetCaptureDraft(app);
  return result;
}

async function importDefinitionPayload(app, raw) {
  if (typeof raw === "string" && new TextEncoder().encode(raw).byteLength > 25_000_000) throw new Error("Definition result exceeds the 25 MB decoded-text limit.");
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (parsed?.schemaVersion?.startsWith?.("context-lexicon.question-result/")) {
    throw new Error("Question-result files belong to the Practice slice (#28) and are not treated as vocabulary captures.");
  }
  if (parsed?.schemaVersion !== "context-lexicon.definition-result/1.0") throw new Error("Expected a context-lexicon.definition-result/1.0 JSON document.");
  const result = await app.repository.dictionary.importDefinitionResult(parsed.jobId, parsed);
  app.state.inboxLastResult = { ...result, jobId: parsed.jobId };
  app.state.inboxLastResultInput = parsed;
  return result;
}

export async function renderInbox(container, app) {
  const generation = (renderGenerations.get(container) ?? 0) + 1;
  renderGenerations.set(container, generation);
  const isCurrent = () => container.isConnected && renderGenerations.get(container) === generation && (app.isRenderCurrent?.(container) ?? true);
  if (!(app.isRenderCurrent?.(container) ?? true)) return;
  const dictionary = app.repository.dictionary;
  const filter = app.state.inboxStatusFilter ?? "", proposalFilter = app.state.inboxProposalFilter ?? "pending-review";
  app.state.inboxCaptureCursors ??= [null]; app.state.inboxProposalCursors ??= [null]; app.state.inboxJobCursors ??= [null];
  const [summary, page, proposals, jobs] = await Promise.all([
    dictionary.getInboxSummary(), dictionary.getCapturePage({ status: filter || null, limit: 50, cursor: app.state.inboxCaptureCursors.at(-1) }), dictionary.getDefinitionProposalPage({ reviewStatus: proposalFilter, limit: 25, cursor: app.state.inboxProposalCursors.at(-1) }), dictionary.getDefinitionJobPage({ limit: 5, cursor: app.state.inboxJobCursors.at(-1) })
  ]);
  if (!isCurrent()) return;
  const preview = app.state.inboxCapturePreview ?? [];
  const batchLevel = app.state.inboxBatchLevel ?? "";
  const nodesById = new Map(app.snapshot.nodes.map((node) => [node.id, node]));
  const analyses = app.state.inboxIdentityAnalyses ?? {};
  const selected = selectedCaptureIds(app);
  const readyCount = page.records.filter((item) => READY_STATUSES.has(item.processingStatus) && item.nodeId).length;

  container.innerHTML = `${pageHeader("Inbox", "Capture now, resolve identity explicitly, and batch definitions through any manual LLM without giving Context Lexicon an API key.", `${button({ label: "Read clipboard", iconName: "clipboard", action: "clipboard-capture" })}${button({ label: "Choose file", iconName: "file", action: "choose-capture-file" })}`)}
  <section class="grid-2"><div class="stack"><article class="panel"><div class="panel-header"><div><h2>Quick capture</h2><p>Terms and passages remain staged until you choose the candidates and resolve canonical identity.</p></div><span class="badge green">Local first</span></div><div class="panel-body stack">
    <div class="form-grid"><label class="field">Capture mode<select class="select" id="inbox-mode"><option value="terms" ${(app.state.inboxMode ?? "terms") === "terms" ? "selected" : ""}>Terms / list</option><option value="passage" ${app.state.inboxMode === "passage" ? "selected" : ""}>Passage candidate review</option></select></label><label class="field">Batch familiarity<select class="select" id="inbox-batch-level">${levelOptions(batchLevel)}</select></label></div>
    <label class="field">${app.state.inboxMode === "passage" ? "Passage" : "Word, phrase, or list"}<textarea class="textarea" id="inbox-raw" placeholder="${app.state.inboxMode === "passage" ? "Paste a passage. Candidate terms are proposed for checkbox approval; nothing is silently added." : "Paste one term or a comma, semicolon, tab, bullet, or newline-delimited list."}">${escapeHtml(app.state.inboxRaw ?? "")}</textarea></label>
    <label class="field">Source context (optional)<textarea class="textarea" id="inbox-source-context" maxlength="8000">${escapeHtml(app.state.inboxSourceContext ?? "")}</textarea></label><label class="checkbox-row"><input type="checkbox" id="inbox-source-consent" ${app.state.inboxSourceConsent ? "checked" : ""}/><span>Allow this capture’s source context to be included in an exported definition job</span></label><p class="muted">Excluded by default. Every job asks separately whether to include permitted context.</p>
    <div class="page-actions"><button class="btn btn-primary" data-inbox-action="prepare-preview">${icon("search")}Review candidates</button><button class="btn" data-inbox-action="choose-capture-file">${icon("file")}Capture file</button><input id="inbox-capture-file" type="file" accept=".txt,.md,.markdown,.csv,.json,.jsonl" hidden /></div>
  </div></article>${previewMarkup(preview, batchLevel, app.state.inboxPreviewOffset ?? 0)}${jobMarkup(app.state.inboxLastJob)}${resultMarkup(app.state.inboxLastResult)}</div>
  <aside class="stack"><article class="panel"><div class="panel-header"><div><h2>Inbox status</h2><p>${formatNumber(Object.values(summary).reduce((sum, value) => sum + value, 0))} staged records across the current local dictionary workflow.</p></div></div><div class="panel-body"><div class="tag-list">${Object.entries(summary).filter(([, count]) => count).map(([name, count]) => `<span class="badge">${escapeHtml(name.replaceAll("-", " "))} ${formatNumber(count)}</span>`).join("") || '<span class="muted">Inbox is empty.</span>'}</div></div></article>
    <div class="callout"><strong>Manual definition processing</strong><p>Select resolved captures, export one structured job, run it in any LLM, then import the returned JSON from clipboard or file.</p><div class="page-actions"><button class="btn" data-inbox-action="read-result-clipboard">${icon("clipboard")}Import response from clipboard</button><button class="btn" data-inbox-action="choose-result-file">${icon("file")}Import response file</button><input id="inbox-result-file" type="file" accept=".json" hidden /></div></div>
    <details class="panel" id="inbox-saved-jobs" ${app.state.inboxSavedJobsOpen ? "open" : ""}><summary id="inbox-saved-jobs-summary">Saved definition jobs</summary><div class="panel-body stack-sm">${jobs.records.map((job) => `<article><p><strong>${job.itemCount} items</strong> · ${escapeHtml(job.status.replaceAll("-", " "))}</p><p class="muted">${escapeHtml(job.createdAt)}</p><button class="btn" data-inbox-action="reopen-job" data-job-id="${escapeHtml(job.id)}">Reopen prompt</button></article>`).join("") || "No exported jobs yet."}<div class="page-actions"><button class="btn" data-inbox-action="jobs-previous" ${app.state.inboxJobCursors.length > 1 ? "" : "disabled"}>Previous jobs</button><button class="btn" data-inbox-action="jobs-next" ${jobs.nextCursor ? "" : "disabled"}>Next jobs</button></div></div></details>
    <div class="callout warning"><strong>Model output stays untrusted</strong><p>Validated results stage proposals only. Definitions, tags, and relationship suggestions still require explicit review.</p></div></aside></section>
  <section class="panel mt-4"><div class="panel-header"><div><h2>Captured items</h2><p>${readyCount} visible items are currently eligible for definition jobs.</p></div><div class="page-actions"><select class="select" id="inbox-status-filter" aria-label="Filter Inbox by processing status"><option value="">All statuses</option>${Object.keys(summary).map((name) => `<option value="${escapeHtml(name)}" ${filter === name ? "selected" : ""}>${escapeHtml(name.replaceAll("-", " "))}</option>`).join("")}</select><label class="field">Job source context<select class="select" id="inbox-job-context"><option value="exclude" ${app.state.inboxJobContext !== "include" ? "selected" : ""}>Exclude source context</option><option value="include" ${app.state.inboxJobContext === "include" ? "selected" : ""}>Include only capture-consented context</option></select></label><label class="field">Visible resolved items familiarity<select class="select" id="inbox-ready-level">${levelOptions(app.state.inboxReadyLevel ?? "")}</select></label><button class="btn" data-inbox-action="apply-ready-level">Apply familiarity to visible resolved items</button><button class="btn" data-inbox-action="analyze-visible">Analyze visible identities</button><button class="btn" data-inbox-action="apply-visible">Apply visible identity decisions</button><button class="btn btn-primary" data-inbox-action="create-job" ${selected.size ? "" : "disabled"}>Create definition job · ${selected.size}</button></div></div><div class="panel-body"><div class="page-actions"><button class="btn" data-inbox-action="captures-previous" ${app.state.inboxCaptureCursors.length > 1 ? "" : "disabled"}>Previous captured items</button><span>Page ${app.state.inboxCaptureCursors.length}</span><button class="btn" data-inbox-action="captures-next" ${page.nextCursor ? "" : "disabled"}>Next captured items</button></div>${page.records.length ? `<div class="stack">${page.records.map((capture) => captureRow(capture, analyses[capture.id], nodesById, selected.has(capture.id))).join("")}</div>` : emptyState("clipboard", "Inbox is empty", "Capture terms above. Nothing enters the canonical graph until identity is explicitly resolved.")}</div></section>
  <section class="panel mt-4"><div class="panel-header"><div><h2>Definition proposals</h2><p>Accept, reject, defer, or repair validated proposals. Routine review requires no typing.</p></div><select class="select" id="inbox-proposal-filter" aria-label="Filter definition proposals">${["pending-review", "deferred", "repair-requested", "accepted", "rejected"].map((value) => `<option value="${value}" ${proposalFilter === value ? "selected" : ""}>${value.replaceAll("-", " ")}</option>`).join("")}</select><span class="badge">${proposals.records.length} shown</span></div><div class="panel-body"><div class="page-actions"><button class="btn" data-inbox-action="proposals-previous" ${app.state.inboxProposalCursors.length > 1 ? "" : "disabled"}>Previous proposals</button><span>Page ${app.state.inboxProposalCursors.length}</span><button class="btn" data-inbox-action="proposals-next" ${proposals.nextCursor ? "" : "disabled"}>Next proposals</button></div>${proposals.records.length ? `<div class="stack">${proposals.records.map(proposalCard).join("")}</div>` : emptyState("review", "No pending definition proposals", "Import a validated definition result to stage proposals for review.")}</div></section>`;

  if (app.state.inboxFocusTarget) { const target = container.querySelector(app.state.inboxFocusTarget); target?.focus(); app.state.inboxFocusTarget = null; }
  for (const [id, state] of [["inbox-source-context", "inboxSourceContext"], ["inbox-source-consent", "inboxSourceConsent"], ["inbox-job-context", "inboxJobContext"]]) container.querySelector("#" + id)?.addEventListener("change", (event) => { app.state[state] = event.target.type === "checkbox" ? event.target.checked : event.target.value; });
  container.querySelector("#inbox-source-context")?.addEventListener("input", (event) => { app.state.inboxSourceContext = event.target.value; });
  container.querySelector("#inbox-proposal-filter")?.addEventListener("change", (event) => { app.state.inboxProposalFilter = event.target.value; app.state.inboxProposalCursors = [null]; app.state.inboxFocusTarget = "#inbox-proposal-filter"; renderInbox(container, app); });
  container.querySelectorAll("[data-proposal-edit]").forEach((input) => input.addEventListener("change", () => { const id = CSS.escape(input.dataset.proposalEdit), field = container.querySelector('[data-proposal-edit-field="' + id + '"]'), correction = container.querySelector('[data-proposal-correction="' + id + '"]'); field.hidden = !input.checked; correction.disabled = !input.checked; input.setAttribute("aria-expanded", String(input.checked)); if (input.checked) correction.focus(); }));
  container.querySelector("#inbox-saved-jobs")?.addEventListener("toggle", (event) => { if (isCurrent()) app.state.inboxSavedJobsOpen = event.target.open; });
  container.querySelector("#inbox-mode")?.addEventListener("change", (event) => { app.state.inboxMode = event.target.value; app.state.inboxCapturePreview = []; renderInbox(container, app); });
  container.querySelector("#inbox-batch-level")?.addEventListener("change", (event) => { app.state.inboxBatchLevel = event.target.value; for (const item of preview) if (!item.selfLevelOverridden) item.selfLevel = event.target.value; container.querySelectorAll("[data-preview-level]").forEach((input) => { input.value = preview[Number(input.dataset.previewLevel)].selfLevel; }); });
  container.querySelector("#inbox-ready-level")?.addEventListener("change", (event) => { app.state.inboxReadyLevel = event.target.value; });
  container.querySelector("#inbox-raw")?.addEventListener("input", (event) => { app.state.inboxRaw = event.target.value; });
  container.querySelector("#inbox-status-filter")?.addEventListener("change", (event) => { app.state.inboxStatusFilter = event.target.value; app.state.inboxCaptureCursors = [null]; app.state.inboxFocusTarget = "#inbox-status-filter"; renderInbox(container, app); });
  container.querySelectorAll("[data-preview-select]").forEach((input) => input.addEventListener("change", (event) => { preview[Number(event.target.dataset.previewSelect)].selected = event.target.checked; }));
  container.querySelectorAll("[data-preview-level]").forEach((input) => input.addEventListener("change", (event) => { preview[Number(event.target.dataset.previewLevel)].selfLevel = event.target.value; preview[Number(event.target.dataset.previewLevel)].selfLevelOverridden = true; }));
  container.querySelectorAll("[data-job-select]").forEach((input) => input.addEventListener("change", (event) => { event.target.checked ? selected.add(event.target.dataset.jobSelect) : selected.delete(event.target.dataset.jobSelect); const button = container.querySelector('[data-inbox-action="create-job"]'); button.disabled = !selected.size; button.textContent = "Create definition job · " + selected.size; }));

  container.querySelector("#inbox-capture-file").onchange = async (event) => {
    const file = event.target.files?.[0]; if (!file) return;
    try {
      const raw = await readFileAsText(file, { maximumBytes: 10_000_000, label: "Capture file" });
      const classified = classifyCapturePayload(raw, { filename: file.name, mimeType: file.type });
      if (classified.kind === "definition-result") { await importDefinitionPayload(app, classified.value); await renderInbox(container, app); return; }
      if (classified.kind === "question-result") throw new Error("Question-result import is reserved for Practice (#28); it will not be treated as vocabulary.");
      if (classified.kind === "capture-contract") { await stageCaptureContract(app, classified.value); app.notify("Capture contract staged", `${classified.value.items.length} items`, "success"); await renderInbox(container, app); return; }
      app.state.inboxRaw = raw; app.state.inboxCaptureSource = { kind: "file", title: file.name, inputMode: classified.inputMode };
      app.state.inboxPreviewOffset = 0; app.state.inboxCapturePreview = classified.terms.map((term) => ({ term, sourceContext: null, selected: true, selfLevel: app.state.inboxBatchLevel ?? "" }));
      await renderInbox(container, app);
    } catch (error) { app.notify("Capture file blocked", error.message, "error"); }
    finally { event.target.value = ""; }
  };
  container.querySelector("#inbox-result-file").onchange = async (event) => {
    const file = event.target.files?.[0]; if (!file) return;
    try { await importDefinitionPayload(app, await readFileAsText(file, { maximumBytes: 25_000_000, label: "Definition result" })); await renderInbox(container, app); app.notify("Definition result staged", "Review the validated proposals below.", "success"); }
    catch (error) { app.notify("Definition result blocked", error.message, "error"); }
    finally { event.target.value = ""; }
  };

  let actionPending = false;
  container.onclick = async (event) => {
    const actionButton = event.target.closest("[data-inbox-action], [data-action]"), action = actionButton?.dataset.inboxAction ?? actionButton?.dataset.action;
    if (!isCurrent() || actionPending) return;
    if (!action && !event.target.closest("[data-proposal-action]")) return;
    actionPending = true;
    try {
      if (["jobs-previous", "jobs-next"].includes(action)) { if (action.endsWith("previous")) { if (app.state.inboxJobCursors.length > 1) app.state.inboxJobCursors.pop(); } else if (jobs.nextCursor) app.state.inboxJobCursors.push(jobs.nextCursor); app.state.inboxSavedJobsOpen = true; app.state.inboxFocusTarget = "#inbox-saved-jobs-summary"; await renderInbox(container, app); return; }
      if (action === "reopen-job") { app.state.inboxLastJob = await dictionary.getDefinitionJob(event.target.closest("[data-job-id]").dataset.jobId); app.state.inboxFocusTarget = '[data-inbox-action="copy-job"]'; await renderInbox(container, app); return; }
      if (["preview-previous", "preview-next"].includes(action)) { app.state.inboxPreviewOffset = Math.max(0, (app.state.inboxPreviewOffset ?? 0) + (action.endsWith("next") ? 50 : -50)); app.state.inboxFocusTarget = '[data-inbox-action="' + action + '"]'; await renderInbox(container, app); return; }
      if (["captures-previous", "captures-next", "proposals-previous", "proposals-next"].includes(action)) {
        const captures = action.startsWith("captures"), cursors = captures ? app.state.inboxCaptureCursors : app.state.inboxProposalCursors;
        if (action.endsWith("previous")) { if (cursors.length > 1) cursors.pop(); } else { const next = captures ? page.nextCursor : proposals.nextCursor; if (next) cursors.push(next); }
        app.state.inboxFocusTarget = captures ? "#inbox-status-filter" : "#inbox-proposal-filter"; await renderInbox(container, app); return;
      }
      if (action === "analyze-visible") {
        app.state.inboxIdentityAnalyses ??= {};
        for (const capture of page.records.filter((item) => ["captured", "identity-analysis", "needs-decision", "deferred"].includes(item.identityStatus))) app.state.inboxIdentityAnalyses[capture.id] = await dictionary.analyzeCaptureIdentity(capture.id);
        app.state.inboxFocusTarget = "[data-identity-choice]"; await renderInbox(container, app); return;
      }
      if (action === "apply-visible") {
        const decisions = [...container.querySelectorAll("[data-identity-choice]")].map((input) => ({ id: input.dataset.identityChoice, value: input.value }));
        if (!decisions.length) throw new Error("Analyze visible identities and review their choices first.");
        for (const { id, value } of decisions) { const [decision, ...rest] = value.split(":"), key = "identity:" + id + ":" + value;
          await dictionary.updateCaptureIdentityDecision(id, { action: decision, nodeId: decision === "reuse" ? rest.join(":") : null, operationId: operationId(app, key) }); clearOperation(app, key); delete app.state.inboxIdentityAnalyses?.[id]; }
        app.state.inboxFocusTarget = "[data-job-select]"; await app.reload(false); await renderInbox(container, app); return;
      }
      if (action === "apply-capture-level" || action === "apply-ready-level") {
        const selectedId = event.target.closest("[data-capture-id]")?.dataset.captureId;
        const captures = action === "apply-capture-level" ? page.records.filter((item) => item.id === selectedId && item.nodeId) : page.records.filter((item) => item.nodeId);
        if (!captures.length) throw new Error("Resolve at least one visible capture identity before setting familiarity.");
        const learner = await app.repository.learning.ensureDefaultLearnerProfile();
        for (const capture of captures) { const value = action === "apply-capture-level" ? container.querySelector('[data-capture-level="' + CSS.escape(capture.id) + '"]').value : container.querySelector("#inbox-ready-level").value, level = value === "" ? null : Number(value), key = "capture-level:" + capture.id + ":" + value;
          await app.repository.learning.setInitialSelfLevel(learner.id, capture.nodeId, level, operationId(app, key), { captureItemId: capture.id }); clearOperation(app, key); }
        app.state.inboxFocusTarget = action === "apply-capture-level" ? '[data-capture-level="' + CSS.escape(selectedId) + '"]' : "#inbox-ready-level"; await renderInbox(container, app); app.notify("Initial familiarity saved", "Self assessment remains Untested.", "success"); return;
      }
      if (action === "revisit") { selected.add(event.target.closest("[data-capture-id]").dataset.captureId); app.state.inboxFocusTarget = '[data-inbox-action="create-job"]'; await renderInbox(container, app); return; }
      if (action === "review-valid") { app.state.inboxProposalFilter = "pending-review"; app.state.inboxProposalCursors = [null]; app.state.inboxFocusTarget = "#inbox-proposal-filter"; await renderInbox(container, app); return; }
      if (action === "export-invalid") { const last = app.state.inboxLastResult, invalid = new Set(last.classifications.filter((item) => item.classification !== "valid").map((item) => item.itemId)); downloadJson("context-lexicon-definition-invalid-records.json", { jobId: last.jobId, classifications: last.classifications.filter((item) => invalid.has(item.itemId)), items: app.state.inboxLastResultInput.items.filter((item) => invalid.has(item.itemId)) }); return; }
      if (action === "repair-result") {
        const last = app.state.inboxLastResult, job = await dictionary.getDefinitionJob(last.jobId), invalid = new Set(last.classifications.filter((item) => ["repairable", "missing", "rejected"].includes(item.classification)).map((item) => item.itemId));
        const captureItemIds = job.items.filter((item) => invalid.has(item.itemId)).map((item) => item.captureItemId);
        if (!captureItemIds.length) throw new Error("There are no missing or repairable known items. Use Repair on an individual proposal.");
        app.state.inboxLastJob = await dictionary.createDefinitionJob({ captureItemIds, operationId: operationId(app, "repair-result:" + job.jobId), repairOfJobId: job.jobId, includeSourceContext: false }); try { await copyText(JSON.stringify(app.state.inboxLastJob, null, 2)); } catch { app.notify("Clipboard unavailable", "The repair job is ready. Use Export prompt file.", "error"); } app.state.inboxFocusTarget = '[data-inbox-action="copy-job"]'; await renderInbox(container, app); return;
      }
      if (action === "reject-result") {
        const last = app.state.inboxLastResult; await dictionary.rejectDefinitionResult(last.jobId, operationId(app, "reject-result:" + last.jobId)); app.state.inboxLastResult = null; app.state.inboxLastResultInput = null; await renderInbox(container, app); return;
      }
      if (action === "clipboard-capture") { app.state.inboxRaw = await readClipboard(); app.state.inboxCaptureSource = { kind: "clipboard", title: null }; app.state.inboxCapturePreview = []; app.state.inboxFocusTarget = "#inbox-raw"; await renderInbox(container, app); return; }
      if (action === "choose-result-file") { container.querySelector("#inbox-result-file")?.click(); return; }
      if (action === "choose-capture-file") { container.querySelector("#inbox-capture-file")?.click(); return; }
      if (action === "prepare-preview") {
        const raw = app.state.inboxRaw ?? "";
        let candidates;
        if (app.state.inboxMode !== "passage") {
          const classified = classifyCapturePayload(raw);
          if (classified.kind === "definition-result") { await importDefinitionPayload(app, classified.value); await renderInbox(container, app); return; }
          if (classified.kind === "question-result") throw new Error("Question-result import is reserved for Practice (#28); it will not be treated as vocabulary.");
          if (classified.kind === "capture-contract") { await stageCaptureContract(app, classified.value); app.state.inboxRaw = ""; await renderInbox(container, app); return; }
          candidates = classified.terms.map((term) => ({ term, sourceContext: null }));
          app.state.inboxCaptureSource = { ...(app.state.inboxCaptureSource ?? { kind: "manual-paste", title: null }), inputMode: classified.inputMode };
        } else { candidates = extractPassageCandidates(raw); app.state.inboxCaptureSource = { kind: "passage", title: null }; }
        app.state.inboxPreviewOffset = 0; app.state.inboxCapturePreview = candidates.map((item) => ({ ...item, selected: true, selfLevel: app.state.inboxBatchLevel ?? "" }));
        if (!candidates.length) app.notify("No capture candidates", "Enter at least one bounded term or passage candidate.", "error");
        await renderInbox(container, app); return;
      }
      if (action === "discard-preview") { app.state.inboxCapturePreview = []; await renderInbox(container, app); return; }
      if (action === "commit-capture") {
        const chosen = (app.state.inboxCapturePreview ?? []).filter((item) => item.selected);
        if (!chosen.length) throw new Error("Select at least one candidate to capture.");
        const result = await dictionary.createCaptureBatch(captureContract(app, app.state.inboxCapturePreview, app.state.inboxCaptureSource ?? { kind: "manual-paste" }));
        resetCaptureDraft(app);
        app.notify("Captured to Inbox", `${result.items.length} staged item${result.items.length === 1 ? "" : "s"}.`, "success"); await renderInbox(container, app); return;
      }
      if (action === "analyze-identity") {
        const id = event.target.closest("[data-capture-id]").dataset.captureId;
        app.state.inboxIdentityAnalyses ??= {}; app.state.inboxIdentityAnalyses[id] = await dictionary.analyzeCaptureIdentity(id); await renderInbox(container, app); return;
      }
      if (action === "commit-identity") {
        const id = event.target.closest("[data-capture-id]").dataset.captureId, select = container.querySelector(`[data-identity-choice="${CSS.escape(id)}"]`), value = select.value;
        const [decision, ...rest] = value.split(":"); const key = `identity:${id}:${value}`;
        await dictionary.updateCaptureIdentityDecision(id, { action: decision, nodeId: decision === "reuse" ? rest.join(":") : null, operationId: operationId(app, key) });
        clearOperation(app, key); delete app.state.inboxIdentityAnalyses?.[id]; await app.reload(false); await renderInbox(container, app); return;
      }
      if (action === "create-job") {
        if (!selected.size) throw new Error("Select at least one resolved capture item.");
        const key = `job:${[...selected].sort().join("|")}:${app.state.inboxJobContext ?? "exclude"}`;
        const job = await dictionary.createDefinitionJob({ captureItemIds: [...selected], operationId: operationId(app, key), includeSourceContext: app.state.inboxJobContext === "include", repairOfJobId: null });
        clearOperation(app, key); selected.clear(); app.state.inboxLastJob = job; app.state.inboxFocusTarget = '[data-inbox-action="copy-job"]'; await renderInbox(container, app); return;
      }
      if (action === "copy-job") { await copyText(JSON.stringify(app.state.inboxLastJob, null, 2)); app.notify("Prompt package copied", "Paste it into the LLM of your choice.", "success"); return; }
      if (action === "export-job") { downloadJson(`context-lexicon-definition-job-${app.state.inboxLastJob.jobId.replace(/[^a-z0-9_-]/gi, "-")}.json`, app.state.inboxLastJob); return; }
      if (action === "read-result-clipboard") { await importDefinitionPayload(app, await readClipboard()); await renderInbox(container, app); app.notify("Definition result staged", "Review the validated proposals below.", "success"); return; }
      if (action === "open-dictionary") { app.state.dictionarySelectedNodeId = event.target.closest("[data-node-id]").dataset.nodeId; location.hash = "#/dictionary?node=" + encodeURIComponent(app.state.dictionarySelectedNodeId); return; }

      const proposalAction = event.target.closest("[data-proposal-action]")?.dataset.proposalAction;
      if (proposalAction) {
        const proposalId = event.target.closest("[data-proposal-id]").dataset.proposalId;
        const proposal = proposals.records.find((item) => item.id === proposalId); if (!proposal) return;
        const actionMap = { "accept-preferred": "accept", accept: "accept", reject: "reject", defer: "defer", repair: "repair" };
        const key = `proposal:${proposalId}:${proposalAction}`;
        const accepting = actionMap[proposalAction] === "accept", selectorId = CSS.escape(proposalId);
        const reviewChoices = accepting ? {
          excludedSections: [...container.querySelectorAll('[data-proposal-section="' + selectorId + '"]')].filter((input) => !input.checked).map((input) => input.value),
          shortDefinitionCorrection: container.querySelector('[data-proposal-edit="' + selectorId + '"]')?.checked ? container.querySelector('[data-proposal-correction="' + selectorId + '"]').value : null,
          personalTags: [...container.querySelectorAll('[data-proposal-personal-tag="' + selectorId + '"]:checked')].map((input) => input.value),
          canonicalTags: [...container.querySelectorAll('[data-proposal-canonical-tag="' + selectorId + '"]:checked')].map((input) => input.value),
          routeRelationships: Boolean(container.querySelector('[data-proposal-relations="' + selectorId + '"]')?.checked)
        } : {};
        await dictionary.applyDefinitionProposalDecision(proposalId, { action: actionMap[proposalAction], makePreferred: proposalAction === "accept-preferred", supersedesId: null, operationId: operationId(app, key), ...reviewChoices });
        clearOperation(app, key);
        if (proposalAction === "repair") app.state.inboxLastJob = await dictionary.createDefinitionJob({ captureItemIds: [proposal.captureItemId], operationId: operationId(app, "repair:" + proposal.id), repairOfJobId: proposal.jobId, includeSourceContext: false });
        app.state.inboxFocusTarget = proposalAction === "repair" ? '[data-inbox-action="copy-job"]' : "#inbox-proposal-filter";
        await app.reload(false); await renderInbox(container, app); app.notify("Proposal reviewed", proposalAction.replace("-", " "), "success"); return;
      }
    } catch (error) { if (error.code === "INBOX_CLIPBOARD_UNAVAILABLE" || action === "copy-job") { app.notify("Clipboard unavailable", "Use the file controls or paste terms into Quick capture. " + error.message, "error"); if (action === "clipboard-capture") container.querySelector("#inbox-raw")?.focus(); } else app.notify("Inbox operation blocked", error.message, "error"); }
    finally { actionPending = false; }
  };
}
