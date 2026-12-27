import { fail, inspectJson } from "./dictionaryValidation.js";

export const PROGRESS_TIME_REQUEST_VERSION = "context-lexicon.progress-time-request/1.0";
export const PROGRESS_TIME_VERSION = "context-lexicon.progress-time/1.0";
export const PROGRESS_TIME_POLICY_VERSION = "context-lexicon.progress-time-policy/1.0";
export const PROGRESS_TIME_LIMITS = Object.freeze({ domainRows: 25_000, domainDayAssociations: 3_000_000 });

const idPattern=/^[^\s\u0000-\u001f\u007f]+$/;
const streakKinds=new Set(["practice","learning","capture","inbox-clearing"]);
const currentStates=new Set(["active-today","open-today","broken"]);

function utc(value,path){
  if(typeof value!=="string"||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value))
    fail("PROGRESS_TIME_UTC","Progress time preview requires canonical UTC timestamps.",path);
  const parsed=Date.parse(value),canonical=value.includes(".")?value.replace(/\.(\d{1,3})Z$/,(_,digits)=>"."+digits.padEnd(3,"0")+"Z"):value.replace(/Z$/,".000Z");
  if(!Number.isFinite(parsed)||new Date(parsed).toISOString()!==canonical)fail("PROGRESS_TIME_UTC","Progress time preview timestamp must identify a real UTC instant.",path);
  return parsed;
}
function zone(value,path){
  if(typeof value!=="string"||value.length<1||value.length>128)fail("PROGRESS_TIME_ZONE","A timezone is required.",path);
  try{return new Intl.DateTimeFormat("en-US",{timeZone:value}).resolvedOptions().timeZone;}catch{fail("PROGRESS_TIME_ZONE","Timezone is not supported by this runtime.",path);}
}
function integer(value,min,max,path){if(!Number.isInteger(value)||value<min||value>max)fail("PROGRESS_TIME_REQUEST","Integer value is outside the supported range.",path);return value;}

export function validateProgressTimeRequest(raw={}){
  const value=inspectJson(raw,{maxBytes:100000,maxEntries:5000,maxDepth:12});
  const allowed=new Set(["schemaVersion","learnerProfileId","generatedAt","timeZone","dayBoundaryHour","graceDaysPerRun"]);
  for(const key of Object.keys(value))if(!allowed.has(key))fail("PROGRESS_TIME_REQUEST","Unknown Progress time-preview field.","/"+key);
  if(value.schemaVersion!==PROGRESS_TIME_REQUEST_VERSION)fail("PROGRESS_TIME_VERSION","Unsupported Progress time-preview request version.");
  if(typeof value.learnerProfileId!=="string"||!idPattern.test(value.learnerProfileId))fail("PROGRESS_TIME_REQUEST","A learner profile is required.","/learnerProfileId");
  utc(value.generatedAt,"/generatedAt");
  const timeZone=zone(value.timeZone,"/timeZone");
  const dayBoundaryHour=integer(value.dayBoundaryHour,0,23,"/dayBoundaryHour");
  const graceDaysPerRun=integer(value.graceDaysPerRun,0,1,"/graceDaysPerRun");
  return {...value,timeZone,dayBoundaryHour,graceDaysPerRun};
}

function count(value,path){if(!Number.isSafeInteger(value)||value<0)fail("PROGRESS_TIME_RESULT","Count must be a nonnegative safe integer.",path);}
function serial(value,path){if(value!==null&&(!Number.isSafeInteger(value)||value<-10_000_000||value>10_000_000))fail("PROGRESS_TIME_RESULT","Day serial is invalid.",path);}
function streak(value,path,domain=false){
  if(domain){if(typeof value.domainNodeId!=="string"||!idPattern.test(value.domainNodeId))fail("PROGRESS_TIME_RESULT","Domain identity is invalid.",path+"/domainNodeId");}
  else if(!streakKinds.has(value.kind))fail("PROGRESS_TIME_RESULT","Streak kind is invalid.",path+"/kind");
  for(const key of ["evidenceDays","currentActiveDays","currentSpanDays","currentGraceDaysUsed","bestActiveDays","bestSpanDays","bestGraceDaysUsed"])count(value[key],path+"/"+key);
  serial(value.lastActiveDaySerial,path+"/lastActiveDaySerial");
  if(!currentStates.has(value.currentState))fail("PROGRESS_TIME_RESULT","Current streak state is invalid.",path+"/currentState");
  if(value.currentGraceDaysUsed>1||value.bestGraceDaysUsed>1)fail("PROGRESS_TIME_RESULT","Grace usage exceeds the v1 policy.",path);
  if(value.currentActiveDays>value.evidenceDays||value.bestActiveDays>value.evidenceDays)fail("PROGRESS_TIME_RESULT","Streak activity exceeds its evidence-day count.",path);
  if(value.currentSpanDays<value.currentActiveDays||value.bestSpanDays<value.bestActiveDays)fail("PROGRESS_TIME_RESULT","Streak span cannot be shorter than active evidence.",path);
  if(value.currentSpanDays-value.currentActiveDays!==value.currentGraceDaysUsed||value.bestSpanDays-value.bestActiveDays!==value.bestGraceDaysUsed)
    fail("PROGRESS_TIME_RESULT","Grace days must be exactly the non-evidence days inside a streak span.",path);
  if(value.currentState==="broken"&&(value.currentActiveDays||value.currentSpanDays||value.currentGraceDaysUsed))
    fail("PROGRESS_TIME_RESULT","A broken current streak must have zero current counts.",path);
  if(value.currentState!=="broken"&&(!value.currentActiveDays||value.lastActiveDaySerial===null))
    fail("PROGRESS_TIME_RESULT","An active/open streak requires evidence.",path);
}

export function validateProgressTime(raw){
  const value=inspectJson(raw,{maxBytes:15_000_000,maxEntries:400_000,maxDepth:20});
  if(value.schemaVersion!==PROGRESS_TIME_VERSION||value.policyVersion!==PROGRESS_TIME_POLICY_VERSION)fail("PROGRESS_TIME_VERSION","Unsupported Progress time-preview result version.");
  const normalizedRequest=validateProgressTimeRequest(value.request);
  if(JSON.stringify(normalizedRequest)!==JSON.stringify(value.request))fail("PROGRESS_TIME_RESULT","Time-preview requests stored in results must use the canonical resolved timezone.");
  if(value.generatedAt!==value.request.generatedAt)fail("PROGRESS_TIME_RESULT","Time preview must be evaluated at the requested clock.");
  const clock=value.clock;
  if(clock.timeZone!==value.request.timeZone||clock.dayBoundaryHour!==value.request.dayBoundaryHour||clock.graceDaysPerRun!==value.request.graceDaysPerRun)fail("PROGRESS_TIME_RESULT","Clock metadata differs from the request.");
  if(typeof clock.currentDate!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(clock.currentDate))fail("PROGRESS_TIME_RESULT","Current local date is invalid.");
  serial(clock.currentDaySerial,"/clock/currentDaySerial");
  integer(clock.utcOffsetMinutes,-840,840,"/clock/utcOffsetMinutes");
  if(!Array.isArray(value.activityStreaks)||value.activityStreaks.length!==4)fail("PROGRESS_TIME_RESULT","Four meaningful activity streaks are required.");
  value.activityStreaks.forEach((row,index)=>streak(row,"/activityStreaks/"+index,false));
  if(!Array.isArray(value.domainStreaks)||value.domainStreaks.length>PROGRESS_TIME_LIMITS.domainRows)fail("PROGRESS_TIME_RESULT","Domain streak detail is invalid or too large.");
  value.domainStreaks.forEach((row,index)=>streak(row,"/domainStreaks/"+index,true));
  if(typeof value.domainStreaksTruncated!=="boolean")fail("PROGRESS_TIME_RESULT","Domain truncation flag is required.");
  count(value.domainSummary.domains,"/domainSummary/domains");count(value.domainSummary.withActivity,"/domainSummary/withActivity");count(value.domainSummary.current,"/domainSummary/current");
  if(value.domainSummary.current>value.domainSummary.withActivity||value.domainSummary.withActivity>value.domainSummary.domains)
    fail("PROGRESS_TIME_RESULT","Domain summary counts are inconsistent.");
  if(!Array.isArray(value.warnings)||value.warnings.length>100||value.warnings.some(item=>typeof item!=="string"||!item))fail("PROGRESS_TIME_RESULT","Time-preview warnings are invalid.");
  return value;
}
