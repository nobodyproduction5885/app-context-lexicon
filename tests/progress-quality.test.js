import test from "node:test";
import assert from "node:assert/strict";
import { deriveProgressQuality } from "../app/src/domain/progressQuality.js";
import { PROGRESS_QUALITY_POLICY, validateProgressQualityRequest } from "../app/src/domain/progressQualityContracts.js";
import { recomputeFamiliarity } from "../app/src/domain/practiceScoring.js";

const learner="learner:default";
const startAt="2026-01-01T00:00:00.000Z";
const endAt="2026-02-01T00:00:00.000Z";
function request(overrides={}){return{schemaVersion:"context-lexicon.progress-quality-request/1.0",learnerProfileId:learner,startAt,endAt,testedEvidenceThreshold:"tested",readinessTargetLevel:1,freshnessThreshold:0.7,...overrides};}
function question(id,nodeId,overrides={}){return{
  id,version:1,nodeId,sourceDefinitionVersionId:"def:"+nodeId,mode:"definition-recognition",prompt:"fixture",options:[{id:"a",label:"A",kind:"choice"},{id:"b",label:"B",kind:"choice"},{id:"c",label:"C",kind:"choice"},{id:"d",label:"D",kind:"choice"}],
  correctOptionIds:["a"],difficulty:0.5,qualityConfidence:0.9,provenance:{kind:"deterministic-local",acceptedBy:"tester",acceptedAt:"2025-12-01T00:00:00.000Z"},status:"active",interaction:"single",...overrides};}
function answer(id,questionId,nodeId,answeredAt,outcome="correct",sessionId="s1",overrides={}){return{
  id,learnerProfileId:learner,sessionId,nodeId,questionId,questionVersion:1,sourceDefinitionVersionId:"def:"+nodeId,mode:"definition-recognition",difficulty:0.5,qualityConfidence:0.9,interaction:"single",
  optionIds:["a","b","c","d"],selectedOptionIds:outcome==="correct"?["a"]:outcome==="incorrect"?["b"]:[],correctOptionIds:["a"],outcome,confidence:null,scoringVersion:"context-lexicon.practice-scoring/1.1",answeredAt,sessionIndex:0,repeatSuppressed:false,...overrides};}
function entry(nodeId,prerequisiteNodeIds=[]){return{
  node:{id:nodeId,kind:"concept",canonicalLabel:nodeId,status:"accepted",tags:[]},
  glossary:{id:"entry:"+nodeId,nodeId,status:"active",preferredDefinitionVersionId:"def:"+nodeId,personalTags:[]},
  definition:{id:"def:"+nodeId,glossaryEntryId:"entry:"+nodeId,nodeId,status:"accepted",prerequisiteNodeIds,createdAt:"2025-12-01T00:00:00.000Z"}
};}
function base(){
  const prerequisite=entry("node:pre"),dependent=entry("node:dep",["node:pre","node:missing"]),other=entry("node:other");
  const nodes=[prerequisite.node,dependent.node,other.node],glossaryEntries=[prerequisite.glossary,dependent.glossary,other.glossary],definitionVersions=[prerequisite.definition,dependent.definition,other.definition];
  const questionBank=[question("q:pre","node:pre"),question("q:dep","node:dep"),question("q:other","node:other")];
  return{nodes,glossaryEntries,definitionVersions,questionBank,practiceAnswers:[],learningStates:[],activityEvents:[],edges:[{id:"edge:pre",sourceNodeId:"node:pre",targetNodeId:"node:dep",relationType:"PREREQUISITE_FOR",status:"accepted",confidence:1}],captureItems:[],definitionJobs:[],definitionProposals:[]};
}

test("quality requests require real UTC ranges and explicit readiness policy",()=>{
  assert.deepEqual(validateProgressQualityRequest(request()),request());
  for(const field of ["startAt","endAt"]) for(const value of ["2026-02-30T00:00:00.000Z","2026-02-29T00:00:00Z","2026-01-01T24:00:00.000Z","2026-01-01T00:00:00+00:00","not-a-date"])
    assert.throws(()=>validateProgressQualityRequest(request({[field]:value})),error=>error.code==="PROGRESS_QUALITY_TIME");
  assert.throws(()=>validateProgressQualityRequest(request({startAt:endAt})));
  assert.throws(()=>validateProgressQualityRequest(request({testedEvidenceThreshold:"magic"})));
});

test("processing diagnostics count repeat deliveries and exact observed stage latencies without exposing terms",()=>{
  const input=base();
  input.captureItems=[
    {id:"c1",language:"en",normalizedCandidate:"alpha",identityStatus:"linked-to-existing-node",processingStatus:"complete",createdAt:"2026-01-01T00:00:00.000Z"},
    {id:"c2",language:"en",normalizedCandidate:"alpha",identityStatus:"needs-decision",processingStatus:"needs-repair",createdAt:"2026-01-02T00:00:00.000Z"},
    {id:"c3",language:"en",normalizedCandidate:"",identityStatus:"rejected",processingStatus:"failed-validation",createdAt:"2026-01-03T00:00:00.000Z"},
    {id:"outside",language:"en",normalizedCandidate:"alpha",identityStatus:"linked-to-existing-node",processingStatus:"complete",createdAt:endAt}
  ];
  input.definitionJobs=[
    {id:"j1",exportedAt:"2026-01-01T01:00:00.000Z",job:{items:[{captureItemId:"c1"}]}},
    {id:"j2",exportedAt:"2026-01-02T02:00:00.000Z",job:{items:[{captureItemId:"c2"}]}}
  ];
  input.definitionProposals=[
    {id:"p1",captureItemId:"c1",reviewStatus:"accepted",importedAt:"2026-01-01T02:00:00.000Z",reviewedAt:"2026-01-01T04:00:00.000Z",acceptedVersionId:"accepted:c1"},
    {id:"p2",captureItemId:"c2",reviewStatus:"repair-requested",importedAt:"2026-01-02T03:00:00.000Z",reviewedAt:"2026-01-02T05:00:00.000Z",acceptedVersionId:null},
    {id:"p3",captureItemId:"c3",reviewStatus:"rejected",importedAt:"2026-01-03T03:00:00.000Z",reviewedAt:"2026-01-03T04:00:00.000Z",acceptedVersionId:null}
  ];
  input.definitionVersions.push({id:"accepted:c1",createdAt:"2026-01-01T06:00:00.000Z",status:"accepted"});
  const result=deriveProgressQuality(input,request());
  assert.equal(result.processing.captures,3);
  assert.equal(result.processing.stateKnownCaptures,3);
  assert.equal(result.processing.repeatDeliveries,1);
  assert.equal(result.processing.ambiguousCaptures,1);
  assert.equal(result.processing.rejectedCaptures,1);
  assert.equal(result.processing.failedValidationCaptures,1);
  assert.equal(result.processing.capturesNeedingRepair,1);
  assert.equal(result.processing.proposalRepairRequests,1);
  assert.equal(result.processing.proposalRejections,1);
  const exportLatency=result.processing.latencies.find(row=>row.stage==="job-export");
  assert.deepEqual(exportLatency,{stage:"job-export",samples:2,medianMs:3600000,p90Ms:7200000});
  const acceptance=result.processing.latencies.find(row=>row.stage==="definition-accept");
  assert.deepEqual(acceptance,{stage:"definition-accept",samples:1,medianMs:21600000,p90Ms:21600000});
  assert.ok(result.warnings.includes("PROGRESS_QUALITY_CAPTURE_IDENTITY_UNAVAILABLE"));
  assert.ok(!JSON.stringify(result).includes("alpha"));
});

test("historical processing and question windows never borrow future mutable state",()=>{
  const input=base();
  input.captureItems=[
    {id:"future-state",language:"en",normalizedCandidate:"future",identityStatus:"rejected",processingStatus:"rejected",createdAt:"2026-01-10T00:00:00.000Z",updatedAt:"2026-02-05T00:00:00.000Z"}
  ];
  input.definitionProposals=[
    {id:"future-decision",captureItemId:"future-state",reviewStatus:"rejected",importedAt:"2026-01-15T00:00:00.000Z",reviewedAt:"2026-02-03T00:00:00.000Z",acceptedVersionId:null}
  ];
  input.questionBank.push(
    question("q:future","node:other",{qualityConfidence:0.1,provenance:{kind:"deterministic-local",acceptedBy:"tester",acceptedAt:"2026-02-02T00:00:00.000Z"}}),
    question("q:retired-later","node:other",{reviewRequired:true,status:"retired",retiredAt:"2026-02-02T00:00:00.000Z"})
  );
  const result=deriveProgressQuality(input,request());
  assert.equal(result.processing.captures,1);
  assert.equal(result.processing.stateKnownCaptures,0);
  assert.equal(result.processing.rejectedCaptures,0);
  assert.equal(result.processing.proposalRejections,0);
  assert.ok(result.warnings.includes("PROGRESS_QUALITY_CAPTURE_STATE_HISTORY_UNAVAILABLE"));
  assert.ok(!result.questionReviewCandidates.some(row=>row.questionId==="q:future"));
  assert.ok(!result.questionReviewCandidates.some(row=>row.questionId==="q:retired-later"));
});

test("processing boundaries exclude unknown state and unobserved latency milestones",()=>{
  const input=base(),beforeStart="2025-12-31T23:59:59.999Z",afterEnd="2026-02-01T00:00:00.001Z";
  const capture=(id,createdAt,updatedAt)=>({id,createdAt,updatedAt,language:"en",normalizedCandidate:"private term",identityStatus:"rejected",processingStatus:"failed-validation"});
  input.captureItems=[capture("known",startAt,"2026-01-31T23:59:59.999Z"),capture("at-end",startAt,endAt),capture("after-end",startAt,afterEnd),capture("before",beforeStart,beforeStart),capture("outside",endAt,endAt)];
  input.definitionJobs=[beforeStart,startAt,endAt,afterEnd].map((exportedAt,i)=>({id:"job:"+i,exportedAt,job:{items:[{captureItemId:"known"}]}}));
  input.definitionJobs.push({id:"unknown-end",exportedAt:endAt,job:{items:[{captureItemId:"at-end"}]}});
  input.definitionProposals=[
    {id:"observed",captureItemId:"known",reviewStatus:"repair-requested",importedAt:startAt,reviewedAt:startAt,acceptedVersionId:null},
    {id:"end",captureItemId:"at-end",reviewStatus:"repair-requested",importedAt:endAt,reviewedAt:endAt,acceptedVersionId:"def:end"},
    {id:"future",captureItemId:"after-end",reviewStatus:"rejected",importedAt:afterEnd,reviewedAt:afterEnd,acceptedVersionId:"def:future"},
    {id:"missing-review",captureItemId:"known",reviewStatus:"rejected",importedAt:endAt,reviewedAt:null,acceptedVersionId:null}
  ];
  input.definitionVersions.push({id:"def:end",createdAt:endAt},{id:"def:future",createdAt:afterEnd});
  const result=deriveProgressQuality(input,request()),processing=result.processing;
  assert.equal(processing.captures,3);
  assert.equal(processing.stateKnownCaptures,1);
  assert.equal(processing.rejectedCaptures,1);
  assert.equal(processing.failedValidationCaptures,1);
  assert.deepEqual(processing.states,[{key:"failed-validation",count:1}]);
  assert.equal(processing.proposalRepairRequests,1);
  assert.equal(processing.proposalRejections,0);
  assert.deepEqual(processing.latencies,[
    {stage:"job-export",samples:1,medianMs:0,p90Ms:0},
    {stage:"proposal-import",samples:1,medianMs:0,p90Ms:0},
    {stage:"proposal-review",samples:1,medianMs:0,p90Ms:0},
    {stage:"definition-accept",samples:0,medianMs:null,p90Ms:null}
  ]);
  assert.ok(result.warnings.includes("PROGRESS_QUALITY_CAPTURE_STATE_HISTORY_UNAVAILABLE"));
  assert.ok(!JSON.stringify(result).includes("private term"));
});

test("retirement review metadata applies only when retirement predates the request end",()=>{
  const input=base();
  input.questionBank.push(question("q:retired-before","node:other",{reviewRequired:true,status:"retired",retiredAt:"2026-01-20T00:00:00.000Z"}));
  const result=deriveProgressQuality(input,request());
  const row=result.questionReviewCandidates.find(item=>item.questionId==="q:retired-before");
  assert.equal(row.status,"retired");
  assert.deepEqual(row.reasons,["review-required"]);
});

test("question acceptance, retirement and answer cutoffs exclude the end boundary",()=>{
  const input=base();
  input.questionBank.push(
    question("q:accepted-end","node:other",{qualityConfidence:0.5,provenance:{acceptedAt:endAt}}),
    question("q:retired-end","node:other",{qualityConfidence:0.5,status:"retired",retiredAt:endAt,reviewRequired:true}),
    question("q:retired-future","node:other",{qualityConfidence:0.5,status:"retired",retiredAt:"2026-02-02T00:00:00.000Z",reviewRequired:true})
  );
  for(const [i,time] of ["2025-12-31T23:59:59.999Z",startAt,"2026-01-31T23:59:59.999Z",endAt].entries())
    input.practiceAnswers.push(answer("boundary:"+i,"q:retired-end","node:other",time,"incorrect","s"+i));
  const result=deriveProgressQuality(input,request()),byId=new Map(result.questionReviewCandidates.map(row=>[row.questionId,row]));
  assert.ok(!byId.has("q:accepted-end"));
  assert.equal(byId.get("q:retired-end").answers,2);
  assert.equal(byId.get("q:retired-end").scored,2);
  for(const id of ["q:retired-end","q:retired-future"]){
    assert.equal(byId.get(id).status,"active");
    assert.deepEqual(byId.get(id).reasons,["low-construction-confidence"]);
  }
});

test("question review candidates require conservative observed-evidence floors",()=>{
  const input=base();
  input.questionBank.push(
    question("q:weak","node:other"),
    question("q:unsure","node:other"),
    question("q:low-confidence","node:other",{qualityConfidence:0.6}),
    question("q:review","node:other",{reviewRequired:true})
  );
  const times=["2026-01-10T00:00:00.000Z","2026-01-11T00:00:00.000Z","2026-01-12T00:00:00.000Z","2026-01-13T00:00:00.000Z","2026-01-14T00:00:00.000Z"];
  input.practiceAnswers.push(
    answer("w1","q:weak","node:other",times[0],"correct","s1"),answer("w2","q:weak","node:other",times[1],"correct","s1"),
    answer("w3","q:weak","node:other",times[2],"incorrect","s2"),answer("w4","q:weak","node:other",times[3],"incorrect","s2"),answer("w5","q:weak","node:other",times[4],"incorrect","s2"),
    answer("u1","q:unsure","node:other",times[0],"correct","s1"),answer("u2","q:unsure","node:other",times[1],"correct","s1"),answer("u3","q:unsure","node:other",times[2],"correct","s2"),
    answer("u4","q:unsure","node:other",times[3],"correct","s2"),answer("u5","q:unsure","node:other",times[4],"correct","s2"),
    answer("u6","q:unsure","node:other","2026-01-15T00:00:00.000Z","unsure","s2"),answer("u7","q:unsure","node:other","2026-01-16T00:00:00.000Z","unsure","s2"),
    answer("u8","q:unsure","node:other","2026-01-17T00:00:00.000Z","unsure","s3"),answer("u9","q:unsure","node:other","2026-01-18T00:00:00.000Z","unsure","s3"),
    answer("suppressed","q:weak","node:other","2026-01-19T00:00:00.000Z","incorrect","s3",{repeatSuppressed:true})
  );
  const result=deriveProgressQuality(input,request()),byId=new Map(result.questionReviewCandidates.map(row=>[row.questionId,row]));
  assert.equal(result.questionReviewCandidatesTruncated,false);
  assert.equal(result.questionReviewSummary.candidates,4);
  assert.deepEqual(byId.get("q:weak").reasons,["low-observed-accuracy"]);
  assert.equal(byId.get("q:weak").rawAccuracy,0.4);
  assert.equal(byId.get("q:weak").answers,5);
  assert.deepEqual(byId.get("q:unsure").reasons,["high-unsure-rate"]);
  assert.equal(byId.get("q:unsure").scored,5);
  assert.equal(byId.get("q:unsure").distinctSessions,3);
  assert.deepEqual(byId.get("q:low-confidence").reasons,["low-construction-confidence"]);
  assert.deepEqual(byId.get("q:review").reasons,["review-required"]);
  assert.ok(!byId.has("q:other"));
});

test("poor outcomes from one session do not manufacture an observed weak-question claim",()=>{
  const input=base(); input.questionBank.push(question("q:single-session","node:other"));
  for(let i=0;i<8;i++)input.practiceAnswers.push(answer("single:"+i,"q:single-session","node:other",`2026-01-${String(10+i).padStart(2,"0")}T00:00:00.000Z`,"incorrect","one-session"));
  const result=deriveProgressQuality(input,request());
  assert.ok(!result.questionReviewCandidates.some(row=>row.questionId==="q:single-session"));
  assert.equal(PROGRESS_QUALITY_POLICY.question.minimumDistinctSessions,2);
});

test("a Skip-only second session cannot unlock observed question-review signals",()=>{
  const input=base(); input.questionBank.push(question("q:skipped-session","node:other",{reviewRequired:true}));
  for(let i=0;i<9;i++)input.practiceAnswers.push(answer("one:"+i,"q:skipped-session","node:other",startAt,i<5?"incorrect":"unsure","one-session"));
  input.practiceAnswers.push(answer("skip","q:skipped-session","node:other",startAt,"skip","skip-only-session"));
  const row=deriveProgressQuality(input,request()).questionReviewCandidates.find(item=>item.questionId==="q:skipped-session");
  assert.equal(row.scored,5);
  assert.equal(row.skip,1);
  assert.deepEqual(row.reasons,["review-required"]);
  assert.equal(row.distinctSessions,1);
});

test("multiple sessions cannot replace the five-scored-answer review floor",()=>{
  const input=base(); input.questionBank.push(question("q:too-few","node:other",{reviewRequired:true}));
  for(let i=0;i<8;i++)input.practiceAnswers.push(answer("few:"+i,"q:too-few","node:other",startAt,i<4?"incorrect":"unsure","s"+(i%2)));
  input.practiceAnswers.push(answer("suppressed-fifth","q:too-few","node:other",startAt,"incorrect","s3",{repeatSuppressed:true}));
  const row=deriveProgressQuality(input,request()).questionReviewCandidates.find(item=>item.questionId==="q:too-few");
  assert.equal(row.scored,4);
  assert.equal(row.answers,8);
  assert.equal(row.distinctSessions,2);
  assert.deepEqual(row.reasons,["review-required"]);
});

test("large question inventories keep exact full reason counts before sorted detail truncation",()=>{
  const input=base();
  for(let i=10024;i>=0;i--)input.questionBank.push(question("q:review:"+String(i).padStart(5,"0"),"node:other",{qualityConfidence:0.6,reviewRequired:i%2===0}));
  const result=deriveProgressQuality(input,request());
  assert.deepEqual(result.questionReviewSummary,{candidates:10025,reviewRequired:5013,lowConstructionConfidence:10025,lowObservedAccuracy:0,highUnsureRate:0});
  assert.equal(result.questionReviewCandidates.length,10000);
  assert.equal(result.questionReviewCandidatesTruncated,true);
  assert.deepEqual(result.questionReviewCandidates.map(row=>row.questionId),Array.from({length:10000},(_,i)=>"q:review:"+String(i).padStart(5,"0")));
});

test("prerequisite diagnostics deduplicate definition and graph sources and classify current gaps",()=>{
  const input=base();
  input.practiceAnswers.push(
    answer("dep:1","q:dep","node:dep","2026-01-31T00:00:00.000Z","correct","s1"),
    answer("dep:2","q:dep","node:dep","2026-01-31T00:01:00.000Z","correct","s2")
  );
  const familiarity=recomputeFamiliarity({answers:input.practiceAnswers,now:endAt});
  assert.ok(familiarity.freshness>=request().freshnessThreshold);
  assert.ok(familiarity.currentLevel>=request().readinessTargetLevel);
  const result=deriveProgressQuality(input,request()),byPair=new Map(result.prerequisites.map(row=>[row.prerequisiteNodeId+"->"+row.dependentNodeId,row]));
  const prereq=byPair.get("node:pre->node:dep");
  assert.deepEqual(prereq.sources,["definition","graph"]);
  assert.equal(prereq.prerequisiteState,"untested");
  assert.equal(prereq.dependentState,"ready");
  assert.equal(prereq.classification,"dependent-ready-prerequisite-gap");
  const missing=byPair.get("node:missing->node:dep");
  assert.equal(missing.prerequisiteState,"unavailable");
  assert.equal(missing.classification,"prerequisite-unavailable");
  assert.equal(result.prerequisitesTruncated,false);
  assert.equal(result.prerequisiteSummary.relationships,2);
  assert.equal(result.prerequisiteSummary.dependentReadyPrerequisiteGap,1);
  assert.equal(result.prerequisiteSummary.prerequisiteUnavailable,1);
});

test("prerequisite snapshots preserve source evidence and use Practice scoring at the exclusive end",()=>{
  const input=base();
  const prior=answer("prior","q:dep","node:dep","2026-01-31T00:00:00.000Z","correct","s1",{mode:"applied-scenario"});
  input.practiceAnswers=[prior,...Array.from({length:12},(_,i)=>answer("future:"+i,"q:dep","node:dep",endAt,"correct","s"+i,{mode:"applied-scenario"}))];
  input.activityEvents=[
    {id:"self:prior",eventType:"self_level_selected",learnerProfileId:learner,nodeId:"node:dep",occurredAt:startAt,payload:{selfLevel:0}},
    {id:"self:future",eventType:"self_level_selected",learnerProfileId:learner,nodeId:"node:dep",occurredAt:endAt,payload:{selfLevel:5}}
  ];
  input.learningStates=[{id:"state:dep",learnerProfileId:learner,nodeId:"node:dep",selfLevel:5,updatedAt:endAt}];
  const snapshot=structuredClone(input),policy=request({readinessTargetLevel:3});
  const freeze=value=>{if(value&&typeof value==="object"){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;};
  freeze(input);
  const familiarity=recomputeFamiliarity({selfLevel:0,answers:[prior],now:endAt});
  assert.equal(familiarity.currentLevel,1);
  assert.equal(familiarity.evidenceStatus,"lightly-tested");
  assert.ok(familiarity.freshness>=policy.freshnessThreshold);
  const result=deriveProgressQuality(input,policy);
  assert.ok(result.prerequisites.every(row=>row.dependentState==="untested"));
  const earlier=structuredClone(snapshot);
  earlier.practiceAnswers=[prior]; earlier.activityEvents.pop(); earlier.learningStates=[];
  assert.deepEqual(result,deriveProgressQuality(earlier,policy));
  assert.ok(deriveProgressQuality(input,{...policy,testedEvidenceThreshold:"lightly-tested"}).prerequisites.every(row=>row.dependentState==="tested-not-ready"));
  assert.deepEqual(input,snapshot);
});

test("large prerequisite inventories keep full summaries and deterministic bounded detail",()=>{
  const input=base();
  input.nodes=[]; input.glossaryEntries=[]; input.definitionVersions=[]; input.questionBank=[]; input.edges=[];
  const dependentCount=251;
  for(let i=dependentCount-1;i>=0;i--){
    const nodeId="node:dep:"+String(i).padStart(3,"0"),entryId="entry:"+nodeId,definitionId="def:"+nodeId;
    input.nodes.push({id:nodeId,kind:"concept",canonicalLabel:nodeId,status:"accepted",tags:[]});
    input.glossaryEntries.push({id:entryId,nodeId,status:"active",preferredDefinitionVersionId:definitionId,personalTags:[]});
    input.definitionVersions.push({id:definitionId,glossaryEntryId:entryId,nodeId,status:"accepted",createdAt:"2025-12-01T00:00:00.000Z",
      prerequisiteNodeIds:Array.from({length:100},(_,j)=>"node:missing:"+String(i).padStart(3,"0")+":"+String(99-j).padStart(3,"0"))});
    input.questionBank.push(question("q:"+nodeId,nodeId,{sourceDefinitionVersionId:definitionId}));
  }
  const result=deriveProgressQuality(input,request());
  assert.equal(result.prerequisiteSummary.relationships,25100);
  assert.equal(result.prerequisiteSummary.prerequisiteUnavailable,25100);
  assert.equal(result.prerequisites.length,25000);
  assert.equal(result.prerequisitesTruncated,true);
  const keys=result.prerequisites.map(row=>row.dependentNodeId+"\u0000"+row.prerequisiteNodeId);
  assert.deepEqual(keys,[...keys].sort());
  assert.equal(keys[0],"node:dep:000\u0000node:missing:000:000");
  assert.equal(keys.at(-1),"node:dep:249\u0000node:missing:249:099");
});

test("rejected prerequisite edges and ineligible dependents never enter the analysis",()=>{
  const input=base();
  input.edges.push({id:"rejected",sourceNodeId:"node:other",targetNodeId:"node:dep",relationType:"PREREQUISITE_FOR",status:"rejected",confidence:1});
  input.edges.push({id:"ineligible",sourceNodeId:"node:pre",targetNodeId:"node:ghost",relationType:"PREREQUISITE_FOR",status:"accepted",confidence:1});
  const result=deriveProgressQuality(input,request());
  assert.ok(!result.prerequisites.some(row=>row.prerequisiteNodeId==="node:other"));
  assert.ok(!result.prerequisites.some(row=>row.dependentNodeId==="node:ghost"));
});
