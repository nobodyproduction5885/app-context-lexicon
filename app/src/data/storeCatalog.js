import { PRACTICE_STORES } from "./practiceStoreCatalog.js";
import { PROGRESS_STORES, PROGRESS_DURABLE_STORES } from "./progressStoreCatalog.js";
import { CURATION_STORES } from "../domain/curationContracts.js";
import { normalizeLabel } from "../domain/normalize.js";
// Graph portability, dictionary knowledge, staging, and personal evidence have distinct scopes.
export const CORE_GRAPH_STORES = Object.freeze(["nodes", "edges", "scaffolds", "collections", "profiles", "generatedInfusions", ...CURATION_STORES]);
export const GRAPH_OPERATIONAL_STORES = Object.freeze(["sources", "importBatches", "reviewItems", "settings"]);
export const PORTABLE_GRAPH_STORES = Object.freeze([...CORE_GRAPH_STORES, "sources"]);
export const GRAPH_STORES = Object.freeze([...CORE_GRAPH_STORES, ...GRAPH_OPERATIONAL_STORES]);
export const DICTIONARY_CANONICAL_STORES = Object.freeze(["glossaryEntries", "definitionVersions"]);
export const DICTIONARY_STAGING_STORES = Object.freeze(["captureBatches", "captureItems", "definitionJobs", "definitionProposals"]);
export const PERSONAL_OPERATIONAL_STORES = Object.freeze(["learnerProfiles", "learningStates", "activityEvents"]);
export const GLOSSARY_PACK_STORES = DICTIONARY_CANONICAL_STORES;
export const LEGACY_PERSONAL_BACKUP_STORES = Object.freeze([...DICTIONARY_STAGING_STORES, ...DICTIONARY_CANONICAL_STORES, ...PERSONAL_OPERATIONAL_STORES]);
export const PRE_PROGRESS_BACKUP_STORES = Object.freeze([...LEGACY_PERSONAL_BACKUP_STORES, ...PRACTICE_STORES]);
export const PERSONAL_BACKUP_STORES = Object.freeze([...PRE_PROGRESS_BACKUP_STORES, ...PROGRESS_DURABLE_STORES]);
export const ALL_TRANSACTIONAL_STORES = Object.freeze([...GRAPH_STORES, ...PRE_PROGRESS_BACKUP_STORES, ...PROGRESS_STORES]);
export const FOUNDATION_SETTING_PREFIX = "dictionary:";
export const isFoundationSetting = (record) => record.id.startsWith(FOUNDATION_SETTING_PREFIX);

const index = (name, keyPath = name, unique = false, multiEntry = false) => ({ name, keyPath, unique, multiEntry });
const indexes = (...names) => names.map((name) => index(name));
export const FOUNDATION_INDEXES = Object.freeze({
  captureBatches: [...indexes("status", "createdAt"), index("sourceKind", "source.kind"), index("externalId", "externalId", true)],
  captureItems: [...indexes("batchId", "normalizedCandidate", "nodeId", "identityStatus", "processingStatus", "createdAt"),
    index("batchExternal", ["batchId", "externalId"], true), index("chronological", ["createdAt", "id"]),
    index("batchPage", ["batchId", "createdAt", "id"]), index("statusPage", ["processingStatus", "createdAt", "id"]),
    index("candidatePage", ["normalizedCandidate", "createdAt", "id"]), index("nodePage", ["nodeId", "createdAt", "id"])],
  glossaryEntries: [...indexes("nodeId", "status", "favoriteRank", "updatedAt", "preferredDefinitionVersionId"),
    index("nodeLanguageKey", ["nodeId", "language"], true), index("labelPage", ["sortLabel", "id"]),
    index("languagePage", ["language", "sortLabel", "id"]), index("statusPage", ["status", "sortLabel", "id"]),
    index("favoritePage", ["favoriteRank", "sortLabel", "id"]), index("tagPage", "tagSortKeys", false, true)],
  definitionJobs: [...indexes("status", "createdAt", "schemaVersion"), index("operationId", "operationId", true)],
  definitionProposals: [...indexes("jobId", "itemId", "nodeId", "glossaryEntryId", "validationStatus", "reviewStatus"),
    index("jobItem", ["jobId", "itemId"], true), index("chronological", ["importedAt", "id"]),
    index("jobPage", ["jobId", "importedAt", "id"]), index("statusPage", ["reviewStatus", "importedAt", "id"]),
    index("ambiguityPage", ["nodeId", "reviewStatus", "payload.ambiguityNotes.length", "id"])],
  definitionVersions: [...indexes("glossaryEntryId", "nodeId", "createdAt"),
    index("entryVersion", ["glossaryEntryId", "versionNumber"], true),
    index("historyPage", ["glossaryEntryId", "versionNumber", "id"])],
  learnerProfiles: [...indexes("status", "createdAt")],
  learningStates: [...indexes("learnerProfileId", "nodeId", "selfLevel", "evidenceStatus", "updatedAt"),
    index("learnerNodeKey", ["learnerProfileId", "nodeId"], true)],
  activityEvents: [...indexes("eventType", "learnerProfileId", "nodeId", "occurredAt"),
    index("chronological", ["occurredAt", "id"]), index("nodePage", ["nodeId", "occurredAt", "id"]),
    index("profilePage", ["learnerProfileId", "occurredAt", "id"]), index("typePage", ["eventType", "occurredAt", "id"]),
    index("idempotencyKey", "idempotencyKey", true)]
});
export function deriveGlossaryIndexes(record, canonicalLabel) {
  const sortLabel = normalizeLabel(canonicalLabel);
  return { ...record, sortLabel, favoriteRank: record.favorite ? 1 : 0,
    tagSortKeys: record.personalTags.map((tag) => [tag, sortLabel, record.id]) };
}
