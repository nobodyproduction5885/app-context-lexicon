import {
  analyzeImportDraftAsync,
  DUPLICATE_ANALYSIS_LIMITS,
  generateLlmImportPrompt,
  parseImport,
  summarizeImportPlan
} from "../domain/importers.js";
import { button, downloadFilename, emptyState, escapeHtml, kindBadge, pageHeader } from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { openFormDialog } from "../ui/dialog.js";
import { copyText, downloadText, MAX_IMPORT_FILE_BYTES, readFileAsText } from "../data/export.js";
import {
  IMPORT_REVIEW_NODE_DECISIONS, IMPORT_REVIEW_RELATIONSHIP_DECISIONS,
  createImportReviewWorksheet, isUnreviewedExample,
  renderImportReviewMarkdown, withImportReviewSelections
} from "../domain/importReviewWorksheet.js";
import { INTENT_EXPRESSION_EXAMPLE_TEXT } from "../domain/intentExpressionExample.js";

const SAMPLES = {
  intent: INTENT_EXPRESSION_EXAMPLE_TEXT,
  list: "reconciliation, intercompany eliminations, idempotency, schema evolution, observability, transactional integrity",
  markdown: `# Advanced Clinical Medicine\n\n## Cardiology\n- arrhythmogenesis\n- ventricular dyssynchrony\n- myocardial fibrosis\n\n## Diagnostic Reasoning\n- differential diagnosis\n- pathophysiology`,
  scaffold: JSON.stringify({
    kind: "scaffold",
    name: "Unoccupied 8+ syllable neuro- terminology",
    description: "Structure may exist before any imported term satisfies it.",
    mode: "live",
    rule: {
      op: "all",
      rules: [
        { op: "compare", field: "features.prefixes", comparator: "includes", value: "neuro" },
        { op: "compare", field: "features.syllableCount", comparator: "gte", value: 8 },
        { op: "compare", field: "features.letterCount", comparator: "gte", value: 24 }
      ]
    }
  }, null, 2),
  graph: JSON.stringify({
    schemaVersion: "context-lexicon.graph-import/1.0",
    source: { kind: "llm", provider: "unspecified", model: "unspecified", title: "Claims vocabulary graph" },
    nodes: [
      { id: "concept:claims-adjudication", label: "claims adjudication", kind: "concept", tags: ["finance", "healthcare"], features: { technicality: 0.9, rarity: 0.65, specificity: 0.96 } },
      { id: "term:remittance-reconciliation", label: "remittance reconciliation", kind: "phrase", tags: ["finance", "healthcare", "accounting"], features: { technicality: 0.91, rarity: 0.72, specificity: 0.97 } }
    ],
    edges: [
      { source: "term:remittance-reconciliation", target: "concept:claims-adjudication", relationType: "RELATED_TO", confidence: 0.9 }
    ]
  }, null, 2)
};

export function renderImportStudio(container, app) {
  const analysis = app.state.importAnalysis;
  const raw = app.state.importRaw ?? "";
  const format = app.state.importFormat ?? "auto";
  const decisions = app.state.importDecisions ?? {};
  const reviewChoices = app.state.importReviewChoices ?? { nodes: [], relationships: [] };
  const previewExpired = app.state.importPreviewExpired ?? null;
  const progress = app.state.importAnalysisProgress ?? null;
  const analyzing = progress?.status === "running" || progress?.status === "cancelling";

  container.innerHTML = `${pageHeader(
    "Import Studio",
    "Paste or drop anything from one word to a staged graph import. Every payload is normalized, deduplicated, previewed, and committed with explicit decisions and provenance.",
    `${button({ label: "Generate LLM request", iconName: "sparkles", action: "llm-request", disabled: analyzing })}${analyzing
      ? button({ label: progress.status === "cancelling" ? "Cancelling…" : "Cancel analysis", iconName: "x", action: "cancel-analysis", style: "danger", disabled: progress.status === "cancelling" })
      : button({ label: "Analyze input", iconName: "beaker", action: "analyze", style: "primary", disabled: !raw.trim() })}`
  )}
  <section class="grid-2">
    <div class="stack">
      <article class="panel">
        <div class="panel-header"><div><h2>Universal input</h2><p>Plain text, lists, Markdown, CSV, JSON Lines, graph JSON, and scaffold JSON. Complete workspace packs belong in Packs & Data.</p></div><div class="page-actions"><label class="btn btn-sm" for="import-file">${icon("file")}Choose file</label><input id="import-file" type="file" accept=".txt,.md,.csv,.json,.jsonl" hidden ${analyzing ? "disabled" : ""} /></div></div>
        <div class="panel-body">
          <div class="toolbar" style="border:1px solid var(--border);border-radius:10px 10px 0 0">
            <select class="select" id="import-format" aria-label="Input format" ${analyzing ? "disabled" : ""}><option value="auto" ${format === "auto" ? "selected" : ""}>Auto detect</option><option value="plain" ${format === "plain" ? "selected" : ""}>Single object</option><option value="delimited" ${format === "delimited" ? "selected" : ""}>Delimited list</option><option value="markdown" ${format === "markdown" ? "selected" : ""}>Markdown hierarchy</option><option value="csv" ${format === "csv" ? "selected" : ""}>CSV table</option><option value="json" ${format === "json" ? "selected" : ""}>JSON graph or scaffold</option><option value="jsonl" ${format === "jsonl" ? "selected" : ""}>JSON Lines stream</option></select>
            <span class="toolbar-grow"></span>
            <button class="btn btn-sm" data-sample="list" ${analyzing ? "disabled" : ""}>List sample</button><button class="btn btn-sm" data-sample="markdown" ${analyzing ? "disabled" : ""}>Markdown</button><button class="btn btn-sm" data-sample="scaffold" ${analyzing ? "disabled" : ""}>Empty scaffold</button><button class="btn btn-sm" data-sample="graph" ${analyzing ? "disabled" : ""}>Graph JSON</button><button class="btn btn-sm" data-sample="intent" ${analyzing ? "disabled" : ""}>Expression example</button>
          </div>
          <div class="import-drop" id="import-drop"><textarea id="import-raw" class="textarea code" spellcheck="false" placeholder="Paste a word, list, Markdown hierarchy, CSV, JSON Lines, canonical graph JSON, or an empty scaffold definition…" ${analyzing ? "disabled" : ""}>${escapeHtml(raw)}</textarea><div class="import-hint"><span>Drop a text-based file here, or paste from any LLM. Maximum file size: ${(MAX_IMPORT_FILE_BYTES / 1_000_000).toFixed(0)} MB.</span><span>${raw.length.toLocaleString()} characters</span></div></div>
        </div>
      </article>
      ${progress ? analysisProgressMarkup(progress) : ""}
      ${analysis ? previewMarkup(analysis, decisions, app.snapshot.nodes, app.snapshot.edges, reviewChoices) : previewExpired
        ? `<article class="panel" data-import-preview-expired role="status" tabindex="-1"><div class="panel-body"><div class="callout warning"><strong>Preview expired—analyze again</strong><p>${escapeHtml(previewExpired.message)}</p></div></div></article>`
        : !analyzing && !progress ? `<article class="panel"><div class="panel-body">${emptyState("beaker", "Nothing analyzed yet", "The parser will infer structure, derive lexical features, locate exact matches, run bounded probable-duplicate analysis, validate references, and stage all changes before committing.")}</div></article>` : ""}
    </div>
    <aside class="stack">
      <article class="panel sticky-panel">
        <div class="panel-header"><div><h2>Accepted input tiers</h2><p>The same staging boundary handles progressively richer payloads.</p></div></div>
        <div class="panel-body"><div class="quick-list">
          ${tier("1", "Atomic object", "One word, phrase, concept, prefix, suffix, root, standard, or domain.")}
          ${tier("2", "Flat list", "Comma, semicolon, pipe, tab, bullet, or newline-delimited terms.")}
          ${tier("3", "Structured text", "Markdown headings infer domains, child concepts, and IN_DOMAIN edges.")}
          ${tier("4", "Tabular data", "CSV maps labels, types, descriptions, tags, and numerical attributes.")}
          ${tier("5", "Empty scaffold", "A versioned rule structure can be committed with zero matching nodes.")}
          ${tier("6", "Graph document", "Exact nodes, edges, relationships, collections, source metadata, and scaffolds.")}
          ${tier("7", "JSON Lines", "Stream one node, edge, scaffold, collection, or graph document per line.")}
        </div></div>
      </article>
      <div class="callout"><strong>LLM output remains untrusted</strong><p>No pasted model response writes directly into the curated graph. Final create, reuse, and skip decisions are resolved before one atomic transaction begins.</p></div>
      <div class="callout warning"><strong>Probable matches are advisory</strong><p>Exact normalized labels remain exhaustive. Expensive edit-distance suggestions are blocked, capped, and reported as non-exhaustive when the cap is reached; they never trigger an autonomous merge.</p></div>
      <div class="callout warning"><strong>Packs are intentionally separate</strong><p>A complete pack can replace the workspace, so it is routed to deeper validation and explicit destructive confirmation in Packs & Data.</p></div>
    </aside>
  </section>`;

  const rawInput = container.querySelector("#import-raw");
  rawInput?.addEventListener("input", (event) => {
    cancelCurrentAnalysis(app);
    app.state.importAnalysisProgress = null;
    app.state.importRaw = event.target.value;
    app.state.importAnalysis = null;
    app.state.importPreviewExpired = null;
    app.state.importDecisions = {};
    app.state.importReviewChoices = { nodes: [], relationships: [] };
    const hint = container.querySelector(".import-hint span:last-child");
    if (hint) hint.textContent = `${event.target.value.length.toLocaleString()} characters`;
    const analyze = container.querySelector('[data-action="analyze"]');
    if (analyze) analyze.disabled = !event.target.value.trim();
  });
  container.querySelector("#import-format")?.addEventListener("change", (event) => {
    cancelCurrentAnalysis(app);
    app.state.importAnalysisProgress = null;
    app.state.importFormat = event.target.value;
    app.state.importAnalysis = null;
    app.state.importPreviewExpired = null;
    app.state.importDecisions = {};
    app.state.importReviewChoices = { nodes: [], relationships: [] };
  });
  container.querySelector("#import-file")?.addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (file) await loadImportFile(file, app, container);
  });

  const drop = container.querySelector("#import-drop");
  for (const name of ["dragenter", "dragover"]) drop?.addEventListener(name, (event) => { event.preventDefault(); if (!analyzing) drop.classList.add("dragging"); });
  for (const name of ["dragleave", "drop"]) drop?.addEventListener(name, (event) => { event.preventDefault(); drop.classList.remove("dragging"); });
  drop?.addEventListener("drop", async (event) => {
    if (analyzing) return;
    const file = event.dataTransfer?.files?.[0];
    if (file) await loadImportFile(file, app, container);
  });

  container.querySelectorAll("[data-conflict-decision]").forEach((select) => select.addEventListener("change", (event) => {
    app.state.importDecisions ??= {};
    const candidateId = event.target.dataset.conflictDecision;
    const selected = event.target.selectedOptions?.[0];
    const action = selected?.dataset.decisionAction ?? "create";
    const existingNodeId = selected?.dataset.existingNodeId || undefined;
    app.state.importDecisions[candidateId] = { action, existingNodeId: existingNodeId || undefined };
    renderImportStudio(container, app);
  }));

  function handleReviewSelection(event) {
    const element = event.currentTarget;
    if (app.state.importAnalysis !== analysis) {
      element.value = "PENDING";
      return;
    }
    const isNode = element.hasAttribute("data-review-node-index");
    const index = Number(isNode ? element.dataset.reviewNodeIndex : element.dataset.reviewEdgeIndex);
    const items = isNode ? analysis?.draft.candidateNodes : analysis?.draft.candidateEdges;
    const permitted = isNode ? IMPORT_REVIEW_NODE_DECISIONS : IMPORT_REVIEW_RELATIONSHIP_DECISIONS;
    if (!items || !Number.isSafeInteger(index) || index < 0 || index >= items.length ||
        !permitted.includes(element.value)) {
      element.value = "PENDING";
      return;
    }
    const field = isNode ? "nodes" : "relationships";
    app.state.importReviewChoices ??= { nodes: [], relationships: [] };
    app.state.importReviewChoices[field][index] = element.value;
    const selected = [...app.state.importReviewChoices.nodes, ...app.state.importReviewChoices.relationships]
      .filter(value => value && value !== "PENDING").length;
    const status = container.querySelector("[data-review-progress]");
    if (status) status.textContent = `${selected} of ${analysis.draft.candidateNodes.length + analysis.draft.candidateEdges.length} preferences recorded`;
  }
  container.querySelectorAll("[data-review-node-index], [data-review-edge-index]")
    .forEach(select => select.addEventListener("change", handleReviewSelection));
  container.onclick = async (event) => {
    const sample = event.target.closest("[data-sample]")?.dataset.sample;
    if (sample && !analyzing) {
      if (!Object.hasOwn(SAMPLES, sample)) return;
      if (sample === "intent" && app.state.importRaw?.trim() &&
          app.state.importRaw !== INTENT_EXPRESSION_EXAMPLE_TEXT) {
        app.notify("Draft preserved", "Clear the current Import Studio input before loading the optional expression example.", "default");
        return;
      }
      cancelCurrentAnalysis(app);
      app.state.importAnalysisProgress = null;
      app.state.importRaw = SAMPLES[sample];
      app.state.importFormat = sample === "markdown" ? "markdown" : sample === "list" ? "delimited" : "json";
      app.state.importAnalysis = null;
      app.state.importPreviewExpired = null;
      app.state.importDecisions = {};
      app.state.importReviewChoices = { nodes: [], relationships: [] };
      renderImportStudio(container, app);
      return;
    }
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "analyze") {
      await startAnalysis(container, app);
      return;
    }
    if (action === "cancel-analysis") {
      if (app.state.importAnalysisController) {
        app.state.importAnalysisProgress = { ...(app.state.importAnalysisProgress ?? {}), status: "cancelling" };
        updateAnalysisProgress(container, app.state.importAnalysisProgress);
        app.state.importAnalysisController.abort();
      }
      return;
    }
    if (action === "export-review" && analysis) {
      if (app.state.importAnalysis !== analysis) {
        app.notify("Review export blocked", "The staged input changed. Analyze again before exporting.", "error");
        return;
      }
      try {
        const worksheet = withImportReviewSelections(createImportReviewWorksheet(analysis),
          app.state.importReviewChoices ?? {});
        downloadText(downloadFilename("context-lexicon-import-review", "md"),
          renderImportReviewMarkdown(worksheet), "text/markdown;charset=utf-8");
        app.notify("Private review worksheet exported", "Review preferences only; no semantic evidence was certified or graph data accepted.", "success");
      } catch (error) {
        app.notify("Review export blocked", error.message, "error");
      }
      return;
    }
    if (action === "commit" && analysis) {
      if (isUnreviewedExample(analysis)) {
        app.notify("Commit blocked", "Example assertions are unreviewed. Curate and stage an approved source first.", "error");
        return;
      }
      try {
        const batch = await app.repository.commitImport(analysis, app.state.importDecisions ?? {});
        cancelCurrentAnalysis(app);
        app.state.importAnalysisProgress = null;
        app.state.importAnalysis = null;
        app.state.importRaw = "";
        app.state.importDecisions = {};
        app.state.importReviewChoices = { nodes: [], relationships: [] };
        await app.reload(false);
        renderImportStudio(container, app);
        app.notify(
          "Import committed",
          `${batch.summary.createdNodes} created · ${batch.summary.reusedNodes} reused · ${batch.summary.skippedNodes} skipped · ${batch.summary.createdEdges} new edges · ${batch.summary.reusedEdges} existing edges evidenced · ${batch.summary.skippedEdges} edges suppressed.`,
          "success"
        );
      } catch (error) {
        const firstDiagnostic = error.diagnostics?.[0]?.message;
        const diagnosticCode = error.diagnostics?.[0]?.code;
        if (diagnosticCode === "STALE_IMPORT_ANALYSIS") {
          cancelCurrentAnalysis(app);
          app.state.importAnalysisProgress = null;
          app.state.importAnalysis = null;
          app.state.importDecisions = {};
          app.state.importReviewChoices = { nodes: [], relationships: [] };
          app.state.importPreviewExpired = {
            code: diagnosticCode,
            message: "The canonical graph changed after this preview. Your staged input is still available; analyze it again before committing."
          };
          await app.reload(false);
          renderImportStudio(container, app);
          const analyzeButton = container.querySelector('[data-action="analyze"]');
          analyzeButton?.focus();
          app.notify("Import preview expired", app.state.importPreviewExpired.message, "error");
        } else {
          app.notify("Import blocked", firstDiagnostic ?? error.message, "error");
        }
      }
    }
    if (action === "discard") {
      cancelCurrentAnalysis(app);
      app.state.importAnalysisProgress = null;
      app.state.importAnalysis = null;
      app.state.importDecisions = {};
      app.state.importReviewChoices = { nodes: [], relationships: [] };
      app.state.importPreviewExpired = null;
      renderImportStudio(container, app);
    }
    if (action === "llm-request") await createLlmPrompt(app);
  };
}

function cancelCurrentAnalysis(app) {
  app.state.importAnalysisController?.abort();
  app.state.importAnalysisController = null;
}

async function startAnalysis(container, app) {
  cancelCurrentAnalysis(app);
  const controller = new AbortController();
  const draft = parseImport(app.state.importRaw, app.state.importFormat);
  app.state.importAnalysisController = controller;
  app.state.importAnalysis = null;
  app.state.importDecisions = {};
  app.state.importReviewChoices = { nodes: [], relationships: [] };
  app.state.importPreviewExpired = null;
  app.state.importAnalysisProgress = {
    status: "running",
    stage: "indexing",
    processed: 0,
    total: app.snapshot.nodes.length,
    percent: app.snapshot.nodes.length ? 0 : 100,
    comparisons: 0,
    cappedCandidates: 0
  };
  renderImportStudio(container, app);

  try {
    const result = await analyzeImportDraftAsync(draft, app.snapshot.nodes, {
      existingEdges: app.snapshot.edges,
      signal: controller.signal,
      indexChunkSize: DUPLICATE_ANALYSIS_LIMITS.defaultIndexChunkSize,
      candidateChunkSize: DUPLICATE_ANALYSIS_LIMITS.defaultCandidateChunkSize,
      onProgress: (next) => {
        if (app.state.importAnalysisController !== controller) return;
        app.state.importAnalysisProgress = { status: "running", comparisons: 0, cappedCandidates: 0, ...next };
        updateAnalysisProgress(container, app.state.importAnalysisProgress);
      }
    });
    if (app.state.importAnalysisController !== controller) return;
    app.state.importAnalysis = result;
    app.state.importAnalysisProgress = null;
    app.state.importDecisions = {};
    app.state.importReviewChoices = { nodes: [], relationships: [] };
    app.state.importPreviewExpired = null;
    renderImportStudio(container, app);
    const duplicate = result.duplicateAnalysis;
    app.notify(
      "Import analysis complete",
      `${result.summary.candidateNodes.toLocaleString()} candidates · ${duplicate.expensiveComparisons.toLocaleString()} bounded comparisons · ${duplicate.cappedCandidates.toLocaleString()} capped candidates.`,
      duplicate.cappedCandidates ? "default" : "success"
    );
  } catch (error) {
    if (app.state.importAnalysisController !== controller) return;
    if (error.name === "AbortError") {
      app.state.importAnalysisProgress = {
        status: "cancelled",
        stage: "cancelled",
        processed: 0,
        total: draft.candidateNodes.length,
        percent: 0,
        comparisons: 0,
        cappedCandidates: 0
      };
      renderImportStudio(container, app);
      app.notify("Import analysis cancelled", "No canonical data was written.", "default");
    } else {
      app.state.importAnalysisProgress = {
        status: "failed",
        stage: "failed",
        message: error.message,
        processed: 0,
        total: draft.candidateNodes.length,
        percent: 0,
        comparisons: 0,
        cappedCandidates: 0
      };
      renderImportStudio(container, app);
      app.notify("Import analysis failed", error.message, "error");
    }
  } finally {
    if (app.state.importAnalysisController === controller) app.state.importAnalysisController = null;
  }
}

async function loadImportFile(file, app, container) {
  try {
    cancelCurrentAnalysis(app);
    app.state.importAnalysisProgress = null;
    app.state.importRaw = await readFileAsText(file, { maximumBytes: MAX_IMPORT_FILE_BYTES, label: "Import file" });
    const name = file.name?.toLocaleLowerCase() ?? "";
    app.state.importFormat = name.endsWith(".json") ? "json"
      : name.endsWith(".jsonl") ? "jsonl"
        : name.endsWith(".csv") ? "csv"
          : name.endsWith(".md") ? "markdown"
            : "auto";
    app.state.importAnalysis = null;
    app.state.importPreviewExpired = null;
    app.state.importDecisions = {};
    app.state.importReviewChoices = { nodes: [], relationships: [] };
    renderImportStudio(container, app);
  } catch (error) {
    app.notify("File not loaded", error.message, "error");
  }
}

function previewMarkup(analysis, decisions, existingNodes, existingEdges, reviewChoices) {
  const plan = summarizeImportPlan(analysis, decisions, existingNodes, existingEdges);
  const diagnostics = [...analysis.draft.diagnostics, ...plan.diagnostics];
  const fatal = diagnostics.some((item) => item.severity === "error");
  const source = analysis.draft.source ?? {};
  const unreviewedExample = isUnreviewedExample(analysis);
  const duplicate = analysis.duplicateAnalysis;
  const existingById = new Map(existingNodes.map((node) => [node.id, node]));
  return `<article class="panel">
    <div class="panel-header"><div><h2>Staged import preview</h2><p>Detected as ${escapeHtml(analysis.draft.format)}. Nothing has been written to the graph.</p></div><span class="badge ${fatal ? "red" : unreviewedExample ? "amber" : "green"}">${fatal ? "Blocked" : unreviewedExample ? "Proposals only" : "Ready for commit"}</span></div>
    <div class="panel-body stack">
      ${unreviewedExample ? '<div class="callout warning"><strong>Unreviewed expression example — preview only</strong><p>Do not commit this sample as accepted semantic truth. Export and privately review every proposed meaning and relationship. Only a separately curated import with accurate provenance may be committed.</p></div>' : ""}
      <div class="preview-stats">
        ${previewStat(plan.counts.createdNodes, "Create nodes")}${previewStat(plan.counts.reusedNodes, "Reuse nodes")}${previewStat(plan.counts.skippedNodes, "Skip nodes")}${previewStat(plan.counts.createdEdges, "Create edges")}${previewStat(plan.counts.reusedEdges, "Evidence edges")}${previewStat(plan.counts.skippedEdges, "Suppress edges")}${previewStat(plan.counts.reviewItems, "Post-import reviews")}
      </div>
      ${duplicate ? `<div class="callout ${duplicate.cappedCandidates ? "warning" : ""}"><strong>Bounded probable-duplicate analysis</strong><p>${duplicate.expensiveComparisons.toLocaleString()} edit-distance comparisons across ${duplicate.importedCandidates.toLocaleString()} imported candidates and ${duplicate.existingNodes.toLocaleString()} existing nodes. Maximum ${duplicate.maximumComparisonsPerCandidate} comparisons per candidate. ${duplicate.cappedCandidates ? `${duplicate.cappedCandidates.toLocaleString()} candidate${duplicate.cappedCandidates === 1 ? " was" : "s were"} capped; probable suggestions are deterministic but not exhaustive.` : "No candidate reached the cap."}</p></div>` : ""}
      <div class="callout"><strong>Source provenance</strong><p>${escapeHtml(source.title || "Untitled import")} · ${escapeHtml(source.kind || "paste")} · ${escapeHtml(source.provider || "unspecified")} / ${escapeHtml(source.model || "unspecified")}</p></div>
      ${analysis.draft.candidateScaffolds.length || analysis.draft.candidateCollections.length ? `<div class="callout"><strong>${analysis.draft.candidateScaffolds.length} scaffold(s) and ${analysis.draft.candidateCollections.length} collection(s) staged</strong><p>Every pin, member, edge endpoint, and nested relatedTo reference must resolve after the final candidate decisions.</p></div>` : ""}
      ${plan.counts.deduplicatedEdges ? `<div class="callout"><strong>${plan.counts.deduplicatedEdges} resolved duplicate edge(s) suppressed</strong><p>Different candidate references collapse to the same canonical endpoints after the final node decisions.</p></div>` : ""}
      ${diagnostics.length ? `<div class="stack-sm">${diagnostics.map((item) => `<div class="diagnostic ${item.severity}">${icon(item.severity === "error" ? "alert" : "info")}<div><strong>${escapeHtml(item.code)}</strong><div>${escapeHtml(item.message)}</div>${item.path ? `<div class="muted mt-2">${escapeHtml(item.path)}</div>` : ""}</div></div>`).join("")}</div>` : ""}
      ${analysis.conflicts.length ? `<div><span class="field-label">Conflict decisions</span><div class="table-wrap mt-2"><table class="data-table"><thead><tr><th>Candidate</th><th>Conflict</th><th>Final action</th></tr></thead><tbody>${analysis.conflicts.slice(0, 50).map((conflict) => {
        const candidate = analysis.draft.candidateNodes.find((node) => node.tempId === conflict.candidateTempId);
        const current = decisions[conflict.candidateTempId] ?? (analysis.decisions instanceof Map ? analysis.decisions.get(conflict.candidateTempId) : null) ?? { action: "create" };
        return `<tr><td><strong>${escapeHtml(candidate?.canonicalLabel ?? "Unknown")}</strong></td><td><span class="badge ${conflict.type === "EXACT_EXISTING_NODE" ? "blue" : "amber"}">${escapeHtml(conflict.type.replaceAll("_", " "))}</span><div class="muted mt-2">${escapeHtml(conflict.message)}</div></td><td><select class="select" data-conflict-decision="${escapeHtml(conflict.candidateTempId)}"><option value="create" data-decision-action="create" ${current.action === "create" ? "selected" : ""}>Create separate object</option>${conflict.existingNodeIds.map((id, index) => {
          const target = existingById.get(id);
          const context = [id, target?.kind, target?.description].filter(Boolean).join(" · ");
          return `<option value="reuse-${index}" data-decision-action="reuse" data-existing-node-id="${escapeHtml(id)}" ${current.action === "reuse" && current.existingNodeId === id ? "selected" : ""}>Reuse ${escapeHtml(context || id)}</option>`;
        }).join("")}<option value="skip" data-decision-action="skip" ${current.action === "skip" ? "selected" : ""}>Skip candidate</option></select></td></tr>`;
      }).join("")}</tbody></table></div></div>` : ""}
      ${unreviewedExample ? renderProposalReviewMarkup(analysis, reviewChoices) : ""}
      <div><span class="field-label">Candidate sample</span><div class="table-wrap mt-2" style="max-height:310px"><table class="data-table"><thead><tr><th>Label</th><th>Type</th><th>Letters</th><th>Syllables</th><th>Tags</th></tr></thead><tbody>${analysis.draft.candidateNodes.slice(0, 100).map((node) => `<tr><td><strong>${escapeHtml(node.canonicalLabel)}</strong></td><td>${kindBadge(node.kind)}</td><td class="numeric">${node.features.letterCount}</td><td class="numeric">${node.features.syllableCount}</td><td>${(node.tags ?? []).map((tag) => `<span class="badge">${escapeHtml(tag)}</span>`).join(" ")}</td></tr>`).join("")}</tbody></table></div></div>
    </div>
    <div class="panel-footer" style="display:flex;justify-content:flex-end;gap:9px"><button class="btn" type="button" data-action="export-review">Export private review worksheet</button><button class="btn" data-action="discard">Discard preview</button><button class="btn btn-primary" data-action="commit" ${fatal || unreviewedExample ? "disabled" : ""}>${icon("check")}Commit final plan</button></div>
  </article>`;
}

function reviewOptionMarkup(permitted, selected) {
  const selectedValue = permitted.includes(selected) ? selected : "PENDING";
  return permitted.map(value => {
    const label = value === "ACCEPT" ? "ACCEPT (worksheet only)"
      : value === "REVISE" ? "REVISE meaning later"
        : value === "RETYPE" ? "RETYPE relation later" : value;
    return `<option value="${value}" ${value === selectedValue ? "selected" : ""}>${label}</option>`;
  }).join("");
}

function renderProposalReviewMarkup(analysis, reviewChoices) {
  const nodes = analysis.draft.candidateNodes, edges = analysis.draft.candidateEdges;
  const canReviewProposals = nodes.length <= 100 && edges.length <= 100;
  if (!canReviewProposals) {
    return `<div class="callout warning"><strong>Interactive review is bounded</strong><p>For large examples, export the complete private Markdown worksheet and review it locally. No canonical data has been changed.</p></div>`;
  }
  const selected = [...(reviewChoices.nodes ?? []), ...(reviewChoices.relationships ?? [])]
    .filter(value => value && value !== "PENDING").length;
  const labelById = new Map(nodes.map(node => [node.tempId, node.canonicalLabel]));
  return `<details class="stack-sm" data-proposal-review>
    <summary>Review individual proposals — <span data-review-progress role="status" aria-live="polite">${selected} of ${nodes.length + edges.length} preferences recorded</span></summary>
    <p>Optional per-row choices are kept only in this session. Export to a private worksheet to retain them. Every unspecified choice remains PENDING; even ACCEPT does not verify provenance, unlock Commit or change the canonical graph.</p>
    <h3>Proposed meanings (${nodes.length})</h3>
    <div class="table-wrap" style="max-height:360px"><table class="data-table"><thead><tr><th>Sense and proposed meaning</th><th>Review preference</th></tr></thead><tbody>${nodes.map((node, index) =>
      `<tr><td><strong>${escapeHtml(node.canonicalLabel)}</strong><div class="muted">${escapeHtml(node.description ?? "")}</div><code>${escapeHtml(node.tempId)}</code></td><td><select class="select" aria-label="Review proposed meaning ${index + 1}: ${escapeHtml(node.canonicalLabel)}" data-review-node-index="${index}">${reviewOptionMarkup(IMPORT_REVIEW_NODE_DECISIONS, reviewChoices.nodes?.[index])}</select></td></tr>`
    ).join("")}</tbody></table></div>
    <h3>Proposed relationships (${edges.length})</h3>
    <div class="table-wrap" style="max-height:360px"><table class="data-table"><thead><tr><th>Typed assertion</th><th>Review preference</th></tr></thead><tbody>${edges.map((edge, index) =>
      `<tr><td><strong>${escapeHtml(labelById.get(edge.sourceRef) ?? edge.sourceRef)} → ${escapeHtml(labelById.get(edge.targetRef) ?? edge.targetRef)}</strong><div class="muted">${escapeHtml(edge.relationType)}</div></td><td><select class="select" aria-label="Review proposed relation ${index + 1}: ${escapeHtml(edge.relationType)}" data-review-edge-index="${index}">${reviewOptionMarkup(IMPORT_REVIEW_RELATIONSHIP_DECISIONS, reviewChoices.relationships?.[index])}</select></td></tr>`
    ).join("")}</tbody></table></div>
    <p class="muted">After export, record corrected meanings, retargeted relation types, sources, context and rationale privately. The worksheet is not a graph-import file; a separate, explicitly curated input is required.</p>
  </details>`;
}
function analysisProgressMarkup(progress) {
  if (progress.status === "cancelled") {
    return `<article class="panel"><div class="panel-body"><div class="callout warning"><strong>Analysis cancelled</strong><p>No canonical data was written. Edit the input or start the bounded analysis again.</p></div></div></article>`;
  }
  if (progress.status === "failed") {
    return `<article class="panel"><div class="panel-body"><div class="callout danger"><strong>Analysis failed</strong><p>${escapeHtml(progress.message ?? "Unknown analysis error")}</p></div></div></article>`;
  }
  const total = Number(progress.total ?? 0);
  const processed = Number(progress.processed ?? 0);
  const percent = Math.max(0, Math.min(100, Number(progress.percent ?? (total ? processed / total * 100 : 0))));
  const stage = progress.status === "cancelling"
    ? "Cancelling after the current bounded chunk"
    : progress.stage === "indexing"
      ? "Building deterministic candidate index"
      : "Comparing bounded candidate blocks";
  return `<article class="panel" data-analysis-progress aria-live="polite">
    <div class="panel-header"><div><h2>Import analysis in progress</h2><p data-progress-stage>${escapeHtml(stage)}. The browser yields between chunks so this operation can be cancelled safely.</p></div><span class="badge blue" data-progress-percent>${Math.round(percent)}%</span></div>
    <div class="panel-body stack-sm">
      <progress value="${percent}" max="100" style="width:100%" aria-label="Import analysis progress"></progress>
      <div class="preview-stats"><div class="preview-stat"><strong data-progress-processed>${processed.toLocaleString()}</strong><span>Processed</span></div><div class="preview-stat"><strong data-progress-total>${total.toLocaleString()}</strong><span>Total</span></div><div class="preview-stat"><strong data-progress-comparisons>${Number(progress.comparisons ?? 0).toLocaleString()}</strong><span>Comparisons</span></div><div class="preview-stat"><strong data-progress-capped>${Number(progress.cappedCandidates ?? 0).toLocaleString()}</strong><span>Capped</span></div></div>
    </div>
  </article>`;
}

function updateAnalysisProgress(container, progress) {
  const panel = container.querySelector("[data-analysis-progress]");
  if (!panel) return;
  const percent = Math.max(0, Math.min(100, Number(progress.percent ?? 0)));
  const stage = progress.status === "cancelling"
    ? "Cancelling after the current bounded chunk"
    : progress.stage === "indexing"
      ? "Building deterministic candidate index"
      : "Comparing bounded candidate blocks";
  const stageElement = panel.querySelector("[data-progress-stage]");
  if (stageElement) stageElement.textContent = `${stage}. The browser yields between chunks so this operation can be cancelled safely.`;
  const progressElement = panel.querySelector("progress");
  if (progressElement) progressElement.value = percent;
  const percentElement = panel.querySelector("[data-progress-percent]");
  if (percentElement) percentElement.textContent = `${Math.round(percent)}%`;
  const processed = panel.querySelector("[data-progress-processed]");
  if (processed) processed.textContent = Number(progress.processed ?? 0).toLocaleString();
  const total = panel.querySelector("[data-progress-total]");
  if (total) total.textContent = Number(progress.total ?? 0).toLocaleString();
  const comparisons = panel.querySelector("[data-progress-comparisons]");
  if (comparisons) comparisons.textContent = Number(progress.comparisons ?? 0).toLocaleString();
  const capped = panel.querySelector("[data-progress-capped]");
  if (capped) capped.textContent = Number(progress.cappedCandidates ?? 0).toLocaleString();
}

async function createLlmPrompt(app) {
  const form = await openFormDialog({
    title: "Generate a provider-neutral LLM request",
    description: "Copy the result into any hosted or local LLM, then paste its JSON response back into Import Studio.",
    submitLabel: "Generate request",
    body: `<div class="stack"><div class="field"><label>Categories or target domains</label><input class="input" name="categories" placeholder="finance, accounting, distributed systems" /></div><div class="form-grid"><div class="field"><label>Target node count</label><input class="input" type="number" name="targetNodeCount" min="10" max="5000" value="250" /></div><div class="field"><label>Expansion mode</label><select class="select" name="expansion"><option value="strict">Strict</option><option value="moderate" selected>Moderate</option><option value="aggressive">Aggressive</option></select></div></div><div class="field"><label>Additional constraints</label><textarea class="textarea" name="requirements" placeholder="Prioritize rare but relevant terminology, include prefixes and suffixes, preserve ambiguity…"></textarea></div><div class="field"><label>Requested structure</label><select class="select" name="schema"><option value="graph">Vocabulary graph</option><option value="scaffold">Empty or partially populated scaffold</option></select></div></div>`
  });
  if (!form) return;
  const prompt = generateLlmImportPrompt({
    categories: form.get("categories").split(",").map((value) => value.trim()).filter(Boolean),
    requirements: form.get("requirements").trim(),
    schema: form.get("schema"),
    targetNodeCount: Number(form.get("targetNodeCount")),
    expansion: form.get("expansion")
  });
  const result = await openFormDialog({
    title: "LLM import request",
    description: "The request is provider-neutral and asks for only machine-readable JSON.",
    submitLabel: "Copy request",
    body: `<div class="field"><textarea class="textarea code" name="prompt" readonly style="min-height:360px">${escapeHtml(prompt)}</textarea></div>`
  });
  if (result) {
    await copyText(prompt);
    app.notify("Request copied", "Paste it into any LLM, then bring the returned JSON back here.", "success");
  }
}

function tier(number, title, description) {
  return `<div class="quick-row"><span class="quick-row-icon"><strong>${number}</strong></span><span class="quick-row-main"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(description)}</span></span></div>`;
}

function previewStat(value, label) {
  return `<div class="preview-stat"><strong>${Number(value).toLocaleString()}</strong><span>${escapeHtml(label)}</span></div>`;
}
