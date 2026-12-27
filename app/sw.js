importScripts("./src/offline/policy.js");

const BUILD_REVISION = "__CONTEXT_LEXICON_BUILD_REVISION__";
const policy = self.ContextLexiconOfflinePolicy;
const CACHE_NAME = policy.cacheName(BUILD_REVISION);
const MANIFEST_URL = new URL("./asset-manifest.json", self.registration.scope).href;
const NAVIGATION_FALLBACK_URL = new URL("./index.html", self.registration.scope).href;

async function fetchManifest() {
  const response = await fetch(new Request(MANIFEST_URL, {
    cache: "no-store",
    credentials: "same-origin"
  }));
  if (!response.ok) throw new Error(`Unable to load the offline asset manifest (${response.status}).`);
  return policy.validateManifest(await response.json(), BUILD_REVISION);
}

async function installApplicationShell() {
  const manifest = await fetchManifest();
  const requests = manifest.assets.map((asset) => {
    const url = new URL(asset, self.registration.scope);
    if (!policy.sameOrigin(url.href, self.registration.scope) || !policy.pathWithinScope(url.href, self.registration.scope)) {
      throw new Error(`Offline asset is outside the service-worker scope: ${asset}`);
    }
    return new Request(url.href, { cache: "reload", credentials: "same-origin" });
  });
  const cache = await caches.open(CACHE_NAME);
  try {
    await cache.addAll(requests);
  } catch (error) {
    await caches.delete(CACHE_NAME);
    throw error;
  }
}

async function activateApplicationShell() {
  const keys = await caches.keys();
  await Promise.all(keys
    .filter((key) => key.startsWith(policy.CACHE_PREFIX) && key !== CACHE_NAME)
    .map((key) => caches.delete(key)));
  await self.clients.claim();
}

async function navigationResponse(request) {
  try {
    return await fetch(request);
  } catch {
    const cache = await caches.open(CACHE_NAME);
    const fallback = await cache.match(NAVIGATION_FALLBACK_URL, { ignoreSearch: true });
    return fallback ?? new Response("Context Lexicon is unavailable offline because the application shell is incomplete.", {
      status: 503,
      statusText: "Offline shell unavailable",
      headers: { "content-type": "text/plain; charset=utf-8" }
    });
  }
}

async function assetResponse(event) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(event.request);
  if (cached) return cached;

  try {
    const response = await fetch(event.request);
    if (policy.responseCanBeCached(response)) {
      event.waitUntil(cache.put(event.request, response.clone()));
    }
    return response;
  } catch {
    return new Response("Offline resource unavailable.", {
      status: 504,
      statusText: "Offline resource unavailable",
      headers: { "content-type": "text/plain; charset=utf-8" }
    });
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(installApplicationShell());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(activateApplicationShell());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "ACTIVATE_UPDATE") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const classification = policy.classifyRequest(event.request, self.registration.scope);
  if (classification === "navigation") {
    event.respondWith(navigationResponse(event.request));
    return;
  }
  if (classification === "asset") event.respondWith(assetResponse(event));
});
