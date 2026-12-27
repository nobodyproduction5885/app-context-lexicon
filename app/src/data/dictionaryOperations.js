import { createId } from "../domain/model.js";
import { validateRecord, validateContract } from "../domain/dictionaryContracts.js";
import { canonicalJson, equivalent, fail, sha256 } from "../domain/dictionaryValidation.js";

export const OPERATION_RESULT_STORES = Object.freeze({ "capture-identity": "captureItems", "definition-job": "definitionJobs", "definition-result": "definitionProposals", "proposal-decision": "definitionVersions", "preferred-definition": "glossaryEntries", "self-level": "learningStates" });
export async function receiptSnapshot(tx) {
  return collectPages(tx, "settings", { lower: "dictionary:receipt:", upper: "dictionary:receipt:\uffff" }, 150_000);
}
export function portableReceipts(receipts, data) {
  const ids = Object.fromEntries(Object.entries(data).map(([store, records]) => [store, new Set(records.map(record => record.id))]));
  return receipts.map(record => {
    const available = !record.outcomeUnavailable && record.resultIds.every(id => ids[OPERATION_RESULT_STORES[record.operation]]?.has(id));
    return { ...record, resultIds: available ? record.resultIds : [], outcomeUnavailable: !available };
  });
}
export async function replaceReceipts(tx, current, incoming) {
  for (const record of current) await tx.delete("settings", record.id);
  for (const record of incoming) await tx.add("settings", record);
}
export async function operationEnvelope(operation, operationId, input, timestamp) {
  if (typeof operationId !== "string" || !operationId.trim() || operationId.length > 256) fail("DICT_VALIDATION_IDEMPOTENCY", "A bounded stable operation ID is required.");
  return validateContract("idempotency-envelope", {
    schemaVersion: "context-lexicon.idempotency-envelope/1.0",
    id: "dictionary:receipt:" + await sha256(operation + ":" + operationId), operation,
    requestHash: await sha256(canonicalJson(input)), createdAt: timestamp, resultIds: [], outcomeUnavailable: false
  });
}
export async function existingOperation(tx, envelope) {
  const old = await tx.get("settings", envelope.id);
  if (old && (old.operation !== envelope.operation || old.requestHash !== envelope.requestHash)) fail("DICT_CONFLICT_IDEMPOTENCY", "This operation ID was already used for different input.");
  if (old) {
    const store = OPERATION_RESULT_STORES[old.operation];
    if (old.outcomeUnavailable) fail("DICT_STATE_REPLAY_UNAVAILABLE", "This operation already completed, but its result was intentionally excluded or cleared. Use a new operation after reviewing the current state.");
    for (const id of old.resultIds) if (!store || !await tx.get(store, id))
      fail("DICT_STATE_REPLAY_UNAVAILABLE", "This operation already completed and its result is no longer available. No work was repeated.");
  }
  return old ?? null;
}
export async function completeOperation(tx, envelope, resultIds = []) {
  await tx.add("settings", { ...envelope, resultIds });
}
export async function addRecord(tx, store, value) {
  const record = validateRecord(store, value);
  await tx.add(store, record);
  return record;
}
export async function putRecord(tx, store, value) {
  const record = validateRecord(store, value);
  await tx.put(store, record);
  return record;
}
export function activityRecord({ eventType, entityType, entityId, nodeId = null, learnerProfileId = null, operationId, timestamp,
  count = 1, selfLevel = null, previousSelfLevel = null, decision = null, id = createId("activity-event") }) {
  return validateRecord("activityEvents", {
    schemaVersion: "context-lexicon.activity-event/1.0", id, eventType, entityType, entityId, nodeId, learnerProfileId,
    correlationId: operationId, idempotencyKey: id, occurredAt: timestamp, recordedAt: timestamp,
    payload: { count, selfLevel, previousSelfLevel, decision }
  });
}
export async function appendEvent(tx, event) {
  const record = validateRecord("activityEvents", event);
  const old = await tx.get("activityEvents", record.id);
  if (old) {
    if (!equivalent(old, record)) fail("DICT_CONFLICT_IMMUTABLE_EVENT", "An existing activity event cannot be changed.");
    return old;
  }
  if (record.nodeId && !await tx.get("nodes", record.nodeId)) fail("DICT_REFERENCE_UNKNOWN_NODE", "The activity node does not exist.");
  if (record.learnerProfileId && !await tx.get("learnerProfiles", record.learnerProfileId)) fail("DICT_REFERENCE_UNKNOWN_LEARNER", "The learner profile does not exist.");
  await tx.add("activityEvents", record); return record;
}
export async function collectPages(tx, store, options = {}, maximum = 400_000) {
  const records = [];
  let cursor = null;
  do {
    const page = await tx.page(store, { ...options, limit: 250, cursor });
    records.push(...page.records);
    if (records.length > maximum) fail("DICT_LIMIT_RECORDS", "The operation exceeds its record budget.");
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}
