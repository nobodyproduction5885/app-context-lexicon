import http from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cacheControlFor,
  isNavigationRequest,
  mimeTypeFor,
  requestPathname,
  safeRequestPath
} from "./server-policy.mjs";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const useDist = process.argv.includes("--dist");
const root = join(projectRoot, useDist ? "dist" : "app");
const port = Number(process.env.PORT ?? process.argv.find((value) => value.startsWith("--port="))?.split("=")[1] ?? 4173);
const host = process.env.HOST ?? "127.0.0.1";

function securityHeaders(contentType, cacheControl, extra = {}) {
  return {
    "content-type": contentType,
    "cache-control": cacheControl,
    "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    ...extra
  };
}

function sendText(response, status, text, headers = {}) {
  response.writeHead(status, securityHeaders("text/plain; charset=utf-8", "no-store", headers));
  response.end(text);
}

const server = http.createServer((request, response) => {
  if (request.url === "/__health") {
    response.writeHead(200, securityHeaders("application/json; charset=utf-8", "no-store"));
    response.end(JSON.stringify({ ok: true, root, productionBuild: useDist }));
    return;
  }
  if (!["GET", "HEAD"].includes(request.method ?? "GET")) {
    sendText(response, 405, "Method not allowed.", { allow: "GET, HEAD" });
    return;
  }

  const pathname = requestPathname(request.url);
  // Development serves the same public resources copied into the distribution.
  const resource = !useDist && /^\/(examples|schemas)\/([a-zA-Z0-9._-]+\.(?:json|md))$/.exec(pathname);
  let path = resource
    ? safeRequestPath(join(projectRoot, resource[1]), "/" + resource[2])
    : safeRequestPath(root, request.url);
  if (!path) {
    sendText(response, 400, "Invalid request path.");
    return;
  }
  if (existsSync(path) && statSync(path).isDirectory()) path = join(path, "index.html");

  if (!existsSync(path)) {
    if (isNavigationRequest(request)) {
      path = join(root, "index.html");
    } else {
      sendText(response, 404, "Resource not found.");
      return;
    }
  }

  const extra = basename(path) === "sw.js" ? { "service-worker-allowed": "/" } : {};
  response.writeHead(200, securityHeaders(
    mimeTypeFor(path),
    cacheControlFor(pathname, useDist),
    extra
  ));
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  createReadStream(path).pipe(response);
});

server.listen(port, host, () => {
  console.log(`Context Lexicon serving ${root} at http://${host}:${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
