import { writeFile } from "node:fs/promises";
import { buildDefinitionJob } from "../app/src/domain/definitionJobs.js";
import { validateContract } from "../app/src/domain/dictionaryContracts.js";
import { PERSONAL_BACKUP_STORES } from "../app/src/data/storeCatalog.js";
import { validatePersonalBackup, validateGlossaryPack, backupHashPayload } from "../app/src/domain/personalBackupValidation.js";
import { canonicalJson, sha256 } from "../app/src/domain/dictionaryValidation.js";
const at = "2026-09-07T12:00:00.000Z";
const capture = validateContract("capture", { schemaVersion: "context-lexicon.capture/1.0", captureId: "example:capture", inputMode: "terms", source: { kind: "manual-paste", title: null, reference: null, capturedAt: at },
  defaults: { language: "en", entryKindHint: "concept", personalTags: [], selfLevel: 0, sourceContextExportAllowed: false }, items: [{ itemId: "example:captured-item", term: "idempotency" }] });
const job = buildDefinitionJob({ jobId: "example:job", createdAt: at, items: [{ itemId: "example:job-item", captureItemId: "example:capture-item", nodeId: "concept:idempotency", glossaryEntryId: "example:glossary", canonicalLabel: "Idempotency", entryKind: "concept", language: "en", canonicalTags: [], personalTags: [], sourceContextIncluded: false, sourceContext: null }] });
const result = validateContract("definition-result", { schemaVersion: "context-lexicon.definition-result/1.0", jobId: job.jobId, provider: { kind: "manual", name: "synthetic example", model: "none" }, generatedAt: at, missingItemIds: [],
  items: job.items.map(item => ({ itemId:item.itemId, nodeId:item.nodeId, glossaryEntryId:item.glossaryEntryId, canonicalLabel:item.canonicalLabel, language:item.language,
    proposal:{ shortDefinition:"Repeating an operation has the same effect as performing it once.", standardDefinition:"Repeated equivalent requests preserve the intended resulting state.", technicalDefinition:"", whyItMatters:"Retries can be safe.", examples:[], nonExamples:[], commonMisconceptions:[], commonConfusions:[], prerequisiteSuggestions:[], relatedSuggestions:[], personalTagSuggestions:[], canonicalTagSuggestions:[], confidence:0.8, ambiguityNotes:[] } })) });
const glossary = validateGlossaryPack({ schemaVersion:"context-lexicon.glossary-pack/1.0", exportedAt:at, appVersion:"0.1.0", nodeReferencePolicy:"stable-id-required", glossaryEntries:[], definitionVersions:[] });
const backup = { schemaVersion:"context-lexicon.personal-backup/1.0", exportedAt:at, appVersion:"0.1.0", storageSchemaVersion:"context-lexicon.storage/2.0",
  options:{includeRawCaptureText:false,includeSourceContext:false,includeCompletedJobs:true,includeRejectedProposals:false}, exclusions:["raw-capture-text","source-context","rejected-proposals"],
  inventory:Object.fromEntries(PERSONAL_BACKUP_STORES.map(store=>[store,0])), data:Object.fromEntries(PERSONAL_BACKUP_STORES.map(store=>[store,[]])), operationReceipts:[], preferences:{language:"en"},
  integrity:{contentHashAlgorithm:"SHA-256",canonicalizationVersion:"context-lexicon.personal-canonical-json/1.0",contentHash:"0".repeat(64)} };
backup.integrity.contentHash = await sha256(canonicalJson(backupHashPayload(backup))); await validatePersonalBackup(backup);
for (const [name,value] of Object.entries({capture,"definition-job":job,"definition-result":result,"glossary-pack-empty":glossary,"personal-backup-empty":backup}))
  await writeFile(new URL("../examples/dictionary-" + name + ".json",import.meta.url),JSON.stringify(value,null,2)+"\n");
console.log("Five synthetic dictionary examples generated and validated.");
