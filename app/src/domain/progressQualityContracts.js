import { inspectJson, fail } from "./dictionaryValidation.js";

export const PROGRESS_QUALITY_REQUEST_VERSION = "context-lexicon.progress-quality-request/1.0";
export const PROGRESS_QUALITY_VERSION = "context-lexicon.progress-quality/1.0";
export const PROGRESS_QUALITY_POLICY_VERSION = "context-lexicon.progress-quality-policy/1.0";

export const PROGRESS_QUALITY_LIMITS = Object.freeze({ questionReviewRows: 10_000, prerequisiteRows: 25_000 });

export const PROGRESS_QUALITY_POLICY = Object.freeze({
  version: PROGRESS_QUALITY_POLICY_VERSION,
  question: Object.freeze({
    minimumScoredAnswers: 5, minimumDistinctSessions: 2,
    accuracyConcernAtOrBelow: 0.4, unsureConcernAtOrAbove: 0.4,
    qualityConfidenceConcernBelow: 0.7
  })
});

const EVIDENCE = new Set(["lightly-tested","tested","validated"]);
const QUESTION_REASONS = new Set(["review-required","low-construction-confidence","low-observed-accuracy","high-unsure-rate"]);
const PREREQUISITE_STATES = new Set(["ready","tested-not-ready","untested","unavailable"]);
const PREREQUISITE_CLASSES = new Set(["both-ready","dependent-ready-prerequisite-gap","prerequisite-ready-dependent-not-ready","both-not-ready","prerequisite-unavailable"]);

function canonicalUtc(value,path) {
  if(typeof value!=="string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value))
    fail("PROGRESS_QUALITY_TIME","Quality diagnostics require canonical UTC timestamps.",path);
  const time=Date.parse(value);
  const canonical=value.includes(".")?value.replace(/\.(\d{1,3})Z$/,(_,digits)=>"."+digits.padEnd(3,"0")+"Z"):value.replace(/Z$/,".000Z");
  if(!Number.isFinite(time)||new Date(time).toISOString()!==canonical) fail("PROGRESS_QUALITY_TIME","Quality diagnostic timestamps must identify real UTC instants.",path);
  return time;
}

export function validateProgressQualityRequest(raw={}) {
  const value=inspectJson(raw,{maxBytes:100000,maxEntries:5000,maxDepth:12});
  const allowed=new Set(["schemaVersion","learnerProfileId","startAt","endAt","testedEvidenceThreshold","readinessTargetLevel","freshnessThreshold"]);
  for(const key of Object.keys(value)) if(!allowed.has(key)) fail("PROGRESS_QUALITY_REQUEST","Unknown Progress quality request field.","/"+key);
  if(value.schemaVersion!==PROGRESS_QUALITY_REQUEST_VERSION) fail("PROGRESS_QUALITY_VERSION","Unsupported Progress quality request version.");
  if(typeof value.learnerProfileId!=="string"||!value.learnerProfileId) fail("PROGRESS_QUALITY_REQUEST","A learner profile is required.","/learnerProfileId");
  const start=canonicalUtc(value.startAt,"/startAt"), end=canonicalUtc(value.endAt,"/endAt");
  if(start>=end) fail("PROGRESS_QUALITY_RANGE","Quality diagnostics require start before end.");
  if(!EVIDENCE.has(value.testedEvidenceThreshold)) fail("PROGRESS_QUALITY_REQUEST","Choose a supported evidence threshold.","/testedEvidenceThreshold");
  if(!Number.isInteger(value.readinessTargetLevel)||value.readinessTargetLevel<0||value.readinessTargetLevel>5) fail("PROGRESS_QUALITY_REQUEST","Readiness target must be an integer from 0 to 5.","/readinessTargetLevel");
  if(!Number.isFinite(value.freshnessThreshold)||value.freshnessThreshold<0||value.freshnessThreshold>1) fail("PROGRESS_QUALITY_REQUEST","Freshness threshold must be from 0 to 1.","/freshnessThreshold");
  return value;
}

function count(value,path){if(!Number.isSafeInteger(value)||value<0)fail("PROGRESS_QUALITY_RESULT","Quality diagnostic counts must be nonnegative safe integers.",path);}
function finite(value,path){if(value!==null&&!Number.isFinite(value))fail("PROGRESS_QUALITY_RESULT","Quality diagnostic numeric values must be finite or null.",path);}
function rows(value,path,max=25000){if(!Array.isArray(value)||value.length>max)fail("PROGRESS_QUALITY_RESULT","Quality diagnostic table is invalid or too large.",path);}

export function validateProgressQuality(raw){
  const value=inspectJson(raw,{maxBytes:25000000,maxEntries:1000000,maxDepth:24});
  if(value.schemaVersion!==PROGRESS_QUALITY_VERSION||value.policyVersion!==PROGRESS_QUALITY_POLICY_VERSION) fail("PROGRESS_QUALITY_VERSION","Unsupported Progress quality result version.");
  validateProgressQualityRequest(value.request);
  if(value.generatedAt!==value.request.endAt) fail("PROGRESS_QUALITY_RESULT","Quality diagnostics are evaluated exactly at the request end.");
  const p=value.processing;
  for(const field of ["captures","stateKnownCaptures","repeatDeliveries","ambiguousCaptures","deferredCaptures","rejectedCaptures","failedValidationCaptures","capturesNeedingRepair","proposalRepairRequests","proposalRejections"]) count(p[field],"/processing/"+field);
  rows(p.states,"/processing/states",32); rows(p.latencies,"/processing/latencies",8);
  for(const [i,row] of p.states.entries()){if(typeof row.key!=="string"||!row.key)fail("PROGRESS_QUALITY_RESULT","Processing state keys are required.","/processing/states/"+i);count(row.count,"/processing/states/"+i+"/count");}
  for(const [i,row] of p.latencies.entries()){if(!["job-export","proposal-import","proposal-review","definition-accept"].includes(row.stage))fail("PROGRESS_QUALITY_RESULT","Unsupported processing latency stage.","/processing/latencies/"+i);count(row.samples,"/processing/latencies/"+i+"/samples");finite(row.medianMs,"/processing/latencies/"+i+"/medianMs");finite(row.p90Ms,"/processing/latencies/"+i+"/p90Ms");}
  if(typeof value.questionReviewCandidatesTruncated!=="boolean") fail("PROGRESS_QUALITY_RESULT","Question review truncation flag is required.","/questionReviewCandidatesTruncated");
  const qSummary=value.questionReviewSummary;
  for(const field of ["candidates","reviewRequired","lowConstructionConfidence","lowObservedAccuracy","highUnsureRate"]) count(qSummary[field],"/questionReviewSummary/"+field);
  rows(value.questionReviewCandidates,"/questionReviewCandidates",PROGRESS_QUALITY_LIMITS.questionReviewRows);
  for(const [i,row] of value.questionReviewCandidates.entries()){
    for(const key of ["questionId","nodeId","mode","status"]) if(typeof row[key]!=="string"||!row[key]) fail("PROGRESS_QUALITY_RESULT","Question review identities are required.","/questionReviewCandidates/"+i+"/"+key);
    for(const field of ["answers","scored","correct","incorrect","unsure","skip","distinctSessions"]) count(row[field],"/questionReviewCandidates/"+i+"/"+field);
    finite(row.rawAccuracy,"/questionReviewCandidates/"+i+"/rawAccuracy");finite(row.chanceAdjustedAccuracy,"/questionReviewCandidates/"+i+"/chanceAdjustedAccuracy");finite(row.unsureRate,"/questionReviewCandidates/"+i+"/unsureRate");finite(row.qualityConfidence,"/questionReviewCandidates/"+i+"/qualityConfidence");
    if(!Array.isArray(row.reasons)||!row.reasons.length||new Set(row.reasons).size!==row.reasons.length||row.reasons.some(reason=>!QUESTION_REASONS.has(reason))) fail("PROGRESS_QUALITY_RESULT","Question review reasons are invalid.","/questionReviewCandidates/"+i+"/reasons");
  }
  if(typeof value.prerequisitesTruncated!=="boolean") fail("PROGRESS_QUALITY_RESULT","Prerequisite truncation flag is required.","/prerequisitesTruncated");
  rows(value.prerequisites,"/prerequisites",PROGRESS_QUALITY_LIMITS.prerequisiteRows);
  for(const [i,row] of value.prerequisites.entries()){
    if(typeof row.prerequisiteNodeId!=="string"||!row.prerequisiteNodeId||typeof row.dependentNodeId!=="string"||!row.dependentNodeId) fail("PROGRESS_QUALITY_RESULT","Prerequisite identities are required.","/prerequisites/"+i);
    if(!Array.isArray(row.sources)||!row.sources.length||new Set(row.sources).size!==row.sources.length||row.sources.some(source=>!["definition","graph"].includes(source))) fail("PROGRESS_QUALITY_RESULT","Prerequisite sources are invalid.","/prerequisites/"+i+"/sources");
    if(!PREREQUISITE_STATES.has(row.prerequisiteState)||!PREREQUISITE_STATES.has(row.dependentState)||!PREREQUISITE_CLASSES.has(row.classification)) fail("PROGRESS_QUALITY_RESULT","Prerequisite state/classification is invalid.","/prerequisites/"+i);
  }
  const s=value.prerequisiteSummary;
  for(const field of ["relationships","bothReady","dependentReadyPrerequisiteGap","prerequisiteReadyDependentNotReady","bothNotReady","prerequisiteUnavailable"]) count(s[field],"/prerequisiteSummary/"+field);
  if(!Array.isArray(value.warnings)||value.warnings.length>100||value.warnings.some(item=>typeof item!=="string"||!item)) fail("PROGRESS_QUALITY_RESULT","Quality diagnostic warnings are invalid.");
  return value;
}
