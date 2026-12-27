import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { verifyRepositoryTextEncoding } from "../scripts/source-encoding.mjs";

async function fixture(t, { git = true, runner = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "context-lexicon-encoding-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  if (git) {
    const initialized = spawnSync("git", ["init", "--quiet", root], { encoding: "utf8" });
    assert.equal(initialized.status, 0, initialized.stderr || initialized.error?.message);
  }
  if (runner) {
    await mkdir(join(root, "scripts"));
    for (const name of ["verify-source.mjs", "source-encoding.mjs"]) {
      await copyFile(new URL("../scripts/" + name, import.meta.url), join(root, "scripts", name));
    }
  }
  return root;
}

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

test("source encoding accepts multilingual UTF-8 and BOM without changing bytes", async (t) => {
  const root = await fixture(t);
  const bytes = Buffer.from("\uFEFFValid Unicode: \u2014 \u00b7 caf\u00e9 \u03bb \u4e2d\u6587 \ud83d\ude00\n", "utf8");
  for (const path of ["app/src/unicode.js", "docs/unicode.md", "examples/unicode.json", "src-tauri/src/unicode.rs", "future-source.format"]) {
    await put(root, path, bytes);
  }
  assert.equal(await verifyRepositoryTextEncoding(root), 5);
  assert.deepEqual(await readFile(join(root, "docs/unicode.md")), bytes);
});

test("source manifest includes tracked and new sources while excluding ignored outputs and binary assets", async (t) => {
  const root = await fixture(t);
  await put(root, ".gitignore", "dist/\nnode_modules/\n.profile/\n.local-data/\n");
  await put(root, "docs/tracked.md", "Tracked documentation\n");
  const added = spawnSync("git", ["add", "--", "docs/tracked.md"], { cwd: root, encoding: "utf8" });
  assert.equal(added.status, 0, added.stderr);
  await put(root, "tests/new.test.js", "// New source\n");
  for (const path of ["dist/app.js", "node_modules/dependency.js", ".profile/data.json", ".local-data/private.md", "docs/image.png"]) {
    await put(root, path, Buffer.from([0x97, 0xb7]));
  }
  assert.equal(await verifyRepositoryTextEncoding(root), 3);
  // Existing tracked content is read from the working tree, including modifications.
  await put(root, "docs/tracked.md", Buffer.from([0xb7]));
  await assert.rejects(verifyRepositoryTextEncoding(root), /Invalid UTF-8 source encoding: docs\/tracked\.md/);
});

test("source encoding rejects malformed, truncated and legacy single-byte sequences", async (t) => {
  const root = await fixture(t);
  for (const bytes of [[0x97], [0xb7], [0xe2, 0x80], [0xc3, 0x28], [0xc0, 0xaf], [0xed, 0xa0, 0x80]]) {
    await put(root, "app/broken.js", Buffer.from(bytes));
    await assert.rejects(verifyRepositoryTextEncoding(root), /Invalid UTF-8 source encoding: app\/broken\.js/);
  }
});

test("actual source verification CLI fails before success with a path for every source category", async (t) => {
  const root = await fixture(t, { runner: true });
  for (const path of ["app/src/broken.js", "scripts/broken.mjs", "tests/broken.test.js", "schemas/broken.schema.json", "examples/broken.jsonl", "app/styles/broken.css", "app/index.html", "docs/broken.md"]) {
    await put(root, path, Buffer.concat([Buffer.from("Do not echo private source content "), Buffer.from([0x97])]));
    const result = spawnSync(process.execPath, [join(root, "scripts", "verify-source.mjs")], { cwd: root, encoding: "utf8" });
    assert.notEqual(result.status, 0, path);
    assert.equal(result.error, undefined);
    const output = result.stdout + result.stderr;
    assert.ok(output.includes("Invalid UTF-8 source encoding: " + path), output);
    assert.doesNotMatch(output, /Verified|Do not echo private source content/);
    await rm(join(root, path));
  }
});

test("source verification fails closed when the Git source catalog is unavailable", async (t) => {
  const root = await fixture(t, { git: false, runner: true });
  const result = spawnSync(process.execPath, [join(root, "scripts", "verify-source.mjs")], { cwd: root, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Source encoding catalog requires a Git checkout/);
  assert.doesNotMatch(result.stdout + result.stderr, /Verified/);
});
