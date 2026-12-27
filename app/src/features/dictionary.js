import { familiarityMarkup } from "./practice.js";
import { DictionaryViewRepository } from "../data/dictionaryViewRepository.js";
import { isActiveEdge } from "../domain/graph.js";
import { openFormDialog } from "../ui/dialog.js";
import { createId } from "../domain/model.js";
import { emptyState, escapeHtml, formatDate, formatNumber, kindBadge, pageHeader } from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { preferredLabel } from "../domain/curationEdits.js";

const renderGenerations = new WeakMap();

const LEVELS = [
  ["", "Any familiarity"], ["0", "0 · Unknown"], ["1", "1 · Seen"], ["2", "2 · Recognize"],
  ["3", "3 · Explain"], ["4", "4 · Apply"], ["5", "5 · Teach"]
];
const SELF_LEVEL_LABELS = ["Unknown", "Seen", "Recognize", "Explain", "Apply", "Teach"];

function viewRepository(app) {
  app.state.dictionaryViewRepository ??= new DictionaryViewRepository(app.repository.database);
  return app.state.dictionaryViewRepository;
}

function selectedNodeFromHash() {
  const query = location.hash.includes("?") ? location.hash.slice(location.hash.indexOf("?") + 1) : "";
  return new URLSearchParams(query).get("node");
}

function dictionaryDeepLink(nodeId, language = null) {
  return `#/dictionary?node=${encodeURIComponent(nodeId)}${language ? `&language=${encodeURIComponent(language)}` : ""}`;
}

function check(name, label, checked) {
  return `<label class="checkbox-row"><input type="checkbox" data-dictionary-filter="${name}" ${checked ? "checked" : ""}/><span>${escapeHtml(label)}</span></label>`;
}

function filterState(app) {
  app.state.dictionaryFilters ??= { query: "", letter: "", unresolvedAmbiguity: false, language: "", status: "active", personalTag: "", canonicalTag: "", kind: "", selfLevel: "", favorite: false, missingDefinition: false, recentlyCaptured: false, recentlyDefined: false, repeatedEncounter: false, evidenceStatus: "" };
  return app.state.dictionaryFilters;
}

function badge(label, tone = "") {
  return `<span class="badge ${tone}">${escapeHtml(label)}</span>`;
}

function rowMarkup(item, selectedNodeId, aliases) {
  const { entry, node, definition, learningState, encounterCount, lastEncounteredAt } = item;
  return `<tr data-dictionary-node="${escapeHtml(node.id)}" class="${node.id === selectedNodeId ? "selected" : ""}">
    <td class="term-cell"><strong><a href="${escapeHtml(dictionaryDeepLink(node.id, entry.language))}" aria-current="${node.id === selectedNodeId ? "true" : "false"}">${escapeHtml(preferredLabel(node, aliases, entry.language))}</a></strong><span>${escapeHtml(definition?.shortDefinition ?? "Definition pending")}</span></td>
    <td>${kindBadge(node.kind)}</td>
    <td>${learningState ? badge(`Self ${learningState.selfLevel ?? "—"} · initial prior`, "violet") : badge("Untested")}<div>${escapeHtml(item.familiaritySummary ?? "Familiarity unavailable")}</div></td>
    <td>${entry.personalTags.length ? entry.personalTags.slice(0, 2).map((tag) => badge(tag)).join("") : '<span class="muted">—</span>'}</td>
    <td>${entry.favorite ? badge("Favorite", "amber") : '<span class="muted">—</span>'}</td>
    <td class="numeric">${encounterCount}</td>
    <td>${lastEncounteredAt ? escapeHtml(formatDate(lastEncounteredAt)) : '<span class="muted">—</span>'}</td>
  </tr>`;
}

function activityMarkup(activity) {
  if (!activity.length) return '<p class="muted">No dictionary activity has been recorded for this entry.</p>';
  return `<div class="quick-list">${activity.slice(0, 12).map((event) => `<div class="quick-row"><span class="quick-row-icon">${icon("history")}</span><span class="quick-row-main"><strong>${escapeHtml(event.eventType.replaceAll("_", " "))}</strong><span>${escapeHtml(formatDate(event.occurredAt))}</span></span></div>`).join("")}</div>`;
}

function detailMarkup(detail, app) {
  if (!detail) return emptyState("library", "Select a dictionary entry", "Choose a row or open a stable Dictionary deep link to inspect accepted definitions, familiarity, history, provenance, and graph context.");
  const { entry, node, definition, learningState, encounterCount, lastEncounteredAt, history, activity } = detail;
  const edges = app.snapshot.edges.filter((edge) => isActiveEdge(edge) && (edge.sourceNodeId === node.id || edge.targetNodeId === node.id));
  const byId = new Map(app.snapshot.nodes.map((item) => [item.id, item]));
  const sameLabel = app.snapshot.nodes.filter((item) => item.id !== node.id && item.status !== "rejected" && item.normalizedLabel === node.normalizedLabel);
  return `<div class="panel-header"><div><h2>${escapeHtml(preferredLabel(node, app.snapshot.canonicalAliases ?? [], entry.language))}</h2><p>${escapeHtml(node.kind)} · ${escapeHtml(entry.language)} · canonical ID <code>${escapeHtml(node.id)}</code></p></div>${kindBadge(node.kind)}</div><div class="panel-body stack">
    <div class="tag-list">${learningState ? badge(`Self ${learningState.selfLevel ?? "—"} · initial prior`, "violet") : badge("Self — · Untested")}${entry.favorite ? badge("Favorite", "amber") : ""}${entry.status !== "active" ? badge(entry.status) : ""}</div>
    <div><span class="field-label">Short definition</span><p class="mb-0">${escapeHtml(definition?.shortDefinition ?? "No preferred definition has been accepted yet.")}</p></div>
    ${detail.practiceProjection?familiarityMarkup(detail.practiceProjection):""}
    <div class="form-grid"><label class="field">Self-assessed familiarity<select class="select" id="dictionary-self-level"><option value="" ${learningState?.selfLevel === null || learningState?.selfLevel === undefined ? "selected" : ""}>Defer selection</option>${SELF_LEVEL_LABELS.map((label, value) => `<option value="${value}" ${learningState?.selfLevel === value ? "selected" : ""}>${value} · ${label}</option>`).join("")}</select></label><div class="field"><span class="field-label">Evidence</span><div class="mt-2">${badge(detail.practiceProjection?.evidenceStatus ?? learningState?.evidenceStatus ?? "untested", "blue")}</div></div></div>
    <div class="page-actions"><a class="btn" href="#/practice?node=${encodeURIComponent(node.id)}">Practice now</a><span class="badge">${detail.questionCoverage??0} active questions</span><button class="btn ${entry.favorite ? "btn-primary" : ""}" data-dictionary-action="toggle-favorite">${icon("save")} ${entry.favorite ? "Remove favorite" : "Favorite"}</button>${definition && node.description !== definition.shortDefinition ? `<button class="btn" data-dictionary-action="adopt-description">Adopt short definition as graph description</button>` : ""}<button class="btn" data-dictionary-action="open-graph">${icon("graph")}Open in graph</button><button class="btn" data-dictionary-action="copy-link">${icon("copy")}Copy deep link</button></div>
    <div class="metric-grid"><div class="metric"><span>Encounters</span><strong>${formatNumber(encounterCount)}</strong></div><div class="metric"><span>Last encountered</span><strong>${lastEncounteredAt ? escapeHtml(formatDate(lastEncounteredAt)) : "—"}</strong></div><div class="metric"><span>Last Practice</span><strong>${escapeHtml(detail.practiceProjection?.lastPracticedAt ? formatDate(detail.practiceProjection.lastPracticedAt) : "Not yet practiced")}</strong></div><div class="metric"><span>Definition versions</span><strong>${history.length}${detail.historyHasMore ? "+" : ""}</strong></div></div>
    <div><span class="field-label">Tags</span><div class="tag-list mt-2">${((node.tags ?? []).map((tag) => badge(tag, "blue")).join("") + entry.personalTags.map((tag) => badge(tag)).join("")) || '<span class="muted">No tags</span>'}</div></div>
    ${definition ? `<details><summary><strong>Standard definition</strong></summary><div class="stack-sm mt-2"><p>${escapeHtml(definition.standardDefinition)}</p>${definition.whyItMatters ? `<div><span class="field-label">Why it matters</span><p>${escapeHtml(definition.whyItMatters)}</p></div>` : ""}${definition.examples.length ? `<div><span class="field-label">Example</span><p>${escapeHtml(definition.examples[0])}</p></div>` : ""}${definition.nonExamples.length ? `<div><span class="field-label">Non-example</span><p>${escapeHtml(definition.nonExamples[0])}</p></div>` : ""}${definition.commonConfusions.length ? `<div><span class="field-label">Common confusion</span><p>${escapeHtml(definition.commonConfusions[0].label)} — ${escapeHtml(definition.commonConfusions[0].distinction)}</p></div>` : ""}</div></details>
    <details><summary><strong>Advanced definition and provenance</strong></summary><div class="stack-sm mt-2">${definition.technicalDefinition ? `<p>${escapeHtml(definition.technicalDefinition)}</p>` : '<p class="muted">No technical definition recorded.</p>'}<div><span class="field-label">Provenance</span><p class="muted">Job ${escapeHtml(definition.provenance.jobId ?? "manual")} · ${escapeHtml(definition.provenance.provider?.kind ?? "unspecified")} · ${escapeHtml(definition.provenance.promptVersion)}</p></div><div><span class="field-label">Definition history</span><div class="quick-list mt-2">${history.map((version) => `<div class="quick-row"><span class="quick-row-main"><strong>Version ${version.versionNumber}${entry.preferredDefinitionVersionId === version.id ? " · preferred" : ""}</strong><span>${escapeHtml(version.shortDefinition)}</span></span>${entry.preferredDefinitionVersionId !== version.id ? `<button class="btn btn-sm" data-prefer-definition="${escapeHtml(version.id)}">Prefer</button>` : ""}</div>`).join("")}</div></div></div></details>` : ""}
    ${detail.unresolvedAmbiguity ? `<div class="callout warning"><strong>Unresolved definition ambiguity</strong><p>Review the pending, deferred, or repair-requested proposal in Inbox before accepting this sense.</p><a class="btn" href="#/inbox">Review in Inbox</a></div>` : ""}
    <details><summary><strong>Graph context</strong></summary><div class="stack-sm mt-2">${edges.length ? `<div class="quick-list">${edges.slice(0, 20).map((edge) => { const otherId = edge.sourceNodeId === node.id ? edge.targetNodeId : edge.sourceNodeId; return `<div class="quick-row"><span class="quick-row-main"><strong>${escapeHtml(byId.get(otherId)?.canonicalLabel ?? otherId)}</strong><span>${escapeHtml(edge.relationType.replaceAll("_", " "))}</span></span></div>`; }).join("")}</div>` : '<p class="muted">No graph relationships recorded.</p>'}${sameLabel.length ? `<div class="callout warning"><strong>Alternative canonical senses</strong><p>${sameLabel.map((item) => escapeHtml(`${item.canonicalLabel} · ${item.kind} · ${item.id}`)).join("<br>")}</p></div>` : ""}</div></details>
    <details><summary><strong>Recent activity</strong></summary><div class="mt-2">${activityMarkup(activity)}</div></details>
  </div>`;
}

export async function renderDictionary(container, app) {
  if (!container.isConnected || (app.isRenderCurrent && !app.isRenderCurrent(container))) return;
  const generation = (renderGenerations.get(container) ?? 0) + 1;
  renderGenerations.set(container, generation);
  const isCurrent = () => container.isConnected && renderGenerations.get(container) === generation && (!app.isRenderCurrent || app.isRenderCurrent(container));
  const focused = container.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = focused?.id || focused?.dataset.dictionaryAction || null;
  const selection = focused?.selectionStart == null ? null : [focused.selectionStart, focused.selectionEnd];
  const filters = filterState(app);
  const service = viewRepository(app);
  const requestedNodeId = selectedNodeFromHash() ?? app.state.dictionarySelectedNodeId ?? null;
  const cursor = app.state.dictionaryCursor ?? null;
  const kinds = [...new Set(app.snapshot.nodes.map((node) => node.kind))].sort();
  const tagSuggestions = new Set();
  for (const node of app.snapshot.nodes) {
    for (const tag of node.tags ?? []) { tagSuggestions.add(tag); if (tagSuggestions.size >= 200) break; }
    if (tagSuggestions.size >= 200) break;
  }
  const canonicalTags = [...tagSuggestions].sort();
  const page = await service.getPage({
    query: filters.query, letter: filters.letter || null, unresolvedAmbiguity: filters.unresolvedAmbiguity ? true : null, language: filters.language || null, status: filters.status || null, personalTag: filters.personalTag || null,
    canonicalTag: filters.canonicalTag || null, favorite: filters.favorite ? true : null, kind: filters.kind || null,
    selfLevel: filters.selfLevel === "" ? null : Number(filters.selfLevel), evidenceStatus: filters.evidenceStatus || null,
    missingDefinition: filters.missingDefinition ? true : null, recentlyCaptured: filters.recentlyCaptured ? true : null,
    recentlyDefined: filters.recentlyDefined ? true : null, repeatedEncounter: filters.repeatedEncounter ? true : null, cursor, limit: 50
  });
  const selectedNodeId = requestedNodeId ?? page.records[0]?.node.id ?? null;
  const context = app.repository?.database ? await new ContextRepository(app.repository.database).load(page.records.map(item => item.node.id), { language: filters.language || "en" }) : { entries: [], evaluatedAt: null };
  const learningEntries = new Map(context.entries.map(e => [e.nodeId, e]));
  for (const item of page.records) item.familiaritySummary = conciseFamiliarity(learningEntries.get(item.node.id), context.evaluatedAt);
  if (!isCurrent()) return;
  const hashLanguage = new URLSearchParams(location.hash.split("?")[1] ?? "").get("language");
  const detail = selectedNodeId ? await service.getEntry(selectedNodeId, hashLanguage || filters.language || null) : null;
  if (!isCurrent()) return;
  if (detail) { detail.practiceProjection=await app.repository.practice.familiarity(selectedNodeId); detail.questionCoverage=(await app.repository.practice.getQuestionPage({nodeId:selectedNodeId,limit:250})).records.length; }
  if (!isCurrent()) return;
  if (selectedNodeId) app.state.dictionarySelectedNodeId = selectedNodeId;

  container.innerHTML = `${pageHeader("Dictionary", "Browse accepted definitions by stable canonical identity, keep self-assessment separate from evidence, and disclose deeper graph/history context only when needed.", `<button class="btn btn-primary" data-dictionary-action="go-inbox">${icon("clipboard")}Open Inbox</button>`)}
  <section class="split-layout"><article class="panel"><div class="toolbar"><div class="search-field toolbar-grow">${icon("search")}<input class="input" id="dictionary-search" type="search" aria-label="Search canonical labels" value="${escapeHtml(filters.query)}" placeholder="Search canonical labels" /></div><select class="select" id="dictionary-kind" aria-label="Entry kind"><option value="">All kinds</option>${kinds.map((kind) => `<option value="${escapeHtml(kind)}" ${filters.kind === kind ? "selected" : ""}>${escapeHtml(kind)}</option>`).join("")}</select><select class="select" id="dictionary-level" aria-label="Self-assessed familiarity filter">${LEVELS.map(([value, label]) => `<option value="${value}" ${String(filters.selfLevel) === value ? "selected" : ""}>${label}</option>`).join("")}</select><select class="select" id="dictionary-letter" aria-label="Browse A to Z"><option value="">A to Z: all</option>${Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (letter) => `<option value="${letter.toLowerCase()}" ${filters.letter === letter.toLowerCase() ? "selected" : ""}>${letter}</option>`).join("")}</select><button class="btn btn-sm" data-dictionary-action="toggle-filters" aria-controls="dictionary-filter-panel" aria-expanded="${Boolean(app.state.dictionaryFiltersOpen)}">${icon("filter")}Filters</button></div>
    <div class="panel-body stack-sm ${app.state.dictionaryFiltersOpen ? "" : "hidden"}" id="dictionary-filter-panel"><div class="form-grid"><label class="field">Canonical tag<input class="input" id="dictionary-canonical-tag" list="dictionary-canonical-tags" value="${escapeHtml(filters.canonicalTag)}" placeholder="Any canonical tag" /><datalist id="dictionary-canonical-tags">${canonicalTags.map((tag) => `<option value="${escapeHtml(tag)}"></option>`).join("")}</datalist><span class="muted">Up to 200 suggestions; enter any exact tag.</span></label><label class="field">Personal tag<input class="input" id="dictionary-personal-tag" value="${escapeHtml(filters.personalTag)}" placeholder="exact personal tag" /></label><label class="field">Status<select class="select" id="dictionary-status"><option value="">Any status</option><option value="active" ${filters.status === "active" ? "selected" : ""}>Active</option><option value="archived" ${filters.status === "archived" ? "selected" : ""}>Archived</option></select></label></div><div class="tag-list">${check("favorite", "Favorites", filters.favorite)}${check("missingDefinition", "Missing preferred definition", filters.missingDefinition)}${check("evidenceStatus", "Untested", filters.evidenceStatus === "untested")}${check("recentlyCaptured", "Recently captured", filters.recentlyCaptured)}${check("recentlyDefined", "Recently defined", filters.recentlyDefined)}${check("repeatedEncounter", "Repeated encounters", filters.repeatedEncounter)}${check("unresolvedAmbiguity", "Unresolved definition ambiguity", filters.unresolvedAmbiguity)}</div></div>
    <div class="table-wrap" style="max-height:calc(100vh - 280px)"><table class="data-table"><thead><tr><th>Entry</th><th>Kind</th><th>Familiarity</th><th>Personal tags</th><th>Favorite</th><th>Encounters</th><th>Last seen</th></tr></thead><tbody>${page.records.map((item) => rowMarkup(item, selectedNodeId, app.snapshot.canonicalAliases ?? [])).join("")}</tbody></table>${page.records.length ? "" : emptyState("search", "No matching Dictionary entries", page.nextCursor ? "No matches in this bounded scan. Choose Next to continue searching later entries." : "Adjust the filters or capture/define entries in Inbox.")}</div>
    <div class="panel-body"><div class="page-actions"><button class="btn" data-dictionary-action="previous-page" ${(app.state.dictionaryCursorStack?.length ?? 0) ? "" : "disabled"}>Previous</button><button class="btn" data-dictionary-action="next-page" ${page.nextCursor ? "" : "disabled"}>Next</button><span class="muted" role="status">${page.records.length} shown · ${page.scanned} scanned in this bounded page</span></div></div></article>
    <aside class="panel sticky-panel">${detailMarkup(detail, app)}</aside></section>`;

  if (focusKey) {
    const restore = container.querySelector(`#${CSS.escape(focusKey)}`) ?? container.querySelector(`[data-dictionary-action="${CSS.escape(focusKey)}"]`);
    restore?.focus({ preventScroll: true });
    if (selection && restore?.setSelectionRange) { try { restore.setSelectionRange(...selection); } catch { /* Non-text inputs do not expose selection. */ } }
  }
  const rerenderFromStart = () => { if (!isCurrent()) return; app.state.dictionaryCursor = null; app.state.dictionaryCursorStack = []; renderDictionary(container, app).catch((error) => app.notify("Dictionary query blocked", error.message, "error")); };
  container.querySelector("#dictionary-search")?.addEventListener("input", (event) => { filters.query = event.target.value; clearTimeout(app.state.dictionarySearchTimer); app.state.dictionarySearchTimer = setTimeout(rerenderFromStart, 120); });
  container.querySelector("#dictionary-letter")?.addEventListener("change", (event) => { filters.letter = event.target.value; rerenderFromStart(); });
  container.querySelector("#dictionary-kind")?.addEventListener("change", (event) => { filters.kind = event.target.value; rerenderFromStart(); });
  container.querySelector("#dictionary-level")?.addEventListener("change", (event) => { filters.selfLevel = event.target.value; rerenderFromStart(); });
  container.querySelector("#dictionary-canonical-tag")?.addEventListener("change", (event) => { filters.canonicalTag = event.target.value; rerenderFromStart(); });
  container.querySelector("#dictionary-personal-tag")?.addEventListener("change", (event) => { filters.personalTag = event.target.value.trim(); rerenderFromStart(); });
  container.querySelector("#dictionary-status")?.addEventListener("change", (event) => { filters.status = event.target.value; rerenderFromStart(); });
  container.querySelectorAll("[data-dictionary-filter]").forEach((input) => input.addEventListener("change", (event) => { const name = event.target.dataset.dictionaryFilter; filters[name] = name === "evidenceStatus" ? (event.target.checked ? "untested" : "") : event.target.checked; rerenderFromStart(); }));
  container.querySelector("#dictionary-self-level")?.addEventListener("change", async (event) => {
    if (!detail) return;
    try {
      const value = event.target.value === "" ? null : Number(event.target.value);
      await app.repository.learning.ensureDefaultLearnerProfile();
      await app.repository.learning.setInitialSelfLevel("learner:default", detail.node.id, value, createId("dictionary-self-level"));
      await renderDictionary(container, app); app.notify("Familiarity updated", value === null ? "Selection deferred" : `Self ${value} · Untested`, "success");
    } catch (error) { app.notify("Familiarity update blocked", error.message, "error"); }
  });

  container.onclick = async (event) => {
    if (!isCurrent()) return;
    if (event.target.closest("a[href]")) return;
    const row = event.target.closest("[data-dictionary-node]");
    if (row) {
      app.state.dictionarySelectedNodeId = row.dataset.dictionaryNode;
      const entryLink = row.querySelector("a[href]");
      if (entryLink) location.hash = entryLink.getAttribute("href");
      return;
    }
    const action = event.target.closest("[data-dictionary-action]")?.dataset.dictionaryAction;
    try {
      if (action === "go-inbox") { app.navigate("inbox"); return; }
      if (action === "toggle-filters") { app.state.dictionaryFiltersOpen = !app.state.dictionaryFiltersOpen; container.querySelector("#dictionary-filter-panel").classList.toggle("hidden", !app.state.dictionaryFiltersOpen); event.target.closest("button").setAttribute("aria-expanded", String(app.state.dictionaryFiltersOpen)); return; }
      if (action === "next-page" && page.nextCursor) { app.state.dictionaryCursorStack ??= []; app.state.dictionaryCursorStack.push(app.state.dictionaryCursor ?? null); app.state.dictionaryCursor = page.nextCursor; await renderDictionary(container, app); return; }
      if (action === "previous-page" && app.state.dictionaryCursorStack?.length) { app.state.dictionaryCursor = app.state.dictionaryCursorStack.pop(); await renderDictionary(container, app); return; }
      if (!detail) return;
      if (action === "toggle-favorite") { await app.repository.dictionary.updateGlossaryMetadata(detail.entry.id, { favorite: !detail.entry.favorite }); await renderDictionary(container, app); return; }
      if (action === "adopt-description" && detail.definition) { await app.repository.saveNode({ ...detail.node, description: detail.definition.shortDefinition }); await app.reload(false); await renderDictionary(container, app); app.notify("Graph description updated", "The accepted short definition was explicitly adopted.", "success"); return; }
      if (action === "open-graph") { app.state.graphSeedNodeIds = [detail.node.id]; app.state.graphSelectedNodeId = detail.node.id; app.navigate("graph"); return; }
      if (action === "copy-link") {
        const url = `${location.href.split("#")[0]}${dictionaryDeepLink(detail.node.id, detail.entry.language)}`;
        try { if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable"); await navigator.clipboard.writeText(url); app.notify("Dictionary link copied", detail.node.canonicalLabel, "success"); }
        catch { await openFormDialog({ title: "Copy Dictionary link", description: "Clipboard access is unavailable. Select and copy this stable link.", body: `<label class="field">Dictionary link<input class="input" name="dictionaryLink" value="${escapeHtml(url)}" readonly /></label>`, submitLabel: "Done" }); }
        return;
      }
      const definitionId = event.target.closest("[data-prefer-definition]")?.dataset.preferDefinition;
      if (definitionId) { await app.repository.dictionary.setPreferredDefinition(detail.entry.id, definitionId, createId("dictionary-preferred")); await renderDictionary(container, app); return; }
    } catch (error) { app.notify("Dictionary operation blocked", error.message, "error"); }
  };
}
import { ContextRepository } from "../data/contextRepository.js";
import { conciseFamiliarity } from "./learnerContext.js";
