import { ALL_TRANSACTIONAL_STORES } from "../data/storeCatalog.js";
import { validatePack } from "../data/packValidation.js";
import { validateCuration } from "./curationContracts.js";

const portable = ["nodes", "edges", "collections", "scaffolds", "profiles", "sources", "generatedInfusions", "canonicalAliases", "canonicalRedirects", "curationHistory"];
export function preferredLabel(node, aliases, language) {
  return aliases.find(alias => alias.nodeId === node.id && alias.language === language && alias.preferred && alias.status === "accepted" && alias.reviewState === "reviewed")?.label ?? node.canonicalLabel;
}
export function planCurationEdit(snapshot, rawRequest, timestamp) {
  const request = validateCuration("canonical-edit-request", rawRequest), next = structuredClone(snapshot);
  const affected = [], blockers = [], recordHistory = [], edgeHistory = [];
  const block = (message, store = "", recordId = "") => blockers.push({ code: "CURATION_EDIT_CONFLICT", message, store, recordId, path: "" });
  const history = (store, before, after) => recordHistory.push({ store, recordId: (after ?? before).id, before: before ?? null, after: after ?? null });
  if (!request.reason.trim() || !request.actor.trim()) block("A curator and reason are required.");
  if (snapshot.curationHistory.some(row => row.id === request.operationId)) block("This operation ID already exists.");
  if (new Set(request.records.map(row => row.id)).size !== request.records.length) block("Each record may be edited only once in a preview.");
  try {
    for (const raw of request.records) {
      if (request.kind === "alias") {
        const old = next.canonicalAliases.find(row => row.id === raw.id);
        const alias = validateCuration("canonical-alias", { ...raw, schemaVersion: "context-lexicon.canonical-alias/1.0", createdAt: old?.createdAt ?? timestamp, updatedAt: timestamp });
        const node = next.nodes.find(row => row.id === alias.nodeId);
        if (!node || node.status !== "accepted" || old && old.nodeId !== alias.nodeId) { block("An alias must retain one explicit live canonical sense.", "canonicalAliases", alias.id); continue; }
        if (!alias.provenance.trim()) block("An alias needs explicit provenance.", "canonicalAliases", alias.id);
        if (alias.preferred && (alias.status !== "accepted" || alias.reviewState !== "reviewed")) block("A preferred label must be accepted and reviewed.", "canonicalAliases", alias.id);
        if (alias.preferred) for (const previous of next.canonicalAliases.filter(row => row.id !== alias.id && row.nodeId === alias.nodeId && row.language === alias.language && row.preferred)) {
          const before = structuredClone(previous); previous.preferred = false; previous.updatedAt = timestamp;
          history("canonicalAliases", before, structuredClone(previous));
          affected.push({ store: "canonicalAliases", recordId: previous.id, path: "/nodeId", sourceId: node.id, destinationId: node.id, action: "edit-alias" });
        }
        next.canonicalAliases = next.canonicalAliases.filter(row => row.id !== alias.id); next.canonicalAliases.push(alias);
        history("canonicalAliases", old, alias);
        affected.push({ store: "canonicalAliases", recordId: alias.id, path: "/nodeId", sourceId: node.id, destinationId: node.id, action: "edit-alias" });
        // Preferred labels are language-scoped; canonicalLabel remains the stable
        // fallback. Translation never creates an edge or merges identities.
      } else {
        const required = ["id", "sourceNodeId", "targetNodeId", "relationType", "confidence", "weight", "status", "sourceIds", "metadata"];
        if (required.some(key => !Object.hasOwn(raw, key)) || Object.keys(raw).some(key => ![...required, "createdAt", "updatedAt", "canonicalResolution"].includes(key))) { block("Edge curation requires all declared fields and rejects unknown fields.", "edges", raw.id ?? ""); continue; }
        const old = next.edges.find(row => row.id === raw.id);
        const edge = { ...raw, createdAt: old?.createdAt ?? timestamp, updatedAt: timestamp };
        delete edge.canonicalResolution; // the complete pre-edit assertion is retained in the audit
        if (!edge.id) { block("An explicit edge ID is required.", "edges"); continue; }
        if (next.edges.some(row => row.id !== edge.id && row.sourceNodeId === edge.sourceNodeId && row.targetNodeId === edge.targetNodeId && row.relationType === edge.relationType)) { block("A semantic edge already exists. Edit its evidence rather than adding a duplicate.", "edges", edge.id); continue; }
        next.edges = next.edges.filter(row => row.id !== edge.id); next.edges.push(edge);
        if (old) edgeHistory.push(structuredClone(old));
        history("edges", old, edge);
        for (const key of ["sourceNodeId", "targetNodeId"]) affected.push({ store: "edges", recordId: edge.id, path: `/${key}`, sourceId: old?.[key] ?? edge[key], destinationId: edge[key], action: "edit-edge" });
      }
    }
    const validated = validatePack({ schemaVersion: "context-lexicon.pack/2.0", ...Object.fromEntries(portable.map(store => [store, next[store]])) });
    for (const store of ["canonicalAliases", "edges"]) next[store] = validated[store];
  } catch (error) { block(error.message); }
  const plan = validateCuration("canonical-curation-plan", { schemaVersion: "context-lexicon.canonical-curation-plan/1.0", id: request.operationId, request, createdAt: timestamp, affected, blockers, blocking: Boolean(blockers.length), inventory: ALL_TRANSACTIONAL_STORES.map(store => ({ store, count: snapshot[store].length })), recovery: "session-undo-with-state-check" });
  return { plan, next, edgeHistory, recordHistory, changedNodeIds: [] };
}
