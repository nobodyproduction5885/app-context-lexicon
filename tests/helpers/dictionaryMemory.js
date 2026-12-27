import { PRACTICE_INDEXES } from "../../app/src/data/practiceStoreCatalog.js";
import { PROGRESS_INDEXES, PROGRESS_SOURCE_INDEXES, PROGRESS_SOURCE_STORES } from "../../app/src/data/progressStoreCatalog.js";
import { trackProgressWrites } from "../../app/src/data/progressRevision.js";
import { ALL_TRANSACTIONAL_STORES, FOUNDATION_INDEXES } from "../../app/src/data/storeCatalog.js";
import { readCursorPage } from "../../app/src/data/db.js";
import { canonicalJson } from "../../app/src/domain/dictionaryValidation.js";
export function compareKey(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a)) return -1;
    if (!Array.isArray(b)) return 1;
    for (let i = 0; i < Math.min(a.length, b.length); i++) { const order = compareKey(a[i], b[i]); if (order) return order; }
    return a.length - b.length;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}
const ranges = {
  bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }),
  lowerBound: (lower, lowerOpen = false) => ({ lower, lowerOpen }),
  upperBound: (upper, upperOpen = false) => ({ upper, upperOpen })
};
const keyAt = (record, path) => Array.isArray(path) ? path.map((key) => keyAt(record, key)) : path.split(".").reduce((value, key) => value?.[key], record);
const validKey = (key) => typeof key === "string" || (typeof key === "number" && Number.isFinite(key)) || (Array.isArray(key) && key.every(validKey));
const clone = (value) => structuredClone(value);
export class DictionaryMemoryDatabase {
  constructor(seed = {}) {
    this.stores = Object.fromEntries(ALL_TRANSACTIONAL_STORES.map((name) => [name, new Map((seed[name] ?? []).map((record) => [record.id, clone(record)]))]));
    this.beforeTransaction = null; this.failAfter = null; this.queryReads = []; this.getAllReads = [];
  }
  async open() { return this; }
  async runTransaction(names, callback, { mode = "readwrite" } = {}) {
    if (this.beforeTransaction) { const before = this.beforeTransaction; this.beforeTransaction = null; await before(this); }
    const tracksSources = mode === "readwrite" && names.some(name => PROGRESS_SOURCE_STORES.includes(name));
    names = [...new Set([...names, ...(tracksSources ? ["progressMeta"] : [])])];
    const working = Object.fromEntries(names.map((name) => [name, new Map([...this.stores[name]].map(([id, record]) => [id, clone(record)]))]));
    let writes = 0;
    const write = () => { if (this.failAfter !== null && writes++ >= this.failAfter) throw new Error("Injected transaction failure"); };
    const storeOf = (name) => { if (!working[name]) throw new Error("Store is outside this transaction: " + name); return working[name]; };
    const indexes = (name) => [...(PROGRESS_INDEXES[name] ?? PRACTICE_INDEXES[name] ?? FOUNDATION_INDEXES[name] ?? []), ...(PROGRESS_SOURCE_INDEXES[name] ?? [])];
    const save = (name, record, add) => {
      write(); const target = storeOf(name);
      if (add && target.has(record.id)) throw new Error("ConstraintError: duplicate primary key");
      for (const index of indexes(name).filter((entry) => entry.unique)) {
        const key = keyAt(record, index.keyPath);
        if (!validKey(key)) continue;
        if ([...target.values()].some((old) => old.id !== record.id && validKey(keyAt(old, index.keyPath)) && compareKey(keyAt(old, index.keyPath), key) === 0))
          throw new Error("ConstraintError: duplicate unique index");
      }
      target.set(record.id, clone(record)); return record.id;
    };
    const api = {
      get: async (name, id) => clone(storeOf(name).get(id)),
      getAll: async (name) => { this.getAllReads.push(name); return [...storeOf(name).values()].map(clone); },
      getByIndex: async (name, indexName, key) => {
        const index = indexes(name).find((entry) => entry.name === indexName);
        if (!index) throw new Error("Unknown index: " + indexName);
        return clone([...storeOf(name).values()].find((record) => validKey(keyAt(record, index.keyPath)) && compareKey(keyAt(record, index.keyPath), key) === 0));
      },
      count: async (name, indexName = null, key = undefined) => {
        if (!indexName) return storeOf(name).size;
        const index = indexes(name).find((entry) => entry.name === indexName);
        return [...storeOf(name).values()].filter((record) => key === undefined || compareKey(keyAt(record, index.keyPath), key) === 0).length;
      },
      put: async (name, record) => save(name, record, false), add: async (name, record) => save(name, record, true),
      delete: async (name, id) => { write(); return storeOf(name).delete(id); },
      clear: async (name) => { write(); storeOf(name).clear(); },
      page: async (name, options = {}) => {
        const evidence = { store: name, opens: 0, reads: 0, continues: 0 }; this.queryReads.push(evidence);
        const cursorSource = (index) => ({
          openCursor: (range, direction) => {
            evidence.opens++;
            const rows = [...storeOf(name).values()].flatMap((record) => {
              const key = index ? keyAt(record, index.keyPath) : record.id;
              return (index?.multiEntry ? key ?? [] : [key]).filter(validKey).map((key) => ({ key, record }));
            }).filter(({ key }) => (range?.lower === undefined || compareKey(key, range.lower) > (range.lowerOpen ? 0 : -1))
              && (range?.upper === undefined || compareKey(key, range.upper) < (range.upperOpen ? 0 : 1))).sort((a, b) => compareKey(a.key, b.key));
            if (direction === "prev") rows.reverse();
            const request = { result: null }; let position = 0;
            const advance = () => queueMicrotask(() => {
              const row = rows[position++];
              request.result = row ? { key: row.key, get value() { evidence.reads++; return clone(row.record); }, continue() { evidence.continues++; advance(); } } : null;
              request.onsuccess();
            });
            advance(); return request;
          }
        });
        return readCursorPage({ ...cursorSource(null), index: (indexName) => {
          const index = indexes(name).find((entry) => entry.name === indexName);
          if (!index) throw new Error("Unknown index: " + indexName);
          return cursorSource(index);
        } }, options, { keyRangeFactory: ranges });
      }
    };
    const tracked = trackProgressWrites(api, { enabled: tracksSources });
    const result = await callback(tracked);
    if (tracksSources) await tracked.flushProgressRevision();
    if (mode !== "readonly") for (const name of names) this.stores[name] = working[name];
    return result;
  }
  async getAll(name) { return this.runTransaction([name], (tx) => tx.getAll(name)); }
  async get(name, id) { return this.runTransaction([name], (tx) => tx.get(name, id)); }
  async getByIndex(name, index, key) { return this.runTransaction([name], (tx) => tx.getByIndex(name, index, key)); }
  async count(name, index, key) { return this.runTransaction([name], (tx) => tx.count(name, index, key)); }
  async page(name, options) { return this.runTransaction([name], (tx) => tx.page(name, options)); }
  async put(name, record) { return this.runTransaction([name], (tx) => tx.put(name, record)); }
  async bulkPut(name, records) { return this.runTransaction([name], async (tx) => { for (const record of records) await tx.put(name, record); }); }
  async delete(name, id) { return this.runTransaction([name], (tx) => tx.delete(name, id)); }
  async clear(name) { return this.runTransaction([name], (tx) => tx.clear(name)); }
  snapshot() { return clone(Object.fromEntries(Object.entries(this.stores).map(([name, records]) => [name, [...records.values()]]))); }
  digest() { return canonicalJson(this.snapshot()); }
}
