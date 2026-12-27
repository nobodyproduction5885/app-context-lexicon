import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  analyzeImportDraft,
  analyzeImportDraftAsync,
  buildDuplicateCandidateIndex,
  DUPLICATE_ANALYSIS_LIMITS,
  parseImport,
  summarizeImportPlan,
  suggestProbableDuplicates
} from "../app/src/domain/importers.js";
import { deriveLexicalFeatures, normalizeLabel } from "../app/src/domain/normalize.js";

function node(id, label, kind = "lexeme") {
  return {
    id,
    canonicalLabel: label,
    normalizedLabel: normalizeLabel(label),
    kind,
    description: "",
    language: "en",
    tags: [],
    features: deriveLexicalFeatures(label),
    confidence: 0.8,
    status: "accepted"
  };
}

function noiseNodes(count, prefix = "synthetic") {
  return Array.from({ length: count }, (_, index) => node(
    `node:${prefix}:${index}`,
    `${prefix} terminology ${String(index).padStart(6, "0")} topology`
  ));
}

function conflictProjection(analysis) {
  return analysis.conflicts.map((conflict) => ({
    type: conflict.type,
    candidateTempId: conflict.candidateTempId,
    existingNodeIds: conflict.existingNodeIds,
    message: conflict.message,
    recommendedAction: conflict.recommendedAction,
    analysis: conflict.analysis ?? null
  }));
}

test("public import analysis retains representative typo recall without an all-pairs scan", () => {
  const existing = [
    ...noiseNodes(2_000),
    node("term:electrophysiology", "electrophysiology"),
    node("term:neuroendocrinology", "neuroendocrinology")
  ];
  const analysis = analyzeImportDraft(parseImport("electrophysiolgy", "plain"), existing);
  const conflict = analysis.conflicts.find((entry) => entry.type === "POSSIBLE_DUPLICATE_SENSE");
  assert.ok(conflict);
  assert.ok(conflict.existingNodeIds.includes("term:electrophysiology"));
  assert.ok(analysis.duplicateAnalysis.expensiveComparisons <= DUPLICATE_ANALYSIS_LIMITS.maxComparisonsPerCandidate);
});

test("bounded suggestions are deterministic under shuffled storage order", () => {
  const existing = [
    ...noiseNodes(750, "architecture"),
    node("term:observability", "observability"),
    node("term:observerability", "observerability"),
    node("term:observational", "observational")
  ];
  const draft = parseImport("observabilty", "plain");
  const left = analyzeImportDraft(draft, existing);
  const right = analyzeImportDraft(draft, [...existing].reverse());
  assert.deepEqual(conflictProjection(left), conflictProjection(right));
  assert.deepEqual(left.duplicateAnalysis, right.duplicateAnalysis);
});

test("exact-label state machine preserves every sense and requires explicit disposition", () => {
  const existing = [
    { ...node("node:bank-river", "Bank", "concept"), description: "River edge" },
    { ...node("node:bank-finance", "Bank", "concept"), description: "Financial institution" },
    { ...node("node:bank-lexeme", "Bank", "lexeme"), description: "Lexical form" }
  ];
  const analyze = (values) => analyzeImportDraft(parseImport(JSON.stringify({ nodes: [{ id: "candidate-bank", label: "Bank", kind: "concept" }] }), "json"), values);
  const left = analyze(existing);
  const right = analyze([...existing].reverse());
  const conflict = left.conflicts[0];
  assert.equal(conflict.type, "AMBIGUOUS_LABEL");
  assert.deepEqual(conflict.existingNodeIds, ["node:bank-finance", "node:bank-lexeme", "node:bank-river"]);
  assert.deepEqual(conflictProjection(left), conflictProjection(right));
  assert.deepEqual(left.decisions.get("candidate-bank"), { action: "create" });
  for (const existingNodeId of conflict.existingNodeIds) {
    const plan = summarizeImportPlan(left, { "candidate-bank": { action: "reuse", existingNodeId } }, existing);
    assert.equal(plan.counts.reusedNodes, 1);
    assert.equal(plan.counts.reviewItems, 0);
  }
  assert.equal(summarizeImportPlan(left, { "candidate-bank": { action: "create" } }, existing).counts.reviewItems, 0);
  assert.equal(summarizeImportPlan(left, { "candidate-bank": { action: "skip" } }, existing).counts.skippedNodes, 1);
  assert.equal(summarizeImportPlan(left, {}, existing).counts.reviewItems, 1);
});

test("one compatible exact node retains default reuse", () => {
  const existing = [node("node:only", "Singular", "concept")];
  const analysis = analyzeImportDraft(parseImport(JSON.stringify({ nodes: [{ id: "candidate", label: "Singular", kind: "concept" }] }), "json"), existing);
  assert.deepEqual(analysis.decisions.get("candidate"), { action: "reuse", existingNodeId: "node:only" });
});

test("expensive comparisons are hard-capped per candidate", () => {
  const existing = Array.from({ length: 5_000 }, (_, index) => node(
    `node:${index}`,
    `electrophysiology ${String(index).padStart(5, "0")}`
  ));
  const candidate = parseImport("electrophysiology 99999", "plain").candidateNodes[0];
  const index = buildDuplicateCandidateIndex(existing);
  const result = suggestProbableDuplicates(candidate, index, { maximumComparisons: 25 });
  assert.equal(result.comparisons, 25);
  assert.equal(result.capped, true);
  assert.ok(result.blockedCandidateCount > result.comparisons);
});

test("capped analysis discloses that probable suggestions are not exhaustive", () => {
  const compactLabel = (prefix, length, index) => {
    const suffix = String(index).padStart(5, "0");
    return `${prefix}${"x".repeat(length - prefix.length - suffix.length)}${suffix}`;
  };
  const existing = [
    ...Array.from({ length: 64 }, (_, index) => node(`prefix:${index}`, compactLabel("inte", 12, index))),
    ...Array.from({ length: 48 }, (_, index) => node(`same-band:${index}`, compactLabel("aaaa", 33, index))),
    ...Array.from({ length: 24 }, (_, index) => node(`lower-band:${index}`, compactLabel("bbbb", 31, index))),
    ...Array.from({ length: 24 }, (_, index) => node(`upper-band:${index}`, compactLabel("cccc", 36, index))),
    ...Array.from({ length: 32 }, (_, index) => node(`token:${index}`, `marker ${compactLabel("zzzz", 70, index)}`))
  ];
  const analysis = analyzeImportDraft(parseImport("interoperability synchronous marker", "plain"), existing);
  assert.equal(analysis.duplicateAnalysis.cappedCandidates, 1);
  assert.equal(analysis.duplicateAnalysis.exhaustive, false);
  assert.ok(analysis.draft.diagnostics.some((item) => item.code === "DUPLICATE_ANALYSIS_CAPPED"));
});

test("async analysis yields through index and candidate chunks with monotonic progress", async () => {
  const existing = noiseNodes(2_500, "distributed systems");
  const draft = parseImport(Array.from({ length: 350 }, (_, index) => `candidate terminology ${index}`).join("\n"), "delimited");
  const progress = [];
  let yields = 0;
  const analysis = await analyzeImportDraftAsync(draft, existing, {
    indexChunkSize: 250,
    candidateChunkSize: 25,
    yieldControl: async () => { yields += 1; },
    onProgress: (event) => progress.push({ ...event })
  });
  const indexing = progress.filter((event) => event.stage === "indexing");
  const comparing = progress.filter((event) => event.stage === "comparing");
  assert.ok(yields >= 20);
  assert.equal(indexing.at(-1).processed, 2_500);
  assert.equal(comparing.at(-1).processed, 350);
  assert.equal(comparing.at(-1).percent, 100);
  assert.ok(indexing.every((event, index) => index === 0 || event.processed >= indexing[index - 1].processed));
  assert.ok(comparing.every((event, index) => index === 0 || event.processed >= comparing[index - 1].processed));
  assert.ok(analysis.duplicateAnalysis.expensiveComparisons <= 350 * DUPLICATE_ANALYSIS_LIMITS.maxComparisonsPerCandidate);
});

test("default async analysis yields task-queue time for responsive controls", async () => {
  const existing = noiseNodes(1_200, "default yield");
  const draft = parseImport(Array.from({ length: 240 }, (_, index) => `default yield candidate ${index}`).join("\n"), "delimited");
  let heartbeat = 0;
  const timer = setInterval(() => { heartbeat += 1; }, 0);
  try {
    await analyzeImportDraftAsync(draft, existing, { indexChunkSize: 100, candidateChunkSize: 20 });
  } finally {
    clearInterval(timer);
  }
  assert.ok(heartbeat > 0);
});

test("async analysis can be cancelled between chunks without returning partial analysis", async () => {
  const existing = noiseNodes(2_000, "cancellation");
  const draft = parseImport(Array.from({ length: 500 }, (_, index) => `cancellable candidate ${index}`).join("\n"), "delimited");
  const controller = new AbortController();
  let progressEvents = 0;
  await assert.rejects(
    analyzeImportDraftAsync(draft, existing, {
      signal: controller.signal,
      indexChunkSize: 250,
      candidateChunkSize: 20,
      yieldControl: async () => {},
      onProgress: (event) => {
        progressEvents += 1;
        if (event.stage === "comparing" && event.processed >= 40) controller.abort();
      }
    }),
    (error) => error?.name === "AbortError" && /cancelled/.test(error.message)
  );
  assert.ok(progressEvents >= 10);
});

test("large imports disclose bounded chunking before completion", async () => {
  const draft = parseImport(Array.from(
    { length: DUPLICATE_ANALYSIS_LIMITS.softCandidateWarning },
    (_, index) => `large candidate ${index}`
  ).join("\n"), "delimited");
  const controller = new AbortController();
  await assert.rejects(
    analyzeImportDraftAsync(draft, [], {
      signal: controller.signal,
      candidateChunkSize: 100,
      yieldControl: async () => {},
      onProgress: (event) => {
        if (event.stage === "comparing" && event.processed >= 100) controller.abort();
      }
    }),
    (error) => error?.name === "AbortError"
  );
  assert.ok(draft.diagnostics.some((item) => item.code === "DUPLICATE_ANALYSIS_LARGE_BATCH"));
});

test("Import Studio uses asynchronous analysis with visible progress and cancellation", async () => {
  const source = await readFile(new URL("../app/src/features/importStudio.js", import.meta.url), "utf8");
  assert.match(source, /analyzeImportDraftAsync/);
  assert.match(source, /new AbortController\(\)/);
  assert.match(source, /data-analysis-progress/);
  assert.match(source, /action: "cancel-analysis"/);
  assert.match(source, /updateAnalysisProgress/);
  assert.match(source, /No canonical data was written/);
  assert.match(source, /selectedOptions/);
  assert.match(source, /data-existing-node-id/);
  assert.doesNotMatch(source, /value\.split\(":"\)/);
});

test("the public importer entry point exposes bounded analysis instead of the parser-core implementation", async () => {
  const entry = await readFile(new URL("../app/src/domain/importers.js", import.meta.url), "utf8");
  assert.match(entry, /export \* from "\.\/importers-core\.js"/);
  assert.match(entry, /analyzeImportDraftAsync/);
  assert.doesNotMatch(entry, /textSimilarity/);
});
