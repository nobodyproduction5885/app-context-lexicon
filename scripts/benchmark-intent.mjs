import { performance } from "node:perf_hooks";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import {
  INTENT_REQUEST_VERSION, suggestIntentTerms, surveyIntentGraph
} from "../app/src/domain/intentSuggestions.js";
import { previewIntentCharacteristics } from "../app/src/domain/intentCharacteristics.js";

const NODE_COUNT = 25_000;
const EDGE_COUNT = 100_000;
const LIMIT_MS = 3_000;
const relations = ["RELATED_TO", "SYNONYM_OF", "ANTONYM_OF", "SPECIALIZES", "BROADER_THAN"];
const nodes = Array.from({ length: NODE_COUNT }, (_, i) => ({
  id: "node:" + i,
  canonicalLabel: i === 0 ? "simple" : "synthetic concept " + i,
  kind: "concept",
  status: "accepted",
  description: "Synthetic bounded graph benchmark concept.",
  features: { rarity: i % 2 ? 1 : 0, syllableCount: i % 11 }
}));
const edges = Array.from({ length: EDGE_COUNT }, (_, i) => {
  const sourceIndex = i % 257 === 0 ? 0 : (i % NODE_COUNT);
  const targetIndex = ((i * 7 + 13) % (NODE_COUNT - 1)) + 1;
  return {
    id: "edge:" + i,
    sourceNodeId: "node:" + sourceIndex,
    targetNodeId: "node:" + targetIndex,
    relationType: relations[i % relations.length],
    status: "accepted",
    confidence: 0.8,
    sourceIds: ["source:synthetic"]
  };
});
const request = {
  schemaVersion: INTENT_REQUEST_VERSION, query: "simple",
  maximumResults: 24, minimumConfidence: 0.5
};
const elapsed = [], outputs = [];
for (let repeat = 0; repeat < 3; repeat++) {
  const start = performance.now();
  const result = suggestIntentTerms({ nodes, edges, request });
  const milliseconds = performance.now() - start;
  if (milliseconds > LIMIT_MS)
    throw new Error("Intent suggestion elapsed time exceeded " + LIMIT_MS + " ms: " + milliseconds);
  if (result.status !== "ready" || result.suggestions.length !== 24 ||
      result.availableCount <= 24 || !result.truncated)
    throw new Error("Intent suggestion benchmark did not exercise bounded truncation.");
  if (result.suggestions.some(row => !row.edgeId || !row.nodeId || row.sourceNodeId !== "node:0"))
    throw new Error("Intent suggestion benchmark returned an ungrounded target or edge.");
  elapsed.push(Math.round(milliseconds * 10) / 10);
  outputs.push(JSON.stringify(result));
}
if (outputs.some(output => output !== outputs[0]))
  throw new Error("Intent suggestion benchmark lost deterministic parity.");
// The new read-only exploration panel scans the entire accepted graph once.
// Qualify that bounded O(nodes + edges + sort(anchors)) path separately.
// Synthetic edge generation may include self edges, which are deliberately
// ignored by the canonical graph survey rather than treated as evidence.
const expectedEligibleEdges = edges.filter(edge => edge.sourceNodeId !== edge.targetNodeId).length;
const coverageElapsed = [], coverageOutput = [];
for (let repeat = 0; repeat < 3; repeat++) {
  const started = performance.now();
  const coverage = surveyIntentGraph({ nodes, edges, minimumConfidence: 0.5, maximumAnchors: 8 });
  const ms = performance.now() - started;
  if (ms > LIMIT_MS)
    throw new Error("Intent coverage survey exceeded " + LIMIT_MS + " ms: " + ms);
  if (coverage.schemaVersion !== "context-lexicon.intent-coverage/1.0" ||
      coverage.acceptedNodes !== NODE_COUNT || coverage.acceptedDirectEdges !== expectedEligibleEdges ||
      coverage.anchorsWithEvidence <= 24 || coverage.anchors.length !== 8 || !coverage.truncated)
    throw new Error("Intent coverage benchmark did not enumerate the bounded accepted graph.");
  coverageElapsed.push(Math.round(ms * 10) / 10);
  coverageOutput.push(JSON.stringify(coverage));
}
if (coverageOutput.some(output => output !== coverageOutput[0]))
  throw new Error("Intent coverage inventory lost deterministic parity.");

// An explicitly requested list is bounded to four accepted-only lookups,
// including an honest no-match. This is not an automatic typing hook.
const characteristicElapsed = [], characteristicOutput = [];
for (let repeat = 0; repeat < 3; repeat++) {
  const started = performance.now();
  const preview = previewIntentCharacteristics({
    nodes, edges,
    text: "simple, synthetic concept 1, synthetic concept 2, missing characteristic",
    maximumResults: 24, minimumConfidence: 0.5
  });
  const ms = performance.now() - started;
  if (ms > LIMIT_MS)
    throw new Error("Multi-characteristic evidence preview exceeded " + LIMIT_MS + " ms: " + ms);
  if (preview.items.length !== 4 || preview.items[0].status !== "ready" ||
      preview.items[3].status !== "no-match" || preview.items[3].availableCount !== 0)
    throw new Error("Multi-characteristic preview did not retain distinct evidence statuses.");
  characteristicElapsed.push(Math.round(ms * 10) / 10);
  characteristicOutput.push(JSON.stringify(preview));
}
if (characteristicOutput.some(output => output !== characteristicOutput[0]))
  throw new Error("Multi-characteristic preview lost deterministic parity.");
if (nodes[0].id !== "node:0" || edges[0].id !== "edge:0")
  throw new Error("Intent benchmark unexpectedly mutated canonical inputs.");

const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const report = {
  schemaVersion: "context-lexicon.intent-benchmark/1.0",
  head, nodeCount: NODE_COUNT, edgeCount: EDGE_COUNT,
  runsMs: elapsed, coverageRunsMs: coverageElapsed,
  characteristicRunsMs: characteristicElapsed, maximumAllowedMs: LIMIT_MS,
  eligibleStartingConcepts: JSON.parse(coverageOutput[0]).anchorsWithEvidence,
  availableDirectSuggestions: JSON.parse(outputs[0]).availableCount,
  returnedSuggestions: 24,
  deterministic: true, sourceMutation: false
};
const evidenceRoot = process.env.DICTIONARY_REPORT_DIR || join(tmpdir(), "context-lexicon-dictionary-evidence");
await mkdir(evidenceRoot, { recursive: true });
const path = join(evidenceRoot, "intent-benchmark.json");
await writeFile(path, JSON.stringify(report, null, 2) + "\n", "utf8");
console.log("intent-benchmark: PASS. 25k nodes / 100k edges; suggestions " +
  elapsed.join(", ") + " ms; coverage " + coverageElapsed.join(", ") +
  " ms; characteristics " + characteristicElapsed.join(", ") + " ms. Report: " + path);
