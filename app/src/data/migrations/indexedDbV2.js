import { FOUNDATION_INDEXES, deriveGlossaryIndexes } from "../storeCatalog.js";
import { DictionaryError } from "../../domain/dictionaryValidation.js";
export const STORAGE_SCHEMA_VERSION = "context-lexicon.storage/2.0";
export const FOUNDATION_MIGRATION_ID = "indexeddb-personal-dictionary-foundation";
export const FOUNDATION_MIGRATION_KEY = "dictionary:migration:" + FOUNDATION_MIGRATION_ID;
export function upgradeDictionarySchema(database, transaction, { oldVersion = 0, clock = () => new Date().toISOString(), inject = () => {} } = {}) {
  for (const [name, indexes] of Object.entries(FOUNDATION_INDEXES)) {
    const store = database.objectStoreNames.contains(name) ? transaction.objectStore(name) : database.createObjectStore(name, { keyPath: "id" });
    inject("store", name);
    for (const index of indexes) {
      if (!store.indexNames.contains(index.name)) store.createIndex(index.name, index.keyPath, { unique: index.unique, multiEntry: index.multiEntry });
      inject("index", name, index.name);
    }
  }
  transaction.objectStore("settings").put({
    id: FOUNDATION_MIGRATION_KEY, migrationId: FOUNDATION_MIGRATION_ID, fromVersion: oldVersion,
    toVersion: 2, storageSchemaVersion: STORAGE_SCHEMA_VERSION, status: "pending", attempts: 0,
    schemaCommittedAt: clock(), completedAt: null, errorCode: null
  });
  inject("schema-marker");
}
export async function migrateDictionaryData(database, { clock = () => new Date().toISOString(), inject = () => {} } = {}) {
  const marker = await database.get("settings", FOUNDATION_MIGRATION_KEY);
  if (marker?.status === "complete") return marker;
  const pending = { ...(marker ?? { id: FOUNDATION_MIGRATION_KEY, migrationId: FOUNDATION_MIGRATION_ID, fromVersion: 2,
    toVersion: 2, storageSchemaVersion: STORAGE_SCHEMA_VERSION, schemaCommittedAt: clock() }),
    attempts: (marker?.attempts ?? 0) + 1, status: "pending", completedAt: null, errorCode: null };
  await database.put("settings", pending);
  try {
    return await database.runTransaction(["settings", "glossaryEntries", "nodes"], async (tx) => {
      inject("post-open-start");
      // A current foundation upgrade starts empty. Explicit bounded batches also repair derived keys on retry.
      let cursor = null;
      do {
        const page = await tx.page("glossaryEntries", { limit: 250, cursor });
        for (const entry of page.records) {
          const node = await tx.get("nodes", entry.nodeId);
          if (!node) throw new DictionaryError("DICT_MIGRATION_REFERENCE", "Dictionary migration requires a compatible canonical graph.");
          await tx.put("glossaryEntries", deriveGlossaryIndexes(entry, node.canonicalLabel));
          inject("post-open-record");
        }
        cursor = page.nextCursor;
      } while (cursor);
      inject("post-open-complete");
      const complete = { ...pending, status: "complete", completedAt: clock() };
      await tx.put("settings", complete);
      return complete;
    });
  } catch {
    await database.put("settings", { ...pending, status: "failed", errorCode: "DICT_MIGRATION_POST_OPEN_FAILED" });
    throw new DictionaryError("DICT_MIGRATION_POST_OPEN_FAILED", "The database schema upgrade committed, but its data migration did not finish. Your data is retained. Close other Context Lexicon tabs or processes and retry.");
  }
}
