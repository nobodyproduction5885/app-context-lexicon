// Synthetic production-browser benchmark; all storage belongs to the disposable harness origin.
export async function inboxDictionaryScaleWorkflow() {
  const app = globalThis.contextLexicon, db = app.repository.database, dictionary = app.repository.dictionary;
  const { DictionaryViewRepository } = await import('/src/data/dictionaryViewRepository.js');
  const { ALL_TRANSACTIONAL_STORES, PERSONAL_BACKUP_STORES, deriveGlossaryIndexes } = await import('/src/data/storeCatalog.js');
  const { deriveLexicalFeatures } = await import('/src/domain/normalize.js');
  const { reconcileDefinitionResult } = await import('/src/domain/definitionJobs.js');
  const { canonicalJson, sha256 } = await import('/src/domain/dictionaryValidation.js');
  const { renderInbox } = await import('/src/features/inbox.js');
  const { renderDictionary } = await import('/src/features/dictionary.js');
  const must = (condition, message) => { if (!condition) throw new Error('Inbox/Dictionary scale: ' + message); };
  const stamp = new Date().toISOString(), pad = i => String(i).padStart(6, '0');
  const timings = {}, budgets = { dictionaryFirst: 3000, dictionaryNext: 3000, dictionarySparse: 3000, inboxFirst: 3000, repeatAnalysis25k: 5000, validate1000: 5000, import1000: 15000, inboxRender: 3000, dictionaryRender: 3000 };
  let heartbeatTicks = 0;
  const heartbeat = setInterval(() => heartbeatTicks++, 10), longTasks = [];
  const observer = new PerformanceObserver(list => longTasks.push(...list.getEntries().map(entry => ({ duration: Math.round(entry.duration), startTime: Math.round(entry.startTime) }))));
  observer.observe({ type: 'longtask', buffered: false });
  const measure = async (name, operation) => { const started = performance.now(); const value = await operation(); timings[name] = Math.round(performance.now() - started); must(!budgets[name] || timings[name] <= budgets[name], name + ' exceeded its documented reference budget'); return value; };
  const data = Object.fromEntries(ALL_TRANSACTIONAL_STORES.map(name => [name, []]));
  const template = app.snapshot.nodes[0];
  for (let i = 0; i < 25000; i++) {
    const label = 'Scale term ' + pad(i);
    data.nodes.push({ ...template, id: 'scale:node:' + pad(i), canonicalLabel: label, normalizedLabel: label.toLowerCase(), kind: 'concept', language: 'en', description: '', tags: i % 5 ? [] : ['canonical-scale'], sourceIds: [], metadata: {}, features: deriveLexicalFeatures(label), createdAt: stamp, updatedAt: stamp });
  }
  data.learnerProfiles.push({ schemaVersion:'context-lexicon.learner-profile/1.0', id:'learner:default', displayName:'Synthetic scale learner', status:'active', isDefault:true, createdAt:stamp, updatedAt:stamp });
  for (let i = 0; i < 10000; i++) {
    const node = data.nodes[i];
    data.glossaryEntries.push(deriveGlossaryIndexes({ schemaVersion:'context-lexicon.glossary-entry/1.0', id:'scale:entry:'+pad(i), nodeId:node.id, language:'en', preferredDefinitionVersionId:null, status:'active', personalTags:i%4?[]:['scale'], favorite:i%2===0, createdAt:stamp, updatedAt:stamp }, node.canonicalLabel));
    data.learningStates.push({ schemaVersion:'context-lexicon.learning-state/1.0', id:'scale:state:'+pad(i), learnerProfileId:'learner:default', nodeId:node.id, selfLevel:i%6, evidenceStatus:'untested', scoringVersion:'context-lexicon.initial-self-assessment/1.0', updatedAt:stamp });
  }
  data.captureBatches.push({ schemaVersion:'context-lexicon.capture-batch/1.0', id:'scale:batch', externalId:'scale:delivery', deliveryHash:'0'.repeat(64), inputMode:'terms', source:{kind:'synthetic',title:null,reference:null,capturedAt:stamp}, defaults:{language:'en',entryKindHint:'concept',personalTags:[],selfLevel:null,sourceContextExportAllowed:false}, rawText:null,status:'open',itemCount:6000,createdAt:stamp,updatedAt:stamp });
  for(let i=0;i<6000;i++) data.captureItems.push({ schemaVersion:'context-lexicon.capture-item/1.0',id:'scale:capture:'+pad(i),externalId:'scale:item:'+pad(i),batchId:'scale:batch',rawCandidate:data.nodes[i].canonicalLabel,normalizedCandidate:data.nodes[i].normalizedLabel,entryKindHint:'concept',language:'en',nodeId:i<1000?data.nodes[i].id:null,glossaryEntryId:i<1000?data.glossaryEntries[i].id:null,identityStatus:i<1000?'linked-to-existing-node':'captured',processingStatus:i<1000?'ready-to-define':'captured',personalTags:[],sourceReference:null,surroundingContext:null,sourceContextExportAllowed:false,initialSelfLevel:null,createdAt:stamp,updatedAt:stamp });
  await measure('seed', async () => {
    await db.runTransaction(ALL_TRANSACTIONAL_STORES, async tx => { for(const store of ALL_TRANSACTIONAL_STORES) if(store!=='settings') await tx.clear(store); });
    for(const [store, records] of Object.entries(data)) for(let offset=0;offset<records.length;offset+=500) {
      await db.runTransaction([store], tx => Promise.all(records.slice(offset,offset+500).map(record=>tx.put(store,record))));
      await new Promise(resolve=>setTimeout(resolve,0));
    }
  });
  const originalGetAll = IDBObjectStore.prototype.getAll, descriptor = Object.getOwnPropertyDescriptor(IDBCursorWithValue.prototype,'value');
  let highVolumeGetAll=0, cursorReads=0;
  IDBObjectStore.prototype.getAll=function(...args){if(PERSONAL_BACKUP_STORES.includes(this.name)){highVolumeGetAll++;throw new Error('Unbounded personal-store getAll');}return originalGetAll.apply(this,args);};
  Object.defineProperty(IDBCursorWithValue.prototype,'value',{...descriptor,get(){cursorReads++;return descriptor.get.call(this);}});
  try {
    const view = new DictionaryViewRepository(db), queries = {};
    cursorReads=0;const first=await measure('dictionaryFirst',()=>view.getPage());queries.first={returned:first.records.length,glossaryScanned:first.scanned,cursorReads};must(first.records.length===50 && first.scanned===50,'first Dictionary page');
    cursorReads=0;const next=await measure('dictionaryNext',()=>view.getPage({cursor:first.nextCursor}));queries.next={returned:next.records.length,glossaryScanned:next.scanned,cursorReads};must(new Set([...first.records,...next.records].map(item=>item.entry.id)).size===100,'Dictionary continuation omits or duplicates records');
    cursorReads=0;const sparse=await measure('dictionarySparse',()=>view.getPage({canonicalTag:'absent',selfLevel:0}));queries.sparse={returned:sparse.records.length,glossaryScanned:sparse.scanned,cursorReads};must(sparse.records.length===0 && sparse.scanned===250 && sparse.nextCursor,'bounded sparse continuation');
    cursorReads=0;const inbox=await measure('inboxFirst',()=>dictionary.getCapturePage({status:'captured'}));queries.inbox={returned:inbox.records.length,cursorReads};must(inbox.records.length===50 && cursorReads===50,'5k pending Inbox page');
    let cursor=null, seen=new Set(), pageCount=0;
    await measure('dictionaryCompletePagination',async()=>{do{const page=await view.getPage({limit:250,cursor});for(const item of page.records){must(!seen.has(item.entry.id),'duplicate stable-ID page entry');seen.add(item.entry.id);}cursor=page.nextCursor;pageCount++;}while(cursor);});
    must(seen.size===10000,'Dictionary pagination omitted entries');queries.complete={entries:seen.size,pages:pageCount};
    const nodesBefore=await db.count('nodes'), edgesBefore=await db.count('edges');
    const analysis=await measure('repeatAnalysis25k',()=>dictionary.analyzeCaptureIdentity(data.captureItems[1000].id));
    must(analysis.conflicts.some(conflict=>conflict.existingNodeIds.includes(data.nodes[1000].id)),'25k-node exact identity suggestion');
    must((await db.get('captureItems',data.captureItems[1000].id)).nodeId===null && await db.count('nodes')===nodesBefore,'analysis auto-linked equal labels');
    const repeat={nodes:nodesBefore,expensiveComparisons:analysis.duplicateAnalysis.expensiveComparisons,maximumComparisonsPerCandidate:analysis.duplicateAnalysis.maximumComparisonsPerCandidate,explicitIdentityRequired:true};
    must(repeat.expensiveComparisons<=160,'duplicate analysis comparison cap');
    const job=await measure('job1000',()=>dictionary.createDefinitionJob({captureItemIds:data.captureItems.slice(0,1000).map(item=>item.id),operationId:'scale:job'}));
    const proposal={shortDefinition:'Synthetic scale definition.',standardDefinition:'A synthetic definition used for a deterministic bounded result benchmark.',technicalDefinition:'',whyItMatters:'',examples:[],nonExamples:[],commonMisconceptions:[],commonConfusions:[],prerequisiteSuggestions:[],relatedSuggestions:[],personalTagSuggestions:[],canonicalTagSuggestions:[],confidence:0.8,ambiguityNotes:[]};
    const result={schemaVersion:'context-lexicon.definition-result/1.0',jobId:job.jobId,provider:{kind:'manual',name:'synthetic benchmark',model:'none'},generatedAt:stamp,missingItemIds:job.items.slice(995).map(item=>item.itemId),items:job.items.slice(0,995).map((item,i)=>({itemId:item.itemId,nodeId:item.nodeId,glossaryEntryId:item.glossaryEntryId,canonicalLabel:item.canonicalLabel,language:item.language,proposal:{...proposal,examples:i>=990?Array(6).fill('Synthetic example'):[]}}))};
    const completeResult={...result,missingItemIds:[],items:job.items.map(item=>({itemId:item.itemId,nodeId:item.nodeId,glossaryEntryId:item.glossaryEntryId,canonicalLabel:item.canonicalLabel,language:item.language,proposal}))};
    const completeValidation=await measure('validate1000',()=>reconcileDefinitionResult(job,completeResult));must(completeValidation.valid.length===1000,'complete 1000-item result');
    const reconciled=await measure('validatePartial1000',()=>reconcileDefinitionResult(job,result));
    const classifications=Object.fromEntries(['valid','repairable','missing'].map(name=>[name,reconciled.classifications.filter(item=>item.classification===name).length]));
    must(classifications.valid===990 && classifications.repairable===5 && classifications.missing===5,'1000-item partial classifications');
    const hostile=structuredClone(result);hostile.items[0].nodeId=job.items[1].nodeId;must(reconcileDefinitionResult(job,hostile).classifications.some(item=>item.itemId===job.items[0].itemId && item.classification==='rejected'),'substituted identity');
    const wrongJob=structuredClone(result);wrongJob.jobId='unrelated-job';let denied=false;try{reconcileDefinitionResult(job,wrongJob);}catch(error){denied=error.code==='DICT_REFERENCE_JOB_MISMATCH';}must(denied,'wrong job rejected');
    const nodeHash=await sha256(canonicalJson(data.nodes));
    const staged=await measure('import1000',()=>dictionary.importDefinitionResult(job.jobId,result));
    must(staged.proposalIds.length===990 && await db.count('definitionVersions')===0 && await db.count('nodes')===nodesBefore && await db.count('edges')===edgesBefore,'result directly mutated graph or accepted knowledge');
    const storedNodes=await db.getAll('nodes');must(await sha256(canonicalJson(storedNodes.sort((a,b)=>a.id.localeCompare(b.id))))===nodeHash,'result changed canonical node content');
    await app.reload(false);app.state.inboxLastResult={...staged,jobId:job.jobId};app.state.inboxProposalFilter='pending-review';app.state.inboxStatusFilter='captured';
    const container=document.querySelector('#workspace');
    await measure('inboxRender',()=>renderInbox(container,app));
    must(container.querySelectorAll('[data-proposal-card]').length===25 && container.querySelector('[data-inbox-action="proposals-next"]'),'1k result UI is not paginated');
    await measure('dictionaryRender',()=>renderDictionary(container,app));
    must(container.querySelectorAll('[data-dictionary-node]').length===50,'10k Dictionary UI page size');
    await new Promise(resolve=>setTimeout(resolve,100));
    must(highVolumeGetAll===0 && heartbeatTicks>0,'bounded store access and event-loop heartbeat');
    return {fixtures:{glossaryEntries:10000,pendingCaptures:5000,jobItems:1000,canonicalNodes:25000},queries,repeat,result:{completeValid:completeValidation.valid.length,classifications,staged:staged.proposalIds.length,maximumDiagnostics:reconciled.diagnostics.length,identityReconciled:true,noGraphMutation:true,reviewPageLimit:25},timingsMs:timings,referenceBudgetsMs:budgets,highVolumeGetAll,heartbeatTicks,longTasks,maximumObservedLongTaskMs:Math.max(0,...longTasks.map(task=>task.duration)),heapBytes:performance.memory?.usedJSHeapSize??null};
  } finally {IDBObjectStore.prototype.getAll=originalGetAll;Object.defineProperty(IDBCursorWithValue.prototype,'value',descriptor);clearInterval(heartbeat);observer.disconnect();}
}
