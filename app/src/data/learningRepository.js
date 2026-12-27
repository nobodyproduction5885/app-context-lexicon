import { recomputeFamiliarity } from "../domain/practiceScoring.js";
import { validatePractice } from "../domain/practiceContracts.js";
import { createId, nowIso } from "../domain/model.js";
import { ALL_TRANSACTIONAL_STORES } from "./storeCatalog.js";
import { validateRecord } from "../domain/dictionaryContracts.js";
import { equivalent, fail, inspectJson } from "../domain/dictionaryValidation.js";
import { activityRecord, appendEvent, operationEnvelope, existingOperation, completeOperation, addRecord, putRecord, collectPages } from "./dictionaryOperations.js";

export async function ensureLearner(tx, timestamp) {
  const profile = await tx.get("learnerProfiles", "learner:default");
  if (profile) return profile;
  return addRecord(tx, "learnerProfiles", { schemaVersion: "context-lexicon.learner-profile/1.0",
    id: "learner:default", displayName: "Local learner", status: "active", isDefault: true, createdAt: timestamp, updatedAt: timestamp });
}
export async function setSelfLevelInTransaction(tx, { learnerProfileId, nodeId, level, timestamp, operationId }) {
  if (level !== null && (!Number.isInteger(level) || level < 0 || level > 5)) fail("DICT_VALIDATION_SELF_LEVEL", "Select a familiarity level from 0 to 5, or explicitly clear it.");
  if (!await tx.get("nodes", nodeId)) fail("DICT_REFERENCE_UNKNOWN_NODE", "The canonical node does not exist.");
  if (!await tx.get("learnerProfiles", learnerProfileId)) fail("DICT_REFERENCE_UNKNOWN_LEARNER", "The learner profile does not exist.");
  const old = await tx.getByIndex("learningStates", "learnerNodeKey", [learnerProfileId, nodeId]);
  const state = await putRecord(tx, "learningStates", {
    schemaVersion: "context-lexicon.learning-state/1.0", id: old?.id ?? createId("learning-state"), learnerProfileId, nodeId,
    selfLevel: level, evidenceStatus: "untested", scoringVersion: "context-lexicon.initial-self-assessment/1.0", updatedAt: timestamp
  });
  const cached=await tx.getByIndex("practiceProjections","learnerNode",[learnerProfileId,nodeId]);
  if(cached) {
    const answers=await collectPages(tx,"practiceAnswers",{index:"learnerNodeTime",prefix:[learnerProfileId,nodeId]},100000);
    await tx.put("practiceProjections",validatePractice("practice-projection",{schemaVersion:"context-lexicon.practice-projection/1.0",id:cached.id,learnerProfileId,nodeId,...recomputeFamiliarity({selfLevel:level,answers,now:timestamp}),computedAt:timestamp}));
  }
  await appendEvent(tx, activityRecord({ eventType: "self_level_selected", entityType: "learning-state", entityId: state.id,
    nodeId, learnerProfileId, timestamp, operationId, selfLevel: level, previousSelfLevel: old?.selfLevel ?? null, decision: level === null ? "clear" : null }));
  return state;
}
export class LearningRepository {
  constructor(database, { clock = nowIso } = {}) { this.database = database; this.clock = clock; }
  async ensureDefaultLearnerProfile() {
    return this.database.runTransaction(["learnerProfiles"], (tx) => ensureLearner(tx, this.clock()));
  }
  async createLearnerProfile({ id = createId("learner"), displayName }) {
    const timestamp = this.clock();
    return this.database.runTransaction(["learnerProfiles"], (tx) => addRecord(tx, "learnerProfiles", {
      schemaVersion: "context-lexicon.learner-profile/1.0", id, displayName, status: "active", isDefault: false, createdAt: timestamp, updatedAt: timestamp
    }));
  }
  getLearnerProfile(id) { return this.database.get("learnerProfiles", id); }
  getLearningState(learnerProfileId, nodeId) { return this.database.getByIndex("learningStates", "learnerNodeKey", [learnerProfileId, nodeId]); }
  async setInitialSelfLevel(learnerProfileId, nodeId, level, operationId, { captureItemId = null } = {}) {
    const timestamp = this.clock();
    const envelope = await operationEnvelope("self-level", operationId, { learnerProfileId, nodeId, level, captureItemId }, timestamp);
    return this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      const receipt = await existingOperation(tx, envelope);
      if (receipt) return tx.get("learningStates", receipt.resultIds[0]);
      const state = await setSelfLevelInTransaction(tx, { learnerProfileId, nodeId, level, timestamp, operationId });
      if (captureItemId) {
        const capture = await tx.get("captureItems", captureItemId);
        if (!capture || capture.nodeId !== nodeId) fail("DICT_REFERENCE_CAPTURE", "The capture is not linked to this canonical node.");
        await putRecord(tx, "captureItems", { ...capture, initialSelfLevel: level, updatedAt: timestamp });
      }
      await completeOperation(tx, envelope, [state.id]); return state;
    });
  }
  async appendActivityEvent(value) {
    const event = validateRecord("activityEvents", value);
    return this.database.runTransaction(["nodes", "learnerProfiles", "activityEvents"], async (tx) => {
      const duplicate = await tx.getByIndex("activityEvents", "idempotencyKey", event.idempotencyKey);
      if (duplicate && !equivalent(duplicate, event)) fail("DICT_CONFLICT_IDEMPOTENCY", "This event key was already used for different evidence.");
      return appendEvent(tx, event);
    });
  }
  getActivityEventPage(options = {}) {
    const { learnerProfileId = null, nodeId = null, eventType = null, cursor = null, limit = 50 } = inspectJson(options);
    const index = nodeId ? "nodePage" : learnerProfileId ? "profilePage" : eventType ? "typePage" : "chronological";
    const prefix = nodeId ? [nodeId] : learnerProfileId ? [learnerProfileId] : eventType ? [eventType] : null;
    return this.database.page("activityEvents", { index, prefix, direction: "prev", cursor, limit,
      query: JSON.stringify({ learnerProfileId, nodeId, eventType }),
      match: (event) => (!learnerProfileId || event.learnerProfileId === learnerProfileId) && (!nodeId || event.nodeId === nodeId) && (!eventType || event.eventType === eventType) });
  }
}
