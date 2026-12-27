import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createOfflineBuild, injectServiceWorkerRevision } from "./offline-assets.mjs";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const destination = join(projectRoot, "dist");
const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));

function buildTimestamp() {
  const sourceDateEpoch = Number(process.env.SOURCE_DATE_EPOCH);
  return Number.isFinite(sourceDateEpoch) && sourceDateEpoch >= 0
    ? new Date(sourceDateEpoch * 1_000).toISOString()
    : new Date().toISOString();
}

await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
await cp(join(projectRoot, "app"), destination, { recursive: true });
await cp(join(projectRoot, "schemas"), join(destination, "schemas"), { recursive: true });
await cp(join(projectRoot, "examples"), join(destination, "examples"), { recursive: true });

const serviceWorkerPath = join(destination, "sw.js");
const serviceWorkerTemplate = await readFile(serviceWorkerPath, "utf8");
const offline = await createOfflineBuild({
  destination,
  appVersion: packageJson.version,
  serviceWorkerTemplate
});
const builtAt = buildTimestamp();

await writeFile(join(destination, "version.json"), `${JSON.stringify({
  name: packageJson.name,
  version: packageJson.version,
  revision: offline.revision,
  builtAt,
  runtime: "dependency-free-web"
}, null, 2)}\n`);
await writeFile(join(destination, "asset-manifest.json"), `${JSON.stringify({
  ...offline.manifest,
  generatedAt: builtAt
}, null, 2)}\n`);
await writeFile(serviceWorkerPath, injectServiceWorkerRevision(serviceWorkerTemplate, offline.revision));

console.log(`Built Context Lexicon ${packageJson.version} revision ${offline.revision} into ${destination}`);
