import { PRACTICE_RECORD_SCHEMAS, PRACTICE_SCHEMAS } from "./practiceContracts.js";
import { PROGRESS_DURABLE_SCHEMAS } from "./progressPersistenceContracts.js";
import { CANONICAL_RESOLUTION_SCHEMA, originalCanonicalRecord } from "./curationContracts.js";
import { NODE_KINDS } from "./model.js";
import { PERSONAL_BACKUP_STORES, LEGACY_PERSONAL_BACKUP_STORES, PRE_PROGRESS_BACKUP_STORES } from "../data/storeCatalog.js";
import { inspectJson, checkSchema, fail, assertUniqueIds, utf8Bytes } from "./dictionaryValidation.js";

const text = (maxLength, minLength = 0) => ({ type: "string", minLength, maxLength });
const enumOf = (...values) => ({ enum: values });
const boolean = { type: "boolean" }, nil = { type: "null" };
const nullable = (schema) => ({ anyOf: [schema, nil] });
const integer = (minimum, maximum) => ({ type: "integer", minimum, maximum });
const object = (properties, optional = []) => ({ type: "object", properties, required: Object.keys(properties).filter((key) => !optional.includes(key)), additionalProperties: false });
const list = (items, maxItems = 100, minItems = 0, uniqueItems = false) => ({ type: "array", items, minItems, maxItems, ...(uniqueItems ? { uniqueItems: true } : {}) });
const ref = (name) => ({ $ref: "#/$defs/" + name });
const version = (name) => ({ const: "context-lexicon." + name + "/1.0" });
const id = { ...text(256, 1), pattern: "^[^\\s\\u0000-\\u001f\\u007f]+$" };
const timestamp = { ...text(30, 20), format: "date-time", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$" };
const language = { ...text(64, 2), pattern: "^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$" };
const tags = list(text(128, 1), 100, 0, true);
const ids = (max = 100) => list(id, max, 0, true);
const selfLevel = nullable(integer(0, 5));
const provider = object({ kind: enumOf("manual-llm", "manual", "imported"), name: text(1000, 1), model: text(1000, 1) });
const source = object({ kind: text(128, 1), title: nullable(text(1000)), reference: nullable(text(4000)), capturedAt: timestamp });
const defaults = object({ language, entryKindHint: nullable(enumOf(...NODE_KINDS)), personalTags: tags, selfLevel, sourceContextExportAllowed: boolean });
const suggestion = object({ label: text(512, 1), existingNodeId: nullable(id), confidence: { type: "number", minimum: 0, maximum: 1 } });
const commonConfusion = object({ label: text(512, 1), distinction: text(4000, 1) });
export const DEFINITION_FIELDS = Object.freeze(["shortDefinition", "standardDefinition", "technicalDefinition", "whyItMatters", "examples", "nonExamples", "commonMisconceptions", "commonConfusions", "prerequisiteSuggestions", "relatedSuggestions", "personalTagSuggestions", "canonicalTagSuggestions"]);
const definitionText = {
  shortDefinition: text(1000, 1), standardDefinition: text(8000, 1), technicalDefinition: text(16000),
  whyItMatters: text(8000), examples: list(text(4000), 25), nonExamples: list(text(4000), 25),
  commonMisconceptions: list(text(4000), 25), commonConfusions: list(commonConfusion, 50)
};
const proposal = object({ ...definitionText, prerequisiteSuggestions: list(suggestion, 100), relatedSuggestions: list(suggestion, 250),
  personalTagSuggestions: tags, canonicalTagSuggestions: tags, confidence: { type: "number", minimum: 0, maximum: 1 }, ambiguityNotes: list(text(8000), 25) });
const jobItem = object({
  itemId: id, captureItemId: id, nodeId: id, glossaryEntryId: id, canonicalLabel: text(512, 1),
  entryKind: enumOf(...NODE_KINDS), language, canonicalTags: tags, personalTags: tags,
  sourceContextIncluded: boolean, sourceContext: nullable(text(8000))
});
const job = object({
  schemaVersion: version("definition-job"), jobId: id, promptVersion: { const: "context-lexicon.definition-prompt/1.0" },
  createdAt: timestamp, instructions: object({ task: text(8000, 1), dataBoundary: text(8000, 1), outputSchemaVersion: version("definition-result") }),
  requestedFields: object(Object.fromEntries(DEFINITION_FIELDS.map((name) => [name, boolean]))),
  limits: object({ maximumExamplesPerItem: integer(0, 25), maximumRelatedSuggestionsPerItem: integer(0, 250) }),
  items: list(jobItem, 2000, 1), repairOfJobId: nullable(id), repairItemIds: ids(2000)
});
export const CAPTURE_IDENTITY_STATES = Object.freeze(["captured", "identity-analysis", "needs-decision", "linked-to-existing-node", "approved-new-node", "deferred", "rejected"]);
export const CAPTURE_PROCESSING_STATES = Object.freeze(["captured", "ready-to-define", "definition-job-exported", "proposal-ready", "needs-repair", "failed-validation", "definition-accepted", "complete", "deferred", "rejected"]);
export const JOB_STATES = Object.freeze(["draft", "exported", "result-partially-imported", "result-imported", "proposals-reviewed", "completed", "completed-with-exclusions", "abandoned"]);
export const PROPOSAL_STATES = Object.freeze(["pending-review", "accepted", "rejected", "deferred", "repair-requested"]);
export const EVENT_TYPES = Object.freeze(["capture_created", "capture_identity_resolved", "definition_job_exported", "definition_result_imported", "definition_proposal_decided", "definition_accepted", "definition_preferred_changed", "self_level_selected", "glossary_pack_imported", "personal_backup_exported", "personal_backup_restored", "graph_replacement_blocked_by_personal_impact", "dictionary_cleared", "familiarity_cleared", "practice_answered"]);
export const RESET_SCOPES = Object.freeze(["restore-demonstration-graph", "clear-dictionary-content", "clear-personal-familiarity", "clear-personal-activity", "reset-entire-application"]);
const provenance = object({
  jobId: nullable(id), itemId: nullable(id), promptVersion: text(128, 1), resultSchemaVersion: version("definition-result"),
  provider, generatedAt: timestamp, acceptedBy: id, sourceContextIncluded: boolean
});
const acceptedDefinition = object({
  schemaVersion: version("definition-version"), id, glossaryEntryId: id, nodeId: id, language,
  versionNumber: integer(1, 1_000_000), ...definitionText,
  prerequisiteNodeIds: ids(100), relatedNodeIds: ids(250), unresolvedSuggestions: list(suggestion, 350),
  sourceMetadata: list(object({ id, title: nullable(text(1000)), reference: nullable(text(4000)) }), 100),
  confidence: { type: "number", minimum: 0, maximum: 1 }, provenance, supersedesId: nullable(id), status: { const: "accepted" }, createdAt: timestamp
});
const glossary = object({
  schemaVersion: version("glossary-entry"), id, nodeId: id, language, preferredDefinitionVersionId: nullable(id),
  status: enumOf("active", "archived"), personalTags: tags, favorite: boolean, createdAt: timestamp, updatedAt: timestamp
});
const portableGlossary = object({
  schemaVersion: version("glossary-entry"), id, nodeId: id, language, preferredDefinitionVersionId: nullable(id),
  status: enumOf("active", "archived"), createdAt: timestamp, updatedAt: timestamp
});
const diagnostic = object({ severity: enumOf("error", "warning"), code: text(128, 1), path: text(1000), message: text(1000, 1) });
export const RECORD_SCHEMAS = Object.freeze({
  ...PRACTICE_RECORD_SCHEMAS,
  ...PROGRESS_DURABLE_SCHEMAS,
  captureBatches: object({
    schemaVersion: version("capture-batch"), id, externalId: id, deliveryHash: text(64, 64), inputMode: enumOf("terms", "passage-candidates", "structured-import-reference", "external-adapter"),
    source, defaults, rawText: nullable(text(10_000_000)), status: enumOf("open", "complete"), itemCount: integer(1, 10_000), createdAt: timestamp, updatedAt: timestamp
  }),
  captureItems: object({
    schemaVersion: version("capture-item"), id, externalId: id, batchId: id,
    rawCandidate: nullable(text(512, 1)), normalizedCandidate: text(512), entryKindHint: nullable(enumOf(...NODE_KINDS)), language,
    nodeId: nullable(id), glossaryEntryId: nullable(id), identityStatus: enumOf(...CAPTURE_IDENTITY_STATES), processingStatus: enumOf(...CAPTURE_PROCESSING_STATES),
    personalTags: tags, sourceReference: nullable(text(4000)), surroundingContext: nullable(text(8000)), sourceContextExportAllowed: boolean,
    initialSelfLevel: selfLevel, createdAt: timestamp, updatedAt: timestamp
  }),
  glossaryEntries: glossary,
  definitionJobs: object({
    schemaVersion: version("definition-job-record"), id, operationId: id, status: enumOf(...JOB_STATES), job: ref("job"),
    createdAt: timestamp, exportedAt: timestamp, completedAt: nullable(timestamp)
  }),
  definitionProposals: object({
    schemaVersion: version("definition-proposal"), id, jobId: id, itemId: id, captureItemId: id, nodeId: id, glossaryEntryId: id,
    canonicalLabel: text(512, 1), language, validationStatus: { const: "structurally-valid" }, reviewStatus: enumOf(...PROPOSAL_STATES),
    payload: proposal, provider, generatedAt: timestamp, diagnostics: list(diagnostic, 250), importedAt: timestamp,
    reviewedAt: nullable(timestamp), acceptedVersionId: nullable(id), acceptanceOperationId: nullable(id)
  }),
  definitionVersions: acceptedDefinition,
  learnerProfiles: object({ schemaVersion: version("learner-profile"), id, displayName: text(512, 1), status: enumOf("active", "archived"), isDefault: boolean, createdAt: timestamp, updatedAt: timestamp }),
  learningStates: object({
    schemaVersion: version("learning-state"), id, learnerProfileId: id, nodeId: id, selfLevel,
    evidenceStatus: { const: "untested" }, scoringVersion: { const: "context-lexicon.initial-self-assessment/1.0" },
    updatedAt: timestamp
  }),
  activityEvents: object({
    schemaVersion: version("activity-event"), id, eventType: enumOf(...EVENT_TYPES), learnerProfileId: nullable(id),
    nodeId: nullable(id), entityType: enumOf("capture", "definition-job", "definition-proposal", "definition-version", "glossary-entry", "learning-state", "backup", "reset", "graph", "practice-answer"),
    entityId: id, correlationId: id, idempotencyKey: id, occurredAt: timestamp, recordedAt: timestamp,
    payload: object({ count: integer(0, 1_000_000), selfLevel, previousSelfLevel: selfLevel, decision: nullable(enumOf("create", "reuse", "skip", "accept", "reject", "defer", "repair", "preferred", "clear")) })
  })
});
const receipt = object({
  schemaVersion: version("idempotency-envelope"), id: { ...id, pattern: "^dictionary:receipt:[0-9a-f]{64}$" },
  operation: enumOf("capture-identity", "definition-job", "definition-result", "proposal-decision", "preferred-definition", "self-level"),
  requestHash: { ...text(64, 64), pattern: "^[0-9a-f]{64}$" }, createdAt: timestamp, resultIds: ids(10_000), outcomeUnavailable: boolean
});
// The extension is independently versioned. Only an explicit curation transaction
// may append it; ordinary definition, job and evidence writes remain immutable.
for (const schema of [...Object.values(RECORD_SCHEMAS), portableGlossary]) schema.properties.canonicalResolution = CANONICAL_RESOLUTION_SCHEMA;
const commonDefs = { job, ...Object.fromEntries(Object.entries(RECORD_SCHEMAS)) };
export const STORE_RECORD_LIMITS = Object.freeze({
  captureBatches: 25_000, captureItems: 100_000, glossaryEntries: 25_000, definitionJobs: 10_000,
  definitionProposals: 100_000, definitionVersions: 100_000, learnerProfiles: 100, learningStates: 100_000, activityEvents: 150_000, questionBank: 50_000, questionJobs: 10_000, questionProposals: 50_000, practiceSessions: 25_000, practiceAnswers: 100_000, practiceProjections: 100_000,
  xpLedger: 250_000, achievementGrants: 10_000, personalRecords: 1000, progressPolicies: 100
});
export const BACKUP_LIMITS = Object.freeze({ maximumBytes: 128_000_000, maximumRecords: 400_000, maximumRecordBytes: 25_000_000, maximumRecordEntries: 250_000 });
export const CONTRACT_BYTE_LIMITS = Object.freeze({ capture: 10_000_000, "definition-job": 10_000_000, "definition-result": 25_000_000, "glossary-pack": 100_000_000, "personal-backup": BACKUP_LIMITS.maximumBytes });
const inventory = object(Object.fromEntries(LEGACY_PERSONAL_BACKUP_STORES.map((store) => [store, integer(0, STORE_RECORD_LIMITS[store])])));
const backupData = object(Object.fromEntries(LEGACY_PERSONAL_BACKUP_STORES.map((store) => [store, list(ref(store), STORE_RECORD_LIMITS[store])])));
const backupOptions = object({ includeRawCaptureText: boolean, includeSourceContext: boolean, includeCompletedJobs: boolean, includeRejectedProposals: boolean });
const schemas = {
  capture: object({
    schemaVersion: version("capture"), captureId: id, inputMode: enumOf("terms", "passage-candidates", "structured-import-reference", "external-adapter"),
    source, defaults, rawText: nullable(text(10_000_000)),
    items: list(object({ itemId: id, term: text(512, 1), entryKindHint: nullable(enumOf(...NODE_KINDS)), language: nullable(language),
      personalTags: nullable(tags), selfLevel, sourceContext: nullable(text(8000)), sourceContextExportAllowed: nullable(boolean) },
      ["entryKindHint", "language", "personalTags", "selfLevel", "sourceContext", "sourceContextExportAllowed"]), 10_000, 1)
  }, ["rawText"]),
  "definition-job": job,
  "definition-result": object({
    schemaVersion: version("definition-result"), jobId: id, provider, generatedAt: timestamp,
    items: list(object({ itemId: id, nodeId: id, glossaryEntryId: id, canonicalLabel: text(512, 1), language, proposal }), 2000),
    missingItemIds: ids(2000)
  }),
  "glossary-pack": object({
    schemaVersion: version("glossary-pack"), exportedAt: timestamp, appVersion: text(32, 1),
    nodeReferencePolicy: { const: "stable-id-required" }, glossaryEntries: list(portableGlossary, 25_000),
    definitionVersions: list(ref("definitionVersions"), 100_000)
  }),
  "personal-backup": object({
    schemaVersion: version("personal-backup"), exportedAt: timestamp, appVersion: text(32, 1), storageSchemaVersion: { const: "context-lexicon.storage/2.0" },
    options: backupOptions, exclusions: list(enumOf("raw-capture-text", "source-context", "completed-jobs-and-dependent-proposals", "rejected-proposals"), 4, 0, true),
    inventory, data: backupData, operationReceipts: list(receipt, 150_000),
    preferences: object({ language }),
    integrity: object({ contentHashAlgorithm: { const: "SHA-256" }, canonicalizationVersion: { const: "context-lexicon.personal-canonical-json/1.0" }, contentHash: { ...text(64, 64), pattern: "^[0-9a-f]{64}$" } })
  }),
  "pagination-cursor": object({
    schemaVersion: version("pagination-cursor"), index: text(128, 1), direction: enumOf("next", "prev"),
    query: text(8192), key: list({ anyOf: [text(8192), { type: "number", minimum: -1e15, maximum: 1e15 }] }, 8, 1)
  }),
  "idempotency-envelope": receipt,
  "personal-impact-report": object({
    schemaVersion: version("personal-impact-report"), operationId: id, blocking: boolean,
    summary: object({ preservedExactId: integer(0, 10_000_000), explicitlyRemapped: integer(0, 10_000_000), orphanRisk: integer(0, 10_000_000), unaffected: integer(0, 10_000_000) }),
    affected: list(object({ store: enumOf(...PERSONAL_BACKUP_STORES), entityId: id, nodeId: id, classification: enumOf("orphan-risk", "remap-required"), proposedNodeId: nullable(id) }), 250),
    truncated: boolean, allowedNextActions: list(enumOf("cancel", "export-personal-backup", "await-remapping"), 3, 0, true)
  }),
  "reset-plan": object({
    schemaVersion: version("reset-plan"), operationId: id, scope: enumOf(...RESET_SCOPES),
    stores: list(text(128, 1), 100, 1, true), counts: list(object({ store: text(128, 1), count: integer(0, 1_000_000) }), 100),
    confirmation: text(512, 1), consequences: text(8000, 1), revision: text(64, 64), blocking: boolean
  })
};
schemas["personal-backup-v2"] = {...schemas["personal-backup"],properties:{...schemas["personal-backup"].properties,
  schemaVersion:{const:"context-lexicon.personal-backup/2.0"},storageSchemaVersion:{const:"context-lexicon.storage/4.0"},
  inventory:object(Object.fromEntries(PRE_PROGRESS_BACKUP_STORES.map(store=>[store,integer(0,STORE_RECORD_LIMITS[store])]))),
  data:object(Object.fromEntries(PRE_PROGRESS_BACKUP_STORES.map(store=>[store,list(ref(store),STORE_RECORD_LIMITS[store])])))} };
schemas["personal-backup-v3"] = { ...schemas["personal-backup-v2"], properties: { ...schemas["personal-backup-v2"].properties, schemaVersion: { const: "context-lexicon.personal-backup/3.0" }, storageSchemaVersion: { const: "context-lexicon.storage/5.0" } } };
schemas["personal-backup-v4"] = { ...schemas["personal-backup-v3"], required: [...schemas["personal-backup-v3"].required, "context"], properties: {
  ...schemas["personal-backup-v3"].properties, schemaVersion: { const: "context-lexicon.personal-backup/4.0" }, context: CONTEXT_STATE_SCHEMA } };
schemas["personal-backup-v5"] = { ...schemas["personal-backup-v4"], properties: {
  ...schemas["personal-backup-v4"].properties, schemaVersion: { const: "context-lexicon.personal-backup/5.0" }, storageSchemaVersion: { const: "context-lexicon.storage/6.0" },
  inventory: object(Object.fromEntries(PERSONAL_BACKUP_STORES.map(store => [store, integer(0, STORE_RECORD_LIMITS[store])]))),
  data: object(Object.fromEntries(PERSONAL_BACKUP_STORES.map(store => [store, list(ref(store), STORE_RECORD_LIMITS[store])])))
} };
schemas["glossary-pack-v2"] = { ...schemas["glossary-pack"], properties: { ...schemas["glossary-pack"].properties, schemaVersion: { const: "context-lexicon.glossary-pack/2.0" } } };
Object.assign(schemas,PRACTICE_SCHEMAS);
for (const [store, schema] of Object.entries(RECORD_SCHEMAS)) {
  const name = schema.properties.schemaVersion.const.replace("context-lexicon.", "").replace("/1.0", "");
  schemas[name] = schema;
}
export const SCHEMAS = Object.freeze(Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, {
  $schema: "https://json-schema.org/draft/2020-12/schema", $id: "https://context-lexicon.local/schemas/" + name + (/-v\d+$/.test(name) ? ".schema.json" : "-v1.schema.json"),
  ...schema, $defs: commonDefs,
  "x-context-lexicon-limits": { maximumBytes: CONTRACT_BYTE_LIMITS[name] ?? 25_000_000, maxDepth: 20, dangerousKeys: ["__proto__", "prototype", "constructor"] }
}])));
export function validateRecord(store, value) {
  const schema = RECORD_SCHEMAS[store];
  if (!schema) fail("DICT_VALIDATION_STORE", "The record store is not supported.");
  const copy = inspectJson(value, { maxBytes: BACKUP_LIMITS.maximumRecordBytes, maxEntries: BACKUP_LIMITS.maximumRecordEntries });
  checkSchema(copy, schema, { $defs: commonDefs });
  if (copy.canonicalResolution) originalCanonicalRecord(copy);
  return copy;
}
export function publicGlossary(record) {
  const { favoriteRank, sortLabel, tagSortKeys, ...publicRecord } = record;
  return publicRecord;
}
export function validateContract(name, raw) {
  if(name === "personal-backup" || name === "glossary-pack") {
    let versionSource=raw;
    if(typeof raw === "string" && raw.length <= BACKUP_LIMITS.maximumBytes) { try { versionSource=JSON.parse(raw); } catch {} }
    if(versionSource && typeof versionSource === "object" && Object.getOwnPropertyDescriptor(versionSource,"schemaVersion")?.value === "context-lexicon.personal-backup/2.0") name="personal-backup-v2";
    if(versionSource && typeof versionSource === "object" && Object.getOwnPropertyDescriptor(versionSource,"schemaVersion")?.value === "context-lexicon.personal-backup/3.0") name="personal-backup-v3";
    if(versionSource && typeof versionSource === "object" && Object.getOwnPropertyDescriptor(versionSource,"schemaVersion")?.value === "context-lexicon.personal-backup/4.0") name="personal-backup-v4";
    if(versionSource && typeof versionSource === "object" && Object.getOwnPropertyDescriptor(versionSource,"schemaVersion")?.value === "context-lexicon.personal-backup/5.0") name="personal-backup-v5";
    if(versionSource && typeof versionSource === "object" && Object.getOwnPropertyDescriptor(versionSource,"schemaVersion")?.value === "context-lexicon.glossary-pack/2.0") name="glossary-pack-v2";
  }
  const schema = SCHEMAS[name];
  if (!schema) fail("DICT_VALIDATION_UNSUPPORTED_SCHEMA", "The contract is not supported.");
  const maximumBytes = name.startsWith("personal-backup") ? BACKUP_LIMITS.maximumBytes : name.startsWith("glossary-pack") ? 100_000_000 : CONTRACT_BYTE_LIMITS[name] ?? 25_000_000;
  let input = raw;
  if (typeof raw === "string") {
    if (raw.length > maximumBytes || utf8Bytes(raw) > maximumBytes) fail("DICT_LIMIT_PAYLOAD_BYTES", "The document exceeds its decoded byte limit.");
    try { input = JSON.parse(raw); } catch { fail("DICT_VALIDATION_JSON", "The document is not valid JSON."); }
  }
  const expected = schema.properties.schemaVersion.const;
  // Dispatch only after inspecting the version property's descriptor; never invoke an imported getter.
  const descriptor = input && typeof input === "object" && Object.getOwnPropertyDescriptor(input, "schemaVersion");
  if (!descriptor || !("value" in descriptor) || descriptor.value !== expected) fail("DICT_VALIDATION_UNSUPPORTED_SCHEMA", "This schema version is not supported.");
  // Backups use per-record inspection and a separate aggregate budget, never the graph JSON inspector.
  if (name.startsWith("personal-backup") || name.startsWith("glossary-pack")) return validateLargeDocument(name, input, schema, maximumBytes);
  const copy = inspectJson(input, { maxBytes: maximumBytes, maxEntries: 1_000_000 });
  checkSchema(copy, schema);
  if (copy.items) assertUniqueIds(copy.items, "itemId", "/items");
  if (name === "definition-job") for (const item of copy.items) {
    if (!item.sourceContextIncluded && item.sourceContext !== null) fail("DICT_VALIDATION_CONTEXT", "Excluded source context must be absent.");
  }
  return copy;
}
function validateLargeDocument(name, input, schema, maximumBytes) {
  // Inspect root descriptors before enumerating nested records, so accessors/prototypes remain rejected.
  const root = {}, collections = name.startsWith("personal-backup") ? ["data", "operationReceipts"] : ["glossaryEntries", "definitionVersions"];
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || ["__proto__", "prototype", "constructor"].includes(key)) fail("DICT_VALIDATION_DANGEROUS_KEY", "Unsafe object keys are not permitted.");
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor.enumerable || !("value" in descriptor)) fail("DICT_VALIDATION_JSON", "Accessors and hidden properties are not JSON.");
    root[key] = collections.includes(key) ? (key === "data" ? {} : []) : descriptor.value;
  }
  if (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) fail("DICT_VALIDATION_JSON", "A plain JSON object is required.");
  const copy = inspectJson(root, { maxBytes: maximumBytes });
  const groups = name.startsWith("personal-backup") ? input.data : { glossaryEntries: input.glossaryEntries, definitionVersions: input.definitionVersions };
  const allowed = name.startsWith("personal-backup") ? (name === "personal-backup" ? LEGACY_PERSONAL_BACKUP_STORES : name === "personal-backup-v5" ? PERSONAL_BACKUP_STORES : PRE_PROGRESS_BACKUP_STORES) : ["glossaryEntries", "definitionVersions"];
  if (!groups || typeof groups !== "object" || Array.isArray(groups)) fail("DICT_VALIDATION_TYPE", "A declared data inventory is required.");
  const empty = {};
  for (const key of Reflect.ownKeys(groups)) {
    const descriptor = Object.getOwnPropertyDescriptor(groups, key);
    if (typeof key !== "string" || !allowed.includes(key) || !("value" in descriptor) || !descriptor.enumerable) fail("DICT_VALIDATION_UNKNOWN_FIELD", "Only declared personal stores may appear.");
    empty[key] = [];
  }
  if (name.startsWith("personal-backup")) { inspectJson(Object.assign(Object.create(Object.getPrototypeOf(groups)), empty)); copy.data = empty; }
  let count = 0, bytes = utf8Bytes(JSON.stringify(copy));
  for (const store of allowed) {
    const records = Object.getOwnPropertyDescriptor(groups, store)?.value;
    if (!Array.isArray(records) || Object.getPrototypeOf(records) !== Array.prototype || records.length > STORE_RECORD_LIMITS[store]) fail("DICT_LIMIT_ARRAY", "A bounded declared record array is required.", "/" + store);
    if (Reflect.ownKeys(records).length !== records.length + 1) fail("DICT_VALIDATION_ARRAY", "A dense JSON array is required.");
    const output = [];
    for (let i = 0; i < records.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(records, String(i));
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) fail("DICT_VALIDATION_ARRAY", "A dense JSON array is required.");
      const clean = inspectJson(descriptor.value, { maxBytes: BACKUP_LIMITS.maximumRecordBytes, maxEntries: BACKUP_LIMITS.maximumRecordEntries });
      const recordSchema = name.startsWith("glossary-pack") && store === "glossaryEntries" ? portableGlossary : RECORD_SCHEMAS[store];
      checkSchema(clean, recordSchema, { $defs: commonDefs }, "/" + store + "/" + i);
      if (clean.canonicalResolution) {
        if (!["personal-backup-v3", "personal-backup-v4", "personal-backup-v5", "glossary-pack-v2"].includes(name)) fail("CURATION_PACK_VERSION", "Canonical resolution requires personal backup 3.0 or later, or glossary pack 2.0.");
        originalCanonicalRecord(clean);
      }
      bytes += utf8Bytes(JSON.stringify(clean)) + 1; count++;
      if (bytes > maximumBytes || count > BACKUP_LIMITS.maximumRecords) fail("DICT_LIMIT_PAYLOAD_BYTES", "The backup exceeds its aggregate record or byte budget.");
      output.push(clean);
    }
    assertUniqueIds(output, "id", "/" + store);
    if (name.startsWith("personal-backup")) copy.data[store] = output; else copy[store] = output;
  }
  if (name.startsWith("personal-backup")) {
    const records = input.operationReceipts;
    if (!Array.isArray(records) || Object.getPrototypeOf(records) !== Array.prototype || records.length > 150_000 || Reflect.ownKeys(records).length !== records.length + 1)
      fail("DICT_LIMIT_ARRAY", "A bounded dense receipt inventory is required.");
    copy.operationReceipts = [];
    for (let i = 0; i < records.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(records, String(i));
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) fail("DICT_VALIDATION_ARRAY", "A dense receipt array is required.");
      const clean = inspectJson(descriptor.value, { maxBytes: BACKUP_LIMITS.maximumRecordBytes });
      checkSchema(clean, receipt); bytes += utf8Bytes(JSON.stringify(clean)) + 1; count++;
      if (bytes > maximumBytes || count > BACKUP_LIMITS.maximumRecords) fail("DICT_LIMIT_PAYLOAD_BYTES", "The backup exceeds its aggregate budget.");
      copy.operationReceipts.push(clean);
    }
    assertUniqueIds(copy.operationReceipts);
  }
  // Per-record schemas were checked above. Validate the small envelope separately to avoid a second full walk.
  const envelope = name.startsWith("personal-backup") ? { ...copy, data: Object.fromEntries(allowed.map(store => [store, []])), operationReceipts: [] }
    : { ...copy, glossaryEntries: [], definitionVersions: [] };
  checkSchema(envelope, schema);
  return copy;
}

export function validatePersonalPreferences(value) {
  const copy = inspectJson(value); checkSchema(copy, object({ language })); return copy;
}
import { CONTEXT_STATE_SCHEMA } from "./contextContracts.js";
