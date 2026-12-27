import { escapeHtml as esc, pageHeader, formatDate } from "../ui/components.js";
import { downloadJson, readFileAsText, copyText } from "../data/export.js";
import { openFormDialog, confirmDialog } from "../ui/dialog.js";
import { createId } from "../domain/model.js";
import { originalCanonicalRecord } from "../domain/curationContracts.js";
const generations=new WeakMap();
const btn=(action,label,attrs="")=>`<button class="btn" data-practice-action="${action}" ${attrs}>${esc(label)}</button>`;
export function familiarityMarkup(p) {
 if(!p) return "";
 const levels=["Unknown","Seen","Recognize","Explain","Apply","Teach estimate"];
 const date=value=>value?esc(formatDate(value)):"Not yet";
 const due=p.nextPracticeAt&&Date.parse(p.nextPracticeAt)<=Date.now();
 const rows=[["Self assessment",p.selfLevel===null?"No selection":`${p.selfLevel} · ${levels[p.selfLevel]}`],["Evidence status",p.evidenceStatus],["Tested mastery",`${p.testedMastery} / 100`],["Freshness",`${Math.round(p.freshness*100)}%`],["Current readiness",`${p.currentReadiness} / 100`],["Current level",`${p.currentLevel} · ${levels[p.currentLevel]}`],["Historical best",p.historicalBest===null?"No demonstrated history":`${p.historicalBest} · ${levels[p.historicalBest]}`],["Stability",`${p.stabilityDays} days`],["Mode coverage",p.modeCoverage.join(", ")||"None"]];
 return `<section class="practice-evidence stack-sm" aria-label="Familiarity evidence"><h3>Familiarity evidence</h3><p>${esc(p.explanation)}</p><span class="badge">${p.evidenceStatus==="untested"?"Untested":p.freshness<0.7?"Stale":due?"Due":"Fresh"}</span><dl class="foundation-inventory">${rows.map(([label,value])=>`<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("")}<div><dt>Last practiced</dt><dd>${date(p.lastPracticedAt)}</dd></div><div><dt>Next practice</dt><dd>${date(p.nextPracticeAt)}</dd></div></dl><p class="muted">Higher levels are selection-based estimates, never certification. Self assessment remains separate from demonstrated history.</p></section>`;
}
function answerControls(question,ref) {
 const options=ref.optionOrder.map(id=>question.options.find(o=>o.id===id));
 if(question.interaction==="ordering") return `<p>Choose each stage in order using the numbered dropdowns. Every stage must be used once.</p>${options.map((_,i)=>`<label class="field">Position ${i+1}<select class="select" data-order-position="${i}" required><option value="">Choose stage</option>${options.map(o=>`<option value="${esc(o.id)}">${esc(o.label)}</option>`).join("")}</select></label>`).join("")}`;
 const single=question.interaction==="single"||(!question.interaction&&question.correctOptionIds.length===1);
 return `<fieldset class="practice-options"><legend>${single?"Select one answer":"Select all matching answers"}</legend>${options.map(o=>`<label class="checkbox-row"><input type="${single?"radio":"checkbox"}" name="practice-option" value="${esc(o.id)}"/><span>${esc(o.label)}</span></label>`).join("")}</fieldset>`;
}
export async function renderPractice(container,app) {
 container.dataset.practiceReady="false";
 const generation=(generations.get(container)??0)+1;generations.set(container,generation);
 const current=()=>container.isConnected&&generations.get(container)===generation&&(!app.isRenderCurrent||app.isRenderCurrent(container));
 const repo=app.repository.practice;
 app.state.practice??={size:10,kind:"mixed",value:"",feedbackMode:"immediate",jobId:null,proposalCursor:null,jobCursor:null};const state=app.state.practice;
 const nodeParam=new URLSearchParams(location.hash.split("?")[1]??"").get("node");
 if(nodeParam&&state.deepLink!==nodeParam){state.kind="node";state.value=nodeParam;state.deepLink=nodeParam;}
 const [session,proposals,jobs]=await Promise.all([repo.currentSession(),repo.getProposalPage({cursor:state.proposalCursor}),repo.getJobPage({cursor:state.jobCursor})]);
 const activeSession=session??(state.lastSessionId?await repo.getSession(state.lastSessionId):null);
 const ref=activeSession?.questionRefs[activeSession.currentIndex];const question=ref?await repo.getQuestion(ref.questionId):null;
 const nodeId=ref?.nodeId??state.lastNodeId??nodeParam;
 const projection=nodeId?await repo.familiarity(nodeId):null;
 const selectedJob=state.jobId?await repo.getJob(state.jobId):null;
 if(!current())return;
 const kinds=[["mixed","Mixed adaptive"],["due","Due"],["untested","Untested"],["stale","Stale"],["domain","Domain"],["tag","Personal or canonical tag"],["neighborhood","Graph neighborhood"],["favorites","Favorites"],["node","One Dictionary entry"]];
 const values=state.kind==="domain"?app.snapshot.nodes.filter(n=>n.kind==="domain"&&n.status!=="rejected").map(n=>[n.id,n.canonicalLabel]):state.kind==="tag"?[...new Set(app.snapshot.nodes.flatMap(n=>n.tags??[]))].sort().slice(0,250).map(t=>[t,t]):app.snapshot.nodes.filter(n=>n.status!=="rejected").slice(0,250).map(n=>[n.id,n.canonicalLabel]);
 const setup=`<article class="panel"><div class="panel-header"><h2>Choose a session</h2></div><div class="panel-body stack"><div class="form-grid"><label class="field">Questions<select class="select" id="practice-size">${[5,10,20].map(n=>`<option ${state.size===n?"selected":""}>${n}</option>`).join("")}</select></label><label class="field">Selection<select class="select" id="practice-kind">${kinds.map(([value,label])=>`<option value="${value}" ${state.kind===value?"selected":""}>${label}</option>`).join("")}</select></label><label class="field">Feedback<select class="select" id="practice-feedback"><option value="immediate" ${state.feedbackMode==="immediate"?"selected":""}>Immediate</option><option value="end-of-session" ${state.feedbackMode==="end-of-session"?"selected":""}>End of session</option></select></label></div>${["domain","tag","neighborhood","node"].includes(state.kind)?`<label class="field">${state.kind==="tag"?"Exact tag":"Canonical selection"}<input class="input" id="practice-value" list="practice-values" value="${esc(state.value)}"/><datalist id="practice-values">${values.map(([id,label])=>`<option value="${esc(id)}">${esc(label)}</option>`).join("")}</datalist></label>`:""}<p>Exactly 5, 10 or 20 active reviewed questions are required. Insufficient inventory leaves your data unchanged. An unfinished session must be resumed or explicitly abandoned first.</p>${btn("start","Start Practice",session?"disabled":"")}</div></article>`;
 let sessionHtml="";
 if(activeSession) {
  const s=activeSession;
  sessionHtml=`<article class="panel" data-practice-session="${esc(s.id)}"><div class="panel-header"><h2 tabindex="-1" id="practice-position">${s.status==="completed"?"Session completed":s.status==="abandoned"?"Session abandoned":`Question ${s.currentIndex+1} of ${s.questionRefs.length}`}</h2><span class="badge">${esc(s.status)}</span></div><div class="panel-body stack">`;
  if(s.status==="active"&&question) sessionHtml+=`<p class="muted">${esc(question.mode.replaceAll("-"," "))}${question.status==="retired"?" · Source retired; this saved question remains unchanged.":""}</p><h3>${esc(question.prompt)}</h3><form id="practice-answer-form" class="stack">${answerControls(question,ref)}<label class="field">Confidence (optional)<select class="select" id="practice-confidence"><option value="">No confidence selected</option><option value="guessing">Guessing</option><option value="somewhat-sure">Somewhat sure</option><option value="certain">Certain</option></select></label><div class="page-actions"><button class="btn btn-primary" type="submit">Submit answer</button>${btn("unsure","I’m not sure",'type="button"')}${btn("skip","Skip",'type="button"')}</div></form><div class="page-actions">${btn("pause","Pause session")}${btn("abandon","Abandon session")}</div>`;
  else if(s.status==="paused") sessionHtml+=`<p>Paused at question ${s.currentIndex+1}. The exact question and option sequence is saved on this device.</p><div class="page-actions">${btn("resume","Resume session")}${btn("abandon","Abandon session")}</div>`;
  else sessionHtml+=`<p>${s.completedAnswerIds.length} answers preserved. ${s.status==="completed"?"Review evidence and next practice below.":"Completed answers remain part of your evidence."}</p>${btn("dismiss-session","Choose another session")}`;
  sessionHtml+=`<p class="muted">Navigation and reload keep this session. Pausing has no penalty.</p></div></article>`;
 }
 let feedback="";
 if(state.feedback&&activeSession?.feedbackMode==="immediate")feedback=`<div class="callout" role="status" data-practice-feedback><strong>${esc(state.feedback.outcome)}</strong><p>${esc(state.feedback.text)}</p></div>`;
 if(activeSession?.status==="completed"&&activeSession.feedbackMode==="end-of-session") {
  const answers=await repo.getSessionAnswers(activeSession.id);if(!current())return;
  const rows=[];for(const answer of answers.records){const q=await repo.getQuestion(answer.questionId);rows.push(`<li><strong>${esc(q.prompt)} · ${esc(answer.outcome)}</strong><p>${esc(q.explanation??"")} Answer key: ${esc(q.correctOptionIds.map(id=>q.options.find(o=>o.id===id).label).join("; "))}</p></li>`);}if(!current())return;
  feedback=`<section class="panel"><div class="panel-body"><h2>Session feedback</h2><ol>${rows.join("")}</ol></div></section>`;
 }
 container.innerHTML=`${pageHeader("Practice","Build evidence through selections. Keep self assessment, demonstrated history, and current readiness distinct.")}<div class="practice-layout stack">${feedback}${sessionHtml}${setup}${projection?`<article class="panel"><div class="panel-body">${familiarityMarkup(projection)}${btn("recompute","Recompute from original evidence")}</div></article>`:""}
 <article class="panel"><div class="panel-header"><h2>Question preparation</h2></div><div class="panel-body stack"><p>Choose an accepted Dictionary entry. Local proposals and imported responses require explicit approval before Practice. Copy a manual job into your chosen tool; no provider account or API is connected here.</p><label class="field">Dictionary node<input class="input" id="practice-job-node" list="practice-node-list" value="${esc(nodeParam??state.value??"")}"/><datalist id="practice-node-list">${app.snapshot.nodes.slice(0,250).map(n=>`<option value="${esc(n.id)}">${esc(n.canonicalLabel)}</option>`).join("")}</datalist></label><div class="page-actions">${btn("local","Prepare local questions")}${btn("create-job","Create question job")}</div><h3>Saved question jobs</h3><ul>${jobs.records.map(j=>`<li>${esc(j.status)} · ${esc(formatDate(j.createdAt))} ${btn("open-job","Open job",`data-job-id="${esc(j.id)}"`)}</li>`).join("")||"<li>No jobs yet.</li>"}</ul><div class="page-actions">${btn("first-jobs","First jobs")}${btn("next-jobs","Next jobs",jobs.nextCursor?"":"disabled")}</div>${selectedJob?`<section class="stack-sm"><h3>Question job · ${esc(selectedJob.status)}</h3><p>${selectedJob.items.length} exact items. Accepted definitions are included; raw source context and personal evidence are excluded.</p><div class="page-actions">${btn("copy-job","Copy job")}${btn("export-job","Export job")}${btn("clipboard-result","Import response from clipboard")}</div><label class="field">Import response file<input type="file" id="practice-result-file" accept=".json,application/json"/></label>${state.pendingResult?btn("validate-result","Validate response"):""}${state.importReport?`<p role="status">${state.importReport.proposalIds.length} valid · ${state.importReport.missing.length} missing · ${state.importReport.repairable.length} repairable · ${state.importReport.unknown.length} unknown</p>${btn("repair-job","Repair missing / repairable items")}`:""}</section>`:""}</div></article>
 <article class="panel"><div class="panel-header"><h2>Review question proposals</h2></div><div class="panel-body stack">${proposals.records.map(p=>`<section class="practice-proposal stack-sm" data-proposal-id="${esc(p.id)}"><h3>${esc(p.question.prompt)}</h3><p>${esc(p.question.mode)} · ${esc(p.status)} · Source <code>${esc(p.sourceDefinitionVersionId)}</code></p><ul>${p.question.options.map(o=>`<li>${esc(o.label)} ${p.question.correctOptionIds.includes(o.id)?"(answer key)":""}</li>`).join("")}</ul><p>${esc(p.question.explanation??"")}</p><div class="page-actions">${btn("accept","Accept and activate",`data-proposal-id="${esc(p.id)}"`)}${btn("reject","Reject",`data-proposal-id="${esc(p.id)}"`)}${btn("repair-proposal","Request repair",`data-proposal-id="${esc(p.id)}"`)}</div></section>`).join("")||"<p>No proposals awaiting approval.</p>"}<div class="page-actions">${btn("first-proposals","First proposals")}${btn("next-proposals","Next proposals",proposals.nextCursor?"":"disabled")}${btn("question-history","Inspect / retire questions")}</div></div></article></div>`;
 if(state.focusQuestion){container.querySelector("#practice-position")?.focus({preventScroll:true});state.focusQuestion=false;}
 const redraw=()=>renderPractice(container,app);
 const run=async task=>{if(!current())return;container.dataset.practiceReady="false";try{await task();if(current())await redraw();}catch(error){if(current()){container.dataset.practiceReady="true";app.notify("Practice operation blocked",error.message,"error");}}};
 container.querySelector("#practice-size").onchange=e=>{state.size=Number(e.target.value);};
 container.querySelector("#practice-feedback").onchange=e=>{state.feedbackMode=e.target.value;};
 container.querySelector("#practice-kind").onchange=e=>{state.kind=e.target.value;state.value="";void run(async()=>{});};
 container.querySelector("#practice-value")?.addEventListener("change",e=>{state.value=e.target.value;});
 container.querySelector("#practice-result-file")?.addEventListener("change",e=>void run(async()=>{state.pendingResult=await readFileAsText(e.target.files[0],{maximumBytes:5000000});}));
 const answer=async action=>{
  const selected=action!=="answer"?[]:question.interaction==="ordering"?[...container.querySelectorAll("[data-order-position]")].map(el=>el.value):[...container.querySelectorAll('[name="practice-option"]:checked')].map(el=>el.value);
  if(action==="answer"&&(!selected.length||selected.some(v=>!v)))throw new Error("Select an answer, or choose I’m not sure / Skip.");
  const result=await repo.commitAnswer({sessionId:activeSession.id,expectedIndex:activeSession.currentIndex,expectedRevision:activeSession.revision,id:`answer:${activeSession.id}:${activeSession.currentIndex}`,action,selectedOptionIds:selected,confidence:container.querySelector("#practice-confidence")?.value||null});
  state.focusQuestion=true;state.lastSessionId=result.session.id;state.lastNodeId=result.answer.nodeId;state.feedback={outcome:result.answer.outcome,text:question.explanation||`Answer key: ${question.correctOptionIds.map(id=>question.options.find(o=>o.id===id).label).join("; ")}`};
 };
 container.querySelector("#practice-answer-form")?.addEventListener("submit",e=>{e.preventDefault();void run(()=>answer("answer"));});
 container.onclick=e=>{
  const button=e.target.closest("[data-practice-action]");if(!button||button.disabled)return;
  const action=button.dataset.practiceAction;void run(async()=>{
   if(action==="start"){const s=await repo.createSession({size:state.size,selection:{kind:state.kind,...(["domain","tag","neighborhood","node"].includes(state.kind)?{value:state.value}:{})},feedbackMode:state.feedbackMode});state.lastSessionId=s.id;state.feedback=null;}
   else if(["unsure","skip"].includes(action))await answer(action);
   else if(["pause","resume","abandon"].includes(action)) {if(action==="abandon"&&!await confirmDialog({title:"Abandon this session?",description:"Completed answers remain in your evidence. Unanswered questions are not scored.",confirmLabel:"Abandon session",danger:true}))return;const changed=await repo.changeSession(activeSession.id,action,activeSession.revision);state.lastSessionId=changed.id;}
   else if(action==="dismiss-session"){state.lastSessionId=null;state.feedback=null;}
   else if(action==="recompute"){await repo.familiarity(nodeId,"learner:default",{persist:true});app.notify("Evidence recomputed","The projection was rebuilt from the original answers.","success");}
   else if(action==="local"){const result=await repo.stageLocal(container.querySelector("#practice-job-node").value);app.notify("Local proposals prepared",`${result.proposals.length} proposals; ${result.scanned} nearby entries inspected${result.capped?" (bounded inventory)":""}.`,"success");}
   else if(action==="create-job") {
    const form=await openFormDialog({title:"Create question job",description:"Select advanced evidence modes. The job includes the accepted definition only.",body:`<div class="stack">${["applied-scenario","similar-term-distinction","misconception-challenge","relationship-reasoning","categorization","pair-matching","process-ordering"].map((m,i)=>`<label class="checkbox-row"><input name="mode" value="${m}" type="checkbox" ${i===0?"checked":""}/><span>${m.replaceAll("-"," ")}</span></label>`).join("")}</div>`,submitLabel:"Create job"});
    if(form){const job=await repo.createQuestionJob({nodeIds:[container.querySelector("#practice-job-node").value],modes:form.getAll("mode")});state.jobId=job.id;state.pendingResult=null;state.importReport=null;}
   }
   else if(action==="open-job"){state.jobId=button.dataset.jobId;state.pendingResult=null;state.importReport=null;}
   else if(action==="copy-job")await copyText(JSON.stringify(originalCanonicalRecord(selectedJob),null,2));
   else if(action==="export-job")downloadJson("context-lexicon-question-job.json",originalCanonicalRecord(selectedJob));
   else if(action==="clipboard-result")state.pendingResult=await navigator.clipboard.readText();
   else if(action==="validate-result"){state.importReport=await repo.importQuestionResult(state.jobId,state.pendingResult);state.pendingResult=null;}
   else if(action==="repair-job") {const ids=[...state.importReport.missing,...state.importReport.repairable.map(i=>i.itemId)];const job=await repo.createRepairJob(state.jobId,ids);state.jobId=job.id;state.importReport=null;}
   else if(["accept","reject","repair-proposal"].includes(action)) {
    await repo.reviewProposal(button.dataset.proposalId,action==="repair-proposal"?"repair":action);
    if(action==="repair-proposal") {const proposal=proposals.records.find(p=>p.id===button.dataset.proposalId);const job=proposal.jobId?await repo.createRepairJob(proposal.jobId,[proposal.itemId]):await repo.createQuestionJob({nodeIds:[proposal.nodeId],modes:[proposal.question.mode]});state.jobId=job.id;state.importReport=null;}
   }
   else if(action==="first-proposals")state.proposalCursor=null;
   else if(action==="next-proposals")state.proposalCursor=proposals.nextCursor;
   else if(action==="first-jobs")state.jobCursor=null;
   else if(action==="next-jobs")state.jobCursor=jobs.nextCursor;
   else if(action==="question-history") {
    const history=await repo.getQuestionHistory(container.querySelector("#practice-job-node").value,{limit:50});
    const form=await openFormDialog({title:"Question history",description:"Up to 50 versions for this canonical sense. Retirement preserves historical answers and saved session sequences.",body:`<div class="stack">${history.records.map(q=>`<label class="checkbox-row"><input type="checkbox" name="retire" value="${esc(q.id)}" ${q.status==="retired"?"disabled":""}/><span>${esc(q.prompt)} · ${esc(q.status)}${q.reviewRequired?" · source superseded; review required":""}</span></label>`).join("")||"<p>No accepted versions.</p>"}</div>`,submitLabel:"Retire selected questions"});
    if(form)for(const id of form.getAll("retire"))await repo.setQuestionStatus(id,"retired");
    if(history.records.length){const revision=await openFormDialog({title:"Revise an accepted question",description:"Optional: create a manual job for a new immutable version. Cancel to keep the existing versions.",body:`<label class="field">Question version<select class="select" name="question">${history.records.map(q=>`<option value="${esc(q.id)}">Version ${q.version} · ${esc(q.prompt)}</option>`).join("")}</select></label>`,submitLabel:"Create revision job"});if(revision){const q=history.records.find(q=>q.id===revision.get("question"));const job=await repo.createQuestionJob({nodeIds:[q.nodeId],modes:[q.mode],reviseQuestionId:q.id});state.jobId=job.id;}}

   }
  });
 };
 container.dataset.practiceReady="true";
}
