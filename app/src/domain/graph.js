import { normalizeLabel } from "./normalize.js";

function finiteNumber(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function nonNegativeInteger(value, fallback, minimum = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(minimum, Math.floor(numeric));
}

function relationTypeSet(value) {
  if (value === null || value === undefined) return null;
  const values = value instanceof Set ? [...value] : Array.isArray(value) ? value : [value];
  return new Set(values.map((entry) => String(entry)).filter(Boolean));
}

function edgeConfidence(edge) {
  if (edge?.confidence === null || edge?.confidence === undefined) return 1;
  const numeric = Number(edge.confidence);
  return Number.isFinite(numeric) ? numeric : Number.NEGATIVE_INFINITY;
}

export function isActiveEdge(edge, options = {}) {
  if (!edge || edge.status === "rejected" || edge.status === "retired") return false;
  const minimumConfidence = finiteNumber(options.minimumConfidence, 0);
  const relationTypes = relationTypeSet(options.relationTypes);
  return edgeConfidence(edge) >= minimumConfidence
    && (!relationTypes || relationTypes.has(edge.relationType));
}

export function createGraphIndex(nodes, edges) {
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const outgoing = new Map();
  const incoming = new Map();
  const byNormalizedLabel = new Map();

  for (const node of nodes) {
    const normalized = node.normalizedLabel ?? normalizeLabel(node.canonicalLabel);
    const bucket = byNormalizedLabel.get(normalized) ?? [];
    bucket.push(node);
    byNormalizedLabel.set(normalized, bucket);
  }

  for (const edge of edges) {
    if (!outgoing.has(edge.sourceNodeId)) outgoing.set(edge.sourceNodeId, []);
    if (!incoming.has(edge.targetNodeId)) incoming.set(edge.targetNodeId, []);
    outgoing.get(edge.sourceNodeId).push(edge);
    incoming.get(edge.targetNodeId).push(edge);
  }

  return { nodesById, outgoing, incoming, byNormalizedLabel };
}

export function resolveNodeByLabel(nodes, label, kind = null) {
  const normalized = normalizeLabel(label);
  return nodes.find((node) => (
    (node.normalizedLabel ?? normalizeLabel(node.canonicalLabel)) === normalized
    && (!kind || node.kind === kind)
  )) ?? null;
}

export function getNeighborEdges(nodeId, index, options = {}) {
  const directed = Boolean(options.directed);
  const candidates = [
    ...(index.outgoing.get(nodeId) ?? []),
    ...(directed ? [] : (index.incoming.get(nodeId) ?? []))
  ];
  const seen = new Set();

  return candidates.filter((edge) => {
    if (seen.has(edge)) return false;
    seen.add(edge);
    return isActiveEdge(edge, options);
  });
}

export function shortestDistances(nodes, edges, seedNodeIds, options = {}) {
  const index = createGraphIndex(nodes, edges);
  const requestedDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
  const maxDepth = requestedDepth === Number.POSITIVE_INFINITY
    ? Number.POSITIVE_INFINITY
    : nonNegativeInteger(requestedDepth, Number.POSITIVE_INFINITY);
  const distances = new Map();
  const queue = [];

  for (const seedId of seedNodeIds ?? []) {
    if (!index.nodesById.has(seedId) || distances.has(seedId)) continue;
    distances.set(seedId, 0);
    queue.push(seedId);
  }

  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    const currentDistance = distances.get(current);
    if (currentDistance >= maxDepth) continue;

    for (const edge of getNeighborEdges(current, index, options)) {
      const neighbor = edge.sourceNodeId === current ? edge.targetNodeId : edge.sourceNodeId;
      if (!index.nodesById.has(neighbor) || distances.has(neighbor)) continue;
      distances.set(neighbor, currentDistance + 1);
      queue.push(neighbor);
    }
  }

  return distances;
}

export function projectGraph(nodes, edges, options = {}) {
  const maxNodes = nonNegativeInteger(options.maxNodes, 120, 1);
  const seedNodeIds = [...new Set(options.seedNodeIds ?? [])];
  const radius = nonNegativeInteger(options.radius, 2);
  const edgeOptions = {
    minimumConfidence: finiteNumber(options.minimumConfidence, 0),
    relationTypes: options.relationTypes ?? null,
    directed: Boolean(options.directed)
  };
  const nodeIds = new Set(nodes.map((node) => node.id));
  const visibleEdges = edges.filter((edge) => (
    nodeIds.has(edge.sourceNodeId)
    && nodeIds.has(edge.targetNodeId)
    && isActiveEdge(edge, edgeOptions)
  ));

  if (!seedNodeIds.length) {
    const counts = new Map();
    for (const edge of visibleEdges) {
      counts.set(edge.sourceNodeId, (counts.get(edge.sourceNodeId) ?? 0) + 1);
      counts.set(edge.targetNodeId, (counts.get(edge.targetNodeId) ?? 0) + 1);
    }
    const selectedNodes = [...nodes]
      .sort((a, b) => (
        (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0)
        || String(a.canonicalLabel ?? "").localeCompare(String(b.canonicalLabel ?? ""))
        || String(a.id ?? "").localeCompare(String(b.id ?? ""))
      ))
      .slice(0, maxNodes);
    const selectedIds = new Set(selectedNodes.map((node) => node.id));
    return {
      nodes: selectedNodes,
      edges: visibleEdges.filter((edge) => selectedIds.has(edge.sourceNodeId) && selectedIds.has(edge.targetNodeId))
    };
  }

  const distances = shortestDistances(nodes, visibleEdges, seedNodeIds, {
    ...edgeOptions,
    minimumConfidence: 0,
    maxDepth: radius
  });
  const rankedIds = [...distances.entries()]
    .sort((a, b) => a[1] - b[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, maxNodes)
    .map(([id]) => id);
  const selectedIds = new Set(rankedIds);
  const nodesById = new Map(nodes.map((node) => [node.id, node]));

  return {
    nodes: rankedIds.map((id) => nodesById.get(id)).filter(Boolean),
    edges: visibleEdges.filter((edge) => selectedIds.has(edge.sourceNodeId) && selectedIds.has(edge.targetNodeId)),
    distances
  };
}

export function attachConnectionCounts(nodes, edges, options = {}) {
  const counts = new Map();
  for (const edge of edges) {
    if (!isActiveEdge(edge, options)) continue;
    counts.set(edge.sourceNodeId, (counts.get(edge.sourceNodeId) ?? 0) + 1);
    counts.set(edge.targetNodeId, (counts.get(edge.targetNodeId) ?? 0) + 1);
  }
  return nodes.map((node) => ({ ...node, connectionCount: counts.get(node.id) ?? 0 }));
}

function stableSerialize(value, ancestors = new Set()) {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "number:NaN";
    if (value === Number.POSITIVE_INFINITY) return "number:Infinity";
    if (value === Number.NEGATIVE_INFINITY) return "number:-Infinity";
    if (Object.is(value, -0)) return "number:-0";
    return `number:${value}`;
  }
  if (typeof value === "string") return `string:${JSON.stringify(value)}`;
  if (typeof value === "boolean") return `boolean:${value}`;
  if (typeof value === "bigint") return `bigint:${value}`;
  if (typeof value !== "object") return `${typeof value}:${String(value)}`;
  if (ancestors.has(value)) throw new Error("Graph records must not contain circular references.");

  ancestors.add(value);
  let result;
  if (Array.isArray(value)) {
    result = `[${value.map((entry) => stableSerialize(entry, ancestors)).join(",")}]`;
  } else {
    const keys = Object.keys(value).sort();
    result = `{${keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key], ancestors)}`).join(",")}}`;
  }
  ancestors.delete(value);
  return result;
}

function compareGraphRecords(left, right) {
  const idComparison = String(left?.id ?? "").localeCompare(String(right?.id ?? ""));
  return idComparison || stableSerialize(left).localeCompare(stableSerialize(right));
}

function updateHashPair(pair, text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    pair.first = Math.imul(pair.first ^ code, 0x01000193) >>> 0;
    pair.second = Math.imul(pair.second ^ code, 0x85ebca6b) >>> 0;
  }
}

export function graphRevision(nodes, edges) {
  const pair = { first: 0x811c9dc5, second: 0x9e3779b9 };
  updateHashPair(pair, `nodes:${nodes.length}|edges:${edges.length}|`);
  for (const node of [...nodes].sort(compareGraphRecords)) {
    updateHashPair(pair, `node:${stableSerialize(node)}|`);
  }
  for (const edge of [...edges].sort(compareGraphRecords)) {
    updateHashPair(pair, `edge:${stableSerialize(edge)}|`);
  }
  return `v2-${nodes.length}-${edges.length}-${pair.first.toString(16).padStart(8, "0")}${pair.second.toString(16).padStart(8, "0")}`;
}
