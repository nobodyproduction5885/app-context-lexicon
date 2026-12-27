import { practiceMigrationWorkflow } from "./practice-migration.mjs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runBrowserHarness,evaluate,waitExpression } from "./dictionary-browser-harness.mjs";
import { seedPracticeFixture } from "./practice-fixture.mjs";
const q=JSON.stringify,must=(ok,message)=>{if(!ok)throw new Error(message);};
async function key(c,key) {const code={Tab:9,Enter:13," ":32,Home:36,ArrowDown:40,Escape:27}[key];for(const type of ["keyDown","keyUp"])await c.send("Input.dispatchKeyEvent",{type,key,code:key===" "?"Space":key,windowsVirtualKeyCode:code,...(type==="keyDown"&&["Enter"," "].includes(key)?{text:key==="Enter"?"\r":" "}:{})});}
async function tab(c,selector) {await waitExpression(c,`Boolean(document.querySelector(${q(selector)}))`,selector);for(let i=0;i<500;i++){if(await evaluate(c,`document.activeElement.matches(${q(selector)})`))return;await key(c,"Tab");}throw new Error("Keyboard target unreachable: "+selector);}
async function press(c,selector) {await waitExpression(c,'Boolean(document.querySelector("[data-practice-ready=true],form[role=dialog]"))',"Practice controls settled");await tab(c,selector);await key(c,"Enter");await waitExpression(c,'Boolean(document.querySelector("[data-practice-ready=true],form[role=dialog]"))',"Practice action settled");}
const action=a=>`[data-practice-action="${a}"]`;
const ready='Boolean(globalThis.contextLexicon?.repository?.practice) && document.documentElement.dataset.appReady === "true"';
async function reload(c){await evaluate(c,'globalThis.practiceReloadMarker=true;true');await c.send("Page.reload");await waitExpression(c,'!globalThis.practiceReloadMarker && '+ready,"fresh offline reload",45000);}
await runBrowserHarness("practice-workflow",async({client,origin,report,reportDirectory,relaunch})=>{
 let c=client;
 await c.send("Page.navigate",{url:origin+"/#/practice"});await waitExpression(c,ready,"Practice startup");await waitExpression(c,`Boolean(document.querySelector(${q(action("start"))}))`,"Practice controls");
 await waitExpression(c,'Boolean(navigator.serviceWorker.controller) && contextLexiconDiagnostics.serviceWorker.status === "ready"',"worker",45000);
 const fixture=await evaluate(c,`(${seedPracticeFixture.toString()})()`);
 await evaluate(c,`location.hash=${q("#/practice?node=")+"+"+q(fixture.nodeId)};true`);await waitExpression(c,'document.querySelector("#practice-kind")?.value === "node"',"entry selection");
 await tab(c,"#practice-size");await key(c,"Home");await key(c,"Tab");await press(c,action("start"));
 await waitExpression(c,'Boolean(document.querySelector("#practice-answer-form"))',"first question");
 const first=await evaluate(c,'contextLexicon.repository.practice.currentSession()');must(["applied-scenario","relationship-reasoning"].includes(first.questionRefs[0].mode),"Untested Apply prior did not receive applied evidence");
 await press(c,action("unsure"));await waitExpression(c,'document.querySelector("#practice-position")?.textContent === "Question 2 of 5"',"uncertain answer advance");
 const uncertain=await evaluate(c,`contextLexicon.repository.practice.familiarity(${q(fixture.nodeId)})`);must(uncertain.evidenceStatus==="lightly-tested"&&uncertain.currentReadiness<80,"Uncertainty did not update readiness");
 await press(c,action("abandon"));await waitExpression(c,'Boolean(document.querySelector("form[role=dialog]"))',"abandon confirmation");await press(c,'form[role=dialog] button[type=submit]');await waitExpression(c,'document.querySelector("#practice-position")?.textContent === "Session abandoned"',"abandoned");
 await press(c,action("dismiss-session"));await tab(c,"#practice-size");await key(c,"Home");await key(c,"ArrowDown");await key(c,"Tab");await press(c,action("start"));await waitExpression(c,'document.querySelector("#practice-position")?.textContent === "Question 1 of 10"',"ten questions");
 async function answerOne(){await tab(c,'input[name="practice-option"]');const optionPosition=await evaluate(c,'[...document.querySelectorAll(\'input[name="practice-option"]\')].findIndex(o=>o.value==="same")');for(let option=0;option<optionPosition;option++)await key(c,"ArrowDown");await key(c," ");const before=await evaluate(c,'contextLexicon.repository.practice.currentSession().then(s=>s.currentIndex)');await press(c,'#practice-answer-form button[type=submit]');await waitExpression(c,`document.querySelector("#practice-position")?.textContent === ${q(before===9?"Session completed":`Question ${before+2} of 10`)}`,"keyboard answer rendered");}
 await answerOne();await answerOne();await press(c,action("pause"));await waitExpression(c,`Boolean(document.querySelector(${q(action("resume"))}))`,"paused");
 const paused=await evaluate(c,'contextLexicon.repository.practice.currentSession()');
 report.offlineEventStart=c.events.length;await c.send("Network.emulateNetworkConditions",{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});await reload(c);
 c=await relaunch({offline:true,url:origin+"/#/practice"});await waitExpression(c,ready,"fresh offline browser-process relaunch",45000);
 const saved=await evaluate(c,'contextLexicon.repository.practice.currentSession()');must(JSON.stringify(saved)===JSON.stringify(paused),"Reload changed persisted session or displayed order");
 await press(c,action("resume"));for(let i=2;i<10;i++)await answerOne();
 await waitExpression(c,'document.querySelector("#practice-position")?.textContent === "Session completed"',"session completion");
 const evidence=await evaluate(c,`(async()=>{const p=contextLexicon.repository.practice;const expected=await p.familiarity(${q(fixture.nodeId)},"learner:default",{persist:true});const rebuilt=await p.familiarity(${q(fixture.nodeId)},"learner:default",{now:expected.computedAt});return {equal:JSON.stringify(expected)===JSON.stringify(rebuilt),projection:expected};})()`);must(evidence.equal,"Projection did not recompute exactly");
 const text=await evaluate(c,'document.querySelector("#workspace").textContent');for(const label of ["Tested mastery","Freshness","Historical best","Next practice","Current readiness"])must(text.includes(label),"Missing evidence explanation "+label);
 report.checks.practice={untestedAppliedFirst:true,unsureReadiness:uncertain.currentReadiness,keyboardAnswers:10,pausedIndex:paused.currentIndex,exactOfflineReloadResume:true,exactOfflineProcessRelaunch:true,projectionRecomputed:true};
 await c.send("Network.emulateNetworkConditions",{offline:false,latency:0,downloadThroughput:0,uploadThroughput:0});report.offlineEventEnd=c.events.length;
 report.checks.containment=[];
 for(const theme of ["light","dark"]) for(const [width,height] of [[1440,1000],[720,500],[390,844],[320,844]]) {
  await evaluate(c,`if(document.documentElement.dataset.theme!==${q(theme)})document.querySelector('[data-action="toggle-theme"]').click();true`);await c.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
  await new Promise(resolve=>setTimeout(resolve,300));
  const bounds=await evaluate(c,`(()=>{const failures=[];for(const panel of document.querySelectorAll('.practice-layout .panel')){const outer=panel.getBoundingClientRect();for(const child of panel.querySelectorAll('*')){if(!child.getClientRects().length)continue;const b=child.getBoundingClientRect();if(b.width>0&&(b.left<outer.left-1||b.right>outer.right+1))failures.push(child.tagName);}}return {width:innerWidth,document:document.documentElement.scrollWidth,failures};})()`);must(bounds.document<=width+1&&!bounds.failures.length,"Practice component containment failed "+JSON.stringify(bounds));
  report.checks.containment.push({theme,width,height,pass:true});if(width===1440||width===390){const shot=await c.send("Page.captureScreenshot",{format:"png"});await writeFile(join(reportDirectory,`practice-${theme}-${width}.png`),Buffer.from(shot.data,"base64"));}
 }
 report.checks.migration=await evaluate(c,`(${practiceMigrationWorkflow.toString()})()`);
 report.checks.concurrentWrites=await evaluate(c,`(async()=>{const p=contextLexicon.repository.practice;const s=await p.createSession({size:5});const q=await p.getQuestion(s.questionRefs[0].questionId);const input={sessionId:s.id,expectedIndex:0,expectedRevision:s.revision,action:"answer",selectedOptionIds:[...q.correctOptionIds],confidence:null};const results=await Promise.allSettled([p.commitAnswer({...input,id:"concurrent:a"}),p.commitAnswer({...input,id:"concurrent:b"})]);const final=await p.getSession(s.id);if(results.filter(r=>r.status==="fulfilled").length!==1||final.currentIndex!==1)throw new Error("Concurrent writes did not serialize");await p.changeSession(s.id,"abandon",final.revision);const backup=await contextLexicon.repository.personal.exportPersonalBackup();const plan=await contextLexicon.repository.personal.planPersonalBackupRestore(backup);await contextLexicon.repository.personal.commitPersonalBackupRestore(plan);return {oneAnswerCommitted:true,staleWriteRejected:true,personalBackupRoundtrip:true};})()`);
 report.checks.limitations=["Automated Chromium keyboard and effective layout; no Narrator/NVDA or installed manual acceptance","Offline browser-process relaunch uses the owned persisted profile; installed WebView acceptance is separate"];
});
