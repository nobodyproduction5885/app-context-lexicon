import { evaluateScaffold, simpleFiltersToRule, describeRule, scaffoldCacheIdentity } from "../domain/scaffold.js";
import { deriveLexicalFeatures } from "../domain/normalize.js";
import { button, emptyState, escapeHtml, formatPercent, kindBadge, pageHeader } from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { openFormDialog, confirmDialog } from "../ui/dialog.js";
import { isPersonalScaffold } from "../domain/personalization.js";
import { contextRevision } from "../domain/personalization.js";
import { sha256 } from "../domain/dictionaryValidation.js";
import { PRACTICE_SCORING_VERSION } from "../domain/practiceScoring.js";
import { surfaceContext, previewPractice } from "./learnerContext.js";
const learnerContexts = new WeakMap();

export async function renderScaffolds(container, app) {
  const { nodes, edges, scaffolds, collections } = app.snapshot;
  const learnerContext = scaffolds.some(isPersonalScaffold) ? await surfaceContext(container, app, nodes.map(n => n.id)) : null;
  if (scaffolds.some(isPersonalScaffold) && !learnerContext) return;
  learnerContexts.set(container, learnerContext);
  const scaffoldEntries = scaffolds.map((scaffold) => ({ scaffold, matches: evaluateScaffold(scaffold, nodes, edges, learnerContext) }));
  const selectedScaffold = scaffolds.find((entry) => entry.id === app.state.selectedScaffoldId) ?? null;
  const selectedCollection = collections.find((entry) => entry.id === app.state.selectedCollectionId) ?? null;
  const mode = app.state.structureMode ?? "scaffold";
  const nodeLookup = new Map(nodes.map((node) => [node.id, node]));

  container.innerHTML = `${pageHeader(
    "Scaffolds & collections",
    "Collections preserve explicit membership. Scaffolds preserve selection logic and remain first-class objects even when nothing currently matches.",
    `${button({ label: "New collection", iconName: "folder", action: "new-collection" })}${button({ label: "New learner scaffold", action: "new-learner-scaffold" })}${button({ label: "New scaffold", iconName: "scaffold", action: "new-scaffold", style: "primary" })}`
  )}
  <section class="sidebar-layout scaffold-workspace">
    <aside class="stack">
      <article class="panel">
        <div class="panel-header"><div><h2>Scaffolds</h2><p>Rule-defined, live semantic structures.</p></div><span class="badge">${scaffolds.length}</span></div>
        <div class="panel-body stack-sm">${scaffoldEntries.map(({ scaffold, matches }) => `<button class="scaffold-card ${mode === "scaffold" && scaffold.id === selectedScaffold?.id ? "selected" : ""}" data-select-scaffold="${escapeHtml(scaffold.id)}"><span class="scaffold-card-head"><strong>${escapeHtml(scaffold.name)}</strong><span class="badge ${matches.length ? "blue" : "amber"}">${matches.length}</span></span><p>${escapeHtml(scaffold.description || "No description")}</p></button>`).join("") || emptyState("scaffold", "No scaffolds", "Create an empty scaffold now and hydrate it with future imports.")}</div>
      </article>
      <article class="panel">
        <div class="panel-header"><div><h2>Collections</h2><p>Stable, manually curated membership.</p></div><span class="badge">${collections.length}</span></div>
        <div class="panel-body stack-sm">${collections.map((collection) => `<button class="scaffold-card ${mode === "collection" && collection.id === selectedCollection?.id ? "selected" : ""}" data-select-collection="${escapeHtml(collection.id)}"><span class="scaffold-card-head"><strong>${escapeHtml(collection.name)}</strong><span class="badge green">${collection.memberNodeIds?.length ?? 0}</span></span><p>${escapeHtml(collection.description || "No description")}</p></button>`).join("") || emptyState("folder", "No collections", "Save an explicit set from the graph or create one here.")}</div>
      </article>
    </aside>
    <div>${mode === "collection" ? collectionEditor(selectedCollection, nodes, nodeLookup) : scaffoldEditor(selectedScaffold, scaffoldEntries, nodeLookup)}</div>
  </section>`;

  if (mode === "scaffold" && selectedScaffold) bindScaffoldForm(container, app, selectedScaffold);
  if (mode === "collection" && selectedCollection) bindCollectionSearch(container, app, selectedCollection, nodes);

  container.onclick = async (event) => {
    const scaffoldId = event.target.closest("[data-select-scaffold]")?.dataset.selectScaffold;
    if (scaffoldId) {
      app.state.structureMode = "scaffold";
      app.state.selectedScaffoldId = scaffoldId;
      renderScaffolds(container, app);
      return;
    }
    const collectionId = event.target.closest("[data-select-collection]")?.dataset.selectCollection;
    if (collectionId) {
      app.state.structureMode = "collection";
      app.state.selectedCollectionId = collectionId;
      renderScaffolds(container, app);
      return;
    }
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "new-learner-scaffold") {
      const context = await surfaceContext(container, app, []);
      if (!context?.learnerProfileId) { app.notify("Learner unavailable", "Capture an entry in Dictionary first to create your local learner profile.", "error"); return; }
      const scaffold = await app.repository.saveScaffold({ name: "Unknown or Seen concepts", description: "Local learner selection; graph packs omit this scaffold.", rule: { op: "all", rules: [{ op: "compare", field: "learning.currentLevel", comparator: "lte", value: 1 }] }, learnerContext: { schemaVersion: "context-lexicon.learner-scaffold/1.0", learnerProfileId: context.learnerProfileId, scoringVersion: PRACTICE_SCORING_VERSION } });
      app.state.structureMode = "scaffold"; app.state.selectedScaffoldId = scaffold.id; await app.reload(false); await renderScaffolds(container, app);
    }
    if (action === "practice-scaffold" && selectedScaffold) await previewPractice(app, scaffoldEntries.find(e => e.scaffold.id === selectedScaffold.id).matches.map(n => n.id), "scaffold result");
    if (action === "practice-collection" && selectedCollection) await previewPractice(app, selectedCollection.memberNodeIds ?? [], "collection");
    if (action === "new-scaffold") await createScaffold(app, container);
    if (action === "new-collection") await createCollection(app, container);
    if (action === "save-scaffold" && selectedScaffold) await saveScaffoldForm(app, container, selectedScaffold);
    if (action === "delete-scaffold" && selectedScaffold) {
      const confirmed = await confirmDialog({ title: `Delete “${selectedScaffold.name}”?`, description: "The scaffold rule and pinned membership overrides will be removed. Vocabulary nodes are unaffected.", confirmLabel: "Delete scaffold", danger: true });
      if (confirmed) {
        await app.repository.deleteScaffold(selectedScaffold.id);
        app.state.selectedScaffoldId = null;
        await app.reload(false);
        renderScaffolds(container, app);
        app.notify("Scaffold deleted", selectedScaffold.name);
      }
    }
    const addNodeId = event.target.closest("[data-add-member]")?.dataset.addMember;
    if (addNodeId && selectedCollection) {
      await app.repository.saveCollection({ ...selectedCollection, memberNodeIds: [...new Set([...(selectedCollection.memberNodeIds ?? []), addNodeId])] });
      await app.reload(false);
      renderScaffolds(container, app);
    }
    const removeNodeId = event.target.closest("[data-remove-member]")?.dataset.removeMember;
    if (removeNodeId && selectedCollection) {
      await app.repository.saveCollection({ ...selectedCollection, memberNodeIds: (selectedCollection.memberNodeIds ?? []).filter((id) => id !== removeNodeId) });
      await app.reload(false);
      renderScaffolds(container, app);
    }
    if (action === "rename-collection" && selectedCollection) await renameCollection(app, container, selectedCollection);
  };
}

function scaffoldEditor(scaffold, entries, nodeLookup) {
  if (!scaffold) return `<article class="panel">${emptyState("scaffold", "Select or create a scaffold", "Scaffolds can describe future groups by letter count, syllable count, morphology, rarity, technicality, tags, type, or graph proximity.")}</article>`;
  const matches = entries.find((entry) => entry.scaffold.id === scaffold.id)?.matches ?? [];
  const filters = extractFilters(scaffold.rule);
  return `<article class="panel">
    <div class="panel-header"><div><h2>${escapeHtml(scaffold.name)}</h2><p>${escapeHtml(scaffold.description || "No description")}</p></div><span class="badge ${matches.length ? "blue" : "amber"}">${matches.length} matches</span></div>
    <div class="panel-body stack">
      <div class="callout ${matches.length ? "" : "warning"}"><strong>${matches.length ? "Populated scaffold" : "Valid empty scaffold"}</strong><p>${matches.length ? "Membership is evaluated from the current graph and updates as new terms arrive." : "Zero occupancy is not a failure. This rule remains available for future imported data."}</p></div>
      <form id="scaffold-form" class="stack">
        <div class="form-grid"><div class="field"><label>Name</label><input class="input" name="name" required value="${escapeHtml(scaffold.name)}" /></div><div class="field"><label>Evaluation mode</label><select class="select" name="mode"><option value="live" ${scaffold.mode === "live" ? "selected" : ""}>Live</option><option value="cached" ${scaffold.mode === "cached" ? "selected" : ""}>Cached</option><option value="snapshot" ${scaffold.mode === "snapshot" ? "selected" : ""}>Snapshot</option><option value="hybrid" ${scaffold.mode === "hybrid" ? "selected" : ""}>Hybrid</option></select></div></div>
        <div class="field"><label>Description</label><textarea class="textarea" name="description">${escapeHtml(scaffold.description ?? "")}</textarea></div>
        ${isPersonalScaffold(scaffold) ? `<div class="callout"><strong>Local learner scaffold</strong><p>Membership uses your local learner evidence. Missing personal state yields no matches. ${scaffold.savedSnapshot ? `Saved membership was evaluated at ${escapeHtml(scaffold.savedSnapshot.evaluatedAt)}.` : "Live membership updates with evidence and freshness."} Graph packs omit this scaffold; personal backups retain it.</p>${scaffold.canonicalResolution ? "<p>This curated record retains immutable identity history. Create a new learner scaffold to change its rule.</p>" : ""}</div><label class="field">Learner condition<select class="select" name="learnerPreset"><option value="">Current custom rule</option>${LEARNER_PRESETS.map(p => `<option value="${p.id}">${escapeHtml(p.label)}</option>`).join("")}</select></label><details><summary>Advanced rule and graph conditions</summary><label class="field">Learner rule (JSON)<textarea class="textarea code" name="learnerRule">${escapeHtml(JSON.stringify(scaffold.rule, null, 2))}</textarea><span class="field-help">Combine a learner condition with existing tag or graph-neighborhood rules. Supported learner fields: glossary.hasDefinition, glossary.personalTags, learning.selfLevel, learning.evidenceStatus, learning.testedMastery, learning.currentReadiness, learning.currentLevel, learning.freshness, learning.lastPracticedAt, learning.nextPracticeAt. Rules are validated before saving.</span></label></details>` : ""}
        <div class="${isPersonalScaffold(scaffold) ? "hidden" : "stack"}">
        <div class="form-grid-3">
          ${numberField("minimumLetters", "Minimum letters", filters.minimumLetters, 0, 100, 1)}
          ${numberField("minimumSyllables", "Minimum syllables", filters.minimumSyllables, 0, 30, 1)}
          ${numberField("minimumTechnicality", "Minimum technicality", filters.minimumTechnicality, 0, 1, .05)}
          ${numberField("minimumRarity", "Minimum rarity", filters.minimumRarity, 0, 1, .05)}
          ${numberField("minimumSpecificity", "Minimum specificity", filters.minimumSpecificity, 0, 1, .05)}
          <div class="field"><label>Object kind</label><select class="select" name="kind"><option value="">Any kind</option>${["lexeme","phrase","acronym","prefix","suffix","root","concept","domain","method","process","standard","technology"].map((kind) => `<option value="${kind}" ${filters.kind === kind ? "selected" : ""}>${kind}</option>`).join("")}</select></div>
        </div>
        <div class="form-grid-3"><div class="field"><label>Label contains</label><input class="input" name="labelContains" value="${escapeHtml(filters.labelContains ?? "")}" placeholder="e.g. neuro" /></div><div class="field"><label>Detected prefix</label><input class="input" name="prefix" value="${escapeHtml(filters.prefix ?? "")}" placeholder="e.g. neuro-" /></div><div class="field"><label>Detected suffix</label><input class="input" name="suffix" value="${escapeHtml(filters.suffix ?? "")}" placeholder="e.g. -pathy" /></div></div>
        <div class="form-grid"><div class="field"><label>Required tag</label><input class="input" name="tag" value="${escapeHtml(filters.tag ?? "")}" placeholder="medicine" /></div><div class="field"><label>Related node label</label><input class="input" name="relatedLabel" list="scaffold-node-options" value="${escapeHtml(filters.relatedLabel ?? "")}" placeholder="Cardiology" /><datalist id="scaffold-node-options">${[...nodeLookup.values()].map((node) => `<option value="${escapeHtml(node.canonicalLabel)}"></option>`).join("")}</datalist></div></div>
        <div class="field"><label>Graph depth</label><div class="range-row"><input type="range" name="maximumDepth" min="1" max="4" value="${filters.maximumDepth ?? 2}" /><span class="range-value" id="scaffold-depth-value">${filters.maximumDepth ?? 2}</span></div></div>
        </div>
      </form>
      <div><span class="field-label">Current rule</span><div class="rule-summary mt-2">${escapeHtml(describeRule(scaffold.rule, nodeLookup))}</div></div>
      <button class="btn" data-action="practice-scaffold">Practice scaffold result</button>
      <div><span class="field-label">Current matches</span><div class="table-wrap mt-2" style="max-height:320px"><table class="data-table"><thead><tr><th>Object</th><th>Type</th><th>Letters</th><th>Syllables</th><th>Technicality</th></tr></thead><tbody id="scaffold-match-body">${matchRows(matches)}</tbody></table></div></div>
    </div>
    <div class="panel-footer" style="display:flex;justify-content:space-between;gap:9px"><button class="btn btn-danger" data-action="delete-scaffold">${icon("trash")}Delete</button><button class="btn btn-primary" data-action="save-scaffold">${icon("save")}Save scaffold</button></div>
  </article>`;
}

function collectionEditor(collection, nodes, nodeLookup) {
  if (!collection) return `<article class="panel">${emptyState("folder", "Select or create a collection", "Collections capture an explicit group even when the objects share no single rule.")}</article>`;
  const members = (collection.memberNodeIds ?? []).map((id) => nodeLookup.get(id)).filter(Boolean);
  return `<article class="panel">
    <div class="panel-header"><div><h2>${escapeHtml(collection.name)}</h2><p>${escapeHtml(collection.description || "No description")}</p></div><button class="btn btn-sm" data-action="rename-collection">${icon("settings")}Edit details</button></div>
    <div class="panel-body stack">
      <div class="callout"><strong>Explicit membership</strong><p>Unlike a scaffold, this list changes only when a member is deliberately added or removed.</p></div>
      <button class="btn" data-action="practice-collection">Practice this collection</button>
      <div class="field"><label>Add a member</label><div class="search-field">${icon("search")}<input class="input" id="collection-search" type="search" placeholder="Search the vocabulary library" /></div><div id="collection-results" class="seed-picker-results hidden"></div></div>
      <div><span class="field-label">Members (${members.length})</span><div class="table-wrap mt-2" style="max-height:520px"><table class="data-table"><thead><tr><th>Object</th><th>Type</th><th></th></tr></thead><tbody>${members.map((node) => `<tr><td class="term-cell"><strong>${escapeHtml(node.canonicalLabel)}</strong><span>${escapeHtml(node.description || "")}</span></td><td>${kindBadge(node.kind)}</td><td class="text-right"><button class="btn btn-sm btn-danger" data-remove-member="${escapeHtml(node.id)}">Remove</button></td></tr>`).join("")}</tbody></table>${members.length ? "" : emptyState("folder", "Empty collection", "Add any lexical or semantic objects. A collection can remain empty until you are ready.")}</div></div>
    </div>
  </article>`;
}

function bindScaffoldForm(container, app, scaffold) {
  const form = container.querySelector("#scaffold-form");
  const depth = form?.elements.maximumDepth;
  depth?.addEventListener("input", () => {
    container.querySelector("#scaffold-depth-value").textContent = depth.value;
    previewScaffoldForm(container, app, scaffold);
  });
  form?.elements.learnerPreset?.addEventListener("change", event => {
    const preset = LEARNER_PRESETS.find(p => p.id === event.target.value);
    if (preset) form.elements.learnerRule.value = JSON.stringify(preset.rule, null, 2);
    previewScaffoldForm(container, app, scaffold);
  });
  form?.addEventListener("input", () => previewScaffoldForm(container, app, scaffold));
}

function previewScaffoldForm(container, app, scaffold) {
  const form = container.querySelector("#scaffold-form");
  if (!form) return;
  const filters = formToFilters(new FormData(form));
  let rule;
  try { rule = isPersonalScaffold(scaffold) ? JSON.parse(form.elements.learnerRule.value) : simpleFiltersToRule(filters, app.snapshot.nodes); }
  catch { return; }
  const matches = evaluateScaffold({ ...scaffold, mode: "live", rule }, app.snapshot.nodes, app.snapshot.edges, learnerContexts.get(container));
  const body = container.querySelector("#scaffold-match-body");
  if (body) body.innerHTML = matchRows(matches);
  const badge = container.querySelector(".panel-header .badge");
  if (badge) {
    badge.textContent = `${matches.length} matches`;
    badge.className = `badge ${matches.length ? "blue" : "amber"}`;
  }
}

async function saveScaffoldForm(app, container, scaffold) {
  const form = container.querySelector("#scaffold-form");
  if (!form?.reportValidity()) return;
  if (scaffold.canonicalResolution && isPersonalScaffold(scaffold)) { app.notify("Curated learner scaffold", "Create a new learner scaffold to edit the rule; this record retains its original identity history.", "error"); return; }
  const data = new FormData(form);
  const rule = isPersonalScaffold(scaffold) ? JSON.parse(data.get("learnerRule")) : simpleFiltersToRule(formToFilters(data), app.snapshot.nodes);
  const context = learnerContexts.get(container);
  const saved = { ...scaffold, rule, mode: data.get("mode") };
  if (isPersonalScaffold(saved) && saved.mode === "snapshot") {
    if (!context?.learnerProfileId) throw new Error("A current learner projection is required to save a snapshot.");
    saved.savedSnapshot = { schemaVersion: "context-lexicon.learner-scaffold-snapshot/1.0", learnerDependent: true,
      learnerProfileId: context.learnerProfileId, scoringVersion: context.scoringVersion, evaluatedAt: context.evaluatedAt,
      inputsRevision: await sha256(contextRevision(context)), cacheIdentity: await sha256(scaffoldCacheIdentity({ rule: saved.rule, learnerContext: saved.learnerContext, mode: saved.mode }, app.snapshot.nodes, app.snapshot.edges, context)),
      memberNodeIds: evaluateScaffold({ ...saved, mode: "live" }, app.snapshot.nodes, app.snapshot.edges, context).map(n => n.id) };
  } else delete saved.savedSnapshot;
  await app.repository.saveScaffold({
    ...saved,
    name: data.get("name").trim(),
    description: data.get("description").trim(),
    mode: data.get("mode"),
    rule
  });
  await app.reload(false);
  renderScaffolds(container, app);
  app.notify("Scaffold saved", data.get("name"), "success");
}

function bindCollectionSearch(container, app, collection, nodes) {
  const input = container.querySelector("#collection-search");
  const results = container.querySelector("#collection-results");
  input?.addEventListener("input", () => {
    const query = input.value.trim().toLocaleLowerCase();
    if (!query) {
      results.classList.add("hidden");
      results.innerHTML = "";
      return;
    }
    const existing = new Set(collection.memberNodeIds ?? []);
    const matches = nodes.filter((node) => !existing.has(node.id) && [node.canonicalLabel, node.description, ...(node.tags ?? [])].join(" ").toLocaleLowerCase().includes(query)).slice(0, 12);
    results.innerHTML = matches.map((node) => `<button class="seed-option" data-add-member="${escapeHtml(node.id)}"><span><strong>${escapeHtml(node.canonicalLabel)}</strong><span class="muted"> · ${escapeHtml(node.kind)}</span></span>${icon("plus")}</button>`).join("") || '<div class="empty-state" style="min-height:90px">No available matches.</div>';
    results.classList.remove("hidden");
  });
}

async function createScaffold(app, container) {
  const form = await openFormDialog({
    title: "Create an empty scaffold",
    description: "Start with structure only. Add rules now or leave the scaffold unrestricted until later.",
    submitLabel: "Create scaffold",
    body: `<div class="stack"><div class="field"><label>Name</label><input class="input" name="name" required placeholder="Rare 7+ syllable pharmacology terms" /></div><div class="field"><label>Description</label><textarea class="textarea" name="description" placeholder="What future vocabulary should occupy this structure?"></textarea></div></div>`
  });
  if (!form) return;
  const scaffold = await app.repository.saveScaffold({ name: form.get("name").trim(), description: form.get("description").trim(), mode: "live", rule: { op: "all", rules: [] }, pinnedIncludes: [], pinnedExcludes: [] });
  app.state.structureMode = "scaffold";
  app.state.selectedScaffoldId = scaffold.id;
  await app.reload(false);
  renderScaffolds(container, app);
  app.notify("Scaffold created", "It may remain unoccupied until future imports match its rules.", "success");
}

async function createCollection(app, container) {
  const form = await openFormDialog({
    title: "Create a collection",
    description: "Collections are explicit groups rather than saved queries.",
    submitLabel: "Create collection",
    body: `<div class="stack"><div class="field"><label>Name</label><input class="input" name="name" required placeholder="Preferred cardiology anchors" /></div><div class="field"><label>Description</label><textarea class="textarea" name="description"></textarea></div></div>`
  });
  if (!form) return;
  const collection = await app.repository.saveCollection({ name: form.get("name").trim(), description: form.get("description").trim(), memberNodeIds: [] });
  app.state.structureMode = "collection";
  app.state.selectedCollectionId = collection.id;
  await app.reload(false);
  renderScaffolds(container, app);
  app.notify("Collection created", collection.name, "success");
}

async function renameCollection(app, container, collection) {
  const form = await openFormDialog({
    title: "Edit collection details",
    submitLabel: "Save collection",
    body: `<div class="stack"><div class="field"><label>Name</label><input class="input" name="name" required value="${escapeHtml(collection.name)}" /></div><div class="field"><label>Description</label><textarea class="textarea" name="description">${escapeHtml(collection.description ?? "")}</textarea></div></div>`
  });
  if (!form) return;
  await app.repository.saveCollection({ ...collection, name: form.get("name").trim(), description: form.get("description").trim() });
  await app.reload(false);
  renderScaffolds(container, app);
}

function formToFilters(data) {
  return {
    minimumLetters: data.get("minimumLetters"),
    minimumSyllables: data.get("minimumSyllables"),
    minimumTechnicality: data.get("minimumTechnicality"),
    minimumRarity: data.get("minimumRarity"),
    minimumSpecificity: data.get("minimumSpecificity"),
    kind: data.get("kind"),
    labelContains: data.get("labelContains").trim(),
    prefix: data.get("prefix").trim(),
    suffix: data.get("suffix").trim(),
    tag: data.get("tag").trim(),
    relatedLabel: data.get("relatedLabel").trim(),
    maximumDepth: Number(data.get("maximumDepth") || 2)
  };
}

function extractFilters(rule) {
  const filters = {};
  const visit = (entry) => {
    if (!entry) return;
    if (["all", "any"].includes(entry.op)) return (entry.rules ?? []).forEach(visit);
    if (entry.op === "tag") filters.tag = entry.value;
    if (entry.op === "relatedTo") filters.maximumDepth = entry.maxDepth;
    if (entry.op !== "compare") return;
    const map = {
      "features.letterCount": "minimumLetters",
      "features.syllableCount": "minimumSyllables",
      "features.technicality": "minimumTechnicality",
      "features.rarity": "minimumRarity",
      "features.specificity": "minimumSpecificity",
      "canonicalLabel": "labelContains",
      "kind": "kind"
    };
    if (entry.field === "features.prefixes") filters.prefix = entry.value;
    else if (entry.field === "features.suffixes") filters.suffix = entry.value;
    else if (map[entry.field]) filters[map[entry.field]] = entry.value;
  };
  visit(rule);
  return filters;
}

function numberField(name, label, value, min, max, step) {
  return `<div class="field"><label>${escapeHtml(label)}</label><input class="input" type="number" name="${name}" min="${min}" max="${max}" step="${step}" value="${value ?? ""}" placeholder="No minimum" /></div>`;
}
const LEARNER_PRESETS = [
  ["unknown", "Unknown or Seen", "learning.currentLevel", "lte", 1],
  ["untested", "Untested evidence", "learning.evidenceStatus", "eq", "untested"],
  ["stale", "Stale evidence", "learning.freshness", "eq", "stale"],
  ["due", "Due or stale evidence", "learning.freshness", "in", ["due", "stale"]],
  ["undefined", "Missing an accepted definition", "glossary.hasDefinition", "eq", false],
  ["apply", "Apply level or higher", "learning.currentLevel", "gte", 4]
].map(([id, label, field, comparator, value]) => ({ id, label, rule: { op: "compare", field, comparator, value } }));

function matchRows(matches) {
  return matches.length ? matches.slice(0, 150).map((node) => `<tr><td><strong>${escapeHtml(node.canonicalLabel)}</strong></td><td>${kindBadge(node.kind)}</td><td class="numeric">${node.features?.letterCount ?? 0}</td><td class="numeric">${node.features?.syllableCount ?? 0}</td><td class="numeric">${formatPercent(node.features?.technicality ?? 0)}</td></tr>`).join("") : '<tr><td colspan="5"><div class="empty-state" style="min-height:150px"><strong>No current matches</strong><p>The scaffold remains valid and can be hydrated by future imports.</p></div></td></tr>';
}
