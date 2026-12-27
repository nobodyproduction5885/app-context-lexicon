import { NODE_KINDS } from "../domain/model.js";
import { normalizeLabel } from "../domain/normalize.js";
import { CURATION_STORES, validateCuration, originalCanonicalRecord } from "../domain/curationContracts.js";
import {
  isPlainJsonObject as isPlainObject,
  isSupportedRelationType,
  inspectCanonicalJson,
  projectCanonicalNode,
  validateCanonicalMetadata,
  validateLexicalFeatures,
  validateScaffoldRule
} from "../domain/canonicalValidation.js";

export const PACK_LIMITS = Object.freeze({
  maxNodes: 25_000,
  maxEdges: 100_000,
  maxScaffolds: 2_000,
  maxCollections: 2_000,
  maxProfiles: 500,
  maxSources: 25_000,
  maxGeneratedInfusions: 25_000,
  maxStringLength: 1_000_000,
  maxObjectDepth: 32,
  maxObjectEntries: 1_000_000,
  maxRuleDepth: 16,
  maxRuleNodes: 512
});

export const GENERATED_INFUSION_LIMITS = Object.freeze({
  maxSelected: 25_000,
  maxOutputLength: PACK_LIMITS.maxStringLength
});

const STATUS_VALUES = new Set(["accepted", "rejected"]);
const SCAFFOLD_MODES = new Set(["live", "cached", "snapshot", "hybrid"]);
const RULE_OPERATORS = new Set(["all", "any", "not", "compare", "tag", "relatedTo"]);
const COMPARATORS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "includes", "startsWith", "endsWith", "in"]);
const RULE_FIELDS = new Set([
  "canonicalLabel",
  "kind",
  "language",
  "features.letterCount",
  "features.characterCount",
  "features.wordCount",
  "features.tokenEstimate",
  "features.syllableCount",
  "features.technicality",
  "features.rarity",
  "features.specificity",
  "features.ambiguity",
  "features.academicRegister",
  "features.prefixes",
  "features.suffixes"
]);
const PROFILE_WEIGHT_KEYS = Object.freeze([
  "queryRelevance",
  "graphProximity",
  "specificity",
  "technicality",
  "rarity",
  "lexicalComplexity",
  "connectivity",
  "sourceConfidence",
  "ambiguityPenalty"
]);
const NUMERIC_FEATURES = Object.freeze([
  "letterCount",
  "characterCount",
  "wordCount",
  "tokenEstimate",
  "syllableCount",
  "syllableConfidence",
  "technicality",
  "rarity",
  "specificity",
  "ambiguity",
  "academicRegister"
]);
const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export class PackValidationError extends Error {
  constructor(message, path = null) {
    super(path ? `${path}: ${message}` : message);
    this.name = "PackValidationError";
    this.path = path;
  }
}

function fail(message, path = null) {
  throw new PackValidationError(message, path);
}

function warning(warnings, code, message, path = null) {
  warnings.push({ severity: "warning", code, message, ...(path ? { path } : {}) });
}

function inspectJsonShape(value, path) {
  try {
    inspectCanonicalJson(value, path);
  } catch (error) {
    const errorPath = error.path ?? path;
    const prefix = `${errorPath}: `;
    fail(error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message, errorPath);
  }
}

function requirePlainObject(value, path) {
  if (!isPlainObject(value)) fail("A plain JSON object is required.", path);
  return value;
}

function requireArray(value, path, maximum) {
  if (!Array.isArray(value)) fail("An array is required.", path);
  if (value.length > maximum) fail(`Record count exceeds ${maximum.toLocaleString()}.`, path);
  return value;
}

function requireString(value, path, { allowEmpty = false, maximum = 4096 } = {}) {
  if (typeof value !== "string") fail("A string is required.", path);
  const text = value.trim();
  if (!allowEmpty && !text) fail("A nonempty string is required.", path);
  if (text.length > maximum) fail(`String exceeds ${maximum.toLocaleString()} characters.`, path);
  return text;
}

function optionalString(value, path, maximum = 4096) {
  if (value === null || value === undefined) return undefined;
  return requireString(value, path, { allowEmpty: true, maximum });
}

function requireTimestamp(value, path) {
  const text = requireString(value, path, { maximum: 128 });
  if (Number.isNaN(new Date(text).valueOf())) fail("A valid date-time string is required.", path);
  return text;
}

function finiteNumber(value, path, { minimum = Number.NEGATIVE_INFINITY, maximum = Number.POSITIVE_INFINITY } = {}) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) fail("A finite number is required.", path);
  if (numeric < minimum || numeric > maximum) fail(`Number must be within ${minimum}–${maximum}.`, path);
  return numeric;
}

function stringList(value, path, warnings, { references = null } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail("An array of strings is required.", path);
  const result = [];
  const seen = new Set();
  for (const [index, entry] of value.entries()) {
    const text = requireString(entry, `${path}[${index}]`, { maximum: 512 });
    if (references && !references.has(text)) fail(`Reference “${text}” does not exist.`, `${path}[${index}]`);
    if (seen.has(text)) {
      warning(warnings, "DUPLICATE_LIST_ENTRY", `Duplicate value “${text}” was removed.`, `${path}[${index}]`);
      continue;
    }
    seen.add(text);
    result.push(text);
  }
  return result;
}

function uniqueRecords(records, path) {
  const ids = new Set();
  for (const [index, record] of records.entries()) {
    requirePlainObject(record, `${path}[${index}]`);
    const id = requireString(record.id, `${path}[${index}].id`, { maximum: 512 });
    if (ids.has(id)) fail(`Duplicate id “${id}”.`, `${path}[${index}].id`);
    ids.add(id);
  }
  return ids;
}

function validateFeatures(label, value, path, warnings) {
  return validateLexicalFeatures(label, value ?? {}, {
    path,
    onWarning: (item) => warnings.push(item)
  });
}

function validateNode(record, index, sourceIds, warnings) {
  const path = `nodes[${index}]`;
  const id = requireString(record.id, `${path}.id`, { maximum: 512 });
  const canonicalLabel = requireString(record.canonicalLabel, `${path}.canonicalLabel`, { maximum: 512 });
  const normalizedLabel = normalizeLabel(canonicalLabel);
  if (record.normalizedLabel !== undefined && record.normalizedLabel !== normalizedLabel) {
    warning(warnings, "NORMALIZED_LABEL_RECOMPUTED", `normalizedLabel for ${id} was recomputed from canonicalLabel.`, `${path}.normalizedLabel`);
  }
  const kind = requireString(record.kind, `${path}.kind`, { maximum: 64 });
  if (!NODE_KINDS.includes(kind)) fail(`Unknown node kind “${kind}”.`, `${path}.kind`);
  const status = record.status ?? "accepted";
  if (!STATUS_VALUES.has(status)) fail(`Unsupported canonical node status “${status}”.`, `${path}.status`);
  const confidence = finiteNumber(record.confidence ?? 0.72, `${path}.confidence`, { minimum: 0, maximum: 1 });
  return projectCanonicalNode(record, {
    id,
    canonicalLabel,
    normalizedLabel,
    kind,
    language: optionalString(record.language ?? "en", `${path}.language`, 64) || "en",
    description: optionalString(record.description ?? "", `${path}.description`, 20_000) ?? "",
    tags: stringList(record.tags ?? [], `${path}.tags`, warnings),
    sourceIds: stringList(record.sourceIds ?? [], `${path}.sourceIds`, warnings, { references: sourceIds }),
    features: validateFeatures(canonicalLabel, record.features ?? {}, `${path}.features`, warnings),
    confidence,
    status,
    metadata: validateCanonicalMetadata(record.metadata ?? {}, { path: `${path}.metadata` }),
    createdAt: requireTimestamp(record.createdAt, `${path}.createdAt`),
    updatedAt: requireTimestamp(record.updatedAt, `${path}.updatedAt`)
  });
}

function validateEdge(record, index, nodeIds, sourceIds, semanticKeys, warnings) {
  const path = `edges[${index}]`;
  const id = requireString(record.id, `${path}.id`, { maximum: 512 });
  const sourceNodeId = requireString(record.sourceNodeId, `${path}.sourceNodeId`, { maximum: 512 });
  const targetNodeId = requireString(record.targetNodeId, `${path}.targetNodeId`, { maximum: 512 });
  if (!nodeIds.has(sourceNodeId)) fail(`Missing source node “${sourceNodeId}”.`, `${path}.sourceNodeId`);
  if (!nodeIds.has(targetNodeId)) fail(`Missing target node “${targetNodeId}”.`, `${path}.targetNodeId`);
  if (sourceNodeId === targetNodeId) fail("Self-referential edges are not supported in pack 1.0.", path);
  const relationType = requireString(record.relationType, `${path}.relationType`, { maximum: 128 });
  if (!isSupportedRelationType(relationType)) {
    fail(`Unknown relationship “${relationType}”.`, `${path}.relationType`);
  }
  const semanticKey = `${sourceNodeId}|${targetNodeId}|${relationType}`;
  if (semanticKeys.has(semanticKey)) fail(`Duplicate canonical edge key “${semanticKey}”.`, path);
  semanticKeys.add(semanticKey);
  const status = record.status ?? "accepted";
  if (!STATUS_VALUES.has(status) && status !== "retired") fail(`Unsupported canonical edge status “${status}”.`, `${path}.status`);
  return {
    ...record,
    id,
    sourceNodeId,
    targetNodeId,
    relationType,
    confidence: finiteNumber(record.confidence ?? 0.72, `${path}.confidence`, { minimum: 0, maximum: 1 }),
    weight: finiteNumber(record.weight ?? 1, `${path}.weight`, { minimum: 0, maximum: 1_000_000 }),
    status,
    sourceIds: stringList(record.sourceIds ?? [], `${path}.sourceIds`, warnings, { references: sourceIds }),
    metadata: validateCanonicalMetadata(record.metadata ?? {}, { path: `${path}.metadata` }),
    createdAt: requireTimestamp(record.createdAt, `${path}.createdAt`),
    updatedAt: requireTimestamp(record.updatedAt, `${path}.updatedAt`)
  };
}

function validateRule(rule, path, nodeIds, state, depth = 0) {
  return validateScaffoldRule(rule, {
    path,
    state,
    depth,
    resolveNodeReference: (nodeId, referencePath) => {
      if (!nodeIds.has(nodeId)) fail(`relatedTo references missing node “${nodeId}”.`, referencePath);
      return nodeId;
    }
  });
}

function validateScaffold(record, index, nodeIds, sourceIds, warnings) {
  validateLearnerScaffold(record);
  const path = `scaffolds[${index}]`;
  const mode = record.mode ?? "live";
  if (!SCAFFOLD_MODES.has(mode)) fail(`Unknown scaffold mode “${mode}”.`, `${path}.mode`);
  return {
    ...record,
    id: requireString(record.id, `${path}.id`, { maximum: 512 }),
    name: requireString(record.name, `${path}.name`, { maximum: 4096 }),
    description: optionalString(record.description ?? "", `${path}.description`, 20_000) ?? "",
    mode,
    rule: validateRule(record.rule, `${path}.rule`, nodeIds, { nodes: 0 }, 0),
    pinnedIncludes: stringList(record.pinnedIncludes ?? [], `${path}.pinnedIncludes`, warnings, { references: nodeIds }),
    pinnedExcludes: stringList(record.pinnedExcludes ?? [], `${path}.pinnedExcludes`, warnings, { references: nodeIds }),
    sourceIds: stringList(record.sourceIds ?? [], `${path}.sourceIds`, warnings, { references: sourceIds }),
    metadata: validateCanonicalMetadata(record.metadata ?? {}, { path: `${path}.metadata` }),
    createdAt: requireTimestamp(record.createdAt, `${path}.createdAt`),
    updatedAt: requireTimestamp(record.updatedAt, `${path}.updatedAt`)
  };
}

function validateCollection(record, index, nodeIds, sourceIds, warnings) {
  const path = `collections[${index}]`;
  return {
    ...record,
    id: requireString(record.id, `${path}.id`, { maximum: 512 }),
    name: requireString(record.name, `${path}.name`, { maximum: 4096 }),
    description: optionalString(record.description ?? "", `${path}.description`, 20_000) ?? "",
    memberNodeIds: stringList(record.memberNodeIds ?? [], `${path}.memberNodeIds`, warnings, { references: nodeIds }),
    sourceIds: stringList(record.sourceIds ?? [], `${path}.sourceIds`, warnings, { references: sourceIds }),
    metadata: validateCanonicalMetadata(record.metadata ?? {}, { path: `${path}.metadata` }),
    createdAt: requireTimestamp(record.createdAt, `${path}.createdAt`),
    updatedAt: requireTimestamp(record.updatedAt, `${path}.updatedAt`)
  };
}

function validateProfile(record, index) {
  const path = `profiles[${index}]`;
  const weightsInput = requirePlainObject(record.weights, `${path}.weights`);
  const weights = {};
  for (const key of PROFILE_WEIGHT_KEYS) {
    if (weightsInput[key] === undefined) fail(`Missing compiler weight “${key}”.`, `${path}.weights.${key}`);
    weights[key] = finiteNumber(weightsInput[key], `${path}.weights.${key}`, { minimum: 0, maximum: 100 });
  }
  const validated = {
    ...record,
    id: requireString(record.id, `${path}.id`, { maximum: 512 }),
    name: requireString(record.name, `${path}.name`, { maximum: 4096 }),
    description: optionalString(record.description ?? "", `${path}.description`, 20_000) ?? "",
    weights,
    createdAt: requireTimestamp(record.createdAt, `${path}.createdAt`),
    updatedAt: requireTimestamp(record.updatedAt, `${path}.updatedAt`)
  };
  const instruction = optionalString(record.instruction, `${path}.instruction`, 20_000);
  if (instruction === undefined) delete validated.instruction;
  else validated.instruction = instruction;
  return validated;
}

function validateSource(record, index, warnings) {
  const path = `sources[${index}]`;
  if (record.rawContent !== undefined) {
    warning(warnings, "RAW_SOURCE_REMOVED", `Raw source content was removed from packed source ${record.id ?? index}.`, `${path}.rawContent`);
  }
  const { rawContent: _rawContent, ...safe } = record;
  const validated = {
    ...safe,
    id: requireString(record.id, `${path}.id`, { maximum: 512 }),
    kind: requireString(record.kind, `${path}.kind`, { maximum: 256 }),
    title: requireString(record.title, `${path}.title`, { maximum: 4096 }),
    provider: optionalString(record.provider ?? "unspecified", `${path}.provider`, 4096) || "unspecified",
    model: optionalString(record.model ?? "unspecified", `${path}.model`, 4096) || "unspecified",
    metadata: validateCanonicalMetadata(record.metadata ?? {}, { path: `${path}.metadata` }),
    contentHash: requireString(record.contentHash, `${path}.contentHash`, { maximum: 4096 }),
    createdAt: requireTimestamp(record.createdAt, `${path}.createdAt`)
  };
  if (record.capturedAt) validated.capturedAt = requireTimestamp(record.capturedAt, `${path}.capturedAt`);
  else delete validated.capturedAt;
  return validated;
}

export function validateGeneratedInfusionRecord(record, {
  index = 0,
  allowLegacyDefaults = true
} = {}) {
  const path = `generatedInfusions[${index}]`;
  requirePlainObject(record, path);
  const manifest = validateCanonicalMetadata(requirePlainObject(record.manifest, `${path}.manifest`), { path: `${path}.manifest` });
  const manifestSchemaVersion = requireString(manifest.schemaVersion, `${path}.manifest.schemaVersion`, { maximum: 256 });
  if (!manifestSchemaVersion.startsWith("context-lexicon.infusion/")) {
    fail(`Unsupported infusion manifest schema “${manifestSchemaVersion}”.`, `${path}.manifest.schemaVersion`);
  }
  manifest.schemaVersion = manifestSchemaVersion;
  if (isPersonalInfusion(record) && manifestSchemaVersion !== "context-lexicon.infusion/2.0") fail("Learner state requires a supported personalized manifest version.", `${path}.manifest.schemaVersion`);
  if (manifestSchemaVersion === "context-lexicon.infusion/2.0") {
    validatePersonalizedManifest(manifest);
    validatePersonalizedManifest(originalCanonicalRecord(record).manifest, { reproducible: true });
    if (record.output !== manifest.renderedOutput || JSON.stringify(record.selected?.map(n => n.nodeId)) !== JSON.stringify(manifest.personalization.selectedCanonicalIds)) fail("Saved learner output or selected identities differ from the manifest.", path);
  }
  const output = record.output === undefined && allowLegacyDefaults ? "" : record.output;
  if (typeof output !== "string") fail("A string is required.", `${path}.output`);
  if (output.length > GENERATED_INFUSION_LIMITS.maxOutputLength) {
    fail(`String exceeds ${GENERATED_INFUSION_LIMITS.maxOutputLength.toLocaleString()} characters.`, `${path}.output`);
  }
  const selectedValue = record.selected === undefined && allowLegacyDefaults ? [] : record.selected;
  const selectedInput = requireArray(selectedValue, `${path}.selected`, GENERATED_INFUSION_LIMITS.maxSelected);
  const selected = selectedInput.map((entry, selectedIndex) => {
    const selectedPath = `${path}.selected[${selectedIndex}]`;
    try {
      requirePlainObject(entry, selectedPath);
      inspectCanonicalJson(entry, selectedPath);
      return structuredClone(entry);
    } catch (error) {
      const errorPath = error.path ?? selectedPath;
      const prefix = `${errorPath}: `;
      fail(error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message, errorPath);
    }
  });
  return {
    id: requireString(record.id, `${path}.id`, { maximum: 512 }),
    output,
    manifest,
    selected,
    ...(record.canonicalResolution ? { canonicalResolution: validateCuration("canonical-resolution", record.canonicalResolution) } : {}),
    createdAt: requireTimestamp(record.createdAt, `${path}.createdAt`)
  };
}

export function validatePack(pack, { allowPersonalContext = false } = {}) {
  requirePlainObject(pack, "pack");
  inspectJsonShape(pack, "pack");
  if (!["context-lexicon.pack/1.0", "context-lexicon.pack/2.0"].includes(pack.schemaVersion)) {
    fail("Unsupported vocabulary pack schema version.", "pack.schemaVersion");
  }

  const warnings = [];
  const nodesInput = requireArray(pack.nodes, "pack.nodes", PACK_LIMITS.maxNodes);
  const edgesInput = requireArray(pack.edges, "pack.edges", PACK_LIMITS.maxEdges);
  const scaffoldsInput = requireArray(pack.scaffolds, "pack.scaffolds", PACK_LIMITS.maxScaffolds);
  const collectionsInput = requireArray(pack.collections, "pack.collections", PACK_LIMITS.maxCollections);
  const profilesInput = requireArray(pack.profiles, "pack.profiles", PACK_LIMITS.maxProfiles);
  const sourcesInput = requireArray(pack.sources ?? [], "pack.sources", PACK_LIMITS.maxSources);
  const infusionsInput = requireArray(pack.generatedInfusions ?? [], "pack.generatedInfusions", PACK_LIMITS.maxGeneratedInfusions);
  if (!allowPersonalContext && ((pack.scaffolds ?? []).some(isPersonalScaffold) || infusionsInput.some(isPersonalInfusion))) fail("Learner state requires a personal backup or an explicit context pack.", "pack.personalContext");

  const nodeIds = uniqueRecords(nodesInput, "nodes");
  uniqueRecords(edgesInput, "edges");
  uniqueRecords(scaffoldsInput, "scaffolds");
  uniqueRecords(collectionsInput, "collections");
  uniqueRecords(profilesInput, "profiles");
  const sourceIds = uniqueRecords(sourcesInput, "sources");
  uniqueRecords(infusionsInput, "generatedInfusions");

  const sources = sourcesInput.map((record, index) => validateSource(record, index, warnings));
  const nodes = nodesInput.map((record, index) => validateNode(record, index, sourceIds, warnings));
  const semanticKeys = new Set();
  const edges = edgesInput.map((record, index) => validateEdge(record, index, nodeIds, sourceIds, semanticKeys, warnings));
  const scaffolds = scaffoldsInput.map((record, index) => validateScaffold(record, index, nodeIds, sourceIds, warnings));
  const collections = collectionsInput.map((record, index) => validateCollection(record, index, nodeIds, sourceIds, warnings));
  const profiles = profilesInput.map((record, index) => validateProfile(record, index));
  const generatedInfusions = infusionsInput.map((record, index) => validateGeneratedInfusionRecord(record, { index }));
  if (allowPersonalContext) {
    const context = { scaffolds: scaffolds.filter(isPersonalScaffold), infusions: generatedInfusions.filter(isPersonalInfusion) };
    if (context.scaffolds.length > 1000 || context.infusions.length > 1000) fail("Personal context is bounded to 1,000 scaffolds and 1,000 saved infusions.", "pack.personalContext");
    requireContextReferences(context, nodes);
  }
  const curation = {};
  for (const [store, contract] of [["canonicalRedirects", "canonical-redirect"], ["canonicalAliases", "canonical-alias"], ["curationHistory", "canonical-curation-audit"]]) {
    const records = requireArray(pack[store] ?? [], `pack.${store}`, store === "curationHistory" ? 100000 : 25000);
    uniqueRecords(records, store);
    curation[store] = records.map(record => validateCuration(contract, record));
  }
  if (pack.schemaVersion === "context-lexicon.pack/1.0" && (CURATION_STORES.some(store => curation[store].length) || edges.some(edge => edge.status === "retired") || [...nodes, ...edges, ...sources, ...generatedInfusions].some(record => record.canonicalResolution))) fail("Curation records require graph pack 2.0.", "pack.schemaVersion");
  for (const record of [...nodes, ...edges, ...generatedInfusions, ...sources, ...curation.canonicalAliases, ...curation.canonicalRedirects]) if (record.canonicalResolution) originalCanonicalRecord(record);
  for (const redirect of curation.canonicalRedirects) {
    if (nodeIds.has(redirect.id) || redirect.originalNode.id !== redirect.id || new Set(redirect.destinationIds).size !== redirect.destinationIds.length || redirect.destinationIds.some(id => !nodeIds.has(id))) fail("Redirects require distinct retired IDs and exact live destinations.", "canonicalRedirects");
    if (redirect.kind === "merge" && redirect.destinationIds.length !== 1 || redirect.kind === "split" && redirect.destinationIds.length < 2) fail("Redirect cardinality does not match its operation.", "canonicalRedirects");
    validateNode(redirect.originalNode, 0, sourceIds, warnings);
  }
  const aliasKeys = new Set(), preferred = new Set();
  for (const alias of curation.canonicalAliases) {
    if (!nodeIds.has(alias.nodeId) || alias.sourceIds.some(id => !sourceIds.has(id))) fail("Alias provenance and canonical references must exist.", "canonicalAliases");
    const key = JSON.stringify([alias.nodeId, alias.language, alias.kind, normalizeLabel(alias.label)]);
    if (aliasKeys.has(key)) fail("Duplicate alias identity.", "canonicalAliases");
    aliasKeys.add(key);
    if (alias.preferred) {
      const preference = JSON.stringify([alias.nodeId, alias.language]);
      if (alias.status !== "accepted" || alias.reviewState !== "reviewed" || preferred.has(preference)) fail("Preferred labels require one reviewed accepted alias per node and language.", "canonicalAliases");
      preferred.add(preference);
    }
  }
  const historicalIds = new Set([...nodeIds, ...curation.canonicalRedirects.map(record => record.id)]);
  for (const audit of curation.curationHistory) {
    if ([...audit.sourceIds, ...audit.destinationIds].some(id => !historicalIds.has(id))) fail("Curation audit identities must be live or explicitly retired canonical nodes.", "curationHistory");
    if (audit.scope !== "graph" || audit.changes.some(row => !["nodes", "edges", "scaffolds", "collections", "profiles", "sources", "generatedInfusions", ...CURATION_STORES].includes(row.store))) fail("Graph curation history cannot contain personal record inventory.", "curationHistory");
    for (const edge of audit.edgeHistory) validateEdge(edge, 0, historicalIds, sourceIds, new Set(), warnings);
    for (const change of audit.recordHistory) for (const record of [change.before, change.after].filter(Boolean)) {
      if (record.id !== change.recordId) fail("Audit record identity does not match its history entry.", "curationHistory.recordHistory");
      if (change.store === "nodes") validateNode(record, 0, sourceIds, warnings);
      else if (change.store === "edges") validateEdge(record, 0, historicalIds, sourceIds, new Set(), warnings);
      else validateCuration("canonical-alias", record);
      if (record.canonicalResolution) originalCanonicalRecord(record);
    }
  }

  return {
    ...pack,
    schemaVersion: pack.schemaVersion,
    nodes,
    edges,
    scaffolds,
    collections,
    profiles,
    sources,
    generatedInfusions,
    ...(pack.schemaVersion === "context-lexicon.pack/2.0" ? curation : {}),
    validation: {
      validatedAt: new Date().toISOString(),
      warnings,
      counts: {
        nodes: nodes.length,
        edges: edges.length,
        scaffolds: scaffolds.length,
        collections: collections.length,
        profiles: profiles.length,
        sources: sources.length,
        generatedInfusions: generatedInfusions.length
      }
    }
  };
}
import { isPersonalInfusion, isPersonalScaffold, validatePersonalizedManifest } from "../domain/personalization.js";
import { validateLearnerScaffold, requireContextReferences } from "../domain/contextState.js";
