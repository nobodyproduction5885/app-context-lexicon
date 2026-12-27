import { verifyRepositoryTextEncoding } from "./source-encoding.mjs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const encodedSources = await verifyRepositoryTextEncoding(projectRoot);
const { generateSchemas } = await import("./generate-dictionary-schemas.mjs");
const { SERVICE_WORKER_REVISION_TOKEN } = await import("./offline-assets.mjs");

async function walk(directory) {
  const result = [];
  for (const entry of await readdir(directory)) {
    const path = join(directory, entry);
    const info = await stat(path);
    if (info.isDirectory()) result.push(...await walk(path));
    else result.push(path);
  }
  return result;
}

const javascript = [
  ...(await walk(join(projectRoot, "app"))),
  ...(await walk(join(projectRoot, "scripts")))
].filter((path) => path.endsWith(".js") || path.endsWith(".mjs"));
for (const path of javascript) {
  const check = spawnSync(process.execPath, ["--check", path], { encoding: "utf8" });
  if (check.status !== 0) {
    console.error(check.stderr || check.stdout);
    process.exit(check.status ?? 1);
  }
}

const jsonFiles = [
  ...(await walk(join(projectRoot, "schemas"))).filter((path) => path.endsWith(".json")),
  ...(await walk(join(projectRoot, "examples"))).filter((path) => path.endsWith(".json")),
  join(projectRoot, "package.json"),
  join(projectRoot, "app", "manifest.webmanifest"),
  join(projectRoot, "src-tauri", "tauri.conf.json"),
  join(projectRoot, "src-tauri", "capabilities", "default.json")
];
for (const path of jsonFiles) JSON.parse(await readFile(path, "utf8"));

const jsonLines = (await walk(join(projectRoot, "examples"))).filter((path) => path.endsWith(".jsonl"));
for (const path of jsonLines) {
  const lines = (await readFile(path, "utf8")).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const [index, line] of lines.entries()) {
    try { JSON.parse(line); } catch (error) { throw new Error(`${path}:${index + 1} is not valid JSON Lines: ${error.message}`); }
  }
}

const index = await readFile(join(projectRoot, "app", "index.html"), "utf8");
if (!index.includes('src="./src/main.js"')) throw new Error("index.html does not load the application entry point.");

const serviceWorker = await readFile(join(projectRoot, "app", "sw.js"), "utf8");
const revisionTokens = serviceWorker.split(SERVICE_WORKER_REVISION_TOKEN).length - 1;
if (revisionTokens !== 1) throw new Error(`app/sw.js must contain exactly one ${SERVICE_WORKER_REVISION_TOKEN} token.`);
if (!serviceWorker.includes('importScripts("./src/offline/policy.js")')) throw new Error("app/sw.js does not load the offline cache policy.");

const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
const expectedVerifyCommands = [
  "npm run verify:source",
  "npm run test",
  "npm run build",
  "npm run test:browser",
  "npm run test:service-worker-lifecycle",
  "npm run test:responsive",
  "npm run test:browser-import-safety",
  "npm run test:import-performance",
  "npm run test:accessibility",
  "npm run test:dictionary-foundation",
  "npm run test:inbox-dictionary",
  "npm run test:practice",
  "npm run test:curation",
  "npm run test:personalization",
  "npm run test:progress-persistence",
  "npm run test:progress",
  "npm run test:intent"
];
const verifyCommands = String(packageJson.scripts?.verify ?? "").split("&&").map((command) => command.trim()).filter(Boolean);
if (JSON.stringify(verifyCommands) !== JSON.stringify(expectedVerifyCommands)) {
  throw new Error(`package.json verify commands differ from the required ordered gate: ${JSON.stringify(verifyCommands)}`);
}
for (const name of ["test:browser", "test:browser:optional", "test:service-worker-lifecycle", "test:responsive", "test:browser-import-safety", "test:import-performance", "test:accessibility", "test:dictionary-foundation", "test:inbox-dictionary", "test:practice", "test:curation", "test:personalization", "test:progress-persistence", "test:progress", "test:intent"]) {
  if (!packageJson.scripts?.[name]) throw new Error(`package.json must expose ${name}.`);
}
if (packageJson.scripts.verify?.includes("test:browser:optional")) {
  throw new Error("The complete verification gate must not use optional browser coverage.");
}

const repositorySource = await readFile(join(projectRoot, "app", "src", "data", "repository.js"), "utf8");
const duplicateSource = await readFile(join(projectRoot, "app", "src", "domain", "duplicateAnalysis.js"), "utf8");
const browserSmokeSource = await readFile(join(projectRoot, "scripts", "browser-smoke.mjs"), "utf8");
const intentWorkflowSource = await readFile(join(projectRoot, "scripts", "intent-workflow.mjs"), "utf8");
const intentRouteSource = await readFile(join(projectRoot, "app", "src", "app", "router.js"), "utf8");
const importSafetySource = await readFile(join(projectRoot, "scripts", "browser-import-safety.mjs"), "utf8");
for (const required of [
  "portable-canonical-sanitization-v2",
  "projectPortableSnapshot",
  "const finalRecords = Object.fromEntries(PORTABLE_STORES.map((storeName) => [storeName, CURATION_STORES.includes(storeName) ? snapshot[storeName] : validated[storeName] ?? []]))",
  "const sourceRawContent = new Map(snapshot.sources",
  "validateGeneratedInfusionRecord",
  "sources: copyPortableRecords((snapshot.sources ?? []).map(({ rawContent: _rawContent, ...source }) => source)",
  "return this.database.runTransaction(PORTABLE_STORES, async (tx) =>",
  "return this.database.runTransaction([...PORTABLE_STORES, \"importBatches\", \"reviewItems\"]"
]) {
  if (!repositorySource.includes(required)) throw new Error(`repository.js is missing required portable-boundary guard: ${required}`);
}
if (!duplicateSource.includes("CANONICAL_REVISION_SCHEMA_VERSION")
  || !repositorySource.includes("MISSING_CANONICAL_REVISION")
  || !repositorySource.includes("UNSUPPORTED_CANONICAL_REVISION")
  || !repositorySource.includes("STALE_IMPORT_ANALYSIS")) {
  throw new Error("Import analysis must record and enforce the canonical node/edge revision.");
}
if (!browserSmokeSource.includes("postInfusionPackValidation")
  || !browserSmokeSource.includes("runPortableMigrationWorkflow")
  || !browserSmokeSource.includes("infusion:browser-irreparable")) {
  throw new Error("The required browser workflow must validate the reloaded post-infusion pack and real IndexedDB migration.");
}
if (!intentRouteSource.includes('intent: { title: "Intent Composer" }') ||
    !intentWorkflowSource.includes('runBrowserHarness("intent-workflow"') ||
    !intentWorkflowSource.includes("context-lexicon.intent-selection/1.0") ||
    !intentWorkflowSource.includes("sourceUnchanged:true")) {
  throw new Error("The required Intent Composer Edge workflow and versioned selection contract are missing.");
}
if (!importSafetySource.includes("runStalePreviewWorkflow")
  || !importSafetySource.includes("productVisibleReanalysis")
  || importSafetySource.includes("contextLexicon.reload(false)")) {
  throw new Error("The required browser import-safety workflow must prove stale-preview failure and reanalysis.");
}
await generateSchemas({ check: true });
console.log(`Verified UTF-8 encoding for ${encodedSources} repository text files, ${javascript.length} JavaScript modules, ${jsonFiles.length} JSON contracts/configurations, ${jsonLines.length} JSON Lines fixture(s), and ${verifyCommands.length} ordered verification stages.`);
