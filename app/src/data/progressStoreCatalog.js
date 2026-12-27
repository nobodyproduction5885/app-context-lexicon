export const PROGRESS_DURABLE_STORES = Object.freeze(["xpLedger", "achievementGrants", "personalRecords", "progressPolicies"]);
export const PROGRESS_DERIVED_STORES = Object.freeze(["progressJobs", "progressHeads", "progressRows"]);
export const PROGRESS_STORES = Object.freeze([...PROGRESS_DURABLE_STORES, ...PROGRESS_DERIVED_STORES, "progressMeta"]);
export const PROGRESS_SOURCE_STORES = Object.freeze([
  "nodes", "edges", "glossaryEntries", "definitionVersions", "captureBatches", "captureItems", "definitionJobs", "definitionProposals", "learnerProfiles",
  "learningStates", "practiceSessions", "practiceAnswers", "practiceProjections", "questionBank", "activityEvents", ...PROGRESS_DURABLE_STORES
]);
export const PROGRESS_REVISION_ID = "progress:sources";
const index = (name, keyPath, unique = false) => ({ name, keyPath, unique, multiEntry: false });
export const PROGRESS_INDEXES = Object.freeze({
  xpLedger: [index("learnerTime", ["learnerProfileId", "occurredAt", "id"]), index("learnerReward", ["learnerProfileId", "rewardKey"], true)],
  achievementGrants: [index("learnerRule", ["learnerProfileId", "ruleVersion", "ruleId"], true), index("learnerPage", ["learnerProfileId", "grantedAt", "id"])],
  personalRecords: [index("learnerMetric", ["learnerProfileId", "metric"], true), index("learnerPage", ["learnerProfileId", "id"])],
  progressPolicies: [index("learner", "learnerProfileId", true)],
  progressJobs: [index("learnerPage", ["learnerProfileId", "startedAt", "id"]), index("learnerStatus", ["learnerProfileId", "status", "id"])],
  progressHeads: [index("learner", "learnerProfileId", true)],
  progressRows: [index("generationKind", ["generationId", "kind", "sortKey", "id"]), index("generationSource", ["generationId", "kind", "sortKey", "key", "id"]), index("generationKey", ["generationId", "kind", "key"], true)],
  progressMeta: []
});
export const PROGRESS_SOURCE_INDEXES = Object.freeze({
  practiceAnswers: [index("learnerTime", ["learnerProfileId", "answeredAt", "id"])],
  edges: [index("sourceRelationPage", ["sourceNodeId", "relationType", "id"])]
});
