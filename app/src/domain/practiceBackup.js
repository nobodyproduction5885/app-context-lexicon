import { recomputeFamiliarity } from "./practiceScoring.js";
import { validatePractice } from "./practiceContracts.js";
import { evaluatePracticeAnswer } from "./practiceSession.js";
import { equivalent, fail } from "./dictionaryValidation.js";
export function validatePracticeReferences(data) {
 const questions=new Map((data.questionBank??[]).map(q=>[q.id,validatePractice("practice-question",q)]));
 const sessions=new Map((data.practiceSessions??[]).map(s=>[s.id,validatePractice("practice-session",s)]));
 const answers=new Map((data.practiceAnswers??[]).map(a=>[a.id,validatePractice("practice-answer",a)]));
 const definitions=new Map(data.definitionVersions.map(d=>[d.id,d])),learners=new Set((data.learnerProfiles??[]).map(l=>l.id));
 const requireRef=(condition)=>{if(!condition) fail("PRACTICE_BACKUP_REFERENCE","Practice history has a missing, substituted or inconsistent reference.");};
 for(const q of questions.values()) { requireRef(["accepted","active","retired"].includes(q.status));requireRef(definitions.get(q.sourceDefinitionVersionId)?.nodeId===q.nodeId);requireRef(q.provenance.acceptedBy&&q.provenance.acceptedAt);if(q.supersedesId){const old=questions.get(q.supersedesId);requireRef(old&&old.nodeId===q.nodeId&&old.version<q.version);} }
 const open=new Set();
 for(const s of sessions.values()) {
  requireRef(learners.has(s.learnerProfileId));
  if(["active","paused"].includes(s.status)) { requireRef(!open.has(s.learnerProfileId));open.add(s.learnerProfileId); }
  for(const ref of s.questionRefs) { const q=questions.get(ref.questionId); requireRef(q&&q.version===ref.questionVersion&&q.nodeId===ref.nodeId&&q.sourceDefinitionVersionId===ref.sourceDefinitionVersionId&&q.mode===ref.mode&&equivalent([...ref.optionOrder].sort(),q.options.map(o=>o.id).sort())); }
  for(const [i,id] of s.completedAnswerIds.entries()) { const a=answers.get(id);requireRef(a&&a.sessionId===s.id&&a.sessionIndex===i); }
 }
 const positions=new Set();
 for(const a of answers.values()) {
  const s=sessions.get(a.sessionId),q=questions.get(a.questionId);requireRef(s&&q&&s.completedAnswerIds[a.sessionIndex]===a.id&&a.learnerProfileId===s.learnerProfileId);
  const key=JSON.stringify([a.sessionId,a.sessionIndex]);requireRef(!positions.has(key));positions.add(key);
  const expected={...evaluatePracticeAnswer({id:a.id,session:{...s,currentIndex:a.sessionIndex},question:q,action:["skip","unsure"].includes(a.outcome)?a.outcome:"answer",selectedOptionIds:a.selectedOptionIds,confidence:a.confidence,answeredAt:a.answeredAt}),sessionIndex:a.sessionIndex};
  if(Object.hasOwn(a,"repeatSuppressed"))expected.repeatSuppressed=a.repeatSuppressed;
  requireRef(equivalent(expected,a));
 }
 const jobs=new Map((data.questionJobs??[]).map(j=>[j.id,validatePractice("question-job",j)]));
 for(const j of jobs.values()) for(const item of j.items) requireRef(definitions.get(item.sourceDefinitionVersionId)?.nodeId===item.nodeId);
 for(const p of data.questionProposals??[]) {
  validatePractice("question-proposal",p);requireRef(definitions.get(p.sourceDefinitionVersionId)?.nodeId===p.nodeId);
  if(p.jobId) requireRef(jobs.get(p.jobId)?.items.some(i=>i.itemId===p.itemId&&i.nodeId===p.nodeId&&i.sourceDefinitionVersionId===p.sourceDefinitionVersionId));
  if(p.status==="accepted") requireRef(questions.has(p.acceptedQuestionId));
 }
 const grouped=new Map(),self=new Map((data.learningStates??[]).map(s=>[JSON.stringify([s.learnerProfileId,s.nodeId]),s.selfLevel]));
 for(const answer of answers.values()){const key=JSON.stringify([answer.learnerProfileId,answer.nodeId]);if(!grouped.has(key))grouped.set(key,[]);grouped.get(key).push(answer);}
 const projected=new Set();
 for(const p of data.practiceProjections??[]) {
  validatePractice("practice-projection",p);requireRef(learners.has(p.learnerProfileId));
  const key=JSON.stringify([p.learnerProfileId,p.nodeId]);requireRef(!projected.has(key));projected.add(key);
  const expected={schemaVersion:"context-lexicon.practice-projection/1.0",id:p.id,learnerProfileId:p.learnerProfileId,nodeId:p.nodeId,...recomputeFamiliarity({selfLevel:self.get(key)??null,answers:grouped.get(key)??[],now:p.computedAt}),computedAt:p.computedAt};
  requireRef(equivalent(expected,p));
 }
}
