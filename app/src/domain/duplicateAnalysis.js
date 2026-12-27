import { createId } from "./model.js";
import { normalizeLabel, textSimilarity, tokenizeText } from "./normalize.js";
import { summarizeImportPlan } from "./importIntegrity.js";

export const DUPLICATE_ANALYSIS_LIMITS = Object.freeze({
  maxComparisonsPerCandidate: 160,
  maxSuggestionsPerCandidate: 3,
  defaultCandidateChunkSize: 100,
  defaultIndexChunkSize: 1_000,
  softCandidateWarning: 5_000,
  maxExistingNodes: 100_000,
  prefixLength: 4,
  lengthBandSize: 4,
  maxTokensPerLabel: 6,
  maxNgramsPerLabel: 8
});

export const CANONICAL_REVISION_SCHEMA_VERSION = "context-lexicon.canonical-revision/1.0";

const ANALYSIS_DIAGNOSTIC_CODES = new Set([
  "DUPLICATE_ANALYSIS_LARGE_BATCH",
  "DUPLICATE_ANALYSIS_CAPPED"
]);

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function computeCanonicalGraphRevision(nodes = [], edges = []) {
  const payload = stableJson({
    nodes: [...nodes].sort((left, right) => String(left.id).localeCompare(String(right.id))),
    edges: [...edges].sort((left, right) => String(left.id).localeCompare(String(right.id)))
  });
  let hash = 2166136261;
  for (let index = 0; index < payload.length; index += 1) {
    hash ^= payload.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `canonical-graph-v1:${nodes.length}:${edges.length}:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function diagnostic(draft, severity, code, message) {
  draft.diagnostics.push({ severity, code, message });
}

function stableExistingNodeOrder(left, right) {
  return String(left.normalizedLabel ?? normalizeLabel(left.canonicalLabel)).localeCompare(String(right.normalizedLabel ?? normalizeLabel(right.canonicalLabel)))
    || String(left.kind ?? "").localeCompare(String(right.kind ?? ""))
    || String(left.id ?? "").localeCompare(String(right.id ?? ""));
}

function compactLabel(value) {
  return normalizeLabel(value).replace(/[^\p{L}\p{N}]+/gu, "");
}

function representativeNgrams(value, size = 3, maximum = DUPLICATE_ANALYSIS_LIMITS.maxNgramsPerLabel) {
  const compact = compactLabel(value);
  if (!compact) return [];
  if (compact.length <= size) return [compact];
  const grams = [...new Set(Array.from(
    { length: compact.length - size + 1 },
    (_, index) => compact.slice(index, index + size)
  ))];
  if (grams.length <= maximum) return grams;
  const selected = [];
  for (let index = 0; index < maximum; index += 1) {
    selected.push(grams[Math.round(index * (grams.length - 1) / Math.max(1, maximum - 1))]);
  }
  return [...new Set(selected)];
}

function prepareEntry(node) {
  const normalizedLabel = node.normalizedLabel ?? normalizeLabel(node.canonicalLabel);
  const compact = compactLabel(normalizedLabel);
  return {
    node,
    id: String(node.id ?? ""),
    normalizedLabel,
    compact,
    length: compact.length,
    lengthBand: Math.floor(compact.length / DUPLICATE_ANALYSIS_LIMITS.lengthBandSize),
    prefix: compact.slice(0, DUPLICATE_ANALYSIS_LIMITS.prefixLength),
    tokens: tokenizeText(node.canonicalLabel).slice(0, DUPLICATE_ANALYSIS_LIMITS.maxTokensPerLabel),
    ngrams: representativeNgrams(compact)
  };
}

function emptyIndex(entries) {
  return {
    entries,
    exact: new Map(),
    prefixes: new Map(),
    lengthBands: new Map(),
    tokens: new Map(),
    ngrams: new Map()
  };
}

function addBucket(map, key, entry) {
  if (key === null || key === undefined || key === "") return;
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(entry);
}

function indexEntry(index, entry) {
  addBucket(index.exact, entry.normalizedLabel, entry);
  addBucket(index.prefixes, entry.prefix, entry);
  addBucket(index.lengthBands, entry.lengthBand, entry);
  for (const token of entry.tokens) addBucket(index.tokens, token, entry);
  for (const ngram of entry.ngrams) addBucket(index.ngrams, ngram, entry);
}

function finalizeIndex(index) {
  for (const map of [index.exact, index.prefixes, index.lengthBands, index.tokens, index.ngrams]) {
    for (const bucket of map.values()) {
      bucket.sort((left, right) => left.normalizedLabel.localeCompare(right.normalizedLabel) || left.id.localeCompare(right.id));
    }
  }
  return index;
}

function validateExistingNodes(existingNodes) {
  if (!Array.isArray(existingNodes)) throw new Error("Existing nodes must be an array.");
  if (existingNodes.length > DUPLICATE_ANALYSIS_LIMITS.maxExistingNodes) {
    throw new Error(`Duplicate analysis supports at most ${DUPLICATE_ANALYSIS_LIMITS.maxExistingNodes.toLocaleString()} existing nodes in the browser runtime.`);
  }
}

export function buildDuplicateCandidateIndex(existingNodes = []) {
  validateExistingNodes(existingNodes);
  const entries = [...existingNodes].sort(stableExistingNodeOrder).map(prepareEntry);
  const index = emptyIndex(entries);
  for (const entry of entries) indexEntry(index, entry);
  return finalizeIndex(index);
}

function cancelledAnalysisError() {
  const error = new Error("Import analysis was cancelled.");
  error.name = "AbortError";
  return error;
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw cancelledAnalysisError();
}

function defaultYieldControl() {
  // A task-queue boundary keeps UI controls and timers observable across supported browsers.
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export async function buildDuplicateCandidateIndexAsync(existingNodes = [], options = {}) {
  validateExistingNodes(existingNodes);
  const signal = options.signal ?? null;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const yieldControl = typeof options.yieldControl === "function" ? options.yieldControl : defaultYieldControl;
  const chunkSize = Math.max(1, Math.min(5_000, Math.floor(Number(options.chunkSize ?? DUPLICATE_ANALYSIS_LIMITS.defaultIndexChunkSize))));
  throwIfCancelled(signal);

  const entries = [...existingNodes].sort(stableExistingNodeOrder).map(prepareEntry);
  const index = emptyIndex(entries);
  onProgress({ stage: "indexing", processed: 0, total: entries.length, percent: entries.length ? 0 : 100 });
  for (let offset = 0; offset < entries.length; offset += chunkSize) {
    throwIfCancelled(signal);
    const end = Math.min(entries.length, offset + chunkSize);
    for (let indexPosition = offset; indexPosition < end; indexPosition += 1) indexEntry(index, entries[indexPosition]);
    onProgress({
      stage: "indexing",
      processed: end,
      total: entries.length,
      percent: entries.length ? Math.round(end / entries.length * 100) : 100
    });
    if (end < entries.length) {
      await yieldControl();
      throwIfCancelled(signal);
    }
  }
  return finalizeIndex(index);
}

function lowerBound(entries, normalizedLabel) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (entries[middle].normalizedLabel.localeCompare(normalizedLabel) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

function nearbyBucketEntries(entries = [], normalizedLabel, maximum = 40) {
  if (entries.length <= maximum) return entries;
  const result = [];
  let right = lowerBound(entries, normalizedLabel);
  let left = right - 1;
  while (result.length < maximum && (left >= 0 || right < entries.length)) {
    if (right < entries.length) result.push(entries[right++]);
    if (result.length < maximum && left >= 0) result.push(entries[left--]);
  }
  return result;
}

function addBlockedEntries(pool, entries, normalizedLabel, maximum, score) {
  for (const entry of nearbyBucketEntries(entries, normalizedLabel, maximum)) {
    const current = pool.get(entry.id);
    if (!current) pool.set(entry.id, { entry, score });
    else current.score += score;
  }
}

export function suggestProbableDuplicates(candidate, index, options = {}) {
  const maximumComparisons = Math.max(1, Math.floor(Number(options.maximumComparisons ?? DUPLICATE_ANALYSIS_LIMITS.maxComparisonsPerCandidate)));
  const maximumSuggestions = Math.max(1, Math.floor(Number(options.maximumSuggestions ?? DUPLICATE_ANALYSIS_LIMITS.maxSuggestionsPerCandidate)));
  const normalizedLabel = candidate.normalizedLabel ?? normalizeLabel(candidate.canonicalLabel);
  const compact = compactLabel(normalizedLabel);
  const lengthBand = Math.floor(compact.length / DUPLICATE_ANALYSIS_LIMITS.lengthBandSize);
  const prefix = compact.slice(0, DUPLICATE_ANALYSIS_LIMITS.prefixLength);
  const tokens = tokenizeText(candidate.canonicalLabel).slice(0, DUPLICATE_ANALYSIS_LIMITS.maxTokensPerLabel);
  const ngrams = representativeNgrams(compact);
  const pool = new Map();

  addBlockedEntries(pool, index.prefixes.get(prefix), normalizedLabel, 64, 8);
  addBlockedEntries(pool, index.lengthBands.get(lengthBand), normalizedLabel, 48, 4);
  addBlockedEntries(pool, index.lengthBands.get(lengthBand - 1), normalizedLabel, 24, 2);
  addBlockedEntries(pool, index.lengthBands.get(lengthBand + 1), normalizedLabel, 24, 2);
  for (const token of tokens) addBlockedEntries(pool, index.tokens.get(token), normalizedLabel, 32, 6);
  for (const ngram of ngrams) addBlockedEntries(pool, index.ngrams.get(ngram), normalizedLabel, 16, 1);

  const ranked = [...pool.values()].sort((left, right) => (
    right.score - left.score
    || Math.abs(left.entry.length - compact.length) - Math.abs(right.entry.length - compact.length)
    || left.entry.normalizedLabel.localeCompare(right.entry.normalizedLabel)
    || left.entry.id.localeCompare(right.entry.id)
  ));
  const compared = ranked.slice(0, maximumComparisons).map(({ entry }) => ({
    node: entry.node,
    similarity: textSimilarity(candidate.canonicalLabel, entry.node.canonicalLabel)
  }));
  const suggestions = compared
    .filter((entry) => entry.similarity >= 0.88)
    .sort((left, right) => right.similarity - left.similarity || stableExistingNodeOrder(left.node, right.node))
    .slice(0, maximumSuggestions);

  return {
    suggestions,
    comparisons: compared.length,
    blockedCandidateCount: ranked.length,
    capped: ranked.length > maximumComparisons
  };
}

function clearAnalysisDiagnostics(draft) {
  draft.diagnostics = draft.diagnostics.filter((item) => !ANALYSIS_DIAGNOSTIC_CODES.has(item.code));
}

function createAnalysisState(draft, existingNodes, existingEdges, index, revisionIncludesEdges) {
  clearAnalysisDiagnostics(draft);
  const conflicts = [];
  const decisions = new Map();
  const metrics = {
    existingNodes: existingNodes.length,
    importedCandidates: draft.candidateNodes.length,
    expensiveComparisons: 0,
    maximumComparisonsPerCandidate: DUPLICATE_ANALYSIS_LIMITS.maxComparisonsPerCandidate,
    cappedCandidates: 0,
    probableSuggestions: 0,
    exhaustive: true
  };
  if (draft.candidateNodes.length >= DUPLICATE_ANALYSIS_LIMITS.softCandidateWarning) {
    diagnostic(draft, "warning", "DUPLICATE_ANALYSIS_LARGE_BATCH", `This import contains ${draft.candidateNodes.length.toLocaleString()} candidates. Probable-duplicate analysis will run in bounded chunks with progress and cancellation.`);
  }
  return {
    draft,
    existingNodes,
    existingEdges,
    index,
    conflicts,
    decisions,
    metrics,
    canonicalRevision: {
      schemaVersion: CANONICAL_REVISION_SCHEMA_VERSION,
      value: computeCanonicalGraphRevision(existingNodes, existingEdges),
      includesEdges: revisionIncludesEdges
    }
  };
}

function analyzeCandidate(candidate, state) {
  const exact = state.index.exact.get(candidate.normalizedLabel) ?? [];
  const compatible = exact.filter((entry) => entry.node.kind === candidate.kind).map((entry) => entry.node);
  if (exact.length === 1 && compatible.length === 1) {
    const sameKind = compatible[0];
    state.conflicts.push({
      id: createId("conflict"),
      type: "EXACT_EXISTING_NODE",
      candidateTempId: candidate.tempId,
      existingNodeIds: [sameKind.id],
      message: `“${candidate.canonicalLabel}” already exists as ${sameKind.kind}.`,
      recommendedAction: "reuse"
    });
    state.decisions.set(candidate.tempId, { action: "reuse", existingNodeId: sameKind.id });
    return;
  }
  if (exact.length) {
    const exactNodes = exact.map((entry) => entry.node);
    state.conflicts.push({
      id: createId("conflict"),
      type: "AMBIGUOUS_LABEL",
      candidateTempId: candidate.tempId,
      existingNodeIds: exactNodes.map((node) => node.id),
      message: compatible.length > 1
        ? `“${candidate.canonicalLabel}” has ${compatible.length} compatible canonical senses; choose one explicitly or create a separate sense.`
        : `“${candidate.canonicalLabel}” has ${exactNodes.length} exact canonical label match${exactNodes.length === 1 ? "" : "es"} across object types or senses.`,
      recommendedAction: "create"
    });
    state.decisions.set(candidate.tempId, { action: "create" });
    return;
  }

  const probable = suggestProbableDuplicates(candidate, state.index);
  state.metrics.expensiveComparisons += probable.comparisons;
  if (probable.capped) {
    state.metrics.cappedCandidates += 1;
    state.metrics.exhaustive = false;
  }
  state.metrics.probableSuggestions += probable.suggestions.length;
  if (probable.suggestions.length) {
    state.conflicts.push({
      id: createId("conflict"),
      type: "POSSIBLE_DUPLICATE_SENSE",
      candidateTempId: candidate.tempId,
      existingNodeIds: probable.suggestions.map((entry) => entry.node.id),
      message: `“${candidate.canonicalLabel}” resembles ${probable.suggestions.map((entry) => `“${entry.node.canonicalLabel}”`).join(", ")}.`,
      recommendedAction: "create",
      analysis: {
        comparisons: probable.comparisons,
        blockedCandidateCount: probable.blockedCandidateCount,
        capped: probable.capped
      }
    });
  }
  state.decisions.set(candidate.tempId, { action: "create" });
}

function finalizeAnalysis(state) {
  if (state.metrics.cappedCandidates) {
    diagnostic(state.draft, "warning", "DUPLICATE_ANALYSIS_CAPPED", `Probable-duplicate analysis reached its ${state.metrics.maximumComparisonsPerCandidate}-comparison cap for ${state.metrics.cappedCandidates.toLocaleString()} candidate${state.metrics.cappedCandidates === 1 ? "" : "s"}. Suggestions are deterministic but not exhaustive.`);
  }
  const analysis = {
    draft: state.draft,
    conflicts: state.conflicts,
    decisions: state.decisions,
    duplicateAnalysis: { ...state.metrics },
    canonicalRevision: state.canonicalRevision,
    summary: {
      candidateNodes: state.draft.candidateNodes.length,
      candidateEdges: state.draft.candidateEdges.length,
      candidateScaffolds: state.draft.candidateScaffolds.length,
      candidateCollections: state.draft.candidateCollections.length,
      exactMatches: state.conflicts.filter((conflict) => conflict.type === "EXACT_EXISTING_NODE").length,
      ambiguousLabels: state.conflicts.filter((conflict) => conflict.type === "AMBIGUOUS_LABEL").length,
      possibleDuplicates: state.conflicts.filter((conflict) => conflict.type === "POSSIBLE_DUPLICATE_SENSE").length,
      diagnostics: state.draft.diagnostics.length,
      duplicateAnalysis: { ...state.metrics }
    }
  };
  const plan = summarizeImportPlan(analysis, {}, state.existingNodes, state.existingEdges);
  analysis.referenceDiagnostics = plan.diagnostics;
  analysis.summary.unresolvedReferences = plan.counts.unresolvedReferences;
  return analysis;
}

export function analyzeImportDraft(draft, existingNodes = [], existingEdges = []) {
  const stableExistingNodes = [...existingNodes].sort(stableExistingNodeOrder);
  const stableExistingEdges = [...existingEdges];
  const index = buildDuplicateCandidateIndex(stableExistingNodes);
  const state = createAnalysisState(draft, stableExistingNodes, stableExistingEdges, index, true);
  for (const candidate of draft.candidateNodes) analyzeCandidate(candidate, state);
  return finalizeAnalysis(state);
}

export async function analyzeImportDraftAsync(draft, existingNodes = [], options = {}) {
  const signal = options.signal ?? null;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const yieldControl = typeof options.yieldControl === "function" ? options.yieldControl : defaultYieldControl;
  const candidateChunkSize = Math.max(1, Math.min(1_000, Math.floor(Number(options.candidateChunkSize ?? DUPLICATE_ANALYSIS_LIMITS.defaultCandidateChunkSize))));
  const indexChunkSize = Math.max(1, Math.min(5_000, Math.floor(Number(options.indexChunkSize ?? DUPLICATE_ANALYSIS_LIMITS.defaultIndexChunkSize))));
  throwIfCancelled(signal);

  const stableExistingNodes = [...existingNodes].sort(stableExistingNodeOrder);
  const stableExistingEdges = [...(options.existingEdges ?? [])];
  const index = await buildDuplicateCandidateIndexAsync(stableExistingNodes, {
    signal,
    chunkSize: indexChunkSize,
    yieldControl,
    onProgress
  });
  const state = createAnalysisState(draft, stableExistingNodes, stableExistingEdges, index, true);
  const total = draft.candidateNodes.length;
  onProgress({ stage: "comparing", processed: 0, total, percent: total ? 0 : 100, comparisons: 0, cappedCandidates: 0 });

  for (let offset = 0; offset < total; offset += candidateChunkSize) {
    throwIfCancelled(signal);
    const end = Math.min(total, offset + candidateChunkSize);
    for (let candidateIndex = offset; candidateIndex < end; candidateIndex += 1) analyzeCandidate(draft.candidateNodes[candidateIndex], state);
    onProgress({
      stage: "comparing",
      processed: end,
      total,
      percent: total ? Math.round(end / total * 100) : 100,
      comparisons: state.metrics.expensiveComparisons,
      cappedCandidates: state.metrics.cappedCandidates
    });
    if (end < total) {
      await yieldControl();
      throwIfCancelled(signal);
    }
  }

  const analysis = finalizeAnalysis(state);
  onProgress({
    stage: "complete",
    processed: total,
    total,
    percent: 100,
    comparisons: analysis.duplicateAnalysis.expensiveComparisons,
    cappedCandidates: analysis.duplicateAnalysis.cappedCandidates
  });
  return analysis;
}
