// Evaluated in the isolated production origin by the dependency-free CDP harness.
export async function seedVersionOne() {
  const { createDemoData } = await import('/src/data/seed.js');
  const { validatePack } = await import('/src/data/packValidation.js');
  const { projectCanonicalNode } = await import('/src/domain/canonicalValidation.js');
  const { GRAPH_STORES: CURRENT_GRAPH_STORES } = await import('/src/data/storeCatalog.js');
  const { CURATION_STORES } = await import('/src/domain/curationContracts.js');
  const GRAPH_STORES = CURRENT_GRAPH_STORES.filter(name => !CURATION_STORES.includes(name));
  if (GRAPH_STORES.length !== 10) throw new Error('Version-1 fixture requires its original ten stores.');
  const { canonicalJson, sha256 } = await import('/src/domain/dictionaryValidation.js');
  const demo = createDemoData();
  const portable = Object.fromEntries(['nodes','edges','scaffolds','collections','profiles','sources','generatedInfusions'].map(name => [name, demo[name] ?? []]));
  portable.nodes = portable.nodes.map(projectCanonicalNode);
  const { validation, ...pack } = validatePack({ schemaVersion: 'context-lexicon.pack/1.0', ...portable });
  const data = Object.fromEntries(GRAPH_STORES.map(name => [name, pack[name] ?? demo[name] ?? []]));
  data.settings.push({ id: 'fixture:preexisting-setting', value: { intact: true } });
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open('context-lexicon', 1);
    request.onupgradeneeded = () => {
      for (const name of GRAPH_STORES) {
        const store = request.result.createObjectStore(name, { keyPath: 'id' });
        for (const key of name === 'nodes' ? ['normalizedLabel','kind','status'] : name === 'edges' ? ['sourceNodeId','targetNodeId','relationType'] : []) store.createIndex(key, key);
      }
    };
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => { const transaction = database.transaction(GRAPH_STORES, 'readwrite'); transaction.oncomplete = resolve; transaction.onabort = () => reject(transaction.error);
    for (const name of GRAPH_STORES) for (const record of data[name]) transaction.objectStore(name).put(record); });
  const version = database.version; database.close();
  return { version, counts: Object.fromEntries(GRAPH_STORES.map(name => [name, data[name].length])),
    records: Object.fromEntries(await Promise.all(GRAPH_STORES.map(async name => [name, await Promise.all(data[name].map(async record => ({ id: record.id, hash: await sha256(canonicalJson(record)) })))]))) };
}
export async function foundationWorkflow() {
  const app = globalThis.contextLexicon, graph = app.repository, db = graph.database, dictionary = graph.dictionary;
  const { canonicalJson, sha256 } = await import('/src/domain/dictionaryValidation.js');
  const { PERSONAL_BACKUP_STORES, ALL_TRANSACTIONAL_STORES, FOUNDATION_INDEXES } = await import('/src/data/storeCatalog.js');
  const { validatePersonalBackup, validateGlossaryPack, PersonalDataService } = await import('/src/data/personalBackup.js');
  const { BrowserDatabase } = await import('/src/data/db.js');
  const { LexiconRepository } = await import('/src/data/repository.js');
  const must = (condition, label) => { if (!condition) throw new Error('Foundation assertion: ' + label); };
  const checks = {};
  const connection = await db.open(); must(connection.version === 6 && connection.objectStoreNames.length === 36, 'exact schema and store count');
  const schemaTransaction = connection.transaction(PERSONAL_BACKUP_STORES);
  let indexCount = 0;
  for (const [name, indexes] of Object.entries(FOUNDATION_INDEXES)) for (const expected of indexes) {
    const actual = schemaTransaction.objectStore(name).index(expected.name); indexCount++;
    must(canonicalJson(actual.keyPath) === canonicalJson(expected.keyPath) && actual.unique === expected.unique && actual.multiEntry === expected.multiEntry, 'index definition');
  }
  checks.schema = { databaseVersion: connection.version, stores: connection.objectStoreNames.length, indexes: indexCount, migration: (await graph.personal.inventory()).migration.status };
  const timestamp = '2026-09-07T12:00:00.000Z';
  const capture = { schemaVersion: 'context-lexicon.capture/1.0', captureId: 'browser:foundation-capture', inputMode: 'terms', source: { kind: 'synthetic', title: null, reference: null, capturedAt: timestamp },
    defaults: { language: 'en', entryKindHint: 'concept', personalTags: ['foundation'], selfLevel: 3, sourceContextExportAllowed: false }, items: [{ itemId: 'item:one', term: 'Foundation browser fixture' }] };
  const nodesBefore = await db.count('nodes');
  const staged = await dictionary.createCaptureBatch(capture); must(await db.count('nodes') === nodesBefore, 'capture must only stage');
  const eventCount = await db.count('activityEvents'); await dictionary.createCaptureBatch(capture); must(await db.count('activityEvents') === eventCount, 'capture delivery replay');
  await dictionary.analyzeCaptureIdentity(staged.items[0].id);
  const item = await dictionary.updateCaptureIdentityDecision(staged.items[0].id, { action: 'create', operationId: 'browser:identity' });
  const job = await dictionary.createDefinitionJob({ captureItemIds: [item.id], operationId: 'browser:definition-job' });
  const result = { schemaVersion: 'context-lexicon.definition-result/1.0', jobId: job.jobId, provider: { kind: 'manual', name: 'synthetic fixture', model: 'none' }, generatedAt: timestamp, missingItemIds: [], items: job.items.map(item => ({ itemId: item.itemId, nodeId: item.nodeId, glossaryEntryId: item.glossaryEntryId, canonicalLabel: item.canonicalLabel, language: item.language,
    proposal: { shortDefinition: '<img src=x onerror="throw 1"> stays inert.', standardDefinition: 'A deterministic browser acceptance fixture.', technicalDefinition: '', whyItMatters: '', examples: [], nonExamples: [], commonMisconceptions: [], commonConfusions: [], prerequisiteSuggestions: [], relatedSuggestions: [], personalTagSuggestions: [], canonicalTagSuggestions: [], confidence: 0.8, ambiguityNotes: [] } })) };
  const imported = await dictionary.importDefinitionResult(job.jobId, result); must(imported.proposalIds.length === 1 && await db.count('definitionVersions') === 0, 'untrusted proposals remain staged');
  const nodeBefore = canonicalJson(await db.get('nodes', item.nodeId)), edgesBefore = await db.count('edges');
  dictionary.inject = stage => { if (stage === 'definition-created') throw new Error('injected acceptance failure'); };
  let failed = false; try { await dictionary.applyDefinitionProposalDecision(imported.proposalIds[0], { action: 'accept', makePreferred: true, operationId: 'browser:accept' }); } catch { failed = true; }
  must(failed && await db.count('definitionVersions') === 0, 'acceptance rollback'); dictionary.inject = () => {};
  const accepted = await dictionary.applyDefinitionProposalDecision(imported.proposalIds[0], { action: 'accept', makePreferred: true, operationId: 'browser:accept' });
  const acceptedEvents = await db.count('activityEvents');
  const replayed = await dictionary.applyDefinitionProposalDecision(imported.proposalIds[0], { action: 'accept', makePreferred: true, operationId: 'browser:accept' });
  must(replayed.replayed && await db.count('definitionVersions') === 1 && await db.count('activityEvents') === acceptedEvents, 'immutable replay');
  must(canonicalJson(await db.get('nodes', item.nodeId)) === nodeBefore && await db.count('edges') === edgesBefore, 'definitions preserve canonical topology');
  must((await graph.learning.getLearningState('learner:default', item.nodeId)).evidenceStatus === 'untested', 'no tested familiarity');
  checks.lifecycle = { captureStaging: true, deliveryReplay: true, identity: true, jobResult: true, acceptanceRollback: true, immutableAcceptance: true, acceptanceReplay: true, graphPreserved: true, untested: true };
  const glossary = await graph.personal.exportGlossaryPack(); validateGlossaryPack(glossary);
  const backup = await graph.personal.exportPersonalBackup(); await validatePersonalBackup(backup);
  const pack = await graph.exportPack(); must(PERSONAL_BACKUP_STORES.every(name => !Object.hasOwn(pack, name)), 'graph pack excludes personal stores');
  const snapshot = await graph.getSnapshot(); must(PERSONAL_BACKUP_STORES.every(name => !Object.hasOwn(snapshot, name)) && snapshot.settings.every(record => !record.id.startsWith('dictionary:')), 'graph snapshot exclusion');
  const targetDb = new BrowserDatabase('foundation:restore-target'), target = new LexiconRepository(targetDb);
  try {
    await targetDb.open(); await targetDb.bulkPut('nodes', await db.getAll('nodes'));
    await target.personal.commitGlossaryPackImport(await target.personal.planGlossaryPackImport(glossary));
    const reGlossary = await target.personal.exportGlossaryPack(); must(canonicalJson(reGlossary.definitionVersions) === canonicalJson(glossary.definitionVersions), 'glossary roundtrip');
    await target.personal.commitPersonalBackupRestore(await target.personal.planPersonalBackupRestore(backup));
    const reBackup = await target.personal.exportPersonalBackup(); must(canonicalJson(reBackup.data) === canonicalJson(backup.data), 'personal roundtrip');
    const rePlan = await target.personal.planPersonalBackupRestore(backup); must((await target.personal.commitPersonalBackupRestore(rePlan)).replayed, 'restore replay');
    await targetDb.clear('nodes');
    const blocked = await target.personal.planPersonalBackupRestore(backup); must(blocked.blocking, 'incompatible graph preview');
    let denied = false; try { await target.personal.commitPersonalBackupRestore(blocked); } catch (error) { denied = error.code === 'DICT_BACKUP_INCOMPATIBLE_GRAPH'; } must(denied, 'incompatible graph commit');
  } finally { await targetDb.destroy(); }
  checks.portability = { glossaryRoundTrip: true, personalRoundTrip: true, restoreReplay: true, incompatibleGraphBlocked: true, graphPackExclusion: true, snapshotExclusion: true };
  const personalDigest = async () => sha256(canonicalJson((await graph.personal.exportPersonalBackup()).data));
  const originalDigest = await personalDigest();
  const empty = { schemaVersion: 'context-lexicon.pack/1.0', nodes: [], edges: [], scaffolds: [], collections: [], profiles: [], sources: [], generatedInfusions: [] };
  graph.packRecoverySnapshot = Object.fromEntries(Object.keys(snapshot).map(name => [name, []]));
  for (const operation of [() => graph.deleteNode(item.nodeId), () => graph.replaceFromPack(empty), () => graph.resetDemo(), () => graph.restoreLastPackRecovery()]) {
    let blocked = false; try { await operation(); } catch (error) { blocked = error.code === 'DICT_IMPACT_ORPHAN_RISK'; }
    must(blocked && await personalDigest() === originalDigest && Boolean(await db.get('nodes', item.nodeId)), 'destructive reference guard');
  }
  graph.packRecoverySnapshot = null;
  const graphCount = await db.count('nodes'), definitionCount = await db.count('definitionVersions');
  const { plan } = await graph.resets.planReset('clear-personal-familiarity');
  await graph.resets.commitReset(plan, plan.confirmation);
  must(await db.count('learningStates') === 0 && await db.count('nodes') === graphCount && await db.count('definitionVersions') === definitionCount, 'reset isolation');
  checks.safety = { deleteNode: true, graphReplace: true, demonstrationRestore: true, graphRecovery: true, resetIsolation: true };
  globalThis.foundationFixture = { backup, glossary, item, empty, originalDigest };
  await app.reload(false);
  return checks;
}

export async function migrationFailureWorkflow() {
  const { BrowserDatabase, DATABASE_VERSION } = await import('/src/data/db.js');
  const { GRAPH_STORES: CURRENT_GRAPH_STORES } = await import('/src/data/storeCatalog.js');
  const { CURATION_STORES } = await import('/src/domain/curationContracts.js');
  const GRAPH_STORES = CURRENT_GRAPH_STORES.filter(name => !CURATION_STORES.includes(name));
  const { FOUNDATION_MIGRATION_KEY } = await import('/src/data/migrations/indexedDbV2.js');
  const openV1 = name => new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => { for (const store of GRAPH_STORES) request.result.createObjectStore(store, {keyPath:'id'}); request.transaction.objectStore('settings').put({id:'sentinel',value:'synthetic existing setting'}); };
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  const must = (condition, label) => { if (!condition) throw new Error('Migration assertion: ' + label); };
  const result = {};
  for (const stage of ['store','index','schema-marker']) {
    const name = 'foundation:upgrade-abort:' + stage, previous = await openV1(name); previous.close();
    const db = new BrowserDatabase(name, { upgradeInjection: current => { if (current === stage) throw new Error('synthetic schema abort'); } });
    try {
      let aborted = false; try { await db.open(); } catch (error) { aborted = error.code === 'DICT_MIGRATION_ABORTED'; }
      const old = await openV1(name); must(aborted && old.version === 1 && old.objectStoreNames.length === GRAPH_STORES.length, 'schema transaction rollback'); old.close();
      db.options.upgradeInjection = () => {}; await db.initializeFoundation(); must((await db.get('settings','sentinel')).value === 'synthetic existing setting', 'upgrade retry preservation');
      result[stage] = { versionRolledBack:1, retryVersion:DATABASE_VERSION, recordPreserved:true };
    } finally { await db.destroy(); }
  }
  const blockedName = 'foundation:blocked-upgrade', held = await openV1(blockedName), blockedDb = new BrowserDatabase(blockedName);
  try {
    let denied = false; try { await blockedDb.open(); } catch (error) { denied = error.code === 'DICT_MIGRATION_BLOCKED' && /Close other Context Lexicon/.test(error.message); }
    must(denied, 'blocked upgrade guidance'); held.close(); await blockedDb.initializeFoundation();
    must((await blockedDb.get('settings','sentinel')).value === 'synthetic existing setting', 'blocked retry preservation'); result.blocked = { actionable:true, retry:true };
  } finally { held.close(); await blockedDb.destroy(); }
  const postDb = new BrowserDatabase('foundation:post-open-failure', { dataInjection: stage => { if (stage === 'post-open-complete') throw new Error('synthetic post-open abort'); } });
  try {
    let failed = false; try { await postDb.initializeFoundation(); } catch (error) { failed = error.code === 'DICT_MIGRATION_POST_OPEN_FAILED'; }
    const marker = await postDb.get('settings',FOUNDATION_MIGRATION_KEY);
    must(failed && (await postDb.open()).version === DATABASE_VERSION && marker.status === 'failed', 'post-open schema remains committed');
    postDb.options.dataInjection = () => {}; const complete = await postDb.initializeFoundation(); must(complete.attempts === 2 && complete.status === 'complete', 'post-open retry');
    result.postOpen = { versionRetained:DATABASE_VERSION, failedMarker:true, retryAttempts:2 };
  } finally { await postDb.destroy(); }

  // A real v2 database must only gain indexes: preserve all existing records and
  // its completed v2 marker, even when the version-change transaction aborts.
  const { LEGACY_PERSONAL_BACKUP_STORES, FOUNDATION_INDEXES } = await import('/src/data/storeCatalog.js');
  const V2_STORES = [...GRAPH_STORES, ...LEGACY_PERSONAL_BACKUP_STORES];
  must(V2_STORES.length === 19, 'exact version-2 fixture catalog');
  const v2Name = 'dictionary:view-index-upgrade';
  const markerV2 = { id: FOUNDATION_MIGRATION_KEY, migrationId: 'indexeddb-personal-dictionary-foundation', fromVersion: 1, toVersion: 2, storageSchemaVersion: 'context-lexicon.storage/2.0', status: 'complete', attempts: 1, schemaCommittedAt: '2026-09-01T00:00:00.000Z', completedAt: '2026-09-01T00:00:00.000Z', errorCode: null };
  const previousV2 = await new Promise((resolve, reject) => {
    const request = indexedDB.open(v2Name, 2);
    request.onupgradeneeded = () => {
      for (const name of V2_STORES) {
        const store = request.result.createObjectStore(name, { keyPath: 'id' });
        for (const index of FOUNDATION_INDEXES[name] ?? []) if (!(name === 'captureItems' && index.name === 'nodePage') && index.name !== 'ambiguityPage') store.createIndex(index.name, index.keyPath, {unique:index.unique, multiEntry:index.multiEntry});
        store.put({id:'sentinel:'+name, untouched:name});
      }
      request.transaction.objectStore('settings').put(markerV2);
      request.transaction.objectStore('captureItems').put({id:'query:capture',nodeId:'query:node',createdAt:'2026-09-01T00:00:00.000Z'});
      request.transaction.objectStore('definitionProposals').put({id:'query:proposal',nodeId:'query:node',reviewStatus:'pending-review',payload:{ambiguityNotes:['Synthetic ambiguity']}});
    };
    request.onsuccess=()=>resolve(request.result); request.onerror=()=>reject(request.error);
  });
  previousV2.close();
  const v3 = new BrowserDatabase(v2Name, {upgradeInjection:stage=>{if(stage==='dictionary-view-index')throw new Error('synthetic index failure');}});
  try {
    let aborted=false;try{await v3.open();}catch(error){aborted=error.code==='DICT_MIGRATION_ABORTED';}
    const retained=await new Promise((resolve,reject)=>{const request=indexedDB.open(v2Name,2);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
    must(aborted && retained.version===2 && !retained.transaction('captureItems').objectStore('captureItems').indexNames.contains('nodePage'),'v2 index upgrade abort');retained.close();
    v3.options.upgradeInjection=()=>{};await v3.initializeFoundation();
    must((await v3.open()).version===DATABASE_VERSION,'v3 retry version');
    for(const name of V2_STORES)must((await v3.get(name,'sentinel:'+name)).untouched===name,'v2 record preservation');
    must(JSON.stringify(await v3.get('settings',FOUNDATION_MIGRATION_KEY))===JSON.stringify(markerV2),'v2 marker not rewritten');
    must((await v3.page('captureItems',{index:'nodePage',prefix:['query:node'],limit:1})).records[0]?.id==='query:capture','capture index populated');
    must((await v3.page('definitionProposals',{index:'ambiguityPage',lower:['query:node','pending-review',1],upper:['query:node','pending-review',[]],limit:1})).records[0]?.id==='query:proposal','array-length ambiguity index populated');
    result.indexOnlyV3={fromVersion:2,toVersion:DATABASE_VERSION,viewIndexVersion:3,previousStoreCount:19,rollback:true,allRecordsPreserved:true,foundationMarkerPreserved:true,indexQueries:true};
  } finally {await v3.destroy();}
  return result;
}
