import { inspectJson, checkSchema, fail, assertUniqueIds, utf8Bytes } from "./dictionaryValidation.js";
import { PRACTICE_MODES, PRACTICE_SCORING_VERSION } from "./practiceScoring.js";
import { CANONICAL_RESOLUTION_SCHEMA, originalCanonicalRecord } from "./curationContracts.js";
const text = (maxLength, minLength = 0) => ({type:"string", minLength, maxLength});
const id = {...text(256,1), pattern:"^[^\\s\\u0000-\\u001f\\u007f]+$"};
const time = {...text(30,20), format:"date-time"};
const num = (minimum,maximum) => ({type:"number",minimum,maximum});
const integer = (minimum,maximum) => ({type:"integer",minimum,maximum});
const en = (...values) => ({enum:values});
const nullable = schema => ({anyOf:[schema,{type:"null"}]});
const list = (items,maxItems=20,minItems=0,uniqueItems=false) => ({type:"array",items,maxItems,minItems,uniqueItems});
const obj = (properties,optional=[]) => ({type:"object",properties,required:Object.keys(properties).filter(k=>!optional.includes(k)),additionalProperties:false});
const ver = name => ({const:`context-lexicon.${name}/1.0`});
const ids = (max=12,min=0) => list(id,max,min,true);
const mode = en(...Object.keys(PRACTICE_MODES));
const option = obj({id,label:text(4000,1),kind:en("term","definition","example","choice","category","stage"),nodeId:id,isExample:{type:"boolean"}},["nodeId","isExample"]);
const provenance = obj({kind:en("deterministic-local","manual-llm"),generatorVersion:text(128,1),jobId:id,itemId:id,provider:text(1000,1),model:text(1000,1),generatedAt:time,acceptedBy:id,acceptedAt:time},["generatorVersion","jobId","itemId","provider","model","generatedAt","acceptedBy","acceptedAt"]);
const question = obj({schemaVersion:ver("practice-question"),id,version:integer(1,1000000),nodeId:id,sourceDefinitionVersionId:id,mode,prompt:text(8000,1),options:list(option,12,2),correctOptionIds:ids(12,1),difficulty:num(0,1),qualityConfidence:num(0,1),provenance,status:en("proposed","structurally-valid","awaiting-approval","accepted","active","retired"),interaction:en("single","multiple","ordering","matching","categorization"),explanation:text(8000),supersedesId:nullable(id),reviewRequired:{type:"boolean"},retiredAt:nullable(time),retirementReason:nullable(en("explicit","source-superseded","canonical-curation"))},["interaction","explanation","supersedesId","reviewRequired","retiredAt","retirementReason"]);
const ref = obj({questionId:id,questionVersion:integer(1,1000000),nodeId:id,sourceDefinitionVersionId:id,mode,optionOrder:ids(12,2)});
const selection = obj({kind:en("mixed","due","untested","stale","domain","tag","neighborhood","favorites","node","nodes"),value:text(256,1),nodeIds:ids(500,1)},["value","nodeIds"]);
const session = obj({schemaVersion:ver("practice-session"),id,learnerProfileId:id,seed:id,selection,feedbackMode:en("immediate","end-of-session"),status:en("active","paused","completed","abandoned"),questionRefs:list(ref,20,5),currentIndex:integer(0,20),completedAnswerIds:ids(20),startedAt:time,updatedAt:time,completedAt:nullable(time),abandonedAt:nullable(time),revision:integer(0,1000000)});
const answer = obj({schemaVersion:ver("practice-answer"),id,learnerProfileId:id,sessionId:id,nodeId:id,questionId:id,questionVersion:integer(1,1000000),sourceDefinitionVersionId:id,mode,difficulty:num(0,1),qualityConfidence:num(0,1),interaction:en("single","multiple","ordering","matching","categorization"),optionIds:ids(12,2),selectedOptionIds:ids(12),correctOptionIds:ids(12,1),outcome:en("correct","incorrect","unsure","skip"),confidence:nullable(en("guessing","somewhat-sure","certain")),scoringVersion:{const:PRACTICE_SCORING_VERSION},answeredAt:time,sessionIndex:integer(0,19),repeatSuppressed:{type:"boolean"}},["repeatSuppressed"]);
const jobItem = obj({itemId:id,nodeId:id,sourceDefinitionVersionId:id,canonicalLabel:text(512,1),definition:text(16000,1),mode,supersedesQuestionId:id,questionVersion:integer(1,1000000)},["supersedesQuestionId","questionVersion"]);
const job = obj({schemaVersion:ver("question-job"),id,promptVersion:ver("question-prompt"),createdAt:time,instructions:text(16000,1),items:list(jobItem,100,1),repairOfJobId:nullable(id),repairItemIds:ids(100),status:en("exported","partial","imported","completed")});
const result = obj({schemaVersion:ver("question-result"),jobId:id,provider:text(1000,1),model:text(1000,1),generatedAt:time,items:list(obj({itemId:id,nodeId:id,sourceDefinitionVersionId:id,question}),100),missingItemIds:ids(100)});
const diagnostic = obj({code:text(128,1),path:text(1000),message:text(1000,1)});
const proposal = obj({schemaVersion:ver("question-proposal"),id,jobId:nullable(id),itemId:id,nodeId:id,sourceDefinitionVersionId:id,question,status:en("proposed","structurally-valid","awaiting-approval","accepted","rejected","needs-repair"),createdAt:time,reviewedAt:nullable(time),acceptedQuestionId:nullable(id),diagnostics:list(diagnostic,100)});
const projection = obj({schemaVersion:ver("practice-projection"),id,learnerProfileId:id,nodeId:id,scoringVersion:{const:PRACTICE_SCORING_VERSION},selfLevel:nullable(integer(0,5)),evidenceStatus:en("untested","lightly-tested","tested","validated"),testedMastery:num(0,100),freshness:num(0,1),currentReadiness:num(0,100),currentLevel:integer(0,5),historicalBest:nullable(integer(0,5)),modeCoverage:list(mode,12,0,true),stabilityDays:num(1,180),lastPracticedAt:nullable(time),nextPracticeAt:nullable(time),evidenceCount:integer(0,100000),skippedCount:integer(0,100000),unsureCount:integer(0,100000),explanation:text(1000,1),computedAt:time});
export const PRACTICE_RECORD_SCHEMAS = Object.freeze({questionBank:question,questionJobs:job,questionProposals:proposal,practiceSessions:session,practiceAnswers:answer,practiceProjections:projection});
for (const schema of Object.values(PRACTICE_RECORD_SCHEMAS)) schema.properties.canonicalResolution = CANONICAL_RESOLUTION_SCHEMA;
result.properties.items.items.properties.question = { ...question, properties: Object.fromEntries(Object.entries(question.properties).filter(([name]) => name !== "canonicalResolution")) };
export const PRACTICE_SCHEMAS = Object.freeze(Object.fromEntries(Object.entries({"practice-question":question,"question-job":job,"question-result":result,"question-proposal":proposal,"practice-session":session,"practice-answer":answer,"practice-projection":projection}).map(([name,schema])=>[name,{$schema:"https://json-schema.org/draft/2020-12/schema",$id:`https://context-lexicon.local/schemas/${name}-v1.schema.json`,...schema,"x-context-lexicon-limits":{maximumBytes:5000000,maxDepth:20,dangerousKeys:["__proto__","prototype","constructor"]}}])));
export function validatePractice(name, raw) {
  const schema=PRACTICE_SCHEMAS[name];
  if (!schema) fail("PRACTICE_VERSION","Unsupported Practice contract.");
  let value=raw;
  if(typeof value === "string") {
    if(utf8Bytes(value)>5000000) fail("PRACTICE_LIMIT","Practice input exceeds its byte limit.");
    try { value=JSON.parse(value); } catch { fail("PRACTICE_JSON","Practice input must be JSON."); }
  }
  const copy=inspectJson(value,{maxBytes:5000000,maxEntries:250000});
  if(copy?.schemaVersion!==schema.properties.schemaVersion.const) fail("PRACTICE_VERSION","Unsupported Practice contract version.");
  if(name==="question-result") {
    const itemSchema=schema.properties.items.items;
    const envelopeSchema={...schema,properties:{...schema.properties,items:{...schema.properties.items,items:{...itemSchema,properties:{...itemSchema.properties,question:{type:"object"}}}}}};
    checkSchema(copy,envelopeSchema);
  } else checkSchema(copy,schema);
  if(copy.canonicalResolution) originalCanonicalRecord(copy);
  if(name==="practice-question") {
    validateQuestionKey(copy);
    if(["accepted","active","retired"].includes(copy.status)&&(!copy.provenance.acceptedBy||!copy.provenance.acceptedAt)) fail("PRACTICE_PROVENANCE","Accepted questions require immutable approval attribution.");
  }
  if(name==="question-job") assertUniqueIds(copy.items,"itemId");
  if(name==="question-result") {
    assertUniqueIds(copy.items,"itemId");
    if(copy.items.some(x=>copy.missingItemIds.includes(x.itemId))) fail("PRACTICE_RESULT_ID","Returned and missing identities overlap.");
  }
  if(name==="practice-session") {
    if(![5,10,20].includes(copy.questionRefs.length)||copy.currentIndex!==copy.completedAnswerIds.length||copy.currentIndex>copy.questionRefs.length) fail("PRACTICE_SESSION_STATE","Session size or advancement is inconsistent.");
    assertUniqueIds(copy.questionRefs,"questionId");
    if((copy.status==="completed")!==(copy.currentIndex===copy.questionRefs.length)||Boolean(copy.completedAt)!==(copy.status==="completed")||Boolean(copy.abandonedAt)!==(copy.status==="abandoned")) fail("PRACTICE_SESSION_STATE","Session terminal state is inconsistent.");
  }
  if(name==="practice-answer") {
    if([...copy.selectedOptionIds,...copy.correctOptionIds].some(x=>!copy.optionIds.includes(x))||(["unsure","skip"].includes(copy.outcome)&&copy.selectedOptionIds.length)) fail("PRACTICE_ANSWER_KEY","Answer options are inconsistent.");
  }
  return copy;
}
export function validateQuestionKey(q) {
  assertUniqueIds(q.options);
  if(q.correctOptionIds.some(id=>!q.options.some(o=>o.id===id))) fail("PRACTICE_QUESTION_KEY","The answer key contains an unknown option.");
  const labels=q.options.map(o=>o.label.normalize("NFKC").trim().toLowerCase());
  if(new Set(labels).size!==labels.length) fail("PRACTICE_AMBIGUOUS_OPTIONS","Indistinguishable answer options require disambiguation.");
  if(q.interaction==="ordering" ? q.correctOptionIds.length!==q.options.length : q.correctOptionIds.length>=q.options.length) fail("PRACTICE_QUESTION_KEY","The answer key is ambiguous or incomplete.");
  if(q.interaction==="single"&&q.correctOptionIds.length!==1) fail("PRACTICE_QUESTION_KEY","Single selection requires one correct option.");
  if(q.mode==="process-ordering"&&q.interaction!=="ordering") fail("PRACTICE_QUESTION_KEY","Process ordering requires an ordered answer key.");
}
export function immutableQuestion(q) {
  const {status,reviewRequired,retiredAt,retirementReason,...content}=q; return content;
}
