import { normalizeLabel } from "./normalize.js";

export const CAPTURE_INPUT_LIMITS = Object.freeze({
  maximumTerms: 10_000,
  maximumPassageCandidates: 250,
  maximumTermLength: 512,
  maximumSourceContextLength: 8_000
});

const CAPTURE_KEYS = new Set(["term", "label", "canonicalLabel", "name"]);
const CAPTURE_SCHEMA = "context-lexicon.capture/1.0";

function cleanText(value) {
  return String(value ?? "").replace(/\r\n?/g, "\n").trim();
}

function boundedTerm(value) {
  const term = cleanText(value).replace(/^[-*•‣◦▪▫]+\s*/, "").trim();
  if (!term || [...term].length > CAPTURE_INPUT_LIMITS.maximumTermLength) return null;
  return term;
}

function uniqueTerms(values, maximum = CAPTURE_INPUT_LIMITS.maximumTerms) {
  const result = [];
  const seen = new Set();
  for (const raw of values) {
    const term = boundedTerm(raw);
    if (!term) continue;
    const normalized = normalizeLabel(term);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(term);
    if (result.length >= maximum) break;
  }
  return result;
}

export function splitCaptureTerms(raw) {
  const text = cleanText(raw);
  if (new TextEncoder().encode(text).byteLength > 10_000_000) throw new Error("Capture text exceeds the 10 MB decoded-text limit.");
  if (!text) return [];
  const lines = text.split("\n").flatMap((line) => line.split(/[;,\t|]+/));
  return uniqueTerms(lines);
}

function sentenceFor(text, index) {
  const start = Math.max(0, text.lastIndexOf(".", index - 1) + 1, text.lastIndexOf("\n", index - 1) + 1);
  const period = text.indexOf(".", index);
  const newline = text.indexOf("\n", index);
  const candidates = [period, newline].filter((value) => value >= 0);
  const end = candidates.length ? Math.min(...candidates) + 1 : text.length;
  return cleanText(text.slice(start, end)).slice(0, CAPTURE_INPUT_LIMITS.maximumSourceContextLength);
}

function candidateMatches(text) {
  const matches = [];
  const patterns = [
    /[`“"]([^`”"]{2,120})[`”"]/gu,
    /\b[A-Z][A-Z0-9]{2,12}\b/gu,
    /\b[\p{L}]+(?:-[\p{L}]+)+\b/gu,
    /\b[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,4}\b/gu,
    /\b[\p{L}]{9,}\b/gu
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const term = boundedTerm(match[1] ?? match[0]);
      if (term) matches.push({ term, index: match.index ?? 0 });
    }
  }
  return matches;
}

export function extractPassageCandidates(raw) {
  const text = cleanText(raw);
  if (new TextEncoder().encode(text).byteLength > 10_000_000) throw new Error("Passage text exceeds the 10 MB decoded-text limit.");
  if (!text) return [];
  const seen = new Set();
  const candidates = [];
  for (const match of candidateMatches(text).sort((a, b) => a.index - b.index || a.term.localeCompare(b.term))) {
    const normalized = normalizeLabel(match.term);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    candidates.push({ term: match.term, sourceContext: sentenceFor(text, match.index) || null });
    if (candidates.length >= CAPTURE_INPUT_LIMITS.maximumPassageCandidates) break;
  }
  return candidates;
}

function collectStructuredTerms(value, result, depth = 0) {
  if (depth > 10 || result.length >= CAPTURE_INPUT_LIMITS.maximumTerms || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) collectStructuredTerms(item, result, depth + 1);
    return;
  }
  if (typeof value === "string") {
    result.push(value);
    return;
  }
  if (typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (CAPTURE_KEYS.has(key) && typeof item === "string") result.push(item);
    else if (depth < 3 && (Array.isArray(item) || item && typeof item === "object")) collectStructuredTerms(item, result, depth + 1);
    if (result.length >= CAPTURE_INPUT_LIMITS.maximumTerms) break;
  }
}

function parseCsv(raw) {
  const rows = []; let row = [], cell = "", quoted = false;
  const text = cleanText(raw);
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '"') { if (quoted && text[index + 1] === '"') { cell += '"'; index++; } else quoted = !quoted; }
    else if (!quoted && (character === "," || character === "\n")) { row.push(cell.trim()); cell = ""; if (character === "\n") { rows.push(row); row = []; } }
    else cell += character;
  }
  if (quoted) throw new Error("CSV capture contains an unclosed quoted field.");
  row.push(cell.trim()); rows.push(row);
  if (!text) return [];
  const headers = rows[0].map((value) => normalizeLabel(value));
  const preferred = ["term", "label", "canonical label", "canonicalLabel", "name"].map(normalizeLabel);
  const index = headers.findIndex((header) => preferred.includes(header));
  return uniqueTerms((index >= 0 ? rows.slice(1).map((row) => row[index]) : rows.map((row) => row[0])));
}

function parseMarkdown(raw) {
  return uniqueTerms(cleanText(raw).split("\n").map((line) => line
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/^\s*[-*+]\s+/, "")
    .replace(/^\s*\d+[.)]\s+/, "")
    .trim()).filter(Boolean));
}

function parseJsonLines(raw) {
  const values = [];
  for (const line of cleanText(raw).split("\n").map((item) => item.trim()).filter(Boolean)) {
    const parsed = JSON.parse(line);
    if (typeof parsed?.schemaVersion === "string" && /^context-lexicon\.(?:definition-result|question-result|capture)\//.test(parsed.schemaVersion)) throw new Error("Versioned capture/result documents must be imported as one JSON document, not JSON Lines vocabulary.");
    collectStructuredTerms(parsed, values);
  }
  return uniqueTerms(values);
}

export function classifyCapturePayload(raw, { filename = "", mimeType = "" } = {}) {
  const text = cleanText(raw);
  if (new TextEncoder().encode(text).byteLength > 25_000_000) throw new Error("Capture/result input exceeds the 25 MB decoded-text limit.");
  const lower = filename.toLowerCase();
  const looksJson = lower.endsWith(".json") || lower.endsWith(".jsonl") || /json/i.test(mimeType) || /^[\[{]/.test(text);
  if (looksJson) {
    if (lower.endsWith(".jsonl")) return { kind: "terms", terms: parseJsonLines(text), inputMode: "structured-import-reference" };
    const parsed = JSON.parse(text);
    if (typeof parsed?.schemaVersion === "string" && parsed.schemaVersion.startsWith("context-lexicon.definition-result/")) return { kind: "definition-result", value: parsed };
    if (typeof parsed?.schemaVersion === "string" && parsed.schemaVersion.startsWith("context-lexicon.question-result/")) return { kind: "question-result", value: parsed };
    if (parsed?.schemaVersion === CAPTURE_SCHEMA) return { kind: "capture-contract", value: parsed };
    if (typeof parsed?.schemaVersion === "string" && parsed.schemaVersion.startsWith("context-lexicon.capture/")) throw new Error("Unsupported capture schema version.");
    const values = [];
    collectStructuredTerms(parsed, values);
    return { kind: "terms", terms: uniqueTerms(values), inputMode: "structured-import-reference" };
  }
  if (lower.endsWith(".csv") || /csv/i.test(mimeType)) return { kind: "terms", terms: parseCsv(text), inputMode: "structured-import-reference" };
  if (lower.endsWith(".md") || lower.endsWith(".markdown") || /markdown/i.test(mimeType)) return { kind: "terms", terms: parseMarkdown(text), inputMode: "structured-import-reference" };
  return { kind: "terms", terms: splitCaptureTerms(text), inputMode: "terms" };
}
