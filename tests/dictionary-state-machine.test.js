import test from "node:test";
import assert from "node:assert/strict";
import { DictionaryRepository } from "../app/src/data/dictionaryRepository.js";
import { LearningRepository } from "../app/src/data/learningRepository.js";
import { PersonalDataService, validatePersonalBackup } from "../app/src/data/personalBackup.js";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";
import { captureFixture, resultFixture, prepareProposal, clock } from "./helpers/dictionaryFixtures.js";
async function resolved(repo, delivery, term, decision = { action: "create" }) {
  const captured = await repo.createCaptureBatch(captureFixture(delivery, [term]));
  await repo.analyzeCaptureIdentity(captured.items[0].id);
  return repo.updateCaptureIdentityDecision(captured.items[0].id, { ...decision, operationId: delivery + ":identity" });
}
test("explicit identity decisions preserve homonymous senses, exact reuse, skip and defer", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db, { clock });
  const first = await resolved(repo,"bank:first","bank"), second = await resolved(repo,"bank:second","bank");
  assert.notEqual(first.nodeId, second.nodeId); assert.equal(await db.count("nodes"), 2);
  const reused = await resolved(repo,"bank:third","bank",{action:"reuse",nodeId:first.nodeId});
  assert.equal(reused.nodeId, first.nodeId); assert.equal(reused.glossaryEntryId, first.glossaryEntryId); assert.equal(await db.count("nodes"), 2);
  const skipped = await resolved(repo,"bank:skip","bank",{action:"skip"}); assert.equal(skipped.identityStatus,"rejected"); assert.equal(skipped.nodeId,null);
  const deferred = await resolved(repo,"bank:defer","bank",{action:"defer"}); assert.equal(deferred.processingStatus,"deferred");
  await repo.analyzeCaptureIdentity(deferred.id); await repo.updateCaptureIdentityDecision(deferred.id,{action:"reuse",nodeId:second.nodeId,operationId:"defer:resolve"});
  const before = db.digest();
  await assert.rejects(()=>repo.updateCaptureIdentityDecision(reused.id,{action:"create",operationId:"illegal:resolved"}),{code:"DICT_STATE_INVALID_TRANSITION"}); assert.equal(db.digest(),before);
  assert.equal(await db.count("glossaryEntries"),2);
});
test("partial results stage valid siblings, repair only selected original items, and honor terminal decisions", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db,{clock});
  const one = await resolved(repo,"partial:one","first"), two = await resolved(repo,"partial:two","second");
  const job = await repo.createDefinitionJob({captureItemIds:[one.id,two.id],operationId:"partial:job"});
  const input = resultFixture(job); input.items.pop(); input.missingItemIds=[job.items[1].itemId];
  const staged = await repo.importDefinitionResult(job.jobId,input);
  assert.equal(staged.proposalIds.length,1); assert.ok(staged.classifications.some(item=>item.classification==="missing"));
  assert.equal((await db.get("captureItems",two.id)).processingStatus,"needs-repair");
  const repair = await repo.createDefinitionJob({captureItemIds:[two.id],repairOfJobId:job.jobId,operationId:"partial:repair"});
  assert.equal(repair.items.length,1); assert.deepEqual(repair.repairItemIds,[job.items[1].itemId]);
  const fixed = await repo.importDefinitionResult(repair.jobId,resultFixture(repair));
  await repo.applyDefinitionProposalDecision(fixed.proposalIds[0],{action:"defer",operationId:"partial:defer"});
  await repo.applyDefinitionProposalDecision(fixed.proposalIds[0],{action:"repair",operationId:"partial:repair-request"});
  assert.equal((await db.get("definitionJobs",repair.jobId)).status,"completed-with-exclusions");
  const before = db.digest();
  await assert.rejects(()=>repo.applyDefinitionProposalDecision(fixed.proposalIds[0],{action:"accept",operationId:"illegal:terminal"}),{code:"DICT_STATE_INVALID_TRANSITION"}); assert.equal(db.digest(),before);
});
test("every result identity field, cardinality, and job-specific limit is reconciled before acceptance", async () => {
  const db = new DictionaryMemoryDatabase(), repo = new DictionaryRepository(db,{clock});
  const item = await resolved(repo,"identity:one","identity checks");
  const job = await repo.createDefinitionJob({captureItemIds:[item.id],operationId:"identity:job"});
  for(const field of ["nodeId","glossaryEntryId","canonicalLabel","language"]) {
    const input=resultFixture(job); input.items[0][field]=field==="language"?"fr":"substitution:"+field;
    const result=await repo.importDefinitionResult(job.jobId,input); assert.equal(result.proposalIds.length,0); assert.equal(result.classifications[0].classification,"rejected");
  }
  const unknown=resultFixture(job); unknown.items[0].itemId="unknown:item";
  assert.ok((await repo.importDefinitionResult(job.jobId,unknown)).classifications.some(item=>item.classification==="unknown"));
  const excess=resultFixture(job); excess.items[0].proposal.examples=Array(6).fill("synthetic");
  assert.equal((await repo.importDefinitionResult(job.jobId,excess)).classifications[0].classification,"repairable");
  for(const mutate of [value=>value.items.push({...value.items[0]}),value=>value.jobId="unknown:job",value=>value.missingItemIds=[value.items[0].itemId],value=>value.items[0].proposal.confidence=NaN,value=>value.schemaVersion="context-lexicon.definition-result/9.0"]) {
    const input=resultFixture(job); mutate(input); const before=db.digest(); await assert.rejects(()=>repo.importDefinitionResult(job.jobId,input)); assert.equal(db.digest(),before);
  }
  const valid=resultFixture(job); const staged=await repo.importDefinitionResult(job.jobId,valid), before=db.digest();
  assert.equal((await repo.importDefinitionResult(job.jobId,valid)).replayed,true); assert.equal(db.digest(),before); assert.equal(staged.proposalIds.length,1);
  const substituted={...valid,items:[{...valid.items[0],proposal:{...valid.items[0].proposal,shortDefinition:"Conflicting proposal"}}]};
  await assert.rejects(()=>repo.importDefinitionResult(job.jobId,substituted),{code:"DICT_CONFLICT_PROPOSAL"}); assert.equal(db.digest(),before);
});
test("superseding versions preserve history and preference changes are explicit and entry-scoped", async () => {
  const db=new DictionaryMemoryDatabase(), repo=new DictionaryRepository(db,{clock});
  const first=await prepareProposal(repo), accepted=await repo.applyDefinitionProposalDecision(first.proposalId,{action:"accept",makePreferred:true,operationId:"version:first"});
  const original=structuredClone(accepted.version);
  const later=await resolved(repo,"version:later","idempotency",{action:"reuse",nodeId:first.item.nodeId});
  const job=await repo.createDefinitionJob({captureItemIds:[later.id],operationId:"version:job"});
  const output=resultFixture(job); output.items[0].proposal.relatedSuggestions=[{label:"Unknown prerequisite",existingNodeId:"unknown:node",confidence:0.3}];
  const staged=await repo.importDefinitionResult(job.jobId,output);
  const second=await repo.applyDefinitionProposalDecision(staged.proposalIds[0],{action:"accept",supersedesId:original.id,operationId:"version:second"});
  assert.equal(second.version.versionNumber,2); assert.equal(second.version.supersedesId,original.id); assert.deepEqual(await db.get("definitionVersions",original.id),original);
  assert.equal(second.version.unresolvedSuggestions[0].existingNodeId,null); assert.equal(await db.count("edges"),0);
  assert.equal((await repo.getGlossaryEntryByNode(first.item.nodeId,"en")).preferredDefinitionVersionId,original.id);
  await repo.setPreferredDefinition(first.item.glossaryEntryId,second.version.id,"prefer:second");
  assert.equal((await repo.getGlossaryEntryByNode(first.item.nodeId,"en")).preferredDefinitionVersionId,second.version.id);
  const other=await prepareProposal(repo,"version:other-entry");
  await assert.rejects(()=>repo.setPreferredDefinition(other.item.glossaryEntryId,second.version.id,"wrong:entry"),{code:"DICT_REFERENCE_DEFINITION_WRONG_ENTRY"});
  const event=(await db.getAll("activityEvents"))[0], before=db.digest();
  await assert.rejects(()=>new LearningRepository(db,{clock}).appendActivityEvent({...event,payload:{...event.payload,count:999}})); assert.equal(db.digest(),before);
});
test("all backup privacy combinations are self-consistent and excluded context never leaks through immutable jobs", async () => {
  const db=new DictionaryMemoryDatabase(), repo=new DictionaryRepository(db,{clock}), service=new PersonalDataService(db,{clock});
  const payload=captureFixture("privacy:one"); payload.rawText="SYNTHETIC_RAW_SECRET"; payload.items[0].sourceContext="SYNTHETIC_CONTEXT_SECRET"; payload.defaults.sourceContextExportAllowed=true;
  const capture=await repo.createCaptureBatch(payload); await repo.analyzeCaptureIdentity(capture.items[0].id);
  const item=await repo.updateCaptureIdentityDecision(capture.items[0].id,{action:"create",operationId:"privacy:identity"});
  const job=await repo.createDefinitionJob({captureItemIds:[item.id],includeSourceContext:true,operationId:"privacy:job"}); assert.equal(job.items[0].sourceContextIncluded,true);
  const staged=await repo.importDefinitionResult(job.jobId,resultFixture(job)); await repo.applyDefinitionProposalDecision(staged.proposalIds[0],{action:"reject",operationId:"privacy:reject"});
  for(let mask=0;mask<16;mask++) {
    const options={includeRawCaptureText:Boolean(mask&1),includeSourceContext:Boolean(mask&2),includeCompletedJobs:Boolean(mask&4),includeRejectedProposals:Boolean(mask&8)};
    const backup=await service.exportPersonalBackup(options); await validatePersonalBackup(backup); const serialized=JSON.stringify(backup);
    if(!options.includeRawCaptureText) assert.equal(serialized.includes("SYNTHETIC_RAW_SECRET"),false);
    if(!options.includeSourceContext) assert.equal(serialized.includes("SYNTHETIC_CONTEXT_SECRET"),false);
    if(!options.includeRejectedProposals) assert.equal(backup.data.definitionProposals.length,0);
  }
  const before=db.digest(); service.inject=()=>{throw new Error("synthetic hash failure")}; await assert.rejects(()=>service.exportPersonalBackup(),/synthetic hash failure/); assert.equal(db.digest(),before);
});
