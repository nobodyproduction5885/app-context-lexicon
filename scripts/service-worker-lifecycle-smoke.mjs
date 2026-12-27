import http from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { findBrowser } from "./browser-discovery.mjs";
import { cleanupBrowserHarness, finalizeHarnessOutcome, removeTemporaryPath } from "./browser-process-cleanup.mjs";
import { createOfflineBuild, injectServiceWorkerRevision } from "./offline-assets.mjs";
import { cacheControlFor, isNavigationRequest, mimeTypeFor, requestPathname, safeRequestPath } from "./server-policy.mjs";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const port = Number(process.env.SW_LIFECYCLE_PORT ?? 4193);
const debugPort = Number(process.env.SW_LIFECYCLE_DEBUG_PORT ?? 9333);
const origin = `http://127.0.0.1:${port}`;
const profilePath = join(projectRoot, ".sw-lifecycle-profile");
const fixtureRoot = join(projectRoot, ".sw-lifecycle-builds");
const reportPath = join(projectRoot, "docs", "service-worker-lifecycle-report.json");
const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));

function sleep(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)); }

async function prepareBuild(destination, marker) {
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  await cp(join(projectRoot, "app"), destination, { recursive: true });
  await cp(join(projectRoot, "schemas"), join(destination, "schemas"), { recursive: true });
  await cp(join(projectRoot, "examples"), join(destination, "examples"), { recursive: true });
  const markerPath = join(destination, "revision-marker.txt");
  await writeFile(markerPath, `${marker}\n`, "utf8");
  const workerPath = join(destination, "sw.js");
  const template = await readFile(workerPath, "utf8");
  const offline = await createOfflineBuild({ destination, appVersion: packageJson.version, serviceWorkerTemplate: template });
  const builtAt = new Date(0).toISOString();
  await writeFile(join(destination, "version.json"), `${JSON.stringify({ name: packageJson.name, version: packageJson.version, revision: offline.revision, builtAt, runtime: "dependency-free-web" }, null, 2)}\n`);
  await writeFile(join(destination, "asset-manifest.json"), `${JSON.stringify({ ...offline.manifest, generatedAt: builtAt }, null, 2)}\n`);
  await writeFile(workerPath, injectServiceWorkerRevision(template, offline.revision));
  return { revision: offline.revision, assets: offline.manifest.assets };
}

function headers(contentType, cacheControl, extra = {}) {
  return {
    "content-type": contentType,
    "cache-control": cacheControl,
    "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    ...extra
  };
}

function createFixtureServer(state) {
  return http.createServer((request, response) => {
    if (request.url === "/__health") {
      response.writeHead(200, headers("application/json", "no-store"));
      response.end(JSON.stringify({ ok: true, revision: state.revision }));
      return;
    }
    const pathname = requestPathname(request.url);
    if (state.failedAsset && pathname === state.failedAsset) {
      response.writeHead(503, headers("text/plain; charset=utf-8", "no-store"));
      response.end("Synthetic required-shell failure");
      return;
    }
    let path = safeRequestPath(state.root, request.url);
    if (!path) {
      response.writeHead(400, headers("text/plain", "no-store"));
      response.end("Invalid path");
      return;
    }
    if (existsSync(path) && statSync(path).isDirectory()) path = join(path, "index.html");
    if (!existsSync(path)) {
      if (isNavigationRequest(request)) path = join(state.root, "index.html");
      else {
        response.writeHead(404, headers("text/plain", "no-store"));
        response.end("Not found");
        return;
      }
    }
    response.writeHead(200, headers(mimeTypeFor(path), cacheControlFor(pathname, true), basename(path) === "sw.js" ? { "service-worker-allowed": "/" } : {}));
    createReadStream(path).pipe(response);
  });
}

class CdpClient {
  constructor(url) { this.socket = new WebSocket(url); this.nextId = 1; this.pending = new Map(); this.events = []; }
  async open() {
    await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out opening DevTools.")), 10_000);
      this.socket.addEventListener("open", () => { clearTimeout(timer); resolvePromise(); }, { once: true });
      this.socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Unable to open DevTools.")); }, { once: true });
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
  send(method, params = {}, timeoutMs = 30_000) {
    const id = this.nextId++;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out.`)); }, timeoutMs);
      this.pending.set(id, { method, resolve: (value) => { clearTimeout(timer); resolvePromise(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.socket.close(); } catch { /* best effort */ } }
}

async function evaluate(client, expression) {
  const value = await client.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description ?? value.exceptionDetails.text ?? "Browser exception");
  return value.result?.value;
}

async function waitFor(client, expression, description, attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try { if (await evaluate(client, expression)) return; } catch { /* activation may replace the context */ }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function evaluateWhenReady(client, expression, description, attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const result = await evaluate(client, expression);
      if (result) return result;
    } catch { /* activation may replace the context */ }
    await sleep(100);
  }
  throw new Error(`Timed out collecting ${description}.`);
}

async function waitForUrl(url, description) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try { if ((await fetch(url)).ok) return; } catch { /* startup */ }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

function browserArguments(browser) {
  return ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-background-networking", "--disable-breakpad", "--disable-crash-reporter", "--disable-component-update", "--disable-extensions", "--disable-sync", "--no-first-run", "--mute-audio", "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profilePath}`, ...(/msedge/i.test(browser) ? ["--edge-skip-compat-layer-relaunch"] : []), "about:blank"];
}

await mkdir(join(projectRoot, "docs"), { recursive: true });
await removeTemporaryPath(profilePath, { recursive: true, force: true });
await removeTemporaryPath(fixtureRoot, { recursive: true, force: true });
const buildA = await prepareBuild(join(fixtureRoot, "a"), "revision-a");
const buildB = await prepareBuild(join(fixtureRoot, "b"), "revision-b");
if (buildA.revision === buildB.revision) throw new Error("The A and B fixture revisions are identical.");
const failedAsset = buildA.assets.find((asset) => asset.endsWith("revision-marker.txt")) ?? "./revision-marker.txt";
const failedAssetPath = new URL(failedAsset, origin).pathname;
const state = { root: join(fixtureRoot, "a"), revision: buildA.revision, failedAsset: failedAssetPath };
const server = createFixtureServer(state);
const browserPath = await findBrowser();
if (!browserPath) throw new Error("Required service-worker lifecycle verification could not find Chromium, Chrome, or Edge.");
let browser;
let client;
let workflowError = null;
let cleanupError = null;
let report = { checkedAt: new Date().toISOString(), browserPath, revisionA: buildA.revision, revisionB: buildB.revision };

try {
  await new Promise((resolvePromise, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolvePromise); });
  browser = spawn(browserPath, browserArguments(browserPath), { cwd: projectRoot, stdio: "ignore" });
  await Promise.all([waitForUrl(`${origin}/__health`, "fixture server"), waitForUrl(`http://127.0.0.1:${debugPort}/json/version`, "browser DevTools")]);
  const version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  client = new CdpClient(targets.find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl).webSocketDebuggerUrl);
  await client.open();
  await client.send("Page.enable"); await client.send("Runtime.enable"); await client.send("Log.enable"); await client.send("Network.enable");
  await client.send("Page.navigate", { url: `${origin}/?sw=off#/dashboard` });
  await waitFor(client, `document.documentElement?.dataset?.appReady === "true" && Boolean(globalThis.contextLexicon?.repository?.database)`, "initial application repository");
  const beforeMarker = await evaluate(client, `(async () => {
    await globalThis.contextLexicon.repository.database.put("settings", { id: "sw-lifecycle-marker", value: "preserved" });
    const unrelated = await caches.open("unrelated-cache");
    await unrelated.put("/unrelated", new Response("keep"));
    return globalThis.contextLexicon.snapshot.nodes.length;
  })()`);
  await client.send("Page.navigate", { url: `${origin}/#/dashboard` });
  try {
    await waitFor(client, `globalThis.contextLexiconDiagnostics?.serviceWorker?.status === "failed"`, "failed clean install diagnostics", 400);
  } catch (error) {
    const observed = await evaluate(client, `(async () => ({
      diagnostics: globalThis.contextLexiconDiagnostics?.serviceWorker ?? null,
      controlled: Boolean(navigator.serviceWorker.controller),
      registration: await navigator.serviceWorker.getRegistration("./").then((entry) => entry ? ({ installing: entry.installing?.state ?? null, waiting: entry.waiting?.state ?? null, active: entry.active?.state ?? null }) : null),
      cacheKeys: await caches.keys()
    }))()`);
    throw new Error(`${error.message} Observed ${JSON.stringify(observed)}`);
  }
  const failedInstall = await evaluate(client, `(async () => ({
    diagnostics: globalThis.contextLexiconDiagnostics.serviceWorker,
    controlled: Boolean(navigator.serviceWorker.controller),
    contextCaches: (await caches.keys()).filter((key) => key.startsWith("context-lexicon-shell-")),
    unrelatedCache: (await caches.keys()).includes("unrelated-cache"),
    marker: await globalThis.contextLexicon.repository.database.get("settings", "sw-lifecycle-marker"),
    nodeCount: globalThis.contextLexicon.snapshot.nodes.length
  }))()`);
  if (failedInstall.controlled || failedInstall.contextCaches.length || !failedInstall.unrelatedCache || failedInstall.marker?.value !== "preserved" || failedInstall.nodeCount !== beforeMarker) throw new Error(`Failed-install invariants failed: ${JSON.stringify(failedInstall)}`);

  state.failedAsset = null;
  await client.send("Page.navigate", { url: `${origin}/?retry=1#/dashboard` });
  await waitFor(client, `globalThis.contextLexiconDiagnostics?.serviceWorker?.status === "ready"`, "clean retry readiness");
  await waitFor(client, `Boolean(navigator.serviceWorker.controller)`, "revision A control");
  await waitFor(client, `Boolean(globalThis.contextLexicon?.repository?.database)`, "revision A application repository");
  const activeA = await evaluate(client, `(async () => ({
    controller: navigator.serviceWorker.controller?.scriptURL ?? null,
    caches: await caches.keys(),
    marker: await globalThis.contextLexicon.repository.database.get("settings", "sw-lifecycle-marker")
  }))()`);

  state.root = join(fixtureRoot, "b"); state.revision = buildB.revision;
  const updateStart = await evaluate(client, `(async () => {
    const registration = await navigator.serviceWorker.getRegistration("./");
    await registration.update();
    return true;
  })()`);
  if (!updateStart) throw new Error("Revision B update was not requested.");
  await waitFor(client, `(async () => Boolean((await navigator.serviceWorker.getRegistration("./"))?.waiting))()`, "revision B waiting worker");
  const waiting = await evaluate(client, `(async () => {
    const registration = await navigator.serviceWorker.getRegistration("./");
    const version = await fetch("./version.json", { cache: "no-store" }).then((response) => response.json());
    return {
      waitingState: registration.waiting.state,
      waitingScriptURL: registration.waiting.scriptURL,
      servedRevision: version.revision,
      incumbentActive: registration.active?.state,
      diagnostics: globalThis.contextLexiconDiagnostics?.serviceWorker ?? null
    };
  })()`);
  await client.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    if (sessionStorage.getItem("sw-observe-product-reopen") === "1") {
      const pageLoads = Number(sessionStorage.getItem("sw-product-page-loads") || "0") + 1;
      sessionStorage.setItem("sw-product-page-loads", String(pageLoads));
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        const count = Number(sessionStorage.getItem("sw-controller-changes") || "0") + 1;
        sessionStorage.setItem("sw-controller-changes", String(count));
      }, { once: true });
    }
  ` });
  await evaluate(client, `(() => {
    sessionStorage.setItem("sw-controller-changes", "0");
    sessionStorage.setItem("sw-product-page-loads", "0");
    sessionStorage.setItem("sw-observe-product-reopen", "1");
    location.reload();
    return true;
  })()`);
  await waitFor(client, `(async () => {
    const registration = await navigator.serviceWorker.getRegistration("./");
    const keys = (await caches.keys()).filter((key) => key.startsWith("context-lexicon-shell-"));
    const navigationType = performance.getEntriesByType("navigation")[0]?.type ?? null;
    return document.documentElement?.dataset?.appReady === "true"
      && Boolean(navigator.serviceWorker.controller)
      && Boolean(globalThis.contextLexicon?.repository?.database)
      && Number(sessionStorage.getItem("sw-controller-changes") ?? 0) === 1
      && Number(sessionStorage.getItem("sw-product-page-loads") ?? 0) === 2
      && navigationType === "reload"
      && registration?.active?.state === "activated"
      && !registration.waiting
      && keys.length === 1
      && keys[0] === ${JSON.stringify(`context-lexicon-shell-${buildB.revision}`)};
  })()`, "revision B controlled application reload and cache convergence");
  const upgraded = await evaluateWhenReady(client, `(async () => {
    const database = globalThis.contextLexicon?.repository?.database;
    if (!database) return null;
    const [version, keys, marker, registration] = await Promise.all([
      fetch("./version.json", { cache: "no-store" }).then((response) => response.json()),
      caches.keys(),
      database.get("settings", "sw-lifecycle-marker"),
      navigator.serviceWorker.getRegistration("./")
    ]);
    return {
      version,
      controllerChanges: Number(sessionStorage.getItem("sw-controller-changes") ?? 0),
      productPageLoads: Number(sessionStorage.getItem("sw-product-page-loads") ?? 0),
      navigationType: performance.getEntriesByType("navigation")[0]?.type ?? null,
      activeState: registration?.active?.state ?? null,
      waitingState: registration?.waiting?.state ?? null,
      contextCaches: keys.filter((key) => key.startsWith("context-lexicon-shell-")),
      unrelatedCache: keys.includes("unrelated-cache"),
      marker,
      diagnostics: globalThis.contextLexiconDiagnostics?.serviceWorker ?? null
    };
  })()`, "revision B activation evidence");
  if (waiting.servedRevision !== buildB.revision || waiting.waitingState !== "installed" || waiting.incumbentActive !== "activated" || waiting.diagnostics?.status !== "update-available" || waiting.diagnostics?.scriptURL !== waiting.waitingScriptURL) throw new Error(`A->B waiting-state proof failed: ${JSON.stringify(waiting)}`);
  if (upgraded.version.revision !== buildB.revision || upgraded.controllerChanges !== 1 || upgraded.productPageLoads !== 2 || upgraded.navigationType !== "reload" || upgraded.activeState !== "activated" || upgraded.waitingState !== null || upgraded.contextCaches.length !== 1 || upgraded.contextCaches[0] !== `context-lexicon-shell-${buildB.revision}` || !upgraded.unrelatedCache || upgraded.marker?.value !== "preserved") throw new Error(`A->B activation invariants failed: ${JSON.stringify(upgraded)}`);
  const exceptions = client.events.filter((event) => event.method === "Runtime.exceptionThrown");
  const severe = client.events.filter((event) => event.method === "Log.entryAdded" && ["error", "warning"].includes(event.params?.entry?.level));
  const expected = severe.filter((event) => {
    const entry = event.params?.entry ?? {};
    const pathname = new URL(entry.url ?? origin, origin).pathname;
    return pathname === failedAssetPath || pathname === "/favicon.ico" || String(entry.text ?? "").includes("503");
  });
  const actionable = severe.filter((event) => !expected.includes(event));
  if (exceptions.length || actionable.length) throw new Error(`Browser lifecycle logs were not clean: exceptions=${exceptions.length}, actionable=${actionable.length}, details=${JSON.stringify(actionable.map((event) => event.params?.entry ?? {}))}`);
  report = { ...report, status: "PASS", browserVersion: version.Browser, failedAsset: failedAssetPath, failedInstall, retry: activeA, waiting, upgraded, exceptions: exceptions.length, actionableLogs: actionable.length, expectedFailureLogs: expected.length };
} catch (error) {
  workflowError = error;
} finally {
  try {
    await cleanupBrowserHarness({ client, processes: [{ process: browser, label: "Service-worker lifecycle browser" }], temporaryPaths: [{ path: profilePath, options: { recursive: true, force: true } }, { path: fixtureRoot, options: { recursive: true, force: true } }] });
    await new Promise((resolvePromise) => server.close(resolvePromise));
  } catch (error) { cleanupError = error; }
}

const outcome = finalizeHarnessOutcome({ report, workflowError, cleanupError, passStatus: "PASS", failStatus: "FAIL" });
await writeFile(reportPath, `${JSON.stringify(outcome.report, null, 2)}\n`, "utf8");
if (outcome.failure) throw outcome.failure;
console.log(`Service-worker failed-install and ${buildA.revision} -> ${buildB.revision} upgrade workflow passed.`);
