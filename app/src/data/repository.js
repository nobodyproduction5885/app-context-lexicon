import { PracticeRepository } from "./practiceRepository.js";
import { ProgressRepository } from "./progressRepository.js";
import { ContextRepository } from "./contextRepository.js";
import { isPersonalInfusion, isPersonalScaffold } from "../domain/personalization.js";
import { CurationRepository, portableCurationAudit, requireCurationCompatibility } from "./curationRepository.js";
import { CURATION_STORES } from "../domain/curationContracts.js";
import { BrowserDatabase, STORE_NAMES } from "./db.js";
import { ALL_TRANSACTIONAL_STORES, isFoundationSetting, deriveGlossaryIndexes } from "./storeCatalog.js";
import { requireSafePersonalImpact, analyzePersonalImpactInTransaction } from "../domain/personalDataImpact.js";
import { DictionaryRepository } from "./dictionaryRepository.js";
import { LearningRepository } from "./learningRepository.js";
import { PersonalDataService } from "./personalBackup.js";
import { ResetService } from "./resetService.js";
import { createDemoData } from "./seed.js";
import { createId, nowIso } from "../domain/model.js";
import { normalizeLabel } from "../domain/normalize.js";
import { ImportIntegrityError, prepareImportCommit, structuredImportSource } from "../domain/importIntegrity.js";
import { CANONICAL_REVISION_SCHEMA_VERSION, computeCanonicalGraphRevision } from "../domain/duplicateAnalysis.js";
import { GENERATED_INFUSION_LIMITS, validateGeneratedInfusionRecord, validatePack } from "./packValidation.js";
import {
  isPlainJsonObject,
  projectCanonicalNode,
  sanitizeLegacyCanonicalJson,
  sanitizeLegacyLexicalFeatures,
  sanitizeLegacyMetadata,
  validateAndCopyCanonicalJson,
  validateCanonicalMetadata,
  validateLexicalFeatures,
  validateScaffoldRule
} from "../domain/canonicalValidation.js";

export { validatePack } from "./packValidation.js";

export const CANONICAL_NODE_MIGRATION_ID = "canonical-node-projection-v1";
const CANONICAL_NODE_MIGRATION_SETTING_ID = `migration:${CANONICAL_NODE_MIGRATION_ID}`;
export const PORTABLE_CANONICAL_MIGRATION_ID = "portable-canonical-sanitization-v2";
const PORTABLE_CANONICAL_MIGRATION_SETTING_ID = `migration:${PORTABLE_CANONICAL_MIGRATION_ID}`;
const PORTABLE_STORES = ["nodes", "edges", "scaffolds", "collections", "profiles", "sources", "generatedInfusions", ...CURATION_STORES];
const MIGRATION_STORES = [...PORTABLE_STORES, "settings"];

export class CanonicalMutationError extends Error {
  constructor(message, { code = "INVALID_CANONICAL_MUTATION", details = [] } = {}) {
    super(message);
    this.name = "CanonicalMutationError";
    this.code = code;
    this.details = details.slice(0, 25);
  }
}

function jsonValueEqual(left, right) {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Reflect.ownKeys(left);
  const rightKeys = Reflect.ownKeys(right);
  if (leftKeys.length !== rightKeys.length || leftKeys.some((key) => !rightKeys.includes(key))) return false;
  return leftKeys.every((key) => jsonValueEqual(left[key], right[key]));
}

function migrateLegacyNode(node) {
  return projectCanonicalNode(node);
}

function sanitizeLegacyRecord(storeName, record, stats) {
  const id = String(record?.id ?? "unknown");
  if (storeName === "sources") {
    const { rawContent, ...portable } = record ?? {};
    const sanitized = sanitizeLegacyCanonicalJson(portable, { path: `${storeName}.${id}`, stats }).value ?? {};
    sanitized.metadata = sanitizeLegacyMetadata(record?.metadata ?? {}, { path: `${storeName}.${id}.metadata`, stats }).value;
    if (Object.hasOwn(record ?? {}, "rawContent")) sanitized.rawContent = rawContent;
    return sanitized;
  }
  const source = storeName === "nodes" ? projectCanonicalNode(record) : record;
  const sanitized = sanitizeLegacyCanonicalJson(source, { path: `${storeName}.${id}`, stats }).value ?? {};
  if (["nodes", "edges", "scaffolds", "collections"].includes(storeName)) {
    sanitized.metadata = sanitizeLegacyMetadata(record?.metadata ?? {}, { path: `${storeName}.${id}.metadata`, stats }).value;
  }
  if (storeName === "nodes") {
    sanitized.features = sanitizeLegacyLexicalFeatures(record?.canonicalLabel ?? "", record?.features ?? {}, {
      path: `${storeName}.${id}.features`, stats
    }).value;
  }
  if (storeName === "scaffolds" && Object.hasOwn(record ?? {}, "rule")) {
    sanitized.rule = sanitizeLegacyCanonicalJson(record.rule, { path: `${storeName}.${id}.rule`, stats }).value;
  }
  return sanitized;
}

function recordGeneratedInfusionMigrationIssue(stats, record, code) {
  stats.droppedGeneratedInfusions = (stats.droppedGeneratedInfusions ?? 0) + 1;
  stats.generatedInfusionIssues ??= [];
  if (stats.generatedInfusionIssues.length < 25) {
    stats.generatedInfusionIssues.push({
      id: String(record?.id ?? "unknown").slice(0, 128),
      code
    });
  }
}

function sanitizeLegacyGeneratedInfusion(record, stats) {
  if (!isPlainJsonObject(record)) {
    recordGeneratedInfusionMigrationIssue(stats, record, "INVALID_RECORD");
    return null;
  }
  if (Object.hasOwn(record, "output") && record.output !== undefined
    && (typeof record.output !== "string" || record.output.length > GENERATED_INFUSION_LIMITS.maxOutputLength)) {
    recordGeneratedInfusionMigrationIssue(stats, record, "INVALID_OUTPUT");
    return null;
  }
  if (Object.hasOwn(record, "selected") && record.selected !== undefined && !Array.isArray(record.selected)) {
    recordGeneratedInfusionMigrationIssue(stats, record, "INVALID_SELECTED");
    return null;
  }
  const sanitized = sanitizeLegacyCanonicalJson(record, {
    path: `generatedInfusions.${String(record.id ?? "unknown").slice(0, 128)}`,
    stats
  }).value;
  if (!isPlainJsonObject(sanitized)) {
    recordGeneratedInfusionMigrationIssue(stats, record, "INVALID_RECORD");
    return null;
  }
  sanitized.output ??= "";
  sanitized.selected ??= [];
  if (Array.isArray(sanitized.selected)) {
    sanitized.selected = sanitized.selected.filter((entry) => {
      if (isPlainJsonObject(entry)) return true;
      stats.removedValues = (stats.removedValues ?? 0) + 1;
      stats.generatedInfusionSelectedEntriesRemoved = (stats.generatedInfusionSelectedEntriesRemoved ?? 0) + 1;
      return false;
    });
  }
  try {
    return validateGeneratedInfusionRecord(sanitized);
  } catch (error) {
    const code = error.path?.endsWith(".manifest.schemaVersion") ? "INVALID_MANIFEST_SCHEMA"
      : error.path?.endsWith(".createdAt") ? "INVALID_TIMESTAMP"
        : error.path?.endsWith(".id") ? "INVALID_ID"
          : "INVALID_DERIVED_RECORD";
    recordGeneratedInfusionMigrationIssue(stats, record, code);
    return null;
  }
}

function copyPortableRecords(records, path) {
  return validateAndCopyCanonicalJson(records ?? [], { path });
}

export function projectPortableSnapshot(snapshot, {
  exportedAt = nowIso(),
  appVersion = "0.1.0",
  includePersonalContext = false
} = {}) {
  const curation = CURATION_STORES.some(store => snapshot[store]?.length) || snapshot.edges?.some(edge => edge.status === "retired") || PORTABLE_STORES.some(store => snapshot[store]?.some(record => record.canonicalResolution));
  return {
    schemaVersion: curation ? "context-lexicon.pack/2.0" : "context-lexicon.pack/1.0",
    exportedAt,
    appVersion,
    nodes: copyPortableRecords((snapshot.nodes ?? []).map((node) => projectCanonicalNode(node)), "nodes"),
    edges: copyPortableRecords(snapshot.edges, "edges"),
    scaffolds: copyPortableRecords((snapshot.scaffolds ?? []).filter(r => includePersonalContext || !isPersonalScaffold(r)), "scaffolds"),
    collections: copyPortableRecords(snapshot.collections, "collections"),
    profiles: copyPortableRecords(snapshot.profiles, "profiles"),
    sources: copyPortableRecords((snapshot.sources ?? []).map(({ rawContent: _rawContent, ...source }) => source), "sources"),
    generatedInfusions: copyPortableRecords((snapshot.generatedInfusions ?? []).filter(r => includePersonalContext || !isPersonalInfusion(r)), "generatedInfusions"),
    ...(curation ? Object.fromEntries(CURATION_STORES.map(store => [store, copyPortableRecords(store === "curationHistory" ? snapshot[store]?.map(portableCurationAudit) : snapshot[store], store)])) : {})
  };
}

function canonicalPortablePack(snapshot, options = {}) {
  const { validation: _validation, ...canonical } = validatePack(projectPortableSnapshot(snapshot, options));
  return canonical;
}

function ruleReferencesNode(rule, nodeId) {
  if (!rule || typeof rule !== "object") return false;
  if (rule.op === "relatedTo" && rule.nodeId === nodeId) return true;
  if (Array.isArray(rule.rules) && rule.rules.some((child) => ruleReferencesNode(child, nodeId))) return true;
  return ruleReferencesNode(rule.rule, nodeId);
}

function assertUnique(values, path) {
  if (!Array.isArray(values)) return;
  const seen = new Set();
  for (const [index, value] of values.entries()) {
    if (seen.has(value)) throw new CanonicalMutationError(`${path}[${index}] duplicates “${value}”.`, { code: "DUPLICATE_REFERENCE" });
    seen.add(value);
  }
}

export class LexiconRepository {
  constructor(database = new BrowserDatabase()) {
    this.database = database;
    this.packRecoverySnapshot = null;
    this.dictionary = new DictionaryRepository(database);
    this.practice = new PracticeRepository(database);
    this.progress = new ProgressRepository(database);
    this.curation = new CurationRepository(database);
    this.learning = new LearningRepository(database);
    this.personal = new PersonalDataService(database);
    this.resets = new ResetService(database, { onCommitted: scope => {
      if (scope === "reset-entire-application") { this.packRecoverySnapshot = null; this.personal.personalRecoverySnapshot = null; this.curation.discardRecovery(); }
    } });
  }

  async initialize() {
    await this.database.open();
    if (await this.database.count("nodes") === 0 && !await this.database.get("settings", "app")) await this.seedDemo();
    await this.migrateCanonicalNodes();
    await this.migratePortableCanonicalState();
    await this.database.initializeFoundation?.();
    return this;
  }

  async migrateCanonicalNodes() {
    return this.database.runTransaction(["nodes", "settings"], async (tx) => {
      const nodes = await tx.getAll("nodes");
      const existingMarker = await tx.get("settings", CANONICAL_NODE_MIGRATION_SETTING_ID);
      const counts = { scanned: nodes.length, rewritten: 0 };
      for (const node of nodes) {
        const projected = migrateLegacyNode(node);
        if (!jsonValueEqual(node, projected)) {
          await tx.put("nodes", projected);
          counts.rewritten += 1;
        }
      }
      if (!existingMarker || counts.rewritten > 0) {
        await tx.put("settings", {
          id: CANONICAL_NODE_MIGRATION_SETTING_ID,
          migrationId: CANONICAL_NODE_MIGRATION_ID,
          version: 1,
          counts
        });
      }
      return counts;
    });
  }

  async migratePortableCanonicalState() {
    return this.database.runTransaction(MIGRATION_STORES, async (tx) => {
      const snapshot = Object.fromEntries(await Promise.all(PORTABLE_STORES.map(async (storeName) => [storeName, await tx.getAll(storeName)])));
      const existingMarker = await tx.get("settings", PORTABLE_CANONICAL_MIGRATION_SETTING_ID);
      const counts = {
        scanned: 0,
        rewritten: 0,
        removedValues: 0,
        regeneratedFeatures: 0,
        droppedGeneratedInfusions: 0,
        generatedInfusionSelectedEntriesRemoved: 0,
        generatedInfusionIssues: [],
        byStore: Object.fromEntries(PORTABLE_STORES.map((storeName) => [storeName, { scanned: 0, rewritten: 0, removed: 0 }]))
      };
      const sanitized = {};
      for (const storeName of PORTABLE_STORES) {
        sanitized[storeName] = [];
        for (const record of snapshot[storeName]) {
          counts.scanned += 1;
          counts.byStore[storeName].scanned += 1;
          const next = storeName === "generatedInfusions"
            ? sanitizeLegacyGeneratedInfusion(record, counts)
            : sanitizeLegacyRecord(storeName, record, counts);
          if (next) sanitized[storeName].push(next);
        }
      }
      let validated;
      try {
        validated = validatePack(projectPortableSnapshot(sanitized));
      } catch (error) {
        throw new CanonicalMutationError("Legacy portable-state migration was aborted because a canonical record cannot be repaired safely.", {
          code: "PORTABLE_MIGRATION_ABORTED",
          details: [{ path: error.path ?? null, code: error.name ?? "INVALID_LEGACY_RECORD" }]
        });
      }
      const finalRecords = Object.fromEntries(PORTABLE_STORES.map((storeName) => [storeName, CURATION_STORES.includes(storeName) ? snapshot[storeName] : validated[storeName] ?? []]));
      const sourceRawContent = new Map(snapshot.sources
        .filter((source) => Object.hasOwn(source, "rawContent"))
        .map((source) => [typeof source.id === "string" ? source.id.trim() : source.id, source.rawContent]));
      finalRecords.sources = finalRecords.sources.map((source) => sourceRawContent.has(source.id)
        ? { ...source, rawContent: sourceRawContent.get(source.id) }
        : source);
      for (const storeName of PORTABLE_STORES) {
        const originalById = new Map(snapshot[storeName].map((record) => [record.id, record]));
        const finalById = new Map(finalRecords[storeName].map((record) => [record.id, record]));
        for (const record of snapshot[storeName]) {
          if (!finalById.has(record.id)) {
            await tx.delete(storeName, record.id);
            counts.rewritten += 1;
            counts.byStore[storeName].rewritten += 1;
            counts.byStore[storeName].removed += 1;
          }
        }
        for (const record of finalRecords[storeName]) {
          if (!jsonValueEqual(originalById.get(record.id), record)) {
            await tx.put(storeName, record);
            counts.rewritten += 1;
            counts.byStore[storeName].rewritten += 1;
          }
        }
      }
      if (!existingMarker || counts.rewritten > 0) {
        await tx.put("settings", {
          id: PORTABLE_CANONICAL_MIGRATION_SETTING_ID,
          migrationId: PORTABLE_CANONICAL_MIGRATION_ID,
          version: 2,
          counts
        });
      }
      return counts;
    });
  }

  async seedDemo() {
    const data = createDemoData();
    for (const [storeName, values] of Object.entries(data)) await this.database.bulkPut(storeName, values);
  }

  async getSnapshot({ includePersonalContext = false } = {}) {
    this.context ??= new ContextRepository(this.database);
    const entries = await Promise.all(STORE_NAMES.map(async (storeName) => [storeName, await this.database.getAll(storeName)]));
    const snapshot = Object.fromEntries(entries);
    snapshot.settings = snapshot.settings.filter((record) => !isFoundationSetting(record));
    snapshot.nodes = snapshot.nodes.map((node) => migrateLegacyNode(node));
    snapshot.curationHistory = snapshot.curationHistory.map(portableCurationAudit);
    if (!includePersonalContext) { snapshot.scaffolds = snapshot.scaffolds.filter(r => !isPersonalScaffold(r)); snapshot.generatedInfusions = snapshot.generatedInfusions.filter(r => !isPersonalInfusion(r)); }
    return snapshot;
  }

  async validateTransactionSnapshot(tx, replacements = {}) {
    const snapshot = Object.fromEntries(await Promise.all(PORTABLE_STORES.map(async (storeName) => [storeName, await tx.getAll(storeName)])));
    for (const [storeName, records] of Object.entries(replacements)) snapshot[storeName] = records;
    return validatePack(projectPortableSnapshot(snapshot, { includePersonalContext: true }), { allowPersonalContext: true });
  }

  async saveNode(node) {
    const timestamp = nowIso();
    return this.database.runTransaction([...PORTABLE_STORES, "glossaryEntries"], async (tx) => {
      if (node.id && await tx.get("canonicalRedirects", node.id)) throw new CanonicalMutationError("A retired canonical identity cannot be reused.", { code: "CURATION_RETIRED_ID" });
      const existing = node.id ? await tx.get("nodes", node.id) : null;
      const source = { ...(existing ?? {}), ...node };
      const canonicalLabel = source.canonicalLabel;
      const record = projectCanonicalNode(source, {
        id: source.id ?? createId("node"),
        normalizedLabel: normalizeLabel(canonicalLabel),
        status: source.status ?? "accepted",
        confidence: source.confidence ?? 0.72,
        tags: source.tags ?? [],
        features: validateLexicalFeatures(canonicalLabel ?? "", source.features ?? {}, { path: "node.features" }),
        metadata: validateCanonicalMetadata(source.metadata ?? {}, { path: "node.metadata" }),
        sourceIds: source.sourceIds ?? [],
        createdAt: source.createdAt ?? timestamp,
        updatedAt: timestamp
      });
      const nodes = (await tx.getAll("nodes")).filter((entry) => entry.id !== record.id);
      nodes.push(record);
      const validated = await this.validateTransactionSnapshot(tx, { nodes });
      const validatedRecord = validated.nodes.find((entry) => entry.id === record.id);
      await tx.put("nodes", validatedRecord);
      let cursor = null;
      do {
        const page = await tx.page("glossaryEntries", { index: "nodeLanguageKey", prefix: [validatedRecord.id], cursor, limit: 250 });
        for (const entry of page.records) if (entry.nodeId === validatedRecord.id) await tx.put("glossaryEntries", deriveGlossaryIndexes(entry, validatedRecord.canonicalLabel));
        cursor = page.nextCursor;
      } while (cursor);
      return validatedRecord;
    });
  }

  async deleteNode(nodeId) {
    await this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      const [nodes, edges, collections, scaffolds] = await Promise.all([
        tx.getAll("nodes"), tx.getAll("edges"), tx.getAll("collections"), tx.getAll("scaffolds")
      ]);
      const dependencies = scaffolds.filter((scaffold) => ruleReferencesNode(scaffold.rule, nodeId));
      if (dependencies.length) {
        throw new CanonicalMutationError("Node deletion is blocked because scaffold rules depend on it.", {
          code: "SCAFFOLD_RULE_DEPENDENCY",
          details: dependencies.map(({ id, name }) => ({ id, name }))
        });
      }
      const timestamp = nowIso();
      const nextNodes = nodes.filter((node) => node.id !== nodeId);
      await requireSafePersonalImpact(tx, nextNodes.map((node) => node.id), { operationId: "graph:delete-node" });
      await requireCurationCompatibility(tx, { nodes: nextNodes }, { deletingNodeId: nodeId });
      const nextEdges = edges.filter((entry) => entry.sourceNodeId !== nodeId && entry.targetNodeId !== nodeId);
      const nextCollections = collections.map((collection) => collection.memberNodeIds?.includes(nodeId) ? {
        ...collection, memberNodeIds: collection.memberNodeIds.filter((id) => id !== nodeId), updatedAt: timestamp
      } : collection);
      const nextScaffolds = scaffolds.map((scaffold) => scaffold.pinnedIncludes?.includes(nodeId) || scaffold.pinnedExcludes?.includes(nodeId) ? {
        ...scaffold,
        pinnedIncludes: (scaffold.pinnedIncludes ?? []).filter((id) => id !== nodeId),
        pinnedExcludes: (scaffold.pinnedExcludes ?? []).filter((id) => id !== nodeId),
        updatedAt: timestamp
      } : scaffold);
      await this.validateTransactionSnapshot(tx, { nodes: nextNodes, edges: nextEdges, collections: nextCollections, scaffolds: nextScaffolds });
      await tx.delete("nodes", nodeId);
      for (const edge of edges.filter((entry) => entry.sourceNodeId === nodeId || entry.targetNodeId === nodeId)) {
        await tx.delete("edges", edge.id);
      }
      for (const record of nextCollections.filter((entry) => collections.find((old) => old.id === entry.id)?.memberNodeIds?.includes(nodeId))) await tx.put("collections", record);
      for (const record of nextScaffolds.filter((entry) => {
        const old = scaffolds.find((item) => item.id === entry.id);
        return old?.pinnedIncludes?.includes(nodeId) || old?.pinnedExcludes?.includes(nodeId);
      })) await tx.put("scaffolds", record);
    });
  }

  async saveEdge(edge) {
    const timestamp = nowIso();
    return this.database.runTransaction(PORTABLE_STORES, async (tx) => {
      const existing = edge.id ? await tx.get("edges", edge.id) : null;
      const source = { ...(existing ?? {}), ...edge };
      const record = {
        ...source,
        id: source.id ?? createId("edge"), confidence: source.confidence ?? 0.72,
        weight: source.weight ?? 1, status: source.status ?? "accepted",
        sourceIds: source.sourceIds ?? [], metadata: validateCanonicalMetadata(source.metadata ?? {}, { path: "edge.metadata" }),
        createdAt: source.createdAt ?? timestamp, updatedAt: timestamp
      };
      const edges = (await tx.getAll("edges")).filter((entry) => entry.id !== record.id);
      edges.push(record);
      const validated = await this.validateTransactionSnapshot(tx, { edges });
      const validatedRecord = validated.edges.find((entry) => entry.id === record.id);
      await tx.put("edges", validatedRecord);
      return validatedRecord;
    });
  }

  async saveScaffold(scaffold) {
    const timestamp = nowIso();
    return this.database.runTransaction(PORTABLE_STORES, async (tx) => {
      const existing = scaffold.id ? await tx.get("scaffolds", scaffold.id) : null;
      if (existing?.canonicalResolution && isPersonalScaffold(existing)) throw new CanonicalMutationError("Curated learner scaffold history is immutable. Create a new learner scaffold to edit its rule or snapshot.", { code: "CURATION_IMMUTABLE_CONTEXT" });
      const source = { ...(existing ?? {}), ...scaffold };
      assertUnique(source.pinnedIncludes ?? [], "scaffold.pinnedIncludes");
      assertUnique(source.pinnedExcludes ?? [], "scaffold.pinnedExcludes");
      const overlap = (source.pinnedIncludes ?? []).filter((id) => (source.pinnedExcludes ?? []).includes(id));
      if (overlap.length) throw new CanonicalMutationError("A scaffold node cannot be both included and excluded.", { code: "OVERLAPPING_SCAFFOLD_PINS", details: overlap });
      const record = {
        ...source, id: source.id ?? createId("scaffold"), mode: source.mode ?? "live",
        rule: source.rule ?? { op: "all", rules: [] }, pinnedIncludes: source.pinnedIncludes ?? [], pinnedExcludes: source.pinnedExcludes ?? [],
        sourceIds: source.sourceIds ?? [], metadata: validateCanonicalMetadata(source.metadata ?? {}, { path: "scaffold.metadata" }),
        createdAt: source.createdAt ?? timestamp, updatedAt: timestamp
      };
      const scaffolds = (await tx.getAll("scaffolds")).filter((entry) => entry.id !== record.id);
      scaffolds.push(record);
      const validated = await this.validateTransactionSnapshot(tx, { scaffolds });
      const validatedRecord = validated.scaffolds.find((entry) => entry.id === record.id);
      await tx.put("scaffolds", validatedRecord);
      return validatedRecord;
    });
  }

  async deleteScaffold(id) {
    await this.database.delete("scaffolds", id);
  }

  async saveCollection(collection) {
    const timestamp = nowIso();
    return this.database.runTransaction(PORTABLE_STORES, async (tx) => {
      const existing = collection.id ? await tx.get("collections", collection.id) : null;
      const source = { ...(existing ?? {}), ...collection };
      assertUnique(source.memberNodeIds ?? [], "collection.memberNodeIds");
      const record = {
        ...source, id: source.id ?? createId("collection"), memberNodeIds: source.memberNodeIds ?? [],
        sourceIds: source.sourceIds ?? [], metadata: validateCanonicalMetadata(source.metadata ?? {}, { path: "collection.metadata" }),
        createdAt: source.createdAt ?? timestamp, updatedAt: timestamp
      };
      const collections = (await tx.getAll("collections")).filter((entry) => entry.id !== record.id);
      collections.push(record);
      const validated = await this.validateTransactionSnapshot(tx, { collections });
      const validatedRecord = validated.collections.find((entry) => entry.id === record.id);
      await tx.put("collections", validatedRecord);
      return validatedRecord;
    });
  }

  async saveInfusion(infusion) {
    return this.database.runTransaction(PORTABLE_STORES, async (tx) => {
      const existing = infusion.id ? await tx.get("generatedInfusions", infusion.id) : null;
      if (existing?.canonicalResolution) throw new CanonicalMutationError("Curated infusion history is immutable. Save a new compilation.", { code: "CURATION_IMMUTABLE_INFUSION" });
      const record = validateGeneratedInfusionRecord({
        id: existing?.id ?? infusion.id ?? createId("infusion"),
        manifest: infusion.manifest,
        output: infusion.output,
        selected: infusion.selected,
        createdAt: existing?.createdAt ?? infusion.createdAt ?? nowIso()
      }, { allowLegacyDefaults: false });
      const generatedInfusions = (await tx.getAll("generatedInfusions")).filter((entry) => entry.id !== record.id);
      generatedInfusions.push(record);
      const validated = await this.validateTransactionSnapshot(tx, { generatedInfusions });
      const validatedRecord = validated.generatedInfusions.find((entry) => entry.id === record.id);
      await tx.put("generatedInfusions", validatedRecord);
      return validatedRecord;
    });
  }

  async updateReviewItem(item) {
    const record = { ...item, updatedAt: nowIso() };
    await this.database.put("reviewItems", record);
    return record;
  }

  async commitImport(analysis, decisionOverrides = {}) {
    if (!analysis?.draft) throw new Error("A staged import analysis is required.");
    const timestamp = nowIso();
    const sourceId = createId("source");
    const batchId = createId("import");
    const sourceMetadata = structuredImportSource(analysis.draft);
    const rawContent = String(analysis.draft.source?.raw ?? "");
    const contentHash = await hashText(rawContent);

    return this.database.runTransaction([...PORTABLE_STORES, "importBatches", "reviewItems"], async (tx) => {
      const [existingNodes, existingEdges, existingScaffolds, existingCollections, existingSources] = await Promise.all([
        tx.getAll("nodes"),
        tx.getAll("edges"),
        tx.getAll("scaffolds"),
        tx.getAll("collections"),
        tx.getAll("sources")
      ]);
      const revision = analysis.canonicalRevision;
      if (!revision) {
        throw new ImportIntegrityError("Import analysis revision evidence is required.", [{
          severity: "error",
          code: "MISSING_CANONICAL_REVISION",
          message: "This preview has no canonical graph revision. No import data was written; analyze the staged input again.",
          path: "analysis.canonicalRevision"
        }]);
      }
      let cleanRevision = null;
      try {
        cleanRevision = isPlainJsonObject(revision)
          ? validateAndCopyCanonicalJson(revision, { path: "analysis.canonicalRevision" })
          : null;
      } catch {
        cleanRevision = null;
      }
      const supportedRevision = cleanRevision?.schemaVersion === CANONICAL_REVISION_SCHEMA_VERSION
        && cleanRevision.includesEdges === true
        && typeof cleanRevision.value === "string"
        && /^canonical-graph-v1:\d+:\d+:[0-9a-f]{8}$/.test(cleanRevision.value);
      if (!supportedRevision) {
        throw new ImportIntegrityError("Import analysis revision evidence is unsupported.", [{
          severity: "error",
          code: "UNSUPPORTED_CANONICAL_REVISION",
          message: "This preview does not contain a supported node-and-edge revision. No import data was written; analyze the staged input again.",
          path: "analysis.canonicalRevision"
        }]);
      }
      const currentRevision = computeCanonicalGraphRevision(existingNodes, existingEdges);
      if (currentRevision !== cleanRevision.value) {
        throw new ImportIntegrityError("Import analysis is stale. Analyze the staged import again before committing.", [{
          severity: "error",
          code: "STALE_IMPORT_ANALYSIS",
          message: "The canonical graph changed after this preview. No import data was written; analyze again and review the decisions.",
          path: "analysis.canonicalRevision"
        }]);
      }
      const plan = prepareImportCommit({
        analysis,
        decisionOverrides,
        existingNodes,
        existingEdges,
        sourceId,
        batchId,
        timestamp
      });
      const source = {
        id: sourceId,
        kind: sourceMetadata.kind,
        title: sourceMetadata.title ?? `Import ${new Date(timestamp).toLocaleString()}`,
        provider: sourceMetadata.provider,
        model: sourceMetadata.model,
        capturedAt: sourceMetadata.capturedAt ?? analysis.draft.source?.capturedAt ?? timestamp,
        metadata: sourceMetadata.metadata,
        rawContent,
        contentHash,
        createdAt: timestamp
      };
      const batch = {
        id: batchId,
        sourceId,
        format: analysis.draft.format,
        status: "committed",
        summary: plan.summary,
        diagnostics: [...analysis.draft.diagnostics, ...plan.diagnostics],
        createdAt: timestamp
      };
      const replaceById = (existing, updates, creations) => {
        const replacements = new Map([...updates, ...creations].map((record) => [record.id, record]));
        return [...existing.filter((record) => !replacements.has(record.id)), ...replacements.values()];
      };
      await this.validateTransactionSnapshot(tx, {
        nodes: replaceById(existingNodes, plan.reusedNodeUpdates, plan.nodesToCreate),
        edges: replaceById(existingEdges, plan.reusedEdgeUpdates, plan.edgesToCreate),
        scaffolds: [...existingScaffolds, ...plan.scaffoldsToCreate],
        collections: [...existingCollections, ...plan.collectionsToCreate],
        sources: [...existingSources, source]
      });
      await tx.put("sources", source);
      for (const record of plan.reusedNodeUpdates) await tx.put("nodes", record);
      for (const record of plan.nodesToCreate) await tx.put("nodes", record);
      for (const record of plan.reusedEdgeUpdates) await tx.put("edges", record);
      for (const record of plan.edgesToCreate) await tx.put("edges", record);
      for (const record of plan.scaffoldsToCreate) await tx.put("scaffolds", record);
      for (const record of plan.collectionsToCreate) await tx.put("collections", record);
      for (const record of plan.reviewItems) await tx.put("reviewItems", record);
      await tx.put("importBatches", batch);
      return batch;
    });
  }

  async exportPack() {
    const snapshot = await this.getSnapshot();
    return canonicalPortablePack(snapshot);
  }


  async graphSnapshotInTransaction(tx) {
    const snapshot = Object.fromEntries(await Promise.all(STORE_NAMES.map(async (name) => [name, await tx.getAll(name)])));
    snapshot.settings = snapshot.settings.filter((record) => !isFoundationSetting(record));
    snapshot.scaffolds = snapshot.scaffolds.filter(r => !isPersonalScaffold(r));
    snapshot.generatedInfusions = snapshot.generatedInfusions.filter(r => !isPersonalInfusion(r));
    return snapshot;
  }
  async clearGraphInTransaction(tx) {
    for (const name of STORE_NAMES) {
      if (name === "settings") {
        for (const setting of await tx.getAll("settings")) if (!isFoundationSetting(setting)) await tx.delete("settings", setting.id);
      } else if (["scaffolds", "generatedInfusions"].includes(name)) {
        for (const record of await tx.getAll(name)) if (!(name === "scaffolds" ? isPersonalScaffold(record) : isPersonalInfusion(record))) await tx.delete(name, record.id);
      } else await tx.clear(name);
    }
  }
  async analyzeGraphReplacementImpact(pack, options = {}) {
    const validated = validatePack(pack);
    return this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      await requireCurationCompatibility(tx, validated);
      return analyzePersonalImpactInTransaction(tx, validated.nodes.map((node) => node.id), options);
    }, { mode: "readonly" });
  }
  async replaceFromPack(pack) {
    const validated = validatePack(pack);
    let recoverySnapshot;
    await this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      await requireSafePersonalImpact(tx, validated.nodes.map((node) => node.id), { operationId: "graph:replace-pack" });
      await requireCurationCompatibility(tx, validated);
      recoverySnapshot = await this.graphSnapshotInTransaction(tx);
      const privateAudits = new Map(recoverySnapshot.curationHistory.map(record => [record.id, record]));
      await this.clearGraphInTransaction(tx);
      for (const storeName of PORTABLE_STORES) {
        for (const record of validated[storeName] ?? []) await tx.put(storeName, storeName === "curationHistory" ? privateAudits.get(record.id) ?? record : record);
      }
      await tx.put("settings", { id: "app", importedPackAt: nowIso(), importedSchemaVersion: validated.schemaVersion, seeded: false });
    });
    this.packRecoverySnapshot = recoverySnapshot;
    return { validation: validated.validation, recoveryAvailable: true };
  }
  async restoreLastPackRecovery() {
    if (!this.packRecoverySnapshot) throw new Error("No in-memory pack recovery snapshot is available.");
    const recovery = this.packRecoverySnapshot;
    await this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      await requireSafePersonalImpact(tx, recovery.nodes.map((node) => node.id), { operationId: "graph:restore-pack-recovery" });
      await requireCurationCompatibility(tx, recovery);
      await this.clearGraphInTransaction(tx);
      for (const storeName of STORE_NAMES) {
        for (const record of recovery[storeName] ?? []) await tx.put(storeName, record);
      }
    });
    this.packRecoverySnapshot = null;
  }
  discardPackRecovery() { this.packRecoverySnapshot = null; }
  async resetDemo() {
    const data = createDemoData();
    await this.database.runTransaction(ALL_TRANSACTIONAL_STORES, async (tx) => {
      await requireSafePersonalImpact(tx, data.nodes.map((node) => node.id), { operationId: "graph:restore-demonstration" });
      await requireCurationCompatibility(tx, data);
      await this.clearGraphInTransaction(tx);
      for (const [storeName, records] of Object.entries(data)) {
        for (const record of records) await tx.put(storeName, record);
      }
    });
  }

}

async function hashText(text) {
  const data = new TextEncoder().encode(String(text ?? ""));
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", data);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  let hash = 2166136261;
  for (const byte of data) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a-${(hash >>> 0).toString(16)}`;
}
