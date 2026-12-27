import { createId, nowIso } from "../domain/model.js";
import { validatePractice, immutableQuestion } from "../domain/practiceContracts.js";
import { recomputeFamiliarity } from "../domain/practiceScoring.js";
import { createPracticeSessionPlan, evaluatePracticeAnswer, advancePracticeSession, abandonPracticeSession, candidateRank, seededTie, selectionFilter } from "../domain/practiceSession.js";
import { generateLocalQuestionSet } from "../domain/practiceQuestions.js";
import { reconcileQuestionResult, QUESTION_JOB_INSTRUCTIONS, sameProposal } from "../domain/practiceJobs.js";
import { equivalent, inspectJson, fail } from "../domain/dictionaryValidation.js";
import { isActiveEdge } from "../domain/graph.js";
import { ALL_TRANSACTIONAL_STORES } from "./storeCatalog.js";
import { collectPages, appendEvent, activityRecord } from "./dictionaryOperations.js";
import { ensureLearner } from "./learningRepository.js";
const typeOf={questionBank:"practice-question",questionJobs:"question-job",questionProposals:"question-proposal",practiceSessions:"practice-session",practiceAnswers:"practice-answer",practiceProjections:"practice-projection"};
async function save(tx,store,record,add=false) { const value=validatePractice(typeOf[store],record); await tx[add?"add":"put"](store,value); return value; }
async function syncQuestionJobStatus(tx,jobId) {
 if(!jobId) return null;
 const job=await tx.get("questionJobs",jobId); if(!job) fail("PRACTICE_JOB_ID","The question job is missing.");
 const statusByItem=new Map(); let cursor=null;
 do {
  const page=await tx.page("questionProposals",{index:"jobPage",prefix:[jobId],limit:250,cursor});
  for(const proposal of page.records) statusByItem.set(proposal.itemId,proposal.status);
  cursor=page.nextCursor;
 } while(cursor);
 const missing=job.items.some(item=>!statusByItem.has(item.itemId));
 const needsRepair=[...statusByItem.values()].some(status=>status==="needs-repair");
 const completed=!missing&&job.items.every(item=>["accepted","rejected"].includes(statusByItem.get(item.itemId)));
 const status=completed?"completed":missing||needsRepair?"partial":"imported";
 return job.status===status?job:save(tx,"questionJobs",{...job,status});
}
export async function invalidateDefinitionQuestions(tx,definitionId,timestamp) {
 if(!definitionId) return;
 let cursor=null;
 do {
  const page=await tx.page("questionBank",{index:"definitionPage",prefix:[definitionId,"active"],limit:250,cursor});
  for(const q of page.records) await save(tx,"questionBank",{...q,status:"retired",reviewRequired:true,retiredAt:timestamp,retirementReason:"source-superseded"});
  cursor=page.nextCursor;
 } while(cursor);
}
async function sourceIdentity(tx,q,{current=false}={}) {
 const node=await tx.get("nodes",q.nodeId), definition=await tx.get("definitionVersions",q.sourceDefinitionVersionId);
 const entry=definition?await tx.get("glossaryEntries",definition.glossaryEntryId):null;
 if(!node||node.status==="rejected"||!definition||definition.status!=="accepted"||definition.nodeId!==q.nodeId||!entry||entry.nodeId!==q.nodeId) fail("PRACTICE_REFERENCE","Practice requires a live canonical sense and its accepted definition.");
 if(current&&(entry.status!=="active"||entry.preferredDefinitionVersionId!==definition.id)) fail("PRACTICE_SOURCE_STALE","The source definition is no longer preferred. Create and review a new question.");
 for(const option of q.options??[]) if(option.nodeId) {
  const other=await tx.get("nodes",option.nodeId);
  if(!other||other.status==="rejected") fail("PRACTICE_REFERENCE","An option references a missing or rejected canonical sense.");
  if(other.id!==node.id&&other.normalizedLabel===node.normalizedLabel&&!option.label.includes(other.id)) fail("PRACTICE_AMBIGUOUS_SENSE","Disambiguate equal-label canonical senses explicitly before approval.");
 }
 return {node,definition,entry};
}
export async function recomputeInTransaction(tx,learnerProfileId,nodeId,timestamp,{persist=true}={}) {
 const state=await tx.getByIndex("learningStates","learnerNodeKey",[learnerProfileId,nodeId]);
 const answers=await collectPages(tx,"practiceAnswers",{index:"learnerNodeTime",prefix:[learnerProfileId,nodeId]},100000);
 const projection={schemaVersion:"context-lexicon.practice-projection/1.0",id:`projection:${learnerProfileId}:${nodeId}`,learnerProfileId,nodeId,...recomputeFamiliarity({selfLevel:state?.selfLevel??null,answers,now:timestamp}),computedAt:timestamp};
 if(persist) await save(tx,"practiceProjections",projection);
 return projection;
}
export class PracticeRepository {
 constructor(database,{clock=nowIso,inject=()=>{}}={}) { this.database=database;this.clock=clock;this.inject=inject; }
 transaction(callback,mode="readwrite") { return this.database.runTransaction(ALL_TRANSACTIONAL_STORES,callback,{mode}); }
 getQuestion(id) { return this.database.get("questionBank",id); }
 getSession(id) { return this.database.get("practiceSessions",id); }
 getJob(id) { return this.database.get("questionJobs",id); }
 getQuestionPage({nodeId=null,mode=null,status="active",sourceDefinitionVersionId=null,cursor=null,limit=50}={}) {
  const index=sourceDefinitionVersionId?"definitionPage":nodeId?"nodePage":mode?"modePage":"statusPage";
  const prefix=sourceDefinitionVersionId?[sourceDefinitionVersionId]:nodeId?[nodeId]:mode?[mode]:[];
  if(status) prefix.push(status);
  return this.database.page("questionBank",{index,prefix:prefix.length?prefix:null,cursor,limit,query:JSON.stringify({nodeId,mode,status,sourceDefinitionVersionId}),match:q=>(!status||q.status===status)&&(!mode||q.mode===mode)});
 }
 getQuestionHistory(nodeId,options={}) { return this.getQuestionPage({...options,nodeId,status:null}); }
 getProposalPage({jobId=null,status="awaiting-approval",cursor=null,limit=20}={}) { return this.database.page("questionProposals",{index:jobId?"jobPage":"statusPage",prefix:jobId?[jobId]:[status],cursor,limit}); }
 getJobPage({cursor=null,limit=5}={}) { return this.database.page("questionJobs",{cursor,limit}); }
 getEvidencePage(learnerProfileId,nodeId,{cursor=null,limit=50}={}) { return this.database.page("practiceAnswers",{index:"learnerNodeTime",prefix:[learnerProfileId,nodeId],cursor,limit}); }
 getSessionAnswers(sessionId,{cursor=null,limit=20}={}) { return this.database.page("practiceAnswers",{index:"sessionPage",prefix:[sessionId],cursor,limit}); }
 getDuePage(learnerProfileId="learner:default",{cursor=null,limit=50,now=this.clock()}={}) { return this.database.page("practiceProjections",{index:"duePage",lower:[learnerProfileId,""],upper:[learnerProfileId,now,[]],cursor,limit}); }
 async familiarity(nodeId,learnerProfileId="learner:default",{persist=false,now=this.clock()}={}) { return this.transaction(tx=>recomputeInTransaction(tx,learnerProfileId,nodeId,now,{persist}),persist?"readwrite":"readonly"); }
 async stageLocal(nodeId,{limit=100}={}) {
  if(!Number.isInteger(limit)||limit<1||limit>100) fail("PRACTICE_LIMIT","Local candidate pages are limited to 100 entries.");
  return this.transaction(async tx=>{
   const entry=await tx.getByIndex("glossaryEntries","nodeId",nodeId);
   if(!entry?.preferredDefinitionVersionId) fail("PRACTICE_SOURCE","Accept a preferred definition in Dictionary first.");
   const {node,definition}=await sourceIdentity(tx,{nodeId,sourceDefinitionVersionId:entry.preferredDefinitionVersionId},{current:true});
   const nearby=await tx.page("glossaryEntries",{index:"statusPage",prefix:["active"],limit}); const candidates=[];
   for(const candidate of nearby.records) {
    if(!candidate.preferredDefinitionVersionId) continue;
    const other=await tx.get("nodes",candidate.nodeId), def=await tx.get("definitionVersions",candidate.preferredDefinitionVersionId);
    if(other&&other.status!=="rejected"&&def&&other.tags?.some(tag=>node.tags?.includes(tag))) candidates.push({node:other,definition:def});
   }
   const questions=generateLocalQuestionSet({node,definition,candidates,seed:"accepted-local"});
   const graphEdges=(await tx.getAll("edges")).filter(e=>isActiveEdge(e,{minimumConfidence:0.8})&&e.sourceNodeId===nodeId);
   const allowedRelations=["IN_DOMAIN","SPECIALIZES","PREREQUISITE_FOR","PART_OF","CONTRASTS_WITH"];
   for(const edge of graphEdges.filter(e=>allowedRelations.includes(e.relationType)).slice(0,4)) {
    const target=await tx.get("nodes",edge.targetNodeId);if(!target||target.status==="rejected")continue;
    // This is a recorded-graph lookup, not applied transfer evidence. Pair matching
    // deliberately retains the checkpoint's recognition evidence ceiling.
    const options=allowedRelations.map(relation=>({id:`relation:${relation}`,label:`${node.canonicalLabel} (${node.id}) → ${relation} → ${target.canonicalLabel} (${target.id})`,kind:"choice",nodeId:target.id}));
    if(!options.some(o=>o.id===`relation:${edge.relationType}`))continue;
    const actual=graphEdges.filter(e=>e.targetNodeId===target.id).map(e=>`relation:${e.relationType}`);
    const key=options.filter(o=>actual.includes(o.id)).map(o=>o.id);if(key.length===options.length)continue;
    questions.push({schemaVersion:"context-lexicon.practice-question/1.0",id:`question:edge:${edge.id}:${definition.id}`,version:1,nodeId,sourceDefinitionVersionId:definition.id,mode:"pair-matching",prompt:"Select the mappings recorded in the accepted high-confidence graph for these exact senses.",options,correctOptionIds:key,difficulty:0.4,qualityConfidence:edge.confidence??1,provenance:{kind:"deterministic-local",generatorVersion:"context-lexicon.local-question-generator/1.0"},status:"active"});
   }
   const tags=[...new Set(node.tags??[])].sort().slice(0,3);
   const otherTags=[...new Set(candidates.flatMap(c=>c.node.tags??[]))].filter(tag=>!tags.includes(tag)&&!node.tags.includes(tag)).sort().slice(0,3);
   if(tags.length&&otherTags.length)questions.push({schemaVersion:"context-lexicon.practice-question/1.0",id:`question:tags:${node.id}:${definition.id}`,version:1,nodeId,sourceDefinitionVersionId:definition.id,mode:"categorization",prompt:`Which supplied canonical categories are recorded for “${node.canonicalLabel}” (${node.id})?`,options:[...tags,...otherTags].map((tag,i)=>({id:`tag:${i}`,label:tag,kind:"category"})),correctOptionIds:tags.map((_,i)=>`tag:${i}`),difficulty:0.4,qualityConfidence:1,provenance:{kind:"deterministic-local",generatorVersion:"context-lexicon.local-question-generator/1.0"},status:"active"});
   // Non-examples carry the accepted negative key without inventing factual distractors.
   const example=questions.find(q=>q.mode==="example-identification");
   if(example) questions.push({...example,id:example.id+":non",mode:"non-example-identification",prompt:`Which supplied options are non-examples of “${node.canonicalLabel}”?`,correctOptionIds:example.options.filter(o=>!example.correctOptionIds.includes(o.id)).map(o=>o.id)});
   const result=[];
   for(const original of questions) {
    const q={...original,status:"proposed",interaction:original.correctOptionIds.length===1?"single":"multiple"};
    try { validatePractice("practice-question",q); } catch(error) { if(error.code==="PRACTICE_AMBIGUOUS_OPTIONS") continue; throw error; }
    const id="proposal:"+q.id, old=await tx.get("questionProposals",id);
    if(old) { result.push(old); continue; }
    result.push(await save(tx,"questionProposals",{schemaVersion:"context-lexicon.question-proposal/1.0",id,jobId:null,itemId:q.id,nodeId,sourceDefinitionVersionId:definition.id,question:q,status:"awaiting-approval",createdAt:this.clock(),reviewedAt:null,acceptedQuestionId:null,diagnostics:[]},true));
   }
   return {proposals:result,scanned:nearby.visited,capped:Boolean(nearby.nextCursor)};
  });
 }
 async createQuestionJob({nodeIds,modes=["applied-scenario"],id=createId("question-job"),repairOfJobId=null,repairItemIds=[],reviseQuestionId=null}) {
  inspectJson({nodeIds,modes,id,repairOfJobId,repairItemIds,reviseQuestionId});
  if(!Array.isArray(nodeIds)||!nodeIds.length||nodeIds.length*modes.length>100||new Set(nodeIds).size!==nodeIds.length||!modes.length||new Set(modes).size!==modes.length) fail("PRACTICE_LIMIT","Choose 1-100 distinct question items.");
  return this.transaction(async tx=>{
   const old=await tx.get("questionJobs",id); if(old) fail("PRACTICE_JOB_EXISTS","Reopen the existing immutable job or use a new job identity.");
   const parent=repairOfJobId?await tx.get("questionJobs",repairOfJobId):null;
   if(repairOfJobId&&(!parent||!repairItemIds.length||repairItemIds.some(x=>!parent.items.some(i=>i.itemId===x)))) fail("PRACTICE_REPAIR_ID","Repair items must belong to the original job.");
   const revision=reviseQuestionId?await tx.get("questionBank",reviseQuestionId):null;
   if(reviseQuestionId&&(!revision||nodeIds.length!==1||nodeIds[0]!==revision.nodeId||modes.length!==1))fail("PRACTICE_REVISION","A revision job targets exactly one accepted question sense and mode.");
   const items=[];
   for(const nodeId of nodeIds) {
    const entry=await tx.getByIndex("glossaryEntries","nodeId",nodeId);
    if(!entry?.preferredDefinitionVersionId) fail("PRACTICE_SOURCE","Every job item needs a preferred accepted definition.");
    const {node,definition}=await sourceIdentity(tx,{nodeId,sourceDefinitionVersionId:entry.preferredDefinitionVersionId},{current:true});
    for(const mode of modes) items.push({itemId:`${id}:item:${items.length}`,nodeId,sourceDefinitionVersionId:definition.id,canonicalLabel:node.canonicalLabel,definition:definition.standardDefinition,mode,...(revision?{supersedesQuestionId:revision.id,questionVersion:revision.version+1}:{})});
   }
   return save(tx,"questionJobs",{schemaVersion:"context-lexicon.question-job/1.0",id,promptVersion:"context-lexicon.question-prompt/1.0",createdAt:this.clock(),instructions:QUESTION_JOB_INSTRUCTIONS,items,repairOfJobId,repairItemIds,status:"exported"},true);
  });
 }
 async createRepairJob(jobId,itemIds) {
  const job=await this.getJob(jobId); if(!job) fail("PRACTICE_JOB_ID","The original question job is missing.");
  if(job.canonicalResolution) fail("CURATION_JOB_RETIRED","Create a new question job after canonical curation.");
  const items=job.items.filter(i=>itemIds.includes(i.itemId));
  if(items.length!==itemIds.length||!items.length) fail("PRACTICE_REPAIR_ID","Choose exact missing or repairable items.");
  // Each repair uses exact node/mode pairs, avoiding an unintended cross-product.
  const id=createId("question-job");
  return this.transaction(async tx=>{
   const repaired=[];
   for(const item of items) {
    await sourceIdentity(tx,item,{current:true});
    const existing=await tx.getByIndex("questionProposals","jobItem",[jobId,item.itemId]);
    if(existing&&existing.status!=="needs-repair") fail("PRACTICE_REPAIR_STATE","Only missing or explicitly repairable items can be repaired.");
    repaired.push({...item,itemId:`${id}:item:${repaired.length}`});
   }
   return save(tx,"questionJobs",{...job,id,items:repaired,repairOfJobId:jobId,repairItemIds:itemIds,createdAt:this.clock(),status:"exported"},true);
  });
 }
 async importQuestionResult(jobId,raw) {
  const job=await this.getJob(jobId); if(!job) fail("PRACTICE_JOB_ID","The question job is missing.");
  if(job.canonicalResolution) fail("CURATION_JOB_RETIRED","Create a new question job after canonical curation.");
  const report=reconcileQuestionResult(job,raw);
  return this.transaction(async tx=>{
   const current=await tx.get("questionJobs",jobId); if(!current||!equivalent(current.items,job.items)) fail("PRACTICE_JOB_STALE","The question job changed.");
   const proposalIds=[];
   for(const item of report.proposals) {
    await sourceIdentity(tx,item.question,{current:true});
    const proposal={schemaVersion:"context-lexicon.question-proposal/1.0",id:`proposal:${jobId}:${item.itemId}`,jobId,itemId:item.itemId,nodeId:item.question.nodeId,sourceDefinitionVersionId:item.question.sourceDefinitionVersionId,question:item.question,status:"awaiting-approval",createdAt:this.clock(),reviewedAt:null,acceptedQuestionId:null,diagnostics:[]};
    const old=await tx.getByIndex("questionProposals","jobItem",[jobId,item.itemId]);
    if(old&&!sameProposal(old,proposal)) fail("PRACTICE_PROPOSAL_CONFLICT","This item already has different proposal content. Use a repair job.");
    if(!old) await save(tx,"questionProposals",proposal,true);
    proposalIds.push(old?.id??proposal.id);
   }
   await save(tx,"questionJobs",{...current,status:report.missing.length||report.repairable.length?"partial":"imported"});
   return {...report,proposals:undefined,proposalIds};
  });
 }
 async reviewProposal(id,decision,{activate=true,learnerProfileId="learner:default"}={}) {
  if(!["accept","reject","repair"].includes(decision)) fail("PRACTICE_DECISION","Choose explicit approval, rejection or repair.");
  return this.transaction(async tx=>{
   const proposal=await tx.get("questionProposals",id); if(!proposal) fail("PRACTICE_PROPOSAL","The proposal is missing.");
   if(proposal.status==="accepted"&&decision==="accept") { const question=await tx.get("questionBank",proposal.acceptedQuestionId); await syncQuestionJobStatus(tx,proposal.jobId); return question; }
   if(proposal.canonicalResolution&&decision==="accept") fail("CURATION_PROPOSAL_REVIEW","Create and review a new question version after canonical curation.");
   if(proposal.status!=="awaiting-approval") fail("PRACTICE_PROPOSAL_STATE","The proposal is no longer awaiting approval.");
   const timestamp=this.clock();
   if(decision!=="accept") {
    const reviewed=await save(tx,"questionProposals",{...proposal,status:decision==="reject"?"rejected":"needs-repair",reviewedAt:timestamp});
    await syncQuestionJobStatus(tx,proposal.jobId); return reviewed;
   }
   await ensureLearner(tx,timestamp);
   await sourceIdentity(tx,proposal.question,{current:true});
   const q={...proposal.question,status:"accepted",provenance:{...proposal.question.provenance,acceptedBy:learnerProfileId,acceptedAt:timestamp},reviewRequired:false,retiredAt:null,retirementReason:null};
   if(q.supersedesId){const old=await tx.get("questionBank",q.supersedesId);if(!old||old.nodeId!==q.nodeId||q.version!==old.version+1)fail("PRACTICE_REVISION","A question revision must reference the earlier version of this canonical sense.");}
   if(await tx.get("questionBank",q.id)) fail("PRACTICE_IMMUTABLE","Accepted question identities cannot be overwritten.");
   await save(tx,"questionBank",q,true); this.inject("question-accepted");
   if(activate) { q.status="active"; await save(tx,"questionBank",q); }
   await save(tx,"questionProposals",{...proposal,status:"accepted",reviewedAt:timestamp,acceptedQuestionId:q.id});
   await syncQuestionJobStatus(tx,proposal.jobId);
   return q;
  });
 }
 async setQuestionStatus(id,status) {
  if(!["active","retired"].includes(status)) fail("PRACTICE_STATUS","Choose activation or retirement.");
  return this.transaction(async tx=>{
   const q=await tx.get("questionBank",id); if(!q) fail("PRACTICE_QUESTION","The question is missing.");
   if(q.status===status) return q;
   if(status==="active") { if(q.status!=="accepted") fail("PRACTICE_IMMUTABLE","A retired question requires a new reviewed version."); await sourceIdentity(tx,q,{current:true}); }
   return save(tx,"questionBank",{...q,status,retiredAt:status==="retired"?this.clock():null,retirementReason:status==="retired"?"explicit":null});
  });
 }
 async currentSession(learnerProfileId="learner:default") {
  return this.transaction(async tx=>{
   const rows=[];
   for(const status of ["active","paused"]) rows.push(...(await tx.page("practiceSessions",{index:"learnerStatus",prefix:[learnerProfileId,status],limit:2})).records);
   if(rows.length>1) fail("PRACTICE_MULTIPLE_SESSIONS","Multiple unfinished sessions require explicit abandonment.");
   return rows[0]??null;
  },"readonly");
 }
 async candidatePage(tx,{selection,learnerProfileId,cursor,now,edges,projections=new Map(),limit=100}) {
  const questionPage=await tx.page("questionBank",{index:selection.kind==="node"?"nodePage":"statusPage",prefix:selection.kind==="node"?[selection.value,"active"]:["active"],cursor,limit});
  const candidates=[];
  for(const q of questionPage.records) {
   if (selection.kind === "nodes" && !selection.nodeIds?.includes(q.nodeId)) continue;
   let identity;try {identity=await sourceIdentity(tx,q,{current:true});}catch(error){if(["PRACTICE_REFERENCE","PRACTICE_SOURCE_STALE"].includes(error.code))continue;throw error;}
   const {node,entry}=identity;
   let projection=projections.get(node.id);
   if(!projection) { projection=await recomputeInTransaction(tx,learnerProfileId,node.id,now,{persist:false}); projections.set(node.id,projection); }
   const active=edges.filter(e=>isActiveEdge(e)&&(e.sourceNodeId===node.id||e.targetNodeId===node.id));
   const candidate={question:q,nodeId:node.id,projection,favorite:entry.favorite,tags:[...entry.personalTags,...node.tags],domains:active.filter(e=>e.relationType==="IN_DOMAIN"&&e.sourceNodeId===node.id).map(e=>e.targetNodeId),neighborhoodNodeIds:active.map(e=>e.sourceNodeId===node.id?e.targetNodeId:e.sourceNodeId)};
   if(selectionFilter(candidate,{...selection,now:Date.parse(now)})) candidates.push(candidate);
  }
  return {candidates,nextCursor:questionPage.nextCursor,visited:questionPage.visited};
 }
 async dueCandidatePage(tx,{learnerProfileId,now,limit=250}) {
  const due=new Map(); let projectionCursor=null,visited=0;
  do {
   const projectionPage=await tx.page("practiceProjections",{index:"duePage",lower:[learnerProfileId,""],upper:[learnerProfileId,now,[]],cursor:projectionCursor,limit});
   visited+=projectionPage.visited;
   for(const projection of projectionPage.records) due.set(projection.nodeId,projection);
   projectionCursor=projectionPage.nextCursor;
   if(visited>50000) fail("PRACTICE_LIMIT","Due projection inventory exceeds the supported indexed selection budget.");
  } while(projectionCursor);
  const candidates=[]; let questionCursor=null,questionVisited=0;
  do {
   const questionPage=await tx.page("questionBank",{index:"statusPage",prefix:["active"],cursor:questionCursor,limit});
   questionVisited+=questionPage.visited;
   for(const q of questionPage.records) {
    const projection=due.get(q.nodeId);
    if(projection) candidates.push({question:q,nodeId:q.nodeId,projection});
   }
   questionCursor=questionPage.nextCursor;
   if(questionVisited>50000) fail("PRACTICE_LIMIT","Active question inventory exceeds the supported indexed selection budget.");
  } while(questionCursor);
  return {candidates,visited,questionVisited};
 }
 async createSession({id=createId("practice-session"),seed=createId("seed"),size=10,selection={kind:"mixed"},feedbackMode="immediate",learnerProfileId="learner:default"}={}) {
  inspectJson({id,seed,size,selection,feedbackMode,learnerProfileId});
  if (selection.kind === "nodes" && (!Array.isArray(selection.nodeIds) || !selection.nodeIds.length || selection.nodeIds.length > 500 || new Set(selection.nodeIds).size !== selection.nodeIds.length)) fail("PRACTICE_SELECTION", "Choose from 1 to 500 unique canonical IDs.");
  if(![5,10,20].includes(size)) fail("PRACTICE_SIZE","Choose exactly 5, 10 or 20 questions.");
  return this.transaction(async tx=>{
   const replay=await tx.get("practiceSessions",id);
   if(replay) { if(replay.seed!==seed||replay.questionRefs.length!==size||!equivalent(replay.selection,selection)||replay.feedbackMode!==feedbackMode||replay.learnerProfileId!==learnerProfileId) fail("PRACTICE_REPLAY_CONFLICT","The session identity was used for different inputs."); return replay; }
   const now=this.clock(); await ensureLearner(tx,now);
   if(!await tx.get("learnerProfiles",learnerProfileId)) fail("PRACTICE_LEARNER","The learner profile is missing.");
   for(const status of ["active","paused"]) if((await tx.page("practiceSessions",{index:"learnerStatus",prefix:[learnerProfileId,status],limit:1})).records.length) fail("PRACTICE_SESSION_OPEN","Resume or explicitly abandon the unfinished session first.");
   let cursor=null,best=[],visited=0;
   const rank=(a,b)=>candidateRank(b,Date.parse(now))-candidateRank(a,Date.parse(now))||seededTie(seed,a.question.id)-seededTie(seed,b.question.id)||a.question.id.localeCompare(b.question.id);
   if(selection.kind==="due") {
    const page=await this.dueCandidatePage(tx,{learnerProfileId,now});
    page.candidates.sort(rank);
    for(const candidate of page.candidates) {
     try { await sourceIdentity(tx,candidate.question,{current:true}); }
     catch(error) { if(["PRACTICE_REFERENCE","PRACTICE_SOURCE_STALE"].includes(error.code)) continue; throw error; }
     best.push(candidate);
     if(best.length===size) break;
    }
   } else {
    const edges=await tx.getAll("edges");
    // The clock and records are stable within this transaction. Reuse each sense's
    // evidence projection across pages; never retain it between sessions.
    const projections=new Map();
    do {
     const page=await this.candidatePage(tx,{selection,learnerProfileId,cursor,now,edges,projections}); visited+=page.visited;
     best.push(...page.candidates); best.sort(rank); best=best.slice(0,size);
     cursor=page.nextCursor;
     if(visited>50000) fail("PRACTICE_LIMIT","Question inventory exceeds the supported 50,000-row selection budget.");
    } while(cursor);
   }
   const session={...createPracticeSessionPlan({id,seed,size,selection,feedbackMode,learnerProfileId,candidates:best,now}),revision:0};
   await save(tx,"practiceSessions",session,true); this.inject("session-created"); return session;
  });
 }
 async commitAnswer({sessionId,expectedIndex,expectedRevision,id,action="answer",selectedOptionIds=[],confidence=null}) {
  const input=inspectJson({sessionId,expectedIndex,expectedRevision,id,action,selectedOptionIds,confidence});
  return this.transaction(async tx=>{
   const session=await tx.get("practiceSessions",sessionId); if(!session) fail("PRACTICE_SESSION","The session is missing.");
   const prior=await tx.get("practiceAnswers",id);
   if(prior) {
    if(prior.sessionId!==sessionId||prior.sessionIndex!==expectedIndex||!equivalent(prior.selectedOptionIds,selectedOptionIds)||prior.confidence!==confidence||(["skip","unsure"].includes(action)?prior.outcome!==action:["skip","unsure"].includes(prior.outcome))) fail("PRACTICE_REPLAY_CONFLICT","The answer identity was already used for different evidence.");
    return {answer:prior,session,projection:await recomputeInTransaction(tx,prior.learnerProfileId,prior.nodeId,this.clock(),{persist:false}),replayed:true};
   }
   if(session.status!=="active"||session.currentIndex!==expectedIndex||session.revision!==expectedRevision) fail("PRACTICE_STALE_WRITE","The session advanced or paused elsewhere. Resume its saved state.");
   const ref=session.questionRefs[session.currentIndex],question=await tx.get("questionBank",ref.questionId);
   if(!question) fail("PRACTICE_REFERENCE","The saved question version is missing.");
   // Retirement does not change the already persisted question sequence or erase answers.
   const answer={...evaluatePracticeAnswer({...input,session,question,answeredAt:this.clock()}),sessionIndex:expectedIndex};
   if(answer.outcome==="correct"&&["definition-recognition","reverse-recognition","pair-matching"].includes(answer.mode)) {
    const recent=await tx.page("practiceAnswers",{index:"questionPage",lower:[question.id,question.version,new Date(Date.parse(answer.answeredAt)-86400000).toISOString()],upper:[question.id,question.version,answer.answeredAt,[]],limit:1,match:a=>a.learnerProfileId===answer.learnerProfileId&&a.outcome==="correct"});
    if(recent.records.length) answer.repeatSuppressed=true;
   }
   await save(tx,"practiceAnswers",answer,true); this.inject("answer-added");
   const next={...advancePracticeSession(session,answer),revision:session.revision+1}; await save(tx,"practiceSessions",next);
   await appendEvent(tx,activityRecord({id:`event:${answer.id}`,eventType:"practice_answered",entityType:"practice-answer",entityId:answer.id,nodeId:answer.nodeId,learnerProfileId:answer.learnerProfileId,operationId:answer.id,timestamp:answer.answeredAt,decision:action==="skip"?"skip":null})); this.inject("answer-event");
   const projection=await recomputeInTransaction(tx,answer.learnerProfileId,answer.nodeId,answer.answeredAt);this.inject("answer-projection");
   return {answer,session:next,projection,replayed:false};
  });
 }
 async changeSession(id,action,expectedRevision) {
  if(!["pause","resume","abandon"].includes(action)) fail("PRACTICE_SESSION_ACTION","Choose pause, resume or abandon.");
  return this.transaction(async tx=>{
   const old=await tx.get("practiceSessions",id);if(!old) fail("PRACTICE_SESSION","The session is missing.");
   if(old.revision!==expectedRevision) fail("PRACTICE_STALE_WRITE","The session changed elsewhere. Reload its saved state.");
   if(!["active","paused"].includes(old.status)) fail("PRACTICE_SESSION_TERMINAL","Completed or abandoned sessions cannot resume.");
   const timestamp=this.clock();
   const next=action==="abandon"?abandonPracticeSession({...old,status:"active"},timestamp):{...old,status:action==="pause"?"paused":"active",updatedAt:timestamp};
   await save(tx,"practiceSessions",{...next,revision:old.revision+1});return {...next,revision:old.revision+1};
  });
 }
}
