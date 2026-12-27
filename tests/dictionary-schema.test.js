import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { generateSchemas, GENERATED_SCHEMAS } from "../scripts/generate-dictionary-schemas.mjs";
import { validateContract, SCHEMAS } from "../app/src/domain/dictionaryContracts.js";
import { checkSchema } from "../app/src/domain/dictionaryValidation.js";
import { buildDefinitionJob } from "../app/src/domain/definitionJobs.js";
import { captureFixture, resultFixture, timestamp } from "./helpers/dictionaryFixtures.js";
import { CURATION_SCHEMAS } from "../app/src/domain/curationContracts.js";
import { CONTEXT_SCHEMAS } from "../app/src/domain/contextContracts.js";
test("all published schemas are generated from runtime contracts with only reachable definitions", async () => {
  assert.equal(await generateSchemas({ check: true }), Object.keys(GENERATED_SCHEMAS).length);
  for (const [name, schema] of Object.entries({ ...SCHEMAS, ...CURATION_SCHEMAS })) {
    const published = JSON.parse(await readFile(new URL("../schemas/" + name + (/-v\d+$/.test(name) ? ".schema.json" : "-v1.schema.json"), import.meta.url), "utf8"));
    assert.equal(published.$id, schema.$id); assert.equal(published.additionalProperties, false);
  }
});
test("external JSON schemas and runtime reject incompatible fields and preserve inert text", async () => {
  const capture = captureFixture(); capture.items[0].term = '<img src=x onerror="throw 1">';
  const job = buildDefinitionJob({ jobId: "job:example", createdAt: timestamp, items: [{ itemId: "item:example", captureItemId: "capture:example", nodeId: "node:example", glossaryEntryId: "entry:example",
    canonicalLabel: "Example", entryKind: "concept", language: "en", canonicalTags: [], personalTags: [], sourceContextIncluded: false, sourceContext: null }] });
  for (const [name, fixture] of [["capture", capture], ["definition-job", job], ["definition-result", resultFixture(job)]]) {
    const schema = JSON.parse(await readFile(new URL("../schemas/" + name + (/-v\d+$/.test(name) ? ".schema.json" : "-v1.schema.json"), import.meta.url), "utf8"));
    assert.deepEqual(validateContract(name, fixture), fixture); checkSchema(fixture, schema);
    for (const change of [value => { value.schemaVersion = value.schemaVersion.replace('/1.0', '/2.0'); }, value => { value.unknown = true; }]) {
      const value = structuredClone(fixture); change(value); assert.throws(() => validateContract(name, value)); assert.throws(() => checkSchema(value, schema));
    }
  }
});
