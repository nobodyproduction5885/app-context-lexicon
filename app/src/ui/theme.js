(function initializeContextLexiconTheme(global) {
  "use strict";

  const THEME_STORAGE_KEY = "context-lexicon.theme.v1";
  const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";
  const VALID_THEMES = new Set(["light", "dark"]);
  const THEME_COLORS = Object.freeze({
    light: "#f3f6fa",
    dark: "#0b1220"
  });

  const document = global.document;
  const root = document?.documentElement;
  if (!root) return;

  const mediaQuery = typeof global.matchMedia === "function"
    ? global.matchMedia(DARK_MEDIA_QUERY)
    : null;

  function normalizeTheme(value) {
    return VALID_THEMES.has(value) ? value : null;
  }

  function readStoredTheme() {
    try {
      return normalizeTheme(global.localStorage?.getItem(THEME_STORAGE_KEY));
    } catch {
      return null;
    }
  }

  function writeStoredTheme(theme) {
    try {
      global.localStorage?.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // The active theme still applies for this session when storage is unavailable.
    }
  }

  function removeStoredTheme() {
    try {
      global.localStorage?.removeItem(THEME_STORAGE_KEY);
    } catch {
      // The in-memory preference still returns to the system setting.
    }
  }

  function systemTheme(matches = mediaQuery?.matches) {
    return matches ? "dark" : "light";
  }

  let explicitTheme = readStoredTheme();

  function currentTheme() {
    return normalizeTheme(root.dataset.theme) ?? explicitTheme ?? systemTheme();
  }

  function getState() {
    return Object.freeze({
      theme: currentTheme(),
      source: explicitTheme ? "user" : "system"
    });
  }

  function updateThemeColor(theme) {
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLORS[theme]);
  }

  function emitThemeChange(theme, source) {
    if (typeof global.CustomEvent !== "function" || typeof root.dispatchEvent !== "function") return;
    root.dispatchEvent(new global.CustomEvent("contextlexicon:themechange", {
      detail: Object.freeze({ theme, source })
    }));
  }

  function applyTheme(theme, source) {
    root.dataset.theme = theme;
    root.dataset.themeSource = source;
    root.style.colorScheme = theme;
    updateThemeColor(theme);
    emitThemeChange(theme, source);
    return getState();
  }

  function setTheme(value) {
    const theme = normalizeTheme(value);
    if (!theme) throw new TypeError(`Unsupported theme: ${String(value)}`);
    explicitTheme = theme;
    writeStoredTheme(theme);
    return applyTheme(theme, "user");
  }

  function toggleTheme() {
    return setTheme(currentTheme() === "dark" ? "light" : "dark");
  }

  function useSystemTheme() {
    explicitTheme = null;
    removeStoredTheme();
    return applyTheme(systemTheme(), "system");
  }

  function handleSystemThemeChange(event) {
    if (explicitTheme) return;
    applyTheme(systemTheme(event.matches), "system");
  }

  applyTheme(explicitTheme ?? systemTheme(), explicitTheme ? "user" : "system");

  if (typeof mediaQuery?.addEventListener === "function") {
    mediaQuery.addEventListener("change", handleSystemThemeChange);
  } else if (typeof mediaQuery?.addListener === "function") {
    mediaQuery.addListener(handleSystemThemeChange);
  }

  global.contextLexiconTheme = Object.freeze({
    DARK_MEDIA_QUERY,
    THEME_STORAGE_KEY,
    getState,
    set: setTheme,
    toggle: toggleTheme,
    useSystem: useSystemTheme
  });
})(window);
