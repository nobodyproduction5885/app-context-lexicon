import { shortestDistances } from "./graph.js";
import { normalizeLabel } from "./normalize.js";
import { canonicalJson } from "./dictionaryValidation.js";
import { contextRevision, freshnessLabel, isPersonalScaffold } from "./personalization.js";
import { PRACTICE_SCORING_VERSION } from "./practiceScoring.js";
import { graphRevision } from "./graph.js";

function getField(object, path) {
  return String(path ?? "")
    .split(".")
    .filter(Boolean)
    .reduce((value, key) => value?.[key], object);
}

function compare(left, comparator, right) {
  switch (comparator) {
    case "eq": return left === right;
    case "neq": return left !== right;
    case "gt": return Number(left) > Number(right);
    case "gte": return Number(left) >= Number(right);
    case "lt": return Number(left) < Number(right);
    case "lte": return Number(left) <= Number(right);
    case "includes": return Array.isArray(left)
      ? left.map(normalizeLabel).includes(normalizeLabel(right))
      : normalizeLabel(left).includes(normalizeLabel(right));
    case "startsWith": return normalizeLabel(left).startsWith(normalizeLabel(right));
    case "endsWith": return normalizeLabel(left).endsWith(normalizeLabel(right));
    case "in": return Array.isArray(right) && right.includes(left);
    default: return false;
  }
}

function finiteNumber(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

export function evaluateRule(rule, node, context) {
  if (!rule || typeof rule !== "object") return true;
  switch (rule.op) {
    case "all": {
      const values = (rule.rules ?? []).map(child => evaluateRule(child, node, context));
      return values.includes(false) ? false : values.includes(null) ? null : true;
    }
    case "any": {
      const values = (rule.rules ?? []).map(child => evaluateRule(child, node, context));
      return values.includes(true) ? true : values.includes(null) ? null : false;
    }
    case "not": {
      const value = evaluateRule(rule.rule, node, context);
      return value === null ? null : !value;
    }
    case "compare": {
      if (/^(learning|glossary)\./.test(rule.field)) {
        const entry = context.learnerEntries?.get(node.id);
        let value = getField(entry, rule.field);
        if (rule.field === "learning.freshness") value = entry?.learning ? freshnessLabel(entry.learning, context.learnerContext?.evaluatedAt).toLowerCase() : undefined;
        if (["learning.lastPracticedAt", "learning.nextPracticeAt"].includes(rule.field) && ["gt", "gte", "lt", "lte"].includes(rule.comparator)) {
          return value == null ? null : Number.isFinite(Date.parse(value)) && Number.isFinite(Date.parse(rule.value)) && compare(Date.parse(value), rule.comparator, Date.parse(rule.value));
        }
        // Missing personal state cannot accidentally satisfy neq/not predicates.
        return value === undefined || value === null ? null : compare(value, rule.comparator, rule.value);
      }
      return compare(getField(node, rule.field), rule.comparator, rule.value);
    }
    case "tag": return (node.tags ?? []).map(normalizeLabel).includes(normalizeLabel(rule.value));
    case "relatedTo": {
      const requestedDepth = finiteNumber(rule.maxDepth, 2);
      const maxDepth = Number.isInteger(requestedDepth) && requestedDepth >= 0 && requestedDepth <= 64
        ? requestedDepth
        : 2;
      const minimumConfidence = finiteNumber(rule.minimumConfidence, 0);
      const relationTypesMode = rule.relationTypes === undefined
        ? "unrestricted-omitted"
        : rule.relationTypes === null
          ? "unrestricted-null"
          : rule.relationTypes.length === 0
            ? "none"
            : "selected";
      const relationTypes = rule.relationTypes === null || rule.relationTypes === undefined
        ? null
        : [...new Set(rule.relationTypes)].map(String).sort();
      const cacheKey = JSON.stringify({
        nodeId: rule.nodeId,
        maxDepth,
        minimumConfidence,
        relationTypesMode,
        relationTypes
      });
      if (!context.distanceCache.has(cacheKey)) {
        context.distanceCache.set(cacheKey, shortestDistances(
          context.nodes,
          context.edges,
          [rule.nodeId],
          {
            maxDepth,
            relationTypes,
            minimumConfidence
          }
        ));
      }
      const distance = context.distanceCache.get(cacheKey).get(node.id);
      return Number.isFinite(distance) && distance <= maxDepth;
    }
    default: return false;
  }
}

export function evaluateScaffold(scaffold, nodes, edges, learnerContext = null) {
  if (isPersonalScaffold(scaffold) && (!learnerContext?.learnerProfileId || learnerContext.scoringVersion !== PRACTICE_SCORING_VERSION
    || scaffold.learnerContext && (scaffold.learnerContext.learnerProfileId !== learnerContext.learnerProfileId || scaffold.learnerContext.scoringVersion !== learnerContext.scoringVersion))) return [];
  if (scaffold.mode === "snapshot" && scaffold.savedSnapshot?.learnerDependent) {
    const ids = new Set(scaffold.savedSnapshot.memberNodeIds);
    return nodes.filter(n => n.status !== "rejected" && ids.has(n.id));
  }
  const context = { nodes, edges, distanceCache: new Map(), learnerContext, learnerEntries: new Map((learnerContext?.entries ?? []).map(e => [e.nodeId, e])) };
  const pinnedIncludes = new Set(scaffold.pinnedIncludes ?? []);
  const pinnedExcludes = new Set(scaffold.pinnedExcludes ?? []);

  return nodes.filter((node) => {
    if (pinnedExcludes.has(node.id)) return false;
    if (pinnedIncludes.has(node.id)) return true;
    return evaluateRule(scaffold.rule ?? { op: "all", rules: [] }, node, context) === true;
  });
}

export function scaffoldCacheIdentity(scaffold, nodes, edges, learnerContext = null) {
  return canonicalJson({ schemaVersion: "context-lexicon.scaffold-cache/2.0", scaffold,
    graphRevision: graphRevision(nodes, edges), learner: isPersonalScaffold(scaffold) && learnerContext ? contextRevision(learnerContext) : null });
}

export function simpleFiltersToRule(filters = {}, nodes = []) {
  const rules = [];
  const numberRule = (field, value) => {
    if (value !== "" && value !== null && value !== undefined) {
      rules.push({ op: "compare", field, comparator: "gte", value: Number(value) });
    }
  };

  numberRule("features.letterCount", filters.minimumLetters);
  numberRule("features.syllableCount", filters.minimumSyllables);
  numberRule("features.technicality", filters.minimumTechnicality);
  numberRule("features.rarity", filters.minimumRarity);
  numberRule("features.specificity", filters.minimumSpecificity);

  if (filters.labelContains) {
    rules.push({ op: "compare", field: "canonicalLabel", comparator: "includes", value: filters.labelContains });
  }
  if (filters.prefix) {
    rules.push({ op: "compare", field: "features.prefixes", comparator: "includes", value: filters.prefix.replace(/-$/, "") });
  }
  if (filters.suffix) {
    rules.push({ op: "compare", field: "features.suffixes", comparator: "includes", value: filters.suffix.replace(/^-/, "") });
  }
  if (filters.tag) rules.push({ op: "tag", value: filters.tag });
  if (filters.kind) rules.push({ op: "compare", field: "kind", comparator: "eq", value: filters.kind });
  if (filters.relatedLabel) {
    const normalized = normalizeLabel(filters.relatedLabel);
    const target = nodes.find((node) => (node.normalizedLabel ?? normalizeLabel(node.canonicalLabel)) === normalized);
    if (target) {
      rules.push({
        op: "relatedTo",
        nodeId: target.id,
        maxDepth: Number(filters.maximumDepth ?? 2),
        relationTypes: filters.relationTypes ?? ["IN_DOMAIN", "IS_A", "SPECIALIZES", "RELATED_TO"]
      });
    }
  }

  return { op: "all", rules };
}

export function describeRule(rule, nodeLookup = new Map()) {
  if (!rule) return "No rules; matches all nodes.";
  switch (rule.op) {
    case "all": return (rule.rules ?? []).length
      ? (rule.rules ?? []).map((child) => describeRule(child, nodeLookup)).join(" AND ")
      : "No restrictions";
    case "any": return `(${(rule.rules ?? []).map((child) => describeRule(child, nodeLookup)).join(" OR ")})`;
    case "not": return `NOT ${describeRule(rule.rule, nodeLookup)}`;
    case "tag": return `tag includes “${rule.value}”`;
    case "compare": return `${rule.field} ${rule.comparator} ${JSON.stringify(rule.value)}`;
    case "relatedTo": {
      const base = `within ${rule.maxDepth ?? 2} graph steps of ${nodeLookup.get(rule.nodeId)?.canonicalLabel ?? rule.nodeId}`;
      if (rule.relationTypes === undefined) return `${base} across all active relationship types (filter omitted)`;
      if (rule.relationTypes === null) return `${base} across all active relationship types (null filter)`;
      if (rule.relationTypes.length === 0) return `${base} with no relationship types selected`;
      return `${base} via ${[...new Set(rule.relationTypes)].sort().join(", ")}`;
    }
    default: return "Unknown rule";
  }
}
