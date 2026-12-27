import { graphRevision, isActiveEdge, shortestDistances } from "./graph.js";
import { evaluateScaffold } from "./scaffold.js";
import { clamp, estimateTokenCount, normalizeLabel, tokenJaccard, tokenizeText } from "./normalize.js";
import { isLexicalNode, nowIso } from "./model.js";
import { explainTerms, PERSONALIZATION_POLICY, PERSONALIZATION_VERSION, validatePolicy, validatePersonalizedManifest } from "./personalization.js";

export const DEFAULT_PROFILES = Object.freeze([
  {
    id: "balanced-specialist",
    name: "Balanced Specialist",
    description: "Prioritizes relevant, specific, technically useful terms without over-rewarding obscurity.",
    weights: {
      queryRelevance: 1.6,
      graphProximity: 1.25,
      specificity: 1.15,
      technicality: 1.05,
      rarity: 0.45,
      lexicalComplexity: 0.35,
      connectivity: 0.45,
      sourceConfidence: 0.9,
      ambiguityPenalty: 1.0
    }
  },
  {
    id: "high-complexity",
    name: "High Lexical Complexity",
    description: "Raises long, high-syllable, uncommon specialist language while retaining relevance constraints.",
    weights: {
      queryRelevance: 1.35,
      graphProximity: 1.0,
      specificity: 1.05,
      technicality: 1.2,
      rarity: 0.95,
      lexicalComplexity: 1.25,
      connectivity: 0.25,
      sourceConfidence: 0.7,
      ambiguityPenalty: 0.9
    }
  },
  {
    id: "strict-relevance",
    name: "Strict Relevance",
    description: "Suppresses impressive but weakly connected vocabulary.",
    weights: {
      queryRelevance: 2.0,
      graphProximity: 1.6,
      specificity: 1.2,
      technicality: 0.8,
      rarity: 0.15,
      lexicalComplexity: 0.15,
      connectivity: 0.5,
      sourceConfidence: 1.0,
      ambiguityPenalty: 1.25
    }
  },
  {
    id: "medical-guarded",
    name: "Medical — Guarded",
    description: "Rewards precise specialist terminology and confidence while strongly penalizing ambiguity.",
    weights: {
      queryRelevance: 1.9,
      graphProximity: 1.5,
      specificity: 1.4,
      technicality: 1.15,
      rarity: 0.2,
      lexicalComplexity: 0.25,
      connectivity: 0.55,
      sourceConfidence: 1.4,
      ambiguityPenalty: 1.8
    },
    instruction: "Use these terms only when relevant. Do not infer facts merely from specialized terminology. Distinguish established evidence, plausible hypotheses, and uncertainty."
  }
]);

const PROFILE_WEIGHT_KEYS = Object.freeze(Object.keys(DEFAULT_PROFILES[0].weights));
const OUTPUT_FORMATS = new Set(["comma", "newline", "prompt-block", "relationship-aware"]);

function finiteNumber(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function boundedNumber(value, fallback, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, finiteNumber(value, fallback)));
}

function boundedInteger(value, fallback, minimum) {
  return Math.max(minimum, Math.floor(finiteNumber(value, fallback)));
}

function normalizeProfile(profile) {
  const fallback = DEFAULT_PROFILES[0];
  const source = profile && typeof profile === "object" ? profile : fallback;
  const rawWeights = source.weights && typeof source.weights === "object" ? source.weights : {};
  const weights = Object.fromEntries(PROFILE_WEIGHT_KEYS.map((key) => [
    key,
    boundedNumber(rawWeights[key], fallback.weights[key], 0, 100)
  ]));

  return {
    id: String(source.id ?? fallback.id),
    name: String(source.name ?? fallback.name),
    description: String(source.description ?? fallback.description),
    weights,
    instruction: source.instruction === null || source.instruction === undefined
      ? undefined
      : String(source.instruction)
  };
}

function queryRelevance(node, promptTokens) {
  if (!promptTokens.length) return 0.35;
  const candidateText = [node.canonicalLabel, node.description, ...(node.tags ?? [])].filter(Boolean).join(" ");
  const candidateTokens = new Set(tokenizeText(candidateText));
  let matches = 0;
  for (const token of promptTokens) {
    if (candidateTokens.has(token)) matches += 1;
    else if ([...candidateTokens].some((candidate) => candidate.startsWith(token) || token.startsWith(candidate))) matches += 0.45;
  }
  const direct = normalizeLabel(candidateText).includes(normalizeLabel(promptTokens.join(" "))) ? 0.25 : 0;
  return clamp(matches / Math.max(1, Math.min(promptTokens.length, 6)) + direct);
}

function lexicalComplexity(node) {
  const letters = Number(node.features?.letterCount ?? 0);
  const syllables = Number(node.features?.syllableCount ?? 0);
  const words = Number(node.features?.wordCount ?? 1);
  return clamp((letters / 20) * 0.45 + (syllables / 7) * 0.45 + Math.min(words, 4) / 4 * 0.1);
}

function connectionCounts(edges) {
  const counts = new Map();
  for (const edge of edges) {
    counts.set(edge.sourceNodeId, (counts.get(edge.sourceNodeId) ?? 0) + 1);
    counts.set(edge.targetNodeId, (counts.get(edge.targetNodeId) ?? 0) + 1);
  }
  return counts;
}

function compileLegacyInfusion({ nodes = [], edges = [], scaffolds = [], profile, request = {}, learnerContext = null } = {}) {
  const graphNodes = Array.isArray(nodes) ? nodes : [];
  const graphEdges = Array.isArray(edges) ? edges : [];
  const availableScaffolds = Array.isArray(scaffolds) ? scaffolds : [];
  const activeProfile = normalizeProfile(profile);
  const promptTokens = tokenizeText(request.prompt ?? "");
  const seedNodeIds = [...new Set(request.seedNodeIds ?? [])];
  const seedNodeIdSet = new Set(seedNodeIds);
  const maximumRadius = boundedInteger(request.radius, 2, 0);
  const minimumConfidence = boundedNumber(request.minimumConfidence, 0.45, 0, 1);
  const activeEdges = graphEdges.filter((edge) => isActiveEdge(edge, { minimumConfidence }));
  const distances = seedNodeIds.length
    ? shortestDistances(graphNodes, activeEdges, seedNodeIds, { maxDepth: maximumRadius })
    : new Map();
  const scaffoldNodeIds = new Set();

  for (const scaffoldId of request.scaffoldIds ?? []) {
    const scaffold = availableScaffolds.find((entry) => entry.id === scaffoldId);
    if (!scaffold) continue;
    for (const node of evaluateScaffold(scaffold, graphNodes, graphEdges, learnerContext)) scaffoldNodeIds.add(node.id);
  }

  const connected = connectionCounts(activeEdges);
  const highestDegree = Math.max(1, ...connected.values());
  const weights = activeProfile.weights;
  const nodeById = new Map(graphNodes.map((node) => [node.id, node]));
  const neighborLabels = new Map();
  for (const edge of activeEdges) {
    const source = nodeById.get(edge.sourceNodeId);
    const target = nodeById.get(edge.targetNodeId);
    if (!source || !target) continue;
    if (!neighborLabels.has(source.id)) neighborLabels.set(source.id, []);
    if (!neighborLabels.has(target.id)) neighborLabels.set(target.id, []);
    neighborLabels.get(source.id).push(target.canonicalLabel);
    neighborLabels.get(target.id).push(source.canonicalLabel);
  }

  const candidates = graphNodes
    .filter((node) => node.status !== "rejected" && isLexicalNode(node))
    .map((node) => {
      const distance = distances.get(node.id);
      const query = queryRelevance(node, promptTokens);
      const inScaffold = scaffoldNodeIds.has(node.id);
      const isSeed = seedNodeIdSet.has(node.id);
      const eligible = (!seedNodeIds.length && !scaffoldNodeIds.size)
        || Number.isFinite(distance)
        || inScaffold
        || query >= 0.25;
      if (!eligible) return null;

      const components = {
        queryRelevance: query,
        graphProximity: isSeed ? 1 : Number.isFinite(distance) ? clamp(1 - distance / Math.max(1, maximumRadius + 1)) : inScaffold ? 0.65 : 0.05,
        specificity: clamp(node.features?.specificity ?? 0.5),
        technicality: clamp(node.features?.technicality ?? 0.5),
        rarity: clamp(node.features?.rarity ?? 0.5),
        lexicalComplexity: lexicalComplexity(node),
        connectivity: clamp((connected.get(node.id) ?? 0) / highestDegree),
        sourceConfidence: clamp(node.confidence ?? 0.72),
        ambiguityPenalty: clamp(node.features?.ambiguity ?? 0.25)
      };

      const positive = (
        weights.queryRelevance * components.queryRelevance
        + weights.graphProximity * components.graphProximity
        + weights.specificity * components.specificity
        + weights.technicality * components.technicality
        + weights.rarity * components.rarity
        + weights.lexicalComplexity * components.lexicalComplexity
        + weights.connectivity * components.connectivity
        + weights.sourceConfidence * components.sourceConfidence
      );
      const score = positive - weights.ambiguityPenalty * components.ambiguityPenalty;

      return {
        nodeId: node.id,
        label: node.canonicalLabel,
        score,
        components,
        estimatedTokens: estimateTokenCount(node.canonicalLabel) + 1,
        tags: node.tags ?? [],
        contextLabels: [...new Set(neighborLabels.get(node.id) ?? [])]
          .sort((left, right) => String(left).localeCompare(String(right)))
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));

  const maximumTerms = boundedInteger(request.maximumTerms, 80, 1);
  const maximumTokens = boundedInteger(request.maximumTokens, 320, 8);
  const outputFormat = OUTPUT_FORMATS.has(request.outputFormat) ? request.outputFormat : "comma";
  const selected = [];

  for (const candidate of candidates) {
    if (selected.length >= maximumTerms) break;
    const redundant = selected.some((existing) => (
      tokenJaccard(existing.label, candidate.label) >= 0.72
      || normalizeLabel(existing.label) === normalizeLabel(candidate.label)
    ));
    if (redundant) continue;

    const adjusted = {
      ...candidate,
      score: Number(candidate.score.toFixed(6)),
      selectionReason: candidate.components.queryRelevance >= 0.6
        ? "strong query relevance"
        : candidate.components.graphProximity >= 0.65
          ? "close graph relationship"
          : candidate.components.technicality >= 0.8
            ? "high-value specialist terminology"
            : "balanced profile fit"
    };
    const tentative = [...selected, adjusted];
    if (estimateTokenCount(renderOutput(tentative, outputFormat, activeProfile)) > maximumTokens) continue;
    selected.push(adjusted);
  }

  const output = renderOutput(selected, outputFormat, activeProfile);
  const estimatedTokens = estimateTokenCount(output);
  return {
    output,
    selected,
    candidateCount: candidates.length,
    estimatedTokens,
    manifest: {
      schemaVersion: "context-lexicon.infusion/1.0",
      compilerVersion: "deterministic-v1.1",
      generatedAt: nowIso(),
      graphRevision: graphRevision(graphNodes, graphEdges),
      profile: {
        id: activeProfile.id,
        name: activeProfile.name,
        description: activeProfile.description,
        weights: { ...activeProfile.weights },
        instruction: activeProfile.instruction ?? null
      },
      request: {
        prompt: request.prompt ?? "",
        seedNodeIds,
        scaffoldIds: request.scaffoldIds ?? [],
        radius: maximumRadius,
        minimumConfidence,
        maximumTerms,
        maximumTokens,
        outputFormat
      },
      candidateCount: candidates.length,
      estimatedTokens,
      selectedTerms: selected.map(({ nodeId, label, score, components, selectionReason }) => ({
        nodeId,
        label,
        score,
        components,
        selectionReason
      })),
      renderedOutput: output
    }
  };
}

export function compileInfusion(input = {}) {
  const enabled = input.request?.personalization?.enabled === true;
  if (!enabled) return compileLegacyInfusion({ ...input, learnerContext: null });
  const policy = validatePolicy(input.request.personalization.policy ?? PERSONALIZATION_POLICY);
  const context = input.learnerContext;
  const usable = Boolean(context?.learnerProfileId && context.scoringVersion === policy.scoringVersion && context.entries?.some(e => e.learning));
  const result = compileLegacyInfusion({ ...input, request: { ...input.request, maximumTerms: Math.min(500, boundedInteger(input.request.maximumTerms, 80, 1)) }, learnerContext: usable ? context : null });
  const activeProfile = normalizeProfile(input.profile);
  const maximumTokens = result.manifest.request.maximumTokens;
  let selected = [...result.selected];
  const guardrail = usable ? `\nLearner guardrail: ${policy.highStakesGuardrail}` : "";
  while (selected.length && estimateTokenCount(renderOutput(selected, result.manifest.request.outputFormat, activeProfile) + guardrail) > maximumTokens) selected.pop();
  const base = renderOutput(selected, result.manifest.request.outputFormat, activeProfile);
  let output = base ? base + guardrail : "";
  let explanationTokens = 0;
  const entries = usable ? explainTerms(selected, { nodes: input.nodes ?? [], edges: input.edges ?? [], context, policy,
    minimumConfidence: result.manifest.request.minimumConfidence })
    : selected.map(item => ({ nodeId: item.nodeId, inputs: null, definitionVersionId: null, kind: "fallback", text: "",
      prerequisiteNodeIds: [], shortened: false, fallback: context?.learnerProfileId ? "missing-familiarity" : "missing-learner" }));
  for (const entry of entries) {
    const item = selected.find(item => item.nodeId === entry.nodeId);
    const addition = explanationAddition(item, entry);
    const tokens = estimateTokenCount(addition);
    const fits = explanationTokens + tokens <= policy.totalExplanationTokens && estimateTokenCount(output + addition) <= maximumTokens;
    entry.disposition = !entry.inputs ? "fallback-existing" : fits && addition ? "added" : "omitted-token-budget";
    if (fits && addition) { output += addition; explanationTokens += tokens; }
    else entry.prerequisiteNodeIds = [];
  }
  const estimatedTokens = estimateTokenCount(output);
  const manifest = { ...result.manifest, schemaVersion: "context-lexicon.infusion/2.0", compilerVersion: "deterministic-v1.2-personalized",
    estimatedTokens, renderedOutput: output,
    selectedTerms: selected.map(({ nodeId, label, score, components, selectionReason, contextLabels }) => ({ nodeId, label, score, components, selectionReason, contextLabels })),
    personalization: { schemaVersion: PERSONALIZATION_VERSION, enabled: true, learnerProfileId: usable ? context.learnerProfileId : null,
      scoringVersion: policy.scoringVersion, policyId: policy.id, policyVersion: policy.version, rankingInfluence: false,
      evaluatedAt: context?.evaluatedAt ?? input.request.personalization.evaluatedAt ?? nowIso(),
      selectedCanonicalIds: selected.map(item => item.nodeId), entries,
      fallback: usable ? null : context?.learnerProfileId ? "missing-familiarity" : "missing-learner", guardrail: base ? guardrail : "", explanationTokens } };
  validatePersonalizedManifest(manifest, { reproducible: true });
  return { ...result, selected, output, estimatedTokens, manifest };
}

export function reproducePersonalizedOutput(manifest) {
  validatePersonalizedManifest(manifest, { reproducible: true });
  return replayPersonalizedManifest(manifest);
}
import { renderOutput, explanationAddition, replayPersonalizedManifest } from "./infusionRendering.js";
