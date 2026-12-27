import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runBrowserHarness, evaluate, waitExpression } from "./dictionary-browser-harness.mjs";
const must = (ok, message) => { if (!ok) throw new Error(message); };
const q = JSON.stringify, ready = "Boolean(globalThis.contextLexicon?.snapshot) && document.documentElement.dataset.appReady === 'true'";
const action = name => `[data-inbox-action="${name}"], [data-action="${name}"]`;
const card = id => `[data-capture-card="${id}"]`, proposalCard = id => `[data-proposal-card="${id}"]`;
async function key(client, name, modifiers = 0) {
  const codes = { Tab:9, Enter:13, Escape:27, ' ':32, ArrowDown:40, Home:36, a:65 };
  for (const type of ['keyDown', 'keyUp']) await client.send('Input.dispatchKeyEvent', { type, key:name, code:name === ' ' ? 'Space' : name, windowsVirtualKeyCode:codes[name], modifiers, ...(type==='keyDown' && (name==='Enter'||name===' ') ? {text:name==='Enter'?'\r':' ',unmodifiedText:name==='Enter'?'\r':' '} : {}) });
}
async function tabTo(client, selector) {
  await waitExpression(client, `Boolean(document.querySelector(${q(selector)}))`, 'keyboard target ' + selector);
  for (let i = 0; i < 800; i++) {
    if (await evaluate(client, `document.activeElement.matches(${q(selector)})`)) return;
    await key(client, 'Tab');
  }
  throw new Error('Target is unreachable using Tab: ' + selector);
}
async function click(client, selector, keyboard = false) {
  await waitExpression(client, `Boolean(document.querySelector(${q(selector)})) && !document.querySelector(${q(selector)}).disabled`, 'enabled action ' + selector);
  if (keyboard) { await tabTo(client, selector); await key(client, 'Enter'); }
  else {
    let point; const hitDeadline=Date.now()+7000;
    do { point=await evaluate(client, `new Promise(resolve=>{const el=document.querySelector(${q(selector)});el.scrollIntoView({block:'center',inline:'center'});requestAnimationFrame(()=>{const rect=el.getBoundingClientRect();resolve({x:rect.left+rect.width/2,y:rect.top+rect.height/2,visible:Boolean(el.getClientRects().length)&&getComputedStyle(el).visibility!=='hidden',hit:el.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)),cover:document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)?.outerHTML.slice(0,320)});});})`);
      if(point.visible&&point.hit)break;await new Promise(resolve=>setTimeout(resolve,100));
    } while(Date.now()<hitDeadline);
    must(point.visible&&point.hit,'Action is not visible or its center is covered: '+selector+' '+JSON.stringify(point));
    for(const type of ['mousePressed','mouseReleased'])await client.send('Input.dispatchMouseEvent',{type,x:point.x,y:point.y,button:'left',clickCount:1});
    await evaluate(client,'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  }
}
async function input(client, selector, value, keyboard = false) {
  if (keyboard) { await tabTo(client, selector); await key(client, 'a', 2); await client.send('Input.insertText', {text:String(value)}); }
  else await evaluate(client, `(() => { const el=document.querySelector(${q(selector)}); el.value=${q(String(value))}; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`);
}
async function select(client, selector, value, keyboard = false) {
  if (!keyboard) return input(client, selector, value);
  await tabTo(client, selector);
  const index = await evaluate(client, `[...document.querySelector(${q(selector)}).options].findIndex(option=>option.value===${q(String(value))})`);
  must(index >= 0, 'Missing select option ' + value);
  await key(client, 'Home'); for (let i=0;i<index;i++) await key(client, 'ArrowDown'); await key(client,'Tab');
}
async function check(client, selector, checked = true, keyboard = false) {
  if (await evaluate(client, `document.querySelector(${q(selector)})?.checked === ${checked}`)) return;
  if (keyboard) { await tabTo(client, selector); await key(client,' '); } else await click(client, selector);
}
async function navigate(client, route) {
  await evaluate(client, `location.hash=${q('#/' + route)}; true`);
  const base=route.split('?')[0];
  await waitExpression(client, `contextLexicon.route===${q(base)} && Boolean(document.querySelector('#workspace h1')) && !document.querySelector('#workspace .loading-line')`, 'route ' + route);
  const marker={inbox:'#inbox-raw',dictionary:'#dictionary-search',packs:'[data-personal-action=export-backup]'}[base];
  if(marker) await waitExpression(client,`Boolean(document.querySelector(${q(marker)}))`,base+' controls');
}
async function reload(client,label) {
  await evaluate(client,'globalThis.dictionaryRunReloadMarker=true; true');await client.send('Page.reload');
  await waitExpression(client,'!globalThis.dictionaryRunReloadMarker && '+ready,label,45000);
}
async function attach(client,selector,path) {
  const {root}=await client.send('DOM.getDocument');const {nodeId}=await client.send('DOM.querySelector',{nodeId:root.nodeId,selector});
  must(nodeId,'Missing file input '+selector);await client.send('DOM.setFileInputFiles',{nodeId,files:[path]});
}
async function clipboard(client,text) { await evaluate(client,`navigator.clipboard.writeText(${q(text)}).then(()=>true)`); }
function responseFor(job,partial=false) {
  const result={schemaVersion:'context-lexicon.definition-result/1.0',jobId:job.jobId,provider:{kind:'manual',name:'Synthetic browser fixture',model:'none'},generatedAt:new Date().toISOString(),missingItemIds:[],items:job.items.map((item,index)=>({itemId:item.itemId,nodeId:item.nodeId,glossaryEntryId:item.glossaryEntryId,canonicalLabel:item.canonicalLabel,language:item.language,proposal:{shortDefinition:`A synthetic concise definition ${index}.`,standardDefinition:'A synthetic standard definition for this exact canonical identity.',technicalDefinition:'A technical section that can be excluded.',whyItMatters:'A reason to retain the concept.',examples:['A synthetic example.'],nonExamples:['A synthetic non-example.'],commonMisconceptions:[],commonConfusions:[],prerequisiteSuggestions:index===0?[{label:'A proposed prerequisite',existingNodeId:null,confidence:0.5}]:[],relatedSuggestions:index===0?[{label:'A proposed related concept',existingNodeId:null,confidence:0.5}]:[],personalTagSuggestions:['keep-personal','omit-personal'],canonicalTagSuggestions:index===0?['review-canonical']:[],confidence:0.8,ambiguityNotes:[]}}))};
  if(partial) {
    result.missingItemIds=[result.items.at(-1).itemId];result.items.pop();
    result.items.at(-1).proposal.examples=Array.from({length:6},()=> 'Beyond exported job limit.');
    result.items.at(-2).nodeId='hostile:substituted-node';
    result.items.push({...structuredClone(result.items[0]),itemId:'unknown:result-item'});
  }
  return result;
}
async function counts(client) { return evaluate(client,`(async()=>Object.fromEntries(await Promise.all(['nodes','edges','captureItems','glossaryEntries','definitionProposals','definitionVersions','reviewItems'].map(async s=>[s,await contextLexicon.repository.database.count(s)]))))()`); }
async function capture(client,terms,{keyboard=false,context='',consent=false,level='2',overrides={}}={}) {
  await input(client,'#inbox-raw',terms.join('\n'),keyboard);await select(client,'#inbox-batch-level',level,keyboard);
  await input(client,'#inbox-source-context',context,keyboard);await check(client,'#inbox-source-consent',consent,keyboard);
  await click(client,action('prepare-preview'),keyboard);
  try {await waitExpression(client,`document.querySelectorAll('[data-preview-select]').length===${terms.length}`,'candidate review');}
  catch(error) {throw new Error(error.message+' '+JSON.stringify(await evaluate(client,"({raw:document.querySelector('#inbox-raw').value,stateRaw:contextLexicon.state.inboxRaw,preview:contextLexicon.state.inboxCapturePreview?.length,focus:document.activeElement.outerHTML.slice(0,500),toasts:[...document.querySelectorAll('.toast')].map(el=>el.innerText)})")));}
  for(const [index,value] of Object.entries(overrides)) await select(client,`[data-preview-level="${index}"]`,value,keyboard);
  const before=await evaluate(client,'contextLexicon.repository.database.count("captureItems")');await click(client,action('commit-capture'),keyboard);
  await waitExpression(client,`contextLexicon.repository.database.count('captureItems').then(count=>count===${before+terms.length} && !document.querySelector('[data-preview-select]'))`,'capture persisted');
  const rows=await evaluate(client,`contextLexicon.repository.dictionary.getCapturePage({limit:100}).then(page=>page.records.filter(item=>${q(terms)}.includes(item.rawCandidate)))`);
  return terms.map(term=>rows.filter(item=>item.rawCandidate===term).sort((a,b)=>b.createdAt.localeCompare(a.createdAt))[0]);
}
async function identity(client,item,decision,keyboard=false) {
  await click(client,`${card(item.id)} [data-inbox-action=analyze-identity]`,keyboard);
  await waitExpression(client,`Boolean(document.querySelector(${q(`[data-identity-choice="${item.id}"]`)}))`,'identity alternatives');
  await select(client,`[data-identity-choice="${item.id}"]`,decision,keyboard);await click(client,`${card(item.id)} [data-inbox-action=commit-identity]`,keyboard);
  await waitExpression(client,`!document.querySelector(${q(`[data-identity-choice="${item.id}"]`)})`,'identity commit');
  return evaluate(client,`contextLexicon.repository.database.get('captureItems',${q(item.id)})`);
}
async function createJob(client,items,{keyboard=false,include=false}={}) {
  for(const item of items) await check(client,`[data-job-select="${item.id}"]`,true,keyboard);
  await select(client,'#inbox-job-context',include?'include':'exclude',keyboard);
  const previous=await evaluate(client,'contextLexicon.state.inboxLastJob?.jobId ?? null');await click(client,action('create-job'),keyboard);
  await waitExpression(client,`Boolean(contextLexicon.state.inboxLastJob) && contextLexicon.state.inboxLastJob.jobId!==${q(previous)} && Boolean(document.querySelector('[data-inbox-action=copy-job]'))`,'job ready');
  return evaluate(client,'contextLexicon.state.inboxLastJob');
}
async function importResult(client,result,{keyboard=false,path=null}={}) {
  if(path) {await writeFile(path,JSON.stringify(result));await attach(client,'#inbox-result-file',path);}
  else {await clipboard(client,JSON.stringify(result));await click(client,action('read-result-clipboard'),keyboard);}
  await waitExpression(client,`Boolean(contextLexicon.state.inboxLastResult) && contextLexicon.state.inboxLastResult.jobId===${q(result.jobId)} && contextLexicon.state.inboxLastResult.proposalIds.length>0 && Boolean(document.querySelector('[data-proposal-card]'))`,'proposal review');
  return {staged:await evaluate(client,'contextLexicon.state.inboxLastResult'),proposals:await evaluate(client,`contextLexicon.repository.dictionary.getDefinitionProposalPage({reviewStatus:'pending-review',limit:100}).then(page=>page.records.filter(item=>item.jobId===${q(result.jobId)}))`)};
}
async function decide(client,proposal,choice,keyboard=false) {
  await click(client,`${proposalCard(proposal.id)} [data-proposal-action="${choice}"]`,keyboard);
  const status={'accept-preferred':'accepted',accept:'accepted',reject:'rejected',defer:'deferred',repair:'repair-requested'}[choice];
  await waitExpression(client,`contextLexicon.repository.database.get('definitionProposals',${q(proposal.id)}).then(item=>item.reviewStatus===${q(status)})`,'proposal decision');
  await waitExpression(client,`!document.querySelector(${q(proposalCard(proposal.id))})`,'review list updated');
}
async function downloaded(directory,previous,fragment) {
  for(let i=0;i<150;i++) {
    const names=(await readdir(directory)).filter(name=>!previous.has(name)&&!name.endsWith('.crdownload')&&name.includes(fragment));
    if(names.length)return join(directory,names[0]);await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw new Error('Product export did not download '+fragment);
}
function containment() {
  const failures=[];
  for(const panel of document.querySelectorAll('#workspace .panel, #workspace .callout, [role=dialog]')) {
    if(!panel.getClientRects().length)continue;const outer=panel.getBoundingClientRect();
    for(const child of panel.querySelectorAll('*')) {
      if(!child.getClientRects().length||getComputedStyle(child).visibility==='hidden')continue;
      const scrolling=child.closest('.table-wrap,pre');if(scrolling&&panel.contains(scrolling)&&child!==scrolling&&/auto|scroll/.test(getComputedStyle(scrolling).overflowX))continue;
      const rect=child.getBoundingClientRect();if(rect.width&&(rect.left<outer.left-2||rect.right>outer.right+2))failures.push({panel:panel.className,tag:child.tagName,className:child.className,left:Math.round(rect.left),right:Math.round(rect.right),panelRight:Math.round(outer.right)});
    }
    if(panel.scrollWidth>panel.clientWidth+2)failures.push({panel:panel.className,scrollWidth:panel.scrollWidth,clientWidth:panel.clientWidth});
  }
  return {width:innerWidth,clientWidth:document.documentElement.clientWidth,documentWidth:document.documentElement.scrollWidth,failures:failures.slice(0,20)};
}
async function shot(client,directory,name) {const result=await client.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await writeFile(join(directory,name+'.png'),Buffer.from(result.data,'base64'));}
await runBrowserHarness('inbox-dictionary-workflow',async({client,origin,report,reportDirectory})=>{
  report.browserEvidence='Automated Chromium-family production browser, disposable profile, CDP input; Browser plugin not available. Existing repository e2e harness retained.';
  report.manualLimitations=['No owner-profile or installed-WebView run','No native file picker acceptance','No Narrator or NVDA run','Effective 200% CSS layout, not actual Edge UI zoom','Emulated forced colors and reduced motion, not Windows desktop settings'];
  const directory=join(reportDirectory,'dictionaryRun-downloads');await mkdir(directory,{recursive:true});
  await client.send('Emulation.setFocusEmulationEnabled',{enabled:true});
  await client.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:directory,eventsEnabled:true});
  await client.send('Browser.grantPermissions',{origin,permissions:['clipboardReadWrite','clipboardSanitizedWrite']});
  await client.send('Page.navigate',{url:origin+'/#/inbox'});await waitExpression(client,ready,'production Inbox');await navigate(client,'inbox');
  must(await evaluate(client,"document.title.includes('Context Lexicon') && document.querySelector('#workspace h1')?.textContent==='Inbox'"),'Page identity or initial Inbox failed.');
  await waitExpression(client,'contextLexiconDiagnostics?.serviceWorker?.status==="ready" && Boolean(navigator.serviceWorker.controller)','cached offline shell',45000);
  const baseline=await counts(client),seed=await evaluate(client,'({id:contextLexicon.snapshot.nodes[0].id,label:contextLexicon.snapshot.nodes[0].canonicalLabel})');
  await clipboard(client,'Synthetic clipboard header term');await click(client,action('clipboard-capture'));
  await waitExpression(client,'document.querySelector("#inbox-raw").value==="Synthetic clipboard header term"','Read clipboard header dispatch');
  await client.send('Page.setInterceptFileChooserDialog',{enabled:true});const chooserStart=client.events.length;
  await click(client,action('choose-capture-file'));
  for(let i=0;i<50&&!client.events.slice(chooserStart).some(event=>event.method==='Page.fileChooserOpened');i++)await new Promise(resolve=>setTimeout(resolve,50));
  must(client.events.slice(chooserStart).some(event=>event.method==='Page.fileChooserOpened'),'Choose file header did not open the file input.');
  const capturePath=join(directory,'synthetic-capture.txt');await writeFile(capturePath,'Synthetic file term');await attach(client,'#inbox-capture-file',capturePath);
  await waitExpression(client,'document.querySelectorAll("[data-preview-select]").length===1','file capture preview');await click(client,action('discard-preview'));await waitExpression(client,'!document.querySelector("[data-preview-select]")','discarded capture preview');
  await client.send('Page.setInterceptFileChooserDialog',{enabled:false});report.checks.headerActions={readClipboard:true,chooseFile:true,realFileInput:true};
  await evaluate(client,"globalThis.dictionaryRunOriginalRead=navigator.clipboard.readText.bind(navigator.clipboard);navigator.clipboard.readText=async()=>{throw new DOMException('Synthetic clipboard denial','NotAllowedError')};true");await click(client,action('clipboard-capture'));
  try { await waitExpression(client,'document.body.innerText.includes("Clipboard unavailable")','clipboard denied guidance',5000); } catch(error) { throw new Error(error.message+' '+JSON.stringify(await evaluate(client,"({body:document.body.innerText.slice(-2000), focus:document.activeElement.tagName,raw:document.querySelector('#inbox-raw').value,route:contextLexicon.route})"))); }
  must(await evaluate(client,'Boolean(document.querySelector("#inbox-raw")) && Boolean(document.querySelector("#inbox-capture-file")) && !document.querySelector("#inbox-raw").disabled'),'Clipboard denial removed paste/file fallback.');
  await evaluate(client,'navigator.clipboard.readText=dictionaryRunOriginalRead;true');report.checks.clipboardFailure={injectedNotAllowedError:true,pasteAvailable:true,fileAvailable:true};
  const terms=[seed.label,...Array.from({length:19},(_,i)=>`Workflow synthetic term ${String(i+1).padStart(2,'0')}`)];
  must(await evaluate(client,'!document.querySelector("#inbox-source-consent").checked'),'Capture consent must default to excluded.');
  const captured=await capture(client,terms,{context:'Synthetic private context excluded by default.',overrides:{1:'0',2:'5'}});
  must(captured.length===20&&captured.every(Boolean)&&captured.every(item=>item.sourceContextExportAllowed===false),'Capture consent was not retained.');
  must(captured[1].initialSelfLevel===0&&captured[2].initialSelfLevel===5&&captured[3].initialSelfLevel===2,'Batch familiarity/per-item overrides failed.');
  const resolved=[];for(let i=0;i<captured.length;i++)resolved.push(await identity(client,captured[i],i===0?'reuse:'+seed.id:i===18?'defer':i===19?'skip':'create'));
  must(resolved[0].nodeId===seed.id&&resolved[18].identityStatus==='deferred'&&resolved[19].identityStatus==='rejected','Explicit identity outcomes did not persist.');
  must((await counts(client)).nodes===baseline.nodes+17,'Create/reuse/defer/skip node inventory is incorrect.');
  await select(client,'#inbox-ready-level','3');await click(client,action('apply-ready-level'));await waitExpression(client,'document.activeElement.id==="inbox-ready-level"','bulk familiarity rendered');
  await waitExpression(client,`contextLexicon.repository.learning.getLearningState('learner:default',${q(resolved[1].nodeId)}).then(state=>state.selfLevel===3&&state.evidenceStatus==='untested')`,'bulk post-identity familiarity');
  await select(client,`[data-capture-level="${resolved[0].id}"]`,'5');await click(client,`${card(resolved[0].id)} [data-inbox-action=apply-capture-level]`);
  await waitExpression(client,`contextLexicon.repository.learning.getLearningState('learner:default',${q(resolved[0].nodeId)}).then(state=>state.selfLevel===5&&state.evidenceStatus==='untested')`,'per-item post-identity familiarity');await waitExpression(client,`document.activeElement.dataset.captureLevel===${q(resolved[0].id)}`,'per-item familiarity rendered');
  const job=await createJob(client,resolved.slice(0,18));must(job.items.length===18&&job.items.every(item=>item.sourceContextIncluded===false&&item.sourceContext===null),'Excluded source context not explicit in every job item.');
  await click(client,action('copy-job'));const copied=await evaluate(client,'navigator.clipboard.readText().then(JSON.parse)');must(copied.jobId===job.jobId&&copied.items.length===18,'Copy prompt package failed.');
  const jobDownloads=new Set(await readdir(directory));await click(client,action('export-job'));const jobFile=await downloaded(directory,jobDownloads,'definition-job');must(JSON.parse(await readFile(jobFile,'utf8')).jobId===job.jobId,'Exported prompt file is a different job.');
  report.checks.captureJourney={termsPasted:20,candidatesReviewed:20,created:17,reused:1,deferred:1,dismissed:1,batchSelfLevel:2,overrides:[0,5],postIdentityLevel:3,postIdentityOverride:5,consentExcluded:true,jobItems:18,copied:true,exported:true};
  const beforeResult=await counts(client),result=responseFor(job,true),hostile={...structuredClone(result),jobId:'hostile:wrong-job'};
  await clipboard(client,JSON.stringify(hostile));await click(client,action('read-result-clipboard'));await waitExpression(client,'document.body.innerText.includes("job") && document.body.innerText.includes("blocked")','wrong-job feedback');
  must((await counts(client)).definitionProposals===beforeResult.definitionProposals,'Wrong job wrote proposals.');
  const {staged,proposals}=await importResult(client,result,{path:join(directory,'synthetic-partial-result.json')});
  const classifications=Object.fromEntries(['valid','repairable','missing','rejected','unknown'].map(name=>[name,staged.classifications.filter(item=>item.classification===name).length]));
  must(classifications.valid===15&&classifications.repairable===1&&classifications.missing===1&&classifications.rejected===1&&classifications.unknown===1,'Partial/hostile reconciliation failed: '+JSON.stringify(classifications));
  const afterResult=await counts(client);must(afterResult.nodes===beforeResult.nodes&&afterResult.edges===beforeResult.edges&&afterResult.definitionVersions===beforeResult.definitionVersions,'Untrusted response mutated graph/accepted definitions.');
  const preferred=proposals.find(item=>item.itemId===job.items[0].itemId);
  await click(client,`${proposalCard(preferred.id)} summary`);
  await check(client,`[data-proposal-personal-tag="${preferred.id}"][value="omit-personal"]`,false);
  await check(client,`[data-proposal-canonical-tag="${preferred.id}"][value="review-canonical"]`,true);
  await check(client,`[data-proposal-section="${preferred.id}"][value="technicalDefinition"]`,false);
  const canonicalBefore=await evaluate(client,`contextLexicon.repository.database.get('nodes',${q(preferred.nodeId)}).then(node=>({description:node.description,tags:node.tags}))`);
  await decide(client,preferred,'accept-preferred');const rest=proposals.filter(item=>item.id!==preferred.id);
  await click(client,`${proposalCard(rest[0].id)} summary`);
  await check(client,`[data-proposal-edit="${rest[0].id}"]`,true);
  await input(client,`[data-proposal-correction="${rest[0].id}"]`,'A deliberately corrected synthetic short definition.');
  await decide(client,rest[0],'accept');
  must(await evaluate(client,`(async()=>{const db=contextLexicon.repository.database,p=await db.get('definitionProposals',${q(rest[0].id)}),v=await db.get('definitionVersions',p.acceptedVersionId);return v.shortDefinition==='A deliberately corrected synthetic short definition.' && p.payload.shortDefinition!==v.shortDefinition;})()`),'Explicit correction rewrote imported proposal or failed to create corrected version.');await decide(client,rest[1],'reject');await decide(client,rest[2],'defer');await decide(client,rest[3],'repair');
  await waitExpression(client,`contextLexicon.state.inboxLastJob?.repairOfJobId===${q(job.jobId)}`,'repair job');
  const reviewed=await evaluate(client,`(async()=>{const db=contextLexicon.repository.database,p=await db.get('definitionProposals',${q(preferred.id)}),v=await db.get('definitionVersions',p.acceptedVersionId),entry=await db.get('glossaryEntries',p.glossaryEntryId),node=await db.get('nodes',p.nodeId);return {v,entry,node,reviews:(await db.getAll('reviewItems')).filter(item=>item.definitionVersionId===v.id)};})()`);
  must(reviewed.v.technicalDefinition===''&&reviewed.entry.preferredDefinitionVersionId===reviewed.v.id,'Section exclusion/preferred version failed.');
  must(reviewed.entry.personalTags.includes('keep-personal')&&!reviewed.entry.personalTags.includes('omit-personal'),'Selected personal suggestions not honored.');
  must(JSON.stringify({description:reviewed.node.description,tags:reviewed.node.tags})===JSON.stringify(canonicalBefore)&&(await counts(client)).edges===beforeResult.edges,'Acceptance changed canonical description/tags/edges.');
  must(reviewed.reviews.some(item=>item.type==='dictionary_canonical_tag_suggestion')&&reviewed.reviews.some(item=>item.type==='dictionary_prerequisite_suggestion')&&reviewed.reviews.some(item=>item.type==='dictionary_related_suggestion'),'Suggestions did not reach graph review.');
  report.checks.proposalReview={classifications,wrongJobBlocked:true,acceptPreferred:true,acceptVersion:true,reject:true,defer:true,repairJob:true,sectionExclusion:true,selectedPersonalTags:true,canonicalTagReview:true,relationshipReview:true,noGraphMutation:true,noDescriptionReplacement:true,deliberateCorrection:true};
  const deepLink='dictionary?node='+encodeURIComponent(preferred.nodeId);await navigate(client,deepLink);
  await waitExpression(client,`document.querySelector('#workspace').innerText.includes(${q(reviewed.v.shortDefinition)})`,'accepted Dictionary definition');
  must(await evaluate(client,'Boolean(document.querySelector("[data-dictionary-action=adopt-description]"))'),'Separate adopt graph-description action missing.');
  await click(client,'[data-dictionary-action=copy-link]');await waitExpression(client,`navigator.clipboard.readText().then(text=>text.includes(${q("#/dictionary?node="+encodeURIComponent(preferred.nodeId))}))`,"canonical-ID copied deep link");
  await input(client,'#dictionary-search',seed.label);await waitExpression(client,`Boolean(document.querySelector('[data-dictionary-node="${preferred.nodeId}"]'))`,'label search');
  await click(client,'[data-dictionary-action=toggle-filters]');must(await evaluate(client,'document.querySelector("[data-dictionary-action=toggle-filters]").getAttribute("aria-expanded")==="true"'),'Filter disclosure state absent.');
  await check(client,'[data-dictionary-filter=evidenceStatus]',true);await waitExpression(client,`Boolean(document.querySelector('[data-dictionary-node="${preferred.nodeId}"]'))`,'untested filter');
  await click(client,'[data-dictionary-action=toggle-favorite]');await waitExpression(client,`contextLexicon.repository.database.get('glossaryEntries',${q(preferred.glossaryEntryId)}).then(item=>item.favorite)`,'favorite persistence');
  report.checks.dictionary={acceptedDefinition:true,textSearch:true,untested:true,favorite:true,canonicalIdDeepLink:true,separateDescriptionAdoption:true};
  await navigate(client,'inbox');
  const repeat=(await capture(client,[seed.label],{context:'Unconsented repeated encounter'}))[0];
  must(!repeat.nodeId,'Equal labels resolved identity automatically.');
  const repeatResolved=await identity(client,repeat,'reuse:'+seed.id);
  await click(client,`${card(repeat.id)} [data-inbox-action=open-dictionary]`);await waitExpression(client,'Boolean(document.querySelector("#dictionary-search"))','repeat open entry');
  await navigate(client,'inbox');await click(client,`${card(repeat.id)} [data-inbox-action=revisit]`);
  await waitExpression(client,`document.querySelector('[data-job-select="${repeat.id}"]').checked`,'explicit revisit selection');
  const deniedContextJob=await createJob(client,[repeatResolved],{include:true});
  must(!deniedContextJob.items[0].sourceContextIncluded&&deniedContextJob.items[0].sourceContext===null,'Job inclusion bypassed capture consent.');
  const repeatResponse=responseFor(deniedContextJob);Object.assign(repeatResponse.items[0].proposal,{personalTagSuggestions:[],canonicalTagSuggestions:[],prerequisiteSuggestions:[],relatedSuggestions:[]});
  const repeatImported=await importResult(client,repeatResponse);await decide(client,repeatImported.proposals[0],'accept');
  must(await evaluate(client,`(async()=>{const service=contextLexicon.repository.dictionary,entry=await service.getGlossaryEntryByNode(${q(seed.id)},'en'),history=await service.getDefinitionHistory(entry.id);return entry.preferredDefinitionVersionId===${q(reviewed.v.id)}&&history.records.length===2&&history.records.some(version=>version.versionNumber===2);})()`),'Accept another version changed the preferred pointer or rewrote immutable history.');
  const sameLabelNew=(await capture(client,[seed.label]))[0],newSense=await identity(client,sameLabelNew,'create');
  must(newSense.nodeId!==seed.id,'Explicit new sense merged equal labels.');
  const dismiss=(await capture(client,[seed.label]))[0];await identity(client,dismiss,'skip');
  const repeatDetail=await evaluate(client,`contextLexicon.state.dictionaryViewRepository.getEntry(${q(seed.id)})`);
  must(repeatDetail.encounterCount>=2,'Repeated encounter was not retained.');
  report.checks.repeatedEncounters={retained:true,explicitReuse:true,openEntry:true,revisit:true,newSense:true,dismiss:true,noAutomaticIdentity:true,consentCannotBeBypassed:true,anotherImmutableVersion:true,preferredPointerPreserved:true};
  report.checks.themeMatrix=[];
  for(const theme of ['light','dark']) {
    await evaluate(client,`if(document.documentElement.dataset.theme!==${q(theme)})document.querySelector('[data-action=toggle-theme]').click();true`);
    for(const [width,height,effective200] of [[1440,1000,false],[720,500,false],[390,844,false],[320,844,false],[720,500,true]]) {
      await client.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:effective200?2:1,mobile:false});
      for(const route of ['inbox',deepLink]) {
        await navigate(client,route);const bounds=await evaluate(client,'('+containment.toString()+')()');
        must(bounds.documentWidth<=bounds.clientWidth+1&&bounds.failures.length===0,'Component escape '+theme+' '+route+' '+JSON.stringify(bounds));
        await shot(client,reportDirectory,`dictionaryRun-${theme}-${width}-${effective200?'200pct':'100pct'}-${route.split('?')[0]}`);
        if(route==='inbox') {
          const reviewSummary='[data-proposal-card] details summary';
          if(!await evaluate(client,`document.querySelector(${q(reviewSummary)}).parentElement.open`))await click(client,reviewSummary);
          await evaluate(client,'document.querySelector("[data-proposal-card]").scrollIntoView({block:"start"});true');
        } else {
          for(const selector of ['aside.sticky-panel details summary','aside.sticky-panel details + details summary'])
            if(!await evaluate(client,`document.querySelector(${q(selector)}).parentElement.open`))await click(client,selector);
        }
        const expanded=await evaluate(client,'('+containment.toString()+')()');must(expanded.documentWidth<=expanded.clientWidth+1&&expanded.failures.length===0,'Expanded review/detail component escape '+theme+' '+width+' '+JSON.stringify(expanded));
        await shot(client,reportDirectory,`dictionaryRun-expanded-${theme}-${width}-${effective200?'200pct':'100pct'}-${route.split('?')[0]}`);
      }
      report.checks.themeMatrix.push({theme,width,height,effective200,componentContainment:true,expandedReviewAndDetails:true,routes:['inbox','dictionary']});
    }
  }
  await client.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await client.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'},{name:'forced-colors',value:'active'}]});
  must(await evaluate(client,'matchMedia("(prefers-reduced-motion: reduce)").matches && matchMedia("(forced-colors: active)").matches'),'Media emulation inactive.');
  await key(client,'Tab');await tabTo(client,'#dictionary-search');const focus=await evaluate(client,'({visible:document.activeElement.matches(":focus-visible"),outline:getComputedStyle(document.activeElement).outlineStyle,width:getComputedStyle(document.activeElement).outlineWidth})');
  must(focus.visible&&focus.outline!=='none'&&focus.width!=='0px','Visible keyboard focus missing: '+JSON.stringify(focus));
  const ax=await client.send('Accessibility.getFullAXTree'),unnamed=ax.nodes.filter(node=>!node.ignored&&['button','textbox','combobox','checkbox','link'].includes(node.role?.value)&&!node.name?.value?.trim());
  must(unnamed.length===0,'Unnamed Dictionary controls: '+unnamed.map(node=>node.role.value).join(','));await shot(client,reportDirectory,'dictionaryRun-forced-colors-focus');
  report.checks.accessibility={namedControls:true,visibleFocus:true,reducedMotion:true,forcedColors:true};await client.send('Emulation.setEmulatedMedia',{features:[]});
  // The complete second journey uses Tab, Enter/Space, arrow selection and text insertion only.
  await navigate(client,'inbox');
  const keyboardCapture=(await capture(client,['Keyboard synthetic encounter'],{keyboard:true,context:'Explicit synthetic exportable context',consent:true,level:'3'}))[0];
  const keyboardResolved=await identity(client,keyboardCapture,'create',true),keyboardJob=await createJob(client,[keyboardResolved],{keyboard:true,include:true});
  must(keyboardJob.items[0].sourceContextIncluded&&keyboardJob.items[0].sourceContext==='Explicit synthetic exportable context','Separate consent and job inclusion failed.');
  await click(client,action('copy-job'),true);const keyboardImported=await importResult(client,responseFor(keyboardJob),{keyboard:true});
  await decide(client,keyboardImported.proposals[0],'accept-preferred',true);await click(client,`${card(keyboardCapture.id)} [data-inbox-action=open-dictionary]`,true);
  await waitExpression(client,'Boolean(document.querySelector("#dictionary-search"))','keyboard Dictionary entry');
  await tabTo(client,'details summary');const detailsBefore=await evaluate(client,'document.activeElement.parentElement.open');await key(client,'Enter');must(await evaluate(client,'document.activeElement.parentElement.open')!==detailsBefore,'Keyboard disclosure did not change state.');
  report.checks.accessibility.keyboardCaptureToDictionary=true;report.checks.accessibility.progressiveDisclosure=true;
  report.checks.privacy={captureConsentDefaultExcluded:true,explicitConsentRetained:true,separateJobExclusion:true,consentedJobInclusion:true};
  await navigate(client,'dashboard');await waitExpression(client,'Boolean(document.querySelector("#overview-dictionary-title"))','separate Overview Dictionary area');
  must(await evaluate(client,'document.querySelectorAll("#workspace .panel").length>=5'),'Overview cards disappeared.');
  await navigate(client,'library');must(await evaluate(client,'[...document.querySelectorAll("#workspace th")].some(el=>el.textContent==="Definition") && Boolean(document.querySelector("[data-library-define]"))'),'Vocabulary Library integration absent.');
  const libraryNode=await evaluate(client,'document.querySelector("[data-library-select]").dataset.librarySelect');
  await click(client,`[data-library-select="${libraryNode}"]`);
  await waitExpression(client,`document.activeElement.dataset.librarySelect===${q(libraryNode)}`,'Library selected-row focus restoration');
  const libraryCaptures=await evaluate(client,'contextLexicon.repository.database.count("captureItems")');
  await click(client,`[data-library-define="${libraryNode}"]`);await waitExpression(client,'Boolean(document.querySelector("#inbox-raw"))','Library Define opens Inbox');
  must(await evaluate(client,`contextLexicon.repository.database.count('captureItems').then(count=>count===${libraryCaptures+1})`),'Library Define did not retain an encounter.');
  await navigate(client,'library');
  await evaluate(client,"globalThis.dictionaryRunLibrarySlow={original:contextLexicon.repository.dictionary.createCaptureBatch,release:null,started:false};contextLexicon.repository.dictionary.createCaptureBatch=async function(...args){dictionaryRunLibrarySlow.started=true;await new Promise(resolve=>dictionaryRunLibrarySlow.release=resolve);return dictionaryRunLibrarySlow.original.apply(this,args)};true");
  await click(client,`[data-library-define="${libraryNode}"]`);await waitExpression(client,'dictionaryRunLibrarySlow.started','slow Library Define');await navigate(client,'dashboard');
  await evaluate(client,'contextLexicon.repository.dictionary.createCaptureBatch=dictionaryRunLibrarySlow.original;dictionaryRunLibrarySlow.release();true');
  await waitExpression(client,'!contextLexicon.state.libraryDefinitionPending','late Library Define completed');
  must(await evaluate(client,'contextLexicon.route==="dashboard" && Boolean(document.querySelector("#overview-dictionary-title"))'),'Late Library Define stole navigation.');
  report.checks.integration={separateOverviewArea:true,originalOverviewCards:true,libraryDefinitionColumn:true,libraryDefineAction:true,libraryRowFocus:true,libraryEncounterRetained:true,lateLibraryDefineGuard:true};
  // Hold each asynchronous query, change routes, then release it. Late work must not paint.
  for(const route of ['inbox','dictionary']) {
    await navigate(client,'dashboard');
    await evaluate(client,`(async()=>{const service=${route==='inbox'?'contextLexicon.repository.dictionary':'(await import("/src/data/dictionaryViewRepository.js")).DictionaryViewRepository.prototype'},method=${q(route==='inbox'?'getInboxSummary':'getPage')};globalThis.dictionaryRunSlow={service,method,original:service[method],release:null,started:false};service[method]=async function(...args){globalThis.dictionaryRunSlow.started=true;await new Promise(resolve=>{globalThis.dictionaryRunSlow.release=resolve});return globalThis.dictionaryRunSlow.original.apply(this,args)};location.hash=${q('#/'+route)};return true;})()`);
    await waitExpression(client,'dictionaryRunSlow.started','delayed '+route+' query');await navigate(client,'dashboard');
    await evaluate(client,'dictionaryRunSlow.service[dictionaryRunSlow.method]=dictionaryRunSlow.original;dictionaryRunSlow.release();true');
    await new Promise(resolve=>setTimeout(resolve,200));must(await evaluate(client,'Boolean(document.querySelector("#overview-dictionary-title")) && !document.querySelector("#inbox-raw, #dictionary-search")'),'Late '+route+' rendered on Overview.');
    await navigate(client,route);
  }
  report.checks.asyncNavigation={slowInboxDiscarded:true,slowDictionaryDiscarded:true,routeReentry:true};
  await navigate(client,'packs');const exportButton='[data-personal-action=export-backup]';await click(client,exportButton,true);
  await waitExpression(client,'Boolean(document.querySelector("[role=dialog]"))','backup dialog');
  const controls=await evaluate(client,'document.querySelectorAll("[role=dialog] button, [role=dialog] input, [role=dialog] select, [role=dialog] textarea").length');
  for(const modifiers of [0,8])for(let i=0;i<controls+2;i++){await key(client,'Tab',modifiers);must(await evaluate(client,'document.querySelector("[role=dialog]").contains(document.activeElement)'),'Dialog focus escaped.');}
  await key(client,'Escape');await waitExpression(client,'!document.querySelector("[role=dialog]")','Escape');must(await evaluate(client,`document.activeElement.matches(${q(exportButton)})`),'Opener focus not restored.');
  await click(client,exportButton,true);await waitExpression(client,'Boolean(document.querySelector("[role=dialog]"))','backup dialog');
  const backupDownloads=new Set(await readdir(directory));await click(client,'[role=dialog] button[type=submit]',true);const backupFile=await downloaded(directory,backupDownloads,'personal-backup'),backup=JSON.parse(await readFile(backupFile,'utf8'));
  must(backup.data.captureItems.length>=21&&backup.data.definitionVersions.length>=3,'Personal backup omitted journey data.');must(backup.data.captureItems.every(item=>item.surroundingContext===null),'Default backup leaked source context.');
  report.checks.accessibility.dialogFocusContainment=true;report.checks.accessibility.escapeAndRestoration=true;report.checks.personalBackup={exported:true,captures:backup.data.captureItems.length,versions:backup.data.definitionVersions.length,sourceContextExcluded:true};
  const beforeReload=await counts(client);await client.send('Page.navigate',{url:'about:blank'});await client.send('Page.navigate',{url:origin+'/#/'+deepLink});await waitExpression(client,ready,'document close/reopen');await navigate(client,deepLink);
  must(JSON.stringify(await counts(client))===JSON.stringify(beforeReload),'Data changed after close/reopen.');await reload(client,'deep-link reload');await navigate(client,deepLink);
  must(await evaluate(client,`document.querySelector('#workspace').innerText.includes(${q(reviewed.v.shortDefinition)})`),'Deep link lost entry after reload.');report.checks.persistence={closeReopen:true,reload:true,allCountsPreserved:true,deepLinkRetained:true};
  await navigate(client,'inbox');await click(client,'details:has([data-inbox-action=reopen-job]) summary');
  await click(client,`[data-inbox-action=reopen-job][data-job-id="${keyboardJob.jobId}"]`);
  await waitExpression(client,`contextLexicon.state.inboxLastJob?.jobId===${q(keyboardJob.jobId)}`,'saved immutable job reopened after relaunch');
  report.checks.persistence.savedJobReopened=true;
  // Prepare the bilingual identity through product contracts; exercise row-cell navigation with real pointer input.
  const frenchJob=await evaluate(client,`(async()=>{const dictionary=contextLexicon.repository.dictionary,now=new Date().toISOString();
    const batch=await dictionary.createCaptureBatch({schemaVersion:'context-lexicon.capture/1.0',captureId:'browser:multilingual-capture',inputMode:'terms',source:{kind:'synthetic',title:null,reference:null,capturedAt:now},defaults:{language:'fr',entryKindHint:null,personalTags:[],selfLevel:null,sourceContextExportAllowed:false},rawText:null,items:[{itemId:'browser:multilingual-item',term:${q(seed.label)},entryKindHint:null,language:'fr',personalTags:[],selfLevel:null,sourceContext:null,sourceContextExportAllowed:false}]});
    await dictionary.analyzeCaptureIdentity(batch.items[0].id);await dictionary.updateCaptureIdentityDecision(batch.items[0].id,{action:'reuse',nodeId:${q(seed.id)},operationId:'browser:multilingual-reuse'});
    return dictionary.createDefinitionJob({captureItemIds:[batch.items[0].id],operationId:'browser:multilingual-job',includeSourceContext:false,repairOfJobId:null});})()`);
  const frenchResult=responseFor(frenchJob),frenchDefinition='Une définition française synthétique.';
  Object.assign(frenchResult.items[0].proposal,{shortDefinition:frenchDefinition,personalTagSuggestions:[],canonicalTagSuggestions:[],prerequisiteSuggestions:[],relatedSuggestions:[]});
  await evaluate(client,`(async()=>{const dictionary=contextLexicon.repository.dictionary,result=await dictionary.importDefinitionResult(${q(frenchJob.jobId)},${q(frenchResult)});await dictionary.applyDefinitionProposalDecision(result.proposalIds[0],{action:'accept',makePreferred:true,operationId:'browser:multilingual-accept'});return true;})()`);
  await navigate(client,deepLink+'&language=en');
  const frenchRow=`[data-dictionary-node="${seed.id}"]:has(a[href*="language=fr"])`;
  await waitExpression(client,`Boolean(document.querySelector(${q(frenchRow)}))`,'French entry shares the English canonical identity');
  await click(client,frenchRow+' td:nth-child(2)');
  await waitExpression(client,`new URLSearchParams(location.hash.split('?')[1]).get('language')==='fr' && document.querySelector('aside.sticky-panel')?.innerText.includes(${q(frenchDefinition)})`,'French row Kind cell retains language and detail');
  must(await evaluate(client,`document.querySelector(${q(frenchRow+' a')}).getAttribute('href').includes('language=fr')`),'French canonical link lost its language qualifier.');
  report.checks.dictionary.multilingualRowCell=true;
  report.checks.dictionary.multilingualFixture='English/French glossary versions on one canonical ID, prepared through repository contracts';
  report.offlineEventStart=client.events.length;await client.send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
  await reload(client,'offline cached application');await navigate(client,'inbox');
  const offlineCapture=(await capture(client,['Offline synthetic encounter'],{context:'Offline source note'}))[0],offlineResolved=await identity(client,offlineCapture,'create'),offlineJob=await createJob(client,[offlineResolved]);
  const offlineImported=await importResult(client,responseFor(offlineJob),{path:join(directory,'synthetic-offline-result.json')});await decide(client,offlineImported.proposals[0],'accept-preferred');
  await navigate(client,'dictionary?node='+encodeURIComponent(offlineResolved.nodeId));await input(client,'#dictionary-search','Offline synthetic');await waitExpression(client,`Boolean(document.querySelector('[data-dictionary-node="${offlineResolved.nodeId}"]'))`,'offline search');
  const offlineBefore=await counts(client);await reload(client,'offline persistence');await navigate(client,'dictionary?node='+encodeURIComponent(offlineResolved.nodeId));must(JSON.stringify(await counts(client))===JSON.stringify(offlineBefore),'Offline reload changed data.');
  await navigate(client,'packs');await click(client,exportButton);await waitExpression(client,'Boolean(document.querySelector("[role=dialog]"))','offline backup dialog');const offlineDownloads=new Set(await readdir(directory));await click(client,'[role=dialog] button[type=submit]');const offlineBackupPath=await downloaded(directory,offlineDownloads,'personal-backup');
  const packDownloads=new Set(await readdir(directory));await click(client,'[data-action=export-pack]');const offlinePackPath=await downloaded(directory,packDownloads,'context-lexicon-pack');
  const offlinePack=JSON.parse(await readFile(offlinePackPath,'utf8'));must(offlinePack.nodes.length>=offlineBefore.nodes,'Offline graph pack omitted nodes.');
  await attach(client,'#pack-file',offlinePackPath);await waitExpression(client,'document.querySelector("[role=dialog] h2")?.textContent.includes("Replace graph")','offline pack replacement review');
  await click(client,'[role=dialog] button[type=submit]');await waitExpression(client,'document.body.innerText.includes("Pack imported")','offline graph pack imported');
  must((await counts(client)).definitionVersions===offlineBefore.definitionVersions,'Graph pack replacement removed accepted dictionary definitions.');
  await navigate(client,'packs');await attach(client,'#personal-backup-file',offlineBackupPath);
  await waitExpression(client,'document.querySelector("[role=dialog] h2")?.textContent==="Preview personal backup"','offline backup options');await click(client,'[role=dialog] button[type=submit]');
  await waitExpression(client,'document.querySelector("[role=dialog] h2")?.textContent==="Review personal restore"','offline personal restore review');
  await check(client,'[role=dialog] [name=confirm-scope]',true);await click(client,'[role=dialog] button[type=submit]');
  await waitExpression(client,'document.body.innerText.includes("Personal backup restored")','offline personal backup restore');
  const restored=await counts(client),offlineBackup=JSON.parse(await readFile(offlineBackupPath,'utf8'));
  must(restored.captureItems===offlineBackup.data.captureItems.length&&restored.definitionVersions===offlineBackup.data.definitionVersions.length&&restored.nodes===offlinePack.nodes.length,'Offline personal restore changed graph scope or lost backup definitions.');
  report.checks.offline={cachedShell:true,capture:true,identity:true,resultFileImport:true,proposalApproval:true,dictionaryBrowseSearch:true,reloadPersistence:true,personalBackup:true,personalBackupRestore:true,graphPackExport:true,graphPackImport:true};
  report.offlineEventEnd=client.events.length;await client.send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
});
