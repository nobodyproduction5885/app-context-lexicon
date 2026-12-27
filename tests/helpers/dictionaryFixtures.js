export const timestamp = "2026-09-07T12:00:00.000Z";
export const clock = () => timestamp;
export function captureFixture(captureId = "external-capture:fixture", terms = ["idempotency"]) {
  return {
    schemaVersion: "context-lexicon.capture/1.0", captureId, inputMode: "terms",
    source: { kind: "manual-paste", title: null, reference: null, capturedAt: timestamp },
    defaults: { language: "en", entryKindHint: "concept", personalTags: [], selfLevel: 4, sourceContextExportAllowed: false },
    items: terms.map((term, index) => ({ itemId: "external-item:" + index, term }))
  };
}
export function resultFixture(job) {
  return {
    schemaVersion: "context-lexicon.definition-result/1.0", jobId: job.jobId, provider: { kind: "manual-llm", name: "unspecified", model: "unspecified" },
    generatedAt: timestamp, missingItemIds: [], items: job.items.map((item) => ({
      itemId: item.itemId, nodeId: item.nodeId, glossaryEntryId: item.glossaryEntryId, canonicalLabel: item.canonicalLabel, language: item.language,
      proposal: { shortDefinition: "Repeating the operation preserves the same resulting state.", standardDefinition: "Retries preserve the desired result.",
        technicalDefinition: "", whyItMatters: "Retries can be safe.", examples: [], nonExamples: [], commonMisconceptions: [], commonConfusions: [],
        prerequisiteSuggestions: [], relatedSuggestions: [], personalTagSuggestions: [], canonicalTagSuggestions: [], confidence: 0.8, ambiguityNotes: [] }
    }))
  };
}
export async function prepareProposal(repository, captureId = "external-capture:fixture") {
  const capture = await repository.createCaptureBatch(captureFixture(captureId));
  await repository.analyzeCaptureIdentity(capture.items[0].id);
  const item = await repository.updateCaptureIdentityDecision(capture.items[0].id, { action: "create", operationId: captureId + ":resolve" });
  const job = await repository.createDefinitionJob({ captureItemIds: [item.id], operationId: captureId + ":job" });
  const result = resultFixture(job), imported = await repository.importDefinitionResult(job.jobId, result);
  return { capture, item, job, result, proposalId: imported.proposalIds[0] };
}
