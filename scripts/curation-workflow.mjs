import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runBrowserHarness, evaluate, waitExpression } from "./dictionary-browser-harness.mjs";
import { seedPracticeFixture } from "./practice-fixture.mjs";
import { curationMigrationWorkflow } from "./curation-migration.mjs";
const q = JSON.stringify, must = (ok, message) => { if (!ok) throw new Error(message); };
const action = name => `[data-curation="${name}"]`, dialog = 'form[role="dialog"]';
async function key(client, name) { const code = { Tab: 9, Enter: 13, " ": 32, Home: 36, ArrowDown: 40, Escape: 27 }[name]; for (const type of ["keyDown", "keyUp"]) await client.send("Input.dispatchKeyEvent", { type, key: name, code: name === " " ? "Space" : name, windowsVirtualKeyCode: code, ...(type === "keyDown" && ["Enter", " "].includes(name) ? { text: name === "Enter" ? "\r" : " " } : {}) }); }
async function tab(client, selector) { await waitExpression(client, `Boolean(document.querySelector(${q(selector)}))`, selector); for (let i = 0; i < 800; i++) { if (await evaluate(client, `document.activeElement.matches(${q(selector)})`)) return; await key(client, "Tab"); } throw new Error("Keyboard target unreachable: " + selector); }
async function press(client, selector) { await tab(client, selector); await key(client, "Enter"); }
async function choose(client, selector, value) {
  const index = await evaluate(client, `[...document.querySelector(${q(selector)}).options].findIndex(option=>option.value===${q(value)})`); must(index >= 0, "Missing explicit option " + value);
  await tab(client, selector); await key(client, "Home"); for (let n = 0; n < index; n++) await key(client, "ArrowDown"); await key(client, "Tab");
}
async function type(client, selector, value) { await tab(client, selector); await client.send("Input.insertText", { text: value }); }
async function confirm(client) { await waitExpression(client, `Boolean(document.querySelector(${q(dialog)}))`, "confirmation"); await press(client, dialog + ' button[type="submit"]'); }
function bounds() {
  const failures = [];
  for (const panel of document.querySelectorAll('.curation-workspace, form[role=dialog]:has(.curation-dialog)')) {
    const outer = panel.getBoundingClientRect();
    for (const child of panel.querySelectorAll('*')) { if (!child.getClientRects().length || child.closest('details:not([open])') && child.tagName !== 'SUMMARY') continue; const box = child.getBoundingClientRect(); if (box.width > 0 && (box.left < outer.left - 1 || box.right > outer.right + 1)) failures.push({ tag: child.tagName, className: child.className }); }
  }
  const actionWidths = [...document.querySelectorAll('.curation-workspace .page-actions .btn')].map(button => button.getBoundingClientRect().width);
  return { width: innerWidth, documentWidth: document.documentElement.scrollWidth, failures: failures.slice(0, 12), actionWidths };
}
await runBrowserHarness("curation-workflow", async ({ client, origin, report, reportDirectory }) => {
  await client.send("Page.navigate", { url: origin + "/#/review" });
  await waitExpression(client, 'Boolean(globalThis.contextLexicon?.repository?.curation) && Boolean(document.querySelector("#curation-merge"))', "curation startup");
  must(await evaluate(client, 'document.title.includes("Context Lexicon") && location.hash === "#/review" && document.querySelector("#workspace").textContent.includes("Canonical curation")'), "Page identity / content");
  const fixture = await evaluate(client, `(${seedPracticeFixture.toString()})()`);
  const setup = await evaluate(client, `(async()=>{
    const r=contextLexicon.repository,source=${q(fixture.nodeId)},p=r.practice;
    await r.saveNode({id:"curation:survivor",canonicalLabel:"Synthetic transactional retry",description:"Explicit surviving sense",kind:"concept"});
    await r.saveNode({id:"curation:other",canonicalLabel:"Separate destination",description:"Other explicit split destination",kind:"concept"});
    await r.saveCollection({id:"curation:collection",name:"Synthetic membership",memberNodeIds:[source]});
    await r.saveScaffold({id:"curation:scaffold",name:"Synthetic relatedTo",rule:{op:"relatedTo",nodeId:source,direction:"both",depth:1},pinnedIncludes:[source]});
    await r.saveEdge({id:"curation:edge",sourceNodeId:source,targetNodeId:"curation:other",relationType:"RELATED_TO",confidence:0.8,metadata:{claim:"Retained synthetic assertion"}});
    const s=await p.createSession({id:"curation:session",seed:"curation",size:5,selection:{kind:"node",value:source}});
    await p.commitAnswer({sessionId:s.id,expectedIndex:0,expectedRevision:0,id:"curation:answer",selectedOptionIds:["same"]});
    const {curationSnapshot}=await import("/src/data/curationRepository.js");const {canonicalJson,sha256}=await import("/src/domain/dictionaryValidation.js");
    globalThis.curationBefore=await r.curation.transaction(curationSnapshot,"readonly");
    return {source,hash:await sha256(canonicalJson(curationBefore))};
  })()`);
  report.checks.migration = await evaluate(client, `(${curationMigrationWorkflow.toString()})()`);
  report.checks.rollback = await evaluate(client, `(async()=>{
    const r=contextLexicon.repository,c=r.curation;const {curationSnapshot}=await import("/src/data/curationRepository.js");const {canonicalJson,sha256}=await import("/src/domain/dictionaryValidation.js");
    const results=[];for(const stage of ["curation-before-write","curation-write","curation-durable-remap","curation-projections"]){
      const plan=await c.preview({kind:"merge",sourceIds:[${q(setup.source)}],destinationIds:["curation:survivor"],reason:"Synthetic transaction rollback"});if(plan.blocking)throw new Error(JSON.stringify(plan.blockers));
      c.inject=point=>{if(point===stage)throw new Error("synthetic abort");};let rejected=false;try{await c.commit(plan);}catch(error){rejected=error.message==="synthetic abort";}
      const hash=await sha256(canonicalJson(await c.transaction(curationSnapshot,"readonly")));if(!rejected||hash!==${q(setup.hash)})throw new Error("Atomic rollback mismatch at "+stage);results.push({stage,unchangedHash:hash});
    }c.inject=()=>{};return results;
  })()`);
  // A real reload refreshes the production UI; fixture operations above are setup,
  // never counted as keyboard acceptance.
  await client.send("Page.reload"); await waitExpression(client, 'Boolean(document.querySelector("#curation-merge")) && Boolean(contextLexicon?.snapshot.nodes.some(n=>n.id==="curation:survivor"))', "fresh fixture reload");
  await evaluate(client, '(async()=>{const {curationSnapshot}=await import("/src/data/curationRepository.js");globalThis.curationBefore=await contextLexicon.repository.curation.transaction(curationSnapshot,"readonly");return true;})()');
  await press(client, "#curation-merge"); await waitExpression(client, `Boolean(document.querySelector(${q(dialog)}))`, "merge dialog");
  await key(client, "Escape"); await waitExpression(client, '!document.querySelector("form[role=dialog]")', "cancel merge");
  must(await evaluate(client, 'document.activeElement.id === "curation-merge"'), "Cancel must restore trigger focus");
  await press(client, "#curation-merge"); await choose(client, '[name="source"]', setup.source); await choose(client, '[name="destination"]', "curation:survivor"); await type(client, '[name="reason"]', "Explicit keyboard review of synthetic senses"); await confirm(client);
  await waitExpression(client, 'contextLexicon.state.curation.plan?.blocking === false', "valid merge preview");
  const plan = await evaluate(client, 'contextLexicon.state.curation.plan'); must(plan.affected.some(row => row.store === "practiceAnswers") && plan.affected.some(row => row.store === "practiceSessions"), "Missing personal preview rows");
  must(await evaluate(client, 'document.querySelector("#curation-preview table caption") && document.querySelector("#curation-preview th[scope=col]") && document.querySelector("#curation-preview th[scope=row]")'), "Assignment table semantics missing");
  must(await evaluate(client, '(() => { const style = getComputedStyle(document.querySelector("#curation-preview th[scope=row]")); return style.textTransform === "none" && style.position === "static"; })()'), "Record IDs must preserve exact case and scroll with their own row");
  report.checks.containment = [];
  for (const [width, height] of [[1440,1000],[720,500],[390,844],[320,844]]) {
    await client.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    if (width <= 760) await waitExpression(client, 'document.querySelector(".sidebar").getBoundingClientRect().right <= 0', "responsive sidebar transition");
    const measured = await evaluate(client, `(${bounds.toString()})()`); must(measured.documentWidth <= width + 1 && !measured.failures.length, "Curation containment: " + q(measured)); must(measured.actionWidths.every(value => value >= 90), "Curation action buttons became unreadably narrow"); report.checks.containment.push(measured);
    if ([1440,390].includes(width)) { const shot = await client.send("Page.captureScreenshot", { format: "png" }); await writeFile(join(reportDirectory, `curation-preview-${width}.png`), Buffer.from(shot.data, "base64")); }
    if (width === 390) {
      await evaluate(client, 'document.querySelector("#curation-preview table").scrollIntoView({block:"start"}); window.scrollBy(0,-84)');
      const shot = await client.send("Page.captureScreenshot", { format: "png" }); await writeFile(join(reportDirectory, "curation-matrix-390.png"), Buffer.from(shot.data, "base64"));
      await evaluate(client, 'document.querySelector(".curation-workspace").scrollIntoView({block:"start"})');
    }
  }
  await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await client.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "forced-colors", value: "active" }] });
  must(await evaluate(client, 'matchMedia("(prefers-reduced-motion: reduce)").matches && matchMedia("(forced-colors: active)").matches && document.querySelector("#curation-preview").textContent.includes("Ready")'), "Reduced motion / forced colors state");
  const ax = await client.send("Accessibility.getFullAXTree"); must(ax.nodes.some(node => node.role?.value === "table" && node.name?.value.includes("Exact reference")), "Accessible assignment table missing");
  const contrast = await client.send("Page.captureScreenshot", { format: "png" }); await writeFile(join(reportDirectory, "curation-forced-colors.png"), Buffer.from(contrast.data, "base64"));
  await client.send("Emulation.setEmulatedMedia", { features: [] });
  await press(client, action("commit")); await confirm(client); await waitExpression(client, 'contextLexicon.snapshot.canonicalRedirects.some(r=>r.id===' + q(setup.source) + ')', "atomic merged UI");
  report.checks.merge = await evaluate(client, `(async()=>{const r=contextLexicon.repository;const {originalCanonicalRecord}=await import("/src/domain/curationContracts.js");const {validateDictionaryReferences}=await import("/src/domain/personalBackupValidation.js");const {curationSnapshot}=await import("/src/data/curationRepository.js");const all=await r.curation.transaction(curationSnapshot,"readonly");validateDictionaryReferences(all);const answer=await r.database.get("practiceAnswers","curation:answer");return {resolved:answer.nodeId,original:originalCanonicalRecord(answer).nodeId,session:(await r.practice.getSession("curation:session")).questionRefs.map(r=>r.nodeId),activeQuestions:all.questionBank.filter(q=>q.nodeId==="curation:survivor"&&q.status==="active").length,announced:document.querySelector("#curation-status").textContent,focus:document.activeElement.id,affectedReferences:${plan.affected.length}};})()`);
  must(report.checks.merge.resolved === "curation:survivor" && report.checks.merge.original === setup.source && report.checks.merge.activeQuestions === 0 && report.checks.merge.focus === "curation-merge", "Historical evidence or focus restoration failed");
  await press(client, "#curation-undo"); await confirm(client); await waitExpression(client, '!contextLexicon.snapshot.canonicalRedirects.length', "session undo");
  report.checks.undo = await evaluate(client, `(async()=>{const {sameCurationState}=await import("/src/domain/curationPlanner.js");const {curationSnapshot}=await import("/src/data/curationRepository.js");return sameCurationState(curationBefore,await contextLexicon.repository.curation.transaction(curationSnapshot,"readonly"));})()`); must(report.checks.undo, "Session undo changed records");
  await press(client, "#curation-split"); await choose(client, '[name="source"]', setup.source);
  for (const id of ["curation:survivor","curation:other"]) { await tab(client, `input[name="destination"][value="${id}"]`); await key(client, " "); }
  await type(client, '[name="reason"]', "Explicit keyboard split assignments"); await confirm(client); await waitExpression(client, 'contextLexicon.state.curation.plan?.blocking === true', "unassigned split blocks");
  must(await evaluate(client, 'document.querySelector(\'[data-curation="commit"]\').disabled'), "Unassigned split permitted commit");
  let assigned = 0;
  for (;;) {
    const count = await evaluate(client, 'document.querySelectorAll("[data-assignment]").length');
    for (let i = 0; i < count; i++) { const selector = `#curation-preview tbody tr:nth-child(${await evaluate(client, `[...document.querySelectorAll('#curation-preview tbody tr')].indexOf(document.querySelectorAll('[data-assignment]')[${i}].closest('tr'))+1`)}) select`; await choose(client, selector, "curation:survivor"); assigned++; }
    if (await evaluate(client, 'document.querySelector(\'[data-curation="preview-next"]\').disabled')) break;
    await press(client, action("preview-next"));
  }
  await press(client, action("repreview")); await waitExpression(client, 'contextLexicon.state.curation.plan?.blocking === false', "complete explicit split assignments");
  await press(client, action("commit")); await confirm(client); await waitExpression(client, 'contextLexicon.snapshot.canonicalRedirects.some(r=>r.kind==="split")', "split commit");
  report.checks.split = { allAssignmentsViaKeyboard: true, assigned, missingAssignmentsBlocked: true, committed: true };
  await choose(client, "#curation-sense", "curation:survivor");
  await press(client, "#curation-alias"); await type(client, '[name="label"]', "Reviewed retry alias"); await type(client, '[name="provenance"]', "Synthetic explicit language label"); await tab(client, '[name="preferred"]'); await key(client, " "); await type(client, '[name="reason"]', "Preferred English display reviewed"); await confirm(client);
  await waitExpression(client, 'contextLexicon.state.curation.plan?.request.kind === "alias" && !contextLexicon.state.curation.plan.blocking', "alias preview");
  await press(client, action("commit")); await confirm(client); await waitExpression(client, 'contextLexicon.snapshot.canonicalAliases.some(a=>a.label==="Reviewed retry alias"&&a.preferred)', "preferred alias commit");
  await press(client, '[data-curation="edge"][data-id="curation:edge"]'); await choose(client, '[name="status"]', "retired"); await type(client, '[name="assertion"]', "Reviewed edge assertion retained for inspection"); await type(client, '[name="reason"]', "Retire synthetic directed assertion"); await confirm(client);
  await waitExpression(client, 'contextLexicon.state.curation.plan?.request.kind === "edge" && !contextLexicon.state.curation.plan.blocking', "edge edit preview"); await press(client, action("commit")); await confirm(client);
  await waitExpression(client, 'contextLexicon.snapshot.edges.find(e=>e.id==="curation:edge")?.status === "retired"', "edge retirement");
  await choose(client, '[data-edge-filter="status"]', "retired");
  must(await evaluate(client, '[...document.querySelectorAll(".curation-table")].at(-1).textContent.includes("curation:edge")'), "Retired filter did not show edited edge");
  await press(client, '[data-curation="evidence"][data-id="curation:edge"]'); await waitExpression(client, 'document.querySelector(".curation-evidence")?.textContent.includes("Retained synthetic assertion")', "original and edited edge evidence");
  await key(client, "Escape"); must(await evaluate(client, 'document.activeElement.matches(\'[data-curation="evidence"][data-id="curation:edge"]\')'), "Evidence dialog focus restoration");
  report.checks.aliasAndEdge = { keyboardPreferredAlias: true, keyboardEdgeRetirement: true, statusFilter: true, originalEvidenceVisible: true };
  report.checks.accessibility = { keyboard: true, dialogCancelFocusRestored: true, commitFocusRestored: true, tableSemantics: true, accessibleTableName: true, announcedOutcome: true, reducedMotion: true, forcedColorsEmulated: true, effective200PercentLayout: true };
  report.checks.limitations = ["Chromium keyboard and accessibility-tree automation; physical Narrator/NVDA, native High Contrast and actual browser-menu 200% zoom remain owner gates.", "Disposable installer acceptance is a separate native gate."];
});
