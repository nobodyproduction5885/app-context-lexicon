import test from "node:test";
import assert from "node:assert/strict";
import { validatePack } from "../app/src/data/repository.js";
import { createDemoData } from "../app/src/data/seed.js";

function demoPack() {
  const data = createDemoData();
  return {
    schemaVersion: "context-lexicon.pack/1.0",
    nodes: data.nodes,
    edges: data.edges,
    scaffolds: data.scaffolds,
    collections: data.collections,
    profiles: data.profiles,
    sources: data.sources,
    generatedInfusions: data.generatedInfusions
  };
}

test("portable packs validate against graph referential integrity", () => {
  const pack = validatePack(demoPack());
  assert.equal(pack.nodes.length, 52);
  assert.equal(pack.edges.length, 50);
});

test("pack validation rejects dangling graph edges", () => {
  const pack = demoPack();
  pack.edges = [{ ...pack.edges[0], targetNodeId: "missing:node" }];
  assert.throws(() => validatePack(pack), /Missing target node/);
});

test("pack validation rejects unsupported schemas and duplicate node ids", () => {
  assert.throws(() => validatePack({}), /schema version/);
  const pack = demoPack();
  pack.nodes = [...pack.nodes, { ...pack.nodes[0] }];
  assert.throws(() => validatePack(pack), /Duplicate id/);
});
