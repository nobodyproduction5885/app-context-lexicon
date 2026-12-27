export async function foundationScaleWorkflow() {
  const { BrowserDatabase } = await import('/src/data/db.js');
  const { LexiconRepository } = await import('/src/data/repository.js');
  const { createDemoData } = await import('/src/data/seed.js');
  const { ALL_TRANSACTIONAL_STORES, PERSONAL_BACKUP_STORES, deriveGlossaryIndexes } = await import('/src/data/storeCatalog.js');
  const { validatePersonalBackup } = await import('/src/data/personalBackup.js');
  const { BACKUP_LIMITS } = await import('/src/domain/dictionaryContracts.js');
  const { canonicalJson, sha256 } = await import('/src/domain/dictionaryValidation.js');
  const { analyzePersonalImpactInTransaction } = await import('/src/domain/personalDataImpact.js');
  const { deriveLexicalFeatures } = await import('/src/domain/normalize.js');
  const db = new BrowserDatabase('foundation:scale'), targetDb = new BrowserDatabase('foundation:scale-restore');
  const repository = new LexiconRepository(db), target = new LexiconRepository(targetDb);
  const timings = {}, memory = {}, timestamp = '2026-09-07T12:00:00.000Z', padding = n => String(n).padStart(6, '0');
  const must = (condition, label) => { if (!condition) throw new Error('Scale assertion: ' + label); };
  const measure = async (name, operation) => { globalThis.foundationScaleProgress = { phase: name, completed: false }; const start = performance.now(); const result = await operation(); timings[name] = Math.round(performance.now() - start); memory[name] = performance.memory?.usedJSHeapSize ?? null; globalThis.foundationScaleProgress = { phase: name, completed: true, elapsedMs: timings[name] }; return result; };
  let setupYields = 0;
  try {
    await db.open(); await targetDb.open();
    const demo = createDemoData(), nodeTemplate = demo.nodes[0], edgeTemplate = demo.edges[0];
    const data = Object.fromEntries(ALL_TRANSACTIONAL_STORES.map(store => [store, []]));
    for (let i = 0; i < 25_000; i++) { const label = 'scale term ' + padding(i); data.nodes.push({ ...nodeTemplate, id: 'scale:node:' + padding(i), canonicalLabel: label, normalizedLabel: label, description: '', sourceIds: [], tags: [], metadata: {}, features: deriveLexicalFeatures(label), createdAt: timestamp, updatedAt: timestamp }); }
    for (let i = 0; i < 100_000; i++) data.edges.push({ ...edgeTemplate, id: 'scale:edge:' + padding(i), sourceNodeId: data.nodes[i % 25_000].id,
      targetNodeId: data.nodes[(i % 25_000 + Math.floor(i / 25_000) + 1) % 25_000].id, sourceIds: [], metadata: {}, createdAt: timestamp, updatedAt: timestamp });
    const profile = { schemaVersion: 'context-lexicon.learner-profile/1.0', id: 'learner:default', displayName: 'Synthetic scale learner', status: 'active', isDefault: true, createdAt: timestamp, updatedAt: timestamp }; data.learnerProfiles.push(profile);
    for (let i = 0; i < 10_000; i++) {
      const id = 'scale:entry:' + padding(i), versionId = 'scale:definition:' + padding(i), node = data.nodes[i];
      data.glossaryEntries.push(deriveGlossaryIndexes({ schemaVersion: 'context-lexicon.glossary-entry/1.0', id, nodeId: node.id, language: 'en', preferredDefinitionVersionId: versionId, status: 'active', personalTags: i % 2 ? [] : ['scale'], favorite: i % 2 === 0, createdAt: timestamp, updatedAt: timestamp }, node.canonicalLabel));
      data.definitionVersions.push({ schemaVersion: 'context-lexicon.definition-version/1.0', id: versionId, glossaryEntryId: id, nodeId: node.id, language: 'en', versionNumber: 1,
        shortDefinition: 'A deterministic synthetic definition.', standardDefinition: 'This reference fixture measures accepted-definition portability without personal content.', technicalDefinition: '', whyItMatters: '', examples: [], nonExamples: [], commonMisconceptions: [], commonConfusions: [], prerequisiteNodeIds: [], relatedNodeIds: [], unresolvedSuggestions: [], sourceMetadata: [], confidence: 0.8,
        provenance: { jobId: null, itemId: null, promptVersion: 'context-lexicon.definition-prompt/1.0', resultSchemaVersion: 'context-lexicon.definition-result/1.0', provider: { kind: 'imported', name: 'synthetic fixture', model: 'none' }, generatedAt: timestamp, acceptedBy: profile.id, sourceContextIncluded: false }, supersedesId: null, status: 'accepted', createdAt: timestamp });
      data.learningStates.push({ schemaVersion: 'context-lexicon.learning-state/1.0', id: 'scale:state:' + padding(i), learnerProfileId: profile.id, nodeId: node.id, selfLevel: i % 6, evidenceStatus: 'untested', scoringVersion: 'context-lexicon.initial-self-assessment/1.0', updatedAt: timestamp });
    }
    data.captureBatches.push({ schemaVersion: 'context-lexicon.capture-batch/1.0', id: 'scale:batch', externalId: 'scale:delivery', deliveryHash: '0'.repeat(64), inputMode: 'terms', source: { kind: 'synthetic', title: null, reference: null, capturedAt: timestamp }, defaults: { language: 'en', entryKindHint: 'concept', personalTags: [], selfLevel: null, sourceContextExportAllowed: false }, rawText: null, status: 'open', itemCount: 5000, createdAt: timestamp, updatedAt: timestamp });
    for (let i = 0; i < 5000; i++) data.captureItems.push({ schemaVersion: 'context-lexicon.capture-item/1.0', id: 'scale:capture:' + padding(i), externalId: 'scale:item:' + padding(i), batchId: 'scale:batch', rawCandidate: 'Synthetic ' + padding(i), normalizedCandidate: 'synthetic ' + padding(i), entryKindHint: 'concept', language: 'en', nodeId: null, glossaryEntryId: null, identityStatus: 'captured', processingStatus: 'captured', personalTags: [], sourceReference: null, surroundingContext: null, sourceContextExportAllowed: false, initialSelfLevel: null, createdAt: timestamp, updatedAt: timestamp });
    for (let i = 0; i < 100_000; i++) data.activityEvents.push({ schemaVersion: 'context-lexicon.activity-event/1.0', id: 'scale:event:' + padding(i), eventType: 'self_level_selected', learnerProfileId: profile.id, nodeId: data.nodes[i % 25_000].id, entityType: 'learning-state', entityId: 'historical:state:' + padding(i), correlationId: 'scale:operation:' + padding(i), idempotencyKey: 'scale:event:' + padding(i), occurredAt: timestamp, recordedAt: timestamp, payload: { count: 1, selfLevel: i % 6, previousSelfLevel: null, decision: null } });
    await measure('seed', async () => {
      for (const [store, records] of Object.entries(data)) for (let offset = 0; offset < records.length; offset += 1000) {
        await db.runTransaction([store], tx => Promise.all(records.slice(offset, offset + 1000).map(record => tx.add(store, record))));
        if (store === 'nodes') await targetDb.runTransaction([store], tx => Promise.all(records.slice(offset, offset + 1000).map(record => tx.add(store, record))));
        await new Promise(resolve => setTimeout(resolve, 0)); setupYields++;
      }
    });
    const counts = Object.fromEntries(await Promise.all(ALL_TRANSACTIONAL_STORES.map(async store => [store, await db.count(store)])));
    const cursorDescriptor = Object.getOwnPropertyDescriptor(IDBCursorWithValue.prototype, 'value'), originalGetAll = IDBObjectStore.prototype.getAll;
    let cursorReads = 0, highVolumeGetAll = 0;
    IDBObjectStore.prototype.getAll = function(...args) { if (PERSONAL_BACKUP_STORES.includes(this.name)) { highVolumeGetAll++; throw new Error('Unbounded personal-store read'); } return originalGetAll.apply(this, args); };
    Object.defineProperty(IDBCursorWithValue.prototype, 'value', { ...cursorDescriptor, get() { cursorReads++; return cursorDescriptor.get.call(this); } });
    const queries = {};
    try {
      for (const [name, run] of [ ['dictionaryFirst', () => repository.dictionary.getDictionaryPage()], ['dictionaryFavorite', () => repository.dictionary.getDictionaryPage({favorite:true})], ['captures', () => repository.dictionary.getCapturePage()], ['events', () => repository.learning.getActivityEventPage()] ]) {
        cursorReads = 0; const page = await measure(name, run); must(page.records.length === 50 && cursorReads === 50, name + ' bounded reads'); queries[name] = { returned: page.records.length, cursorReads };
        if (name === 'dictionaryFirst') { cursorReads = 0; const next = await measure('dictionaryNext', () => repository.dictionary.getDictionaryPage({ cursor: page.nextCursor })); must(next.records.length === 50 && cursorReads === 50 && new Set([...page.records,...next.records].map(record=>record.id)).size===100, 'later page'); queries.dictionaryNext={ returned:next.records.length,cursorReads }; }
      }
      const snapshot = await measure('graphSnapshot', () => repository.getSnapshot()); must(snapshot.nodes.length === 25_000 && snapshot.edges.length === 100_000 && !Object.hasOwn(snapshot,'activityEvents') && highVolumeGetAll === 0, 'graph snapshot exclusion');
    } finally { Object.defineProperty(IDBCursorWithValue.prototype, 'value', cursorDescriptor); IDBObjectStore.prototype.getAll = originalGetAll; }
    await measure('migration', () => db.initializeFoundation());
    const impact = await measure('impact', () => db.runTransaction(ALL_TRANSACTIONAL_STORES, tx => analyzePersonalImpactInTransaction(tx, data.nodes.map(node=>node.id)), {mode:'readonly'}));
    must(!impact.blocking && impact.summary.preservedExactId >= 100_000, 'full-reference impact');
    const backup = await measure('export', () => repository.personal.exportPersonalBackup());
    const bytes = new TextEncoder().encode(JSON.stringify(backup)).byteLength;
    must(bytes <= BACKUP_LIMITS.maximumBytes && backup.data.activityEvents.length === 100_000, 'supported complete backup');
    await measure('validate', () => validatePersonalBackup(backup));
    const plan = await measure('restorePlan', () => target.personal.planPersonalBackupRestore(backup)); must(!plan.blocking, 'compatible scale restore');
    await measure('restoreCommit', () => target.personal.commitPersonalBackupRestore(plan));
    const reexport = await measure('reexport', () => target.personal.exportPersonalBackup());
    const hash = await sha256(canonicalJson(backup.data)); must(hash === await sha256(canonicalJson(reexport.data)), 'scale reexport identity');
    return { counts, queries, highVolumeGetAll, backupBytes: bytes, supportedLimits: BACKUP_LIMITS, dataHash: hash, timingsMs: timings, sampledHeapBytes: memory,
      observedHeapMaximumBytes: Math.max(...Object.values(memory).filter(Number.isFinite)), heapMeasurement: 'Chromium JS heap samples at completed phase boundaries; not an OS peak-memory measurement', setupYields, atomicRestore: true, roundTrip: true };
  } finally { await db.destroy(); await targetDb.destroy(); }
}
