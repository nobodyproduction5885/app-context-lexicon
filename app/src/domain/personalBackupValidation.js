import { PRACTICE_STORES } from "../data/practiceStoreCatalog.js";
import { validatePracticeReferences } from "./practiceBackup.js";
import { validateProgressReferences } from "./progressBackup.js";
import { PROGRESS_DURABLE_STORES } from "../data/progressStoreCatalog.js";
import { OPERATION_RESULT_STORES } from "../data/dictionaryOperations.js";
import { PERSONAL_BACKUP_STORES } from "../data/storeCatalog.js";
import { validateContract, publicGlossary } from "./dictionaryContracts.js";
import { canonicalJson, equivalent, fail, sha256 } from "./dictionaryValidation.js";
import { impactAccumulator } from "./personalDataImpact.js";
import { validateContextState } from "./contextState.js";

const sameId = (records, key) => new Map(records.map((record) => [key(record), record]));
function requireRef(map, id, message) { if (!map.has(id)) fail("DICT_BACKUP_REFERENCE", message); return map.get(id); }
function uniqueKey(records, key) {
  if (new Set(records.map(key)).size !== records.length) fail("DICT_BACKUP_DUPLICATE_KEY", "A logical identity occurs more than once.");
}
export function validateDictionaryReferences(data, { glossaryOnly = false } = {}) {
  const entries = sameId(data.glossaryEntries, (record) => record.id), versions = sameId(data.definitionVersions, (record) => record.id);
  uniqueKey(data.glossaryEntries, (record) => canonicalJson([record.nodeId, record.language]));
  uniqueKey(data.definitionVersions, (record) => canonicalJson([record.glossaryEntryId, record.versionNumber]));
  for (const entry of entries.values()) if (entry.preferredDefinitionVersionId) {
    const definition = requireRef(versions, entry.preferredDefinitionVersionId, "A preferred definition is missing.");
    if (definition.glossaryEntryId !== entry.id) fail("DICT_BACKUP_REFERENCE", "A preferred definition belongs to another entry.");
  }
  for (const definition of versions.values()) {
    const entry = requireRef(entries, definition.glossaryEntryId, "A definition's glossary entry is missing.");
    if (entry.nodeId !== definition.nodeId || entry.language !== definition.language) fail("DICT_BACKUP_REFERENCE", "A definition has inconsistent canonical identity.");
    if (definition.supersedesId) {
      const old = requireRef(versions, definition.supersedesId, "A superseded definition is missing.");
      if (old.glossaryEntryId !== entry.id || old.versionNumber >= definition.versionNumber) fail("DICT_BACKUP_REFERENCE", "A supersession must reference an earlier version of the same entry.");
    }
  }
  if (glossaryOnly) return;
  validatePracticeReferences(data);
  validateProgressReferences(data);
  const batches = sameId(data.captureBatches, (record) => record.id), captures = sameId(data.captureItems, (record) => record.id),
    jobs = sameId(data.definitionJobs, (record) => record.id), learners = sameId(data.learnerProfiles, (record) => record.id);
  uniqueKey(data.captureBatches, (record) => record.externalId);
  uniqueKey(data.captureItems, (record) => canonicalJson([record.batchId, record.externalId]));
  uniqueKey(data.definitionJobs, (record) => record.operationId);
  uniqueKey(data.definitionProposals, (record) => canonicalJson([record.jobId, record.itemId]));
  uniqueKey(data.learningStates, (record) => canonicalJson([record.learnerProfileId, record.nodeId]));
  uniqueKey(data.activityEvents, (record) => record.idempotencyKey);
  if (data.learnerProfiles.filter((record) => record.isDefault).length > 1) fail("DICT_BACKUP_REFERENCE", "Only one default learner profile is supported.");
  const batchCounts = new Map();
  for (const capture of captures.values()) {
    requireRef(batches, capture.batchId, "A capture batch is missing."); batchCounts.set(capture.batchId, (batchCounts.get(capture.batchId) ?? 0) + 1);
    if (Boolean(capture.nodeId) !== Boolean(capture.glossaryEntryId)) fail("DICT_BACKUP_REFERENCE", "A capture's canonical and glossary references must resolve together.");
    if (capture.glossaryEntryId) {
      const entry = requireRef(entries, capture.glossaryEntryId, "A capture glossary entry is missing.");
      if (entry.nodeId !== capture.nodeId || entry.language !== capture.language) fail("DICT_BACKUP_REFERENCE", "A capture has inconsistent glossary identity.");
    }
  }
  for (const batch of batches.values()) if (batch.itemCount !== (batchCounts.get(batch.id) ?? 0)) fail("DICT_BACKUP_INVENTORY", "A capture batch's declared item count is inconsistent.");
  for (const record of jobs.values()) {
    if (record.id !== record.job.jobId) fail("DICT_BACKUP_REFERENCE", "A job has inconsistent identity.");
    validateContract("definition-job", record.job);
    for (const item of record.job.items) {
      const capture = requireRef(captures, item.captureItemId, "A job capture is missing.");
      const entry = requireRef(entries, item.glossaryEntryId, "A job glossary entry is missing.");
      if (capture.nodeId !== item.nodeId || capture.glossaryEntryId !== entry.id || entry.nodeId !== item.nodeId || entry.language !== item.language)
        fail("DICT_BACKUP_REFERENCE", "A job item has inconsistent identity.");
    }
  }
  for (const proposal of data.definitionProposals) {
    const job = requireRef(jobs, proposal.jobId, "A proposal job is missing.");
    const item = job.job.items.find((item) => item.itemId === proposal.itemId);
    if (!item || ["nodeId", "glossaryEntryId", "captureItemId", "canonicalLabel", "language"].some((field) => item[field] !== proposal[field]))
      fail("DICT_BACKUP_REFERENCE", "A proposal has inconsistent job identity.");
    if (proposal.reviewStatus === "accepted") {
      const definition = requireRef(versions, proposal.acceptedVersionId, "An accepted proposal's immutable version is missing.");
      if (definition.glossaryEntryId !== proposal.glossaryEntryId || !proposal.acceptanceOperationId) fail("DICT_BACKUP_REFERENCE", "An accepted proposal has inconsistent provenance.");
    } else if (proposal.acceptedVersionId || proposal.acceptanceOperationId) fail("DICT_BACKUP_REFERENCE", "An unaccepted proposal cannot claim an accepted version.");
  }
  for (const state of data.learningStates) requireRef(learners, state.learnerProfileId, "A learning-state profile is missing.");
  for (const event of data.activityEvents) if (event.learnerProfileId) requireRef(learners, event.learnerProfileId, "An activity profile is missing.");
}
export function backupHashPayload(backup) {
  const { integrity, ...payload } = backup; return payload;
}
export async function validatePersonalBackup(raw) {
  const backup = validateContract("personal-backup", raw);
  for (const store of Object.keys(backup.data)) if (backup.inventory[store] !== backup.data[store].length) fail("DICT_BACKUP_INVENTORY", "The declared backup inventory does not match its records.");
  validateDictionaryReferences(backup.data);
  if (backup.context) validateContextState(backup.context);
  const resultIds = Object.fromEntries(PERSONAL_BACKUP_STORES.map(store => [store, new Set((backup.data[store]??[]).map(record => record.id))]));
  for (const receipt of backup.operationReceipts) {
    if (receipt.outcomeUnavailable && receipt.resultIds.length || receipt.resultIds.some(id => !resultIds[OPERATION_RESULT_STORES[receipt.operation]]?.has(id)))
      fail("DICT_BACKUP_REFERENCE", "A receipt result must exist, or be explicitly unavailable with no internal references.");
  }
  const exclusions = [];
  if (!backup.options.includeRawCaptureText) {
    exclusions.push("raw-capture-text");
    if (backup.data.captureBatches.some((batch) => batch.rawText !== null) || backup.data.captureItems.some((item) => item.rawCandidate !== null || item.normalizedCandidate !== ""))
      fail("DICT_BACKUP_PRIVACY", "Raw capture text is present despite its declared exclusion.");
  }
  if (!backup.options.includeSourceContext) {
    exclusions.push("source-context");
    if (backup.data.captureItems.some((item) => item.surroundingContext !== null || item.sourceReference !== null)
      || backup.data.captureBatches.some((batch) => batch.source.title !== null || batch.source.reference !== null)
      || backup.data.definitionJobs.some((record) => record.job.items.some((item) => item.sourceContext !== null || item.sourceContextIncluded)))
      fail("DICT_BACKUP_PRIVACY", "Source context is present despite its declared exclusion.");
  }
  if (!backup.options.includeCompletedJobs) {
    exclusions.push("completed-jobs-and-dependent-proposals");
    if (backup.data.definitionJobs.some((record) => ["completed", "completed-with-exclusions", "abandoned"].includes(record.status))
      || backup.data.questionJobs.some((record) => record.status === "completed"))
      fail("DICT_BACKUP_PRIVACY", "Completed jobs are present despite their declared exclusion.");
  }
  if (!backup.options.includeRejectedProposals) {
    exclusions.push("rejected-proposals");
    if (backup.data.definitionProposals.some((record) => record.reviewStatus === "rejected")
      || backup.data.questionProposals.some((record) => record.status === "rejected"))
      fail("DICT_BACKUP_PRIVACY", "Rejected proposals are present despite their declared exclusion.");
  }
  if (!equivalent([...exclusions].sort(), [...backup.exclusions].sort())) fail("DICT_BACKUP_PRIVACY", "The backup exclusions do not match its declared options.");
  if (await sha256(canonicalJson(backupHashPayload(backup))) !== backup.integrity.contentHash) fail("DICT_BACKUP_HASH", "The backup content hash does not match.");
  if(backup.schemaVersion === "context-lexicon.personal-backup/1.0") for(const store of PRACTICE_STORES) { backup.data[store]=[];backup.inventory[store]=0; }
  if(backup.schemaVersion !== "context-lexicon.personal-backup/5.0") for(const store of PROGRESS_DURABLE_STORES) { backup.data[store]=[];backup.inventory[store]=0; }
  return backup;
}
export function validateGlossaryPack(raw) {
  const pack = validateContract("glossary-pack", raw);
  validateDictionaryReferences(pack, { glossaryOnly: true });
  return pack;
}
export function backupGraphImpact(data, nodes, operationId = "backup:restore") {
  const accumulator = impactAccumulator(nodes.map((node) => node.id), { operationId });
  for (const store of [...PERSONAL_BACKUP_STORES].sort()) for (const record of [...(data[store] ?? [])].sort((a, b) => a.id < b.id ? -1 : 1)) accumulator.add(store, record);
  return accumulator.finish();
}
export function portableGlossaryEntry(record) {
  const { personalTags, favorite, ...portable } = publicGlossary(record);
  return portable;
}
