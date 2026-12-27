import { normalizeLabel } from "./normalize.js";
import { isActiveEdge } from "./graph.js";
import { NODE_KINDS } from "./model.js";

export const INTENT_REQUEST_VERSION = "context-lexicon.intent-request/1.0";
export const INTENT_RESULT_VERSION = "context-lexicon.intent-result/1.0";
export const INTENT_SELECTION_VERSION = "context-lexicon.intent-selection/1.0";

export const INTENT_LIMITS = Object.freeze({
  queryCharacters: 160,
  maximumNodes: 100_000,
  maximumEdges: 250_000,
  maximumSuggestions: 24,
  maximumSenseChoices: 16,
  maximumSelected: 24
});

export const INTENT_GROUPS = Object.freeze([
  { id: "synonym", title: "Synonyms", description: "Curated lexical substitutes, not automatically interchangeable in every sentence." },
  { id: "precise", title: "More precise", description: "Narrower or more specialized concepts; changes specificity." },
  { id: "related", title: "Related intentions", description: "Semantic neighbors, characteristics or associations—not synonyms." },
  { id: "specialist", title: "Specialist concepts", description: "Concepts associated with a chosen domain, not guaranteed substitutes." },
  { id: "broader", title: "Broader concepts", description: "Generalizations that may lose important specificity." },
  { id: "avoid", title: "Contrast or avoid", description: "Explicit antonymy or contrast; not a generic negative sentiment." }
]);

// The direction of SPECIALIZES, IS_A and NARROWER_THAN matters.
// Relations not listed here never generate suggestions.
const RELATION_RULES = Object.freeze({
  SYNONYM_OF: ["synonym", "synonym", "A curated synonym relationship"],
  ANTONYM_OF: ["avoid", "avoid", "A curated antonym relationship"],
  CONTRASTS_WITH: ["avoid", "avoid", "A contrast, not necessarily an antonym"],
  SPECIALIZES: ["broader", "precise", "The source specializes the target"],
  IS_A: ["broader", "precise", "The source is a kind of the target"],
  NARROWER_THAN: ["broader", "precise", "The source is narrower than the target"],
  BROADER_THAN: ["precise", "broader", "The source is broader than the target"],
  IN_DOMAIN: ["related", "specialist", "A domain association, not synonymy"],
  RELATED_TO: ["related", "related", "A curated semantic association"],
  CONCEPTUAL_BRIDGE_TO: ["related", "related", "A conceptual bridge, not an equivalence"],
  SUPPORTS_CONTEXT: ["related", "related", "Useful contextual support, not synonymy"],
  CO_OCCURS_WITH: ["related", "related", "Terms observed together, not necessarily alike"],
  VARIANT_OF: ["related", "related", "A lexical variant; inspect meaning before substitution"],
  DENOTES: ["related", "related", "A lexical form denotes a meaning; inspect the distinction"]
});

const GROUP_IDS = new Set(INTENT_GROUPS.map(group => group.id));
const MAX_DESCRIPTION = 240;

export class IntentSuggestionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "IntentSuggestionError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new IntentSuggestionError(code, message);
}

function compareIds(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function boundedText(value, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max ||
      /[\u0000-\u001f\u007f]/u.test(value)) return null;
  return value.trim();
}

function validateRequest(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("INTENT_REQUEST", "A suggestion request object is required.");
  const allowed = new Set(["schemaVersion", "query", "sourceNodeId", "maximumResults", "minimumConfidence", "groups"]);
  for (const key of Object.keys(input)) if (!allowed.has(key)) fail("INTENT_REQUEST", "Unknown intent request field.");
  if (input.schemaVersion !== INTENT_REQUEST_VERSION) fail("INTENT_VERSION", "Unsupported Intent Composer request version.");
  const query = boundedText(input.query, INTENT_LIMITS.queryCharacters);
  if (!query) fail("INTENT_QUERY", "Enter one word or short phrase of at most 160 characters.");
  const sourceNodeId = input.sourceNodeId ?? null;
  if (sourceNodeId !== null && !boundedText(sourceNodeId, 512)) fail("INTENT_SOURCE", "Choose a valid canonical sense ID.");
  const maximumResults = input.maximumResults ?? 12;
  if (!Number.isSafeInteger(maximumResults) || maximumResults < 1 || maximumResults > INTENT_LIMITS.maximumSuggestions)
    fail("INTENT_LIMIT", "Choose 1–24 suggestions.");
  const minimumConfidence = input.minimumConfidence ?? 0.5;
  if (typeof minimumConfidence !== "number" || !Number.isFinite(minimumConfidence) ||
      minimumConfidence < 0 || minimumConfidence > 1)
    fail("INTENT_CONFIDENCE", "Minimum relationship confidence must be between zero and one.");
  const groups = input.groups ?? INTENT_GROUPS.map(group => group.id);
  if (!Array.isArray(groups) || !groups.length || groups.length > INTENT_GROUPS.length ||
      new Set(groups).size !== groups.length || groups.some(group => !GROUP_IDS.has(group)))
    fail("INTENT_GROUP", "Choose unique supported suggestion groups.");
  return { schemaVersion: INTENT_REQUEST_VERSION, query, sourceNodeId, maximumResults, minimumConfidence, groups: [...groups] };
}

function availableNode(node) {
  return node && boundedText(node.id, 512) &&
    boundedText(node.canonicalLabel, 512) && NODE_KINDS.includes(node.kind) &&
    node.status === "accepted";
}

function identity(node) {
  return {
    nodeId: node.id,
    label: node.canonicalLabel,
    kind: node.kind,
    meaning: typeof node.description === "string" ? node.description.slice(0, MAX_DESCRIPTION) : ""
  };
}

function emptyResult(request, status, senses = [], moreSenses = false) {
  return {
    schemaVersion: INTENT_RESULT_VERSION, status, request,
    source: null, senses, moreSenses, suggestions: [], availableCount: 0,
    truncated: false, warnings: []
  };
}

function sourceIds(edge) {
  if (!Array.isArray(edge.sourceIds)) return [];
  return [...new Set(edge.sourceIds.filter(id => boundedText(id, 512)))].sort(compareIds).slice(0, 8);
}

function candidateFrom(edge, node, direction, source, group, explanation) {
  const confidence = edge.confidence === null || edge.confidence === undefined
    ? null : edge.confidence;
  return {
    nodeId: node.id,
    label: node.canonicalLabel,
    kind: node.kind,
    meaning: typeof node.description === "string" ? node.description.slice(0, MAX_DESCRIPTION) : "",
    group, sourceNodeId: source.id,
    relationType: edge.relationType,
    direction, edgeId: edge.id,
    confidence,
    provenanceSourceIds: sourceIds(edge),
    why: explanation + (direction === "reverse" ? " (reverse direction)." : "."),
    conflict: false
  };
}

export function suggestIntentTerms({ nodes = [], edges = [], request } = {}) {
  const normalized = validateRequest(request);
  if (!Array.isArray(nodes) || !Array.isArray(edges) ||
      nodes.length > INTENT_LIMITS.maximumNodes || edges.length > INTENT_LIMITS.maximumEdges)
    fail("INTENT_GRAPH_LIMIT", "Graph inventory exceeds the bounded local suggestion limit.");

  const byId = new Map(), matches = [];
  const query = normalizeLabel(normalized.query);
  for (const node of nodes) {
    if (!availableNode(node)) continue;
    if (byId.has(node.id)) fail("INTENT_GRAPH", "Duplicate canonical node IDs are not supported.");
    byId.set(node.id, node);
    if (normalizeLabel(node.canonicalLabel) === query) matches.push(node);
  }
  matches.sort((a, b) => compareIds(a.id, b.id));
  if (!matches.length) return emptyResult(normalized, "no-match");

  let source;
  if (normalized.sourceNodeId) {
    source = matches.find(node => node.id === normalized.sourceNodeId);
    if (!source) fail("INTENT_SOURCE", "The chosen canonical ID does not match this phrase.");
  } else if (matches.length > 1) {
    return emptyResult(normalized, "ambiguous", matches.slice(0, INTENT_LIMITS.maximumSenseChoices).map(identity),
      matches.length > INTENT_LIMITS.maximumSenseChoices);
  } else source = matches[0];

  const allowed = new Set(normalized.groups), indexed = new Map();
  for (const edge of edges) {
    if (!edge || edge.status !== "accepted" || !Object.hasOwn(RELATION_RULES, edge.relationType) ||
        (edge.sourceNodeId !== source.id && edge.targetNodeId !== source.id) ||
        !boundedText(edge.id, 512)) continue;
    const forward = edge.sourceNodeId === source.id;
    const candidate = byId.get(forward ? edge.targetNodeId : edge.sourceNodeId);
    if (!candidate || candidate.id === source.id) continue;
    const confidence = edge.confidence;
    if (confidence != null && (typeof confidence !== "number" || !Number.isFinite(confidence) ||
        confidence < 0 || confidence > 1)) continue;
    if (!isActiveEdge(edge, { minimumConfidence: normalized.minimumConfidence })) continue;
    // Unspecified confidence is not promoted to certainty by the display/rank.
    if (confidence == null && normalized.minimumConfidence > 0) continue;

    const rule = RELATION_RULES[edge.relationType];
    const group = rule[forward ? 0 : 1];
    if (!allowed.has(group)) continue;
    const row = candidateFrom(edge, candidate, forward ? "forward" : "reverse", source, group, rule[2]);
    const key = group + "\u0000" + row.nodeId;
    const prior = indexed.get(key);
    const confidenceRank = row.confidence ?? 0;
    if (!prior || confidenceRank > (prior.confidence ?? 0) ||
        (confidenceRank === (prior.confidence ?? 0) && compareIds(row.edgeId, prior.edgeId) < 0)) indexed.set(key, row);
  }

  const rows = [...indexed.values()];
  const byTarget = new Map();
  for (const row of rows) {
    const record = byTarget.get(row.nodeId) ?? new Set();
    record.add(row.group);
    byTarget.set(row.nodeId, record);
  }
  for (const row of rows) {
    const groups = byTarget.get(row.nodeId);
    row.conflict = groups.has("synonym") && groups.has("avoid");
  }
  const position = new Map(INTENT_GROUPS.map((group, index) => [group.id, index]));
  rows.sort((a, b) =>
    position.get(a.group) - position.get(b.group) ||
    (b.confidence ?? 0) - (a.confidence ?? 0) ||
    compareIds(a.nodeId, b.nodeId) ||
    compareIds(a.edgeId, b.edgeId));
  const conflicts = rows.some(row => row.conflict);
  return {
    schemaVersion: INTENT_RESULT_VERSION,
    status: rows.length ? "ready" : "no-evidence",
    request: normalized, source: identity(source), senses: [], moreSenses: false,
    suggestions: rows.slice(0, normalized.maximumResults),
    availableCount: rows.length,
    truncated: rows.length > normalized.maximumResults,
    warnings: conflicts ? ["CONFLICTING_SYNONYM_AND_CONTRAST"] : []
  };
}

// Copy/export is a separate explicit operation: it never edits an editor,
// source graph, stored learner record or model prompt.
export function composeIntentSelection(items = []) {
  if (!Array.isArray(items) || !items.length || items.length > INTENT_LIMITS.maximumSelected)
    fail("INTENT_SELECTION", "Select 1–24 reviewed characteristics.");
  const chosen = [], seen = new Set();
  for (const row of items) {
    if (!row || typeof row !== "object" || row.conflict ||
        !boundedText(row.nodeId, 512) || !boundedText(row.label, 512) ||
        !boundedText(row.sourceNodeId, 512) || !boundedText(row.edgeId, 512) ||
        !Object.hasOwn(RELATION_RULES, row.relationType) || !GROUP_IDS.has(row.group) ||
        !["forward", "reverse"].includes(row.direction) || seen.has(row.nodeId) ||
        RELATION_RULES[row.relationType][row.direction === "forward" ? 0 : 1] !== row.group ||
        (row.confidence != null && (typeof row.confidence !== "number" ||
          !Number.isFinite(row.confidence) || row.confidence < 0 || row.confidence > 1)) ||
        !Array.isArray(row.provenanceSourceIds) ||
        row.provenanceSourceIds.length > 8 ||
        new Set(row.provenanceSourceIds).size !== row.provenanceSourceIds.length ||
        row.provenanceSourceIds.some(id => !boundedText(id, 512)))
      fail("INTENT_SELECTION", "Only distinct, non-conflicting reviewed suggestions may be selected.");
    seen.add(row.nodeId);
    chosen.push({
      nodeId: row.nodeId, label: row.label, group: row.group,
      sourceNodeId: row.sourceNodeId, relationType: row.relationType,
      direction: row.direction, edgeId: row.edgeId,
      confidence: row.confidence ?? null,
      provenanceSourceIds: Array.isArray(row.provenanceSourceIds) ? row.provenanceSourceIds.slice(0, 8) : []
    });
  }
  return {
    schemaVersion: INTENT_SELECTION_VERSION,
    items: chosen,
    text: chosen.map(item => item.label).join(", ")
  };
}


// A single bounded read-only inventory pass, useful before users know which
// exact canonical phrase exists. No inferred edges or hidden two-hop search.
export const INTENT_COVERAGE_VERSION = "context-lexicon.intent-coverage/1.0";

export function surveyIntentGraph({
  nodes = [], edges = [], minimumConfidence = 0.5, maximumAnchors = 8
} = {}) {
  if (!Array.isArray(nodes) || !Array.isArray(edges) ||
      nodes.length > INTENT_LIMITS.maximumNodes ||
      edges.length > INTENT_LIMITS.maximumEdges)
    fail("INTENT_GRAPH_LIMIT", "Graph inventory exceeds the bounded local suggestion limit.");
  if (typeof minimumConfidence !== "number" || !Number.isFinite(minimumConfidence) ||
      minimumConfidence < 0 || minimumConfidence > 1)
    fail("INTENT_CONFIDENCE", "Minimum relationship confidence must be between zero and one.");
  if (!Number.isSafeInteger(maximumAnchors) || maximumAnchors < 1 || maximumAnchors > 24)
    fail("INTENT_LIMIT", "Choose 1–24 visible starting concepts.");

  const accepted = new Map(), anchors = new Map();
  for (const node of nodes) {
    if (!availableNode(node)) continue;
    if (accepted.has(node.id)) fail("INTENT_GRAPH", "Duplicate canonical node IDs are not supported.");
    accepted.set(node.id, node);
  }

  let eligibleEdges = 0, synonymEdges = 0;
  for (const edge of edges) {
    if (!edge || edge.status !== "accepted" ||
        !Object.hasOwn(RELATION_RULES, edge.relationType) ||
        !boundedText(edge.id, 512) ||
        edge.sourceNodeId === edge.targetNodeId ||
        !accepted.has(edge.sourceNodeId) || !accepted.has(edge.targetNodeId)) continue;
    const confidence = edge.confidence;
    if (typeof confidence !== "number" || !Number.isFinite(confidence) ||
        confidence < minimumConfidence || confidence > 1) continue;

    eligibleEdges += 1;
    if (edge.relationType === "SYNONYM_OF") synonymEdges += 1;
    for (const [sourceId, targetId, direction] of [
      [edge.sourceNodeId, edge.targetNodeId, 0],
      [edge.targetNodeId, edge.sourceNodeId, 1]
    ]) {
      let entry = anchors.get(sourceId);
      if (!entry) {
        entry = {
          nodeId: sourceId,
          label: accepted.get(sourceId).canonicalLabel,
          kind: accepted.get(sourceId).kind,
          seen: new Set(),
          groups: new Set(),
          synonymTargets: new Set()
        };
        anchors.set(sourceId, entry);
      }
      const group = RELATION_RULES[edge.relationType][direction];
      const key = group + "\u0000" + targetId;
      entry.seen.add(key);
      entry.groups.add(group);
      if (group === "synonym") entry.synonymTargets.add(targetId);
    }
  }

  const eligible = [...anchors.values()].map(entry => ({
    nodeId: entry.nodeId, label: entry.label, kind: entry.kind,
    availableCount: entry.seen.size,
    groupCount: entry.groups.size,
    synonymCount: entry.synonymTargets.size
  }));
  const ranked = eligible.slice().sort((a, b) =>
    (a.kind === "domain" ? 1 : 0) - (b.kind === "domain" ? 1 : 0) ||
    b.synonymCount - a.synonymCount ||
    b.groupCount - a.groupCount ||
    b.availableCount - a.availableCount ||
    compareIds(a.nodeId, b.nodeId)
  );
  return {
    schemaVersion: INTENT_COVERAGE_VERSION,
    acceptedNodes: accepted.size,
    anchorsWithEvidence: eligible.length,
    anchorsWithSynonyms: eligible.filter(entry => entry.synonymCount > 0).length,
    acceptedDirectEdges: eligibleEdges,
    synonymEdges,
    anchors: ranked.slice(0, maximumAnchors),
    truncated: ranked.length > maximumAnchors
  };
}
