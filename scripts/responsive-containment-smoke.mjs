import { access, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { findBrowser } from "./browser-discovery.mjs";
import {
  cleanupBrowserHarness,
  finalizeHarnessOutcome,
  removeTemporaryPath
} from "./browser-process-cleanup.mjs";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const port = Number(process.env.RESPONSIVE_SMOKE_PORT ?? 4192);
const debugPort = Number(process.env.RESPONSIVE_SMOKE_DEBUG_PORT ?? 9332);
const origin = `http://127.0.0.1:${port}`;
const dashboardUrl = `${origin}/#/dashboard`;
const profilePath = join(projectRoot, ".responsive-containment-profile");
const reportPath = join(projectRoot, "docs", "responsive-containment-report.json");
const screenshotRoot = join(projectRoot, ".local-data", "responsive-containment");
const desktopScreenshot = join(screenshotRoot, "context-lexicon-dashboard.png");
const mobileScreenshot = join(screenshotRoot, "context-lexicon-mobile.png");
const viewports = Object.freeze([
  { name: "desktop", width: 1440, height: 1000, capture: "desktop" },
  { name: "effective-200-percent", width: 720, height: 500 },
  { name: "mobile", width: 390, height: 844, capture: "mobile" },
  { name: "minimum-width", width: 320, height: 844 }
]);
const requiredSections = Object.freeze(["Scaffold occupancy", "Generated infusions"]);

const sleep = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));

async function writeReport(value) {
  await mkdir(join(projectRoot, "docs"), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function waitForHttp(url, description, attempts = 150) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return response.json();
    } catch {
      // The process may still be starting.
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function pageTarget() {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  if (!response.ok) throw new Error(`Unable to read browser targets (${response.status}).`);
  const targets = await response.json();
  const target = targets.find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl);
  if (!target) throw new Error("Responsive containment browser did not expose a page target.");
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
      } else if (message.method) {
        this.events.push(message);
      }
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
    if (await evaluate(client, expression)) return;
    await sleep(200);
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
    "--hide-scrollbars",
    "--window-size=1440,1000",
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profilePath}`,
    ...(isEdge ? ["--edge-skip-compat-layer-relaunch"] : []),
    "about:blank"
  ];
}

async function setViewport(client, viewport) {
  await client.send("Emulation.setDeviceMetricsOverride", {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: false
  });
  await sleep(300);
}

async function ensureGeneratedInfusion(client) {
  await evaluate(client, `location.hash = "#/composer"; true`);
  await waitFor(client, `document.querySelector('[data-action="compile"]') !== null`, "Infusion Composer");
  await evaluate(client, `(() => {
    const prompt = document.querySelector("#composer-prompt");
    prompt.value = "Design an auditable finance application with resilient distributed systems and advanced reconciliation.";
    prompt.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('[data-action="compile"]').click();
    return true;
  })()`);
  await waitFor(client, `document.querySelector(".composer-output")?.value?.length > 40`, "a responsive-test infusion");
  await evaluate(client, `document.querySelector('[data-action="save-infusion"]').click(); true`);
  await waitFor(client, `globalThis.contextLexicon?.snapshot?.generatedInfusions?.length > 0`, "a saved responsive-test infusion");
  await evaluate(client, `location.hash = "#/dashboard"; true`);
  await waitFor(client, `document.body?.innerText?.includes("Generated infusions") && document.querySelectorAll(".panel .quick-row").length > 0`, "the dashboard after saving an infusion");
  await evaluate(client, `document.querySelector(".toast-region")?.replaceChildren(); true`);
}

async function inspectDashboard(client, viewport) {
  await setViewport(client, viewport);
  await waitFor(
    client,
    `document.documentElement?.dataset?.appReady === "true" && location.hash === "#/dashboard" && document.body?.innerText?.includes("Scaffold occupancy")`,
    `${viewport.name} dashboard readiness`
  );

  const state = await evaluate(client, `(() => {
    const tolerance = 2;
    const requiredSections = ${JSON.stringify(requiredSections)};
    const shell = document.querySelector(".app-shell");
    const rect = (element) => {
      if (!element) return null;
      const value = element.getBoundingClientRect();
      return {
        left: Math.round(value.left * 100) / 100,
        right: Math.round(value.right * 100) / 100,
        top: Math.round(value.top * 100) / 100,
        bottom: Math.round(value.bottom * 100) / 100,
        width: Math.round(value.width * 100) / 100,
        height: Math.round(value.height * 100) / 100
      };
    };
    const intersects = (left, right) => Boolean(left && right
      && Math.min(left.right, right.right) - Math.max(left.left, right.left) > tolerance
      && Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top) > tolerance);
    const inside = (child, parent) => Boolean(child && parent
      && child.left >= parent.left - tolerance
      && child.right <= parent.right + tolerance
      && child.top >= parent.top - tolerance
      && child.bottom <= parent.bottom + tolerance);

    const rows = Array.from(document.querySelectorAll(".panel .quick-row")).map((row, index) => {
      const panel = row.closest(".panel");
      const panelBody = row.closest(".panel-body") ?? panel;
      const main = row.querySelector(".quick-row-main");
      const icon = row.querySelector(".quick-row-icon");
      const badge = row.querySelector(":scope > .badge");
      const title = main?.querySelector("strong") ?? null;
      const description = main?.querySelector("span") ?? null;
      const rowRect = rect(row);
      const panelRect = rect(panel);
      const bodyRect = rect(panelBody);
      const mainRect = rect(main);
      const iconRect = rect(icon);
      const badgeRect = rect(badge);
      const rowStyle = getComputedStyle(row);
      const titleStyle = title ? getComputedStyle(title) : null;
      const descriptionStyle = description ? getComputedStyle(description) : null;
      const section = panel?.querySelector(".panel-header h2, .panel-header h3")?.textContent?.trim() ?? "unknown";
      return {
        index,
        section,
        tagName: row.tagName,
        display: rowStyle.display,
        gridTemplateAreas: rowStyle.gridTemplateAreas,
        row: rowRect,
        panel: panelRect,
        panelBody: bodyRect,
        main: mainRect,
        icon: iconRect,
        badge: badgeRect,
        rowWithinPanel: inside(rowRect, panelRect),
        rowWithinPanelBody: inside(rowRect, bodyRect),
        mainWithinPanel: inside(mainRect, panelRect),
        iconWithinPanel: inside(iconRect, panelRect),
        badgeWithinPanel: inside(badgeRect, panelRect),
        badgeWithinRow: inside(badgeRect, rowRect),
        mainBadgeOverlap: intersects(mainRect, badgeRect),
        rowScrollOverflow: row.scrollWidth > row.clientWidth + tolerance,
        titleWhiteSpace: titleStyle?.whiteSpace ?? null,
        descriptionWhiteSpace: descriptionStyle?.whiteSpace ?? null,
        title: title?.textContent?.trim() ?? null,
        badgeText: badge?.textContent?.trim() ?? null
      };
    });

    const sectionCounts = Object.fromEntries(requiredSections.map((name) => [name, rows.filter((row) => row.section === name).length]));
    const overflowers = Array.from(document.querySelectorAll("body *"))
      .map((element) => ({ element, rect: rect(element) }))
      .filter(({ element, rect: value }) => {
        if (!value) return false;
        if (element.closest(".sidebar") && !shell?.classList.contains("sidebar-open")) return false;
        return value.right > document.documentElement.clientWidth + tolerance || value.left < -tolerance;
      })
      .map(({ element, rect: value }) => ({
        tag: element.tagName,
        id: element.id,
        className: typeof element.className === "string" ? element.className : "",
        ...value
      }))
      .slice(0, 30);

    return {
      viewport: { width: innerWidth, height: innerHeight },
      documentClientWidth: document.documentElement.clientWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body?.scrollWidth ?? 0,
      menuDisplay: getComputedStyle(document.querySelector(".mobile-menu")).display,
      sectionCounts,
      rows,
      overflowers
    };
  })()`);

  const missingSections = requiredSections.filter((section) => !state.sectionCounts[section]);
  const failedRows = state.rows.filter((row) => (
    !row.rowWithinPanel
    || !row.rowWithinPanelBody
    || !row.mainWithinPanel
    || !row.iconWithinPanel
    || !row.badgeWithinPanel
    || !row.badgeWithinRow
    || row.mainBadgeOverlap
    || row.rowScrollOverflow
  ));
  const narrowRows = viewport.width <= 760
    ? state.rows.filter((row) => (
      row.display !== "grid"
      || !String(row.gridTemplateAreas).includes("badge")
      || row.titleWhiteSpace !== "normal"
      || row.descriptionWhiteSpace !== "normal"
    ))
    : [];
  const documentOverflow = state.documentScrollWidth > state.documentClientWidth + 2
    || state.bodyScrollWidth > state.documentClientWidth + 2;

  if (missingSections.length || !state.rows.length || failedRows.length || narrowRows.length || documentOverflow || state.overflowers.length) {
    throw new Error(`Responsive containment failed at ${viewport.name}: ${JSON.stringify({
      missingSections,
      failedRows,
      narrowRows,
      documentOverflow,
      overflowers: state.overflowers,
      state
    })}`);
  }
  return state;
}

async function capture(client, path, captureBeyondViewport) {
  const screenshot = await client.send("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    captureBeyondViewport
  }, 30_000);
  await writeFile(path, Buffer.from(screenshot.data, "base64"));
}

try {
  await access(join(projectRoot, "dist", "index.html"));
} catch {
  throw new Error("Responsive containment verification requires dist/index.html. Run npm run build first.");
}

const browserPath = await findBrowser();
if (!browserPath) {
  await writeReport({
    status: "blocked",
    checkedAt: new Date().toISOString(),
    required: true,
    reason: "Chromium, Chrome, or Edge was not found. Set CHROMIUM_PATH to a supported executable."
  });
  throw new Error("Required responsive containment verification could not find Chromium, Chrome, or Edge.");
}

await mkdir(screenshotRoot, { recursive: true });
await removeTemporaryPath(profilePath, { recursive: true, force: true });
await removeTemporaryPath(reportPath, { force: true });

let server;
let browser;
let client;
let browserVersion = null;
let serverState = null;
let workflowError = null;
let cleanupError = null;
let successMessage = null;
let report = {
  checkedAt: new Date().toISOString(),
  productionBuild: true,
  required: true,
  browserExecutable: browserPath
};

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
  [serverState, browserVersion] = await Promise.all([
    waitForHttp(`${origin}/__health`, "the responsive containment server"),
    waitForHttp(`http://127.0.0.1:${debugPort}/json/version`, "the responsive containment browser")
  ]);
  const target = await pageTarget();
  client = new CdpClient(target.webSocketDebuggerUrl);
  await client.open();
  await client.send("Page.enable");
  await client.send("Runtime.enable");
  await client.send("Log.enable");

  const navigation = await client.send("Page.navigate", { url: dashboardUrl });
  if (navigation.errorText) throw new Error(`Browser could not open the dashboard: ${navigation.errorText}`);
  await waitFor(client, `document.documentElement?.dataset?.appReady === "true" && location.hash === "#/dashboard"`, "the dashboard application");
  await ensureGeneratedInfusion(client);

  const results = {};
  for (const viewport of viewports) {
    results[viewport.name] = await inspectDashboard(client, viewport);
    if (viewport.capture === "desktop") await capture(client, desktopScreenshot, true);
    if (viewport.capture === "mobile") await capture(client, mobileScreenshot, false);
  }

  const exceptions = client.events.filter((event) => event.method === "Runtime.exceptionThrown");
  const severeLogs = client.events.filter((event) => event.method === "Log.entryAdded" && ["error", "warning"].includes(event.params?.entry?.level));
  const expectedVerificationLog = (event) => new URL(String(event.params?.entry?.url ?? dashboardUrl), dashboardUrl).pathname === "/favicon.ico";
  const actionableLogs = severeLogs.filter((event) => !expectedVerificationLog(event));
  if (exceptions.length) throw new Error(`Browser reported ${exceptions.length} uncaught exception(s).`);
  if (actionableLogs.length) throw new Error(`Browser reported ${actionableLogs.length} actionable warning/error log entr${actionableLogs.length === 1 ? "y" : "ies"}.`);

  report = {
    checkedAt: new Date().toISOString(),
    productionBuild: true,
    required: true,
    browserExecutable: browserPath,
    browser: browserVersion?.Browser ?? null,
    server: serverState,
    requiredSections,
    viewports: results,
    screenshots: {
      desktop: desktopScreenshot,
      mobile: mobileScreenshot
    },
    console: {
      uncaughtExceptions: exceptions.length,
      actionableLogs: actionableLogs.length
    }
  };
  successMessage = `Responsive containment passed at ${viewports.map((viewport) => `${viewport.width}×${viewport.height}`).join(", ")} in ${browserVersion?.Browser ?? browserPath}.`;
} catch (error) {
  workflowError = error;
  report = { ...report, browser: browserVersion?.Browser ?? null, server: serverState };
} finally {
  try {
    await cleanupBrowserHarness({
      client,
      processes: [
        { process: browser, label: "Responsive containment browser" },
        { process: server, label: "Responsive containment server" }
      ],
      temporaryPaths: [{ path: profilePath, options: { recursive: true, force: true } }]
    });
  } catch (error) {
    cleanupError = error;
  }
}

const outcome = finalizeHarnessOutcome({ report, workflowError, cleanupError });
try {
  await writeReport(outcome.report);
} catch (reportError) {
  if (!outcome.failure) throw reportError;
  console.error(`Unable to write the failed responsive-containment report: ${reportError?.message ?? reportError}`);
}
if (outcome.failure) throw outcome.failure;
console.log(successMessage);
