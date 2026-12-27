import { createId, nowIso, NODE_KINDS, RELATION_TYPES, SCHEMA_VERSION } from "./model.js";
import { clamp, deriveLexicalFeatures, inferNodeKind, normalizeLabel } from "./normalize.js";
import {
  CanonicalValidationError,
  isPlainJsonObject,
  isSupportedRelationType,
  projectCanonicalNode,
  validateCanonicalMetadata,
  validateLexicalFeatures,
  validateScaffoldRule
} from "./canonicalValidation.js";

const PACK_SCHEMA_PREFIX = "context-lexicon.pack/";
const STRUCTURED_SOURCE_FIELDS = ["kind", "provider", "model", "title", "capturedAt"];
const DECISION_ACTIONS = new Set(["create", "reuse", "skip"]);
const SCAFFOLD_MODES = new Set(["live", "cached", "snapshot", "hybrid"]);

export class ImportIntegrityError extends Error {
  constructor(message, diagnostics = []) {
    super(message);
    this.name = "ImportIntegrityError";
    this.diagnostics = diagnostics;
  }
}

export function isPlainObject(value) {
  return isPlainJsonObject(value);
}

function canonicalDiagnostic(draft, error, fallbackPath) {
  const path = error instanceof CanonicalValidationError ? error.path : fallbackPath;
  diagnostic(draft, "error", error?.code ?? "INVALID_CANONICAL_VALUE", error?.message ?? "Canonical validation failed.", path);
}

function diagnostic(draft, severity, code, message, path = null) {
  draft.diagnostics.push({ severity, code, message, ...(path ? { path } : {}) });
}

function emptyStructuredDraft(format, raw) {
  return {
    schemaVersion: SCHEMA_VERSION,
    format,
    source: {
      kind: "paste",
      provider: "unspecified",
      model: "unspecified",
      capturedAt: nowIso(),
      raw: String(raw ?? ""),
      metadata: {}
    },
    candidateNodes: [],
    candidateEdges: [],
    candidateScaffolds: [],
    candidateCollections: [],
    diagnostics: []
  };
}

function sanitizeMetadata(value, draft, path) {
  if (value === null || value === undefined) return {};
  try {
    return validateCanonicalMetadata(value, { path });
  } catch (error) {
    canonicalDiagnostic(draft, error, path);
    return {};
  }
}

function stringArray(value, draft, path, options = {}) {
  if (value === null || value === undefined) return [];
  if (typeof value === "string" && options.splitString) {
    diagnostic(draft, "warning", "NORMALIZED_STRING_LIST", `${path} was a string and was normalized to a list.`, path);
    return [...new Set(value.split(/[;,|]/).map((entry) => entry.trim()).filter(Boolean))];
  }
  if (!Array.isArray(value)) {
    diagnostic(draft, "error", "INVALID_STRING_LIST", `${path} must be an array of strings.`, path);
    return [];
  }
  const result = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "string" || !entry.trim()) {
      diagnostic(draft, "warning", "INVALID_STRING_LIST_ENTRY", `${path}[${index}] was not a nonempty string and was skipped.`, `${path}[${index}]`);
      continue;
    }
    result.push(entry.trim());
  }
  return [...new Set(result)];
}

function numeric(value, fallback, draft, path, { minimum = 0, maximum = 1 } = {}) {
  if (value === null || value === undefined || value === "") return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) {
    diagnostic(draft, "warning", "INVALID_NUMBER", `${path} must be finite; the default was used.`, path);
    return fallback;
  }
  if (number < minimum || number > maximum) {
    diagnostic(draft, "warning", "CLAMPED_NUMBER", `${path} was clamped to the supported range ${minimum}–${maximum}.`, path);
  }
  return Math.min(maximum, Math.max(minimum, number));
}

function normalizeSource(draft, value, path = "source") {
  if (value === null || value === undefined) return;
  if (!isPlainObject(value)) {
    diagnostic(draft, "error", "INVALID_SOURCE", `${path} must be a plain JSON object.`, path);
    return;
  }
  for (const field of STRUCTURED_SOURCE_FIELDS) {
    if (value[field] === null || value[field] === undefined) continue;
    if (typeof value[field] !== "string") {
      diagnostic(draft, "warning", "INVALID_SOURCE_FIELD", `${path}.${field} must be a string and was ignored.`, `${path}.${field}`);
      continue;
    }
    const text = value[field].trim();
    if (text) draft.source[field] = text;
  }
  draft.source.metadata = {
    ...(draft.source.metadata ?? {}),
    ...sanitizeMetadata(value.metadata ?? value.captureMetadata, draft, `${path}.metadata`)
  };
}

function candidateNodeFromEntry(entry, draft, path) {
  const value = typeof entry === "string" ? { label: entry } : entry;
  if (!isPlainObject(value)) {
    diagnostic(draft, "warning", "INVALID_NODE_RECORD", `${path} must be a string or plain JSON object and was skipped.`, path);
    return null;
  }
  const labelValue = value.canonicalLabel ?? value.label ?? value.term ?? value.name;
  if (typeof labelValue !== "string" || !labelValue.trim()) {
    diagnostic(draft, "warning", "NODE_WITHOUT_LABEL", `${path} has no recognized nonempty label and was skipped.`, path);
    return null;
  }
  const canonicalLabel = labelValue.trim();
  const featuresInput = value.features ?? value.attributes ?? {};
  let features = deriveLexicalFeatures(canonicalLabel);
  try {
    features = validateLexicalFeatures(canonicalLabel, featuresInput, {
      path: `${path}.features`,
      onWarning: (item) => draft.diagnostics.push(item)
    });
  } catch (error) {
    canonicalDiagnostic(draft, error, `${path}.features`);
  }
  const explicitKind = typeof value.kind === "string" && normalizeLabel(value.kind) !== "node"
    ? value.kind.trim()
    : null;
  const externalIdValue = value.externalId ?? value.id;
  const hasExplicitIdentity = typeof externalIdValue === "string" && Boolean(externalIdValue.trim());
  const externalId = hasExplicitIdentity ? externalIdValue.trim() : null;
  const tempId = externalId ?? createId("candidate");
  return {
    tempId,
    externalId,
    identityKind: hasExplicitIdentity ? "explicit" : typeof entry === "string" ? "implicit-text" : "generated",
    importPath: path,
    canonicalLabel,
    normalizedLabel: normalizeLabel(canonicalLabel),
    kind: inferNodeKind(canonicalLabel, explicitKind),
    description: typeof value.description === "string" ? value.description : "",
    language: typeof value.language === "string" && value.language.trim() ? value.language.trim() : "en",
    tags: stringArray(value.tags ?? value.category ?? value.domain, draft, `${path}.tags`, { splitString: true }),
    status: "candidate",
    confidence: numeric(value.confidence, 0.72, draft, `${path}.confidence`),
    features,
    metadata: sanitizeMetadata(value.metadata, draft, `${path}.metadata`)
  };
}

function normalizeRelationshipName(value) {
  return String(value ?? "RELATED_TO")
    .trim()
    .replace(/[\s-]+/g, "_")
    .replace(/[^A-Za-z0-9_:]/g, "")
    .toUpperCase() || "RELATED_TO";
}

function candidateEdgeFromEntry(entry, draft, path) {
  if (!isPlainObject(entry)) {
    diagnostic(draft, "warning", "INVALID_EDGE_RECORD", `${path} must be a plain JSON object and was skipped.`, path);
    return null;
  }
  const sourceValue = entry.source ?? entry.sourceId ?? entry.sourceNodeId;
  const targetValue = entry.target ?? entry.targetId ?? entry.targetNodeId;
  if (typeof sourceValue !== "string" || !sourceValue.trim() || typeof targetValue !== "string" || !targetValue.trim()) {
    diagnostic(draft, "warning", "EDGE_ENDPOINT", `${path} requires nonempty string source and target references.`, path);
    return null;
  }
  const relationType = normalizeRelationshipName(entry.relationType ?? entry.type ?? entry.relationship ?? "RELATED_TO");
  const weightValue = Number(entry.weight ?? 1);
  return {
    tempId: typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : createId("candidate-edge"),
    sourceRef: sourceValue.trim(),
    targetRef: targetValue.trim(),
    relationType,
    confidence: numeric(entry.confidence, 0.72, draft, `${path}.confidence`),
    weight: Number.isFinite(weightValue) && weightValue >= 0 ? weightValue : 1,
    status: "candidate",
    metadata: sanitizeMetadata(entry.metadata, draft, `${path}.metadata`)
  };
}

function candidateScaffoldFromEntry(entry, draft, path) {
  if (!isPlainObject(entry)) {
    diagnostic(draft, "warning", "INVALID_SCAFFOLD_RECORD", `${path} must be a plain JSON object and was skipped.`, path);
    return null;
  }
  const nameValue = entry.name ?? entry.label;
  if (typeof nameValue !== "string" || !nameValue.trim()) {
    diagnostic(draft, "warning", "SCAFFOLD_WITHOUT_NAME", `${path} requires a nonempty name and was skipped.`, path);
    return null;
  }
  const rule = entry.rule ?? { op: "all", rules: [] };
  let validatedRule = { op: "all", rules: [] };
  try {
    validatedRule = validateScaffoldRule(rule, { path: `${path}.rule` });
  } catch (error) {
    canonicalDiagnostic(draft, error, `${path}.rule`);
  }
  const mode = SCAFFOLD_MODES.has(entry.mode) ? entry.mode : "live";
  if (entry.mode !== undefined && mode !== entry.mode) {
    diagnostic(draft, "warning", "UNKNOWN_SCAFFOLD_MODE", `${path}.mode was normalized to “live”.`, `${path}.mode`);
  }
  return {
    tempId: typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : createId("scaffold-candidate"),
    name: nameValue.trim(),
    description: typeof entry.description === "string" ? entry.description : "",
    rule: validatedRule,
    mode,
    pinnedIncludes: stringArray(entry.pinnedIncludes, draft, `${path}.pinnedIncludes`),
    pinnedExcludes: stringArray(entry.pinnedExcludes, draft, `${path}.pinnedExcludes`),
    metadata: sanitizeMetadata(entry.metadata, draft, `${path}.metadata`)
  };
}

function candidateCollectionFromEntry(entry, draft, path) {
  if (!isPlainObject(entry)) {
    diagnostic(draft, "warning", "INVALID_COLLECTION_RECORD", `${path} must be a plain JSON object and was skipped.`, path);
    return null;
  }
  const nameValue = entry.name ?? entry.label;
  if (typeof nameValue !== "string" || !nameValue.trim()) {
    diagnostic(draft, "warning", "COLLECTION_WITHOUT_NAME", `${path} requires a nonempty name and was skipped.`, path);
    return null;
  }
  return {
    tempId: typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : createId("collection-candidate"),
    name: nameValue.trim(),
    description: typeof entry.description === "string" ? entry.description : "",
    memberRefs: stringArray(entry.memberRefs ?? entry.members ?? entry.memberNodeIds, draft, `${path}.memberRefs`),
    metadata: sanitizeMetadata(entry.metadata, draft, `${path}.metadata`)
  };
}

function requireArray(value, draft, path) {
  if (value === undefined) return null;
  if (!Array.isArray(value)) {
    diagnostic(draft, "error", "INVALID_RECORD_ARRAY", `${path} must be an array.`, path);
    return [];
  }
  return value;
}

function parseStructuredValue(value, draft, path) {
  if (typeof value === "string") {
    const node = candidateNodeFromEntry(value, draft, path);
    if (node) draft.candidateNodes.push(node);
    return;
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    diagnostic(draft, "error", "UNSUPPORTED_JSON_SCALAR", `${path} is a valid JSON scalar but is not an importable lexical object.`, path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => parseStructuredValue(entry, draft, `${path}[${index}]`));
    return;
  }
  if (!isPlainObject(value)) {
    diagnostic(draft, "error", "UNSUPPORTED_JSON_VALUE", `${path} must be JSON data composed of plain objects and arrays.`, path);
    return;
  }

  if (typeof value.schemaVersion === "string" && value.schemaVersion.startsWith(PACK_SCHEMA_PREFIX)) {
    diagnostic(
      draft,
      "error",
      "PACK_IMPORT_REQUIRES_PACKS_WORKSPACE",
      "A complete vocabulary pack cannot be flattened through Import Studio. Use Packs & Data so it can be fully validated before replacement.",
      `${path}.schemaVersion`
    );
    return;
  }

  normalizeSource(draft, value.source, `${path}.source`);
  const recordType = normalizeLabel(value.recordType ?? value.entityType ?? value.type ?? value.kind);
  if (recordType === "edge") {
    const edge = candidateEdgeFromEntry(value, draft, path);
    if (edge) draft.candidateEdges.push(edge);
    return;
  }
  if (recordType === "scaffold") {
    const scaffold = candidateScaffoldFromEntry(value, draft, path);
    if (scaffold) draft.candidateScaffolds.push(scaffold);
    return;
  }
  if (recordType === "collection") {
    const collection = candidateCollectionFromEntry(value, draft, path);
    if (collection) draft.candidateCollections.push(collection);
    return;
  }
  if (recordType === "node") {
    const node = candidateNodeFromEntry(value, draft, path);
    if (node) draft.candidateNodes.push(node);
    return;
  }

  let recognized = false;
  const terms = requireArray(value.terms, draft, `${path}.terms`);
  if (terms) {
    recognized = true;
    terms.forEach((entry, index) => {
      const node = candidateNodeFromEntry(entry, draft, `${path}.terms[${index}]`);
      if (node) draft.candidateNodes.push(node);
    });
  }
  const nodes = requireArray(value.nodes, draft, `${path}.nodes`);
  if (nodes) {
    recognized = true;
    nodes.forEach((entry, index) => {
      const node = candidateNodeFromEntry(entry, draft, `${path}.nodes[${index}]`);
      if (node) draft.candidateNodes.push(node);
    });
  }
  const edges = requireArray(value.edges, draft, `${path}.edges`);
  if (edges) {
    recognized = true;
    edges.forEach((entry, index) => {
      const edge = candidateEdgeFromEntry(entry, draft, `${path}.edges[${index}]`);
      if (edge) draft.candidateEdges.push(edge);
    });
  }
  const scaffolds = requireArray(value.scaffolds, draft, `${path}.scaffolds`);
  if (scaffolds) {
    recognized = true;
    scaffolds.forEach((entry, index) => {
      const scaffold = candidateScaffoldFromEntry(entry, draft, `${path}.scaffolds[${index}]`);
      if (scaffold) draft.candidateScaffolds.push(scaffold);
    });
  }
  const collections = requireArray(value.collections, draft, `${path}.collections`);
  if (collections) {
    recognized = true;
    collections.forEach((entry, index) => {
      const collection = candidateCollectionFromEntry(entry, draft, `${path}.collections[${index}]`);
      if (collection) draft.candidateCollections.push(collection);
    });
  }

  if (!recognized) {
    const node = candidateNodeFromEntry(value, draft, path);
    if (node) draft.candidateNodes.push(node);
    else diagnostic(draft, "error", "UNSUPPORTED_JSON_OBJECT", `${path} does not match a supported node, edge, scaffold, collection, or graph document.`, path);
  }
}

export function parseStructuredImport(raw, format = "json") {
  const text = String(raw ?? "");
  const draft = emptyStructuredDraft(format, text);
  if (format === "jsonl") {
    for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        parseStructuredValue(JSON.parse(line), draft, `line ${index + 1}`);
      } catch (error) {
        diagnostic(draft, "error", "INVALID_JSONL", `Line ${index + 1}: ${error.message}`, `line ${index + 1}`);
      }
    }
    return draft;
  }
  try {
    parseStructuredValue(JSON.parse(text), draft, "payload");
  } catch (error) {
    diagnostic(draft, "error", "INVALID_JSON", error.message, "payload");
  }
  return draft;
}

function decisionFromAnalysis(analysis, candidateId) {
  if (analysis?.decisions instanceof Map) return analysis.decisions.get(candidateId);
  return analysis?.decisions?.[candidateId];
}

function referenceRemap(draft) {
  return new Map(Object.entries(draft?.referenceRemap ?? {}));
}

function followReferenceRemap(reference, remap) {
  let current = String(reference ?? "").trim();
  const seen = new Set();
  while (current && remap.has(current) && !seen.has(current)) {
    seen.add(current);
    current = remap.get(current);
  }
  return current;
}

function collectRuleReferences(rule, owner, path, uses, depth = 0) {
  if (!isPlainObject(rule) || depth > 64) return;
  if (rule.op === "relatedTo" && typeof rule.nodeId === "string") {
    uses.push({ kind: "scaffold-rule", owner, path: `${path}.nodeId`, ref: rule.nodeId });
  }
  if (Array.isArray(rule.rules)) {
    rule.rules.forEach((child, index) => collectRuleReferences(child, owner, `${path}.rules[${index}]`, uses, depth + 1));
  }
  if (rule.rule) collectRuleReferences(rule.rule, owner, `${path}.rule`, uses, depth + 1);
}

export function collectImportReferences(draft) {
  const uses = [];
  for (const [index, edge] of (draft?.candidateEdges ?? []).entries()) {
    uses.push({ kind: "edge-source", owner: edge.tempId, path: `candidateEdges[${index}].sourceRef`, ref: edge.sourceRef });
    uses.push({ kind: "edge-target", owner: edge.tempId, path: `candidateEdges[${index}].targetRef`, ref: edge.targetRef });
  }
  for (const [index, scaffold] of (draft?.candidateScaffolds ?? []).entries()) {
    for (const [pinIndex, ref] of (scaffold.pinnedIncludes ?? []).entries()) {
      uses.push({ kind: "scaffold-include", owner: scaffold.tempId, path: `candidateScaffolds[${index}].pinnedIncludes[${pinIndex}]`, ref });
    }
    for (const [pinIndex, ref] of (scaffold.pinnedExcludes ?? []).entries()) {
      uses.push({ kind: "scaffold-exclude", owner: scaffold.tempId, path: `candidateScaffolds[${index}].pinnedExcludes[${pinIndex}]`, ref });
    }
    collectRuleReferences(scaffold.rule, scaffold.tempId, `candidateScaffolds[${index}].rule`, uses);
  }
  for (const [index, collection] of (draft?.candidateCollections ?? []).entries()) {
    for (const [memberIndex, ref] of (collection.memberRefs ?? []).entries()) {
      uses.push({ kind: "collection-member", owner: collection.tempId, path: `candidateCollections[${index}].memberRefs[${memberIndex}]`, ref });
    }
  }
  return uses;
}

export function resolveImportDecisions(analysis, decisionOverrides = {}, existingNodes = []) {
  const existingIds = new Set(existingNodes.map((node) => node.id));
  const decisions = new Map();
  const diagnostics = [];
  const counts = { create: 0, reuse: 0, skip: 0 };
  const explicitDecisionIds = new Set();

  for (const candidate of analysis?.draft?.candidateNodes ?? []) {
    const hasExplicitDecision = Boolean(decisionOverrides) && Object.prototype.hasOwnProperty.call(decisionOverrides, candidate.tempId);
    if (hasExplicitDecision) explicitDecisionIds.add(candidate.tempId);
    const proposed = hasExplicitDecision
      ? decisionOverrides[candidate.tempId]
      : decisionFromAnalysis(analysis, candidate.tempId) ?? { action: "create" };
    const action = DECISION_ACTIONS.has(proposed?.action) ? proposed.action : "create";
    const decision = { action };
    if (action === "reuse") {
      const existingNodeId = typeof proposed.existingNodeId === "string" ? proposed.existingNodeId : "";
      if (!existingIds.has(existingNodeId)) {
        diagnostics.push({
          severity: "error",
          code: "INVALID_REUSE_TARGET",
          message: `“${candidate.canonicalLabel}” is configured to reuse a node that does not exist.`,
          path: `decisions.${candidate.tempId}`
        });
      } else {
        decision.existingNodeId = existingNodeId;
      }
    }
    decisions.set(candidate.tempId, decision);
    counts[action] += 1;
  }
  const unresolvedReviews = (analysis?.conflicts ?? []).filter((conflict) => {
    const decision = decisions.get(conflict.candidateTempId);
    return decision?.action === "create" && !explicitDecisionIds.has(conflict.candidateTempId);
  }).length;
  return {
    decisions,
    counts,
    diagnostics,
    explicitDecisionIds,
    summary: { ...counts, unresolvedReviews }
  };
}

export function buildImportReferenceIndex(draft, existingNodes = []) {
  const index = new Map();
  const owners = new Map();
  const diagnostics = [];
  const existingIds = new Set(existingNodes.map((node) => node.id));
  for (const [candidateIndex, candidate] of (draft?.candidateNodes ?? []).entries()) {
    const candidateId = String(candidate.tempId ?? "").trim();
    const claims = [...new Set([candidateId, candidate.externalId].filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim()))];
    if (!candidateId) {
      diagnostics.push({ severity: "error", code: "MISSING_CANDIDATE_ID", message: "An imported candidate has no temporary identity.", path: `candidateNodes[${candidateIndex}].tempId` });
      continue;
    }
    for (const claim of claims) {
      const path = candidate.externalId === claim
        ? `candidateNodes[${candidateIndex}].externalId`
        : `candidateNodes[${candidateIndex}].tempId`;
      if (existingIds.has(claim)) {
        diagnostics.push({
          severity: "error",
          code: "CANDIDATE_CANONICAL_ID_COLLISION",
          message: `Imported candidate identity “${claim}” collides with an existing canonical node ID.`,
          path
        });
      }
      const previousOwner = owners.get(claim);
      if (previousOwner && previousOwner.candidateIndex !== candidateIndex) {
        diagnostics.push({
          severity: "error",
          code: "DUPLICATE_CANDIDATE_ID",
          message: `Imported identity “${claim}” is claimed by candidateNodes[${previousOwner.candidateIndex}] and candidateNodes[${candidateIndex}].`,
          path
        });
        continue;
      }
      owners.set(claim, { candidateId, candidateIndex });
      index.set(claim, candidateId);
    }
  }
  return { index, diagnostics };
}

function validateDraftCanonicalValues(draft) {
  const diagnostics = [];
  const checkMetadata = (value, path) => {
    try {
      validateCanonicalMetadata(value ?? {}, { path });
    } catch (error) {
      diagnostics.push({ severity: "error", code: error?.code ?? "INVALID_METADATA", message: error.message, path: error?.path ?? path });
    }
  };
  checkMetadata(draft?.source?.metadata, "source.metadata");
  for (const [index, candidate] of (draft?.candidateNodes ?? []).entries()) {
    try {
      validateLexicalFeatures(candidate.canonicalLabel, candidate.features ?? {}, { path: `candidateNodes[${index}].features` });
    } catch (error) {
      diagnostics.push({ severity: "error", code: error?.code ?? "INVALID_FEATURES", message: error.message, path: error?.path ?? `candidateNodes[${index}].features` });
    }
    checkMetadata(candidate.metadata, `candidateNodes[${index}].metadata`);
  }
  for (const [index, edge] of (draft?.candidateEdges ?? []).entries()) {
    checkMetadata(edge.metadata, `candidateEdges[${index}].metadata`);
  }
  for (const [index, scaffold] of (draft?.candidateScaffolds ?? []).entries()) {
    try {
      validateScaffoldRule(scaffold.rule, { path: `candidateScaffolds[${index}].rule` });
    } catch (error) {
      diagnostics.push({ severity: "error", code: error?.code ?? "INVALID_SCAFFOLD_RULE", message: error.message, path: error?.path ?? `candidateScaffolds[${index}].rule` });
    }
    checkMetadata(scaffold.metadata, `candidateScaffolds[${index}].metadata`);
  }
  for (const [index, collection] of (draft?.candidateCollections ?? []).entries()) {
    checkMetadata(collection.metadata, `candidateCollections[${index}].metadata`);
  }
  return diagnostics;
}

export function summarizeImportPlan(analysis, decisionOverrides = {}, existingNodes = [], existingEdges = []) {
  const decisionResult = resolveImportDecisions(analysis, decisionOverrides, existingNodes);
  const existingIds = new Set(existingNodes.map((node) => node.id));
  const referenceIndex = buildImportReferenceIndex(analysis?.draft, existingNodes);
  const candidateRefs = referenceIndex.index;
  const remap = referenceRemap(analysis?.draft);
  const referenceDiagnostics = [...referenceIndex.diagnostics, ...validateDraftCanonicalValues(analysis?.draft)];

  for (const use of collectImportReferences(analysis?.draft)) {
    const ref = followReferenceRemap(use.ref, remap);
    if (existingIds.has(ref)) continue;
    const candidateId = candidateRefs.get(ref);
    if (!candidateId) {
      referenceDiagnostics.push({
        severity: "error",
        code: "UNRESOLVED_REFERENCE",
        message: `${use.path} references “${use.ref}”, which is neither an imported candidate nor an existing node.`,
        path: use.path
      });
      continue;
    }
    const decision = decisionResult.decisions.get(candidateId);
    if (decision?.action === "skip") {
      referenceDiagnostics.push({
        severity: use.kind === "scaffold-rule" ? "error" : "warning",
        code: "REFERENCE_TO_SKIPPED_CANDIDATE",
        message: use.kind === "scaffold-rule"
          ? `${use.path} cannot lose a required relatedTo anchor that is configured to be skipped.`
          : `${use.path} references a candidate that is configured to be skipped and will be omitted.`,
        path: use.path
      });
    }
  }

  const symbolicNodeIds = new Map();
  for (const candidate of analysis?.draft?.candidateNodes ?? []) {
    const decision = decisionResult.decisions.get(candidate.tempId);
    if (decision?.action === "reuse") symbolicNodeIds.set(candidate.tempId, decision.existingNodeId);
    if (decision?.action === "create") symbolicNodeIds.set(candidate.tempId, `candidate:${candidate.tempId}`);
  }
  const resolveSymbolic = (rawReference) => {
    const reference = followReferenceRemap(rawReference, remap);
    if (existingIds.has(reference)) return reference;
    const candidateId = candidateRefs.get(reference);
    return candidateId ? symbolicNodeIds.get(candidateId) ?? null : null;
  };

  const existingEdgeKeys = new Set(existingEdges.map((edge) => (
    `${edge.sourceNodeId}|${edge.targetNodeId}|${edge.relationType}`
  )));
  const plannedEdgeKeys = new Set();
  const reusedEdgeKeys = new Set();
  let createdEdges = 0;
  let deduplicatedEdges = 0;
  let skippedEdges = 0;
  for (const [index, edge] of (analysis?.draft?.candidateEdges ?? []).entries()) {
    const sourceNodeId = resolveSymbolic(edge.sourceRef);
    const targetNodeId = resolveSymbolic(edge.targetRef);
    if (!sourceNodeId || !targetNodeId) {
      skippedEdges += 1;
      continue;
    }
    if (sourceNodeId === targetNodeId) {
      referenceDiagnostics.push({
        severity: "warning",
        code: "RESOLVED_SELF_EDGE",
        message: `candidateEdges[${index}] resolves both endpoints to the same node and will be omitted.`,
        path: `candidateEdges[${index}]`
      });
      skippedEdges += 1;
      continue;
    }
    const key = `${sourceNodeId}|${targetNodeId}|${edge.relationType}`;
    if (existingEdgeKeys.has(key)) {
      reusedEdgeKeys.add(key);
      continue;
    }
    if (plannedEdgeKeys.has(key)) {
      deduplicatedEdges += 1;
      skippedEdges += 1;
      referenceDiagnostics.push({
        severity: "warning",
        code: "DUPLICATE_RESOLVED_EDGE",
        message: `candidateEdges[${index}] resolves to a semantic edge already planned for this import and will be omitted.`,
        path: `candidateEdges[${index}]`
      });
      continue;
    }
    plannedEdgeKeys.add(key);
    createdEdges += 1;
  }

  const reviewItems = (analysis?.conflicts ?? []).filter((conflict) => (
    decisionResult.decisions.get(conflict.candidateTempId)?.action === "create"
      && !decisionResult.explicitDecisionIds.has(conflict.candidateTempId)
  )).length;
  const diagnostics = [...decisionResult.diagnostics, ...referenceDiagnostics];
  return {
    decisions: decisionResult.decisions,
    explicitDecisionIds: decisionResult.explicitDecisionIds,
    diagnostics,
    counts: {
      createdNodes: decisionResult.counts.create,
      reusedNodes: decisionResult.counts.reuse,
      skippedNodes: decisionResult.counts.skip,
      candidateEdges: analysis?.draft?.candidateEdges?.length ?? 0,
      createdEdges,
      reusedEdges: reusedEdgeKeys.size,
      deduplicatedEdges,
      skippedEdges,
      candidateScaffolds: analysis?.draft?.candidateScaffolds?.length ?? 0,
      candidateCollections: analysis?.draft?.candidateCollections?.length ?? 0,
      reviewItems,
      unresolvedReferences: referenceDiagnostics.length
    }
  };
}

function uniqueSourceIds(existing, sourceId) {
  return [...new Set([...(Array.isArray(existing) ? existing : []), sourceId].filter(Boolean))];
}

function appendEdgeEvidence(edge, candidate, sourceId, timestamp) {
  const current = edge ?? {};
  const metadata = isPlainObject(current.metadata) ? current.metadata : {};
  const evidence = Array.isArray(metadata.evidence) ? metadata.evidence : [];
  const hasSourceEvidence = evidence.some((item) => item?.sourceId === sourceId);
  const importedWeight = Number(candidate?.weight ?? 1);
  const importedMetadata = isPlainObject(candidate?.metadata) ? candidate.metadata : {};
  return {
    ...current,
    sourceIds: uniqueSourceIds(current.sourceIds, sourceId),
    metadata: {
      ...metadata,
      evidence: hasSourceEvidence ? evidence : [...evidence, {
        sourceId,
        importedConfidence: clamp(candidate?.confidence ?? 0.72),
        importedWeight: Number.isFinite(importedWeight) && importedWeight >= 0 ? importedWeight : 1,
        importedMetadata
      }]
    },
    updatedAt: timestamp
  };
}

function resolveRuleReferences(rule, resolveReference, path = "rule", depth = 0) {
  if (!isPlainObject(rule)) return rule;
  if (depth > 64) throw new ImportIntegrityError("Scaffold rule nesting exceeds the import safety limit.", [{
    severity: "error",
    code: "RULE_DEPTH_LIMIT",
    message: `${path} exceeds the maximum supported nesting depth.`,
    path
  }]);
  const result = { ...rule };
  if (rule.op === "relatedTo" && typeof rule.nodeId === "string") {
    result.nodeId = resolveReference(rule.nodeId, `${path}.nodeId`);
  }
  if (Array.isArray(rule.rules)) {
    result.rules = rule.rules.map((child, index) => resolveRuleReferences(child, resolveReference, `${path}.rules[${index}]`, depth + 1));
  }
  if (rule.rule) result.rule = resolveRuleReferences(rule.rule, resolveReference, `${path}.rule`, depth + 1);
  return result;
}

export function prepareImportCommit({
  analysis,
  decisionOverrides = {},
  existingNodes = [],
  existingEdges = [],
  sourceId,
  batchId,
  timestamp = nowIso()
}) {
  const draftErrors = (analysis?.draft?.diagnostics ?? []).filter((item) => item.severity === "error");
  const summary = summarizeImportPlan(analysis, decisionOverrides, existingNodes, existingEdges);
  const fatalDiagnostics = [...draftErrors, ...summary.diagnostics.filter((item) => item.severity === "error")];
  if (fatalDiagnostics.length) {
    throw new ImportIntegrityError(`Import is blocked by ${fatalDiagnostics.length} fatal diagnostic(s).`, fatalDiagnostics);
  }

  const existingById = new Map(existingNodes.map((node) => [node.id, node]));
  const candidateById = new Map((analysis?.draft?.candidateNodes ?? []).map((candidate) => [candidate.tempId, candidate]));
  const candidateRefs = buildImportReferenceIndex(analysis?.draft, existingNodes).index;
  const remap = referenceRemap(analysis?.draft);
  const candidateToNodeId = new Map();
  const nodesToCreate = [];
  const reusedNodeUpdates = new Map();

  for (const candidate of analysis?.draft?.candidateNodes ?? []) {
    const decision = summary.decisions.get(candidate.tempId);
    if (decision.action === "skip") continue;
    if (decision.action === "reuse") {
      candidateToNodeId.set(candidate.tempId, decision.existingNodeId);
      if (candidate.externalId) candidateToNodeId.set(candidate.externalId, decision.existingNodeId);
      const existing = existingById.get(decision.existingNodeId);
      reusedNodeUpdates.set(existing.id, projectCanonicalNode(existing, {
        sourceIds: uniqueSourceIds(existing.sourceIds, sourceId),
        updatedAt: timestamp
      }));
      continue;
    }
    const nodeId = createId("node");
    candidateToNodeId.set(candidate.tempId, nodeId);
    if (candidate.externalId) candidateToNodeId.set(candidate.externalId, nodeId);
    nodesToCreate.push(projectCanonicalNode(candidate, {
      id: nodeId,
      status: "accepted",
      features: validateLexicalFeatures(candidate.canonicalLabel, candidate.features ?? {}, { path: `candidateNodes.${candidate.tempId}.features` }),
      sourceIds: [sourceId],
      createdAt: timestamp,
      updatedAt: timestamp
    }));
  }

  const resolveReference = (rawReference, path, { allowSkipped = false } = {}) => {
    const reference = followReferenceRemap(rawReference, remap);
    if (existingById.has(reference)) return reference;
    const candidateId = candidateRefs.get(reference);
    if (candidateId && candidateToNodeId.has(candidateId)) return candidateToNodeId.get(candidateId);
    if (candidateToNodeId.has(reference)) return candidateToNodeId.get(reference);
    const candidate = candidateId ? candidateById.get(candidateId) : null;
    const isSkippedCandidate = candidate && summary.decisions.get(candidateId)?.action === "skip";
    if (isSkippedCandidate && allowSkipped) return null;
    const reason = isSkippedCandidate
      ? "the referenced candidate is configured to be skipped"
      : "the reference does not resolve to an imported or existing node";
    throw new ImportIntegrityError(`Unable to resolve ${path}.`, [{
      severity: "error",
      code: "UNRESOLVED_REFERENCE",
      message: `${path} references “${rawReference}”; ${reason}.`,
      path
    }]);
  };

  const existingEdgeByKey = new Map(existingEdges.map((edge) => [
    `${edge.sourceNodeId}|${edge.targetNodeId}|${edge.relationType}`,
    edge
  ]));
  const plannedEdgeKeys = new Set();
  const edgesToCreate = [];
  const reusedEdgeUpdates = new Map();
  for (const [index, candidate] of (analysis?.draft?.candidateEdges ?? []).entries()) {
    const sourceNodeId = resolveReference(candidate.sourceRef, `candidateEdges[${index}].sourceRef`, { allowSkipped: true });
    const targetNodeId = resolveReference(candidate.targetRef, `candidateEdges[${index}].targetRef`, { allowSkipped: true });
    if (!sourceNodeId || !targetNodeId) continue;
    if (sourceNodeId === targetNodeId) {
      continue;
    }
    const key = `${sourceNodeId}|${targetNodeId}|${candidate.relationType}`;
    const existing = existingEdgeByKey.get(key);
    if (existing) {
      reusedEdgeUpdates.set(existing.id, appendEdgeEvidence(
        reusedEdgeUpdates.get(existing.id) ?? existing,
        candidate,
        sourceId,
        timestamp
      ));
      continue;
    }
    if (plannedEdgeKeys.has(key)) continue;
    plannedEdgeKeys.add(key);
    const record = {
      id: createId("edge"),
      sourceNodeId,
      targetNodeId,
      relationType: isSupportedRelationType(candidate.relationType)
        ? candidate.relationType
        : "RELATED_TO",
      confidence: clamp(candidate.confidence ?? 0.72),
      weight: Number.isFinite(Number(candidate.weight)) && Number(candidate.weight) >= 0 ? Number(candidate.weight) : 1,
      status: "accepted",
      sourceIds: [sourceId],
      metadata: candidate.metadata ?? {},
      createdAt: timestamp,
      updatedAt: timestamp
    };
    edgesToCreate.push(record);
  }

  const scaffoldsToCreate = (analysis?.draft?.candidateScaffolds ?? []).map((candidate, index) => {
    const { tempId: _tempId, ...canonicalCandidate } = candidate;
    return ({
    ...canonicalCandidate,
    id: createId("scaffold"),
    pinnedIncludes: [...new Set((candidate.pinnedIncludes ?? []).map((ref, pinIndex) => (
      resolveReference(ref, `candidateScaffolds[${index}].pinnedIncludes[${pinIndex}]`, { allowSkipped: true })
    )).filter(Boolean))],
    pinnedExcludes: [...new Set((candidate.pinnedExcludes ?? []).map((ref, pinIndex) => (
      resolveReference(ref, `candidateScaffolds[${index}].pinnedExcludes[${pinIndex}]`, { allowSkipped: true })
    )).filter(Boolean))],
    rule: validateScaffoldRule(candidate.rule, {
      path: `candidateScaffolds[${index}].rule`,
      resolveNodeReference: (ref, path) => resolveReference(ref, path)
    }),
    sourceIds: [sourceId],
    createdAt: timestamp,
    updatedAt: timestamp
  });
  });

  const collectionsToCreate = (analysis?.draft?.candidateCollections ?? []).map((candidate, index) => ({
    id: createId("collection"),
    name: candidate.name,
    description: candidate.description ?? "",
    memberNodeIds: [...new Set((candidate.memberRefs ?? []).map((ref, memberIndex) => (
      resolveReference(ref, `candidateCollections[${index}].memberRefs[${memberIndex}]`, { allowSkipped: true })
    )).filter(Boolean))],
    sourceIds: [sourceId],
    metadata: candidate.metadata ?? {},
    createdAt: timestamp,
    updatedAt: timestamp
  }));

  const reviewItems = (analysis?.conflicts ?? [])
    .filter((conflict) => (
      summary.decisions.get(conflict.candidateTempId)?.action === "create"
        && !summary.explicitDecisionIds.has(conflict.candidateTempId)
    ))
    .map((conflict) => ({
      ...conflict,
      id: createId("review"),
      importBatchId: batchId,
      status: "open",
      resolutionContext: "candidate-created-separately",
      createdAt: timestamp,
      updatedAt: timestamp
    }));

  return {
    nodesToCreate,
    reusedNodeUpdates: [...reusedNodeUpdates.values()],
    edgesToCreate,
    reusedEdgeUpdates: [...reusedEdgeUpdates.values()],
    scaffoldsToCreate,
    collectionsToCreate,
    reviewItems,
    summary: {
      createdNodes: summary.counts.createdNodes,
      reusedNodes: summary.counts.reusedNodes,
      skippedNodes: summary.counts.skippedNodes,
      createdEdges: edgesToCreate.length,
      reusedEdges: reusedEdgeUpdates.size,
      skippedEdges: summary.counts.skippedEdges,
      createdScaffolds: scaffoldsToCreate.length,
      createdCollections: collectionsToCreate.length,
      reviewItems: reviewItems.length,
      unresolvedReferences: 0
    },
    diagnostics: summary.diagnostics
  };
}

export function structuredImportSource(draft) {
  const source = draft?.source ?? {};
  return {
    kind: typeof source.kind === "string" && source.kind.trim() ? source.kind.trim() : "paste",
    provider: typeof source.provider === "string" && source.provider.trim() ? source.provider.trim() : "unspecified",
    model: typeof source.model === "string" && source.model.trim() ? source.model.trim() : "unspecified",
    title: typeof source.title === "string" && source.title.trim() ? source.title.trim() : null,
    capturedAt: typeof source.capturedAt === "string" && source.capturedAt.trim() ? source.capturedAt.trim() : null,
    metadata: validateCanonicalMetadata(source.metadata ?? {}, { path: "source.metadata" })
  };
}
