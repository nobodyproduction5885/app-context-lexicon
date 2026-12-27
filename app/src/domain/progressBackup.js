import { PROGRESS_DURABLE_STORES } from "../data/progressStoreCatalog.js";
import { validateProgressStore, progressId } from "./progressPersistenceContracts.js";
import { localDaySerial } from "./progressMetrics.js";
import { fail } from "./dictionaryValidation.js";
export function validateProgressReferences(data) {
  const learners = new Set((data.learnerProfiles ?? []).map(row => row.id));
  const policies = new Map((data.progressPolicies ?? []).map(row => [row.learnerProfileId, row]));
  const unique = (rows, key) => { if (new Set(rows.map(key)).size !== rows.length) fail("PROGRESS_BACKUP_IDENTITY", "A personal Progress identity occurs more than once."); };
  unique([...policies.values()], row => row.id);
  unique(data.progressPolicies ?? [], row => row.learnerProfileId);
  unique(data.xpLedger ?? [], row => JSON.stringify([row.learnerProfileId, row.rewardKey]));
  unique(data.achievementGrants ?? [], row => JSON.stringify([row.learnerProfileId, row.ruleVersion, row.ruleId]));
  unique(data.personalRecords ?? [], row => JSON.stringify([row.learnerProfileId, row.metric]));
  const answers = new Map((data.practiceAnswers ?? []).map(row => [row.id, row]));
  const events = new Map((data.activityEvents ?? []).map(row => [row.id, row]));
  for (const store of PROGRESS_DURABLE_STORES) for (const raw of data[store] ?? []) {
    const row = validateProgressStore(store, raw);
    if (!learners.has(row.learnerProfileId)) fail("PROGRESS_BACKUP_REFERENCE", "A Progress learner profile is missing.");
    const policy = policies.get(row.learnerProfileId);
    if (!policy) fail("PROGRESS_BACKUP_REFERENCE", "Progress policy metadata is missing.");
    const identity = store === "progressPolicies" ? progressId("progress-policy", [row.learnerProfileId])
      : store === "achievementGrants" ? progressId("achievement", [row.learnerProfileId, row.ruleVersion, row.ruleId])
      : store === "personalRecords" ? progressId("personal-record", [row.learnerProfileId, row.metric]) : row.id;
    if (row.id !== identity) fail("PROGRESS_BACKUP_IDENTITY", "Progress identity differs from its stable logical key.");
    if (store === "xpLedger") {
      if (row.id !== progressId("xp", [row.learnerProfileId, row.rewardKey]) || localDaySerial(row.occurredAt, row) !== row.daySerial ||
          policy.resetAt && Date.parse(row.occurredAt) <= Date.parse(policy.resetAt)) fail("PROGRESS_BACKUP_AWARD", "XP identity, local day or reset cutoff is inconsistent.");
      const source = row.sourceKind === "practice-answer" ? answers.get(row.sourceId) : events.get(row.sourceId);
      const expectedKey = row.sourceKind === "practice-answer" ? "practice:" + row.sourceId : source ? "definition:" + source.entityId : row.rewardKey;
      if (row.rewardKey !== expectedKey || row.sourceKind === "definition-accepted" && row.points !== 5 ||
          row.sourceKind === "practice-answer" && row.reason !== "correct-practice" || row.sourceKind === "definition-accepted" && row.reason !== "accepted-definition")
        fail("PROGRESS_BACKUP_AWARD", "XP reward key or policy reason is inconsistent.");
      // Sources can outlive an explicit history clear. Existing sources must agree;
      // absence is historical attribution, never permission to regenerate a reward.
      if (source && (source.learnerProfileId !== row.learnerProfileId || source.nodeId !== row.nodeId ||
          (source.answeredAt ?? source.occurredAt) !== row.occurredAt ||
          row.sourceKind === "practice-answer" && (source.outcome !== "correct" || source.repeatSuppressed) ||
          row.sourceKind === "definition-accepted" && source.eventType !== "definition_accepted"))
        fail("PROGRESS_BACKUP_REFERENCE", "XP attribution differs from its retained source evidence.");
    }
  }
}
