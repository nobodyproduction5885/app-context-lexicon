import { FOUNDATION_MIGRATION_KEY, FOUNDATION_MIGRATION_ID, STORAGE_SCHEMA_VERSION } from "./migrations/indexedDbV2.js";
import { createId, nowIso } from "../domain/model.js";
import { createDemoData } from "./seed.js";
import { GRAPH_STORES, ALL_TRANSACTIONAL_STORES, DICTIONARY_CANONICAL_STORES, DICTIONARY_STAGING_STORES, PERSONAL_BACKUP_STORES, isFoundationSetting } from "./storeCatalog.js";
import { validateContract } from "../domain/dictionaryContracts.js";
import { canonicalJson, equivalent, fail, sha256 } from "../domain/dictionaryValidation.js";
import { requireSafePersonalImpact, analyzePersonalImpactInTransaction } from "../domain/personalDataImpact.js";
import { collectPages, appendEvent, activityRecord } from "./dictionaryOperations.js";
import { requireCurationCompatibility } from "./curationRepository.js";
import { isPersonalInfusion, isPersonalScaffold } from "../domain/personalization.js";
import { PROGRESS_DERIVED_STORES, PROGRESS_STORES } from "./progressStoreCatalog.js";
import { recordAnalyticsResetForAll } from "./progressRepository.js";
const savedPlans = new WeakMap();
const scopes = Object.freeze({
  "restore-demonstration-graph": { stores: GRAPH_STORES, confirmation: "Restore demonstration graph",
    consequences: "Replace graph nodes, edges, sources, structures, imports, reviews, profiles, and infusions. Preserve personal dictionary, familiarity, activity, and personal settings. Block if a required canonical ID would disappear." },
  "clear-dictionary-content": { stores: [...DICTIONARY_CANONICAL_STORES, ...DICTIONARY_STAGING_STORES, "questionBank", "questionJobs", "questionProposals"],
    confirmation: "Clear all dictionary content", consequences: "Clear captures, definition/question jobs and proposals, accepted questions, glossary entries, and definitions. Block while Practice sessions or answers reference that content; clear Practice activity/history explicitly first. Preserve graph identities and initial self-assessment. Keep activity as historical observations and append a dictionary-clear event." },
  "clear-personal-familiarity": { stores: ["learningStates", "practiceProjections"], confirmation: "Clear personal familiarity",
    consequences: "Clear every initial self-assessment and cached familiarity projection. Preserved Practice evidence can recompute demonstrated familiarity. Preserve graph, dictionary, learner profiles, and historical events. Append a familiarity-clear event. Unknown and an absent self-assessment remain distinct." },
  "clear-personal-activity": { stores: ["activityEvents", "practiceSessions", "practiceAnswers", "practiceProjections", "xpLedger", "achievementGrants", "personalRecords", ...PROGRESS_DERIVED_STORES], confirmation: "Clear personal activity history",
    consequences: "Clear all Practice sessions, answers, cached familiarity and Progress projections, activity events, earned XP, achievements and personal records. Preserve graph, dictionary, accepted questions, learner profiles, self-assessments and Progress policy settings. Record an analytics cutoff to prevent old knowledge from regranting cleared rewards. This removes demonstrated evidence and exact session resume." },
  "reset-entire-application": { stores: ALL_TRANSACTIONAL_STORES, confirmation: "Reset all application data",
    consequences: "Clear every IndexedDB graph, dictionary, capture, definition, learner, activity, and personal-setting record, then restore the demonstration graph. This includes both graph and personal scopes. The presentation theme remains an origin-local display preference." }
});
async function snapshot(tx) {
  const value = {};
  for (const name of ALL_TRANSACTIONAL_STORES) value[name] = PERSONAL_BACKUP_STORES.includes(name) || PROGRESS_STORES.includes(name) ? await collectPages(tx, name) : (await tx.getAll(name)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return value;
}
export class ResetService {
  constructor(database, { clock = nowIso, inject = () => {}, onCommitted = () => {} } = {}) { this.database = database; this.clock = clock; this.inject = inject; this.onCommitted = onCommitted; }
  async planReset(scope) {
    const definition = scopes[scope];
    if (!definition) fail("DICT_VALIDATION_RESET_SCOPE", "Choose a complete named reset scope.");
    const demonstration = ["restore-demonstration-graph", "reset-entire-application"].includes(scope) ? createDemoData() : null;
    const current = await this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => ({
      snapshot: await snapshot(tx), impact: scope === "restore-demonstration-graph"
        ? await analyzePersonalImpactInTransaction(tx, demonstration.nodes.map((node) => node.id), { operationId: "reset:demonstration-preview" }) : null
    }), { mode: "readonly" });
    let curationBlocked = false;
    if (scope === "restore-demonstration-graph") {
      try { await this.database.runTransaction(ALL_TRANSACTIONAL_STORES, tx => requireCurationCompatibility(tx, demonstration), { mode: "readonly" }); }
      catch (error) { if (!error.code?.startsWith("CURATION_") && !error.code?.startsWith("CONTEXT_")) throw error; curationBlocked = true; }
    }
    const plan = validateContract("reset-plan", {
      schemaVersion: "context-lexicon.reset-plan/1.0", operationId: createId("reset"), scope, stores: [...definition.stores],
      counts: definition.stores.map((store) => ({ store, count: scope === "restore-demonstration-graph" && ["scaffolds", "generatedInfusions"].includes(store)
        ? current.snapshot[store].filter(r => !(store === "scaffolds" ? isPersonalScaffold(r) : isPersonalInfusion(r))).length : current.snapshot[store].length })),
      confirmation: definition.confirmation, consequences: definition.consequences,
      revision: await sha256(canonicalJson(current.snapshot)), blocking: curationBlocked || (current.impact?.blocking ?? false) || (scope === "clear-dictionary-content" && (current.snapshot.practiceSessions.length > 0 || current.snapshot.practiceAnswers.length > 0))
    });
    savedPlans.set(plan, { publicValue: canonicalJson(plan), current, demonstration });
    return { plan, impact: current.impact };
  }
  async commitReset(plan, confirmation) {
    const prepared = savedPlans.get(plan);
    if (!prepared || canonicalJson(plan) !== prepared.publicValue) fail("DICT_CONFLICT_RESET_PLAN", "Create a fresh reset preview.");
    if (confirmation !== plan.confirmation) fail("DICT_VALIDATION_RESET_CONFIRMATION", "The independent confirmation must match this reset scope.");
    await this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      const current = await snapshot(tx);
      if (!equivalent(current, prepared.current.snapshot)) fail("DICT_CONFLICT_RESET_STALE", "Data changed after the reset preview. Review the current inventory again.");
      if (plan.scope === "restore-demonstration-graph") {
        await requireSafePersonalImpact(tx, prepared.demonstration.nodes.map((node) => node.id), { operationId: plan.operationId });
        await requireCurationCompatibility(tx, prepared.demonstration);
      }
      if(plan.blocking) fail("PRACTICE_RESET_DEPENDENCY","Clear Practice activity/history explicitly before removing its source dictionary content.");
      const names = plan.stores;
      for (const name of names) {
        if (name === "settings" && plan.scope === "restore-demonstration-graph") {
          for (const record of current.settings) if (!isFoundationSetting(record)) await tx.delete("settings", record.id);
        } else if (plan.scope === "restore-demonstration-graph" && ["scaffolds", "generatedInfusions"].includes(name)) {
          for (const record of current[name]) if (!(name === "scaffolds" ? isPersonalScaffold(record) : isPersonalInfusion(record))) await tx.delete(name, record.id);
        } else await tx.clear(name);
        this.inject("reset-store", name);
      }
      if (prepared.demonstration) for (const [name, records] of Object.entries(prepared.demonstration)) for (const record of records) await tx.put(name, record);
      if (plan.scope === "clear-personal-activity") await recordAnalyticsResetForAll(tx, this.clock(), plan.operationId);
      if (["clear-dictionary-content", "clear-personal-familiarity"].includes(plan.scope)) await appendEvent(tx, activityRecord({
        eventType: plan.scope === "clear-dictionary-content" ? "dictionary_cleared" : "familiarity_cleared", entityType: "reset",
        entityId: plan.operationId, operationId: plan.operationId, timestamp: this.clock(), decision: "clear",
        count: names.reduce((sum, name) => sum + current[name].length, 0)
      }));
      if (plan.scope === "reset-entire-application") await tx.put("settings", {
        id: FOUNDATION_MIGRATION_KEY, migrationId: FOUNDATION_MIGRATION_ID, fromVersion: 2, toVersion: 2,
        storageSchemaVersion: STORAGE_SCHEMA_VERSION, status: "complete", attempts: 1, schemaCommittedAt: this.clock(), completedAt: this.clock(), errorCode: null
      });
      this.inject("reset-complete");
    });
    savedPlans.delete(plan);
    this.onCommitted(plan.scope);
    return { scope: plan.scope, cleared: plan.counts };
  }
}
