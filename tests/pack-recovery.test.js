import test from "node:test";
import assert from "node:assert/strict";
import { LexiconRepository } from "../app/src/data/repository.js";
import { ALL_TRANSACTIONAL_STORES as STORE_NAMES } from "../app/src/data/storeCatalog.js";

function emptyPack() {
  return {
    schemaVersion: "context-lexicon.pack/1.0",
    nodes: [],
    edges: [],
    scaffolds: [],
    collections: [],
    profiles: [],
    sources: [],
    generatedInfusions: []
  };
}

class MemoryDatabase {
  constructor() {
    this.stores = Object.fromEntries(STORE_NAMES.map((name) => [name, new Map()]));
    this.stores.settings.set("app", { id: "app", marker: "original" });
    this.failAfterPuts = null;
  }

  async getAll(name) {
    return [...this.stores[name].values()].map((record) => structuredClone(record));
  }

  async runTransaction(names, callback) {
    const staged = Object.fromEntries(names.map((name) => [name, new Map(
      [...this.stores[name].entries()].map(([id, value]) => [id, structuredClone(value)])
    )]));
    let puts = 0;
    const api = {
      get: async (name, id) => structuredClone(staged[name].get(id)),
      getAll: async (name) => [...staged[name].values()].map((record) => structuredClone(record)),
      page: async (name) => { const records = [...staged[name].values()]; assert.equal(records.length, 0, "Legacy graph fixtures contain no personal records"); return { records: [], nextCursor: null, visited: 0 }; },
      put: async (name, value) => {
        puts += 1;
        if (this.failAfterPuts !== null && puts > this.failAfterPuts) throw new Error("Injected pack write failure");
        staged[name].set(value.id, structuredClone(value));
      },
      delete: async (name, id) => staged[name].delete(id),
      clear: async (name) => staged[name].clear()
    };
    const result = await callback(api);
    for (const name of names) this.stores[name] = staged[name];
    return result;
  }
}

test("a failed later replacement preserves the prior recovery snapshot", async () => {
  const database = new MemoryDatabase();
  const repository = new LexiconRepository(database);

  await repository.replaceFromPack(emptyPack());
  assert.equal((await database.getAll("settings"))[0].marker, undefined);

  database.failAfterPuts = 0;
  await assert.rejects(() => repository.replaceFromPack(emptyPack()), /Injected pack write failure/);
  database.failAfterPuts = null;

  await repository.restoreLastPackRecovery();
  assert.deepEqual(await database.getAll("settings"), [{ id: "app", marker: "original" }]);
});
