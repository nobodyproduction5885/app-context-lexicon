import { FOUNDATION_INDEXES } from "../storeCatalog.js";

// IndexedDB v3 adds only derived access paths. The storage/2.0 record and
// portable-backup contracts, and the completed v2 data marker, stay unchanged.
export function upgradeDictionaryViewIndexes(transaction, { inject = () => {} } = {}) {
  for (const [storeName, indexName] of [["captureItems", "nodePage"], ["definitionProposals", "ambiguityPage"]]) {
    const store = transaction.objectStore(storeName);
    const index = FOUNDATION_INDEXES[storeName].find((item) => item.name === indexName);
    if (!store.indexNames.contains(index.name)) store.createIndex(index.name, index.keyPath, { unique: index.unique, multiEntry: index.multiEntry });
    inject("dictionary-view-index", storeName, indexName);
  }
}
