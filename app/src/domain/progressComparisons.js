import { recomputeFamiliarity } from "./practiceScoring.js";
import { freshnessState } from "./progressMetrics.js";
import { isActiveEdge } from "./graph.js";
import { PROGRESS_COMPARISON_VERSION, validateProgressComparisonRequest, validateProgressComparison } from "./progressComparisonContracts.js";
import { fail } from "./dictionaryValidation.js";

const rank = Object.freeze({ untested: 0, "lightly-tested": 1, tested: 2, validated: 3 });
const ratio = (n,d) => d ? n / d : null;
const inRange = (value,start,end) => { const t=Date.parse(value); return Number.isFinite(t) && t>=start && t<end; };
const before = (value,end) => { const t=Date.parse(value); return Number.isFinite(t) && t<end; };

function latestSelfLevel(input, learnerProfileId, nodeId, cutoff) {
  const events=(input.activityEvents ?? []).filter(event => event.eventType === "self_level_selected" && event.learnerProfileId === learnerProfileId && event.nodeId === nodeId && before(event.occurredAt,cutoff))
    .sort((a,b)=>Date.parse(a.occurredAt)-Date.parse(b.occurredAt)||String(a.id).localeCompare(String(b.id)));
  if (events.length) return { value: events.at(-1).payload?.selfLevel ?? null, historical: true };
  const state=(input.learningStates ?? []).find(row => row.learnerProfileId === learnerProfileId && row.nodeId === nodeId);
  if (state && before(state.updatedAt,cutoff)) return { value: state.selfLevel ?? null, historical: true };
  return { value: null, historical: !state };
}

function activeDomains(input) {
  const nodes=new Map((input.nodes ?? []).map(row=>[row.id,row]));
  const map=new Map();
  for(const edge of input.edges ?? []) {
    if(edge.relationType!=="IN_DOMAIN" || !isActiveEdge(edge)) continue;
    const target=nodes.get(edge.targetNodeId);
    if(!target || target.kind!=="domain" || target.status==="rejected") continue;
    if(!map.has(edge.sourceNodeId)) map.set(edge.sourceNodeId,new Set());
    map.get(edge.sourceNodeId).add(target.canonicalLabel || target.id);
  }
  return map;
}

function eligibleEntries(input, nodes) {
  const defs=new Map((input.definitionVersions ?? []).map(row=>[row.id,row]));
  const questions=input.questionBank ?? [];
  return (input.glossaryEntries ?? []).filter(entry => {
    const node=nodes.get(entry.nodeId);
    if(!node || node.status==="rejected") return false;
    if(entry.status!=="active" || !entry.preferredDefinitionVersionId) return false;
    const def=defs.get(entry.preferredDefinitionVersionId);
    if(!def || def.status!=="accepted" || def.glossaryEntryId!==entry.id || def.nodeId!==entry.nodeId) return false;
    return questions.some(q=>q.status==="active" && q.nodeId===entry.nodeId && q.sourceDefinitionVersionId===entry.preferredDefinitionVersionId);
  });
}

function ready(familiarity, at, request) {
  if(!familiarity) return false;
  const state=freshnessState(familiarity,at,request.freshnessThreshold);
  return state==="fresh" && familiarity.currentLevel>=request.readinessTargetLevel;
}

function periodMetrics(input, learnerProfileId, startAt, endAt) {
  const start=Date.parse(startAt), end=Date.parse(endAt);
  const answers=(input.practiceAnswers ?? []).filter(a=>a.learnerProfileId===learnerProfileId && !a.repeatSuppressed && inRange(a.answeredAt,start,end));
  const counts={correct:0,incorrect:0,unsure:0,skip:0};
  for(const answer of answers) if(Object.hasOwn(counts,answer.outcome)) counts[answer.outcome]++;
  const xp=(input.xpLedger ?? []).filter(row=>row.learnerProfileId===learnerProfileId && inRange(row.occurredAt,start,end)).reduce((sum,row)=>sum+row.points,0);
  const capturesCreated=(input.captureItems ?? []).filter(item=>inRange(item.createdAt,start,end)).length;
  const definitionsAccepted=(input.activityEvents ?? []).filter(event=>event.eventType==="definition_accepted" && event.learnerProfileId===learnerProfileId && inRange(event.occurredAt,start,end)).length;
  return {xp,practiceAnswers:answers.length,...counts,capturesCreated,definitionsAccepted};
}

function groupRows(entries, dimensions) {
  const groups=new Map();
  for(const row of entries) {
    const memberships=[];
    if(dimensions.includes("personal-tag")) for(const key of new Set(row.personalTags)) memberships.push(["personal-tag",key]);
    if(dimensions.includes("canonical-tag")) for(const key of new Set(row.canonicalTags)) memberships.push(["canonical-tag",key]);
    if(dimensions.includes("domain")) for(const key of new Set(row.domains)) memberships.push(["domain",key]);
    for(const [dimension,key] of memberships) {
      if(typeof key!=="string" || !key) continue;
      const id=dimension+"\u0000"+key;
      const item=groups.get(id) ?? {dimension,key,entries:0,readyAtStart:0,readyAtEnd:0,retained:0,declined:0,recoverableAtStart:0,recovered:0,newlyReady:0,levelDelta:0,readinessDelta:0};
      item.entries++; item.readyAtStart+=Number(row.readyAtStart); item.readyAtEnd+=Number(row.readyAtEnd);
      item.retained+=Number(row.classification==="retained"); item.declined+=Number(row.classification==="declined");
      item.recoverableAtStart+=Number(row.recoverableAtStart); item.recovered+=Number(row.classification==="recovered"); item.newlyReady+=Number(row.classification==="newly-ready");
      item.levelDelta+=row.endLevel-row.startLevel; item.readinessDelta+=row.endReadiness-row.startReadiness;
      groups.set(id,item);
    }
  }
  return [...groups.values()].map(item=>({
    dimension:item.dimension,key:item.key,entries:item.entries,readyAtStart:item.readyAtStart,readyAtEnd:item.readyAtEnd,retained:item.retained,declined:item.declined,
    recoverableAtStart:item.recoverableAtStart,recovered:item.recovered,newlyReady:item.newlyReady,
    retentionRate:ratio(item.retained,item.readyAtStart),recoveryRate:ratio(item.recovered,item.recoverableAtStart),
    meanLevelDelta:item.entries?item.levelDelta/item.entries:null,meanReadinessDelta:item.entries?item.readinessDelta/item.entries:null
  })).sort((a,b)=>a.dimension.localeCompare(b.dimension)||a.key.localeCompare(b.key));
}

export function deriveProgressComparison(input={}, rawRequest) {
  const request=validateProgressComparisonRequest(rawRequest);
  const learner=request.learnerProfileId, start=Date.parse(request.currentStartAt), end=Date.parse(request.currentEndAt);
  const domains=activeDomains(input), nodes=new Map((input.nodes ?? []).map(row=>[row.id,row]));
  const answersByNode=new Map();
  for(const answer of input.practiceAnswers ?? []) {
    if(answer.learnerProfileId!==learner || !before(answer.answeredAt,end)) continue;
    if(!answersByNode.has(answer.nodeId)) answersByNode.set(answer.nodeId,[]);
    answersByNode.get(answer.nodeId).push(answer);
  }
  for(const rows of answersByNode.values()) rows.sort((a,b)=>Date.parse(a.answeredAt)-Date.parse(b.answeredAt)||String(a.id).localeCompare(String(b.id)));

  const entries=[], warnings=new Set();
  for(const entry of eligibleEntries(input,nodes)) {
    const all=answersByNode.get(entry.nodeId) ?? [];
    const startAnswers=all.filter(answer=>before(answer.answeredAt,start));
    const endAnswers=all.filter(answer=>before(answer.answeredAt,end));
    const currentPeriodAnswers=all.filter(answer=>!answer.repeatSuppressed && answer.outcome!=="skip" && inRange(answer.answeredAt,start,end));
    const startSelf=latestSelfLevel(input,learner,entry.nodeId,start), endSelf=latestSelfLevel(input,learner,entry.nodeId,end);
    if(!startSelf.historical || !endSelf.historical) warnings.add("PROGRESS_COMPARISON_SELF_HISTORY_UNAVAILABLE");
    const startF=recomputeFamiliarity({selfLevel:startSelf.value,answers:startAnswers,now:start});
    const endF=recomputeFamiliarity({selfLevel:endSelf.value,answers:endAnswers,now:end});
    const readyAtStart=ready(startF,start,request), readyAtEnd=ready(endF,end,request);
    const recoverableAtStart=!readyAtStart && rank[startF.evidenceStatus]>=rank[request.testedEvidenceThreshold] && Number.isInteger(startF.historicalBest) && startF.historicalBest>=request.readinessTargetLevel;
    const meaningful=currentPeriodAnswers.length>0;
    let classification;
    if(readyAtStart && readyAtEnd) classification="retained";
    else if(readyAtStart && !readyAtEnd) classification="declined";
    else if(!readyAtStart && readyAtEnd && recoverableAtStart && meaningful) classification="recovered";
    else if(!readyAtStart && readyAtEnd) classification="newly-ready";
    else if(endF.currentLevel>startF.currentLevel || endF.currentReadiness>startF.currentReadiness) classification="improved-not-ready";
    else classification="unchanged-not-ready";
    const node=nodes.get(entry.nodeId);
    entries.push({
      nodeId:entry.nodeId,glossaryEntryId:entry.id,classification,readyAtStart,readyAtEnd,recoverableAtStart,meaningfulPractice:meaningful,
      startLevel:startF.currentLevel,endLevel:endF.currentLevel,historicalBestAtStart:startF.historicalBest,
      startReadiness:startF.currentReadiness/100,endReadiness:endF.currentReadiness/100,
      personalTags:[...new Set(entry.personalTags ?? [])].sort(),canonicalTags:[...new Set(node?.tags ?? [])].sort(),domains:[...(domains.get(entry.nodeId) ?? [])].sort()
    });
  }
  entries.sort((a,b)=>a.glossaryEntryId.localeCompare(b.glossaryEntryId));
  const knowledge={
    eligibleEntries:entries.length,
    readyAtStart:entries.filter(row=>row.readyAtStart).length,readyAtEnd:entries.filter(row=>row.readyAtEnd).length,
    retained:entries.filter(row=>row.classification==="retained").length,declined:entries.filter(row=>row.classification==="declined").length,
    recoverableAtStart:entries.filter(row=>row.recoverableAtStart).length,recovered:entries.filter(row=>row.classification==="recovered").length,
    newlyReady:entries.filter(row=>row.classification==="newly-ready").length,
    improvedLevel:entries.filter(row=>row.endLevel>row.startLevel).length,declinedLevel:entries.filter(row=>row.endLevel<row.startLevel).length,
    meaningfulPracticeEntries:entries.filter(row=>row.meaningfulPractice).length
  };
  knowledge.retentionRate=ratio(knowledge.retained,knowledge.readyAtStart);
  knowledge.recoveryRate=ratio(knowledge.recovered,knowledge.recoverableAtStart);
  const publicEntries=entries.map(({personalTags,canonicalTags,domains,readyAtStart,readyAtEnd,recoverableAtStart,meaningfulPractice,...row})=>row);
  return validateProgressComparison({
    schemaVersion:PROGRESS_COMPARISON_VERSION,request,generatedAt:request.currentEndAt,
    previousPeriod:periodMetrics(input,learner,request.previousStartAt,request.previousEndAt),
    currentPeriod:periodMetrics(input,learner,request.currentStartAt,request.currentEndAt),
    knowledge,groups:groupRows(entries,request.dimensions),entries:publicEntries,warnings:[...warnings].sort()
  });
}


function materializedAnswer(raw) {
  const value = raw?.data ?? raw;
  const required = ["sourceId","answeredAt","nodeId","sessionId","mode","outcome","repeatSuppressed","difficulty","qualityConfidence","interaction","optionCount","confidence","scoringVersion"];
  if (required.some(key => value?.[key] === undefined))
    fail("PROGRESS_COMPARISON_MATERIALIZATION", "A comparison generation contains a legacy or incomplete Practice answer row.");
  return {
    id: value.sourceId,
    sessionId: value.sessionId,
    nodeId: value.nodeId,
    mode: value.mode,
    difficulty: value.difficulty,
    qualityConfidence: value.qualityConfidence,
    interaction: value.interaction,
    optionCount: value.optionCount,
    outcome: value.outcome,
    confidence: value.confidence,
    scoringVersion: value.scoringVersion,
    answeredAt: value.answeredAt,
    repeatSuppressed: value.repeatSuppressed
  };
}

function materializedLatestSelf(entry, rows, cutoff) {
  const events = rows.filter(row => {
    const value = row?.data ?? row;
    return value.nodeId === entry.nodeId && before(value.occurredAt, cutoff);
  }).sort((a,b) => {
    const left=a?.data ?? a, right=b?.data ?? b;
    return Date.parse(left.occurredAt)-Date.parse(right.occurredAt) || String(a.key ?? left.sourceId ?? "").localeCompare(String(b.key ?? right.sourceId ?? ""));
  });
  if (events.length) return { value: (events.at(-1).data ?? events.at(-1)).selfLevel ?? null, historical: true };
  if (entry.selfLevelUpdatedAt === undefined)
    fail("PROGRESS_COMPARISON_MATERIALIZATION", "A comparison generation contains a legacy or incomplete entry row.");
  if (entry.selfLevelUpdatedAt && before(entry.selfLevelUpdatedAt, cutoff)) return { value: entry.selfLevel ?? null, historical: true };
  return { value: null, historical: !entry.selfLevelUpdatedAt };
}

function materializedPeriodMetrics(materialized, startAt, endAt) {
  const start=Date.parse(startAt), end=Date.parse(endAt);
  const answers=(materialized.answers ?? []).map(materializedAnswer).filter(answer=>!answer.repeatSuppressed && inRange(answer.answeredAt,start,end));
  const counts={correct:0,incorrect:0,unsure:0,skip:0};
  for(const answer of answers) if(Object.hasOwn(counts,answer.outcome)) counts[answer.outcome]++;
  const xp=(materialized.xp ?? []).filter(row=>inRange(row.occurredAt,start,end)).reduce((sum,row)=>sum+row.points,0);
  const captures=[...(materialized.captures ?? []),...(materialized.missingCaptures ?? [])]
    .filter(row=>inRange((row.data ?? row).createdAt,start,end)).length;
  const definitions=(materialized.definitions ?? []).filter(row=>inRange((row.data ?? row).occurredAt,start,end)).length;
  return {xp,practiceAnswers:answers.length,...counts,capturesCreated:captures,definitionsAccepted:definitions};
}

export function deriveMaterializedProgressComparison(materialized={}, rawRequest) {
  const request=validateProgressComparisonRequest(rawRequest);
  const start=Date.parse(request.currentStartAt), end=Date.parse(request.currentEndAt);
  const answers=(materialized.answers ?? []).map(materializedAnswer).filter(answer=>before(answer.answeredAt,end));
  const answersByNode=new Map();
  for(const answer of answers) {
    if(!answersByNode.has(answer.nodeId)) answersByNode.set(answer.nodeId,[]);
    answersByNode.get(answer.nodeId).push(answer);
  }
  for(const rows of answersByNode.values()) rows.sort((a,b)=>Date.parse(a.answeredAt)-Date.parse(b.answeredAt)||String(a.id).localeCompare(String(b.id)));

  const entries=[], warnings=new Set();
  for(const raw of materialized.entries ?? []) {
    const entry=raw?.data ?? raw;
    if(entry.eligible !== true) continue;
    for(const key of ["nodeId","glossaryEntryId","personalTags","canonicalTags","domains","selfLevel","selfLevelUpdatedAt"])
      if(entry[key] === undefined) fail("PROGRESS_COMPARISON_MATERIALIZATION", "A comparison generation contains a legacy or incomplete entry row.");
    const all=answersByNode.get(entry.nodeId) ?? [];
    const startAnswers=all.filter(answer=>before(answer.answeredAt,start));
    const endAnswers=all.filter(answer=>before(answer.answeredAt,end));
    const currentPeriodAnswers=all.filter(answer=>!answer.repeatSuppressed && answer.outcome!=="skip" && inRange(answer.answeredAt,start,end));
    const startSelf=materializedLatestSelf(entry,materialized.selfEvents ?? [],start);
    const endSelf=materializedLatestSelf(entry,materialized.selfEvents ?? [],end);
    if(!startSelf.historical || !endSelf.historical) warnings.add("PROGRESS_COMPARISON_SELF_HISTORY_UNAVAILABLE");
    const startF=recomputeFamiliarity({selfLevel:startSelf.value,answers:startAnswers,now:start});
    const endF=recomputeFamiliarity({selfLevel:endSelf.value,answers:endAnswers,now:end});
    const readyAtStart=ready(startF,start,request), readyAtEnd=ready(endF,end,request);
    const recoverableAtStart=!readyAtStart && rank[startF.evidenceStatus]>=rank[request.testedEvidenceThreshold] &&
      Number.isInteger(startF.historicalBest) && startF.historicalBest>=request.readinessTargetLevel;
    const meaningful=currentPeriodAnswers.length>0;
    let classification;
    if(readyAtStart && readyAtEnd) classification="retained";
    else if(readyAtStart && !readyAtEnd) classification="declined";
    else if(!readyAtStart && readyAtEnd && recoverableAtStart && meaningful) classification="recovered";
    else if(!readyAtStart && readyAtEnd) classification="newly-ready";
    else if(endF.currentLevel>startF.currentLevel || endF.currentReadiness>startF.currentReadiness) classification="improved-not-ready";
    else classification="unchanged-not-ready";
    entries.push({
      nodeId:entry.nodeId,glossaryEntryId:entry.glossaryEntryId,classification,readyAtStart,readyAtEnd,recoverableAtStart,meaningfulPractice:meaningful,
      startLevel:startF.currentLevel,endLevel:endF.currentLevel,historicalBestAtStart:startF.historicalBest,
      startReadiness:startF.currentReadiness/100,endReadiness:endF.currentReadiness/100,
      personalTags:[...new Set(entry.personalTags ?? [])].sort(),
      canonicalTags:[...new Set(entry.canonicalTags ?? [])].sort(),
      domains:[...new Set(entry.domains ?? [])].sort()
    });
  }
  entries.sort((a,b)=>a.glossaryEntryId.localeCompare(b.glossaryEntryId));
  const knowledge={
    eligibleEntries:entries.length,
    readyAtStart:entries.filter(row=>row.readyAtStart).length,
    readyAtEnd:entries.filter(row=>row.readyAtEnd).length,
    retained:entries.filter(row=>row.classification==="retained").length,
    declined:entries.filter(row=>row.classification==="declined").length,
    recoverableAtStart:entries.filter(row=>row.recoverableAtStart).length,
    recovered:entries.filter(row=>row.classification==="recovered").length,
    newlyReady:entries.filter(row=>row.classification==="newly-ready").length,
    improvedLevel:entries.filter(row=>row.endLevel>row.startLevel).length,
    declinedLevel:entries.filter(row=>row.endLevel<row.startLevel).length,
    meaningfulPracticeEntries:entries.filter(row=>row.meaningfulPractice).length
  };
  knowledge.retentionRate=ratio(knowledge.retained,knowledge.readyAtStart);
  knowledge.recoveryRate=ratio(knowledge.recovered,knowledge.recoverableAtStart);
  const publicEntries=entries.map(({personalTags,canonicalTags,domains,readyAtStart,readyAtEnd,recoverableAtStart,meaningfulPractice,...row})=>row);
  return validateProgressComparison({
    schemaVersion:PROGRESS_COMPARISON_VERSION,
    request,
    generatedAt:request.currentEndAt,
    previousPeriod:materializedPeriodMetrics(materialized,request.previousStartAt,request.previousEndAt),
    currentPeriod:materializedPeriodMetrics(materialized,request.currentStartAt,request.currentEndAt),
    knowledge,
    groups:groupRows(entries,request.dimensions),
    entries:publicEntries,
    warnings:[...warnings].sort()
  });
}
