import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("native packaging keeps its locked metadata and minimal capability contract", async () => {
  const [cargoToml, packageJsonText, tauriConfigText, capabilityText, gitignore] = await Promise.all([
    readFile(new URL("../src-tauri/Cargo.toml", import.meta.url), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
    readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
    readFile(new URL("../src-tauri/capabilities/default.json", import.meta.url), "utf8"),
    readFile(new URL("../.gitignore", import.meta.url), "utf8")
  ]);
  const packageJson = JSON.parse(packageJsonText);
  const tauriConfig = JSON.parse(tauriConfigText);
  const capability = JSON.parse(capabilityText);

  assert.match(cargoToml, /^name = "context-lexicon"$/m);
  assert.match(cargoToml, /^rust-version = "1\.77\.2"$/m);
  assert.match(cargoToml, /^license = "MIT"$/m);
  assert.equal(packageJson.name, "context-lexicon");
  assert.equal(tauriConfig.productName, "Context Lexicon");
  assert.deepEqual(
    {
      width: tauriConfig.app.windows[0].width,
      height: tauriConfig.app.windows[0].height,
      minWidth: tauriConfig.app.windows[0].minWidth,
      minHeight: tauriConfig.app.windows[0].minHeight,
      resizable: tauriConfig.app.windows[0].resizable,
      fullscreen: tauriConfig.app.windows[0].fullscreen,
      preventOverflow: tauriConfig.app.windows[0].preventOverflow
    },
    { width: 1200, height: 640, minWidth: 720, minHeight: 500, resizable: true, fullscreen: false, preventOverflow: true }
  );
  assert.deepEqual(tauriConfig.bundle.targets, ["nsis"]);
  assert.deepEqual(tauriConfig.bundle.icon, [
    "icons/32x32.png",
    "icons/128x128.png",
    "icons/sample@example.invalid",
    "icons/icon.ico"
  ]);
  assert.doesNotMatch(tauriConfig.app.security.csp, /127\.0\.0\.1|https?:\/\//);
  assert.deepEqual(capability.permissions, ["core:default"]);
  assert.match(gitignore, /^target\/$/m);
  assert.match(gitignore, /^src-tauri\/gen\/$/m);
  assert.match(gitignore, /^\.accessibility-smoke-profile\/$/m);
  assert.match(gitignore, /^\.import-performance-profile\/$/m);
});
