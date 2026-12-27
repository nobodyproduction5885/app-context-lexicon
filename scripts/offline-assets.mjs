import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";

export const ASSET_MANIFEST_SCHEMA = "context-lexicon.asset-manifest/1.0";
export const SERVICE_WORKER_REVISION_TOKEN = "__CONTEXT_LEXICON_BUILD_REVISION__";

const GENERATED_OR_WORKER_FILES = new Set([
  "asset-manifest.json",
  "sw.js",
  "version.json"
]);

async function walk(directory) {
  const paths = [];
  for (const entry of await readdir(directory)) {
    const path = resolve(directory, entry);
    const info = await stat(path);
    if (info.isDirectory()) paths.push(...await walk(path));
    else if (info.isFile()) paths.push(path);
  }
  return paths;
}

function portableRelative(root, path) {
  return relative(root, path).split(sep).join("/");
}

function assetUrl(path) {
  return `./${path}`;
}

function revisionVersion(value) {
  const normalized = String(value ?? "0").trim().replace(/[^A-Za-z0-9._-]+/g, "-");
  return normalized || "0";
}

export async function createOfflineBuild({ destination, appVersion, serviceWorkerTemplate }) {
  const root = resolve(destination);
  const files = (await walk(root))
    .map((path) => ({ path, relative: portableRelative(root, path) }))
    .filter((entry) => !GENERATED_OR_WORKER_FILES.has(entry.relative))
    .sort((left, right) => left.relative.localeCompare(right.relative));

  const hash = createHash("sha256");
  hash.update(`${ASSET_MANIFEST_SCHEMA}\0${appVersion}\0service-worker-template\0`);
  hash.update(serviceWorkerTemplate);
  for (const entry of files) {
    hash.update(`\0${entry.relative}\0`);
    hash.update(await readFile(entry.path));
  }

  const revision = `${revisionVersion(appVersion)}-${hash.digest("hex").slice(0, 24)}`;
  const assets = files.map((entry) => assetUrl(entry.relative));
  assets.push("./version.json");
  assets.sort((left, right) => left.localeCompare(right));
  if (!assets.includes("./index.html")) throw new Error("The production build has no index.html navigation fallback.");
  if (!assets.includes("./src/offline/policy.js")) throw new Error("The production build has no offline cache policy module.");

  return {
    revision,
    manifest: {
      schemaVersion: ASSET_MANIFEST_SCHEMA,
      appVersion: String(appVersion),
      revision,
      navigationFallback: "./index.html",
      assets
    }
  };
}

export function injectServiceWorkerRevision(template, revision) {
  const text = String(template ?? "");
  const occurrences = text.split(SERVICE_WORKER_REVISION_TOKEN).length - 1;
  if (occurrences !== 1) {
    throw new Error(`Service worker must contain exactly one ${SERVICE_WORKER_REVISION_TOKEN} token; found ${occurrences}.`);
  }
  return text.replace(SERVICE_WORKER_REVISION_TOKEN, revision);
}
