import { access, mkdir, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import {
  cleanupBrowserHarness,
  finalizeHarnessOutcome,
  removeTemporaryPath
} from "./browser-process-cleanup.mjs";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const port = Number(process.env.IMPORT_PERFORMANCE_PORT ?? 4191);
const debugPort = Number(process.env.IMPORT_PERFORMANCE_DEBUG_PORT ?? 9330);
const origin = `http://127.0.0.1:${port}`;
const url = `${origin}/#/import`;
const profilePath = join(projectRoot, ".import-performance-profile");
const reportPath = join(projectRoot, "docs", "import-performance-smoke-report.json");

function sleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function candidateBrowsers() {
  const localAppData = process.env.LOCALAPPDATA ?? "";
  const programFiles = process.env.ProgramFiles ?? "";
  const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "";
  return [
    process.env.CHROMIUM_PATH,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    localAppData && join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
    localAppData && join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
    programFiles && join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
    programFiles && join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
    programFilesX86 && join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe")
  ].filter(Boolean);
}

async function findBrowser() {
  for (const candidate of candidateBrowsers()) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue searching.
    }
  }
  return null;
}

async function waitForServer() {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${origin}/__health`);
      if (response.ok) return;
    } catch {
      // Server may still be starting.
    }
    await sleep(100);
  }
  throw new Error("Import performance server did not become ready.");
}

async function waitForDebugEndpoint() {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      if (response.ok) return response.json();
    } catch {
      // Browser may still be starting.
    }
    await sleep(100);
  }
  throw new Error("Browser DevTools endpoint did not become ready.");
}

async function pageTarget() {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  if (!response.ok) throw new Error(`Unable to read browser targets (${response.status}).`);
  const targets = await response.json();
  const target = targets.find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl);
  if (!target) throw new Error("Browser did not expose a page target.");
  return target;
}

class CdpClient {
  constructor(socketUrl) {
    this.socket = new WebSocket(socketUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }

  async open() {
    await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out opening the DevTools WebSocket.")), 10_000);
      this.socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolvePromise();
      }, { once: true });
      this.socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Unable to open the DevTools WebSocket."));
      }, { once: true });
    });
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
        else pending.resolve(message.result ?? {});
      } else if (message.method) this.events.push(message);
    });
  }

  send(method, params = {}, timeoutMs = 60_000) {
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

async function evaluate(client, expression, timeoutMs = 60_000) {
  const evaluated = await client.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true
  }, timeoutMs);
  if (evaluated.exceptionDetails) {
    const description = evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text ?? "Unknown browser exception";
    throw new Error(`Browser evaluation failed: ${description}`);
  }
  return evaluated.result?.value;
}

async function waitFor(client, expression, description, attempts = 400) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      if (await evaluate(client, expression, 10_000)) return;
    } catch {
      // A service-worker transition may briefly replace the execution context.
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

function browserArguments(browserPath) {
  const isEdge = /msedge/i.test(browserPath);
  return [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--metrics-recording-only",
    "--no-first-run",
    "--mute-audio",
    "--window-size=1440,1000",
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profilePath}`,
    ...(isEdge ? ["--edge-skip-compat-layer-relaunch"] : []),
    "about:blank"
  ];
}

const browserPath = await findBrowser();
if (!browserPath) {
  console.error("Required import-performance verification could not find Chromium, Chrome, or Edge. Set CHROMIUM_PATH.");
  process.exit(1);
}

await mkdir(join(projectRoot, "docs"), { recursive: true });
await removeTemporaryPath(profilePath, { recursive: true, force: true });
await removeTemporaryPath(reportPath, { force: true });

let server;
let browser;
let client;
let browserVersion = null;
let workflowError = null;
let cleanupError = null;
let successMessage = null;
let report = { checkedAt: new Date().toISOString(), browserPath };

try {
  server = spawn(process.execPath, [join(projectRoot, "scripts", "serve.mjs"), "--dist"], {
    cwd: projectRoot,
    env: { ...process.env, PORT: String(port) },
    stdio: "ignore"
  });
  browser = spawn(browserPath, browserArguments(browserPath), {
    cwd: projectRoot,
    stdio: "ignore"
  });
  [, browserVersion] = await Promise.all([waitForServer(), waitForDebugEndpoint()]);
  const target = await pageTarget();
  client = new CdpClient(target.webSocketDebuggerUrl);
  await client.open();
  await client.send("Page.enable");
  await client.send("Runtime.enable");
  await client.send("Log.enable");
  const navigation = await client.send("Page.navigate", { url });
  if (navigation.errorText) throw new Error(`Browser could not open the app: ${navigation.errorText}`);
  await waitFor(client, `document.documentElement?.dataset?.appReady === "true" && location.hash === "#/import" && document.querySelector("#import-raw")`, "Import Studio");

  const seeded = await evaluate(client, `(async () => {
    const timestamp = new Date().toISOString();
    const records = Array.from({ length: 10_000 }, (_, index) => {
      const stamp = String(index).padStart(6, "0");
      const label = "electrophysiological synchronization " + stamp;
      return {
        id: "performance:existing:" + index,
        canonicalLabel: label,
        normalizedLabel: label.toLocaleLowerCase("en-US"),
        kind: "phrase",
        description: "Synthetic performance fixture",
        language: "en",
        tags: ["performance-fixture"],
        features: { letterCount: label.replace(/[^a-z]/gi, "").length, wordCount: 3, syllableCount: 10, technicality: 0.8, rarity: 0.6, specificity: 0.7, ambiguity: 0.1 },
        confidence: 0.8,
        status: "accepted",
        createdAt: timestamp,
        updatedAt: timestamp
      };
    });
    await globalThis.contextLexicon.repository.database.bulkPut("nodes", records);
    await globalThis.contextLexicon.reload(false);
    return {
      nodeCount: globalThis.contextLexicon.snapshot.nodes.length,
      edgeCount: globalThis.contextLexicon.snapshot.edges.length,
      importCount: globalThis.contextLexicon.snapshot.importBatches.length,
      collectionCount: globalThis.contextLexicon.snapshot.collections.length,
      scaffoldCount: globalThis.contextLexicon.snapshot.scaffolds.length,
      sourceCount: globalThis.contextLexicon.snapshot.sources.length,
      reviewCount: globalThis.contextLexicon.snapshot.reviewItems.length
    };
  })()`, 120_000);
  if (seeded.nodeCount < 10_000) throw new Error("Unable to seed the realistic existing vocabulary fixture.");

  const startedAt = Date.now();
  await evaluate(client, `(() => {
    globalThis.__importHeartbeat = 0;
    globalThis.__importHeartbeatTimer = setInterval(() => { globalThis.__importHeartbeat += 1; }, 5);
    const input = document.querySelector("#import-raw");
    input.value = Array.from({ length: 1_000 }, (_, index) => "electrophysiolgical synchronization " + String(index + 20_000).padStart(6, "0")).join("\\n");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('[data-action="analyze"]').click();
    return true;
  })()`);
  await waitFor(client, `Boolean(document.querySelector("[data-analysis-progress]")) || Boolean(globalThis.contextLexicon?.state?.importAnalysis)`, "visible progress or completed bounded analysis");

  let responsivePolls = 0;
  let maximumObservedPercent = 0;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const state = await evaluate(client, `({
      status: globalThis.contextLexicon?.state?.importAnalysisProgress?.status ?? null,
      percent: globalThis.contextLexicon?.state?.importAnalysisProgress?.percent ?? 0,
      complete: Boolean(globalThis.contextLexicon?.state?.importAnalysis),
      heartbeat: globalThis.__importHeartbeat ?? 0
    })`);
    responsivePolls += 1;
    maximumObservedPercent = Math.max(maximumObservedPercent, Number(state.percent ?? 0));
    if (state.complete) break;
    await sleep(50);
  }
  await waitFor(client, `Boolean(globalThis.contextLexicon?.state?.importAnalysis)`, "large bounded analysis completion");
  const elapsedMs = Date.now() - startedAt;
  const completed = await evaluate(client, `(() => {
    clearInterval(globalThis.__importHeartbeatTimer);
    const analysis = globalThis.contextLexicon.state.importAnalysis;
    return {
      metrics: analysis.duplicateAnalysis,
      progressPanelGone: !document.querySelector("[data-analysis-progress]"),
      previewVisible: Boolean(document.querySelector('[data-action="commit"]')),
      heartbeat: globalThis.__importHeartbeat,
      nodeCount: globalThis.contextLexicon.snapshot.nodes.length,
      edgeCount: globalThis.contextLexicon.snapshot.edges.length,
      importCount: globalThis.contextLexicon.snapshot.importBatches.length,
      collectionCount: globalThis.contextLexicon.snapshot.collections.length,
      scaffoldCount: globalThis.contextLexicon.snapshot.scaffolds.length,
      sourceCount: globalThis.contextLexicon.snapshot.sources.length,
      reviewCount: globalThis.contextLexicon.snapshot.reviewItems.length
    };
  })()`);
  if (!completed.progressPanelGone || !completed.previewVisible) throw new Error("Large analysis did not transition from progress to the normal staged preview.");
  if (completed.metrics.importedCandidates !== 1_000 || completed.metrics.existingNodes < 10_000) throw new Error("Large analysis metrics do not describe the requested fixture.");
  if (completed.metrics.expensiveComparisons > 160_000) throw new Error("Large analysis exceeded the 160-comparison per-candidate budget.");
  if (responsivePolls < 1) throw new Error("The page did not expose an observable import-analysis state.");
  for (const field of ["nodeCount", "edgeCount", "importCount", "collectionCount", "scaffoldCount", "sourceCount", "reviewCount"]) {
    if (completed[field] !== seeded[field]) throw new Error(`Analysis mutated ${field} before commit.`);
  }

  await evaluate(client, `(() => {
    globalThis.__cancelHeartbeat = 0;
    globalThis.__cancelHeartbeatTimer = setInterval(() => { globalThis.__cancelHeartbeat += 1; }, 0);
    document.querySelector('[data-action="discard"]').click();
    const input = document.querySelector("#import-raw");
    input.value = Array.from({ length: 10_000 }, (_, index) => "electrophysiolgical synchronization " + String(index + 30_000).padStart(6, "0")).join("\\n");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('[data-action="analyze"]').click();
    return true;
  })()`);
  let cancellationProgress = null;
  let cancellationProbe = null;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    cancellationProbe = await evaluate(client, `({
      status: globalThis.contextLexicon?.state?.importAnalysisProgress?.status ?? null,
      stage: globalThis.contextLexicon?.state?.importAnalysisProgress?.stage ?? null,
      processed: globalThis.contextLexicon?.state?.importAnalysisProgress?.processed ?? 0,
      total: globalThis.contextLexicon?.state?.importAnalysisProgress?.total ?? 0,
      hasController: Boolean(globalThis.contextLexicon?.state?.importAnalysisController),
      hasAnalysis: Boolean(globalThis.contextLexicon?.state?.importAnalysis),
      heartbeat: globalThis.__cancelHeartbeat ?? 0
    })`);
    if (cancellationProbe.stage === "comparing" && cancellationProbe.processed >= 100) {
      cancellationProgress = cancellationProbe;
      break;
    }
    await sleep(1);
  }
  if (!cancellationProgress) throw new Error(`Timed out waiting for cancellable analysis progress. Last state: ${JSON.stringify(cancellationProbe)}`);
  await evaluate(client, `document.querySelector('[data-action="cancel-analysis"]').click(); true`);
  await waitFor(client, `globalThis.contextLexicon?.state?.importAnalysisProgress?.status === "cancelled" && !globalThis.contextLexicon?.state?.importAnalysisController`, "analysis cancellation");
  const cancelled = await evaluate(client, `(() => {
    clearInterval(globalThis.__cancelHeartbeatTimer);
    return {
      status: globalThis.contextLexicon.state.importAnalysisProgress.status,
      analysis: Boolean(globalThis.contextLexicon.state.importAnalysis),
      nodeCount: globalThis.contextLexicon.snapshot.nodes.length,
      edgeCount: globalThis.contextLexicon.snapshot.edges.length,
      importCount: globalThis.contextLexicon.snapshot.importBatches.length,
      collectionCount: globalThis.contextLexicon.snapshot.collections.length,
      scaffoldCount: globalThis.contextLexicon.snapshot.scaffolds.length,
      sourceCount: globalThis.contextLexicon.snapshot.sources.length,
      reviewCount: globalThis.contextLexicon.snapshot.reviewItems.length,
      cancellationVisible: document.body.innerText.includes("Analysis cancelled"),
      heartbeat: globalThis.__cancelHeartbeat
    };
  })()`);
  if (cancelled.analysis || !cancelled.cancellationVisible) throw new Error("Cancelled analysis exposed a partial review result.");
  if (cancelled.heartbeat < 1) throw new Error("The cancellable analysis did not demonstrate an event-loop heartbeat while making progress.");
  for (const field of ["nodeCount", "edgeCount", "importCount", "collectionCount", "scaffoldCount", "sourceCount", "reviewCount"]) {
    if (cancelled[field] !== seeded[field]) throw new Error(`Cancellation mutated ${field}.`);
  }

  const exceptions = client.events.filter((event) => event.method === "Runtime.exceptionThrown");
  const severeLogs = client.events.filter((event) => event.method === "Log.entryAdded" && ["error", "warning"].includes(event.params?.entry?.level));
  const expectedVerificationLog = (event) => new URL(String(event.params?.entry?.url ?? url), url).pathname === "/favicon.ico";
  const expectedVerificationLogs = severeLogs.filter(expectedVerificationLog);
  const actionableLogs = severeLogs.filter((event) => !expectedVerificationLog(event));
  if (exceptions.length) throw new Error(`Browser reported ${exceptions.length} uncaught exception(s).`);
  if (actionableLogs.length) throw new Error(`Browser reported ${actionableLogs.length} warning/error log entr${actionableLogs.length === 1 ? "y" : "ies"}.`);

  report = {
    checkedAt: new Date().toISOString(),
    browserPath,
    browserVersion: browserVersion.Browser ?? browserVersion["User-Agent"] ?? "unknown",
    existingNodes: completed.metrics.existingNodes,
    importedCandidates: completed.metrics.importedCandidates,
    elapsedMs,
    expensiveComparisons: completed.metrics.expensiveComparisons,
    maximumComparisonsPerCandidate: completed.metrics.maximumComparisonsPerCandidate,
    cappedCandidates: completed.metrics.cappedCandidates,
    exhaustive: completed.metrics.exhaustive,
    heartbeatTicks: cancelled.heartbeat,
    initialHeartbeatTicks: completed.heartbeat,
    responsivePolls,
    maximumObservedPercent,
    canonicalBefore: seeded,
    canonicalAfterCancellation: cancelled,
    cancellationProgress,
    cancellationStatus: cancelled.status,
    exceptions: exceptions.length,
    actionableLogs: actionableLogs.length,
    expectedVerificationLogs: expectedVerificationLogs.length
  };
  successMessage = `Import performance workflow passed in ${browserVersion.Browser ?? "the detected browser"}: ${completed.metrics.expensiveComparisons.toLocaleString()} comparisons in ${elapsedMs} ms.`;
} catch (error) {
  workflowError = error;
} finally {
  try {
    await cleanupBrowserHarness({
      client,
      processes: [
        { process: browser, label: "Import performance browser" },
        { process: server, label: "Import performance server" }
      ],
      temporaryPaths: [{ path: profilePath, options: { recursive: true, force: true } }]
    });
  } catch (error) {
    cleanupError = error;
  }
}

const outcome = finalizeHarnessOutcome({ report, workflowError, cleanupError, passStatus: "PASS", failStatus: "FAIL" });
try {
  await writeFile(reportPath, `${JSON.stringify(outcome.report, null, 2)}\n`, "utf8");
} catch (reportError) {
  if (!outcome.failure) throw reportError;
  console.error(`Unable to write the failed import-performance report: ${reportError?.message ?? reportError}`);
}
if (outcome.failure) throw outcome.failure;
console.log(successMessage);
