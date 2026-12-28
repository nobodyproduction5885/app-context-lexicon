import test from "node:test";
import assert from "node:assert/strict";
import { DictionaryRepository } from "../app/src/data/dictionaryRepository.js";
import { selectDefinitionReviewContent } from "../app/src/domain/definitionReview.js";
import { captureContract } from "../app/src/features/inbox.js";
import { extractPassageCandidates } from "../app/src/domain/captureInput.js";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";
import { captureFixture, resultFixture, clock } from "./helpers/dictionaryFixtures.js";

async function richProposal(repo, { consent = false, count = 1 } = {}) {
  const fixture = captureFixture("capture:review", Array.from({ length: count }, (_, i) => "Review concept " + i));
  fixture.defaults.sourceContextExportAllowed = consent;
  for (const item of fixture.items) item.sourceContext = "A deliberately supplied source sentence.";
  const batch = await repo.createCaptureBatch(fixture), captures = [];
  for (const capture of batch.items) {
    await repo.analyzeCaptureIdentity(capture.id);
    captures.push(await repo.updateCaptureIdentityDecision(capture.id, { action: "create", operationId: "identity:" + capture.id }));
  }
  const job = await repo.createDefinitionJob({ captureItemIds: captures.map((item) => item.id), operationId: "job:review", includeSourceContext: true });
  const result = resultFixture(job);
  for (const item of result.items) Object.assign(item.proposal, { technicalDefinition: "Technical details.", examples: ["An example."], personalTagSuggestions: ["chosen", "omitted"], canonicalTagSuggestions: ["graph-tag", "unchecked"], relatedSuggestions: [{ label: "Unresolved concept", existingNodeId: null, confidence: 0.5 }], prerequisiteSuggestions: [{ label: job.items[0].canonicalLabel, existingNodeId: job.items[0].nodeId, confidence: 0.8 }] });
  const imported = await repo.importDefinitionResult(job.jobId, result);
  return { captures, job, result, proposalId: imported.proposalIds[0], proposalIds: imported.proposalIds };
}

test("Inbox capture retains independent consent and explicit item familiarity deferral", () => {
  const app = { state: { inboxBatchLevel: "4", inboxSourceContext: "Personal sentence", inboxRaw: "Alpha; Beta" } };
  const preview = [{ term: "Alpha", selected: true, selfLevel: "0" }, { term: "Beta", selected: true, selfLevel: "" }];
  const excluded = captureContract(app, preview, { kind: "manual-paste" });
  assert.equal(excluded.defaults.sourceContextExportAllowed, false);
  assert.deepEqual(excluded.items.map((item) => item.selfLevel), [0, null]);
  assert.ok(excluded.items.every((item) => item.sourceContextExportAllowed === false));
  app.state.inboxSourceConsent = true;
  assert.ok(captureContract(app, preview, { kind: "manual-paste" }).items.every((item) => item.sourceContextExportAllowed === true));
  assert.ok(extractPassageCandidates('A "stable identity" and “quoted concept” need review.').some((item) => item.term === "stable identity"));
});

test("source context job inclusion requires both capture consent and job choice", async () => {
  for (const consent of [false, true]) {
    const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock });
    const fixture = await richProposal(repo, { consent });
    assert.equal(fixture.job.items[0].sourceContextIncluded, consent);
    assert.equal(fixture.job.items[0].sourceContext !== null, consent);
    await repo.applyDefinitionProposalDecision(fixture.proposalId, { action: "defer", operationId: "defer" });
    const excluded = await repo.createDefinitionJob({ captureItemIds: [fixture.captures[0].id], includeSourceContext: false, operationId: "excluded" });
    assert.equal(excluded.items[0].sourceContextIncluded, false); assert.equal(excluded.items[0].sourceContext, null);
    assert.equal((await db.get("captureItems", fixture.captures[0].id)).sourceContextExportAllowed, consent);
  }
});

test("review selection creates an immutable corrected version, selected tags and atomic review suggestions", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock }), fixture = await richProposal(repo);
  const proposal = await db.get("definitionProposals", fixture.proposalId), node = await db.get("nodes", proposal.nodeId), before = db.digest();
  const choice = { action: "accept", makePreferred: true, operationId: "accept:selection", excludedSections: ["technicalDefinition", "examples"], shortDefinitionCorrection: "A deliberate human correction.", personalTags: ["chosen"], canonicalTags: ["graph-tag"], routeRelationships: true };
  repo.inject = (stage) => { if (stage === "definition-suggestions-written") throw new Error("suggestion transaction failure"); };
  await assert.rejects(() => repo.applyDefinitionProposalDecision(proposal.id, choice), /suggestion transaction failure/); assert.equal(db.digest(), before);
  repo.inject = () => {};
  const accepted = await repo.applyDefinitionProposalDecision(proposal.id, choice);
  assert.equal(accepted.version.shortDefinition, choice.shortDefinitionCorrection); assert.equal(accepted.version.technicalDefinition, ""); assert.deepEqual(accepted.version.examples, []);
  assert.deepEqual((await db.get("definitionProposals", proposal.id)).payload, proposal.payload);
  assert.deepEqual((await repo.getGlossaryEntryByNode(node.id, "en")).personalTags, ["chosen"]);
  assert.deepEqual(await db.get("nodes", node.id), node); assert.equal(await db.count("edges"), 0); assert.equal(await db.count("reviewItems"), 3);
  const after = db.digest(); await repo.applyDefinitionProposalDecision(proposal.id, choice); assert.equal(db.digest(), after);
  await assert.rejects(() => repo.applyDefinitionProposalDecision(proposal.id, { ...choice, personalTags: ["omitted"] }), { code: "DICT_CONFLICT_IDEMPOTENCY" });
});

test("review rejects required-section exclusion, non-suggested tags and empty/oversize correction", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock }), fixture = await richProposal(repo), payload = fixture.result.items[0].proposal;
  for (const options of [{ excludedSections: ["shortDefinition"] }, { personalTags: ["invented"] }, { canonicalTags: ["graph-tag", "graph-tag"] }, { shortDefinitionCorrection: " " }, { shortDefinitionCorrection: "x".repeat(1001) }, { excludedSections: ["examples", "examples"] }, { routeRelationships: "yes" }]) assert.throws(() => selectDefinitionReviewContent(payload, options));
  const before = db.digest();
  await assert.rejects(() => repo.applyDefinitionProposalDecision(fixture.proposalId, { action: "accept", operationId: "invalid", personalTags: ["invented"] })); assert.equal(db.digest(), before);
});

test("accept another version preserves preferred pointer and explicit repair preserves original job identities", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock }), fixture = await richProposal(repo);
  const accepted = await repo.applyDefinitionProposalDecision(fixture.proposalId, { action: "accept", makePreferred: true, operationId: "first" });
  const job = await repo.createDefinitionJob({ captureItemIds: [fixture.captures[0].id], operationId: "revisit" });
  const staged = await repo.importDefinitionResult(job.jobId, resultFixture(job));
  const another = await repo.applyDefinitionProposalDecision(staged.proposalIds[0], { action: "accept", operationId: "another" });
  assert.equal(another.version.versionNumber, 2); assert.equal((await repo.getGlossaryEntryByNode(fixture.captures[0].nodeId, "en")).preferredDefinitionVersionId, accepted.version.id);
  const next = await repo.createDefinitionJob({ captureItemIds: [fixture.captures[0].id], operationId: "next" });
  const pending = await repo.importDefinitionResult(next.jobId, resultFixture(next));
  await repo.applyDefinitionProposalDecision(pending.proposalIds[0], { action: "repair", operationId: "repair" });
  const repair = await repo.createDefinitionJob({ captureItemIds: [fixture.captures[0].id], operationId: "repair-job", repairOfJobId: next.jobId });
  assert.equal(repair.repairOfJobId, next.jobId); assert.deepEqual(repair.repairItemIds, [next.items[0].itemId]); assert.notEqual(repair.items[0].itemId, next.items[0].itemId); assert.equal(repair.items[0].nodeId, next.items[0].nodeId);
});

test("reject entire staged result is atomic, idempotent and refuses already accepted results", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock }), fixture = await richProposal(repo, { count: 3 }), before = db.digest();
  repo.inject = (stage) => { if (stage === "result-rejected") throw new Error("reject failure"); };
  await assert.rejects(() => repo.rejectDefinitionResult(fixture.job.jobId, "reject:result"), /reject failure/); assert.equal(db.digest(), before);
  repo.inject = () => {}; db.getAllReads = []; db.queryReads = []; await repo.rejectDefinitionResult(fixture.job.jobId, "reject:result");
  assert.equal((await db.get("captureBatches", fixture.captures[0].batchId)).status, "complete");
  assert.deepEqual(db.getAllReads, []); assert.ok(db.queryReads.filter((query) => query.store === "captureItems").every((query) => query.reads <= 251));
  for (const id of fixture.proposalIds) assert.equal((await db.get("definitionProposals", id)).reviewStatus, "rejected");
  const after = db.digest(); await repo.rejectDefinitionResult(fixture.job.jobId, "reject:result"); assert.equal(db.digest(), after); assert.equal(await db.count("definitionVersions"), 0);
  const db2 = new DictionaryMemoryDatabase(), repo2 = new DictionaryRepository(db2, { clock }), other = await richProposal(repo2);
  await repo2.applyDefinitionProposalDecision(other.proposalId, { action: "accept", operationId: "accepted" }); const protectedSnapshot = db2.digest();
  await assert.rejects(() => repo2.rejectDefinitionResult(other.job.jobId, "reject:accepted")); assert.equal(db2.digest(), protectedSnapshot);
});
test("legacy #26 proposal receipts replay unchanged after adding review options", async () => {
  const { operationEnvelope } = await import("../app/src/data/dictionaryOperations.js");
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock }), fixture = await richProposal(repo);
  const accepted = await repo.applyDefinitionProposalDecision(fixture.proposalId, { action: "accept", makePreferred: true, operationId: "original" });
  const oldReceipt = await operationEnvelope("proposal-decision", "legacy-receipt", { id: fixture.proposalId, action: "accept", makePreferred: true, supersedesId: null }, clock());
  await db.runTransaction(["settings"], (tx) => tx.add("settings", { ...oldReceipt, resultIds: [accepted.version.id] }));
  const before = db.digest();
  const replay = await repo.applyDefinitionProposalDecision(fixture.proposalId, { action: "accept", makePreferred: true, operationId: "legacy-receipt" });
  assert.equal(replay.version.id, accepted.version.id); assert.equal(replay.replayed, true); assert.equal(db.digest(), before);
  for (const choices of [{ excludedSections: null }, { personalTags: null }, { canonicalTags: "tag" }, { routeRelationships: null }, { shortDefinitionCorrection: [] }]) await assert.rejects(() => repo.applyDefinitionProposalDecision(fixture.proposalId, { action: "defer", operationId: "bad-shape", ...choices }), { code: "DICT_VALIDATION_REVIEW_SELECTION" });
});

test("Inbox discards a delayed repository response after navigation", async () => {
  const { renderInbox } = await import("../app/src/features/inbox.js");
  let resolvePage, active = true;
  const page = new Promise((resolve) => { resolvePage = resolve; });
  const container = { isConnected: true, set innerHTML(value) { throw new Error("stale renderer painted"); } };
  const app = { state: {}, isRenderCurrent: () => active, repository: { dictionary: { getInboxSummary: async () => ({}), getDefinitionJobPage: async () => ({ records: [], nextCursor: null }), getCapturePage: () => page, getDefinitionProposalPage: async () => ({ records: [], nextCursor: null }) } } };
  const rendering = renderInbox(container, app); active = false; resolvePage({ records: [], nextCursor: null });
  await rendering;
});

test("capture CSV preserves quoted commas and structured result versions never become vocabulary", async () => {
  const { classifyCapturePayload } = await import("../app/src/domain/captureInput.js");
  assert.deepEqual(classifyCapturePayload('term,note\n"a phrase, with comma",note\n"quoted ""word""",note', { filename: "terms.csv" }).terms, ["a phrase, with comma", 'quoted "word"']);
  assert.throws(() => classifyCapturePayload('term\n"unclosed', { filename: "terms.csv" }));
  assert.equal(classifyCapturePayload('{"schemaVersion":"context-lexicon.definition-result/9.0","items":[]}').kind, "definition-result");
  assert.throws(() => classifyCapturePayload('{"schemaVersion":"context-lexicon.definition-result/1.0","items":[]}', { filename: "result.jsonl" }), /one JSON document/);
});
test("imported capture consent cannot grant local source export permission", async () => {
  const { captureContractWithConsent } = await import("../app/src/features/inbox.js");
  const input = captureFixture("external:consent", ["Allowed", "Denied"]);
  input.defaults.sourceContextExportAllowed = true;
  input.items[0].sourceContext = "Private source";
  input.items[1].sourceContextExportAllowed = false;
  const excluded = captureContractWithConsent(input);
  assert.equal(excluded.defaults.sourceContextExportAllowed, false);
  assert.ok(excluded.items.every((item) => item.sourceContextExportAllowed === false));
  const allowed = captureContractWithConsent(input, true);
  assert.deepEqual(allowed.items.map((item) => item.sourceContextExportAllowed), [true, false]);
  assert.equal(input.defaults.sourceContextExportAllowed, true);
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock });
  const batch = await repo.createCaptureBatch(excluded);
  assert.ok(batch.items.every((item) => item.sourceContextExportAllowed === false));
});
test("saved jobs page by stable IDs without dropping tied timestamps and reopen unchanged", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock }), fixture = await richProposal(repo);
  const original = await db.get("definitionJobs", fixture.job.jobId);
  await db.runTransaction(["definitionJobs"], async (tx) => {
    for (let index = 0; index < 7; index++) { const id = "saved-job:" + index; await tx.add("definitionJobs", { ...original, id, operationId: "saved-operation:" + index, job: { ...original.job, jobId: id } }); }
  });
  let cursor = null; const ids = [];
  do { const page = await repo.getDefinitionJobPage({ limit: 3, cursor }); assert.ok(page.records.length <= 3); assert.ok(page.records.every((record) => !Object.hasOwn(record, "job"))); ids.push(...page.records.map((record) => record.id)); cursor = page.nextCursor; } while (cursor);
  assert.equal(ids.length, 8); assert.equal(new Set(ids).size, 8);
  assert.deepEqual(await repo.getDefinitionJob(fixture.job.jobId), fixture.job);
});
test("capture-contract staging consumes only a successful capture's consent", async () => {
  const { stageCaptureContract } = await import("../app/src/features/inbox.js");
  const input = captureFixture("external:one-shot-consent"); input.defaults.sourceContextExportAllowed = true;
  const db = new DictionaryMemoryDatabase(), dictionary = new DictionaryRepository(db, { clock });
  const app = { repository: { dictionary }, state: { inboxSourceConsent: true, inboxSourceContext: "Chosen source context", inboxRaw: "Import data", inboxCapturePreview: [{ term: "earlier preview" }], inboxCaptureSource: { kind: "file" } } };
  const first = await stageCaptureContract(app, input); assert.equal(first.items[0].sourceContextExportAllowed, true);
  assert.equal(app.state.inboxSourceConsent, false); assert.equal(app.state.inboxSourceContext, ""); assert.equal(app.state.inboxRaw, ""); assert.deepEqual(app.state.inboxCapturePreview, []);
  const second = await stageCaptureContract(app, { ...input, captureId: "external:next-consent" }); assert.equal(second.items[0].sourceContextExportAllowed, false);
  app.state.inboxSourceConsent = true; app.state.inboxSourceContext = "Retain until success";
  await assert.rejects(() => stageCaptureContract(app, { ...input, schemaVersion: "invalid" }));
  assert.equal(app.state.inboxSourceConsent, true); assert.equal(app.state.inboxSourceContext, "Retain until success");
});

test("rejecting a result leaves a capture batch open while another sibling is nonterminal", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock });
  const batch = await repo.createCaptureBatch(captureFixture("capture:partial-batch", ["First concept", "Still captured"]));
  await repo.analyzeCaptureIdentity(batch.items[0].id);
  const resolved = await repo.updateCaptureIdentityDecision(batch.items[0].id, { action: "create", operationId: "partial:identity" });
  const job = await repo.createDefinitionJob({ captureItemIds: [resolved.id], operationId: "partial:job" });
  await repo.importDefinitionResult(job.jobId, resultFixture(job));
  await repo.rejectDefinitionResult(job.jobId, "partial:reject");
  assert.equal((await db.get("captureBatches", batch.batch.id)).status, "open");
  assert.equal((await db.get("captureItems", batch.items[1].id)).processingStatus, "captured");
});
test("a different acceptance operation cannot silently discard changed review choices", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock }), fixture = await richProposal(repo);
  const first = await repo.applyDefinitionProposalDecision(fixture.proposalId, { action: "accept", operationId: "accept:original", makePreferred: true });
  const before = db.digest(), nodeBefore = await db.get("nodes", fixture.captures[0].nodeId);
  for (const choices of [{ shortDefinitionCorrection: "An explicit correction from another tab." }, { excludedSections: ["examples"], personalTags: ["chosen"], canonicalTags: ["graph-tag"], routeRelationships: true }, { makePreferred: true }]) {
    await assert.rejects(() => repo.applyDefinitionProposalDecision(fixture.proposalId, { action: "accept", operationId: "accept:another", ...choices }), { code: "DICT_STATE_STALE_PROPOSAL" });
    assert.equal(db.digest(), before);
  }
  assert.deepEqual(await db.get("definitionVersions", first.version.id), first.version);
  assert.deepEqual(await db.get("nodes", fixture.captures[0].nodeId), nodeBefore);
  assert.equal(await db.count("edges"), 0);
  const replay = await repo.applyDefinitionProposalDecision(fixture.proposalId, { action: "accept", operationId: "accept:original", makePreferred: true });
  assert.equal(replay.replayed, true); assert.equal(replay.version.id, first.version.id); assert.equal(db.digest(), before);
});
