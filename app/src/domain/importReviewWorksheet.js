// A review export is an inert proposal worksheet. It never authorizes a graph write.
export const IMPORT_REVIEW_WORKSHEET_VERSION = "context-lexicon.import-review-worksheet/1.0";
const MAX_NODES = 10_000;
const MAX_EDGES = 25_000;
const MAX_FIELD_CHARS = 4_096;

function text(value, name, required = false) {
  if (value === undefined || value === null) {
    if (!required) return "";
    throw new TypeError(`${name} is required for a review worksheet.`);
  }
  if (typeof value !== "string" || value.length > MAX_FIELD_CHARS || (required && !value.trim())) {
    throw new TypeError(`${name} must be a bounded${required ? ", nonempty" : ""} string.`);
  }
  return value;
}

function confidence(value, name) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError(`${name} must be a confidence in [0, 1].`);
  }
  return value;
}

export function isUnreviewedExample(analysis) {
  return analysis?.draft?.source?.kind === "example";
}

export function createImportReviewWorksheet(analysis) {
  const draft = analysis?.draft;
  if (!draft || !Array.isArray(draft.candidateNodes) || !Array.isArray(draft.candidateEdges)) {
    throw new TypeError("An analyzed import draft with candidate nodes and edges is required.");
  }
  if (draft.candidateNodes.length > MAX_NODES || draft.candidateEdges.length > MAX_EDGES) {
    throw new RangeError("Import proposal exceeds the bounded worksheet size.");
  }

  const nodes = draft.candidateNodes.map((node, index) => ({
    proposedId: text(node?.tempId, `nodes[${index}].tempId`, true),
    label: text(node?.canonicalLabel, `nodes[${index}].canonicalLabel`, true),
    meaning: text(node?.description, `nodes[${index}].description`),
    kind: text(node?.kind, `nodes[${index}].kind`, true),
    language: text(node?.language, `nodes[${index}].language`),
    proposedConfidenceNotEvidence: confidence(node?.confidence, `nodes[${index}].confidence`),
    ownerDecision: "PENDING",
    reviewedProvenance: "NOT_REVIEWED",
    contextSentence: "",
    rationale: ""
  }));
  const nodeIds = new Set();
  for (const node of nodes) {
    if (nodeIds.has(node.proposedId)) throw new TypeError("Duplicate proposed node identity.");
    nodeIds.add(node.proposedId);
  }

  const proposedLabels = new Map(nodes.map(node => [node.proposedId, node.label]));
  const relationships = draft.candidateEdges.map((edge, index) => ({
    proposedSource: text(edge?.sourceRef, `edges[${index}].sourceRef`, true),
    proposedTarget: text(edge?.targetRef, `edges[${index}].targetRef`, true),
    proposedSourceLabel: proposedLabels.get(edge?.sourceRef) ?? "",
    proposedTargetLabel: proposedLabels.get(edge?.targetRef) ?? "",
    proposedRelation: text(edge?.relationType, `edges[${index}].relationType`, true),
    proposedConfidenceNotEvidence: confidence(edge?.confidence, `edges[${index}].confidence`),
    ownerDecision: "PENDING",
    reviewedProvenance: "NOT_REVIEWED",
    contextSentence: "",
    rationale: ""
  }));

  const source = draft.source ?? {};
  return {
    schemaVersion: IMPORT_REVIEW_WORKSHEET_VERSION,
    status: "PROPOSALS_ONLY_NOT_ACCEPTED",
    warning: "Review only. Edit decisions locally; this file is not an import pack and has no automatic application path.",
    source: {
      kind: text(source.kind, "source.kind"),
      title: text(source.title, "source.title"),
      provider: text(source.provider, "source.provider"),
      model: text(source.model, "source.model")
    },
    canonicalGraphModified: false,
    counts: { proposedNodes: nodes.length, proposedRelationships: relationships.length,
      pendingOwnerDecisions: nodes.length + relationships.length },
    nodes,
    relationships
  };
}

function markdownText(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/([\\`*_{}\[\]()#+.!|])/g, "\\$1");
}

function markdownCode(value) {
  const literal = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ");
  const runs = literal.match(/`+/g) ?? [];
  const ticks = "`".repeat(1 + Math.max(0, ...runs.map(run => run.length)));
  const pad = literal.startsWith("`") || literal.endsWith("`") ||
    literal.startsWith(" ") || literal.endsWith(" ") ? " " : "";
  return `${ticks}${pad}${literal}${pad}${ticks}`;
}

export const IMPORT_REVIEW_NODE_DECISIONS = Object.freeze(["PENDING", "ACCEPT", "REJECT", "REVISE", "HOLD"]);
export const IMPORT_REVIEW_RELATIONSHIP_DECISIONS = Object.freeze(["PENDING", "ACCEPT", "REJECT", "RETYPE", "HOLD"]);

// Preferences are a private review aid, not evidence approval or a graph-import plan.
export function withImportReviewSelections(worksheet, selections = {}) {
  if (worksheet?.schemaVersion !== IMPORT_REVIEW_WORKSHEET_VERSION ||
      !Array.isArray(worksheet.nodes) || !Array.isArray(worksheet.relationships)) {
    throw new TypeError("A bounded import review worksheet is required.");
  }
  if (!selections || typeof selections !== "object" || Array.isArray(selections) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(selections)) ||
      Object.keys(selections).some(key => !["nodes", "relationships"].includes(key))) {
    throw new TypeError("Only node and relationship review selections are supported.");
  }
  const select = (items, field, permitted) => {
    const values = Object.hasOwn(selections, field) ? selections[field] : [];
    if (!Array.isArray(values) || values.length > items.length ||
        Object.keys(values).some(key => !/^(?:0|[1-9][0-9]*)$/.test(key) || Number(key) >= items.length)) {
      throw new TypeError(`Review selections for ${field} must match proposed rows.`);
    }
    return items.map((item, index) => {
      const ownerDecision = values[index] === undefined ? "PENDING" : values[index];
      if (!permitted.includes(ownerDecision)) throw new TypeError(`Unsupported ${field} review decision.`);
      return { ...item, ownerDecision };
    });
  };
  const nodes = select(worksheet.nodes, "nodes", IMPORT_REVIEW_NODE_DECISIONS);
  const relationships = select(worksheet.relationships, "relationships", IMPORT_REVIEW_RELATIONSHIP_DECISIONS);
  const pendingOwnerDecisions = nodes.filter(item => item.ownerDecision === "PENDING").length +
    relationships.filter(item => item.ownerDecision === "PENDING").length;
  return { ...worksheet, status: "PROPOSALS_ONLY_NOT_ACCEPTED", canonicalGraphModified: false,
    counts: { ...worksheet.counts, pendingOwnerDecisions }, nodes, relationships };
}

export function renderImportReviewMarkdown(worksheet) {
  if (worksheet?.schemaVersion !== IMPORT_REVIEW_WORKSHEET_VERSION ||
      !Array.isArray(worksheet.nodes) || !Array.isArray(worksheet.relationships)) {
    throw new TypeError("An import review worksheet is required.");
  }
  const lines = [
    "# Context Lexicon — private import review",
    "",
    "**PROPOSALS ONLY — no canonical decision is recorded by this worksheet.**",
    "",
    `Source: ${markdownText(worksheet.source?.title || "Untitled import")} (${markdownText(worksheet.source?.kind || "unclassified")})`,
    "Keep this file private. Confidence values are proposed, not independent evidence.",
    "Selections below are private review preferences; even ACCEPT does not commit or certify a canonical sense or relationship.",
    "Separately confirm intended meanings, citations, context, relation direction and provenance before any curated graph import.",
    `Review selections still pending: ${worksheet.counts?.pendingOwnerDecisions ?? worksheet.nodes.length + worksheet.relationships.length}`,
    "Do not upload or re-import this worksheet as a graph pack.",
    "",
    `## Proposed meanings (${worksheet.nodes.length})`,
    ""
  ];
  worksheet.nodes.forEach((item, index) => lines.push(
    `### ${index + 1}. ${markdownText(item.label)}`,
    `- Proposed ID: ${markdownCode(item.proposedId)}`,
    `- Kind / language: ${markdownText(item.kind)} / ${markdownText(item.language)}`,
    `- Proposed meaning: ${markdownText(item.meaning) || "(none)"}`,
    `- Proposed confidence (not evidence): ${item.proposedConfidenceNotEvidence === null ? "(not supplied)" : item.proposedConfidenceNotEvidence}`,
    `- Owner decision (ACCEPT / REJECT / REVISE / HOLD): **${markdownText(item.ownerDecision ?? "PENDING")}**`,
    "- Evidence and source:",
    "- Example of intended use:",
    "- Reason or corrected meaning:",
    ""
  ));
  lines.push(`## Proposed relationships (${worksheet.relationships.length})`, "");
  worksheet.relationships.forEach((item, index) => lines.push(
    `### ${index + 1}. ${markdownText(item.proposedSourceLabel || item.proposedSource)} → ${markdownText(item.proposedTargetLabel || item.proposedTarget)}`,
    `- Proposed references: ${markdownCode(item.proposedSource)} → ${markdownCode(item.proposedTarget)}`,
    `- Proposed relation: ${markdownCode(item.proposedRelation)}`,
    `- Proposed confidence (not evidence): ${item.proposedConfidenceNotEvidence === null ? "(not supplied)" : item.proposedConfidenceNotEvidence}`,
    `- Owner decision (ACCEPT / REJECT / RETYPE / HOLD): **${markdownText(item.ownerDecision ?? "PENDING")}**`,
    "- Evidence and source:",
    "- Context sentence:",
    "- Reason or corrected relationship:",
    ""
  ));
  return lines.join("\n") + "\n";
}
