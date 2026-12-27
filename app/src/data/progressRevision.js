import { PROGRESS_SOURCE_STORES, PROGRESS_REVISION_ID } from "./progressStoreCatalog.js";
import { fail } from "../domain/dictionaryValidation.js";
import { validateProgressStore } from "../domain/progressPersistenceContracts.js";
export async function sourceRevision(tx) {
  const row = await tx.get("progressMeta", PROGRESS_REVISION_ID);
  if (row) validateProgressStore("progressMeta", row);
  if (row && (row.schemaVersion !== "context-lexicon.progress-source-revision/1.0" || !Number.isSafeInteger(row.revision) || row.revision < 0))
    fail("PROGRESS_REVISION", "Unsupported Progress source revision.");
  return row?.revision ?? 0;
}
// The adapter invokes this once per successful source-writing transaction.
// It participates in the same rollback; readonly queries do not create state.
export function trackProgressWrites(api, { enabled = true } = {}) {
  let dirty = false;
  const rawPut = api.put;
  const tracked = { ...api };
  for (const method of ["add", "put", "delete", "clear"]) tracked[method] = async (store, ...args) => {
    const value = await api[method](store, ...args);
    if (enabled && PROGRESS_SOURCE_STORES.includes(store)) dirty = true;
    return value;
  };
  tracked.flushProgressRevision = async () => {
    if (!dirty) return sourceRevision(api);
    const revision = await sourceRevision(api) + 1;
    if (!Number.isSafeInteger(revision)) fail("PROGRESS_REVISION", "Progress source revision limit reached.");
    await rawPut("progressMeta", { schemaVersion: "context-lexicon.progress-source-revision/1.0", id: PROGRESS_REVISION_ID, revision });
    dirty = false;
    return revision;
  };
  return tracked;
}
