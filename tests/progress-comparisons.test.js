import test from "node:test";
import assert from "node:assert/strict";
import { deriveProgressComparison } from "../app/src/domain/progressComparisons.js";
import { validateProgressComparisonRequest } from "../app/src/domain/progressComparisonContracts.js";
import { recomputeFamiliarity } from "../app/src/domain/practiceScoring.js";

const learner="learner:default";
const previousStartAt="2026-08-25T00:00:00.000Z";
const previousEndAt="2026-09-01T00:00:00.000Z";
const currentStartAt="2026-09-01T00:00:00.000Z";
const currentEndAt="2026-09-08T00:00:00.000Z";
function request(overrides={}) { return {
  schemaVersion:"context-lexicon.progress-comparison-request/1.0",learnerProfileId:learner,
  previousStartAt,previousEndAt,currentStartAt,currentEndAt,testedEvidenceThreshold:"lightly-tested",
  readinessTargetLevel:1,freshnessThreshold:0.7,dimensions:["personal-tag","canonical-tag","domain"],...overrides
}; }
function answer(id,nodeId,answeredAt,overrides={}) { return {
  id,learnerProfileId:learner,nodeId,answeredAt,sessionId:"session:"+id,mode:"definition-recognition",outcome:"correct",
  repeatSuppressed:false,difficulty:0.5,qualityConfidence:1,confidence:null,interaction:"single",optionIds:["a","b","c","d"],correctOptionIds:["a"],...overrides
}; }
function inputFixture() {
  const nodeIds=["recover","retained","declined","new"];
  const nodes=[],glossaryEntries=[],definitionVersions=[],questionBank=[],edges=[];
  for(const id of nodeIds){
    const nodeId="node:"+id,entryId="entry:"+id,defId="def:"+id,domainId="domain:"+id;
    nodes.push({id:nodeId,kind:"concept",canonicalLabel:id,tags:["canon:"+id],status:"accepted"},
      {id:domainId,kind:"domain",canonicalLabel:"Domain "+id,tags:[],status:"accepted"});
    glossaryEntries.push({id:entryId,nodeId,status:"active",preferredDefinitionVersionId:defId,personalTags:["tag:"+id]});
    definitionVersions.push({id:defId,glossaryEntryId:entryId,nodeId,status:"accepted"});
    questionBank.push({id:"q:"+id,nodeId,sourceDefinitionVersionId:defId,status:"active"});
    edges.push({id:"edge:"+id,sourceNodeId:nodeId,targetNodeId:domainId,relationType:"IN_DOMAIN",status:"accepted"});
  }
  const practiceAnswers=[
    answer("recover-old","node:recover","2026-08-01T00:00:00.000Z"),
    // Recognition evidence must still be fresh at the September 8 cutoff.
    answer("recover-now","node:recover","2026-09-07T00:00:00.000Z"),
    answer("retained-1","node:retained","2026-08-30T00:00:00.000Z",{mode:"applied-scenario"}),
    answer("retained-2","node:retained","2026-08-31T00:00:00.000Z",{mode:"applied-scenario"}),
    answer("declined-1","node:declined","2026-08-31T23:00:00.000Z"),
    answer("new-at-start","node:new",currentStartAt),
    answer("new-refresh","node:new","2026-09-07T00:00:00.000Z")
  ];
  return {nodes,edges,glossaryEntries,definitionVersions,questionBank,practiceAnswers,learningStates:[],activityEvents:[],captureItems:[],xpLedger:[]};
}

test("comparison requests require real nonoverlapping UTC periods",()=>{
  assert.deepEqual(validateProgressComparisonRequest(request()),request());
  assert.throws(()=>validateProgressComparisonRequest(request({previousEndAt:"2026-09-02T00:00:00.000Z"})));
  assert.throws(()=>validateProgressComparisonRequest(request({currentEndAt:"2026-02-30T00:00:00.000Z"})));
  assert.throws(()=>validateProgressComparisonRequest(request({dimensions:["public-rank"]})));
  for(const field of ["previousStartAt","previousEndAt","currentStartAt","currentEndAt"]) {
    for(const timestamp of ["2026-02-29T00:00:00Z","2026-04-31T00:00:00Z","2026-09-01T24:00:00Z","2026-09-01T00:00:60Z","2026-09-01T00:00:00+00:00"]) {
      assert.throws(()=>validateProgressComparisonRequest(request({[field]:timestamp})),{code:"PROGRESS_COMPARISON_TIME"});
    }
  }
  assert.throws(()=>validateProgressComparisonRequest(request({previousStartAt:previousEndAt})),{code:"PROGRESS_COMPARISON_RANGE"});
  assert.throws(()=>validateProgressComparisonRequest(request({currentEndAt:currentStartAt})),{code:"PROGRESS_COMPARISON_RANGE"});
  assert.deepEqual(validateProgressComparisonRequest(request({currentStartAt:"2026-09-01T00:00:00.1Z"})),request({currentStartAt:"2026-09-01T00:00:00.1Z"}));
});

test("retention and recovery use the start-before/end-exclusive evidence snapshots",()=>{
  const result=deriveProgressComparison(inputFixture(),request());
  const byId=new Map(result.entries.map(row=>[row.glossaryEntryId,row]));
  assert.equal(byId.get("entry:recover").classification,"recovered");
  assert.equal(byId.get("entry:recover").historicalBestAtStart,2);
  assert.ok(byId.get("entry:recover").startLevel < byId.get("entry:recover").historicalBestAtStart);
  assert.ok(byId.get("entry:recover").endLevel>=1);
  assert.equal(byId.get("entry:new").classification,"newly-ready");
  assert.equal(byId.get("entry:new").startLevel,0);
  assert.ok(byId.get("entry:new").endLevel>=1);
  assert.equal(result.knowledge.recovered,1);
  assert.equal(result.knowledge.newlyReady,1);
  assert.equal(result.knowledge.recoverableAtStart>=1,true);
});

test("fresh start knowledge can be retained or decline by the period end",()=>{
  const input=inputFixture();
  const short=deriveProgressComparison(input,request({currentEndAt:"2026-09-02T00:00:00.000Z"}));
  assert.equal(short.entries.find(row=>row.glossaryEntryId==="entry:retained").classification,"retained");
  const long=deriveProgressComparison(input,request());
  assert.equal(long.entries.find(row=>row.glossaryEntryId==="entry:declined").classification,"declined");
  assert.ok(long.knowledge.retentionRate!==null);
});

test("period activity counts are exact start-inclusive end-exclusive comparisons",()=>{
  const input=inputFixture();
  input.xpLedger=[
    {learnerProfileId:learner,occurredAt:previousStartAt,points:5},
    {learnerProfileId:learner,occurredAt:previousEndAt,points:7},
    {learnerProfileId:learner,occurredAt:currentEndAt,points:99}
  ];
  input.captureItems=[
    {id:"cap:p",createdAt:previousStartAt},
    {id:"cap:c",createdAt:currentStartAt},
    {id:"cap:end",createdAt:currentEndAt}
  ];
  input.activityEvents=[
    {id:"def:p",eventType:"definition_accepted",learnerProfileId:learner,occurredAt:previousStartAt},
    {id:"def:c",eventType:"definition_accepted",learnerProfileId:learner,occurredAt:currentStartAt},
    {id:"def:end",eventType:"definition_accepted",learnerProfileId:learner,occurredAt:currentEndAt}
  ];
  const result=deriveProgressComparison(input,request());
  assert.equal(result.previousPeriod.xp,5);
  assert.equal(result.currentPeriod.xp,7);
  assert.equal(result.previousPeriod.capturesCreated,1);
  assert.equal(result.currentPeriod.capturesCreated,1);
  assert.equal(result.previousPeriod.definitionsAccepted,1);
  assert.equal(result.currentPeriod.definitionsAccepted,1);
  assert.equal(result.previousPeriod.practiceAnswers,3);
  assert.equal(result.currentPeriod.practiceAnswers,3);
});

test("group comparison rows keep personal tags canonical tags and domains distinct",()=>{
  const input=inputFixture();
  input.glossaryEntries.find(row=>row.id==="entry:recover").personalTags=["shared","shared"];
  input.glossaryEntries.find(row=>row.id==="entry:new").personalTags=["shared"];
  input.nodes.find(row=>row.id==="node:recover").tags=["canonical-shared","canonical-shared"];
  input.nodes.find(row=>row.id==="node:new").tags=["canonical-shared"];
  input.edges.find(row=>row.id==="edge:new").targetNodeId="domain:recover";
  input.edges.push({...input.edges.find(row=>row.id==="edge:recover"),id:"edge:duplicate-membership"});
  const result=deriveProgressComparison(input,request());
  const personal=result.groups.find(row=>row.dimension==="personal-tag"&&row.key==="shared");
  const canonical=result.groups.find(row=>row.dimension==="canonical-tag"&&row.key==="canonical-shared");
  const domain=result.groups.find(row=>row.dimension==="domain"&&row.key==="Domain recover");
  assert.equal(personal.entries,2);
  assert.equal(canonical.entries,2);
  assert.equal(domain.entries,2);
  assert.equal(personal.recovered,1);
  assert.equal(personal.newlyReady,1);
  assert.equal(canonical.recovered,1);
  assert.equal(canonical.newlyReady,1);
  assert.equal(domain.recovered,1);
  assert.equal(domain.newlyReady,1);
});

test("historical self assessment is reconstructed from events and otherwise fails conservative",()=>{
  const input=inputFixture();
  input.learningStates=[{id:"state",learnerProfileId:learner,nodeId:"node:new",selfLevel:5,updatedAt:"2026-09-05T00:00:00.000Z"}];
  const uncertain=deriveProgressComparison(input,request());
  assert.ok(uncertain.warnings.includes("PROGRESS_COMPARISON_SELF_HISTORY_UNAVAILABLE"));
  input.activityEvents.push({id:"self:old",eventType:"self_level_selected",learnerProfileId:learner,nodeId:"node:new",occurredAt:"2026-08-20T00:00:00.000Z",payload:{selfLevel:1}});
  const reconstructed=deriveProgressComparison(input,request());
  assert.ok(!reconstructed.warnings.includes("PROGRESS_COMPARISON_SELF_HISTORY_UNAVAILABLE"));
});

test("tested-evidence threshold gates recoverable knowledge without changing ready snapshots",()=>{
  const input=inputFixture();
  const light=deriveProgressComparison(input,request({testedEvidenceThreshold:"lightly-tested"}));
  const tested=deriveProgressComparison(input,request({testedEvidenceThreshold:"tested"}));
  assert.ok(light.knowledge.recoverableAtStart>tested.knowledge.recoverableAtStart);
  assert.equal(light.knowledge.readyAtEnd,tested.knowledge.readyAtEnd);
});

test("current Practice eligibility excludes missing or rejected canonical senses",()=>{
  for(const status of ["missing","rejected"]) {
    const input=inputFixture();
    if(status==="missing") input.nodes=input.nodes.filter(row=>row.id!=="node:recover");
    else input.nodes.find(row=>row.id==="node:recover").status="rejected";
    const result=deriveProgressComparison(input,request());
    assert.equal(result.knowledge.eligibleEntries,3,status);
    assert.equal(result.entries.some(row=>row.nodeId==="node:recover"),false,status);
    assert.equal(result.knowledge.recovered,0,status);
  }
});

test("comparison universe uses current preferred definitions and active questions",()=>{
  const changes=[
    input=>{input.glossaryEntries[0].status="archived";},
    input=>{input.glossaryEntries[0].preferredDefinitionVersionId=null;},
    input=>{input.definitionVersions.shift();},
    input=>{input.definitionVersions[0].status="rejected";},
    input=>{input.definitionVersions[0].nodeId="node:new";},
    input=>{input.definitionVersions[0].glossaryEntryId="entry:new";},
    input=>{input.questionBank[0].status="retired";},
    input=>{input.questionBank[0].nodeId="node:new";},
    input=>{input.questionBank[0].sourceDefinitionVersionId="def:older";}
  ];
  for(const change of changes) {
    const input=inputFixture();
    change(input);
    const result=deriveProgressComparison(input,request());
    assert.equal(result.knowledge.eligibleEntries,3);
    assert.equal(result.entries.some(row=>row.nodeId==="node:recover"),false);
  }
  const input=inputFixture();
  input.definitionVersions.push({...input.definitionVersions[0],id:"def:current",createdAt:currentEndAt});
  input.glossaryEntries[0].preferredDefinitionVersionId="def:current";
  input.questionBank[0].sourceDefinitionVersionId="def:current";
  input.questionBank[0].createdAt=currentEndAt;
  // Current eligibility is not a reconstruction of past definition/question pointers.
  assert.equal(deriveProgressComparison(input,request()).knowledge.eligibleEntries,4);
});

test("start-boundary evidence is current activity and end-boundary evidence is excluded",()=>{
  const input=inputFixture();
  input.glossaryEntries=input.glossaryEntries.filter(row=>row.nodeId==="node:new");
  input.practiceAnswers=[answer("at-start","node:new",currentStartAt)];
  const end="2026-09-02T00:00:00.000Z", options=request({currentEndAt:end});
  const result=deriveProgressComparison(input,options);
  assert.equal(result.entries[0].startLevel,0);
  assert.equal(result.entries[0].historicalBestAtStart,null);
  assert.equal(result.entries[0].classification,"newly-ready");
  assert.equal(result.currentPeriod.practiceAnswers,1);
  assert.equal(result.previousPeriod.practiceAnswers,0);
  assert.equal(result.knowledge.meaningfulPracticeEntries,1);
  input.practiceAnswers.push(answer("at-end","node:new",end,{outcome:"incorrect"}));
  input.practiceAnswers.push(answer("future","node:new",currentEndAt));
  assert.deepEqual(deriveProgressComparison(input,options),result);
  input.practiceAnswers[1].answeredAt="2026-09-01T23:59:59.999Z";
  const beforeEnd=deriveProgressComparison(input,options);
  assert.equal(beforeEnd.currentPeriod.practiceAnswers,2);
  assert.ok(beforeEnd.entries[0].endReadiness<result.entries[0].endReadiness);
});

test("stale end evidence cannot count as recovered or newly ready",()=>{
  const input=inputFixture();
  input.practiceAnswers.find(row=>row.id==="recover-now").answeredAt="2026-09-02T00:00:00.000Z";
  input.practiceAnswers=input.practiceAnswers.filter(row=>row.id!=="new-refresh");
  const result=deriveProgressComparison(input,request());
  assert.equal(result.knowledge.recovered,0);
  assert.equal(result.knowledge.newlyReady,0);
  for(const id of ["entry:recover","entry:new"]) {
    assert.equal(result.entries.find(row=>row.glossaryEntryId===id).classification,"improved-not-ready");
  }
});

test("recovery requires meaningful non-Skip unsuppressed current-period Practice",()=>{
  for(const overrides of [null,{outcome:"skip"},{repeatSuppressed:true},{learnerProfileId:"learner:other"}]) {
    const input=inputFixture();
    input.glossaryEntries=input.glossaryEntries.filter(row=>row.nodeId==="node:recover");
    input.practiceAnswers=input.practiceAnswers.filter(row=>row.id==="recover-old");
    if(overrides) input.practiceAnswers.push(answer("current","node:recover","2026-09-07T00:00:00Z",overrides));
    const result=deriveProgressComparison(input,request());
    assert.equal(result.knowledge.recoverableAtStart,1);
    assert.equal(result.knowledge.meaningfulPracticeEntries,0);
    assert.equal(result.knowledge.recovered,0);
  }
});

test("historical best and the selected evidence threshold both gate recovery",()=>{
  const input=inputFixture();
  input.glossaryEntries=input.glossaryEntries.filter(row=>row.nodeId==="node:recover");
  const light=deriveProgressComparison(input,request());
  assert.equal(light.knowledge.recovered,1);
  for(const testedEvidenceThreshold of ["tested","validated"]) {
    const result=deriveProgressComparison(input,request({testedEvidenceThreshold}));
    assert.equal(result.knowledge.recoverableAtStart,0);
    assert.equal(result.knowledge.recovered,0);
    assert.equal(result.knowledge.newlyReady,1);
    assert.equal(result.knowledge.recoveryRate,null);
  }
  const higherTarget=deriveProgressComparison(input,request({readinessTargetLevel:3}));
  assert.equal(higherTarget.entries[0].historicalBestAtStart,2);
  assert.equal(higherTarget.knowledge.recoverableAtStart,0);
  assert.equal(higherTarget.knowledge.recovered,0);
});

test("empty and untested cohorts retain null retention and recovery denominators",()=>{
  const empty=deriveProgressComparison({},request());
  assert.equal(empty.knowledge.retentionRate,null);
  assert.equal(empty.knowledge.recoveryRate,null);
  const input=inputFixture();
  input.practiceAnswers=[];
  input.learningStates=input.glossaryEntries.map(entry=>({learnerProfileId:learner,nodeId:entry.nodeId,selfLevel:5,updatedAt:previousStartAt}));
  const result=deriveProgressComparison(input,request());
  assert.equal(result.knowledge.readyAtStart,0);
  assert.equal(result.knowledge.recoverableAtStart,0);
  assert.equal(result.knowledge.retentionRate,null);
  assert.equal(result.knowledge.recoveryRate,null);
  for(const group of result.groups) {
    assert.equal(group.retentionRate,null);
    assert.equal(group.recoveryRate,null);
  }
});

test("learning-state self levels are used only when the record predates each cutoff",()=>{
  for(const [updatedAt,startLevel,endLevel] of [
    [previousStartAt,5,5],[currentStartAt,0,5],[currentEndAt,0,0],["2026-09-09T00:00:00Z",0,0]
  ]) {
    const input=inputFixture();
    input.practiceAnswers=[];
    input.learningStates=[{learnerProfileId:learner,nodeId:"node:new",selfLevel:5,updatedAt}];
    const result=deriveProgressComparison(input,request());
    const row=result.entries.find(entry=>entry.nodeId==="node:new");
    assert.equal(row.startLevel,startLevel,updatedAt);
    assert.equal(row.endLevel,endLevel,updatedAt);
    assert.equal(result.warnings.includes("PROGRESS_COMPARISON_SELF_HISTORY_UNAVAILABLE"),updatedAt!==previousStartAt);
  }
});

test("self-level events use the latest prior event without leaking future assessment",()=>{
  const input=inputFixture();
  input.practiceAnswers=[];
  input.learningStates=[{learnerProfileId:learner,nodeId:"node:new",selfLevel:5,updatedAt:"2026-09-09T00:00:00Z"}];
  input.activityEvents=[
    ["old",previousStartAt,1],["latest","2026-08-31T00:00:00Z",2],
    ["start",currentStartAt,3],["end",currentEndAt,4],["future","2026-09-09T00:00:00Z",5]
  ].map(([id,occurredAt,selfLevel])=>({id,eventType:"self_level_selected",learnerProfileId:learner,nodeId:"node:new",occurredAt,payload:{selfLevel}}));
  input.activityEvents.push({...input.activityEvents[1],id:"other-learner",learnerProfileId:"learner:other",payload:{selfLevel:5}});
  const result=deriveProgressComparison(input,request());
  const row=result.entries.find(entry=>entry.nodeId==="node:new");
  assert.equal(row.startLevel,2);
  assert.equal(row.endLevel,3);
  assert.deepEqual(result.warnings,[]);
  input.activityEvents.reverse();
  assert.deepEqual(deriveProgressComparison(input,request()),result);
});

test("comparison familiarity matches the authoritative Practice scorer at both cutoffs",()=>{
  const input=inputFixture(), result=deriveProgressComparison(input,request());
  for(const row of result.entries) {
    for(const [prefix,cutoff] of [["start",currentStartAt],["end",currentEndAt]]) {
      const answers=input.practiceAnswers.filter(answer=>answer.learnerProfileId===learner&&answer.nodeId===row.nodeId&&Date.parse(answer.answeredAt)<Date.parse(cutoff));
      const expected=recomputeFamiliarity({answers,selfLevel:null,now:Date.parse(cutoff)});
      assert.equal(row[prefix+"Level"],expected.currentLevel);
      assert.equal(row[prefix+"Readiness"],expected.currentReadiness/100);
      if(prefix==="start") assert.equal(row.historicalBestAtStart,expected.historicalBest);
    }
  }
});
