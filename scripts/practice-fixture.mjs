// Synthetic acceptance data. It uses public product operations, never personal data.
export async function seedPracticeFixture() {
 const {repository:r}=globalThis.contextLexicon,d=r.dictionary,p=r.practice,t="2026-09-08T12:00:00.000Z";
 const capture=await d.createCaptureBatch({schemaVersion:"context-lexicon.capture/1.0",captureId:"practice:browser-capture",inputMode:"terms",source:{kind:"synthetic",title:null,reference:null,capturedAt:t},defaults:{language:"en",entryKindHint:"concept",personalTags:["practice-fixture"],selfLevel:4,sourceContextExportAllowed:false},items:[{itemId:"capture:item",term:"Synthetic transactional retry"}]});
 await d.analyzeCaptureIdentity(capture.items[0].id);
 const item=await d.updateCaptureIdentityDecision(capture.items[0].id,{action:"create",operationId:"practice:browser-identity"});
 const job=await d.createDefinitionJob({captureItemIds:[item.id],operationId:"practice:browser-definition-job"});
 const result={schemaVersion:"context-lexicon.definition-result/1.0",jobId:job.jobId,provider:{kind:"manual",name:"synthetic",model:"none"},generatedAt:t,missingItemIds:[],items:job.items.map(i=>({...Object.fromEntries(["itemId","nodeId","glossaryEntryId","canonicalLabel","language"].map(k=>[k,i[k]])),proposal:{shortDefinition:"A repeated operation preserves its resulting state.",standardDefinition:"Repeated delivery preserves one resulting operation without duplicate state changes.",technicalDefinition:"",whyItMatters:"",examples:["Replaying a recorded request returns the original result."],nonExamples:["Retrying a charge creates an additional charge."],commonMisconceptions:[],commonConfusions:[],prerequisiteSuggestions:[],relatedSuggestions:[],personalTagSuggestions:[],canonicalTagSuggestions:[],confidence:1,ambiguityNotes:[]}}))};
 const imported=await d.importDefinitionResult(job.jobId,result);await d.applyDefinitionProposalDecision(imported.proposalIds[0],{action:"accept",operationId:"practice:browser-accept-definition",makePreferred:true});
 for(let i=0;i<20;i++) {
  const mode=i%4===0?"applied-scenario":i%4===1?"misconception-challenge":i%4===2?"relationship-reasoning":"definition-recognition";
  const j=await p.createQuestionJob({nodeIds:[item.nodeId],modes:[mode],id:`practice:job:${i}`}),it=j.items[0];
  const question={schemaVersion:"context-lexicon.practice-question/1.0",id:`practice:q:${i}`,version:1,nodeId:item.nodeId,sourceDefinitionVersionId:it.sourceDefinitionVersionId,mode,prompt:`Case ${i+1}: Which behavior safely handles a retry?`,options:[{id:"same",label:"Return the existing operation result.",kind:"choice"},{id:"duplicate",label:"Create another charge on every retry.",kind:"choice"},{id:"discard",label:"Discard all recorded operation results.",kind:"choice"},{id:"random",label:"Choose a random replacement operation.",kind:"choice"}],correctOptionIds:["same"],difficulty:0.8,qualityConfidence:1,provenance:{kind:"manual-llm"},status:"proposed",interaction:"single",explanation:"A replay retains the same result and avoids duplicate effects."};
  const response={schemaVersion:"context-lexicon.question-result/1.0",jobId:j.id,provider:"Synthetic fixture",model:"none",generatedAt:t,items:[{itemId:it.itemId,nodeId:it.nodeId,sourceDefinitionVersionId:it.sourceDefinitionVersionId,question}],missingItemIds:[]};
  const report=await p.importQuestionResult(j.id,response);await p.reviewProposal(report.proposalIds[0],"accept");
 }
 return {nodeId:item.nodeId};
}
