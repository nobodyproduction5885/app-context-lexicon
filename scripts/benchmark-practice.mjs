import { runBrowserHarness,evaluate,waitExpression } from "./dictionary-browser-harness.mjs";
import { seedPracticeFixture } from "./practice-fixture.mjs";
async function scaleWorkflow() {
 const { BrowserDatabase }=await import("/src/data/db.js");
 const { PracticeRepository }=await import("/src/data/practiceRepository.js");
 const { ALL_TRANSACTIONAL_STORES,deriveGlossaryIndexes }=await import("/src/data/storeCatalog.js");
 const { PRACTICE_STORES }=await import("/src/data/practiceStoreCatalog.js");
 const { recomputeFamiliarity, PRACTICE_SCORING_VERSION }=await import("/src/domain/practiceScoring.js");
 const { canonicalJson }=await import("/src/domain/dictionaryValidation.js");
 const r=contextLexicon.repository,question=(await r.practice.getQuestionPage({limit:1})).records[0];
 const def=await r.database.get("definitionVersions",question.sourceDefinitionVersionId),entry=await r.database.get("glossaryEntries",def.glossaryEntryId),node=await r.database.get("nodes",question.nodeId),learner=await r.database.get("learnerProfiles","learner:default");
 const db=new BrowserDatabase("practice-scale-"+Date.now()),p=new PracticeRepository(db,{clock:()=>"2040-01-01T00:00:00.000Z"});
 const must=(ok,message)=>{if(!ok)throw new Error(message);},checks={};const start=performance.now();
 try {
  await db.open();
  await db.runTransaction(ALL_TRANSACTIONAL_STORES,async tx=>{
   await tx.add("learnerProfiles",learner);
   for(let i=0;i<10000;i++) {
    const id=`scale:node:${i}`,definitionId=`scale:def:${i}`,entryId=`scale:entry:${i}`;
    await tx.add("nodes",{...node,id,canonicalLabel:`Scale concept ${i}`,normalizedLabel:`scale concept ${i}`});
    await tx.add("glossaryEntries",deriveGlossaryIndexes({...entry,id:entryId,nodeId:id,preferredDefinitionVersionId:definitionId},`Scale concept ${i}`));
    await tx.add("definitionVersions",{...def,id:definitionId,nodeId:id,glossaryEntryId:entryId,supersedesId:null});
    await tx.add("learningStates",{schemaVersion:"context-lexicon.learning-state/1.0",id:`scale:state:${i}`,learnerProfileId:learner.id,nodeId:id,selfLevel:4,evidenceStatus:"untested",scoringVersion:"context-lexicon.initial-self-assessment/1.0",updatedAt:"2026-09-08T12:00:00.000Z"});
   }
   for(let i=0;i<50000;i++) await tx.add("questionBank",{...question,id:`scale:q:${i}`,nodeId:`scale:node:${i%10000}`,sourceDefinitionVersionId:`scale:def:${i%10000}`,status:i<25000?"active":"retired"});
   const perNode=Array.from({length:10000},()=>[]);
   for(let session=0;session<5000;session++) {
    const questionRefs=[],completedAnswerIds=[];
    for(let position=0;position<20;position++) {
     const i=session*20+position,qId=`scale:q:${i%50000}`,nodeId=`scale:node:${i%10000}`,answerId=`scale:answer:${i}`,time=new Date(Date.UTC(2026+Math.floor(i/25000),0,1,0,0,i%25000)).toISOString();
     questionRefs.push({questionId:qId,questionVersion:1,nodeId,sourceDefinitionVersionId:`scale:def:${i%10000}`,mode:question.mode,optionOrder:question.options.map(o=>o.id)});completedAnswerIds.push(answerId);
     const answer={schemaVersion:"context-lexicon.practice-answer/1.0",id:answerId,learnerProfileId:learner.id,sessionId:`scale:session:${session}`,nodeId,questionId:qId,questionVersion:1,sourceDefinitionVersionId:`scale:def:${i%10000}`,mode:question.mode,difficulty:question.difficulty,qualityConfidence:question.qualityConfidence,interaction:question.interaction??"single",optionIds:question.options.map(o=>o.id),selectedOptionIds:i%5===0?[]:[...question.correctOptionIds],correctOptionIds:[...question.correctOptionIds],outcome:i%5===0?"unsure":"correct",confidence:null,scoringVersion:PRACTICE_SCORING_VERSION,answeredAt:time,sessionIndex:position};
     perNode[i%10000].push(answer);await tx.add("practiceAnswers",answer);
     await tx.add("activityEvents",{schemaVersion:"context-lexicon.activity-event/1.0",id:`scale:event:${i}`,eventType:"practice_answered",learnerProfileId:learner.id,nodeId,entityType:"practice-answer",entityId:answerId,correlationId:answerId,idempotencyKey:`scale:event:${i}`,occurredAt:time,recordedAt:time,payload:{count:1,selfLevel:null,previousSelfLevel:null,decision:null}});
    }
    await tx.add("practiceSessions",{schemaVersion:"context-lexicon.practice-session/1.0",id:`scale:session:${session}`,learnerProfileId:learner.id,seed:`scale:seed:${session}`,selection:{kind:"mixed"},feedbackMode:"immediate",status:"completed",questionRefs,currentIndex:20,completedAnswerIds,startedAt:"2026-01-01T00:00:00.000Z",updatedAt:"2030-01-01T00:00:00.000Z",completedAt:"2030-01-01T00:00:00.000Z",abandonedAt:null,revision:20});
   }
   for(let i=0;i<10000;i++)await tx.add("practiceProjections",{schemaVersion:"context-lexicon.practice-projection/1.0",id:`projection:${learner.id}:scale:node:${i}`,learnerProfileId:learner.id,nodeId:`scale:node:${i}`,...recomputeFamiliarity({selfLevel:4,answers:perNode[i],now:"2040-01-01T00:00:00.000Z"}),computedAt:"2040-01-01T00:00:00.000Z"});
  });
  checks.fixture={questions:await db.count("questionBank"),answers:await db.count("practiceAnswers"),events:await db.count("activityEvents"),entries:await db.count("glossaryEntries"),sessions:await db.count("practiceSessions"),loadMs:Math.round(performance.now()-start)};
  must(checks.fixture.questions===50000&&checks.fixture.answers===100000&&checks.fixture.events===100000&&checks.fixture.entries===10000,"Scale fixture incomplete");
  const original=IDBObjectStore.prototype.getAll,descriptor=Object.getOwnPropertyDescriptor(IDBCursorWithValue.prototype,"value");let reads=0;
  IDBObjectStore.prototype.getAll=function(...args){if(PRACTICE_STORES.includes(this.name))throw new Error("High-volume getAll prohibited");return original.apply(this,args);};
  Object.defineProperty(IDBCursorWithValue.prototype,"value",{...descriptor,get(){reads++;return descriptor.get.call(this);}});
  try {
   for(const [name,fn] of [["active",()=>p.getQuestionPage({limit:50})],["due",()=>p.getDuePage(learner.id,{limit:50})],["evidence",()=>p.getEvidencePage(learner.id,"scale:node:0",{limit:50})]]) {
    reads=0;const time=performance.now(),page=await fn();must(page.records.length>0&&reads<=250,"Unbounded "+name+" page");checks[name]={rows:page.records.length,cursorReads:reads,ms:Math.round((performance.now()-time)*100)/100};
    if(name!=="evidence")must(page.records.length===50&&reads===50,"Expected exactly 50 indexed rows");
   }
   reads=0;const selectedAt=performance.now();
   const selected=await p.createSession({id:"scale:due-session",seed:"scale:due-session",size:10,selection:{kind:"due"}});
   const dueMs=Math.round(performance.now()-selectedAt);
   must(selected.questionRefs.length===10&&new Set(selected.questionRefs.map(q=>q.questionId)).size===10,"Scale due session did not retain ten distinct questions");
   must(reads<=40000,`Due selection exceeded the 40,000 indexed cursor-visit budget (${reads} reads)`);
   must(dueMs<=10000,`Due selection exceeded the 10 second reference latency budget (${dueMs} ms, ${reads} reads)`);
   checks.dueSession={questions:10,entries:10000,cursorReads:reads,ms:dueMs};
   await p.changeSession(selected.id,"abandon",selected.revision);
   reads=0;const projected=await p.familiarity("scale:node:1");const existing=await db.getByIndex("practiceProjections","learnerNode",[learner.id,"scale:node:1"]);must(canonicalJson(projected)===canonicalJson(existing),"Scale projection recomputation differs");checks.recompute={equal:true,rows:projected.evidenceCount,cursorReads:reads,multiYearClock:true};
  } finally {IDBObjectStore.prototype.getAll=original;Object.defineProperty(IDBCursorWithValue.prototype,"value",descriptor);}
  return checks;
 } finally {await db.destroy();}
}
await runBrowserHarness("practice-scale",async({client,origin,report})=>{
 await client.send("Page.navigate",{url:origin+"/#/practice"});await waitExpression(client,"Boolean(globalThis.contextLexicon?.repository?.practice)","Practice scale startup",45000);
 await evaluate(client,`(${seedPracticeFixture.toString()})()`);
 report.checks.scale=await evaluate(client,`(${scaleWorkflow.toString()})()`,600000);
});