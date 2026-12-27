import { validatePracticeReferences } from "../domain/practiceBackup.js";
import { invalidateDefinitionQuestions } from "./practiceRepository.js";
import { immutableQuestion } from "../domain/practiceContracts.js";
import { PROGRESS_DURABLE_STORES } from "./progressStoreCatalog.js";
import { invalidateProgressInTransaction } from "./progressRepository.js";
import { createId, nowIso } from "../domain/model.js";
import { ALL_TRANSACTIONAL_STORES, PERSONAL_BACKUP_STORES, deriveGlossaryIndexes } from "./storeCatalog.js";
import { validateContract, validateRecord, publicGlossary, BACKUP_LIMITS, validatePersonalPreferences } from "../domain/dictionaryContracts.js";
import { canonicalJson, equivalent, fail, sha256, inspectJson } from "../domain/dictionaryValidation.js";
import { validatePersonalBackup, validateGlossaryPack, validateDictionaryReferences, backupGraphImpact, backupHashPayload, portableGlossaryEntry } from "../domain/personalBackupValidation.js";
import { collectPages, receiptSnapshot, portableReceipts, replaceReceipts } from "./dictionaryOperations.js";
import { contextSnapshot, replaceContextState, requireContextReferences } from "../domain/contextState.js";
export { validatePersonalBackup, validateGlossaryPack } from "../domain/personalBackupValidation.js";
export const DEFAULT_BACKUP_OPTIONS = Object.freeze({ includeRawCaptureText: false, includeSourceContext: false, includeCompletedJobs: true, includeRejectedProposals: false });
const plans = new WeakMap();
const sorted = (records) => [...records].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
export async function personalSnapshot(tx) {
  const data = {};
  for (const store of PERSONAL_BACKUP_STORES) {
    data[store] = sorted(await collectPages(tx, store));
    if (store === "glossaryEntries") data[store] = data[store].map(publicGlossary);
  }
  return data;
}
function immutableConflicts(current, incoming) {
  const jobs = new Map(current.definitionJobs.map(record => [record.id, record.job]));
  for (const record of incoming.definitionJobs) if (jobs.has(record.id) && !equivalent(jobs.get(record.id), record.job))
    fail("DICT_CONFLICT_IMMUTABLE_JOB", "An exported definition job cannot change its immutable body.");
  const questionMap=new Map(current.questionBank.map(record=>[record.id,record]));
  for (const q of incoming.questionBank) {
    const old=questionMap.get(q.id);
    if(old&&!equivalent(immutableQuestion(old),immutableQuestion(q))) fail("PRACTICE_IMMUTABLE","Accepted question content cannot change under an existing identity.");
  }
  const questionJobs=new Map(current.questionJobs.map(record=>[record.id,record]));
  for(const job of incoming.questionJobs){const old=questionJobs.get(job.id);if(old){const {status:oldStatus,...oldBody}=old,{status:incomingStatus,...incomingBody}=job;if(!equivalent(oldBody,incomingBody))fail("PRACTICE_IMMUTABLE_JOB","An exported question job body cannot change.");}}
  for (const store of ["definitionVersions", "activityEvents", "practiceAnswers", "xpLedger", "achievementGrants"]) {
    const existing = new Map(current[store].map((record) => [record.id, record]));
    for (const record of incoming[store]) if (existing.has(record.id) && !equivalent(existing.get(record.id), record))
      fail("DICT_CONFLICT_IMMUTABLE_RECORD", "An imported immutable identity has different content.", "/" + store);
  }
}
function noImpact(report) {
  if (report.blocking) fail("DICT_BACKUP_INCOMPATIBLE_GRAPH", "This personal data requires canonical IDs absent from the graph. Restore a compatible graph first; no nodes or remaps were manufactured.", "", [report]);
}
export async function readPersonalFile(file, kind) {
  const maximumBytes = kind === "glossary" ? 100_000_000 : BACKUP_LIMITS.maximumBytes;
  if (!file || !Number.isFinite(file.size) || file.size < 0 || file.size > maximumBytes) fail("DICT_LIMIT_PAYLOAD_BYTES", "The selected file exceeds the supported byte limit.");
  const raw = await file.text();
  if (raw.length > maximumBytes || new TextEncoder().encode(raw).byteLength > maximumBytes) fail("DICT_LIMIT_PAYLOAD_BYTES", "The decoded file exceeds the supported byte limit.");
  return raw;
}
export class PersonalDataService {
  constructor(database, { clock = nowIso, inject = () => {} } = {}) {
    this.database = database; this.clock = clock; this.inject = inject; this.personalRecoverySnapshot = null;
  }
  async getPreferences() { return validatePersonalPreferences((await this.database.get("settings", "dictionary:preferences"))?.value ?? { language: "en" }); }
  async setPreferences(raw) {
    const value = validatePersonalPreferences(raw);
    await this.database.put("settings", { id: "dictionary:preferences", value }); return value;
  }
  async inventory() {
    return this.database.runTransaction([...PERSONAL_BACKUP_STORES, "settings"], async (tx) => {
      const counts = {};
      for (const store of PERSONAL_BACKUP_STORES) counts[store] = await tx.count(store);
      return { counts, migration: await tx.get("settings", "dictionary:migration:indexeddb-personal-dictionary-foundation") };
    }, { mode: "readonly" });
  }
  async exportPersonalBackup(rawOptions = {}) {
    const options = { ...DEFAULT_BACKUP_OPTIONS, ...inspectJson(rawOptions) };
    const snapshot = await this.database.runTransaction([...PERSONAL_BACKUP_STORES, "settings", "scaffolds", "generatedInfusions"], async (tx) => ({
      data: await personalSnapshot(tx), receipts: await receiptSnapshot(tx), context: await contextSnapshot(tx), preferences: (await tx.get("settings", "dictionary:preferences"))?.value ?? { language: "en" }
    }), { mode: "readonly" });
    const data = snapshot.data, exclusions = [];
    if (!options.includeRawCaptureText) {
      exclusions.push("raw-capture-text");
      data.captureBatches = data.captureBatches.map((batch) => ({ ...batch, rawText: null }));
      data.captureItems = data.captureItems.map((item) => ({ ...item, rawCandidate: null, normalizedCandidate: "" }));
    }
    if (!options.includeSourceContext) {
      exclusions.push("source-context");
      data.captureBatches = data.captureBatches.map((batch) => ({ ...batch, source: { ...batch.source, title: null, reference: null } }));
      data.captureItems = data.captureItems.map((item) => ({ ...item, sourceReference: null, surroundingContext: null }));
      // Preserve immutable exported job bodies. Exclude whole context-bearing jobs and their proposals.
      data.definitionJobs = data.definitionJobs.filter((record) => !record.job.items.some((item) => item.sourceContextIncluded || item.sourceContext !== null));
    }
    if (!options.includeCompletedJobs) {
      exclusions.push("completed-jobs-and-dependent-proposals");
      data.definitionJobs = data.definitionJobs.filter((record) => !["completed", "completed-with-exclusions", "abandoned"].includes(record.status));
      data.questionJobs = data.questionJobs.filter(record=>record.status!=="completed");
    }
    const questionJobs = new Set(data.questionJobs.map(record=>record.id));
    data.questionProposals=data.questionProposals.filter(record=>!record.jobId||questionJobs.has(record.jobId));
    const jobs = new Set(data.definitionJobs.map((record) => record.id));
    data.definitionProposals = data.definitionProposals.filter((record) => jobs.has(record.jobId));
    if (!options.includeRejectedProposals) {
      exclusions.push("rejected-proposals");
      data.definitionProposals = data.definitionProposals.filter((record) => record.reviewStatus !== "rejected");
      data.questionProposals=data.questionProposals.filter(record=>record.status!=="rejected");
    }
    const curated = Object.values(data).some(records => records.some(record => record.canonicalResolution));
    const hasContext = snapshot.context.scaffolds.length > 0 || snapshot.context.infusions.length > 0;
    const hasProgress = PROGRESS_DURABLE_STORES.some(store => data[store].length);
    const portableStores = hasProgress ? PERSONAL_BACKUP_STORES : PERSONAL_BACKUP_STORES.filter(store => !PROGRESS_DURABLE_STORES.includes(store));
    if (!hasProgress) for (const store of PROGRESS_DURABLE_STORES) delete data[store];
    const backup = {
      schemaVersion: hasProgress ? "context-lexicon.personal-backup/5.0" : hasContext ? "context-lexicon.personal-backup/4.0" : curated ? "context-lexicon.personal-backup/3.0" : "context-lexicon.personal-backup/2.0", exportedAt: this.clock(), appVersion: "0.1.0", storageSchemaVersion: hasProgress ? "context-lexicon.storage/6.0" : hasContext || curated ? "context-lexicon.storage/5.0" : "context-lexicon.storage/4.0",
      ...(hasContext || hasProgress ? { context: snapshot.context } : {}),
      options, exclusions, inventory: Object.fromEntries(portableStores.map((store) => [store, data[store].length])),
      data, operationReceipts: portableReceipts(snapshot.receipts, data), preferences: snapshot.preferences,
      integrity: { contentHashAlgorithm: "SHA-256", canonicalizationVersion: "context-lexicon.personal-canonical-json/1.0", contentHash: "0".repeat(64) }
    };
    this.inject("before-backup-hash");
    backup.integrity.contentHash = await sha256(canonicalJson(backupHashPayload(backup)));
    await validatePersonalBackup(backup);
    return backup;
  }
  async planPersonalBackupRestore(raw, { mode = "personal-replace" } = {}) {
    if (!["personal-replace", "personal-merge"].includes(mode)) fail("DICT_BACKUP_MODE", "Choose personal-replace or personal-merge. Full application restore is not supported.");
    const backup = await validatePersonalBackup(raw);
    const current = await this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => ({
      data: await personalSnapshot(tx), receipts: await receiptSnapshot(tx), context: await contextSnapshot(tx), nodes: await tx.getAll("nodes"), preferences: await tx.get("settings", "dictionary:preferences")
    }), { mode: "readonly" });
    // Legacy envelopes never own Progress data. Preserve existing rewards/cutoffs.
    if (backup.schemaVersion !== "context-lexicon.personal-backup/5.0") for (const store of PROGRESS_DURABLE_STORES) backup.data[store] = current.data[store];
    const impact = backupGraphImpact(backup.data, current.nodes);
    immutableConflicts(current.data, backup.data);
    let finalContext = backup.context ?? current.context;
    let finalData = backup.data;
    if (mode === "personal-merge") {
      finalData = {};
      for (const store of PERSONAL_BACKUP_STORES) {
        const merged = new Map(current.data[store].map((record) => [record.id, record]));
        for (const record of backup.data[store]) {
          if (merged.has(record.id) && !equivalent(merged.get(record.id), record)) fail("DICT_BACKUP_MERGE_CONFLICT", "A personal merge identity differs from the current record.", "/" + store);
          merged.set(record.id, record);
        }
        finalData[store] = sorted([...merged.values()]);
      }
      validateDictionaryReferences(finalData);
      if (backup.context) {
        finalContext = { ...backup.context };
        for (const key of ["scaffolds", "infusions"]) {
          const rows = new Map(current.context[key].map(r => [r.id, r]));
          for (const r of backup.context[key]) { if (rows.has(r.id) && !equivalent(rows.get(r.id), r)) fail("CONTEXT_BACKUP_CONFLICT", "A personal context merge identity has different content."); rows.set(r.id, r); }
          finalContext[key] = sorted([...rows.values()]);
        }
      }
    }
    requireContextReferences(finalContext, current.nodes, finalData.learnerProfiles);
    const receipts = mode === "personal-merge" ? new Map(current.receipts.map(record => [record.id, record])) : new Map();
    for (const record of backup.operationReceipts) {
      const old = receipts.get(record.id);
      if (old && (old.operation !== record.operation || old.requestHash !== record.requestHash))
        fail("DICT_CONFLICT_IDEMPOTENCY", "The backup receipt conflicts with a recorded operation.");
      if (!old || old.outcomeUnavailable) receipts.set(record.id, record);
    }
    const finalReceipts = sorted([...receipts.values()]);
    const plan = {
      schemaVersion: "context-lexicon.personal-restore-plan/1.0", operationId: createId("personal-restore"), mode,
      inventory: backup.inventory, existingInventory: Object.fromEntries(PERSONAL_BACKUP_STORES.map((store) => [store, current.data[store].length])),
      impact, blocking: impact.blocking, sourceContextIncluded: backup.options.includeSourceContext, exclusions: backup.exclusions,
      confirmation: mode === "personal-replace" ? "Replace personal dictionary and learning data" : "Merge personal dictionary and learning data",
      recoveryAvailable: true
    };
    plans.set(plan, { publicValue: canonicalJson(plan), current, finalData: structuredClone(finalData), finalContext, finalReceipts, backup });
    return plan;
  }
  async commitPersonalBackupRestore(plan) {
    const prepared = plans.get(plan);
    if (!prepared || canonicalJson(plan) !== prepared.publicValue) fail("DICT_BACKUP_STALE_PLAN", "Create a fresh restore preview before committing.");
    let recovery;
    const result = await this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      const current = await personalSnapshot(tx), receipts = await receiptSnapshot(tx), preferences = await tx.get("settings", "dictionary:preferences"), context = await contextSnapshot(tx);
      if (!equivalent(current, prepared.current.data) || !equivalent(receipts, prepared.current.receipts) || !equivalent(preferences, prepared.current.preferences) || !equivalent(context, prepared.current.context))
        fail("DICT_BACKUP_STALE_PLAN", "Personal data changed after the preview. Review a fresh restore plan.");
      noImpact(backupGraphImpact(prepared.finalData, await tx.getAll("nodes")));
      requireContextReferences(prepared.finalContext, await tx.getAll("nodes"), prepared.finalData.learnerProfiles);
      immutableConflicts(current, prepared.finalData);
      validateDictionaryReferences(prepared.finalData);
      recovery = { data: current, receipts, preferences, context };
      if (equivalent(current, prepared.finalData) && equivalent(receipts, prepared.finalReceipts) && equivalent(context, prepared.finalContext) && equivalent(preferences?.value ?? { language: "en" }, prepared.backup.preferences))
        return { changed: false, replayed: true };
      const nodes = new Map((await tx.getAll("nodes")).map((node) => [node.id, node]));
      for (const store of PERSONAL_BACKUP_STORES) {
        await tx.clear(store);
        for (const record of prepared.finalData[store]) await tx.add(store, store === "glossaryEntries" ? deriveGlossaryIndexes(record, nodes.get(record.nodeId).canonicalLabel) : record);
        this.inject("restore-store", store);
      }
      await replaceReceipts(tx, receipts, prepared.finalReceipts);
      await replaceContextState(tx, prepared.finalContext);
      await invalidateProgressInTransaction(tx);
      await tx.put("settings", { id: "dictionary:preferences", value: prepared.backup.preferences });
      this.inject("restore-complete");
      return { changed: true, replayed: false };
    });
    if (result.changed) this.personalRecoverySnapshot = recovery;
    return { ...result, recoveryAvailable: Boolean(this.personalRecoverySnapshot) };
  }
  async restoreLastPersonalRecovery() {
    const recovery = this.personalRecoverySnapshot;
    if (!recovery) fail("DICT_BACKUP_NO_RECOVERY", "No personal recovery snapshot is available in this session.");
    await this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      const nodes = new Map((await tx.getAll("nodes")).map((node) => [node.id, node]));
      noImpact(backupGraphImpact(recovery.data, [...nodes.values()], "backup:recovery"));
      requireContextReferences(recovery.context, [...nodes.values()], recovery.data.learnerProfiles);
      await replaceContextState(tx, recovery.context);
      await invalidateProgressInTransaction(tx);
      immutableConflicts(await personalSnapshot(tx), recovery.data);
      for (const store of PERSONAL_BACKUP_STORES) {
        await tx.clear(store);
        for (const record of recovery.data[store]) await tx.add(store, store === "glossaryEntries" ? deriveGlossaryIndexes(record, nodes.get(record.nodeId).canonicalLabel) : record);
        this.inject("personal-recovery-store", store);
      }
      await replaceReceipts(tx, await receiptSnapshot(tx), recovery.receipts);
      if (recovery.preferences) await tx.put("settings", recovery.preferences); else await tx.delete("settings", "dictionary:preferences");
    });
    this.personalRecoverySnapshot = null;
  }
  async exportGlossaryPack() {
    const data = await this.database.runTransaction(["glossaryEntries", "definitionVersions"], async (tx) => ({
      glossaryEntries: sorted(await collectPages(tx, "glossaryEntries")).map(portableGlossaryEntry),
      definitionVersions: sorted(await collectPages(tx, "definitionVersions"))
    }), { mode: "readonly" });
    // Entries without accepted definitions are staging metadata, not portable accepted knowledge.
    const entryIds = new Set(data.definitionVersions.map((definition) => definition.glossaryEntryId));
    data.glossaryEntries = data.glossaryEntries.filter((entry) => entryIds.has(entry.id));
    const curated = Object.values(data).some(records => records.some(record => record.canonicalResolution));
    return validateGlossaryPack({ schemaVersion: curated ? "context-lexicon.glossary-pack/2.0" : "context-lexicon.glossary-pack/1.0", exportedAt: this.clock(), appVersion: "0.1.0", nodeReferencePolicy: "stable-id-required", ...data });
  }
  async planGlossaryPackImport(raw, { entryDecisions = {}, definitionDecisions = {}, preferIncoming = false } = {}) {
    const pack = validateGlossaryPack(raw);
    inspectJson({ entryDecisions, definitionDecisions, preferIncoming });
    if (typeof preferIncoming !== "boolean") fail("DICT_VALIDATION_DECISION", "Preferred-version replacement must be explicit.");
    const current = await this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => ({ data: await personalSnapshot(tx), nodes: await tx.getAll("nodes") }), { mode: "readonly" });
    const entries = new Map(current.data.glossaryEntries.map((entry) => [entry.id, entry])), definitions = new Map(current.data.definitionVersions.map((entry) => [entry.id, entry]));
    const logicalEntries = new Map([...entries.values()].map(entry => [canonicalJson([entry.nodeId, entry.language]), entry]));
    const versionKeys = new Set(), highestVersions = new Map();
    for (const definition of definitions.values()) {
      versionKeys.add(canonicalJson([definition.glossaryEntryId, definition.versionNumber]));
      highestVersions.set(definition.glossaryEntryId, Math.max(highestVersions.get(definition.glossaryEntryId) ?? 0, definition.versionNumber));
    }
    const changes = { glossaryEntries: [], definitionVersions: [] }, conflicts = [], decisions = [];
    const versionRemaps = new Map(), acceptedEntryIds = new Set();
    for (const entry of pack.glossaryEntries) {
      const existing = entries.get(entry.id), logical = logicalEntries.get(canonicalJson([entry.nodeId, entry.language]));
      const action = entryDecisions[entry.id] ?? (existing ? "reuse" : "create");
      if (!["create", "reuse", "skip"].includes(action)) fail("DICT_VALIDATION_DECISION", "Glossary entries require create, reuse, or skip.");
      decisions.push({ store: "glossaryEntries", id: entry.id, action });
      if (action === "skip") continue;
      if (existing && (existing.nodeId !== entry.nodeId || existing.language !== entry.language) || logical && logical.id !== entry.id || action === "reuse" && !existing || action === "create" && existing) {
        conflicts.push({ store: "glossaryEntries", id: entry.id, code: "DICT_CONFLICT_GLOSSARY_IDENTITY" }); continue;
      }
      acceptedEntryIds.add(entry.id);
      if (!existing) changes.glossaryEntries.push({ ...entry, personalTags: [], favorite: false });
    }
    const incomingVersions = [...pack.definitionVersions].sort((a, b) => a.glossaryEntryId < b.glossaryEntryId ? -1 : a.glossaryEntryId > b.glossaryEntryId ? 1 : a.versionNumber - b.versionNumber || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const definition of incomingVersions) {
      if (!acceptedEntryIds.has(definition.glossaryEntryId)) continue;
      const old = definitions.get(definition.id);
      const action = definitionDecisions[definition.id] ?? (old ? "reuse" : "create");
      if (!["create", "reuse", "skip", "version"].includes(action)) fail("DICT_VALIDATION_DECISION", "Definitions require create, reuse, skip, or an explicit new version.");
      decisions.push({ store: "definitionVersions", id: definition.id, action });
      if (action === "skip") continue;
      if (action === "reuse") {
        if (!old || !equivalent(old, definition)) conflicts.push({ store: "definitionVersions", id: definition.id, code: "DICT_CONFLICT_IMMUTABLE_RECORD" });
        else versionRemaps.set(definition.id, definition.id);
        continue;
      }
      if (action === "create" && (old || versionKeys.has(canonicalJson([definition.glossaryEntryId, definition.versionNumber])))) {
        conflicts.push({ store: "definitionVersions", id: definition.id, code: "DICT_CONFLICT_VERSION" }); continue;
      }
      const versionNumber = action === "version" ? (highestVersions.get(definition.glossaryEntryId) ?? 0) + 1 : definition.versionNumber;
      const created = { ...definition, id: action === "version" ? createId("definition-version") : definition.id, versionNumber };
      changes.definitionVersions.push(created); versionRemaps.set(definition.id, created.id);
      versionKeys.add(canonicalJson([created.glossaryEntryId, versionNumber]));
      highestVersions.set(created.glossaryEntryId, Math.max(highestVersions.get(created.glossaryEntryId) ?? 0, versionNumber));
    }
    for (const definition of changes.definitionVersions) if (definition.supersedesId && versionRemaps.has(definition.supersedesId)) definition.supersedesId = versionRemaps.get(definition.supersedesId);
    for (const incoming of pack.glossaryEntries.filter((entry) => acceptedEntryIds.has(entry.id))) {
      const existing = entries.get(incoming.id);
      const preferred = incoming.preferredDefinitionVersionId ? versionRemaps.get(incoming.preferredDefinitionVersionId) ?? (definitions.has(incoming.preferredDefinitionVersionId) ? incoming.preferredDefinitionVersionId : null) : null;
      if (existing && preferIncoming && (incoming.preferredDefinitionVersionId === null || preferred !== null) && existing.preferredDefinitionVersionId !== preferred) changes.glossaryEntries.push({ ...existing, preferredDefinitionVersionId: preferred, updatedAt: this.clock() });
      else if (!existing) changes.glossaryEntries.find((entry) => entry.id === incoming.id).preferredDefinitionVersionId = preferred;
    }
    const finalData = { ...current.data };
    for (const store of ["glossaryEntries", "definitionVersions"]) finalData[store] = sorted([...new Map([...current.data[store], ...changes[store]].map((record) => [record.id, record])).values()]);
    if (!conflicts.length) validateDictionaryReferences(finalData);
    const impact = backupGraphImpact({ glossaryEntries: changes.glossaryEntries, definitionVersions: changes.definitionVersions }, current.nodes, "glossary:import");
    const plan = { schemaVersion: "context-lexicon.glossary-import-plan/1.0", operationId: createId("glossary-import"), blocking: conflicts.length > 0 || impact.blocking,
      conflicts: conflicts.slice(0, 250), conflictCount: conflicts.length, decisions: decisions.slice(0, 250), decisionCount: decisions.length,
      counts: { glossaryEntries: changes.glossaryEntries.length, definitionVersions: changes.definitionVersions.length }, impact, preferIncoming };
    plans.set(plan, { publicValue: canonicalJson(plan), current, changes, finalData });
    return plan;
  }
  async commitGlossaryPackImport(plan) {
    const prepared = plans.get(plan);
    if (!prepared || canonicalJson(plan) !== prepared.publicValue) fail("DICT_BACKUP_STALE_PLAN", "Create a fresh glossary preview before importing.");
    if (plan.blocking) fail("DICT_BACKUP_GLOSSARY_CONFLICT", "Resolve the glossary conflicts or choose explicit skip/version decisions before import.", "", plan.conflicts);
    return this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      const current = await personalSnapshot(tx);
      if (!equivalent(current, prepared.current.data)) fail("DICT_BACKUP_STALE_PLAN", "Personal data changed after the glossary preview.");
      const nodes = new Map((await tx.getAll("nodes")).map((node) => [node.id, node]));
      noImpact(backupGraphImpact(prepared.finalData, [...nodes.values()]));
      immutableConflicts(current, prepared.finalData);
      for (const entry of prepared.changes.glossaryEntries) {
        const old=await tx.get("glossaryEntries",entry.id);
        if(old?.preferredDefinitionVersionId!==entry.preferredDefinitionVersionId) await invalidateDefinitionQuestions(tx,old?.preferredDefinitionVersionId,this.clock());
        await tx.put("glossaryEntries", deriveGlossaryIndexes(validateRecord("glossaryEntries", entry), nodes.get(entry.nodeId).canonicalLabel));
      }
      for (const definition of prepared.changes.definitionVersions) { await tx.add("definitionVersions", validateRecord("definitionVersions", definition)); this.inject("glossary-definition"); }
      return { ...plan.counts, changed: plan.counts.glossaryEntries + plan.counts.definitionVersions > 0 };
    });
  }
}
