import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { validateContract } from "../app/src/domain/dictionaryContracts.js";
import { inspectJson } from "../app/src/domain/dictionaryValidation.js";
import { ROUTES } from "../app/src/app/router.js";
import { DictionaryRepository } from "../app/src/data/dictionaryRepository.js";
import { LearningRepository } from "../app/src/data/learningRepository.js";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";
import { captureFixture, resultFixture, prepareProposal, clock } from "./helpers/dictionaryFixtures.js";

test("capture validation rejects hostile JSON, malformed versions, sparse arrays, invalid dates, and limits", () => {
  assert.equal(validateContract("capture", captureFixture()).items.length, 1);
  const circular = {}; circular.self = circular;
  const getter = Object.defineProperty({}, "secret", { enumerable: true, get() { throw new Error("must never execute"); } });
  for (const value of [circular, getter, new Date(), new Map(), [undefined], [NaN], [Infinity], [1n], Array(1), JSON.parse('{"safe":{"constructor":1}}')])
    assert.throws(() => inspectJson(value));
  for (const change of [
    (v) => { v.schemaVersion = "context-lexicon.capture/2.0"; }, (v) => { v.defaults.selfLevel = 6; },
    (v) => { v.defaults.selfLevel = 1.5; }, (v) => { v.source.capturedAt = "2026-02-30T00:00:00Z"; },
    (v) => { v.items.push({ ...v.items[0] }); }, (v) => { v.items[0].term = "x".repeat(513); }, (v) => { v.execute = "anything"; }
  ]) { const value = captureFixture(); change(value); assert.throws(() => validateContract("capture", value)); }
});
test("captures stage and replay without canonical writes while deliberate repeat deliveries remain separate", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock });
  const fixture = captureFixture(), first = await repo.createCaptureBatch(fixture);
  assert.equal(await db.count("nodes"), 0); assert.equal(await db.count("learningStates"), 0);
  const before = db.digest(), replay = await repo.createCaptureBatch(fixture);
  assert.equal(replay.replayed, true); assert.equal(db.digest(), before);
  await assert.rejects(() => repo.createCaptureBatch({ ...fixture, items: [{ ...fixture.items[0], term: "changed" }] }), { code: "DICT_CONFLICT_CAPTURE_DELIVERY" });
  await repo.recordRepeatEncounter(captureFixture("external-capture:again"));
  assert.equal(await db.count("captureItems"), 2); assert.equal(first.items[0].initialSelfLevel, 4);
});
test("definition acceptance is immutable, preferred, atomic and idempotent without graph changes", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock });
  const f = await prepareProposal(repo), node = await db.get("nodes", f.item.nodeId), edgeCount = await db.count("edges");
  const before = db.digest();
  repo.inject = (stage) => { if (stage === "definition-created") throw new Error("acceptance failure"); };
  await assert.rejects(() => repo.applyDefinitionProposalDecision(f.proposalId, { action: "accept", makePreferred: true, operationId: "accept:one" }), /acceptance failure/);
  assert.equal(db.digest(), before); repo.inject = () => {};
  const accepted = await repo.applyDefinitionProposalDecision(f.proposalId, { action: "accept", makePreferred: true, operationId: "accept:one" });
  assert.equal(accepted.version.versionNumber, 1);
  assert.equal((await repo.getGlossaryEntryByNode(node.id, "en")).preferredDefinitionVersionId, accepted.version.id);
  const after = db.digest();
  assert.equal((await repo.applyDefinitionProposalDecision(f.proposalId, { action: "accept", makePreferred: true, operationId: "accept:one" })).replayed, true);
  assert.equal(db.digest(), after); assert.deepEqual(await db.get("nodes", node.id), node); assert.equal(await db.count("edges"), edgeCount);
  assert.equal((await db.get("definitionJobs", f.job.jobId)).status, "completed");
  assert.equal((await db.get("captureItems", f.item.id)).processingStatus, "complete");
  assert.deepEqual(await repo.getDefinitionJob(f.job.jobId), f.job);
});
test("initial self assessment remains untested and isolated with replay-safe events", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock }), learning = new LearningRepository(db, { clock });
  const f = await prepareProposal(repo), profile = await learning.ensureDefaultLearnerProfile();
  for (let level = 0; level <= 5; level++) {
    const state = await learning.setInitialSelfLevel(profile.id, f.item.nodeId, level, "level:" + level);
    assert.equal(state.evidenceStatus, "untested");
    for (const field of ["testedMastery", "freshness", "nextPracticeAt"]) assert.equal(Object.hasOwn(state, field), false);
  }
  const before = db.digest();
  await learning.setInitialSelfLevel(profile.id, f.item.nodeId, 5, "level:5"); assert.equal(db.digest(), before);
  await assert.rejects(() => learning.setInitialSelfLevel(profile.id, f.item.nodeId, 4, "level:5"), { code: "DICT_CONFLICT_IDEMPOTENCY" });
  const other = await learning.createLearnerProfile({ displayName: "Another learner" });
  await learning.setInitialSelfLevel(other.id, f.item.nodeId, 0, "another:zero");
  assert.equal((await learning.getLearningState(profile.id, f.item.nodeId)).selfLevel, 5);
  assert.equal((await learning.getLearningState(other.id, f.item.nodeId)).selfLevel, 0);
});
test("job identities and consent reconcile exactly and never accept substituted results", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock });
  const capture = await repo.createCaptureBatch(captureFixture());
  await assert.rejects(() => repo.updateCaptureIdentityDecision(capture.items[0].id, { action: "create", operationId: "resolve" }), { code: "DICT_STATE_INVALID_TRANSITION" });
  await repo.analyzeCaptureIdentity(capture.items[0].id);
  const item = await repo.updateCaptureIdentityDecision(capture.items[0].id, { action: "create", operationId: "resolve" });
  const job = await repo.createDefinitionJob({ captureItemIds: [item.id], operationId: "job", includeSourceContext: true });
  assert.equal(job.items[0].sourceContextIncluded, false); assert.equal(job.items[0].sourceContext, null);
  const result = resultFixture(job); result.items[0].canonicalLabel = "substituted";
  const imported = await repo.importDefinitionResult(job.jobId, result);
  assert.equal(imported.proposalIds.length, 0); assert.equal(imported.classifications[0].classification, "rejected");
  assert.equal(await db.count("definitionVersions"), 0);
});

test("foundation browser route inventory derives from the current registry without a fixed navigation count", () => {
  const source = readFileSync(new URL("../scripts/dictionary-foundation-smoke.mjs", import.meta.url), "utf8");
  const required = ["dashboard", "library", "import", "graph", "scaffolds", "composer", "review", "packs", "inbox", "dictionary", "practice", "progress", "intent"];
  for (const route of required) assert.ok(Object.hasOwn(ROUTES, route), "Missing required registry route: " + route);
  assert.match(source, /Object\.keys\(ROUTES\)/);
  assert.match(source, /new Set\(visible\)\.size === visible\.length/);
  assert.match(source, /registered\.every\(route => visible\.includes\(route\)\)/);
  assert.doesNotMatch(source, /querySelectorAll\(["']\[data-route\]["']\)\.length === 12/);
});
