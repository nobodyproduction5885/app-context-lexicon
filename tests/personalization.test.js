import test from "node:test";
import assert from "node:assert/strict";
import { compileInfusion, DEFAULT_PROFILES, reproducePersonalizedOutput } from "../app/src/domain/infusion.js";
import { createDemoData } from "../app/src/data/seed.js";
import { graphRevision, attachConnectionCounts, projectGraph } from "../app/src/domain/graph.js";
import { evaluateScaffold, scaffoldCacheIdentity } from "../app/src/domain/scaffold.js";
import { recomputeFamiliarity, PRACTICE_SCORING_VERSION } from "../app/src/domain/practiceScoring.js";
import { PERSONALIZATION_POLICY, validatePolicy, overlayRows, exportContextPack, validateContextPack, familiarityAt, familiarityInputs, freshnessLabel, prerequisitesFor } from "../app/src/domain/personalization.js";
import { canonicalJson } from "../app/src/domain/dictionaryValidation.js";
import { originalCanonicalRecord } from "../app/src/domain/curationContracts.js";
import { canonicalReferences } from "../app/src/domain/curationReferences.js";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";
import { prepareProposal, clock } from "./helpers/dictionaryFixtures.js";
import { DictionaryRepository } from "../app/src/data/dictionaryRepository.js";
import { LexiconRepository, projectPortableSnapshot } from "../app/src/data/repository.js";
import { ContextRepository } from "../app/src/data/contextRepository.js";
import { PersonalDataService } from "../app/src/data/personalBackup.js";
import { CurationRepository } from "../app/src/data/curationRepository.js";
import { validatePack } from "../app/src/data/packValidation.js";
import { ResetService } from "../app/src/data/resetService.js";
import { estimateTokenCount } from "../app/src/domain/normalize.js";
const now = "2026-09-07T12:00:00.000Z";
const input = level => recomputeFamiliarity({ selfLevel: level, now });
function fixture(level = 0) {
  const data = createDemoData();
  const context = { learnerProfileId: "learner:default", scoringVersion: PRACTICE_SCORING_VERSION, language: "en", evaluatedAt: now,
    entries: data.nodes.map(node => ({ nodeId: node.id, glossary: { hasDefinition: true, personalTags: ["private-tag"] }, learning: input(level), encounterCount: 2,
      definition: { id: "def:" + node.id, shortDefinition: "Accepted short explanation of the exact sense.", technicalDefinition: "Advanced usage and constraints.", whyItMatters: "A relevant distinction.", examples: ["A practical example."], nonExamples: ["An edge case."], commonConfusions: [], prerequisiteNodeIds: [], confidence: 0.8 } })) };
  return { ...data, learnerContext: context, profile: DEFAULT_PROFILES[0], request: { prompt: "Cardiology", maximumTerms: 6, maximumTokens: 900, outputFormat: "prompt-block", personalization: { enabled: true } } };
}
test("every familiarity level adapts explanations without reweighting candidate scores", () => {
  const kinds = ["definition-and-prerequisites", "definition-and-example", "reminder", "distinctions", "advanced-usage", "explanatory-anchor"];
  for (let level = 0; level <= 5; level++) {
    const f = fixture(level), result = compileInfusion(f);
    const legacy = compileInfusion({ ...f, request: { ...f.request, personalization: { enabled: false } } });
    assert.deepEqual(result.selected.map(n => [n.nodeId, n.score]), legacy.selected.map(n => [n.nodeId, n.score]));
    assert.ok(result.manifest.personalization.entries.every(e => e.kind === kinds[level]));
    assert.equal(reproducePersonalizedOutput(result.manifest), result.output);
    const again = compileInfusion({ ...f, nodes: [...f.nodes].reverse(), edges: [...f.edges].reverse() });
    assert.equal(result.output, again.output);
  }
});
test("complete rendered budget includes labels, provenance, prerequisites and immutable guardrails", () => {
  for (const outputFormat of ["comma", "newline", "prompt-block", "relationship-aware"]) for (const maximumTokens of [8, 32, 90, 320, 8000]) {
    const f = fixture(0); f.profile = DEFAULT_PROFILES.find(p => p.id === "medical-guarded"); f.request = { ...f.request, outputFormat, maximumTokens };
    const result = compileInfusion(f);
    assert.ok(result.estimatedTokens <= maximumTokens);
    if (result.output) assert.ok(result.output.includes(PERSONALIZATION_POLICY.highStakesGuardrail));
    if (result.output && outputFormat === "prompt-block") assert.ok(result.output.includes(f.profile.instruction));
    assert.equal(reproducePersonalizedOutput(result.manifest), result.output);
  }
});
test("missing learner and missing definitions have explicit deterministic fallbacks", () => {
  const f = fixture();
  const result = compileInfusion({ ...f, learnerContext: null });
  assert.equal(result.output, compileInfusion({ ...f, request: { ...f.request, personalization: { enabled: false } } }).output);
  assert.equal(result.manifest.personalization.fallback, "missing-learner");
  f.learnerContext.entries.forEach(e => { e.definition = null; });
  assert.ok(compileInfusion(f).manifest.personalization.entries.every(e => e.fallback === "missing-definition"));
});
test("maximum-size personalized selection fits the complete output budget without recording omitted prerequisites", () => {
  const f = fixture(0), exemplar = f.nodes.find(n => n.kind === "lexeme");
  f.nodes = Array.from({ length: 500 }, (_, i) => ({ ...exemplar, id: `maximum:node:${i}`, canonicalLabel: `${String.fromCharCode(65 + i % 26)}${i.toString(36)}${"x".repeat(120)}`, normalizedLabel: `maximum${i}` }));
  f.edges = []; f.learnerContext.entries = f.nodes.map(n => ({ ...f.learnerContext.entries[0], nodeId: n.id }));
  f.request = { maximumTerms: 500, maximumTokens: 8000, outputFormat: "relationship-aware", personalization: { enabled: true } };
  const result = compileInfusion(f); assert.ok(result.selected.length > 100); assert.ok(result.estimatedTokens <= 8000 && result.estimatedTokens > 7900);
  assert.equal(reproducePersonalizedOutput(result.manifest), result.output);
  assert.ok(result.manifest.personalization.entries.filter(e => e.disposition !== "added").every(e => e.prerequisiteNodeIds.length === 0));
});
test("unknown or mutated policy and private manifest payloads fail closed", () => {
  assert.ok(Object.isFrozen(PERSONALIZATION_POLICY)); assert.ok(Object.isFrozen(PERSONALIZATION_POLICY));
  assert.throws(() => validatePolicy({ ...PERSONALIZATION_POLICY, version: "2.0" }));
  const pack = exportContextPack(compileInfusion(fixture()), { redacted: false });
  pack.manifest.personalization.answers = ["PRIVATE ANSWER"];
  assert.throws(() => validateContextPack(pack));
  delete pack.manifest.personalization.answers; pack.manifest.personalization.scoringVersion = "future";
  assert.throws(() => validateContextPack(pack));
});
test("a legacy-version downgrade cannot bypass private export or context-policy validation", () => {
  const f = fixture(), result = compileInfusion(f);
  result.manifest.schemaVersion = "context-lexicon.infusion/1.0";
  assert.throws(() => validateContextPack(result.manifest)); assert.throws(() => exportContextPack(result));
  const record = { id: "infusion:downgrade", manifest: result.manifest, output: result.output, selected: result.selected, createdAt: now };
  assert.throws(() => validatePack({ ...f, schemaVersion: "context-lexicon.pack/1.0", generatedInfusions: [record] }));
  assert.equal(projectPortableSnapshot({ ...f, generatedInfusions: [record] }).generatedInfusions.length, 0);
});
test("freshness uses an injected clock and retains historical mastery and evidence status", () => {
  const projection = { ...input(4), evidenceStatus: "tested", currentLevel: 4, currentReadiness: 85, freshness: 1, historicalBest: 4, stabilityDays: 2, lastPracticedAt: now, nextPracticeAt: "2026-09-09T12:00:00.000Z", computedAt: now };
  assert.equal(familiarityAt(projection, 4, now), projection);
  const aged = familiarityAt(projection, 4, "2026-09-17T12:00:00.000Z");
  assert.equal(aged.freshness, 0.55); assert.equal(aged.historicalBest, 4); assert.equal(aged.evidenceStatus, "tested"); assert.ok(aged.currentLevel < 4);
  assert.throws(() => familiarityAt({ ...projection, scoringVersion: "future" }, 4, now));
});
test("overlays preserve topology, projection, graph revision and connection counts", () => {
  const f = fixture(), before = canonicalJson(f.nodes), revision = graphRevision(f.nodes, f.edges), counts = attachConnectionCounts(f.nodes, f.edges);
  const projection = projectGraph(f.nodes, f.edges, { seedNodeIds: [f.nodes[0].id], radius: 2, maxNodes: 120 });
  const rows = overlayRows(projection.nodes, projection.edges, f.learnerContext);
  assert.ok(rows.length); assert.equal(canonicalJson(f.nodes), before); assert.equal(graphRevision(f.nodes, f.edges), revision);
  assert.deepEqual(attachConnectionCounts(f.nodes, f.edges), counts);
  assert.deepEqual(projectGraph(f.nodes, f.edges, { seedNodeIds: [f.nodes[0].id], radius: 2, maxNodes: 120 }), projection);
});
test("learner scaffold fields require explicit learner/scoring and cache every freshness/definition/tag input", () => {
  const f = fixture(1), scaffold = { rule: { op: "compare", field: "learning.currentLevel", comparator: "lte", value: 1 } };
  assert.equal(evaluateScaffold(scaffold, f.nodes, f.edges).length, 0);
  assert.equal(evaluateScaffold(scaffold, f.nodes, f.edges, f.learnerContext).length, f.nodes.length);
  assert.equal(evaluateScaffold({ rule: { op: "not", rule: { op: "compare", field: "learning.freshness", comparator: "eq", value: "fresh" } } }, f.nodes, f.edges, { ...f.learnerContext, entries: [] }).length, 0);
  const dated = structuredClone(f.learnerContext); dated.entries.forEach(e => e.learning.nextPracticeAt = "2026-09-08T00:00:00.000Z");
  assert.equal(evaluateScaffold({ rule: { op: "compare", field: "learning.nextPracticeAt", comparator: "gte", value: now } }, f.nodes, f.edges, dated).length, f.nodes.length);
  const base = scaffoldCacheIdentity(scaffold, f.nodes, f.edges, f.learnerContext);
  for (const change of [c => c.learnerProfileId = "another", c => c.evaluatedAt = "2026-09-08T12:00:00.000Z", c => c.entries[0].glossary.personalTags.push("new"), c => c.entries[0].learning.currentLevel = 3, c => c.entries[0].definition.shortDefinition = "Changed accepted definition"]) {
    const context = structuredClone(f.learnerContext); change(context); assert.notEqual(scaffoldCacheIdentity(scaffold, f.nodes, f.edges, context), base);
  }
  const legacy = { rule: { op: "tag", value: "medicine" } };
  assert.deepEqual(evaluateScaffold(legacy, f.nodes, f.edges), evaluateScaffold(legacy, f.nodes, f.edges, f.learnerContext));
});
test("redacted context packs omit learner IDs, scores, tags, prompts and all Practice history", () => {
  const result = compileInfusion(fixture()), pack = exportContextPack(result);
  assert.equal(validateContextPack(pack).reproducible, false);
  for (const secret of ["learner:default", "private-tag", "selfLevel", "currentReadiness", "answers", '"prompt"']) assert.ok(!JSON.stringify(pack).includes(secret));
  assert.equal(validateContextPack(exportContextPack(result, { redacted: false })).manifest.renderedOutput, result.output);
});
async function persisted() {
  const db = new DictionaryMemoryDatabase(), dictionary = new DictionaryRepository(db, { clock }), repository = new LexiconRepository(db);
  const setup = await prepareProposal(dictionary); await dictionary.applyDefinitionProposalDecision(setup.proposalId, { action: "accept", operationId: "context:accept", makePreferred: true });
  await repository.saveNode({ id: setup.item.nodeId, kind: "lexeme" });
  const graph = await repository.getSnapshot(), context = await new ContextRepository(db, { clock }).load([setup.item.nodeId]);
  const result = compileInfusion({ ...graph, profile: DEFAULT_PROFILES[0], learnerContext: context, request: { maximumTokens: 800, personalization: { enabled: true } } });
  const record = await repository.saveInfusion({ id: "infusion:personal", ...result });
  const scaffold = await repository.saveScaffold({ id: "scaffold:personal", name: "Untested", rule: { op: "compare", field: "learning.evidenceStatus", comparator: "eq", value: "untested" }, learnerContext: { schemaVersion: "context-lexicon.learner-scaffold/1.0", learnerProfileId: "learner:default", scoringVersion: PRACTICE_SCORING_VERSION } });
  return { db, dictionary, repository, setup, record, scaffold, context };
}
test("local records are omitted from graph snapshots/packs and retained in personal backup with replay and rollback safety", async () => {
  const f = await persisted(), service = new PersonalDataService(f.db, { clock });
  const pack = await f.repository.exportPack(); assert.equal(pack.generatedInfusions.length, 0); assert.equal(pack.scaffolds.length, 0);
  assert.equal((await f.repository.getSnapshot()).generatedInfusions.length, 0);
  const backup = await service.exportPersonalBackup(); assert.equal(backup.schemaVersion, "context-lexicon.personal-backup/4.0"); assert.equal(backup.context.infusions.length, 1);
  await service.commitPersonalBackupRestore(await service.planPersonalBackupRestore(backup));
  const roundtrip = await service.commitPersonalBackupRestore(await service.planPersonalBackupRestore(backup)); assert.equal(roundtrip.replayed, true);
  await f.repository.replaceFromPack(pack); assert.deepEqual(await f.db.get("generatedInfusions", f.record.id), f.record);
  const hostile = { ...pack, generatedInfusions: [f.record] }; assert.throws(() => validatePack(hostile));
  const plan = await service.planPersonalBackupRestore(backup); await f.db.delete("scaffolds", f.scaffold.id);
  const digest = f.db.digest(); await assert.rejects(() => service.commitPersonalBackupRestore(plan)); assert.equal(f.db.digest(), digest);
  const fresh = await service.planPersonalBackupRestore(backup); f.db.failAfter = 2;
  await assert.rejects(() => service.commitPersonalBackupRestore(fresh)); assert.equal(f.db.digest(), digest);
});
test("bounded context queries never load answer history and cancellation leaves canonical data unchanged", async () => {
  const f = await persisted(), digest = f.db.digest(), repo = new ContextRepository(f.db, { clock });
  const context = await repo.load([f.setup.item.nodeId]); assert.ok(context.entries[0].learning); familiarityInputs(context.entries[0].learning);
  assert.ok(!f.db.getAllReads.includes("practiceAnswers"));
  const controller = new AbortController(); controller.abort(); await assert.rejects(() => repo.load([f.setup.item.nodeId], { signal: controller.signal }), e => e.name === "AbortError");
  assert.equal(f.db.digest(), digest);
});
test("#18 remaps personalized inputs and selection anchors while preserving original output and immutable history", async () => {
  const f = await persisted(), curation = new CurationRepository(f.db, { clock });
  const target = await f.repository.saveNode({ id: "node:context-survivor", canonicalLabel: "A reviewed survivor", kind: "concept" });
  const plan = await curation.preview({ kind: "merge", sourceIds: [f.setup.item.nodeId], destinationIds: [target.id], reason: "Reviewed exact identity" });
  assert.deepEqual(plan.blockers, []); await curation.commit(plan);
  const routed = await f.db.get("generatedInfusions", f.record.id);
  assert.equal(routed.manifest.personalization.entries[0].nodeId, target.id); assert.deepEqual(originalCanonicalRecord(routed), f.record);
  assert.equal(routed.output, f.record.output); assert.deepEqual(originalCanonicalRecord(await f.db.get("scaffolds", f.scaffold.id)), f.scaffold);
  assert.ok(!(await f.repository.exportPack()).curationHistory[0].changes.some(row => [f.scaffold.id, f.record.id].includes(row.recordId)));
  assert.deepEqual(canonicalReferences("generatedInfusions", routed, new Set([target.id])).blockers, []);
  await curation.undo(); assert.deepEqual(await f.db.get("generatedInfusions", f.record.id), f.record);
});

test("missing or cleared familiarity uses exact existing rendering and leaves saved graph/context records intact", async () => {
  const f = await persisted(), reset = new ResetService(f.db, { clock });
  const before = await f.repository.exportPack();
  const { plan } = await reset.planReset("clear-personal-familiarity"); await reset.commitReset(plan, plan.confirmation);
  const context = await new ContextRepository(f.db, { clock }).load([f.setup.item.nodeId]);
  assert.equal(context.entries[0].learning, null);
  const original = { ...(await f.repository.getSnapshot()), profile: DEFAULT_PROFILES[0], request: { maximumTokens: 800 } };
  const result = compileInfusion({ ...original, learnerContext: context, request: { ...original.request, personalization: { enabled: true } } });
  assert.equal(result.output, compileInfusion(original).output); assert.equal(result.manifest.personalization.fallback, "missing-familiarity");
  assert.ok(result.manifest.personalization.entries.every(e => e.disposition === "fallback-existing"));
  assert.deepEqual(await f.db.get("generatedInfusions", f.record.id), f.record);
  assert.deepEqual((await f.repository.exportPack()).nodes, before.nodes);
  const restore = await reset.planReset("restore-demonstration-graph"); assert.equal(restore.plan.blocking, true);
  const digest = f.db.digest(); await assert.rejects(() => reset.commitReset(restore.plan, restore.plan.confirmation)); assert.equal(f.db.digest(), digest);
});
test("fresh/due/stale boundaries and missing negated scaffold predicates are conservative", () => {
  const p = { ...input(3), evidenceStatus: "tested", nextPracticeAt: now };
  assert.equal(freshnessLabel({ ...p, freshness: 0.7 }, now), "Due"); assert.equal(freshnessLabel({ ...p, freshness: 0.699 }, now), "Stale");
  assert.equal(freshnessLabel({ ...p, freshness: 1, nextPracticeAt: "2026-09-08T00:00:00.000Z" }, now), "Fresh");
  const f = fixture(), scaffold = { rule: { op: "not", rule: { op: "compare", field: "learning.currentLevel", comparator: "gte", value: 2 } } };
  assert.equal(evaluateScaffold(scaffold, f.nodes, f.edges, { ...f.learnerContext, entries: [] }).length, 0);
  assert.equal(evaluateScaffold(scaffold, f.nodes, f.edges, f.learnerContext).length, f.nodes.length);
});
test("only accepted confidence-filtered prerequisites are added with version attribution and complete budgets", () => {
  const f = fixture(0), selected = f.nodes.find(n => n.kind === "lexeme"), required = f.nodes.find(n => n.id !== selected.id), ignored = f.nodes.find(n => ![selected.id, required.id].includes(n.id));
  f.nodes = [selected, required, { ...ignored, status: "rejected" }];
  f.edges = [
    { id: "prereq:accepted", sourceNodeId: required.id, targetNodeId: selected.id, relationType: "PREREQUISITE_FOR", status: "accepted", confidence: 0.8 },
    { id: "prereq:rejected", sourceNodeId: ignored.id, targetNodeId: selected.id, relationType: "PREREQUISITE_FOR", status: "rejected", confidence: 1 }
  ];
  assert.deepEqual(prerequisitesFor([selected.id], f.nodes, f.edges, f.learnerContext), [required.id]);
  assert.deepEqual(prerequisitesFor([selected.id], f.nodes, f.edges.map(e => ({ ...e, confidence: 0.1 })), f.learnerContext), []);
  f.request = { ...f.request, seedNodeIds: [selected.id], maximumTerms: 1, maximumTokens: 800 };
  const result = compileInfusion(f), entry = result.manifest.personalization.entries[0];
  assert.deepEqual(entry.prerequisiteNodeIds, [required.id]); assert.ok(result.output.includes("definition def:" + required.id));
  assert.ok(result.output.includes("confidence 0.8")); assert.equal(result.estimatedTokens, estimateTokenCount(result.output));
  assert.ok(estimateTokenCount(`\n${result.selected[0].label} (${entry.nodeId}) — ${entry.text}`) <= PERSONALIZATION_POLICY.perEntryTokens);
  const bad = structuredClone(exportContextPack(result, { redacted: false })); bad.manifest.renderedOutput += "x"; bad.manifest.estimatedTokens = estimateTokenCount(bad.manifest.renderedOutput);
  assert.throws(() => validateContextPack(bad));
});
test("learner snapshots survive repeated #18 remaps and require explicit split assignments without leaking audit inventory", async () => {
  const f = await persisted(), curation = new CurationRepository(f.db, { clock });
  const source = f.setup.item.nodeId;
  const snapshot = await f.repository.saveScaffold({ ...f.scaffold, mode: "snapshot", rule: { op: "all", rules: [f.scaffold.rule, { op: "relatedTo", nodeId: source, maxDepth: 1 }] },
    savedSnapshot: { schemaVersion: "context-lexicon.learner-scaffold-snapshot/1.0", learnerDependent: true, learnerProfileId: "learner:default", scoringVersion: PRACTICE_SCORING_VERSION,
      evaluatedAt: now, inputsRevision: "a".repeat(64), cacheIdentity: "b".repeat(64), memberNodeIds: [source] } });
  const target = await f.repository.saveNode({ id: "node:context-next", canonicalLabel: "Reviewed next sense", kind: "lexeme" });
  await curation.commit(await curation.preview({ kind: "merge", sourceIds: [source], destinationIds: [target.id], reason: "Exact reviewed identity" }));
  assert.deepEqual(originalCanonicalRecord(await f.db.get("scaffolds", snapshot.id)), snapshot);
  await assert.rejects(() => f.repository.saveScaffold({ id: snapshot.id, name: "Silent rewrite" }));
  const last = await f.repository.saveNode({ id: "node:context-last", canonicalLabel: "Reviewed final sense", kind: "lexeme" });
  await curation.commit(await curation.preview({ kind: "merge", sourceIds: [target.id], destinationIds: [last.id], reason: "Second reviewed identity" }));
  const routed = await f.db.get("scaffolds", snapshot.id); assert.deepEqual(routed.savedSnapshot.memberNodeIds, [last.id]); assert.deepEqual(originalCanonicalRecord(routed), snapshot);
  assert.equal(reproducePersonalizedOutput(originalCanonicalRecord(await f.db.get("generatedInfusions", f.record.id)).manifest), f.record.output);
  const second = await f.repository.saveNode({ id: "node:context-split", canonicalLabel: "Another exact sense", kind: "lexeme" });
  const other = await f.repository.saveNode({ id: "node:context-other", canonicalLabel: "Third exact sense", kind: "lexeme" });
  const split = await curation.preview({ kind: "split", sourceIds: [last.id], destinationIds: [second.id, other.id], reason: "Explicit separated senses" });
  assert.ok(split.blocking && split.blockers.some(b => b.code === "CURATION_ASSIGNMENT_REQUIRED"));
  const digest = f.db.digest(); await assert.rejects(() => curation.commit(split)); assert.equal(f.db.digest(), digest);
  const assignments = split.affected.filter(row => row.destinationId === null && ["preserve-and-resolve", "remap", "invalidate"].includes(row.action)).map(({ store, recordId, path, sourceId }) => ({ store, recordId, path, sourceId, destinationId: second.id }));
  const resolved = await curation.preview({ ...split.request, assignments }); assert.deepEqual(resolved.blockers, []); await curation.commit(resolved);
  assert.deepEqual(originalCanonicalRecord(await f.db.get("scaffolds", snapshot.id)), snapshot);
  const pack = await f.repository.exportPack(); assert.ok(pack.curationHistory.every(audit => audit.changes.every(row => ![snapshot.id, f.record.id].includes(row.recordId))));
  const personal = new PersonalDataService(f.db, { clock }), backup = await personal.exportPersonalBackup();
  assert.equal(backup.schemaVersion, "context-lexicon.personal-backup/4.0");
  await personal.commitPersonalBackupRestore(await personal.planPersonalBackupRestore(backup));
  assert.deepEqual(originalCanonicalRecord(await f.db.get("scaffolds", snapshot.id)), snapshot);
});
