import { access, mkdir, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanupBrowserHarness,
  finalizeHarnessOutcome,
  removeTemporaryPath
} from "./browser-process-cleanup.mjs";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const port = Number(process.env.IMPORT_SAFETY_PORT ?? 4188);
const debugPort = Number(process.env.IMPORT_SAFETY_DEBUG_PORT ?? 9328);
const reportPath = process.env.IMPORT_SAFETY_REPORT ?? join(tmpdir(), "context-lexicon-browser-import-safety-report.json");
const profilePath = join(tmpdir(), `context-lexicon-import-safety-${process.pid}`);
const appUrl = `http://127.0.0.1:${port}/#/dashboard`;

function sleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function browserCandidates() {
  const localAppData = process.env.LOCALAPPDATA ?? "";
  const programFiles = process.env.ProgramFiles ?? "";
  const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "";
  return [
    process.env.CHROMIUM_PATH,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    localAppData && join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
    localAppData && join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
    programFiles && join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
    programFiles && join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
    programFilesX86 && join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe")
  ].filter(Boolean);
}

async function findBrowser() {
  for (const candidate of browserCandidates()) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue through the supported browser candidates.
    }
  }
  throw new Error("A Chromium-family browser is required for import and pack safety verification. Set CHROMIUM_PATH.");
}

class CdpClient {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }

  async open() {
    await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out opening the DevTools WebSocket.")), 10_000);
      this.socket.addEventListener("open", () => { clearTimeout(timer); resolvePromise(); }, { once: true });
      this.socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Unable to open the DevTools WebSocket.")); }, { once: true });
    });
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
        else pending.resolve(message.result ?? {});
      } else if (message.method) {
        this.events.push(message);
      }
    });
  }

  send(method, params = {}, timeoutMs = 20_000) {
    const id = this.nextId++;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out.`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (value) => { clearTimeout(timer); resolvePromise(value); },
        reject: (error) => { clearTimeout(timer); reject(error); }
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try { this.socket.close(); } catch { /* Cleanup is best effort. */ }
  }
}

async function waitFor(fetchUrl, description) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(fetchUrl);
      if (response.ok) return response;
    } catch {
      // The local process may still be starting.
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function evaluate(client, expression) {
  const result = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) {
    const message = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "Unknown browser exception";
    throw new Error(`Browser evaluation failed: ${message}`);
  }
  return result.result?.value;
}

async function waitForExpression(client, expression, description, attempts = 120) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await evaluate(client, expression)) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function pageTarget() {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  if (!response.ok) throw new Error(`Unable to enumerate browser targets (${response.status}).`);
  const target = (await response.json()).find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl);
  if (!target) throw new Error("Chromium did not expose a page target.");
  return target;
}

async function navigate(client, route, readySelector) {
  await evaluate(client, `location.hash = ${JSON.stringify(`#/${route}`)}; true`);
  await waitForExpression(client, `document.querySelector(${JSON.stringify(readySelector)}) !== null`, `${route} workspace`);
}

async function commitImport(client, payload, beforeBatchIds, explicitDecisions = []) {
  await navigate(client, "import", "#import-raw");
  await evaluate(client, `(() => {
    const input = document.querySelector("#import-raw");
    input.value = ${JSON.stringify(JSON.stringify(payload))};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('[data-action="analyze"]').click();
    return true;
  })()`);
  await waitForExpression(client, `document.querySelector('[data-action="commit"]') && !document.querySelector('[data-action="commit"]').disabled`, "ready import preview");
  const browserDecisionEvidence = [];
  for (const decision of explicitDecisions) {
    const options = await evaluate(client, `(() => {
      const select = document.querySelector('select[data-conflict-decision="' + CSS.escape(${JSON.stringify(decision.candidateId)}) + '"]');
      if (!select) throw new Error("Expected explicit decision control for " + ${JSON.stringify(decision.candidateId)});
      return Array.from(select.options).map((option) => ({
        action: option.dataset.decisionAction ?? null,
        existingNodeId: option.dataset.existingNodeId ?? null,
        text: option.textContent.trim()
      }));
    })()`);
    await evaluate(client, `(() => {
      const candidateId = ${JSON.stringify(decision.candidateId)};
      const action = ${JSON.stringify(decision.action)};
      const existingNodeId = ${JSON.stringify(decision.existingNodeId ?? null)};
      const select = document.querySelector('select[data-conflict-decision="' + CSS.escape(candidateId) + '"]');
      if (!select) throw new Error("Expected explicit decision control for " + candidateId);
      const option = Array.from(select.options).find((entry) => entry.dataset.decisionAction === action && (!existingNodeId || entry.dataset.existingNodeId === existingNodeId));
      if (!option) throw new Error("Expected " + action + " option for " + candidateId + " -> " + existingNodeId);
      select.value = option.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    await waitForExpression(client, `(() => {
      const select = document.querySelector('select[data-conflict-decision="' + CSS.escape(${JSON.stringify(decision.candidateId)}) + '"]');
      const selected = select?.selectedOptions?.[0];
      return selected?.dataset?.decisionAction === ${JSON.stringify(decision.action)}
        && (${JSON.stringify(decision.action)} !== "reuse" || selected?.dataset?.existingNodeId === ${JSON.stringify(decision.existingNodeId ?? null)});
    })()`, `preserved explicit ${decision.action} selection after rerender`);
    browserDecisionEvidence.push({ ...decision, options });
  }
  if (explicitDecisions.length) await waitForExpression(client, `document.querySelector('[data-action="commit"]') && !document.querySelector('[data-action="commit"]').disabled`, "updated final-decision preview");
  await evaluate(client, `document.querySelector('[data-action="commit"]').click(); true`);
  await waitForExpression(client, `globalThis.contextLexicon?.snapshot?.importBatches?.length === ${beforeBatchIds.length + 1}`, "committed import");
  const batch = await evaluate(client, `globalThis.contextLexicon.snapshot.importBatches.find((entry) => !${JSON.stringify(beforeBatchIds)}.includes(entry.id))`);
  if (!batch) throw new Error("The committed import batch was not present in the refreshed application snapshot.");
  return { ...batch, browserDecisionEvidence };
}

async function runStalePreviewWorkflow(client) {
  const importLabel = `browser stale preview ${Date.now()}`;
  const payload = {
    source: { kind: "synthetic", provider: "browser-cdp", model: "none", title: "Browser stale preview" },
    nodes: [{ id: "stale-candidate", label: importLabel, kind: "concept" }]
  };
  await navigate(client, "import", "#import-raw");
  await evaluate(client, `(() => {
    const input = document.querySelector("#import-raw");
    const format = document.querySelector("#import-format");
    format.value = "json";
    format.dispatchEvent(new Event("change", { bubbles: true }));
    input.value = ${JSON.stringify(JSON.stringify(payload))};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('[data-action="analyze"]').click();
    return true;
  })()`);
  await waitForExpression(client, `document.querySelector('[data-action="commit"]') && !document.querySelector('[data-action="commit"]').disabled`, "stale-preview initial analysis");
  const initialRevision = await evaluate(client, "globalThis.contextLexicon.state.importAnalysis.canonicalRevision.value");
  const interleaved = await evaluate(client, `(async () => {
    const repository = globalThis.contextLexicon.repository;
    const database = repository.database;
    const before = {
      sources: (await database.getAll("sources")).length,
      batches: (await database.getAll("importBatches")).length,
      reviews: (await database.getAll("reviewItems")).length
    };
    const node = await repository.saveNode({ canonicalLabel: "browser concurrent graph mutation", kind: "concept", sourceIds: [] });
    const after = {
      nodes: (await database.getAll("nodes")).length,
      edges: (await database.getAll("edges")).length,
      sources: (await database.getAll("sources")).length,
      batches: (await database.getAll("importBatches")).length,
      reviews: (await database.getAll("reviewItems")).length
    };
    return { before, after, concurrentNodeId: node.id };
  })()`);
  await evaluate(client, `document.querySelector('[data-action="commit"]').click(); true`);
  await waitForExpression(client, `Boolean(document.querySelector("[data-import-preview-expired]")) && document.body.innerText.includes("Preview expired")`, "intentional stale-analysis status");
  const failedState = await evaluate(client, `(async () => {
    const database = globalThis.contextLexicon.repository.database;
    return {
      nodes: (await database.getAll("nodes")).length,
      edges: (await database.getAll("edges")).length,
      sources: (await database.getAll("sources")).length,
      batches: (await database.getAll("importBatches")).length,
      reviews: (await database.getAll("reviewItems")).length,
      raw: globalThis.contextLexicon.state.importRaw,
      format: globalThis.contextLexicon.state.importFormat,
      analysisCleared: globalThis.contextLexicon.state.importAnalysis === null,
      decisionsCleared: Object.keys(globalThis.contextLexicon.state.importDecisions ?? {}).length === 0,
      commitUnavailable: !document.querySelector('[data-action="commit"]'),
      analyzeFocused: document.activeElement?.matches('[data-action="analyze"]') === true,
      snapshotRefreshed: globalThis.contextLexicon.snapshot.nodes.some((node) => node.id === ${JSON.stringify(interleaved.concurrentNodeId)})
    };
  })()`);
  const failedCounts = Object.fromEntries(Object.entries(failedState).filter(([key]) => ["nodes", "edges", "sources", "batches", "reviews"].includes(key)));
  if (JSON.stringify(failedCounts) !== JSON.stringify(interleaved.after)
    || failedState.raw !== JSON.stringify(payload)
    || failedState.format !== "json"
    || !failedState.analysisCleared
    || !failedState.decisionsCleared
    || !failedState.commitUnavailable
    || !failedState.analyzeFocused
    || !failedState.snapshotRefreshed) {
    throw new Error(`Stale import preview did not preserve input and expire the old plan safely: ${JSON.stringify({ expected: interleaved.after, actual: failedState })}`);
  }
  await evaluate(client, `document.querySelector('[data-action="analyze"]').click(); true`);
  await waitForExpression(client, `Boolean(globalThis.contextLexicon.state.importAnalysis?.canonicalRevision?.includesEdges) && globalThis.contextLexicon.state.importAnalysis.canonicalRevision.value !== ${JSON.stringify(initialRevision)} && document.querySelector('[data-action="commit"]') && !document.querySelector('[data-action="commit"]').disabled`, "stale-preview product-visible reanalysis");
  const refreshedRevision = await evaluate(client, "globalThis.contextLexicon.state.importAnalysis.canonicalRevision.value");

  const repeated = await evaluate(client, `(async () => {
    const repository = globalThis.contextLexicon.repository;
    const node = await repository.saveNode({ canonicalLabel: "browser repeated concurrent graph mutation", kind: "concept", sourceIds: [] });
    return { nodeId: node.id, batches: (await repository.database.getAll("importBatches")).length };
  })()`);
  await evaluate(client, `document.querySelector('[data-action="commit"]').click(); true`);
  await waitForExpression(client, `Boolean(document.querySelector("[data-import-preview-expired]")) && !document.querySelector('[data-action="commit"]')`, "repeated stale-preview expiration");
  const repeatedState = await evaluate(client, `({
    raw: globalThis.contextLexicon.state.importRaw,
    analysisCleared: globalThis.contextLexicon.state.importAnalysis === null,
    decisionsCleared: Object.keys(globalThis.contextLexicon.state.importDecisions ?? {}).length === 0,
    analyzeFocused: document.activeElement?.matches('[data-action="analyze"]') === true,
    snapshotRefreshed: globalThis.contextLexicon.snapshot.nodes.some((node) => node.id === ${JSON.stringify(repeated.nodeId)})
  })`);
  if (repeatedState.raw !== JSON.stringify(payload) || !repeatedState.analysisCleared || !repeatedState.decisionsCleared
    || !repeatedState.analyzeFocused || !repeatedState.snapshotRefreshed) {
    throw new Error(`Repeated stale preview did not remain recoverable: ${JSON.stringify(repeatedState)}`);
  }
  await evaluate(client, `document.querySelector('[data-action="analyze"]').click(); true`);
  await waitForExpression(client, `Boolean(globalThis.contextLexicon.state.importAnalysis?.canonicalRevision?.includesEdges) && globalThis.contextLexicon.state.importAnalysis.canonicalRevision.value !== ${JSON.stringify(refreshedRevision)} && document.querySelector('[data-action="commit"]') && !document.querySelector('[data-action="commit"]').disabled`, "repeated stale-preview product-visible reanalysis");
  await evaluate(client, `document.querySelector('[data-action="commit"]').click(); true`);
  await waitForExpression(client, `globalThis.contextLexicon.snapshot.importBatches.length === ${repeated.batches + 1}`, "stale-preview successful reanalysis commit");
  const final = await evaluate(client, `(async () => {
    const { validatePack } = await import("./src/data/packValidation.js");
    const pack = validatePack(await globalThis.contextLexicon.repository.exportPack());
    return { candidatePresent: pack.nodes.some((node) => node.canonicalLabel === ${JSON.stringify(importLabel)}), counts: pack.validation.counts };
  })()`);
  if (!final.candidatePresent) throw new Error("Reanalyzed stale-preview candidate was not committed.");
  return {
    staleBlocked: true,
    unchangedStores: true,
    rawInputPreserved: true,
    expiredPlanCleared: true,
    productVisibleReanalysis: true,
    repeatedStaleRecovered: true,
    reanalysisCommitted: true,
    finalPackValid: true,
    counts: final.counts
  };
}

async function attachPack(client, pack, name) {
  const raw = JSON.stringify(pack);
  await evaluate(client, `(() => {
    const input = document.querySelector("#pack-file");
    if (!input) throw new Error("Pack file control was not rendered.");
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(raw)}], ${JSON.stringify(name)}, { type: "application/json" }));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return input.files[0].size;
  })()`);
}

async function submitConfirmation(client) {
  await waitForExpression(client, "document.querySelector('.modal-backdrop form[role=dialog]') !== null", "pack confirmation dialog");
  await evaluate(client, "document.querySelector('.modal-backdrop form[role=dialog]').requestSubmit(); true");
}

function browserArguments(browser) {
  return [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-extensions",
    "--disable-sync",
    "--no-first-run",
    "--mute-audio",
    "--window-size=1440,1000",
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profilePath}`,
    ...(/msedge/i.test(browser) ? ["--edge-skip-compat-layer-relaunch"] : []),
    "about:blank"
  ];
}

const report = { checkedAt: new Date().toISOString(), productionBuild: true, checks: {} };
let server;
let browser;
let client;
let workflowError = null;
let cleanupError = null;

try {
  const executable = await findBrowser();
  report.browser = executable;
  await mkdir(resolve(reportPath, ".."), { recursive: true });
  await removeTemporaryPath(profilePath, { recursive: true, force: true });
  server = spawn(process.execPath, [join(projectRoot, "scripts", "serve.mjs"), "--dist"], {
    cwd: projectRoot,
    env: { ...process.env, PORT: String(port) },
    stdio: "ignore"
  });
  browser = spawn(executable, browserArguments(executable), { cwd: projectRoot, stdio: "ignore" });
  await Promise.all([
    waitFor(`http://127.0.0.1:${port}/__health`, "the production server"),
    waitFor(`http://127.0.0.1:${debugPort}/json/version`, "the browser DevTools endpoint")
  ]);
  report.browserVersion = (await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json()).Browser;
  client = new CdpClient((await pageTarget()).webSocketDebuggerUrl);
  await client.open();
  await client.send("Page.enable");
  await client.send("Runtime.enable");
  await client.send("Log.enable");
  const navigation = await client.send("Page.navigate", { url: appUrl });
  if (navigation.errorText) throw new Error(`Browser could not navigate to the production application: ${navigation.errorText}`);
  await waitForExpression(client, "document.documentElement?.dataset?.appReady === 'true' && Boolean(globalThis.contextLexicon?.snapshot)", "the initialized application");

  report.checks.stalePreview = await runStalePreviewWorkflow(client);

  const seedState = await evaluate(client, `({ batchIds: globalThis.contextLexicon.snapshot.importBatches.map((entry) => entry.id) })`);
  const reuseLabel = `browser node uuid reuse target ${Date.now()}`;
  const seedBatch = await commitImport(client, {
    source: { kind: "synthetic", provider: "browser-cdp", model: "none", title: "Browser node UUID reuse seed" },
    nodes: [{ id: "reuse-seed", label: reuseLabel, kind: "concept" }]
  }, seedState.batchIds);
  if (seedBatch.summary.createdNodes !== 1 || seedBatch.summary.reusedNodes !== 0 || seedBatch.summary.skippedNodes !== 0) {
    throw new Error(`The node UUID reuse seed was not created exactly once: ${JSON.stringify(seedBatch.summary)}`);
  }

  const decisionSeed = await evaluate(client, `(() => {
    const nodes = globalThis.contextLexicon.snapshot.nodes;
    const reusable = nodes.find((node) => node.canonicalLabel === ${JSON.stringify(reuseLabel)});
    const skipped = nodes.find((node) => node.id !== reusable?.id) ?? nodes[1];
    return { reusable, skipped, batchIds: globalThis.contextLexicon.snapshot.importBatches.map((entry) => entry.id) };
  })()`);
  if (!decisionSeed.reusable || !/^node:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(decisionSeed.reusable.id)) {
    throw new Error(`Explicit reuse target was not a generated node:<uuid> canonical ID: ${JSON.stringify(decisionSeed.reusable?.id ?? null)}`);
  }
  const uniqueLabel = `browser import safety ${Date.now()}`;
  const decisionBatch = await commitImport(client, {
    source: { kind: "synthetic", provider: "browser-cdp", model: "none", title: "Browser final-decision safety" },
    nodes: [
      { id: "reuse", label: decisionSeed.reusable.canonicalLabel, kind: decisionSeed.reusable.kind },
      { id: "skip", label: decisionSeed.skipped.canonicalLabel, kind: decisionSeed.skipped.kind },
      { id: "create", label: uniqueLabel, kind: "phrase" }
    ]
  }, decisionSeed.batchIds, [
    { candidateId: "reuse", action: "reuse", existingNodeId: decisionSeed.reusable.id },
    { candidateId: "skip", action: "skip" }
  ]);
  if (decisionBatch.summary.createdNodes !== 1 || decisionBatch.summary.reusedNodes !== 1 || decisionBatch.summary.skippedNodes !== 1) {
    throw new Error(`Final decision counts were not honored: ${JSON.stringify(decisionBatch.summary)}`);
  }
  const decisionEvidence = await evaluate(client, `(() => {
    const snapshot = globalThis.contextLexicon.snapshot;
    const reused = snapshot.nodes.find((node) => node.id === ${JSON.stringify(decisionSeed.reusable.id)});
    return {
      reusedNodeCount: snapshot.nodes.filter((node) => node.normalizedLabel === ${JSON.stringify(decisionSeed.reusable.normalizedLabel)} && node.kind === ${JSON.stringify(decisionSeed.reusable.kind)}).length,
      sourceProvenance: reused?.sourceIds?.includes(${JSON.stringify(decisionBatch.sourceId)}) ?? false,
      invalidReuseTarget: ${JSON.stringify(decisionBatch.diagnostics?.some((item) => item.code === "INVALID_REUSE_TARGET") ?? false)}
    };
  })()`);
  if (decisionEvidence.reusedNodeCount !== 1 || !decisionEvidence.sourceProvenance || decisionEvidence.invalidReuseTarget) {
    throw new Error(`Explicit reuse evidence failed: ${JSON.stringify(decisionEvidence)}`);
  }
  report.checks.finalDecisions = { seededTargetCreated: true, createdNodes: 1, reusedNodes: 1, skippedNodes: 1, createdLabel: uniqueLabel, reuseTargetId: decisionSeed.reusable.id, selectionPersisted: true, ...decisionEvidence };

  const ambiguityLabel = `browser ambiguous exact senses ${Date.now()}`;
  const ambiguitySeedState = await evaluate(client, `({ batchIds: globalThis.contextLexicon.snapshot.importBatches.map((entry) => entry.id) })`);
  const ambiguitySeed = await commitImport(client, {
    source: { kind: "synthetic", provider: "browser-cdp", model: "none", title: "Browser exact-sense ambiguity seed" },
    nodes: [
      { id: "sense-lexeme", label: ambiguityLabel, kind: "lexeme", description: "The written lexical form." },
      { id: "sense-river", label: ambiguityLabel, kind: "concept", description: "A river-side sense." },
      { id: "sense-finance", label: ambiguityLabel, kind: "concept", description: "A financial sense." }
    ]
  }, ambiguitySeedState.batchIds);
  if (ambiguitySeed.summary.createdNodes !== 3 || ambiguitySeed.summary.reusedNodes !== 0 || ambiguitySeed.summary.skippedNodes !== 0) {
    throw new Error(`Ambiguous exact-sense seed did not preserve three identities: ${JSON.stringify(ambiguitySeed.summary)}`);
  }
  const ambiguityTargets = await evaluate(client, `(() => globalThis.contextLexicon.snapshot.nodes
    .filter((node) => node.canonicalLabel === ${JSON.stringify(ambiguityLabel)})
    .map((node) => ({ id: node.id, kind: node.kind, description: node.description })))()`);
  const compatibleTargets = ambiguityTargets.filter((node) => node.kind === "concept").sort((left, right) => left.id.localeCompare(right.id));
  const exactTargetIds = ambiguityTargets.map((node) => node.id).sort((left, right) => left.localeCompare(right));
  if (ambiguityTargets.length !== 3 || compatibleTargets.length !== 2 || ambiguityTargets.some((node) => !/^node:[0-9a-f-]{36}$/i.test(node.id))) {
    throw new Error(`Ambiguous exact-sense targets were not three generated canonical nodes: ${JSON.stringify(ambiguityTargets)}`);
  }

  const runAmbiguityDecision = async (candidateId, action = null, existingNodeId = null) => {
    const state = await evaluate(client, `({ batchIds: globalThis.contextLexicon.snapshot.importBatches.map((entry) => entry.id) })`);
    const decisions = action ? [{ candidateId, action, ...(existingNodeId ? { existingNodeId } : {}) }] : [];
    return commitImport(client, {
      source: { kind: "synthetic", provider: "browser-cdp", model: "none", title: `Browser ambiguity ${action ?? "untouched-create"}` },
      nodes: [{ id: candidateId, label: ambiguityLabel, kind: "concept" }]
    }, state.batchIds, decisions);
  };
  const reuseFirst = await runAmbiguityDecision("ambiguity-reuse-first", "reuse", compatibleTargets[0].id);
  const reuseSecond = await runAmbiguityDecision("ambiguity-reuse-second", "reuse", compatibleTargets[1].id);
  const explicitCreate = await runAmbiguityDecision("ambiguity-explicit-create", "create");
  const explicitSkip = await runAmbiguityDecision("ambiguity-explicit-skip", "skip");
  const untouchedCreate = await runAmbiguityDecision("ambiguity-untouched-create");
  const firstOptions = reuseFirst.browserDecisionEvidence[0]?.options ?? [];
  const firstReuseIds = firstOptions.filter((option) => option.action === "reuse").map((option) => option.existingNodeId);
  const optionContextComplete = firstOptions.filter((option) => option.action === "reuse").every((option) => {
    const target = ambiguityTargets.find((node) => node.id === option.existingNodeId);
    return target && option.text.includes(target.id) && option.text.includes(target.kind) && option.text.includes(target.description);
  });
  const ambiguityEvidence = await evaluate(client, `(() => {
    const nodes = globalThis.contextLexicon.snapshot.nodes.filter((node) => node.canonicalLabel === ${JSON.stringify(ambiguityLabel)});
    return {
      conceptCount: nodes.filter((node) => node.kind === "concept").length,
      lexemeCount: nodes.filter((node) => node.kind === "lexeme").length,
      firstSourceRetained: nodes.find((node) => node.id === ${JSON.stringify(compatibleTargets[0].id)})?.sourceIds?.includes(${JSON.stringify(reuseFirst.sourceId)}) ?? false,
      secondSourceRetained: nodes.find((node) => node.id === ${JSON.stringify(compatibleTargets[1].id)})?.sourceIds?.includes(${JSON.stringify(reuseSecond.sourceId)}) ?? false
    };
  })()`);
  const summaryMatches = (batch, expected) => Object.entries(expected).every(([key, value]) => batch.summary[key] === value);
  if (!summaryMatches(reuseFirst, { createdNodes: 0, reusedNodes: 1, skippedNodes: 0, reviewItems: 0 })
    || !summaryMatches(reuseSecond, { createdNodes: 0, reusedNodes: 1, skippedNodes: 0, reviewItems: 0 })
    || !summaryMatches(explicitCreate, { createdNodes: 1, reusedNodes: 0, skippedNodes: 0, reviewItems: 0 })
    || !summaryMatches(explicitSkip, { createdNodes: 0, reusedNodes: 0, skippedNodes: 1, reviewItems: 0 })
    || !summaryMatches(untouchedCreate, { createdNodes: 1, reusedNodes: 0, skippedNodes: 0, reviewItems: 1 })
    || JSON.stringify(firstReuseIds) !== JSON.stringify(exactTargetIds)
    || !optionContextComplete
    || ambiguityEvidence.conceptCount !== 4
    || ambiguityEvidence.lexemeCount !== 1
    || !ambiguityEvidence.firstSourceRetained
    || !ambiguityEvidence.secondSourceRetained) {
    throw new Error(`Exact-sense ambiguity browser evidence failed: ${JSON.stringify({ reuseFirst: reuseFirst.summary, reuseSecond: reuseSecond.summary, explicitCreate: explicitCreate.summary, explicitSkip: explicitSkip.summary, untouchedCreate: untouchedCreate.summary, firstReuseIds, exactTargetIds, optionContextComplete, ambiguityEvidence })}`);
  }
  report.checks.exactSenseAmbiguity = {
    seededKinds: ambiguityTargets.map((node) => node.kind),
    compatibleTargets: compatibleTargets.map((node) => node.id),
    optionOrder: firstReuseIds,
    deterministicSortedOrder: JSON.stringify(firstReuseIds) === JSON.stringify(exactTargetIds),
    optionContextComplete,
    reuseFirst: reuseFirst.summary,
    reuseSecond: reuseSecond.summary,
    explicitCreate: explicitCreate.summary,
    explicitSkip: explicitSkip.summary,
    untouchedCreate: untouchedCreate.summary,
    ...ambiguityEvidence
  };

  const edgeSeed = await evaluate(client, `(() => {
    const snapshot = globalThis.contextLexicon.snapshot;
    const edge = snapshot.edges[0];
    return {
      edge,
      source: snapshot.nodes.find((node) => node.id === edge.sourceNodeId),
      target: snapshot.nodes.find((node) => node.id === edge.targetNodeId),
      batchIds: snapshot.importBatches.map((entry) => entry.id)
    };
  })()`);
  const edgeBatch = await commitImport(client, {
    source: { kind: "synthetic", provider: "browser-cdp", model: "none", title: "Browser edge evidence" },
    nodes: [
      { id: "source", label: edgeSeed.source.canonicalLabel, kind: edgeSeed.source.kind },
      { id: "target", label: edgeSeed.target.canonicalLabel, kind: edgeSeed.target.kind }
    ],
    edges: [{ source: "source", target: "target", relationType: edgeSeed.edge.relationType, confidence: 0.83, weight: 1, metadata: { assertion: "browser verified" } }]
  }, edgeSeed.batchIds);
  const evidenced = await evaluate(client, `(() => {
    const edge = globalThis.contextLexicon.snapshot.edges.find((entry) => entry.id === ${JSON.stringify(edgeSeed.edge.id)});
    return {
      retained: Boolean(edge?.sourceIds?.includes(${JSON.stringify(edgeBatch.sourceId)}) && edge?.metadata?.evidence?.some((item) => item.sourceId === ${JSON.stringify(edgeBatch.sourceId)} && item.importedConfidence === 0.83)),
      sourceIds: edge?.sourceIds ?? [],
      evidence: edge?.metadata?.evidence ?? [],
      sourceId: ${JSON.stringify(edgeBatch.sourceId)}
    };
  })()`);
  report.checks.edgeEvidenceObserved = { summary: edgeBatch.summary, ...evidenced };
  if (edgeBatch.summary.reusedEdges !== 1 || !evidenced.retained) throw new Error("The existing semantic edge did not retain imported evidence and source provenance.");
  report.checks.edgeEvidence = { reusedEdges: 1, evidenceRetained: true };

  await navigate(client, "packs", "#pack-file");
  const beforePack = await evaluate(client, "globalThis.contextLexicon.snapshot");
  const portablePack = await evaluate(client, "globalThis.contextLexicon.repository.exportPack()");
  portablePack.sources[0] = { ...portablePack.sources[0], rawContent: "synthetic raw content must not survive pack replacement" };
  await attachPack(client, portablePack, "validated-browser-pack.json");
  await submitConfirmation(client);
  await waitForExpression(client, "document.body.innerText.includes('Pack imported') && document.querySelector('[data-action=restore-pack-recovery]')", "successful pack replacement with recovery");
  const rawSourcesRemoved = await evaluate(client, "globalThis.contextLexicon.snapshot.sources.every((source) => !Object.hasOwn(source, 'rawContent'))");
  if (!rawSourcesRemoved) throw new Error("Pack replacement retained raw source content.");
  report.checks.packReplacement = { validatedBeforeConfirmation: true, rawSourcesRemoved: true, recoveryAvailable: true };

  const postReplacement = await evaluate(client, "globalThis.contextLexicon.snapshot");
  const failurePack = await evaluate(client, "globalThis.contextLexicon.repository.exportPack()");
  await evaluate(client, `(() => {
    const database = globalThis.contextLexicon.repository.database;
    globalThis.__contextLexiconOriginalTransaction = database.runTransaction.bind(database);
    database.runTransaction = (storeNames, callback) => globalThis.__contextLexiconOriginalTransaction(storeNames, async (api) => {
      let writes = 0;
      return callback({
        ...api,
        put: async (...args) => {
          writes += 1;
          if (writes === 2) throw new Error("Injected browser pack replacement failure");
          return api.put(...args);
        }
      });
    });
    return true;
  })()`);
  await attachPack(client, failurePack, "failing-browser-pack.json");
  await submitConfirmation(client);
  await waitForExpression(client, "document.body.innerText.includes('Pack import failed')", "injected replacement failure");
  await evaluate(client, `(() => {
    const database = globalThis.contextLexicon.repository.database;
    database.runTransaction = globalThis.__contextLexiconOriginalTransaction;
    delete globalThis.__contextLexiconOriginalTransaction;
    return true;
  })()`);
  const failurePreserved = await evaluate(client, `(() => {
    const sameSnapshot = JSON.stringify(globalThis.contextLexicon.snapshot) === ${JSON.stringify(JSON.stringify(postReplacement))};
    return sameSnapshot && Boolean(document.querySelector('[data-action=restore-pack-recovery]'));
  })()`);
  if (!failurePreserved) throw new Error("The injected replacement failure changed canonical data or discarded the prior recovery snapshot.");
  report.checks.injectedFailure = { workspaceUnchanged: true, priorRecoveryRetained: true };

  await evaluate(client, "document.querySelector('[data-action=restore-pack-recovery]').click(); true");
  await submitConfirmation(client);
  await waitForExpression(client, "document.body.innerText.includes('Prior workspace restored') && !document.querySelector('[data-action=restore-pack-recovery]')", "one-session pack recovery");
  const restored = await evaluate(client, `JSON.stringify(globalThis.contextLexicon.snapshot) === ${JSON.stringify(JSON.stringify(beforePack))}`);
  if (!restored) throw new Error("One-session recovery did not restore the exact pre-replacement workspace.");
  report.checks.oneSessionRecovery = { restoredExactWorkspace: true };

  const exceptions = client.events.filter((event) => event.method === "Runtime.exceptionThrown");
  const expectedVerificationLog = (event) => new URL(String(event.params?.entry?.url ?? appUrl), appUrl).pathname === "/favicon.ico";
  const expectedVerificationLogs = client.events.filter((event) => event.method === "Log.entryAdded" && ["error", "warning"].includes(event.params?.entry?.level) && expectedVerificationLog(event));
  const severeLogs = client.events.filter((event) => event.method === "Log.entryAdded" && ["error", "warning"].includes(event.params?.entry?.level) && !expectedVerificationLog(event));
  if (exceptions.length || severeLogs.length) {
    const details = severeLogs.map((event) => JSON.stringify(event.params?.entry ?? {})).join(" | ");
    throw new Error(`Browser reported ${exceptions.length} uncaught exception(s) and ${severeLogs.length} severe log entr${severeLogs.length === 1 ? "y" : "ies"}: ${details}`);
  }
  report.checks.console = { uncaughtExceptions: 0, severeLogs: 0, expectedVerificationLogs: expectedVerificationLogs.length };
} catch (error) {
  workflowError = error;
} finally {
  try {
    await cleanupBrowserHarness({
      client,
      processes: [
        { process: browser, label: "Import safety browser" },
        { process: server, label: "Import safety server" }
      ],
      temporaryPaths: [{ path: profilePath, options: { recursive: true, force: true } }]
    });
  } catch (error) {
    cleanupError = error;
  }
}

const outcome = finalizeHarnessOutcome({
  report,
  workflowError,
  cleanupError,
  passStatus: "PASS",
  failStatus: "FAIL"
});
try {
  await mkdir(resolve(reportPath, ".."), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(outcome.report, null, 2)}\n`, "utf8");
} catch (reportError) {
  if (!outcome.failure) throw reportError;
  console.error(`Unable to write the failed import-safety report: ${reportError?.message ?? reportError}`);
}
if (outcome.failure) throw outcome.failure;
console.log(`Browser import and pack safety check passed. Report: ${reportPath}`);
