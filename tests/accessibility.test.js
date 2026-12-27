import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

async function source(path) {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

test("dialogs expose stable names descriptions focus containment and opener restoration", async () => {
  const dialog = await source("app/src/ui/dialog.js");
  assert.match(dialog, /aria-labelledby=/);
  assert.match(dialog, /aria-describedby=/);
  assert.match(dialog, /aria-modal="true"/);
  assert.match(dialog, /element\.inert = true/);
  assert.match(dialog, /event\.key !== "Tab"/);
  assert.match(dialog, /previouslyFocused\?\.isConnected/);
  assert.match(dialog, /form\.querySelector\(":invalid"\)\?\.focus\(\)/);
  assert.match(dialog, /modalStack/);
  assert.match(dialog, /focusInitialControl\(form, initialFocus\);/);
});

test("graph nodes use a roving keyboard model with explicit selected and seed state", async () => {
  const graph = await source("app/src/ui/graphView.js");
  assert.match(graph, /role="button"/);
  assert.match(graph, /tabindex="\$\{node\.id === initialFocusId \? "0" : "-1"\}"/);
  assert.match(graph, /aria-pressed=/);
  assert.match(graph, /aria-current=/);
  assert.match(graph, /ArrowRight/);
  assert.match(graph, /event\.key === "Enter" \|\| event\.key === " "/);
  assert.match(graph, /event\.key\.toLocaleLowerCase\(\) === "s"/);
  assert.match(graph, /event\.key === "0"/);
  assert.match(graph, /visible relationship/);
});

test("Graph Explorer keeps visual and textual graph representations synchronized", async () => {
  const explorer = await source("app/src/features/graphExplorer.js");
  assert.match(explorer, /Accessible graph text view/);
  assert.match(explorer, /data-text-select-node/);
  assert.match(explorer, /data-text-seed-node/);
  assert.match(explorer, /seedNodeIds,/);
  assert.match(explorer, /focusedNodeId:/);
  assert.match(explorer, /onFocus:/);
  assert.match(explorer, /restoreFocus\(container, graphApi, focusTarget\)/);
  assert.match(explorer, /aria-live="polite"/);
  assert.match(explorer, /projection\.edges\.filter/);
});

test("accessibility styles provide visible focus non-color graph state and user preferences", async () => {
  const css = await source("app/styles/accessibility.css");
  assert.match(css, /:focus-visible/);
  assert.match(css, /graph-seed-ring/);
  assert.match(css, /text-decoration: underline/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /forced-colors: active/);
  assert.match(css, /transition-duration: 0\.01ms/);
});

test("the application loads the accessibility interaction layer after base styles", async () => {
  const index = await source("app/index.html");
  const responsive = index.indexOf("./styles/responsive.css");
  const accessibility = index.indexOf("./styles/accessibility.css");
  assert.ok(responsive >= 0);
  assert.ok(accessibility > responsive);
});

test("complete verification requires the production accessibility workflow", async () => {
  const packageJson = JSON.parse(await source("package.json"));
  assert.equal(packageJson.scripts["test:accessibility"], "node scripts/accessibility-smoke.mjs");
  assert.match(packageJson.scripts.verify, /npm run test:accessibility/);
  assert.doesNotMatch(packageJson.scripts["verify:optional-browser"], /test:accessibility/);
});
