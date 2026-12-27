import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

async function source(path) {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

async function executeTheme({ storedTheme = null, systemDark = false } = {}) {
  const themeSource = await source("app/src/ui/theme.js");
  const values = new Map();
  if (storedTheme !== null) values.set("context-lexicon.theme.v1", storedTheme);

  const events = [];
  const root = {
    dataset: {},
    style: {},
    dispatchEvent(event) { events.push(event); }
  };
  const meta = {
    content: null,
    setAttribute(name, value) {
      if (name === "content") this.content = value;
    }
  };

  let mediaListener = null;
  const media = {
    matches: systemDark,
    addEventListener(name, listener) {
      if (name === "change") mediaListener = listener;
    },
    emit(matches) {
      this.matches = matches;
      mediaListener?.({ matches });
    }
  };

  class CustomEvent {
    constructor(type, options = {}) {
      this.type = type;
      this.detail = options.detail;
    }
  }

  const window = {
    document: {
      documentElement: root,
      querySelector(selector) {
        return selector === 'meta[name="theme-color"]' ? meta : null;
      }
    },
    localStorage: {
      getItem(key) { return values.has(key) ? values.get(key) : null; },
      setItem(key, value) { values.set(key, value); },
      removeItem(key) { values.delete(key); }
    },
    matchMedia(query) {
      assert.equal(query, "(prefers-color-scheme: dark)");
      return media;
    },
    CustomEvent
  };

  vm.runInNewContext(themeSource, { window }, { filename: "theme.js" });
  return { api: window.contextLexiconTheme, events, media, meta, root, values };
}

function luminance(value) {
  const channels = value.slice(1).match(/.{2}/g).map((channel) => Number.parseInt(channel, 16) / 255);
  const [red, green, blue] = channels.map((channel) => (
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  ));
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(left, right) {
  const [lighter, darker] = [luminance(left), luminance(right)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

function darkVariables(css) {
  const block = css.match(/:root\[data-theme="dark"\]\s*\{(?<body>[\s\S]*?)\n\}/)?.groups?.body;
  assert.ok(block, "dark theme variable block is present");
  return Object.fromEntries([...block.matchAll(/--(?<name>[a-z0-9-]+):\s*(?<value>#[0-9a-f]{6});/gi)]
    .map((match) => [match.groups.name, match.groups.value.toLowerCase()]));
}

test("system dark preference applies before the application mounts", async () => {
  const harness = await executeTheme({ systemDark: true });
  assert.equal(harness.root.dataset.theme, "dark");
  assert.equal(harness.root.dataset.themeSource, "system");
  assert.equal(harness.root.style.colorScheme, "dark");
  assert.equal(harness.meta.content, "#0b1220");
  assert.deepEqual({ ...harness.api.getState() }, { theme: "dark", source: "system" });
});

test("a stored user preference overrides the operating-system preference", async () => {
  const harness = await executeTheme({ storedTheme: "light", systemDark: true });
  assert.equal(harness.root.dataset.theme, "light");
  assert.equal(harness.root.dataset.themeSource, "user");
  assert.equal(harness.meta.content, "#f3f6fa");
  assert.deepEqual({ ...harness.api.getState() }, { theme: "light", source: "user" });
});

test("an invalid stored preference falls back to the operating-system preference", async () => {
  const harness = await executeTheme({ storedTheme: "sepia", systemDark: true });
  assert.equal(harness.root.dataset.theme, "dark");
  assert.equal(harness.root.dataset.themeSource, "system");
});

test("theme toggle persists an explicit choice and blocks system changes", async () => {
  const harness = await executeTheme({ systemDark: false });
  const state = harness.api.toggle();
  assert.deepEqual({ ...state }, { theme: "dark", source: "user" });
  assert.equal(harness.values.get(harness.api.THEME_STORAGE_KEY), "dark");
  assert.equal(harness.root.dataset.theme, "dark");
  assert.equal(harness.meta.content, "#0b1220");

  const eventCount = harness.events.length;
  harness.media.emit(false);
  assert.equal(harness.root.dataset.theme, "dark");
  assert.equal(harness.events.length, eventCount);
});

test("returning to system mode removes the override and resumes live system updates", async () => {
  const harness = await executeTheme({ storedTheme: "dark", systemDark: false });
  const state = harness.api.useSystem();
  assert.deepEqual({ ...state }, { theme: "light", source: "system" });
  assert.equal(harness.values.has(harness.api.THEME_STORAGE_KEY), false);

  harness.media.emit(true);
  assert.equal(harness.root.dataset.theme, "dark");
  assert.equal(harness.root.dataset.themeSource, "system");
  assert.equal(harness.meta.content, "#0b1220");
  assert.equal(harness.events.at(-1).type, "contextlexicon:themechange");
});

test("invalid explicit theme values fail closed", async () => {
  const harness = await executeTheme();
  assert.throws(() => harness.api.set("sepia"), /Unsupported theme/);
  assert.equal(harness.root.dataset.theme, "light");
});

test("theme bootstrap and style layers load in deterministic pre-paint order", async () => {
  const index = await source("app/index.html");
  const bootstrap = index.indexOf("./src/ui/theme.js");
  const tokens = index.indexOf("./styles/tokens.css");
  const base = index.indexOf("./styles/app.css");
  const theme = index.indexOf("./styles/theme.css");
  const responsive = index.indexOf("./styles/responsive.css");
  const accessibility = index.indexOf("./styles/accessibility.css");

  assert.ok(bootstrap >= 0);
  assert.ok(bootstrap < tokens);
  assert.ok(tokens < base && base < theme && theme < responsive && responsive < accessibility);
});

test("shell exposes a keyboard-native pressed-state theme control", async () => {
  const shell = await source("app/src/app/shell.js");
  const icons = await source("app/src/ui/icons.js");
  assert.match(shell, /data-action="toggle-theme"/);
  assert.match(shell, /aria-label="Dark theme"/);
  assert.match(shell, /aria-pressed="\$\{dark\}"/);
  assert.match(shell, /contextLexiconTheme\?\.toggle\?\.\(\)/);
  assert.match(shell, /contextlexicon:themechange/);
  assert.match(icons, /sun:/);
  assert.match(icons, /moon:/);
});

test("dark theme covers critical hard-coded surfaces and keeps forced colors authoritative", async () => {
  const css = await source("app/styles/theme.css");
  const accessibility = await source("app/styles/accessibility.css");
  for (const contract of [
    /:root\[data-theme="dark"\]/,
    /\.topbar/,
    /\.input/,
    /\.btn-ghost\s*\{\s*background: transparent/,
    /\.diagnostic\.warning/,
    /\.graph-stage/,
    /\.graph-node text/,
    /\.graph-controls/,
    /\.modal-backdrop/,
    /\.toast\s*\{/,
    /\.theme-toggle\[aria-pressed="true"\]/
  ]) assert.match(css, contract);
  assert.match(css, /@media \(forced-colors: active\)/);
  assert.match(accessibility, /stroke: Highlight/);
  assert.match(accessibility, /stroke: LinkText/);
  assert.match(accessibility, /var\(--graph-node-focus-outline/);
});

test("dark semantic text and status pairs meet normal-text contrast", async () => {
  const variables = darkVariables(await source("app/styles/theme.css"));
  const pairs = [
    ["ink-900", "surface-panel"],
    ["ink-700", "surface-panel"],
    ["ink-500", "surface-panel"],
    ["blue-700", "blue-100"],
    ["teal-700", "teal-100"],
    ["amber-700", "amber-100"],
    ["red-700", "red-100"],
    ["green-700", "green-100"],
    ["violet-700", "violet-100"]
  ];
  for (const [foreground, background] of pairs) {
    assert.ok(contrast(variables[foreground], variables[background]) >= 4.5, `${foreground} on ${background} must reach 4.5:1`);
  }
  assert.ok(contrast("#ffffff", variables["theme-primary"]) >= 4.5, "primary button text must reach 4.5:1");
  assert.ok(contrast("#ffffff", variables["theme-toast-surface"]) >= 4.5, "toast text must reach 4.5:1");
});

test("dark controls and structural boundaries meet non-text contrast", async () => {
  const variables = darkVariables(await source("app/styles/theme.css"));
  const pairs = [
    ["border", "surface-page"],
    ["border", "surface-panel"],
    ["border", "surface-subtle"],
    ["border-strong", "surface-panel"],
    ["theme-control-border-hover", "surface-panel"],
    ["theme-danger-button-border", "surface-panel"],
    ["theme-warning-border", "theme-warning-surface"],
    ["theme-danger-border", "theme-danger-surface"],
    ["theme-graph-edge", "theme-graph-stage"]
  ];
  for (const [foreground, background] of pairs) {
    assert.ok(contrast(variables[foreground], variables[background]) >= 3, `${foreground} on ${background} must reach 3:1`);
  }
});
