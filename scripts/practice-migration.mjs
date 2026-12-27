export async function practiceMigrationWorkflow() {
 const {BrowserDatabase}=await import("/src/data/db.js");
 const {GRAPH_STORES,LEGACY_PERSONAL_BACKUP_STORES,FOUNDATION_INDEXES}=await import("/src/data/storeCatalog.js");
 const {PRACTICE_INDEXES}=await import("/src/data/practiceStoreCatalog.js");
 const {canonicalJson,sha256}=await import("/src/domain/dictionaryValidation.js");
 const {CURATION_STORES}=await import("/src/domain/curationContracts.js");
 const names=[...GRAPH_STORES.filter(name=>!CURATION_STORES.includes(name)),...LEGACY_PERSONAL_BACKUP_STORES],records={};
 for(const name of names)records[name]=await contextLexicon.repository.database.getAll(name);
 const expected=await sha256(canonicalJson(records)),results=[];
 for(const stage of [null,"practice-store","practice-index"]) {
  const name="practice-v3-migration-"+(stage??"success")+"-"+Date.now();
  const previous=await new Promise((resolve,reject)=>{const request=indexedDB.open(name,3);request.onupgradeneeded=()=>{for(const storeName of names){const store=request.result.createObjectStore(storeName,{keyPath:"id"});for(const idx of FOUNDATION_INDEXES[storeName]??[])store.createIndex(idx.name,idx.keyPath,{unique:idx.unique,multiEntry:idx.multiEntry});}};request.onerror=()=>reject(request.error);request.onsuccess=()=>resolve(request.result);});
  await new Promise((resolve,reject)=>{const tx=previous.transaction(names,"readwrite");for(const storeName of names)for(const record of records[storeName])tx.objectStore(storeName).add(record);tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});previous.close();
  const upgraded=new BrowserDatabase(name,{upgradeInjection:current=>{if(current===stage)throw new Error("synthetic migration interruption");}});
  try {
   if(stage) {let blocked=false;try{await upgraded.open();}catch(error){blocked=error.code==="DICT_MIGRATION_ABORTED";}if(!blocked)throw new Error("Migration injection did not abort");
    const rollback=await new Promise((resolve,reject)=>{const request=indexedDB.open(name);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});if(rollback.version!==3||rollback.objectStoreNames.length!==19)throw new Error("Failed Practice upgrade changed version-3 schema");rollback.close();upgraded.options.upgradeInjection=()=>{};
   }
   const db=await upgraded.open();if(db.version!==6||db.objectStoreNames.length!==36)throw new Error("Cumulative migration did not add Practice, curation and Progress stores");
   const actual={};for(const store of names)actual[store]=await upgraded.getAll(store);if(await sha256(canonicalJson(actual))!==expected)throw new Error("Practice migration changed existing #26/#27 records");
   const tx=db.transaction(Object.keys(PRACTICE_INDEXES));
   const inspected=new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error??new Error("Practice index inspection aborted."));});
   let indexes=0;for(const [store,list] of Object.entries(PRACTICE_INDEXES))for(const expected of list){const index=tx.objectStore(store).index(expected.name);if(canonicalJson(index.keyPath)!==canonicalJson(expected.keyPath)||index.unique!==expected.unique)throw new Error("Practice index mismatch");indexes++;}
   // A close remains pending until this read transaction completes. Deleting
   // sooner can report a blocked disposable database even with no other tab.
   await inspected;
   results.push({stage:stage??"success",preservedAllNineteenStores:true,rollbackRetainedV3:Boolean(stage),retryV6:true,practiceIndexes:indexes});
  } finally {await upgraded.destroy();}
 }
 return results;
}
