import { runBrowserHarness, evaluate, waitExpression } from "./dictionary-browser-harness.mjs";
export async function progressMigrationWorkflow() {
  const { BrowserDatabase, DATABASE_VERSION } = await import("/src/data/db.js");
  const { ALL_TRANSACTIONAL_STORES } = await import("/src/data/storeCatalog.js");
  const { PROGRESS_STORES, PROGRESS_SOURCE_INDEXES, PROGRESS_INDEXES } = await import("/src/data/progressStoreCatalog.js");
  const { canonicalJson, sha256 } = await import("/src/domain/dictionaryValidation.js");
  const base = contextLexicon.repository.database, current = await base.open();
  const names = ALL_TRANSACTIONAL_STORES.filter(name => !PROGRESS_STORES.includes(name)), records = {}, indexes = {};
  const schema = current.transaction(names);
  for (const name of names) {
    const store = schema.objectStore(name);
    indexes[name] = [...store.indexNames].filter(id => !(PROGRESS_SOURCE_INDEXES[name] ?? []).some(i => i.name === id)).map(id => {
      const index = store.index(id); return { name: id, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
    });
  }
  for (const name of names) records[name] = await base.getAll(name);
  const expected = await sha256(canonicalJson(records)), results = [];
  for (const stage of [null, "progress-store", "progress-index", "progress-source-index", "progress-schema-ready", "blocked"]) {
    const name = "progress-v5-" + (stage ?? "success") + "-" + Date.now();
    const previous = await new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 5);
      request.onupgradeneeded = () => { for (const n of names) { const store = request.result.createObjectStore(n, { keyPath: "id" }); for (const index of indexes[n]) store.createIndex(index.name, index.keyPath, index); } };
      request.onerror = () => reject(request.error); request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = previous.transaction(names, "readwrite");
      for (const n of names) for (const record of records[n]) tx.objectStore(n).add(record);
      tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
    });
    if (stage !== "blocked") previous.close();
    const upgraded = new BrowserDatabase(name, { upgradeInjection: point => { if (point === stage) throw new Error("synthetic Progress schema interruption"); } });
    try {
      if (stage) {
        let code; try { await upgraded.open(); } catch (error) { code = error.code; }
        if (code !== (stage === "blocked" ? "DICT_MIGRATION_BLOCKED" : "DICT_MIGRATION_ABORTED")) throw new Error("Progress migration failed to reject " + stage);
        previous.close();
        const original = await new Promise((resolve, reject) => { const req = indexedDB.open(name); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
        if (original.version !== 5 || original.objectStoreNames.length !== 28) throw new Error("Interrupted Progress migration changed version 5.");
        original.close(); upgraded.options.upgradeInjection = () => {};
      }
      const connection = await upgraded.open(), after = {};
      if (connection.version !== DATABASE_VERSION || connection.objectStoreNames.length !== ALL_TRANSACTIONAL_STORES.length) throw new Error("Progress migration inventory mismatch.");
      for (const n of names) after[n] = await upgraded.getAll(n);
      if (await sha256(canonicalJson(after)) !== expected) throw new Error("Progress migration changed preexisting records.");
      const tx = connection.transaction(PROGRESS_STORES);
      const inspected = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error ?? new Error("Progress index inspection aborted."));
      });
      try {
        for (const [n, definitions] of Object.entries(PROGRESS_INDEXES)) for (const definition of definitions) {
          const index = tx.objectStore(n).index(definition.name);
          if (canonicalJson(index.keyPath) !== canonicalJson(definition.keyPath) || index.unique !== definition.unique) throw new Error("Progress index mismatch.");
        }
      } finally { await inspected; } // Close only after the read-only inspection releases its connection.
      results.push({ stage: stage ?? "success", from: 5, to: 6, previousStores: 28, newStores: 8, unchangedHash: expected, preserved: true });
    } finally {
      previous.close();
      try { await upgraded.destroy(); }
      catch (error) { throw new Error(`Progress migration ${stage ?? "success"} cleanup failed: ${error.message}`, { cause: error }); }
    }
  }
  return results;
}
export async function progressPersistenceWorkflow(diagnosticWorkflow, comparisonWorkflow, qualityWorkflow, timeWorkflow) {
  const { BrowserDatabase } = await import("/src/data/db.js");
  const { DictionaryRepository } = await import("/src/data/dictionaryRepository.js");
  const { PracticeRepository } = await import("/src/data/practiceRepository.js");
  const { ProgressRepository } = await import("/src/data/progressRepository.js");
  const { PersonalDataService } = await import("/src/data/personalBackup.js");
  const { canonicalJson } = await import("/src/domain/dictionaryValidation.js");
  const assert = (condition, label) => { if (!condition) throw new Error("Progress IndexedDB assertion: " + label); };
  assert(contextLexicon.repository.progress instanceof ProgressRepository, "application repository exposes the local Progress boundary");
  const name = "progress-persistence-" + Date.now(), db = new BrowserDatabase(name);
  const restoredDb = new BrowserDatabase(name + "-restore");
  const tiedDbs = [new BrowserDatabase(name + "-tie-a"), new BrowserDatabase(name + "-tie-b")];
  let time = Date.parse("2026-09-30T10:00:00.000Z");
  const clock = () => new Date(time).toISOString();
  let progress = new ProgressRepository(db, { clock });
  const dictionary = new DictionaryRepository(db, { clock }), practice = new PracticeRepository(db, { clock });
  const ready = async (repo, id) => { let job = await repo.startRebuild({ id }); while (job.status === "building") job = await repo.advanceRebuild(id, { limit: 2 }); assert(job.status === "ready", "complete rebuild"); return job; };
  try {
    const batch = await dictionary.createCaptureBatch({ schemaVersion: "context-lexicon.capture/1.0", captureId: "progress-browser", inputMode: "terms",
      source: { kind: "synthetic", title: null, reference: null, capturedAt: clock() }, defaults: { language: "en", entryKindHint: "concept", personalTags: [], selfLevel: 3, sourceContextExportAllowed: false },
      items: [{ itemId: "item:1", term: "PRIVATE_PROGRESS_TERM" }] });
    await dictionary.analyzeCaptureIdentity(batch.items[0].id);
    const item = await dictionary.updateCaptureIdentityDecision(batch.items[0].id, { action: "create", operationId: "progress-identity" });
    const job = await dictionary.createDefinitionJob({ captureItemIds: [item.id], operationId: "progress-definition" }), supplied = job.items[0];
    const imported = await dictionary.importDefinitionResult(job.jobId, { schemaVersion: "context-lexicon.definition-result/1.0", jobId: job.jobId, provider: { kind: "manual", name: "synthetic", model: "fixture" }, generatedAt: clock(), missingItemIds: [],
      items: [{ itemId: supplied.itemId, nodeId: supplied.nodeId, glossaryEntryId: supplied.glossaryEntryId, canonicalLabel: supplied.canonicalLabel, language: supplied.language,
        proposal: { shortDefinition: "PRIVATE_DEFINITION", standardDefinition: "PRIVATE_STANDARD", technicalDefinition: "", whyItMatters: "", examples: [], nonExamples: [], commonMisconceptions: [], commonConfusions: [], prerequisiteSuggestions: [], relatedSuggestions: [], personalTagSuggestions: [], canonicalTagSuggestions: [], confidence: 1, ambiguityNotes: [] } }] });
    await dictionary.applyDefinitionProposalDecision(imported.proposalIds[0], { action: "accept", makePreferred: true, operationId: "progress-accept" });
    for (let i = 0; i < 5; i++) {
      const qjob = await practice.createQuestionJob({ id: "job:" + i, nodeIds: [item.nodeId], modes: ["applied-scenario"] }), source = qjob.items[0];
      const question = { schemaVersion: "context-lexicon.practice-question/1.0", id: "q:" + i, version: 1, nodeId: source.nodeId, sourceDefinitionVersionId: source.sourceDefinitionVersionId,
        mode: "applied-scenario", prompt: "PRIVATE_QUESTION", options: [{ id: "yes", kind: "choice", label: "PRIVATE_OPTION" }, { id: "no", kind: "choice", label: "PRIVATE_OTHER" }],
        correctOptionIds: ["yes"], difficulty: 0.5, qualityConfidence: 1, provenance: { kind: "manual-llm" }, status: "proposed", interaction: "single" };
      const staged = await practice.importQuestionResult(qjob.id, { schemaVersion: "context-lexicon.question-result/1.0", jobId: qjob.id, provider: "fixture", model: "fixture", generatedAt: clock(), missingItemIds: [],
        items: [{ itemId: source.itemId, nodeId: source.nodeId, sourceDefinitionVersionId: source.sourceDefinitionVersionId, question }] });
      await practice.reviewProposal(staged.proposalIds[0], "accept");
    }
    let session = await practice.createSession({ id: "session:progress", size: 5, seed: "progress" });
    for (let i = 0; i < 5; i++) {
      time += 2000;
      session = (await practice.commitAnswer({ sessionId: session.id, expectedIndex: i, expectedRevision: session.revision, id: "answer:" + i, action: "answer", selectedOptionIds: ["yes"], confidence: null })).session;
    }
    time += 10000;
    const tieStores = ["nodes", "edges", "glossaryEntries", "definitionVersions", "captureItems", "learnerProfiles", "learningStates", "practiceSessions", "practiceAnswers", "practiceProjections", "questionBank", "activityEvents"];
    const tieRecords = {};
    for (const store of tieStores) tieRecords[store] = await db.getAll(store);
    for (const answer of tieRecords.practiceAnswers) if (answer.id === "answer:1") answer.answeredAt = "2026-09-30T10:00:02.000Z";
    for (const event of tieRecords.activityEvents) if (event.eventType === "practice_answered" && event.entityId === "answer:1") event.occurredAt = event.recordedAt = "2026-09-30T10:00:02.000Z";
    const tiedHeads = [];
    for (let i = 0; i < tiedDbs.length; i++) {
      await tiedDbs[i].runTransaction(tieStores, async tx => { for (const store of tieStores) for (const record of tieRecords[store]) await tx.add(store, record); });
      const tiedRepo = new ProgressRepository(tiedDbs[i], { clock }), id = "rebuild:" + (i + 1);
      await ready(tiedRepo, id); tiedHeads.push(await tiedRepo.promoteRebuild(id));
    }
    assert(canonicalJson(tiedHeads[0].summary) === canonicalJson(tiedHeads[1].summary) && tiedHeads[0].summary.xp.total === 15, "equal-time source order independent of generation identity");
    const graphBefore = canonicalJson({ nodes: await db.getAll("nodes"), edges: await db.getAll("edges") });
    await progress.startRebuild({ id: "resumable" }); await progress.advanceRebuild("resumable", { limit: 1 });
    db.close();
    progress = new ProgressRepository(new BrowserDatabase(name), { clock });
    assert((await progress.getRebuild("resumable")).processed === 1, "persisted checkpoint after connection close");
    let state = await progress.getRebuild("resumable");
    while (state.status === "building") state = await progress.advanceRebuild("resumable", { limit: 2 });
    assert((await progress.getSummary()).status === "missing" && await db.count("xpLedger") === 0, "partial work never active");
    const head = await progress.promoteRebuild("resumable");
    assert(head.summary.xp.total === 20 && head.summary.practice.answers === 5, "materialized summary");
    const earned = canonicalJson((await db.getAll("xpLedger")).sort((a, b) => a.id.localeCompare(b.id)));
    await ready(progress, "failed-promotion");
    progress.inject = stage => { if (stage === "promote-head") throw new Error("synthetic atomic promotion failure"); };
    let failed = false; try { await progress.promoteRebuild("failed-promotion"); } catch { failed = true; }
    assert(failed && (await progress.getSummary()).summary.xp.total === 20, "atomic promotion rollback");
    progress.inject = () => {}; await progress.cancelRebuild("failed-promotion");
    await ready(progress, "replay"); await progress.promoteRebuild("replay");
    assert(canonicalJson((await db.getAll("xpLedger")).sort((a, b) => a.id.localeCompare(b.id))) === earned, "immutable reward replay");
    const backup = await new PersonalDataService(db, { clock }).exportPersonalBackup();
    assert(backup.schemaVersion === "context-lexicon.personal-backup/5.0" && !backup.data.progressRows, "portable source and rewards only");
    await restoredDb.bulkPut("nodes", await db.getAll("nodes"));
    const service = new PersonalDataService(restoredDb, { clock });
    await service.commitPersonalBackupRestore(await service.planPersonalBackupRestore(backup));
    const receiver = new ProgressRepository(restoredDb, { clock }); await ready(receiver, "restored"); await receiver.promoteRebuild("restored");
    assert((await receiver.getSummary()).summary.xp.total === 20, "restored rewards unchanged");
    const exported = JSON.stringify(await progress.exportRedactedProgress());
    assert(!exported.includes("PRIVATE_") && !exported.includes("answer:") && !exported.includes(item.nodeId), "aggregate-only export");
    const diagnostics = await diagnosticWorkflow(db, clock());
    const comparisons = await comparisonWorkflow(db, clock());
    const quality = await qualityWorkflow(db, clock());
    const timePreview = await timeWorkflow(db, clock());
    const plan = await progress.planAnalyticsReset("learner:default", { operationId: "reset:progress" });
    await progress.commitAnalyticsReset(plan, plan.confirmation);
    time += 2000; await ready(progress, "reset-rebuild"); await progress.promoteRebuild("reset-rebuild");
    assert((await progress.getSummary()).summary.xp.total === 0 && await db.count("practiceAnswers") === 5, "analytics-only reset");
    assert(canonicalJson({ nodes: await db.getAll("nodes"), edges: await db.getAll("edges") }) === graphBefore, "canonical topology unchanged");
    progress.database.close();
    return { indexedDB: true, resumable: true, equalTimeDeterministic: true, partialNeverActive: true, atomicRollback: true, immutableReplay: true, backupVersion: "5.0", restoredXp: 20, aggregateOnly: true, resetPreservedEvidence: true, canonicalUnchanged: true, diagnostics, comparisons, quality, timePreview };
  } finally { progress.database.close(); await db.destroy(); await restoredDb.destroy(); for (const tied of tiedDbs) await tied.destroy(); }
}
export async function progressDiagnosticPersistenceWorkflow(source, generatedAt) {
  const { BrowserDatabase } = await import("/src/data/db.js");
  const { ProgressRepository } = await import("/src/data/progressRepository.js");
  const { ALL_TRANSACTIONAL_STORES, deriveGlossaryIndexes } = await import("/src/data/storeCatalog.js");
  const { PROGRESS_STORES } = await import("/src/data/progressStoreCatalog.js");
  const { deriveProgressDiagnostics } = await import("/src/domain/progressDiagnostics.js");
  const { eligibleCaptureKey } = await import("/src/domain/progressMetrics.js");
  const { validateProgressStore, PROGRESS_REBUILD_LIMIT } = await import("/src/domain/progressPersistenceContracts.js");
  const { canonicalJson, sha256 } = await import("/src/domain/dictionaryValidation.js");
  const assert = (ok, label) => { if (!ok) throw new Error("Progress diagnostic IndexedDB assertion: " + label); };
  const equal = (actual, expected, label) => assert(canonicalJson(actual) === canonicalJson(expected), label);
  const rejects = async (action, expected) => {
    let code; try { await action(); } catch (error) { code = error.code; }
    assert(code === expected, "expected " + expected + ", received " + code);
  };
  const sourceStores = ALL_TRANSACTIONAL_STORES.filter(name => !PROGRESS_STORES.includes(name));
  const snapshot = async database => {
    const result = {};
    for (const name of sourceStores) result[name] = await database.getAll(name);
    return result;
  };
  const seed = await snapshot(source), db = new BrowserDatabase("progress-diagnostics-" + Date.now());
  const clock = () => generatedAt, repo = new ProgressRepository(db, { clock });
  const startAt = "2026-09-30T10:00:02.000Z", endAt = "2026-09-30T10:00:08.000Z";
  const at = offset => new Date(Date.parse(startAt) + offset).toISOString();
  const template = seed.captureItems[0];
  const capture = (id, timestamp, changes = {}) => ({ ...template, id, externalId: id, createdAt: timestamp, updatedAt: timestamp,
    rawCandidate: "PRIVATE_RAW_TERM_" + id, normalizedCandidate: "private_normalized_term_" + id,
    surroundingContext: "PRIVATE_SOURCE_CONTEXT", ...changes });
  seed.captureItems.push(
    capture("diagnostic:before", at(-1)), capture("diagnostic:start", startAt),
    capture("diagnostic:end", endAt), capture("diagnostic:after", at(6001)),
    capture("diagnostic:missing-before", at(-1), { normalizedCandidate: "" }),
    capture("diagnostic:missing-inside", at(1), { normalizedCandidate: "   " }),
    capture("diagnostic:missing-end", endAt, { normalizedCandidate: "" }),
    capture("diagnostic:rejected", at(2), { identityStatus: "rejected", processingStatus: "rejected", nodeId: null, glossaryEntryId: null })
  );
  const entry = seed.glossaryEntries[0], node = seed.nodes.find(value => value.id === entry.nodeId);
  entry.personalTags = ["diagnostic personal tag"];
  node.tags = ["diagnostic canonical tag"];
  seed.glossaryEntries[0] = deriveGlossaryIndexes(entry, node.canonicalLabel);
  seed.nodes.push({ ...node, id: "diagnostic:domain", kind: "domain", canonicalLabel: "Diagnostic domain", normalizedLabel: "diagnostic domain", tags: [] });
  for (let i = 0; i < 2; i++) seed.edges.push({ id: "diagnostic:edge:" + i, sourceNodeId: node.id, targetNodeId: "diagnostic:domain",
    relationType: "IN_DOMAIN", status: "accepted", confidence: 1, weight: 1, sourceIds: [], createdAt: generatedAt, updatedAt: generatedAt });
  const request = { schemaVersion: "context-lexicon.progress-diagnostic-request/1.0", learnerProfileId: "learner:default",
    startAt, endAt, minimumCalibrationSamples: 5, testedEvidenceThreshold: "tested", readinessTargetLevel: 3, freshnessThreshold: 0.7,
    dimensions: ["capture-cohort", "capture-source", "personal-tag", "canonical-tag", "domain", "practice-mode"] };
  const generationRows = id => db.page("progressRows", { index: "generationKind", prefix: [id], limit: 250 });
  const ready = async id => {
    let job = await repo.startRebuild({ id });
    while (job.status === "building") job = await repo.advanceRebuild(id, { limit: 2 });
    assert(job.status === "ready", "fresh diagnostic generation ready"); return job;
  };
  let guard = false, rawSourceReads = 0, fullStoreReads = 0, queryPages = 0, maximumPageVisits = 0;
  const run = db.runTransaction.bind(db), reads = new Set();
  db.runTransaction = (names, callback, options) => run(names, tx => {
    if (!guard) return callback(tx);
    const check = name => {
      reads.add(name);
      if (!["progressRows", "progressHeads", "progressPolicies", "progressMeta"].includes(name)) {
        rawSourceReads++; throw new Error("Diagnostic query attempted raw source read: " + name);
      }
    };
    return callback({ ...tx,
      get: (name, key) => { check(name); return tx.get(name, key); },
      getByIndex: (name, index, key) => { check(name); return tx.getByIndex(name, index, key); },
      count: (name, index, key) => { check(name); return tx.count(name, index, key); },
      getAll: name => { fullStoreReads++; throw new Error("Diagnostic query attempted full-store read: " + name); },
      page: async (name, query) => {
        check(name);
        assert(name === "progressRows" && ["generationKind", "generationSource"].includes(query.index) && query.limit <= 250,
          "diagnostic reads use bounded generation indexes");
        const page = await tx.page(name, query); queryPages++; maximumPageVisits = Math.max(maximumPageVisits, page.visited);
        assert(page.visited <= 250, "bounded diagnostic cursor visits"); return page;
      }
    });
  }, options);
  let parityCases = 0;
  const query = async value => { guard = true; try { return await repo.getDiagnostics(value); } finally { guard = false; } };
  const parity = async value => {
    const reference = deriveProgressDiagnostics(await snapshot(db), value), result = await query(value);
    assert(result.status === "ready", "diagnostic generation available");
    equal(result.diagnostics, reference, "exact raw/materialized diagnostic parity for " + value.startAt + " / " + value.endAt);
    parityCases++; return result.diagnostics;
  };
  try {
    await db.runTransaction(sourceStores, async tx => {
      // Replace the new database's migration marker with the fixture's exact source state.
      for (const name of sourceStores) await tx.clear(name);
      for (const name of sourceStores) for (const value of seed[name]) {
        try { await tx.add(name, value); }
        catch (error) { throw new Error("Diagnostic fixture seed failed in " + name + ": " + error.name, { cause: error }); }
      }
    });
    const sourcesBefore = await sha256(canonicalJson(await snapshot(db)));
    await ready("diagnostic:fresh");
    equal(await query(request), { status: "missing", diagnostics: null }, "unpromoted diagnostics never exposed");
    const head = await repo.promoteRebuild("diagnostic:fresh");
    const completeRows = (await generationRows(head.generationId)).records;
    assert(!((await generationRows(head.generationId)).nextCursor) && completeRows.length < PROGRESS_REBUILD_LIMIT, "fixture rows within unchanged cleanup limit");
    const diagnosticRows = completeRows.filter(row => row.kind.startsWith("diagnostic-") || row.kind === "answer-source");
    for (const kind of ["diagnostic-capture", "diagnostic-capture-missing", "diagnostic-entry", "diagnostic-node-practice", "diagnostic-meta", "answer-source"])
      assert(diagnosticRows.some(row => row.kind === kind), "materialized " + kind);
    const serialized = JSON.stringify(diagnosticRows);
    const forbidden = new Set(["rawCandidate", "normalizedCandidate", "canonicalLabel", "shortDefinition", "standardDefinition", "technicalDefinition",
      "selectedOptionIds", "correctOptionIds", "optionIds", "prompt", "options", "surroundingContext", "sourceContext", "sourceReference", "rawText"]);
    const inspect = value => { if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) { assert(!forbidden.has(key), "no private field " + key); inspect(child); } };
    inspect(diagnosticRows);
    assert(!/PRIVATE_|private_normalized_term_|private_progress_term/i.test(serialized), "no private fixture bodies or normalized terms in diagnostic rows");
    for (const answer of seed.practiceAnswers) {
      const saved = diagnosticRows.find(row => row.kind === "answer-source" && row.data.sourceId === answer.id);
      assert(saved.data.repeatSuppressed === Boolean(answer.repeatSuppressed), "optional repeat flag normalized to boolean");
    }
    const narrow = await parity(request);
    assert(narrow.captureCohorts[0].captured === 2 && narrow.captureSources[0].captured === 2, "start capture and rejected capture included; end excluded");
    assert(narrow.practiceModes.reduce((sum, row) => sum + row.answers, 0) === 3, "Practice start included and end excluded");
    assert(narrow.personalTags[0].entries === 1 && narrow.canonicalTags[0].entries === 1 && narrow.domains[0].entries === 1, "group membership counts each entry once");
    assert(narrow.warnings.includes("PROGRESS_DIAGNOSTIC_CAPTURE_IDENTITIES_UNAVAILABLE"), "in-range missing identity warns");
    const excluded = await parity({ ...request, startAt: at(2) });
    assert(!excluded.warnings.includes("PROGRESS_DIAGNOSTIC_CAPTURE_IDENTITIES_UNAVAILABLE"), "missing identities before start and at end do not warn");
    const boundary = await parity({ ...request, startAt: endAt, endAt: at(6001) });
    assert(boundary.captureCohorts[0].captured === 1 && boundary.practiceModes[0].answers === 1, "former end boundary becomes inclusive start");
    const full = await parity({ ...request, startAt: template.createdAt, endAt: generatedAt });
    await parity({ ...request, dimensions: [] });
    const rejectedOnly = await parity({ ...request, startAt: at(2), endAt: at(3) });
    assert(rejectedOnly.captureCohorts[0].captured === 1, "rejected capture retained in diagnostic funnel");
    const primary = new Set(seed.captureItems.filter(item => item.identityStatus !== "rejected" && item.processingStatus !== "rejected").map(eligibleCaptureKey));
    equal(completeRows.filter(row => row.kind === "capture").map(row => row.key).sort(), [...primary].sort(), "rejected capture excluded from primary materialization");
    assert(head.summary.captureToKnowledge.availability === "source-identities-unavailable", "missing identities keep primary ratio unavailable");
    assert(full.calibration.status === "insufficient-data" && full.calibration.direction === "insufficient-data", "small calibration sample has no directional claim");
    await rejects(() => query({ ...request, endAt: new Date(Date.parse(generatedAt) + 1).toISOString() }), "PROGRESS_DIAGNOSTIC_RANGE");

    const activeBefore = canonicalJson({ heads: await db.getAll("progressHeads"), rows: completeRows });
    await repo.startRebuild({ id: "diagnostic:interrupted" });
    await repo.advanceRebuild("diagnostic:interrupted", { limit: 2 });
    const checkpoint = await repo.getRebuild("diagnostic:interrupted"), stagedBefore = await generationRows(checkpoint.id);
    assert(stagedBefore.records.some(row => row.kind.startsWith("diagnostic-")), "interrupted fixture owns diagnostic rows");
    repo.inject = point => { if (point === "rebuild-checkpoint") throw new Error("synthetic diagnostic checkpoint interruption"); };
    let interrupted = false; try { await repo.advanceRebuild(checkpoint.id, { limit: 2 }); } catch (error) { interrupted = error.message.includes("synthetic diagnostic"); }
    repo.inject = () => {};
    assert(interrupted, "checkpoint interruption injected");
    equal(await repo.getRebuild(checkpoint.id), checkpoint, "interrupted checkpoint transaction rolled back");
    equal(await generationRows(checkpoint.id), stagedBefore, "interrupted new diagnostic writes rolled back");
    db.close(); equal(await repo.getRebuild(checkpoint.id), checkpoint, "diagnostic checkpoint survives reconnect");
    await repo.cancelRebuild(checkpoint.id);
    assert((await generationRows(checkpoint.id)).records.length === 0, "interrupted generation cleanup removes every row");
    await ready("diagnostic:cancel-complete");
    const cancelRows = (await generationRows("diagnostic:cancel-complete")).records;
    for (const kind of new Set(diagnosticRows.map(row => row.kind))) assert(cancelRows.some(row => row.kind === kind), "cancellation fixture includes " + kind);
    await repo.cancelRebuild("diagnostic:cancel-complete");
    assert((await generationRows("diagnostic:cancel-complete")).records.length === 0, "complete cancelled generation removes every diagnostic row");
    equal({ heads: await db.getAll("progressHeads"), rows: (await generationRows(head.generationId)).records }, JSON.parse(activeBefore), "interruption and cancellation preserve exact active generation");

    const marker = diagnosticRows.find(row => row.kind === "diagnostic-meta"), answer = diagnosticRows.find(row => row.kind === "answer-source" && row.data.answeredAt === startAt);
    await db.delete("progressRows", marker.id);
    equal(await query(request), { status: "diagnostics-unavailable", diagnostics: null }, "missing completion marker never returns partial results");
    const legacy = { ...answer, data: { sourceId: answer.data.sourceId } };
    equal(validateProgressStore("progressRows", legacy), legacy, "legacy answer row remains valid");
    await db.put("progressRows", legacy);
    equal(await query(request), { status: "diagnostics-unavailable", diagnostics: null }, "legacy generation stays unavailable");
    await db.put("progressRows", marker);
    await rejects(() => query(request), "PROGRESS_DIAGNOSTIC_MATERIALIZATION");
    await rejects(() => query({ ...request, dimensions: [] }), "PROGRESS_DIAGNOSTIC_MATERIALIZATION");
    await db.put("progressRows", answer);
    await parity(request);
    assert(await sha256(canonicalJson(await snapshot(db))) === sourcesBefore, "diagnostics, cancellation and marker tests preserve all source evidence");
    for (const item of seed.captureItems.filter(item => !item.normalizedCandidate.trim())) await db.delete("captureItems", item.id);
    await ready("diagnostic:known-identities");
    const knownHead = await repo.promoteRebuild("diagnostic:known-identities");
    const knownPrimary = new Set(seed.captureItems.filter(item => item.normalizedCandidate.trim() && item.identityStatus !== "rejected" && item.processingStatus !== "rejected").map(eligibleCaptureKey));
    assert(knownHead.summary.captureToKnowledge.availability === "complete" && knownHead.summary.captureToKnowledge.denominator === knownPrimary.size,
      "ready primary denominator excludes rejected captures");
    await parity(request);
    const batch = seed.captureBatches[0];
    await db.put("captureBatches", { ...batch, source: { ...batch.source, kind: "changed-diagnostic-source" } });
    assert((await repo.getSummary()).status === "stale", "capture-batch source change invalidates active Progress");
    equal(await query(request), { status: "stale", diagnostics: null }, "stale diagnostic data is unavailable");
    await db.put("glossaryEntries", { ...seed.glossaryEntries[0], preferredDefinitionVersionId: null });
    await ready("diagnostic:ineligible"); await repo.promoteRebuild("diagnostic:ineligible");
    const ineligible = await parity(request);
    assert(ineligible.captureCohorts.every(row => row.currentlyFresh === 0), "fresh capture knowledge requires preferred-definition Practice eligibility");
    assert(rawSourceReads === 0 && fullStoreReads === 0 && queryPages > 0, "guarded queries never read raw sources or full stores");
    return { indexedDB: true, parityCases, startInclusiveEndExclusive: true, futureRangeRejected: true, missingMarkerUnavailable: true,
      rangeScopedIdentityWarning: true, rejectedFunnelOnly: true, preferredDefinitionEligibility: true, captureBatchInvalidates: true, diagnosticRows: diagnosticRows.length,
      privateBodiesAbsent: true, optionalRepeatFlagNormalized: true, interruptedRollback: true, reconnect: true, cancelledRowsRemoved: true,
      activeGenerationUnchanged: true, legacyRowsValid: true, legacyCannotMasquerade: true, sourcesUnchangedHash: sourcesBefore,
      rawSourceReads, fullStoreReads, queryPages, maximumPageVisits, queryStores: [...reads].sort(), generationRows: completeRows.length, cleanupRowLimit: PROGRESS_REBUILD_LIMIT };
  } finally { await db.destroy(); }
}

export async function progressComparisonPersistenceWorkflow(source, generatedAt) {
  const { BrowserDatabase } = await import("/src/data/db.js");
  const { ProgressRepository } = await import("/src/data/progressRepository.js");
  const { ALL_TRANSACTIONAL_STORES } = await import("/src/data/storeCatalog.js");
  const { PROGRESS_STORES } = await import("/src/data/progressStoreCatalog.js");
  const { deriveProgressComparison } = await import("/src/domain/progressComparisons.js");
  const { validateProgressStore, PROGRESS_REBUILD_LIMIT } = await import("/src/domain/progressPersistenceContracts.js");
  const { canonicalJson, sha256 } = await import("/src/domain/dictionaryValidation.js");
  const assert = (ok, label) => { if (!ok) throw new Error("Progress comparison IndexedDB assertion: " + label); };
  const equal = (actual, expected, label) => assert(canonicalJson(actual) === canonicalJson(expected), label);
  const rejects = async (action, expected) => {
    let code; try { await action(); } catch (error) { code = error.code; }
    assert(code === expected, "expected " + expected + ", received " + code);
  };
  const sourceStores = ALL_TRANSACTIONAL_STORES.filter(name => !PROGRESS_STORES.includes(name));
  const snapshot = async database => {
    const result = {};
    for (const name of sourceStores) result[name] = await database.getAll(name);
    result.xpLedger = await database.getAll("xpLedger");
    return result;
  };
  const seed = {};
  for (const name of sourceStores) seed[name] = await source.getAll(name);
  const db = new BrowserDatabase("progress-comparison-" + Date.now()), repo = new ProgressRepository(db, { clock: () => generatedAt });
  const ready = async id => {
    let job = await repo.startRebuild({ id });
    while (job.status === "building") job = await repo.advanceRebuild(id, { limit: 2 });
    assert(job.status === "ready", "fresh comparison generation ready");
    return repo.promoteRebuild(id);
  };
  const request = {
    schemaVersion: "context-lexicon.progress-comparison-request/1.0",
    learnerProfileId: "learner:default",
    previousStartAt: "2026-09-29T10:00:00.000Z",
    previousEndAt: "2026-09-30T10:00:00.000Z",
    currentStartAt: "2026-09-30T10:00:00.000Z",
    currentEndAt: generatedAt,
    testedEvidenceThreshold: "lightly-tested",
    readinessTargetLevel: 1,
    freshnessThreshold: 0.7,
    dimensions: ["personal-tag", "canonical-tag", "domain"]
  };
  let guard = false, rawSourceReads = 0, fullStoreReads = 0, queryPages = 0, maximumPageVisits = 0;
  const run = db.runTransaction.bind(db), reads = new Set();
  db.runTransaction = (names, callback, options) => run(names, tx => {
    if (!guard) return callback(tx);
    const check = name => {
      reads.add(name);
      if (!["progressRows", "progressHeads", "progressPolicies", "progressMeta", "xpLedger"].includes(name)) {
        rawSourceReads++; throw new Error("Comparison query attempted raw source read: " + name);
      }
    };
    return callback({ ...tx,
      get: (name, key) => { check(name); return tx.get(name, key); },
      getByIndex: (name, index, key) => { check(name); return tx.getByIndex(name, index, key); },
      count: (name, index, key) => { check(name); return tx.count(name, index, key); },
      getAll: name => { fullStoreReads++; throw new Error("Comparison query attempted full-store read: " + name); },
      page: async (name, query) => {
        check(name);
        assert((name === "progressRows" && ["generationKind", "generationSource"].includes(query.index) || name === "xpLedger" && query.index === "learnerTime") &&
          query.limit <= 250, "comparison reads use bounded Progress indexes");
        const page = await tx.page(name, query); queryPages++; maximumPageVisits = Math.max(maximumPageVisits, page.visited);
        assert(page.visited <= 250, "bounded comparison cursor visits"); return page;
      }
    });
  }, options);
  const query = async value => { guard = true; try { return await repo.getComparison(value); } finally { guard = false; } };
  try {
    await db.runTransaction(sourceStores, async tx => {
      for (const name of sourceStores) await tx.clear(name);
      for (const name of sourceStores) for (const value of seed[name]) await tx.add(name, value);
    });
    const sourceHash = await sha256(canonicalJson(Object.fromEntries(sourceStores.map(name => [name, seed[name]]))));
    const head = await ready("comparison:fresh");
    const reference = deriveProgressComparison(await snapshot(db), request);
    const result = await query(request);
    equal(result, { status: "ready", comparison: reference }, "exact raw/materialized comparison parity");
    assert(result.comparison.currentPeriod.practiceAnswers > 0, "comparison fixture lacks current-period Practice evidence");

    const rows = [];
    let cursor = null;
    do {
      const page = await db.page("progressRows", { index: "generationKind", prefix: [head.generationId], limit: 250, cursor });
      rows.push(...page.records); cursor = page.nextCursor;
    } while (cursor);
    assert(rows.length < PROGRESS_REBUILD_LIMIT, "comparison fixture generation exceeds cleanup limit");
    const comparisonRows = rows.filter(row => ["answer-source","diagnostic-entry","comparison-self","comparison-definition","comparison-meta"].includes(row.kind));
    const forbidden = new Set(["selectedOptionIds","correctOptionIds","optionIds","prompt","options","rawCandidate","normalizedCandidate","shortDefinition","standardDefinition","technicalDefinition","surroundingContext","sourceContext","rawText"]);
    const inspect = value => { if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) {
      assert(!forbidden.has(key), "comparison row contains private field " + key); inspect(child);
    }};
    inspect(comparisonRows);
    assert(!/PRIVATE_(QUESTION|OPTION|DEFINITION|PROGRESS_TERM)/.test(JSON.stringify(comparisonRows)), "comparison rows contain private fixture bodies");

    await rejects(() => query({ ...request, currentEndAt: new Date(Date.parse(generatedAt) + 1).toISOString() }), "PROGRESS_COMPARISON_RANGE");
    const marker = comparisonRows.find(row => row.kind === "comparison-meta");
    await db.delete("progressRows", marker.id);
    equal(await query(request), { status: "comparison-unavailable", comparison: null }, "missing comparison marker never returns partial results");

    const answer = comparisonRows.find(row => row.kind === "answer-source");
    const legacy = structuredClone(answer);
    for (const key of ["sessionId","difficulty","qualityConfidence","interaction","optionCount","confidence","scoringVersion"]) delete legacy.data[key];
    equal(validateProgressStore("progressRows", legacy), legacy, "legacy answer source remains schema-valid");
    await db.put("progressRows", legacy);
    equal(await query(request), { status: "comparison-unavailable", comparison: null }, "legacy generation remains unavailable without marker");
    await db.put("progressRows", marker);
    await rejects(() => query(request), "PROGRESS_COMPARISON_MATERIALIZATION");
    await db.put("progressRows", answer);
    equal(await query(request), { status: "ready", comparison: reference }, "restored comparison generation returns exact parity");

    const policy = await repo.planAnalyticsReset("learner:default", { operationId: "comparison:reset" });
    await repo.commitAnalyticsReset(policy, policy.confirmation);
    const resetHead = await ready("comparison:after-reset");
    const resetRequest = { ...request, currentEndAt: resetHead.summary.generatedAt };
    const resetReference = deriveProgressComparison(await snapshot(db), resetRequest);
    const resetResult = await query(resetRequest);
    equal(resetResult, { status: "ready", comparison: resetReference }, "comparison parity after analytics reset");
    assert(resetResult.comparison.currentPeriod.practiceAnswers > 0 && resetResult.comparison.currentPeriod.xp === 0,
      "analytics reset must retain learning evidence without restoring cleared XP");
    const sourceAfter = {};
    for (const name of sourceStores) sourceAfter[name] = await db.getAll(name);
    assert(await sha256(canonicalJson(sourceAfter)) === sourceHash, "comparison workflow changed source evidence");
    assert(rawSourceReads === 0 && fullStoreReads === 0 && queryPages > 0, "comparison queries used raw/full-store reads");
    return {
      indexedDB: true,
      exactParity: true,
      futureRangeRejected: true,
      missingMarkerUnavailable: true,
      legacyRowsValid: true,
      legacyCannotMasquerade: true,
      resetRetainedLearningEvidence: true,
      resetDidNotRestoreXp: true,
      privateBodiesAbsent: true,
      rawSourceReads,
      fullStoreReads,
      queryPages,
      maximumPageVisits,
      queryStores: [...reads].sort(),
      generationRows: rows.length,
      cleanupRowLimit: PROGRESS_REBUILD_LIMIT
    };
  } finally { await db.destroy(); }
}


export async function progressQualityPersistenceWorkflow(source, generatedAt) {
  const { BrowserDatabase } = await import("/src/data/db.js");
  const { ProgressRepository } = await import("/src/data/progressRepository.js");
  const { ALL_TRANSACTIONAL_STORES } = await import("/src/data/storeCatalog.js");
  const { PROGRESS_STORES } = await import("/src/data/progressStoreCatalog.js");
  const { deriveProgressQuality } = await import("/src/domain/progressQuality.js");
  const { validateProgressStore, PROGRESS_REBUILD_LIMIT } = await import("/src/domain/progressPersistenceContracts.js");
  const { canonicalJson, sha256 } = await import("/src/domain/dictionaryValidation.js");
  const assert = (ok, label) => { if (!ok) throw new Error("Progress quality IndexedDB assertion: " + label); };
  const equal = (actual, expected, label) => assert(canonicalJson(actual) === canonicalJson(expected), label);
  const rejects = async (action, expected) => {
    let code; try { await action(); } catch (error) { code = error.code; }
    assert(code === expected, "expected " + expected + ", received " + code);
  };
  const sourceStores = ALL_TRANSACTIONAL_STORES.filter(name => !PROGRESS_STORES.includes(name));
  const snapshot = async database => {
    const result = {};
    for (const name of sourceStores) result[name] = await database.getAll(name);
    return result;
  };
  const seed = await snapshot(source);
  const baseCapture = seed.captureItems[0], baseNode = seed.nodes.find(node => node.id === baseCapture.nodeId);
  const baseEntry = seed.glossaryEntries.find(entry => entry.nodeId === baseCapture.nodeId);
  const baseDefinition = seed.definitionVersions.find(definition => definition.id === baseEntry.preferredDefinitionVersionId);
  const repeatAt = new Date(Date.parse(baseCapture.createdAt) + 1).toISOString();
  seed.captureItems.push({ ...baseCapture, id: "quality:repeat-capture", externalId: "quality:repeat-capture",
    createdAt: repeatAt, updatedAt: repeatAt });
  const prerequisiteNodeId = "quality:prerequisite-node";
  seed.nodes.push({ ...baseNode, id: prerequisiteNodeId, canonicalLabel: "Quality prerequisite", normalizedLabel: "quality prerequisite" });
  baseDefinition.prerequisiteNodeIds = [...new Set([...(baseDefinition.prerequisiteNodeIds ?? []), prerequisiteNodeId])];
  seed.edges.push({ id: "quality:prerequisite-edge", sourceNodeId: prerequisiteNodeId, targetNodeId: baseNode.id,
    relationType: "PREREQUISITE_FOR", status: "accepted", confidence: 1, weight: 1, sourceIds: [],
    createdAt: generatedAt, updatedAt: generatedAt });
  for (let i = 0; i < 250; i++) {
    const sourceNodeId = "quality:paged-prerequisite:" + i;
    seed.nodes.push({ ...baseNode, id: sourceNodeId });
    seed.edges.push({ id: "quality:paged-edge:" + i, sourceNodeId, targetNodeId: baseNode.id,
      relationType: "PREREQUISITE_FOR", status: "accepted", confidence: 1, weight: 1, sourceIds: [],
      createdAt: generatedAt, updatedAt: generatedAt });
  }
  seed.questionBank[0] = { ...seed.questionBank[0], qualityConfidence: 0.6 };

  const db = new BrowserDatabase("progress-quality-" + Date.now()), repo = new ProgressRepository(db, { clock: () => generatedAt });
  const ready = async id => {
    let job = await repo.startRebuild({ id });
    while (job.status === "building") job = await repo.advanceRebuild(id, { limit: 2 });
    assert(job.status === "ready", "fresh quality generation ready");
    return repo.promoteRebuild(id);
  };
  const request = {
    schemaVersion: "context-lexicon.progress-quality-request/1.0",
    learnerProfileId: "learner:default",
    startAt: "2026-09-30T09:00:00.000Z",
    endAt: generatedAt,
    testedEvidenceThreshold: "tested",
    readinessTargetLevel: 3,
    freshnessThreshold: 0.7
  };
  let guard = false, rawSourceReads = 0, fullStoreReads = 0, queryPages = 0, maximumPageVisits = 0;
  const run = db.runTransaction.bind(db), reads = new Set();
  db.runTransaction = (names, callback, options) => run(names, tx => {
    if (!guard) return callback(tx);
    const check = name => {
      reads.add(name);
      if (!["progressRows", "progressHeads", "progressPolicies", "progressMeta"].includes(name)) {
        rawSourceReads++; throw new Error("Quality query attempted raw source read: " + name);
      }
    };
    return callback({ ...tx,
      get: (name, key) => { check(name); return tx.get(name, key); },
      getByIndex: (name, index, key) => { check(name); return tx.getByIndex(name, index, key); },
      count: (name, index, key) => { check(name); return tx.count(name, index, key); },
      getAll: name => { fullStoreReads++; throw new Error("Quality query attempted full-store read: " + name); },
      page: async (name, query) => {
        check(name);
        assert(name === "progressRows" && ["generationKind", "generationSource"].includes(query.index) && query.limit <= 250,
          "quality reads use bounded generation indexes");
        const page = await tx.page(name, query); queryPages++; maximumPageVisits = Math.max(maximumPageVisits, page.visited);
        assert(page.visited <= 250, "bounded quality cursor visits"); return page;
      }
    });
  }, options);
  const query = async value => { guard = true; try { return await repo.getQuality(value); } finally { guard = false; } };
  try {
    await db.runTransaction(sourceStores, async tx => {
      for (const name of sourceStores) await tx.clear(name);
      for (const name of sourceStores) for (const value of seed[name]) await tx.add(name, value);
    });
    const sourceHash = await sha256(canonicalJson(await snapshot(db)));
    const head = await ready("quality:fresh");
    const reference = deriveProgressQuality(await snapshot(db), request);
    equal(await query(request), { status: "ready", quality: reference }, "exact raw/materialized quality parity");
    assert(reference.processing.repeatDeliveries >= 1, "quality fixture exercises repeat-delivery analysis");
    assert(reference.questionReviewCandidates.some(row => row.reasons.includes("low-construction-confidence")),
      "quality fixture exercises question review candidates");
    const prerequisite = reference.prerequisites.find(row => row.prerequisiteNodeId === prerequisiteNodeId && row.dependentNodeId === baseNode.id);
    assert(prerequisite && canonicalJson(prerequisite.sources) === canonicalJson(["definition","graph"]),
      "quality fixture exercises deduplicated prerequisite sources");
    const pagedPrerequisiteRelationships = reference.prerequisites.filter(row => row.dependentNodeId === baseNode.id).length;
    assert(pagedPrerequisiteRelationships >= 251, "quality fixture preserves more than 250 prerequisites sharing a dependent");

    const rows = []; let cursor = null;
    do {
      const page = await db.page("progressRows", { index: "generationKind", prefix: [head.generationId], limit: 250, cursor });
      rows.push(...page.records); cursor = page.nextCursor;
    } while (cursor);
    assert(rows.length < PROGRESS_REBUILD_LIMIT, "quality fixture generation exceeds cleanup limit");
    const qualityRows = rows.filter(row => row.kind.startsWith("quality-") || row.kind === "answer-source" ||
      row.kind === "diagnostic-entry" || row.kind === "comparison-self");
    for (const kind of ["quality-capture","quality-job","quality-proposal","quality-question","quality-prerequisite","quality-meta"])
      assert(qualityRows.some(row => row.kind === kind), "materialized " + kind);
    const forbidden = new Set(["rawCandidate","normalizedCandidate","canonicalLabel","shortDefinition","standardDefinition","technicalDefinition",
      "selectedOptionIds","correctOptionIds","optionIds","prompt","options","surroundingContext","sourceContext","sourceReference","rawText"]);
    const inspect = value => { if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) {
      assert(!forbidden.has(key), "quality row contains private field " + key); inspect(child);
    }};
    inspect(qualityRows);
    assert(!/PRIVATE_|private_progress_term/i.test(JSON.stringify(qualityRows)), "quality rows contain private fixture bodies");

    await rejects(() => query({ ...request, endAt: new Date(Date.parse(generatedAt) + 1).toISOString() }), "PROGRESS_QUALITY_RANGE");
    const marker = qualityRows.find(row => row.kind === "quality-meta");
    await db.delete("progressRows", marker.id);
    equal(await query(request), { status: "quality-unavailable", quality: null }, "missing quality marker never returns partial results");

    const answer = qualityRows.find(row => row.kind === "answer-source");
    const legacy = structuredClone(answer); delete legacy.data.questionId; delete legacy.data.signal;
    equal(validateProgressStore("progressRows", legacy), legacy, "legacy answer source remains schema-valid");
    await db.put("progressRows", legacy);
    equal(await query(request), { status: "quality-unavailable", quality: null }, "legacy generation remains unavailable without marker");
    await db.put("progressRows", marker);
    await rejects(() => query(request), "PROGRESS_QUALITY_MATERIALIZATION");
    const incomplete = structuredClone(answer); delete incomplete.data.optionCount;
    equal(validateProgressStore("progressRows", incomplete), incomplete, "incomplete scoring row remains legacy-storage compatible");
    await db.put("progressRows", incomplete);
    await rejects(() => query(request), "PROGRESS_QUALITY_MATERIALIZATION");
    await db.put("progressRows", answer);
    equal(await query(request), { status: "ready", quality: reference }, "restored quality generation returns exact parity");

    const activeGeneration = head.generationId;
    let staged = await repo.startRebuild({ id: "quality:cancelled" });
    while (staged.status === "building" && !["quality-proposals","quality-questions","answer-index"].includes(staged.stage))
      staged = await repo.advanceRebuild(staged.id, { limit: 2 });
    const stagedRows = await db.page("progressRows", { index: "generationKind", prefix: [staged.id], limit: 250 });
    assert(stagedRows.records.some(row => row.kind.startsWith("quality-")), "pending generation owns quality rows before cancellation");
    await repo.cancelRebuild(staged.id);
    assert((await db.page("progressRows", { index: "generationKind", prefix: [staged.id], limit: 250 })).records.length === 0,
      "cancelled generation removes quality rows");
    assert((await repo.getSummary()).summary && (await db.page("progressHeads", {limit:1})).records[0].generationId === activeGeneration,
      "quality cancellation preserves active generation");

    assert(await sha256(canonicalJson(await snapshot(db))) === sourceHash, "quality queries and cancellation changed source evidence");
    const metaBefore = await db.get("progressMeta", "progress:sources");
    const job = seed.definitionJobs[0];
    await db.put("definitionJobs", { ...job, exportedAt: new Date(Date.parse(job.exportedAt) + 1).toISOString() });
    const metaJob = await db.get("progressMeta", "progress:sources");
    assert(metaJob.revision === metaBefore.revision + 1, "definition job change advances Progress source revision");
    equal(await query(request), { status: "stale", quality: null }, "definition job change stales quality generation");
    await ready("quality:after-job-change");
    assert((await query(request)).status === "ready", "quality generation refreshed before independent proposal invalidation");
    const metaBeforeProposal = await db.get("progressMeta", "progress:sources");
    const proposal = seed.definitionProposals[0], reviewedAt = proposal.reviewedAt ?? proposal.importedAt;
    await db.put("definitionProposals", { ...proposal, reviewedAt: new Date(Date.parse(reviewedAt) + 1).toISOString() });
    const metaProposal = await db.get("progressMeta", "progress:sources");
    assert(metaProposal.revision === metaBeforeProposal.revision + 1, "definition proposal change advances Progress source revision");
    equal(await query(request), { status: "stale", quality: null }, "definition workflow changes stale quality generation");

    assert(rawSourceReads === 0 && fullStoreReads === 0 && queryPages > 0, "quality queries used raw/full-store reads");
    return {
      indexedDB: true, exactParity: true, futureRangeRejected: true, missingMarkerUnavailable: true,
      legacyRowsValid: true, legacyCannotMasquerade: true, incompleteScoringRejected: true, repeatDeliveryExercised: true,
      questionReviewExercised: true, prerequisiteDedupExercised: true, pagedPrerequisiteRelationships, definitionWorkflowInvalidates: true,
      definitionJobsInvalidate: true, definitionProposalsInvalidate: true,
      cancellationRemovedRows: true, activeGenerationUnchanged: true, privateBodiesAbsent: true,
      sourcesUnchangedBeforeInvalidation: true, rawSourceReads, fullStoreReads, queryPages, maximumPageVisits,
      queryStores: [...reads].sort(), generationRows: rows.length, cleanupRowLimit: PROGRESS_REBUILD_LIMIT
    };
  } finally { await db.destroy(); }
}


export async function progressTimePersistenceWorkflow(source, generatedAt) {
  const { BrowserDatabase } = await import("/src/data/db.js");
  const { ProgressRepository } = await import("/src/data/progressRepository.js");
  const { ALL_TRANSACTIONAL_STORES } = await import("/src/data/storeCatalog.js");
  const { PROGRESS_STORES } = await import("/src/data/progressStoreCatalog.js");
  const { deriveProgressTime } = await import("/src/domain/progressTime.js");
  const { validateProgressStore, PROGRESS_REBUILD_LIMIT } = await import("/src/domain/progressPersistenceContracts.js");
  const { canonicalJson, sha256 } = await import("/src/domain/dictionaryValidation.js");
  const assert = (condition, label) => { if (!condition) throw new Error("Progress time IndexedDB assertion: " + label); };
  const equal = (actual, expected, label) => assert(canonicalJson(actual) === canonicalJson(expected), label);
  const rejects = async (action, expected) => {
    let code; try { await action(); } catch (error) { code = error.code; }
    assert(code === expected, "expected " + expected + ", received " + code);
  };
  const stores = ALL_TRANSACTIONAL_STORES.filter(name => !PROGRESS_STORES.includes(name));
  const snapshot = async database => {
    const out = {};
    for (const name of stores) out[name] = await database.getAll(name);
    return out;
  };
  const seed = await snapshot(source);
  const baseAnswer = seed.practiceAnswers.find(a => a.learnerProfileId === "learner:default" && a.outcome !== "skip");
  assert(Boolean(baseAnswer), "Time fixture requires meaningful Practice evidence");
  const concept = seed.nodes.find(node => node.id === baseAnswer.nodeId);
  assert(Boolean(concept), "Time fixture requires the Practice canonical concept");
  let domain = seed.nodes.find(node => node.kind === "domain" && node.status !== "rejected");
  if (!domain) {
    domain = { ...concept, id: "time:fixture-domain", kind: "domain",
      canonicalLabel: "Time fixture domain", normalizedLabel: "time fixture domain" };
    seed.nodes.push(domain);
  }
  seed.edges.push({
    id: "time:fixture-domain-edge", sourceNodeId: concept.id, targetNodeId: domain.id,
    relationType: "IN_DOMAIN", status: "accepted", confidence: 1, weight: 1, sourceIds: [],
    createdAt: generatedAt, updatedAt: generatedAt
  });
  const db = new BrowserDatabase("progress-time-" + Date.now()), repo = new ProgressRepository(db, { clock: () => generatedAt });
  const ready = async id => {
    let job = await repo.startRebuild({ id });
    while (job.status === "building") job = await repo.advanceRebuild(id, { limit: 2 });
    assert(job.status === "ready", "Time preview generation ready");
    return repo.promoteRebuild(id);
  };
  const request = {
    schemaVersion: "context-lexicon.progress-time-request/1.0",
    learnerProfileId: "learner:default", generatedAt, timeZone: "America/Chicago",
    dayBoundaryHour: 4, graceDaysPerRun: 1
  };
  let guard = false, rawSourceReads = 0, fullStoreReads = 0, queryPages = 0, maximumPageVisits = 0;
  const run = db.runTransaction.bind(db), reads = new Set();
  db.runTransaction = (names, callback, options) => run(names, tx => {
    if (!guard) return callback(tx);
    const check = name => {
      reads.add(name);
      if (!["progressRows", "progressHeads", "progressPolicies", "progressMeta"].includes(name)) {
        rawSourceReads++; throw new Error("Time preview query attempted raw source read: " + name);
      }
    };
    return callback({ ...tx,
      get: (name, key) => { check(name); return tx.get(name, key); },
      getByIndex: (name, index, key) => { check(name); return tx.getByIndex(name, index, key); },
      count: (name, index, key) => { check(name); return tx.count(name, index, key); },
      getAll: name => { fullStoreReads++; throw new Error("Time preview query attempted full-store read: " + name); },
      page: async (name, query) => {
        check(name);
        assert(name === "progressRows" && ["generationKind", "generationSource"].includes(query.index) && query.limit <= 250,
          "Time preview reads use bounded Progress generation indexes");
        const result = await tx.page(name, query);
        queryPages++; maximumPageVisits = Math.max(maximumPageVisits, result.visited);
        assert(result.visited <= 250, "Time preview cursor exceeded the page limit");
        return result;
      }
    });
  }, options);
  const query = async value => { guard = true; try { return await repo.getTimePreview(value); } finally { guard = false; } };
  try {
    await db.runTransaction(stores, async tx => {
      for (const name of stores) await tx.clear(name);
      for (const name of stores) for (const record of seed[name]) await tx.add(name, record);
    });
    const sourceHash = await sha256(canonicalJson(await snapshot(db)));
    const head = await ready("time:ready");
    const reference = deriveProgressTime(await snapshot(db), request);
    equal(await query(request), { status: "ready", time: reference }, "Exact raw/materialized time preview parity");
    assert(reference.domainSummary.domains > 0 && reference.domainSummary.withActivity > 0,
      "Time fixture did not exercise domain evidence");

    const rows = []; let cursor = null;
    do {
      const page = await db.page("progressRows", { index:"generationKind", prefix:[head.generationId], limit:250, cursor });
      rows.push(...page.records); cursor = page.nextCursor;
    } while (cursor);
    assert(rows.length < PROGRESS_REBUILD_LIMIT, "Time generation exceeds cleanup limit");
    const timeRows = rows.filter(row => ["time-domain","time-event","time-meta"].includes(row.kind));
    assert(timeRows.some(row => row.kind === "time-domain"), "Time domain membership not materialized");
    assert(timeRows.some(row => row.kind === "time-event"), "Time events not materialized");
    const forbidden = new Set(["normalizedCandidate","rawCandidate","prompt","selectedOptionIds","correctOptionIds",
      "optionIds","shortDefinition","standardDefinition","technicalDefinition","sourceContext","rawText"]);
    const inspect = value => { if (value && typeof value === "object") for (const [key,child] of Object.entries(value)) {
      assert(!forbidden.has(key), "Time materialization contains private body field " + key);
      inspect(child);
    }};
    inspect(timeRows);
    assert(!/PRIVATE_(QUESTION|DEFINITION|PROGRESS_TERM)/.test(JSON.stringify(timeRows)),
      "Time materialization leaked private fixture text");

    await rejects(() => query({ ...request, generatedAt: new Date(Date.parse(generatedAt)+1).toISOString() }),
      "PROGRESS_TIME_RANGE");
    const marker = timeRows.find(row => row.kind === "time-meta");
    await db.delete("progressRows", marker.id);
    equal(await query(request), { status:"time-unavailable", time:null }, "Legacy time generation must fail closed");
    const answer = rows.find(row => row.kind === "answer-source");
    const legacy = structuredClone(answer); delete legacy.data.answeredAt;
    equal(validateProgressStore("progressRows", legacy), legacy, "Legacy answer row remains storage valid");
    await db.put("progressRows", legacy);
    await db.put("progressRows", marker);
    await rejects(() => query(request), "PROGRESS_TIME_MATERIALIZATION");
    await db.put("progressRows", answer);
    equal(await query(request), { status:"ready", time:reference }, "Restored time generation parity");

    let staged = await repo.startRebuild({ id:"time:cancelled" });
    while (staged.status === "building" && staged.stage !== "quality-jobs")
      staged = await repo.advanceRebuild(staged.id, { limit: 2 });
    const stagedDomain = await db.page("progressRows", { index:"generationKind", prefix:[staged.id,"time-domain"], limit:1 });
    assert(stagedDomain.records.length === 1, "Cancelled time fixture must stage domain rows");
    await repo.cancelRebuild(staged.id);
    assert((await db.page("progressRows", { index:"generationKind", prefix:[staged.id], limit:1 })).records.length === 0,
      "Cancellation must remove time rows");
    assert((await db.page("progressHeads", {limit:1})).records[0].generationId === head.generationId,
      "Cancellation must preserve active head");
    assert(await sha256(canonicalJson(await snapshot(db))) === sourceHash,
      "Time preview query/cancellation modified source evidence");
    assert(rawSourceReads === 0 && fullStoreReads === 0 && queryPages > 0,
      "Time preview query used raw or full-store reads");
    return { indexedDB:true, exactParity:true, domainEvidence:true, privateBodiesAbsent:true,
      futureRangeRejected:true, missingMarkerUnavailable:true, legacyRowsValid:true,
      incompleteRowsRejected:true, cancellationRemovedRows:true, activeGenerationUnchanged:true,
      rawSourceReads, fullStoreReads, queryPages, maximumPageVisits,
      queryStores:[...reads].sort(), generationRows:rows.length, cleanupRowLimit:PROGRESS_REBUILD_LIMIT };
  } finally { await db.destroy(); }
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("/progress-persistence.mjs")) {
  await runBrowserHarness("progress-persistence", async ({ client, origin, report }) => {
    await client.send("Page.navigate", { url: origin + "/" });
    await waitExpression(client, "document.documentElement.dataset.appReady === 'true'", "production application");
    report.checks.migration = await evaluate(client, "(" + progressMigrationWorkflow.toString() + ")()");
    report.checks.persistence = await evaluate(client, "(" + progressPersistenceWorkflow.toString() + ")(" + progressDiagnosticPersistenceWorkflow.toString() + "," + progressComparisonPersistenceWorkflow.toString() + "," + progressQualityPersistenceWorkflow.toString() + "," + progressTimePersistenceWorkflow.toString() + ")");
  });
}
