import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve, sep } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));

test("repository capability pilot references real owned implementation and test paths", async () => {
  const document = JSON.parse(await readFile(resolve(root, "REPO-CAPABILITIES.json"), "utf8"));
  assert.equal(document.repository, "nobodyproduction5885/app-context-lexicon");
  assert.equal(document.format, "nobodyworld-repo-capabilities-v1");
  assert.equal(document.coverage, "partial", "No exhaustive acceptance has been established.");
  assert.deepEqual(document.dependencies, [], "Optional consumer relationships are not required dependencies.");

  const ids = document.capabilities.map(item => item.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes("intent.suggest") && ids.includes("import.proposal-review"));
  for (const capability of document.capabilities) {
    assert.ok(capability.evidence.length > 0, capability.id);
    assert.ok(!capability.interfaces.includes("mcp-server"), "Unimplemented MCP transport must not be claimed.");
    assert.ok(!capability.interfaces.includes("http-api"), "Unimplemented HTTP API must not be claimed.");
    for (const evidence of capability.evidence) {
      if (!["source", "test", "documentation"].includes(evidence.kind)) continue;
      const path = resolve(root, evidence.reference);
      assert.ok(path.startsWith(root.endsWith(sep) ? root : root + sep), "Evidence must remain repository-local.");
      assert.equal((await stat(path)).isFile(), true, path);
    }
  }
  const proposed = document.capabilities.find(item => item.id === "import.proposal-review");
  assert.equal(proposed.maturity, "experimental", "Passing source/Edge tests is distinct from owner semantic and installed native acceptance.");
  assert.ok(proposed.limitations.some(text => text.includes("no automatic apply")));
});
