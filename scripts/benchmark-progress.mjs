import { runBrowserHarness, evaluate, waitExpression } from "./dictionary-browser-harness.mjs";
import { seedPracticeFixture } from "./practice-fixture.mjs";

async function progressScaleWorkflow() {
  const { BrowserDatabase } = await import("/src/data/db.js");
  const { ProgressRepository } = await import("/src/data/progressRepository.js");
  const { deriveGlossaryIndexes } = await import("/src/data/storeCatalog.js");
  const { validateRecord } = await import("/src/domain/dictionaryContracts.js");
  const { canonicalJson, sha256 } = await import("/src/domain/dictionaryValidation.js");
  const { PROGRESS_REBUILD_LIMIT } = await import("/src/domain/progressPersistenceContracts.js");
  const source = contextLexicon.repository.database;
  const q = (await source.page("questionBank", { limit: 1 })).records[0];
  const definition = await source.get("definitionVersions", q.sourceDefinitionVersionId);
  const entry = await source.get("glossaryEntries", definition.glossaryEntryId);
  const node = await source.get("nodes", q.nodeId), learner = await source.get("learnerProfiles", "learner:default");
  const db = new BrowserDatabase("progress-scale-" + Date.now()), now = "2036-01-01T00:00:00.000Z";
  const repo = new ProgressRepository(db, { clock: () => now }), results = [];
  const checkpoint = value => {
    globalThis.progressScaleCheckpoint = { ...value, completedFixtures: results };
    console.info("progress-scale-checkpoint", JSON.stringify(value));
  };
  const must = (ok, message) => { if (!ok) throw new Error("Progress scale: " + message); };
  const run = db.runTransaction.bind(db);
  const generationCount = id => db.runTransaction(["progressRows"], tx => tx.count("progressRows", "generationKind", IDBKeyRange.bound([id], [id, []])), { mode: "readonly" });
  let getAllCalls = 0, lastQueryVisits = 0, maximumPageVisits = 0;
  // All rebuilding and queries use the production adapter and real IndexedDB.
  // Reject accidental history materialization rather than measuring a mock.
  db.runTransaction = (names, callback, options) => run(names, tx => callback({ ...tx,
    getAll: name => { getAllCalls++; throw new Error("Unexpected full-store read: " + name); },
    page: async (name, query) => { const page = await tx.page(name, query); lastQueryVisits += page.visited; maximumPageVisits = Math.max(maximumPageVisits, page.visited); return page; }
  }), options);
  try {
    checkpoint({ phase: "knowledge-seed" });
    const seedStart = performance.now();
    await db.runTransaction(["nodes", "edges", "glossaryEntries", "definitionVersions", "questionBank", "learnerProfiles"], async tx => {
      await tx.add("learnerProfiles", learner);
      for (let i = 0; i < 200; i++) await tx.add("nodes", { ...node, id: "scale:domain:" + i, kind: "domain", canonicalLabel: "Synthetic domain " + i, normalizedLabel: "synthetic domain " + i });
      for (let i = 0; i < 10000; i++) {
        const nodeId = "scale:node:" + i, definitionId = "scale:definition:" + i, entryId = "scale:entry:" + i;
        await tx.add("nodes", { ...node, id: nodeId, canonicalLabel: "Synthetic concept " + i, normalizedLabel: "synthetic concept " + i });
        await tx.add("definitionVersions", { ...definition, id: definitionId, glossaryEntryId: entryId, nodeId, supersedesId: null });
        await tx.add("glossaryEntries", deriveGlossaryIndexes({ ...entry, id: entryId, nodeId, preferredDefinitionVersionId: definitionId }, "Synthetic concept " + i));
        await tx.add("edges", { id: "scale:edge:" + i, sourceNodeId: nodeId, targetNodeId: "scale:domain:" + i % 200,
          relationType: "IN_DOMAIN", status: "accepted", confidence: 1, weight: 1, sourceIds: [], createdAt: now, updatedAt: now });
        for (let j = 0; j < 5; j++) await tx.add("questionBank", { ...q, id: "scale:question:" + (i * 5 + j), nodeId, sourceDefinitionVersionId: definitionId });
      }
    });
    const knowledgeSeedMs = performance.now() - seedStart;
    const canonicalBefore = await sha256(canonicalJson({ nodes: await run(["nodes"], tx => tx.getAll("nodes"), { mode: "readonly" }), edges: await run(["edges"], tx => tx.getAll("edges"), { mode: "readonly" }) }));
    let seeded = 0;
    for (const total of [100000, 1000000]) {
      checkpoint({ phase: "history-seed", activityEvents: total });
      const historyStart = performance.now();
      while (seeded < total) {
        const start = seeded, end = Math.min(total, start + 5000);
        await db.runTransaction(["activityEvents"], async tx => {
          // Queue a bounded batch of writes in one native transaction.
          const pending = [];
          for (let i = start; i < end; i++) {
            const id = "scale:event:" + String(i).padStart(7, "0"), meaningful = i % 1000 === 0;
            const time = new Date(Date.UTC(2026, 0, 1) + i * 120000).toISOString();
            const record = { schemaVersion: "context-lexicon.activity-event/1.0", id,
              eventType: meaningful ? "capture_created" : "definition_job_exported", learnerProfileId: learner.id, nodeId: null,
              entityType: meaningful ? "capture" : "definition-job", entityId: "scale:entity:" + i, correlationId: id,
              idempotencyKey: id, occurredAt: time, recordedAt: time, payload: { count: 1, selfLevel: null, previousSelfLevel: null, decision: null } };
            if (i < 2) validateRecord("activityEvents", record);
            pending.push(tx.add("activityEvents", record));
          }
          await Promise.all(pending);
        });
        seeded = end;
      }
      const historySeedMs = performance.now() - historyStart, start = performance.now(), id = "scale:rebuild:" + total;
      let job = await repo.startRebuild({ id }), steps = 0, maximumStepMs = 0;
      while (job.status === "building") {
        if (steps % 400 === 0) checkpoint({ phase: "rebuild", activityEvents: total, stage: job.stage, processed: job.processed });
        const stepStart = performance.now();
        job = await repo.advanceRebuild(id, { limit: 250, expectedProcessed: job.processed });
        maximumStepMs = Math.max(maximumStepMs, performance.now() - stepStart); steps++;
        if (steps === 3) {
          db.close(); must((await repo.getRebuild(id)).processed === job.processed, "checkpoint did not survive connection close");
          must((await repo.getSummary()).status !== "ready", "partial or outdated generation became current");
        }
      }
      must(job.status === "ready" && job.processed >= total + 10000, "history scan incomplete");
      const rebuildMs = performance.now() - start, promotionStart = performance.now();
      checkpoint({ phase: "promotion", activityEvents: total, rebuildMs });
      await repo.promoteRebuild(id);
      const promotionMs = performance.now() - promotionStart, queryStart = performance.now();
      const summary = await repo.getSummary();
      must(summary.status === "ready" && summary.summary.evidenceCoverage.denominator === 10000 && summary.summary.xp.total === 0, "summary differs from source evidence");
      const queries = {};
      for (const kind of ["entry", "domain", "day", "week"]) {
        lastQueryVisits = 0;
        const page = await repo.getProjectionPage(kind, { limit: 50 });
        must(page.records.length <= 50 && lastQueryVisits <= 50, "unbounded materialized query");
        queries[kind] = { records: page.records.length, visited: lastQueryVisits };
      }
      const queryMs = performance.now() - queryStart;
      must(queries.entry.records === 50 && queries.domain.records === 50 && queries.day.records > 0, "empty scale fixture");
      lastQueryVisits = 0; maximumPageVisits = 0;
      const diagnosticStart = performance.now();
      const diagnostic = await repo.getDiagnostics({ schemaVersion: "context-lexicon.progress-diagnostic-request/1.0", learnerProfileId: learner.id,
        startAt: "2026-01-01T00:00:00.000Z", endAt: now, minimumCalibrationSamples: 5,
        testedEvidenceThreshold: "tested", readinessTargetLevel: 3, freshnessThreshold: 0.7, dimensions: ["domain", "practice-mode"] });
      const diagnosticQueryMs = performance.now() - diagnosticStart, diagnosticVisits = lastQueryVisits, diagnosticMaximumPageVisits = maximumPageVisits;
      must(diagnostic.status === "ready" && diagnostic.diagnostics.domains.length === 200 && diagnostic.diagnostics.practiceModes.length === 0,
        "scale diagnostic generation unavailable or incomplete");
      must(diagnostic.diagnostics.domains.every(row => row.entries === 50 && row.eligible === 50 && row.tested === 0 && row.ready === 0),
        "diagnostic domain aggregate differs from fixture");
      must(diagnosticVisits === 10000 && diagnosticMaximumPageVisits <= 250, "diagnostic query traversed history or exceeded its bounded inventory");
      lastQueryVisits = 0; maximumPageVisits = 0;
      const comparisonStart = performance.now();
      const comparison = await repo.getComparison({
        schemaVersion: "context-lexicon.progress-comparison-request/1.0",
        learnerProfileId: learner.id,
        previousStartAt: "2035-12-18T00:00:00.000Z",
        previousEndAt: "2035-12-25T00:00:00.000Z",
        currentStartAt: "2035-12-25T00:00:00.000Z",
        currentEndAt: now,
        testedEvidenceThreshold: "tested",
        readinessTargetLevel: 3,
        freshnessThreshold: 0.7,
        dimensions: ["domain"]
      });
      const comparisonQueryMs = performance.now() - comparisonStart;
      const comparisonVisits = lastQueryVisits, comparisonMaximumPageVisits = maximumPageVisits;
      must(comparison.status === "ready" && comparison.comparison.knowledge.eligibleEntries === 10000 && comparison.comparison.groups.length === 200,
        "scale comparison generation unavailable or incomplete");
      must(comparison.comparison.groups.every(row => row.entries === 50 && row.readyAtStart === 0 && row.readyAtEnd === 0),
        "scale comparison domain aggregate differs from fixture");
      must(comparisonVisits === 10000 && comparisonMaximumPageVisits <= 250,
        "comparison query traversed unrelated history or exceeded its bounded curriculum inventory");
      lastQueryVisits = 0; maximumPageVisits = 0;
      const qualityStart = performance.now();
      const quality = await repo.getQuality({
        schemaVersion: "context-lexicon.progress-quality-request/1.0",
        learnerProfileId: learner.id,
        startAt: "2026-01-01T00:00:00.000Z",
        endAt: now,
        testedEvidenceThreshold: "tested",
        readinessTargetLevel: 3,
        freshnessThreshold: 0.7
      });
      const qualityQueryMs = performance.now() - qualityStart;
      const qualityVisits = lastQueryVisits, qualityMaximumPageVisits = maximumPageVisits;
      must(quality.status === "ready" && quality.quality.processing.captures === 0 &&
        quality.quality.questionReviewSummary.candidates === 0 && quality.quality.prerequisiteSummary.relationships === 0,
        "scale quality generation unavailable or unexpected");
      must(qualityVisits === 60000 && qualityMaximumPageVisits <= 250,
        "quality query traversed unrelated history or exceeded bounded question/curriculum inventory");
      lastQueryVisits = 0; maximumPageVisits = 0;
      const timeStart = performance.now();
      const timePreview = await repo.getTimePreview({
        schemaVersion: "context-lexicon.progress-time-request/1.0",
        learnerProfileId: learner.id, generatedAt: now,
        timeZone: "America/Chicago", dayBoundaryHour: 4, graceDaysPerRun: 1
      });
      const timeQueryMs = performance.now() - timeStart;
      const timeVisits = lastQueryVisits, timeMaximumPageVisits = maximumPageVisits;
      const expectedTimeVisits = 10000 + total / 1000;
      must(timePreview.status === "ready" &&
        timePreview.time.domainSummary.domains === 200 &&
        timePreview.time.activityStreaks.find(row => row.kind === "capture").evidenceDays > 0,
        "scale time preview generation unavailable or incomplete");
      must(timeVisits === expectedTimeVisits && timeMaximumPageVisits <= 250,
        "time preview traversed unrelated million-event history or exceeded bounded domain/evidence inventory");
      const generationRows = await generationCount(id);
      must(generationRows > 20000 && generationRows < PROGRESS_REBUILD_LIMIT, "generation exceeds existing cleanup safety limit or lacks diagnostic rows");
      if (total === 1000000) must(await generationCount("scale:rebuild:100000") === 0, "promotion left prior generation rows behind");
      const cancel = "scale:cancel:" + total;
      await repo.startRebuild({ id: cancel }); await repo.advanceRebuild(cancel, { limit: 250 });
      await repo.advanceRebuild(cancel, { limit: 250 });
      must((await db.page("progressRows", { index: "generationKind", prefix: [cancel, "diagnostic-entry"], limit: 1 })).records.length === 1,
        "cancellation fixture lacks diagnostic materialization");
      await repo.cancelRebuild(cancel);
      must(await generationCount(cancel) === 0 && await generationCount(id) === generationRows, "cancellation cleanup changed the active generation or left rows");
      must((await repo.getSummary()).status === "ready", "cancellation changed the active generation");
      results.push({ glossaryEntries: 10000, questions: 50000, domains: 200, activityEvents: total, knowledgeSeedMs, historySeedMs,
        rebuildMs, promotionMs, queryMs, diagnosticQueryMs, diagnosticVisits, diagnosticMaximumPageVisits,
        comparisonQueryMs, comparisonVisits, comparisonMaximumPageVisits,
        qualityQueryMs, qualityVisits, qualityMaximumPageVisits,
        timeQueryMs, timeVisits, timeMaximumPageVisits,
        maximumStepMs, steps, scanned: job.processed, queries, resumed: true, cancelled: true,
        generationRows, cleanupRowLimit: PROGRESS_REBUILD_LIMIT, diagnosticCancellation: true, comparisonBounded: true, qualityBounded: true, timeBounded: true, getAllCalls });
      checkpoint({ phase: "fixture-complete", activityEvents: total, qualityVisits, qualityMaximumPageVisits });
    }
    const canonicalAfter = await sha256(canonicalJson({ nodes: await run(["nodes"], tx => tx.getAll("nodes"), { mode: "readonly" }), edges: await run(["edges"], tx => tx.getAll("edges"), { mode: "readonly" }) }));
    must(canonicalBefore === canonicalAfter && getAllCalls === 0, "canonical mutation or full history read");
    return { fixtures: results, canonicalUnchanged: true, boundedPages: true, fullHistoryReads: getAllCalls, syntheticOnly: true };
  } finally { await db.destroy(); }
}

await runBrowserHarness("progress-benchmark", async ({ client, origin, report }) => {
  await client.send("Page.navigate", { url: origin + "/" });
  await waitExpression(client, "document.documentElement.dataset.appReady === 'true'", "production application");
  await evaluate(client, "(" + seedPracticeFixture.toString() + ")()");
  let eventIndex = client.events.length;
  const progressOutput = setInterval(() => {
    const events = client.events.slice(eventIndex); eventIndex = client.events.length;
    for (const event of events) if (event.method === "Runtime.consoleAPICalled" && event.params.args[0]?.value === "progress-scale-checkpoint")
      console.log("Progress scale: " + event.params.args[1]?.value);
  }, 1000);
  try {
    report.checks.scale = await evaluate(client, "(" + progressScaleWorkflow.toString() + ")()", 900000);
  } catch (error) {
    try { report.checks.scaleCheckpoint = await evaluate(client, "globalThis.progressScaleCheckpoint", 5000); } catch {}
    throw error;
  } finally { clearInterval(progressOutput); }
});
