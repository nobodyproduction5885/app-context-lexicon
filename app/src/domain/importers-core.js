import { createId, nowIso, NODE_KINDS, RELATION_TYPES, SCHEMA_VERSION } from "./model.js";
import { clamp, deriveLexicalFeatures, inferNodeKind, normalizeLabel, textSimilarity } from "./normalize.js";
import { parseStructuredImport, summarizeImportPlan } from "./importIntegrity.js";

export { summarizeImportPlan } from "./importIntegrity.js";

export const IMPORT_LIMITS = Object.freeze({
  maxCharacters: 5_000_000,
  maxNodes: 25_000,
  maxEdges: 100_000,
  maxScaffolds: 2_000,
  maxCollections: 2_000,
  maxLabelLength: 512
});

function candidateNode(label, overrides = {}) {
  const canonicalLabel = String(label ?? "").trim();
  const features = deriveLexicalFeatures(canonicalLabel, overrides.features ?? {});
  return {
    tempId: overrides.tempId ?? createId("candidate"),
    externalId: overrides.externalId ?? null,
    canonicalLabel,
    normalizedLabel: normalizeLabel(canonicalLabel),
    kind: inferNodeKind(canonicalLabel, overrides.kind),
    description: overrides.description ?? "",
    language: overrides.language ?? "en",
    tags: [...new Set((Array.isArray(overrides.tags) ? overrides.tags : []).map((tag) => String(tag).trim()).filter(Boolean))],
    status: "candidate",
    confidence: clamp(overrides.confidence ?? 0.72),
    features,
    metadata: overrides.metadata && typeof overrides.metadata === "object" && !Array.isArray(overrides.metadata)
      ? overrides.metadata
      : {}
  };
}

function candidateEdge(sourceRef, targetRef, relationType = "RELATED_TO", overrides = {}) {
  const numericWeight = Number(overrides.weight ?? 1);
  return {
    tempId: overrides.tempId ?? createId("candidate-edge"),
    sourceRef: String(sourceRef ?? "").trim(),
    targetRef: String(targetRef ?? "").trim(),
    relationType: normalizeRelationshipName(relationType),
    confidence: clamp(overrides.confidence ?? 0.72),
    weight: Number.isFinite(numericWeight) && numericWeight >= 0 ? numericWeight : 1,
    status: "candidate",
    metadata: overrides.metadata && typeof overrides.metadata === "object" && !Array.isArray(overrides.metadata)
      ? overrides.metadata
      : {}
  };
}

function normalizeRelationshipName(value) {
  return String(value ?? "RELATED_TO")
    .trim()
    .replace(/[\s-]+/g, "_")
    .replace(/[^A-Za-z0-9_:]/g, "")
    .toUpperCase() || "RELATED_TO";
}

function emptyDraft(format, raw) {
  return {
    schemaVersion: SCHEMA_VERSION,
    format,
    source: {
      kind: "paste",
      provider: "unspecified",
      model: "unspecified",
      capturedAt: nowIso(),
      raw: String(raw ?? "")
    },
    candidateNodes: [],
    candidateEdges: [],
    candidateScaffolds: [],
    candidateCollections: [],
    diagnostics: []
  };
}

export function detectImportFormat(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "plain";
  try {
    JSON.parse(text);
    return "json";
  } catch {
    // Continue detection.
  }
  const nonemptyLines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (nonemptyLines.length > 1 && nonemptyLines.every((line) => {
    try { JSON.parse(line); return true; } catch { return false; }
  })) return "jsonl";
  if (/^#{1,6}\s+.+/m.test(text) || /^\s*[-*+]\s+.+/m.test(text)) return "markdown";
  const firstLine = text.split(/\r?\n/, 1)[0];
  if (/\b(term|label|name)\b/i.test(firstLine) && firstLine.includes(",")) return "csv";
  if (/[,;|\t\n]/.test(text)) return "delimited";
  return "plain";
}

function parseDelimited(raw) {
  const draft = emptyDraft("delimited", raw);
  const terms = String(raw)
    .split(/[,;|\t\r\n]+/)
    .map((term) => term.trim().replace(/^[-*+]\s+/, ""))
    .filter(Boolean);
  const seen = new Set();
  for (const term of terms) {
    const normalized = normalizeLabel(term);
    if (seen.has(normalized)) {
      draft.diagnostics.push({ severity: "info", code: "DUPLICATE_INPUT", message: `Repeated input skipped: ${term}` });
      continue;
    }
    seen.add(normalized);
    draft.candidateNodes.push(candidateNode(term));
  }
  return draft;
}

function parsePlain(raw) {
  const draft = emptyDraft("plain", raw);
  const text = String(raw).trim();
  if (text) draft.candidateNodes.push(candidateNode(text));
  return draft;
}

function parseMarkdown(raw) {
  const draft = emptyDraft("markdown", raw);
  const headingStack = [];
  const headingRefs = new Map();
  const lines = String(raw).split(/\r?\n/);

  for (const line of lines) {
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      const level = heading[1].length;
      const label = heading[2].trim();
      const ref = `heading:${level}:${normalizeLabel(label)}:${headingRefs.size}`;
      draft.candidateNodes.push(candidateNode(label, {
        tempId: ref,
        externalId: ref,
        kind: "domain",
        tags: ["imported-heading"],
        features: { technicality: 0.55, specificity: 0.55, ambiguity: 0.2 }
      }));
      headingRefs.set(ref, label);
      while (headingStack.length >= level) headingStack.pop();
      const parent = headingStack[headingStack.length - 1];
      if (parent) draft.candidateEdges.push(candidateEdge(ref, parent, "SPECIALIZES", { confidence: 0.7 }));
      headingStack.push(ref);
      continue;
    }

    const item = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+?)\s*$/);
    if (!item) continue;
    const rawItem = item[1].replace(/\s+[—-]\s+.+$/, "").trim();
    if (!rawItem) continue;
    const termRef = createId("item");
    draft.candidateNodes.push(candidateNode(rawItem, { tempId: termRef }));
    const currentHeading = headingStack[headingStack.length - 1];
    if (currentHeading) draft.candidateEdges.push(candidateEdge(termRef, currentHeading, "IN_DOMAIN", { confidence: 0.78 }));
  }

  if (!draft.candidateNodes.length) {
    draft.diagnostics.push({ severity: "warning", code: "NO_MARKDOWN_TERMS", message: "No headings or list items were found; interpreted as a flat list." });
    return parseDelimited(raw);
  }
  return draft;
}

function parseCsvRows(raw) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  const text = String(raw).replace(/\r\n/g, "\n");

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') quoted = false;
      else field += character;
    } else if (character === '"') quoted = true;
    else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n") {
      row.push(field);
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
      field = "";
    } else field += character;
  }
  row.push(field);
  if (row.some((value) => value.trim())) rows.push(row);
  return rows;
}

function parseCsv(raw) {
  const draft = emptyDraft("csv", raw);
  const rows = parseCsvRows(raw);
  if (!rows.length) return draft;
  const headers = rows.shift().map((header) => normalizeLabel(header).replace(/\s+/g, ""));
  const labelIndex = headers.findIndex((header) => ["term", "label", "name", "keyword"].includes(header));
  if (labelIndex < 0) {
    draft.diagnostics.push({ severity: "error", code: "CSV_LABEL_COLUMN", message: "CSV requires a term, label, name, or keyword column." });
    return draft;
  }

  for (const row of rows) {
    const record = Object.fromEntries(headers.map((header, index) => [header, row[index]?.trim() ?? ""]));
    const label = row[labelIndex]?.trim();
    if (!label) continue;
    const tags = (record.tags ?? record.category ?? record.domain ?? "").split(/[;|]/).map((tag) => tag.trim()).filter(Boolean);
    draft.candidateNodes.push(candidateNode(label, {
      kind: record.kind || null,
      description: record.description || "",
      language: record.language || "en",
      tags,
      confidence: record.confidence || 0.72,
      features: {
        syllableCount: record.syllables ? Number(record.syllables) : undefined,
        technicality: record.technicality ? Number(record.technicality) : undefined,
        rarity: record.rarity ? Number(record.rarity) : undefined,
        specificity: record.specificity ? Number(record.specificity) : undefined,
        ambiguity: record.ambiguity ? Number(record.ambiguity) : undefined
      },
      metadata: Object.fromEntries(Object.entries(record).filter(([key]) => ![
        "term", "label", "name", "keyword", "kind", "description", "language", "tags", "category", "domain",
        "confidence", "syllables", "technicality", "rarity", "specificity", "ambiguity"
      ].includes(key)))
    }));
  }
  return draft;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function explicitIdentityValue(node) {
  return stableJson({
    canonicalLabel: node.canonicalLabel,
    kind: node.kind,
    description: node.description ?? "",
    language: node.language ?? "en",
    tags: node.tags ?? [],
    confidence: node.confidence,
    features: node.features ?? {},
    metadata: node.metadata ?? {}
  });
}

function finalizeDraft(draft) {
  const referenceRemap = new Map();
  const uniqueNodes = [];
  const implicitNodeKeys = new Map();
  const explicitIdentities = new Map();

  for (const node of draft.candidateNodes) {
    const label = String(node?.canonicalLabel ?? "").trim();
    if (!label) {
      draft.diagnostics.push({ severity: "warning", code: "EMPTY_NODE_LABEL", message: "A candidate without a label was skipped." });
      continue;
    }
    if (label.length > IMPORT_LIMITS.maxLabelLength) {
      draft.diagnostics.push({ severity: "error", code: "NODE_LABEL_TOO_LONG", message: `A label exceeds ${IMPORT_LIMITS.maxLabelLength} characters and was skipped.` });
      continue;
    }
    if (!NODE_KINDS.includes(node.kind)) {
      draft.diagnostics.push({ severity: "warning", code: "UNKNOWN_NODE_KIND", message: `“${label}” used unknown kind “${node.kind}”; kind was inferred instead.` });
      node.kind = inferNodeKind(label);
    }
    node.canonicalLabel = label;
    node.normalizedLabel = normalizeLabel(label);
    if (node.identityKind === "explicit" && node.externalId) {
      const existing = explicitIdentities.get(node.externalId);
      if (existing) {
        if (existing.value !== explicitIdentityValue(node)) {
          draft.diagnostics.push({
            severity: "error",
            code: "CONFLICTING_EXPLICIT_IDENTITY",
            message: `Explicit imported node ID “${node.externalId}” is claimed by conflicting records.`,
            path: node.importPath ?? `candidateNodes.${node.externalId}`
          });
        } else {
          referenceRemap.set(node.tempId, existing.ref);
          referenceRemap.set(node.externalId, existing.ref);
          draft.diagnostics.push({ severity: "info", code: "DUPLICATE_EXPLICIT_IDENTITY", message: `Equivalent repeated explicit identity consolidated: ${node.externalId}` });
        }
        continue;
      }
      explicitIdentities.set(node.externalId, { ref: node.tempId, value: explicitIdentityValue(node) });
      uniqueNodes.push(node);
      continue;
    }

    const key = `${node.normalizedLabel}|${node.kind}`;
    const existingRef = implicitNodeKeys.get(key);
    if (existingRef) {
      referenceRemap.set(node.tempId, existingRef);
      draft.diagnostics.push({ severity: "info", code: "DUPLICATE_INPUT", message: `Repeated candidate skipped: ${label}` });
      continue;
    }
    implicitNodeKeys.set(key, node.tempId);
    uniqueNodes.push(node);
  }
  draft.candidateNodes = uniqueNodes;

  const uniqueEdges = [];
  const edgeKeys = new Set();
  for (const edge of draft.candidateEdges) {
    edge.sourceRef = referenceRemap.get(edge.sourceRef) ?? edge.sourceRef;
    edge.targetRef = referenceRemap.get(edge.targetRef) ?? edge.targetRef;
    if (!edge.sourceRef || !edge.targetRef || edge.sourceRef === edge.targetRef) {
      draft.diagnostics.push({ severity: "warning", code: "INVALID_EDGE", message: "An edge with missing or identical endpoints was skipped." });
      continue;
    }
    const importedRelationship = normalizeRelationshipName(edge.relationType);
    if (!RELATION_TYPES.includes(importedRelationship) && !importedRelationship.startsWith("X_")) {
      edge.metadata = { ...(edge.metadata ?? {}), importedRelationType: edge.relationType };
      edge.relationType = "RELATED_TO";
      draft.diagnostics.push({ severity: "warning", code: "UNKNOWN_RELATIONSHIP", message: `Unknown relationship “${importedRelationship}” was normalized to RELATED_TO.` });
    } else {
      edge.relationType = importedRelationship;
    }
    const key = `${edge.sourceRef}|${edge.targetRef}|${edge.relationType}`;
    if (edgeKeys.has(key)) {
      draft.diagnostics.push({ severity: "info", code: "DUPLICATE_EDGE", message: `Repeated ${edge.relationType} edge skipped.` });
      continue;
    }
    edgeKeys.add(key);
    uniqueEdges.push(edge);
  }
  draft.candidateEdges = uniqueEdges;
  const remapReference = (reference) => {
    let current = String(reference ?? "").trim();
    const seen = new Set();
    while (current && referenceRemap.has(current) && !seen.has(current)) {
      seen.add(current);
      current = referenceRemap.get(current);
    }
    return current;
  };
  const remapRuleReferences = (rule) => {
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) return rule;
    const result = { ...rule };
    if (rule.op === "relatedTo" && typeof rule.nodeId === "string") {
      result.nodeId = remapReference(rule.nodeId);
    }
    if (Array.isArray(rule.rules)) result.rules = rule.rules.map(remapRuleReferences);
    if (rule.rule) result.rule = remapRuleReferences(rule.rule);
    return result;
  };
  for (const scaffold of draft.candidateScaffolds) {
    scaffold.pinnedIncludes = (scaffold.pinnedIncludes ?? []).map(remapReference);
    scaffold.pinnedExcludes = (scaffold.pinnedExcludes ?? []).map(remapReference);
    scaffold.rule = remapRuleReferences(scaffold.rule);
  }
  for (const collection of draft.candidateCollections) {
    collection.memberRefs = (collection.memberRefs ?? []).map(remapReference);
  }
  draft.referenceRemap = Object.fromEntries(referenceRemap);

  const limits = [
    ["candidateNodes", IMPORT_LIMITS.maxNodes, "nodes"],
    ["candidateEdges", IMPORT_LIMITS.maxEdges, "edges"],
    ["candidateScaffolds", IMPORT_LIMITS.maxScaffolds, "scaffolds"],
    ["candidateCollections", IMPORT_LIMITS.maxCollections, "collections"]
  ];
  for (const [field, maximum, label] of limits) {
    if (draft[field].length <= maximum) continue;
    draft.diagnostics.push({ severity: "error", code: "IMPORT_RECORD_LIMIT", message: `Import contains ${draft[field].length.toLocaleString()} ${label}; the current limit is ${maximum.toLocaleString()}.` });
    draft[field] = draft[field].slice(0, maximum);
  }
  return draft;
}

export function parseImport(raw, requestedFormat = "auto") {
  const text = String(raw ?? "");
  const format = requestedFormat === "auto" ? detectImportFormat(text) : requestedFormat;
  if (text.length > IMPORT_LIMITS.maxCharacters) {
    const draft = emptyDraft(format, text);
    draft.diagnostics.push({ severity: "error", code: "IMPORT_TOO_LARGE", message: `Input exceeds the ${IMPORT_LIMITS.maxCharacters.toLocaleString()} character browser-import limit.` });
    return draft;
  }

  let draft;
  switch (format) {
    case "json": draft = parseStructuredImport(text, "json"); break;
    case "jsonl": draft = parseStructuredImport(text, "jsonl"); break;
    case "csv": draft = parseCsv(text); break;
    case "markdown": draft = parseMarkdown(text); break;
    case "delimited": draft = parseDelimited(text); break;
    case "plain": draft = parsePlain(text); break;
    default: draft = parseDelimited(text); break;
  }
  return finalizeDraft(draft);
}

function analyzeImportDraft(draft, existingNodes = []) {
  const existingByNormalized = new Map();
  for (const node of existingNodes) {
    const key = node.normalizedLabel ?? normalizeLabel(node.canonicalLabel);
    if (!existingByNormalized.has(key)) existingByNormalized.set(key, []);
    existingByNormalized.get(key).push(node);
  }
  for (const values of existingByNormalized.values()) {
    values.sort((left, right) => String(left.id).localeCompare(String(right.id)));
  }

  const conflicts = [];
  const decisions = new Map();
  for (const candidate of draft.candidateNodes) {
    const exact = existingByNormalized.get(candidate.normalizedLabel) ?? [];
    const sameKind = exact.find((node) => node.kind === candidate.kind);
    if (sameKind) {
      conflicts.push({
        id: createId("conflict"),
        type: "EXACT_EXISTING_NODE",
        candidateTempId: candidate.tempId,
        existingNodeIds: [sameKind.id],
        message: `“${candidate.canonicalLabel}” already exists as ${sameKind.kind}.`,
        recommendedAction: "reuse"
      });
      decisions.set(candidate.tempId, { action: "reuse", existingNodeId: sameKind.id });
      continue;
    }
    if (exact.length) {
      conflicts.push({
        id: createId("conflict"),
        type: "AMBIGUOUS_LABEL",
        candidateTempId: candidate.tempId,
        existingNodeIds: exact.map((node) => node.id),
        message: `“${candidate.canonicalLabel}” exists under a different object type or sense.`,
        recommendedAction: "create"
      });
      decisions.set(candidate.tempId, { action: "create" });
      continue;
    }

    const similar = existingNodes
      .map((node) => ({ node, similarity: textSimilarity(candidate.canonicalLabel, node.canonicalLabel) }))
      .filter((entry) => entry.similarity >= 0.88)
      .sort((a, b) => b.similarity - a.similarity || String(a.node.id).localeCompare(String(b.node.id)))
      .slice(0, 3);
    if (similar.length) {
      conflicts.push({
        id: createId("conflict"),
        type: "POSSIBLE_DUPLICATE_SENSE",
        candidateTempId: candidate.tempId,
        existingNodeIds: similar.map((entry) => entry.node.id),
        message: `“${candidate.canonicalLabel}” resembles ${similar.map((entry) => `“${entry.node.canonicalLabel}”`).join(", ")}.`,
        recommendedAction: "create"
      });
    }
    decisions.set(candidate.tempId, { action: "create" });
  }

  const analysis = {
    draft,
    conflicts,
    decisions,
    summary: {
      candidateNodes: draft.candidateNodes.length,
      candidateEdges: draft.candidateEdges.length,
      candidateScaffolds: draft.candidateScaffolds.length,
      candidateCollections: draft.candidateCollections.length,
      exactMatches: conflicts.filter((conflict) => conflict.type === "EXACT_EXISTING_NODE").length,
      ambiguousLabels: conflicts.filter((conflict) => conflict.type === "AMBIGUOUS_LABEL").length,
      possibleDuplicates: conflicts.filter((conflict) => conflict.type === "POSSIBLE_DUPLICATE_SENSE").length,
      diagnostics: draft.diagnostics.length
    }
  };
  const plan = summarizeImportPlan(analysis, {}, existingNodes);
  analysis.referenceDiagnostics = plan.diagnostics;
  analysis.summary.unresolvedReferences = plan.counts.unresolvedReferences;
  return analysis;
}

export function generateLlmImportPrompt({
  categories = [],
  requirements = "",
  schema = "graph",
  targetNodeCount = 250,
  expansion = "moderate"
} = {}) {
  const categoryText = categories.filter(Boolean).join(", ") || "the requested knowledge domain";
  const requestedCount = Math.min(5_000, Math.max(10, Number(targetNodeCount) || 250));
  const expansionMode = ["strict", "moderate", "aggressive"].includes(expansion) ? expansion : "moderate";
  const extra = requirements.trim() ? `\nAdditional requirements:\n${requirements.trim()}\n` : "";

  if (schema === "scaffold") {
    return `Create a machine-readable Context Lexicon scaffold for: ${categoryText}.

Purpose:
Define a reusable rule structure that may validly contain zero terms now and become populated by future imports. The scaffold is not a folder and must not invent placeholder members.

Expansion mode: ${expansionMode}
Desired eventual occupancy: approximately ${requestedCount} relevant terms when the graph contains sufficient data.${extra}
Return exactly one JSON object with this shape:
{
  "schemaVersion": "context-lexicon.scaffold/1.0",
  "kind": "scaffold",
  "name": "Concise scaffold name",
  "description": "What the structure is intended to select",
  "mode": "live",
  "rule": {
    "op": "all",
    "rules": [
      { "op": "compare", "field": "features.letterCount", "comparator": "gte", "value": 12 },
      { "op": "compare", "field": "features.syllableCount", "comparator": "gte", "value": 5 },
      { "op": "compare", "field": "features.technicality", "comparator": "gte", "value": 0.8 },
      { "op": "tag", "value": "domain-tag" }
    ]
  },
  "pinnedIncludes": [],
  "pinnedExcludes": []
}

Rule operators:
- Boolean groups: all, any, not
- Field comparison: compare with eq, neq, gt, gte, lt, lte, includes, startsWith, endsWith, or in
- Tag membership: tag
- Graph proximity: relatedTo with nodeId, maxDepth, relationTypes, and minimumConfidence

Useful fields include canonicalLabel, kind, language, features.letterCount, features.syllableCount, features.technicality, features.rarity, features.specificity, features.ambiguity, features.prefixes, and features.suffixes.

Return only valid JSON. Do not use Markdown fences or add explanatory prose.`;
  }

  return `Create a provider-neutral lexical-semantic graph import for Context Lexicon.

Target domains or categories:
${categoryText}

Target size: approximately ${requestedCount} nonduplicate nodes, with enough edges to make the graph useful.
Expansion mode: ${expansionMode}
- strict: stay inside the named domains
- moderate: include directly useful neighboring subdomains and bridge concepts
- aggressive: expand into multiple relevant neighboring disciplines while preserving clear relationships
${extra}
Selection requirements:
- Include specialist words, multiword phrases, concepts, domains, methods, processes, standards, technologies, acronyms, abbreviations, roots, prefixes, and suffixes when genuinely relevant.
- Prefer high-information terminology. Long, rare, or high-syllable terms are desirable only when they carry real domain meaning.
- Keep lexical forms separate from concepts when the distinction matters.
- Give ambiguous labels distinct IDs and descriptions rather than merging different senses.
- Avoid duplicates, trivial morphological variants, generic filler, fabricated standards, and impressive-sounding nonsense.
- Every edge endpoint must reference a node ID defined in the nodes array.
- Scores must be numbers from 0 to 1.

Allowed node kinds:
${NODE_KINDS.join(", ")}

Allowed relationship types:
${RELATION_TYPES.join(", ")}

Return exactly one JSON object using this shape:
{
  "schemaVersion": "context-lexicon.graph-import/1.0",
  "source": {
    "kind": "llm",
    "provider": "unspecified",
    "model": "unspecified",
    "title": "${categoryText.replaceAll('"', "'")} vocabulary graph"
  },
  "nodes": [
    {
      "id": "domain:example",
      "label": "Example domain",
      "kind": "domain",
      "description": "Short, concrete meaning",
      "language": "en",
      "tags": ["domain-tag"],
      "confidence": 0.9,
      "features": {
        "technicality": 0.8,
        "rarity": 0.5,
        "specificity": 0.9,
        "ambiguity": 0.1,
        "academicRegister": 0.8,
        "prefixes": [],
        "suffixes": []
      }
    },
    {
      "id": "term:example",
      "label": "example specialist term",
      "kind": "phrase",
      "description": "Short, concrete meaning",
      "language": "en",
      "tags": ["domain-tag"],
      "confidence": 0.88,
      "features": {
        "technicality": 0.9,
        "rarity": 0.7,
        "specificity": 0.95,
        "ambiguity": 0.1,
        "academicRegister": 0.9,
        "prefixes": [],
        "suffixes": []
      }
    }
  ],
  "edges": [
    {
      "source": "term:example",
      "target": "domain:example",
      "relationType": "IN_DOMAIN",
      "confidence": 0.9,
      "weight": 1
    }
  ],
  "scaffolds": [],
  "collections": []
}

Use stable, readable IDs unique within this response. Return only valid JSON. Do not use Markdown fences or add explanatory prose.`;
}
