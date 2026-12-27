import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { INTENT_EXPRESSION_EXAMPLE_TEXT } from "../app/src/domain/intentExpressionExample.js";
import {
  IMPORT_REVIEW_WORKSHEET_VERSION, IMPORT_REVIEW_NODE_DECISIONS,
  IMPORT_REVIEW_RELATIONSHIP_DECISIONS, createImportReviewWorksheet,
  withImportReviewSelections,
  isUnreviewedExample, renderImportReviewMarkdown
} from "../app/src/domain/importReviewWorksheet.js";

function exampleAnalysis() {
  const input = JSON.parse(INTENT_EXPRESSION_EXAMPLE_TEXT);
  return { draft: {
    source: { ...input.source, raw: INTENT_EXPRESSION_EXAMPLE_TEXT },
    candidateNodes: input.nodes.map(node => ({
      tempId: node.id, canonicalLabel: node.label, description: node.description,
      kind: node.kind, language: node.language, confidence: node.confidence
    })),
    candidateEdges: input.edges.map(edge => ({
      sourceRef: edge.source, targetRef: edge.target,
      relationType: edge.relationType, confidence: edge.confidence
    }))
  } };
}

test("built-in expression example exports all proposal identities and typed edges, never accepted facts", () => {
  const analysis = exampleAnalysis(), before = JSON.stringify(analysis);
  assert.equal(isUnreviewedExample(analysis), true);
  const packet = createImportReviewWorksheet(analysis);
  assert.equal(packet.schemaVersion, IMPORT_REVIEW_WORKSHEET_VERSION);
  assert.deepEqual(packet.counts, {proposedNodes:30, proposedRelationships:36, pendingOwnerDecisions:66});
  assert.equal(packet.nodes.find(n => n.label === "simple")?.ownerDecision, "PENDING");
  assert.equal(packet.relationships.find(e => e.proposedRelation === "SYNONYM_OF")?.ownerDecision, "PENDING");
  assert.equal(packet.relationships[0].proposedSourceLabel, "simple");
  assert.equal(packet.canonicalGraphModified, false);
  assert.equal(packet.status, "PROPOSALS_ONLY_NOT_ACCEPTED");
  assert.equal("raw" in packet.source, false);
  assert.equal(JSON.stringify(packet).includes("context-lexicon.graph-import/1.0"), false);
  assert.equal(JSON.stringify(analysis), before);
  assert.deepEqual(createImportReviewWorksheet(analysis), packet, "Same proposals must make identical worksheet.");
  assert.equal((renderImportReviewMarkdown(packet).match(/Owner decision \(/g) || []).length, 66);
});

test("ordinary candidate review is opt-in and remains an inert read-only export", () => {
  const analysis = {draft:{source:{kind:"manual",title:"Owned source",raw:"PRIVATE RAW"},
    candidateNodes:[{tempId:"t:1",canonicalLabel:"word",kind:"lexeme",confidence:0.7}],candidateEdges:[]}};
  assert.equal(isUnreviewedExample(analysis), false);
  const packet = createImportReviewWorksheet(analysis);
  assert.equal(packet.counts.pendingOwnerDecisions, 1);
  assert.equal(JSON.stringify(packet).includes("PRIVATE RAW"), false);
  assert.match(renderImportReviewMarkdown(packet), /PENDING/);
});

test("malformed source, duplicate identities and bounded limits fail closed", () => {
  assert.throws(() => createImportReviewWorksheet(null), /analyzed import draft/);
  const analysis = exampleAnalysis();
  analysis.draft.candidateNodes[1].tempId = analysis.draft.candidateNodes[0].tempId;
  assert.throws(() => createImportReviewWorksheet(analysis), /Duplicate proposed/);
  analysis.draft.candidateNodes.splice(1);
  analysis.draft.candidateNodes[0].confidence = 2;
  assert.throws(() => createImportReviewWorksheet(analysis), /confidence/);
  const many = {draft:{candidateNodes:Array.from({length:10_001},()=>({})),candidateEdges:[]}};
  assert.throws(() => createImportReviewWorksheet(many), /bounded worksheet/);
});

test("markdown escapes hostile lexical labels and does not render injected HTML", () => {
  const input = { draft: {source:{kind:"manual",title:"<img src=x onerror=alert(1)>"},
    candidateNodes:[{tempId:"t:1",canonicalLabel:"<script>evil</script>",kind:"lexeme",description:"# heading\\ntext"}],
    candidateEdges:[]}};
  const rendered = renderImportReviewMarkdown(createImportReviewWorksheet(input));
  assert.doesNotMatch(rendered, /<script>|<img/);
  assert.match(rendered, /&lt;script&gt;/);
  assert.match(rendered, /\\# heading/);
});

test("markdown code preserves exact staged IDs and typed relationships", () => {
  const input = {draft:{source:{kind:"manual"}, candidateNodes:[
    {tempId:"t_with_under",canonicalLabel:"first",kind:"lexeme",confidence:0.7},
    {tempId:"t`quoted`",canonicalLabel:"second",kind:"lexeme",confidence:0.2}
  ], candidateEdges:[
    {sourceRef:"t_with_under",targetRef:"t`quoted`",relationType:"SYNONYM_OF",confidence:0.6}
  ]}};
  const rendered = renderImportReviewMarkdown(createImportReviewWorksheet(input));
  assert.ok(rendered.includes("- Proposed ID: `t_with_under`"));
  assert.ok(rendered.includes("- Proposed ID: `` t`quoted` ``"));
  assert.ok(rendered.includes("- Proposed references: `t_with_under` → `` t`quoted` ``"));
  assert.ok(rendered.includes("- Proposed relation: `SYNONYM_OF`"));
  assert.match(rendered, /- Proposed confidence \(not evidence\): 0\.6/);
  assert.doesNotMatch(rendered, /SYNONYM\\_OF/);
});


test("per-row click-review choices produce an inert private worksheet without affecting source proposals", () => {
  const analysis = exampleAnalysis(), inputBefore = JSON.stringify(analysis);
  const worksheet = createImportReviewWorksheet(analysis);
  const originalBefore = JSON.stringify(worksheet);
  const selected = withImportReviewSelections(worksheet, {
    nodes: ["HOLD", "ACCEPT"], relationships: ["RETYPE", "REJECT"]
  });
  assert.equal(selected.status, "PROPOSALS_ONLY_NOT_ACCEPTED");
  assert.equal(selected.canonicalGraphModified, false);
  assert.deepEqual(selected.counts, {proposedNodes:30, proposedRelationships:36, pendingOwnerDecisions:62});
  assert.equal(selected.nodes[0].ownerDecision, "HOLD");
  assert.equal(selected.nodes[1].ownerDecision, "ACCEPT");
  assert.equal(selected.relationships[0].ownerDecision, "RETYPE");
  assert.equal(selected.relationships[1].ownerDecision, "REJECT");
  assert.equal(selected.nodes[2].ownerDecision, "PENDING");
  assert.equal(selected.nodes[1].reviewedProvenance, "NOT_REVIEWED");
  assert.equal(JSON.stringify(worksheet), originalBefore);
  assert.equal(JSON.stringify(analysis), inputBefore);
  const rendered = renderImportReviewMarkdown(selected);
  assert.match(rendered, /Review selections still pending: 62/);
  assert.match(rendered, /Owner decision \(ACCEPT \/ REJECT \/ REVISE \/ HOLD\): \*\*HOLD\*\*/);
  assert.match(rendered, /Owner decision \(ACCEPT \/ REJECT \/ RETYPE \/ HOLD\): \*\*RETYPE\*\*/);
  assert.match(rendered, /even ACCEPT does not commit/);
  assert.equal(rendered.includes("context-lexicon.graph-import/1.0"), false);
});

test("unsupported, injected and out-of-bounds review choices fail closed", () => {
  const worksheet = createImportReviewWorksheet(exampleAnalysis());
  assert.deepEqual(IMPORT_REVIEW_NODE_DECISIONS, ["PENDING", "ACCEPT", "REJECT", "REVISE", "HOLD"]);
  assert.deepEqual(IMPORT_REVIEW_RELATIONSHIP_DECISIONS, ["PENDING", "ACCEPT", "REJECT", "RETYPE", "HOLD"]);
  assert.throws(() => withImportReviewSelections(worksheet, null), /Only node/);
  assert.throws(() => withImportReviewSelections(worksheet, { nodes: ["AUTO_ACCEPT"] }), /Unsupported nodes/);
  assert.throws(() => withImportReviewSelections(worksheet, { relationships: ["<script>"] }), /Unsupported relationships/);
  assert.throws(() => withImportReviewSelections(worksheet, { nodes: "ACCEPT" }), /must match proposed/);
  assert.throws(() => withImportReviewSelections(worksheet, { nodes: Array(31).fill("ACCEPT") }), /must match proposed/);
  assert.throws(() => withImportReviewSelections(worksheet, { sneaky: "ACCEPT" }), /Only node/);
  assert.throws(() => withImportReviewSelections(worksheet, Object.create({ nodes: ["ACCEPT"] })), /Only node/);
  const corrupt = []; corrupt.hijack = "ACCEPT";
  assert.throws(() => withImportReviewSelections(worksheet, { nodes: corrupt }), /must match proposed/);
  assert.deepEqual(withImportReviewSelections(worksheet).counts, worksheet.counts);
});

test("Import Studio provides an export action and blocks direct commits of example source", () => {
  const source = readFileSync(new URL("../app/src/features/importStudio.js", import.meta.url), "utf8");
  assert.match(source, /data-action="export-review"/);
  assert.match(source, /data-review-node-index/);
  assert.match(source, /data-review-edge-index/);
  assert.match(source, /handleReviewSelection/);
  assert.match(source, /withImportReviewSelections/);
  assert.match(source, /app.state.importAnalysis !== analysis/);
  assert.match(source, /aria-live="polite"/);
  assert.match(source, /importReviewChoices = \{ nodes: \[\], relationships: \[\] \}/);
  assert.match(source, /isUnreviewedExample\(analysis\)/);
  assert.match(source, /if \(action === "export-review" && analysis\)/);
  assert.match(source, /if \(isUnreviewedExample\(analysis\)\)/);
  assert.match(source, /renderImportReviewMarkdown/);
});
