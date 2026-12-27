import { compileInfusion } from "../domain/infusion.js";
import { button, downloadFilename, emptyState, escapeHtml, formatPercent, pageHeader, scoreBar } from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { copyText, downloadJson, downloadText } from "../data/export.js";
import { exportContextPack, validateContextPack, isPersonalScaffold } from "../domain/personalization.js";
import { surfaceContext, previewPractice, cancelSurfaceContext } from "./learnerContext.js";

export function renderInfusionComposer(container, app) {
  cancelSurfaceContext(container);
  container.oninput = () => cancelSurfaceContext(container);
  container.onchange = () => cancelSurfaceContext(container);
  const { nodes, edges, scaffolds, collections, profiles } = app.snapshot;
  const selectedSeedIds = new Set(app.state.composerSeedNodeIds ?? []);
  const selectedScaffoldIds = new Set(app.state.composerScaffoldIds ?? []);
  const selectedCollectionIds = new Set(app.state.composerCollectionIds ?? []);
  const selectedSeeds = nodes.filter((node) => selectedSeedIds.has(node.id));
  const result = app.state.composerResult;
  const profile = profiles.find((entry) => entry.id === app.state.composerProfileId) ?? profiles[0];
  const seedSearch = app.state.composerSeedSearch ?? "";
  const searchResults = seedSearch.trim() ? nodes.filter((node) => [node.canonicalLabel, node.description, ...(node.tags ?? [])].join(" ").toLocaleLowerCase().includes(seedSearch.toLocaleLowerCase()) && !selectedSeedIds.has(node.id)).slice(0, 10) : [];

  container.innerHTML = `${pageHeader(
    "Infusion Composer",
    "Compile a deterministic, token-bounded context payload from a target prompt, graph neighborhoods, explicit collections, and rule-driven scaffolds.",
    `${button({ label: "Compile infusion", iconName: "sparkles", action: "compile", style: "primary" })}`
  )}
  <section class="grid-2">
    <div class="stack">
      <article class="panel">
        <div class="panel-header"><div><h2>Selection request</h2><p>The compiler scores relevance, graph distance, specificity, technicality, rarity, confidence, ambiguity, redundancy, and token cost.</p></div></div>
        <div class="panel-body stack">
          <div class="field"><label>Target prompt or topic</label><textarea class="textarea" id="composer-prompt" placeholder="What should the vocabulary activate?">${escapeHtml(app.state.composerPrompt ?? "")}</textarea><span class="field-help">This text is used for relevance scoring; it is not sent anywhere.</span></div>
          <label class="checkbox-row"><input id="composer-personalize" type="checkbox" ${app.state.composerPersonalize ? "checked" : ""}/><span>Personalize explanatory context for the active learner</span></label><p class="field-help">Off by default. Local familiarity changes explanatory rendering; candidate ranking weights remain the selected profile's weights.</p>
          <label class="field">Inspect context pack<input type="file" id="composer-context-pack" accept=".json,application/json"/></label>
          <div class="field"><label>Seed domains or concepts</label><div class="seed-chips">${selectedSeeds.map((node) => `<span class="seed-chip">${escapeHtml(node.canonicalLabel)}<button data-remove-seed="${escapeHtml(node.id)}" aria-label="Remove ${escapeHtml(node.canonicalLabel)}">${icon("x")}</button></span>`).join("") || '<span class="muted">No explicit seeds. Prompt relevance and selected structures will drive retrieval.</span>'}</div><div class="search-field mt-2">${icon("search")}<input class="input" id="seed-search" type="search" value="${escapeHtml(seedSearch)}" placeholder="Find domains, concepts, terms, roots, or affixes" /></div>${seedSearch.trim() ? `<div class="seed-picker-results">${searchResults.map((node) => `<button class="seed-option" data-add-seed="${escapeHtml(node.id)}"><span><strong>${escapeHtml(node.canonicalLabel)}</strong><span class="muted"> · ${escapeHtml(node.kind)}</span></span>${icon("plus")}</button>`).join("") || '<div class="empty-state" style="min-height:90px">No available matches.</div>'}</div>` : ""}</div>
          <div class="form-grid"><div class="field"><label>Infusion profile</label><select class="select" id="composer-profile">${profiles.map((entry) => `<option value="${escapeHtml(entry.id)}" ${entry.id === profile?.id ? "selected" : ""}>${escapeHtml(entry.name)}</option>`).join("")}</select><span class="field-help">${escapeHtml(profile?.description ?? "")}</span></div><div class="field"><label>Output format</label><select class="select" id="composer-format"><option value="comma" ${app.state.composerOutputFormat === "comma" || !app.state.composerOutputFormat ? "selected" : ""}>Comma-delimited</option><option value="newline" ${app.state.composerOutputFormat === "newline" ? "selected" : ""}>Markdown list</option><option value="prompt-block" ${app.state.composerOutputFormat === "prompt-block" ? "selected" : ""}>Prompt block</option><option value="relationship-aware" ${app.state.composerOutputFormat === "relationship-aware" ? "selected" : ""}>Relationship-aware compact</option></select></div></div>
          <div class="form-grid-3"><div class="field"><label>Semantic radius</label><div class="range-row"><input id="composer-radius" type="range" min="0" max="4" value="${app.state.composerRadius ?? 2}" /><span class="range-value">${app.state.composerRadius ?? 2}</span></div></div><div class="field"><label>Maximum terms</label><input class="input" id="composer-max-terms" type="number" min="1" max="500" value="${app.state.composerMaximumTerms ?? 80}" /></div><div class="field"><label>Maximum tokens</label><input class="input" id="composer-max-tokens" type="number" min="8" max="8000" value="${app.state.composerMaximumTokens ?? 320}" /></div></div>
          <div class="grid-even">
            <div class="field"><label>Scaffolds</label><div class="stack-sm">${scaffolds.map((scaffold) => `<label class="checkbox-row"><input type="checkbox" data-scaffold-checkbox="${escapeHtml(scaffold.id)}" ${selectedScaffoldIds.has(scaffold.id) && (!isPersonalScaffold(scaffold) || app.state.composerPersonalize) ? "checked" : ""} ${isPersonalScaffold(scaffold) && !app.state.composerPersonalize ? "disabled" : ""}/><span><strong>${escapeHtml(scaffold.name)}</strong><span class="field-help">${escapeHtml(scaffold.description)}${isPersonalScaffold(scaffold) ? " · Requires learner personalization" : ""}</span></span></label>`).join("") || '<span class="muted">No scaffolds.</span>'}</div></div>
            <div class="field"><label>Collections</label><div class="stack-sm">${collections.map((collection) => `<label class="checkbox-row"><input type="checkbox" data-collection-checkbox="${escapeHtml(collection.id)}" ${selectedCollectionIds.has(collection.id) ? "checked" : ""} /><span><strong>${escapeHtml(collection.name)}</strong><span class="field-help">${collection.memberNodeIds?.length ?? 0} explicit members</span></span></label>`).join("") || '<span class="muted">No collections.</span>'}</div></div>
          </div>
        </div>
        <div class="panel-footer" style="display:flex;justify-content:flex-end"><button class="btn btn-primary" data-action="compile">${icon("sparkles")}Compile infusion</button></div>
      </article>
      ${result ? outputPanel(result) : `<article class="panel"><div class="panel-body">${emptyState("sparkles", "No compiled output yet", "Choose a profile and graph anchors, then compile a scored, de-duplicated vocabulary payload.", button({ label: "Compile now", iconName: "sparkles", action: "compile", style: "primary" }))}</div></article>`}
    </div>
    <aside class="stack">
      <article class="panel sticky-panel">
        <div class="panel-header"><div><h2>Profile weights</h2><p>${escapeHtml(profile?.name ?? "No profile")}</p></div></div>
        <div class="panel-body stack-sm">${profile ? Object.entries(profile.weights).map(([name, value]) => `<div><div style="display:flex;justify-content:space-between;gap:8px"><span class="field-label">${escapeHtml(name.replace(/([A-Z])/g, " $1").replace(/^./, (letter) => letter.toUpperCase()))}</span><span class="numeric">${Number(value).toFixed(2)}</span></div>${scoreBar(Math.min(1, Number(value) / 2))}</div>`).join("") : ""}</div>
      </article>
      <div class="callout warning"><strong>Complexity is not competence</strong><p>Long and uncommon terms are optional signals, not the objective. The compiler deliberately penalizes ambiguity and near-duplicate noise.</p></div>
      ${profile?.instruction ? `<div class="callout"><strong>Profile guardrail</strong><p>${escapeHtml(profile.instruction)}</p></div>` : ""}
    </aside>
  </section>`;

  bindComposerInputs(container, app);
  container.onclick = async (event) => {
    const addId = event.target.closest("[data-add-seed]")?.dataset.addSeed;
    if (addId) {
      app.state.composerSeedNodeIds = [...new Set([...(app.state.composerSeedNodeIds ?? []), addId])];
      app.state.composerSeedSearch = "";
      renderInfusionComposer(container, app);
      return;
    }
    const removeId = event.target.closest("[data-remove-seed]")?.dataset.removeSeed;
    if (removeId) {
      app.state.composerSeedNodeIds = (app.state.composerSeedNodeIds ?? []).filter((id) => id !== removeId);
      renderInfusionComposer(container, app);
      return;
    }
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "compile") await compileCurrent(app, container);
    if (action === "practice-infusion" && result) await previewPractice(app, result.selected.map(n => n.nodeId), "selected infusion terms");
    if (action === "export-context-redacted" && result) downloadJson(downloadFilename("context-pack-redacted"), exportContextPack(result));
    if (action === "export-context-full" && result) downloadJson(downloadFilename("context-pack-local"), exportContextPack(result, { redacted: false }));
    if (action === "copy-output" && result) {
      await copyText(result.output);
      app.notify("Infusion copied", `${result.selected.length} terms · approximately ${result.estimatedTokens} tokens`, "success");
    }
    if (action === "download-text" && result) downloadText(downloadFilename("context-infusion", "txt"), `${result.output}\n`);
    if (action === "download-manifest" && result) downloadJson(downloadFilename("context-infusion-manifest"), result.manifest);
    if (action === "save-infusion" && result) {
      await app.repository.saveInfusion({ output: result.output, manifest: result.manifest, selected: result.selected });
      await app.reload(false);
      app.notify("Infusion saved", "The output and scoring manifest are now in local history.", "success");
    }
  };
}

function bindComposerInputs(container, app) {
  container.querySelector("#composer-personalize")?.addEventListener("change", event => { app.state.composerPersonalize = event.target.checked; app.state.composerResult = null; renderInfusionComposer(container, app); container.querySelector("#composer-personalize")?.focus(); });
  container.querySelector("#composer-context-pack")?.addEventListener("change", async event => {
    try { const file = event.target.files[0]; if (!file || file.size > 1000000) throw new Error("Choose a context pack smaller than 1 MB."); const pack = validateContextPack(JSON.parse(await file.text())); app.notify("Context pack validated", pack.redacted ? "Redacted explanation pack; private inputs are absent." : "Supported reproducible manifest; canonical storage is unchanged.", "success"); }
    catch (error) { app.notify("Context pack rejected", error.message, "error"); }
  });
  container.querySelector("#composer-prompt")?.addEventListener("input", (event) => { app.state.composerPrompt = event.target.value; app.state.composerResult = null; });
  container.querySelector("#seed-search")?.addEventListener("input", (event) => { app.state.composerSeedSearch = event.target.value; renderInfusionComposer(container, app); container.querySelector("#seed-search")?.focus(); const field = container.querySelector("#seed-search"); field?.setSelectionRange(field.value.length, field.value.length); });
  container.querySelector("#composer-profile")?.addEventListener("change", (event) => { app.state.composerProfileId = event.target.value; app.state.composerResult = null; renderInfusionComposer(container, app); });
  container.querySelector("#composer-format")?.addEventListener("change", (event) => { app.state.composerOutputFormat = event.target.value; app.state.composerResult = null; });
  container.querySelector("#composer-radius")?.addEventListener("input", (event) => { app.state.composerRadius = Number(event.target.value); app.state.composerResult = null; event.target.nextElementSibling.textContent = event.target.value; });
  container.querySelector("#composer-max-terms")?.addEventListener("input", (event) => { app.state.composerMaximumTerms = Number(event.target.value); app.state.composerResult = null; });
  container.querySelector("#composer-max-tokens")?.addEventListener("input", (event) => { app.state.composerMaximumTokens = Number(event.target.value); app.state.composerResult = null; });
  container.querySelectorAll("[data-scaffold-checkbox]").forEach((element) => element.addEventListener("change", () => {
    const selected = new Set(app.state.composerScaffoldIds ?? []);
    element.checked ? selected.add(element.dataset.scaffoldCheckbox) : selected.delete(element.dataset.scaffoldCheckbox);
    app.state.composerScaffoldIds = [...selected];
    app.state.composerResult = null;
  }));
  container.querySelectorAll("[data-collection-checkbox]").forEach((element) => element.addEventListener("change", () => {
    const selected = new Set(app.state.composerCollectionIds ?? []);
    element.checked ? selected.add(element.dataset.collectionCheckbox) : selected.delete(element.dataset.collectionCheckbox);
    app.state.composerCollectionIds = [...selected];
    app.state.composerResult = null;
  }));
}

async function compileCurrent(app, container) {
  const collectionSeeds = app.snapshot.collections.filter((collection) => (app.state.composerCollectionIds ?? []).includes(collection.id)).flatMap((collection) => collection.memberNodeIds ?? []);
  const profile = app.snapshot.profiles.find((entry) => entry.id === app.state.composerProfileId) ?? app.snapshot.profiles[0];
  const learnerContext = app.state.composerPersonalize ? await surfaceContext(container, app, app.snapshot.nodes.map(n => n.id)) : null;
  if (app.state.composerPersonalize && !learnerContext) return;
  app.state.composerResult = compileInfusion({
    nodes: app.snapshot.nodes,
    edges: app.snapshot.edges,
    scaffolds: app.snapshot.scaffolds,
    profile,
    learnerContext,
    request: {
      personalization: { enabled: app.state.composerPersonalize === true },
      prompt: app.state.composerPrompt ?? "",
      seedNodeIds: [...new Set([...(app.state.composerSeedNodeIds ?? []), ...collectionSeeds])],
      scaffoldIds: (app.state.composerScaffoldIds ?? []).filter(id => app.state.composerPersonalize || !isPersonalScaffold(app.snapshot.scaffolds.find(s => s.id === id))),
      radius: app.state.composerRadius ?? 2,
      maximumTerms: app.state.composerMaximumTerms ?? 80,
      maximumTokens: app.state.composerMaximumTokens ?? 320,
      outputFormat: app.state.composerOutputFormat ?? "comma",
      minimumConfidence: 0.45
    }
  });
  renderInfusionComposer(container, app);
}

function outputPanel(result) {
  return `<article class="panel">
    <div class="panel-header"><div><h2>Compiled infusion</h2><p>${result.selected.length} selected from ${result.candidateCount} eligible candidates · approximately ${result.estimatedTokens} output tokens.</p></div><span class="badge green">Deterministic</span></div>
    <div class="panel-body stack">
      <textarea class="textarea code composer-output" readonly>${escapeHtml(result.output)}</textarea>
      <button class="btn" data-action="practice-infusion">Practice selected infusion terms</button>
      ${result.manifest.personalization ? `<div class="callout"><strong>Local personalization</strong><p>${escapeHtml(result.manifest.personalization.policyId)} ${escapeHtml(result.manifest.personalization.policyVersion)} · ${escapeHtml(result.manifest.personalization.scoringVersion)} · ${escapeHtml(result.manifest.personalization.fallback ?? "Explanations use the exact saved familiarity snapshot.")}</p></div><details><summary>Inspect complete manifest and explanation changes</summary><pre class="code context-manifest">${escapeHtml(JSON.stringify(result.manifest, null, 2))}</pre></details><div class="page-actions"><button class="btn" data-action="export-context-redacted">Export redacted context pack</button><button class="btn" data-action="export-context-full">Export with private reproducibility inputs</button></div>` : ""}
      <div class="page-actions"><button class="btn btn-primary" data-action="copy-output">${icon("copy")}Copy output</button><button class="btn" data-action="save-infusion">${icon("save")}Save</button><button class="btn" data-action="download-text">${icon("download")}Text</button><button class="btn" data-action="download-manifest">${icon("download")}Manifest</button></div>
      <div><span class="field-label">Selection rationale</span><div class="term-score-list mt-2">${result.selected.map((item) => `<div class="term-score-row"><div><strong>${escapeHtml(item.label)}</strong><span>${escapeHtml(item.selectionReason)} · relevance ${formatPercent(item.components.queryRelevance)} · proximity ${formatPercent(item.components.graphProximity)} · technicality ${formatPercent(item.components.technicality)}</span></div><div class="term-score-value">${item.score.toFixed(3)}</div></div>`).join("")}</div></div>
    </div>
  </article>`;
}
