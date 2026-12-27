import { DictionaryMemoryDatabase } from "./dictionaryMemory.js";
import { DictionaryRepository } from "../../app/src/data/dictionaryRepository.js";
import { PracticeRepository } from "../../app/src/data/practiceRepository.js";
import { prepareProposal } from "./dictionaryFixtures.js";
export async function progressFixture({ answers = 5, rapid = false } = {}) {
  const db = new DictionaryMemoryDatabase();
  let time = Date.parse("2026-09-30T10:00:00.000Z");
  const clock = () => new Date(time).toISOString();
  const dictionary = new DictionaryRepository(db, { clock }), practice = new PracticeRepository(db, { clock });
  const prepared = await prepareProposal(dictionary, "progress-capture");
  await dictionary.applyDefinitionProposalDecision(prepared.proposalId, { action: "accept", operationId: "progress-accept", makePreferred: true });
  const nodeId = prepared.item.nodeId;
  for (let i = 0; i < 5; i++) {
    const mode = i % 2 ? "definition-recognition" : "applied-scenario";
    const job = await practice.createQuestionJob({ id: "progress-question-job:" + i, nodeIds: [nodeId], modes: [mode] });
    const item = job.items[0];
    const question = { schemaVersion: "context-lexicon.practice-question/1.0", id: "progress-question:" + i, version: 1,
      nodeId, sourceDefinitionVersionId: item.sourceDefinitionVersionId, mode, prompt: "PRIVATE_QUESTION choose a case",
      options: [{ id: "yes", kind: "choice", label: "PRIVATE_CORRECT" }, { id: "no", kind: "choice", label: "PRIVATE_INCORRECT" }],
      correctOptionIds: ["yes"], difficulty: 0.5, qualityConfidence: 1, provenance: { kind: "manual-llm" }, status: "proposed", interaction: "single" };
    const imported = await practice.importQuestionResult(job.id, { schemaVersion: "context-lexicon.question-result/1.0", jobId: job.id,
      provider: "fixture", model: "fixture", generatedAt: clock(), missingItemIds: [],
      items: [{ itemId: item.itemId, nodeId, sourceDefinitionVersionId: item.sourceDefinitionVersionId, question }] });
    await practice.reviewProposal(imported.proposalIds[0], "accept");
  }
  let session = await practice.createSession({ id: "progress-session", seed: "progress-seed", size: 5 });
  for (let i = 0; i < answers; i++) {
    time += rapid ? 100 : 2000;
    session = (await practice.commitAnswer({ sessionId: session.id, expectedIndex: i, expectedRevision: session.revision,
      id: "progress-answer:" + i, action: "answer", selectedOptionIds: ["yes"], confidence: null })).session;
  }
  time += 10000;
  return { db, dictionary, practice, nodeId, clock, advanceClock: milliseconds => { time += milliseconds; }, prepared };
}
export async function completeRebuild(repository, id = "progress-generation", limit = 250) {
  let job = await repository.startRebuild({ id });
  let steps = 0;
  while (job.status === "building") {
    if (++steps > 10000) throw new Error("Rebuild failed to advance");
    job = await repository.advanceRebuild(id, { limit });
  }
  if (job.status !== "ready") throw new Error("Unexpected rebuild status: " + job.status);
  return repository.promoteRebuild(id);
}
