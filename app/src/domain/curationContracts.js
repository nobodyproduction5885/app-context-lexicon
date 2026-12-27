import { checkSchema, inspectJson, fail } from "./dictionaryValidation.js";

const id = { type: "string", minLength: 1, maxLength: 512, pattern: "^[^\\s\\u0000-\\u001f\\u007f]+$" };
const text = (maxLength = 4000) => ({ type: "string", maxLength });
const time = { type: "string", format: "date-time", minLength: 20, maxLength: 30 };
const list = (items, maxItems = 500000, minItems = 0) => ({ type: "array", items, maxItems, minItems });
const object = (properties, optional = []) => ({ type: "object", properties, required: Object.keys(properties).filter(k => !optional.includes(k)), additionalProperties: false });
const version = name => ({ const: `context-lexicon.${name}/1.0` });
const nullable = schema => ({ anyOf: [schema, { type: "null" }] });
const pointer = { type: "string", minLength: 1, maxLength: 2048, pattern: "^/" };
const reference = object({ path: pointer, sourceId: id, destinationId: id });

// Routing keys can change only through curation. The reversible journal retains
// the exact original identities; prose, question keys and displayed order never change.
export const CANONICAL_RESOLUTION_SCHEMA = object({
  schemaVersion: version("canonical-resolution"),
  steps: list(object({ operationId: id, at: time, references: list(reference, 25000, 1) }), 100, 1)
});
export const CURATION_STORES = Object.freeze(["canonicalRedirects", "canonicalAliases", "curationHistory"]);
export const CURATION_ACTIONS = Object.freeze(["remap", "preserve-and-resolve", "invalidate", "rebuild", "retire-node", "redirect", "consolidate-edge", "retire-self-edge", "refresh-index", "review-required", "edit-alias", "preferred-label", "edit-edge", "review-proposal"]);
const assignment = object({ store: id, recordId: id, path: pointer, sourceId: id, destinationId: id });
const affected = object({ store: id, recordId: id, path: pointer, sourceId: id, destinationId: nullable(id), action: { enum: CURATION_ACTIONS } });
const blocker = object({ code: id, store: text(128), recordId: text(512), path: text(2048), message: text(1000) });
const request = object({ schemaVersion: version("canonical-curation-request"), operationId: id, kind: { enum: ["merge", "split"] }, sourceIds: list(id, 100, 1), destinationIds: list(id, 100, 1), assignments: list(assignment), actor: text(512), reason: text(4000), context: text(1000) });
const editRequest = object({ schemaVersion: version("canonical-edit-request"), operationId: id, kind: { enum: ["alias", "edge"] }, records: list({ type: "object" }, 100, 1), actor: text(512), reason: text(4000), context: text(1000) });
const plan = object({ schemaVersion: version("canonical-curation-plan"), id, request: { anyOf: [request, editRequest] }, createdAt: time,
  affected: list(affected), blockers: list(blocker), blocking: { type: "boolean" },
  inventory: list(object({ store: id, count: { type: "integer", minimum: 0, maximum: 500000 } }), 100),
  recovery: { const: "session-undo-with-state-check" }
});
const redirect = object({ schemaVersion: version("canonical-redirect"), id, kind: { enum: ["merge", "split"] }, destinationIds: list(id, 100, 1), operationId: id, retiredAt: time, originalNode: { type: "object" }, canonicalResolution: CANONICAL_RESOLUTION_SCHEMA }, ["canonicalResolution"]);
const alias = object({ schemaVersion: version("canonical-alias"), id, nodeId: id, label: { type: "string", minLength: 1, maxLength: 512 }, language: { type: "string", minLength: 2, maxLength: 64, pattern: "^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$" }, kind: { enum: ["lexical", "abbreviation", "expansion", "orthographic", "morphology", "language-label"] }, preferred: { type: "boolean" }, confidence: { type: "number", minimum: 0, maximum: 1 }, status: { enum: ["accepted", "rejected", "retired"] }, reviewState: { enum: ["reviewed", "needs-review"] }, sourceIds: list(id, 100), provenance: text(4000), createdAt: time, updatedAt: time, canonicalResolution: CANONICAL_RESOLUTION_SCHEMA }, ["canonicalResolution"]);
const audit = object({ schemaVersion: version("canonical-curation-audit"), id, kind: { enum: ["merge", "split", "alias", "edge"] }, actor: text(512), reason: text(4000), context: text(1000), at: time, sourceIds: list(id, 200), destinationIds: list(id, 200), sourceEvidenceIds: list(id, 25000), scope: { enum: ["complete", "graph"] }, changes: list(affected), edgeHistory: list({ type: "object" }, 100000), recordHistory: list(object({ store: { enum: ["nodes", "canonicalAliases", "edges"] }, recordId: id, before: nullable({ type: "object" }), after: nullable({ type: "object" }) }), 100000) });
export const CURATION_SCHEMAS = Object.freeze({ "canonical-curation-request": request, "canonical-edit-request": editRequest, "canonical-curation-assignment": object({ schemaVersion: version("canonical-curation-assignment"), ...assignment.properties }), "canonical-curation-plan": plan, "canonical-redirect": redirect, "canonical-alias": alias, "canonical-curation-audit": audit, "canonical-resolution": CANONICAL_RESOLUTION_SCHEMA });
export function validateCuration(name, value) {
  const schema = CURATION_SCHEMAS[name];
  if (!schema) fail("CURATION_CONTRACT", "Unsupported curation contract.");
  const copy = inspectJson(value, { maxBytes: 128000000, maxEntries: 4000000, maxDepth: 32 });
  checkSchema(copy, schema);
  return copy;
}
export function pointerParts(path) {
  const parts = path.slice(1).split("/").map(part => part.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (parts.some(part => ["__proto__", "prototype", "constructor", "canonicalResolution"].includes(part))) fail("CURATION_REFERENCE_PATH", "Unsafe resolution paths are not supported.");
  return parts;
}
export function atPointer(record, path) { return pointerParts(path).reduce((value, part) => value?.[part], record); }
export function setPointer(record, path, value) {
  const parts = pointerParts(path), key = parts.pop();
  const parent = parts.reduce((item, part) => item && Object.hasOwn(item, part) ? item[part] : null, record);
  if (!parent || !Object.hasOwn(parent, key)) fail("CURATION_REFERENCE_PATH", "A planned reference path no longer exists.");
  parent[key] = value;
}
export function recordResolution(record, references, operationId, at) {
  if (!references.length) return record;
  const previous = record.canonicalResolution?.steps ?? [];
  record.canonicalResolution = validateCuration("canonical-resolution", {
    schemaVersion: "context-lexicon.canonical-resolution/1.0", steps: [...previous, { operationId, at, references }]
  });
  return record;
}
export function originalCanonicalRecord(record) {
  const copy = structuredClone(record);
  if (!copy.canonicalResolution) return copy;
  validateCuration("canonical-resolution", copy.canonicalResolution);
  for (const step of [...copy.canonicalResolution.steps].reverse()) for (const ref of [...step.references].reverse()) {
    if (!/\/(?:nodeId|sourceNodeId|targetNodeId|existingNodeId|entityId|selection\/value|(?:nodeIds|existingNodeIds|prerequisiteNodeIds|relatedNodeIds|destinationIds|seedNodeIds|selectedCanonicalIds|memberNodeIds|pinnedIncludes|pinnedExcludes)\/\d+)$/.test(ref.path)) fail("CURATION_REFERENCE_PATH", "Resolution can retain canonical identity fields only.");
    if (atPointer(copy, ref.path) !== ref.destinationId) fail("CURATION_RESOLUTION_CHAIN", "Canonical resolution history does not match its routing keys.");
    setPointer(copy, ref.path, ref.sourceId);
  }
  delete copy.canonicalResolution;
  return copy;
}
export function infusionManifestWithResolution(record) {
  return record.canonicalResolution ? {
    schemaVersion: "context-lexicon.resolved-infusion/1.0",
    originalManifest: originalCanonicalRecord(record).manifest,
    currentManifest: structuredClone(record.manifest),
    canonicalResolution: structuredClone(record.canonicalResolution)
  } : structuredClone(record.manifest);
}
export function inheritNodeResolution(record, source) {
  const steps = (source.canonicalResolution?.steps ?? []).map(step => ({ ...step, references: step.references.filter(ref => ref.path === "/nodeId") })).filter(step => step.references.length);
  return steps.length ? { ...record, canonicalResolution: { schemaVersion: "context-lexicon.canonical-resolution/1.0", steps: structuredClone(steps) } } : record;
}
