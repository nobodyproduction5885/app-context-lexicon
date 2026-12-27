import { PRACTICE_SCORING_VERSION } from "./practiceScoring.js";
import { CANONICAL_RESOLUTION_SCHEMA } from "./curationContracts.js";

// Schema-only catalog: no persistence or Dictionary catalog imports.
export const PERSONALIZATION_VERSION = "context-lexicon.personalization/1.0";
export const CONTEXT_PACK_VERSION = "context-lexicon.context-pack/1.0";
const freeze = value => { for (const child of Object.values(value)) if (child && typeof child === "object") freeze(child); return Object.freeze(value); };
export const PERSONALIZATION_POLICY = freeze({
  schemaVersion: "context-lexicon.personalization-policy/1.0", id: "explanatory-context", version: "1.0",
  scoringVersion: PRACTICE_SCORING_VERSION, rankingInfluence: false, staleThreshold: 0.7,
  freshnessPolicy: "cached-evidence-decay/1.0", levelThresholds: [10, 30, 50, 70, 88],
  prerequisiteDepth: 1, maximumPrerequisites: 8, maximumExplainedTerms: 80, perEntryTokens: 160, totalExplanationTokens: 640,
  missingDefinition: "retain-canonical-label", missingFamiliarity: "existing-rendering", ambiguousDefinition: "accepted-preferred-exact-sense-only",
  highStakesGuardrail: "Familiarity is a learning estimate, not factual authority or professional certification. Retain medical, legal, financial and safety safeguards; verify claims against attributable evidence."
});
const id = { type: "string", minLength: 1, maxLength: 512, pattern: "^[^\\s\\u0000-\\u001f\\u007f]+$" };
const time = { type: "string", format: "date-time", minLength: 20, maxLength: 30 };
const text = maxLength => ({ type: "string", maxLength });
const nullable = schema => ({ anyOf: [schema, { type: "null" }] });
const num = (minimum, maximum) => ({ type: "number", minimum, maximum });
const int = (minimum, maximum) => ({ type: "integer", minimum, maximum });
const list = (items, maxItems, uniqueItems = false) => ({ type: "array", items, maxItems, ...(uniqueItems ? { uniqueItems: true } : {}) });
const object = (properties, optional = []) => ({ type: "object", properties, required: Object.keys(properties).filter(k => !optional.includes(k)), additionalProperties: false });
export const FAMILIARITY_INPUT_SCHEMA = object({
  selfLevel: nullable(int(0, 5)), evidenceStatus: { enum: ["untested", "lightly-tested", "tested", "validated"] },
  testedMastery: num(0, 100), currentReadiness: num(0, 100), currentLevel: int(0, 5), historicalBest: nullable(int(0, 5)), freshness: num(0, 1),
  lastPracticedAt: nullable(time), nextPracticeAt: nullable(time), scoringVersion: { const: PRACTICE_SCORING_VERSION }
});
export const PERSONALIZATION_RECORD_SCHEMA = object({ schemaVersion: { const: PERSONALIZATION_VERSION }, enabled: { const: true }, learnerProfileId: nullable(id),
  scoringVersion: { const: PRACTICE_SCORING_VERSION }, policyId: { const: PERSONALIZATION_POLICY.id }, policyVersion: { const: PERSONALIZATION_POLICY.version }, rankingInfluence: { const: false },
  evaluatedAt: time, selectedCanonicalIds: list(id, 500, true), entries: list(object({ nodeId: id, inputs: nullable(FAMILIARITY_INPUT_SCHEMA), definitionVersionId: nullable(id),
    kind: { enum: ["fallback", "definition-and-prerequisites", "definition-and-example", "reminder", "distinctions", "advanced-usage", "explanatory-anchor"] }, text: text(4000),
    prerequisiteNodeIds: list(id, 8, true), shortened: { type: "boolean" }, fallback: { enum: [null, "missing-learner", "missing-familiarity", "missing-definition"] },
    disposition: { enum: ["added", "omitted-token-budget", "fallback-existing"] } }), 500),
  fallback: { enum: [null, "missing-learner", "missing-familiarity"] }, guardrail: { enum: ["", `\nLearner guardrail: ${PERSONALIZATION_POLICY.highStakesGuardrail}`] }, explanationTokens: int(0, PERSONALIZATION_POLICY.totalExplanationTokens) });
const weightNames = ["queryRelevance", "graphProximity", "specificity", "technicality", "rarity", "lexicalComplexity", "connectivity", "sourceConfidence", "ambiguityPenalty"];
const components = object(Object.fromEntries(weightNames.map(key => [key, num(0, 1)])));
const weights = object(Object.fromEntries(weightNames.map(key => [key, num(0, 100)])));
const selectedTerm = object({ nodeId: id, label: text(4096), score: { type: "number" }, components, selectionReason: text(1000), contextLabels: list(text(4096), 25000) });
export const PERSONALIZED_MANIFEST_SCHEMA = object({
  schemaVersion: { const: "context-lexicon.infusion/2.0" }, compilerVersion: { const: "deterministic-v1.2-personalized" }, generatedAt: time, graphRevision: id,
  profile: object({ id, name: text(4096), description: text(20000), weights, instruction: nullable(text(20000)) }),
  request: object({ prompt: text(1000000), seedNodeIds: list(id, 25000, true), scaffoldIds: list(id, 2000), radius: int(0, 64), minimumConfidence: num(0, 1),
    maximumTerms: int(1, 500), maximumTokens: int(8, 1000000), outputFormat: { enum: ["comma", "newline", "prompt-block", "relationship-aware"] } }),
  candidateCount: int(0, 25000), estimatedTokens: int(0, 1000000), selectedTerms: list(selectedTerm, 500), renderedOutput: text(1000000), personalization: PERSONALIZATION_RECORD_SCHEMA
});
export const LEARNER_SCAFFOLD_CONTEXT_SCHEMA = object({ schemaVersion: { const: "context-lexicon.learner-scaffold/1.0" }, learnerProfileId: id, scoringVersion: { const: PRACTICE_SCORING_VERSION } });
export const LEARNER_SCAFFOLD_SNAPSHOT_SCHEMA = object({ schemaVersion: { const: "context-lexicon.learner-scaffold-snapshot/1.0" }, learnerDependent: { const: true }, learnerProfileId: id,
  scoringVersion: { const: PRACTICE_SCORING_VERSION }, evaluatedAt: time, inputsRevision: { type: "string", pattern: "^[a-f0-9]{64}$" }, cacheIdentity: { type: "string", pattern: "^[a-f0-9]{64}$" }, memberNodeIds: list(id, 25000, true) });
export const LEARNER_SCAFFOLD_SCHEMA = object({ id, name: { type: "string", minLength: 1, maxLength: 4096 }, description: text(20000), mode: { enum: ["live", "cached", "snapshot", "hybrid"] },
  rule: { type: "object" }, pinnedIncludes: list(id, 25000, true), pinnedExcludes: list(id, 25000, true), sourceIds: list(id, 25000, true), metadata: { type: "object" }, createdAt: time, updatedAt: time,
  learnerContext: LEARNER_SCAFFOLD_CONTEXT_SCHEMA, savedSnapshot: LEARNER_SCAFFOLD_SNAPSHOT_SCHEMA, canonicalResolution: CANONICAL_RESOLUTION_SCHEMA
}, ["savedSnapshot", "canonicalResolution"]);
const selectedRecord = object({ ...selectedTerm.properties, estimatedTokens: int(0, 1000000), tags: list(text(128), 100) });
export const PERSONAL_INFUSION_SCHEMA = object({ id, output: text(1000000), selected: list(selectedRecord, 500), manifest: PERSONALIZED_MANIFEST_SCHEMA, createdAt: time, canonicalResolution: CANONICAL_RESOLUTION_SCHEMA }, ["canonicalResolution"]);
export const CONTEXT_STATE_SCHEMA = object({ schemaVersion: { const: "context-lexicon.personal-context/1.0" }, scaffolds: list(LEARNER_SCAFFOLD_SCHEMA, 1000), infusions: list(PERSONAL_INFUSION_SCHEMA, 1000) });
export const REDACTED_CONTEXT_PACK_SCHEMA = object({ schemaVersion: { const: CONTEXT_PACK_VERSION }, redacted: { const: true }, reproducible: { const: false },
  policyId: { const: PERSONALIZATION_POLICY.id }, policyVersion: { const: PERSONALIZATION_POLICY.version }, scoringVersion: { const: PRACTICE_SCORING_VERSION },
  output: text(1000000), graphRevision: id, estimatedTokens: int(0, 1000000), selectedCanonicalIds: list(id, 500, true) });
export const FULL_CONTEXT_PACK_SCHEMA = object({ schemaVersion: { const: CONTEXT_PACK_VERSION }, redacted: { const: false }, reproducible: { const: true }, manifest: PERSONALIZED_MANIFEST_SCHEMA });
export const CONTEXT_SCHEMAS = Object.freeze(Object.fromEntries(Object.entries({
  "personalization-policy": { const: PERSONALIZATION_POLICY }, "personalization": PERSONALIZATION_RECORD_SCHEMA, "infusion-v2": PERSONALIZED_MANIFEST_SCHEMA,
  "learner-scaffold": LEARNER_SCAFFOLD_SCHEMA, "learner-scaffold-snapshot": LEARNER_SCAFFOLD_SNAPSHOT_SCHEMA, "personal-context": CONTEXT_STATE_SCHEMA,
  "context-pack": { anyOf: [REDACTED_CONTEXT_PACK_SCHEMA, FULL_CONTEXT_PACK_SCHEMA] }
}).map(([name, schema]) => [name, { $schema: "https://json-schema.org/draft/2020-12/schema", $id: `https://context-lexicon.local/schemas/${name}${/-v\d+$/.test(name) ? "" : "-v1"}.schema.json`, title: `Context Lexicon ${name}`, ...schema }])));
