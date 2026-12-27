import { nowIso } from "../domain/model.js";
import { canonicalJson, fail } from "../domain/dictionaryValidation.js";
import { PRACTICE_SCORING_VERSION } from "../domain/practiceScoring.js";
import { familiarityAt, familiarityInputs } from "../domain/personalization.js";

const STORES = ["learnerProfiles", "nodes", "glossaryEntries", "definitionVersions", "learningStates", "practiceProjections", "captureItems"];
export class ContextRepository {
  constructor(database, { clock = nowIso } = {}) { this.database = database; this.clock = clock; }
  async load(nodeIds, { learnerProfileId = "learner:default", language = "en", evaluatedAt = this.clock(), signal, isCurrent = () => true } = {}) {
    const ids = [...new Set(nodeIds)].sort();
    if (ids.length > 25000) fail("CONTEXT_LIMIT", "Context projection is bounded to 25,000 canonical nodes.");
    const cancelled = () => { if (signal?.aborted || !isCurrent()) throw new DOMException("Context projection cancelled.", "AbortError"); };
    cancelled();
    const learner = await this.database.get("learnerProfiles", learnerProfileId);
    const context = { learnerProfileId: learner?.status === "active" ? learner.id : null, language,
      scoringVersion: PRACTICE_SCORING_VERSION, evaluatedAt, entries: [], fallback: learner?.status === "active" ? null : "missing-learner" };
    if (!context.learnerProfileId) return context;
    for (let offset = 0; offset < ids.length; offset += 100) {
      cancelled();
      const rows = await this.database.runTransaction(STORES, async tx => Promise.all(ids.slice(offset, offset + 100).map(async nodeId => {
        const [node, entry, state, projection, encounterCount] = await Promise.all([
          tx.get("nodes", nodeId), tx.getByIndex("glossaryEntries", "nodeLanguageKey", [nodeId, language]),
          tx.getByIndex("learningStates", "learnerNodeKey", [learner.id, nodeId]),
          tx.getByIndex("practiceProjections", "learnerNode", [learner.id, nodeId]), tx.count("captureItems", "nodeId", nodeId)
        ]);
        if (!node || node.status === "rejected") return null;
        const definition = entry?.status === "active" && entry.preferredDefinitionVersionId ? await tx.get("definitionVersions", entry.preferredDefinitionVersionId) : null;
        const accepted = definition?.status === "accepted" && definition.nodeId === nodeId && definition.glossaryEntryId === entry?.id && definition.language === language
          && typeof definition.shortDefinition === "string" && definition.shortDefinition.trim() && Number.isFinite(definition.confidence) && definition.confidence >= 0 && definition.confidence <= 1;
        let learning = null;
        try { learning = familiarityAt(projection, state?.selfLevel ?? null, evaluatedAt); if (learning) familiarityInputs(learning); }
        catch (error) { if (!error.code?.startsWith("CONTEXT_") && !error.code?.startsWith("DICT_")) throw error; }
        return { nodeId, glossary: { hasDefinition: Boolean(accepted), personalTags: entry?.personalTags ?? [] },
          definition: accepted ? { id: definition.id, shortDefinition: definition.shortDefinition, technicalDefinition: definition.technicalDefinition ?? "",
            whyItMatters: definition.whyItMatters ?? "", examples: definition.examples ?? [], nonExamples: definition.nonExamples ?? [],
            commonConfusions: definition.commonConfusions ?? [], prerequisiteNodeIds: definition.prerequisiteNodeIds ?? [], confidence: definition.confidence } : null,
          learning, encounterCount,
          revision: canonicalJson([entry?.updatedAt ?? null, projection?.computedAt ?? null, state?.updatedAt ?? null, definition?.id ?? null]) };
      })), { mode: "readonly" });
      cancelled(); context.entries.push(...rows.filter(Boolean));
      // Yield between bounded transactions so navigation/cancellation remains live.
      if (offset + 100 < ids.length) await new Promise(resolve => setTimeout(resolve, 0));
    }
    return context;
  }
}
