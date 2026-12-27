import { DictionaryIntegrationRepository } from "../data/dictionaryIntegrationRepository.js";
import { createId, RELATION_TYPES } from "../domain/model.js";
import { attachConnectionCounts } from "../domain/graph.js";
import { deriveLexicalFeatures, normalizeLabel } from "../domain/normalize.js";
import { button, emptyState, escapeHtml, formatPercent, kindBadge, nodeOption, pageHeader, scoreBar } from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { openFormDialog, confirmDialog } from "../ui/dialog.js";
import { surfaceContext, conciseFamiliarity, familiarityDetails } from "./learnerContext.js";

const libraryGenerations = new WeakMap();

export async function renderLibrary(container, app) {
  if (!app.isRenderCurrent(container)) return;
  const generation = (libraryGenerations.get(container) ?? 0) + 1;
  libraryGenerations.set(container, generation);
  const allNodes = attachConnectionCounts(app.snapshot.nodes, app.snapshot.edges);
  const query = app.state.libraryQuery ?? "";
  const kindFilter = app.state.libraryKindFilter ?? "all";
  const normalizedQuery = normalizeLabel(query);
  const filtered = allNodes.filter((node) => {
    const matchesQuery = !normalizedQuery || normalizeLabel([node.canonicalLabel, node.description, ...(node.tags ?? [])].join(" ")).includes(normalizedQuery);
    return matchesQuery && (kindFilter === "all" || node.kind === kindFilter);
  }).sort((a, b) => a.canonicalLabel.localeCompare(b.canonicalLabel));
  if (!app.state.selectedLibraryNodeId || !allNodes.some((node) => node.id === app.state.selectedLibraryNodeId)) {
    app.state.selectedLibraryNodeId = filtered[0]?.id ?? null;
  }
  const selected = allNodes.find((node) => node.id === app.state.selectedLibraryNodeId) ?? null;
  const outgoing = selected ? app.snapshot.edges.filter((edge) => edge.sourceNodeId === selected.id || edge.targetNodeId === selected.id) : [];
  const byId = new Map(allNodes.map((node) => [node.id, node]));
  const kinds = [...new Set(allNodes.map((node) => node.kind))].sort();

  const pageIndex = Math.min(app.state.libraryPage ?? 0, Math.max(0, Math.ceil(filtered.length / 50) - 1));
  app.state.libraryPage = pageIndex;
  const visible = filtered.slice(pageIndex * 50, (pageIndex + 1) * 50);
  const joined = selected && !visible.some(node => node.id === selected.id) ? [...visible, selected] : visible;
  const indicators = await new DictionaryIntegrationRepository(app.repository.database).getNodeIndicators(joined);
  const learnerContext = await surfaceContext(container, app, joined.map(n => n.id));
  const learnerEntries = new Map((learnerContext?.entries ?? []).map(e => [e.nodeId, e]));
  if (!app.isRenderCurrent(container) || libraryGenerations.get(container) !== generation) return;
  const focused = container.contains(document.activeElement) ? document.activeElement : null;
  const focusedId = focused?.id;
  const selection = focusedId === "library-search" ? [focused.selectionStart, focused.selectionEnd] : null;
  const selectedIndicator = indicators.get(selected?.id);

  container.innerHTML = `${pageHeader(
    "Vocabulary library",
    "Inspect lexical forms separately from concepts, preserve ambiguous senses, and edit the graph without treating a word string as its identity.",
    button({ label: "Add object", iconName: "plus", action: "add-node", style: "primary" })
  )}
  <section class="split-layout">
    <article class="panel">
      <div class="toolbar">
        <div class="search-field toolbar-grow">${icon("search")}<input class="input" id="library-search" type="search" value="${escapeHtml(query)}" placeholder="Search labels, descriptions, or tags" /></div>
        <select class="select" id="library-kind" aria-label="Filter by object type"><option value="all">All types</option>${kinds.map((kind) => `<option value="${escapeHtml(kind)}" ${kind === kindFilter ? "selected" : ""}>${escapeHtml(kind)}</option>`).join("")}</select>
        <span class="badge">${visible.length} of ${filtered.length} shown</span>
      </div>
      <div class="table-wrap" style="max-height:calc(100vh - 230px)">
        <table class="data-table">
          <thead><tr><th>Term or concept</th><th>Type</th><th>Letters</th><th>Syllables</th><th>Technicality</th><th>Edges</th><th>Definition</th><th>Familiarity / evidence</th><th>Dictionary</th></tr></thead>
          <tbody>${visible.map((node) => `<tr data-node-id="${escapeHtml(node.id)}" class="${node.id === selected?.id ? "selected" : ""}">
            <td class="term-cell"><button class="btn btn-sm" id="library-node-${escapeHtml(node.id)}" data-library-select="${escapeHtml(node.id)}">${escapeHtml(node.canonicalLabel)}</button><span>${escapeHtml(node.description || "No description")}</span></td>
            <td>${kindBadge(node.kind)}</td>
            <td class="numeric">${node.features?.letterCount ?? "—"}</td>
            <td class="numeric">${node.features?.syllableCount ?? "—"}</td>
            <td><div style="min-width:70px">${scoreBar(node.features?.technicality ?? 0)}</div></td>
            <td class="numeric">${node.connectionCount}</td>
            <td>${definitionStatus(indicators.get(node.id))}</td>
            <td>${escapeHtml(conciseFamiliarity(learnerEntries.get(node.id), learnerContext?.evaluatedAt))}</td>
            <td>${dictionaryActions(node, indicators.get(node.id))}</td>
          </tr>`).join("")}</tbody>
        </table>
        ${filtered.length ? "" : emptyState("search", "No matching objects", "Adjust the search or type filter, or create a new lexical or semantic object.")}
      </div>
      <div class="panel-body page-actions"><button class="btn" id="library-previous" data-action="library-previous" ${pageIndex ? "" : "disabled"}>Previous objects</button><button class="btn" id="library-next" data-action="library-next" ${(pageIndex + 1) * 50 < filtered.length ? "" : "disabled"}>Next objects</button><span class="muted">Page ${pageIndex + 1}</span></div>
    </article>
    <aside class="panel sticky-panel">
      ${selected ? `<div class="panel-header"><div><h2>${escapeHtml(selected.canonicalLabel)}</h2><p>${escapeHtml(selected.kind)} · ${escapeHtml(selected.language ?? "und")}</p></div>${kindBadge(selected.kind)}</div>
      <div class="panel-body stack">
        <p class="mb-0 muted">${escapeHtml(selected.description || "No description has been recorded.")}</p>
        <div class="metric-grid">
          ${metric("Letters", selected.features?.letterCount ?? 0)}
          ${metric("Syllables", selected.features?.syllableCount ?? 0)}
          ${metric("Technicality", formatPercent(selected.features?.technicality ?? 0))}
          ${metric("Rarity", formatPercent(selected.features?.rarity ?? 0))}
          ${metric("Specificity", formatPercent(selected.features?.specificity ?? 0))}
          ${metric("Ambiguity", formatPercent(selected.features?.ambiguity ?? 0))}
        </div>
        <div><span class="field-label">Tags</span><div class="tag-list mt-2">${(selected.tags ?? []).length ? selected.tags.map((tag) => `<span class="badge">${escapeHtml(tag)}</span>`).join("") : '<span class="muted">No tags</span>'}</div></div>
        <div><div style="display:flex;align-items:center;justify-content:space-between"><span class="field-label">Relationships</span><button class="btn btn-sm" data-action="add-edge">${icon("plus")}Add</button></div><div class="quick-list mt-2">${outgoing.length ? outgoing.slice(0, 12).map((edge) => {
          const otherId = edge.sourceNodeId === selected.id ? edge.targetNodeId : edge.sourceNodeId;
          const other = byId.get(otherId);
          return `<div class="quick-row"><span class="quick-row-main"><strong>${escapeHtml(other?.canonicalLabel ?? otherId)}</strong><span>${escapeHtml(edge.relationType.replaceAll("_", " "))} · ${formatPercent(edge.confidence, 0)} confidence</span></span></div>`;
        }).join("") : '<p class="muted">No relationships yet.</p>'}</div></div>
        <section class="stack-sm" aria-label="Dictionary details"><h3>Dictionary</h3><p class="mb-0">${definitionStatus(selectedIndicator)} · ${familiarityStatus(selectedIndicator)}</p><div class="page-actions">${dictionaryActions(selected, selectedIndicator)}</div></section>
        ${familiarityDetails(learnerEntries.get(selected.id), learnerContext?.evaluatedAt)}
        <div class="page-actions"><button class="btn" data-action="open-graph">${icon("graph")}Open in graph</button><button class="btn" data-action="curate-node">Curate sense / aliases / edges</button><button class="btn btn-danger" data-action="delete-node">${icon("trash")}Delete</button></div>
      </div>` : emptyState("library", "Select an object", "Choose a row to inspect its lexical attributes, semantic relationships, tags, and provenance.")}
    </aside>
  </section>`;

  if (focusedId) {
    let nextFocus = container.querySelector(`#${CSS.escape(focusedId)}`);
    if (nextFocus?.disabled) nextFocus = container.querySelector('#library-previous:not([disabled]), #library-next:not([disabled])');
    nextFocus?.focus();
    if (selection) nextFocus?.setSelectionRange(...selection);
  }
  const refresh = () => renderLibrary(container, app).catch(error => app.notify("Library query blocked", error.message, "error"));
  const search = container.querySelector("#library-search");
  search?.addEventListener("input", (event) => {
    app.state.libraryQuery = event.target.value;
    app.state.libraryPage = 0;
    refresh();
  });
  container.querySelector("#library-kind")?.addEventListener("change", (event) => {
    app.state.libraryKindFilter = event.target.value;
    app.state.libraryPage = 0;
    refresh();
  });

  container.onclick = async (event) => {
    if (event.target.closest("a[href]")) return;
    const defineId = event.target.closest("[data-library-define]")?.dataset.libraryDefine;
    if (defineId) {
      if (app.state.libraryDefinitionPending) return;
      app.state.libraryDefinitionPending = true;
      const control = event.target.closest("[data-library-define]"); control.disabled = true;
      try { await defineFromLibrary(app, byId.get(defineId), container); }
      catch (error) { app.notify("Definition capture blocked", error.message, "error"); }
      finally { app.state.libraryDefinitionPending = false; if (control.isConnected) control.disabled = false; }
      return;
    }
    const row = event.target.closest("tr[data-node-id]");
    if (row) {
      app.state.selectedLibraryNodeId = row.dataset.nodeId;
      refresh();
      return;
    }
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "library-previous" && pageIndex) { app.state.libraryPage = pageIndex - 1; refresh(); return; }
    if (action === "library-next" && (pageIndex + 1) * 50 < filtered.length) { app.state.libraryPage = pageIndex + 1; refresh(); return; }
    if (action === "add-node") await addNode(app);
    if (action === "curate-node" && selected) { app.state.curation = { ...(app.state.curation ?? { page: 0, assignments: {}, status: "all", relation: "all", source: "all", confidence: 0, edgePage: 0 }), nodeId: selected.id }; app.navigate("review"); return; }
    if (action === "add-edge" && selected) await addEdge(app, selected);
    if (action === "open-graph" && selected) {
      app.state.graphSeedNodeIds = [selected.id];
      app.state.graphSelectedNodeId = selected.id;
      app.navigate("graph");
    }
    if (action === "delete-node" && selected) {
      const confirmed = await confirmDialog({ title: `Delete “${selected.canonicalLabel}”?`, description: "The object and every relationship touching it will be removed from the local graph.", confirmLabel: "Delete object", danger: true });
      if (confirmed) {
        try {
          await app.repository.deleteNode(selected.id);
          app.state.selectedLibraryNodeId = null;
          await app.reload();
          app.notify("Object deleted", selected.canonicalLabel);
        } catch (error) {
          if (error?.code !== "SCAFFOLD_RULE_DEPENDENCY") throw error;
          const names = error.details?.map((entry) => entry.name).filter(Boolean).join(", ") || "an existing scaffold";
          app.notify("Deletion blocked", `Remove the dependent scaffold rule first: ${names}.`, "error");
          container.querySelector('[data-action="delete-node"]')?.focus();
        }
      }
    }
  };
}

async function addNode(app) {
  const result = await openFormDialog({
    title: "Add a lexical or semantic object",
    description: "A single word, phrase, prefix, suffix, concept, domain, method, standard, or technology can exist before it has relationships.",
    submitLabel: "Add object",
    initialFocus: "[name=label]",
    body: `<div class="stack">
      <div class="field"><label for="node-label">Canonical label</label><input class="input" id="node-label" name="label" required placeholder="e.g. arrhythmogenesis or revenue recognition" /></div>
      <div class="form-grid"><div class="field"><label>Object type</label><select class="select" name="kind"><option value="lexeme">Lexeme</option><option value="phrase">Phrase</option><option value="acronym">Acronym</option><option value="prefix">Prefix</option><option value="suffix">Suffix</option><option value="root">Root</option><option value="concept">Concept</option><option value="domain">Domain</option><option value="process">Process</option><option value="method">Method</option><option value="standard">Standard</option><option value="technology">Technology</option></select></div><div class="field"><label>Tags</label><input class="input" name="tags" placeholder="medicine, cardiology" /></div></div>
      <div class="field"><label>Description</label><textarea class="textarea" name="description" placeholder="What meaning or role does this object represent?"></textarea></div>
      <div class="form-grid-3"><div class="field"><label>Technicality (0–1)</label><input class="input" type="number" min="0" max="1" step="0.01" name="technicality" value="0.5" /></div><div class="field"><label>Rarity (0–1)</label><input class="input" type="number" min="0" max="1" step="0.01" name="rarity" value="0.5" /></div><div class="field"><label>Specificity (0–1)</label><input class="input" type="number" min="0" max="1" step="0.01" name="specificity" value="0.5" /></div></div>
    </div>`
  });
  if (!result) return;
  const label = result.get("label").trim();
  const features = deriveLexicalFeatures(label, {
    technicality: Number(result.get("technicality")),
    rarity: Number(result.get("rarity")),
    specificity: Number(result.get("specificity"))
  });
  const node = await app.repository.saveNode({
    canonicalLabel: label,
    kind: result.get("kind"),
    language: "en",
    description: result.get("description").trim(),
    tags: result.get("tags").split(",").map((value) => value.trim()).filter(Boolean),
    features,
    confidence: 1,
    sourceIds: []
  });
  app.state.selectedLibraryNodeId = node.id;
  await app.reload();
  app.notify("Object added", label, "success");
}

async function addEdge(app, source) {
  const targets = app.snapshot.nodes.filter((node) => node.id !== source.id).sort((a, b) => a.canonicalLabel.localeCompare(b.canonicalLabel));
  const result = await openFormDialog({
    title: `Connect “${source.canonicalLabel}”`,
    description: "Create a directed, confidence-scored relationship. Reverse direction later by creating the inverse edge explicitly.",
    submitLabel: "Create relationship",
    body: `<div class="stack"><div class="field"><label>Target object</label><select class="select" name="target" required>${targets.map(nodeOption).join("")}</select></div><div class="form-grid"><div class="field"><label>Relationship</label><select class="select" name="relation">${RELATION_TYPES.map((type) => `<option value="${type}">${type.replaceAll("_", " ")}</option>`).join("")}</select></div><div class="field"><label>Confidence</label><input class="input" name="confidence" type="number" min="0" max="1" step="0.01" value="0.8" /></div></div></div>`
  });
  if (!result) return;
  try {
    await app.repository.saveEdge({ sourceNodeId: source.id, targetNodeId: result.get("target"), relationType: result.get("relation"), confidence: Number(result.get("confidence")), sourceIds: [] });
  } catch (error) {
    if (!/Duplicate canonical edge/.test(error?.message ?? "")) throw error;
    app.notify("Relationship already exists", "The existing relationship was kept unchanged.", "error");
    return;
  }
  await app.reload();
  app.notify("Relationship created", `${source.canonicalLabel} → ${result.get("relation").replaceAll("_", " ")}`, "success");
}

function metric(label, value) {
  return `<div class="metric"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`;
}

function definitionStatus(indicator) {
  return indicator?.entry ? (indicator.entry.preferredDefinitionVersionId ? "Defined" : "Missing preferred definition") : "Not in Dictionary";
}
function familiarityStatus(indicator) {
  const state = indicator?.learningState;
  return state ? `Self ${state.selfLevel ?? "deferred"} · ${escapeHtml(state.evidenceStatus)}` : "Unrated · Untested";
}
function dictionaryActions(node, indicator) {
  return `${indicator?.entry?.preferredDefinitionVersionId ? `<a class="btn btn-sm" href="#/practice?node=${encodeURIComponent(node.id)}">Practice</a>` : ""}${indicator?.entry ? `<a class="btn btn-sm" href="#/dictionary?node=${encodeURIComponent(node.id)}&amp;language=${encodeURIComponent(indicator.entry.language)}">Open in Dictionary</a>` : ""}<button class="btn btn-sm" data-library-define="${escapeHtml(node.id)}">${indicator?.entry?.preferredDefinitionVersionId ? "Revisit definition" : "Define entry"}</button>`;
}
async function defineFromLibrary(app, node, container) {
  if (!node) return;
  const batch = await app.repository.dictionary.createCaptureBatch({
    schemaVersion: "context-lexicon.capture/1.0", captureId: createId("library-capture"), inputMode: "terms",
    source: { kind: "manual-paste", title: null, reference: null, capturedAt: new Date().toISOString() },
    defaults: { language: node.language || "en", entryKindHint: node.kind, personalTags: [], selfLevel: null, sourceContextExportAllowed: false },
    rawText: null,
    items: [{ itemId: createId("library-item"), term: node.canonicalLabel, language: node.language || "en", entryKindHint: node.kind, personalTags: [], selfLevel: null, sourceContext: null, sourceContextExportAllowed: false }]
  });
  const capture = batch.items[0];
  await app.repository.dictionary.analyzeCaptureIdentity(capture.id);
  // The action belongs to this canonical-ID row; selecting it is explicit reuse.
  await app.repository.dictionary.updateCaptureIdentityDecision(capture.id, { action: "reuse", nodeId: node.id, operationId: createId("library-reuse") });
  if (!app.isRenderCurrent(container)) return;
  app.state.inboxSelectedCaptureIds = new Set([capture.id]);
  app.state.inboxStatusFilter = "ready-to-define";
  app.state.inboxCaptureCursors = [null];
  await app.reload(false);
  if (app.isRenderCurrent(container)) app.navigate("inbox");
}
