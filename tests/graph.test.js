import test from "node:test";
import assert from "node:assert/strict";
import { projectGraph, shortestDistances } from "../app/src/domain/graph.js";
import { createDemoData } from "../app/src/data/seed.js";

test("shortest-distance traversal handles graph neighborhoods", () => {
  const { nodes, edges } = createDemoData();
  const distances = shortestDistances(nodes, edges, ["domain:medicine"], { maxDepth: 3 });
  assert.equal(distances.get("domain:medicine"), 0);
  assert.equal(distances.get("domain:cardiology"), 1);
  assert.ok(distances.get("term:arrhythmogenesis") <= 3);
});

test("bounded projection excludes nodes outside the radius", () => {
  const { nodes, edges } = createDemoData();
  const projection = projectGraph(nodes, edges, { seedNodeIds: ["domain:medicine"], radius: 1, maxNodes: 100 });
  assert.ok(projection.nodes.some((node) => node.id === "domain:cardiology"));
  assert.ok(!projection.nodes.some((node) => node.id === "concept:idempotency"));
  assert.ok(projection.edges.every((edge) => projection.nodes.some((node) => node.id === edge.sourceNodeId) && projection.nodes.some((node) => node.id === edge.targetNodeId)));
});
