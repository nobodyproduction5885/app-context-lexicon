import test from "node:test";
import assert from "node:assert/strict";
import { DictionaryRepository } from "../app/src/data/dictionaryRepository.js";
import { LexiconRepository } from "../app/src/data/repository.js";
import { PersonalDataService, validatePersonalBackup, validateGlossaryPack, readPersonalFile } from "../app/src/data/personalBackup.js";
import { ResetService } from "../app/src/data/resetService.js";
import { PERSONAL_BACKUP_STORES } from "../app/src/data/storeCatalog.js";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";
import { clock, prepareProposal, captureFixture } from "./helpers/dictionaryFixtures.js";

async function setup() {
  const db = new DictionaryMemoryDatabase(), dictionary = new DictionaryRepository(db, { clock });
  const fixture = await prepareProposal(dictionary);
  await dictionary.applyDefinitionProposalDecision(fixture.proposalId, { action: "accept", makePreferred: true, operationId: "fixture:accept" });
  return { db, dictionary, fixture, graph: new LexiconRepository(db), service: new PersonalDataService(db, { clock }), resets: new ResetService(db, { clock }) };
}
const emptyGraph = () => ({ schemaVersion: "context-lexicon.pack/1.0", nodes: [], edges: [], scaffolds: [], collections: [], profiles: [], sources: [], generatedInfusions: [] });
test("every destructive graph path blocks personal orphaning and preserves exact current state", async () => {
  const { db, graph, fixture } = await setup();
  graph.packRecoverySnapshot = { ...Object.fromEntries((await import("../app/src/data/db.js")).STORE_NAMES.map((name) => [name, []])) };
  for (const run of [() => graph.deleteNode(fixture.item.nodeId), () => graph.replaceFromPack(emptyGraph()), () => graph.resetDemo(), () => graph.restoreLastPackRecovery()]) {
    const before = db.digest(), recovery = structuredClone(graph.packRecoverySnapshot);
    await assert.rejects(run, { code: "DICT_IMPACT_ORPHAN_RISK" });
    assert.equal(db.digest(), before); assert.deepEqual(graph.packRecoverySnapshot, recovery);
  }
  const pack = await graph.exportPack();
  assert.equal(Object.keys(pack).some((key) => PERSONAL_BACKUP_STORES.includes(key)), false);
  await graph.replaceFromPack(pack);
  assert.equal(await db.count("definitionVersions"), 1);
  assert.equal(await db.count("learningStates"), 1);
});
test("destructive transaction rechecks references after an earlier safe preview", async () => {
  const { db, graph, fixture } = await setup();
  const pack = await graph.exportPack();
  const another = { ...pack.nodes[0], id: "node:later", canonicalLabel: "Later", normalizedLabel: "later" };
  await db.put("nodes", another);
  assert.equal((await graph.analyzeGraphReplacementImpact(pack)).blocking, false);
  const version = (await db.getAll("definitionVersions"))[0];
  db.beforeTransaction = async (database) => database.put("definitionVersions", { ...version, relatedNodeIds: ["node:later"] });
  await assert.rejects(() => graph.replaceFromPack(pack), { code: "DICT_IMPACT_ORPHAN_RISK" });
  assert.ok(await db.get("nodes", "node:later"));
  const remap = await graph.analyzeGraphReplacementImpact(pack, { proposedRemaps: { "node:later": fixture.item.nodeId } });
  assert.equal(remap.blocking, true); assert.equal(remap.summary.explicitlyRemapped, 1);
});
test("personal backup round trips with declared privacy exclusions and compatible graph only", async () => {
  const { db, graph, service } = await setup();
  const backup = await service.exportPersonalBackup();
  await validatePersonalBackup(backup);
  assert.equal(backup.data.captureItems[0].rawCandidate, null);
  assert.equal(Object.hasOwn(backup.data, "nodes"), false);
  const target = new DictionaryMemoryDatabase({ nodes: await db.getAll("nodes"), sources: await db.getAll("sources") });
  const restore = new PersonalDataService(target, { clock });
  const plan = await restore.planPersonalBackupRestore(backup);
  assert.equal(plan.blocking, false);
  await restore.commitPersonalBackupRestore(plan);
  assert.deepEqual(await restore.exportPersonalBackup(), backup);
  const replay = await restore.planPersonalBackupRestore(backup);
  assert.equal((await restore.commitPersonalBackupRestore(replay)).replayed, true);
  const incompatible = new PersonalDataService(new DictionaryMemoryDatabase(), { clock });
  const blocked = await incompatible.planPersonalBackupRestore(backup);
  assert.equal(blocked.blocking, true);
  await assert.rejects(() => incompatible.commitPersonalBackupRestore(blocked), { code: "DICT_BACKUP_INCOMPATIBLE_GRAPH" });
});
test("backup hash, malformed internal references, oversized files and unexpected stores fail before mutation", async () => {
  const { service } = await setup(), backup = await service.exportPersonalBackup();
  const corrupt = structuredClone(backup); corrupt.data.definitionVersions[0].shortDefinition += " changed";
  await assert.rejects(() => validatePersonalBackup(corrupt), { code: "DICT_BACKUP_HASH" });
  const bad = structuredClone(backup); bad.data.learningStates[0].learnerProfileId = "learner:absent";
  await assert.rejects(() => validatePersonalBackup(bad), { code: "DICT_BACKUP_REFERENCE" });
  const graph = structuredClone(backup); graph.data.nodes = [];
  await assert.rejects(() => validatePersonalBackup(graph));
  let read = false;
  await assert.rejects(() => readPersonalFile({ size: 128_000_001, text: () => { read = true; return ""; } }, "personal"));
  assert.equal(read, false);
});
test("personal restore failure is atomic and does not replace an earlier recovery checkpoint", async () => {
  const { db, service, dictionary } = await setup();
  const backup = await service.exportPersonalBackup({ includeRawCaptureText: true });
  await dictionary.createCaptureBatch(captureFixture("capture:second"));
  const plan = await service.planPersonalBackupRestore(backup), before = db.digest();
  service.personalRecoverySnapshot = { marker: "older" };
  service.inject = (stage, store) => { if (stage === "restore-store" && store === "definitionVersions") throw new Error("injected restore"); };
  await assert.rejects(() => service.commitPersonalBackupRestore(plan), /injected restore/);
  assert.equal(db.digest(), before); assert.deepEqual(service.personalRecoverySnapshot, { marker: "older" });
});
test("glossary import preserves accepted versions and excludes all personal metadata and activity", async () => {
  const { db, service } = await setup(), pack = await service.exportGlossaryPack();
  validateGlossaryPack(pack);
  assert.equal(Object.hasOwn(pack.glossaryEntries[0], "favorite"), false);
  assert.equal(Object.hasOwn(pack.glossaryEntries[0], "personalTags"), false);
  const target = new DictionaryMemoryDatabase({ nodes: await db.getAll("nodes") }), importer = new PersonalDataService(target, { clock });
  const plan = await importer.planGlossaryPackImport(pack);
  assert.equal(plan.blocking, false);
  importer.inject = () => { throw new Error("glossary failure"); };
  const before = target.digest();
  await assert.rejects(() => importer.commitGlossaryPackImport(plan), /glossary failure/); assert.equal(target.digest(), before);
  importer.inject = () => {};
  await importer.commitGlossaryPackImport(plan);
  assert.deepEqual(await importer.exportGlossaryPack(), pack);
  assert.equal((await importer.commitGlossaryPackImport(await importer.planGlossaryPackImport(pack))).changed, false);
  const altered = structuredClone(pack); altered.definitionVersions[0].shortDefinition = "Different.";
  assert.equal((await importer.planGlossaryPackImport(altered)).blocking, true);
});
test("reset scopes isolate graph dictionary familiarity and history and require fresh independent confirmation", async () => {
  const { db, resets } = await setup();
  const dictionary = await db.getAll("definitionVersions"), nodes = await db.getAll("nodes");
  let { plan } = await resets.planReset("clear-personal-familiarity");
  const before = db.digest();
  await assert.rejects(() => resets.commitReset(plan, "Reset all application data"), { code: "DICT_VALIDATION_RESET_CONFIRMATION" });
  assert.equal(db.digest(), before);
  resets.inject = () => { throw new Error("reset failure"); };
  await assert.rejects(() => resets.commitReset(plan, plan.confirmation), /reset failure/); assert.equal(db.digest(), before);
  resets.inject = () => {};
  await resets.commitReset(plan, plan.confirmation);
  assert.equal(await db.count("learningStates"), 0); assert.deepEqual(await db.getAll("definitionVersions"), dictionary); assert.deepEqual(await db.getAll("nodes"), nodes);
  ({ plan } = await resets.planReset("clear-personal-activity"));
  await resets.commitReset(plan, plan.confirmation);
  assert.equal(await db.count("activityEvents"), 0); assert.deepEqual(await db.getAll("definitionVersions"), dictionary);
  ({ plan } = await resets.planReset("clear-dictionary-content"));
  await resets.commitReset(plan, plan.confirmation);
  assert.equal(await db.count("definitionVersions"), 0); assert.deepEqual(await db.getAll("nodes"), nodes);
});

test("personal restore preserves operation replay protection including privacy-excluded results", async () => {
  const { db, fixture, service } = await setup();
  const { LearningRepository } = await import("../app/src/data/learningRepository.js");
  const learning = new LearningRepository(db, { clock });
  await learning.setInitialSelfLevel("learner:default", fixture.item.nodeId, 2, "portable:self-level");
  const backup = await service.exportPersonalBackup({ includeCompletedJobs: false });
  assert.ok(backup.operationReceipts.some(record => record.operation === "definition-job" && record.outcomeUnavailable && record.resultIds.length === 0));
  const target = new DictionaryMemoryDatabase({ nodes: await db.getAll("nodes") });
  const targetService = new PersonalDataService(target, { clock });
  await targetService.commitPersonalBackupRestore(await targetService.planPersonalBackupRestore(backup));
  const before = target.digest();
  await new LearningRepository(target, { clock }).setInitialSelfLevel("learner:default", fixture.item.nodeId, 2, "portable:self-level");
  assert.equal(target.digest(), before);
  await assert.rejects(() => new DictionaryRepository(target, { clock }).createDefinitionJob({ captureItemIds: [fixture.item.id], operationId: "external-capture:fixture:job" }), { code: "DICT_STATE_REPLAY_UNAVAILABLE" });
  assert.equal(target.digest(), before);
});

test("full application reset drops all personal stores and session recovery while retaining a complete schema marker", async () => {
  const { db, graph } = await setup();
  graph.packRecoverySnapshot = { synthetic: true }; graph.personal.personalRecoverySnapshot = { synthetic: true };
  const { plan } = await graph.resets.planReset("reset-entire-application");
  await graph.resets.commitReset(plan, plan.confirmation);
  for (const store of PERSONAL_BACKUP_STORES) assert.equal(await db.count(store), 0);
  assert.ok(await db.count("nodes") > 0); assert.equal(graph.packRecoverySnapshot, null); assert.equal(graph.personal.personalRecoverySnapshot, null);
  assert.equal((await graph.personal.inventory()).migration.status, "complete");
});
test("personal preferences are a strict portable whitelist and exported jobs cannot be overwritten through restore", async () => {
  const { service } = await setup();
  await service.setPreferences({ language: "fr" }); assert.deepEqual(await service.getPreferences(), { language: "fr" });
  await assert.rejects(() => service.setPreferences({ language: "fr", apiKey: "synthetic forbidden credential" }));
  const backup = await service.exportPersonalBackup({ includeRawCaptureText: true });
  const modified = structuredClone(backup); modified.data.definitionJobs[0].job.instructions.task += " changed";
  const { canonicalJson, sha256 } = await import("../app/src/domain/dictionaryValidation.js");
  const { backupHashPayload } = await import("../app/src/domain/personalBackupValidation.js");
  modified.integrity.contentHash = await sha256(canonicalJson(backupHashPayload(modified)));
  await assert.rejects(() => service.planPersonalBackupRestore(modified), { code: "DICT_CONFLICT_IMMUTABLE_JOB" });
});

test("glossary decisions preserve skipped preference and allocate supersession in version order", async () => {
  const { db, service } = await setup(), pack = await service.exportGlossaryPack();
  const repeated = await service.planGlossaryPackImport(pack, { preferIncoming: true });
  assert.equal((await service.commitGlossaryPackImport(repeated)).changed, false);
  const original = pack.definitionVersions[0], second = { ...original, id: "incoming:second", versionNumber: 2, supersedesId: original.id, shortDefinition: "Second version" };
  const incoming = { ...pack, glossaryEntries: [{ ...pack.glossaryEntries[0], preferredDefinitionVersionId: second.id }], definitionVersions: [second, original] };
  const skip = await service.planGlossaryPackImport(incoming, { preferIncoming: true, definitionDecisions: { [second.id]: "skip" } });
  assert.equal((await service.commitGlossaryPackImport(skip)).changed, false);
  assert.equal((await db.get("glossaryEntries", original.glossaryEntryId)).preferredDefinitionVersionId, original.id);
  const plan = await service.planGlossaryPackImport(incoming, { preferIncoming: true, definitionDecisions: { [original.id]: "version", [second.id]: "version" } });
  assert.equal(plan.blocking, false); await service.commitGlossaryPackImport(plan);
  const versions = (await db.getAll("definitionVersions")).sort((a,b)=>a.versionNumber-b.versionNumber);
  assert.deepEqual(versions.map(record=>record.versionNumber), [1,2,3]); assert.equal(versions[2].supersedesId,versions[1].id);
  assert.equal((await db.get("glossaryEntries", original.glossaryEntryId)).preferredDefinitionVersionId,versions[2].id);
});
test("canonical label edits refresh only the exact node's derived glossary index", async () => {
  const { db, graph, dictionary, fixture } = await setup();
  db.queryReads = [];
  await graph.saveNode({ id: fixture.item.nodeId, canonicalLabel: "Idempotency — revised" });
  const reads = db.queryReads.filter(record=>record.store === "glossaryEntries");
  assert.equal(reads.reduce((total,record)=>total+record.reads,0),1);
  const page = await dictionary.getDictionaryPage({query:"idempotency - revised"});
  assert.equal(page.records.length,1); assert.equal(page.records[0].nodeId,fixture.item.nodeId);
});
