export const NODE_KINDS = Object.freeze([
  "lexeme",
  "phrase",
  "acronym",
  "abbreviation",
  "prefix",
  "suffix",
  "root",
  "concept",
  "domain",
  "process",
  "method",
  "standard",
  "technology"
]);

export const LEXICAL_KINDS = new Set([
  "lexeme",
  "phrase",
  "acronym",
  "abbreviation",
  "prefix",
  "suffix",
  "root"
]);

export const RELATION_TYPES = Object.freeze([
  "IS_A",
  "SPECIALIZES",
  "BROADER_THAN",
  "NARROWER_THAN",
  "RELATED_TO",
  "PART_OF",
  "CAUSES",
  "AFFECTS",
  "MEASURES",
  "TREATS",
  "DIAGNOSES",
  "CONTRASTS_WITH",
  "PREREQUISITE_FOR",
  "CO_OCCURS_WITH",
  "DENOTES",
  "SYNONYM_OF",
  "ANTONYM_OF",
  "ABBREVIATES",
  "EXPANDS_TO",
  "DERIVED_FROM",
  "HAS_PREFIX",
  "HAS_SUFFIX",
  "HAS_ROOT",
  "VARIANT_OF",
  "TRANSLATES_TO",
  "IN_DOMAIN",
  "SUPPORTS_CONTEXT",
  "CONCEPTUAL_BRIDGE_TO",
  "HIGH_INFORMATION_ANCHOR_FOR",
  "COMMONLY_USED_WITH"
]);

export const IMPORT_FORMATS = Object.freeze([
  "auto",
  "plain",
  "delimited",
  "markdown",
  "csv",
  "json",
  "jsonl"
]);

export const SCHEMA_VERSION = "context-lexicon/1.0";

export function nowIso() {
  return new Date().toISOString();
}

export function createId(prefix = "") {
  const uuid = globalThis.crypto?.randomUUID?.()
    ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return prefix ? `${prefix}:${uuid}` : uuid;
}

export function isLexicalNode(node) {
  return Boolean(node && LEXICAL_KINDS.has(node.kind));
}

export function isSemanticNode(node) {
  return Boolean(node && !LEXICAL_KINDS.has(node.kind));
}

export function assertKnownNodeKind(kind) {
  if (!NODE_KINDS.includes(kind)) {
    throw new Error(`Unknown node kind: ${kind}`);
  }
  return kind;
}

export function assertKnownRelationType(type) {
  if (!RELATION_TYPES.includes(type)) {
    throw new Error(`Unknown relationship type: ${type}`);
  }
  return type;
}
