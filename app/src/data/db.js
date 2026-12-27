import { upgradePracticeSchema } from "./migrations/indexedDbV4.js";
import { upgradeCurationSchema } from "./migrations/indexedDbV5.js";
import { upgradeProgressSchema } from "./migrations/indexedDbV6.js";
import { PROGRESS_SOURCE_STORES } from "./progressStoreCatalog.js";
import { trackProgressWrites } from "./progressRevision.js";
import { CURATION_STORES } from "../domain/curationContracts.js";
import { GRAPH_STORES } from "./storeCatalog.js";
import { upgradeDictionarySchema, migrateDictionaryData } from "./migrations/indexedDbV2.js";
import { upgradeDictionaryViewIndexes } from "./migrations/indexedDbV3.js";
import { validateContract } from "../domain/dictionaryContracts.js";
import { DictionaryError, canonicalJson, fail } from "../domain/dictionaryValidation.js";
export { ALL_TRANSACTIONAL_STORES } from "./storeCatalog.js";
export const DATABASE_NAME = "context-lexicon";
export const DATABASE_VERSION = 6;
// Compatibility alias deliberately remains graph-only.
export const STORE_NAMES = GRAPH_STORES;
export const PAGE_DEFAULT_LIMIT = 50;
export const PAGE_MAXIMUM_LIMIT = 250;
export function requestAsPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new DictionaryError("DICT_TRANSACTION_REQUEST", "IndexedDB request failed."));
  });
}
function transactionComplete(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new DictionaryError("DICT_TRANSACTION_ABORTED", "IndexedDB transaction failed."));
    transaction.onabort = () => reject(transaction.error ?? new DictionaryError("DICT_TRANSACTION_ABORTED", "IndexedDB transaction aborted."));
  });
}
function createGraphSchema(database) {
  for (const name of GRAPH_STORES) {
    if (CURATION_STORES.includes(name)) continue;
    if (database.objectStoreNames.contains(name)) continue;
    const store = database.createObjectStore(name, { keyPath: "id" });
    const indexes = name === "nodes" ? ["normalizedLabel", "kind", "status"] : name === "edges" ? ["sourceNodeId", "targetNodeId", "relationType"] : [];
    for (const key of indexes) store.createIndex(key, key, { unique: false });
  }
}
export function pageRequest(options = {}) {
  const { index = "", direction = "next", limit = PAGE_DEFAULT_LIMIT, prefix = null, lower = null, upper = null, cursor = null, query = "" } = options;
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAXIMUM_LIMIT) fail("DICT_LIMIT_PAGE", "Page size must be from 1 to 250.");
  if (!["next", "prev"].includes(direction)) fail("DICT_VALIDATION_DIRECTION", "The cursor direction is not supported.");
  const identity = canonicalJson({ query, prefix, lower, upper });
  if (cursor) {
    validateContract("pagination-cursor", cursor);
    if (cursor.index !== (index || "primary") || cursor.direction !== direction || cursor.query !== identity)
      fail("DICT_CONFLICT_CURSOR", "This continuation cursor belongs to a different query.");
  }
  return { ...options, index, direction, limit, prefix, lower, upper, cursor, identity };
}
export function comparePageKeys(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a)) return -1;
    if (!Array.isArray(b)) return 1;
    for (let i = 0; i < Math.min(a.length, b.length); i++) { const order = comparePageKeys(a[i], b[i]); if (order) return order; }
    return a.length - b.length;
  }
  if (typeof a !== typeof b) return typeof a === "number" ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}
function keyRange(options, factory = globalThis.IDBKeyRange) {
  let lower = options.lower ?? options.prefix, upper = options.upper ?? (options.prefix ? [...options.prefix, []] : null);
  let lowerOpen = false, upperOpen = false;
  if (options.cursor) {
    let key = options.cursor.key;
    if (!options.index) key = key[0];
    if (lower !== null && comparePageKeys(key, lower) < 0 || upper !== null && comparePageKeys(key, upper) > 0)
      fail("DICT_CONFLICT_CURSOR", "The continuation key is outside this query's range.");
    if (options.direction === "next") { lower = key; lowerOpen = true; }
    else { upper = key; upperOpen = true; }
  }
  if (lower !== null && upper !== null) return factory.bound(lower, upper, lowerOpen, upperOpen);
  if (lower !== null) return factory.lowerBound(lower, lowerOpen);
  if (upper !== null) return factory.upperBound(upper, upperOpen);
  return undefined;
}
export function readCursorPage(store, rawOptions = {}, { keyRangeFactory = globalThis.IDBKeyRange } = {}) {
  const options = pageRequest(rawOptions);
  const source = options.index ? store.index(options.index) : store;
  const records = [];
  let visited = 0, lastKey = null;
  return new Promise((resolve, reject) => {
    const request = source.openCursor(keyRange(options, keyRangeFactory), options.direction);
    request.onerror = () => reject(request.error ?? new DictionaryError("DICT_TRANSACTION_REQUEST", "IndexedDB cursor failed."));
    request.onsuccess = () => {
      try {
        const cursor = request.result;
        if (!cursor) { resolve({ records, nextCursor: null, visited }); return; }
        visited++;
        lastKey = Array.isArray(cursor.key) ? [...cursor.key] : [cursor.key];
        const value = cursor.value;
        if (!options.match || options.match(value)) records.push(value);
        if (records.length >= options.limit || visited >= PAGE_MAXIMUM_LIMIT) {
          resolve({ records, visited, nextCursor: {
            schemaVersion: "context-lexicon.pagination-cursor/1.0", index: options.index || "primary",
            direction: options.direction, key: lastKey, query: options.identity
          } }); return;
        }
        cursor.continue();
      } catch (error) { reject(error); }
    };
  });
}
function transactionApi(transaction, names) {
  const stores = Object.fromEntries(names.map((name) => [name, transaction.objectStore(name)]));
  return {
    allStoreNames: [...(transaction.db?.objectStoreNames ?? names)],
    get: (name, key) => requestAsPromise(stores[name].get(key)),
    getAll: (name) => requestAsPromise(stores[name].getAll()),
    getByIndex: (name, index, key) => requestAsPromise(stores[name].index(index).get(key)),
    count: (name, index = null, key = undefined) => requestAsPromise((index ? stores[name].index(index) : stores[name]).count(key)),
    page: (name, options) => readCursorPage(stores[name], options),
    add: (name, value) => requestAsPromise(stores[name].add(value)),
    put: (name, value) => requestAsPromise(stores[name].put(value)),
    delete: (name, key) => requestAsPromise(stores[name].delete(key)),
    clear: (name) => requestAsPromise(stores[name].clear())
  };
}
export class BrowserDatabase {
  constructor(name = DATABASE_NAME, options = {}) {
    this.name = name; this.options = options; this.database = null; this.opening = null; this.schemaReady = false;
  }
  async open() {
    if (this.database) return this.database;
    if (this.opening) return this.opening;
    const factory = this.options.indexedDB ?? globalThis.indexedDB;
    if (!factory) throw new DictionaryError("DICT_MIGRATION_UNAVAILABLE", "IndexedDB is not available in this browser.");
    this.opening = new Promise((resolve, reject) => {
      const request = factory.open(this.name, DATABASE_VERSION);
      let abandoned = false, upgradeError = null;
      request.onblocked = () => {
        abandoned = true;
        this.options.onBlocked?.();
        reject(new DictionaryError("DICT_MIGRATION_BLOCKED", "Close other Context Lexicon tabs or installed processes, then retry. Your stored data has not been cleared."));
      };
      request.onupgradeneeded = (event) => {
        if (abandoned) { request.transaction.abort(); return; }
        try {
          createGraphSchema(request.result);
          if (event.oldVersion < 2) upgradeDictionarySchema(request.result, request.transaction, { oldVersion: event.oldVersion, clock: this.options.clock, inject: this.options.upgradeInjection });
          upgradeDictionaryViewIndexes(request.transaction, { inject: this.options.upgradeInjection });
          upgradePracticeSchema(request.result, request.transaction, { inject: this.options.upgradeInjection });
          upgradeCurationSchema(request.result, { inject: this.options.upgradeInjection });
          upgradeProgressSchema(request.result, request.transaction, { inject: this.options.upgradeInjection });
        } catch {
          upgradeError = new DictionaryError("DICT_MIGRATION_ABORTED", "The database schema upgrade was aborted. The previous database remains recoverable. Close other Context Lexicon tabs or processes and retry.");
          request.transaction.abort();
        }
      };
      request.onerror = () => reject(upgradeError ?? new DictionaryError(request.error?.name === "VersionError" ? "DICT_MIGRATION_UNSUPPORTED_VERSION" : "DICT_MIGRATION_OPEN_FAILED", "The database could not be opened at the supported version. Keep your stored data and retry with the current application."));
      request.onsuccess = () => {
        if (abandoned) { request.result.close(); return; }
        this.database = request.result;
        this.database.onversionchange = () => this.close();
        resolve(this.database);
      };
    });
    try { return await this.opening; } finally { this.opening = null; }
  }
  async initializeFoundation() {
    await this.open();
    this.migrationStatus = await migrateDictionaryData(this, { clock: this.options.clock, inject: this.options.dataInjection });
    return this.migrationStatus;
  }
  async runTransaction(storeNames, callback, { mode = "readwrite" } = {}) {
    const database = await this.open();
    const tracksSources = mode === "readwrite" && storeNames.some(name => PROGRESS_SOURCE_STORES.includes(name));
    const names = [...new Set([...storeNames, ...(tracksSources ? ["progressMeta"] : [])])];
    const transaction = database.transaction(names, mode);
    let transactionError = null;
    const completion = transactionComplete(transaction).catch((error) => { transactionError = error; });
    const api = trackProgressWrites(transactionApi(transaction, names), { enabled: tracksSources });
    try {
      const result = await callback(api);
      if (tracksSources) await api.flushProgressRevision();
      await completion;
      if (transactionError) throw transactionError;
      return result;
    } catch (error) {
      try { transaction.abort(); } catch { /* A request may already have aborted the transaction. */ }
      await completion;
      throw error;
    }
  }
  async getAll(name) { return this.runTransaction([name], (tx) => tx.getAll(name), { mode: "readonly" }); }
  async get(name, id) { return (await this.runTransaction([name], (tx) => tx.get(name, id), { mode: "readonly" })) ?? null; }
  async getByIndex(name, index, key) { return (await this.runTransaction([name], (tx) => tx.getByIndex(name, index, key), { mode: "readonly" })) ?? null; }
  async count(name, index = null, key = undefined) { return this.runTransaction([name], (tx) => tx.count(name, index, key), { mode: "readonly" }); }
  async page(name, options) { return this.runTransaction([name], (tx) => tx.page(name, options), { mode: "readonly" }); }
  async put(name, value) { await this.runTransaction([name], (tx) => tx.put(name, value)); return value; }
  async bulkPut(name, values) { await this.runTransaction([name], async (tx) => { for (const value of values) await tx.put(name, value); }); return values; }
  async delete(name, id) { return this.runTransaction([name], (tx) => tx.delete(name, id)); }
  async clear(name) { return this.runTransaction([name], (tx) => tx.clear(name)); }
  close() { this.database?.close(); this.database = null; }
  async destroy() {
    this.close();
    await new Promise((resolve, reject) => {
      const request = (this.options.indexedDB ?? globalThis.indexedDB).deleteDatabase(this.name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(new DictionaryError("DICT_TRANSACTION_DELETE", "Unable to delete database."));
      request.onblocked = () => reject(new DictionaryError("DICT_MIGRATION_BLOCKED", "Database deletion is blocked by another open tab."));
    });
  }
}
