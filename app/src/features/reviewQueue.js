import { button, emptyState, escapeHtml, formatDate, pageHeader } from "../ui/components.js";
import { icon } from "../ui/icons.js";
import { mountCuration } from "./curation.js";

export function renderReviewQueue(container, app) {
  const filter = app.state.reviewFilter ?? "open";
  const items = [...app.snapshot.reviewItems]
    .filter((item) => filter === "all" || item.status === filter)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const batches = new Map(app.snapshot.importBatches.map((batch) => [batch.id, batch]));
  const nodes = new Map(app.snapshot.nodes.map((node) => [node.id, node]));
  const openCount = app.snapshot.reviewItems.filter((item) => item.status === "open").length;

  container.innerHTML = `${pageHeader(
    "Review Queue",
    "Resolve probable duplicates, ambiguous labels, conflicting senses, and low-confidence imported assertions without silently rewriting the curated graph.",
    `<select class="select" id="review-filter" style="min-width:160px"><option value="open" ${filter === "open" ? "selected" : ""}>Open items</option><option value="resolved" ${filter === "resolved" ? "selected" : ""}>Resolved</option><option value="ignored" ${filter === "ignored" ? "selected" : ""}>Ignored</option><option value="all" ${filter === "all" ? "selected" : ""}>All items</option></select>`
  )}
  <div id="canonical-curation"></div>
  <section class="panel">
    <div class="panel-header"><div><h2>${filter === "all" ? "All review items" : `${filter[0].toUpperCase()}${filter.slice(1)} items`}</h2><p>${openCount} unresolved across ${app.snapshot.importBatches.length} committed import batches.</p></div><span class="badge ${openCount ? "amber" : "green"}">${openCount} open</span></div>
    <div class="panel-body">${items.length ? `<div class="stack">${items.map((item) => {
      const batch = batches.get(item.importBatchId);
      const related = (item.existingNodeIds ?? []).map((id) => nodes.get(id)?.canonicalLabel ?? id);
      return `<article class="panel" style="box-shadow:none"><div class="panel-header"><div><h3>${escapeHtml(item.type.replaceAll("_", " "))}</h3><p>${formatDate(item.createdAt)} · ${escapeHtml(batch?.format ?? "unknown")} import</p></div><span class="badge ${item.status === "open" ? "amber" : item.status === "resolved" ? "green" : ""}">${escapeHtml(item.status)}</span></div><div class="panel-body stack-sm"><p class="mb-0">${escapeHtml(item.message)}</p>${item.type.startsWith("dictionary_") && item.sourceNodeId ? `<p class="muted">Accepted definition version: ${escapeHtml(item.definitionVersionId ?? "unavailable")}</p><div class="page-actions"><a class="btn" href="#/dictionary?node=${encodeURIComponent(item.sourceNodeId)}">Open source in Dictionary</a><button class="btn" data-review-library="${escapeHtml(item.sourceNodeId)}">Open Vocabulary Library</button></div><p class="muted">Review this suggestion in graph administration. Marking it resolved does not create an edge or change a canonical tag.</p>` : ""}${related.length ? `<div><span class="field-label">Related existing objects</span><div class="tag-list mt-2">${related.map((label) => `<span class="badge blue">${escapeHtml(label)}</span>`).join("")}</div></div>` : ""}${item.status === "open" ? `<div class="page-actions"><button class="btn btn-primary" data-review-action="resolved" data-review-id="${escapeHtml(item.id)}">${icon("check")}Mark resolved</button><button class="btn" data-review-action="ignored" data-review-id="${escapeHtml(item.id)}">Ignore</button></div>` : `<div class="page-actions"><button class="btn" data-review-action="open" data-review-id="${escapeHtml(item.id)}">Reopen</button></div>`}</div></article>`;
    }).join("")}</div>` : emptyState("review", filter === "open" ? "Review queue is clear" : `No ${filter} items`, filter === "open" ? "Exact matches were reused automatically. No ambiguous or probable-duplicate imports remain unresolved." : "Change the status filter to inspect other review items.")}</div>
  </section>`;

  mountCuration(container.querySelector("#canonical-curation"), app, () => renderReviewQueue(container, app));
  container.querySelector("#review-filter")?.addEventListener("change", (event) => {
    app.state.reviewFilter = event.target.value;
    renderReviewQueue(container, app);
  });
  container.onclick = async (event) => {
    const library = event.target.closest("[data-review-library]");
    if (library) { app.state.selectedLibraryNodeId = library.dataset.reviewLibrary; app.navigate("library"); return; }
    const buttonElement = event.target.closest("[data-review-action]");
    if (!buttonElement) return;
    const item = app.snapshot.reviewItems.find((entry) => entry.id === buttonElement.dataset.reviewId);
    if (!item) return;
    await app.repository.updateReviewItem({ ...item, status: buttonElement.dataset.reviewAction });
    await app.reload(false);
    renderReviewQueue(container, app);
    app.notify("Review status updated", buttonElement.dataset.reviewAction, "success");
  };
}
