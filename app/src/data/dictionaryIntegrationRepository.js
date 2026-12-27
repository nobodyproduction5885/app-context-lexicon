import { fail } from "../domain/dictionaryValidation.js";

// Read-only integration stays out of the graph snapshot. Counts are native
// index counts; recent activity and Library joins have explicit row limits.
export class DictionaryIntegrationRepository {
  constructor(database) { this.database = database; }

  async getOverviewSummary() {
    return this.database.runTransaction(["captureItems", "glossaryEntries", "learningStates", "activityEvents"], async tx => {
      const [captures, complete, rejected, entries, defined, untested, recentCaptures, recentDefinitions] = await Promise.all([
        tx.count("captureItems"), tx.count("captureItems", "processingStatus", "complete"),
        tx.count("captureItems", "processingStatus", "rejected"), tx.count("glossaryEntries"),
        tx.count("glossaryEntries", "preferredDefinitionVersionId"), tx.count("learningStates", "evidenceStatus", "untested"),
        tx.page("activityEvents", { index: "typePage", prefix: ["capture_created"], direction: "prev", limit: 6 }),
        tx.page("activityEvents", { index: "typePage", prefix: ["definition_accepted"], direction: "prev", limit: 6 })
      ]);
      const recent = [...recentCaptures.records, ...recentDefinitions.records]
        .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id)).slice(0, 6);
      return { backlog: captures - complete - rejected, entries, defined, undefined: entries - defined, untested, recent };
    }, { mode: "readonly" });
  }

  async getNodeIndicators(nodes) {
    if (!Array.isArray(nodes) || nodes.length > 51) fail("DICT_LIMIT_PAGE", "Library dictionary details are limited to 50 rows and the selected node.");
    return this.database.runTransaction(["glossaryEntries", "learningStates"], async tx => {
      const pairs = await Promise.all(nodes.map(async node => {
        const entry = await tx.getByIndex("glossaryEntries", "nodeLanguageKey", [node.id, node.language || "en"])
          ?? await tx.getByIndex("glossaryEntries", "nodeId", node.id);
        const learningState = await tx.getByIndex("learningStates", "learnerNodeKey", ["learner:default", node.id]);
        return [node.id, { entry, learningState }];
      }));
      return new Map(pairs);
    }, { mode: "readonly" });
  }
}
