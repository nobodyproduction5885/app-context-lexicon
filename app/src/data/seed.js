import { DEFAULT_PROFILES } from "../domain/infusion.js";
import { deriveLexicalFeatures, normalizeLabel } from "../domain/normalize.js";

const CREATED_AT = "2026-08-16T12:00:00.000Z";

function node(id, canonicalLabel, kind, tags, featureOverrides, description) {
  return {
    id,
    canonicalLabel,
    normalizedLabel: normalizeLabel(canonicalLabel),
    kind,
    language: "en",
    description,
    tags,
    features: deriveLexicalFeatures(canonicalLabel, featureOverrides),
    confidence: 0.93,
    status: "accepted",
    sourceIds: ["source:demo-pack"],
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT
  };
}

function edge(id, sourceNodeId, targetNodeId, relationType, confidence = 0.9) {
  return {
    id,
    sourceNodeId,
    targetNodeId,
    relationType,
    confidence,
    weight: 1,
    status: "accepted",
    sourceIds: ["source:demo-pack"],
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT
  };
}

export function createDemoData() {
  const nodes = [
    node("domain:finance", "Finance", "domain", ["finance"], { technicality: 0.55, rarity: 0.1, specificity: 0.5, ambiguity: 0.08 }, "Management, creation, study, and movement of money, capital, and financial resources."),
    node("domain:accounting", "Accounting", "domain", ["finance", "accounting"], { technicality: 0.58, rarity: 0.12, specificity: 0.62 }, "Measurement, recording, analysis, and reporting of financial transactions."),
    node("domain:fp-and-a", "Financial planning and analysis", "domain", ["finance", "fp&a"], { technicality: 0.72, rarity: 0.45, specificity: 0.82 }, "Budgeting, forecasting, performance analysis, and decision support."),
    node("domain:software", "Software development", "domain", ["development", "software"], { technicality: 0.58, rarity: 0.08, specificity: 0.48 }, "Design and implementation of software systems."),
    node("domain:architecture", "Software architecture", "domain", ["development", "architecture"], { technicality: 0.76, rarity: 0.3, specificity: 0.78 }, "Structural design, boundaries, and quality attributes of software systems."),
    node("domain:distributed", "Distributed systems", "domain", ["development", "distributed-systems"], { technicality: 0.9, rarity: 0.55, specificity: 0.92 }, "Systems whose components coordinate across networked processes or machines."),
    node("domain:medicine", "Medicine", "domain", ["medicine", "medical"], { technicality: 0.62, rarity: 0.08, specificity: 0.5, ambiguity: 0.06 }, "Science and practice concerned with health, disease, diagnosis, treatment, and prevention."),
    node("domain:cardiology", "Cardiology", "domain", ["medicine", "cardiology"], { technicality: 0.8, rarity: 0.35, specificity: 0.88 }, "Medical specialty focused on the heart and cardiovascular system."),
    node("domain:electrophysiology", "Cardiac electrophysiology", "domain", ["medicine", "cardiology", "electrophysiology"], { technicality: 0.94, rarity: 0.72, specificity: 0.97 }, "Study and treatment of electrical activity and rhythm disorders of the heart."),
    node("concept:revenue-recognition", "Revenue recognition", "concept", ["finance", "accounting", "reporting"], { technicality: 0.83, rarity: 0.45, specificity: 0.9 }, "Principles governing when and how revenue is recorded."),
    node("term:accrual-accounting", "accrual accounting", "phrase", ["finance", "accounting"], { technicality: 0.77, rarity: 0.38, specificity: 0.85 }, "Recognition of economic events when earned or incurred rather than only when cash moves."),
    node("term:amortization", "amortization", "lexeme", ["finance", "accounting"], { technicality: 0.74, rarity: 0.46, specificity: 0.8 }, "Systematic allocation of an asset, premium, discount, or balance over time."),
    node("term:capitalization", "capitalization", "lexeme", ["finance", "accounting"], { technicality: 0.73, rarity: 0.42, specificity: 0.72, ambiguity: 0.35 }, "Recording an expenditure as an asset or describing a firm's capital value."),
    node("term:reconciliation", "reconciliation", "lexeme", ["finance", "accounting", "controls"], { technicality: 0.75, rarity: 0.35, specificity: 0.7 }, "Comparison and resolution of differences between records or systems."),
    node("term:intercompany-eliminations", "intercompany eliminations", "phrase", ["finance", "accounting", "consolidation"], { technicality: 0.92, rarity: 0.72, specificity: 0.96 }, "Removal of transactions and balances between entities in consolidated reporting."),
    node("term:materiality", "materiality", "lexeme", ["finance", "accounting", "audit"], { technicality: 0.86, rarity: 0.55, specificity: 0.86, ambiguity: 0.25 }, "Significance threshold capable of influencing a financial statement user's decision."),
    node("term:segregation-duties", "segregation of duties", "phrase", ["finance", "accounting", "controls", "security"], { technicality: 0.84, rarity: 0.52, specificity: 0.91 }, "Control design separating incompatible responsibilities to reduce error and fraud risk."),
    node("term:working-capital", "working capital", "phrase", ["finance", "treasury"], { technicality: 0.67, rarity: 0.3, specificity: 0.78 }, "Short-term operating liquidity represented by current assets less current liabilities."),
    node("term:treasury-operations", "treasury operations", "phrase", ["finance", "treasury"], { technicality: 0.78, rarity: 0.48, specificity: 0.84 }, "Cash, liquidity, funding, banking, and financial risk operations."),
    node("term:financial-modeling", "financial modeling", "phrase", ["finance", "fp&a", "analytics"], { technicality: 0.75, rarity: 0.35, specificity: 0.82 }, "Quantitative representation of financial performance, scenarios, and forecasts."),
    node("standard:asc-606", "ASC 606", "standard", ["finance", "accounting", "revenue"], { technicality: 0.96, rarity: 0.68, specificity: 0.99, ambiguity: 0.05 }, "US GAAP accounting standard for revenue from contracts with customers."),
    node("term:deferred-revenue", "deferred revenue", "phrase", ["finance", "accounting", "revenue"], { technicality: 0.77, rarity: 0.38, specificity: 0.87 }, "Contract consideration received or billed before the related revenue is recognized."),
    node("term:auditability", "auditability", "lexeme", ["finance", "controls", "development"], { technicality: 0.8, rarity: 0.62, specificity: 0.82 }, "Degree to which evidence, decisions, and system behavior can be independently examined."),
    node("concept:idempotency", "idempotency", "concept", ["development", "api", "distributed-systems"], { technicality: 0.92, rarity: 0.7, specificity: 0.95 }, "Property by which repeated execution has the same intended effect as a single execution."),
    node("concept:observability", "observability", "concept", ["development", "operations", "distributed-systems"], { technicality: 0.86, rarity: 0.52, specificity: 0.82, ambiguity: 0.22 }, "Ability to infer internal system state from emitted signals such as logs, metrics, and traces."),
    node("concept:schema-evolution", "schema evolution", "concept", ["development", "data", "architecture"], { technicality: 0.89, rarity: 0.63, specificity: 0.91 }, "Controlled change of stored or exchanged data structures over time."),
    node("concept:dependency-injection", "dependency injection", "concept", ["development", "architecture"], { technicality: 0.82, rarity: 0.42, specificity: 0.85 }, "Supplying dependencies externally rather than constructing them within a component."),
    node("concept:event-driven", "event-driven architecture", "concept", ["development", "architecture", "distributed-systems"], { technicality: 0.9, rarity: 0.58, specificity: 0.93 }, "Architecture in which components communicate through produced and consumed events."),
    node("concept:transactional-integrity", "transactional integrity", "concept", ["development", "database", "finance"], { technicality: 0.88, rarity: 0.61, specificity: 0.9 }, "Preservation of valid, complete, and consistent state across transactions."),
    node("concept:referential-integrity", "referential integrity", "concept", ["development", "database"], { technicality: 0.86, rarity: 0.55, specificity: 0.92 }, "Database constraint ensuring that relationships between records remain valid."),
    node("concept:interoperability", "interoperability", "concept", ["development", "architecture", "integration"], { technicality: 0.82, rarity: 0.56, specificity: 0.76 }, "Ability of systems to exchange and use information coherently."),
    node("concept:fault-tolerance", "fault tolerance", "concept", ["development", "distributed-systems", "reliability"], { technicality: 0.87, rarity: 0.48, specificity: 0.86 }, "Ability to continue acceptable operation despite component failures."),
    node("concept:api-versioning", "API versioning", "concept", ["development", "api", "architecture"], { technicality: 0.79, rarity: 0.35, specificity: 0.83 }, "Management of compatible and incompatible changes to an application interface."),
    node("term:denormalization", "denormalization", "lexeme", ["development", "database", "performance"], { technicality: 0.86, rarity: 0.59, specificity: 0.88 }, "Intentional introduction of redundancy to improve query or operational performance."),
    node("term:cardiomyopathy", "cardiomyopathy", "lexeme", ["medicine", "cardiology", "pathology"], { technicality: 0.93, rarity: 0.72, specificity: 0.96, syllableCount: 6 }, "Disease of the heart muscle that can impair structure or function."),
    node("term:electrophysiology", "electrophysiology", "lexeme", ["medicine", "cardiology", "electrophysiology"], { technicality: 0.92, rarity: 0.69, specificity: 0.9, syllableCount: 8 }, "Study of electrical properties and activity in biological cells and tissues."),
    node("term:arrhythmogenesis", "arrhythmogenesis", "lexeme", ["medicine", "cardiology", "electrophysiology"], { technicality: 0.98, rarity: 0.9, specificity: 0.98, syllableCount: 6 }, "Processes that generate or sustain abnormal cardiac rhythms."),
    node("term:ventricular-remodeling", "ventricular remodeling", "phrase", ["medicine", "cardiology", "pathophysiology"], { technicality: 0.94, rarity: 0.76, specificity: 0.96, syllableCount: 7 }, "Structural and functional ventricular change following load, injury, or disease."),
    node("term:myocardial-fibrosis", "myocardial fibrosis", "phrase", ["medicine", "cardiology", "pathology"], { technicality: 0.95, rarity: 0.78, specificity: 0.97, syllableCount: 7 }, "Excess deposition of fibrous tissue within the myocardium."),
    node("term:hemodynamics", "hemodynamics", "lexeme", ["medicine", "cardiology", "physiology"], { technicality: 0.88, rarity: 0.58, specificity: 0.88, syllableCount: 5 }, "Study of blood flow, pressure, resistance, and cardiovascular forces."),
    node("term:thrombocytopenia", "thrombocytopenia", "lexeme", ["medicine", "hematology", "pathology"], { technicality: 0.94, rarity: 0.77, specificity: 0.98, syllableCount: 7 }, "Abnormally low platelet count."),
    node("term:neuroendocrinology", "neuroendocrinology", "lexeme", ["medicine", "neurology", "endocrinology"], { technicality: 0.97, rarity: 0.84, specificity: 0.97, syllableCount: 9 }, "Study of interactions between the nervous and endocrine systems."),
    node("term:pathophysiology", "pathophysiology", "lexeme", ["medicine", "pathology", "physiology"], { technicality: 0.9, rarity: 0.64, specificity: 0.86, syllableCount: 7 }, "Functional changes associated with disease or injury."),
    node("term:differential-diagnosis", "differential diagnosis", "phrase", ["medicine", "diagnosis", "reasoning"], { technicality: 0.84, rarity: 0.4, specificity: 0.91, syllableCount: 8 }, "Systematic comparison of plausible explanations for a presentation."),
    node("term:chronotropic-incompetence", "chronotropic incompetence", "phrase", ["medicine", "cardiology", "electrophysiology"], { technicality: 0.98, rarity: 0.9, specificity: 0.99, syllableCount: 8 }, "Inadequate increase in heart rate relative to physiologic demand."),
    node("term:ventricular-dyssynchrony", "ventricular dyssynchrony", "phrase", ["medicine", "cardiology", "electrophysiology"], { technicality: 0.97, rarity: 0.87, specificity: 0.99, syllableCount: 8 }, "Temporal discoordination of ventricular activation or contraction."),
    node("prefix:hyper", "hyper-", "prefix", ["morphology", "medicine", "greek"], { technicality: 0.6, rarity: 0.2, specificity: 0.45, ambiguity: 0.18 }, "Prefix indicating excess, elevation, or above-normal state."),
    node("prefix:neuro", "neuro-", "prefix", ["morphology", "medicine", "greek"], { technicality: 0.72, rarity: 0.35, specificity: 0.7 }, "Combining form relating to nerves or the nervous system."),
    node("prefix:cardio", "cardio-", "prefix", ["morphology", "medicine", "greek", "cardiology"], { technicality: 0.7, rarity: 0.32, specificity: 0.72 }, "Combining form relating to the heart."),
    node("suffix:itis", "-itis", "suffix", ["morphology", "medicine", "greek"], { technicality: 0.7, rarity: 0.3, specificity: 0.7 }, "Suffix commonly indicating inflammation."),
    node("suffix:pathy", "-pathy", "suffix", ["morphology", "medicine", "greek"], { technicality: 0.77, rarity: 0.44, specificity: 0.75 }, "Suffix indicating disease or disorder."),
    node("suffix:genesis", "-genesis", "suffix", ["morphology", "medicine", "greek"], { technicality: 0.82, rarity: 0.55, specificity: 0.8 }, "Suffix indicating origin, production, or formation.")
  ];

  const edges = [
    edge("edge:accounting-finance", "domain:accounting", "domain:finance", "SPECIALIZES"),
    edge("edge:fpa-finance", "domain:fp-and-a", "domain:finance", "SPECIALIZES"),
    edge("edge:architecture-software", "domain:architecture", "domain:software", "SPECIALIZES"),
    edge("edge:distributed-architecture", "domain:distributed", "domain:architecture", "SPECIALIZES"),
    edge("edge:cardiology-medicine", "domain:cardiology", "domain:medicine", "SPECIALIZES"),
    edge("edge:electro-cardiology", "domain:electrophysiology", "domain:cardiology", "SPECIALIZES"),
    edge("edge:revenue-accounting", "concept:revenue-recognition", "domain:accounting", "IN_DOMAIN"),
    edge("edge:asc-revenue", "standard:asc-606", "concept:revenue-recognition", "SUPPORTS_CONTEXT"),
    edge("edge:deferred-revenue", "term:deferred-revenue", "concept:revenue-recognition", "RELATED_TO"),
    edge("edge:accrual-accounting", "term:accrual-accounting", "domain:accounting", "IN_DOMAIN"),
    edge("edge:amort-accounting", "term:amortization", "domain:accounting", "IN_DOMAIN"),
    edge("edge:cap-accounting", "term:capitalization", "domain:accounting", "IN_DOMAIN"),
    edge("edge:recon-accounting", "term:reconciliation", "domain:accounting", "IN_DOMAIN"),
    edge("edge:elim-accounting", "term:intercompany-eliminations", "domain:accounting", "IN_DOMAIN"),
    edge("edge:materiality-accounting", "term:materiality", "domain:accounting", "IN_DOMAIN"),
    edge("edge:sod-accounting", "term:segregation-duties", "domain:accounting", "IN_DOMAIN"),
    edge("edge:working-finance", "term:working-capital", "domain:finance", "IN_DOMAIN"),
    edge("edge:treasury-finance", "term:treasury-operations", "domain:finance", "IN_DOMAIN"),
    edge("edge:model-fpa", "term:financial-modeling", "domain:fp-and-a", "IN_DOMAIN"),
    edge("edge:auditability-accounting", "term:auditability", "domain:accounting", "RELATED_TO"),
    edge("edge:auditability-observability", "term:auditability", "concept:observability", "CONCEPTUAL_BRIDGE_TO"),
    edge("edge:idempotency-distributed", "concept:idempotency", "domain:distributed", "IN_DOMAIN"),
    edge("edge:observability-distributed", "concept:observability", "domain:distributed", "IN_DOMAIN"),
    edge("edge:schema-architecture", "concept:schema-evolution", "domain:architecture", "IN_DOMAIN"),
    edge("edge:di-architecture", "concept:dependency-injection", "domain:architecture", "IN_DOMAIN"),
    edge("edge:event-architecture", "concept:event-driven", "domain:architecture", "IN_DOMAIN"),
    edge("edge:event-distributed", "concept:event-driven", "domain:distributed", "RELATED_TO"),
    edge("edge:transaction-architecture", "concept:transactional-integrity", "domain:architecture", "IN_DOMAIN"),
    edge("edge:transaction-recon", "concept:transactional-integrity", "term:reconciliation", "SUPPORTS_CONTEXT"),
    edge("edge:referential-transaction", "concept:referential-integrity", "concept:transactional-integrity", "RELATED_TO"),
    edge("edge:interop-architecture", "concept:interoperability", "domain:architecture", "IN_DOMAIN"),
    edge("edge:fault-distributed", "concept:fault-tolerance", "domain:distributed", "IN_DOMAIN"),
    edge("edge:api-architecture", "concept:api-versioning", "domain:architecture", "IN_DOMAIN"),
    edge("edge:denorm-schema", "term:denormalization", "concept:schema-evolution", "RELATED_TO"),
    edge("edge:cardiomyopathy-cardio", "term:cardiomyopathy", "domain:cardiology", "IN_DOMAIN"),
    edge("edge:electrophysiology-domain", "term:electrophysiology", "domain:electrophysiology", "DENOTES"),
    edge("edge:arrhythmogenesis-electro", "term:arrhythmogenesis", "domain:electrophysiology", "IN_DOMAIN"),
    edge("edge:remodeling-cardio", "term:ventricular-remodeling", "domain:cardiology", "IN_DOMAIN"),
    edge("edge:fibrosis-remodeling", "term:myocardial-fibrosis", "term:ventricular-remodeling", "CAUSES", 0.76),
    edge("edge:hemodynamics-cardio", "term:hemodynamics", "domain:cardiology", "IN_DOMAIN"),
    edge("edge:thrombocytopenia-med", "term:thrombocytopenia", "domain:medicine", "IN_DOMAIN"),
    edge("edge:neuroendocrinology-med", "term:neuroendocrinology", "domain:medicine", "IN_DOMAIN"),
    edge("edge:pathophysiology-med", "term:pathophysiology", "domain:medicine", "IN_DOMAIN"),
    edge("edge:differential-med", "term:differential-diagnosis", "domain:medicine", "IN_DOMAIN"),
    edge("edge:chronotropic-electro", "term:chronotropic-incompetence", "domain:electrophysiology", "IN_DOMAIN"),
    edge("edge:dyssynchrony-electro", "term:ventricular-dyssynchrony", "domain:electrophysiology", "IN_DOMAIN"),
    edge("edge:cardiomyopathy-cardio-prefix", "term:cardiomyopathy", "prefix:cardio", "HAS_PREFIX"),
    edge("edge:cardiomyopathy-pathy", "term:cardiomyopathy", "suffix:pathy", "HAS_SUFFIX"),
    edge("edge:arrhythmogenesis-genesis", "term:arrhythmogenesis", "suffix:genesis", "HAS_SUFFIX"),
    edge("edge:neuroendocrinology-neuro", "term:neuroendocrinology", "prefix:neuro", "HAS_PREFIX")
  ];

  const scaffolds = [
    {
      id: "scaffold:long-medical",
      name: "Long specialist medical terminology",
      description: "Technical medical terms with at least 12 letters and 5 estimated syllables.",
      mode: "live",
      rule: {
        op: "all",
        rules: [
          { op: "tag", value: "medicine" },
          { op: "compare", field: "features.letterCount", comparator: "gte", value: 12 },
          { op: "compare", field: "features.syllableCount", comparator: "gte", value: 5 },
          { op: "compare", field: "features.technicality", comparator: "gte", value: 0.8 }
        ]
      },
      pinnedIncludes: [],
      pinnedExcludes: [],
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT
    },
    {
      id: "scaffold:high-finance-development",
      name: "Advanced finance application vocabulary",
      description: "Cross-domain accounting, finance, architecture, and distributed-systems anchors.",
      mode: "live",
      rule: {
        op: "all",
        rules: [
          { op: "any", rules: [{ op: "tag", value: "finance" }, { op: "tag", value: "development" }] },
          { op: "compare", field: "features.technicality", comparator: "gte", value: 0.74 },
          { op: "compare", field: "features.specificity", comparator: "gte", value: 0.72 }
        ]
      },
      pinnedIncludes: [],
      pinnedExcludes: [],
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT
    },
    {
      id: "scaffold:empty-future-neuro",
      name: "Future ultra-long neurogenetic terminology",
      description: "An intentionally empty scaffold proving that structure can exist before vocabulary is imported.",
      mode: "live",
      rule: {
        op: "all",
        rules: [
          { op: "compare", field: "features.prefixes", comparator: "includes", value: "neuro" },
          { op: "compare", field: "features.letterCount", comparator: "gte", value: 28 },
          { op: "compare", field: "features.syllableCount", comparator: "gte", value: 11 },
          { op: "compare", field: "features.rarity", comparator: "gte", value: 0.92 }
        ]
      },
      pinnedIncludes: [],
      pinnedExcludes: [],
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT
    }
  ];

  const collections = [
    {
      id: "collection:finance-app",
      name: "Sophisticated finance application",
      description: "Curated bridges between financial operations and enterprise software architecture.",
      memberNodeIds: [
        "concept:revenue-recognition", "term:reconciliation", "term:intercompany-eliminations",
        "term:auditability", "concept:idempotency", "concept:observability", "concept:schema-evolution",
        "concept:transactional-integrity", "concept:interoperability"
      ],
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT
    }
  ];

  const profiles = DEFAULT_PROFILES.map((profile) => ({ ...profile, createdAt: CREATED_AT, updatedAt: CREATED_AT }));
  const sources = [{
    id: "source:demo-pack",
    kind: "built-in-pack",
    title: "Context Lexicon demonstration pack",
    provider: "Context Lexicon",
    model: "hand-curated",
    contentHash: "demo-pack-v1",
    createdAt: CREATED_AT
  }];
  const settings = [{ id: "app", seeded: true, seededVersion: 1, createdAt: CREATED_AT, updatedAt: CREATED_AT }];
  return { nodes, edges, scaffolds, collections, profiles, sources, generatedInfusions: [], settings };
}
