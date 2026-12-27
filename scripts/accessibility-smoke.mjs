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
const port = Number(process.env.ACCESSIBILITY_SMOKE_PORT ?? 4189);
const debugPort = Number(process.env.ACCESSIBILITY_SMOKE_DEBUG_PORT ?? 9329);
const origin = `http://127.0.0.1:${port}`;
const url = `${origin}/#/graph`;
const profilePath = join(projectRoot, ".accessibility-smoke-profile");
const reportPath = join(projectRoot, "docs", "accessibility-smoke-report.json");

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
  throw new Error("Accessibility smoke server did not become ready.");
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

  send(method, params = {}, timeoutMs = 30_000) {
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

async function evaluate(client, expression) {
  const evaluated = await client.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  if (evaluated.exceptionDetails) {
    const description = evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text ?? "Unknown browser exception";
    throw new Error(`Browser evaluation failed: ${description}`);
  }
  return evaluated.result?.value;
}

async function waitFor(client, expression, description, attempts = 160) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      if (await evaluate(client, expression)) return;
    } catch {
      // A service-worker activation reload may briefly destroy the execution context.
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function dispatchKey(client, key, code = key) {
  const keyCode = ({ Enter: 13, " ": 32, Tab: 9, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 })[key] ?? key.toUpperCase().codePointAt(0);
  const parameters = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
  await client.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...parameters });
  await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...parameters });
}

function browserArguments(browserPath) {
  const isEdge = /msedge/i.test(browserPath);
  return [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-breakpad",
    "--disable-crash-reporter",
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
  console.error("Required accessibility verification could not find Chromium, Chrome, or Edge. Set CHROMIUM_PATH.");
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
  await client.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false
  });
  const navigation = await client.send("Page.navigate", { url });
  if (navigation.errorText) throw new Error(`Browser could not open the app: ${navigation.errorText}`);

  await waitFor(client, `document.documentElement?.dataset?.appReady === "true" && location.hash === "#/graph" && document.querySelectorAll("#graph-canvas [data-node-id]").length > 1`, "the Graph Explorer");

  const semantics = await evaluate(client, `(() => {
    const nodes = Array.from(document.querySelectorAll("#graph-canvas [data-node-id]"));
    const textRows = Array.from(document.querySelectorAll(".graph-text-table tbody tr"));
    return {
      nodeCount: nodes.length,
      textRowCount: textRows.length,
      roleButtons: nodes.every((node) => node.getAttribute("role") === "button"),
      oneTabStop: nodes.filter((node) => node.tabIndex === 0).length,
      labelsComplete: nodes.every((node) => /visible relationship|no visible relationship/.test(node.getAttribute("aria-label") ?? "")),
      pressedStates: nodes.every((node) => ["true", "false"].includes(node.getAttribute("aria-pressed"))),
      hasSeed: nodes.some((node) => node.getAttribute("aria-current") === "true"),
      textActions: textRows.every((row) => row.querySelector("[data-text-select-node]") && row.querySelector("[data-text-seed-node]"))
    };
  })()`);
  if (!semantics.roleButtons || semantics.oneTabStop !== 1 || !semantics.labelsComplete || !semantics.pressedStates || !semantics.hasSeed) {
    throw new Error(`Graph semantic gate failed: ${JSON.stringify(semantics)}`);
  }
  if (semantics.nodeCount !== semantics.textRowCount || !semantics.textActions) throw new Error("Visual and textual graph node sets are not synchronized.");

  const firstFocus = await evaluate(client, `(() => {
    const node = document.querySelector('#graph-canvas [data-node-id][tabindex="0"]');
    node.focus();
    return { id: node.dataset.nodeId, activeId: document.activeElement?.dataset?.nodeId ?? null };
  })()`);
  if (firstFocus.id !== firstFocus.activeId) throw new Error("Initial graph node did not receive focus.");

  await dispatchKey(client, "ArrowRight", "ArrowRight");
  const movedFocusId = await evaluate(client, `document.activeElement?.dataset?.nodeId ?? null`);
  if (!movedFocusId || movedFocusId === firstFocus.id) throw new Error("Arrow-key graph navigation did not move focus.");

  await dispatchKey(client, "Enter", "Enter");
  await waitFor(client, `globalThis.contextLexicon?.state?.graphSelectedNodeId === ${JSON.stringify(movedFocusId)} && document.activeElement?.dataset?.nodeId === ${JSON.stringify(movedFocusId)}`, "selection and focus restoration after Enter");
  const selectedState = await evaluate(client, `(() => {
    const node = document.querySelector(${JSON.stringify(`#graph-canvas [data-node-id="${movedFocusId}"]`)});
    return { pressed: node?.getAttribute("aria-pressed"), className: node?.getAttribute("class") };
  })()`);
  if (selectedState.pressed !== "true" || !String(selectedState.className).includes("selected")) throw new Error("Selected graph state is not exposed semantically and visually.");

  await dispatchKey(client, "s", "KeyS");
  await waitFor(client, `globalThis.contextLexicon?.state?.graphSeedNodeIds?.[0] === ${JSON.stringify(movedFocusId)} && document.activeElement?.dataset?.nodeId === ${JSON.stringify(movedFocusId)}`, "seed promotion and focus restoration");
  const seedState = await evaluate(client, `(() => {
    const node = document.querySelector(${JSON.stringify(`#graph-canvas [data-node-id="${movedFocusId}"]`)});
    return { current: node?.getAttribute("aria-current"), hasRing: Boolean(node?.querySelector(".graph-seed-ring")) };
  })()`);
  if (seedState.current !== "true" || !seedState.hasRing) throw new Error("Exploration seed is not exposed without relying on color.");

  const inspectorTraversal = [];
  for (let traversal = 0; traversal < 2; traversal += 1) {
    const targetId = await evaluate(client, `(() => {
      const button = document.querySelector(".graph-inspector [data-select-node]");
      if (!button) return null;
      button.focus();
      return button.dataset.selectNode;
    })()`);
    if (!targetId) throw new Error(`Inspector traversal ${traversal + 1} had no keyboard-operable neighbor.`);
    await dispatchKey(client, "Enter", "Enter");
    await waitFor(client, `(() => {
      if (globalThis.contextLexicon?.state?.graphSelectedNodeId !== ${JSON.stringify(targetId)}) return false;
      const active = document.activeElement;
      return active?.dataset?.nodeId === ${JSON.stringify(targetId)} || active?.dataset?.textSelectNode === ${JSON.stringify(targetId)};
    })()`, `inspector traversal ${traversal + 1} selection and focus restoration`);
    const state = await evaluate(client, `(() => {
      const graphNode = document.querySelector(${JSON.stringify(`#graph-canvas [data-node-id="${targetId}"]`)});
      const nodes = Array.from(document.querySelectorAll("#graph-canvas [data-node-id]"));
      return {
        id: ${JSON.stringify(targetId)},
        activeGraphId: document.activeElement?.dataset?.nodeId ?? null,
        activeTextId: document.activeElement?.dataset?.textSelectNode ?? null,
        pressed: graphNode?.getAttribute("aria-pressed") ?? null,
        selectedClass: graphNode?.classList.contains("selected") ?? false,
        oneTabStop: nodes.filter((node) => node.tabIndex === 0).length
      };
    })()`);
    if (state.pressed !== "true" || !state.selectedClass || state.oneTabStop !== 1) throw new Error(`Inspector traversal state diverged: ${JSON.stringify(state)}`);
    inspectorTraversal.push(state);
  }

  const textSelection = await evaluate(client, `(() => {
    const button = Array.from(document.querySelectorAll("[data-text-select-node]")).find((candidate) => candidate.dataset.textSelectNode !== ${JSON.stringify(movedFocusId)});
    if (!button) return null;
    const id = button.dataset.textSelectNode;
    button.click();
    return id;
  })()`);
  if (!textSelection) throw new Error("Text graph view did not contain another selectable node.");
  await waitFor(client, `globalThis.contextLexicon?.state?.graphSelectedNodeId === ${JSON.stringify(textSelection)} && document.activeElement?.dataset?.textSelectNode === ${JSON.stringify(textSelection)}`, "text-view selection and focus restoration");

  const modalOpenState = await evaluate(client, `(() => {
    const opener = document.querySelector('[data-action="save-collection"]');
    opener.focus();
    opener.click();
    return true;
  })()`);
  if (!modalOpenState) throw new Error("Unable to open the collection dialog.");
  await waitFor(client, `Boolean(document.querySelector(".modal[role='dialog']"))`, "the collection dialog");
  const dialogState = await evaluate(client, `(() => {
    const dialog = document.querySelector(".modal[role='dialog']");
    const labelledBy = dialog.getAttribute("aria-labelledby");
    const describedBy = dialog.getAttribute("aria-describedby");
    const focusables = Array.from(dialog.querySelectorAll("a[href],button:not([disabled]),input:not([disabled]):not([type='hidden']),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1'])"));
    return {
      labelled: Boolean(labelledBy && document.getElementById(labelledBy)),
      described: Boolean(describedBy && document.getElementById(describedBy)),
      modal: dialog.getAttribute("aria-modal"),
      focusInside: dialog.contains(document.activeElement),
      appInert: Boolean(document.querySelector("#app")?.inert),
      firstTag: focusables[0]?.tagName ?? null,
      lastTag: focusables.at(-1)?.tagName ?? null,
      count: focusables.length
    };
  })()`);
  if (!dialogState.labelled || !dialogState.described || dialogState.modal !== "true" || !dialogState.focusInside || !dialogState.appInert || dialogState.count < 3) {
    throw new Error(`Dialog accessibility gate failed: ${JSON.stringify(dialogState)}`);
  }

  await evaluate(client, `(() => {
    const dialog = document.querySelector(".modal[role='dialog']");
    const focusables = Array.from(dialog.querySelectorAll("a[href],button:not([disabled]),input:not([disabled]):not([type='hidden']),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1'])"));
    focusables.at(-1).focus();
    return true;
  })()`);
  await dispatchKey(client, "Tab", "Tab");
  const trapped = await evaluate(client, `(() => {
    const dialog = document.querySelector(".modal[role='dialog']");
    const focusables = Array.from(dialog.querySelectorAll("a[href],button:not([disabled]),input:not([disabled]):not([type='hidden']),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1'])"));
    return document.activeElement === focusables[0];
  })()`);
  if (!trapped) throw new Error("Forward Tab escaped instead of wrapping inside the dialog.");

  await dispatchKey(client, "Escape", "Escape");
  await waitFor(client, `!document.querySelector(".modal") && document.activeElement?.dataset?.action === "save-collection" && !document.querySelector("#app")?.inert`, "dialog close and opener focus restoration");

  await client.send("Emulation.setEmulatedMedia", {
    media: "screen",
    features: [{ name: "prefers-reduced-motion", value: "reduce" }]
  });
  const reducedMotion = await evaluate(client, `(() => {
    const target = document.querySelector("#graph-canvas .graph-node > circle, #graph-canvas .graph-node > rect");
    const durations = getComputedStyle(target).transitionDuration.split(",").map((value) => value.trim());
    return { durations, reduced: matchMedia("(prefers-reduced-motion: reduce)").matches };
  })()`);
  if (!reducedMotion.reduced || reducedMotion.durations.some((value) => !Number.isFinite(Number.parseFloat(value)) || Number.parseFloat(value) > 0.00001)) {
    throw new Error(`Reduced-motion override is not effective: ${JSON.stringify(reducedMotion)}`);
  }

  await client.send("Emulation.setDeviceMetricsOverride", {
    width: 720,
    height: 500,
    deviceScaleFactor: 1,
    mobile: false
  });
  await sleep(300);
  const zoomEquivalent = await evaluate(client, `(() => ({
    viewportWidth: innerWidth,
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body?.scrollWidth ?? 0,
    hasGraphControls: Boolean(document.querySelector(".graph-controls")),
    hasTextView: Boolean(document.querySelector(".graph-text-table")),
    focusedVisible: Boolean(document.activeElement && document.activeElement.getClientRects().length)
  }))()`);
  if (zoomEquivalent.scrollWidth > zoomEquivalent.clientWidth + 2 || zoomEquivalent.bodyScrollWidth > zoomEquivalent.clientWidth + 2) {
    throw new Error(`Effective 200% layout overflowed horizontally: ${JSON.stringify(zoomEquivalent)}`);
  }
  if (!zoomEquivalent.hasGraphControls || !zoomEquivalent.hasTextView) throw new Error("Graph controls or text view disappeared at the effective 200% layout gate.");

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
    graphNodes: semantics.nodeCount,
    textRows: semantics.textRowCount,
    rovingTabStop: semantics.oneTabStop,
    arrowFocusMoved: true,
    keyboardSelection: movedFocusId,
    keyboardSeed: movedFocusId,
    textSelection,
    inspectorTraversal,
    dialog: dialogState,
    tabTrap: trapped,
    focusRestored: true,
    reducedMotion,
    effectiveTwoHundredPercentLayout: zoomEquivalent,
    exceptions: exceptions.length,
    actionableLogs: actionableLogs.length,
    expectedVerificationLogs: expectedVerificationLogs.length
  };
  successMessage = `Accessibility production workflow passed in ${browserVersion.Browser ?? "the detected browser"}.`;
} catch (error) {
  workflowError = error;
} finally {
  try {
    await cleanupBrowserHarness({
      client,
      processes: [
        { process: browser, label: "Accessibility browser" },
        { process: server, label: "Accessibility server" }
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
  console.error(`Unable to write the failed accessibility report: ${reportError?.message ?? reportError}`);
}
if (outcome.failure) throw outcome.failure;
console.log(successMessage);
