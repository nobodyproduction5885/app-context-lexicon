import { runBrowserHarness, evaluate, waitExpression } from "./dictionary-browser-harness.mjs";
await runBrowserHarness("personalization-scale", async ({ client, origin, report }) => {
  await client.send("Page.navigate", { url: origin + "/__health" });
  await waitExpression(client, 'location.pathname === "/__health" && document.readyState === "complete"', "benchmark origin");
  report.checks.scale = await evaluate(client, `(async()=>{
    const {BrowserDatabase}=await import("/src/data/db.js"),{ContextRepository}=await import("/src/data/contextRepository.js"),{evaluateScaffold,scaffoldCacheIdentity}=await import("/src/domain/scaffold.js"),{compileInfusion,DEFAULT_PROFILES}=await import("/src/domain/infusion.js"),{recomputeFamiliarity,PRACTICE_SCORING_VERSION}=await import("/src/domain/practiceScoring.js"),{graphRevision}=await import("/src/domain/graph.js");
    const t="2026-09-07T12:00:00.000Z",db=new BrowserDatabase();await db.open();
    const nodes=Array.from({length:25000},(_,i)=>({id:"scale:node:"+i,canonicalLabel:"Scale term "+i,normalizedLabel:"scale term "+i,kind:"lexeme",status:"accepted",createdAt:t,updatedAt:t,tags:["scale"],features:{technicality:0.5}}));
    const edges=Array.from({length:100000},(_,i)=>({id:"scale:edge:"+i,sourceNodeId:nodes[i%25000].id,targetNodeId:nodes[(i%25000+1+Math.floor(i/25000))%25000].id,relationType:"RELATED_TO",confidence:0.8,status:"accepted"}));
    await db.bulkPut("nodes",nodes);await db.bulkPut("edges",edges);await db.put("learnerProfiles",{id:"learner:default",status:"active"});
    await db.bulkPut("glossaryEntries",nodes.slice(0,10000).map((n,i)=>({id:"scale:entry:"+i,nodeId:n.id,language:"en",status:"active",personalTags:["scale"],preferredDefinitionVersionId:"scale:def:"+i})));
    await db.bulkPut("definitionVersions",nodes.slice(0,10000).map((n,i)=>({id:"scale:def:"+i,nodeId:n.id,glossaryEntryId:"scale:entry:"+i,language:"en",status:"accepted",shortDefinition:"Accepted definition of this scale sense.",technicalDefinition:"Advanced context.",whyItMatters:"A scale example.",examples:[],nonExamples:[],commonConfusions:[],prerequisiteNodeIds:[],confidence:0.8})));
    await db.bulkPut("practiceProjections",nodes.slice(0,10000).map((n,i)=>({id:"scale:projection:"+i,nodeId:n.id,learnerProfileId:"learner:default",...recomputeFamiliarity({selfLevel:i%6,now:t}),computedAt:t})));
    const old=db.getAll.bind(db);db.getAll=async(store)=>{if(["practiceAnswers","practiceProjections","learningStates"].includes(store))throw new Error("Unbounded personal read");return old(store);};
    const revision=graphRevision(nodes,edges),start=performance.now(),context=await new ContextRepository(db,{clock:()=>t}).load(nodes.map(n=>n.id));const loadMs=performance.now()-start;
    const scaffold={rule:{op:"all",rules:[{op:"compare",field:"learning.currentLevel",comparator:"lte",value:1},{op:"compare",field:"glossary.hasDefinition",comparator:"eq",value:true}]}},begin=performance.now(),matches=evaluateScaffold(scaffold,nodes,edges,context),evaluationMs=performance.now()-begin;
    const compileStart=performance.now(),result=compileInfusion({nodes,edges,profile:DEFAULT_PROFILES[0],learnerContext:context,request:{maximumTerms:80,maximumTokens:8000,personalization:{enabled:true}}}),compileMs=performance.now()-compileStart;
    if(matches.length!==3334||context.entries.filter(e=>e.learning).length!==10000||result.estimatedTokens>8000||graphRevision(nodes,edges)!==revision)throw new Error("Scale outcome or invariance failed");
    if(loadMs>90000||evaluationMs>10000||compileMs>20000)throw new Error("Personalization reference-scale budget exceeded");
    const controller=new AbortController();controller.abort();let cancelled=false;try{await new ContextRepository(db).load(nodes.map(n=>n.id),{signal:controller.signal});}catch(error){cancelled=error.name==="AbortError";}if(!cancelled)throw new Error("Scale cancellation failed");
    db.close();return {nodes:nodes.length,edges:edges.length,glossaryEntries:10000,projections:10000,matches:matches.length,loadMs,evaluationMs,compileMs,tokens:result.estimatedTokens,noUnboundedPersonalRead:true,cancelled};
  })()`, 180000);
});
