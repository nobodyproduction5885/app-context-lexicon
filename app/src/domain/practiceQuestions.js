import { normalizeLabel, textSimilarity } from "./normalize.js";

export const PRACTICE_QUESTION_VERSION = "context-lexicon.practice-question/1.0";

function hashText(value) {
  let hash = 2166136261;
  for (const character of String(value)) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function deterministicRank(seed, value) {
  return hashText(`${seed}\u0000${value}`);
}

export function deterministicOrder(values, seed, key = (value) => value.id) {
  return [...values].sort((left, right) => deterministicRank(seed, key(left)).localeCompare(deterministicRank(seed, key(right))) || String(key(left)).localeCompare(String(key(right))));
}

function stableOption(id, label, kind, metadata = {}) {
  return Object.freeze({ id, label, kind, ...metadata });
}

function candidatePool(targetNode, candidates = []) {
  const targetLabel = normalizeLabel(targetNode.canonicalLabel);
  return candidates.filter((candidate) => candidate?.node?.id && candidate.node.id !== targetNode.id
      && candidate.definition?.shortDefinition && normalizeLabel(candidate.node.canonicalLabel) !== targetLabel)
    .map((candidate) => ({ ...candidate, similarity: textSimilarity(targetNode.canonicalLabel, candidate.node.canonicalLabel) }))
    .sort((left, right) => right.similarity - left.similarity
      || String(left.node.kind).localeCompare(String(right.node.kind))
      || left.node.canonicalLabel.localeCompare(right.node.canonicalLabel)
      || left.node.id.localeCompare(right.node.id));
}

function distractors(targetNode, candidates, count, seed) {
  const nearby = candidatePool(targetNode, candidates).slice(0, Math.max(count * 8, 24));
  return deterministicOrder(nearby, seed, (candidate) => candidate.node.id).slice(0, count);
}

function baseQuestion({ id, node, definition, mode, prompt, options, correctOptionIds, difficulty, seed }) {
  return Object.freeze({
    schemaVersion: PRACTICE_QUESTION_VERSION,
    id,
    version: 1,
    nodeId: node.id,
    sourceDefinitionVersionId: definition.id,
    mode,
    prompt,
    options: deterministicOrder(options, seed, (option) => option.id),
    correctOptionIds: [...correctOptionIds].sort(),
    difficulty,
    qualityConfidence: 1,
    provenance: { kind: "deterministic-local", generatorVersion: "context-lexicon.local-question-generator/1.0" },
    status: "active"
  });
}

export function generateDefinitionRecognition({ node, definition, candidates = [], seed = "default", optionCount = 4 }) {
  if (!node?.id || !definition?.id || !definition.shortDefinition) throw new Error("An accepted node and definition are required.");
  const count = Math.max(2, Math.min(6, Math.floor(optionCount)));
  const wrong = distractors(node, candidates, count - 1, `${seed}:definition`);
  if (wrong.length < count - 1) return null;
  const correctId = `definition:${definition.id}`;
  return baseQuestion({
    id: `question:local:${hashText(`${node.id}:definition-recognition:${definition.id}`)}`,
    node, definition, mode: "definition-recognition",
    prompt: `Which definition best matches “${node.canonicalLabel}”?`,
    options: [stableOption(correctId, definition.shortDefinition, "definition", { nodeId: node.id }),
      ...wrong.map((candidate) => stableOption(`definition:${candidate.definition.id}`, candidate.definition.shortDefinition, "definition", { nodeId: candidate.node.id }))],
    correctOptionIds: [correctId], difficulty: 0.35, seed
  });
}

export function generateReverseRecognition({ node, definition, candidates = [], seed = "default", optionCount = 4 }) {
  if (!node?.id || !definition?.id || !definition.shortDefinition) throw new Error("An accepted node and definition are required.");
  const count = Math.max(2, Math.min(6, Math.floor(optionCount)));
  const wrong = distractors(node, candidates, count - 1, `${seed}:reverse`);
  if (wrong.length < count - 1) return null;
  const correctId = `node:${node.id}`;
  return baseQuestion({
    id: `question:local:${hashText(`${node.id}:reverse-recognition:${definition.id}`)}`,
    node, definition, mode: "reverse-recognition",
    prompt: definition.shortDefinition,
    options: [stableOption(correctId, node.canonicalLabel, "term", { nodeId: node.id }),
      ...wrong.map((candidate) => stableOption(`node:${candidate.node.id}`, candidate.node.canonicalLabel, "term", { nodeId: candidate.node.id }))],
    correctOptionIds: [correctId], difficulty: 0.45, seed
  });
}

export function generateExampleIdentification({ node, definition, seed = "default" }) {
  const examples = definition?.examples ?? [], nonExamples = definition?.nonExamples ?? [];
  if (!node?.id || !definition?.id || !examples.length || !nonExamples.length) return null;
  const positive = examples.slice(0, 2).map((label, index) => stableOption(`example:${definition.id}:${index}`, label, "example", { isExample: true }));
  const negative = nonExamples.slice(0, 2).map((label, index) => stableOption(`non-example:${definition.id}:${index}`, label, "example", { isExample: false }));
  const options = [...positive, ...negative];
  if (options.length < 2) return null;
  return baseQuestion({
    id: `question:local:${hashText(`${node.id}:example-identification:${definition.id}`)}`,
    node, definition, mode: "example-identification",
    prompt: `Which option${positive.length > 1 ? "s are" : " is"} a valid example of “${node.canonicalLabel}”?`,
    options, correctOptionIds: positive.map((option) => option.id), difficulty: 0.55, seed
  });
}

export function generateLocalQuestionSet({ node, definition, candidates = [], seed = "default" }) {
  return [
    generateDefinitionRecognition({ node, definition, candidates, seed }),
    generateReverseRecognition({ node, definition, candidates, seed }),
    generateExampleIdentification({ node, definition, seed })
  ].filter(Boolean);
}
