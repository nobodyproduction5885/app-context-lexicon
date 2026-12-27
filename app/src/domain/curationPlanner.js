import { ALL_TRANSACTIONAL_STORES, PERSONAL_BACKUP_STORES, deriveGlossaryIndexes } from "../data/storeCatalog.js";
import { validatePack } from "../data/packValidation.js";
import { validateDictionaryReferences } from "./personalBackupValidation.js";
import { validateRecord, publicGlossary } from "./dictionaryContracts.js";
import { canonicalJson } from "./dictionaryValidation.js";
import { canonicalReferences, HISTORICAL_STORES, referenceKey } from "./curationReferences.js";
import { recordResolution, setPointer, validateCuration } from "./curationContracts.js";
import { isPersonalScaffold } from "./personalization.js";
import { PROGRESS_DERIVED_STORES } from "../data/progressStoreCatalog.js";

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const sorted = values => [...new Set(values)].sort(compare);
const portableNames = ["nodes", "edges", "collections", "scaffolds", "sources", "profiles", "generatedInfusions", "canonicalAliases", "canonicalRedirects", "curationHistory"];
const rowKey = row => JSON.stringify([row.store, row.recordId, row.path, row.action]);
export function planCanonicalCuration(snapshot, rawRequest, timestamp) {
  const request = validateCuration("canonical-curation-request", rawRequest);
  const next = structuredClone(snapshot), affected = [], blockers = [];
  const block = (code, message, store = "", recordId = "", path = "") => blockers.push({ code, store, recordId, path, message });
  const nodes = new Map(snapshot.nodes.map(node => [node.id, node]));
  const known = new Set([...nodes.keys(), ...snapshot.canonicalRedirects.map(row => row.id)]);
  const sources = new Set(request.sourceIds), destinations = new Set(request.destinationIds);
  if (sources.size !== request.sourceIds.length || destinations.size !== request.destinationIds.length || [...sources].some(id => destinations.has(id))) block("CURATION_IDENTITIES", "Source and destination IDs must be distinct explicit identities.");
  if (request.kind === "merge" && destinations.size !== 1 || request.kind === "split" && (sources.size !== 1 || destinations.size < 2)) block("CURATION_IDENTITIES", "Merge needs one survivor; split needs one source and at least two destinations.");
  for (const id of [...sources, ...destinations]) if (!nodes.has(id) || nodes.get(id).status !== "accepted") block("CURATION_LIVE_NODE", "Every selected identity must be a live accepted canonical node.", "nodes", id);
  if (!request.reason.trim() || !request.actor.trim()) block("CURATION_ATTRIBUTION", "An actor and explicit reason are required.");
  if (snapshot.curationHistory.some(row => row.id === request.operationId)) block("CURATION_OPERATION_EXISTS", "This operation identity has already been committed.");
  for (const name of Object.keys(snapshot)) if (!ALL_TRANSACTIONAL_STORES.includes(name)) block("CURATION_UNKNOWN_STORE", "An unclassified store blocks curation.", name);
  const assignments = new Map();
  for (const assignment of request.assignments) {
    const key = referenceKey(assignment);
    if (assignments.has(key)) block("CURATION_DUPLICATE_ASSIGNMENT", "A reference must have exactly one destination assignment.", assignment.store, assignment.recordId, assignment.path);
    assignments.set(key, assignment.destinationId);
    if (!destinations.has(assignment.destinationId)) block("CURATION_ASSIGNMENT_DESTINATION", "An assignment must use one of the selected destination IDs.", assignment.store, assignment.recordId, assignment.path);
  }
  const used = new Set(), changedNodes = new Set([...sources, ...destinations]);
  function destinationFor(ref) {
    const key = referenceKey(ref);
    if (assignments.has(key)) { used.add(key); return assignments.get(key); }
    if (request.kind === "merge") return request.destinationIds[0];
    block("CURATION_ASSIGNMENT_REQUIRED", "Choose a destination for this exact canonical reference.", ref.store, ref.recordId, ref.path);
    return null;
  }
  for (const store of ALL_TRANSACTIONAL_STORES) {
    if (!Array.isArray(snapshot[store])) { block("CURATION_STORE_MISSING", "The complete transaction inventory is required.", store); continue; }
    for (const record of next[store]) {
      const classified = canonicalReferences(store, record, known);
      blockers.push(...classified.blockers);
      const remapped = [];
      for (const ref of classified.references) {
        if (!nodes.has(ref.sourceId)) { block("CURATION_DANGLING_REFERENCE", "A canonical routing key does not identify a live node.", store, record.id, ref.path); continue; }
        if (!sources.has(ref.sourceId)) continue;
        const destinationId = destinationFor(ref);
        const action = store === "practiceProjections" ? "invalidate" : HISTORICAL_STORES.has(store) || store === "scaffolds" && isPersonalScaffold(record) ? "preserve-and-resolve" : "remap";
        affected.push({ ...ref, destinationId, action });
        if (destinationId) {
          setPointer(record, ref.path, destinationId);
          remapped.push({ path: ref.path, sourceId: ref.sourceId, destinationId });
        }
      }
      if (remapped.length && (!["practiceProjections", "collections", "scaffolds"].includes(store) || store === "scaffolds" && isPersonalScaffold(record))) recordResolution(record, remapped, request.operationId, timestamp);
    }
  }
  // A source assertion belongs to a sense only by explicit assignment during split.
  for (const sourceId of sources) {
    const source = nodes.get(sourceId);
    if (!source) continue;
    for (const [index, evidenceId] of (source.sourceIds ?? []).entries()) {
      const ref = { store: "nodes", recordId: sourceId, path: `/sourceIds/${index}`, sourceId };
      const destinationId = destinationFor(ref);
      affected.push({ ...ref, destinationId, action: "remap" });
      const destination = next.nodes.find(node => node.id === destinationId);
      if (destination) {
        destination.sourceIds = sorted([...(destination.sourceIds ?? []), evidenceId]);
        affected.push({ store: "nodes", recordId: destination.id, path: "/sourceIds", sourceId, destinationId, action: "refresh-index" });
      }
    }
    affected.push({ store: "nodes", recordId: sourceId, path: "/id", sourceId, destinationId: request.kind === "merge" ? request.destinationIds[0] : null, action: "retire-node" });
    affected.push({ store: "canonicalRedirects", recordId: sourceId, path: "/id", sourceId, destinationId: request.kind === "merge" ? request.destinationIds[0] : null, action: "redirect" });
    next.canonicalRedirects.push({ schemaVersion: "context-lexicon.canonical-redirect/1.0", id: sourceId, kind: request.kind, destinationIds: [...request.destinationIds], operationId: request.operationId, retiredAt: timestamp, originalNode: structuredClone(source) });
  }
  for (const key of assignments.keys()) if (!used.has(key)) block("CURATION_UNUSED_ASSIGNMENT", "An assignment does not match an affected canonical reference.");
  // These typed caches/checkpoints never choose a split or rewrite earned history.
  // Discard whole generations; a later explicit rebuild consumes resolved evidence.
  for (const store of PROGRESS_DERIVED_STORES) {
    for (const record of next[store]) affected.push({ store, recordId: record.id, path: "/id", sourceId: request.sourceIds[0], destinationId: null, action: "invalidate" });
    next[store] = [];
  }
  next.nodes = next.nodes.filter(node => !sources.has(node.id));
  // Retain every original edge (including imported metadata and rejected evidence)
  // in the audit; only accepted assertions can determine an active merged edge.
  const edgeHistory = [], groups = new Map(), consolidated = [];
  const touchedEdges = new Set(affected.filter(row => row.store === "edges").map(row => row.recordId));
  const originals = new Map(snapshot.edges.map(edge => [edge.id, edge]));
  for (const edge of next.edges) {
    const key = JSON.stringify([edge.sourceNodeId, edge.targetNodeId, edge.relationType]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(edge);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => compare(a.id, b.id));
    const selfEdge = group[0].sourceNodeId === group[0].targetNodeId;
    if (!group.some(edge => touchedEdges.has(edge.id)) || group.length === 1 && !selfEdge) { consolidated.push(...group); continue; }
    const active = group.filter(edge => edge.status === "accepted");
    const survivor = (active.length ? active : group)[0];
    for (const edge of group) {
      edgeHistory.push(structuredClone(originals.get(edge.id)));
      affected.push({ store: "edges", recordId: edge.id, path: "/id", sourceId: originals.get(edge.id).sourceNodeId, destinationId: selfEdge ? null : survivor.id, action: selfEdge ? "retire-self-edge" : "consolidate-edge" });
    }
    if (!selfEdge) consolidated.push({ ...survivor, sourceIds: sorted(group.flatMap(edge => edge.sourceIds ?? [])),
      confidence: Math.max(...(active.length ? active : group).map(edge => edge.confidence)),
      weight: Math.max(...(active.length ? active : group).map(edge => edge.weight)),
      metadata: { ...survivor.metadata, curationEvidenceIds: sorted([...(survivor.metadata?.curationEvidenceIds ?? []), request.operationId]) }, updatedAt: timestamp });
  }
  next.edges = consolidated;
  // Graph membership is set-valued; history-bearing personal arrays are never
  // silently deduplicated. Their contract detects ambiguous destination collapse.
  for (const collection of next.collections) collection.memberNodeIds = [...new Set(collection.memberNodeIds ?? [])];
  for (const scaffold of next.scaffolds) {
    if (isPersonalScaffold(scaffold) && [scaffold.pinnedIncludes ?? [], scaffold.pinnedExcludes ?? []].some(ids => new Set(ids).size !== ids.length)) block("CURATION_CONTEXT_COLLAPSE", "The remap would collapse private scaffold history. Resolve the conflicting identities explicitly.", "scaffolds", scaffold.id);
    else {
      scaffold.pinnedIncludes = [...new Set(scaffold.pinnedIncludes ?? [])];
      scaffold.pinnedExcludes = [...new Set(scaffold.pinnedExcludes ?? [])];
    }
    if (scaffold.pinnedIncludes.some(id => scaffold.pinnedExcludes.includes(id))) block("CURATION_PIN_CONFLICT", "The remap would both include and exclude a scaffold member.", "scaffolds", scaffold.id);
  }
  // Projection rows are disposable. Both source and destination evidence changes
  // invalidate them; commit rebuilds them from the durable remapped answers.
  const affectedProjections = new Set(affected.filter(row => row.store === "practiceProjections").map(row => row.recordId));
  for (const projection of snapshot.practiceProjections) if (changedNodes.has(projection.nodeId) && !affectedProjections.has(projection.id))
    affected.push({ store: "practiceProjections", recordId: projection.id, path: "/nodeId", sourceId: projection.nodeId, destinationId: projection.nodeId, action: "invalidate" });
  next.practiceProjections = next.practiceProjections.filter(record => !changedNodes.has(record.nodeId));
  const survivingNodes = new Map(next.nodes.map(node => [node.id, node]));
  const projectionPairs = new Map();
  for (const record of [...next.learningStates, ...next.practiceAnswers, ...snapshot.practiceProjections]) if (changedNodes.has(record.nodeId) && survivingNodes.has(record.nodeId)) projectionPairs.set(JSON.stringify([record.learnerProfileId, record.nodeId]), record);
  for (const record of projectionPairs.values()) affected.push({ store: "practiceProjections", recordId: `projection:${record.learnerProfileId}:${record.nodeId}`, path: "/nodeId", sourceId: record.nodeId, destinationId: record.nodeId, action: "rebuild" });
  for (let index = 0; index < next.glossaryEntries.length; index++) {
    const entry = next.glossaryEntries[index];
    if (!changedNodes.has(entry.nodeId)) continue;
    const node = survivingNodes.get(entry.nodeId);
    if (node) {
      next.glossaryEntries[index] = deriveGlossaryIndexes(entry, node.canonicalLabel);
      affected.push({ store: "glossaryEntries", recordId: entry.id, path: "/nodeId", sourceId: entry.nodeId, destinationId: entry.nodeId, action: "refresh-index" });
    }
  }
  // Existing sessions can finish their exact questions. New sessions require a
  // reviewed question after its semantic identity/options were changed.
  const affectedQuestions = new Set(affected.filter(row => row.store === "questionBank").map(row => row.recordId));
  for (const question of next.questionBank) if (affectedQuestions.has(question.id) && ["accepted", "active"].includes(question.status)) {
    question.status = "retired"; question.reviewRequired = true; question.retiredAt = timestamp; question.retirementReason = "canonical-curation";
    affected.push({ store: "questionBank", recordId: question.id, path: "/nodeId", sourceId: question.nodeId, destinationId: question.nodeId, action: "review-required" });
  }
  if (!blockers.length) {
    try {
      for (const store of PERSONAL_BACKUP_STORES) for (const record of next[store]) validateRecord(store, store === "glossaryEntries" ? publicGlossary(record) : record);
      validateDictionaryReferences(next);
      validatePack({ schemaVersion: "context-lexicon.pack/2.0", ...Object.fromEntries(portableNames.map(name => [name, next[name]])) }, { allowPersonalContext: true });
    } catch (error) { block("CURATION_DESTINATION_CONFLICT", "The assignments conflict with a record contract or a unique/cross-record identity. Resolve the conflict before curation.", "", "", error.path ?? ""); }
  }
  affected.sort((a, b) => compare(rowKey(a), rowKey(b)) || compare(a.sourceId, b.sourceId));
  const plan = validateCuration("canonical-curation-plan", { schemaVersion: "context-lexicon.canonical-curation-plan/1.0", id: request.operationId, request, createdAt: timestamp, affected, blockers, blocking: Boolean(blockers.length), inventory: ALL_TRANSACTIONAL_STORES.map(store => ({ store, count: snapshot[store]?.length ?? 0 })), recovery: "session-undo-with-state-check" });
  return { plan, next, edgeHistory, changedNodeIds: [...changedNodes] };
}
export function sameCurationState(left, right) {
  const ordered = records => [...records].sort((a, b) => compare(a.id, b.id));
  return ALL_TRANSACTIONAL_STORES.every(store => canonicalJson(ordered(left[store])) === canonicalJson(ordered(right[store])));
}
