import { isActiveEdge } from "./graph.js";
import { fail } from "./dictionaryValidation.js";
import { PROGRESS_TIME_LIMITS, PROGRESS_TIME_POLICY_VERSION, PROGRESS_TIME_VERSION, validateProgressTimeRequest, validateProgressTime } from "./progressTimeContracts.js";

const DAY_MS=86_400_000;
const formatterCache=new Map();
function formatter(timeZone){
  if(!formatterCache.has(timeZone))formatterCache.set(timeZone,new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn",{
    timeZone,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"
  }));
  return formatterCache.get(timeZone);
}
function parts(value,timeZone){
  const out={};
  for(const part of formatter(timeZone).formatToParts(new Date(value)))if(part.type!=="literal")out[part.type]=part.value;
  return {year:Number(out.year),month:Number(out.month),day:Number(out.day),hour:Number(out.hour),minute:Number(out.minute),second:Number(out.second)};
}
function dateSerial(year,month,day){return Math.floor(Date.UTC(year,month-1,day)/DAY_MS);}
function dateKey(serial){return new Date(serial*DAY_MS).toISOString().slice(0,10);}

export function zonedUtcOffsetMinutes(value,timeZone){
  const time=typeof value==="number"?value:Date.parse(value),p=parts(time,timeZone);
  const wallAsUtc=Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second);
  const wholeSecond=Math.floor(time/1000)*1000;
  return Math.round((wallAsUtc-wholeSecond)/60_000);
}

export function zonedPolicyDay(value,{timeZone,dayBoundaryHour}){
  const time=typeof value==="number"?value:Date.parse(value);
  if(!Number.isFinite(time))return null;
  const p=parts(time,timeZone);
  let serial=dateSerial(p.year,p.month,p.day);
  if(p.hour<dayBoundaryHour)serial-=1;
  return serial;
}

function runsFor(days,graceLimit){
  const ordered=[...new Set(days.filter(Number.isSafeInteger))].sort((a,b)=>a-b);
  const runs=[];
  let current=null;
  for(const day of ordered){
    if(!current){current={start:day,last:day,activeDays:1,graceUsed:0};continue;}
    const gap=day-current.last-1;
    if(gap>=0&&current.graceUsed+gap<=graceLimit){
      current.last=day;current.activeDays+=1;current.graceUsed+=gap;
    }else{
      current.spanDays=current.last-current.start+1;runs.push(current);
      current={start:day,last:day,activeDays:1,graceUsed:0};
    }
  }
  if(current){current.spanDays=current.last-current.start+1;runs.push(current);}
  return {ordered,runs};
}

export function deriveGraceStreak(kind,days,nowDay,graceLimit){
  const {ordered,runs}=runsFor(days,graceLimit);
  let best=null;
  for(const run of runs){
    if(!best||run.activeDays>best.activeDays||run.activeDays===best.activeDays&&run.graceUsed<best.graceUsed||
      run.activeDays===best.activeDays&&run.graceUsed===best.graceUsed&&run.start<best.start)best=run;
  }
  const latest=runs.at(-1)??null,last=ordered.at(-1)??null;
  let currentActiveDays=0,currentSpanDays=0,currentGraceDaysUsed=0,currentState="broken";
  if(latest&&latest.last<=nowDay){
    const completedMissed=Math.max(0,nowDay-latest.last-1);
    if(latest.graceUsed+completedMissed<=graceLimit){
      currentActiveDays=latest.activeDays;
      currentSpanDays=latest.spanDays+completedMissed;
      currentGraceDaysUsed=latest.graceUsed+completedMissed;
      currentState=latest.last===nowDay?"active-today":"open-today";
    }
  }
  return {
    kind,evidenceDays:ordered.length,currentActiveDays,currentSpanDays,currentGraceDaysUsed,
    bestActiveDays:best?.activeDays??0,bestSpanDays:best?.spanDays??0,bestGraceDaysUsed:best?.graceUsed??0,
    lastActiveDaySerial:last,currentState
  };
}

function domainMembership(input){
  const nodes=new Map((input.nodes??[]).map(node=>[node.id,node]));
  const sourceToDomains=new Map(),domains=new Set();
  for(const edge of input.edges??[]){
    if(edge.relationType!=="IN_DOMAIN"||!isActiveEdge(edge))continue;
    const source=nodes.get(edge.sourceNodeId),target=nodes.get(edge.targetNodeId);
    if(!source||source.status==="rejected"||!target||target.kind!=="domain"||target.status==="rejected")continue;
    domains.add(target.id);
    if(!sourceToDomains.has(edge.sourceNodeId))sourceToDomains.set(edge.sourceNodeId,new Set());
    sourceToDomains.get(edge.sourceNodeId).add(target.id);
  }
  return {sourceToDomains,domains};
}

function eventBelongsToLearner(event,learner){return event.learnerProfileId===learner||event.learnerProfileId==null&&learner==="learner:default";}
function collectNodeDay(map,nodeId,day){
  if(!nodeId||!Number.isSafeInteger(day))return;
  if(!map.has(nodeId))map.set(nodeId,new Set());
  map.get(nodeId).add(day);
}
function projectDomainDays(nodeDays,membership){
  // Bound the *join*, not just the number of indexed source rows. Multiple
  // answers on the same node/day must not multiply identical domain evidence.
  let associations=0;
  for(const [nodeId,days] of nodeDays){
    associations+=(membership.get(nodeId)?.size??0)*days.size;
    if(associations>PROGRESS_TIME_LIMITS.domainDayAssociations)
      fail("PROGRESS_TIME_LIMIT","Domain-day projection exceeds its bounded expansion budget.");
  }
  const result=new Map();
  for(const [nodeId,days] of nodeDays)for(const domainId of membership.get(nodeId)??[]){
    if(!result.has(domainId))result.set(domainId,[]);
    const target=result.get(domainId);
    for(const day of days)target.push(day);
  }
  return result;
}

export function deriveProgressTime(input={},rawRequest){
  const request=validateProgressTimeRequest(rawRequest),end=Date.parse(request.generatedAt);
  const settings={timeZone:request.timeZone,dayBoundaryHour:request.dayBoundaryHour};
  const nowDay=zonedPolicyDay(end,settings);
  const answers=(input.practiceAnswers??[]).filter(answer=>answer.learnerProfileId===request.learnerProfileId&&!answer.repeatSuppressed&&answer.outcome!=="skip"&&Date.parse(answer.answeredAt)<=end);
  const events=(input.activityEvents??[]).filter(event=>eventBelongsToLearner(event,request.learnerProfileId)&&Date.parse(event.occurredAt)<=end);
  const practiceDays=answers.map(answer=>zonedPolicyDay(answer.answeredAt,settings));
  const definitionEvents=events.filter(event=>event.eventType==="definition_accepted");
  const definitionDays=definitionEvents.map(event=>zonedPolicyDay(event.occurredAt,settings));
  const captureDays=events.filter(event=>event.eventType==="capture_created").map(event=>zonedPolicyDay(event.occurredAt,settings));
  const activityStreaks=[
    deriveGraceStreak("practice",practiceDays,nowDay,request.graceDaysPerRun),
    deriveGraceStreak("learning",[...practiceDays,...definitionDays],nowDay,request.graceDaysPerRun),
    deriveGraceStreak("capture",captureDays,nowDay,request.graceDaysPerRun),
    deriveGraceStreak("inbox-clearing",definitionDays,nowDay,request.graceDaysPerRun)
  ];

  const {sourceToDomains,domains}=domainMembership(input),nodeDays=new Map();
  for(const answer of answers)collectNodeDay(nodeDays,answer.nodeId,zonedPolicyDay(answer.answeredAt,settings));
  for(const event of definitionEvents)collectNodeDay(nodeDays,event.nodeId,zonedPolicyDay(event.occurredAt,settings));
  const domainDays=projectDomainDays(nodeDays,sourceToDomains);
  const allDomainRows=[...domains].sort().map(domainNodeId=>{
    const row=deriveGraceStreak("learning",domainDays.get(domainNodeId)??[],nowDay,request.graceDaysPerRun);
    return {domainNodeId,...Object.fromEntries(Object.entries(row).filter(([key])=>key!=="kind"))};
  });
  const current=allDomainRows.filter(row=>row.currentActiveDays>0).length,withActivity=allDomainRows.filter(row=>row.evidenceDays>0).length;
  return validateProgressTime({
    schemaVersion:PROGRESS_TIME_VERSION,policyVersion:PROGRESS_TIME_POLICY_VERSION,request,generatedAt:request.generatedAt,
    clock:{timeZone:request.timeZone,dayBoundaryHour:request.dayBoundaryHour,graceDaysPerRun:request.graceDaysPerRun,
      currentDaySerial:nowDay,currentDate:dateKey(nowDay),utcOffsetMinutes:zonedUtcOffsetMinutes(end,request.timeZone)},
    activityStreaks,domainStreaks:allDomainRows.slice(0,PROGRESS_TIME_LIMITS.domainRows),
    domainStreaksTruncated:allDomainRows.length>PROGRESS_TIME_LIMITS.domainRows,
    domainSummary:{domains:allDomainRows.length,withActivity,current},
    warnings:allDomainRows.length?["PROGRESS_TIME_CURRENT_DOMAIN_MEMBERSHIP"]:[]
  });
}

/**
 * Adapt private, indexed Progress-generation evidence back into the *same*
 * authoritative preview scorer. This deliberately contains no second DST,
 * calendar, or grace algorithm.
 */
export function deriveMaterializedProgressTime(materialized={},rawRequest){
  const request=validateProgressTimeRequest(rawRequest);
  const answers=(materialized.answers??[]).map(raw=>{
    const value=raw?.data??raw;
    if(!value||["sourceId","answeredAt","nodeId","outcome","repeatSuppressed"].some(key=>value[key]===undefined))
      fail("PROGRESS_TIME_MATERIALIZATION","A time-complete generation contains a legacy or incomplete Practice row.");
    return {id:value.sourceId,learnerProfileId:request.learnerProfileId,
      nodeId:value.nodeId,answeredAt:value.answeredAt,outcome:value.outcome,repeatSuppressed:value.repeatSuppressed};
  });
  const events=(materialized.events??[]).map(raw=>{
    const value=raw?.data??raw;
    if(!value||!["definition_accepted","capture_created"].includes(value.eventType)||typeof value.occurredAt!=="string"||value.nodeId===undefined)
      fail("PROGRESS_TIME_MATERIALIZATION","A time-complete generation contains an incomplete activity row.");
    return {eventType:value.eventType,occurredAt:value.occurredAt,nodeId:value.nodeId,
      learnerProfileId:request.learnerProfileId};
  });
  const domainEdges=[],nodeKinds=new Map();
  for(const raw of materialized.domains??[]){
    const value=raw?.data??raw;
    if(!value||typeof value.sourceNodeId!=="string"||!value.sourceNodeId||typeof value.domainNodeId!=="string"||!value.domainNodeId)
      fail("PROGRESS_TIME_MATERIALIZATION","A time-complete generation contains an incomplete domain membership.");
    nodeKinds.set(value.sourceNodeId,nodeKinds.get(value.sourceNodeId)??"concept");
    nodeKinds.set(value.domainNodeId,"domain");
    domainEdges.push({sourceNodeId:value.sourceNodeId,targetNodeId:value.domainNodeId,relationType:"IN_DOMAIN",status:"accepted"});
  }
  const nodes=[...nodeKinds].map(([id,kind])=>({id,kind,status:"accepted"}));
  return deriveProgressTime({nodes,edges:domainEdges,practiceAnswers:answers,activityEvents:events},request);
}
