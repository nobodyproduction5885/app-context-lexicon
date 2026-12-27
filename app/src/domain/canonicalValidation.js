import { RELATION_TYPES } from "./model.js";
import { deriveLexicalFeatures } from "./normalize.js";

export const CANONICAL_VALIDATION_LIMITS = Object.freeze({
  maxStringLength: 1_000_000,
  maxListEntries: 25_000,
  maxListStringLength: 512,
  maxRuleDepth: 16,
  maxRuleNodes: 512,
  maxGraphDepth: 64,
  maxCountFeature: 1_000_000
});

export const CANONICAL_NODE_FIELDS = Object.freeze([
  "id",
  "canonicalLabel",
  "normalizedLabel",
  "kind",
  "description",
  "language",
  "tags",
  "confidence",
  "features",
  "metadata",
  "status",
  "sourceIds",
  "createdAt",
  "updatedAt",
  "canonicalResolution"
]);

export const RULE_OPERATORS = new Set(["all", "any", "not", "compare", "tag", "relatedTo"]);
export const RULE_COMPARATORS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "includes", "startsWith", "endsWith", "in"]);
export const RULE_FIELDS = new Set([
  "canonicalLabel", "kind", "language", "features.letterCount", "features.characterCount",
  "features.wordCount", "features.tokenEstimate", "features.syllableCount", "features.technicality",
  "features.rarity", "features.specificity", "features.ambiguity", "features.academicRegister",
  "features.prefixes", "features.suffixes",
  "glossary.hasDefinition", "glossary.personalTags", "learning.selfLevel", "learning.evidenceStatus",
  "learning.testedMastery", "learning.currentReadiness", "learning.currentLevel", "learning.freshness",
  "learning.lastPracticedAt", "learning.nextPracticeAt"
]);

const COUNT_FEATURES = new Set(["letterCount", "characterCount", "wordCount", "tokenEstimate", "syllableCount"]);
const SCORE_FEATURES = new Set(["syllableConfidence", "technicality", "rarity", "specificity", "ambiguity", "academicRegister"]);
const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);
export const RELATION_TYPE_EXTENSION_PATTERN = "^X_[A-Z0-9_:]+$";
const RELATION_TYPE_EXTENSION = new RegExp(RELATION_TYPE_EXTENSION_PATTERN);
const LEGACY_OMIT = Symbol("legacy-omit");

export class CanonicalValidationError extends Error {
  constructor(message, path = null, code = "INVALID_CANONICAL_VALUE") {
    super(path ? `${path}: ${message}` : message);
    this.name = "CanonicalValidationError";
    this.path = path;
    this.code = code;
  }
}

function fail(message, path, code) {
  throw new CanonicalValidationError(message, path, code);
}

export function isPlainJsonObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function inspectCanonicalJson(value, path = "value", state = { entries: 0 }, depth = 0) {
  if (depth > 32) fail("Object nesting exceeds 32.", path, "OBJECT_DEPTH_LIMIT");
  const kind = typeof value;
  if (value === null || kind === "boolean") return value;
  if (kind === "string") {
    if (value.length > CANONICAL_VALIDATION_LIMITS.maxStringLength) {
      fail(`String exceeds ${CANONICAL_VALIDATION_LIMITS.maxStringLength.toLocaleString()} characters.`, path, "STRING_LIMIT");
    }
    return value;
  }
  if (kind === "number") {
    if (!Number.isFinite(value)) fail("A finite JSON number is required.", path, "INVALID_NUMBER");
    return value;
  }
  if (kind !== "object") fail(`JSON cannot contain ${kind}.`, path, "INVALID_JSON_VALUE");
  if (!Array.isArray(value) && !isPlainJsonObject(value)) fail("A plain JSON object or array is required.", path, "INVALID_JSON_SHAPE");

  const active = state.active ??= new WeakSet();
  if (active.has(value)) fail("Circular JSON values are not allowed.", path, "CIRCULAR_JSON");
  active.add(value);
  try {
    const ownKeys = Reflect.ownKeys(value);
    for (const key of ownKeys) {
      if (typeof key === "symbol") fail("Symbol-keyed properties are not allowed.", path, "SYMBOL_KEY");
    }
    if (Array.isArray(value)) {
      const allowedKeys = new Set(["length", ...Array.from({ length: value.length }, (_, index) => String(index))]);
      for (const key of ownKeys) {
        if (!allowedKeys.has(key)) fail(`Array property “${key}” is not a JSON array index.`, `${path}.${key}`, "INVALID_ARRAY_PROPERTY");
      }
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) fail("Sparse arrays are not allowed.", `${path}[${index}]`, "SPARSE_ARRAY");
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor?.enumerable || descriptor.get || descriptor.set) fail("JSON array entries must be enumerable data properties.", `${path}[${index}]`, "INVALID_JSON_PROPERTY");
        state.entries += 1;
        if (state.entries > 1_000_000) fail("Object graph exceeds 1,000,000 entries.", path, "OBJECT_ENTRY_LIMIT");
        inspectCanonicalJson(value[index], `${path}[${index}]`, state, depth + 1);
      }
    } else {
      for (const key of ownKeys) {
        state.entries += 1;
        if (state.entries > 1_000_000) fail("Object graph exceeds 1,000,000 entries.", path, "OBJECT_ENTRY_LIMIT");
        if (DANGEROUS_KEYS.has(key)) fail(`Unsafe object key “${key}” is not allowed.`, `${path}.${key}`, "UNSAFE_OBJECT_KEY");
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor?.enumerable || descriptor.get || descriptor.set) fail("JSON object entries must be enumerable data properties.", `${path}.${key}`, "INVALID_JSON_PROPERTY");
        inspectCanonicalJson(value[key], `${path}.${key}`, state, depth + 1);
      }
    }
  } finally {
    active.delete(value);
  }
  return value;
}

function copyInspectedJson(value) {
  if (Array.isArray(value)) return value.map(copyInspectedJson);
  if (isPlainJsonObject(value)) {
    const copy = {};
    for (const key of Object.keys(value)) copy[key] = copyInspectedJson(value[key]);
    return copy;
  }
  return value;
}

export function validateAndCopyCanonicalJson(value, { path = "value" } = {}) {
  inspectCanonicalJson(value, path);
  return copyInspectedJson(value);
}

export function validateCanonicalMetadata(value, { path = "metadata" } = {}) {
  if (!isPlainJsonObject(value)) fail("A plain JSON object is required.", path, "INVALID_METADATA");
  return validateAndCopyCanonicalJson(value, { path });
}

function recordLegacyRemoval(stats, category = "removedValues") {
  stats.removedValues = (stats.removedValues ?? 0) + 1;
  stats[category] = (stats[category] ?? 0) + 1;
}

function sanitizeLegacyJsonValue(value, path, state, depth) {
  if (depth > 32) {
    recordLegacyRemoval(state.stats, "excessiveValues");
    return LEGACY_OMIT;
  }
  const kind = typeof value;
  if (value === null || kind === "boolean") return value;
  if (kind === "string") {
    if (value.length <= CANONICAL_VALIDATION_LIMITS.maxStringLength) return value;
    recordLegacyRemoval(state.stats, "excessiveValues");
    return LEGACY_OMIT;
  }
  if (kind === "number") {
    if (Number.isFinite(value)) return value;
    recordLegacyRemoval(state.stats, "nonJsonValues");
    return LEGACY_OMIT;
  }
  if (kind !== "object" || (!Array.isArray(value) && !isPlainJsonObject(value))) {
    recordLegacyRemoval(state.stats, "nonJsonValues");
    return LEGACY_OMIT;
  }
  if (state.active.has(value)) {
    recordLegacyRemoval(state.stats, "circularValues");
    return LEGACY_OMIT;
  }
  state.active.add(value);
  try {
    const ownKeys = Reflect.ownKeys(value);
    if (Array.isArray(value)) {
      const result = [];
      for (const key of ownKeys) {
        if (typeof key === "symbol" || (key !== "length" && !/^\d+$/.test(key))) {
          recordLegacyRemoval(state.stats, typeof key === "symbol" ? "symbolKeys" : "invalidProperties");
        }
      }
      for (let index = 0; index < value.length; index += 1) {
        state.entries += 1;
        if (state.entries > 1_000_000) {
          recordLegacyRemoval(state.stats, "excessiveValues");
          continue;
        }
        if (!Object.hasOwn(value, index)) {
          recordLegacyRemoval(state.stats, "arrayEntries");
          continue;
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor?.enumerable || descriptor.get || descriptor.set) {
          recordLegacyRemoval(state.stats, "invalidProperties");
          continue;
        }
        const child = sanitizeLegacyJsonValue(value[index], `${path}[${index}]`, state, depth + 1);
        if (child === LEGACY_OMIT) {
          state.stats.arrayEntries = (state.stats.arrayEntries ?? 0) + 1;
          continue;
        }
        result.push(child);
      }
      return result;
    }
    const result = {};
    for (const key of ownKeys) {
      state.entries += 1;
      if (state.entries > 1_000_000) {
        recordLegacyRemoval(state.stats, "excessiveValues");
        continue;
      }
      if (typeof key === "symbol") {
        recordLegacyRemoval(state.stats, "symbolKeys");
        continue;
      }
      if (DANGEROUS_KEYS.has(key)) {
        recordLegacyRemoval(state.stats, "dangerousKeys");
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || descriptor.get || descriptor.set) {
        recordLegacyRemoval(state.stats, "invalidProperties");
        continue;
      }
      const child = sanitizeLegacyJsonValue(value[key], `${path}.${key}`, state, depth + 1);
      if (child !== LEGACY_OMIT) result[key] = child;
    }
    return result;
  } finally {
    state.active.delete(value);
  }
}

export function sanitizeLegacyCanonicalJson(value, { path = "value", stats = {} } = {}) {
  const result = sanitizeLegacyJsonValue(value, path, { active: new WeakSet(), entries: 0, stats }, 0);
  return { value: result === LEGACY_OMIT ? undefined : result, stats };
}

export function sanitizeLegacyMetadata(value, { path = "metadata", stats = {} } = {}) {
  const result = sanitizeLegacyCanonicalJson(value, { path, stats }).value;
  if (!isPlainJsonObject(result)) {
    if (value !== undefined && value !== null) recordLegacyRemoval(stats, "metadataRoots");
    return { value: {}, stats };
  }
  return { value: result, stats };
}

function finiteNumber(value, path, minimum, maximum) {
  if (typeof value !== "number" || !Number.isFinite(value)) fail("A finite number is required.", path, "INVALID_NUMBER");
  if (value < minimum || value > maximum) fail(`Number must be within ${minimum}–${maximum}.`, path, "NUMBER_OUT_OF_RANGE");
  return value;
}

function finiteInteger(value, path, minimum, maximum) {
  const number = finiteNumber(value, path, minimum, maximum);
  if (!Number.isInteger(number)) fail("An integer is required.", path, "INVALID_INTEGER");
  return number;
}

export function isSupportedRelationType(value) {
  return RELATION_TYPES.includes(value) || RELATION_TYPE_EXTENSION.test(value);
}

export function projectCanonicalNode(record = {}, overrides = {}) {
  const source = { ...record, ...overrides };
  return Object.fromEntries(CANONICAL_NODE_FIELDS
    .filter((field) => Object.hasOwn(source, field) && source[field] !== undefined)
    .map((field) => [field, source[field]]));
}

function boundedStringList(value, path, onWarning) {
  if (!Array.isArray(value)) fail("An array of strings is required.", path, "INVALID_STRING_LIST");
  if (value.length > CANONICAL_VALIDATION_LIMITS.maxListEntries) fail(`Array exceeds ${CANONICAL_VALIDATION_LIMITS.maxListEntries.toLocaleString()} entries.`, path, "STRING_LIST_LIMIT");
  const result = [];
  const seen = new Set();
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "string" || !entry.trim()) fail("A nonempty string is required.", `${path}[${index}]`, "INVALID_STRING_LIST_ENTRY");
    const text = entry.trim();
    if (text.length > CANONICAL_VALIDATION_LIMITS.maxListStringLength) fail(`String exceeds ${CANONICAL_VALIDATION_LIMITS.maxListStringLength} characters.`, `${path}[${index}]`, "STRING_LIMIT");
    if (seen.has(text)) {
      onWarning?.({ severity: "warning", code: "DUPLICATE_LIST_ENTRY", message: `Duplicate value “${text}” was removed.`, path: `${path}[${index}]` });
      continue;
    }
    seen.add(text);
    result.push(text);
  }
  return result;
}

export function validateLexicalFeatures(label, value = {}, { path = "features", onWarning = null } = {}) {
  if (!isPlainJsonObject(value)) fail("A plain JSON object is required.", path, "INVALID_FEATURES");
  const cleanValue = validateAndCopyCanonicalJson(value, { path });
  const overrides = {};
  for (const key of COUNT_FEATURES) {
    if (cleanValue[key] !== undefined) overrides[key] = finiteInteger(cleanValue[key], `${path}.${key}`, 0, CANONICAL_VALIDATION_LIMITS.maxCountFeature);
  }
  for (const key of SCORE_FEATURES) {
    if (cleanValue[key] !== undefined) overrides[key] = finiteNumber(cleanValue[key], `${path}.${key}`, 0, 1);
  }
  if (cleanValue.prefixes !== undefined) overrides.prefixes = boundedStringList(cleanValue.prefixes, `${path}.prefixes`, onWarning);
  if (cleanValue.suffixes !== undefined) overrides.suffixes = boundedStringList(cleanValue.suffixes, `${path}.suffixes`, onWarning);
  if (cleanValue.syllableMethod !== undefined) {
    if (typeof cleanValue.syllableMethod !== "string") fail("A string is required.", `${path}.syllableMethod`, "INVALID_STRING");
    if (cleanValue.syllableMethod.length > 256) fail("String exceeds 256 characters.", `${path}.syllableMethod`, "STRING_LIMIT");
    overrides.syllableMethod = cleanValue.syllableMethod;
  }
  return { ...cleanValue, ...deriveLexicalFeatures(label, overrides) };
}

export function sanitizeLegacyLexicalFeatures(label, value = {}, { path = "features", stats = {} } = {}) {
  const sanitized = sanitizeLegacyCanonicalJson(value, { path, stats }).value;
  const clean = isPlainJsonObject(sanitized) ? sanitized : {};
  if (!isPlainJsonObject(sanitized) && value !== undefined && value !== null) recordLegacyRemoval(stats, "featureRoots");
  const overrides = {};
  const extensions = {};
  const known = new Set([...COUNT_FEATURES, ...SCORE_FEATURES, "prefixes", "suffixes", "syllableMethod"]);
  for (const [key, entry] of Object.entries(clean)) if (!known.has(key)) extensions[key] = entry;
  for (const key of COUNT_FEATURES) {
    if (!Object.hasOwn(clean, key)) {
      if (isPlainJsonObject(value) && Object.hasOwn(value, key)) stats.regeneratedFeatures = (stats.regeneratedFeatures ?? 0) + 1;
      continue;
    }
    try {
      overrides[key] = finiteInteger(clean[key], `${path}.${key}`, 0, CANONICAL_VALIDATION_LIMITS.maxCountFeature);
    } catch {
      stats.regeneratedFeatures = (stats.regeneratedFeatures ?? 0) + 1;
      recordLegacyRemoval(stats, "invalidFeatureValues");
    }
  }
  for (const key of SCORE_FEATURES) {
    if (!Object.hasOwn(clean, key)) {
      if (isPlainJsonObject(value) && Object.hasOwn(value, key)) stats.regeneratedFeatures = (stats.regeneratedFeatures ?? 0) + 1;
      continue;
    }
    try {
      overrides[key] = finiteNumber(clean[key], `${path}.${key}`, 0, 1);
    } catch {
      stats.regeneratedFeatures = (stats.regeneratedFeatures ?? 0) + 1;
      recordLegacyRemoval(stats, "invalidFeatureValues");
    }
  }
  for (const key of ["prefixes", "suffixes"]) {
    if (!Object.hasOwn(clean, key)) continue;
    if (!Array.isArray(clean[key])) {
      recordLegacyRemoval(stats, "invalidFeatureValues");
      stats.regeneratedFeatures = (stats.regeneratedFeatures ?? 0) + 1;
      continue;
    }
    const seen = new Set();
    overrides[key] = clean[key].flatMap((entry) => {
      if (typeof entry !== "string" || !entry.trim() || entry.trim().length > CANONICAL_VALIDATION_LIMITS.maxListStringLength || seen.has(entry.trim())) {
        recordLegacyRemoval(stats, "invalidFeatureValues");
        return [];
      }
      seen.add(entry.trim());
      return [entry.trim()];
    });
  }
  if (Object.hasOwn(clean, "syllableMethod")) {
    if (typeof clean.syllableMethod === "string" && clean.syllableMethod.length <= 256) overrides.syllableMethod = clean.syllableMethod;
    else {
      recordLegacyRemoval(stats, "invalidFeatureValues");
      stats.regeneratedFeatures = (stats.regeneratedFeatures ?? 0) + 1;
    }
  }
  return { value: { ...extensions, ...deriveLexicalFeatures(label, overrides) }, stats };
}

function requiredString(value, path, maximum = 512) {
  if (typeof value !== "string" || !value.trim()) fail("A nonempty string is required.", path, "INVALID_STRING");
  const text = value.trim();
  if (text.length > maximum) fail(`String exceeds ${maximum} characters.`, path, "STRING_LIMIT");
  return text;
}

function validateRuleValue(value, path) {
  if (value === undefined) fail("A comparison value is required.", path, "MISSING_RULE_VALUE");
  return validateAndCopyCanonicalJson(value, { path });
}

export function validateScaffoldRule(rule, {
  path = "rule",
  resolveNodeReference = null,
  state = { nodes: 0 },
  depth = 0
} = {}) {
  if (!isPlainJsonObject(rule)) fail("A plain JSON object is required.", path, "INVALID_SCAFFOLD_RULE");
  const cleanRule = validateAndCopyCanonicalJson(rule, { path });
  rule = cleanRule;
  state.nodes += 1;
  if (state.nodes > CANONICAL_VALIDATION_LIMITS.maxRuleNodes) fail(`Rule tree exceeds ${CANONICAL_VALIDATION_LIMITS.maxRuleNodes} nodes.`, path, "RULE_NODE_LIMIT");
  if (depth > CANONICAL_VALIDATION_LIMITS.maxRuleDepth) fail(`Rule nesting exceeds ${CANONICAL_VALIDATION_LIMITS.maxRuleDepth}.`, path, "RULE_DEPTH_LIMIT");
  const op = requiredString(rule.op, `${path}.op`, 32);
  if (!RULE_OPERATORS.has(op)) fail(`Unsupported rule operator “${op}”.`, `${path}.op`, "UNSUPPORTED_RULE_OPERATOR");

  if (op === "all" || op === "any") {
    if (!Array.isArray(rule.rules)) fail(`${op} requires a rules array.`, `${path}.rules`, "INVALID_RULE_CHILDREN");
    return { ...rule, op, rules: rule.rules.map((child, index) => validateScaffoldRule(child, { path: `${path}.rules[${index}]`, resolveNodeReference, state, depth: depth + 1 })) };
  }
  if (op === "not") {
    if (!isPlainJsonObject(rule.rule) || rule.rules !== undefined) fail("not requires exactly one child rule in rule.", `${path}.rule`, "INVALID_NOT_RULE");
    return { ...rule, op, rule: validateScaffoldRule(rule.rule, { path: `${path}.rule`, resolveNodeReference, state, depth: depth + 1 }) };
  }
  if (op === "compare") {
    const field = requiredString(rule.field, `${path}.field`, 128);
    const comparator = requiredString(rule.comparator, `${path}.comparator`, 32);
    if (!RULE_FIELDS.has(field)) fail(`Unsupported comparison field “${field}”.`, `${path}.field`, "UNSUPPORTED_RULE_FIELD");
    if (!RULE_COMPARATORS.has(comparator)) fail(`Unsupported comparator “${comparator}”.`, `${path}.comparator`, "UNSUPPORTED_RULE_COMPARATOR");
    return { ...rule, op, field, comparator, value: validateRuleValue(rule.value, `${path}.value`) };
  }
  if (op === "tag") return { ...rule, op, value: requiredString(rule.value, `${path}.value`) };

  const rawNodeId = requiredString(rule.nodeId, `${path}.nodeId`);
  const nodeId = resolveNodeReference ? resolveNodeReference(rawNodeId, `${path}.nodeId`) : rawNodeId;
  const relationTypes = rule.relationTypes === null || rule.relationTypes === undefined
    ? rule.relationTypes
    : boundedStringList(rule.relationTypes, `${path}.relationTypes`);
  for (const [index, relationType] of (relationTypes ?? []).entries()) {
    if (!isSupportedRelationType(relationType)) fail(`Unknown relationship “${relationType}”.`, `${path}.relationTypes[${index}]`, "UNKNOWN_RELATIONSHIP");
  }
  const validated = {
    ...rule,
    op,
    nodeId,
    maxDepth: rule.maxDepth === undefined ? 2 : finiteInteger(rule.maxDepth, `${path}.maxDepth`, 0, CANONICAL_VALIDATION_LIMITS.maxGraphDepth),
    minimumConfidence: rule.minimumConfidence === undefined ? 0 : finiteNumber(rule.minimumConfidence, `${path}.minimumConfidence`, 0, 1)
  };
  if (relationTypes === undefined) delete validated.relationTypes;
  else validated.relationTypes = relationTypes;
  return validated;
}
