import { writeFile, readFile, readdir, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { runBrowserHarness, evaluate, waitExpression } from "./dictionary-browser-harness.mjs";
import { seedPracticeFixture } from "./practice-fixture.mjs";

const q = JSON.stringify;
const must = (condition, message) => { if (!condition) throw new Error(message); };
const action = name => `[data-action="progress-${name}"]`;
const analysisForm = "#progress-analysis-settings";
const analysisControl = name => `${analysisForm} [name="${name}"]`;
const diagnosticForm = "#progress-diagnostics-form";
const diagnosticDimensions = ["capture-cohort", "capture-source", "personal-tag", "canonical-tag", "domain", "practice-mode"];
const comparisonForm = "#progress-comparison-form";
const comparisonDimensions = ["personal-tag", "canonical-tag", "domain"];
const qualityForm = "#progress-quality-form";
const timeForm = "#progress-time-form";
const ready = 'document.documentElement.dataset.appReady === "true" && Boolean(document.querySelector("[data-progress-ready=true]"))';

async function key(client, value, shift = false, control = false) {
  const codes = { Tab: 9, Enter: 13, Escape: 27, Backspace: 8, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, " ": 32, ".": 190, "-": 189 };
  const code = /^[a-z]$/i.test(value) ? "Key" + value.toUpperCase() : /^\d$/.test(value) ? "Digit" + value : ({ " ": "Space", ".": "Period", "-": "Minus" }[value] ?? value);
  for (const type of ["keyDown", "keyUp"]) await client.send("Input.dispatchKeyEvent", {
    type, key: value, code, windowsVirtualKeyCode: codes[value] ?? (value.length === 1 ? value.toUpperCase().charCodeAt(0) : undefined), modifiers: (shift ? 8 : 0) | (control ? 2 : 0),
    ...(type === "keyDown" && !control && (value === "Enter" || value.length === 1) ? { text: value === "Enter" ? "\r" : value } : {})
  });
}
async function tabTo(client, selector) {
  await waitExpression(client, `Boolean(document.querySelector(${q(selector)}))`, selector);
  for (let i = 0; i < 250; i++) {
    if (await evaluate(client, `document.activeElement?.matches(${q(selector)})`)) return;
    await key(client, "Tab");
  }
  throw new Error("Keyboard target unreachable: " + selector);
}
async function press(client, selector) { await tabTo(client, selector); await key(client, "Enter"); }
async function typeValue(client, selector, value) {
  await tabTo(client, selector); await key(client, "a", false, true); await key(client, "Backspace");
  for (const character of value) await key(client, character);
}
async function progressReady(client) { await waitExpression(client, ready, "Progress workspace"); }
async function screenshot(client, directory, name, selector) {
  const clip = selector ? await evaluate(client, `(() => {
    const box = document.querySelector(${q(selector)}).getBoundingClientRect();
    return { x:box.left+scrollX, y:box.top+scrollY, width:box.width, height:box.height, scale:1 };
  })()`) : null;
  const shot = await client.send("Page.captureScreenshot", { format: "png", ...(clip ? {clip,captureBeyondViewport:true} : {}) });
  await writeFile(join(directory, name + ".png"), Buffer.from(shot.data, "base64"));
}

// Expand only synthetic data, retaining real, validated Dictionary/Practice
// records as templates. Production analytics and UI still do every projection.
async function expandFixture() {
  const { deriveGlossaryIndexes } = await import("/src/data/storeCatalog.js");
  const { validateRecord } = await import("/src/domain/dictionaryContracts.js");
  const db = contextLexicon.repository.database;
  const question = (await db.page("questionBank", { limit: 1 })).records[0];
  const definition = await db.get("definitionVersions", question.sourceDefinitionVersionId);
  const entry = await db.get("glossaryEntries", definition.glossaryEntryId);
  const node = await db.get("nodes", question.nodeId);
  const capture = (await db.page("captureItems", { limit: 1 })).records[0];
  const baseTime = progressFixtureTime;
  await db.runTransaction(["nodes", "edges", "glossaryEntries", "definitionVersions", "questionBank", "activityEvents", "captureItems"], async tx => {
    for (let i = 0; i < 30; i++) {
      const suffix = String(i).padStart(2, "0"), id = "progress-ui:node:" + suffix;
      const definitionId = "progress-ui:definition:" + suffix, entryId = "progress-ui:entry:" + suffix, domainId = "progress-ui:domain:" + suffix;
      const label = "PRIVATE_PROGRESS_TERM_" + suffix + (i === 0 ? "_<img src=x onerror=alert(1)>" : "");
      const timestamp = new Date(baseTime + (i + 1) * 86400000).toISOString();
      const hostile = i === 0 ? ' <img src=x onerror="globalThis.diagnosticMarkupExecuted=true">' : "";
      await tx.add("nodes", { ...node, id, canonicalLabel: label, normalizedLabel: label.toLowerCase(), tags: ["Canonical tag " + suffix + hostile] });
      await tx.add("nodes", { ...node, id: domainId, kind: "domain", canonicalLabel: "Synthetic domain " + suffix + hostile, normalizedLabel: "synthetic domain " + suffix });
      await tx.add("edges", { id: "progress-ui:edge:" + suffix, sourceNodeId: id, targetNodeId: domainId, relationType: "IN_DOMAIN",
        status: "accepted", confidence: 1, weight: 1, sourceIds: [], createdAt: timestamp, updatedAt: timestamp });
      await tx.add("definitionVersions", { ...definition, id: definitionId, nodeId: id, glossaryEntryId: entryId, createdAt: timestamp, supersedesId: null,
        prerequisiteNodeIds: [node.id] });
      await tx.add("glossaryEntries", deriveGlossaryIndexes({ ...entry, id: entryId, nodeId: id, preferredDefinitionVersionId: definitionId, personalTags: ["Personal tag " + suffix + hostile] }, label));
      await tx.add("questionBank", { ...question, id: "progress-ui:question:" + suffix, nodeId: id, sourceDefinitionVersionId: definitionId, qualityConfidence: 0.6 });
      await tx.add("edges", { id: "progress-ui:prerequisite-edge:" + suffix, sourceNodeId: node.id, targetNodeId: id, relationType: "PREREQUISITE_FOR",
        status: "accepted", confidence: 1, weight: 1, sourceIds: [], createdAt: timestamp, updatedAt: timestamp });
      const event = { schemaVersion: "context-lexicon.activity-event/1.0", id: "progress-ui:event:" + suffix,
        eventType: "definition_accepted", learnerProfileId: "learner:default", nodeId: id, entityType: "definition-version", entityId: definitionId,
        correlationId: "progress-ui:event:" + suffix, idempotencyKey: "progress-ui:event:" + suffix, occurredAt: timestamp, recordedAt: timestamp,
        payload: { count: 1, selfLevel: null, previousSelfLevel: null, decision: null } };
      validateRecord("activityEvents", event); await tx.add("activityEvents", event);
    }
    for (let i = 0; i < 4; i++) {
      const id = "progress-ui:repeat-capture:" + i, timestamp = new Date(baseTime + (i + 1) * 86400000 + 3600000).toISOString();
      await tx.add("captureItems", { ...capture, id, externalId: id, createdAt: timestamp, updatedAt: timestamp });
    }
    for (let i = 0; i < 40; i++) {
      const id = "progress-ui:capture-event:" + i, timestamp = new Date(baseTime + (i + 1) * 86400000).toISOString();
      const event = { schemaVersion: "context-lexicon.activity-event/1.0", id, eventType: "capture_created", learnerProfileId: "learner:default",
        nodeId: null, entityType: "capture", entityId: id, correlationId: id, idempotencyKey: id, occurredAt: timestamp, recordedAt: timestamp,
        payload: { count: 1, selfLevel: null, previousSelfLevel: null, decision: null } };
      validateRecord("activityEvents", event); await tx.add("activityEvents", event);
    }
  });
  progressFixtureTime = baseTime + 41 * 86400000;
  // Canonicalize synthetic clone metadata/features exactly as a real app load
  // does, before building. Reload must not perform a legitimate fixture repair.
  await contextLexicon.repository.migrateCanonicalNodes();
  await contextLexicon.repository.migratePortableCanonicalState();
  await contextLexicon.reload(false);
  return { entries: 31, domains: 30, days: 41, answers: 5, qualityQuestions: 30, qualityPrerequisites: 30, repeatedCaptures: 4 };
}

async function sourceDigest() {
  const { canonicalJson, sha256 } = await import("/src/domain/dictionaryValidation.js");
  const { PORTABLE_GRAPH_STORES, PRE_PROGRESS_BACKUP_STORES } = await import("/src/data/storeCatalog.js");
  const names = [...PORTABLE_GRAPH_STORES, ...PRE_PROGRESS_BACKUP_STORES];
  const records = {}, counts = {};
  for (const name of names) { records[name] = await contextLexicon.repository.database.getAll(name); counts[name] = records[name].length; }
  return { hash: await sha256(canonicalJson(records)), counts };
}
async function activeGeneration(client) {
  return evaluate(client, '(async () => (await contextLexicon.repository.database.page("progressHeads", {limit:1})).records[0]?.generationId ?? null)()');
}
async function rebuilt(client) {
  // Running clears before the asynchronous final render; wait for its enabled control too.
  await waitExpression(client, `!contextLexicon.state.progress.running && document.querySelector(${q('.progress-workspace ' + action('rebuild'))})?.disabled === false && document.querySelector("[role=status]")?.textContent.includes("Projection status: Ready")`, "complete active projection render", 60000);
}
async function tableRows(client, index) {
  return evaluate(client, `([...document.querySelectorAll('.progress-workspace details')][${index}].querySelector('tbody').innerText)`);
}
async function openSection(client, index) {
  const selector = `.progress-workspace details:nth-of-type(${index + 1})`;
  if (!await evaluate(client, `document.querySelector(${q(selector)}).open`)) await press(client, selector + " > summary");
  return selector;
}

// Barriers delay a completed real IndexedDB step, never replace its result. They
// make navigation/cancellation during a transaction deterministic on fast hosts.
async function installProbe() {
  const app = contextLexicon, repo = app.repository.progress;
  const probe = globalThis.progressProbe = { hold: false, paused: false, steps: [], promotions: [] };
  const advance = repo.advanceRebuild.bind(repo), promote = repo.promoteRebuild.bind(repo);
  repo.advanceRebuild = async (...args) => {
    const job = await advance(...args);
    probe.steps.push({ id: job.id, status: job.status, processed: job.processed,
      active: (await repo.database.page("progressHeads", { limit: 1 })).records[0]?.generationId ?? null });
    if (probe.hold) {
      probe.hold = false; probe.paused = true;
      await new Promise(resolve => { probe.release = () => { probe.paused = false; resolve(); }; });
    }
    return job;
  };
  repo.promoteRebuild = async id => {
    const before = (await repo.database.page("progressHeads", { limit: 1 })).records[0] ?? null;
    const result = await promote(id);
    const after = (await repo.database.page("progressHeads", { limit: 1 })).records[0];
    probe.promotions.push({ id, before: before?.generationId ?? null, after: after.generationId,
      completed: (await repo.getRebuild(id)).status, summary: JSON.stringify((await repo.getSummary()).summary) });
    return result;
  };
  return true;
}

async function analysisSnapshot(client) {
  return evaluate(client, `(async () => {
    const repo = contextLexicon.repository.progress;
    return { policy: (await repo.database.page("progressPolicies", {limit:1})).records[0],
      settings: await repo.getSettings(), projection: await repo.getSummary(),
      controls: Object.fromEntries(new FormData(document.querySelector("#progress-analysis-settings"))) };
  })()`);
}

// Observe the real repository boundary. Only fixture setup reads source stores;
// every diagnostic request fails immediately if it attempts a raw-history read.
async function installDiagnosticProbe() {
  if (globalThis.diagnosticUiProbe) return;
  const repo = contextLexicon.repository.progress, db = repo.database;
  const probe = globalThis.diagnosticUiProbe = { calls: [], rawReads: 0, fullReads: 0, statuses: [], active: false };
  const run = db.runTransaction.bind(db), getDiagnostics = repo.getDiagnostics.bind(repo);
  db.runTransaction = (names, callback, options) => run(names, tx => {
    if (!probe.active) return callback(tx);
    const check = name => {
      if (!["progressRows", "progressHeads", "progressPolicies", "progressMeta"].includes(name)) {
        probe.rawReads++; throw new Error("Diagnostic UI query attempted a raw source read: " + name);
      }
    };
    return callback({ ...tx,
      get: (name, ...args) => { check(name); return tx.get(name, ...args); },
      getByIndex: (name, ...args) => { check(name); return tx.getByIndex(name, ...args); },
      page: (name, ...args) => { check(name); return tx.page(name, ...args); },
      count: (name, ...args) => { check(name); return tx.count(name, ...args); },
      getAll: name => { probe.fullReads++; throw new Error("Diagnostic UI query attempted full-store read: " + name); }
    });
  }, options);
  repo.getDiagnostics = async request => {
    const call = { request: structuredClone(request) }; probe.calls.push(call); probe.active = true;
    try { call.result = await getDiagnostics(request); return call.result; }
    finally { probe.active = false; }
  };
  new MutationObserver(() => {
    const status = document.querySelector("#progress-diagnostics-status");
    if (status && probe.statuses.at(-1)?.text !== status.textContent)
      probe.statuses.push({ text: status.textContent, tables: status.querySelectorAll("table").length });
  }).observe(document.body, { subtree: true, childList: true, characterData: true });
}

async function diagnosticRequest(client, { lookback = "90", dimensions = diagnosticDimensions, minimum = 5, status = "ready" } = {}) {
  await evaluate(client, `(${installDiagnosticProbe.toString()})()`);
  const summary = await evaluate(client, "contextLexicon.repository.progress.getSummary().then(r=>r.summary)");
  const count = await evaluate(client, "diagnosticUiProbe.calls.length"), networkStart = client.events.length;
  await press(client, diagnosticForm + ' button[type="submit"]');
  await waitExpression(client, `diagnosticUiProbe.calls.length > ${count} && !contextLexicon.state.progress.diagnosticRunning && document.activeElement.matches(${q(diagnosticForm + ' select')})`, "diagnostic UI result and restored filter focus");
  const calls = await evaluate(client, `diagnosticUiProbe.calls.slice(${count})`);
  must(calls.length === 1, "One keyboard submission must issue exactly one diagnostic request");
  const expected = { schemaVersion: "context-lexicon.progress-diagnostic-request/1.0", learnerProfileId: "learner:default",
    startAt: new Date(lookback === "all" ? 0 : Date.parse(summary.generatedAt) - Number(lookback) * 86400000).toISOString(), endAt: summary.generatedAt,
    minimumCalibrationSamples: minimum, testedEvidenceThreshold: summary.settings.testedEvidenceThreshold,
    readinessTargetLevel: summary.settings.readinessTargetLevel, freshnessThreshold: summary.settings.freshnessThreshold, dimensions };
  must(JSON.stringify(calls[0].request) === JSON.stringify(expected), "Diagnostic request differs from active generation, exact lookback, settings or dimensions");
  must(calls[0].result.status === status, "Unexpected diagnostic result status: " + calls[0].result.status);
  must(Date.parse(calls[0].request.endAt) <= Date.parse(summary.generatedAt), "Diagnostic request exceeded generation time");
  must(await evaluate(client, `document.activeElement.matches(${q(diagnosticForm + ' select')})`), "Diagnostic submission did not restore usable filter focus");
  const network = client.events.slice(networkStart).filter(event => event.method === "Network.requestWillBeSent" && ["Fetch", "XHR"].includes(event.params.type));
  must(!network.length, "Diagnostic submission attempted a network data request");
  must(await evaluate(client, "diagnosticUiProbe.rawReads === 0 && diagnosticUiProbe.fullReads === 0"), "Diagnostic UI fell back to raw source/history reads");
  return calls[0];
}

async function selectDiagnosticDimensions(client, selected) {
  for (const value of diagnosticDimensions) {
    const selector = `${diagnosticForm} input[value="${value}"]`;
    if (await evaluate(client, `document.querySelector(${q(selector)}).checked`) !== selected.includes(value)) {
      await tabTo(client, selector); await key(client, " ");
    }
    must(await evaluate(client, `document.querySelector(${q(selector)}).checked`) === selected.includes(value), "Keyboard dimension selection failed: " + value);
  }
}
async function selectDiagnosticLookback(client, value) {
  await tabTo(client, diagnosticForm + ' [name="lookback"]'); await key(client, "Home");
  for (let i = 0; i < ["30", "90", "365", "all"].indexOf(value); i++) await key(client, "ArrowDown");
}

async function diagnosticTableSnapshot() {
  const { formatNumber, formatPercent } = await import("/src/ui/components.js");
  const d = diagnosticUiProbe.calls.at(-1).result.diagnostics, state = contextLexicon.state.progress;
  const label = value => value.replaceAll("-", " ").replace(/\b\w/g, ch => ch.toUpperCase());
  const pct = value => value === null ? "—" : formatPercent(value, 0);
  const expected = {}, pages = {};
  const table = (key, name, map) => {
    if (!d[key].length) return;
    const page = state.diagnosticPages[key] ?? 0;
    expected[name] = d[key].slice(page * 25, (page + 1) * 25).map(map);
    pages[key] = { page, total: d[key].length };
  };
  for (const [key, name] of [["captureCohorts", "Capture cohorts"], ["captureSources", "Capture sources"]])
    table(key, name + " table", r => [r.key, ...[r.captured, r.identityResolved, r.defined, r.firstPracticeEvidence, r.currentlyFresh].map(formatNumber)]);
  for (const [key, name] of [["personalTags", "Personal tags"], ["canonicalTags", "Canonical tags"], ["domains", "Domains"]])
    table(key, name + " table", r => [r.key, ...[r.entries, r.eligible, r.tested, r.ready].map(formatNumber), pct(r.readiness)]);
  table("practiceModes", "Practice mode diagnostics table", r => [label(r.key), ...[r.answers, r.correct, r.incorrect, r.unsure, r.skip].map(formatNumber), pct(r.rawAccuracy), pct(r.chanceAdjustedAccuracy)]);
  table("calibrationGroups", "Calibration groups table", r => [label(r.dimension), r.key, formatNumber(r.sampleSize), label(r.direction),
    r.meanGap === null ? "—" : r.meanGap.toFixed(2), r.confidenceLow === null ? "—" : r.confidenceLow.toFixed(2) + " to " + r.confidenceHigh.toFixed(2)]);
  const actual = {}, semantics = [];
  for (const wrapper of document.querySelectorAll(".progress-diagnostic-results .progress-table-wrap")) {
    const t = wrapper.querySelector("table");
    actual[wrapper.getAttribute("aria-label")] = [...t.querySelectorAll("tbody tr")].map(row => [...row.children].map(cell => cell.textContent));
    semantics.push({ caption: t.caption?.textContent.trim(), columns: [...t.querySelectorAll("thead th")].every(h => h.scope === "col"),
      rows: [...t.querySelectorAll("tbody tr")].every(r => r.querySelector('th[scope="row"]')), live: Boolean(t.closest('[aria-live], [role="status"]')) });
  }
  const status = document.querySelector("#progress-diagnostics-status");
  return { actual, expected, pages, semantics, calibration: d.calibration, minimum: d.request.minimumCalibrationSamples,
    calibrationText: document.querySelector(".progress-diagnostic-results > .callout")?.textContent,
    live: { text: status.textContent, role: status.getAttribute("role"), aria: status.getAttribute("aria-live"), children: status.children.length },
    hostile: !document.querySelector(".progress-diagnostic-results img, .progress-diagnostic-results script") && !globalThis.diagnosticMarkupExecuted };
}
async function assertDiagnosticTables(client) {
  const value = await evaluate(client, `(${diagnosticTableSnapshot.toString()})()`);
  must(JSON.stringify(value.actual) === JSON.stringify(value.expected), "Diagnostic rendered rows differ from repository results");
  must(value.semantics.every(t => t.caption && t.columns && t.rows && !t.live), "Diagnostic tables lack semantic captions/headers or are inside a live region");
  must(value.live.role === "status" && value.live.aria === "polite" && value.live.children === 0 && value.live.text.length <= 100, "Diagnostic announcement is not concise plain status text");
  must(value.calibrationText.includes(String(value.calibration.sampleSize)) && value.hostile, "Calibration sample count missing or hostile group text became markup");
  if (value.calibration.status === "insufficient-data") must(value.calibrationText.includes("insufficient data") && value.calibrationText.includes("at least " + value.minimum), "Calibration lacks insufficient-data handling");
  return value;
}


async function installComparisonProbe() {
  if (globalThis.comparisonUiProbe) return;
  const repo = contextLexicon.repository.progress, db = repo.database;
  const probe = globalThis.comparisonUiProbe = { calls: [], rawReads: 0, fullReads: 0, statuses: [], active: false };
  const run = db.runTransaction.bind(db), getComparison = repo.getComparison.bind(repo);
  db.runTransaction = (names, callback, options) => run(names, tx => {
    if (!probe.active) return callback(tx);
    const check = name => {
      if (!["progressRows", "progressHeads", "progressPolicies", "progressMeta", "xpLedger"].includes(name)) {
        probe.rawReads++; throw new Error("Comparison UI query attempted a raw source read: " + name);
      }
    };
    return callback({ ...tx,
      get: (name, ...args) => { check(name); return tx.get(name, ...args); },
      getByIndex: (name, ...args) => { check(name); return tx.getByIndex(name, ...args); },
      page: (name, ...args) => { check(name); return tx.page(name, ...args); },
      count: (name, ...args) => { check(name); return tx.count(name, ...args); },
      getAll: name => { probe.fullReads++; throw new Error("Comparison UI query attempted full-store read: " + name); }
    });
  }, options);
  repo.getComparison = async request => {
    const call = { request: structuredClone(request) }; probe.calls.push(call); probe.active = true;
    try { call.result = await getComparison(request); return call.result; }
    finally { probe.active = false; }
  };
  new MutationObserver(() => {
    const status = document.querySelector("#progress-comparison-status");
    if (status && probe.statuses.at(-1)?.text !== status.textContent)
      probe.statuses.push({ text: status.textContent, tables: status.querySelectorAll("table").length });
  }).observe(document.body, { subtree: true, childList: true, characterData: true });
}

async function comparisonRequest(client, { window = "30", dimensions = comparisonDimensions, status = "ready" } = {}) {
  await evaluate(client, `(${installComparisonProbe.toString()})()`);
  const summary = await evaluate(client, "contextLexicon.repository.progress.getSummary().then(r=>r.summary)");
  const count = await evaluate(client, "comparisonUiProbe.calls.length"), networkStart = client.events.length;
  await press(client, comparisonForm + ' button[type="submit"]');
  await waitExpression(client, `comparisonUiProbe.calls.length > ${count} && !contextLexicon.state.progress.comparisonRunning && document.activeElement.matches(${q(comparisonForm + ' select')})`, "comparison UI result and restored filter focus");
  const calls = await evaluate(client, `comparisonUiProbe.calls.slice(${count})`);
  must(calls.length === 1, "One keyboard submission must issue exactly one comparison request");
  const days = Number(window), duration = days * 86400000, end = Date.parse(summary.generatedAt);
  const expected = {
    schemaVersion: "context-lexicon.progress-comparison-request/1.0",
    learnerProfileId: "learner:default",
    previousStartAt: new Date(end - 2 * duration).toISOString(),
    previousEndAt: new Date(end - duration).toISOString(),
    currentStartAt: new Date(end - duration).toISOString(),
    currentEndAt: summary.generatedAt,
    testedEvidenceThreshold: summary.settings.testedEvidenceThreshold,
    readinessTargetLevel: summary.settings.readinessTargetLevel,
    freshnessThreshold: summary.settings.freshnessThreshold,
    dimensions
  };
  must(JSON.stringify(calls[0].request) === JSON.stringify(expected), "Comparison request differs from adjacent windows, active generation settings or dimensions");
  must(calls[0].result.status === status, "Unexpected comparison result status: " + calls[0].result.status);
  must(Date.parse(calls[0].request.currentEndAt) <= Date.parse(summary.generatedAt), "Comparison request exceeded generation time");
  must(await evaluate(client, `document.activeElement.matches(${q(comparisonForm + ' select')})`), "Comparison submission did not restore usable filter focus");
  const network = client.events.slice(networkStart).filter(event => event.method === "Network.requestWillBeSent" && ["Fetch", "XHR"].includes(event.params.type));
  must(!network.length, "Comparison submission attempted a network data request");
  must(await evaluate(client, "comparisonUiProbe.rawReads === 0 && comparisonUiProbe.fullReads === 0"), "Comparison UI fell back to raw source/history reads");
  return calls[0];
}

async function selectComparisonDimensions(client, selected) {
  for (const value of comparisonDimensions) {
    const selector = `${comparisonForm} input[value="${value}"]`;
    if (await evaluate(client, `document.querySelector(${q(selector)}).checked`) !== selected.includes(value)) {
      await tabTo(client, selector); await key(client, " ");
    }
    must(await evaluate(client, `document.querySelector(${q(selector)}).checked`) === selected.includes(value), "Keyboard comparison dimension selection failed: " + value);
  }
}

async function selectComparisonWindow(client, value) {
  const values = ["7", "30", "90", "365"];
  await tabTo(client, comparisonForm + ' [name="comparisonWindow"]'); await key(client, "Home");
  for (let i = 0; i < values.indexOf(value); i++) await key(client, "ArrowDown");
}

async function comparisonTableSnapshot() {
  const { formatNumber, formatPercent } = await import("/src/ui/components.js");
  const c = comparisonUiProbe.calls.at(-1).result.comparison, state = contextLexicon.state.progress;
  const label = value => String(value ?? "").replaceAll("-", " ").replace(/\b\w/g, ch => ch.toUpperCase());
  const pct = value => value === null || value === undefined ? "—" : formatPercent(value, 0);
  const signed = value => value > 0 ? "+" + formatNumber(value) : formatNumber(value);
  const expected = {}, pages = {}, expectedMetrics = [];
  if (c) {
    const k = c.knowledge;
    expectedMetrics.push(
      {name:"Retention", value:pct(k.retentionRate), detail:`${formatNumber(k.retained)} retained / ${formatNumber(k.readyAtStart)} ready at period start`},
      {name:"Recovery", value:pct(k.recoveryRate), detail:`${formatNumber(k.recovered)} recovered / ${formatNumber(k.recoverableAtStart)} recoverable at period start`},
      {name:"Ready now", value:formatNumber(k.readyAtEnd), detail:`${formatNumber(k.readyAtStart)} ready at start · ${formatNumber(k.declined)} declined`},
      {name:"Newly ready", value:formatNumber(k.newlyReady), detail:"Became ready without meeting the recovery-history condition"},
      {name:"Level improvement", value:formatNumber(k.improvedLevel), detail:`${formatNumber(k.declinedLevel)} entries declined in current level`},
      {name:"Meaningful Practice", value:formatNumber(k.meaningfulPracticeEntries), detail:`${formatNumber(k.eligibleEntries)} currently Practice-eligible entries`}
    );
    const previous = c.previousPeriod, current = c.currentPeriod;
    const activity = [["XP","xp"],["Practice answers","practiceAnswers"],["Correct","correct"],["Incorrect","incorrect"],["Unsure","unsure"],["Skip","skip"],["Captures created","capturesCreated"],["Definitions accepted","definitionsAccepted"]];
    expected["Period activity comparison table"] = activity.map(([name,key]) => [name, formatNumber(previous[key]), formatNumber(current[key]), signed(current[key]-previous[key])]);
    if (c.groups.length) {
      const page = state.comparisonPages.groups ?? 0;
      expected["Retention and recovery group comparison table"] = c.groups.slice(page*25,(page+1)*25).map(row => [
        label(row.dimension), row.key, ...[row.entries,row.readyAtStart,row.readyAtEnd,row.retained,row.declined,row.recoverableAtStart,row.recovered,row.newlyReady].map(formatNumber),
        pct(row.retentionRate), pct(row.recoveryRate), row.meanLevelDelta === null ? "—" : row.meanLevelDelta.toFixed(2),
        row.meanReadinessDelta === null ? "—" : formatPercent(row.meanReadinessDelta,0)
      ]);
      pages.groups = { page, total:c.groups.length };
    }
    const nodes = new Map(contextLexicon.snapshot.nodes.map(node => [node.id,node]));
    const entryPage = state.comparisonPages.entries ?? 0;
    expected["Entry retention and recovery comparison table"] = c.entries.slice(entryPage*25,(entryPage+1)*25).map(row => [
      nodes.get(row.nodeId)?.canonicalLabel ?? row.nodeId, label(row.classification),
      row.startLevel === null ? "—" : formatNumber(row.startLevel),
      row.endLevel === null ? "—" : formatNumber(row.endLevel),
      row.historicalBestAtStart === null ? "—" : formatNumber(row.historicalBestAtStart),
      pct(row.startReadiness), pct(row.endReadiness), formatPercent(row.endReadiness-row.startReadiness,0)
    ]);
    pages.entries = { page:entryPage, total:c.entries.length };
  }
  const actual = {}, semantics = [];
  for (const wrapper of document.querySelectorAll(".progress-comparison-results .progress-table-wrap")) {
    const table = wrapper.querySelector("table");
    actual[wrapper.getAttribute("aria-label")] = [...table.querySelectorAll("tbody tr")].map(row => [...row.children].map(cell => cell.textContent));
    semantics.push({ caption:table.caption?.textContent.trim(), columns:[...table.querySelectorAll("thead th")].every(h=>h.scope==="col"),
      rows:[...table.querySelectorAll("tbody tr")].every(r=>Boolean(r.querySelector('th[scope="row"]'))), live:Boolean(table.closest('[aria-live], [role="status"]')) });
  }
  const status = document.querySelector("#progress-comparison-status");
  const metrics = [...document.querySelectorAll(".progress-comparison-results .progress-metric")].map(item => ({
    name:item.querySelector("span")?.textContent, value:item.querySelector("strong")?.textContent, detail:item.querySelector("small")?.textContent
  }));
  return {
    actual, expected, semantics, pages, metrics, expectedMetrics,
    live:{text:status.textContent,role:status.getAttribute("role"),aria:status.getAttribute("aria-live"),children:status.children.length},
    hostile:!document.querySelector(".progress-comparison-results img, .progress-comparison-results script") && !globalThis.diagnosticMarkupExecuted
  };
}

async function assertComparisonTables(client) {
  const value = await evaluate(client, `(${comparisonTableSnapshot.toString()})()`);
  must(JSON.stringify(value.actual) === JSON.stringify(value.expected), "Comparison rendered rows differ from repository results");
  must(value.semantics.every(t => t.caption && t.columns && t.rows && !t.live), "Comparison tables lack semantic captions/headers or are inside a live region");
  must(value.live.role === "status" && value.live.aria === "polite" && value.live.children === 0 && value.live.text.length <= 100, "Comparison announcement is not concise plain status text");
  must(value.metrics.length === 6 && JSON.stringify(value.metrics) === JSON.stringify(value.expectedMetrics), "Comparison summary cards differ from repository results");
  must(value.hostile, "Hostile comparison text became markup");
  return value;
}

async function comparisonUiWorkflow(client, report, reportDirectory) {
  const controls = await evaluate(client, `(() => {const form=document.querySelector(${q(comparisonForm)}); return {
    window:form.elements.comparisonWindow.value,
    dimensions:[...form.querySelectorAll('input[type=checkbox]:checked')].map(e=>e.value),
    visible:form.getClientRects().length>0};})()`);
  must(controls.visible && controls.window === "30" && JSON.stringify(controls.dimensions) === JSON.stringify(comparisonDimensions), "Comparison panel defaults differ");

  const first = await comparisonRequest(client), tables = await assertComparisonTables(client);
  must(tables.semantics.length === 3, "Comparison fixture requires period, group and entry tables");
  must(first.result.comparison.entries.length > 25 && first.result.comparison.groups.length > 25, "Comparison pagination fixture needs more than 25 entry/group rows");
  const requests = [first.request], pagination = [];

  for (const tableKey of ["groups","entries"]) {
    const total = first.result.comparison[tableKey].length, before = await evaluate(client, "comparisonUiProbe.calls.length");
    await press(client, `[data-progress-comparison-page="next:${tableKey}"]`);
    const nextButton = `[data-progress-comparison-page="next:${tableKey}"]`;
    await waitExpression(client, `contextLexicon.state.progress.comparisonPages.${tableKey} === 1 && document.querySelector(${q(nextButton)}).closest('.progress-pager').textContent.includes('Page 2 of ') && (document.querySelector(${q(nextButton)}).disabled ? document.activeElement.id === 'progress-comparison-title' : document.activeElement.matches(${q(nextButton)}))`, "next comparison page render and focus");
    const next = await assertComparisonTables(client);
    must(next.pages[tableKey].page === 1, "Comparison page did not advance: " + tableKey);
    await key(client, "Tab");
    must(await evaluate(client, `Boolean(document.activeElement.closest('[aria-labelledby="progress-comparison-title"]')) && document.activeElement.matches('select,input,button,[tabindex="0"]')`), "Comparison pagination focus is unusable");
    await press(client, `[data-progress-comparison-page="prev:${tableKey}"]`);
    await waitExpression(client, `contextLexicon.state.progress.comparisonPages.${tableKey} === 0 && document.querySelector(${q(nextButton)}).closest('.progress-pager').textContent.includes('Page 1 of ') && document.activeElement.id === 'progress-comparison-title'`, "previous comparison page render and focus");
    await assertComparisonTables(client);
    must(await evaluate(client, "comparisonUiProbe.calls.length") === before, "In-memory comparison pagination reissued the repository query");
    pagination.push({key:tableKey,total,pageSize:25,noRefetch:true,usableFocus:true});
  }

  await selectComparisonDimensions(client, []);
  requests.push((await comparisonRequest(client,{dimensions:[]})).request);
  const noGroups = await assertComparisonTables(client);
  must(!Object.hasOwn(noGroups.actual,"Retention and recovery group comparison table") && noGroups.semantics.length === 2, "No-dimension comparison retained a group table");

  await selectComparisonDimensions(client, ["domain"]);
  const domainComparison = await comparisonRequest(client,{dimensions:["domain"]});
  requests.push(domainComparison.request);
  const domainOnly = await assertComparisonTables(client);
  must(first.result.comparison.groups.some(row=>row.dimension!=="domain") && domainComparison.result.comparison.groups.every(row=>row.dimension==="domain"),
    "Domain-only comparison returned unrelated groups");
  must(Object.hasOwn(domainOnly.actual,"Retention and recovery group comparison table"), "Domain-only comparison lost grouped results");

  for (const window of ["7","90","365"]) {
    await selectComparisonWindow(client, window);
    requests.push((await comparisonRequest(client,{window,dimensions:["domain"]})).request);
    await assertComparisonTables(client);
  }

  await selectComparisonWindow(client,"30"); await selectComparisonDimensions(client,comparisonDimensions);
  const loaded = await comparisonRequest(client), sourceBefore = await evaluate(client, `(${sourceDigest.toString()})()`);
  const generation = await activeGeneration(client);
  await evaluate(client, `(${installProbe.toString()})(); progressProbe.hold = true; true`);
  await press(client, ".progress-workspace " + action("rebuild"));
  await waitExpression(client,"progressProbe.paused","comparison cancellation checkpoint");
  await press(client,action("cancel")); await evaluate(client,"progressProbe.release(); true"); await rebuilt(client);
  must(await activeGeneration(client) === generation && JSON.stringify(await evaluate(client,"contextLexicon.state.progress.comparison")) === JSON.stringify(loaded.result.comparison),
    "Cancellation changed loaded comparison source/results");
  must((await evaluate(client,`(${sourceDigest.toString()})()`)).hash === sourceBefore.hash,"Cancellation changed comparison source evidence");
  must(JSON.stringify((await comparisonRequest(client)).result) === JSON.stringify(loaded.result),"Cancellation changed comparison query result");

  await evaluate(client, `(async () => {
    const db=contextLexicon.repository.database, head=(await db.page("progressHeads",{limit:1})).records[0];
    globalThis.comparisonMarkerFixture=await db.getByIndex("progressRows","generationKey",[head.generationId,"comparison-meta","complete"]);
    await db.delete("progressRows",comparisonMarkerFixture.id);
  })()`);
  await comparisonRequest(client,{status:"comparison-unavailable"});
  must(await evaluate(client,'document.querySelector(".progress-comparison-output").textContent.includes("Comparisons need one fresh rebuild") && !document.querySelector(".progress-comparison-output table")'),
    "Legacy comparison generation lacks rebuild guidance or returned partial results");
  await evaluate(client,'contextLexicon.repository.database.put("progressRows",comparisonMarkerFixture)');
  await comparisonRequest(client);

  await press(client,".progress-workspace " + action("rebuild")); await rebuilt(client);
  must(await activeGeneration(client) !== generation && await evaluate(client,'!contextLexicon.state.progress.comparison && !document.querySelector(".progress-comparison-results")'),
    "Promotion retained loaded comparison results");
  await comparisonRequest(client); await assertComparisonTables(client);

  const statuses = await evaluate(client,"comparisonUiProbe.statuses");
  must(statuses.some(s=>s.text.includes("Running")) && statuses.every(s=>!s.tables && s.text.length<=100),"Comparison live announcements are missing or excessively verbose");
  await screenshot(client,reportDirectory,"progress-comparison-tables",'.progress-comparison-output');
  report.checks.comparisonUi = {
    defaults:controls,requests,exactlyOneRequestPerSubmission:true,generationAnchored:true,summaryThresholdsExact:true,
    semanticTableFamilies:tables.semantics.length,exactTableCells:true,exactSummaryCards:true,pagination,noDimensionsCoreOnly:true,selectedDimensionsOnly:true,
    keyboardFiltersAndSubmit:true,legacyRebuildGuidance:true,cancellationPreservedSourcesAndResults:true,
    promotionClearedResults:true,hostileTextEscaped:true,conciseStatusAnnouncements:true,
    rawSourceReads:await evaluate(client,"comparisonUiProbe.rawReads"),fullStoreReads:await evaluate(client,"comparisonUiProbe.fullReads")
  };
}


async function installQualityProbe() {
  if (globalThis.qualityUiProbe) return;
  const repo = contextLexicon.repository.progress, db = repo.database;
  const probe = globalThis.qualityUiProbe = { calls: [], rawReads: 0, fullReads: 0, statuses: [], active: false };
  const run = db.runTransaction.bind(db), getQuality = repo.getQuality.bind(repo);
  db.runTransaction = (names, callback, options) => run(names, tx => {
    if (!probe.active) return callback(tx);
    const check = name => {
      if (!["progressRows", "progressHeads", "progressPolicies", "progressMeta"].includes(name)) {
        probe.rawReads++; throw new Error("Quality UI query attempted a raw source read: " + name);
      }
    };
    return callback({ ...tx,
      get: (name, ...args) => { check(name); return tx.get(name, ...args); },
      getByIndex: (name, ...args) => { check(name); return tx.getByIndex(name, ...args); },
      page: (name, ...args) => { check(name); return tx.page(name, ...args); },
      count: (name, ...args) => { check(name); return tx.count(name, ...args); },
      getAll: name => { probe.fullReads++; throw new Error("Quality UI query attempted full-store read: " + name); }
    });
  }, options);
  repo.getQuality = async request => {
    const call = { request: structuredClone(request) }; probe.calls.push(call); probe.active = true;
    try { call.result = await getQuality(request); return call.result; }
    finally { probe.active = false; }
  };
  new MutationObserver(() => {
    const status = document.querySelector("#progress-quality-status");
    if (status && probe.statuses.at(-1)?.text !== status.textContent)
      probe.statuses.push({ text: status.textContent, tables: status.querySelectorAll("table").length });
  }).observe(document.body, { subtree: true, childList: true, characterData: true });
}

async function qualityRequest(client, { lookback = "90", status = "ready" } = {}) {
  await evaluate(client, `(${installQualityProbe.toString()})()`);
  const summary = await evaluate(client, "contextLexicon.repository.progress.getSummary().then(r=>r.summary)");
  const count = await evaluate(client, "qualityUiProbe.calls.length"), networkStart = client.events.length;
  await press(client, qualityForm + ' button[type="submit"]');
  await waitExpression(client, `qualityUiProbe.calls.length > ${count} && !contextLexicon.state.progress.qualityRunning && document.activeElement.matches(${q(qualityForm + ' select')})`, "quality UI result and restored filter focus");
  const calls = await evaluate(client, `qualityUiProbe.calls.slice(${count})`);
  must(calls.length === 1, "One keyboard submission must issue exactly one quality request");
  const end = Date.parse(summary.generatedAt);
  const start = lookback === "all" ? 0 : end - Number(lookback) * 86400000;
  const expected = {
    schemaVersion: "context-lexicon.progress-quality-request/1.0",
    learnerProfileId: "learner:default",
    startAt: new Date(start).toISOString(),
    endAt: summary.generatedAt,
    testedEvidenceThreshold: summary.settings.testedEvidenceThreshold,
    readinessTargetLevel: summary.settings.readinessTargetLevel,
    freshnessThreshold: summary.settings.freshnessThreshold
  };
  must(JSON.stringify(calls[0].request) === JSON.stringify(expected), "Quality request differs from active generation, exact lookback or summary settings");
  must(calls[0].result.status === status, "Unexpected quality result status: " + calls[0].result.status);
  must(Date.parse(calls[0].request.endAt) <= Date.parse(summary.generatedAt), "Quality request exceeded generation time");
  must(await evaluate(client, `document.activeElement.matches(${q(qualityForm + ' select')})`), "Quality submission did not restore usable filter focus");
  const network = client.events.slice(networkStart).filter(event => event.method === "Network.requestWillBeSent" && ["Fetch", "XHR"].includes(event.params.type));
  must(!network.length, "Quality submission attempted a network data request");
  must(await evaluate(client, "qualityUiProbe.rawReads === 0 && qualityUiProbe.fullReads === 0"), "Quality UI fell back to raw source/history reads");
  return calls[0];
}

async function selectQualityLookback(client, value) {
  const values = ["30", "90", "365", "all"];
  await tabTo(client, qualityForm + ' [name="qualityLookback"]'); await key(client, "Home");
  for (let i = 0; i < values.indexOf(value); i++) await key(client, "ArrowDown");
}

async function qualityTableSnapshot() {
  const { formatNumber, formatPercent } = await import("/src/ui/components.js");
  const { progressQualityReviewRows } = await import("/src/features/progress.js");
  const quality = qualityUiProbe.calls.at(-1).result.quality, state = contextLexicon.state.progress;
  const label = value => String(value ?? "").replaceAll("-", " ").replace(/\b\w/g, ch => ch.toUpperCase());
  const pct = value => value === null || value === undefined ? "—" : formatPercent(value, 0);
  const duration = value => {
    if (value === null || value === undefined) return "—";
    if (value < 1000) return Math.round(value) + " ms";
    if (value < 60000) return (value / 1000).toFixed(value < 10000 ? 1 : 0) + " s";
    if (value < 3600000) return (value / 60000).toFixed(value < 600000 ? 1 : 0) + " min";
    if (value < 86400000) return (value / 3600000).toFixed(value < 36000000 ? 1 : 0) + " hr";
    return (value / 86400000).toFixed(value < 864000000 ? 1 : 0) + " days";
  };
  const reason = value => ({
    "review-required":"Marked for review",
    "low-construction-confidence":"Low construction confidence",
    "low-observed-accuracy":"Low observed accuracy",
    "high-unsure-rate":"High unsure rate"
  })[value] ?? label(value);
  const expected = {}, pages = {}, expectedMetrics = [];
  if (quality) {
    const p = quality.processing, qsum = quality.questionReviewSummary, rsum = quality.prerequisiteSummary;
    expectedMetrics.push(
      {name:"Captures",value:formatNumber(p.captures),detail:`${formatNumber(p.stateKnownCaptures)} have historically known state`},
      {name:"Repeat deliveries",value:formatNumber(p.repeatDeliveries),detail:"Repeated opaque candidate identity inside this range; not duplicate-concept claims"},
      {name:"Repair / validation",value:formatNumber(p.capturesNeedingRepair+p.failedValidationCaptures),detail:`${formatNumber(p.proposalRepairRequests)} proposal repair requests · ${formatNumber(p.proposalRejections)} proposal rejections`},
      {name:"Question review",value:formatNumber(qsum.candidates),detail:`${formatNumber(qsum.lowConstructionConfidence)} low construction confidence · ${formatNumber(qsum.lowObservedAccuracy)} low observed accuracy`},
      {name:"Prerequisite gaps",value:formatNumber(rsum.dependentReadyPrerequisiteGap),detail:`${formatNumber(rsum.relationships)} reviewed relationships · ${formatNumber(rsum.prerequisiteUnavailable)} unavailable prerequisites`},
      {name:"Ambiguity / defer",value:formatNumber(p.ambiguousCaptures+p.deferredCaptures),detail:`${formatNumber(p.rejectedCaptures)} rejected captures`}
    );
    expected["Processing quality states table"] = p.states.map(row => [label(row.key), formatNumber(row.count)]);
    if (!p.states.length) expected["Processing quality states table"] = [["No known capture states in this range", "0"]];
    expected["Processing quality latency table"] = p.latencies.map(row => [label(row.stage), formatNumber(row.samples), duration(row.medianMs), duration(row.p90Ms)]);
    const nodes = new Map(contextLexicon.snapshot.nodes.map(node => [node.id,node]));
    const qPage = state.qualityPages.questionReviewCandidates ?? 0;
    const qRows = progressQualityReviewRows(quality, "questionReviewCandidates", state.qualityFilters?.questionReviewCandidates ?? "all");
    expected["Question quality review table"] = qRows.slice(qPage*25,(qPage+1)*25).map(row => [
      row.questionId,nodes.get(row.nodeId)?.canonicalLabel ?? row.nodeId,label(row.mode),label(row.status),formatPercent(row.qualityConfidence,0),
      formatNumber(row.answers),formatNumber(row.scored),formatNumber(row.distinctSessions),pct(row.rawAccuracy),
      row.chanceAdjustedAccuracy===null?"—":formatPercent(row.chanceAdjustedAccuracy,0),pct(row.unsureRate),row.reasons.map(reason).join("; ")
    ]);
    if (!expected["Question quality review table"].length)
      expected["Question quality review table"] = [["No loaded question-review rows match this filter."]];
    pages.questionReviewCandidates={page:qPage,total:qRows.length};
    const pPage = state.qualityPages.prerequisites ?? 0;
    const pRows = progressQualityReviewRows(quality, "prerequisites", state.qualityFilters?.prerequisites ?? "all");
    expected["Prerequisite quality review table"] = pRows.slice(pPage*25,(pPage+1)*25).map(row => [
      nodes.get(row.prerequisiteNodeId)?.canonicalLabel ?? "Unavailable prerequisite",
      nodes.get(row.dependentNodeId)?.canonicalLabel ?? row.dependentNodeId,
      row.sources.map(label).join(", "),label(row.prerequisiteState),label(row.dependentState),label(row.classification)
    ]);
    if (!expected["Prerequisite quality review table"].length)
      expected["Prerequisite quality review table"] = [["No loaded prerequisite rows match this filter."]];
    pages.prerequisites={page:pPage,total:pRows.length};
  }
  const actual={},semantics=[];
  for(const wrapper of document.querySelectorAll(".progress-quality-results .progress-table-wrap")){
    const table=wrapper.querySelector("table");
    actual[wrapper.getAttribute("aria-label")]=[...table.querySelectorAll("tbody tr")].map(row=>[...row.children].map(cell=>cell.textContent));
    semantics.push({caption:table.caption?.textContent.trim(),columns:[...table.querySelectorAll("thead th")].every(h=>h.scope==="col"),
      rows:[...table.querySelectorAll("tbody tr")].every(r=>Boolean(r.querySelector('th[scope="row"]'))),live:Boolean(table.closest('[aria-live], [role="status"]'))});
  }
  const status=document.querySelector("#progress-quality-status");
  const metrics=[...document.querySelectorAll(".progress-quality-results .progress-metric")].map(item=>({
    name:item.querySelector("span")?.textContent,value:item.querySelector("strong")?.textContent,detail:item.querySelector("small")?.textContent
  }));
  return {actual,expected,semantics,pages,metrics,expectedMetrics,
    truncated:{questions:quality?.questionReviewCandidatesTruncated??false,prerequisites:quality?.prerequisitesTruncated??false},
    live:{text:status.textContent,role:status.getAttribute("role"),aria:status.getAttribute("aria-live"),children:status.children.length},
    hostile:!document.querySelector(".progress-quality-results img, .progress-quality-results script")&&!globalThis.diagnosticMarkupExecuted};
}

async function assertQualityTables(client) {
  const value=await evaluate(client,`(${qualityTableSnapshot.toString()})()`);
  must(JSON.stringify(value.actual)===JSON.stringify(value.expected),"Quality rendered rows differ from repository results");
  must(value.semantics.length===4&&value.semantics.every(t=>t.caption&&t.columns&&t.rows&&!t.live),"Quality tables lack semantic captions/headers or are inside a live region");
  must(value.live.role==="status"&&value.live.aria==="polite"&&value.live.children===0&&value.live.text.length<=100,"Quality announcement is not concise plain status text");
  must(value.metrics.length===6&&JSON.stringify(value.metrics)===JSON.stringify(value.expectedMetrics),"Quality summary cards differ from repository results");
  must(value.hostile,"Hostile quality text became markup");
  return value;
}


async function selectQualityReviewFilter(client, kind, value) {
  const selector = `[data-progress-quality-filter="${kind}"]`;
  const choices = await evaluate(client, `[...document.querySelector(${q(selector)}).options].map(option=>option.value)`);
  const index = choices.indexOf(value);
  must(index >= 0, "Unsupported keyboard review filter target: " + kind + "/" + value);
  await tabTo(client, selector);
  await key(client, "Home");
  for (let i = 0; i < index; i++) await key(client, "ArrowDown");
  await waitExpression(client,
    `contextLexicon.state.progress.qualityFilters[${q(kind)}] === ${q(value)} &&
      document.activeElement.matches(${q(selector)}) &&
      document.querySelector(${q(selector)}).value === ${q(value)}`,
    "review-filter selection and focus");
}

async function qualityFilterUiWorkflow(client, report, reportDirectory) {
  const quality = await evaluate(client, "qualityUiProbe.calls.at(-1).result.quality");
  const questionKind = "questionReviewCandidates", prereqKind = "prerequisites";
  const beforeCalls = await evaluate(client, "qualityUiProbe.calls.length");
  const questionReason = "low-construction-confidence";
  const questionRows = quality.questionReviewCandidates.filter(row => row.reasons.includes(questionReason));
  must(questionRows.length > 0, "Quality review fixture lacks filtered construction-confidence rows");

  await selectQualityReviewFilter(client, questionKind, questionReason);
  const questionTable = await assertQualityTables(client);
  must(questionTable.pages[questionKind].page === 0 &&
    questionTable.pages[questionKind].total === questionRows.length,
    "Filtered question rows or page reset differ from the loaded quality result");
  must(await evaluate(client, `document.querySelector(".progress-quality-results").textContent.includes(
    ${q(String(quality.questionReviewSummary.candidates) + " total candidates in the unfiltered summary")})`),
    "Question review filter hid the complete unfiltered summary count");
  await screenshot(client, reportDirectory, "progress-quality-filtered-questions",
    '.progress-quality-output [aria-label="Question quality review table"]');

  // Follow an exact canonical ID rather than searching by a potentially
  // ambiguous or hostile label. Returning does not reread quality evidence.
  const linkSelector = '.progress-quality-output [aria-label="Question quality review table"] tbody tr:first-child td:nth-child(2) a';
  const targetId = questionRows[0].nodeId;
  const expectedLink = "#/dictionary?node=" + encodeURIComponent(targetId);
  const href = await evaluate(client, `document.querySelector(${q(linkSelector)})?.getAttribute("href")`);
  must(href === expectedLink, "Quality review Dictionary link lost canonical ID identity");
  await press(client, linkSelector);
  await waitExpression(client,
    `location.hash === ${q(expectedLink)} && document.querySelector("h1")?.textContent === "Dictionary" &&
      document.querySelector(".sticky-panel code")?.textContent === ${q(targetId)}`,
    "exact canonical-ID Dictionary drilldown");
  await press(client, '[data-route="progress"]');
  await progressReady(client);
  must(await evaluate(client, `contextLexicon.state.progress.qualityFilters.questionReviewCandidates ===
    ${q(questionReason)} && Boolean(document.querySelector(".progress-quality-results"))`),
    "Returning from Dictionary lost the loaded local quality review");
  await assertQualityTables(client);

  const preferred = [
    "dependent-ready-prerequisite-gap", "prerequisite-unavailable",
    "both-not-ready", "prerequisite-ready-dependent-not-ready", "both-ready"
  ];
  const classification = preferred.find(value =>
    quality.prerequisites.some(row => row.classification === value));
  must(Boolean(classification), "Quality fixture lacks a prerequisite classification to filter");
  const matchingPrereqs = quality.prerequisites.filter(row => row.classification === classification);
  await selectQualityReviewFilter(client, prereqKind, classification);
  const prereqTable = await assertQualityTables(client);
  must(prereqTable.pages[prereqKind].page === 0 &&
    prereqTable.pages[prereqKind].total === matchingPrereqs.length,
    "Filtered prerequisite rows differ from repository result");
  must(await evaluate(client, `document.querySelector(".progress-quality-results").textContent.includes(
    ${q(String(quality.prerequisiteSummary.relationships) + " total relationships in the unfiltered summary")})`),
    "Prerequisite filter hid the complete unfiltered relationship count");
  await screenshot(client, reportDirectory, "progress-quality-filtered-prerequisites",
    '.progress-quality-output [aria-label="Prerequisite quality review table"]');

  // Reset both filters by keyboard; the original sorted 25-row pages return.
  await selectQualityReviewFilter(client, questionKind, "all");
  await selectQualityReviewFilter(client, prereqKind, "all");
  const reset = await assertQualityTables(client);
  must(reset.pages[questionKind].total === quality.questionReviewCandidates.length &&
    reset.pages[prereqKind].total === quality.prerequisites.length &&
    reset.pages[questionKind].page === 0 && reset.pages[prereqKind].page === 0,
    "Resetting local detail filters did not restore the unfiltered, first-page view");
  must(await evaluate(client, "qualityUiProbe.calls.length") === beforeCalls,
    "Client-side filtering, deep-link navigation or return refetched quality evidence");
  must(await evaluate(client,
    "qualityUiProbe.rawReads === 0 && qualityUiProbe.fullReads === 0"),
    "Quality filtering attempted raw-source/full-store reads");

  return { questionReason, matchingQuestions:questionRows.length,
    classification, matchingPrerequisites:matchingPrereqs.length,
    keyboardFilterAndFocus:true, detailPaginationReset:true,
    exactCanonicalIdDeepLink:true, retainedStateOnReturn:true,
    unfilteredSummaries:true, noQualityRefetch:true,
    noRawSourceReads:true, noFullStoreReads:true };
}

async function qualityUiWorkflow(client, report, reportDirectory) {
  const controls=await evaluate(client,`(() => {const form=document.querySelector(${q(qualityForm)}); return {lookback:form.elements.qualityLookback.value,visible:form.getClientRects().length>0};})()`);
  must(controls.visible&&controls.lookback==="90","Quality panel defaults differ");

  const first=await qualityRequest(client),tables=await assertQualityTables(client),quality=first.result.quality;
  must(quality.processing.repeatDeliveries>0,"Quality fixture requires repeat-delivery evidence");
  must(quality.questionReviewCandidates.length>25&&quality.prerequisites.length>25,"Quality fixture requires both local pagination paths");
  must(quality.questionReviewCandidates.some(row=>row.reasons.includes("low-construction-confidence")),"Quality fixture lacks question-construction review signal");
  must(quality.prerequisites.some(row=>JSON.stringify(row.sources)===JSON.stringify(["definition","graph"])),"Quality fixture lacks deduplicated definition+graph prerequisite source");
  const requests=[first.request],pagination=[];

  for(const keyName of ["questionReviewCandidates","prerequisites"]){
    const total=quality[keyName].length,before=await evaluate(client,"qualityUiProbe.calls.length");
    await press(client,`[data-progress-quality-page="next:${keyName}"]`);
    await waitExpression(client,`contextLexicon.state.progress.qualityPages.${keyName}===1 && document.activeElement.id==='progress-quality-title'`,"next quality page and focus");
    const next=await assertQualityTables(client);
    must(next.pages[keyName].page===1,"Quality page did not advance: "+keyName);
    await key(client,"Tab");
    must(await evaluate(client,`Boolean(document.activeElement.closest('[aria-labelledby="progress-quality-title"]'))&&document.activeElement.matches('select,input,button,[tabindex="0"]')`),"Quality pagination focus is unusable");
    await press(client,`[data-progress-quality-page="prev:${keyName}"]`);
    await waitExpression(client,`contextLexicon.state.progress.qualityPages.${keyName}===0 && document.activeElement.id==='progress-quality-title'`,"previous quality page and focus");
    await assertQualityTables(client);
    must(await evaluate(client,"qualityUiProbe.calls.length")===before,"In-memory quality pagination reissued the repository query");
    pagination.push({key:keyName,total,pageSize:25,noRefetch:true,usableFocus:true});
  }

  const filterAndDrilldown = await qualityFilterUiWorkflow(client, report, reportDirectory);

  for(const lookback of ["30","365","all"]){
    await selectQualityLookback(client,lookback);
    const result=await qualityRequest(client,{lookback});
    requests.push(result.request);
    if(lookback==="30") must(result.result.quality.processing.states.length===0,"Thirty-day quality fixture requires the empty processing-state case");
    await assertQualityTables(client);
  }
  await selectQualityLookback(client,"90");
  const loaded=await qualityRequest(client),sourceBefore=await evaluate(client,`(${sourceDigest.toString()})()`);
  const generation=await activeGeneration(client);
  await evaluate(client,`(${installProbe.toString()})(); progressProbe.hold=true; true`);
  await press(client,'.progress-workspace '+action("rebuild"));
  await waitExpression(client,"progressProbe.paused","quality cancellation checkpoint");
  await press(client,action("cancel")); await evaluate(client,"progressProbe.release(); true"); await rebuilt(client);
  must(await activeGeneration(client)===generation&&JSON.stringify(await evaluate(client,"contextLexicon.state.progress.quality"))===JSON.stringify(loaded.result.quality),
    "Cancellation changed loaded quality source/results");
  must((await evaluate(client,`(${sourceDigest.toString()})()`)).hash===sourceBefore.hash,"Cancellation changed quality source evidence");
  must(JSON.stringify((await qualityRequest(client)).result)===JSON.stringify(loaded.result),"Cancellation changed quality query result");

  await evaluate(client,`(async()=>{const db=contextLexicon.repository.database,head=(await db.page("progressHeads",{limit:1})).records[0];
    globalThis.qualityMarkerFixture=await db.getByIndex("progressRows","generationKey",[head.generationId,"quality-meta","complete"]);
    await db.delete("progressRows",qualityMarkerFixture.id);})()`);
  await qualityRequest(client,{status:"quality-unavailable"});
  must(await evaluate(client,'document.querySelector(".progress-quality-output").textContent.includes("Quality review needs one fresh rebuild")&&!document.querySelector(".progress-quality-output table")'),
    "Legacy quality generation lacks rebuild guidance or returned partial results");
  await evaluate(client,'contextLexicon.repository.database.put("progressRows",qualityMarkerFixture)');
  await qualityRequest(client);

  await press(client,'.progress-workspace '+action("rebuild")); await rebuilt(client);
  must(await activeGeneration(client)!==generation&&await evaluate(client,'!contextLexicon.state.progress.quality&&!document.querySelector(".progress-quality-results")'),
    "Promotion retained loaded quality results");
  await qualityRequest(client); await assertQualityTables(client);

  const statuses=await evaluate(client,"qualityUiProbe.statuses");
  must(statuses.some(s=>s.text.includes("Running"))&&statuses.every(s=>!s.tables&&s.text.length<=100),"Quality live announcements are missing or excessively verbose");
  await screenshot(client,reportDirectory,"progress-quality-tables",'.progress-quality-output');
  report.checks.qualityUi={
    defaults:controls,requests,exactlyOneRequestPerSubmission:true,generationAnchored:true,summaryThresholdsExact:true,
    semanticTableFamilies:tables.semantics.length,exactTableCells:true,exactSummaryCards:true,pagination,
    repeatDeliveryExercised:true,questionReviewExercised:true,prerequisiteDedupExercised:true,
    keyboardFilterAndSubmit:true,filterAndDrilldown,legacyRebuildGuidance:true,cancellationPreservedSourcesAndResults:true,
    promotionClearedResults:true,hostileTextEscaped:true,conciseStatusAnnouncements:true,
    rawSourceReads:await evaluate(client,"qualityUiProbe.rawReads"),fullStoreReads:await evaluate(client,"qualityUiProbe.fullReads")
  };
}


async function installTimeProbe() {
  if (globalThis.timeUiProbe) return;
  const repo = contextLexicon.repository.progress, db = repo.database;
  const probe = globalThis.timeUiProbe = {
    calls:[], rawReads:0, fullReads:0, statuses:[], active:false,
    maximumPageVisits:0, hold:false, paused:false
  };
  const run = db.runTransaction.bind(db), getTimePreview = repo.getTimePreview.bind(repo);
  db.runTransaction = (names, callback, options) => run(names, tx => {
    if (!probe.active) return callback(tx);
    const check = name => {
      if (!["progressRows","progressHeads","progressPolicies","progressMeta"].includes(name)) {
        probe.rawReads++; throw new Error("Time UI query attempted a raw source read: " + name);
      }
    };
    return callback({ ...tx,
      get: (name, ...args) => { check(name); return tx.get(name, ...args); },
      getByIndex: (name, ...args) => { check(name); return tx.getByIndex(name, ...args); },
      page: async (name, options) => {
        check(name);
        if (name !== "progressRows" || !["generationKind","generationSource"].includes(options.index) || options.limit > 250)
          throw new Error("Time UI query escaped bounded Progress indexes");
        const result = await tx.page(name, options);
        probe.maximumPageVisits = Math.max(probe.maximumPageVisits, result.visited);
        if (result.visited > 250) throw new Error("Time UI query exceeded 250 cursor visits");
        return result;
      },
      count: (name, ...args) => { check(name); return tx.count(name, ...args); },
      getAll: name => { probe.fullReads++; throw new Error("Time UI query attempted full-store read: " + name); }
    });
  }, options);
  repo.getTimePreview = async request => {
    const call = { request: structuredClone(request) }; probe.calls.push(call); probe.active = true;
    try {
      call.result = await getTimePreview(request);
      // Delay only the completed read, not IndexedDB itself, to exercise the
      // visible busy/keyboard guard without manufacturing a query result.
      if (probe.hold) {
        probe.hold = false; probe.paused = true;
        await new Promise(resolve => {
          probe.release = () => { probe.paused = false; resolve(); };
        });
      }
      return call.result;
    } finally { probe.active = false; }
  };
  new MutationObserver(() => {
    const status = document.querySelector("#progress-time-status");
    if (status && probe.statuses.at(-1)?.text !== status.textContent)
      probe.statuses.push({text:status.textContent,tables:status.querySelectorAll("table").length});
  }).observe(document.body,{subtree:true,childList:true,characterData:true});
}

async function timeRequest(client, {status="ready"}={}) {
  await evaluate(client, `(${installTimeProbe.toString()})()`);
  const before = await evaluate(client,`(async()=>{
    const s=(await contextLexicon.repository.progress.getSummary()).summary;
    const form=document.querySelector("${timeForm}");
    return {generatedAt:s.generatedAt,zone:form.elements.timeZone.value,
      hour:Number(form.elements.dayBoundaryHour.value),
      grace:Number(form.elements.graceDaysPerRun.value)};
  })()`);
  const callsBefore=await evaluate(client,"timeUiProbe.calls.length"),networkStart=client.events.length;
  await press(client,timeForm+' button[type="submit"]');
  await waitExpression(client,`timeUiProbe.calls.length > ${callsBefore} && !contextLexicon.state.progress.timeRunning &&
    document.activeElement.matches('${timeForm} select')`,"time preview completed and select focus restored");
  const calls=await evaluate(client,`timeUiProbe.calls.slice(${callsBefore})`);
  must(calls.length===1,"Each keyboard time preview submission must call getTimePreview exactly once");
  const expected={schemaVersion:"context-lexicon.progress-time-request/1.0",learnerProfileId:"learner:default",
    generatedAt:before.generatedAt,timeZone:before.zone,dayBoundaryHour:before.hour,graceDaysPerRun:before.grace};
  must(JSON.stringify(calls[0].request)===JSON.stringify(expected),"Time preview request differs from selected IANA/boundary/grace and frozen generation clock");
  must(calls[0].result.status===status,"Unexpected time-preview result status: "+calls[0].result.status);
  must(await evaluate(client,"timeUiProbe.rawReads === 0 && timeUiProbe.fullReads === 0 && timeUiProbe.maximumPageVisits <= 250"),
    "Time UI queried raw source/full history or breached indexed-page limit");
  const fetches=client.events.slice(networkStart).filter(e=>e.method==="Network.requestWillBeSent"&&["Fetch","XHR"].includes(e.params.type));
  must(!fetches.length,"Time UI preview submission attempted Fetch/XHR");
  return calls[0];
}

async function timeTableSnapshot() {
  const { formatNumber } = await import("/src/ui/components.js");
  const { progressDayLabel } = await import("/src/features/progress.js");
  const result = timeUiProbe.calls.at(-1).result.time;
  const label = v=>String(v??"").replaceAll("-"," ").replace(/\b\w/g,c=>c.toUpperCase());
  const cells = row=>[formatNumber(row.evidenceDays),formatNumber(row.currentActiveDays),formatNumber(row.currentSpanDays),
    formatNumber(row.currentGraceDaysUsed),formatNumber(row.bestActiveDays),formatNumber(row.bestSpanDays),
    formatNumber(row.bestGraceDaysUsed),label(row.currentState),progressDayLabel(row.lastActiveDaySerial)];
  const page=contextLexicon.state.progress.timePageIndex??0;
  const nodes=new Map(contextLexicon.snapshot.nodes.map(node=>[node.id,node]));
  const expected = [
    result.activityStreaks.map(row=>[label(row.kind),...cells(row)]),
    result.domainStreaks.slice(page*25,(page+1)*25).map(row=>[nodes.get(row.domainNodeId)?.canonicalLabel??row.domainNodeId,...cells(row)])
  ];
  if(!expected[1].length) expected[1]=[["No accepted domain memberships in this preview."]];
  const tables=[...document.querySelectorAll(".progress-time-output table")];
  const actual=tables.map(t=>[...t.tBodies[0].rows].map(r=>[...r.querySelectorAll("th,td")].map(cell=>cell.textContent.trim())));
  const semantics=tables.map(t=>({caption:t.caption?.textContent.trim(),columns:[...t.tHead.querySelectorAll("th")].every(h=>h.scope==="col"),
    rows:[...t.tBodies[0].rows].every(r=>Boolean(r.querySelector("th[scope=row]"))),insideStatus:Boolean(t.closest('[role="status"]'))}));
  const metrics=[...document.querySelectorAll(".progress-time-results .progress-metric")].map(e=>({
    name:e.querySelector("span")?.textContent,value:e.querySelector("strong")?.textContent}));
  const expectedMetrics=[
    {name:"Current domains",value:formatNumber(result.domainSummary.domains)},
    {name:"Domains with evidence",value:formatNumber(result.domainSummary.withActivity)},
    {name:"Current domain streaks",value:formatNumber(result.domainSummary.current)}
  ];
  const status=document.querySelector("#progress-time-status");
  return {expected,actual,semantics,metrics,expectedMetrics,
    live:{role:status?.getAttribute("role"),aria:status?.getAttribute("aria-live"),children:status?.children.length,text:status?.textContent},
    hasWarning:result.warnings.length===0 || document.querySelector(".progress-time-results")?.textContent.includes("not historical graph topology"),
    clockMatches:(()=>{
      const text=document.querySelector(".progress-time-results")?.textContent??"";
      const offset=result.clock.utcOffsetMinutes,minutes=Math.abs(offset);
      const suffix="UTC"+(offset<0?"-":"+")+String(Math.floor(minutes/60)).padStart(2,"0")+":"+String(minutes%60).padStart(2,"0");
      return [result.request.timeZone,suffix,progressDayLabel(result.clock.currentDaySerial),
        "boundary "+formatNumber(result.request.dayBoundaryHour)+":00",
        "grace "+formatNumber(result.request.graceDaysPerRun)].every(value=>text.includes(value));
    })(),
    noMarkup:!document.querySelector(".progress-time-results img"),
    graceDisclosure:document.querySelector(".progress-time-results")?.textContent.includes("never creates evidence, XP"),
    clockDisclosure:document.querySelector(".progress-time-results")?.textContent.includes(result.request.generatedAt),
    truncated:result.domainStreaksTruncated,
    page};
}

async function assertTimeTables(client) {
  const snap=await evaluate(client,`(${timeTableSnapshot.toString()})()`);
  must(JSON.stringify(snap.actual)===JSON.stringify(snap.expected),"Time preview rendered streak table cells differ from authoritative query result");
  must(snap.semantics.length===2&&snap.semantics.every(x=>x.caption&&x.columns&&x.rows&&!x.insideStatus),
    "Time tables lack captions/headers or are inside a live region");
  must(JSON.stringify(snap.metrics)===JSON.stringify(snap.expectedMetrics),"Time domain summary cards differ from authoritative counts");
  must(snap.live.role==="status"&&snap.live.aria==="polite"&&snap.live.children===0&&snap.live.text.length<100,
    "Time preview live announcement is not concise plain status text");
  must(snap.hasWarning&&snap.graceDisclosure&&snap.clockDisclosure&&snap.clockMatches&&snap.noMarkup,
    "Time preview omitted provenance/grace/UTC disclosure or executed hostile markup");
  return snap;
}

async function timeUiWorkflow(client,report,reportDirectory) {
  const controls=await evaluate(client,`(()=>{
    const form=document.querySelector("${timeForm}");
    return {visible:Boolean(form?.getClientRects().length),zone:form.elements.timeZone.value,
      hour:form.elements.dayBoundaryHour.value,grace:form.elements.graceDaysPerRun.value,
      hasChicago:Boolean(form.querySelector('[value="America/Chicago"]'))};
  })()`);
  must(controls.visible&&controls.hasChicago&&controls.hour==="4"&&controls.grace==="0",
    "Read-only time form does not inherit safe timezone/boundary and opt-in grace defaults");
  const sourceBefore=await evaluate(client,`(${sourceDigest.toString()})()`);
  const policyBefore=await analysisSnapshot(client);
  const beforeLedger=await evaluate(client,`(async()=>{
    const d=contextLexicon.repository.database;
    return {xp:await d.getAll("xpLedger"),records:await d.getAll("personalRecords"),policy:await d.getAll("progressPolicies")};
  })()`);
  must(await evaluate(client,'!contextLexicon.state.progress.timePreview && !document.querySelector(".progress-time-results")'),
    "Time preview must not auto-execute on route load");
  const first=await timeRequest(client),tables=await assertTimeTables(client),time=first.result.time;
  must(time.activityStreaks.length===4&&time.domainStreaks.length>25,
    "Time fixture lacks four activities and >25 domain pages");
  must(time.warnings.includes("PROGRESS_TIME_CURRENT_DOMAIN_MEMBERSHIP"),
    "Time preview must disclose current-only domain membership");
  const requests=[first.request],pagination=[];
  const callCount=await evaluate(client,"timeUiProbe.calls.length");
  await press(client,'[data-progress-time-page="next"]');
  await waitExpression(client,"contextLexicon.state.progress.timePageIndex===1 && document.activeElement.id==='progress-time-title'",
    "next time domain page and accessible fallback focus");
  const next=await assertTimeTables(client);
  must(next.page===1,"Time page did not advance");
  await key(client,"Tab");
  must(await evaluate(client,`Boolean(document.activeElement.closest('[aria-labelledby="progress-time-title"]')) &&
    document.activeElement.matches('select,input,button,[tabindex="0"]')`),"Time pagination fallback did not leave a usable keyboard target");
  await press(client,'[data-progress-time-page="prev"]');
  await waitExpression(client,"contextLexicon.state.progress.timePageIndex===0 && document.activeElement.id==='progress-time-title'",
    "previous time domain page and accessible focus");
  await assertTimeTables(client);
  must(await evaluate(client,"timeUiProbe.calls.length")===callCount,"Time paging reissued the repository query");
  pagination.push({rows:time.domainStreaks.length,pageSize:25,focusRestored:true,noRefetch:true});

  // A user can dismiss an expensive completed preview without touching saved
  // analytics or reissuing a query. Focus must return to a usable form control.
  const beforeClearCount=await evaluate(client,"timeUiProbe.calls.length");
  await press(client,'[data-action="progress-time-clear"]');
  await waitExpression(client,`!contextLexicon.state.progress.timePreview &&
    !document.querySelector(".progress-time-results") &&
    document.activeElement.matches('${timeForm} [name="timeZone"]')`,
    "read-only time preview dismissal and focus");
  must(await evaluate(client,"timeUiProbe.calls.length")===beforeClearCount,
    "Clearing a time preview reissued its repository query");
  must(await evaluate(client,`document.querySelector('[data-action="progress-time-clear"]').disabled &&
    document.querySelector('#progress-time-status').textContent.includes('saved policy and learning evidence are unchanged')`),
    "Clearing a time preview failed to preserve safe status");
  await timeRequest(client); await assertTimeTables(client);

  // Hold a *completed* real time query to check the visually disabled UI.
  const otherAnalysisBefore=await evaluate(client, `({
    diagnostic:diagnosticUiProbe.calls.length,
    comparison:comparisonUiProbe.calls.length,
    quality:qualityUiProbe.calls.length
  })`);
  await evaluate(client,"timeUiProbe.hold=true; true");
  await press(client,timeForm+' button[type="submit"]');
  await waitExpression(client,`timeUiProbe.paused && contextLexicon.state.progress.timeRunning &&
    [...document.querySelectorAll('#progress-time-form select, #progress-time-form button')].every(node=>node.disabled) &&
    [...document.querySelectorAll('.progress-workspace button, .progress-workspace select, .progress-workspace input')].every(node=>node.disabled) &&
    document.querySelector('#progress-time-form').getAttribute('aria-busy') === 'true' &&
    document.querySelector('#progress-time-status').textContent.includes('Evaluating')`,
    "time preview holds visibly disabled controls and announces busy state");
  const blocked=await evaluate(client,`(()=>{
    for(const id of ['progress-diagnostics-form','progress-comparison-form','progress-quality-form']){
      document.getElementById(id).dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
    }
    return {
      busy:contextLexicon.state.progress.timeRunning,
      calls:{diagnostic:diagnosticUiProbe.calls.length,
        comparison:comparisonUiProbe.calls.length,quality:qualityUiProbe.calls.length}
    };
  })()`);
  must(blocked.busy && JSON.stringify(blocked.calls)===JSON.stringify(otherAnalysisBefore),
    "Time preview allowed an overlapping analysis while awaiting its result");
  await evaluate(client,"timeUiProbe.release(); true");
  await waitExpression(client,`!contextLexicon.state.progress.timeRunning &&
    document.activeElement.matches('${timeForm} select') &&
    [...document.querySelectorAll('#progress-time-form select, #progress-time-form button')].every(node=>!node.disabled)`,
    "time preview releases disabled form and restores focus");
  await assertTimeTables(client);

  await tabTo(client,timeForm+' [name="timeZone"]');await key(client,"Home");await key(client,"ArrowDown");
  await tabTo(client,timeForm+' [name="dayBoundaryHour"]');await key(client,"Home");
  for(let i=0;i<6;i++)await key(client,"ArrowDown");
  await tabTo(client,timeForm+' [name="graceDaysPerRun"]');await key(client,"End");
  must(await evaluate(client,'!contextLexicon.state.progress.timePreview && !document.querySelector(".progress-time-results")'),
    "Changed preview controls retained results for the prior policy");
  const altered=await timeRequest(client);
  must(altered.request.dayBoundaryHour===6&&altered.request.graceDaysPerRun===1&&altered.request.timeZone!==first.request.timeZone,
    "Keyboard controls did not update the hypothetical timezone/grace policy");
  await assertTimeTables(client);requests.push(altered.request);

  await evaluate(client,`(async()=>{
    const db=contextLexicon.repository.database,head=(await db.page("progressHeads",{limit:1})).records[0];
    globalThis.timeMarkerFixture=await db.getByIndex("progressRows","generationKey",[head.generationId,"time-meta","complete"]);
    await db.delete("progressRows",timeMarkerFixture.id);
  })()`);
  await timeRequest(client,{status:"time-unavailable"});
  must(await evaluate(client,'document.querySelector(".progress-time-output").textContent.includes("Time preview needs one fresh rebuild") && !document.querySelector(".progress-time-output table")'),
    "Missing time completion marker incorrectly allowed a partial/legacy preview");
  await evaluate(client,'contextLexicon.repository.database.put("progressRows",timeMarkerFixture)');
  const restored=await timeRequest(client);await assertTimeTables(client);

  const generation=await activeGeneration(client);
  await evaluate(client,`(${installProbe.toString()})(); progressProbe.hold=true; true`);
  await press(client,'.progress-workspace '+action("rebuild"));
  await waitExpression(client,"progressProbe.paused","time preview cancellation barrier");
  await press(client,action("cancel"));await evaluate(client,"progressProbe.release(); true");await rebuilt(client);
  must(await activeGeneration(client)===generation &&
    JSON.stringify(await evaluate(client,"contextLexicon.state.progress.timePreview"))===JSON.stringify(restored.result.time),
    "Cancelling a pending rebuild changed a valid loaded time preview");
  must((await evaluate(client,`(${sourceDigest.toString()})()`)).hash===sourceBefore.hash,
    "Read-only time query/cancellation changed canonical source evidence");
  must(JSON.stringify(await evaluate(client,`(async()=>{
    const d=contextLexicon.repository.database;
    return {xp:await d.getAll("xpLedger"),records:await d.getAll("personalRecords"),policy:await d.getAll("progressPolicies")};
  })()`))===JSON.stringify(beforeLedger),"Time preview changed immutable earned ledger, records or policy");
  const policyAfter=await analysisSnapshot(client);
  must(JSON.stringify(policyBefore.policy)===JSON.stringify(policyAfter.policy) &&
    JSON.stringify(policyBefore.settings)===JSON.stringify(policyAfter.settings),
    "Time preview unexpectedly mutated the persisted fixed-offset policy");

  await press(client,'.progress-workspace '+action("rebuild"));await rebuilt(client);
  must(await activeGeneration(client)!==generation &&
    await evaluate(client,'!contextLexicon.state.progress.timePreview && !document.querySelector(".progress-time-results")'),
    "Promotion did not invalidate prior-generation time preview");
  await timeRequest(client);await assertTimeTables(client);

  const statuses=await evaluate(client,"timeUiProbe.statuses");
  must(statuses.some(row=>row.text.includes("Evaluating"))&&statuses.every(row=>!row.tables&&row.text.length<=100),
    "Time preview running/status announcements were missing or overly verbose");
  await screenshot(client,reportDirectory,"progress-time-streak-tables",'.progress-time-output');
  report.checks.timeUi={defaults:controls,requests,exactlyOneRequestPerSubmission:true,
    frozenClock:true,keyboardOnlyHypotheticalControls:true,domainPagination:pagination,
    exactTableCells:tables.semantics.length,completeDomainCounts:true,graceVsActivityDisclosure:true,
    currentTopologyWarning:true,missingMarkerFailClosed:true,cancellationPreservedTimeAndSources:true,
    promotionClearedResults:true,noEarnedXpMutation:true,hostileDomainLabelsInert:true,
    statusAnnouncements:true,clearPreviewNoRefetch:true,
    visibleBusyGuard:true,noConcurrentAnalysis:true,
    rawSourceReads:await evaluate(client,"timeUiProbe.rawReads"),
    fullStoreReads:await evaluate(client,"timeUiProbe.fullReads"),
    maximumPageVisits:await evaluate(client,"timeUiProbe.maximumPageVisits")};
}

async function diagnosticUiWorkflow(client, report, reportDirectory) {
  // A second real Practice session provides a tested calibration sample without
  // manufacturing a familiarity projection or changing earlier fixture assertions.
  const evidence = await evaluate(client, `(async () => {
    const repo = contextLexicon.repository;
    const firstAnswer = await repo.database.get("practiceAnswers", "progress-ui-answer:0");
    let time = Date.parse(firstAnswer.answeredAt) + 89 * 86400000;
    repo.practice.clock = repo.progress.clock = () => new Date(time).toISOString();
    const nodeId = (await repo.database.get("questionBank", "practice:q:0")).nodeId;
    let session = await repo.practice.createSession({ id: "progress-diagnostic-session", size: 5, seed: "progress-diagnostic", selection: {kind:"node",value:nodeId} });
    for (let i = 0; i < 5; i++) {
      time += 2000;
      session = (await repo.practice.commitAnswer({ sessionId: session.id, expectedIndex: i, expectedRevision: session.revision,
        id: "progress-diagnostic-answer:" + i, action: "answer", selectedOptionIds: ["same"], confidence: null })).session;
    }
    time += 10000;
    return (await repo.database.page("practiceProjections", {limit:1})).records[0].evidenceStatus;
  })()`);
  must(evidence === "tested", "Real Practice fixture did not provide a tested calibration sample");
  await press(client, '.progress-workspace ' + action("rebuild")); await rebuilt(client);
  const controls = await evaluate(client, `(() => {const form=document.querySelector(${q(diagnosticForm)}); return {
    lookback:form.elements.lookback.value, minimum:form.elements.minimumCalibrationSamples.valueAsNumber,
    dimensions:[...form.querySelectorAll('input[type=checkbox]:checked')].map(e=>e.value), visible:form.getClientRects().length>0};})()`);
  must(controls.visible && controls.lookback === "90" && controls.minimum === 5 && JSON.stringify(controls.dimensions) === JSON.stringify(diagnosticDimensions), "Diagnostic panel defaults differ");
  const first = await diagnosticRequest(client), tables = await assertDiagnosticTables(client);
  must(tables.semantics.length === 7 && tables.calibration.sampleSize > 0 && tables.calibration.sampleSize < 5, "All diagnostic table families and insufficient-data calibration fixture are required");
  const requests = [first.request];
  const pagination = [];
  for (const kind of ["domains", "personalTags", "canonicalTags"]) {
    const total = first.result.diagnostics[kind].length;
    must(total > 25 && total <= 50, "Diagnostic pagination fixture needs more than 25 groups");
    const before = await evaluate(client, "diagnosticUiProbe.calls.length");
    await press(client, `[data-progress-diagnostic-page="next:${kind}"]`);
    await waitExpression(client, `contextLexicon.state.progress.diagnosticPages.${kind} === 1 && document.querySelector('[data-progress-diagnostic-page="next:${kind}"]').disabled && document.activeElement.id === 'progress-diagnostics-title'`, "next diagnostic group page and focus");
    const last = await assertDiagnosticTables(client);
    must(last.pages[kind].page === 1 && await evaluate(client, 'document.activeElement.id === "progress-diagnostics-title" || Boolean(document.activeElement.dataset.progressDiagnosticPage)'), "Diagnostic pagination lost focus");
    await key(client, "Tab");
    must(await evaluate(client, `Boolean(document.activeElement.closest('[aria-labelledby="progress-diagnostics-title"]')) && document.activeElement.matches('select,input,button,[tabindex="0"]')`), "Diagnostic pagination focus is unusable after rerender");
    await press(client, `[data-progress-diagnostic-page="prev:${kind}"]`);
    await waitExpression(client, `contextLexicon.state.progress.diagnosticPages.${kind} === 0 && document.querySelector('[data-progress-diagnostic-page="prev:${kind}"]').disabled && document.activeElement.id === 'progress-diagnostics-title'`, "previous diagnostic group page and focus");
    await assertDiagnosticTables(client);
    must(await evaluate(client, "diagnosticUiProbe.calls.length") === before, "In-memory diagnostic pagination reissued the query");
    pagination.push({ kind, total, firstRows:25, lastRows:total-25, exactRows:true, usableFocus:true, noRefetch:true });
  }
  await selectDiagnosticDimensions(client, []);
  requests.push((await diagnosticRequest(client, {dimensions:[]})).request);
  must((await assertDiagnosticTables(client)).semantics.length === 0, "Unrequested grouped tables remain visible");
  const subset = ["domain", "practice-mode"];
  await selectDiagnosticDimensions(client, subset);
  requests.push((await diagnosticRequest(client, {dimensions:subset})).request);
  const selected = await assertDiagnosticTables(client);
  must(Object.keys(selected.actual).every(name => ["Domains table", "Practice mode diagnostics table", "Calibration groups table"].includes(name)), "Unrelated grouped tables remain after dimension selection");
  await typeValue(client, diagnosticForm + ' [name="minimumCalibrationSamples"]', "6");
  for (const lookback of ["30", "365", "all"]) {
    await selectDiagnosticLookback(client, lookback);
    requests.push((await diagnosticRequest(client, {lookback, dimensions:subset, minimum:6})).request);
    await assertDiagnosticTables(client);
  }
  await selectDiagnosticLookback(client, "90"); await selectDiagnosticDimensions(client, diagnosticDimensions);
  await typeValue(client, diagnosticForm + ' [name="minimumCalibrationSamples"]', "5");
  const loaded = await diagnosticRequest(client), sourceBefore = await evaluate(client, `(${sourceDigest.toString()})()`);
  const generation = await activeGeneration(client);
  await evaluate(client, `(${installProbe.toString()})(); progressProbe.hold = true; true`);
  await press(client, '.progress-workspace ' + action("rebuild"));
  await waitExpression(client, "progressProbe.paused", "diagnostic cancellation checkpoint");
  await press(client, action("cancel")); await evaluate(client, "progressProbe.release(); true"); await rebuilt(client);
  must(await activeGeneration(client) === generation && JSON.stringify(await evaluate(client, "contextLexicon.state.progress.diagnostics")) === JSON.stringify(loaded.result.diagnostics), "Cancellation changed loaded diagnostic source/results");
  must((await evaluate(client, `(${sourceDigest.toString()})()`)).hash === sourceBefore.hash, "Cancellation changed diagnostic source evidence");
  must(JSON.stringify((await diagnosticRequest(client)).result) === JSON.stringify(loaded.result), "Cancellation changed diagnostic query results");
  await evaluate(client, `(async () => {
    const db=contextLexicon.repository.database, head=(await db.page("progressHeads",{limit:1})).records[0];
    globalThis.diagnosticMarkerFixture=await db.getByIndex("progressRows","generationKey",[head.generationId,"diagnostic-meta","complete"]);
    await db.delete("progressRows",diagnosticMarkerFixture.id);
  })()`);
  await diagnosticRequest(client, {status:"diagnostics-unavailable"});
  must(await evaluate(client, 'document.querySelector(".progress-diagnostics-output").textContent.includes("Diagnostics need one fresh rebuild") && !document.querySelector(".progress-diagnostics-output table")'), "Legacy generation lacks rebuild guidance or returned partial results");
  await evaluate(client, 'contextLexicon.repository.database.put("progressRows",diagnosticMarkerFixture)');
  await diagnosticRequest(client);
  await press(client, '.progress-workspace ' + action("rebuild")); await rebuilt(client);
  must(await activeGeneration(client) !== generation && await evaluate(client, '!contextLexicon.state.progress.diagnostics && !document.querySelector(".progress-diagnostic-results")'), "Promotion retained loaded diagnostic results");
  await diagnosticRequest(client); await assertDiagnosticTables(client);
  const statuses = await evaluate(client, "diagnosticUiProbe.statuses");
  must(statuses.some(s => s.text.includes("Running")) && statuses.every(s => !s.tables && s.text.length <= 100), "Diagnostic live announcements are missing or excessively verbose");
  await screenshot(client, reportDirectory, "progress-diagnostic-tables", '.progress-diagnostics-output');
  report.checks.diagnosticUi = { defaults:controls, requests, exactlyOneRequestPerSubmission:true, generationAnchored:true, summaryThresholdsExact:true,
    semanticTableFamilies:tables.semantics.length, calibrationSamples:tables.calibration.sampleSize, insufficientData:true, groupedCalibration:true,
    pagination, noDimensionsCalibrationOnly:true, selectedDimensionsOnly:true, keyboardFiltersAndSubmit:true,
    legacyRebuildGuidance:true, cancellationPreservedSourcesAndResults:true, promotionClearedResults:true, hostileTextEscaped:true, conciseStatusAnnouncements:true,
    rawSourceReads:await evaluate(client,"diagnosticUiProbe.rawReads"), fullStoreReads:await evaluate(client,"diagnosticUiProbe.fullReads") };
}

async function analysisThresholdWorkflow(client, report, reportDirectory) {
  const evidence = analysisControl("testedEvidenceThreshold"), target = analysisControl("readinessTargetLevel");
  const freshness = analysisControl("freshnessThreshold"), save = analysisForm + ' button[type="submit"]';
  const before = await analysisSnapshot(client), sourceBefore = await evaluate(client, `(${sourceDigest.toString()})()`);
  must(before.projection.status === "ready", "Threshold fixture must start with a ready projection");
  must(await evaluate(client, 'Boolean(contextLexicon.state.progress.diagnostics && document.querySelector(".progress-diagnostic-results"))'), "Threshold invalidation requires loaded diagnostic results");
  must(await evaluate(client, 'Boolean(contextLexicon.state.progress.comparison && document.querySelector(".progress-comparison-results"))'), "Threshold invalidation requires loaded comparison results");
  must(await evaluate(client, 'Boolean(contextLexicon.state.progress.quality && document.querySelector(".progress-quality-results"))'), "Threshold invalidation requires loaded quality-review results");
  must(await evaluate(client, 'Boolean(contextLexicon.state.progress.timePreview && document.querySelector(".progress-time-results"))'), "Threshold invalidation requires loaded time preview");
  must(before.settings.testedEvidenceThreshold === "tested" && before.settings.readinessTargetLevel === 3 && before.settings.freshnessThreshold === 0.7,
    "Default persisted analysis thresholds");
  must(JSON.stringify(before.controls) === JSON.stringify({ testedEvidenceThreshold:"tested", readinessTargetLevel:"3", freshnessThreshold:"0.7" }), "Default Analysis threshold controls");

  // Leave a real old-policy checkpoint idle through normal UI navigation.
  await evaluate(client, `(${installProbe.toString()})(); progressProbe.hold = true; true`);
  await press(client, '.progress-workspace ' + action("rebuild"));
  await waitExpression(client, "progressProbe.paused", "old-policy checkpoint");
  const oldJob = await evaluate(client, "contextLexicon.repository.progress.getPendingRebuild()");
  const oldGeneration = await activeGeneration(client);
  await press(client, '[data-route="dashboard"]');
  await waitExpression(client, 'Boolean(document.querySelector("#overview-progress-title"))', "threshold navigation interruption");
  await evaluate(client, "progressProbe.release(); true");
  await waitExpression(client, "!contextLexicon.state.progress.running", "old-policy rebuild idle");
  await press(client, '[data-route="progress"]'); await progressReady(client);
  must(await evaluate(client, `document.querySelector('.progress-workspace ${action("rebuild")}').textContent.includes('Resume rebuild')`), "Old-policy checkpoint is not resumable before save");

  await tabTo(client, evidence); await key(client, "End");
  await tabTo(client, target); await key(client, "Home");
  for (let i = 0; i < 4; i++) await key(client, "ArrowDown");
  await typeValue(client, freshness, "0.8");
  const expectedControls = { testedEvidenceThreshold:"validated", readinessTargetLevel:"4", freshnessThreshold:"0.8" };
  must(JSON.stringify((await analysisSnapshot(client)).controls) === JSON.stringify(expectedControls), "Keyboard threshold changes did not reach the controls");
  await press(client, save);
  await waitExpression(client, `document.activeElement?.matches(${q(analysisForm + " select, " + analysisForm + " input")}) && document.querySelector('[role=status]')?.textContent.includes('Projection status: Stale')`, "threshold save focus and stale state");
  const saved = await analysisSnapshot(client);
  const expectedSettings = { ...before.settings, testedEvidenceThreshold:"validated", readinessTargetLevel:4, freshnessThreshold:0.8 };
  must(JSON.stringify(saved.settings) === JSON.stringify(expectedSettings) && JSON.stringify(saved.policy.settings) === JSON.stringify(expectedSettings), "Saved policy thresholds or local-day settings differ");
  must(saved.policy.revision === before.policy.revision + 1, "Threshold save did not advance policy revision once");
  must(saved.projection.status === "stale" && saved.projection.summary === null && !await evaluate(client, 'Boolean(document.querySelector(".progress-summary"))'), "Old ready metrics remain usable after threshold save");
  must(await evaluate(client, '!contextLexicon.state.progress.diagnostics && !document.querySelector(".progress-diagnostic-results")'), "Threshold save retained loaded diagnostic results");
  report.checks.diagnosticUi.thresholdSaveClearedResults = true;
  must(await evaluate(client, '!contextLexicon.state.progress.comparison && !document.querySelector(".progress-comparison-results")'), "Threshold save retained loaded comparison results");
  report.checks.comparisonUi.thresholdSaveClearedResults = true;
  must(await evaluate(client, '!contextLexicon.state.progress.quality && !document.querySelector(".progress-quality-results")'), "Threshold save retained loaded quality results");
  report.checks.qualityUi.thresholdSaveClearedResults = true;
  must(await evaluate(client, '!contextLexicon.state.progress.timePreview && !document.querySelector(".progress-time-results")'), "Threshold save retained loaded time preview");
  report.checks.timeUi.thresholdSaveClearedResults = true;
  must(await activeGeneration(client) === oldGeneration, "Threshold save replaced the active generation before rebuilding");
  const retired = await evaluate(client, `(async () => {
    const repo = contextLexicon.repository.progress;
    const job = await repo.getRebuild(${q(oldJob.id)});
    const advanced = await repo.advanceRebuild(job.id);
    let promotionBlocked = false;
    try { await repo.promoteRebuild(job.id); } catch { promotionBlocked = true; }
    return { status:job.status, advancedStatus:advanced.status, promotionBlocked, pending:await repo.getPendingRebuild() };
  })()`);
  must(retired.status === "cancelled" && retired.advancedStatus === "cancelled" && retired.promotionBlocked && retired.pending === null, "Old-policy checkpoint remains usable after threshold save");
  must(sourceBefore.hash === (await evaluate(client, `(${sourceDigest.toString()})()`)).hash, "Threshold save mutated Dictionary/Practice/canonical evidence");
  must(await evaluate(client, 'document.querySelector(".toast-region")?.textContent.includes("Analysis thresholds saved")'), "Threshold save status announcement missing");
  report.checks.analysisThresholds = { defaults:before.settings, saved:saved.settings, policyRevisionAdvanced:true,
    keyboardOnlyChanges:true, localDayPreserved:true, staleSuppressed:true, oldGenerationPreserved:true,
    pendingOldPolicyCancelled:true, oldPolicyResumeAndPromotionBlocked:true, saveFocusReturned:true,
    sourceHash:sourceBefore.hash, sourceCounts:sourceBefore.counts };

  // Keep the browser offline through the rebuild and subsequent reset workflow.
  report.offlineEventStart = client.events.length;
  await client.send("Network.emulateNetworkConditions", { offline:true,latency:0,downloadThroughput:0,uploadThroughput:0 });
  await evaluate(client, "globalThis.progressReloadMarker = true; true"); await client.send("Page.reload");
  await waitExpression(client, '!globalThis.progressReloadMarker && ' + ready, "offline threshold reload", 45000);
  const reloaded = await analysisSnapshot(client);
  must(JSON.stringify(reloaded.policy) === JSON.stringify(saved.policy) && JSON.stringify(reloaded.controls) === JSON.stringify(expectedControls), "Offline reload changed the policy or controls");
  must(reloaded.projection.status === "stale", "Offline reload revived old-policy metrics");
  await press(client, '.progress-workspace ' + action("rebuild")); await rebuilt(client);
  const rebuiltSettings = await analysisSnapshot(client);
  must(JSON.stringify(rebuiltSettings.projection.summary.settings) === JSON.stringify(expectedSettings), "Rebuilt summary did not use saved thresholds");
  must(await activeGeneration(client) !== oldGeneration, "New-policy rebuild did not promote");
  must(await evaluate(client, 'document.querySelector(".progress-summary").textContent.includes("at validated+") && document.querySelector(".progress-summary").textContent.includes("Fresh level 4+")'), "Evidence/readiness captions do not use saved thresholds");
  must(sourceBefore.hash === (await evaluate(client, `(${sourceDigest.toString()})()`)).hash, "Offline reload or threshold rebuild mutated source evidence");
  Object.assign(report.checks.analysisThresholds, { offlinePolicyAndControlsPersisted:true, offlineRebuildReady:true, summarySettingsExact:true, updatedMetricCaptions:true });
  const offlineDiagnostics = await diagnosticRequest(client);
  await assertDiagnosticTables(client);
  report.checks.diagnosticUi.offlineReloadAndLocalQuery = true;
  report.checks.diagnosticUi.offlineRequest = offlineDiagnostics.request;
  const offlineComparison = await comparisonRequest(client);
  await assertComparisonTables(client);
  report.checks.comparisonUi.offlineReloadAndLocalQuery = true;
  report.checks.comparisonUi.offlineRequest = offlineComparison.request;
  const offlineQuality = await qualityRequest(client);
  await assertQualityTables(client);
  report.checks.qualityUi.offlineReloadAndLocalQuery = true;
  report.checks.qualityUi.offlineRequest = offlineQuality.request;
  const offlineTime=await timeRequest(client);
  await assertTimeTables(client);
  report.checks.timeUi.offlineReloadAndLocalQuery = true;
  report.checks.timeUi.offlineRequest = offlineTime.request;

  // Invalid numeric input uses real keys and native form validation. Observe
  // invalid/submit events so a no-mutation assertion cannot race a pending save.
  await evaluate(client, `globalThis.analysisValidation = { invalid:0, submitted:0 };
    document.querySelector(${q(analysisForm)}).addEventListener('invalid', () => analysisValidation.invalid++, true);
    document.querySelector(${q(analysisForm)}).addEventListener('submit', () => analysisValidation.submitted++); true`);
  const invalidPolicy = JSON.stringify(rebuiltSettings.policy), invalidProjection = JSON.stringify(rebuiltSettings.projection);
  for (const value of ["", "-0.1", "1.1", "0.83"]) {
    await typeValue(client, freshness, value);
    const invalidBefore = await evaluate(client, "analysisValidation.invalid");
    await press(client, save);
    await waitExpression(client, `analysisValidation.invalid > ${invalidBefore} || analysisValidation.submitted > 0`, "invalid numeric submission handled");
    const after = await analysisSnapshot(client);
    must(JSON.stringify(after.policy) === invalidPolicy && JSON.stringify(after.projection) === invalidProjection, "Invalid freshness input mutated policy: " + JSON.stringify(value));
    must(await evaluate(client, `analysisValidation.submitted === 0 && document.activeElement.matches(${q(freshness)})`), "Invalid numeric input was submitted or lost field focus");
  }
  await typeValue(client, freshness, "0.8");
  // Selects prevent unsupported values during normal interaction. Inject one
  // hostile option, then submit by keyboard to exercise the real policy guard.
  await evaluate(client, `document.querySelector(${q(evidence)}).add(new Option('Unsupported threshold', 'unsupported', false, true)); true`);
  await press(client, save);
  await waitExpression(client, 'document.querySelector(".toast-region")?.textContent.includes("Analysis thresholds blocked")', "unsupported threshold rejection");
  const rejected = await analysisSnapshot(client);
  must(JSON.stringify(rejected.policy) === invalidPolicy && JSON.stringify(rejected.projection) === invalidProjection, "Unsupported threshold mutated policy or projection");
  must(JSON.stringify(await evaluate(client, 'contextLexicon.state.progress.diagnostics')) === JSON.stringify(offlineDiagnostics.result.diagnostics), "Invalid threshold submission changed loaded diagnostics");
  must(JSON.stringify(await evaluate(client, 'contextLexicon.state.progress.comparison')) === JSON.stringify(offlineComparison.result.comparison), "Invalid threshold submission changed loaded comparison");
  report.checks.comparisonUi.invalidThresholdsPreservedResults = true;
  must(JSON.stringify(await evaluate(client, 'contextLexicon.state.progress.quality')) === JSON.stringify(offlineQuality.result.quality), "Invalid threshold submission changed loaded quality review");
  report.checks.qualityUi.invalidThresholdsPreservedResults = true;
  must(JSON.stringify(await evaluate(client, 'contextLexicon.state.progress.timePreview')) === JSON.stringify(offlineTime.result.time), "Invalid threshold submission changed loaded time preview");
  report.checks.timeUi.invalidThresholdsPreservedResults = true;
  must(sourceBefore.hash === (await evaluate(client, `(${sourceDigest.toString()})()`)).hash, "Invalid thresholds mutated source evidence");
  await tabTo(client, evidence); await key(client, "Home"); await key(client, "ArrowDown"); await key(client, "ArrowDown");
  await evaluate(client, `document.querySelector(${q(evidence)} + ' option[value="unsupported"]').remove(); true`);
  report.checks.analysisThresholds.invalidInputs = { empty:true, belowRange:true, aboveRange:true, stepMismatch:true, unsupportedOption:true, noPolicyOrProjectionMutation:true };
  await waitExpression(client, '!document.querySelector(".toast-region").children.length', "threshold notices cleared for screenshots");
  await screenshot(client, reportDirectory, "progress-analysis-thresholds");
}

await runBrowserHarness("progress-workflow", async ({ client, origin, report, reportDirectory }) => {
  await client.send("Page.navigate", { url: origin + "/#/dashboard" });
  await waitExpression(client, 'Boolean(globalThis.contextLexicon?.repository?.progress) && Boolean(document.querySelector("#overview-progress-title"))', "Overview");
  await waitExpression(client, 'Boolean(navigator.serviceWorker.controller) && contextLexiconDiagnostics.serviceWorker.status === "ready"', "production offline shell", 45000);
  await evaluate(client, `globalThis.progressFixtureTime = Date.now() - 90 * 86400000;
    contextLexicon.repository.dictionary.clock = contextLexicon.repository.practice.clock = contextLexicon.repository.progress.clock = () => new Date(progressFixtureTime).toISOString(); true`);
  const fixture = await evaluate(client, `(${seedPracticeFixture.toString()})()`);
  // Non-default local-day fields make preservation meaningful: replacing them
  // with defaults during an Analysis save must fail this workflow.
  await evaluate(client, 'contextLexicon.repository.progress.changeSettings("learner:default", {timezoneOffsetMinutes:-300, dayBoundaryHour:4})');
  await evaluate(client, `(async () => {
    const p = contextLexicon.repository.practice;
    let session = await p.createSession({ id: "progress-ui-session", size: 5, seed: "progress-ui" });
    for (let i = 0; i < 5; i++) {
      progressFixtureTime += 2000;
      session = (await p.commitAnswer({ sessionId: session.id, expectedIndex: i, expectedRevision: session.revision,
        id: "progress-ui-answer:" + i, action: "answer", selectedOptionIds: ["same"], confidence: null })).session;
    }
    progressFixtureTime += 10000;
    await contextLexicon.reload(false);
  })()`);
  await evaluate(client, `(${installProbe.toString()})()`);
  await press(client, '[aria-labelledby="overview-progress-title"] a[href="#/progress"]');
  await progressReady(client);
  must(await evaluate(client, 'location.hash === "#/progress" && document.title === "Progress · Context Lexicon" && document.querySelector("h1")?.textContent === "Progress" && document.querySelector("[data-route=progress]").classList.contains("active")'), "Progress route identity/navigation");
  must(await evaluate(client, 'document.querySelector("[role=status]")?.textContent.includes("Projection status: Missing")'), "Missing projection state");
  report.checks.route = { overviewDeepLink: true, primaryNavigation: true, missing: true, productionOrigin: origin };

  await evaluate(client, "progressProbe.hold = true; true");
  await press(client, action("rebuild"));
  await waitExpression(client, "progressProbe.paused", "persisted rebuild step");
  await screenshot(client, reportDirectory, "progress-building");
  report.checks.runningCancellation = await evaluate(client, `Boolean(document.querySelector(${q(action("cancel"))}))`);
  const interrupted = await evaluate(client, "contextLexicon.repository.progress.getPendingRebuild()");
  await press(client, '[data-route="dashboard"]');
  await waitExpression(client, 'Boolean(document.querySelector("#overview-progress-title"))', "navigation interruption");
  await evaluate(client, "progressProbe.release(); true");
  await waitExpression(client, "!contextLexicon.state.progress.running", "interrupted loop releases running state", 3000);
  must(report.checks.runningCancellation, "Running rebuild does not expose cancellation");
  await press(client, '[data-route="progress"]'); await progressReady(client);
  must(await evaluate(client, `document.querySelector('.progress-workspace ${action("rebuild")}')?.textContent.includes("Resume rebuild")`), "Persisted rebuild resume control missing");
  await press(client, `.progress-workspace ${action("rebuild")}`);
  await waitExpression(client, 'document.querySelector("[role=status]")?.textContent.includes("Projection status: Ready")', "resumed atomic promotion", 60000);
  report.checks.rebuild = { interruptedId: interrupted.id, persistedProcessed: interrupted.processed, resumed: true };

  const originalGeneration = await activeGeneration(client);
  await evaluate(client, "progressProbe.hold = true; true");
  await press(client, '.progress-workspace ' + action("rebuild"));
  await waitExpression(client, "progressProbe.paused", "cancellable transaction");
  const cancelled = await evaluate(client, "contextLexicon.repository.progress.getPendingRebuild()");
  await press(client, action("cancel"));
  must(await evaluate(client, 'document.querySelector("[role=status]")?.textContent.includes("Cancellation requested")'), "Cancellation status announcement");
  await evaluate(client, "progressProbe.release(); true"); await rebuilt(client);
  must(await activeGeneration(client) === originalGeneration, "Cancellation replaced the valid active generation");
  must(await evaluate(client, `contextLexicon.repository.progress.getRebuild(${q(cancelled.id)}).then(j => j.status === 'cancelled')`), "Cancellation was not persisted");
  report.checks.cancellation = { activeGenerationPreserved: true, terminalJob: true };

  report.checks.fixture = await evaluate(client, `(${expandFixture.toString()})()`);
  await press(client, '[data-route="dashboard"]');
  await waitExpression(client, 'document.querySelector("[aria-labelledby=overview-progress-title]")?.textContent.includes("projection stale")', "Overview stale deep link");
  await press(client, '[aria-labelledby="overview-progress-title"] a[href="#/progress"]'); await progressReady(client);
  must(await evaluate(client, 'document.querySelector("[role=status]")?.textContent.includes("Projection status: Stale") && !document.querySelector(".progress-summary")'), "Stale projection rendered current metrics");
  await press(client, '.progress-workspace ' + action("rebuild")); await rebuilt(client);
  const currentGeneration = await activeGeneration(client);
  must(currentGeneration !== originalGeneration, "Complete rebuild did not promote");
  const probe = await evaluate(client, "({ steps: progressProbe.steps, promotions: progressProbe.promotions })");
  must(probe.promotions.length === 2 && probe.promotions.every(p => p.id === p.after && p.completed === "promoted"), "Atomic promotion did not install the complete generation");
  must(probe.steps.every(step => step.active === (step.id === interrupted.id ? null : originalGeneration)), "Partial generation became active");
  report.checks.atomicPromotion = { completePromotions: probe.promotions.length, observedSteps: probe.steps.length, partialNeverActive: true, staleSuppressed: true };

  const summary = await evaluate(client, 'contextLexicon.repository.progress.getSummary().then(r => r.summary)');
  const metrics = await evaluate(client, '[...document.querySelectorAll(".progress-metric")].map(e => ({name:e.querySelector("span").textContent,value:e.querySelector("strong").textContent,detail:e.querySelector("small").textContent}))');
  must(metrics[0].value === "100%" && metrics[0].detail.includes("1 converted / 1 unique"), "Capture conversion text/denominator");
  must(metrics[1].detail.includes("/ 31 Practice-eligible entries at tested+") && metrics[2].detail.includes("Fresh level 3+"), "Evidence/readiness threshold text");
  must(metrics[3].detail.includes(String(summary.xp.total)) && metrics[4].value === String(summary.achievementCount) && metrics[5].detail.includes("5 answers"), "Primary metric text differs from persisted summary");
  report.checks.primaryMetrics = { textValues: metrics.length, denominatorsAndThresholds: true };

  for (let i = 0; i < 6; i++) await openSection(client, i);
  const semantic = await evaluate(client, '[...document.querySelectorAll(".progress-workspace table")].map(t => ({caption:t.caption?.textContent.trim(),columns:[...t.querySelectorAll("thead th")].every(h=>h.scope==="col"),rows:[...t.querySelectorAll("tbody tr")].every(r=>Boolean(r.querySelector("th[scope=row]")))}))');
  must(semantic.length === 7 && semantic.every(t => t.caption && t.columns && t.rows), "Progress table captions/headers");
  await client.send("Accessibility.enable");
  const accessibility = await client.send("Accessibility.getFullAXTree");
  const accessibleTables = accessibility.nodes.filter(node=>!node.ignored && node.role?.value === "table");
  must(accessibleTables.length === 7 && accessibleTables.every(node=>node.name?.value), "Table captions are missing from the browser accessibility tree");
  must(await evaluate(client, 'document.querySelector("[role=status]").getAttribute("aria-live") === "polite" && document.querySelector(".toast-region").getAttribute("aria-live") === "polite"'), "Rebuild and action status announcements are not live");
  must(!await evaluate(client, 'Boolean(document.querySelector(".progress-workspace img, .progress-workspace canvas"))'), "Imported label became markup or chart-only data");
  report.checks.tableSemantics = { tables: semantic.length, accessibleNamedTables: accessibleTables.length, captionsAndScopedHeaders: true, statusLiveRegions: true, hostileLabelEscaped: true };

  report.checks.pagination = [];
  for (const [index, kind, total] of [[0, "entry", 31], [1, "domain", 30], [2, "day", 41], [3, "xp", 33]]) {
    await openSection(client, index);
    const first = await tableRows(client, index), next = `[data-progress-page="next:${kind}"]`;
    must(await evaluate(client, `document.querySelectorAll('.progress-workspace details:nth-of-type(${index + 1}) tbody tr').length === 25`), "First page not bounded to 25: " + kind);
    await press(client, next);
    await waitExpression(client, `document.querySelectorAll('.progress-workspace details:nth-of-type(${index + 1}) tbody tr').length === ${total - 25}`, "last bounded " + kind + " page");
    must(await evaluate(client, `document.querySelector('.progress-workspace details:nth-of-type(${index + 1})').open && document.activeElement?.matches('[data-progress-page="first:${kind}"]')`), "Pagination collapsed its table or lost keyboard focus: " + kind);
    const second = await tableRows(client, index); must(second !== first, "Pagination repeated rows: " + kind);
    must(await evaluate(client, `document.querySelector(${q(next)}).disabled`), "Last page exposes spurious next: " + kind);
    await press(client, `[data-progress-page="first:${kind}"]`);
    await waitExpression(client, `document.querySelectorAll('.progress-workspace details:nth-of-type(${index + 1}) tbody tr').length === 25`, "first " + kind + " page");
    must(await tableRows(client, index) === first, "First-page return changed row ordering: " + kind);
    report.checks.pagination.push({ kind, total, pageSize: 25, terminalRows: total - 25, focusPreserved: true });
  }

  const ordered = await evaluate(client, `(async () => {
    const repo = contextLexicon.repository.progress, { formatDate } = await import('/src/ui/components.js');
    const xp = (await repo.getXpPage('learner:default', {limit:25,direction:'prev'})).records;
    const grants = (await repo.getGrantPage('learner:default', {limit:25,direction:'prev'})).records;
    const days = (await repo.getProjectionPage('day', {limit:25,direction:'prev'})).records;
    const sections = [...document.querySelectorAll('.progress-workspace details')];
    return { xpTimes: xp.map(r=>r.occurredAt), grantTimes: grants.map(r=>r.grantedAt),
      xpExpected: xp.map(r=>formatDate(r.occurredAt)), xpActual: [...sections[3].querySelectorAll('tbody th')].map(e=>e.textContent),
      grantExpected: grants.map(r=>formatDate(r.grantedAt)), grantActual: [...sections[4].querySelectorAll('tbody tr')].map(r=>r.children[1].textContent),
      daySerials: days.map(r=>r.data.daySerial), dayExpected: days.map(r=>new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeZone:'UTC'}).format(new Date(r.data.daySerial*86400000))),
      dayActual: [...sections[2].querySelectorAll('tbody th')].map(e=>e.textContent),
      records: [...sections[5].querySelectorAll('tbody tr')].map(r=>r.textContent) };
  })()`);
  for (const times of [ordered.xpTimes, ordered.grantTimes]) must(times.length > 1 && times.every((t,i)=>!i || Date.parse(times[i-1]) >= Date.parse(t)), "Evidence is not newest first");
  must(ordered.grantTimes[0] !== ordered.grantTimes[1], "Achievement order fixture lacks distinct grant times");
  must(JSON.stringify(ordered.xpActual) === JSON.stringify(ordered.xpExpected) && JSON.stringify(ordered.grantActual) === JSON.stringify(ordered.grantExpected), "Rendered XP/achievement order differs from bounded data");
  must(ordered.daySerials.every((t,i)=>!i || ordered.daySerials[i-1] > t), "Daily activity is not newest first");
  must(JSON.stringify(ordered.dayActual) === JSON.stringify(ordered.dayExpected), "Local-day captions changed the recorded policy day");
  for (const metric of ["Weekly Xp", "Longest Practice Streak", "Mode Diversity"]) must(ordered.records.some(row=>row.includes(metric)), "Missing personal record " + metric);
  report.checks.ordering = { xpNewestFirst: true, achievementsNewestFirst: true, dayNewestFirst: true, policyDayLabels: true, personalRecords: ordered.records.length };

  const downloadDirectory = join(reportDirectory, "progress-downloads"); await mkdir(downloadDirectory, { recursive: true });
  await client.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDirectory, eventsEnabled: true });
  const existingDownloads = new Set(await readdir(downloadDirectory));
  await press(client, action("export"));
  let download;
  for (let attempt = 0; attempt < 100; attempt++) {
    download = (await readdir(downloadDirectory)).find(name=>!existingDownloads.has(name) && name.endsWith(".json") && name.includes("context-lexicon-progress-aggregate"));
    if (download) break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  must(download, "Aggregate summary was not downloaded by the UI");
  const exportedText = await readFile(join(downloadDirectory, download), "utf8"), exported = JSON.parse(exportedText);
  for (const secret of ["PRIVATE_", fixture.nodeId, "learner:default", "progress-ui-answer:", "Synthetic transactional retry", "Return the existing operation result."])
    must(!exportedText.includes(secret), "Aggregate export leaked a source field");
  const expectedExport = await evaluate(client, "contextLexicon.repository.progress.exportRedactedProgress()");
  must(JSON.stringify(exported) === JSON.stringify(expectedExport), "Downloaded aggregate differs from the whitelisted summary");
  report.checks.aggregateExport = { actualDownload: true, schema: exported.schemaVersion, sourceFieldsAbsent: true };

  // Real rollback in the production transaction, triggered through the UI.
  const beforeFailure = await activeGeneration(client);
  await evaluate(client, `contextLexicon.repository.progress.inject = stage => { if(stage === 'promote-head') throw new Error('Synthetic promotion rollback'); }; true`);
  await press(client, '.progress-workspace ' + action("rebuild"));
  await waitExpression(client, '!contextLexicon.state.progress.running && document.querySelector(".toast-region")?.textContent.includes("Progress rebuild blocked")', "visible atomic rollback");
  must(await activeGeneration(client) === beforeFailure, "Failed promotion changed the active generation");
  // running clears before the asynchronous final render restores the control.
  await waitExpression(client, `document.querySelector('.progress-workspace ${action("rebuild")}')?.disabled === false`, "enabled rollback resume control");
  must(await evaluate(client, `document.querySelector('.progress-workspace ${action("rebuild")}').textContent.includes('Promote rebuilt Progress')`), "Failed promotion cannot resume its ready generation");
  await evaluate(client, "contextLexicon.repository.progress.inject = () => {}; true");
  await press(client, '.progress-workspace ' + action("rebuild")); await rebuilt(client);
  must(await activeGeneration(client) !== beforeFailure, "Ready generation did not promote after rollback");
  report.checks.atomicPromotion.failedTransactionPreservedActive = true;
  report.checks.atomicPromotion.readyGenerationResumed = true;

  // A saved idle checkpoint must be cancellable, including after a full reload.
  const beforeReload = await activeGeneration(client);
  await evaluate(client, "progressProbe.hold = true; true");
  await press(client, '.progress-workspace ' + action("rebuild"));
  await waitExpression(client, "progressProbe.paused", "reload checkpoint");
  const savedJob = await evaluate(client, "contextLexicon.repository.progress.getPendingRebuild()");
  await evaluate(client, "globalThis.progressReloadMarker = true; true");
  await client.send("Page.reload");
  await waitExpression(client, '!globalThis.progressReloadMarker && ' + ready, "persisted Progress reload", 45000);
  const persisted = await evaluate(client, "contextLexicon.repository.progress.getPendingRebuild()");
  must(persisted.id === savedJob.id && persisted.processed === savedJob.processed, "Reload changed saved rebuild checkpoint");
  await press(client, action("cancel"));
  await waitExpression(client, `contextLexicon.repository.progress.getRebuild(${q(savedJob.id)}).then(j=>j.status==='cancelled')`, "idle checkpoint cancellation");
  await rebuilt(client);
  must(await activeGeneration(client) === beforeReload, "Idle cancellation changed active projection");
  report.checks.rebuild.reloadCheckpointExact = true;
  report.checks.cancellation.idleAfterReload = true;

  await diagnosticUiWorkflow(client, report, reportDirectory);
  await comparisonUiWorkflow(client, report, reportDirectory);
  await qualityUiWorkflow(client, report, reportDirectory);
  await timeUiWorkflow(client, report, reportDirectory);
  // Preview promotion clears all loaded analyses; reload each for save/reset checks.
  await diagnosticRequest(client); await assertDiagnosticTables(client);
  await comparisonRequest(client); await assertComparisonTables(client);
  await qualityRequest(client); await assertQualityTables(client);
  await timeRequest(client); await assertTimeTables(client);
  await analysisThresholdWorkflow(client, report, reportDirectory);

  report.checks.containment = [];
  for (const theme of ["light", "dark"]) {
    if (await evaluate(client, "document.documentElement.dataset.theme") !== theme) await press(client, '[data-action="toggle-theme"]');
    for (const [width,height] of [[1440,1000],[720,500],[390,844],[320,844]]) {
      await client.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      await waitExpression(client, '!document.getAnimations().some(animation => animation.playState === "running")', "responsive transitions settled");
      for (let index=0;index<6;index++) await openSection(client,index);
      const bounds = await evaluate(client, `(() => {
        const failures=[];
        for(const panel of document.querySelectorAll('.progress-workspace .panel, .progress-workspace details, .progress-metric, .progress-workspace > .callout')) {
          const box=panel.getBoundingClientRect();
          for(const child of panel.querySelectorAll('*')) {
            if(!child.getClientRects().length) continue;
            const scrollport=child.closest('.progress-table-wrap');
            if(scrollport && scrollport!==child && getComputedStyle(scrollport).overflowX==='auto') continue;
            const b=child.getBoundingClientRect();
            if(b.width>0 && (b.left<box.left-1 || b.right>box.right+1)) failures.push({tag:child.tagName,class:child.className});
          }
        }
        const form=document.querySelector('#progress-analysis-settings'), box=form.getBoundingClientRect();
        for(const child of form.querySelectorAll('*')) {
          const b=child.getBoundingClientRect();
          if(b.width>0 && (b.left<box.left-1 || b.right>box.right+1)) failures.push({form:true,tag:child.tagName});
        }
        const diagnostics=document.querySelector('#progress-diagnostics-form'), diagnosticBox=diagnostics.getBoundingClientRect();
        for(const child of diagnostics.querySelectorAll('*')) {
          const b=child.getBoundingClientRect();
          if(b.width>0 && (b.left<diagnosticBox.left-1 || b.right>diagnosticBox.right+1)) failures.push({diagnosticForm:true,tag:child.tagName});
        }
        const comparison=document.querySelector('#progress-comparison-form'), comparisonBox=comparison.getBoundingClientRect();
        for(const child of comparison.querySelectorAll('*')) {
          const b=child.getBoundingClientRect();
          if(b.width>0 && (b.left<comparisonBox.left-1 || b.right>comparisonBox.right+1)) failures.push({comparisonForm:true,tag:child.tagName});
        }
        const quality=document.querySelector('#progress-quality-form'), qualityBox=quality.getBoundingClientRect();
        for(const child of quality.querySelectorAll('*')) {
          const b=child.getBoundingClientRect();
          if(b.width>0 && (b.left<qualityBox.left-1 || b.right>qualityBox.right+1)) failures.push({qualityForm:true,tag:child.tagName});
        }
        const time=document.querySelector('#progress-time-form'), timeBox=time.getBoundingClientRect();
        for(const child of time.querySelectorAll('*')) {
          const b=child.getBoundingClientRect();
          if(b.width>0 && (b.left<timeBox.left-1 || b.right>timeBox.right+1)) failures.push({timeForm:true,tag:child.tagName});
        }
        return {width:innerWidth,document:document.documentElement.scrollWidth,analysisControls:form.querySelectorAll('select,input').length,
          diagnosticControls:diagnostics.querySelectorAll('select,input').length,comparisonControls:comparison.querySelectorAll('select,input').length,
          qualityControls:quality.querySelectorAll('select,input').length,
          timeControls:time.querySelectorAll('select,input').length,failures};
      })()`);
      await key(client,"Home",false,true);
      await waitExpression(client, "scrollY === 0", "first viewport screenshot");
      await screenshot(client, reportDirectory, `progress-${theme}-${width}`);
      must(bounds.document <= width+1 && !bounds.failures.length && bounds.analysisControls === 3 && bounds.diagnosticControls === 8 && bounds.comparisonControls === 4 && bounds.qualityControls === 1 && bounds.timeControls === 3, "Progress component containment failed " + JSON.stringify(bounds));
      await screenshot(client, reportDirectory, `progress-analysis-${theme}-${width}`, '[aria-labelledby="progress-analysis-settings-title"]');
      await screenshot(client, reportDirectory, `progress-diagnostics-${theme}-${width}`, diagnosticForm);
      await screenshot(client, reportDirectory, `progress-comparison-${theme}-${width}`, comparisonForm);
      await screenshot(client, reportDirectory, `progress-quality-${theme}-${width}`, qualityForm);
      await screenshot(client, reportDirectory, `progress-time-${theme}-${width}`, timeForm);
      report.checks.containment.push({theme,width,height,effective200Percent:width===720,analysisFormContained:true,diagnosticFormAndResultsContained:true,comparisonFormAndResultsContained:true,qualityFormAndResultsContained:true,timeFormAndResultsContained:true,pass:true});
    }
  }

  await client.send("Emulation.setEmulatedMedia", { features: [{name:"prefers-reduced-motion",value:"reduce"},{name:"forced-colors",value:"active"}] });
  must(await evaluate(client, 'matchMedia("(prefers-reduced-motion: reduce)").matches && matchMedia("(forced-colors: active)").matches'), "Required media emulation inactive");
  await tabTo(client, ".progress-table-wrap"); await key(client, "ArrowRight");
  await waitExpression(client, 'document.activeElement.scrollLeft > 0', "keyboard horizontal table scrolling");
  const focus = await evaluate(client, '({visible:document.activeElement.matches(":focus-visible"),outline:getComputedStyle(document.activeElement).outlineStyle,animation:getComputedStyle(document.activeElement).animationDuration})');
  must(focus.visible && focus.outline !== "none" && Number.parseFloat(focus.animation) <= 0.01, "Forced-color focus/reduced-motion behavior");
  await screenshot(client, reportDirectory, "progress-forced-colors-focus");
  report.checks.accessibility = { keyboardOnlyActions:true, mediaEmulated:true, horizontalTableKeyboard:true, visibleFocus:true };
  await tabTo(client, '.progress-diagnostics-output [aria-label="Practice mode diagnostics table"]'); await key(client, "ArrowRight");
  await waitExpression(client, 'document.activeElement.scrollLeft > 0', "diagnostic table keyboard horizontal scrolling");
  must(await evaluate(client, 'document.activeElement.matches(":focus-visible") && getComputedStyle(document.activeElement).outlineStyle !== "none" && Number.parseFloat(getComputedStyle(document.activeElement).animationDuration) <= 0.01'), "Diagnostic table lacks visible forced-color focus or reduced motion");
  await screenshot(client, reportDirectory, "progress-diagnostics-forced-colors-focus");
  report.checks.diagnosticUi.forcedColorsReducedMotionAndKeyboardTableScroll = true;
  await tabTo(client, '.progress-comparison-output [aria-label="Entry retention and recovery comparison table"]'); await key(client, "ArrowRight");
  await waitExpression(client, 'document.activeElement.scrollLeft > 0', "comparison table keyboard horizontal scrolling");
  must(await evaluate(client, 'document.activeElement.matches(":focus-visible") && getComputedStyle(document.activeElement).outlineStyle !== "none" && Number.parseFloat(getComputedStyle(document.activeElement).animationDuration) <= 0.01'), "Comparison table lacks visible forced-color focus or reduced motion");
  await screenshot(client, reportDirectory, "progress-comparison-forced-colors-focus");
  report.checks.comparisonUi.forcedColorsReducedMotionAndKeyboardTableScroll = true;
  await tabTo(client, '.progress-quality-output [aria-label="Question quality review table"]'); await key(client, "ArrowRight");
  await waitExpression(client, 'document.activeElement.scrollLeft > 0', "quality table keyboard horizontal scrolling");
  must(await evaluate(client, 'document.activeElement.matches(":focus-visible") && getComputedStyle(document.activeElement).outlineStyle !== "none" && Number.parseFloat(getComputedStyle(document.activeElement).animationDuration) <= 0.01'), "Quality table lacks visible forced-color focus or reduced motion");
  await screenshot(client, reportDirectory, "progress-quality-forced-colors-focus");
  report.checks.qualityUi.forcedColorsReducedMotionAndKeyboardTableScroll = true;
  await tabTo(client, '.progress-time-output [aria-label="Time preview domain streaks table"]'); await key(client, "ArrowRight");
  await waitExpression(client, 'document.activeElement.scrollLeft > 0', "time preview keyboard horizontal table scrolling");
  must(await evaluate(client, 'document.activeElement.matches(":focus-visible") && getComputedStyle(document.activeElement).outlineStyle !== "none" && Number.parseFloat(getComputedStyle(document.activeElement).animationDuration) <= 0.01'),
    "Time preview table lacks forced-color visible keyboard focus or reduced motion");
  await screenshot(client, reportDirectory, "progress-time-forced-colors-focus");
  report.checks.timeUi.forcedColorsReducedMotionAndKeyboardTableScroll = true;
  await client.send("Emulation.setEmulatedMedia", { features: [] });
  await client.send("Emulation.setDeviceMetricsOverride", { width:1440,height:1000,deviceScaleFactor:1,mobile:false });

  const beforeReset = await evaluate(client, `(${sourceDigest.toString()})()`);
  const beforeResetHead = await activeGeneration(client);
  must(await evaluate(client, 'Boolean(contextLexicon.state.progress.diagnostics && document.querySelector(".progress-diagnostic-results"))'), "Reset invalidation requires loaded diagnostics");
  must(await evaluate(client, 'Boolean(contextLexicon.state.progress.comparison && document.querySelector(".progress-comparison-results"))'), "Reset invalidation requires loaded comparison results");
  must(await evaluate(client, 'Boolean(contextLexicon.state.progress.quality && document.querySelector(".progress-quality-results"))'), "Reset invalidation requires loaded quality results");
  must(await evaluate(client, 'Boolean(contextLexicon.state.progress.timePreview && document.querySelector(".progress-time-results"))'), "Reset invalidation requires loaded time preview");
  await press(client, action("reset"));
  await waitExpression(client, 'Boolean(document.querySelector("[role=dialog]"))', "analytics reset preview");
  must(await evaluate(client, 'document.querySelector("[role=dialog]").textContent.includes("Dictionary, graph, Practice source evidence and self-assessment remain") && document.querySelector("[role=dialog]").contains(document.activeElement)'), "Reset scope preview and initial dialog focus");
  must(await activeGeneration(client) === beforeResetHead, "Reset preview mutated the generation");
  for(let i=0;i<8;i++) { await key(client,"Tab",i>3); must(await evaluate(client,'Boolean(document.activeElement.closest("[role=dialog]"))'),"Reset dialog Tab containment"); }
  await key(client,"Escape");
  await waitExpression(client, '!document.querySelector("[role=dialog]")', "cancelled reset preview");
  must(await evaluate(client, `document.activeElement.matches(${q(action("reset"))})`), "Reset cancel did not restore opener focus");
  must(await activeGeneration(client) === beforeResetHead, "Reset cancellation mutated the generation");
  await press(client, action("reset"));
  await waitExpression(client, 'Boolean(document.querySelector("[role=dialog]"))', "separate reset confirmation");
  await press(client, '[role="dialog"] button[type="submit"]');
  await waitExpression(client, 'document.querySelector("[role=status]")?.textContent.includes("Projection status: Missing")', "confirmed analytics-only reset");
  must(await evaluate(client, `document.activeElement.matches(${q(action("rebuild"))})`), "Confirmed reset lost focus after removing its opener");
  must(await evaluate(client, '!contextLexicon.state.progress.diagnostics && !document.querySelector(".progress-diagnostic-results")'), "Confirmed analytics reset retained loaded diagnostics");
  report.checks.diagnosticUi.resetClearedResults = true;
  must(await evaluate(client, '!contextLexicon.state.progress.comparison && !document.querySelector(".progress-comparison-results")'), "Confirmed analytics reset retained loaded comparison results");
  report.checks.comparisonUi.resetClearedResults = true;
  must(await evaluate(client, '!contextLexicon.state.progress.quality && !document.querySelector(".progress-quality-results")'), "Confirmed analytics reset retained loaded quality results");
  report.checks.qualityUi.resetClearedResults = true;
  must(await evaluate(client, '!contextLexicon.state.progress.timePreview && !document.querySelector(".progress-time-results")'), "Confirmed analytics reset retained loaded time results");
  report.checks.timeUi.resetClearedResults = true;
  const afterReset = await evaluate(client, `(${sourceDigest.toString()})()`);
  must(beforeReset.hash === afterReset.hash, "Analytics reset changed Dictionary/Practice source evidence");
  const cleared = await evaluate(client, '(async()=>Object.fromEntries(await Promise.all(["xpLedger","achievementGrants","personalRecords","progressRows","progressJobs","progressHeads"].map(async name=>[name,await contextLexicon.repository.database.count(name)]))))()');
  must(Object.values(cleared).every(n=>n===0), "Analytics reset left earned or derived data");
  await press(client, '.progress-workspace ' + action("rebuild")); await rebuilt(client);
  must(await evaluate(client, 'contextLexicon.repository.progress.getSummary().then(r=>r.summary.xp.total===0 && r.summary.achievementCount===0 && r.summary.evidenceCoverage.denominator===31)'), "Rebuild regranted reset history or lost Dictionary eligibility");
  report.checks.reset = { previewNonmutating:true, cancelNonmutating:true, separateConfirmation:true, sourceHash:beforeReset.hash, sourceCounts:beforeReset.counts, oldRewardsNotRegranted:true };

  const offlineSummary = await evaluate(client, 'contextLexicon.repository.progress.getSummary()');
  report.offlineEventStart ??= client.events.length;
  await client.send("Network.emulateNetworkConditions", { offline:true,latency:0,downloadThroughput:0,uploadThroughput:0 });
  await evaluate(client, "globalThis.progressReloadMarker = true; true"); await client.send("Page.reload");
  await waitExpression(client, '!globalThis.progressReloadMarker && ' + ready, "offline Progress reload", 45000);
  must(JSON.stringify(await evaluate(client, 'contextLexicon.repository.progress.getSummary()')) === JSON.stringify(offlineSummary), "Offline reload changed persisted metrics");
  must(await evaluate(client, 'document.querySelector(".progress-summary")?.textContent.includes("31 Practice-eligible")'), "Offline UI did not render persisted metrics");
  must(JSON.stringify((await analysisSnapshot(client)).settings) === JSON.stringify(report.checks.analysisThresholds.saved), "Final offline reload lost analysis thresholds");
  await diagnosticRequest(client); await assertDiagnosticTables(client);
  await comparisonRequest(client); await assertComparisonTables(client);
  report.checks.comparisonUi.finalOfflineReloadAndLocalQuery = true;
  await qualityRequest(client); await assertQualityTables(client);
  report.checks.qualityUi.finalOfflineReloadAndLocalQuery = true;
  await timeRequest(client); await assertTimeTables(client);
  report.checks.timeUi.finalOfflineReloadAndLocalQuery = true;
  report.offlineEventEnd = client.events.length;
  report.checks.offline = { reloaded:true, exactSummary:true, actualProgressRoute:true, diagnosticsLocal:true, comparisonLocal:true, qualityLocal:true, timePreviewLocal:true };
  report.checks.limitations = ["Automated headless Chromium keyboard, forced-color/reduced-motion emulation, and effective 200% layout; no native zoom, installer, Narrator or NVDA acceptance."];
});
