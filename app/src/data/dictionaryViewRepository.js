import { DictionaryRepository } from "./dictionaryRepository.js";
import { PAGE_DEFAULT_LIMIT, PAGE_MAXIMUM_LIMIT } from "./db.js";
import { normalizeLabel } from "../domain/normalize.js";
import { publicGlossary } from "../domain/dictionaryContracts.js";
import { inspectJson, fail, canonicalJson } from "../domain/dictionaryValidation.js";

const RECENT_MS = 30 * 24 * 60 * 60 * 1000;
const VIEW_STORES = ["glossaryEntries", "nodes", "definitionVersions", "learningStates", "captureItems", "definitionProposals"];
function recentEnough(value, now) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp <= now && now - timestamp <= RECENT_MS;
}
function filterOptions(raw = {}) {
  const value = inspectJson(raw);
  const strings = ["query", "letter", "language", "status", "personalTag", "canonicalTag", "kind", "evidenceStatus"];
  const booleans = ["favorite", "missingDefinition", "recentlyCaptured", "recentlyDefined", "repeatedEncounter", "unresolvedAmbiguity"];
  const allowed = new Set([...strings, ...booleans, "selfLevel", "cursor", "limit"]);
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !allowed.has(key))) fail("DICT_VALIDATION_FILTER", "Only declared Dictionary filters are supported.");
  const filters = {};
  for (const key of strings) {
    if (value[key] != null && (typeof value[key] !== "string" || value[key].length > 512)) fail("DICT_VALIDATION_FILTER", "Dictionary text filters must be bounded strings.");
    filters[key] = value[key] || null;
  }
  filters.query = normalizeLabel(filters.query ?? "");
  filters.letter = filters.letter?.toLowerCase() ?? null;
  if (filters.letter && !/^[a-z]$/.test(filters.letter)) fail("DICT_VALIDATION_FILTER", "Choose an A to Z browsing letter.");
  if (filters.status && !["active", "archived"].includes(filters.status)) fail("DICT_VALIDATION_FILTER", "Choose a supported entry status.");
  if (filters.evidenceStatus && filters.evidenceStatus !== "untested") fail("DICT_VALIDATION_FILTER", "Choose the available evidence status.");
  for (const key of booleans) {
    if (value[key] != null && typeof value[key] !== "boolean") fail("DICT_VALIDATION_FILTER", "Dictionary toggle filters must be boolean.");
    filters[key] = value[key] ?? null;
  }
  filters.selfLevel = value.selfLevel ?? null;
  if (filters.selfLevel !== null && (!Number.isInteger(filters.selfLevel) || filters.selfLevel < 0 || filters.selfLevel > 5)) fail("DICT_VALIDATION_SELF_LEVEL", "Familiarity must be 0 through 5.");
  const limit = value.limit ?? PAGE_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAXIMUM_LIMIT) fail("DICT_LIMIT_PAGE", "Dictionary page size must be from 1 to 250.");
  return { filters, limit, cursor: value.cursor ?? null };
}

export class DictionaryViewRepository {
  constructor(database, { clock = () => Date.now() } = {}) {
    this.database = database;
    this.clock = clock;
    this.dictionary = new DictionaryRepository(database);
  }

  async enrichEntry(entry, reader = this.database, { ambiguity = false } = {}) {
    const [node, definition, state, encounterCount, captures, history, unresolved] = await Promise.all([
      reader.get("nodes", entry.nodeId),
      entry.preferredDefinitionVersionId ? reader.get("definitionVersions", entry.preferredDefinitionVersionId) : null,
      reader.getByIndex("learningStates", "learnerNodeKey", ["learner:default", entry.nodeId]),
      reader.count("captureItems", "nodeId", entry.nodeId),
      reader.page("captureItems", { index: "nodePage", prefix: [entry.nodeId], direction: "prev", limit: 1 }),
      reader.page("definitionVersions", { index: "historyPage", prefix: [entry.id], direction: "prev", limit: 1 }),
      ambiguity ? Promise.all(["pending-review", "deferred", "repair-requested"].map((status) => reader.page("definitionProposals", {
        index: "ambiguityPage", lower: [entry.nodeId, status, 1], upper: [entry.nodeId, status, []], limit: 1
      }))) : []
    ]);
    return { entry: publicGlossary(entry), node, definition, learningState: state, encounterCount,
      lastEncounteredAt: captures.records[0]?.createdAt ?? null, lastDefinedAt: history.records[0]?.createdAt ?? null,
      unresolvedAmbiguity: unresolved.some((page) => page.records.length > 0) };
  }

  async getPage(raw = {}) {
    const { filters, limit, cursor } = filterOptions(raw);
    // Prefer selective indexed predicates. Every filter participates in cursor
    // identity, including joined fields, so continuations cannot change queries.
    const index = filters.personalTag ? "tagPage" : filters.favorite !== null ? "favoritePage" : filters.language ? "languagePage" : filters.status ? "statusPage" : "labelPage";
    const prefix = filters.personalTag ? [filters.personalTag] : filters.favorite !== null ? [filters.favorite ? 1 : 0] : filters.language ? [filters.language] : filters.status ? [filters.status] : [];
    const bounds = filters.letter ? { lower: [...prefix, filters.letter], upper: [...prefix, filters.letter + "\uffff", []] } : {};
    const query = canonicalJson({ viewVersion: 1, ...filters });
    const now = Number(this.clock());
    return this.database.runTransaction(VIEW_STORES, async (tx) => {
      const records = [];
      let nextCursor = cursor, scanned = 0;
      do {
        // Never fetch more entries than free output slots: joined filtering may
        // reject entries, but no matched record is consumed without being shown.
        const page = await tx.page("glossaryEntries", { index, prefix: prefix.length ? prefix : null, ...bounds,
          cursor: nextCursor, limit: Math.min(limit - records.length, PAGE_MAXIMUM_LIMIT - scanned), direction: "next", query });
        const candidates = page.records.filter((entry) => (!filters.language || entry.language === filters.language) && (!filters.status || entry.status === filters.status)
            && (!filters.personalTag || entry.personalTags.includes(filters.personalTag)) && (filters.favorite === null || entry.favorite === filters.favorite)
            && (!filters.query || entry.sortLabel.includes(filters.query)));
        scanned += page.visited;
        nextCursor = page.nextCursor;
        const enriched = await Promise.all(candidates.map((entry) => this.enrichEntry(entry, tx, { ambiguity: filters.unresolvedAmbiguity !== null })));
        records.push(...enriched.filter((item) => {
          const { entry, node, definition, learningState, encounterCount, lastEncounteredAt, lastDefinedAt, unresolvedAmbiguity } = item;
          if (!node || node.status === "rejected") return false;
          if (filters.kind && node.kind !== filters.kind) return false;
          if (filters.canonicalTag && !(node.tags ?? []).includes(filters.canonicalTag)) return false;
          if (filters.selfLevel !== null && learningState?.selfLevel !== filters.selfLevel) return false;
          if (filters.evidenceStatus && (learningState?.evidenceStatus ?? "untested") !== filters.evidenceStatus) return false;
          if (filters.missingDefinition !== null && !Boolean(definition) !== filters.missingDefinition) return false;
          if (filters.recentlyCaptured !== null && recentEnough(lastEncounteredAt, now) !== filters.recentlyCaptured) return false;
          if (filters.recentlyDefined !== null && recentEnough(lastDefinedAt, now) !== filters.recentlyDefined) return false;
          if (filters.repeatedEncounter !== null && (encounterCount >= 2) !== filters.repeatedEncounter) return false;
          if (filters.unresolvedAmbiguity !== null && unresolvedAmbiguity !== filters.unresolvedAmbiguity) return false;
          return true;
        }));
      } while (nextCursor && records.length < limit && scanned < PAGE_MAXIMUM_LIMIT);
      return { records, nextCursor, scanned, visited: scanned };
    }, { mode: "readonly" });
  }

  async getEntry(nodeId, language = null) {
    let entry = await this.dictionary.getGlossaryEntryByNode(nodeId, language || "en");
    if (!entry && !language) entry = (await this.database.page("glossaryEntries", { index: "nodeLanguageKey", prefix: [nodeId], limit: 1 })).records[0];
    if (!entry) return null;
    const detail = await this.enrichEntry(entry, this.database, { ambiguity: true });
    if (!detail.node || detail.node.status === "rejected") return null;
    const [history, activity] = await Promise.all([
      this.dictionary.getDefinitionHistory(entry.id, { limit: 100 }),
      this.database.page("activityEvents", { index: "nodePage", prefix: [nodeId], direction: "prev", limit: 50, query: JSON.stringify({ nodeId, detail: true }) })
    ]);
    return { ...detail, history: history.records, historyHasMore: Boolean(history.nextCursor), activity: activity.records };
  }
}
