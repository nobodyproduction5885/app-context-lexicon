import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeImportDraft, analyzeImportDraftAsync, parseImport } from "../app/src/domain/importers.js";
import { deriveLexicalFeatures, normalizeLabel } from "../app/src/domain/normalize.js";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const quick = process.argv.includes("--quick") || process.env.DUPLICATE_BENCHMARK_QUICK === "1";
const enforce = process.argv.includes("--enforce") || process.env.DUPLICATE_BENCHMARK_ENFORCE === "1";

function node(id, label) {
  return {
    id,
    canonicalLabel: label,
    normalizedLabel: normalizeLabel(label),
    kind: "phrase",
    description: "",
    language: "en",
    tags: ["benchmark"],
    features: deriveLexicalFeatures(label),
    confidence: 0.8,
    status: "accepted"
  };
}

function labels(count, family) {
  return Array.from({ length: count }, (_, index) => {
    const stamp = String(index).padStart(6, "0");
    if (family === "unrelated-existing") return `synthetic architecture topology ${stamp}`;
    if (family === "unrelated-import") return `candidate clinical terminology ${stamp}`;
    if (family === "typo-existing") return `electrophysiological synchronization ${stamp}`;
    if (family === "typo-import") return `electrophysiolgical synchronization ${stamp}`;
    if (family === "multiword-existing") return `distributed transaction reconciliation protocol ${stamp}`;
    return `distributed transactional reconciliation protocall ${stamp}`;
  });
}

const scenarios = quick ? [
  { name: "quick-unrelated", imported: 200, existing: 2_000, importFamily: "unrelated-import", existingFamily: "unrelated-existing", budgetMs: 3_000 }
] : [
  { name: "unrelated-1k-vs-10k", imported: 1_000, existing: 10_000, importFamily: "unrelated-import", existingFamily: "unrelated-existing", budgetMs: 6_000 },
  { name: "unrelated-10k-vs-25k", imported: 10_000, existing: 25_000, importFamily: "unrelated-import", existingFamily: "unrelated-existing", budgetMs: 60_000 },
  { name: "typo-heavy-1k-vs-10k", imported: 1_000, existing: 10_000, importFamily: "typo-import", existingFamily: "typo-existing", budgetMs: 12_000 },
  { name: "multiword-1k-vs-10k", imported: 1_000, existing: 10_000, importFamily: "multiword-import", existingFamily: "multiword-existing", budgetMs: 12_000 },
  { name: "repeated-exact-label-ambiguous-senses", imported: 1_000, existing: 10_000, exactSenseFixture: true, budgetMs: 12_000 }
];

const results = [];
for (const scenario of scenarios) {
  const senseLabels = Array.from({ length: 250 }, (_, index) => `ambiguous exact sense ${String(index).padStart(4, "0")}`);
  const existing = scenario.exactSenseFixture
    ? [
        ...senseLabels.flatMap((label, labelIndex) => Array.from({ length: 4 }, (_, senseIndex) => ({
          ...node(`existing:${scenario.name}:${labelIndex}:${senseIndex}`, label),
          kind: senseIndex === 3 ? "lexeme" : "concept",
          description: `Sense ${senseIndex}`
        }))),
        ...labels(9_000, "unrelated-existing").map((label, index) => node(`noise:${scenario.name}:${index}`, label))
      ]
    : labels(scenario.existing, scenario.existingFamily).map((label, index) => node(`existing:${scenario.name}:${index}`, label));
  const draft = scenario.exactSenseFixture
    ? parseImport(JSON.stringify({ nodes: Array.from({ length: scenario.imported }, (_, index) => ({ id: `candidate:${index}`, label: senseLabels[index % senseLabels.length], kind: "concept" })) }), "json")
    : parseImport(labels(scenario.imported, scenario.importFamily).join("\n"), "delimited");
  let yields = 0;
  let progressEvents = 0;
  let heartbeatTicks = 0;
  const heartbeat = setInterval(() => { heartbeatTicks += 1; }, 5);
  const memoryBefore = process.memoryUsage().heapUsed;
  const startedAt = performance.now();
  const analysis = await analyzeImportDraftAsync(draft, existing, {
    indexChunkSize: 1_000,
    candidateChunkSize: 100,
    yieldControl: async () => {
      yields += 1;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
    },
    onProgress: () => { progressEvents += 1; }
  });
  const elapsedMs = performance.now() - startedAt;
  clearInterval(heartbeat);
  const memoryAfter = process.memoryUsage().heapUsed;
  const exactDistribution = {};
  const ambiguousDistribution = {};
  const conflicts = analysis.conflicts.map((conflict) => ({ candidateTempId: conflict.candidateTempId, type: conflict.type, existingNodeIds: conflict.existingNodeIds }));
  for (const conflict of conflicts) {
    const count = conflict.type === "EXACT_EXISTING_NODE" || conflict.type === "AMBIGUOUS_LABEL" ? conflict.existingNodeIds.length : 0;
    exactDistribution[count] = (exactDistribution[count] ?? 0) + 1;
    if (conflict.type === "AMBIGUOUS_LABEL") ambiguousDistribution[count] = (ambiguousDistribution[count] ?? 0) + 1;
  }
  const deterministicProjection = JSON.stringify(conflicts);
  let shuffledOrderEquivalent = true;
  if (scenario.exactSenseFixture) {
    const shuffled = analyzeImportDraft(parseImport(JSON.stringify({ nodes: Array.from({ length: scenario.imported }, (_, index) => ({ id: `candidate:${index}`, label: senseLabels[index % senseLabels.length], kind: "concept" })) }), "json"), [...existing].reverse());
    shuffledOrderEquivalent = JSON.stringify(shuffled.conflicts.map((conflict) => ({ candidateTempId: conflict.candidateTempId, type: conflict.type, existingNodeIds: conflict.existingNodeIds }))) === deterministicProjection;
    if (!shuffledOrderEquivalent) throw new Error("Repeated exact-label outcomes changed under shuffled existing-node order.");
  }
  const result = {
    ...scenario,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    withinReferenceBudget: elapsedMs <= scenario.budgetMs,
    expensiveComparisons: analysis.duplicateAnalysis.expensiveComparisons,
    maximumComparisonsPerCandidate: analysis.duplicateAnalysis.maximumComparisonsPerCandidate,
    cappedCandidates: analysis.duplicateAnalysis.cappedCandidates,
    suggestions: analysis.duplicateAnalysis.probableSuggestions,
    exhaustive: analysis.duplicateAnalysis.exhaustive,
    yields,
    progressEvents,
    heartbeatTicks,
    heapDeltaBytes: memoryAfter - memoryBefore,
    exactLabelDistribution: exactDistribution,
    ambiguousSenseDistribution: ambiguousDistribution,
    deterministicOutcomeSha256: createHash("sha256").update(deterministicProjection).digest("hex"),
    shuffledOrderEquivalent
  };
  results.push(result);
  console.log(`${scenario.name}: ${result.elapsedMs} ms, ${result.expensiveComparisons.toLocaleString()} comparisons, ${yields} yields, ${heartbeatTicks} heartbeat ticks.`);
}

const report = {
  checkedAt: new Date().toISOString(),
  runtime: process.version,
  platform: `${process.platform}-${process.arch}`,
  quick,
  enforce,
  results
};
await mkdir(join(projectRoot, "docs"), { recursive: true });
await writeFile(join(projectRoot, "docs", "duplicate-analysis-benchmark.json"), `${JSON.stringify(report, null, 2)}\n`);

const failed = results.filter((result) => !result.withinReferenceBudget);
if (enforce && failed.length) {
  console.error(`Duplicate-analysis benchmark exceeded ${failed.length} reference budget(s): ${failed.map((result) => result.name).join(", ")}`);
  process.exit(1);
}
