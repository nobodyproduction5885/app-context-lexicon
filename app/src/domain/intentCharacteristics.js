import { normalizeLabel } from "./normalize.js";
import {
  INTENT_LIMITS, INTENT_REQUEST_VERSION, IntentSuggestionError, suggestIntentTerms
} from "./intentSuggestions.js";

// A read-only, in-memory planning convenience. No stored graph/pack/selection
// contract changes and no transport or provider call.
export const INTENT_CHARACTERISTICS_VERSION = "context-lexicon.intent-characteristics/1.0";
export const MAX_INTENT_CHARACTERISTICS = 4;
export const MAX_INTENT_CHARACTERISTICS_CHARACTERS =
  MAX_INTENT_CHARACTERISTICS * INTENT_LIMITS.queryCharacters + MAX_INTENT_CHARACTERISTICS - 1;

function invalid(message) {
  throw new IntentSuggestionError("INTENT_CHARACTERISTICS", message);
}

export function previewIntentCharacteristics(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options))
    invalid("A characteristics preview request is required.");
  const allowed = new Set(["nodes", "edges", "text", "minimumConfidence", "maximumResults"]);
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) invalid("Unknown characteristics preview field.");
  }

  const { nodes = [], edges = [], text, minimumConfidence = 0.5, maximumResults = 12 } = options;
  if (typeof text !== "string" || !text.trim() ||
      text.length > MAX_INTENT_CHARACTERISTICS_CHARACTERS ||
      /[\u0000-\u001f\u007f]/u.test(text))
    invalid("Enter up to four comma-separated words or phrases without line breaks.");

  const phrases = text.split(",").map(value => value.trim());
  if (phrases.length < 1 || phrases.length > MAX_INTENT_CHARACTERISTICS ||
      phrases.some(value => !value || value.length > INTENT_LIMITS.queryCharacters))
    invalid("Use one to four distinct characteristics, each at most 160 characters.");

  const seen = new Set();
  for (const phrase of phrases) {
    const key = normalizeLabel(phrase);
    if (!key || seen.has(key))
      invalid("Choose distinct characteristics; repeated meanings require one explicit query.");
    seen.add(key);
  }

  // Each preview delegates to the existing, bounded accepted-only producer.
  // Ambiguous canonical labels are NEVER resolved on the user's behalf.
  const items = phrases.map(phrase => {
    const result = suggestIntentTerms({
      nodes, edges,
      request: {
        schemaVersion: INTENT_REQUEST_VERSION,
        query: phrase, maximumResults, minimumConfidence
      }
    });
    return {
      phrase,
      status: result.status,
      canonicalNodeId: result.source?.nodeId ?? null,
      availableCount: result.availableCount,
      listedSenseCount: result.senses.length,
      moreSenses: result.moreSenses,
      truncated: result.truncated,
      previewGroups: [...new Set(result.suggestions.map(row => row.group))],
      hasConflictingEvidence: result.warnings.includes("CONFLICTING_SYNONYM_AND_CONTRAST")
    };
  });

  return { schemaVersion: INTENT_CHARACTERISTICS_VERSION, items };
}
