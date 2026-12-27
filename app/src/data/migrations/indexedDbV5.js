import { CURATION_STORES } from "../../domain/curationContracts.js";

// Additive schema only: no canonical, Dictionary or Practice record is rewritten.
export function upgradeCurationSchema(database, { inject = () => {} } = {}) {
  for (const name of CURATION_STORES) if (!database.objectStoreNames.contains(name)) {
    database.createObjectStore(name, { keyPath: "id" });
    inject("curation-store", name);
  }
  inject("curation-schema-ready");
}
