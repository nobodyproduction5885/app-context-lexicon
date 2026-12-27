import { ALL_TRANSACTIONAL_STORES, GRAPH_STORES } from "./storeCatalog.js";
import { CURATION_STORES, validateCuration } from "../domain/curationContracts.js";
import { planCanonicalCuration, sameCurationState } from "../domain/curationPlanner.js";
import { canonicalJson, fail, utf8Bytes } from "../domain/dictionaryValidation.js";
import { createId, nowIso } from "../domain/model.js";
import { recomputeInTransaction } from "./practiceRepository.js";
import { planCurationEdit } from "../domain/curationEdits.js";
import { contextSnapshot, requireContextReferences } from "../domain/contextState.js";
import { isPersonalInfusion, isPersonalScaffold } from "../domain/personalization.js";
const prepare = (before, request, at) => ["merge", "split"].includes(request.kind) ? planCanonicalCuration(before, request, at) : planCurationEdit(before, request, at);

export async function curationSnapshot(tx) {
  if (tx.allStoreNames?.some(store => !ALL_TRANSACTIONAL_STORES.includes(store))) fail("CURATION_UNKNOWN_STORE", "An unclassified database store blocks canonical curation.");
  const snapshot = {}; let count = 0, bytes = 0;
  for (const store of ALL_TRANSACTIONAL_STORES) {
    snapshot[store] = []; let cursor = null;
    do {
      const page = await tx.page(store, { cursor, limit: 250 });
      for (const record of page.records) {
        count++; bytes += utf8Bytes(JSON.stringify(record));
        if (count > 500000 || bytes > 128000000) fail("CURATION_INVENTORY_LIMIT", "Curation exceeds the supported complete-inventory limit. No records were changed.");
        snapshot[store].push(record);
      }
      cursor = page.nextCursor;
    } while (cursor);
  }
  return snapshot;
}
async function applyState(tx, before, after, inject) {
  for (const store of ALL_TRANSACTIONAL_STORES) {
    if (store === "progressMeta") continue; // managed separately with the complete inventory
    const previous = new Map(before[store].map(row => [row.id, row])), next = new Map(after[store].map(row => [row.id, row]));
    for (const id of previous.keys()) if (!next.has(id)) { await tx.delete(store, id); inject("curation-write", store); }
    for (const [id, record] of next) if (canonicalJson(previous.get(id) ?? null) !== canonicalJson(record)) { await tx.put(store, record); inject("curation-write", store); }
  }
}
export function portableCurationAudit(audit, snapshot = null) {
  const publicStores = new Set(GRAPH_STORES.filter(store => !["reviewItems", "settings", "importBatches"].includes(store)));
  const privateIds = new Set(snapshot?.scaffolds && snapshot?.generatedInfusions ? [
    ...snapshot.scaffolds.filter(isPersonalScaffold).map(r => `scaffolds:${r.id}`),
    ...snapshot.generatedInfusions.filter(isPersonalInfusion).map(r => `generatedInfusions:${r.id}`)
  ] : []);
  return { ...audit, scope: "graph", changes: audit.changes.filter(row => publicStores.has(row.store) && !privateIds.has(`${row.store}:${row.recordId}`)) };
}
export class CurationRepository {
  #plans = new Map();
  #recovery = null;
  constructor(database, { clock = nowIso, inject = () => {} } = {}) { this.database = database; this.clock = clock; this.inject = inject; }
  transaction(callback, mode = "readwrite") { return this.database.runTransaction(ALL_TRANSACTIONAL_STORES, callback, { mode }); }
  async preview({ kind, sourceIds, destinationIds, assignments = [], actor = "local-curator", reason, context = "Review Queue", operationId = createId("curation") }) {
    const request = { schemaVersion: "context-lexicon.canonical-curation-request/1.0", operationId, kind, sourceIds, destinationIds, assignments, actor, reason, context };
    return this.prepare(request);
  }
  async previewEdit({ kind, records, actor = "local-curator", reason, context = "Review Queue", operationId = createId("curation") }) {
    return this.prepare({ schemaVersion: "context-lexicon.canonical-edit-request/1.0", operationId, kind, records, actor, reason, context });
  }
  async prepare(request) {
    const before = await this.transaction(curationSnapshot, "readonly");
    const prepared = prepare(before, request, this.clock());
    if (this.#plans.size >= 4) this.#plans.delete(this.#plans.keys().next().value);
    this.#plans.set(prepared.plan.id, { before, ...prepared });
    return structuredClone(prepared.plan);
  }
  async commit(rawPlan) {
    const plan = validateCuration("canonical-curation-plan", rawPlan), prepared = this.#plans.get(plan.id);
    if (!prepared || canonicalJson(plan) !== canonicalJson(prepared.plan)) fail("CURATION_PLAN_AUTHORITY", "Use the unchanged local curation preview; imported or edited plans cannot commit.");
    if (plan.blocking) fail("CURATION_BLOCKED", "Resolve every preview blocker before committing.", "", plan.blockers);
    let after;
    const result = await this.transaction(async tx => {
      const current = await curationSnapshot(tx);
      if (!sameCurationState(current, prepared.before)) fail("CURATION_STALE_PLAN", "The graph or personal data changed. Preview the complete operation again.");
      const checked = prepare(current, plan.request, plan.createdAt);
      if (checked.plan.blocking || canonicalJson(checked.plan) !== canonicalJson(plan)) fail("CURATION_STALE_PLAN", "The current complete impact differs from the reviewed preview.");
      after = checked.next;
      const audit = validateCuration("canonical-curation-audit", {
        schemaVersion: "context-lexicon.canonical-curation-audit/1.0", id: plan.id, kind: plan.request.kind,
        actor: plan.request.actor, reason: plan.request.reason, context: plan.request.context, at: plan.createdAt,
        sourceIds: plan.request.sourceIds ?? [...new Set(plan.affected.map(row => row.sourceId))], destinationIds: plan.request.destinationIds ?? [...new Set(plan.affected.map(row => row.destinationId).filter(Boolean))],
        sourceEvidenceIds: [...new Set([...current.nodes.filter(node => plan.request.sourceIds?.includes(node.id)), ...(plan.request.records ?? [])].flatMap(record => record.sourceIds ?? []))].sort(),
        scope: "complete", changes: plan.affected, edgeHistory: checked.edgeHistory, recordHistory: checked.recordHistory ?? []
      });
      // The graph audit records canonical attribution and evidence only. Exact
      // personal record paths live in those records' private resolution journals,
      // never in the ordinary graph snapshot or its activity-reset scope.
      after.curationHistory.push(portableCurationAudit(audit, current));
      this.inject("curation-before-write");
      await applyState(tx, current, after, this.inject);
      this.inject("curation-durable-remap");
      const pairs = new Map(), liveNodes = new Set(after.nodes.map(node => node.id)), changedNodes = new Set(checked.changedNodeIds);
      for (const record of [...after.learningStates, ...after.practiceAnswers, ...current.practiceProjections]) {
        const nodeId = record.nodeId;
        if (changedNodes.has(nodeId) && liveNodes.has(nodeId)) pairs.set(JSON.stringify([record.learnerProfileId, nodeId]), [record.learnerProfileId, nodeId]);
      }
      for (const [learnerId, nodeId] of pairs.values()) {
        const projection = await recomputeInTransaction(tx, learnerId, nodeId, plan.createdAt);
        after.practiceProjections = after.practiceProjections.filter(row => row.id !== projection.id);
        after.practiceProjections.push(projection);
      }
      this.inject("curation-projections");
      await tx.flushProgressRevision();
      after.progressMeta = await tx.getAll("progressMeta");
      return { operationId: plan.id, affectedReferences: plan.affected.length, recoveryAvailable: true };
    });
    this.#recovery = { before: prepared.before, after, operationId: plan.id };
    this.#plans.clear();
    return result;
  }
  get recoveryAvailable() { return Boolean(this.#recovery); }
  async undo() {
    if (!this.#recovery) fail("CURATION_RECOVERY_UNAVAILABLE", "No curation recovery is available in this session.");
    const recovery = this.#recovery;
    await this.transaction(async tx => {
      const current = await curationSnapshot(tx);
      if (!sameCurationState(current, recovery.after)) fail("CURATION_RECOVERY_STALE", "Stored data changed after curation. Undo would overwrite later work and is blocked.");
      await applyState(tx, current, recovery.before, this.inject);
      // Exact #18 undo restores the complete verified source/cache inventory.
      // No later write is permitted, so its original revision is valid again.
      await tx.flushProgressRevision();
      await tx.clear("progressMeta");
      for (const row of recovery.before.progressMeta) await tx.put("progressMeta", row);
      this.inject("curation-undo");
    });
    this.#recovery = null; this.#plans.clear();
  }
  discardRecovery() { this.#recovery = null; this.#plans.clear(); }
  async resolve(nodeId) {
    const node = await this.database.get("nodes", nodeId);
    if (node) return { kind: "live", nodeId, destinationIds: [nodeId] };
    const redirect = await this.database.get("canonicalRedirects", nodeId);
    return redirect ? { kind: redirect.kind, nodeId, destinationIds: redirect.destinationIds, operationId: redirect.operationId } : { kind: "missing", nodeId, destinationIds: [] };
  }
  async evidence(edgeId) {
    return this.transaction(async tx => {
      const edge = await tx.get("edges", edgeId);
      const history = (await tx.getAll("curationHistory")).filter(audit => audit.edgeHistory.some(record => record.id === edgeId) || audit.recordHistory.some(record => record.store === "edges" && record.recordId === edgeId));
      const ids = new Set([...(edge?.sourceIds ?? []), ...history.flatMap(audit => audit.edgeHistory.flatMap(record => record.sourceIds ?? []))]);
      return { edge, history: history.map(portableCurationAudit), sources: (await tx.getAll("sources")).filter(source => ids.has(source.id)) };
    }, "readonly");
  }
}

export async function requireCurationCompatibility(tx, incoming, { deletingNodeId = null } = {}) {
  const context = await contextSnapshot(tx);
  requireContextReferences(context, incoming.nodes);
  if (!deletingNodeId) for (const [records, next] of [[context.scaffolds, incoming.scaffolds], [context.infusions, incoming.generatedInfusions]]) for (const record of records) {
    if ((next ?? []).some(r => r.id === record.id && canonicalJson(r) !== canonicalJson(record))) fail("CONTEXT_GRAPH_COLLISION", "A graph pack cannot overwrite a private context identity.");
  }
  const nodeIds = new Set(incoming.nodes.map(node => node.id));
  for (const store of CURATION_STORES.slice(0, 2)) for (const record of await tx.getAll(store)) {
    const refs = store === "canonicalRedirects" ? record.destinationIds : [record.nodeId];
    if (refs.some(id => !nodeIds.has(id))) fail("CURATION_ORPHAN_RISK", "This graph operation would orphan a canonical redirect or alias. Use an explicit curation plan.");
    if (!deletingNodeId && !(incoming[store] ?? []).some(other => canonicalJson(other) === canonicalJson(record))) fail("CURATION_HISTORY_REQUIRED", "Graph replacement must retain the existing canonical redirects and aliases. Export the current graph pack first.");
  }
  if (!deletingNodeId) for (const record of await tx.getAll("curationHistory"))
    if (!(incoming.curationHistory ?? []).some(other => canonicalJson(portableCurationAudit(other)) === canonicalJson(portableCurationAudit(record)))) fail("CURATION_HISTORY_REQUIRED", "Graph replacement must retain curation history.");
  if (deletingNodeId && (await tx.getAll("curationHistory")).some(record => [...record.sourceIds, ...record.destinationIds].includes(deletingNodeId))) fail("CURATION_ORPHAN_RISK", "Curation history refers to this canonical identity. Use an explicit merge or split.");
}
