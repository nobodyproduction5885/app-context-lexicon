import { PRACTICE_INDEXES } from "../practiceStoreCatalog.js";
// Add stores/indexes only. Every preexisting #26/#27 record and marker is untouched.
export function upgradePracticeSchema(database, transaction, {inject=()=>{}}={}) {
 for(const [name,indexes] of Object.entries(PRACTICE_INDEXES)) {
  const store=database.objectStoreNames.contains(name)?transaction.objectStore(name):database.createObjectStore(name,{keyPath:"id"});
  inject("practice-store",name);
  for(const index of indexes) if(!store.indexNames.contains(index.name)) {
   store.createIndex(index.name,index.keyPath,{unique:index.unique,multiEntry:index.multiEntry}); inject("practice-index",name);
  }
 }
}
