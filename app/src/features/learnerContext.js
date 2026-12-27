import { ContextRepository } from "../data/contextRepository.js";
import { LEVEL_NAMES, freshnessLabel } from "../domain/personalization.js";
import { openFormDialog } from "../ui/dialog.js";
import { escapeHtml } from "../ui/components.js";
const projections = new WeakMap();
export function cancelSurfaceContext(container) { projections.get(container)?.abort(); }
export async function surfaceContext(container, app, nodeIds) {
  projections.get(container)?.abort();
  const controller = new AbortController(); projections.set(container, controller);
  app.repository.context ??= new ContextRepository(app.repository.database);
  try {
    const context = await app.repository.context.load(nodeIds, { signal: controller.signal, isCurrent: () => container.isConnected && (!app.isRenderCurrent || app.isRenderCurrent(container)) });
    if (controller.signal.aborted || !container.isConnected || app.isRenderCurrent && !app.isRenderCurrent(container)) return null;
    return context;
  } catch (error) { if (error.name === "AbortError") return null; throw error; }
}
export function conciseFamiliarity(entry, evaluatedAt) {
  const p = entry?.learning;
  return p ? `${LEVEL_NAMES[p.currentLevel]} · ${p.evidenceStatus === "untested" ? "Untested" : p.evidenceStatus} · ${freshnessLabel(p, evaluatedAt)}` : "Familiarity unavailable";
}
export function familiarityDetails(entry, evaluatedAt) {
  const p = entry?.learning; if (!p) return '<p class="muted">No learner evidence is available. Existing graph behavior is preserved.</p>';
  const rows = [["Self assessment", p.selfLevel === null ? "No selection" : LEVEL_NAMES[p.selfLevel]], ["Tested mastery", `${p.testedMastery} / 100`],
    ["Current readiness", `${p.currentReadiness} / 100`], ["Historical best", p.historicalBest === null ? "Untested" : LEVEL_NAMES[p.historicalBest]],
    ["Evidence", p.evidenceStatus], ["Freshness", freshnessLabel(p, evaluatedAt)], ["Last Practice", p.lastPracticedAt ?? "Not yet"],
    ["Next Practice", p.nextPracticeAt ?? "No recommendation"], ["Scoring version", p.scoringVersion]];
  return `<details class="familiarity-details"><summary>Familiarity evidence</summary><dl class="foundation-inventory">${rows.map(([key,value]) => `<div><dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd></div>`).join("")}</dl><p>Selection-only evidence remains an estimate, never certification.</p></details>`;
}
export async function previewPractice(app, nodeIds, label) {
  const ids = [...new Set(nodeIds)].filter(id => app.snapshot.nodes.some(n => n.id === id && n.status !== "rejected")).sort();
  if (!ids.length || ids.length > 500) { app.notify("Practice selection unavailable", "Choose from 1 to 500 live canonical nodes.", "error"); return; }
  const form = await openFormDialog({ title: `Practice ${label}`, description: `${ids.length} exact canonical nodes. Only active reviewed questions are eligible. An unfinished session must be resumed or explicitly abandoned first.`,
    body: `<label class="field">Questions<select class="select" name="size"><option>5</option><option>10</option><option>20</option></select></label>`, submitLabel: "Create Practice session" });
  if (!form) return;
  try {
    const session = await app.repository.practice.createSession({ size: Number(form.get("size")), selection: { kind: "nodes", nodeIds: ids } });
    app.state.practice = { size: session.questionRefs.length, kind: "mixed", value: "", feedbackMode: "immediate", jobId: null, proposalCursor: null, jobCursor: null, lastSessionId: session.id, focusQuestion: true };
    app.navigate("practice");
  } catch (error) { app.notify("Practice selection blocked", error.message, "error"); }
}
