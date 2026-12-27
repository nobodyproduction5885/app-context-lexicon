import test from "node:test";
import assert from "node:assert/strict";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";
import { DictionaryRepository } from "../app/src/data/dictionaryRepository.js";
import { PracticeRepository } from "../app/src/data/practiceRepository.js";
import { PersonalDataService, validatePersonalBackup } from "../app/src/data/personalBackup.js";
import { prepareProposal, clock } from "./helpers/dictionaryFixtures.js";

function questionFor(item, id) {
  return {
    schemaVersion: "context-lexicon.practice-question/1.0",
    id,
    version: item.questionVersion ?? 1,
    nodeId: item.nodeId,
    sourceDefinitionVersionId: item.sourceDefinitionVersionId,
    mode: item.mode,
    prompt: `Choose the justified option for ${id}.`,
    options: [
      { id: "correct", label: `Correct ${id}`, kind: "choice" },
      { id: "wrong", label: `Wrong ${id}`, kind: "choice" }
    ],
    correctOptionIds: ["correct"],
    difficulty: 0.8,
    qualityConfidence: 0.9,
    provenance: { kind: "manual-llm" },
    status: "proposed",
    interaction: "single",
    ...(item.supersedesQuestionId ? { supersedesId: item.supersedesQuestionId } : {})
  };
}

function resultFor(job, items = job.items) {
  return {
    schemaVersion: "context-lexicon.question-result/1.0",
    jobId: job.id,
    provider: "fixture",
    model: "fixture",
    generatedAt: clock(),
    items: items.map((item, index) => ({
      itemId: item.itemId,
      nodeId: item.nodeId,
      sourceDefinitionVersionId: item.sourceDefinitionVersionId,
      question: questionFor(item, `correction:${job.id}:${index}`)
    })),
    missingItemIds: job.items.filter((item) => !items.some((included) => included.itemId === item.itemId)).map((item) => item.itemId)
  };
}

async function fixture(questionCount = 0) {
  const db = new DictionaryMemoryDatabase();
  const dictionary = new DictionaryRepository(db, { clock });
  const practice = new PracticeRepository(db, { clock });
  const setup = await prepareProposal(dictionary);
  await dictionary.applyDefinitionProposalDecision(setup.proposalId, { action: "accept", operationId: "accept:correction", makePreferred: true });
  for (let index = 0; index < questionCount; index++) {
    const mode = index % 3 === 0 ? "applied-scenario" : index % 3 === 1 ? "misconception-challenge" : "definition-recognition";
    const job = await practice.createQuestionJob({ nodeIds: [setup.item.nodeId], modes: [mode], id: `correction:seed-job:${index}` });
    const imported = await practice.importQuestionResult(job.id, resultFor(job));
    await practice.reviewProposal(imported.proposalIds[0], "accept");
  }
  return { db, dictionary, practice, nodeId: setup.item.nodeId };
}

test("question jobs become completed only after every imported proposal is terminal", async () => {
  const { practice, nodeId } = await fixture();
  const job = await practice.createQuestionJob({ nodeIds: [nodeId], modes: ["applied-scenario", "misconception-challenge"], id: "correction:lifecycle" });
  const imported = await practice.importQuestionResult(job.id, resultFor(job));
  assert.equal((await practice.getJob(job.id)).status, "imported");

  await practice.reviewProposal(imported.proposalIds[0], "accept");
  assert.equal((await practice.getJob(job.id)).status, "imported");

  await practice.reviewProposal(imported.proposalIds[1], "reject");
  assert.equal((await practice.getJob(job.id)).status, "completed");
});

test("repairable or missing work remains partial while a completed repair job reaches terminal state", async () => {
  const { practice, nodeId } = await fixture();
  const job = await practice.createQuestionJob({ nodeIds: [nodeId], modes: ["applied-scenario", "misconception-challenge"], id: "correction:partial" });
  const raw = resultFor(job, []);
  raw.items = [{
    itemId: job.items[0].itemId,
    nodeId: job.items[0].nodeId,
    sourceDefinitionVersionId: job.items[0].sourceDefinitionVersionId,
    question: {}
  }];
  raw.missingItemIds = [job.items[1].itemId];
  const report = await practice.importQuestionResult(job.id, raw);
  assert.equal(report.repairable.length, 1);
  assert.equal(report.missing.length, 1);
  assert.equal((await practice.getJob(job.id)).status, "partial");

  const repair = await practice.createRepairJob(job.id, job.items.map((item) => item.itemId));
  const repaired = await practice.importQuestionResult(repair.id, resultFor(repair));
  await practice.reviewProposal(repaired.proposalIds[0], "accept");
  await practice.reviewProposal(repaired.proposalIds[1], "reject");
  assert.equal((await practice.getJob(repair.id)).status, "completed");
  assert.equal((await practice.getJob(job.id)).status, "partial");
});

test("personal backup validation fails closed when Practice records contradict declared privacy options", async () => {
  const { db, practice, nodeId } = await fixture();
  const job = await practice.createQuestionJob({ nodeIds: [nodeId], modes: ["applied-scenario"], id: "correction:backup" });
  const imported = await practice.importQuestionResult(job.id, resultFor(job));
  await practice.reviewProposal(imported.proposalIds[0], "reject");
  assert.equal((await practice.getJob(job.id)).status, "completed");

  const personal = new PersonalDataService(db, { clock });
  const inclusive = await personal.exportPersonalBackup({ includeCompletedJobs: true, includeRejectedProposals: true });

  const completedMismatch = structuredClone(inclusive);
  completedMismatch.options.includeCompletedJobs = false;
  completedMismatch.exclusions.push("completed-jobs-and-dependent-proposals");
  await assert.rejects(() => validatePersonalBackup(completedMismatch), { code: "DICT_BACKUP_PRIVACY" });

  const rejectedMismatch = structuredClone(inclusive);
  rejectedMismatch.options.includeRejectedProposals = false;
  rejectedMismatch.exclusions.push("rejected-proposals");
  await assert.rejects(() => validatePersonalBackup(rejectedMismatch), { code: "DICT_BACKUP_PRIVACY" });

  const filtered = await personal.exportPersonalBackup({ includeCompletedJobs: false, includeRejectedProposals: false });
  assert.equal(filtered.data.questionJobs.some((record) => record.id === job.id), false);
  assert.equal(filtered.data.questionProposals.some((record) => record.jobId === job.id), false);
});

test("due session creation uses persisted due projections instead of the full active-question scan", async () => {
  const { db, practice, nodeId } = await fixture(5);
  let session = await practice.createSession({ id: "correction:prime", seed: "correction:prime", size: 5 });
  const answered = await practice.commitAnswer({
    sessionId: session.id,
    expectedIndex: 0,
    expectedRevision: session.revision,
    id: "correction:answer",
    action: "answer",
    selectedOptionIds: ["correct"],
    confidence: null
  });
  session = answered.session;
  await practice.changeSession(session.id, "abandon", session.revision);

  const future = new PracticeRepository(db, { clock: () => "2040-01-01T00:00:00.000Z" });
  await future.familiarity(nodeId, "learner:default", { persist: true, now: "2040-01-01T00:00:00.000Z" });
  future.candidatePage = () => { throw new Error("full active-question scan used"); };
  db.queryReads = [];

  const due = await future.createSession({ id: "correction:due-a", seed: "correction:due", size: 5, selection: { kind: "due" } });
  assert.equal(due.questionRefs.length, 5);
  assert.equal(db.queryReads.some((read) => read.store === "practiceAnswers"), false);
  await future.changeSession(due.id, "abandon", due.revision);

  const repeated = await future.createSession({ id: "correction:due-b", seed: "correction:due", size: 5, selection: { kind: "due" } });
  assert.deepEqual(repeated.questionRefs, due.questionRefs);
});
