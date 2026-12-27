import { renderPractice } from "./features/practice.js";
import { renderProgress } from "./features/progress.js";
import { LexiconRepository } from "./data/repository.js";
import { ContextLexiconApp } from "./app/shell.js";
import { renderDashboard } from "./features/dashboard.js";
import { renderInbox } from "./features/inbox.js";
import { renderDictionary } from "./features/dictionary.js";
import { renderLibrary } from "./features/library.js";
import { renderImportStudio } from "./features/importStudio.js";
import { renderGraphExplorer } from "./features/graphExplorer.js";
import { renderScaffolds } from "./features/scaffolds.js";
import { renderInfusionComposer } from "./features/infusionComposer.js";
import { renderIntentComposer } from "./features/intentComposer.js";
import { renderReviewQueue } from "./features/reviewQueue.js";
import { renderPacks } from "./features/packs.js";
import { registerOfflineRuntime } from "./offline/registerServiceWorker.js";
import { personalDataError } from "./features/personalDataControls.js";
import { escapeHtml } from "./ui/components.js";

const renderers = {
  dashboard: renderDashboard,
  inbox: renderInbox,
  dictionary: renderDictionary,
  practice: renderPractice,
  progress: renderProgress,
  library: renderLibrary,
  import: renderImportStudio,
  graph: renderGraphExplorer,
  scaffolds: renderScaffolds,
  composer: renderInfusionComposer,
  intent: renderIntentComposer,
  review: renderReviewQueue,
  packs: renderPacks
};

async function start() {
  const root = document.querySelector("#app");
  try {
    const repository = await new LexiconRepository().initialize();
    const app = new ContextLexiconApp(root, repository, renderers);
    await app.mount();
    globalThis.contextLexicon = app;
    await registerOfflineRuntime();
  } catch (error) {
    root.innerHTML = `<div class="boot-screen"><strong>Context Lexicon could not start</strong><p>${escapeHtml(personalDataError(error))}</p><p>Keep your stored data. Close other Context Lexicon tabs or installed processes, then retry.</p><button class="btn btn-primary" id="retry-start">Retry startup</button></div>`;
    root.querySelector("#retry-start").onclick = () => location.reload();
  }
}

start();
