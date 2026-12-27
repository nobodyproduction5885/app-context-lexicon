import { extname, isAbsolute, normalize, relative, resolve } from "node:path";

export const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json"
});

export function requestPathname(rawUrl) {
  try {
    return new URL(rawUrl ?? "/", "http://local.invalid").pathname;
  } catch {
    return "/";
  }
}

export function safeRequestPath(root, rawUrl) {
  const rootPath = resolve(root);
  let decoded;
  try {
    decoded = decodeURIComponent(requestPathname(rawUrl));
  } catch {
    return null;
  }
  const cleaned = normalize(decoded).replace(/^[/\\]+/, "");
  const candidate = resolve(rootPath, cleaned || "index.html");
  const fromRoot = relative(rootPath, candidate);
  if (fromRoot.startsWith("..") || isAbsolute(fromRoot)) return null;
  return candidate;
}

export function isNavigationRequest(request) {
  if (!request || !["GET", "HEAD"].includes(request.method ?? "GET")) return false;
  const pathname = requestPathname(request.url);
  const accept = String(request.headers?.accept ?? request.headers?.get?.("accept") ?? "");
  const extension = extname(pathname);
  return accept.includes("text/html") && (!extension || pathname.endsWith("/"));
}

export function mimeTypeFor(path) {
  return MIME_TYPES[extname(path).toLocaleLowerCase()] ?? "application/octet-stream";
}

export function cacheControlFor(pathname, useDist) {
  if (!useDist) return "no-store";
  if (["/sw.js", "/asset-manifest.json", "/version.json", "/index.html", "/"].includes(pathname)) {
    return "no-cache";
  }
  return "public, max-age=0, must-revalidate";
}
