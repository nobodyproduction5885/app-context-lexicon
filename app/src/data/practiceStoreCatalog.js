export const PRACTICE_STORES=Object.freeze(["questionBank","questionJobs","questionProposals","practiceSessions","practiceAnswers","practiceProjections"]);
const index=(name,keyPath,unique=false)=>({name,keyPath,unique,multiEntry:false});
export const PRACTICE_INDEXES=Object.freeze({
 questionBank:[index("nodePage",["nodeId","status","id"]),index("statusPage",["status","id"]),index("modePage",["mode","status","id"]),index("definitionPage",["sourceDefinitionVersionId","status","id"]),index("questionVersion",["id","version"],true)],
 questionJobs:[index("statusPage",["status","createdAt","id"])],
 questionProposals:[index("statusPage",["status","createdAt","id"]),index("jobPage",["jobId","itemId","id"]),index("jobItem",["jobId","itemId"],true)],
 practiceSessions:[index("learnerStatus",["learnerProfileId","status","startedAt","id"]),index("learnerPage",["learnerProfileId","startedAt","id"])],
 practiceAnswers:[index("learnerNodeTime",["learnerProfileId","nodeId","answeredAt","id"]),index("sessionPage",["sessionId","sessionIndex","id"]),index("sessionPosition",["sessionId","sessionIndex"],true),index("questionPage",["questionId","questionVersion","answeredAt","id"])],
 practiceProjections:[index("learnerNode",["learnerProfileId","nodeId"],true),index("duePage",["learnerProfileId","nextPracticeAt","nodeId","id"]),index("statusPage",["learnerProfileId","evidenceStatus","nodeId","id"])]
});
