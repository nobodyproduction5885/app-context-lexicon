import { RECORD_SCHEMAS } from "./dictionaryContracts.js";
import { checkSchema, fail, inspectJson } from "./dictionaryValidation.js";

export const OPTIONAL_DEFINITION_SECTIONS = Object.freeze({
  technicalDefinition: "Technical definition", whyItMatters: "Why it matters", examples: "Examples",
  nonExamples: "Non-examples", commonMisconceptions: "Common misconceptions", commonConfusions: "Common confusions"
});

// Human review selects a new accepted version; the original imported proposal stays intact.
export function selectDefinitionReviewContent(payload, raw = {}) {
  const options = inspectJson(raw);
  if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some((key) => !["excludedSections", "shortDefinitionCorrection", "personalTags", "canonicalTags", "routeRelationships"].includes(key)))
    fail("DICT_VALIDATION_REVIEW_SELECTION", "Only declared review choices are permitted.");
  const { excludedSections = [], shortDefinitionCorrection = null, personalTags = [], canonicalTags = [], routeRelationships = false } = options;
  if (!Array.isArray(excludedSections) || excludedSections.length > 6 || new Set(excludedSections).size !== excludedSections.length || excludedSections.some((name) => !Object.hasOwn(OPTIONAL_DEFINITION_SECTIONS, name)) || typeof routeRelationships !== "boolean")
    fail("DICT_VALIDATION_REVIEW_SELECTION", "Choose only optional definition sections and an explicit suggestion-routing choice.");
  for (const [selected, suggestions] of [[personalTags, payload.personalTagSuggestions], [canonicalTags, payload.canonicalTagSuggestions]]) {
    if (!Array.isArray(selected) || selected.length > 100 || new Set(selected).size !== selected.length || selected.some((tag) => !suggestions.includes(tag)))
      fail("DICT_VALIDATION_REVIEW_SELECTION", "Selected tags must be distinct suggestions from this proposal.");
  }
  const selected = structuredClone(payload);
  for (const field of excludedSections) selected[field] = Array.isArray(selected[field]) ? [] : "";
  if (shortDefinitionCorrection !== null) {
    if (typeof shortDefinitionCorrection !== "string" || !shortDefinitionCorrection.trim()) fail("DICT_VALIDATION_REVIEW_CORRECTION", "An explicit short-definition correction must contain text.");
    selected.shortDefinition = shortDefinitionCorrection.trim();
  }
  checkSchema(selected, RECORD_SCHEMAS.definitionProposals.properties.payload);
  return selected;
}