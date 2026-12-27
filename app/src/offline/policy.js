(() => {
  const CACHE_PREFIX = "context-lexicon-shell-";
  const MANIFEST_SCHEMA = "context-lexicon.asset-manifest/1.0";
  const CACHEABLE_DESTINATIONS = new Set(["script", "style", "image", "font", "manifest", "worker"]);
  const CACHEABLE_EXTENSIONS = new Set([
    ".css", ".gif", ".html", ".ico", ".jpeg", ".jpg", ".js", ".json", ".jsonl",
    ".md", ".mjs", ".png", ".svg", ".txt", ".webmanifest", ".webp", ".woff", ".woff2"
  ]);
  const NETWORK_ONLY_PATHS = new Set(["/__health", "/asset-manifest.json", "/sw.js"]);

  function extension(pathname) {
    const match = String(pathname ?? "").toLocaleLowerCase().match(/(\.[a-z0-9]+)$/);
    return match?.[1] ?? "";
  }

  function sameOrigin(url, scopeUrl) {
    try {
      return new URL(url, scopeUrl).origin === new URL(scopeUrl).origin;
    } catch {
      return false;
    }
  }

  function pathWithinScope(url, scopeUrl) {
    try {
      const target = new URL(url, scopeUrl);
      const scope = new URL(scopeUrl);
      return target.origin === scope.origin && target.pathname.startsWith(scope.pathname);
    } catch {
      return false;
    }
  }

  function classifyRequest(request, scopeUrl) {
    if (!request || request.method !== "GET") return "ignore";
    if (!sameOrigin(request.url, scopeUrl) || !pathWithinScope(request.url, scopeUrl)) return "ignore";
    const url = new URL(request.url, scopeUrl);
    const scope = new URL(scopeUrl);
    const scopedPath = `/${url.pathname.slice(scope.pathname.length)}`;
    if (NETWORK_ONLY_PATHS.has(scopedPath) || request.cache === "no-store") return "network-only";
    if (request.mode === "navigate") return "navigation";
    if (CACHEABLE_DESTINATIONS.has(request.destination) || CACHEABLE_EXTENSIONS.has(extension(url.pathname))) return "asset";
    return "network-only";
  }

  function responseCanBeCached(response) {
    if (!response || !response.ok) return false;
    if (!new Set(["basic", "default"]).has(response.type)) return false;
    const cacheControl = response.headers?.get?.("cache-control") ?? "";
    return !/(?:^|,)\s*no-store\b/i.test(cacheControl);
  }

  function cacheName(revision) {
    const normalized = String(revision ?? "").trim();
    if (!normalized || !/^[A-Za-z0-9._-]+$/.test(normalized)) throw new Error("Invalid offline cache revision.");
    return `${CACHE_PREFIX}${normalized}`;
  }

  function validateManifest(value, expectedRevision = null) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Offline asset manifest must be an object.");
    if (value.schemaVersion !== MANIFEST_SCHEMA) throw new Error("Unsupported offline asset manifest schema.");
    const revision = String(value.revision ?? "").trim();
    if (expectedRevision && revision !== expectedRevision) throw new Error("Offline asset manifest revision does not match the service worker.");
    if (!Array.isArray(value.assets) || !value.assets.length) throw new Error("Offline asset manifest requires a nonempty assets array.");
    const assets = [];
    const seen = new Set();
    for (const [index, raw] of value.assets.entries()) {
      if (typeof raw !== "string" || !raw.startsWith("./") || raw.includes("..") || raw.includes("\\")) {
        throw new Error(`Offline asset manifest entry ${index} is unsafe.`);
      }
      if (seen.has(raw)) throw new Error(`Offline asset manifest repeats ${raw}.`);
      seen.add(raw);
      assets.push(raw);
    }
    const navigationFallback = String(value.navigationFallback ?? "");
    if (!seen.has(navigationFallback)) throw new Error("Offline navigation fallback must be part of the precached shell.");
    return { ...value, revision, assets, navigationFallback };
  }

  self.ContextLexiconOfflinePolicy = Object.freeze({
    CACHE_PREFIX,
    MANIFEST_SCHEMA,
    cacheName,
    classifyRequest,
    pathWithinScope,
    responseCanBeCached,
    sameOrigin,
    validateManifest
  });
})();
