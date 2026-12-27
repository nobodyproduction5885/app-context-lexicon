import { canonicalJson, checkSchema, fail, inspectJson } from "./dictionaryValidation.js";
import { PRACTICE_SCORING_VERSION, recomputeFamiliarity } from "./practiceScoring.js";
import { estimateTokenCount } from "./normalize.js";
import { isActiveEdge } from "./graph.js";

import { PERSONALIZATION_VERSION, CONTEXT_PACK_VERSION, PERSONALIZATION_POLICY, FAMILIARITY_INPUT_SCHEMA, PERSONALIZATION_RECORD_SCHEMA, PERSONALIZED_MANIFEST_SCHEMA, REDACTED_CONTEXT_PACK_SCHEMA, FULL_CONTEXT_PACK_SCHEMA } from "./contextContracts.js";
import { replayPersonalizedManifest, explanationAddition } from "./infusionRendering.js";
export { PERSONALIZATION_VERSION, CONTEXT_PACK_VERSION, PERSONALIZATION_POLICY, FAMILIARITY_INPUT_SCHEMA };
export const LEVEL_NAMES = Object.freeze(["Unknown", "Seen", "Recognize", "Explain", "Apply", "Teach estimate"]);
const id = { type: "string", minLength: 1, maxLength: 512 };
const time = { type: "string", format: "date-time", maxLength: 30 };
const nullable = schema => ({ anyOf: [schema, { type: "null" }] });
const list = (items, maxItems) => ({ type: "array", items, maxItems, uniqueItems: true });
export function validatePolicy(raw = PERSONALIZATION_POLICY) {
  const copy = inspectJson(raw);
  if (canonicalJson(copy) !== canonicalJson(PERSONALIZATION_POLICY)) fail("CONTEXT_POLICY_UNSUPPORTED", "Select a supported immutable personalization policy version.");
  return PERSONALIZATION_POLICY;
}
export function familiarityInputs(raw) {
  const value = Object.fromEntries(Object.keys(FAMILIARITY_INPUT_SCHEMA.properties).map(key => [key, raw[key]]));
  checkSchema(value, FAMILIARITY_INPUT_SCHEMA); return value;
}
// A presentation projection ages the #28 cache without loading Practice history.
// Its exact bounded inputs are captured in manifests; historical mastery is retained.
export function familiarityAt(projection, selfLevel, evaluatedAt) {
  const now = Date.parse(evaluatedAt);
  if (!Number.isFinite(now)) fail("CONTEXT_CLOCK", "A valid freshness evaluation time is required.");
  if (!projection) return selfLevel == null ? null : recomputeFamiliarity({ selfLevel, now });
  if (projection.scoringVersion !== PRACTICE_SCORING_VERSION) fail("CONTEXT_SCORING_UNSUPPORTED", "The familiarity scoring version is unavailable.");
  if (projection.computedAt === evaluatedAt || !projection.lastPracticedAt) return projection;
  if (!Number.isFinite(projection.stabilityDays) || projection.stabilityDays < 1 || !Number.isFinite(Date.parse(projection.lastPracticedAt))) fail("CONTEXT_PROJECTION", "The familiarity projection is malformed.");
  const freshness = Math.max(0.55, Math.exp(-0.55 * Math.max(0, now - Date.parse(projection.lastPracticedAt)) / (projection.stabilityDays * 86400000)));
  const readiness = Math.min(100, projection.currentReadiness / Math.max(0.55, projection.freshness) * freshness);
  const level = readiness < 10 ? 0 : readiness < 30 ? 1 : readiness < 50 ? 2 : readiness < 70 ? 3 : readiness < 88 ? 4 : 5;
  // Decay cannot add evidence or exceed the previously demonstrated level.
  return { ...projection, freshness: Math.round(freshness * 1000) / 1000, currentReadiness: Math.round(readiness * 10) / 10,
    currentLevel: Math.min(projection.currentLevel, level) };
}
export function freshnessLabel(input, evaluatedAt) {
  if (!input) return "Unavailable";
  if (input.evidenceStatus === "untested") return "Untested";
  return input.freshness < PERSONALIZATION_POLICY.staleThreshold ? "Stale"
    : input.nextPracticeAt && Date.parse(input.nextPracticeAt) <= Date.parse(evaluatedAt) ? "Due" : "Fresh";
}
export function contextRevision(context) {
  return canonicalJson({ learnerProfileId: context.learnerProfileId, scoringVersion: context.scoringVersion,
    evaluatedAt: context.evaluatedAt, language: context.language,
    entries: [...context.entries].sort((a, b) => a.nodeId.localeCompare(b.nodeId)) });
}
export function prerequisitesFor(nodeIds, nodes, edges, context, minimumConfidence = 0.45) {
  const byId = new Map(nodes.map(n => [n.id, n])); const selected = new Set(nodeIds); const ids = new Set();
  for (const edge of edges) if (isActiveEdge(edge, { minimumConfidence }) && edge.relationType === "PREREQUISITE_FOR" && selected.has(edge.targetNodeId)) ids.add(edge.sourceNodeId);
  const entries = new Map((context?.entries ?? []).map(e => [e.nodeId, e]));
  for (const nodeId of nodeIds) for (const id of entries.get(nodeId)?.definition?.prerequisiteNodeIds ?? []) ids.add(id);
  return [...ids].filter(id => byId.has(id) && byId.get(id).status !== "rejected").sort();
}
export function overlayRows(nodes, edges, context, minimumConfidence = 0.45) {
  const entries = new Map((context?.entries ?? []).map(e => [e.nodeId, e]));
  const prerequisites = new Set(prerequisitesFor(nodes.map(n => n.id), nodes, edges, context, minimumConfidence));
  return nodes.map(node => {
    const entry = entries.get(node.id); const learning = entry?.learning;
    const freshness = freshnessLabel(learning, context?.evaluatedAt);
    return { nodeId: node.id, learning, freshness, hasDefinition: Boolean(entry?.definition), encounterCount: entry?.encounterCount ?? 0,
      prerequisiteGap: prerequisites.has(node.id) && (!learning || learning.evidenceStatus === "untested" || learning.currentLevel < 2 || freshness === "Stale") };
  });
}
const boundedText = (value, tokens) => {
  let text = String(value ?? "");
  if (estimateTokenCount(text) <= tokens) return text;
  const chars = Math.max(0, Math.floor(tokens * 3.5)); text = text.slice(0, chars);
  while (text && estimateTokenCount(text + "…") > tokens) text = text.slice(0, -1);
  return text ? text + "…" : "";
};
export function explainTerms(selected, { nodes, edges, context, policy = PERSONALIZATION_POLICY, minimumConfidence = 0.45 }) {
  validatePolicy(policy);
  const entries = new Map(context.entries.map(e => [e.nodeId, e])); const byId = new Map(nodes.map(n => [n.id, n]));
  let prerequisiteCount = 0;
  return selected.map((item, index) => {
    const entry = entries.get(item.nodeId); const input = entry?.learning ? familiarityInputs(entry.learning) : null;
    if (!input) return { nodeId: item.nodeId, inputs: null, definitionVersionId: null, kind: "fallback", text: "", prerequisiteNodeIds: [], shortened: false, fallback: "missing-familiarity" };
    const def = entry?.definition; const level = input?.currentLevel;
    const kind = !input ? "fallback" : ["definition-and-prerequisites", "definition-and-example", "reminder", "distinctions", "advanced-usage", "explanatory-anchor"][level];
    const fields = !def ? [] : level === 1 ? [def.shortDefinition, ...(def.examples ?? []).slice(0, 1)]
      : level === 3 ? [def.whyItMatters, ...(def.commonConfusions ?? []).slice(0, 1).map(c => typeof c === "string" ? c : `${c.label}: ${c.distinction}`)]
      : level === 4 ? [def.technicalDefinition, ...(def.nonExamples ?? []).slice(0, 1)]
      : level === 5 ? ["Use as a learning anchor; familiarity remains an estimate.", def.shortDefinition]
      : [def.shortDefinition];
    const candidates = level === 0 ? prerequisitesFor([item.nodeId], nodes, edges, context, minimumConfidence)
      .slice(0, policy.maximumPrerequisites - prerequisiteCount) : [];
    const provenance = def ? ` [definition ${def.id}; confidence ${def.confidence}]` : "";
    const content = fields.filter(v => typeof v === "string" && v.trim()).join(" ");
    const body = content ? `${kind}: ${content}` : "fallback: accepted definition unavailable";
    const prefix = `\n${item.label} (${item.nodeId}) — `;
    const available = policy.perEntryTokens - estimateTokenCount(prefix + provenance);
    let text = available > 4 && index < policy.maximumExplainedTerms ? boundedText(body, Math.max(4, Math.min(available, 48))) + provenance : "";
    const prerequisites = [];
    for (const id of candidates) {
      if (!text) break;
      const p = entries.get(id)?.definition; const node = byId.get(id);
      const source = p ? ` [definition ${p.id}; confidence ${p.confidence}]` : " [accepted definition unavailable]";
      const addition = `${prerequisites.length ? "; " : "; Prerequisites: "}${node.canonicalLabel} (${id}): ${boundedText(p?.shortDefinition ?? "", 12)}${source}`;
      if (estimateTokenCount(prefix + text + addition) <= policy.perEntryTokens) { text += addition; prerequisites.push(id); }
    }
    prerequisiteCount += prerequisites.length;
    if (text && estimateTokenCount(prefix + text) > policy.perEntryTokens) text = "";
    return { nodeId: item.nodeId, inputs: input, definitionVersionId: def?.id ?? null, kind,
      text, prerequisiteNodeIds: text ? prerequisites : [], shortened: !text || !text.startsWith(body) || prerequisites.length < candidates.length, fallback: !def ? "missing-definition" : null };
  });
}
export function isPersonalInfusion(record) { return record?.manifest?.schemaVersion === "context-lexicon.infusion/2.0" || Boolean(record?.manifest && Object.hasOwn(record.manifest, "personalization")); }
export function isPersonalScaffold(record) {
  const visit = rule => rule?.op === "compare" && /^(learning|glossary)\./.test(rule.field)
    || rule?.op === "not" && visit(rule.rule) || (rule?.rules ?? []).some(visit);
  return Boolean(record?.learnerContext || record?.savedSnapshot?.learnerDependent || visit(record?.rule));
}
export function validatePersonalizedManifest(manifest, { reproducible = false } = {}) {
  inspectJson(manifest);
  checkSchema(manifest, PERSONALIZED_MANIFEST_SCHEMA);
  if (manifest.schemaVersion !== "context-lexicon.infusion/2.0") fail("CONTEXT_MANIFEST_VERSION", "Unsupported learner-aware infusion version.");
  const p = manifest.personalization;
  checkSchema(p, PERSONALIZATION_RECORD_SCHEMA);
  if (!p || p.schemaVersion !== PERSONALIZATION_VERSION || p.enabled !== true || p.rankingInfluence !== false
    || p.policyId !== PERSONALIZATION_POLICY.id || p.policyVersion !== PERSONALIZATION_POLICY.version || p.scoringVersion !== PRACTICE_SCORING_VERSION)
    fail("CONTEXT_POLICY_UNSUPPORTED", "Unsupported personalization or scoring policy.");
  checkSchema(p.evaluatedAt, time); checkSchema(p.learnerProfileId, nullable(id));
  if (!Array.isArray(p.entries) || p.entries.length > 500 || !Array.isArray(p.selectedCanonicalIds)) fail("CONTEXT_MANIFEST_INPUTS", "A bounded exact entry snapshot is required.");
  const allowed = new Set(["nodeId", "inputs", "definitionVersionId", "kind", "text", "prerequisiteNodeIds", "shortened", "fallback", "disposition"]);
  for (const e of p.entries) {
    if (Object.keys(e).some(key => !allowed.has(key))) fail("CONTEXT_MANIFEST_PRIVATE", "Only declared minimal familiarity inputs are permitted.");
    checkSchema(e.nodeId, id); if (e.inputs) checkSchema(e.inputs, FAMILIARITY_INPUT_SCHEMA);
    checkSchema(e.prerequisiteNodeIds, list(id, PERSONALIZATION_POLICY.maximumPrerequisites));
    if (!["added", "omitted-token-budget", "fallback-existing"].includes(e.disposition)) fail("CONTEXT_MANIFEST_DISPOSITION", "An explanation disposition is required.");
    if (e.disposition !== "added" && e.prerequisiteNodeIds.length) fail("CONTEXT_MANIFEST_PREREQUISITES", "Only rendered prerequisites may be recorded as added.");
  }
  if (canonicalJson(p.selectedCanonicalIds) !== canonicalJson(manifest.selectedTerms.map(e => e.nodeId))
    || p.entries.some(e => !p.selectedCanonicalIds.includes(e.nodeId)) || new Set(p.entries.map(e => e.nodeId)).size !== p.entries.length
    || p.entries.length !== p.selectedCanonicalIds.length || manifest.estimatedTokens !== estimateTokenCount(manifest.renderedOutput)
    || manifest.estimatedTokens > manifest.request.maximumTokens || p.entries.reduce((sum, e) => sum + e.prerequisiteNodeIds.length, 0) > PERSONALIZATION_POLICY.maximumPrerequisites) fail("CONTEXT_MANIFEST_INPUTS", "Manifest identities or complete rendered token count are inconsistent.");
  if (reproducible) {
    const tokens = p.entries.filter(e => e.disposition === "added").map(e => estimateTokenCount(explanationAddition(manifest.selectedTerms.find(item => item.nodeId === e.nodeId), e)));
    if (replayPersonalizedManifest(manifest) !== manifest.renderedOutput || tokens.some(n => n > PERSONALIZATION_POLICY.perEntryTokens)
      || tokens.reduce((a,b) => a+b, 0) !== p.explanationTokens) fail("CONTEXT_MANIFEST_REPRODUCTION", "The exact saved inputs do not reproduce the rendered output and budgets.");
    if (p.fallback === null && manifest.renderedOutput && !p.guardrail) fail("CONTEXT_MANIFEST_GUARDRAIL", "Personalized output requires its immutable safety guardrail.");
  }
  return manifest;
}
export function exportContextPack(result, { redacted = true } = {}) {
  if (result.manifest.schemaVersion === "context-lexicon.infusion/1.0") return validateContextPack(result.manifest);
  validatePersonalizedManifest(result.manifest, { reproducible: true });
  const manifest = structuredClone(result.manifest);
  if (redacted) {
    // Exact explanatory output remains shareable; learner inputs and request text do not.
    return { schemaVersion: CONTEXT_PACK_VERSION, redacted: true, reproducible: false,
      policyId: manifest.personalization.policyId, policyVersion: manifest.personalization.policyVersion,
      scoringVersion: manifest.personalization.scoringVersion, output: result.output,
      graphRevision: manifest.graphRevision, estimatedTokens: result.estimatedTokens,
      selectedCanonicalIds: manifest.personalization.selectedCanonicalIds };
  }
  return { schemaVersion: CONTEXT_PACK_VERSION, redacted: false, reproducible: true, manifest };
}
export function validateContextPack(raw) {
  const pack = inspectJson(raw);
  if (pack.schemaVersion === "context-lexicon.infusion/1.0") {
    if (Object.hasOwn(pack, "personalization")) fail("CONTEXT_LEGACY_PERSONALIZATION", "A legacy manifest cannot carry learner state or an undeclared personalization policy.");
    return pack;
  }
  if (pack.schemaVersion !== CONTEXT_PACK_VERSION || typeof pack.redacted !== "boolean") fail("CONTEXT_PACK_VERSION", "Unsupported context pack version.");
  if (!pack.redacted) { checkSchema(pack, FULL_CONTEXT_PACK_SCHEMA); validatePersonalizedManifest(pack.manifest, { reproducible: true }); return pack; }
  checkSchema(pack, REDACTED_CONTEXT_PACK_SCHEMA);
  if (pack.estimatedTokens !== estimateTokenCount(pack.output)) fail("CONTEXT_PACK_TOKENS", "The complete rendered token estimate is inconsistent.");
  return pack;
}
