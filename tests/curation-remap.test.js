import test from "node:test";
import assert from "node:assert/strict";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";
import { prepareProposal, clock } from "./helpers/dictionaryFixtures.js";
import { LexiconRepository } from "../app/src/data/repository.js";
import { DictionaryRepository } from "../app/src/data/dictionaryRepository.js";
import { PracticeRepository } from "../app/src/data/practiceRepository.js";
import { CurationRepository } from "../app/src/data/curationRepository.js";
import { originalCanonicalRecord, infusionManifestWithResolution } from "../app/src/domain/curationContracts.js";
import { preferredLabel } from "../app/src/domain/curationEdits.js";
import { PersonalDataService } from "../app/src/data/personalBackup.js";
import { validatePersonalBackup, validateGlossaryPack } from "../app/src/domain/personalBackupValidation.js";
import { isActiveEdge, attachConnectionCounts } from "../app/src/domain/graph.js";
import { compileInfusion, DEFAULT_PROFILES } from "../app/src/domain/infusion.js";
import { immutableQuestion } from "../app/src/domain/practiceContracts.js";
import { planCanonicalCuration, sameCurationState } from "../app/src/domain/curationPlanner.js";
import { validatePack } from "../app/src/data/packValidation.js";
import { validateDictionaryReferences } from "../app/src/domain/personalBackupValidation.js";

async function fixture({ practice = true } = {}) {
  const db = new DictionaryMemoryDatabase(), repository = new LexiconRepository(db);
  const dictionary = new DictionaryRepository(db, { clock }), learning = new PracticeRepository(db, { clock });
  const setup = await prepareProposal(dictionary);
  await dictionary.applyDefinitionProposalDecision(setup.proposalId, { action: "accept", operationId: "accept:curation", makePreferred: true });
  const sourceId = setup.item.nodeId;
  const survivor = await repository.saveNode({ id: "node:survivor", canonicalLabel: "idempotency", kind: "concept", description: "An explicitly chosen separate identity" });
  const other = await repository.saveNode({ id: "node:other", canonicalLabel: "Other", kind: "concept" });
  const curation = new CurationRepository(db, { clock });
  if (practice) {
    for (let i = 0; i < 5; i++) {
      const job = await learning.createQuestionJob({ nodeIds: [sourceId], id: `job:curation:${i}` });
      const item = job.items[0];
      const question = { schemaVersion: "context-lexicon.practice-question/1.0", id: `question:curation:${i}`, version: 1, nodeId: sourceId, sourceDefinitionVersionId: item.sourceDefinitionVersionId, mode: "applied-scenario", prompt: `Original case ${i}`, options: [{ id: "yes", label: "Applicable", kind: "choice", nodeId: sourceId }, { id: "no", label: "Inapplicable", kind: "choice", nodeId: other.id }], correctOptionIds: ["yes"], difficulty: 0.8, qualityConfidence: 1, provenance: { kind: "manual-llm" }, status: "proposed", interaction: "single" };
      const imported = await learning.importQuestionResult(job.id, { schemaVersion: "context-lexicon.question-result/1.0", jobId: job.id, provider: "fixture", model: "fixture", generatedAt: clock(), missingItemIds: [], items: [{ itemId: item.itemId, nodeId: sourceId, sourceDefinitionVersionId: item.sourceDefinitionVersionId, question }] });
      await learning.reviewProposal(imported.proposalIds[0], "accept");
    }
    const session = await learning.createSession({ id: "session:curation", seed: "stable", size: 5, selection: { kind: "node", value: sourceId } });
    await learning.commitAnswer({ sessionId: session.id, expectedIndex: 0, expectedRevision: 0, id: "answer:curation:0", selectedOptionIds: ["yes"] });
  }
  await repository.saveCollection({ id: "collection:curation", name: "Selected senses", memberNodeIds: [sourceId, other.id] });
  await repository.saveScaffold({ id: "scaffold:curation", name: "Related senses", rule: { op: "relatedTo", nodeId: sourceId, direction: "both", depth: 1 }, pinnedIncludes: [sourceId] });
  await repository.saveEdge({ id: "edge:source", sourceNodeId: sourceId, targetNodeId: other.id, relationType: "RELATED_TO", confidence: 0.8, metadata: { assertion: "Source evidence" } });
  await repository.saveInfusion({ id: "infusion:curation", manifest: { schemaVersion: "context-lexicon.infusion/1.0", graphRevision: "original-revision", request: { seedNodeIds: [sourceId] }, selectedTerms: [{ nodeId: sourceId, label: "Original label" }] }, output: "Original output", selected: [{ nodeId: sourceId, label: "Original label" }] });
  await db.put("reviewItems", { id: "review:curation", type: "dictionary_relationship", sourceNodeId: sourceId, existingNodeIds: [sourceId, other.id], status: "open" });
  return { db, repository, dictionary, practice: learning, curation, sourceId, survivorId: survivor.id, otherId: other.id };
}
const merge = f => f.curation.preview({ kind: "merge", sourceIds: [f.sourceId], destinationIds: [f.survivorId], reason: "Explicitly reviewed the two senses" });

test("complete merge previews and atomically resolves graph, Dictionary, Practice and historical evidence", async () => {
  const f = await fixture(), before = f.db.snapshot(), digest = f.db.digest();
  const plan = await merge(f);
  assert.equal(f.db.digest(), digest, "preview is read-only");
  assert.deepEqual(plan.blockers, []);
  for (const store of ["glossaryEntries", "definitionVersions", "definitionJobs", "definitionProposals", "captureItems", "learningStates", "questionBank", "questionJobs", "questionProposals", "practiceSessions", "practiceAnswers", "activityEvents", "practiceProjections", "edges", "collections", "scaffolds", "reviewItems", "generatedInfusions"])
    assert.ok(plan.affected.some(row => row.store === store), store);
  await f.curation.commit(plan);
  const after = f.db.snapshot();
  assert.ok(after.curationHistory.every(audit => audit.scope === "graph" && !audit.changes.some(row => row.store === "practiceAnswers")));
  assert.equal(await f.db.get("nodes", f.sourceId), undefined);
  assert.deepEqual((await f.curation.resolve(f.sourceId)).destinationIds, [f.survivorId]);
  assert.equal(after.glossaryEntries[0].nodeId, f.survivorId);
  assert.equal(after.practiceAnswers[0].nodeId, f.survivorId);
  for (const store of ["definitionVersions", "definitionJobs", "definitionProposals", "practiceAnswers", "activityEvents", "practiceSessions", "generatedInfusions"])
    for (const old of before[store]) assert.deepEqual(originalCanonicalRecord(after[store].find(row => row.id === old.id)), old, store);
  for (const old of before.questionBank) assert.deepEqual(immutableQuestion(originalCanonicalRecord(after.questionBank.find(q => q.id === old.id))), immutableQuestion(old));
  assert.ok(after.questionBank.every(q => q.status === "retired" && q.reviewRequired));
  assert.equal((await f.practice.familiarity(f.survivorId)).evidenceCount, 1);
  validateDictionaryReferences(after);
  const session = await f.practice.getSession("session:curation");
  const answered = await f.practice.commitAnswer({ sessionId: session.id, expectedIndex: 1, expectedRevision: session.revision, id: "answer:curation:1", selectedOptionIds: ["yes"] });
  assert.equal(answered.answer.nodeId, f.survivorId);
  assert.equal(originalCanonicalRecord(answered.answer).nodeId, f.sourceId);
  validateDictionaryReferences(f.db.snapshot());
  assert.ok(!f.db.getAllReads.includes("practiceAnswers"));
});

test("merge preserves every duplicate edge assertion and excludes rejected evidence from confidence", async () => {
  const f = await fixture({ practice: false });
  await f.repository.saveEdge({ id: "edge:destination", sourceNodeId: f.survivorId, targetNodeId: f.otherId, relationType: "RELATED_TO", status: "rejected", confidence: 1, metadata: { evidence: [{ importedConfidence: 1, importedMetadata: { claim: "rejected assertion" } }] } });
  await f.repository.saveEdge({ id: "edge:self-after", sourceNodeId: f.sourceId, targetNodeId: f.survivorId, relationType: "SYNONYM_OF", metadata: { assertion: "between merged IDs" } });
  const originals = await f.db.getAll("edges"), plan = await merge(f);
  assert.deepEqual(plan.blockers, []);
  assert.ok(plan.affected.some(row => row.action === "consolidate-edge"));
  assert.ok(plan.affected.some(row => row.action === "retire-self-edge"));
  await f.curation.commit(plan);
  const edges = await f.db.getAll("edges");
  assert.equal(edges.length, 1); assert.equal(edges[0].status, "accepted"); assert.equal(edges[0].confidence, 0.8);
  const history = (await f.db.getAll("curationHistory"))[0];
  assert.deepEqual(history.edgeHistory.sort((a,b) => a.id.localeCompare(b.id)), originals.sort((a,b) => a.id.localeCompare(b.id)));
});

test("split requires every exact reference assignment and rejects inconsistent historical identities", async () => {
  const f = await fixture();
  const request = { kind: "split", sourceIds: [f.sourceId], destinationIds: [f.survivorId, f.otherId], reason: "Separate explicitly assigned senses" };
  const missing = await f.curation.preview(request), before = f.db.digest();
  assert.ok(missing.blockers.some(row => row.code === "CURATION_ASSIGNMENT_REQUIRED"));
  await assert.rejects(() => f.curation.commit(missing), { code: "CURATION_BLOCKED" }); assert.equal(f.db.digest(), before);
  const assignments = missing.affected.filter(row => row.destinationId === null && !["retire-node", "redirect"].includes(row.action)).map(({ store, recordId, path, sourceId }) => ({ store, recordId, path, sourceId, destinationId: f.survivorId }));
  const inconsistent = assignments.map(row => row.store === "practiceAnswers" ? { ...row, destinationId: f.otherId } : row);
  const blocked = await f.curation.preview({ ...request, assignments: inconsistent });
  assert.ok(blocked.blockers.some(row => row.code === "CURATION_DESTINATION_CONFLICT")); assert.equal(f.db.digest(), before);
  const plan = await f.curation.preview({ ...request, assignments });
  assert.deepEqual(plan.blockers, []); await f.curation.commit(plan);
  assert.equal((await f.curation.resolve(f.sourceId)).kind, "split");
  assert.deepEqual((await f.curation.resolve(f.sourceId)).destinationIds, [f.survivorId, f.otherId]);
  validateDictionaryReferences(f.db.snapshot());
});

test("unknown metadata references, node-keyed settings, unsupported versions and stores fail closed", async () => {
  for (const kind of ["metadata", "keyed", "version", "store"]) {
    const f = await fixture({ practice: false });
    if (kind === "metadata") await f.db.put("sources", { id: "source:unknown", metadata: { futureSelection: f.sourceId } });
    if (kind === "keyed") await f.db.put("settings", { id: "future-preferences", byNode: { [f.sourceId]: true } });
    if (kind === "version") { const entry = (await f.db.getAll("glossaryEntries"))[0]; await f.db.put("glossaryEntries", { ...entry, schemaVersion: "future" }); }
    const before = f.db.digest();
    const plan = kind === "store" ? planCanonicalCuration({ ...f.db.snapshot(), unclassified: [] }, { schemaVersion: "context-lexicon.canonical-curation-request/1.0", operationId: "op:unknown", kind: "merge", sourceIds: [f.sourceId], destinationIds: [f.survivorId], assignments: [], actor: "fixture", reason: "test", context: "test" }, clock()).plan : await merge(f);
    assert.ok(plan.blocking, kind); assert.equal(f.db.digest(), before);
  }
});

test("aliases preserve distinct senses, language and kind; preferred changes are explicit and audited", async () => {
  const f = await fixture({ practice: false }), beforeNodes = await f.db.getAll("nodes");
  const input = (id, nodeId, language, kind, preferred = false) => ({ id, nodeId, label: "ID", language, kind, preferred, confidence: 0.9, status: "accepted", reviewState: "reviewed", sourceIds: [], provenance: "Explicit local evidence" });
  for (const record of [input("alias:1", f.sourceId, "en", "abbreviation", true), input("alias:2", f.sourceId, "de", "language-label", true), input("alias:3", f.sourceId, "en", "lexical"), input("alias:4", f.survivorId, "en", "abbreviation", true)]) {
    const plan = await f.curation.previewEdit({ kind: "alias", records: [record], reason: "Review an explicit alias" }); assert.deepEqual(plan.blockers, []); await f.curation.commit(plan);
  }
  assert.deepEqual(await f.db.getAll("nodes"), beforeNodes, "display preferences never merge identities or change canonical topology");
  assert.equal(preferredLabel(beforeNodes.find(n => n.id === f.sourceId), await f.db.getAll("canonicalAliases"), "en"), "ID");
  const second = { ...input("alias:3", f.sourceId, "en", "lexical", true), label: "Idempotent sense" };
  const plan = await f.curation.previewEdit({ kind: "alias", records: [second], reason: "Change preferred English display" }); await f.curation.commit(plan);
  assert.equal((await f.db.get("canonicalAliases", "alias:1")).preferred, false);
  assert.equal((await f.db.get("canonicalAliases", "alias:2")).preferred, true);
  assert.ok((await f.db.getAll("curationHistory")).at(-1).recordHistory.some(row => row.before?.preferred && !row.after.preferred));
  const digest = f.db.digest();
  const invalid = await f.curation.previewEdit({ kind: "alias", records: [{ ...second, unexpected: "future metadata" }], reason: "Unknown alias data" }); assert.equal(invalid.blocking, true); assert.equal(f.db.digest(), digest);
  const conflict = await merge(f); assert.equal(conflict.blocking, true, "conflicting destination alias identities fail closed");
});

test("edge edits preview old and new IDs, retain evidence, roll back and exclude retired relationships", async () => {
  const f = await fixture({ practice: false }), before = await f.db.get("edges", "edge:source");
  const retired = { ...before, status: "retired", confidence: 0.95, weight: 2 };
  const plan = await f.curation.previewEdit({ kind: "edge", records: [retired], reason: "Retire the reviewed assertion" }); assert.deepEqual(plan.blockers, []);
  const digest = f.db.digest(); f.curation.inject = stage => { if (stage === "curation-durable-remap") throw new Error("edge rollback"); };
  await assert.rejects(() => f.curation.commit(plan), /edge rollback/); assert.equal(f.db.digest(), digest);
  f.curation.inject = () => {}; await f.curation.commit(plan);
  assert.equal(isActiveEdge(await f.db.get("edges", before.id)), false);
  assert.deepEqual((await f.curation.evidence(before.id)).history[0].edgeHistory, [before]);
  const snapshot = await f.repository.getSnapshot();
  assert.ok(attachConnectionCounts(snapshot.nodes, snapshot.edges).every(node => node.connectionCount === 0));
  const compile = edges => compileInfusion({ nodes: snapshot.nodes, edges, scaffolds: snapshot.scaffolds, profile: DEFAULT_PROFILES[0], request: { seedNodeIds: [f.sourceId], scaffoldIds: ["scaffold:curation"], radius: 2, maximumTerms: 10, maximumTokens: 300 } });
  assert.deepEqual(compile(snapshot.edges).selected, compile([]).selected);
  await f.curation.undo(); assert.deepEqual(await f.db.get("edges", before.id), before);
});

test("curated personal backups and glossary packs round-trip journals; original jobs and manifests remain reproducible", async () => {
  const f = await fixture(), before = f.db.snapshot(); await f.curation.commit(await merge(f));
  const personal = new PersonalDataService(f.db, { clock });
  const backup = await personal.exportPersonalBackup({ includeCompletedJobs: true, includeRejectedProposals: true, includeRawCaptureText: true, includeSourceContext: true });
  assert.equal(backup.schemaVersion, "context-lexicon.personal-backup/3.0"); await validatePersonalBackup(backup);
  const pack = await personal.exportGlossaryPack(); assert.equal(pack.schemaVersion, "context-lexicon.glossary-pack/2.0"); validateGlossaryPack(pack);
  await personal.commitPersonalBackupRestore(await personal.planPersonalBackupRestore(backup));
  const infusion = await f.db.get("generatedInfusions", "infusion:curation"), manifest = infusionManifestWithResolution(infusion);
  assert.deepEqual(manifest.originalManifest, before.generatedInfusions[0].manifest);
  assert.equal(manifest.currentManifest.selectedTerms[0].nodeId, f.survivorId);
  assert.deepEqual(await f.dictionary.getDefinitionJob(before.definitionJobs[0].id), before.definitionJobs[0].job);
  await assert.rejects(() => f.practice.importQuestionResult("job:curation:0", {}), { code: "CURATION_JOB_RETIRED" });
  await assert.rejects(() => f.repository.saveNode({ id: f.sourceId, canonicalLabel: "Reused", kind: "concept" }), { code: "CURATION_RETIRED_ID" });
  const downgrade = structuredClone(backup); downgrade.schemaVersion = "context-lexicon.personal-backup/2.0"; downgrade.storageSchemaVersion = "context-lexicon.storage/4.0";
  await assert.rejects(() => validatePersonalBackup(downgrade), { code: "CURATION_PACK_VERSION" });
  const tamper = structuredClone(backup); tamper.data.practiceAnswers[0].canonicalResolution.steps[0].references[0].path = "/outcome";
  await assert.rejects(() => validatePersonalBackup(tamper), { code: "CURATION_REFERENCE_PATH" });
});

test("successive remaps preserve original identities and live redirects; destination conflicts never drop personal history", async () => {
  const f = await fixture(), original = (await f.db.getAll("practiceAnswers"))[0];
  await f.curation.commit(await merge(f));
  const second = await f.curation.preview({ kind: "merge", sourceIds: [f.survivorId], destinationIds: [f.otherId], reason: "Explicit subsequent resolution" });
  assert.deepEqual(second.blockers, []); await f.curation.commit(second);
  assert.deepEqual((await f.curation.resolve(f.sourceId)).destinationIds, [f.otherId]);
  assert.deepEqual(originalCanonicalRecord(await f.db.get("practiceAnswers", original.id)), original);
  const g = await fixture({ practice: false }); const entry = (await g.db.getAll("glossaryEntries"))[0];
  await g.db.put("glossaryEntries", { ...entry, id: "glossary:conflict", nodeId: g.survivorId, preferredDefinitionVersionId: null });
  const digest = g.db.digest(), plan = await merge(g); assert.ok(plan.blockers.some(row => row.code === "CURATION_DESTINATION_CONFLICT")); assert.equal(g.db.digest(), digest);
});

test("reference inventory includes accepted prerequisites, suggestions, source assertions and canonical event entities", async () => {
  const f = await fixture({ practice: false });
  const definition = (await f.db.getAll("definitionVersions"))[0];
  await f.db.put("definitionVersions", { ...definition, prerequisiteNodeIds: [f.sourceId], relatedNodeIds: [f.sourceId], unresolvedSuggestions: [{ label: "Unresolved relation", existingNodeId: f.sourceId, confidence: 0.6 }] });
  const proposal = (await f.db.getAll("definitionProposals"))[0];
  await f.db.put("definitionProposals", { ...proposal, payload: { ...proposal.payload, prerequisiteSuggestions: [{ label: "Existing sense", existingNodeId: f.sourceId, confidence: 0.8 }] } });
  await f.db.put("sources", { ...(await f.db.getAll("sources"))[0], id: "source:assertion", kind: "manual", title: "Synthetic assertion", format: "manual", createdAt: clock(), rawContent: "PRIVATE SOURCE BODY", metadata: { assertions: [{ nodeId: f.sourceId, sourceNodeId: f.sourceId, targetNodeId: f.otherId }] } });
  const event = (await f.db.getAll("activityEvents"))[0];
  await f.db.put("activityEvents", { ...event, id: "event:canonical", entityType: "graph", entityId: f.sourceId, idempotencyKey: "event:canonical" });
  const before = f.db.snapshot(), plan = await merge(f); assert.deepEqual(plan.blockers, []);
  for (const path of ["/prerequisiteNodeIds/0", "/relatedNodeIds/0", "/unresolvedSuggestions/0/existingNodeId", "/payload/prerequisiteSuggestions/0/existingNodeId", "/metadata/assertions/0/nodeId", "/metadata/assertions/0/sourceNodeId", "/entityId"]) assert.ok(plan.affected.some(row => row.path === path), path);
  await f.curation.commit(plan);
  for (const store of ["definitionVersions", "definitionProposals", "sources", "activityEvents"]) for (const old of before[store]) assert.deepEqual(originalCanonicalRecord(await f.db.get(store, old.id)), old);
  const audit = (await f.db.getAll("curationHistory"))[0], pack = await f.repository.exportPack();
  assert.ok(!JSON.stringify(pack).includes("PRIVATE SOURCE BODY"));
  await f.repository.replaceFromPack(pack);
  assert.deepEqual(await f.db.get("curationHistory", audit.id), audit, "graph-only roundtrip must not erase private local audit detail");
  await assert.rejects(() => f.repository.analyzeGraphReplacementImpact({ schemaVersion: "context-lexicon.pack/1.0", nodes: [], edges: [], scaffolds: [], collections: [], profiles: [], sources: [] }), { code: "CURATION_ORPHAN_RISK" });
});

test("manual question responses cannot forge original canonical history", async () => {
  const f = await fixture(), original = (await f.db.getAll("questionBank"))[0];
  const job = await f.practice.createQuestionJob({ id: "job:forged-curation", nodeIds: [f.sourceId], modes: [original.mode] }), item = job.items[0];
  const question = { ...original, id: "question:forged-curation", status: "proposed", provenance: { kind: "manual-llm" }, canonicalResolution: { schemaVersion: "context-lexicon.canonical-resolution/1.0", steps: [{ operationId: "forged", at: clock(), references: [{ path: "/nodeId", sourceId: f.otherId, destinationId: f.sourceId }] }] } };
  const report = await f.practice.importQuestionResult(job.id, { schemaVersion: "context-lexicon.question-result/1.0", jobId: job.id, provider: "synthetic", model: "synthetic", generatedAt: clock(), missingItemIds: [], items: [{ itemId: item.itemId, nodeId: f.sourceId, sourceDefinitionVersionId: item.sourceDefinitionVersionId, question }] });
  assert.equal(report.proposalIds.length, 0); assert.equal(report.repairable[0].diagnostics[0].code, "CURATION_EXTERNAL_HISTORY");
  assert.equal(await f.db.get("questionBank", question.id), undefined);
});

test("injected failures and session undo restore every store exactly; stale previews and undo fail closed", async () => {
  const f = await fixture();
  for (const stage of ["curation-before-write", "curation-write", "curation-durable-remap", "curation-projections"]) {
    const plan = await merge(f), before = f.db.digest();
    f.curation.inject = point => { if (point === stage) throw new Error("injected curation failure"); };
    await assert.rejects(() => f.curation.commit(plan), /injected curation failure/);
    assert.equal(f.db.digest(), before, stage);
  }
  f.curation.inject = () => {};
  const plan = await merge(f), before = f.db.snapshot();
  const edited = structuredClone(plan); edited.request.reason = "unreviewed";
  await assert.rejects(() => f.curation.commit(edited), { code: "CURATION_PLAN_AUTHORITY" });
  await f.curation.commit(plan); await f.curation.undo(); assert.ok(sameCurationState(f.db.snapshot(), before));
  const stale = await merge(f); await f.db.put("settings", { id: "later", value: true });
  const later = f.db.digest(); await assert.rejects(() => f.curation.commit(stale), { code: "CURATION_STALE_PLAN" }); assert.equal(f.db.digest(), later);
  await f.curation.commit(await merge(f)); await f.db.put("settings", { id: "later", value: false });
  const newest = f.db.digest(); await assert.rejects(() => f.curation.undo(), { code: "CURATION_RECOVERY_STALE" }); assert.equal(f.db.digest(), newest);
});

test("curation packs round trip while legacy packs remain deterministic and learner evidence stays private", async () => {
  const f = await fixture(), legacy = await f.repository.exportPack();
  assert.equal(legacy.schemaVersion, "context-lexicon.pack/1.0");
  const disguised = structuredClone(legacy);
  disguised.sources[0].canonicalResolution = { schemaVersion: "context-lexicon.canonical-resolution/1.0", steps: [] };
  assert.throws(() => validatePack(disguised), /graph pack 2.0/);
  await f.curation.commit(await merge(f));
  const pack = await f.repository.exportPack(); assert.equal(pack.schemaVersion, "context-lexicon.pack/2.0");
  assert.equal(pack.practiceAnswers, undefined);
  assert.ok(pack.curationHistory.every(audit => audit.scope === "graph" && !audit.changes.some(row => row.store === "practiceAnswers")));
  assert.deepEqual(validatePack(pack).canonicalRedirects, pack.canonicalRedirects);
  const fresh = new LexiconRepository(new DictionaryMemoryDatabase()); await fresh.replaceFromPack(pack);
  const roundtrip = await fresh.exportPack();
  for (const key of ["nodes", "edges", "canonicalRedirects", "curationHistory", "generatedInfusions"]) assert.deepEqual(roundtrip[key], pack[key]);
  const invalid = structuredClone(pack); invalid.canonicalRedirects[0].destinationIds = [invalid.canonicalRedirects[0].id]; assert.throws(() => validatePack(invalid));
  await assert.rejects(() => f.repository.deleteNode(f.survivorId));
  await assert.rejects(() => f.repository.replaceFromPack(legacy));
});
