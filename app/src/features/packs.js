import { button, downloadFilename, escapeHtml, formatDate, formatNumber, pageHeader } from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { downloadJson, MAX_PACK_FILE_BYTES, readFileAsText } from "../data/export.js";
import { confirmDialog } from "../ui/dialog.js";
import { renderPersonalDataControls, reviewResetScope, reviewGraphImpact, personalDataError } from "./personalDataControls.js";
import { validatePack } from "../data/repository.js";

export function renderPacks(container, app) {
  const snapshot = app.snapshot;
  const latestImport = [...snapshot.importBatches].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
  const latestInfusion = [...snapshot.generatedInfusions].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
  const recoveryAvailable = Boolean(app.repository.packRecoverySnapshot);

  container.innerHTML = `${pageHeader(
    "Packs & data",
    "Export the complete graph as a versioned portable pack, validate and replace local data from a pack, inspect contracts, or restore the demonstration workspace.",
    `${button({ label: "Export full pack", iconName: "download", action: "export-pack", style: "primary" })}<label class="btn" for="pack-file">${icon("upload")}Validate pack</label><input id="pack-file" type="file" accept=".json" hidden />`
  )}
  <section class="grid-even">
    <article class="panel">
      <div class="panel-header"><div><h2>Local data inventory</h2><p>Stored in this browser profile through IndexedDB.</p></div><span class="badge green">Local-first</span></div>
      <div class="panel-body"><div class="metric-grid">
        ${metric("Nodes", snapshot.nodes.length)}${metric("Edges", snapshot.edges.length)}${metric("Scaffolds", snapshot.scaffolds.length)}${metric("Collections", snapshot.collections.length)}${metric("Sources", snapshot.sources.length)}${metric("Review items", snapshot.reviewItems.length)}${metric("Imports", snapshot.importBatches.length)}${metric("Infusions", snapshot.generatedInfusions.length)}
      </div><div class="callout mt-4"><strong>Most recent activity</strong><p>Import: ${latestImport ? escapeHtml(formatDate(latestImport.createdAt)) : "none"}<br />Infusion: ${latestInfusion ? escapeHtml(formatDate(latestInfusion.createdAt)) : "none"}</p></div></div>
    </article>
    <article class="panel">
      <div class="panel-header"><div><h2>Portable pack lifecycle</h2><p>A pack preserves graph data, structures, profiles, source metadata, and generated infusion history.</p></div></div>
      <div class="panel-body stack">
        <div class="quick-row"><span class="quick-row-icon">${icon("download")}</span><span class="quick-row-main"><strong>Export full pack</strong><span>Creates context-lexicon.pack/1.0 JSON without raw pasted source bodies.</span></span><button class="btn btn-sm" data-action="export-pack">Export</button></div>
        <div class="quick-row"><span class="quick-row-icon">${icon("upload")}</span><span class="quick-row-main"><strong>Validate before replacement</strong><span>Checks IDs, references, rule ASTs, profiles, numerics, limits, and dangerous object shapes before confirmation.</span></span><label class="btn btn-sm" for="pack-file">Choose</label></div>
        ${recoveryAvailable ? `<div class="quick-row"><span class="quick-row-icon">${icon("refresh")}</span><span class="quick-row-main"><strong>Undo last pack replacement</strong><span>An in-memory recovery snapshot is available for this application session.</span></span><button class="btn btn-sm" data-action="restore-pack-recovery">Restore</button></div>` : ""}
        <div class="quick-row"><span class="quick-row-icon">${icon("refresh")}</span><span class="quick-row-main"><strong>Restore demonstration data</strong><span>Restores the original example graph after checking personal references.</span></span><button class="btn btn-sm btn-danger" data-action="reset-demo">Reset</button></div>
      </div>
    </article>
    <article class="panel">
      <div class="panel-header"><div><h2>Interchange contracts</h2><p>Versioned JSON contracts keep LLM, file, CLI, and future API ingestion provider-neutral.</p></div></div>
      <div class="panel-body"><div class="quick-list">
        ${resource("Graph import schema", "Nodes, edges, collections, source metadata, and relationship assertions.", "./schemas/graph-import-v1.schema.json")}
        ${resource("Scaffold schema", "Nested rule AST, evaluation mode, and pinned include/exclude overrides.", "./schemas/scaffold-v1.schema.json")}
        ${resource("Vocabulary pack schema", "Complete portable graph and generated-output package.", "./schemas/pack-v1.schema.json")}
        ${resource("Infusion profile schema", "Scoring weights, behavioral guardrails, and rendering defaults.", "./schemas/profile-v1.schema.json")}
      </div></div>
    </article>
    <article class="panel">
      <div class="panel-header"><div><h2>Example payloads</h2><p>Use these directly or give their shape to any LLM.</p></div></div>
      <div class="panel-body"><div class="quick-list">
        ${resource("Finance + development graph", "Cross-domain graph import demonstrating concepts and semantic bridges.", "./examples/finance-development.json")}
        ${resource("Empty medical scaffold", "A valid structure with zero required members.", "./examples/empty-medical-scaffold.json")}
        ${resource("Cardiology Markdown", "Heading and list hierarchy automatically inferred into nodes and edges.", "./examples/cardiology.md")}
        ${resource("Minimal keyword list", "The lowest-friction comma-delimited import tier.", "./examples/minimal-list.txt")}
        ${resource("JSON Lines stream", "One node or edge record per line for incremental LLM output.", "./examples/jsonl-stream.jsonl")}
      </div></div>
    </article>
  </section>
  <div id="personal-data-controls" class="mt-4" aria-live="polite"></div>
  <div class="callout warning mt-4"><strong>Destructive replacement boundary</strong><p>Pack JSON is fully parsed and validated before confirmation. Replacement runs in one explicitly abortable transaction, and the pre-replacement workspace remains available in memory for one-session recovery.</p></div>
  <div class="callout mt-4"><strong>Raw source privacy</strong><p>Full pack exports intentionally omit raw pasted payload bodies. Imported pack sources containing rawContent have that field removed during validation.</p></div>`;

  void renderPersonalDataControls(container.querySelector("#personal-data-controls"), app).catch(error => app.notify("Personal inventory unavailable", personalDataError(error), "error"));

  container.querySelector("#pack-file")?.addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const raw = await readFileAsText(file, { maximumBytes: MAX_PACK_FILE_BYTES, label: "Vocabulary pack" });
      const parsed = JSON.parse(raw);
      const validated = validatePack(parsed);
      const counts = validated.validation.counts;
      const warnings = validated.validation.warnings.length;
      const impact = await app.repository.analyzeGraphReplacementImpact(validated);
      const confirmed = await reviewGraphImpact(impact, `Validated ${counts.nodes.toLocaleString()} nodes, ${counts.edges.toLocaleString()} edges, and ${warnings} warnings. The current graph will be replaced. Personal dictionary and learning records are retained. A session graph recovery snapshot is kept.`);
      if (!confirmed) return;
      const result = await app.repository.replaceFromPack(validated);
      await app.reload(false);
      renderPacks(container, app);
      app.notify(
        "Pack imported",
        `${counts.nodes.toLocaleString()} nodes · ${counts.edges.toLocaleString()} edges · ${result.validation.warnings.length} validation warnings · recovery available`,
        "success"
      );
    } catch (error) {
      app.notify("Pack import failed", error.message, "error");
    } finally {
      event.target.value = "";
    }
  });

  container.onclick = async (event) => {
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "export-pack") {
      const pack = await app.repository.exportPack();
      downloadJson(downloadFilename("context-lexicon-pack"), pack);
      app.notify("Pack exported", `${formatNumber(pack.nodes.length)} nodes · ${formatNumber(pack.edges.length)} edges`, "success");
    }
    if (action === "restore-pack-recovery") {
      const confirmed = await confirmDialog({
        title: "Undo the last pack replacement?",
        description: "The current workspace will be replaced by the in-memory snapshot captured immediately before the last successful pack replacement.",
        confirmLabel: "Restore prior workspace",
        danger: true
      });
      if (!confirmed) return;
      try {
        await app.repository.restoreLastPackRecovery();
        await app.reload(false);
        renderPacks(container, app);
        app.notify("Prior workspace restored", "The one-session recovery snapshot has been consumed.", "success");
      } catch (error) {
        app.notify("Recovery failed", error.message, "error");
      }
    }
    if (action === "reset-demo") {
      try {
        if (!await reviewResetScope(app, "restore-demonstration-graph")) return;
        await app.reload(false); renderPacks(container, app);
      } catch (error) { app.notify("Demonstration restore failed", personalDataError(error), "error"); }
    }
  };
}

function metric(label, value) {
  return `<div class="metric"><span>${escapeHtml(label)}</span><strong>${formatNumber(value)}</strong></div>`;
}

function resource(title, description, href) {
  return `<a class="quick-row" href="${href}" target="_blank" rel="noreferrer" style="text-decoration:none"><span class="quick-row-icon">${icon("file")}</span><span class="quick-row-main"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(description)}</span></span>${icon("external")}</a>`;
}
