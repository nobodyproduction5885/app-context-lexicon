// Dependency-free JSON Schema subset. The same schema objects are published for external tooling.
export class DictionaryError extends Error {
  constructor(code, message, path = "", details = []) {
    super(message); this.name = "DictionaryError"; this.code = code; this.path = String(path).slice(0, 1000);
    this.details = details.slice(0, 250);
    this.diagnostics = [{ severity: "error", code, path: this.path, message }];
  }
}
export const fail = (code, message, path = "", details = []) => { throw new DictionaryError(code, message, path, details); };
export const utf8Bytes = (value) => new TextEncoder().encode(value).byteLength;
const dangerous = new Set(["__proto__", "prototype", "constructor"]);
const pointer = (value) => String(value).replace(/~/g, "~0").replace(/\//g, "~1");
export function inspectJson(value, { maxBytes = 25_000_000, maxEntries = 250_000, maxDepth = 20 } = {}) {
  let entries = 0, bytes = 0;
  const ancestors = new Set();
  function visit(item, path, depth) {
    if (++entries > maxEntries) fail("DICT_LIMIT_ENTRIES", "The document contains too many values.", path);
    if (depth > maxDepth) fail("DICT_LIMIT_DEPTH", "The document is nested too deeply.", path);
    if (item === null || typeof item === "boolean") { bytes += 5; return item; }
    if (typeof item === "number") {
      if (!Number.isFinite(item)) fail("DICT_VALIDATION_NUMBER", "A finite JSON number is required.", path);
      bytes += 32; return item;
    }
    if (typeof item === "string") {
      if (item.length > maxBytes) fail("DICT_LIMIT_PAYLOAD_BYTES", "The document exceeds its decoded byte limit.", path);
      bytes += utf8Bytes(JSON.stringify(item));
      if (bytes > maxBytes) fail("DICT_LIMIT_PAYLOAD_BYTES", "The document exceeds its decoded byte limit.", path);
      return item;
    }
    if (typeof item !== "object" || ancestors.has(item)) fail("DICT_VALIDATION_JSON", "Plain, acyclic JSON data is required.", path);
    const array = Array.isArray(item), prototype = Object.getPrototypeOf(item);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) fail("DICT_VALIDATION_JSON", "A plain JSON object is required.", path);
    ancestors.add(item);
    const output = array ? [] : {};
    const keys = Reflect.ownKeys(item);
    if (array && (keys.length !== item.length + 1 || !keys.includes("length"))) fail("DICT_VALIDATION_ARRAY", "A dense JSON array is required.", path);
    for (const key of keys) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || dangerous.has(key)) fail("DICT_VALIDATION_DANGEROUS_KEY", "Unsafe object keys are not permitted.", path);
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor.enumerable || !("value" in descriptor)) fail("DICT_VALIDATION_JSON", "Accessors and hidden properties are not JSON.", path);
      if (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length)) fail("DICT_VALIDATION_ARRAY", "A dense JSON array is required.", path);
      bytes += utf8Bytes(JSON.stringify(key)) + 2;
      output[key] = visit(descriptor.value, path + "/" + pointer(key), depth + 1);
    }
    ancestors.delete(item);
    if (bytes > maxBytes) fail("DICT_LIMIT_PAYLOAD_BYTES", "The document exceeds its decoded byte limit.", path);
    return output;
  }
  return visit(value, "", 0);
}
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
}
export const equivalent = (left, right) => canonicalJson(left) === canonicalJson(right);
export function checkSchema(value, schema, root = schema, path = "") {
  if (schema.$ref) return checkSchema(value, root.$defs[schema.$ref.split("/").at(-1)], root, path);
  if (schema.anyOf) {
    for (const option of schema.anyOf) { try { checkSchema(value, option, root, path); return value; } catch (error) { if (!(error instanceof DictionaryError)) throw error; } }
    fail("DICT_VALIDATION_TYPE", "The value does not match the declared contract.", path);
  }
  if (Object.hasOwn(schema, "const") && !equivalent(value, schema.const)) fail("DICT_VALIDATION_VALUE", "An exact contract value is required.", path);
  if (schema.enum && !schema.enum.some((item) => equivalent(value, item))) fail("DICT_VALIDATION_ENUM", "The value is not supported by this contract.", path);
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (schema.type && schema.type !== type && !(schema.type === "integer" && type === "number" && Number.isInteger(value)))
    fail("DICT_VALIDATION_TYPE", "The field has an invalid type.", path);
  if (type === "object") {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) fail("DICT_VALIDATION_REQUIRED", "A required field is missing.", path + "/" + pointer(key));
    for (const key of Object.keys(value).sort()) {
      const child = schema.properties?.[key];
      if (!child && schema.additionalProperties === false) fail("DICT_VALIDATION_UNKNOWN_FIELD", "This field is not part of the contract.", path + "/" + pointer(key));
      if (child) checkSchema(value[key], child, root, path + "/" + pointer(key));
    }
  }
  if (type === "array") {
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) fail("DICT_LIMIT_ARRAY", "The collection exceeds its allowed size.", path);
    if (schema.uniqueItems && new Set(value.map(canonicalJson)).size !== value.length) fail("DICT_CONFLICT_DUPLICATE", "Duplicate collection values are not permitted.", path);
    value.forEach((item, i) => checkSchema(item, schema.items ?? {}, root, path + "/" + i));
  }
  if (type === "string") {
    const length = [...value].length;
    if (length < (schema.minLength ?? 0) || length > (schema.maxLength ?? Infinity)) fail("DICT_LIMIT_STRING", "The text exceeds its allowed length.", path);
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) fail("DICT_VALIDATION_FORMAT", "The text has an invalid format.", path);
    if (schema.format === "date-time") {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value))
        || new Date(value).toISOString().slice(0, 19) !== value.slice(0, 19)) fail("DICT_VALIDATION_TIMESTAMP", "A valid UTC timestamp is required.", path);
    }
  }
  if (type === "number" && (!Number.isFinite(value) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)))
    fail("DICT_VALIDATION_NUMBER", "The number is outside its allowed range.", path);
  return value;
}
export function assertUniqueIds(records, field = "id", path = "") {
  const seen = new Set();
  for (const record of records) {
    if (seen.has(record[field])) fail("DICT_CONFLICT_DUPLICATE_ID", "An identity appears more than once.", path);
    seen.add(record[field]);
  }
}
export async function sha256(text) {
  if (!globalThis.crypto?.subtle) fail("DICT_BACKUP_HASH_UNAVAILABLE", "SHA-256 is unavailable in this environment.");
  const bytes = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
