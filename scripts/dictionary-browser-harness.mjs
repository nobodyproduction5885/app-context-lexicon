import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser } from "./browser-discovery.mjs";
import { cleanupBrowserHarness, finalizeHarnessOutcome } from "./browser-process-cleanup.mjs";
export const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const delay = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));
async function freePort() {
  const server = createServer(); await new Promise((resolvePromise, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolvePromise); });
  const port = server.address().port; await new Promise(resolvePromise => server.close(resolvePromise)); return port;
}
class Client {
  constructor(url) { this.socket = new WebSocket(url); this.nextId = 0; this.pending = new Map(); this.events = []; }
  async open() {
    await new Promise((resolvePromise, reject) => {
      const timeout = setTimeout(() => reject(new Error("DevTools connection timed out.")), 15000);
      this.socket.addEventListener("open", () => { clearTimeout(timeout); resolvePromise(); }, { once: true });
      this.socket.addEventListener("error", () => { clearTimeout(timeout); reject(new Error("DevTools connection failed.")); }, { once: true });
    });
    this.socket.addEventListener("message", event => {
      const message = JSON.parse(String(event.data));
      if (!message.id) { this.events.push(message); return; }
      const callback = this.pending.get(message.id); if (!callback) return; this.pending.delete(message.id);
      if (message.error) callback.reject(new Error(callback.method + ": " + message.error.message)); else callback.resolve(message.result ?? {});
    });
  }
  send(method, params = {}, timeoutMs = 30000) {
    const id = ++this.nextId;
    return new Promise((resolvePromise, reject) => {
      const timeout = setTimeout(() => { this.pending.delete(id); reject(new Error(method + " timed out.")); }, timeoutMs);
      this.pending.set(id, { method, resolve: value => { clearTimeout(timeout); resolvePromise(value); }, reject: error => { clearTimeout(timeout); reject(error); } });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async close() {
    try { this.socket.close(); } catch {}
  }
}
async function waitHttp(url) {
  for (let i = 0; i < 150; i++) { try { const response = await fetch(url); if (response.ok) return response; } catch {} await delay(100); }
  throw new Error("Harness endpoint did not become ready.");
}
export async function evaluate(client, expression, timeoutMs = 180000) {
  const result = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "Browser evaluation failed.");
  return result.result?.value;
}
export async function waitExpression(client, expression, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await evaluate(client, expression, 30000)) return; await delay(100); }
  throw new Error("Timed out waiting for " + label);
}
export async function runBrowserHarness(name, workflow) {
  const reportDirectory = process.env.DICTIONARY_REPORT_DIR ?? join(tmpdir(), "context-lexicon-dictionary-evidence");
  const reportPath = join(reportDirectory, name + ".json");
  const report = { checkedAt: new Date().toISOString(), productionBuild: true,
    head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: projectRoot, encoding: "utf8" }).trim(),
    worktreeDirty: Boolean(execFileSync("git", ["status", "--porcelain=v1"], { cwd: projectRoot, encoding: "utf8" }).trim()), checks: {} };
  let browser, server, client, profile, workflowError, cleanupError;
  try {
    const executable = await findBrowser(); if (!executable) throw new Error("A Chromium-family browser is required. No browser workflow may be skipped.");
    const port = await freePort(), debugPort = await freePort(), origin = "http://127.0.0.1:" + port;
    profile = await mkdtemp(join(tmpdir(), "context-lexicon-dictionary-")); report.temporaryProfile = profile; await mkdir(reportDirectory, { recursive: true });
    server = spawn(process.execPath, [join(projectRoot, "scripts/serve.mjs"), "--dist", "--port=" + port], { cwd: projectRoot, env: { ...process.env, HOST: "127.0.0.1", PORT: String(port) }, stdio: "ignore", windowsHide: true });
    const browserArgs = ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-background-networking", "--disable-component-update", "--disable-extensions", "--disable-sync", "--no-first-run", "--mute-audio", "--window-size=1440,1000", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=" + debugPort, "--user-data-dir=" + profile, ...(/msedge/i.test(executable) ? ["--edge-skip-compat-layer-relaunch"] : []), "about:blank"];
    const launchBrowser=()=>spawn(executable,browserArgs,{cwd:projectRoot,stdio:"ignore",windowsHide:true});
    browser=launchBrowser();
    const [health, version] = await Promise.all([waitHttp(origin + "/__health"), waitHttp("http://127.0.0.1:" + debugPort + "/json/version")]);
    const served = await health.json(); if (!served.productionBuild || resolve(served.root) !== join(projectRoot, "dist")) throw new Error("The harness is not serving this checkout's production build.");
    report.browser = executable; report.browserVersion = (await version.json()).Browser;
    const targets = await (await fetch("http://127.0.0.1:" + debugPort + "/json/list")).json();
    const target = targets.find(item => item.type === "page" && item.webSocketDebuggerUrl); if (!target) throw new Error("No isolated page target.");
    client = new Client(target.webSocketDebuggerUrl); await client.open();
    for (const method of ["Page.enable", "Runtime.enable", "Log.enable", "Network.enable"]) await client.send(method);
    const relaunch = async ({offline=false,url=origin+"/"}={}) => {
      const priorEvents=[...client.events];
      await cleanupBrowserHarness({client,processes:[{process:browser,label:name+" relaunch browser"}],temporaryPaths:[]});
      browser=launchBrowser();
      await waitHttp("http://127.0.0.1:"+debugPort+"/json/version");
      const freshTargets=await (await fetch("http://127.0.0.1:"+debugPort+"/json/list")).json();
      const fresh=freshTargets.find(item=>item.type==="page"&&item.webSocketDebuggerUrl);
      if(!fresh)throw new Error("No page after owned browser relaunch.");
      client=new Client(fresh.webSocketDebuggerUrl);await client.open();client.events=priorEvents;
      for(const method of ["Page.enable","Runtime.enable","Log.enable","Network.enable"])await client.send(method);
      if(offline)await client.send("Network.emulateNetworkConditions",{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
      await client.send("Page.navigate",{url});return client;
    };
    await workflow({ client, origin, report, reportDirectory, relaunch });
    const exceptions = client.events.filter(event => event.method === "Runtime.exceptionThrown");
    const expectedLog = (event, index) => {
      const entry = event.params?.entry; if (!entry) return false;
      const path = new URL(entry.url ?? origin, origin).pathname;
      return path === "/favicon.ico" && entry.text.includes("404") || path === "/version.json" && entry.text.includes("ERR_INTERNET_DISCONNECTED")
        && index >= (report.offlineEventStart ?? Infinity) && index <= (report.offlineEventEnd ?? -1);
    };
    const logs = client.events.filter((event, index) => event.method === "Log.entryAdded" && ["warning", "error"].includes(event.params.entry.level) && !expectedLog(event, index));
    const consoleErrors = client.events.filter(event => event.method === "Runtime.consoleAPICalled" && ["error", "warning", "warn", "assert"].includes(event.params.type));
    report.checks.console = { uncaughtExceptions: exceptions.length, actionableLogs: logs.length, consoleErrors: consoleErrors.length, expectedVerificationLogs: client.events.filter(expectedLog).length };
    delete report.offlineEventStart; delete report.offlineEventEnd;
    if (exceptions.length || logs.length || consoleErrors.length) throw new Error("The browser reported an uncaught exception or actionable log.");
  } catch (error) {
    workflowError = error;
    if (client) {
      try { report.failureDiagnostics = await evaluate(client, '({offline:globalThis.contextLexiconDiagnostics?.serviceWorker ?? null, controlled:Boolean(navigator.serviceWorker?.controller)})', 5000); } catch {}
      report.failureLogs = client.events.filter(event => event.method === "Log.entryAdded" || event.method === "Runtime.consoleAPICalled").map(event => event.method === "Log.entryAdded" ? { level:event.params.entry.level, text:event.params.entry.text } : { type:event.params.type, text:event.params.args.map(arg => arg.value ?? arg.type).join(" ") }).slice(-20);
    }
  }
  finally {
    try {
      if (profile && (dirname(resolve(profile)) !== resolve(tmpdir()) || !basename(profile).startsWith("context-lexicon-dictionary-"))) throw new Error("Cleanup target escaped the task temporary-profile directory.");
      await cleanupBrowserHarness({ client, processes: [{ process: browser, label: name + " browser" }, { process: server, label: name + " server" }], temporaryPaths: profile ? [{ path: profile, options: { recursive: true, force: true } }] : [] });
    }
    catch (error) { cleanupError = error; report.cleanupDetails = (error.errors ?? [error]).flatMap(item => item.errors ?? [item]).map(item => ({ name:item.name, code:item.code ?? null, message:item.message })); }
  }
  const outcome = finalizeHarnessOutcome({ report, workflowError, cleanupError, passStatus: "PASS", failStatus: "FAIL" });
  await mkdir(reportDirectory, { recursive: true }); await writeFile(reportPath, JSON.stringify(outcome.report, null, 2) + "\n");
  console.log(name + ": " + outcome.report.status + ". Report: " + reportPath);
  if (outcome.failure) throw outcome.failure;
  return outcome.report;
}
