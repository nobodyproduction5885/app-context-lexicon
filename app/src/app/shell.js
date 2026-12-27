import { currentRoute, navigate, ROUTES } from "./router.js";
import { icon } from "../ui/icons.js";
import { showToast } from "../ui/toast.js";
import { graphRevision } from "../domain/graph.js";

const NAVIGATION = [
  { section: "Workspace", items: [
    ["dashboard", "dashboard", "Overview"],
    ["inbox", "clipboard", "Inbox"],
    ["dictionary", "library", "Dictionary"],
    ["practice", "review", "Practice"],
    ["progress", "history", "Progress"],
    ["library", "library", "Vocabulary Library"],
    ["import", "upload", "Import Studio"],
    ["graph", "graph", "Graph Explorer"]
  ]},
  { section: "Build", items: [
    ["scaffolds", "scaffold", "Scaffolds & Collections"],
    ["composer", "sparkles", "Infusion Composer"],
    ["intent", "sparkles", "Intent Composer"],
    ["review", "review", "Review Queue"]
  ]},
  { section: "System", items: [
    ["packs", "package", "Packs & Data"]
  ]}
];

export class ContextLexiconApp {
  constructor(root, repository, renderers) {
    this.root = root;
    this.repository = repository;
    this.renderers = renderers;
    this.snapshot = null;
    this.route = currentRoute();
    this.state = {
      libraryQuery: "",
      selectedLibraryNodeId: null,
      graphSeedNodeIds: ["domain:medicine"],
      graphSelectedNodeId: "domain:medicine",
      graphRadius: 2,
      graphMinimumConfidence: 0.45,
      selectedScaffoldId: null,
      selectedCollectionId: null,
      importAnalysis: null,
      importPreviewExpired: null,
      importRaw: "",
      importFormat: "auto",
      composerSeedNodeIds: ["domain:finance", "domain:architecture"],
      composerScaffoldIds: ["scaffold:high-finance-development"],
      composerResult: null,
      composerPrompt: "Design a sophisticated, auditable finance application with resilient backend architecture.",
      composerProfileId: "balanced-specialist"
    };
  }

  themeState() {
    return globalThis.contextLexiconTheme?.getState?.() ?? {
      theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
      source: document.documentElement.dataset.themeSource ?? "system"
    };
  }

  themeToggleMarkup() {
    const dark = this.themeState().theme === "dark";
    return `<button class="btn btn-ghost btn-icon theme-toggle" data-action="toggle-theme" aria-label="Dark theme" aria-pressed="${dark}" title="Use ${dark ? "light" : "dark"} theme">${icon(dark ? "sun" : "moon")}</button>`;
  }

  async mount() {
    await this.reload(false);
    this.root.innerHTML = this.shellMarkup();
    this.root.dataset.appReady = "true";
    this.root.closest("html")?.setAttribute("data-app-ready", "true");
    this.bindShell();
    this.renderRoute();
  }

  shellMarkup() {
    const openReview = this.snapshot.reviewItems.filter((item) => item.status === "open").length;
    const nav = NAVIGATION.map((section) => `<div class="nav-section-label">${section.section}</div>${section.items.map(([route, iconName, label]) => {
      const count = route === "review" && openReview ? `<span class="nav-count">${openReview}</span>` : "";
      return `<button class="nav-item ${route === this.route ? "active" : ""}" data-route="${route}">${icon(iconName)}<span class="nav-item-label">${label}</span>${count}</button>`;
    }).join("")}`).join("");

    return `<div class="app-shell">
      <aside class="sidebar" aria-label="Primary navigation">
        <div class="brand"><div class="brand-mark" aria-hidden="true"><span></span><span></span><span></span></div><div class="brand-copy"><strong>Context Lexicon</strong><span>Semantic priming workbench</span></div></div>
        <nav class="sidebar-nav">${nav}</nav>
        <div class="sidebar-footer"><div class="local-status"><span class="status-dot"></span><span>Local data · browser database</span></div></div>
      </aside>
      <main class="app-main">
        <header class="topbar">
          <button class="btn btn-ghost btn-icon mobile-menu" data-action="toggle-sidebar" aria-label="Open navigation">${icon("menu")}</button>
          <div class="global-search">${icon("search")}<input id="global-search" type="search" placeholder="Search vocabulary, concepts, prefixes, and domains…" autocomplete="off" /></div>
          <div class="topbar-spacer"></div>
          <span class="topbar-meta">Graph ${graphRevision(this.snapshot.nodes, this.snapshot.edges)}</span>
          <div class="topbar-actions">${this.themeToggleMarkup()}<button class="btn btn-primary" data-action="new-import">${icon("upload")}<span>New import</span></button></div>
        </header>
        <div id="workspace" class="workspace"></div>
      </main>
    </div>`;
  }

  bindShell() {
    this.root.addEventListener("click", (event) => {
      const routeButton = event.target.closest("[data-route]");
      if (routeButton) {
        navigate(routeButton.dataset.route);
        this.root.querySelector(".app-shell")?.classList.remove("sidebar-open");
        return;
      }
      const action = event.target.closest("[data-action]")?.dataset.action;
      if (action === "toggle-sidebar") this.root.querySelector(".app-shell")?.classList.toggle("sidebar-open");
      if (action === "toggle-theme") {
        globalThis.contextLexiconTheme?.toggle?.();
        this.updateThemeToggle();
        return;
      }
      if (action === "new-import") navigate("import");
    });

    document.documentElement.addEventListener("contextlexicon:themechange", () => this.updateThemeToggle());

    this.root.querySelector("#global-search")?.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      this.state.libraryQuery = event.target.value.trim();
      navigate("library");
      if (this.route === "library") this.renderRoute();
    });

    window.addEventListener("hashchange", () => {
      this.route = currentRoute();
      this.root.querySelectorAll("[data-route]").forEach((element) => element.classList.toggle("active", element.dataset.route === this.route));
      document.title = `${ROUTES[this.route].title} · Context Lexicon`;
      this.renderRoute();
      this.root.querySelector(".app-shell")?.classList.remove("sidebar-open");
    });
  }

  async reload(rerender = true) {
    this.snapshot = await this.repository.getSnapshot({ includePersonalContext: true });
    if (!this.state?.selectedScaffoldId && this.snapshot.scaffolds.length) this.state.selectedScaffoldId = this.snapshot.scaffolds[0].id;
    if (!this.state?.selectedCollectionId && this.snapshot.collections.length) this.state.selectedCollectionId = this.snapshot.collections[0].id;
    if (rerender) this.renderRoute();
    this.updateReviewCount();
  }

  updateReviewCount() {
    if (!this.root?.querySelector) return;
    const count = this.snapshot.reviewItems.filter((item) => item.status === "open").length;
    const button = this.root.querySelector('[data-route="review"]');
    if (!button) return;
    let badge = button.querySelector(".nav-count");
    if (count && !badge) {
      badge = document.createElement("span");
      badge.className = "nav-count";
      button.append(badge);
    }
    if (badge) {
      badge.textContent = count || "";
      badge.classList.toggle("hidden", !count);
    }
  }

  updateThemeToggle() {
    if (!this.root?.querySelector) return;
    const button = this.root.querySelector('[data-action="toggle-theme"]');
    if (!button) return;
    const dark = this.themeState().theme === "dark";
    button.setAttribute("aria-pressed", String(dark));
    button.setAttribute("title", `Use ${dark ? "light" : "dark"} theme`);
    button.innerHTML = icon(dark ? "sun" : "moon");
  }

  renderRoute() {
    const previous = this.root.querySelector("#workspace");
    if (!previous || !this.snapshot) return;
    // Each route owns its DOM root. Pending queries can only write to their
    // detached root after navigation, including returning to the same route.
    const workspace = document.createElement("div");
    workspace.id = "workspace";
    workspace.className = "workspace";
    previous.replaceWith(workspace);
    this.activeWorkspace = workspace;
    const renderer = this.renderers[this.route] ?? this.renderers.dashboard;
    workspace.innerHTML = '<div class="loading-line"></div>';
    queueMicrotask(async () => {
      if (!this.isRenderCurrent(workspace)) return;
      try {
        await renderer(workspace, this);
      } catch (error) {
        if (!this.isRenderCurrent(workspace)) return;
        workspace.innerHTML = '<article class="panel"><div class="panel-body stack"><strong>Workspace could not render</strong><p class="muted" data-route-error></p><button class="btn" data-route-retry>Retry</button></div></article>';
        workspace.querySelector("[data-route-error]").textContent = error?.message ?? "An unexpected local error occurred.";
        workspace.querySelector("[data-route-retry]").onclick = () => this.renderRoute();
        this.notify("Workspace error", error?.message ?? "The route could not render.", "error");
      }
    });
  }

  isRenderCurrent(container) { return container.isConnected && container === this.activeWorkspace; }

  navigate(route) { navigate(route); }
  notify(title, message = "", tone = "default") { showToast(title, message, tone); }
}
