import test from "node:test";
import assert from "node:assert/strict";
import { deriveGraceStreak, deriveProgressTime, deriveMaterializedProgressTime, zonedPolicyDay, zonedUtcOffsetMinutes } from "../app/src/domain/progressTime.js";
import { PROGRESS_TIME_LIMITS, validateProgressTimeRequest } from "../app/src/domain/progressTimeContracts.js";

const learner="learner:default";
function request(overrides={}){return{schemaVersion:"context-lexicon.progress-time-request/1.0",learnerProfileId:learner,generatedAt:"2026-11-02T12:00:00.000Z",timeZone:"America/Chicago",dayBoundaryHour:4,graceDaysPerRun:1,...overrides};}
function node(id,kind="concept",status="accepted"){return{id,kind,canonicalLabel:id,status,tags:[]};}
function edge(id,sourceNodeId,targetNodeId,status="accepted"){return{id,sourceNodeId,targetNodeId,relationType:"IN_DOMAIN",status,confidence:1,weight:1,sourceIds:[]};}
function answer(id,nodeId,answeredAt,outcome="correct",overrides={}){return{id,learnerProfileId:learner,nodeId,answeredAt,outcome,repeatSuppressed:false,...overrides};}
function event(id,eventType,nodeId,occurredAt,overrides={}){return{id,eventType,nodeId,occurredAt,learnerProfileId:learner,...overrides};}

test("time-preview requests canonicalize supported IANA zones and reject invalid policy values",()=>{
  const value=validateProgressTimeRequest(request());
  assert.equal(value.timeZone,new Intl.DateTimeFormat("en-US",{timeZone:"America/Chicago"}).resolvedOptions().timeZone);
  assert.equal(value.dayBoundaryHour,4);
  assert.equal(value.graceDaysPerRun,1);
  assert.throws(()=>validateProgressTimeRequest(request({timeZone:"Mars/Olympus"})));
  assert.throws(()=>validateProgressTimeRequest(request({dayBoundaryHour:24})));
  assert.throws(()=>validateProgressTimeRequest(request({graceDaysPerRun:2})));
  assert.throws(()=>validateProgressTimeRequest(request({generatedAt:"2026-02-30T00:00:00.000Z"})));
});

test("DST spring-forward uses local calendar days rather than 24-hour elapsed buckets",()=>{
  const settings={timeZone:"America/Chicago",dayBoundaryHour:4};
  const beforeJump=zonedPolicyDay("2026-03-08T07:30:00.000Z",settings);
  const afterJump=zonedPolicyDay("2026-03-08T08:30:00.000Z",settings);
  const boundary=zonedPolicyDay("2026-03-08T09:00:00.000Z",settings);
  assert.equal(new Date(beforeJump*86400000).toISOString().slice(0,10),"2026-03-07");
  assert.equal(afterJump,beforeJump);
  assert.equal(new Date(boundary*86400000).toISOString().slice(0,10),"2026-03-08");
  assert.equal(zonedUtcOffsetMinutes("2026-01-15T12:00:00.000Z","America/Chicago"),-360);
  assert.equal(zonedUtcOffsetMinutes("2026-07-15T12:00:00.000Z","America/Chicago"),-300);
});

test("DST fall-back repeated wall-clock hour maps to one policy day",()=>{
  const settings={timeZone:"America/Chicago",dayBoundaryHour:2};
  const first=zonedPolicyDay("2026-11-01T06:30:00.000Z",settings);
  const repeated=zonedPolicyDay("2026-11-01T07:30:00.000Z",settings);
  const boundary=zonedPolicyDay("2026-11-01T08:00:00.000Z",settings);
  assert.equal(first,repeated);
  assert.equal(new Date(first*86400000).toISOString().slice(0,10),"2026-10-31");
  assert.equal(new Date(boundary*86400000).toISOString().slice(0,10),"2026-11-01");
});

test("one grace day may bridge one completed miss but never counts as activity",()=>{
  const withGrace=deriveGraceStreak("practice",[95,96,98],98,1);
  assert.deepEqual(withGrace,{kind:"practice",evidenceDays:3,currentActiveDays:3,currentSpanDays:4,currentGraceDaysUsed:1,bestActiveDays:3,bestSpanDays:4,bestGraceDaysUsed:1,lastActiveDaySerial:98,currentState:"active-today"});
  const open=deriveGraceStreak("practice",[95,96,98],99,1);
  assert.equal(open.currentState,"open-today");
  assert.equal(open.currentActiveDays,3);
  assert.equal(open.currentSpanDays,4);
  assert.equal(open.currentGraceDaysUsed,1);
  const broken=deriveGraceStreak("practice",[95,96,98],100,1);
  assert.equal(broken.currentState,"broken");
  assert.equal(broken.currentActiveDays,0);
  assert.equal(broken.evidenceDays,3);
});

test("grace is consumed once per run and cannot create an every-other-day streak",()=>{
  const value=deriveGraceStreak("practice",[1,3,5],5,1);
  assert.equal(value.evidenceDays,3);
  assert.equal(value.bestActiveDays,2);
  assert.equal(value.bestGraceDaysUsed,1);
  assert.equal(value.currentActiveDays,1);
  assert.equal(value.currentState,"active-today");
  const none=deriveGraceStreak("practice",[1,3],3,0);
  assert.equal(none.bestActiveDays,1);
});

test("domain streaks use current active membership and meaningful learning evidence only",()=>{
  const input={
    nodes:[node("node:a"),node("node:b"),node("domain:one","domain"),node("domain:two","domain"),node("domain:rejected","domain","rejected")],
    edges:[edge("e1","node:a","domain:one"),edge("e2","node:a","domain:two"),edge("e3","node:b","domain:one"),edge("e4","node:a","domain:rejected"),edge("e5","node:b","domain:two","rejected")],
    practiceAnswers:[
      answer("a1","node:a","2026-10-30T15:00:00.000Z"),
      answer("a2","node:a","2026-10-31T15:00:00.000Z"),
      answer("skip","node:a","2026-11-01T15:00:00.000Z","skip"),
      answer("suppressed","node:a","2026-11-01T15:00:00.000Z","correct",{repeatSuppressed:true}),
      answer("future","node:a","2026-11-03T15:00:00.000Z")
    ],
    activityEvents:[
      event("def","definition_accepted","node:b","2026-11-01T15:00:00.000Z"),
      event("open","app_opened",null,"2026-11-02T10:00:00.000Z"),
      event("capture","capture_created",null,"2026-11-01T16:00:00.000Z"),
      event("future-def","definition_accepted","node:b","2026-11-03T15:00:00.000Z")
    ]
  };
  const before=structuredClone(input),result=deriveProgressTime(input,request());
  assert.deepEqual(input,before);
  assert.equal(result.domainSummary.domains,2);
  assert.equal(result.domainSummary.withActivity,2);
  assert.ok(result.warnings.includes("PROGRESS_TIME_CURRENT_DOMAIN_MEMBERSHIP"));
  const one=result.domainStreaks.find(row=>row.domainNodeId==="domain:one");
  const two=result.domainStreaks.find(row=>row.domainNodeId==="domain:two");
  assert.equal(one.evidenceDays,3);
  assert.equal(two.evidenceDays,2);
  assert.ok(one.currentActiveDays>0);
  assert.ok(result.activityStreaks.find(row=>row.kind==="capture").evidenceDays===1);
  assert.ok(result.activityStreaks.find(row=>row.kind==="practice").evidenceDays===2);
});

test("rejected or missing source concepts cannot contribute current domain membership",()=>{
  const input={
    nodes:[node("node:live"),node("node:rejected","concept","rejected"),node("domain:one","domain")],
    edges:[
      edge("live","node:live","domain:one"),
      edge("rejected-source","node:rejected","domain:one"),
      edge("missing-source","node:missing","domain:one")
    ],
    practiceAnswers:[
      answer("live-answer","node:live","2026-11-01T15:00:00.000Z"),
      answer("rejected-answer","node:rejected","2026-11-01T15:00:00.000Z"),
      answer("missing-answer","node:missing","2026-11-01T15:00:00.000Z")
    ],
    activityEvents:[]
  };
  const result=deriveProgressTime(input,request());
  assert.equal(result.domainSummary.domains,1);
  assert.equal(result.domainStreaks[0].evidenceDays,1);
});

test("null-attributed learning events belong only to the default learner preview",()=>{
  const input={nodes:[node("node:a"),node("domain:one","domain")],edges:[edge("e1","node:a","domain:one")],practiceAnswers:[],activityEvents:[
    event("default","definition_accepted","node:a","2026-11-01T15:00:00.000Z",{learnerProfileId:null})
  ]};
  const defaultResult=deriveProgressTime(input,request());
  assert.equal(defaultResult.domainStreaks[0].evidenceDays,1);
  const other=deriveProgressTime(input,request({learnerProfileId:"learner:other"}));
  assert.equal(other.domainStreaks[0].evidenceDays,0);
});

test("domain detail is deterministically capped while summary counts remain complete",()=>{
  const input={nodes:[node("node:a")],edges:[],practiceAnswers:[],activityEvents:[]};
  for(let i=0;i<PROGRESS_TIME_LIMITS.domainRows+1;i++){
    const id="domain:"+String(i).padStart(5,"0");input.nodes.push(node(id,"domain"));input.edges.push(edge("edge:"+i,"node:a",id));
  }
  const result=deriveProgressTime(input,request());
  assert.equal(result.domainSummary.domains,PROGRESS_TIME_LIMITS.domainRows+1);
  assert.equal(result.domainStreaks.length,PROGRESS_TIME_LIMITS.domainRows);
  assert.equal(result.domainStreaksTruncated,true);
  assert.deepEqual(result.domainStreaks.map(row=>row.domainNodeId),[...result.domainStreaks.map(row=>row.domainNodeId)].sort());
});

test("domain evidence coalesces repeated same-day events and fails closed on excessive domain-day fan-out",()=>{
  const repeated={
    nodes:[node("node:a"),node("domain:one","domain")],
    edges:[edge("membership","node:a","domain:one")],
    practiceAnswers:Array.from({length:200},(_,i)=>answer("repeat:"+i,"node:a","2026-01-05T16:00:00.000Z")),
    activityEvents:[event("definition","definition_accepted","node:a","2026-01-05T16:00:00.000Z")]
  };
  assert.equal(deriveProgressTime(repeated,request()).domainStreaks[0].evidenceDays,1);

  const wide={nodes:[node("node:a")],edges:[],practiceAnswers:[],activityEvents:[]};
  const domainCount=PROGRESS_TIME_LIMITS.domainRows+1;
  for(let i=0;i<domainCount;i++){
    const id="domain:"+String(i).padStart(5,"0");
    wide.nodes.push(node(id,"domain"));wide.edges.push(edge("edge:"+i,"node:a",id));
  }
  const dayCount=Math.floor(PROGRESS_TIME_LIMITS.domainDayAssociations/domainCount)+1;
  for(let i=0;i<dayCount;i++)
    wide.practiceAnswers.push(answer("day:"+i,"node:a",new Date(Date.UTC(2026,0,1)+i*86400000).toISOString()));
  assert.ok(domainCount*dayCount>PROGRESS_TIME_LIMITS.domainDayAssociations);
  assert.throws(()=>deriveProgressTime(wide,request()),{code:"PROGRESS_TIME_LIMIT"});
});

test("materialized adapter reproduces the authoritative clock/domain preview without raw payloads",()=>{
  const input={
    nodes:[node("node:a"),node("domain:one","domain")],
    edges:[edge("edge:domain","node:a","domain:one")],
    practiceAnswers:[
      answer("a1","node:a","2026-11-01T15:00:00.000Z"),
      answer("a2","node:a","2026-11-02T11:59:59.999Z"),
      answer("suppressed","node:a","2026-11-02T11:00:00.000Z","correct",{repeatSuppressed:true})
    ],
    activityEvents:[
      event("def","definition_accepted","node:a","2026-11-01T12:00:00.000Z"),
      event("capture","capture_created",null,"2026-11-02T12:00:00.000Z"),
      event("excluded","app_opened",null,"2026-11-02T10:00:00.000Z")
    ]
  };
  const materialized={
    domains:[{data:{sourceNodeId:"node:a",domainNodeId:"domain:one"}}],
    answers:input.practiceAnswers.map(a=>({data:{
      sourceId:a.id,nodeId:a.nodeId,answeredAt:a.answeredAt,outcome:a.outcome,repeatSuppressed:a.repeatSuppressed
    }})),
    events:input.activityEvents.filter(e=>["definition_accepted","capture_created"].includes(e.eventType)).map(e=>({data:{
      eventType:e.eventType,nodeId:e.nodeId,occurredAt:e.occurredAt
    }}))
  };
  const config=request();
  const actual=deriveMaterializedProgressTime(materialized,config);
  assert.deepEqual(actual,deriveProgressTime(input,config));
  assert.equal(actual.activityStreaks.find(row=>row.kind==="capture").evidenceDays,1);
  const legacy=structuredClone(materialized);
  delete legacy.answers[0].data.repeatSuppressed;
  assert.throws(()=>deriveMaterializedProgressTime(legacy,config),{code:"PROGRESS_TIME_MATERIALIZATION"});
  const missingSource=structuredClone(materialized);
  delete missingSource.answers[0].data.sourceId;
  assert.throws(()=>deriveMaterializedProgressTime(missingSource,config),{code:"PROGRESS_TIME_MATERIALIZATION"});
});

test("preview output fails closed when grace is misrepresented as evidence",()=>{
  const input={nodes:[],edges:[],practiceAnswers:[],activityEvents:[]};
  const result=deriveProgressTime(input,request());
  assert.equal(result.activityStreaks.every(row=>row.evidenceDays===0&&row.currentSpanDays===0),true);
  assert.equal(result.clock.currentDate,"2026-11-02");
});
