import { mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { runBrowserHarness, evaluate, waitExpression } from "./dictionary-browser-harness.mjs";

const q = JSON.stringify;
const must = (condition, message) => { if (!condition) throw new Error(message); };
const ready = 'document.documentElement.dataset.appReady==="true" && Boolean(document.querySelector("[data-intent-ready=true]"))';

async function key(client, value, control = false) {
  const numbers = { Tab: 9, Enter: 13, Escape: 27, Backspace: 8, ArrowDown: 40, ArrowUp: 38, Home: 36, End: 35, " ": 32 };
  const code = /^[a-z]$/i.test(value) ? "Key" + value.toUpperCase() :
    (value === " " ? "Space" : value);
  for (const type of ["keyDown", "keyUp"]) {
    await client.send("Input.dispatchKeyEvent", {
      type, key: value, code, windowsVirtualKeyCode: numbers[value] ??
        (value.length === 1 ? value.toUpperCase().charCodeAt(0) : undefined),
      modifiers: control ? 2 : 0,
      ...(type === "keyDown" && !control && (value === "Enter" || value.length === 1)
        ? { text: value === "Enter" ? "\r" : value } : {})
    });
  }
}

async function tabTo(client, selector) {
  for (let i = 0; i < 350; i++) {
    if (await evaluate(client, "document.activeElement?.matches(" + q(selector) + ")")) return;
    await key(client, "Tab");
  }
  throw new Error("Keyboard focus could not reach " + selector);
}
async function press(client, selector) {
  await tabTo(client, selector);
  await key(client, "Enter");
}
async function typePhrase(client, text) {
  await tabTo(client, "#intent-query");
  await key(client, "a", true);
  await key(client, "Backspace");
  for (const char of text) await key(client, char);
  must(await evaluate(client, "document.querySelector('#intent-query').value") === text,
    "Keyboard phrase input was not preserved");
}

async function databaseDigest() {
  const db = contextLexicon.repository.database, records = {};
  for (const store of ["nodes", "edges", "generatedInfusions", "xpLedger", "progressPolicies"]) {
    records[store] = await db.getAll(store);
  }
  return JSON.stringify(records);
}

async function installFixture() {
  const app = contextLexicon;
  const nodeTemplate = app.snapshot.nodes.find(node => node.kind === "lexeme");
  const edgeTemplate = app.snapshot.edges[0];
  if (!nodeTemplate || !edgeTemplate) throw new Error("Missing canonical demo fixture templates.");
  const nodes = [
    ["sense:a", "simple", "lexeme", "Minimally complex."],
    ["sense:b", "simple", "concept", "A second meaning of simple."],
    ["term:clear", "clear", "lexeme", "Easy to understand."],
    ["term:precise", "precise", "lexeme", "Exact or tightly bounded."],
    ["term:accessible", "accessible", "lexeme", "Easy to approach."],
    ["term:verbose", "verbose", "lexeme", "Excessively wordy."],
    ["term:conflicted", "conflicted", "concept", "Conflicting relationship evidence."],
    ["term:hostile", '<img src=x onerror="window.intentInjected=true">', "lexeme", "Hostile but inert canonical label."],
    ["domain:intent", "Precision", "domain", "Precise expression as a topic."],
    ["term:specialist", "methodical", "lexeme", "Specialist style of approach."]
  ].map(([id, canonicalLabel, kind, description]) => ({
    ...nodeTemplate, id, canonicalLabel, normalizedLabel: canonicalLabel.toLocaleLowerCase("en-US"),
    kind, description, status: "accepted", language: "en", sourceIds: ["source:fixture"]
  }));
  const edgeRows = [
    ["syn", "sense:a", "term:clear", "SYNONYM_OF"],
    ["specific", "sense:a", "term:precise", "BROADER_THAN"],
    ["near", "sense:a", "term:accessible", "RELATED_TO"],
    ["opp", "sense:a", "term:verbose", "ANTONYM_OF"],
    ["conflict1", "sense:a", "term:conflicted", "SYNONYM_OF"],
    ["conflict2", "sense:a", "term:conflicted", "CONTRASTS_WITH"],
    ["hostile", "sense:a", "term:hostile", "RELATED_TO"],
    ["special", "term:specialist", "domain:intent", "IN_DOMAIN"]
  ].map(([id, sourceNodeId, targetNodeId, relationType]) => ({
    ...edgeTemplate, id: "intent-edge:" + id, sourceNodeId, targetNodeId,
    relationType, confidence: 0.91, status: "accepted", sourceIds: ["source:fixture"]
  }));
  app.snapshot = { ...app.snapshot,
    nodes: [...app.snapshot.nodes, ...nodes],
    edges: [...app.snapshot.edges, ...edgeRows] };
  app.renderRoute();
  return { addedNodes: nodes.length, addedEdges: edgeRows.length };
}

async function shot(client, folder, name) {
  const result = await client.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  await writeFile(join(folder, name + ".png"), Buffer.from(result.data, "base64"));
}

await runBrowserHarness("intent-workflow", async ({ client, origin, report, reportDirectory }) => {
  await client.send("Page.navigate", { url: origin + "/#/intent" });
  await waitExpression(client, ready, "Intent Composer production route", 45000);
  must(await evaluate(client,
    "document.querySelector('h1')?.textContent==='Intent Composer' && Boolean(document.querySelector('[data-route=intent]'))"),
    "Intent Composer route or navigation entry missing");
  const original = await evaluate(client, "(" + databaseDigest.toString() + ")()");
  const known = await evaluate(client, 'import("/src/domain/intentSuggestions.js").then(m => ' +
    'm.surveyIntentGraph({nodes:contextLexicon.snapshot.nodes,edges:contextLexicon.snapshot.edges}))');
  must(known.acceptedNodes >= 50 && known.anchorsWithEvidence > 0 &&
    known.synonymEdges === 0 && known.anchorsWithSynonyms === 0,
    "Baseline demonstration graph coverage must be truthful and without fabricated synonyms");
  must(await evaluate(client, 'document.querySelector(".intent-coverage")?.innerText.includes("No direct synonyms recorded")'),
    "Missing clear explanation of original graph synonym coverage");
  const anchorId = await evaluate(client, 'document.querySelector("[data-intent-anchor]")?.dataset.intentAnchor');
  must(Boolean(anchorId), "Real accepted graph needs a discoverable starting concept");
  await press(client, '[data-intent-anchor]');
  await waitExpression(client,
    'contextLexicon.state.intentComposer.result?.source?.nodeId===' + q(anchorId) +
    ' && contextLexicon.state.intentComposer.result.status==="ready"',
    "explicit read-only existing anchor exploration");
  must(original === await evaluate(client, "(" + databaseDigest.toString() + ")()"),
    "Exploring existing graph suggestions wrote to IndexedDB");
  report.checks.realSeedCoverage = {
    acceptedNodes:known.acceptedNodes, anchorsWithEvidence:known.anchorsWithEvidence,
    synonymEdges:known.synonymEdges, chosenCanonicalId:anchorId, readOnly:true
  };
  const seeded = await evaluate(client, "(" + installFixture.toString() + ")()");
  await waitExpression(client, ready, "synthetic in-memory graph projection", 30000);
  must(seeded.addedNodes === 10 && seeded.addedEdges === 8, "Synthetic graph fixture cardinality changed");

  await evaluate(client,
    'globalThis.intentInjected=false; document.body.insertAdjacentHTML("beforeend", ' +
    q('<textarea id="intent-external-draft">Original draft must stay unchanged.</textarea>') + '); true');
  // Multi-characteristic planning stays ephemeral and grounded in the
  // same accepted graph; unknown phrases and ambiguous senses stay explicit.
  await evaluate(client,
    '(() => {const input=document.querySelector("#intent-characteristics");' +
    'input.value="simple, Precision, encompassing";' +
    'input.dispatchEvent(new Event("input",{bubbles:true}));return true;})()');
  await press(client, '#intent-characteristics-form button[type="submit"]');
  await waitExpression(client,
    'contextLexicon.state.intentComposer.characteristicsPlan?.items?.length===3',
    "explicit three-characteristic evidence plan");
  const plan = await evaluate(client,
    'contextLexicon.state.intentComposer.characteristicsPlan.items.map(item => ' +
    '({phrase:item.phrase,status:item.status,sourceId:item.canonicalNodeId,available:item.availableCount}))');
  must(JSON.stringify(plan.map(item => item.status)) ===
    JSON.stringify(["ambiguous", "ready", "no-match"]),
    "The list must keep ambiguity, real evidence and no-match distinct: " + JSON.stringify(plan));
  must(plan[0].sourceId === null && plan[1].sourceId === "domain:intent" &&
    plan[2].available === 0,
    "An ambiguous meaning was silently selected or a missing word was fabricated.");
  must(await evaluate(client,
    'document.querySelectorAll("[data-intent-characteristic]").length===3'),
    "Missing three independent keyboard-operable inspection actions");
  must(original === await evaluate(client, "(" + databaseDigest.toString() + ")()"),
    "Previewing multiple characteristics modified IndexedDB");
  await press(client, '[data-intent-characteristic="0"]');
  await waitExpression(client,
    'contextLexicon.state.intentComposer.result?.status==="ambiguous" && ' +
    'contextLexicon.state.intentComposer.sourceNodeId===null',
    "Multi-characteristic selection may not infer a canonical sense.");
  await press(client, '[data-intent-characteristic="1"]');
  await waitExpression(client,
    'contextLexicon.state.intentComposer.result?.status==="ready" && ' +
    'contextLexicon.state.intentComposer.result.source.nodeId==="domain:intent"',
    "Inspect must reuse direct-evidence semantics without new graph state.");
  must(await evaluate(client,
    'document.querySelector("#intent-external-draft").value==="Original draft must stay unchanged."'),
    "Characteristic exploration changed an external document.");
  report.checks.characteristics = {
    statuses: plan.map(item => item.status), senseChoiceExplicit: true,
    localOnly: true, noInferredSynonyms: true, externalDraftPreserved: true
  };

  // Canonical labels supplied through a comma-list must stay inert even if
  // a user enters literal HTML matching an accepted graph node.
  const hostileCharacteristic = '<img src=x onerror="window.intentInjected=true">';
  await evaluate(client,
    '(() => {const input=document.querySelector("#intent-characteristics");' +
    'input.value=' + q(hostileCharacteristic) + ';' +
    'input.dispatchEvent(new Event("input",{bubbles:true}));return true;})()');
  await press(client, '#intent-characteristics-form button[type="submit"]');
  await waitExpression(client,
    'contextLexicon.state.intentComposer.characteristicsPlan?.items?.length===1',
    "hostile-looking phrase remains an inert input");
  must(await evaluate(client,
    '!document.querySelector(".intent-characteristics-panel img") && !window.intentInjected'),
    "Multi-characteristic markup executed user-supplied HTML");
  must(original === await evaluate(client, "(" + databaseDigest.toString() + ")()"),
    "Hostile-looking characteristics preview modified IndexedDB");
  report.checks.characteristics.hostileMarkupInert = true;

  // Replacing the repository snapshot (without writing storage) must
  // invalidate every cached characteristic preview and its inspection links.
  await evaluate(client,
    '(() => {contextLexicon.snapshot={...contextLexicon.snapshot};' +
    'contextLexicon.renderRoute();return true;})()');
  await waitExpression(client, ready, "Intent Composer route after snapshot refresh");
  must(await evaluate(client,
    'contextLexicon.state.intentComposer.characteristicsPlan===null && ' +
    'document.querySelectorAll("[data-intent-characteristic]").length===0'),
    "Stale characteristic inspection links survived a canonical snapshot replacement.");
  must(original === await evaluate(client, "(" + databaseDigest.toString() + ")()"),
    "Read-only snapshot refresh changed IndexedDB.");
  report.checks.characteristics.staleSnapshotInvalidated = true;

  await typePhrase(client, "simple");
  await press(client, '#intent-form button[type="submit"]');
  await waitExpression(client,
    'Boolean(document.querySelector("#intent-sense")) && contextLexicon.state.intentComposer.result.status==="ambiguous"',
    "ambiguous same-label sense choice");
  must(await evaluate(client,
    'document.querySelectorAll("#intent-sense option").length === 3'),
    "Ambiguity must expose distinct exact canonical IDs");
  await tabTo(client, "#intent-sense");
  await key(client, "ArrowDown");
  // Chromium select controls may commit on ArrowDown or on subsequent blur.
  // Tab commits either behavior without changing the selected canonical ID.
  await key(client, "Tab");
  await waitExpression(client,
    'contextLexicon.state.intentComposer.result?.status==="ready" && contextLexicon.state.intentComposer.result.source.nodeId==="sense:a"',
    "exact source sense selection");
  const expected = await evaluate(client, "contextLexicon.state.intentComposer.result");
  must(expected.suggestions.some(row => row.nodeId === "term:clear" && row.group === "synonym"),
    "Curated direct synonym missing");
  must(expected.suggestions.some(row => row.nodeId === "term:accessible" && row.group === "related"),
    "Related intention was not distinguished from a synonym");
  must(expected.suggestions.some(row => row.nodeId === "term:verbose" && row.group === "avoid"),
    "Negative guidance was not separately grouped");
  must(expected.warnings.includes("CONFLICTING_SYNONYM_AND_CONTRAST"),
    "Contradictory claims not surfaced");
  must(await evaluate(client, "Boolean(document.querySelector('.intent-conflict'))"),
    "Conflicting relationship was not disclosed");
  must(await evaluate(client,
    '!document.querySelector(".intent-workspace img") && !window.intentInjected'),
    "Hostile canonical label executed instead of rendering as inert text");

  // Keyboard-only selection and deliberate cross-query characteristic composition.
  const clearIndex = expected.suggestions.findIndex(row => row.nodeId === "term:clear");
  const accessibleIndex = expected.suggestions.findIndex(row => row.nodeId === "term:accessible");
  await tabTo(client, '[data-intent-index="' + clearIndex + '"]');
  await key(client, " ");
  await waitExpression(client, 'contextLexicon.state.intentComposer.selected.length === 1',
    "selected synonym");
  await tabTo(client, '[data-intent-index="' + accessibleIndex + '"]');
  await key(client, " ");
  await waitExpression(client, 'contextLexicon.state.intentComposer.selected.length === 2',
    "selected related characteristic");
  must(await evaluate(client,
    'document.querySelector("#intent-copy-ready").value==="clear, accessible"'),
    "Selection did not preserve explicit order");

  // Selection reorder operates only on the local list and restores a keyboard target.
  await press(client, '[data-intent-move="up:1"]');
  await waitExpression(client,
    'document.querySelector("#intent-copy-ready").value==="accessible, clear"',
    "keyboard review ordering");

  // Mock only the browser's writeText API, not application source or the
  // suggestion provider. Copy must be an explicit button action.
  await evaluate(client, 'Object.defineProperty(navigator, "clipboard", {configurable:true,value:{writeText:async text=>{globalThis.intentCopied=text}}}); true');
  await press(client, '[data-action="intent-copy"]');
  await waitExpression(client,
    'globalThis.intentCopied==="accessible, clear"',
    "explicit copy of selected reviewed terms");
  must(await evaluate(client,
    'document.querySelector("#intent-external-draft").value==="Original draft must stay unchanged."'),
    "Copy operation unexpectedly edited external document");

  // Search an independent phrase; previous reviewed selection must stay.
  await typePhrase(client, "Precision");
  await press(client, '#intent-form button[type="submit"]');
  await waitExpression(client,
    'contextLexicon.state.intentComposer.result?.source?.nodeId==="domain:intent" && contextLexicon.state.intentComposer.result.status==="ready"',
    "domain-specific direct graph query");
  const specialistIndex = await evaluate(client,
    'contextLexicon.state.intentComposer.result.suggestions.findIndex(row=>row.nodeId==="term:specialist")');
  must(specialistIndex >= 0, "Specialist relationship not present");
  await tabTo(client, '[data-intent-index="' + specialistIndex + '"]');
  await key(client, " ");
  await waitExpression(client,
    'contextLexicon.state.intentComposer.selected.length===3',
    "cross-phrase composition");
  must(await evaluate(client,
    'document.querySelector("#intent-copy-ready").value==="accessible, clear, methodical"'),
    "Selection was discarded when querying another phrase");

  // Explicit selection export must match the versioned local contract.
  const downloadDir = join(reportDirectory, "intent-downloads");
  await mkdir(downloadDir, { recursive: true });
  await client.send("Browser.setDownloadBehavior", {
    behavior: "allow", downloadPath: downloadDir, eventsEnabled: true
  });
  const earlier = new Set(await readdir(downloadDir));
  await press(client, '[data-action="intent-export"]');
  let downloaded;
  for (let i = 0; i < 100; i++) {
    downloaded = (await readdir(downloadDir)).find(file =>
      !earlier.has(file) && file.endsWith(".json") && file.includes("context-lexicon-intent-selection"));
    if (downloaded) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  must(downloaded, "Explicit export did not produce a local JSON selection");
  const json = JSON.parse(await readFile(join(downloadDir, downloaded), "utf8"));
  const expectedJson = await evaluate(client,
    'import("/src/domain/intentSuggestions.js").then(m=>m.composeIntentSelection(contextLexicon.state.intentComposer.selected))');
  must(JSON.stringify(json) === JSON.stringify(expectedJson) &&
    json.schemaVersion === "context-lexicon.intent-selection/1.0" && json.items.length === 3,
    "Downloaded manifest differs from explicit reviewed selection");

  // Dismissal must not edit the original draft or clear reviewed choices.
  await press(client, '[data-action="intent-dismiss"]');
  must(await evaluate(client,
    '!contextLexicon.state.intentComposer.result && ' +
    'contextLexicon.state.intentComposer.selected.length===3 && ' +
    'document.querySelector("#intent-external-draft").value==="Original draft must stay unchanged."'),
    "Dismissal mutated the original text or selected characteristics");
  await shot(client, reportDirectory, "intent-selected");

  // Empty results are truthful, with no provider/network fallback.
  await typePhrase(client, "the-unknown-word-that-cannot-match");
  await press(client, '#intent-form button[type="submit"]');
  await waitExpression(client,
    'contextLexicon.state.intentComposer.result?.status==="no-match"',
    "unknown phrase returns no match without fabricated synonyms");
  must(await evaluate(client,
    'document.querySelector("#intent-results").textContent.includes("No synonym or similar meaning was invented")'),
    "No-match did not explain its evidence limitation");
  const after = await evaluate(client, "(" + databaseDigest.toString() + ")()");
  must(original === after, "Intent suggestions mutated canonical, infusions or learner data");
  report.checks.readOnly = { sourceUnchanged:true, unchangedDraft:true, noModelCall:true,
    ambiguousSenseByCanonicalId:true, groupedEvidence:true, conflictBlocked:true,
    hostileMarkupInert:true, manualSelection:true, multipleQueries:true,
    reviewedOrder:true, explicitClipboardWrite:true, selectionManifestVersion:json.schemaVersion };

  // An optional proposed vocabulary example is staged in Import Studio only.
  // Review is explicit; even Analyze may not commit or alter the original graph.
  await press(client, '[data-route="import"]');
  await waitExpression(client,
    'contextLexicon.route==="import" && Boolean(document.querySelector("#import-raw"))',
    "Import Studio navigation without staged example");
  await press(client, '[data-sample="intent"]');
  await waitExpression(client,
    'contextLexicon.state.importFormat==="json" && ' +
    'contextLexicon.state.importRaw.includes("context-lexicon.graph-import/1.0")',
    "optional expression example loaded as untrusted staged text");
  const proposed = await evaluate(client,
    '(() => { const v=JSON.parse(contextLexicon.state.importRaw); ' +
    'return {nodes:v.nodes.length,edges:v.edges.length,title:v.source.title}; })()');
  must(proposed.nodes === 30 && proposed.edges === 36 &&
    proposed.title.includes("review before commit"),
    "Optional expression example graph lost its explicit review boundary");
  await press(client, '[data-action="analyze"]');
  await waitExpression(client,
    'Boolean(contextLexicon.state.importAnalysis) && ' +
    'contextLexicon.state.importAnalysisProgress === null',
    "explicit expression example import analysis", 45000);
  must(await evaluate(client,
    'contextLexicon.state.importAnalysis.summary.candidateNodes===30'),
    "Expression example import did not retain all proposed nodes");
  must(original === await evaluate(client, "(" + databaseDigest.toString() + ")()"),
    "Loading or analyzing the example mutated source data without explicit commit");
  const previewSafeguard = await evaluate(client,
    '(() => ({ commitDisabled:document.querySelector("[data-action=commit]")?.disabled === true,' +
    'exportAvailable:Boolean(document.querySelector("[data-action=export-review]")),' +
    'warningVisible:Array.from(document.querySelectorAll(".callout.warning")).some(e =>' +
    'e.textContent.includes("Unreviewed expression example")) }))()');
  must(previewSafeguard.commitDisabled && previewSafeguard.exportAvailable && previewSafeguard.warningVisible,
    "Unreviewed source must expose private review export and block direct commit");
  const privateWorksheet = await evaluate(client,
    'import("/src/domain/importReviewWorksheet.js").then(m => {' +
    'const a=contextLexicon.state.importAnalysis, w=m.createImportReviewWorksheet(a);' +
    'return {nodes:w.counts.proposedNodes,edges:w.counts.proposedRelationships,' +
    'pending:w.counts.pendingOwnerDecisions,source:w.source.kind,graphModified:w.canonicalGraphModified};})');
  must(privateWorksheet.nodes === 30 && privateWorksheet.edges === 36 &&
    privateWorksheet.pending === 66 && privateWorksheet.source === "example" &&
    privateWorksheet.graphModified === false,
    "The real staged example must remain an inert 66-decision owner worksheet");

  // Capture the explicit file export in memory and suppress the synthetic
  // browser's download side effect; do not write data into an owner profile.
  await evaluate(client,
    '(() => {globalThis.__reviewExportBlobs=[];' +
    'globalThis.__reviewOldBlobUrl=URL.createObjectURL;' +
    'URL.createObjectURL=blob=>{' +
    'globalThis.__reviewExportBlobs.push(blob);' +
    'return globalThis.__reviewOldBlobUrl.call(URL,blob);};' +
    'globalThis.__reviewDownloadGuard=e=>{' +
    'const a=e.target.closest("a[download]");' +
    'if(a){e.preventDefault();globalThis.__reviewDownloadName=a.download;}};' +
    'document.addEventListener("click",globalThis.__reviewDownloadGuard,true);return true;})()');
  await press(client, '[data-action="export-review"]');
  const exported = await evaluate(client,
    '(async()=>{const b=globalThis.__reviewExportBlobs?.[0];if(!b)return null;' +
    'const t=await b.text();return {name:globalThis.__reviewDownloadName,' +
    'proposalOnly:t.includes("PROPOSALS ONLY"),' +
    'nodes:t.includes("Proposed meanings (30)"),' +
    'edges:t.includes("Proposed relationships (36)"),' +
    'pending:(t.match(/Owner decision \\(/g)||[]).length,' +
    'rawBodyAbsent:!t.includes("\\"schemaVersion\\": \\"context-lexicon.graph-import/1.0\\"")};})()');
  const reviewSelectionUi = await evaluate(client,
    '(() => {const panel=document.querySelector("[data-proposal-review]");if(!panel)return false;panel.open=true;' +
    'const meaning=panel.querySelector("[data-review-node-index=\\"0\\"]"),' +
    'relation=panel.querySelector("[data-review-edge-index=\\"0\\"]");if(!meaning||!relation)return false;' +
    'meaning.value="HOLD";meaning.dispatchEvent(new Event("change",{bubbles:true}));' +
    'relation.value="RETYPE";relation.dispatchEvent(new Event("change",{bubbles:true}));' +
    'return panel.querySelector("[data-review-progress]")?.textContent.includes("2 of 66");})()');
  must(reviewSelectionUi, "Example review selection controls were not interactive or bounded");
  await press(client, '[data-action="export-review"]');
  const chosen = await evaluate(client,
    '(async()=>{const list=globalThis.__reviewExportBlobs;if(list?.length!==2)return null;' +
    'const text=await list[1].text();return {hold:text.includes("REVISE / HOLD): **HOLD**"),' +
    'retype:text.includes("RETYPE / HOLD): **RETYPE**"),' +
    'pending:text.includes("Review selections still pending: 64"),' +
    'noGraphImport:!text.includes("\\"schemaVersion\\": \\"context-lexicon.graph-import/1.0\\"")};})()');
  must(chosen?.hold && chosen.retype && chosen.pending && chosen.noGraphImport,
    "Private review export lost explicit choices or became graph import: " + JSON.stringify(chosen));
  must(original === await evaluate(client, "(" + databaseDigest.toString() + ")()"),
    "Choosing review preferences or exporting changed canonical or learner state");
  await evaluate(client,
    '(() => {URL.createObjectURL=globalThis.__reviewOldBlobUrl;' +
    'document.removeEventListener("click",globalThis.__reviewDownloadGuard,true);' +
    'delete globalThis.__reviewExportBlobs;delete globalThis.__reviewDownloadGuard;' +
    'delete globalThis.__reviewOldBlobUrl;return true;})()');
  must(exported?.name?.startsWith("context-lexicon-import-review-") &&
    exported.name.endsWith(".md") && exported.proposalOnly && exported.nodes &&
    exported.edges && exported.pending === 66 && exported.rawBodyAbsent,
    "Explicit review download was not complete, private or proposal-only: " + JSON.stringify(exported));
  must(original === await evaluate(client, "(" + databaseDigest.toString() + ")()"),
    "Exporting an owner review worksheet changed canonical or learner state");
  report.checks.expressionExample = {
    proposedNodes:proposed.nodes, proposedEdges:proposed.edges,
    samplePreviewNonMutating:true, reviewWorksheetExported:true,
    ownerReviewChoicesExported:true, pendingAfterTwoSelections:64,
    directCommitBlocked:true, ownerSemanticReview:"NOT_TESTED"
  };
  // The optional example must not overwrite a different, unsaved input.
  await evaluate(client, '(() => { const box=document.querySelector("#import-raw"); ' +
    'box.value="Preserve my unfinished vocabulary draft";' +
    'box.dispatchEvent(new Event("input",{bubbles:true})); return true; })()');
  must(await evaluate(client,
    'contextLexicon.state.importReviewChoices?.nodes?.length===0 && contextLexicon.state.importReviewChoices?.relationships?.length===0'),
    "Editing the staged input did not clear private session review choices");
  await press(client, '[data-sample="intent"]');
  must(await evaluate(client,
    'contextLexicon.state.importRaw==="Preserve my unfinished vocabulary draft"'),
    "Optional example replaced a different unsaved Import Studio draft");
  must(original === await evaluate(client, "(" + databaseDigest.toString() + ")()"),
    "Discarded uncommitted example unexpectedly changed IndexedDB");
  report.checks.expressionExample.unsavedDraftPreserved = true;
  await press(client, '[data-route="intent"]');
  await waitExpression(client, ready, "return to Intent Composer from optional import review");

  // Responsive layouts and keyboard focus work at narrow and 200%-equivalent
  // widths; this is not a native 200% zoom or assistive-technology claim.
  report.checks.containment = [];
  for (const theme of ["light", "dark"]) {
    if (await evaluate(client, "document.documentElement.dataset.theme") !== theme)
      await press(client, '[data-action="toggle-theme"]');
    for (const [width, height] of [[1440,1000],[720,500],[390,844],[320,844]]) {
      await client.send("Emulation.setDeviceMetricsOverride", {
        width,height,deviceScaleFactor:1,mobile:false
      });
      const size = await evaluate(client, '(() => { const root=document.querySelector(".intent-workspace");' +
        'const box=root.getBoundingClientRect();const failures=[];' +
        'for(const el of root.querySelectorAll(".panel, .intent-group, .intent-selected-items, .field, .page-actions")){' +
          'const b=el.getBoundingClientRect();' +
          'if(b.width>0 && (b.left<box.left-1 || b.right>box.right+1)) failures.push(el.className);' +
        '}return {width:innerWidth,document:document.documentElement.scrollWidth,failures};})()');
      must(size.document <= width + 1 && size.failures.length === 0,
        "Intent layout escaped viewport/panels at " + theme + "/" + width + ": " + JSON.stringify(size));
      report.checks.containment.push({theme,width,passed:true});
    }
  }
  await client.send("Emulation.setEmulatedMedia", {
    features: [{name:"forced-colors",value:"active"},{name:"prefers-reduced-motion",value:"reduce"}]
  });
  await tabTo(client, "#intent-query");
  must(await evaluate(client, 'document.activeElement.id==="intent-query"'),
    "Keyboard focus missing under forced colors/reduced motion");
  await shot(client, reportDirectory, "intent-forced-colors");

  report.offlineEventStart = client.events.length;
  await client.send("Network.emulateNetworkConditions", {
    offline:true, latency:0, downloadThroughput:0, uploadThroughput:0
  });
  await client.send("Page.reload");
  await waitExpression(client, ready, "offline Intent Composer reload", 45000);
  must(await evaluate(client, 'document.querySelector("h1")?.textContent==="Intent Composer"'),
    "Installed offline route failed after reload");
  await evaluate(client, "(" + installFixture.toString() + ")()");
  await waitExpression(client, ready, "offline local fixture ready");
  await typePhrase(client, "Precision");
  await press(client, '#intent-form button[type="submit"]');
  await waitExpression(client,
    'contextLexicon.state.intentComposer.result?.status==="ready"',
    "offline local-only suggestion engine");
  must(await evaluate(client,
    'contextLexicon.state.intentComposer.result.suggestions.some(row=>row.nodeId==="term:specialist")'),
    "Offline suggestion results changed");
  report.offlineEventEnd = client.events.length;
  report.checks.offline = { servedProductionBuild:true, noExternalLookup:true, localGraphSuggestions:true };

  report.checks.limitations = [
    "Automated Edge headless keyboard, forced colors, reduced motion and 320px/200%-equivalent layout only; no installed WebView, native physical zoom, Narrator or NVDA acceptance."
  ];
});
