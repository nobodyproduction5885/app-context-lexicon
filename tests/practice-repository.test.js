import test from "node:test";
import assert from "node:assert/strict";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";
import { DictionaryRepository } from "../app/src/data/dictionaryRepository.js";
import { PracticeRepository } from "../app/src/data/practiceRepository.js";
import { PersonalDataService } from "../app/src/data/personalBackup.js";
import { ResetService } from "../app/src/data/resetService.js";
import { LearningRepository } from "../app/src/data/learningRepository.js";
import { prepareProposal, clock } from "./helpers/dictionaryFixtures.js";
import { validatePractice, PRACTICE_SCHEMAS } from "../app/src/domain/practiceContracts.js";
import { recomputeFamiliarity } from "../app/src/domain/practiceScoring.js";
export async function fixture(count=20) {
 const db=new DictionaryMemoryDatabase(),dictionary=new DictionaryRepository(db,{clock}),practice=new PracticeRepository(db,{clock});
 const setup=await prepareProposal(dictionary);
 const definition=await dictionary.applyDefinitionProposalDecision(setup.proposalId,{action:"accept",operationId:"accept:fixture",makePreferred:true});
 const entry=await dictionary.getGlossaryEntryByNode(setup.item.nodeId);
 const source=await db.get("definitionVersions",entry.preferredDefinitionVersionId);
 for(let i=0;i<count;i++) {
  const mode=i%3===0?"applied-scenario":i%3===1?"misconception-challenge":"definition-recognition";
  const job=await practice.createQuestionJob({nodeIds:[setup.item.nodeId],modes:[mode],id:`job:${i}`});
  const item=job.items[0],question={schemaVersion:"context-lexicon.practice-question/1.0",id:`q:${i}`,version:1,nodeId:item.nodeId,sourceDefinitionVersionId:item.sourceDefinitionVersionId,mode,prompt:`Choose the justified option for case ${i}.`,options:[{id:"correct",label:`Correct case ${i}`,kind:"choice"},{id:"wrong",label:`Wrong case ${i}`,kind:"choice"}],correctOptionIds:["correct"],difficulty:0.8,qualityConfidence:0.9,provenance:{kind:"manual-llm"},status:"proposed",interaction:"single"};
  const raw={schemaVersion:"context-lexicon.question-result/1.0",jobId:job.id,provider:"fixture",model:"fixture",generatedAt:clock(),items:[{itemId:item.itemId,nodeId:item.nodeId,sourceDefinitionVersionId:item.sourceDefinitionVersionId,question}],missingItemIds:[]};
  const imported=await practice.importQuestionResult(job.id,raw);await practice.reviewProposal(imported.proposalIds[0],"accept");
 }
 return {db,dictionary,practice,nodeId:setup.item.nodeId,entry,source};
}
const commit=(practice,s,index=s.currentIndex,extra={})=>practice.commitAnswer({sessionId:s.id,expectedIndex:index,expectedRevision:s.revision,id:`a:${s.id}:${index}`,action:"answer",selectedOptionIds:["correct"],confidence:null,...extra});
test("Practice approval is explicit, sessions are exact, adaptive and atomically resumable",async()=>{
 const {db,practice,nodeId}=await fixture();
 for(const size of [5,10,20]) {
  const s=await practice.createSession({id:`session:${size}`,seed:"stable",size});assert.equal(s.questionRefs.length,size);if(size===5) assert.equal(s.questionRefs[0].mode,"applied-scenario");
  const answer=await commit(practice,s,0,{action:"unsure",selectedOptionIds:[]});assert.equal(answer.answer.outcome,"unsure");assert.ok(answer.projection.currentReadiness<80);
  const replay=await commit(practice,s,0,{action:"unsure",selectedOptionIds:[]});assert.equal(replay.replayed,true);
  await assert.rejects(()=>commit(practice,s),{code:"PRACTICE_REPLAY_CONFLICT"});
  const paused=await practice.changeSession(s.id,"pause",answer.session.revision);assert.equal((await practice.currentSession()).status,"paused");
  assert.deepEqual(paused.questionRefs,s.questionRefs);await assert.rejects(()=>practice.createSession({size:5}),{code:"PRACTICE_SESSION_OPEN"});
  const resumed=await new PracticeRepository(db,{clock}).changeSession(s.id,"resume",paused.revision);assert.deepEqual(resumed.questionRefs,s.questionRefs);
  await practice.changeSession(s.id,"abandon",resumed.revision);assert.equal((await practice.getEvidencePage("learner:default",nodeId)).records.length,[5,10,20].indexOf(size)+1);
 }
 assert.ok(!db.getAllReads.some(name=>["practiceAnswers","practiceSessions","questionBank"].includes(name)));
});
test("answer, advancement, event and projection failures roll back together; stale writes fail",async()=>{
 for(const stage of ["answer-added","answer-event","answer-projection"]) {
  const {db,practice}=await fixture(5),s=await practice.createSession({size:5}),before=db.digest();practice.inject=current=>{if(current===stage)throw new Error("injected");};
  await assert.rejects(()=>commit(practice,s),/injected/);assert.equal(db.digest(),before);
  practice.inject=()=>{};await commit(practice,s);await assert.rejects(()=>commit(practice,s,0,{id:"different-answer"}),{code:"PRACTICE_STALE_WRITE"});
 }
});
test("immutable acceptance, source invalidation and retirement preserve exact historical answers",async()=>{
 const {practice,dictionary,db,entry,source}=await fixture(5);const s=await practice.createSession({size:5}),answered=await commit(practice,s);
 const question=await practice.getQuestion(answered.answer.questionId);await practice.setQuestionStatus(question.id,"retired");assert.deepEqual(await db.get("practiceAnswers",answered.answer.id),answered.answer);
 await assert.rejects(()=>practice.setQuestionStatus(question.id,"active"),{code:"PRACTICE_IMMUTABLE"});
 const next={...source,id:"definition:new",versionNumber:source.versionNumber+1,supersedesId:source.id};await db.put("definitionVersions",next);await dictionary.setPreferredDefinition(entry.id,next.id,"prefer:new");
 assert.equal((await practice.getQuestionPage()).records.length,0);const current=await practice.getSession(s.id);assert.deepEqual(current.questionRefs,s.questionRefs);
 assert.equal((await commit(practice,current)).session.currentIndex,2);
});
test("personal backup v2 round trips and scopes preserve data on failed restore/reset",async()=>{
 const {db,practice,nodeId}=await fixture(5),s=await practice.createSession({size:5});await commit(practice,s);
 const personal=new PersonalDataService(db,{clock}),backup=await personal.exportPersonalBackup();assert.equal(backup.schemaVersion,"context-lexicon.personal-backup/2.0");assert.equal(backup.data.practiceAnswers.length,1);
 assert.equal(Object.hasOwn(await personal.exportGlossaryPack(),"practiceAnswers"),false);
 const reset=new ResetService(db,{clock}),blocked=await reset.planReset("clear-dictionary-content");assert.equal(blocked.plan.blocking,true);const before=db.digest();await assert.rejects(()=>reset.commitReset(blocked.plan,blocked.plan.confirmation),{code:"PRACTICE_RESET_DEPENDENCY"});assert.equal(db.digest(),before);
 const clear=await reset.planReset("clear-personal-activity");reset.inject=stage=>{if(stage==="reset-store")throw new Error("reset failure");};await assert.rejects(()=>reset.commitReset(clear.plan,clear.plan.confirmation),/reset failure/);assert.equal(db.digest(),before);
 reset.inject=()=>{};await reset.commitReset(clear.plan,clear.plan.confirmation);assert.equal((await practice.currentSession()),null);assert.equal((await practice.familiarity(nodeId)).evidenceStatus,"untested");
 const resetPolicies=await db.getAll("progressPolicies"),plan=await personal.planPersonalBackupRestore(backup);await personal.commitPersonalBackupRestore(plan);
 const restored=await personal.exportPersonalBackup();assert.equal(restored.schemaVersion,"context-lexicon.personal-backup/5.0");
 for(const name of Object.keys(backup.data)) assert.deepEqual(restored.data[name],backup.data[name]);
 assert.deepEqual(restored.data.progressPolicies,resetPolicies);
 for(const name of ["xpLedger","achievementGrants","personalRecords"]) assert.deepEqual(restored.data[name],[]);
 const projection=await practice.familiarity(nodeId);assert.deepEqual(projection,backup.data.practiceProjections[0]);
});
test("manual result partial validation, duplicate identity, repair and untrusted strings fail closed",async()=>{
 const {practice,nodeId,db}=await fixture(0),job=await practice.createQuestionJob({nodeIds:[nodeId],modes:["applied-scenario","misconception-challenge"]});
 const item=job.items[0],raw={schemaVersion:"context-lexicon.question-result/1.0",jobId:job.id,provider:"fixture",model:"fixture",generatedAt:clock(),items:[{itemId:item.itemId,nodeId:item.nodeId,sourceDefinitionVersionId:item.sourceDefinitionVersionId,question:{}}],missingItemIds:[job.items[1].itemId]};
 const report=await practice.importQuestionResult(job.id,raw);assert.equal(report.repairable.length,1);assert.equal(report.missing.length,1);assert.equal(await db.count("questionBank"),0);
 const repair=await practice.createRepairJob(job.id,job.items.map(i=>i.itemId));assert.notEqual(repair.id,job.id);assert.equal(repair.items.length,2);
 const before=db.digest();await assert.rejects(()=>practice.importQuestionResult(job.id,{...raw,items:[raw.items[0],raw.items[0]]}));assert.equal(db.digest(),before);
 assert.throws(()=>validatePractice("question-result",JSON.stringify(raw).replace('"question":{}','"question":{"__proto__":{}}')),{code:"DICT_VALIDATION_DANGEROUS_KEY"});
 for(const name of Object.keys(PRACTICE_SCHEMAS)) assert.throws(()=>validatePractice(name,{schemaVersion:"future"}),{code:"PRACTICE_VERSION"});
});
test("confidence and Skip are retained; projections recompute over a multi-year fake clock",async()=>{
 const {practice,nodeId}=await fixture(5);let s=await practice.createSession({size:5});
 const skipped=await commit(practice,s,0,{action:"skip",selectedOptionIds:[],confidence:"guessing"});assert.equal(skipped.projection.evidenceCount,0);s=skipped.session;
 const answered=await commit(practice,s,s.currentIndex,{confidence:"certain"});assert.equal(answered.answer.confidence,"certain");
 const future=await practice.familiarity(nodeId,"learner:default",{now:"2040-01-01T00:00:00.000Z"});assert.equal(future.historicalBest,answered.projection.historicalBest);assert.equal(future.testedMastery,answered.projection.testedMastery);assert.ok(future.freshness>=0.55);assert.ok(future.currentReadiness<answered.projection.currentReadiness);
});

for(const kind of ["node","domain","tag","neighborhood","favorites","untested"]) test(`repository ${kind} selection uses canonical/personal boundaries`,async()=>{
 const {db,practice,nodeId,dictionary,entry}=await fixture(5);
 await db.put("nodes",{id:"domain:fixture",canonicalLabel:"Fixture domain",normalizedLabel:"fixture domain",kind:"domain",status:"accepted",tags:[]});
 await db.put("edges",{id:"edge:fixture",sourceNodeId:nodeId,targetNodeId:"domain:fixture",relationType:"IN_DOMAIN",status:"accepted",confidence:1});
 await dictionary.updateGlossaryMetadata(entry.id,{favorite:true,personalTags:["personal-fixture"]});
 const value=kind==="tag"?"personal-fixture":kind==="node"?nodeId:"domain:fixture";
 const session=await practice.createSession({size:5,selection:{kind,...(["domain","tag","neighborhood","node"].includes(kind)?{value}:{})}});assert.equal(session.questionRefs.length,5);
 await practice.changeSession(session.id,"abandon",session.revision);
 if(["domain","tag","neighborhood","node"].includes(kind)){const before=db.digest();await assert.rejects(()=>practice.createSession({size:5,selection:{kind,value:"absent"}}),/required/);assert.equal(db.digest(),before);}
});
test("unsupported scoring versions fail closed and 100,000 evidence rows preserve historical peaks",{timeout:15000},()=>{
 assert.throws(()=>recomputeFamiliarity({answers:[{scoringVersion:"future",repeatSuppressed:true}]}),/Unsupported/);
 const answers=Array.from({length:100000},(_,i)=>({id:`scale:${i}`,questionId:`q:${i}`,sessionId:`session:${i%100}`,mode:i%2?"applied-scenario":"misconception-challenge",outcome:i<50000?"correct":"incorrect",optionCount:4,answeredAt:new Date(Date.UTC(2026,0,1,0,0,i)).toISOString()}));
 const early=recomputeFamiliarity({selfLevel:4,answers:answers.slice(0,50000),now:"2030-01-01T00:00:00.000Z"});
 const late=recomputeFamiliarity({selfLevel:4,answers,now:"2040-01-01T00:00:00.000Z"});assert.equal(late.historicalBest,early.historicalBest);assert.ok(late.testedMastery<early.testedMastery);assert.ok(late.stabilityDays<early.stabilityDays);
});
test("rapid easy successes are retained with explicit repeat suppression",async()=>{
 const {practice,db}=await fixture(5);
 let s=await practice.createSession({size:5});while(s.status==="active")s=(await commit(practice,s)).session;
 let second=await practice.createSession({size:5});while(second.status==="active")second=(await commit(practice,second)).session;
 const answers=(await practice.getSessionAnswers(second.id)).records;
 assert.ok(answers.some(a=>a.mode==="definition-recognition"&&a.repeatSuppressed));assert.equal(await db.count("practiceAnswers"),10);
});
test("manual revision accepts a new immutable version and retains its predecessor",async()=>{
 const {practice}=await fixture(5);const old=(await practice.getQuestionPage({limit:1})).records[0];
 const job=await practice.createQuestionJob({nodeIds:[old.nodeId],modes:[old.mode],reviseQuestionId:old.id});const item=job.items[0];
 const question={...old,id:"question:revision",version:2,supersedesId:old.id,status:"proposed"};delete question.provenance.acceptedAt;delete question.provenance.acceptedBy;
 const report=await practice.importQuestionResult(job.id,{schemaVersion:"context-lexicon.question-result/1.0",jobId:job.id,provider:"fixture",model:"none",generatedAt:clock(),items:[{itemId:item.itemId,nodeId:item.nodeId,sourceDefinitionVersionId:item.sourceDefinitionVersionId,question}],missingItemIds:[]});
 const next=await practice.reviewProposal(report.proposalIds[0],"accept");assert.equal(next.version,2);assert.equal(next.supersedesId,old.id);assert.equal((await practice.getQuestion(old.id)).version,1);
});

test("equal-timestamp evidence has stable identity ordering and source recomputation",()=>{
 const answers=[{id:"a",sessionId:"s1",mode:"applied-scenario",outcome:"correct",optionCount:4,answeredAt:clock()},{id:"b",sessionId:"s2",mode:"applied-scenario",outcome:"incorrect",optionCount:4,answeredAt:clock()}];
 assert.deepEqual(recomputeFamiliarity({answers,now:clock()}),recomputeFamiliarity({answers:[...answers].reverse(),now:clock()}));
});

test("ordering answers require the exact sequence and preserve keyboard-selectable stable IDs",async()=>{
 const {evaluatePracticeAnswer}=await import("../app/src/domain/practiceSession.js");
 const question={id:"ordered",version:1,nodeId:"node",sourceDefinitionVersionId:"def",mode:"process-ordering",interaction:"ordering",difficulty:1,qualityConfidence:1,options:[{id:"start"},{id:"middle"},{id:"end"}],correctOptionIds:["start","middle","end"]};
 const session={id:"session",learnerProfileId:"learner",currentIndex:0,questionRefs:[{questionId:"ordered",questionVersion:1,nodeId:"node",sourceDefinitionVersionId:"def",optionOrder:["middle","end","start"]}]};
 const answer=selectedOptionIds=>evaluatePracticeAnswer({id:"answer",session,question,selectedOptionIds,answeredAt:clock()});
 assert.equal(answer(["start","middle","end"]).outcome,"correct");assert.equal(answer(["end","middle","start"]).outcome,"incorrect");assert.deepEqual(answer(["start","middle","end"]).optionIds,["middle","end","start"]);
 session.questionRefs[0].nodeId="substituted";assert.throws(()=>answer(["start","middle","end"]),/does not match/);
});


test("session selection loads each sense's evidence once across question pages",async()=>{
 const {db,practice}=await fixture(5);
 const page=practice.candidatePage.bind(practice);
 practice.candidatePage=(tx,input)=>page(tx,{...input,limit:1});
 db.queryReads=[];
 const session=await practice.createSession({size:5});
 assert.equal(session.questionRefs.length,5);
 assert.equal(db.queryReads.filter(q=>q.store==="practiceAnswers").length,1);
});
