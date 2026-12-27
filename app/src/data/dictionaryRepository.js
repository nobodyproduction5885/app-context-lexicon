import { invalidateDefinitionQuestions } from "./practiceRepository.js";
import { originalCanonicalRecord } from "../domain/curationContracts.js";
import { selectDefinitionReviewContent } from "../domain/definitionReview.js";
import { createId, nowIso } from "../domain/model.js";
import { normalizeLabel } from "../domain/normalize.js";
import { parseImport, analyzeImportDraft } from "../domain/importers.js";
import { prepareImportCommit } from "../domain/importIntegrity.js";
import { buildDefinitionJob, reconcileDefinitionResult } from "../domain/definitionJobs.js";
import { validateContract, validateRecord, publicGlossary } from "../domain/dictionaryContracts.js";
import { canonicalJson, equivalent, fail, inspectJson, sha256 } from "../domain/dictionaryValidation.js";
import { ALL_TRANSACTIONAL_STORES, deriveGlossaryIndexes } from "./storeCatalog.js";
import { addRecord, putRecord, collectPages, activityRecord, appendEvent, operationEnvelope, existingOperation, completeOperation } from "./dictionaryOperations.js";
import { ensureLearner, setSelfLevelInTransaction } from "./learningRepository.js";

function decisionInput(raw, allowed) {
  const value = inspectJson(raw);
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key)))
    fail("DICT_VALIDATION_DECISION", "Only declared decision fields are permitted.");
  return value;
}
function requireState(record, field, values) {
  if (!record || !values.includes(record[field])) fail("DICT_STATE_INVALID_TRANSITION", "The record is no longer in a state that permits this operation.");
}
function captureDraft(capture) {
  if (!capture.rawCandidate) fail("DICT_STATE_REDACTED_CAPTURE", "This redacted capture cannot create a definition job or canonical node. Capture the term again.");
  return parseImport(JSON.stringify({ nodes: [{ id: "candidate:" + capture.id, canonicalLabel: capture.rawCandidate,
    kind: capture.entryKindHint ?? "concept", language: capture.language, description: "", tags: [], sourceIds: [] }] }), "json");
}
async function writeGlossary(tx, entry, node) {
  const previous=await tx.get("glossaryEntries",entry.id);
  if(previous?.preferredDefinitionVersionId!==entry.preferredDefinitionVersionId) await invalidateDefinitionQuestions(tx,previous?.preferredDefinitionVersionId,entry.updatedAt);
  const clean = validateRecord("glossaryEntries", publicGlossary(entry));
  const derived = deriveGlossaryIndexes(clean, node.canonicalLabel);
  await tx.put("glossaryEntries", derived); return derived;
}
async function entryForNode(tx, node, language, timestamp, personalTags = []) {
  const existing = await tx.getByIndex("glossaryEntries", "nodeLanguageKey", [node.id, language]);
  if (existing) return existing;
  return writeGlossary(tx, {
    schemaVersion: "context-lexicon.glossary-entry/1.0", id: createId("glossary"), nodeId: node.id, language,
    preferredDefinitionVersionId: null, status: "active", personalTags, favorite: false, createdAt: timestamp, updatedAt: timestamp
  }, node);
}
async function currentJobIdentity(tx, jobItem) {
  const node = await tx.get("nodes", jobItem.nodeId), entry = await tx.get("glossaryEntries", jobItem.glossaryEntryId);
  if (!node || !entry || entry.nodeId !== node.id || entry.language !== jobItem.language || node.canonicalLabel !== jobItem.canonicalLabel)
    fail("DICT_REFERENCE_STALE_JOB", "Canonical identity changed after this job was exported. Create a repair job.");
  return { node, entry };
}
export class DictionaryRepository {
  constructor(database, { clock = nowIso, inject = () => {} } = {}) { this.database = database; this.clock = clock; this.inject = inject; }
  async createCaptureBatch(raw) {
    const input = validateContract("capture", raw), timestamp = this.clock();
    const deliveryHash = await sha256(canonicalJson(input));
    return this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      const old = await tx.getByIndex("captureBatches", "externalId", input.captureId);
      if (old) {
        if (old.deliveryHash !== deliveryHash) fail("DICT_CONFLICT_CAPTURE_DELIVERY", "This capture delivery ID was already used for different input.");
        return { batch: old, items: await collectPages(tx, "captureItems", { index: "batchPage", prefix: [old.id] }, 10_000), replayed: true };
      }
      const batch = await addRecord(tx, "captureBatches", {
        schemaVersion: "context-lexicon.capture-batch/1.0", id: createId("capture-batch"), externalId: input.captureId,
        deliveryHash, inputMode: input.inputMode, source: input.source, defaults: input.defaults, rawText: input.rawText ?? null,
        status: "open", itemCount: input.items.length, createdAt: timestamp, updatedAt: timestamp
      });
      const items = [];
      for (const item of input.items) {
        const term = item.term.replace(/\r\n?/g, "\n");
        const normalizedCandidate = normalizeLabel(term);
        if (!normalizedCandidate) fail("DICT_VALIDATION_EMPTY_TERM", "A capture term must contain meaningful text.");
        items.push(await addRecord(tx, "captureItems", {
          schemaVersion: "context-lexicon.capture-item/1.0", id: createId("capture-item"), externalId: item.itemId, batchId: batch.id,
          rawCandidate: term, normalizedCandidate, entryKindHint: item.entryKindHint ?? input.defaults.entryKindHint,
          language: item.language ?? input.defaults.language, nodeId: null, glossaryEntryId: null,
          identityStatus: "captured", processingStatus: "captured", personalTags: item.personalTags ?? input.defaults.personalTags,
          sourceReference: input.source.reference, surroundingContext: item.sourceContext ?? null,
          sourceContextExportAllowed: item.sourceContextExportAllowed ?? input.defaults.sourceContextExportAllowed,
          initialSelfLevel: item.selfLevel ?? input.defaults.selfLevel, createdAt: timestamp, updatedAt: timestamp
        }));
      }
      await appendEvent(tx, activityRecord({ eventType: "capture_created", entityType: "capture", entityId: batch.id,
        operationId: input.captureId, timestamp, count: items.length }));
      this.inject("capture-written");
      return { batch, items, replayed: false };
    });
  }
  recordRepeatEncounter(input) { return this.createCaptureBatch(input); }
  getCaptureItem(id) { return this.database.get("captureItems", id); }
  async getInboxSummary() {
    return this.database.runTransaction(["captureItems"], async (tx) => {
      const result = {};
      for (const status of ["captured", "ready-to-define", "definition-job-exported", "proposal-ready", "needs-repair", "failed-validation", "complete", "deferred", "rejected"])
        result[status] = await tx.count("captureItems", "processingStatus", status);
      return result;
    }, { mode: "readonly" });
  }
  getCapturePage(raw = {}) {
    const { status = null, batchId = null, query = "", cursor = null, limit = 50 } = decisionInput(raw, ["status", "batchId", "query", "cursor", "limit"]);
    const normalized = normalizeLabel(query);
    const index = batchId ? "batchPage" : status ? "statusPage" : normalized ? "candidatePage" : "chronological";
    const prefix = batchId ? [batchId] : status ? [status] : null;
    const bounds = index === "candidatePage" ? { lower: [normalized], upper: [normalized + "\uffff", []] } : {};
    return this.database.page("captureItems", { index, prefix, ...bounds, direction: "prev", limit, cursor, query: JSON.stringify({ status, batchId, normalized }),
      match: (item) => (!status || item.processingStatus === status) && (!batchId || item.batchId === batchId) && (!normalized || item.normalizedCandidate.startsWith(normalized)) });
  }
  async analyzeCaptureIdentity(id) {
    return this.database.runTransaction(["captureItems", "nodes", "edges"], async (tx) => {
      const capture = await tx.get("captureItems", id);
      requireState(capture, "identityStatus", ["captured", "identity-analysis", "needs-decision", "deferred"]);
      const nodes = await tx.getAll("nodes"), edges = await tx.getAll("edges");
      const analysis = analyzeImportDraft(captureDraft(capture), nodes, edges);
      await putRecord(tx, "captureItems", { ...capture, identityStatus: "needs-decision", updatedAt: this.clock() });
      return analysis;
    });
  }
  async updateCaptureIdentityDecision(id, raw) {
    const { action, nodeId = null, operationId } = decisionInput(raw, ["action", "nodeId", "operationId"]);
    if (!["create", "reuse", "skip", "defer"].includes(action) || (action !== "reuse" && nodeId !== null))
      fail("DICT_VALIDATION_DECISION", "Choose an explicit create, reuse, skip, or defer identity decision.");
    const timestamp = this.clock(), envelope = await operationEnvelope("capture-identity", operationId, { id, action, nodeId }, timestamp);
    return this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      const receipt = await existingOperation(tx, envelope);
      if (receipt) return tx.get("captureItems", id);
      const capture = await tx.get("captureItems", id);
      requireState(capture, "identityStatus", ["needs-decision", "deferred"]);
      if (action === "skip" || action === "defer") {
        const terminal = action === "skip" ? "rejected" : "deferred";
        const result = await putRecord(tx, "captureItems", { ...capture, identityStatus: terminal, processingStatus: terminal, updatedAt: timestamp });
        await appendEvent(tx, activityRecord({ eventType: "capture_identity_resolved", entityType: "capture", entityId: id, timestamp, operationId, decision: action === "skip" ? "skip" : "defer" }));
        await completeOperation(tx, envelope, [id]); return result;
      }
      const nodes = await tx.getAll("nodes"), edges = await tx.getAll("edges");
      const analysis = analyzeImportDraft(captureDraft(capture), nodes, edges);
      const candidate = analysis.draft.candidateNodes[0], sourceId = createId("source");
      const plan = prepareImportCommit({ analysis, decisionOverrides: { [candidate.tempId]: { action, existingNodeId: nodeId } },
        existingNodes: nodes, existingEdges: edges, sourceId, batchId: capture.batchId, timestamp });
      if (plan.nodesToCreate.length + plan.reusedNodeUpdates.length !== 1 || plan.edgesToCreate.length)
        fail("DICT_CONFLICT_IDENTITY_PLAN", "The capture did not resolve to exactly one canonical identity.");
      const node = plan.nodesToCreate[0] ?? plan.reusedNodeUpdates[0];
      await tx.add("sources", { id: sourceId, kind: "manual", title: "Approved capture", provider: null, model: null,
        metadata: {}, rawContent: capture.rawCandidate, contentHash: (await tx.get("captureBatches", capture.batchId)).deliveryHash, createdAt: timestamp });
      await tx.put("nodes", node);
      const entry = await entryForNode(tx, node, capture.language, timestamp, capture.personalTags);
      const result = await putRecord(tx, "captureItems", { ...capture, nodeId: node.id, glossaryEntryId: entry.id,
        identityStatus: action === "create" ? "approved-new-node" : "linked-to-existing-node", processingStatus: "ready-to-define", updatedAt: timestamp });
      const learner = await ensureLearner(tx, timestamp);
      if (capture.initialSelfLevel !== null && !await tx.getByIndex("learningStates", "learnerNodeKey", [learner.id, node.id]))
        await setSelfLevelInTransaction(tx, { learnerProfileId: learner.id, nodeId: node.id, level: capture.initialSelfLevel, timestamp, operationId });
      await appendEvent(tx, activityRecord({ eventType: "capture_identity_resolved", entityType: "capture", entityId: id, nodeId: node.id,
        learnerProfileId: learner.id, operationId, timestamp, decision: action }));
      this.inject("identity-written");
      await completeOperation(tx, envelope, [id]); return result;
    });
  }
  async createDefinitionJob(raw) {
    const { captureItemIds, operationId, includeSourceContext = false, repairOfJobId = null } =
      decisionInput(raw, ["captureItemIds", "operationId", "includeSourceContext", "repairOfJobId"]);
    if (!Array.isArray(captureItemIds) || !captureItemIds.length || captureItemIds.length > 2000 || new Set(captureItemIds).size !== captureItemIds.length || typeof includeSourceContext !== "boolean")
      fail("DICT_LIMIT_JOB_ITEMS", "Choose from 1 to 2,000 distinct resolved capture items.");
    const timestamp = this.clock(), envelope = await operationEnvelope("definition-job", operationId, { captureItemIds, includeSourceContext, repairOfJobId }, timestamp);
    return this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      const receipt = await existingOperation(tx, envelope);
      if (receipt) return originalCanonicalRecord(await tx.get("definitionJobs", receipt.resultIds[0])).job;
      const original = repairOfJobId ? await tx.get("definitionJobs", repairOfJobId) : null;
      if (repairOfJobId && !original) fail("DICT_REFERENCE_UNKNOWN_JOB", "The original repair job does not exist.");
      const items = [], captures = [];
      for (const captureId of captureItemIds) {
        const capture = await tx.get("captureItems", captureId);
        requireState(capture, "processingStatus", ["ready-to-define", "needs-repair", "failed-validation", "deferred", "complete"]);
        if (!capture.nodeId || !capture.glossaryEntryId) fail("DICT_REFERENCE_CAPTURE", "Capture identity must be resolved before exporting a job.");
        const node = await tx.get("nodes", capture.nodeId), entry = await tx.get("glossaryEntries", capture.glossaryEntryId);
        if (!node || !entry || entry.nodeId !== node.id || entry.language !== capture.language) fail("DICT_REFERENCE_UNKNOWN_NODE", "The capture's canonical dictionary identity is unavailable.");
        if (original && !original.job.items.some((item) => item.captureItemId === captureId)) fail("DICT_REFERENCE_REPAIR_ITEM", "A repair job may include only items from its original job.");
        captures.push(capture);
        items.push({ itemId: createId("definition-job-item"), captureItemId: captureId, nodeId: node.id, glossaryEntryId: entry.id,
          canonicalLabel: node.canonicalLabel, entryKind: node.kind, language: entry.language, canonicalTags: node.tags ?? [], personalTags: entry.personalTags,
          sourceContextIncluded: Boolean(capture.sourceContextExportAllowed && capture.surroundingContext), sourceContext: capture.surroundingContext });
      }
      const job = buildDefinitionJob({ jobId: createId("definition-job"), createdAt: timestamp, items, includeSourceContext, repairOfJobId,
        repairItemIds: original ? original.job.items.filter((item) => captureItemIds.includes(item.captureItemId)).map((item) => item.itemId) : [] });
      await addRecord(tx, "definitionJobs", { schemaVersion: "context-lexicon.definition-job-record/1.0", id: job.jobId, operationId,
        status: "exported", job, createdAt: timestamp, exportedAt: timestamp, completedAt: null });
      for (const capture of captures) await putRecord(tx, "captureItems", { ...capture, processingStatus: "definition-job-exported", updatedAt: timestamp });
      await appendEvent(tx, activityRecord({ eventType: "definition_job_exported", entityType: "definition-job", entityId: job.jobId, operationId, timestamp, count: items.length }));
      await completeOperation(tx, envelope, [job.jobId]); return job;
    });
  }
  async getDefinitionJobPage(raw = {}) {
    const { cursor = null, limit = 5 } = decisionInput(raw, ["cursor", "limit"]);
    const page = await this.database.page("definitionJobs", { direction: "prev", cursor, limit: Math.min(10, limit) });
    return { ...page, records: page.records.map((record) => ({ id: record.id, status: record.status, createdAt: record.createdAt, itemCount: record.job.items.length, repairOfJobId: record.job.repairOfJobId })) };
  }
  async getDefinitionJob(id) { const record = await this.database.get("definitionJobs", id); return record ? originalCanonicalRecord(record).job : null; }
  async importDefinitionResult(jobId, raw) {
    const input = validateContract("definition-result", raw), timestamp = this.clock();
    const resultHash = await sha256(canonicalJson(input));
    const envelope = await operationEnvelope("definition-result", resultHash, input, timestamp);
    return this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      const jobRecord = await tx.get("definitionJobs", jobId);
      if (!jobRecord) fail("DICT_REFERENCE_UNKNOWN_JOB", "The definition job does not exist.");
      if (jobRecord.canonicalResolution) fail("CURATION_JOB_RETIRED", "This job predates canonical curation. Create a new definition job for the resolved sense.");
      const reconciled = reconcileDefinitionResult(jobRecord.job, input);
      const old = await existingOperation(tx, envelope);
      if (old) return { proposalIds: old.resultIds, diagnostics: reconciled.diagnostics, classifications: reconciled.classifications, replayed: true };
      requireState(jobRecord, "status", ["exported", "result-partially-imported", "result-imported"]);
      const proposalIds = [];
      for (const item of reconciled.valid) {
        const jobItem = jobRecord.job.items.find((entry) => entry.itemId === item.itemId);
        await currentJobIdentity(tx, jobItem);
        const capture = await tx.get("captureItems", jobItem.captureItemId);
        requireState(capture, "processingStatus", ["definition-job-exported", "proposal-ready", "needs-repair", "failed-validation"]);
        const existing = await tx.getByIndex("definitionProposals", "jobItem", [jobId, item.itemId]);
        if (existing) {
          if (!equivalent(existing.payload, item.proposal) || !equivalent(existing.provider, input.provider) || existing.generatedAt !== input.generatedAt)
            fail("DICT_CONFLICT_PROPOSAL", "This job item already has a different proposal. Create a repair job.");
          proposalIds.push(existing.id); continue;
        }
        const proposal = await addRecord(tx, "definitionProposals", {
          schemaVersion: "context-lexicon.definition-proposal/1.0", id: createId("definition-proposal"), jobId, itemId: item.itemId,
          captureItemId: jobItem.captureItemId, nodeId: item.nodeId, glossaryEntryId: item.glossaryEntryId,
          canonicalLabel: item.canonicalLabel, language: item.language, validationStatus: "structurally-valid", reviewStatus: "pending-review",
          payload: item.proposal, provider: input.provider, generatedAt: input.generatedAt, diagnostics: [], importedAt: timestamp,
          reviewedAt: null, acceptedVersionId: null, acceptanceOperationId: null
        });
        proposalIds.push(proposal.id);
        await putRecord(tx, "captureItems", { ...capture, processingStatus: "proposal-ready", updatedAt: timestamp });
      }
      for (const item of reconciled.classifications.filter((item) => ["missing", "repairable", "rejected"].includes(item.classification))) {
        const jobItem = jobRecord.job.items.find((expected) => expected.itemId === item.itemId);
        if (!jobItem) continue;
        const capture = await tx.get("captureItems", jobItem.captureItemId);
        if (capture?.processingStatus === "definition-job-exported") await putRecord(tx, "captureItems", { ...capture, processingStatus: "needs-repair", updatedAt: timestamp });
      }
      const proposals = await collectPages(tx, "definitionProposals", { index: "jobPage", prefix: [jobId] }, 2000);
      await putRecord(tx, "definitionJobs", { ...jobRecord, status: proposals.length === jobRecord.job.items.length ? "result-imported" : "result-partially-imported" });
      await appendEvent(tx, activityRecord({ eventType: "definition_result_imported", entityType: "definition-job", entityId: jobId,
        operationId: resultHash, timestamp, count: proposalIds.length }));
      this.inject("result-staged");
      await completeOperation(tx, envelope, proposalIds);
      return { proposalIds, classifications: reconciled.classifications, diagnostics: reconciled.diagnostics, replayed: false };
    });
  }
  getDefinitionProposalPage(raw = {}) {
    const { jobId = null, reviewStatus = null, cursor = null, limit = 50 } = decisionInput(raw, ["jobId", "reviewStatus", "cursor", "limit"]);
    return this.database.page("definitionProposals", { index: jobId ? "jobPage" : reviewStatus ? "statusPage" : "chronological",
      prefix: jobId ? [jobId] : reviewStatus ? [reviewStatus] : null, direction: "prev", limit, cursor, query: JSON.stringify({ jobId, reviewStatus }),
      match: (item) => (!jobId || item.jobId === jobId) && (!reviewStatus || item.reviewStatus === reviewStatus) });
  }
  async applyDefinitionProposalDecision(id, raw) {
    const { action, operationId, makePreferred = false, supersedesId = null, excludedSections = [], shortDefinitionCorrection = null, personalTags = [], canonicalTags = [], routeRelationships = false } = decisionInput(raw, ["action", "operationId", "makePreferred", "supersedesId", "excludedSections", "shortDefinitionCorrection", "personalTags", "canonicalTags", "routeRelationships"]);
    if (!Array.isArray(excludedSections) || !Array.isArray(personalTags) || !Array.isArray(canonicalTags) || typeof routeRelationships !== "boolean" || (shortDefinitionCorrection !== null && typeof shortDefinitionCorrection !== "string"))
      fail("DICT_VALIDATION_REVIEW_SELECTION", "Review selections must use arrays, an explicit routing choice, and optional correction text.");
    if (!["accept", "reject", "defer", "repair"].includes(action) || typeof makePreferred !== "boolean" || (action !== "accept" && (makePreferred || supersedesId || excludedSections.length || shortDefinitionCorrection !== null || personalTags.length || canonicalTags.length || routeRelationships)))
      fail("DICT_VALIDATION_DECISION", "Choose an explicit valid proposal decision.");
    const selections = excludedSections.length || personalTags.length || canonicalTags.length || shortDefinitionCorrection !== null || routeRelationships
      ? { reviewSelections: { excludedSections, shortDefinitionCorrection, personalTags, canonicalTags, routeRelationships } } : {};
    // Preserve #26 request hashes when the new review controls use their defaults.
    const timestamp = this.clock(), envelope = await operationEnvelope("proposal-decision", operationId, { id, action, makePreferred, supersedesId, ...selections }, timestamp);
    return this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      const receipt = await existingOperation(tx, envelope);
      if (receipt) return { version: receipt.resultIds[0] ? await tx.get("definitionVersions", receipt.resultIds[0]) : null, replayed: true };
      const proposal = await tx.get("definitionProposals", id);
      if (proposal?.canonicalResolution && action === "accept") fail("CURATION_PROPOSAL_REVIEW", "This proposal predates canonical curation. Create and review a new definition job.");
      if (proposal?.reviewStatus === "accepted") fail("DICT_STATE_STALE_PROPOSAL", "This proposal was already accepted by another operation. Reload and review the immutable version; use a new definition job for further changes.");
      requireState(proposal, "reviewStatus", ["pending-review", "deferred"]);
      const jobRecord = await tx.get("definitionJobs", proposal.jobId);
      if (!jobRecord) fail("DICT_REFERENCE_UNKNOWN_JOB", "The definition job is unavailable.");
      const jobItem = jobRecord.job.items.find((item) => item.itemId === proposal.itemId);
      if (!jobItem) fail("DICT_REFERENCE_UNKNOWN_ITEM", "The definition item is unavailable.");
      const { node, entry } = await currentJobIdentity(tx, jobItem);
      const capture = await tx.get("captureItems", proposal.captureItemId);
      if (!capture || capture.nodeId !== node.id || capture.glossaryEntryId !== entry.id) fail("DICT_REFERENCE_CAPTURE", "The proposal capture identity is unavailable.");
      let definition = null;
      if (action === "accept") {
        const last = await tx.page("definitionVersions", { index: "historyPage", prefix: [entry.id], direction: "prev", limit: 1 });
        const superseded = supersedesId ? await tx.get("definitionVersions", supersedesId) : null;
        if (supersedesId && (!superseded || superseded.glossaryEntryId !== entry.id)) fail("DICT_REFERENCE_DEFINITION_WRONG_ENTRY", "A superseded definition must belong to this glossary entry.");
        const payload = selectDefinitionReviewContent(proposal.payload, { excludedSections, shortDefinitionCorrection, personalTags, canonicalTags, routeRelationships }), relatedNodeIds = [], prerequisiteNodeIds = [], unresolvedSuggestions = [];
        for (const [suggestions, target] of [[payload.prerequisiteSuggestions, prerequisiteNodeIds], [payload.relatedSuggestions, relatedNodeIds]]) {
          for (const suggestion of suggestions) {
            if (suggestion.existingNodeId && await tx.get("nodes", suggestion.existingNodeId)) target.push(suggestion.existingNodeId);
            else unresolvedSuggestions.push({ ...suggestion, existingNodeId: null });
          }
        }
        const learner = await ensureLearner(tx, timestamp);
        definition = await addRecord(tx, "definitionVersions", {
          schemaVersion: "context-lexicon.definition-version/1.0", id: createId("definition-version"), glossaryEntryId: entry.id,
          nodeId: node.id, language: entry.language, versionNumber: (last.records[0]?.versionNumber ?? 0) + 1,
          shortDefinition: payload.shortDefinition, standardDefinition: payload.standardDefinition, technicalDefinition: payload.technicalDefinition,
          whyItMatters: payload.whyItMatters, examples: payload.examples, nonExamples: payload.nonExamples,
          commonMisconceptions: payload.commonMisconceptions, commonConfusions: payload.commonConfusions,
          prerequisiteNodeIds: [...new Set(prerequisiteNodeIds)], relatedNodeIds: [...new Set(relatedNodeIds)], unresolvedSuggestions,
          sourceMetadata: [], confidence: payload.confidence, provenance: {
            jobId: proposal.jobId, itemId: proposal.itemId, promptVersion: jobRecord.job.promptVersion, resultSchemaVersion: "context-lexicon.definition-result/1.0",
            provider: proposal.provider, generatedAt: proposal.generatedAt, acceptedBy: learner.id, sourceContextIncluded: jobItem.sourceContextIncluded
          }, supersedesId, status: "accepted", createdAt: timestamp
        });
        if(supersedesId) await invalidateDefinitionQuestions(tx,supersedesId,timestamp);
        this.inject("definition-created");
        if (makePreferred || personalTags.length) await writeGlossary(tx, { ...entry, personalTags: [...new Set([...entry.personalTags, ...personalTags])], preferredDefinitionVersionId: makePreferred ? definition.id : entry.preferredDefinitionVersionId, updatedAt: timestamp }, node);
        const reviewSuggestions = [];
        if (routeRelationships) for (const [kind, suggestions] of [["prerequisite", payload.prerequisiteSuggestions], ["related", payload.relatedSuggestions]]) {
          for (const suggestion of suggestions) reviewSuggestions.push({ type: "dictionary_" + kind + "_suggestion", message: proposal.canonicalLabel + ": review " + kind + " suggestion “" + suggestion.label + "”.", existingNodeIds: [node.id, ...(suggestion.existingNodeId && await tx.get("nodes", suggestion.existingNodeId) ? [suggestion.existingNodeId] : [])], sourceNodeId: node.id, suggestion: { ...suggestion } });
        }
        for (const tag of canonicalTags) reviewSuggestions.push({ type: "dictionary_canonical_tag_suggestion", message: proposal.canonicalLabel + ": review canonical tag suggestion “" + tag + "”.", existingNodeIds: [node.id], sourceNodeId: node.id, suggestedTag: tag });
        for (let index = 0; index < reviewSuggestions.length; index++) await tx.add("reviewItems", { id: definition.id + ":suggestion:" + index, ...reviewSuggestions[index], definitionVersionId: definition.id, importBatchId: null, status: "open", createdAt: timestamp, updatedAt: timestamp });
        this.inject("definition-suggestions-written");
        await appendEvent(tx, activityRecord({ eventType: "definition_accepted", entityType: "definition-version", entityId: definition.id,
          nodeId: node.id, learnerProfileId: learner.id, operationId, timestamp, decision: "accept" }));
      } else {
        await appendEvent(tx, activityRecord({ eventType: "definition_proposal_decided", entityType: "definition-proposal", entityId: id,
          nodeId: node.id, operationId, timestamp, decision: action }));
      }
      const reviewStatus = { accept: "accepted", reject: "rejected", defer: "deferred", repair: "repair-requested" }[action];
      await putRecord(tx, "definitionProposals", { ...proposal, reviewStatus, reviewedAt: timestamp,
        acceptedVersionId: definition?.id ?? null, acceptanceOperationId: action === "accept" ? operationId : null });
      await putRecord(tx, "captureItems", { ...capture, processingStatus: { accept: "complete", reject: "rejected", defer: "deferred", repair: "needs-repair" }[action], updatedAt: timestamp });
      const proposals = await collectPages(tx, "definitionProposals", { index: "jobPage", prefix: [proposal.jobId] }, 2000);
      const terminal = proposals.length === jobRecord.job.items.length && proposals.every((item) => ["accepted", "rejected", "repair-requested"].includes(item.reviewStatus));
      if (terminal) await putRecord(tx, "definitionJobs", { ...jobRecord,
        status: proposals.every((item) => item.reviewStatus === "accepted") ? "completed" : "completed-with-exclusions", completedAt: timestamp });
      const batch = await tx.get("captureBatches", capture.batchId);
      const siblings = await collectPages(tx, "captureItems", { index: "batchPage", prefix: [batch.id] }, 10_000);
      if (siblings.every((item) => ["complete", "rejected"].includes(item.processingStatus))) await putRecord(tx, "captureBatches", { ...batch, status: "complete", updatedAt: timestamp });
      this.inject("proposal-decided");
      await completeOperation(tx, envelope, definition ? [definition.id] : []);
      return { version: definition, replayed: false };
    });
  }
  async rejectDefinitionResult(jobId, operationId) {
    const timestamp = this.clock(), envelope = await operationEnvelope("proposal-decision", operationId, { jobId, action: "reject-staged-result" }, timestamp);
    return this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      if (await existingOperation(tx, envelope)) return { replayed: true };
      const job = await tx.get("definitionJobs", jobId);
      if (!job) fail("DICT_REFERENCE_UNKNOWN_JOB", "The definition job does not exist.");
      const proposals = await collectPages(tx, "definitionProposals", { index: "jobPage", prefix: [jobId] }, 2000);
      if (proposals.some((proposal) => !["pending-review", "deferred", "rejected"].includes(proposal.reviewStatus))) fail("DICT_STATE_INVALID_TRANSITION", "A proposal in this result has already been accepted or sent for repair. Review remaining proposals individually.");
      const batchIds = new Set();
      for (const proposal of proposals) {
        if (proposal.reviewStatus !== "rejected") await putRecord(tx, "definitionProposals", { ...proposal, reviewStatus: "rejected", reviewedAt: timestamp });
        const capture = await tx.get("captureItems", proposal.captureItemId);
        if (capture) batchIds.add(capture.batchId);
        if (capture && ["proposal-ready", "deferred"].includes(capture.processingStatus)) await putRecord(tx, "captureItems", { ...capture, processingStatus: "rejected", updatedAt: timestamp });
      }
      for (const batchId of batchIds) {
        const batch = await tx.get("captureBatches", batchId);
        const siblings = await collectPages(tx, "captureItems", { index: "batchPage", prefix: [batchId] }, 10_000);
        if (batch && siblings.every((item) => ["complete", "rejected"].includes(item.processingStatus))) await putRecord(tx, "captureBatches", { ...batch, status: "complete", updatedAt: timestamp });
      }
      await putRecord(tx, "definitionJobs", { ...job, status: "completed-with-exclusions", completedAt: timestamp });
      await appendEvent(tx, activityRecord({ eventType: "definition_proposal_decided", entityType: "definition-job", entityId: jobId, operationId, timestamp, count: proposals.length, decision: "reject" }));
      this.inject("result-rejected"); await completeOperation(tx, envelope, []); return { replayed: false };
    });
  }
  async getDictionaryPage(raw = {}) {
    const { query = "", language = null, status = null, tag = null, favorite = null, cursor = null, limit = 50 } =
      decisionInput(raw, ["query", "language", "status", "tag", "favorite", "cursor", "limit"]);
    if (favorite !== null && typeof favorite !== "boolean") fail("DICT_VALIDATION_FAVORITE", "Favorite must be boolean.");
    const normalized = normalizeLabel(query);
    const index = language ? "languagePage" : status ? "statusPage" : tag ? "tagPage" : favorite !== null ? "favoritePage" : "labelPage";
    const prefix = language ? [language] : status ? [status] : tag ? [tag] : favorite !== null ? [favorite ? 1 : 0] : [];
    const page = await this.database.page("glossaryEntries", { index, prefix: prefix.length ? prefix : null,
      lower: normalized ? [...prefix, normalized] : null, upper: normalized ? [...prefix, normalized + "\uffff", []] : null,
      cursor, limit, direction: "next", query: JSON.stringify({ normalized, language, status, tag, favorite }),
      match: (entry) => (!language || entry.language === language) && (!status || entry.status === status) && (!tag || entry.personalTags.includes(tag))
        && (favorite === null || entry.favorite === favorite) && (!normalized || entry.sortLabel.startsWith(normalized)) });
    return { ...page, records: page.records.map(publicGlossary) };
  }
  async getGlossaryEntryByNode(nodeId, language) {
    const entry = await this.database.getByIndex("glossaryEntries", "nodeLanguageKey", [nodeId, language]);
    return entry ? publicGlossary(entry) : null;
  }
  getGlossaryEntry(nodeId, language) { return this.getGlossaryEntryByNode(nodeId, language); }
  getDefinitionHistory(glossaryEntryId, { cursor = null, limit = 50 } = {}) {
    return this.database.page("definitionVersions", { index: "historyPage", prefix: [glossaryEntryId], direction: "prev", cursor, limit });
  }
  async setPreferredDefinition(glossaryEntryId, definitionVersionId, operationId) {
    const timestamp = this.clock(), envelope = await operationEnvelope("preferred-definition", operationId, { glossaryEntryId, definitionVersionId }, timestamp);
    return this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      const receipt = await existingOperation(tx, envelope);
      const entry = await tx.get("glossaryEntries", glossaryEntryId), definition = await tx.get("definitionVersions", definitionVersionId);
      if (!entry || !definition || definition.glossaryEntryId !== entry.id || definition.nodeId !== entry.nodeId) fail("DICT_REFERENCE_DEFINITION_WRONG_ENTRY", "The preferred definition must belong to this glossary entry.");
      if (receipt) return publicGlossary(entry);
      const result = await writeGlossary(tx, { ...entry, preferredDefinitionVersionId: definitionVersionId, updatedAt: timestamp }, await tx.get("nodes", entry.nodeId));
      await appendEvent(tx, activityRecord({ eventType: "definition_preferred_changed", entityType: "glossary-entry", entityId: entry.id,
        nodeId: entry.nodeId, timestamp, operationId, decision: "preferred" }));
      await completeOperation(tx, envelope, [entry.id]); return publicGlossary(result);
    });
  }
  async updateGlossaryMetadata(id, raw) {
    const input = decisionInput(raw, ["favorite", "personalTags", "status"]);
    return this.database.runTransaction(["glossaryEntries", "nodes"], async (tx) => {
      const entry = await tx.get("glossaryEntries", id);
      if (!entry) fail("DICT_REFERENCE_UNKNOWN_ENTRY", "The glossary entry does not exist.");
      return publicGlossary(await writeGlossary(tx, { ...entry, ...input, updatedAt: this.clock() }, await tx.get("nodes", entry.nodeId)));
    });
  }
}
