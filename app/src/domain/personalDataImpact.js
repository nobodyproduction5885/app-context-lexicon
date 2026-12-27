import { PERSONAL_BACKUP_STORES } from "../data/storeCatalog.js";
import { validateContract } from "./dictionaryContracts.js";
import { fail, inspectJson } from "./dictionaryValidation.js";
export function personalNodeReferences(store, record) {
  const ids = [];
  if (record.nodeId) ids.push(record.nodeId);
  if (store === "definitionVersions") ids.push(...record.prerequisiteNodeIds, ...record.relatedNodeIds);
  if (store === "definitionJobs") ids.push(...record.job.items.map((item) => item.nodeId));
  if (store === "questionBank") ids.push(...record.options.map(o=>o.nodeId).filter(Boolean));
  if (store === "questionJobs") ids.push(...record.items.map(item=>item.nodeId));
  if (store === "questionProposals") ids.push(...record.question.options.map(o=>o.nodeId).filter(Boolean));
  if (store === "practiceSessions") ids.push(...record.questionRefs.map(ref=>ref.nodeId), ...(record.selection?.nodeIds ?? []));
  return [...new Set(ids)];
}
export function impactAccumulator(survivingNodeIds, { operationId = "graph:impact", proposedRemaps = {} } = {}) {
  const remaps = inspectJson(proposedRemaps), surviving = new Set(survivingNodeIds);
  if (Object.values(remaps).some((target) => typeof target !== "string" || !surviving.has(target))
    || new Set(Object.values(remaps)).size !== Object.keys(remaps).length)
    fail("DICT_IMPACT_INVALID_REMAP", "Proposed remaps must identify distinct surviving canonical IDs.");
  const report = { schemaVersion: "context-lexicon.personal-impact-report/1.0", operationId,
    summary: { preservedExactId: 0, explicitlyRemapped: 0, orphanRisk: 0, unaffected: 0 },
    affected: [], truncated: false, blocking: false, allowedNextActions: ["cancel", "export-personal-backup"] };
  return {
    add(store, record) {
      const references = personalNodeReferences(store, record);
      if (!references.length) report.summary.unaffected++;
      for (const nodeId of references) {
        if (surviving.has(nodeId)) { report.summary.preservedExactId++; continue; }
        const target = remaps[nodeId] ?? null;
        report.blocking = true;
        if (target) report.summary.explicitlyRemapped++; else report.summary.orphanRisk++;
        if (report.affected.length < 250) report.affected.push({ store, entityId: record.id, nodeId,
          classification: target ? "remap-required" : "orphan-risk", proposedNodeId: target });
        else report.truncated = true;
      }
    },
    finish() {
      report.affected.sort((a, b) => a.store.localeCompare(b.store, "en") || a.entityId.localeCompare(b.entityId, "en") || a.nodeId.localeCompare(b.nodeId, "en"));
      if (report.summary.explicitlyRemapped) report.allowedNextActions.push("await-remapping");
      return validateContract("personal-impact-report", report);
    }
  };
}
export async function analyzePersonalImpactInTransaction(tx, survivingNodeIds, options = {}) {
  const accumulator = impactAccumulator(survivingNodeIds, options);
  for (const store of [...PERSONAL_BACKUP_STORES].sort()) {
    let cursor = null;
    do {
      const page = await tx.page(store, { cursor, limit: 250 });
      for (const record of page.records) accumulator.add(store, record);
      cursor = page.nextCursor;
    } while (cursor);
  }
  return accumulator.finish();
}
export async function requireSafePersonalImpact(tx, survivingNodeIds, options = {}) {
  const report = await analyzePersonalImpactInTransaction(tx, survivingNodeIds, options);
  if (report.blocking) fail("DICT_IMPACT_ORPHAN_RISK", "This operation would remove canonical IDs used by personal dictionary data. Export a personal backup or cancel. Established-reference remapping is unavailable.", "", [report]);
  return report;
}
