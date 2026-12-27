import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  CANONICAL_VALIDATION_LIMITS,
  RELATION_TYPE_EXTENSION_PATTERN,
  RULE_COMPARATORS,
  RULE_FIELDS,
  RULE_OPERATORS,
  validateAndCopyCanonicalJson,
  validateCanonicalMetadata,
  validateLexicalFeatures,
  validateScaffoldRule
} from "../app/src/domain/canonicalValidation.js";
import { GENERATED_INFUSION_LIMITS } from "../app/src/data/packValidation.js";

test("canonical extension values are strict detached JSON", () => {
  const valid = { nested: [{ zero: 0, flag: false, nothing: null }, ["deep"]] };
  const copy = validateCanonicalMetadata(valid, { path: "metadata" });
  assert.deepEqual(copy, valid);
  assert.notEqual(copy, valid);
  assert.notEqual(copy.nested, valid.nested);

  const sparse = [];
  sparse.length = 1;
  const circular = {};
  circular.self = circular;
  const symbolKeyed = { okay: true };
  symbolKeyed[Symbol("hidden")] = true;
  const invalid = [undefined, () => true, Symbol("value"), 1n, NaN, Infinity, -Infinity, sparse, circular, new Date(), symbolKeyed];
  for (const value of invalid) {
    assert.throws(() => validateAndCopyCanonicalJson(value, { path: "extension" }), (error) => error.name === "CanonicalValidationError" && error.path?.startsWith("extension"));
    assert.throws(() => validateLexicalFeatures("strict", { extension: value }), /features\.extension|features/);
    assert.throws(() => validateScaffoldRule({ op: "all", rules: [], extension: value }), /rule\.extension|rule/);
  }

  for (const key of ["__proto__", "prototype", "constructor"]) {
    const nested = JSON.parse(`{"safe":{"${key}":true}}`);
    assert.throws(() => validateCanonicalMetadata(nested), (error) => error.code === "UNSAFE_OBJECT_KEY" && error.path === `metadata.safe.${key}`);
  }
});

const readSchema = async (name) => JSON.parse(await readFile(new URL(`../schemas/${name}`, import.meta.url), "utf8"));
const ruleVariants = (schema) => schema.$defs.rule.oneOf;
const relatedToVariant = (schema) => ruleVariants(schema).find((variant) => variant.properties.op.const === "relatedTo");
const compareVariant = (schema) => ruleVariants(schema).find((variant) => variant.properties.op.const === "compare");

test("standalone and pack scaffold schemas match authoritative runtime rule constants", async () => {
  const schemas = await Promise.all([readSchema("scaffold-v1.schema.json"), readSchema("pack-v1.schema.json")]);
  for (const schema of schemas) {
    const operators = new Set(ruleVariants(schema).flatMap((variant) => variant.properties.op.enum ?? [variant.properties.op.const]));
    assert.deepEqual(operators, RULE_OPERATORS);
    assert.deepEqual(new Set(compareVariant(schema).properties.comparator.enum), RULE_COMPARATORS);
    assert.deepEqual(new Set(compareVariant(schema).properties.field.enum), RULE_FIELDS);
    assert.ok(ruleVariants(schema).every((variant) => variant.additionalProperties === true));
    assert.deepEqual(schema.$defs.rule["x-context-lexicon-limits"], {
      maxDepth: CANONICAL_VALIDATION_LIMITS.maxRuleDepth,
      maxNodes: CANONICAL_VALIDATION_LIMITS.maxRuleNodes
    });
    assert.equal(schema.$defs.relationType.anyOf[1].pattern, RELATION_TYPE_EXTENSION_PATTERN);
    const related = relatedToVariant(schema).properties;
    assert.deepEqual(related.maxDepth, { type: "integer", minimum: 0, maximum: CANONICAL_VALIDATION_LIMITS.maxGraphDepth });
    assert.ok(related.relationTypes.anyOf.some((entry) => entry.type === "null"));
    assert.ok(related.relationTypes.anyOf.some((entry) => entry.type === "array"));
  }
});

test("graph-import and pack feature schemas use the runtime integer count contract", async () => {
  const graph = await readSchema("graph-import-v1.schema.json");
  const pack = await readSchema("pack-v1.schema.json");
  const graphFeatures = graph.properties.nodes.items.properties.features.properties;
  const packFeatures = pack.$defs.features.properties;
  for (const field of ["letterCount", "characterCount", "wordCount", "tokenEstimate", "syllableCount"]) {
    const expected = { type: "integer", minimum: 0, maximum: CANONICAL_VALIDATION_LIMITS.maxCountFeature };
    assert.deepEqual(graphFeatures[field], expected);
    assert.deepEqual(packFeatures[field], expected);
  }
  for (const field of ["syllableConfidence", "technicality", "rarity", "specificity", "ambiguity", "academicRegister"]) {
    assert.equal(graphFeatures[field].type, "number");
    assert.equal(graphFeatures[field].minimum, 0);
    assert.equal(graphFeatures[field].maximum, 1);
  }
});

test("generated infusion schema matches legacy defaults and strict selected-object runtime semantics", async () => {
  const pack = await readSchema("pack-v1.schema.json");
  const infusion = pack.$defs.generatedInfusion;
  assert.deepEqual(new Set(infusion.required), new Set(["id", "manifest", "createdAt"]));
  assert.equal(infusion.required.includes("output"), false);
  assert.equal(infusion.required.includes("selected"), false);
  assert.equal(infusion.properties.selected.maxItems, GENERATED_INFUSION_LIMITS.maxSelected);
  assert.deepEqual(infusion.properties.selected.items, { type: "object" });
  assert.equal(infusion.properties.output.maxLength, GENERATED_INFUSION_LIMITS.maxOutputLength);
});

test("runtime preserves relationship-filter states and safe non-semantic rule extensions", () => {
  const base = { op: "relatedTo", nodeId: "node:a", maxDepth: 1, extension: { safe: true } };
  const omitted = validateScaffoldRule(base);
  const unrestrictedNull = validateScaffoldRule({ ...base, relationTypes: null });
  const none = validateScaffoldRule({ ...base, relationTypes: [] });
  assert.equal(Object.hasOwn(omitted, "relationTypes"), false);
  assert.equal(unrestrictedNull.relationTypes, null);
  assert.deepEqual(none.relationTypes, []);
  assert.deepEqual(omitted.extension, { safe: true });
  assert.throws(() => validateScaffoldRule({ ...base, maxDepth: 1.5 }), (error) => error.code === "INVALID_INTEGER");
  assert.throws(() => validateLexicalFeatures("count", { letterCount: 1.5 }), (error) => error.code === "INVALID_INTEGER");
  const dangerous = JSON.parse('{"op":"tag","value":"safe","__proto__":{"polluted":true}}');
  assert.throws(() => validateScaffoldRule(dangerous), (error) => error.code === "UNSAFE_OBJECT_KEY");
});
