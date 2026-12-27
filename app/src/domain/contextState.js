import { checkSchema, fail, inspectJson, equivalent } from "./dictionaryValidation.js";
import { validateScaffoldRule } from "./canonicalValidation.js";
import { canonicalReferences } from "./curationReferences.js";
import { isPersonalInfusion, isPersonalScaffold, validatePersonalizedManifest } from "./personalization.js";
import { PRACTICE_SCORING_VERSION } from "./practiceScoring.js";
import { CONTEXT_STATE_SCHEMA } from "./contextContracts.js";
import { LEARNER_SCAFFOLD_CONTEXT_SCHEMA, LEARNER_SCAFFOLD_SNAPSHOT_SCHEMA } from "./contextContracts.js";
import { originalCanonicalRecord } from "./curationContracts.js";
export function validateLearnerScaffold(record) {
  validateScaffoldRule(record.rule);
  if (!isPersonalScaffold(record)) return record;
  const c = record.learnerContext;
  checkSchema(c, LEARNER_SCAFFOLD_CONTEXT_SCHEMA);
  if (record.canonicalResolution) originalCanonicalRecord(record);
  if (!c || c.schemaVersion !== "context-lexicon.learner-scaffold/1.0" || typeof c.learnerProfileId !== "string" || !c.learnerProfileId
    || c.scoringVersion !== PRACTICE_SCORING_VERSION || Object.keys(c).some(key => !["schemaVersion", "learnerProfileId", "scoringVersion"].includes(key))) fail("CONTEXT_SCAFFOLD_PROFILE", "A learner-aware scaffold requires an explicit learner and scoring version.");
  if (record.savedSnapshot) {
    const s = record.savedSnapshot;
    checkSchema(s, LEARNER_SCAFFOLD_SNAPSHOT_SCHEMA);
    if (s.schemaVersion !== "context-lexicon.learner-scaffold-snapshot/1.0" || s.learnerDependent !== true
      || s.learnerProfileId !== c.learnerProfileId || s.scoringVersion !== c.scoringVersion
      || !Number.isFinite(Date.parse(s.evaluatedAt)) || typeof s.inputsRevision !== "string"
      || !Array.isArray(s.memberNodeIds) || s.memberNodeIds.length > 25000 || new Set(s.memberNodeIds).size !== s.memberNodeIds.length
      || s.memberNodeIds.some(id => typeof id !== "string" || !id)) fail("CONTEXT_SCAFFOLD_SNAPSHOT", "The learner-dependent snapshot is malformed.");
  }
  return record;
}
export function validateContextState(raw) {
  const context = inspectJson(raw, { maxBytes: 25000000, maxEntries: 250000, maxDepth: 32 });
  checkSchema(context, CONTEXT_STATE_SCHEMA);
  for (const records of [context.scaffolds, context.infusions]) if (new Set(records.map(r => r.id)).size !== records.length || records.some(r => typeof r.id !== "string" || !r.id)) fail("CONTEXT_STATE_IDENTITY", "Personal context records require unique identities.");
  for (const scaffold of context.scaffolds) { if (!isPersonalScaffold(scaffold)) fail("CONTEXT_STATE_SCOPE", "A personal context backup cannot replace ordinary graph scaffolds."); validateLearnerScaffold(scaffold); }
  for (const infusion of context.infusions) {
    if (!isPersonalInfusion(infusion)) fail("CONTEXT_STATE_SCOPE", "A personal context backup cannot replace ordinary graph infusions.");
    validatePersonalizedManifest(infusion.manifest);
    const original = originalCanonicalRecord(infusion);
    validatePersonalizedManifest(original.manifest, { reproducible: true });
    if (infusion.output !== original.manifest.renderedOutput || !equivalent(infusion.selected.map(n => n.nodeId), infusion.manifest.personalization.selectedCanonicalIds)) fail("CONTEXT_STATE_OUTPUT", "Saved output and exact selected routing identities disagree with their manifest.");
  }
  return context;
}
export function requireContextReferences(context, nodes, learners = null) {
  const ids = new Set(nodes.map(n => n.id));
  for (const [store, records] of [["scaffolds", context.scaffolds], ["generatedInfusions", context.infusions]]) for (const record of records) {
    const result = canonicalReferences(store, record, ids);
    if (result.blockers.length || result.references.some(ref => !ids.has(ref.sourceId))) fail("CONTEXT_BACKUP_REFERENCE", "Personal context requires compatible canonical IDs; no remap or missing node was manufactured.");
    const learner = record.learnerContext?.learnerProfileId ?? record.manifest?.personalization?.learnerProfileId;
    if (learners && learner && !learners.some(p => p.id === learner)) fail("CONTEXT_BACKUP_LEARNER", "The context's learner profile is missing from the backup.");
  }
}
export async function contextSnapshot(tx) {
  return { schemaVersion: "context-lexicon.personal-context/1.0",
    scaffolds: (await tx.getAll("scaffolds")).filter(isPersonalScaffold).sort((a,b) => a.id.localeCompare(b.id)),
    infusions: (await tx.getAll("generatedInfusions")).filter(isPersonalInfusion).sort((a,b) => a.id.localeCompare(b.id)) };
}
export async function replaceContextState(tx, incoming) {
  const current = await contextSnapshot(tx);
  for (const [store, records, old] of [["scaffolds", incoming.scaffolds, current.scaffolds], ["generatedInfusions", incoming.infusions, current.infusions]]) {
    for (const r of old) await tx.delete(store, r.id);
    for (const r of records) {
      const collision = await tx.get(store, r.id);
      if (collision && !equivalent(collision, r)) fail("CONTEXT_BACKUP_SCOPE", "An ordinary graph identity cannot be overwritten by a personal restore.");
      await tx.put(store, r);
    }
  }
}
