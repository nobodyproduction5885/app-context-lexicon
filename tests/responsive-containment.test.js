import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

async function source(path) {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

test("quick-list tracks and rows can shrink inside desktop panels", async () => {
  const css = await source("app/styles/responsive.css");
  assert.match(css, /^\.quick-list\s*\{[\s\S]*grid-template-columns:\s*minmax\(0, 1fr\);[\s\S]*?\}/);
  assert.match(css, /^\.quick-row\s*\{[\s\S]*min-width:\s*0;[\s\S]*max-width:\s*100%;[\s\S]*?\}/m);
  const quickRowRule = css.match(/^\.quick-row\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.doesNotMatch(quickRowRule, /(?:^|\n)\s*width\s*:/);
});

test("narrow dashboard rows stack badges without sacrificing readable text", async () => {
  const css = await source("app/styles/responsive.css");
  assert.match(css, /@media \(max-width: 760px\)/);
  assert.match(css, /\.quick-row\s*\{[\s\S]*display:\s*grid;/);
  assert.match(css, /grid-template-columns:\s*34px minmax\(0, 1fr\)/);
  assert.match(css, /grid-template-areas:[\s\S]*"icon content"[\s\S]*"\. badge"/);
  assert.match(css, /\.quick-row-main\s*\{[\s\S]*min-width:\s*0;[\s\S]*overflow:\s*hidden;/);
  assert.match(css, /\.quick-row-main strong,[\s\S]*\.quick-row-main span\s*\{[\s\S]*white-space:\s*normal;[\s\S]*overflow-wrap:\s*anywhere;/);
  assert.match(css, /\.quick-row > \.badge\s*\{[\s\S]*grid-area:\s*badge;[\s\S]*max-width:\s*100%;/);
});

test("complete verification fails closed on dashboard component containment", async () => {
  const packageJson = JSON.parse(await source("package.json"));
  const smoke = await source("scripts/responsive-containment-smoke.mjs");

  assert.equal(packageJson.scripts["test:responsive"], "node scripts/responsive-containment-smoke.mjs");
  assert.match(packageJson.scripts.verify, /npm run test:responsive/);
  assert.match(smoke, /width:\s*1440,\s*height:\s*1000/);
  assert.match(smoke, /width:\s*720,\s*height:\s*500/);
  assert.match(smoke, /width:\s*390,\s*height:\s*844/);
  assert.match(smoke, /width:\s*320,\s*height:\s*844/);
  assert.match(smoke, /Scaffold occupancy/);
  assert.match(smoke, /Generated infusions/);
  assert.match(smoke, /rowWithinPanel/);
  assert.match(smoke, /badgeWithinPanel/);
  assert.match(smoke, /mainBadgeOverlap/);
  assert.match(smoke, /documentScrollWidth/);
  assert.match(smoke, /context-lexicon-dashboard\.png/);
  assert.match(smoke, /context-lexicon-mobile\.png/);
  assert.doesNotMatch(smoke, /optional-browser/);
});
