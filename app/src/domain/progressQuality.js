import { chanceAdjustedSignal, freshnessState } from "./progressMetrics.js";
import { recomputeFamiliarity } from "./practiceScoring.js";
import { isActiveEdge } from "./graph.js";
import { PROGRESS_QUALITY_LIMITS, PROGRESS_QUALITY_POLICY, PROGRESS_QUALITY_POLICY_VERSION, PROGRESS_QUALITY_VERSION, validateProgressQualityRequest, validateProgressQuality } from "./progressQualityContracts.js";
import { fail } from "./dictionaryValidation.js";

const EVIDENCE_RANK=Object.freeze({untested:0,"lightly-tested":1,tested:2,validated:3});
const within=(value,start,end)=>{const time=Date.parse(value);return Number.isFinite(time)&&time>=start&&time<end;};
const before=(value,end)=>{const time=Date.parse(value);return Number.isFinite(time)&&time<end;};
const firstAtOrAfter=(values,start,end)=>values.map(Date.parse).filter(time=>Number.isFinite(time)&&time>=start&&time<end).sort((a,b)=>a-b)[0]??null;
const ratio=(n,d)=>d?n/d:null;
function percentile(values,p){if(!values.length)return null;const sorted=[...values].sort((a,b)=>a-b);return sorted[Math.max(0,Math.ceil(p*sorted.length)-1)];}

function latestSelfLevel(input,learner,nodeId,cutoff){
  const events=(input.activityEvents??[]).filter(event=>event.eventType==="self_level_selected"&&event.learnerProfileId===learner&&event.nodeId===nodeId&&before(event.occurredAt,cutoff))
    .sort((a,b)=>Date.parse(a.occurredAt)-Date.parse(b.occurredAt)||String(a.id).localeCompare(String(b.id)));
  if(events.length)return events.at(-1).payload?.selfLevel??null;
  const state=(input.learningStates??[]).find(row=>row.learnerProfileId===learner&&row.nodeId===nodeId);
  return state&&before(state.updatedAt,cutoff)?state.selfLevel??null:null;
}

function currentCurriculum(input){
  const nodes=new Map((input.nodes??[]).map(row=>[row.id,row]));
  const definitions=new Map((input.definitionVersions??[]).map(row=>[row.id,row]));
  const entriesByNode=new Map();
  for(const entry of input.glossaryEntries??[]) {
    const node=nodes.get(entry.nodeId), definition=entry.preferredDefinitionVersionId?definitions.get(entry.preferredDefinitionVersionId):null;
    if(entry.status!=="active"||!node||node.status==="rejected"||!definition||definition.status!=="accepted"||definition.glossaryEntryId!==entry.id||definition.nodeId!==entry.nodeId)continue;
    const eligible=(input.questionBank??[]).some(q=>q.status==="active"&&q.nodeId===entry.nodeId&&q.sourceDefinitionVersionId===definition.id);
    entriesByNode.set(entry.nodeId,{entry,node,definition,eligible});
  }
  return {nodes,definitions,entriesByNode};
}

function familiarityAt(input,request,nodeId,end){
  const answers=(input.practiceAnswers??[]).filter(answer=>answer.learnerProfileId===request.learnerProfileId&&answer.nodeId===nodeId&&before(answer.answeredAt,end));
  return recomputeFamiliarity({selfLevel:latestSelfLevel(input,request.learnerProfileId,nodeId,end),answers,now:end});
}

function processingDiagnostics(input,request,warnings){
  const start=Date.parse(request.startAt),end=Date.parse(request.endAt);
  const captures=(input.captureItems??[]).filter(item=>within(item.createdAt,start,end));
  const captureIds=new Set(captures.map(item=>item.id));
  const states=new Map();
  let stateKnownCaptures=0,ambiguousCaptures=0,deferredCaptures=0,rejectedCaptures=0,failedValidationCaptures=0,capturesNeedingRepair=0;
  const identities=new Map();
  for(const item of captures){
    const stateKnown=!item.updatedAt||before(item.updatedAt,end);
    if(stateKnown){
      stateKnownCaptures++;
      states.set(item.processingStatus,(states.get(item.processingStatus)??0)+1);
      ambiguousCaptures+=Number(item.identityStatus==="needs-decision");
      deferredCaptures+=Number(item.identityStatus==="deferred"||item.processingStatus==="deferred");
      rejectedCaptures+=Number(item.identityStatus==="rejected"||item.processingStatus==="rejected");
      failedValidationCaptures+=Number(item.processingStatus==="failed-validation");
      capturesNeedingRepair+=Number(item.processingStatus==="needs-repair");
    } else warnings.add("PROGRESS_QUALITY_CAPTURE_STATE_HISTORY_UNAVAILABLE");
    const normalized=String(item.normalizedCandidate??"").trim();
    if(!normalized){warnings.add("PROGRESS_QUALITY_CAPTURE_IDENTITY_UNAVAILABLE");continue;}
    const key=JSON.stringify([item.language??"",normalized]);
    identities.set(key,(identities.get(key)??0)+1);
  }
  const repeatDeliveries=[...identities.values()].reduce((sum,count)=>sum+Math.max(0,count-1),0);
  const proposals=(input.definitionProposals??[]).filter(row=>captureIds.has(row.captureItemId));
  const proposalRepairRequests=proposals.filter(row=>row.reviewStatus==="repair-requested"&&row.reviewedAt&&before(row.reviewedAt,end)).length;
  const proposalRejections=proposals.filter(row=>row.reviewStatus==="rejected"&&row.reviewedAt&&before(row.reviewedAt,end)).length;
  const versions=new Map((input.definitionVersions??[]).map(row=>[row.id,row]));
  const jobTimes=new Map(), importTimes=new Map(), reviewTimes=new Map(), acceptedTimes=new Map();
  for(const record of input.definitionJobs??[]) for(const item of record.job?.items??[]) if(captureIds.has(item.captureItemId)) {
    if(!jobTimes.has(item.captureItemId))jobTimes.set(item.captureItemId,[]);jobTimes.get(item.captureItemId).push(record.exportedAt);
  }
  for(const proposal of proposals){
    if(!importTimes.has(proposal.captureItemId))importTimes.set(proposal.captureItemId,[]);importTimes.get(proposal.captureItemId).push(proposal.importedAt);
    if(proposal.reviewedAt){if(!reviewTimes.has(proposal.captureItemId))reviewTimes.set(proposal.captureItemId,[]);reviewTimes.get(proposal.captureItemId).push(proposal.reviewedAt);}
    if(proposal.acceptedVersionId){const version=versions.get(proposal.acceptedVersionId);if(version){if(!acceptedTimes.has(proposal.captureItemId))acceptedTimes.set(proposal.captureItemId,[]);acceptedTimes.get(proposal.captureItemId).push(version.createdAt);}}
  }
  const stageDefs=[["job-export",jobTimes],["proposal-import",importTimes],["proposal-review",reviewTimes],["definition-accept",acceptedTimes]];
  const latencies=stageDefs.map(([stage,map])=>{
    const values=[];
    for(const item of captures){const begin=Date.parse(item.createdAt), milestone=firstAtOrAfter(map.get(item.id)??[],begin,end);if(milestone!==null)values.push(milestone-begin);}
    return {stage,samples:values.length,medianMs:percentile(values,0.5),p90Ms:percentile(values,0.9)};
  });
  return {captures:captures.length,stateKnownCaptures,repeatDeliveries,ambiguousCaptures,deferredCaptures,rejectedCaptures,failedValidationCaptures,capturesNeedingRepair,proposalRepairRequests,proposalRejections,
    states:[...states.entries()].map(([key,count])=>({key,count})).sort((a,b)=>a.key.localeCompare(b.key)),latencies};
}

function questionDiagnostics(input,request){
  const start=Date.parse(request.startAt),end=Date.parse(request.endAt),policy=PROGRESS_QUALITY_POLICY.question;
  const answers=(input.practiceAnswers??[]).filter(answer=>answer.learnerProfileId===request.learnerProfileId&&!answer.repeatSuppressed&&within(answer.answeredAt,start,end));
  const grouped=new Map();
  for(const answer of answers){if(!grouped.has(answer.questionId))grouped.set(answer.questionId,[]);grouped.get(answer.questionId).push(answer);}
  const rows=[];
  for(const question of input.questionBank??[]){
    const acceptedAt=question.provenance?.acceptedAt??question.provenance?.generatedAt??null;
    if(acceptedAt&&!before(acceptedAt,end))continue;
    const retiredBeforeEnd=question.status==="retired"&&question.retiredAt&&before(question.retiredAt,end);
    const historicalStatus=question.status==="retired"&&!retiredBeforeEnd?"active":question.status;
    const historicalReviewRequired=retiredBeforeEnd?Boolean(question.reviewRequired):question.status==="retired"?false:Boolean(question.reviewRequired);
    const evidence=grouped.get(question.id)??[],counts={correct:0,incorrect:0,unsure:0,skip:0},sessions=new Set(),signals=[];
    for(const answer of evidence){
      if(Object.hasOwn(counts,answer.outcome))counts[answer.outcome]++;
      // Skip records carry no observed evidence and cannot satisfy the session floor.
      if(answer.outcome!=="skip"&&answer.sessionId)sessions.add(answer.sessionId);
      const signal=chanceAdjustedSignal(answer);if(signal!==null)signals.push(signal);
    }
    const scored=counts.correct+counts.incorrect,uncertaintyDenominator=counts.correct+counts.incorrect+counts.unsure;
    const rawAccuracy=ratio(counts.correct,scored),unsureRate=ratio(counts.unsure,uncertaintyDenominator);
    const enough=scored>=policy.minimumScoredAnswers&&sessions.size>=policy.minimumDistinctSessions;
    const reasons=[];
    if(historicalReviewRequired)reasons.push("review-required");
    if(question.qualityConfidence<policy.qualityConfidenceConcernBelow)reasons.push("low-construction-confidence");
    if(enough&&rawAccuracy!==null&&rawAccuracy<=policy.accuracyConcernAtOrBelow)reasons.push("low-observed-accuracy");
    if(enough&&unsureRate!==null&&unsureRate>=policy.unsureConcernAtOrAbove)reasons.push("high-unsure-rate");
    if(!reasons.length)continue;
    rows.push({questionId:question.id,nodeId:question.nodeId,mode:question.mode,status:historicalStatus,qualityConfidence:question.qualityConfidence,answers:evidence.length,scored,
      correct:counts.correct,incorrect:counts.incorrect,unsure:counts.unsure,skip:counts.skip,distinctSessions:sessions.size,rawAccuracy,
      chanceAdjustedAccuracy:signals.length?signals.reduce((sum,value)=>sum+value,0)/signals.length:null,unsureRate,reasons:[...new Set(reasons)].sort()});
  }
  rows.sort((a,b)=>a.questionId.localeCompare(b.questionId));
  const summary={candidates:rows.length,reviewRequired:0,lowConstructionConfidence:0,lowObservedAccuracy:0,highUnsureRate:0};
  const reasonKey={"review-required":"reviewRequired","low-construction-confidence":"lowConstructionConfidence","low-observed-accuracy":"lowObservedAccuracy","high-unsure-rate":"highUnsureRate"};
  for(const row of rows) for(const reason of row.reasons) summary[reasonKey[reason]]++;
  return {rows:rows.slice(0,PROGRESS_QUALITY_LIMITS.questionReviewRows),summary,truncated:rows.length>PROGRESS_QUALITY_LIMITS.questionReviewRows};
}

function prerequisiteDiagnostics(input,request){
  const end=Date.parse(request.endAt),curriculum=currentCurriculum(input),pairs=new Map();
  const add=(prerequisiteNodeId,dependentNodeId,source)=>{
    if(!prerequisiteNodeId||!dependentNodeId||prerequisiteNodeId===dependentNodeId)return;
    if(!curriculum.entriesByNode.get(dependentNodeId)?.eligible)return;
    const key=prerequisiteNodeId+"\u0000"+dependentNodeId,item=pairs.get(key)??{prerequisiteNodeId,dependentNodeId,sources:new Set()};item.sources.add(source);pairs.set(key,item);
  };
  for(const {entry,definition} of curriculum.entriesByNode.values()) for(const prerequisite of definition.prerequisiteNodeIds??[]) add(prerequisite,entry.nodeId,"definition");
  for(const edge of input.edges??[]) if(edge.relationType==="PREREQUISITE_FOR"&&isActiveEdge(edge)) add(edge.sourceNodeId,edge.targetNodeId,"graph");
  const cache=new Map();
  const state=nodeId=>{
    if(cache.has(nodeId))return cache.get(nodeId);
    const current=curriculum.entriesByNode.get(nodeId);
    if(!current?.eligible){cache.set(nodeId,"unavailable");return "unavailable";}
    const familiarity=familiarityAt(input,request,nodeId,end),fresh=freshnessState(familiarity,end,request.freshnessThreshold)==="fresh";
    const value=fresh&&familiarity.currentLevel>=request.readinessTargetLevel?"ready":EVIDENCE_RANK[familiarity.evidenceStatus]>=EVIDENCE_RANK[request.testedEvidenceThreshold]?"tested-not-ready":"untested";
    cache.set(nodeId,value);return value;
  };
  const rows=[];
  for(const item of pairs.values()){
    const prerequisiteState=state(item.prerequisiteNodeId),dependentState=state(item.dependentNodeId);
    let classification;
    if(prerequisiteState==="unavailable")classification="prerequisite-unavailable";
    else if(prerequisiteState==="ready"&&dependentState==="ready")classification="both-ready";
    else if(dependentState==="ready")classification="dependent-ready-prerequisite-gap";
    else if(prerequisiteState==="ready")classification="prerequisite-ready-dependent-not-ready";
    else classification="both-not-ready";
    rows.push({prerequisiteNodeId:item.prerequisiteNodeId,dependentNodeId:item.dependentNodeId,sources:[...item.sources].sort(),prerequisiteState,dependentState,classification});
  }
  rows.sort((a,b)=>a.dependentNodeId.localeCompare(b.dependentNodeId)||a.prerequisiteNodeId.localeCompare(b.prerequisiteNodeId));
  const summary={relationships:rows.length,bothReady:0,dependentReadyPrerequisiteGap:0,prerequisiteReadyDependentNotReady:0,bothNotReady:0,prerequisiteUnavailable:0};
  const keyMap={"both-ready":"bothReady","dependent-ready-prerequisite-gap":"dependentReadyPrerequisiteGap","prerequisite-ready-dependent-not-ready":"prerequisiteReadyDependentNotReady","both-not-ready":"bothNotReady","prerequisite-unavailable":"prerequisiteUnavailable"};
  for(const row of rows)summary[keyMap[row.classification]]++;
  return {rows:rows.slice(0,PROGRESS_QUALITY_LIMITS.prerequisiteRows),summary,truncated:rows.length>PROGRESS_QUALITY_LIMITS.prerequisiteRows};
}

export function deriveProgressQuality(input={},rawRequest){
  const request=validateProgressQualityRequest(rawRequest),warnings=new Set();
  const processing=processingDiagnostics(input,request,warnings),questions=questionDiagnostics(input,request),prerequisites=prerequisiteDiagnostics(input,request);
  return validateProgressQuality({schemaVersion:PROGRESS_QUALITY_VERSION,policyVersion:PROGRESS_QUALITY_POLICY_VERSION,request,generatedAt:request.endAt,
    processing,
    questionReviewCandidates:questions.rows,questionReviewCandidatesTruncated:questions.truncated,questionReviewSummary:questions.summary,
    prerequisites:prerequisites.rows,prerequisitesTruncated:prerequisites.truncated,prerequisiteSummary:prerequisites.summary,
    warnings:[...warnings].sort()});
}


function materializedValue(raw){return raw?.data??raw;}

function materializedAnswer(raw){
  const value=materializedValue(raw);
  const required=["sourceId","answeredAt","nodeId","questionId","sessionId","mode","outcome","signal","repeatSuppressed","difficulty","qualityConfidence","interaction","optionCount","confidence","scoringVersion"];
  if(required.some(key=>value?.[key]===undefined)) fail("PROGRESS_QUALITY_MATERIALIZATION","A quality generation contains a legacy or incomplete Practice answer row.");
  return {
    id:value.sourceId,nodeId:value.nodeId,questionId:value.questionId,sessionId:value.sessionId,mode:value.mode,outcome:value.outcome,
    repeatSuppressed:value.repeatSuppressed,difficulty:value.difficulty,qualityConfidence:value.qualityConfidence,interaction:value.interaction,
    optionCount:value.optionCount,confidence:value.confidence,scoringVersion:value.scoringVersion,answeredAt:value.answeredAt,signal:value.signal
  };
}

function materializedLatestSelf(entry,selfEvents,cutoff){
  const events=selfEvents.map(materializedValue).filter(event=>event.nodeId===entry.nodeId&&before(event.occurredAt,cutoff))
    .sort((a,b)=>Date.parse(a.occurredAt)-Date.parse(b.occurredAt)||String(a.sourceId??"").localeCompare(String(b.sourceId??"")));
  if(events.length)return events.at(-1).selfLevel??null;
  if(entry.selfLevelUpdatedAt===undefined) fail("PROGRESS_QUALITY_MATERIALIZATION","A quality generation contains a legacy or incomplete entry row.");
  return entry.selfLevelUpdatedAt&&before(entry.selfLevelUpdatedAt,cutoff)?entry.selfLevel??null:null;
}

function materializedFamiliarity(materialized,request,nodeId,end){
  const entry=(materialized.entries??[]).map(materializedValue).find(row=>row.nodeId===nodeId);
  const answers=(materialized.answers??[]).map(materializedAnswer).filter(answer=>answer.nodeId===nodeId&&before(answer.answeredAt,end));
  return recomputeFamiliarity({selfLevel:entry?materializedLatestSelf(entry,materialized.selfEvents??[],end):null,answers,now:end});
}

function materializedProcessing(materialized,request,warnings){
  const start=Date.parse(request.startAt),end=Date.parse(request.endAt);
  const captures=(materialized.captures??[]).map(materializedValue).filter(item=>within(item.createdAt,start,end));
  const captureIds=new Set(captures.map(item=>item.captureItemId));
  const states=new Map(),identities=new Map();
  let stateKnownCaptures=0,ambiguousCaptures=0,deferredCaptures=0,rejectedCaptures=0,failedValidationCaptures=0,capturesNeedingRepair=0;
  for(const item of captures){
    const stateKnown=before(item.updatedAt,end);
    if(stateKnown){
      stateKnownCaptures++;
      states.set(item.processingStatus,(states.get(item.processingStatus)??0)+1);
      ambiguousCaptures+=Number(item.identityStatus==="needs-decision");
      deferredCaptures+=Number(item.identityStatus==="deferred"||item.processingStatus==="deferred");
      rejectedCaptures+=Number(item.identityStatus==="rejected"||item.processingStatus==="rejected");
      failedValidationCaptures+=Number(item.processingStatus==="failed-validation");
      capturesNeedingRepair+=Number(item.processingStatus==="needs-repair");
    }else warnings.add("PROGRESS_QUALITY_CAPTURE_STATE_HISTORY_UNAVAILABLE");
    if(item.candidateId)identities.set(item.candidateId,(identities.get(item.candidateId)??0)+1);
    else warnings.add("PROGRESS_QUALITY_CAPTURE_IDENTITY_UNAVAILABLE");
  }
  const repeatDeliveries=[...identities.values()].reduce((sum,count)=>sum+Math.max(0,count-1),0);
  const jobs=(materialized.jobs??[]).map(materializedValue),proposals=(materialized.proposals??[]).map(materializedValue).filter(row=>captureIds.has(row.captureItemId));
  const proposalRepairRequests=proposals.filter(row=>row.reviewStatus==="repair-requested"&&row.reviewedAt&&before(row.reviewedAt,end)).length;
  const proposalRejections=proposals.filter(row=>row.reviewStatus==="rejected"&&row.reviewedAt&&before(row.reviewedAt,end)).length;
  const jobTimes=new Map(),importTimes=new Map(),reviewTimes=new Map(),acceptedTimes=new Map();
  for(const job of jobs)for(const captureItemId of job.captureItemIds??[])if(captureIds.has(captureItemId)){if(!jobTimes.has(captureItemId))jobTimes.set(captureItemId,[]);jobTimes.get(captureItemId).push(job.exportedAt);}
  for(const proposal of proposals){
    if(!importTimes.has(proposal.captureItemId))importTimes.set(proposal.captureItemId,[]);importTimes.get(proposal.captureItemId).push(proposal.importedAt);
    if(proposal.reviewedAt){if(!reviewTimes.has(proposal.captureItemId))reviewTimes.set(proposal.captureItemId,[]);reviewTimes.get(proposal.captureItemId).push(proposal.reviewedAt);}
    if(proposal.acceptedAt){if(!acceptedTimes.has(proposal.captureItemId))acceptedTimes.set(proposal.captureItemId,[]);acceptedTimes.get(proposal.captureItemId).push(proposal.acceptedAt);}
  }
  const latencies=[["job-export",jobTimes],["proposal-import",importTimes],["proposal-review",reviewTimes],["definition-accept",acceptedTimes]].map(([stage,map])=>{
    const values=[];
    for(const item of captures){const begin=Date.parse(item.createdAt),milestone=firstAtOrAfter(map.get(item.captureItemId)??[],begin,end);if(milestone!==null)values.push(milestone-begin);}
    return{stage,samples:values.length,medianMs:percentile(values,.5),p90Ms:percentile(values,.9)};
  });
  return{captures:captures.length,stateKnownCaptures,repeatDeliveries,ambiguousCaptures,deferredCaptures,rejectedCaptures,failedValidationCaptures,capturesNeedingRepair,proposalRepairRequests,proposalRejections,
    states:[...states.entries()].map(([key,count])=>({key,count})).sort((a,b)=>a.key.localeCompare(b.key)),latencies};
}

function materializedQuestionDiagnostics(materialized,request){
  const start=Date.parse(request.startAt),end=Date.parse(request.endAt),policy=PROGRESS_QUALITY_POLICY.question;
  const answers=(materialized.answers??[]).map(materializedAnswer).filter(answer=>!answer.repeatSuppressed&&within(answer.answeredAt,start,end));
  const grouped=new Map();
  for(const answer of answers){if(!grouped.has(answer.questionId))grouped.set(answer.questionId,[]);grouped.get(answer.questionId).push(answer);}
  const rows=[];
  for(const raw of materialized.questions??[]){
    const question=materializedValue(raw);
    for(const field of ["questionId","nodeId","mode","status","qualityConfidence","reviewRequired","acceptedAt","retiredAt"])if(question[field]===undefined)
      fail("PROGRESS_QUALITY_MATERIALIZATION","A quality generation contains a legacy or incomplete question row.");
    if(question.acceptedAt&&!before(question.acceptedAt,end))continue;
    const retiredBeforeEnd=question.status==="retired"&&question.retiredAt&&before(question.retiredAt,end);
    const historicalStatus=question.status==="retired"&&!retiredBeforeEnd?"active":question.status;
    const historicalReviewRequired=retiredBeforeEnd?Boolean(question.reviewRequired):question.status==="retired"?false:Boolean(question.reviewRequired);
    const evidence=grouped.get(question.questionId)??[],counts={correct:0,incorrect:0,unsure:0,skip:0},sessions=new Set(),signals=[];
    for(const answer of evidence){
      if(Object.hasOwn(counts,answer.outcome))counts[answer.outcome]++;
      if(answer.outcome!=="skip"&&answer.sessionId)sessions.add(answer.sessionId);
      const signal=answer.signal;
      if(signal!==null&&signal!==undefined)signals.push(signal);
    }
    const scored=counts.correct+counts.incorrect,uncertaintyDenominator=counts.correct+counts.incorrect+counts.unsure;
    const rawAccuracy=ratio(counts.correct,scored),unsureRate=ratio(counts.unsure,uncertaintyDenominator);
    const enough=scored>=policy.minimumScoredAnswers&&sessions.size>=policy.minimumDistinctSessions,reasons=[];
    if(historicalReviewRequired)reasons.push("review-required");
    if(question.qualityConfidence<policy.qualityConfidenceConcernBelow)reasons.push("low-construction-confidence");
    if(enough&&rawAccuracy!==null&&rawAccuracy<=policy.accuracyConcernAtOrBelow)reasons.push("low-observed-accuracy");
    if(enough&&unsureRate!==null&&unsureRate>=policy.unsureConcernAtOrAbove)reasons.push("high-unsure-rate");
    if(!reasons.length)continue;
    rows.push({questionId:question.questionId,nodeId:question.nodeId,mode:question.mode,status:historicalStatus,qualityConfidence:question.qualityConfidence,answers:evidence.length,scored,
      correct:counts.correct,incorrect:counts.incorrect,unsure:counts.unsure,skip:counts.skip,distinctSessions:sessions.size,rawAccuracy,
      chanceAdjustedAccuracy:signals.length?signals.reduce((sum,value)=>sum+value,0)/signals.length:null,unsureRate,reasons:[...new Set(reasons)].sort()});
  }
  rows.sort((a,b)=>a.questionId.localeCompare(b.questionId));
  const summary={candidates:rows.length,reviewRequired:0,lowConstructionConfidence:0,lowObservedAccuracy:0,highUnsureRate:0};
  const reasonKey={"review-required":"reviewRequired","low-construction-confidence":"lowConstructionConfidence","low-observed-accuracy":"lowObservedAccuracy","high-unsure-rate":"highUnsureRate"};
  for(const row of rows)for(const reason of row.reasons)summary[reasonKey[reason]]++;
  return{rows:rows.slice(0,PROGRESS_QUALITY_LIMITS.questionReviewRows),summary,truncated:rows.length>PROGRESS_QUALITY_LIMITS.questionReviewRows};
}

function materializedPrerequisites(materialized,request){
  const end=Date.parse(request.endAt),entries=new Map((materialized.entries??[]).map(raw=>{const value=materializedValue(raw);return[value.nodeId,value];})),cache=new Map();
  const state=nodeId=>{
    if(cache.has(nodeId))return cache.get(nodeId);
    const current=entries.get(nodeId);
    if(!current?.eligible){cache.set(nodeId,"unavailable");return"unavailable";}
    const familiarity=materializedFamiliarity(materialized,request,nodeId,end),fresh=freshnessState(familiarity,end,request.freshnessThreshold)==="fresh";
    const value=fresh&&familiarity.currentLevel>=request.readinessTargetLevel?"ready":EVIDENCE_RANK[familiarity.evidenceStatus]>=EVIDENCE_RANK[request.testedEvidenceThreshold]?"tested-not-ready":"untested";
    cache.set(nodeId,value);return value;
  };
  const rows=[];
  for(const raw of materialized.prerequisites??[]){
    const item=materializedValue(raw);
    if(!entries.get(item.dependentNodeId)?.eligible)continue;
    const prerequisiteState=state(item.prerequisiteNodeId),dependentState=state(item.dependentNodeId);
    let classification;
    if(prerequisiteState==="unavailable")classification="prerequisite-unavailable";
    else if(prerequisiteState==="ready"&&dependentState==="ready")classification="both-ready";
    else if(dependentState==="ready")classification="dependent-ready-prerequisite-gap";
    else if(prerequisiteState==="ready")classification="prerequisite-ready-dependent-not-ready";
    else classification="both-not-ready";
    rows.push({prerequisiteNodeId:item.prerequisiteNodeId,dependentNodeId:item.dependentNodeId,sources:[...new Set(item.sources??[])].sort(),prerequisiteState,dependentState,classification});
  }
  rows.sort((a,b)=>a.dependentNodeId.localeCompare(b.dependentNodeId)||a.prerequisiteNodeId.localeCompare(b.prerequisiteNodeId));
  const summary={relationships:rows.length,bothReady:0,dependentReadyPrerequisiteGap:0,prerequisiteReadyDependentNotReady:0,bothNotReady:0,prerequisiteUnavailable:0};
  const keyMap={"both-ready":"bothReady","dependent-ready-prerequisite-gap":"dependentReadyPrerequisiteGap","prerequisite-ready-dependent-not-ready":"prerequisiteReadyDependentNotReady","both-not-ready":"bothNotReady","prerequisite-unavailable":"prerequisiteUnavailable"};
  for(const row of rows)summary[keyMap[row.classification]]++;
  return{rows:rows.slice(0,PROGRESS_QUALITY_LIMITS.prerequisiteRows),summary,truncated:rows.length>PROGRESS_QUALITY_LIMITS.prerequisiteRows};
}

export function deriveMaterializedProgressQuality(materialized={},rawRequest){
  const request=validateProgressQualityRequest(rawRequest),warnings=new Set();
  const processing=materializedProcessing(materialized,request,warnings),questions=materializedQuestionDiagnostics(materialized,request),prerequisites=materializedPrerequisites(materialized,request);
  return validateProgressQuality({schemaVersion:PROGRESS_QUALITY_VERSION,policyVersion:PROGRESS_QUALITY_POLICY_VERSION,request,generatedAt:request.endAt,
    processing,questionReviewCandidates:questions.rows,questionReviewCandidatesTruncated:questions.truncated,questionReviewSummary:questions.summary,
    prerequisites:prerequisites.rows,prerequisitesTruncated:prerequisites.truncated,prerequisiteSummary:prerequisites.summary,warnings:[...warnings].sort()});
}
