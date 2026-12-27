import { PROGRESS_INDEXES, PROGRESS_SOURCE_INDEXES } from "../progressStoreCatalog.js";
// Additive only: existing data, indexes and migration markers remain intact.
export function upgradeProgressSchema(database, transaction, { inject = () => {} } = {}) {
  for (const [name, indexes] of Object.entries(PROGRESS_INDEXES)) {
    const store = database.objectStoreNames.contains(name) ? transaction.objectStore(name) : database.createObjectStore(name, { keyPath: "id" });
    inject("progress-store", name);
    for (const entry of indexes) if (!store.indexNames.contains(entry.name)) {
      store.createIndex(entry.name, entry.keyPath, { unique: entry.unique, multiEntry: entry.multiEntry });
      inject("progress-index", name);
    }
  }
  for (const [name, indexes] of Object.entries(PROGRESS_SOURCE_INDEXES)) for (const entry of indexes) {
    const store = transaction.objectStore(name);
    if (!store.indexNames.contains(entry.name)) {
      store.createIndex(entry.name, entry.keyPath, { unique: entry.unique, multiEntry: entry.multiEntry });
      inject("progress-source-index", name);
    }
  }
  inject("progress-schema-ready");
}
