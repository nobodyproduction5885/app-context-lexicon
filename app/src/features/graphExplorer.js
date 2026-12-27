import { projectGraph } from "../domain/graph.js";
import { button, emptyState, escapeHtml, formatPercent, kindBadge, pageHeader } from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { mountGraph } from "../ui/graphView.js";
import { openFormDialog } from "../ui/dialog.js";
import { overlayRows } from "../domain/personalization.js";
import { surfaceContext, conciseFamiliarity, familiarityDetails, previewPractice } from "./learnerContext.js";

const RELATION_GROUPS = {
  all: null,
  semantic: ["IS_A", "SPECIALIZES", "BROADER_THAN", "NARROWER_THAN", "RELATED_TO", "PART_OF", "CAUSES", "AFFECTS", "MEASURES", "TREATS", "DIAGNOSES", "CONTRASTS_WITH", "PREREQUISITE_FOR", "CO_OCCURS_WITH", "IN_DOMAIN"],
  lexical: ["DENOTES", "SYNONYM_OF", "ANTONYM_OF", "ABBREVIATES", "EXPANDS_TO", "DERIVED_FROM", "HAS_PREFIX", "HAS_SUFFIX", "HAS_ROOT", "VARIANT_OF", "TRANSLATES_TO"],
  context: ["SUPPORTS_CONTEXT", "CONCEPTUAL_BRIDGE_TO", "HIGH_INFORMATION_ANCHOR_FOR", "COMMONLY_USED_WITH"]
};
const generations = new WeakMap();

export async function renderGraphExplorer(container, app, focusTarget = null) {
  const generation = (generations.get(container) ?? 0) + 1; generations.set(container, generation);
  const group = app.state.graphRelationGroup ?? "all";
  const seedNodeIds = (app.state.graphSeedNodeIds ?? []).filter((id) => app.snapshot.nodes.some((node) => node.id === id));
  if (!seedNodeIds.length && app.snapshot.nodes.length) seedNodeIds.push(app.snapshot.nodes[0].id);
  app.state.graphSeedNodeIds = seedNodeIds;

  const projection = projectGraph(app.snapshot.nodes, app.snapshot.edges, {
    seedNodeIds,
    radius: app.state.graphRadius ?? 2,
    minimumConfidence: app.state.graphMinimumConfidence ?? 0.45,
    relationTypes: RELATION_GROUPS[group],
    maxNodes: 120
  });
  const visibleIds = new Set(projection.nodes.map((node) => node.id));
  const learnerContext = app.state.graphOverlay ? await surfaceContext(container, app, projection.nodes.map(n => n.id)) : null;
  if (generations.get(container) !== generation || app.isRenderCurrent && !app.isRenderCurrent(container)) return;
  if (app.state.graphOverlay && !learnerContext) return;
  const learnerEntries = new Map((learnerContext?.entries ?? []).map(e => [e.nodeId, e]));
  const overlays = learnerContext ? overlayRows(projection.nodes, projection.edges, learnerContext, app.state.graphMinimumConfidence ?? 0.45) : [];
  const annotations = new Map(overlays.map(row => [row.nodeId, `${conciseFamiliarity(learnerEntries.get(row.nodeId), learnerContext.evaluatedAt)} · ${row.hasDefinition ? "Defined" : "Missing definition"}${row.prerequisiteGap ? " · Prerequisite gap" : ""}${row.encounterCount >= 2 ? " · Repeated encounters" : ""}`]));
  const filter = app.state.graphOverlayFilter ?? "all";
  const matches = row => filter === "all" || filter === "untested" && row.learning?.evidenceStatus === "untested" || filter === "stale" && row.freshness === "Stale" || filter === "due" && row.learning?.nextPracticeAt && Date.parse(row.learning.nextPracticeAt) <= Date.parse(learnerContext.evaluatedAt) || filter === "gaps" && row.prerequisiteGap || filter === "defined" && row.hasDefinition || filter === "encounters" && row.encounterCount >= 2;
  if (!app.state.graphSelectedNodeId || !visibleIds.has(app.state.graphSelectedNodeId)) {
    app.state.graphSelectedNodeId = seedNodeIds.find((id) => visibleIds.has(id)) ?? projection.nodes[0]?.id ?? null;
  }
  if (!app.state.graphFocusedNodeId || !visibleIds.has(app.state.graphFocusedNodeId)) {
    app.state.graphFocusedNodeId = app.state.graphSelectedNodeId ?? projection.nodes[0]?.id ?? null;
  }

  const selected = app.snapshot.nodes.find((node) => node.id === app.state.graphSelectedNodeId) ?? null;
  const connectedEdges = selected
    ? projection.edges.filter((edge) => edge.sourceNodeId === selected.id || edge.targetNodeId === selected.id)
    : [];
  const byId = new Map(app.snapshot.nodes.map((node) => [node.id, node]));
  const visibleEdgeCounts = new Map();
  for (const edge of projection.edges) {
    visibleEdgeCounts.set(edge.sourceNodeId, (visibleEdgeCounts.get(edge.sourceNodeId) ?? 0) + 1);
    visibleEdgeCounts.set(edge.targetNodeId, (visibleEdgeCounts.get(edge.targetNodeId) ?? 0) + 1);
  }

  container.innerHTML = `${pageHeader(
    "Graph Explorer",
    "Traverse bounded semantic neighborhoods instead of rendering the entire database. The visual graph and synchronized text view expose the same filtered nodes and relationships.",
    `${button({ label: "Save visible collection", iconName: "folder", action: "save-collection" })}${button({ label: "Compose from seed", iconName: "sparkles", action: "compose", style: "primary" })}`
  )}
  <div class="callout graph-keyboard-help" id="graph-keyboard-help"><strong>Keyboard graph controls</strong><p>Tab into the graph. Use arrow keys to move between visible nodes, Enter or Space to select, <kbd>S</kbd> to make the focused node the exploration seed, <kbd>+</kbd>/<kbd>−</kbd> to zoom, and <kbd>0</kbd> to fit. The text view below provides the same actions without SVG navigation.</p></div>
  <article class="panel"><div class="panel-body stack-sm"><label class="checkbox-row"><input id="graph-familiarity-overlay" type="checkbox" ${app.state.graphOverlay ? "checked" : ""}/><span>Show local familiarity overlay</span></label><div class="page-actions"><button class="btn" data-action="practice-neighborhood">Practice visible neighborhood</button>${learnerContext ? '<button class="btn" data-action="practice-gaps">Practice prerequisite gaps</button>' : ""}</div>${learnerContext ? `<label class="field">Overlay focus<select class="select" id="graph-overlay-filter">${[["all","All familiarity"],["untested","Untested"],["stale","Stale"],["due","Due"],["gaps","Prerequisite gaps"],["defined","Definition available"],["encounters","Repeated encounters"]].map(([id,label]) => `<option value="${id}" ${filter === id ? "selected" : ""}>${label}</option>`).join("")}</select></label><p role="status">${overlays.filter(matches).length} matching overlays of ${projection.nodes.length} visible nodes. Relationships, counts, seed and canonical graph revision are unchanged.</p>` : ""}</div></article>
  <article class="panel">
    <div class="toolbar">
      <div class="search-field toolbar-grow">${icon("search")}<input id="graph-search" class="input" list="graph-node-options" placeholder="Find a node and make it the seed" /><datalist id="graph-node-options">${app.snapshot.nodes.map((node) => `<option value="${escapeHtml(node.canonicalLabel)}"></option>`).join("")}</datalist></div>
      <button class="btn btn-sm" data-action="set-seed">Set seed</button>
      <select class="select" id="relation-group" aria-label="Relationship group"><option value="all" ${group === "all" ? "selected" : ""}>All relationships</option><option value="semantic" ${group === "semantic" ? "selected" : ""}>Semantic</option><option value="lexical" ${group === "lexical" ? "selected" : ""}>Lexical</option><option value="context" ${group === "context" ? "selected" : ""}>Context activation</option></select>
      <label class="field-label" for="graph-radius">Radius</label><input id="graph-radius" type="range" min="0" max="4" value="${app.state.graphRadius ?? 2}" /><span class="range-value" aria-live="polite">${app.state.graphRadius ?? 2}</span>
      <label class="field-label" for="graph-confidence">Confidence</label><input id="graph-confidence" type="range" min="0" max="1" step="0.05" value="${app.state.graphMinimumConfidence ?? 0.45}" /><span class="range-value" aria-live="polite">${formatPercent(app.state.graphMinimumConfidence ?? 0.45)}</span>
    </div>
    <div class="graph-shell">
      <div class="graph-stage">
        <div id="graph-canvas" style="width:100%;height:100%" aria-describedby="graph-keyboard-help"></div>
        <div class="graph-controls" aria-label="Graph viewport controls"><button class="btn btn-sm btn-icon" data-action="zoom-in" title="Zoom in" aria-label="Zoom graph in">${icon("plus")}</button><button class="btn btn-sm btn-icon" data-action="zoom-out" title="Zoom out" aria-label="Zoom graph out"><span style="font-size:18px;line-height:1">−</span></button><button class="btn btn-sm" data-action="fit">Fit graph</button></div>
        <div class="graph-legend"><span class="legend-item"><span class="legend-dot" style="background:#6f55d9"></span>Domain</span><span class="legend-item"><span class="legend-dot" style="background:#426fe0"></span>Concept</span><span class="legend-item"><span class="legend-dot" style="background:#42536a"></span>Lexical form</span><span class="legend-item"><span class="legend-dot" style="background:#14a092"></span>Morpheme</span><span class="legend-item"><span class="legend-symbol" aria-hidden="true">◎</span>Seed</span><span>${projection.nodes.length} nodes · ${projection.edges.length} edges</span></div>
      </div>
      <aside class="graph-inspector" aria-live="polite" aria-atomic="true">
        ${selected ? `<div class="panel-header"><div><h2>${escapeHtml(selected.canonicalLabel)}</h2><p>${escapeHtml(selected.kind)} · ${connectedEdges.length} visible edges${seedNodeIds.includes(selected.id) ? " · exploration seed" : ""}</p></div>${kindBadge(selected.kind)}</div><div class="panel-body stack">
          <p class="mb-0 muted">${escapeHtml(selected.description || "No description recorded.")}</p>
          ${learnerContext ? familiarityDetails(learnerEntries.get(selected.id), learnerContext.evaluatedAt) : ""}
          <div class="metric-grid"><div class="metric"><span>Letters</span><strong>${selected.features?.letterCount ?? 0}</strong></div><div class="metric"><span>Syllables</span><strong>${selected.features?.syllableCount ?? 0}</strong></div><div class="metric"><span>Technicality</span><strong>${formatPercent(selected.features?.technicality ?? 0)}</strong></div><div class="metric"><span>Rarity</span><strong>${formatPercent(selected.features?.rarity ?? 0)}</strong></div></div>
          <div><span class="field-label">Visible neighborhood</span><div class="quick-list mt-2">${connectedEdges.slice(0, 14).map((edge) => {
            const outgoing = edge.sourceNodeId === selected.id;
            const other = byId.get(outgoing ? edge.targetNodeId : edge.sourceNodeId);
            return `<button class="quick-row graph-neighbor-row" data-select-node="${escapeHtml(other?.id ?? "")}"><span class="quick-row-main"><strong>${escapeHtml(other?.canonicalLabel ?? "Unknown")}</strong><span>${outgoing ? "outgoing" : "incoming"} · ${escapeHtml(edge.relationType.replaceAll("_", " "))}</span></span><span class="badge">${formatPercent(edge.confidence)}</span></button>`;
          }).join("") || '<p class="muted">No visible relationships under the current filters.</p>'}</div></div>
          <button class="btn btn-primary" data-action="make-seed">${icon("graph")}Make exploration seed</button>
        </div>` : emptyState("graph", "No selected node", "Choose a node in the graph or text view to inspect its attributes and neighborhood.")}
      </aside>
    </div>
  </article>
  <article class="panel graph-text-panel">
    <div class="panel-header"><div><h2>Accessible graph text view</h2><p>The same ${projection.nodes.length} visible nodes, selection state, seed state, and relationship counts in a keyboard-native table.</p></div><span class="badge">Synchronized</span></div>
    <div class="panel-body">
      ${projection.nodes.length ? `<div class="table-wrap"><table class="data-table graph-text-table"><caption class="sr-only">Visible graph nodes and actions</caption><thead><tr><th scope="col">Node</th><th scope="col">Kind</th><th scope="col">State</th><th scope="col">Visible relationships</th><th scope="col">Actions</th></tr></thead><tbody>${projection.nodes.map((node) => {
        const isSelected = node.id === app.state.graphSelectedNodeId;
        const isSeed = seedNodeIds.includes(node.id);
        const state = [isSelected ? "Selected" : "", isSeed ? "Seed" : "", annotations.get(node.id) ?? "", learnerContext && !matches(overlays.find(r => r.nodeId === node.id)) ? "Outside overlay focus" : ""].filter(Boolean).join(" · ") || "Visible";
        return `<tr ${isSelected ? 'aria-current="true"' : ""}><th scope="row"><strong>${escapeHtml(node.canonicalLabel)}</strong><div class="muted">${escapeHtml(node.description || "No description recorded.")}</div></th><td>${kindBadge(node.kind)}</td><td><span class="badge ${isSelected ? "blue" : ""}">${escapeHtml(state)}</span></td><td class="numeric">${visibleEdgeCounts.get(node.id) ?? 0}</td><td><div class="page-actions"><button class="btn btn-sm" data-text-select-node="${escapeHtml(node.id)}" ${isSelected ? 'aria-pressed="true"' : 'aria-pressed="false"'}>Select</button><button class="btn btn-sm ${isSeed ? "btn-primary" : ""}" data-text-seed-node="${escapeHtml(node.id)}" ${isSeed ? 'aria-current="true"' : ""}>${isSeed ? "Current seed" : "Make seed"}</button></div></td></tr>`;
      }).join("")}</tbody></table></div>` : emptyState("graph", "No visible nodes", "Adjust the graph seed, radius, confidence, or relationship filters.")}
    </div>
  </article>`;

  const graphApi = mountGraph(container.querySelector("#graph-canvas"), {
    ...projection,
    annotations,
    seedNodeIds,
    selectedNodeId: app.state.graphSelectedNodeId,
    focusedNodeId: app.state.graphFocusedNodeId,
    onFocus: (nodeId) => { app.state.graphFocusedNodeId = nodeId; },
    onSelect: (nodeId) => {
      app.state.graphFocusedNodeId = nodeId;
      app.state.graphSelectedNodeId = nodeId;
      renderGraphExplorer(container, app, { type: "graph-node", id: nodeId });
    },
    onSeed: (nodeId) => {
      app.state.graphSeedNodeIds = [nodeId];
      app.state.graphFocusedNodeId = nodeId;
      app.state.graphSelectedNodeId = nodeId;
      renderGraphExplorer(container, app, { type: "graph-node", id: nodeId });
    }
  });
  container.querySelector("#graph-familiarity-overlay")?.addEventListener("change", event => { app.state.graphOverlay = event.target.checked; void renderGraphExplorer(container, app, { type: "selector", selector: "#graph-familiarity-overlay" }); });
  container.querySelector("#graph-overlay-filter")?.addEventListener("change", event => { app.state.graphOverlayFilter = event.target.value; void renderGraphExplorer(container, app, { type: "selector", selector: "#graph-overlay-filter" }); });

  container.querySelector("#graph-radius")?.addEventListener("input", (event) => {
    app.state.graphRadius = Number(event.target.value);
    event.target.nextElementSibling.textContent = event.target.value;
  });
  container.querySelector("#graph-radius")?.addEventListener("change", () => {
    renderGraphExplorer(container, app, { type: "selector", selector: "#graph-radius" });
  });
  container.querySelector("#graph-confidence")?.addEventListener("input", (event) => {
    app.state.graphMinimumConfidence = Number(event.target.value);
    event.target.nextElementSibling.textContent = formatPercent(event.target.value);
  });
  container.querySelector("#graph-confidence")?.addEventListener("change", () => {
    renderGraphExplorer(container, app, { type: "selector", selector: "#graph-confidence" });
  });
  container.querySelector("#relation-group")?.addEventListener("change", (event) => {
    app.state.graphRelationGroup = event.target.value;
    renderGraphExplorer(container, app, { type: "selector", selector: "#relation-group" });
  });

  const activateInspectorNeighbor = (nodeId) => {
    app.state.graphSelectedNodeId = nodeId;
    app.state.graphFocusedNodeId = nodeId;
    renderGraphExplorer(container, app, { type: "graph-node", id: nodeId });
  };
  container.addEventListener("keydown", (event) => {
    const neighbor = event.target.closest(".graph-inspector [data-select-node]");
    if (!neighbor || !["Enter", " "].includes(event.key)) return;
    event.preventDefault();
    activateInspectorNeighbor(neighbor.dataset.selectNode);
  });

  container.onclick = async (event) => {
    const selectedId = event.target.closest("[data-select-node]")?.dataset.selectNode;
    if (selectedId) {
      activateInspectorNeighbor(selectedId);
      return;
    }
    const textSelectId = event.target.closest("[data-text-select-node]")?.dataset.textSelectNode;
    if (textSelectId) {
      app.state.graphSelectedNodeId = textSelectId;
      app.state.graphFocusedNodeId = textSelectId;
      renderGraphExplorer(container, app, { type: "selector", selector: `[data-text-select-node="${cssEscape(textSelectId)}"]` });
      return;
    }
    const textSeedId = event.target.closest("[data-text-seed-node]")?.dataset.textSeedNode;
    if (textSeedId) {
      app.state.graphSeedNodeIds = [textSeedId];
      app.state.graphSelectedNodeId = textSeedId;
      app.state.graphFocusedNodeId = textSeedId;
      renderGraphExplorer(container, app, { type: "selector", selector: `[data-text-seed-node="${cssEscape(textSeedId)}"]` });
      return;
    }

    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "practice-neighborhood") await previewPractice(app, projection.nodes.map(n => n.id), "visible neighborhood");
    if (action === "practice-gaps") await previewPractice(app, overlays.filter(r => r.prerequisiteGap).map(r => r.nodeId), "prerequisite gaps");
    if (action === "zoom-in") graphApi.zoomIn();
    if (action === "zoom-out") graphApi.zoomOut();
    if (action === "fit") graphApi.fit();
    if (action === "set-seed") {
      const label = container.querySelector("#graph-search")?.value.trim();
      const node = app.snapshot.nodes.find((entry) => entry.canonicalLabel.toLocaleLowerCase() === label?.toLocaleLowerCase());
      if (node) {
        app.state.graphSeedNodeIds = [node.id];
        app.state.graphSelectedNodeId = node.id;
        app.state.graphFocusedNodeId = node.id;
        renderGraphExplorer(container, app, { type: "graph-node", id: node.id });
      } else app.notify("Node not found", "Select an exact label from the search suggestions.", "error");
    }
    if (action === "make-seed" && selected) {
      app.state.graphSeedNodeIds = [selected.id];
      app.state.graphFocusedNodeId = selected.id;
      renderGraphExplorer(container, app, { type: "graph-node", id: selected.id });
    }
    if (action === "compose") {
      app.state.composerSeedNodeIds = [...seedNodeIds];
      app.navigate("composer");
    }
    if (action === "save-collection") {
      const form = await openFormDialog({
        title: "Save visible graph as a collection",
        description: `${projection.nodes.length} currently visible nodes will become explicit, stable members.`,
        submitLabel: "Save collection",
        initialFocus: "input[name='name']",
        body: `<div class="stack"><div class="field"><label>Name</label><input class="input" name="name" required value="Graph neighborhood — ${escapeHtml(byId.get(seedNodeIds[0])?.canonicalLabel ?? "selection")}" /></div><div class="field"><label>Description</label><textarea class="textarea" name="description">Saved radius-${app.state.graphRadius ?? 2} graph projection.</textarea></div></div>`
      });
      if (form) {
        const collection = await app.repository.saveCollection({ name: form.get("name").trim(), description: form.get("description").trim(), memberNodeIds: projection.nodes.map((node) => node.id) });
        app.state.selectedCollectionId = collection.id;
        await app.reload(false);
        app.notify("Collection saved", `${projection.nodes.length} members`, "success");
      }
    }
  };

  restoreFocus(container, graphApi, focusTarget);
}

function restoreFocus(container, graphApi, target) {
  if (!target) return;
  requestAnimationFrame(() => {
    if (target.type === "graph-node" && !graphApi.focusNode(target.id)) {
      container.querySelector(`[data-text-select-node="${cssEscape(target.id)}"]`)?.focus();
    }
    if (target.type === "selector") container.querySelector(target.selector)?.focus();
  });
}

function cssEscape(value) {
  return globalThis.CSS?.escape ? CSS.escape(value) : String(value).replace(/["\\]/g, "\\$&");
}
