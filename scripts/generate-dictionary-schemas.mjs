import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { SCHEMAS } from "../app/src/domain/dictionaryContracts.js";
import { CURATION_SCHEMAS } from "../app/src/domain/curationContracts.js";
import { CONTEXT_SCHEMAS } from "../app/src/domain/contextContracts.js";
import { PROGRESS_SCHEMAS } from "../app/src/domain/progressContracts.js";
import { PROGRESS_PERSISTENCE_SCHEMAS } from "../app/src/domain/progressPersistenceContracts.js";
const publishedProgress = Object.fromEntries(Object.entries(PROGRESS_SCHEMAS).map(([name, schema]) => [name, {
  $schema: "https://json-schema.org/draft/2020-12/schema", $id: "https://context-lexicon.local/schemas/" + name + "-v1.schema.json", ...schema
}]));
export const GENERATED_SCHEMAS = { ...publishedProgress, ...PROGRESS_PERSISTENCE_SCHEMAS, ...SCHEMAS, ...CURATION_SCHEMAS, ...CONTEXT_SCHEMAS };
export function publishedSchema(schema) {
  const { $defs, ...body } = schema, needed = new Set();
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    if (value.$ref) {
      const name = value.$ref.replace("#/$defs/", "");
      if (!needed.has(name)) { needed.add(name); visit($defs[name]); }
    }
    for (const nested of Object.values(value)) visit(nested);
  };
  visit(body);
  return { ...body, ...(needed.size ? { $defs: Object.fromEntries([...needed].sort().map(name => [name, $defs[name]])) } : {}) };
}
export async function generateSchemas({ check = false } = {}) {
  for (const [name, schema] of Object.entries(GENERATED_SCHEMAS)) {
    const path = new URL("../schemas/" + name + (/-v\d+$/.test(name) ? ".schema.json" : "-v1.schema.json"), import.meta.url);
    const expected = JSON.stringify(publishedSchema(schema), null, 2) + "\n";
    if (check) { if ((await fs.readFile(path, "utf8")).replace(/\r\n/g, "\n") !== expected) throw new Error("Dictionary schema drift: " + name); }
    else await fs.writeFile(path, expected);
  }
  const pack = JSON.parse(await fs.readFile(new URL("../schemas/pack-v1.schema.json", import.meta.url), "utf8"));
  pack.$id = "https://context-lexicon.local/schemas/pack-v2.schema.json"; pack.title = "Context Lexicon Vocabulary Pack 2.0";
  pack.properties.schemaVersion.const = "context-lexicon.pack/2.0";
  pack.$defs.edge.properties.status = { enum: ["accepted", "rejected", "retired"] };
  for (const name of ["node", "edge", "generatedInfusion", "source"]) pack.$defs[name].properties.canonicalResolution = CURATION_SCHEMAS["canonical-resolution"];
  for (const [store, name] of [["canonicalRedirects", "canonical-redirect"], ["canonicalAliases", "canonical-alias"], ["curationHistory", "canonical-curation-audit"]]) pack.properties[store] = { type: "array", maxItems: store === "curationHistory" ? 100000 : 25000, items: CURATION_SCHEMAS[name] };
  const path = new URL("../schemas/pack-v2.schema.json", import.meta.url), expected = JSON.stringify(pack, null, 2) + "\n";
  if (check) { if ((await fs.readFile(path, "utf8")).replace(/\r\n/g, "\n") !== expected) throw new Error("Canonical graph pack 2.0 schema drift"); }
  else await fs.writeFile(path, expected);
  return Object.keys(GENERATED_SCHEMAS).length;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  console.log("Dictionary schemas: " + await generateSchemas({ check: process.argv.includes("--check") }));
