import { spawnSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

// Git is the source manifest: include tracked and new nonignored files, never
// traverse build outputs, dependencies, browser profiles, or private ignored data.
// Unrecognized extensions are checked as text so new source formats fail closed.
const binaryExtensions = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".ico", ".icns", ".pdf", ".woff", ".woff2", ".ttf", ".otf"]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export async function verifyRepositoryTextEncoding(directory) {
  const root = resolve(directory);
  try { await lstat(join(root, ".git")); }
  catch { throw new Error("Source encoding catalog requires a Git checkout: " + root); }
  const catalog = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root, maxBuffer: 8 * 1024 * 1024
  });
  if (catalog.error || catalog.status !== 0) {
    throw new Error("Cannot read the Git source encoding catalog: " + root);
  }
  const paths = [...new Set(decoder.decode(catalog.stdout).split("\0").filter(Boolean))].sort();
  let checked = 0;
  for (const path of paths) {
    if (binaryExtensions.has(extname(path).toLowerCase())) continue;
    const absolute = join(root, path);
    const info = await lstat(absolute);
    if (!info.isFile()) throw new Error("Source encoding requires a regular file: " + path);
    const bytes = await readFile(absolute);
    // Valid Unicode, including an optional UTF-8 BOM, is accepted without
    // rewriting or normalizing the source bytes. Diagnostics never echo content.
    try { decoder.decode(bytes); }
    catch { throw new Error("Invalid UTF-8 source encoding: " + path); }
    checked += 1;
  }
  return checked;
}
