import { ALL_TRANSACTIONAL_STORES, PERSONAL_BACKUP_STORES } from "../data/storeCatalog.js";
import { validateRecord, publicGlossary } from "./dictionaryContracts.js";
import { inspectJson } from "./dictionaryValidation.js";
import { validateCuration, originalCanonicalRecord } from "./curationContracts.js";
import { validatePersonalizedManifest } from "./personalization.js";
import { PROGRESS_DERIVED_STORES, PROGRESS_STORES } from "../data/progressStoreCatalog.js";
import { validateProgressStore } from "./progressPersistenceContracts.js";

const pointer = key => String(key).replaceAll("~", "~0").replaceAll("/", "~1");
const matches = (path, patterns) => patterns.some(pattern => pattern.test(path));
const DIRECT = new Set(["glossaryEntries", "definitionVersions", "definitionProposals", "captureItems", "learningStates", "practiceProjections", "practiceAnswers", "questionBank", "questionProposals", "activityEvents", "canonicalAliases", "xpLedger"]);
export const HISTORICAL_STORES = new Set(["definitionVersions", "definitionJobs", "definitionProposals", "questionBank", "questionJobs", "questionProposals", "practiceAnswers", "practiceSessions", "activityEvents", "generatedInfusions", "sources", "reviewItems", "xpLedger"]);
const PATHS = {
  edges: [/^\/(sourceNodeId|targetNodeId)$/],
  collections: [/^\/memberNodeIds\/\d+$/],
  scaffolds: [/^\/(pinnedIncludes|pinnedExcludes)\/\d+$/, /^\/savedSnapshot\/memberNodeIds\/\d+$/],
  definitionVersions: [/^\/(prerequisiteNodeIds|relatedNodeIds)\/\d+$/, /^\/unresolvedSuggestions\/\d+\/existingNodeId$/],
  definitionJobs: [/^\/job\/items\/\d+\/nodeId$/],
  definitionProposals: [/^\/payload\/(prerequisiteSuggestions|relatedSuggestions)\/\d+\/existingNodeId$/],
  questionBank: [/^\/options\/\d+\/nodeId$/],
  questionJobs: [/^\/items\/\d+\/nodeId$/],
  questionProposals: [/^\/question\/nodeId$/, /^\/question\/options\/\d+\/nodeId$/],
  practiceSessions: [/^\/questionRefs\/\d+\/nodeId$/, /^\/selection\/nodeIds\/\d+$/],
  generatedInfusions: [/^\/selected\/\d+\/nodeId$/, /^\/manifest\/selectedTerms\/\d+\/nodeId$/, /^\/manifest\/request\/seedNodeIds\/\d+$/, /^\/manifest\/personalization\/selectedCanonicalIds\/\d+$/, /^\/manifest\/personalization\/entries\/\d+\/nodeId$/, /^\/manifest\/personalization\/entries\/\d+\/prerequisiteNodeIds\/\d+$/],
  reviewItems: [/^\/(existingNodeIds|nodeIds)\/\d+$/, /^\/(sourceNodeId|targetNodeId|nodeId)$/, /^\/suggestion\/existingNodeId$/],
  sources: [/^\/(metadata\/)?assertions\/\d+\/(nodeId|sourceNodeId|targetNodeId)$/],
  canonicalRedirects: [/^\/destinationIds\/\d+$/]
};
// These are inert payloads or typed noncanonical identities, never routing keys.
// Arbitrary metadata and unknown settings deliberately have no exemption.
const INERT = new Set(["canonicalLabel", "normalizedLabel", "description", "label", "prompt", "instructions", "definition", "shortDefinition", "standardDefinition", "technicalDefinition", "whyItMatters", "examples", "nonExamples", "commonMisconceptions", "commonConfusions", "ambiguityNotes", "explanation", "rawContent", "rawText", "rawCandidate", "normalizedCandidate", "surroundingContext", "sourceContext", "renderedOutput", "output", "message", "title", "reference", "sourceReference", "provenance", "tags", "personalTags", "canonicalTags", "personalTagSuggestions", "canonicalTagSuggestions", "features", "diagnostics", "sourceMetadata", "sourceIds", "tagSortKeys", "sortLabel"]);
const OTHER_IDS = new Set(["id", "jobId", "itemId", "captureItemId", "batchId", "externalId", "operationId", "glossaryEntryId", "preferredDefinitionVersionId", "sourceDefinitionVersionId", "learnerProfileId", "questionId", "questionIds", "sessionId", "acceptedQuestionId", "acceptedVersionId", "acceptanceOperationId", "supersedesId", "repairOfJobId", "repairItemIds", "seed", "optionIds", "optionOrder", "correctOptionIds", "selectedOptionIds", "completedAnswerIds", "sourceId", "importBatchId", "definitionVersionId", "correlationId", "idempotencyKey"]);
export function canonicalReferences(store, record, knownNodeIds) {
  const references = [], blockers = [];
  const block = (code, path, message) => blockers.push({ code, store, recordId: String(record.id ?? ""), path, message });
  if (!ALL_TRANSACTIONAL_STORES.includes(store)) { block("CURATION_UNKNOWN_STORE", "", "An unclassified store blocks curation."); return { references, blockers }; }
  try {
    inspectJson(record, { maxBytes: 25000000, maxEntries: 250000, maxDepth: 32 });
    if (!PERSONAL_BACKUP_STORES.includes(store) && !PROGRESS_STORES.includes(store) && !["canonicalRedirects", "canonicalAliases", "curationHistory"].includes(store) && record.schemaVersion && !(store === "settings" && record.schemaVersion === "context-lexicon.idempotency-envelope/1.0")) throw new Error("Unsupported graph record version");
    if (PROGRESS_STORES.includes(store)) validateProgressStore(store, record);
    if (store === "generatedInfusions" && !["context-lexicon.infusion/1.0", "context-lexicon.infusion/2.0"].includes(record.manifest?.schemaVersion)) throw new Error("Unsupported infusion manifest version");
    if (store === "generatedInfusions" && record.manifest?.schemaVersion === "context-lexicon.infusion/2.0") {
      validatePersonalizedManifest(record.manifest);
      validatePersonalizedManifest(originalCanonicalRecord(record).manifest, { reproducible: true });
    }
    if (PERSONAL_BACKUP_STORES.includes(store)) validateRecord(store, store === "glossaryEntries" ? publicGlossary(record) : record);
    if (record.canonicalResolution) originalCanonicalRecord(record);
    if (store === "canonicalRedirects") validateCuration("canonical-redirect", record);
    if (store === "canonicalAliases") validateCuration("canonical-alias", record);
    if (store === "curationHistory") validateCuration("canonical-curation-audit", record);
  } catch (error) { block("CURATION_UNSUPPORTED_RECORD", error.path ?? "", "A malformed or unsupported record blocks curation."); return { references, blockers }; }
  if (PROGRESS_DERIVED_STORES.includes(store) || store === "progressMeta") return { references, blockers };
  if (store === "curationHistory") return { references, blockers }; // immutable, versioned audit attribution
  function visit(value, path, key, parent, opaque = false) {
    if (path === "/canonicalResolution" || store === "canonicalRedirects" && path === "/originalNode") return;
    const classified = DIRECT.has(store) && path === "/nodeId" || matches(path, PATHS[store] ?? [])
      || store === "scaffolds" && /^\/rule\//.test(path) && key === "nodeId" && parent.op === "relatedTo"
      || store === "practiceSessions" && path === "/selection/value" && ["node", "domain", "neighborhood"].includes(record.selection.kind)
      || store === "activityEvents" && path === "/entityId" && record.entityType === "graph" && knownNodeIds.has(value);
    if (classified) {
      if (value !== null && value !== undefined) {
        if (typeof value !== "string" || !value) block("CURATION_INVALID_REFERENCE", path, "A canonical reference has an invalid identity.");
        else references.push({ store, recordId: record.id, path, sourceId: value });
      }
      return;
    }
    // A node-keyed map requires an explicitly implemented contract too.
    if (!opaque && knownNodeIds.has(key)) block("CURATION_UNCLASSIFIED_REFERENCE", path, "An unclassified canonical map key blocks curation.");
    const nextOpaque = opaque || !path.includes("/metadata/") && (INERT.has(key) || OTHER_IDS.has(key));
    if (!nextOpaque && value && typeof value === "object" && /(?:node|canonical)(?:Id|Ids|Reference)$/i.test(key) && !matches(`${path}/0`, PATHS[store] ?? [])) block("CURATION_UNCLASSIFIED_REFERENCE", path, "An unclassified canonical reference container blocks curation.");
    if (typeof value === "string") {
      if (!nextOpaque && (knownNodeIds.has(value) || /(?:node|canonical)(?:Id|Ids|Reference)$/i.test(key)))
        block("CURATION_UNCLASSIFIED_REFERENCE", path, "An unclassified canonical reference blocks curation.");
      return;
    }
    if (value && typeof value === "object") for (const [child, item] of Object.entries(value)) visit(item, `${path}/${pointer(child)}`, child, value, nextOpaque);
  }
  for (const [key, value] of Object.entries(record)) visit(value, `/${pointer(key)}`, key, record);
  return { references, blockers };
}
export const referenceKey = ref => JSON.stringify([ref.store, ref.recordId, ref.path, ref.sourceId]);
