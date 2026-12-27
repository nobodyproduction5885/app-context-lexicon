import { DictionaryIntegrationRepository } from "../data/dictionaryIntegrationRepository.js";
import { evaluateScaffold } from "../domain/scaffold.js";
import { attachConnectionCounts, projectGraph } from "../domain/graph.js";
import { button, emptyState, escapeHtml, formatDate, formatNumber, pageHeader } from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { isPersonalInfusion, isPersonalScaffold, overlayRows } from "../domain/personalization.js";
import { surfaceContext } from "./learnerContext.js";

export async function renderDashboard(container, app) {
  const [dictionary, progress] = await Promise.all([new DictionaryIntegrationRepository(app.repository.database).getOverviewSummary(), app.repository.progress.getSummary()]);
  if (!app.isRenderCurrent(container)) return;
  const { nodes, edges, scaffolds, importBatches, generatedInfusions, reviewItems } = app.snapshot;
  const area = projectGraph(nodes, edges, { seedNodeIds: app.state.graphSeedNodeIds ?? [], radius: app.state.graphRadius ?? 2, minimumConfidence: app.state.graphMinimumConfidence ?? 0.45, maxNodes: 120 });
  const learnerContext = await surfaceContext(container, app, area.nodes.map(n => n.id));
  if (!app.isRenderCurrent(container)) return;
  const overlays = overlayRows(area.nodes, area.edges, learnerContext);
  const connectedNodes = attachConnectionCounts(nodes, edges);
  const strongest = [...connectedNodes].sort((a, b) => b.connectionCount - a.connectionCount).slice(0, 6);
  const openReviews = reviewItems.filter((item) => item.status === "open").length;
  const scaffoldRows = scaffolds.map((scaffold) => ({ scaffold, count: isPersonalScaffold(scaffold) ? null : evaluateScaffold(scaffold, nodes, edges).length }));
  const recentImports = [...importBatches].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 4);
  const recentInfusions = [...generatedInfusions].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 4);

  container.innerHTML = `${pageHeader(
    "Context activation workspace",
    "Build a provenance-aware lexical-semantic graph, then compile relevant specialist vocabulary into reproducible prompt infusions.",
    `${button({ label: "Import vocabulary", iconName: "upload", action: "go-import", style: "primary" })}${button({ label: "Compose infusion", iconName: "sparkles", action: "go-compose" })}`
  )}
  <section class="stats-grid">
    ${stat("Vocabulary nodes", nodes.length, "node", "blue", `${nodes.filter((node) => ["lexeme", "phrase", "acronym", "prefix", "suffix", "root"].includes(node.kind)).length} lexical objects`)}
    ${stat("Graph edges", edges.length, "edge", "teal", `${new Set(edges.map((edge) => edge.relationType)).size} relationship types`)}
    ${stat("Scaffolds", scaffolds.length, "scaffold", "violet", `${scaffoldRows.filter((entry) => entry.count === 0).length} intentionally empty or unmatched`)}
    ${stat("Import batches", importBatches.length, "upload", "amber", recentImports[0] ? `Last ${formatDate(recentImports[0].createdAt)}` : "No external imports yet")}
    ${stat("Open review", openReviews, "review", "green", openReviews ? "Resolve ambiguous imports" : "No unresolved conflicts")}
  </section>
  <section class="grid-2">
    <div class="stack">
      <article class="panel">
        <div class="panel-header"><div><h2>Graph anchors</h2><p>Most connected concepts in the current local graph.</p></div><button class="btn btn-sm" data-action="go-graph">${icon("graph")}Explore graph</button></div>
        <div class="panel-body"><div class="quick-list">${strongest.map((node) => `<button class="quick-row" style="width:100%;border-left:0;border-right:0;border-top:0;background:transparent;text-align:left;cursor:pointer" data-node-id="${escapeHtml(node.id)}">
          <span class="quick-row-icon">${icon(node.kind === "domain" ? "folder" : "node")}</span>
          <span class="quick-row-main"><strong>${escapeHtml(node.canonicalLabel)}</strong><span>${escapeHtml(node.description || node.kind)}</span></span>
          <span class="badge blue">${node.connectionCount} edges</span>
        </button>`).join("")}</div></div>
      </article>
      <article class="panel">
        <div class="panel-header"><div><h2>Recent imports</h2><p>Every committed paste or file remains traceable to its source batch.</p></div></div>
        <div class="panel-body">${recentImports.length ? `<div class="quick-list">${recentImports.map((batch) => `<div class="quick-row"><span class="quick-row-icon">${icon("file")}</span><span class="quick-row-main"><strong>${escapeHtml(batch.format.toUpperCase())} import</strong><span>${formatDate(batch.createdAt)} · ${batch.summary.createdNodes} nodes · ${batch.summary.createdEdges} edges</span></span><span class="badge green">Committed</span></div>`).join("")}</div>` : emptyState("upload", "No external imports yet", "Use Import Studio to paste a single term, a list, Markdown, CSV, graph JSON, or an empty scaffold.", button({ label: "Open Import Studio", action: "go-import", style: "primary" }))}</div>
      </article>
    </div>
    <div class="stack">
      <article class="panel">
        <div class="panel-header"><div><h2>Scaffold occupancy</h2><p>Rule-defined structures remain valid even when they match nothing.</p></div></div>
        <div class="panel-body"><div class="quick-list">${scaffoldRows.map(({ scaffold, count }) => `<button class="quick-row" style="width:100%;border-left:0;border-right:0;border-top:0;background:transparent;text-align:left;cursor:pointer" data-scaffold-id="${escapeHtml(scaffold.id)}"><span class="quick-row-icon">${icon("scaffold")}</span><span class="quick-row-main"><strong>${escapeHtml(scaffold.name)}</strong><span>${escapeHtml(scaffold.description)}</span></span><span class="badge ${count ? "blue" : "amber"}">${count === null ? "Open learner results" : `${count} matches`}</span></button>`).join("")}</div></div>
      </article>
      <article class="panel">
        <div class="panel-header"><div><h2>Generated infusions</h2><p>Saved outputs retain their profile, graph revision, and scoring manifest.</p></div></div>
        <div class="panel-body">${recentInfusions.length ? `<div class="quick-list">${recentInfusions.map((entry) => `<div class="quick-row"><span class="quick-row-icon">${icon("sparkles")}</span><span class="quick-row-main"><strong>${escapeHtml(entry.manifest?.profile?.name ?? "Infusion")}</strong><span>${escapeHtml(entry.output).slice(0, 92)}${entry.output.length > 92 ? "…" : ""}</span></span><span class="badge violet">${entry.manifest?.selectedTerms?.length ?? 0} terms</span></div>`).join("")}</div>` : emptyState("sparkles", "No saved infusions", "Compile a context payload from domains, graph neighborhoods, and scaffolds, then save its manifest.")}</div>
      </article>
      <div class="callout"><strong>Built-in demonstration data</strong><p>The first launch includes connected finance, enterprise-development, medicine, cardiology, and morphology terms. Replace or extend it through the universal importer.</p></div>
    </div>
  </section>
  <section class="panel mt-4" aria-labelledby="overview-dictionary-title">
    <div class="panel-header"><div><h2 id="overview-dictionary-title">Personal dictionary</h2><p>Capture and definition work, separate from graph administration.</p></div><div class="page-actions"><button class="btn" data-action="go-inbox">Open Inbox</button><button class="btn" data-action="go-dictionary">Browse Dictionary</button></div></div>
    <div class="panel-body stack"><div class="metric-grid">
      ${dictionaryMetric("Inbox backlog", dictionary.backlog)}
      ${dictionaryMetric("Defined entries", dictionary.defined)}
      ${dictionaryMetric("Missing preferred definition", dictionary.undefined)}
      ${dictionaryMetric("Untested self-assessments", dictionary.untested)}
    </div><p class="muted mb-0">Initial familiarity is self-assessed; it is not demonstrated evidence.</p>
    <div><h3>Recent capture and definition activity</h3>${dictionary.recent.length ? `<ul class="stack-sm">${dictionary.recent.map(event => `<li>${event.eventType === "capture_created" ? "Capture batch saved" : "Definition accepted"} · ${escapeHtml(formatDate(event.occurredAt))}</li>`).join("")}</ul>` : '<p class="muted">Capture a term in Inbox to begin.</p>'}</div></div>
  </section>
  <section class="panel mt-4" aria-labelledby="overview-progress-title">
    <div class="panel-header"><div><h2 id="overview-progress-title">Progress</h2><p>Derived local evidence; separate from canonical graph metrics.</p></div><a class="btn" href="#/progress">Open Progress</a></div>
    <div class="panel-body stack-sm">${progress.status === "ready" ? `<div class="metric-grid">
      ${dictionaryMetric("XP this week", progress.summary.xp.currentWeek)}
      ${dictionaryMetric("Evidence-backed coverage", progress.summary.evidenceCoverage.ratio === null ? "—" : Math.round(progress.summary.evidenceCoverage.ratio * 100) + "%")}
      ${dictionaryMetric("Current readiness", progress.summary.readinessCoverage.ratio === null ? "—" : Math.round(progress.summary.readinessCoverage.ratio * 100) + "%")}
      ${dictionaryMetric("Achievements", progress.summary.achievementCount)}
    </div><p class="muted mb-0">Projection generated ${escapeHtml(formatDate(progress.summary.generatedAt))}. Open Progress for bounded tables, XP history, streaks and rebuild controls.</p>` : `<div class="callout warning"><strong>Progress projection ${escapeHtml(progress.status)}</strong><p>Open Progress to build or refresh the local materialized analytics view. Existing Dictionary, Practice and graph data remain usable.</p></div>`}</div>
  </section>
  <section class="panel mt-4" aria-label="Learning in active graph area"><div class="panel-header"><h2>Learning in the active graph area</h2></div><div class="panel-body stack-sm"><p>${overlays.filter(r => r.learning?.nextPracticeAt && Date.parse(r.learning.nextPracticeAt) <= Date.parse(learnerContext?.evaluatedAt)).length} due concepts · ${overlays.filter(r => r.prerequisiteGap && r.freshness === "Stale").length} stale prerequisite gaps · ${overlays.filter(r => r.learning?.lastPracticedAt && Date.parse(learnerContext?.evaluatedAt) - Date.parse(r.learning.lastPracticedAt) <= 7 * 86400000 && r.learning.currentLevel >= 2).length} concepts practiced successfully within seven days · ${generatedInfusions.filter(isPersonalInfusion).length} saved learner-aware context packs.</p><p class="muted">Bounded to ${area.nodes.length} nodes in the active area. Progress analytics is available in its own local workspace.</p><div class="page-actions"><a class="btn" href="#/progress">Progress</a><a class="btn" href="#/dictionary">Dictionary</a><a class="btn" href="#/practice">Practice</a><a class="btn" href="#/graph">Graph</a><a class="btn" href="#/composer">Composer</a></div></div></section>`;

  container.onclick = (event) => {
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "go-inbox") app.navigate("inbox");
    if (action === "go-dictionary") app.navigate("dictionary");
    if (action === "go-import") app.navigate("import");
    if (action === "go-compose") app.navigate("composer");
    if (action === "go-graph") app.navigate("graph");
    const nodeId = event.target.closest("[data-node-id]")?.dataset.nodeId;
    if (nodeId) {
      app.state.graphSeedNodeIds = [nodeId];
      app.state.graphSelectedNodeId = nodeId;
      app.navigate("graph");
    }
    const scaffoldId = event.target.closest("[data-scaffold-id]")?.dataset.scaffoldId;
    if (scaffoldId) {
      app.state.selectedScaffoldId = scaffoldId;
      app.navigate("scaffolds");
    }
  };
}

function stat(label, value, iconName, tone, caption) {
  return `<article class="stat-card"><div class="stat-top"><span>${escapeHtml(label)}</span><span class="stat-icon ${tone}">${icon(iconName)}</span></div><div class="stat-value">${formatNumber(value)}</div><div class="stat-caption">${escapeHtml(caption)}</div></article>`;
}

function dictionaryMetric(label, value) { return `<div class="metric"><span>${escapeHtml(label)}</span><strong>${formatNumber(value)}</strong></div>`; }
