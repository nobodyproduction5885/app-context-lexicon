import test from "node:test";
import assert from "node:assert/strict";
import { candidateBrowsers, findBrowser, missingBrowserResult } from "../scripts/browser-discovery.mjs";

test("browser candidates preserve explicit overrides and remove duplicates", () => {
  const candidates = candidateBrowsers({ CHROMIUM_PATH: "/browser", LOCALAPPDATA: "", ProgramFiles: "", "ProgramFiles(x86)": "" });
  assert.equal(candidates[0], "/browser");
  assert.equal(candidates.length, new Set(candidates).size);
});

test("required browser absence fails while explicit optional mode records a skip", () => {
  assert.deepEqual(missingBrowserResult(false), {
    status: "skipped",
    exitCode: 1,
    reason: "Chromium, Chrome, or Edge was not found. Set CHROMIUM_PATH to a supported executable."
  });
  assert.equal(missingBrowserResult(true).exitCode, 0);
});

test("browser discovery returns null for an empty candidate set", async () => {
  assert.equal(await findBrowser([]), null);
});
