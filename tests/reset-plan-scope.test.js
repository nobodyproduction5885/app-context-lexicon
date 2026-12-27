import test from "node:test";
import assert from "node:assert/strict";
import { ResetService } from "../app/src/data/resetService.js";
import { DictionaryMemoryDatabase } from "./helpers/dictionaryMemory.js";

const clock = () => "2026-09-07T00:00:00.000Z";

test("reset previews list only stores the selected scope actually clears", async () => {
  const resets = new ResetService(new DictionaryMemoryDatabase(), { clock });

  let { plan } = await resets.planReset("clear-dictionary-content");
  assert.equal(plan.stores.includes("activityEvents"), false);
  assert.deepEqual([...plan.stores].sort(), [
    "captureBatches",
    "captureItems",
    "definitionJobs",
    "definitionProposals",
    "definitionVersions",
    "glossaryEntries", "questionBank", "questionJobs", "questionProposals"
  ].sort());
  assert.match(plan.consequences, /Keep activity as historical observations/);

  ({ plan } = await resets.planReset("clear-personal-familiarity"));
  assert.deepEqual(plan.stores, ["learningStates", "practiceProjections"]);
  assert.match(plan.consequences, /historical events/);

  ({ plan } = await resets.planReset("clear-personal-activity"));
  assert.deepEqual(plan.stores, ["activityEvents", "practiceSessions", "practiceAnswers", "practiceProjections", "xpLedger", "achievementGrants", "personalRecords", "progressJobs", "progressHeads", "progressRows"]);
});
