// Real IndexedDB v4 -> v5 migration, including abort, blocked-open, and retry.
export async function curationMigrationWorkflow() {
  const { BrowserDatabase } = await import("/src/data/db.js");
  const { ALL_TRANSACTIONAL_STORES } = await import("/src/data/storeCatalog.js");
  const { CURATION_STORES } = await import("/src/domain/curationContracts.js");
  const { PROGRESS_STORES, PROGRESS_SOURCE_INDEXES } = await import("/src/data/progressStoreCatalog.js");
  const { canonicalJson, sha256 } = await import("/src/domain/dictionaryValidation.js");
  const source = contextLexicon.repository.database, names = ALL_TRANSACTIONAL_STORES.filter(name => !CURATION_STORES.includes(name) && !PROGRESS_STORES.includes(name));
  const records = {}, indexes = {}, connection = await source.open();
  const schema = connection.transaction(names);
  for (const name of names) { const store = schema.objectStore(name); indexes[name] = [...store.indexNames].filter(id => !(PROGRESS_SOURCE_INDEXES[name] ?? []).some(entry => entry.name === id)).map(id => { const index = store.index(id); return { name: id, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry }; }); }
  for (const name of names) records[name] = await source.getAll(name);
  const digest = await sha256(canonicalJson(records)), results = [];
  for (const stage of [null, "curation-store", "curation-schema-ready", "blocked"]) {
    const name = "curation-v4-" + (stage ?? "success") + "-" + Date.now();
    const previous = await new Promise((resolve, reject) => { const request = indexedDB.open(name, 4); request.onupgradeneeded = () => { for (const storeName of names) { const store = request.result.createObjectStore(storeName, { keyPath: "id" }); for (const index of indexes[storeName]) store.createIndex(index.name, index.keyPath, { unique: index.unique, multiEntry: index.multiEntry }); } }; request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    await new Promise((resolve, reject) => { const tx = previous.transaction(names, "readwrite"); for (const store of names) for (const record of records[store]) tx.objectStore(store).add(record); tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
    if (stage !== "blocked") previous.close();
    const upgraded = new BrowserDatabase(name, { upgradeInjection: point => { if (stage === point) throw new Error("synthetic curation schema interruption"); } });
    try {
      if (stage) {
        let code; try { await upgraded.open(); } catch (error) { code = error.code; }
        if (code !== (stage === "blocked" ? "DICT_MIGRATION_BLOCKED" : "DICT_MIGRATION_ABORTED")) throw new Error("Curation upgrade did not fail closed: " + stage);
        previous.close();
        const prior = await new Promise((resolve, reject) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
        if (prior.version !== 4 || prior.objectStoreNames.length !== 25) throw new Error("Failed curation migration changed the v4 schema");
        prior.close(); upgraded.options.upgradeInjection = () => {};
      }
      const db = await upgraded.open(); if (db.version !== 6 || db.objectStoreNames.length !== 36) throw new Error("Expected cumulative curation and Progress stores");
      const after = {}; for (const store of names) after[store] = await upgraded.getAll(store);
      if (await sha256(canonicalJson(after)) !== digest) throw new Error("Curation migration changed existing bytes");
      for (const store of CURATION_STORES) if (await upgraded.count(store)) throw new Error("Migration manufactured curation records");
      results.push({ stage: stage ?? "success", from: 4, to: 6, existingStores: 25, addedStores: 11, originalContentHash: digest, allExistingRecordsUnchanged: true });
    } finally { previous.close(); await upgraded.destroy(); }
  }
  return results;
}
