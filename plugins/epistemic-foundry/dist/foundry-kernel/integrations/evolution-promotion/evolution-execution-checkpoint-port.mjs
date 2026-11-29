import { createHash } from "node:crypto";

import {
  deepFreeze,
  exactKeys,
  requireDenseArray,
  requireHash,
  requirePlainRecord,
  requireString,
  requireTimestamp,
  withoutKey,
} from "../../forge/session/canonical-json.mjs";

const RECORD_TYPE = "foundry.evolution.execution-checkpoint.v1";
const CONTRACT = "FOUNDRY_EVOLUTION_EXECUTION_CHECKPOINT_V1";
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const EVOLUTION_CHECKPOINT_REQUIRED_KEYS = Object.freeze([
  "checkpoint_id",
  "evolution_run_id",
  "generation",
  "population_artifact_ids",
  "archive_snapshot_id",
  "island_state_ids",
  "operator_bandit_state_id",
  "evaluator_bundle_hash",
  "budget_state_id",
  "sequential_testing_ledger_id",
  "checkpoint_hash",
  "created_at",
]);
const EVOLUTION_CHECKPOINT_ALLOWED_KEYS = Object.freeze([
  ...EVOLUTION_CHECKPOINT_REQUIRED_KEYS,
  "external_backend_state_artifact_id",
  "external_backend_state_hash",
]);
const IMPORTED_RUN_RECORD_KEYS = Object.freeze([
  "import_id",
  "source_version",
  "target_version",
  "source_run_id",
  "target_session_id",
  "source_snapshot_hash",
  "migration_plan_id",
  "derived_phase",
  "unconverted_fields",
  "manufactured_receipts",
  "imported_at",
  "record_hash",
]);
const IMPORTED_RUN_PHASES = new Set(["IDLE", "I", "F", "O", "R", "G", "E"]);
const CANDIDATE_DOSSIER_KEYS = Object.freeze([
  "candidate_id",
  "artifact_id",
  "generation",
  "lane",
  "parent_ids",
  "operator",
  "genome",
  "source_artifact_id",
  "brief",
  "evidence_links",
  "component_artifacts",
  "component_closure",
  "admission",
  "admission_record",
  "novelty_status",
  "model_routing_receipt",
]);
const COMPONENT_ARTIFACT_KEYS = Object.freeze([
  "artifact_id",
  "logical_id",
  "artifact_type",
  "content_hash",
  "value",
]);
const COMPONENT_CLOSURE_KEYS = Object.freeze([
  "status",
  "references",
  "unresolved_logical_ids",
]);
const COMPONENT_REFERENCE_KEYS = Object.freeze([
  "relationship",
  "logical_id",
  "artifact_id",
]);
const COMPONENT_PREFIXES = Object.freeze({
  scope_vector: "SVA",
  mechanism_graph: "MGA",
  prediction_gene: "PGA",
  falsifier_gene: "FGA",
  alternative_hypothesis: "AHA",
  measurement_contract: "MCA",
  validation_plan: "VPA",
});
const CANDIDATE_GENOME_VARIANTS = Object.freeze([
  Object.freeze({
    identityField: "genome_id",
    prefix: "HG",
    artifactType: "hypothesis_genome",
    schemaRef:
      "https://epistemic-foundry.local/schemas/hypothesis-genome.schema.json",
    hasComponentClosure: true,
  }),
  Object.freeze({
    identityField: "experiment_genome_id",
    prefix: "EG",
    artifactType: "experiment_genome",
    schemaRef:
      "https://epistemic-foundry.local/schemas/experiment-genome.schema.json",
    hasComponentClosure: false,
  }),
  Object.freeze({
    identityField: "challenge_genome_id",
    prefix: "CG",
    artifactType: "challenge_genome",
    schemaRef:
      "https://epistemic-foundry.local/schemas/challenge-genome.schema.json",
    hasComponentClosure: false,
  }),
]);
const STAGE_EVALUATION_RESULT_KEYS = Object.freeze([
  "stage_result_id",
  "cascade_plan_id",
  "candidate_id",
  "stage_id",
  "status",
  "metric_values",
  "uncertainty_summary",
  "artifact_ids",
  "effect_receipt_ids",
  "started_at",
  "completed_at",
  "result_hash",
]);
const STAGE_EVALUATION_RESULT_STATUSES = new Set([
  "PASS",
  "FAIL",
  "PARTIAL",
  "BLOCKED",
  "ERROR",
  "NOT_RUN",
]);

export class EvolutionExecutionCheckpointError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "EvolutionExecutionCheckpointError";
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new EvolutionExecutionCheckpointError(code, message);
};

const recordId = (workspaceId, evolutionRunId) =>
  "ECR-" + createHash("sha256")
    .update(`${workspaceId}\0${evolutionRunId}`, "utf8")
    .digest("hex");

const requireIdentity = (workspaceId, evolutionRunId) => {
  if (
    typeof workspaceId !== "string" ||
    workspaceId.length === 0 ||
    typeof evolutionRunId !== "string" ||
    evolutionRunId.length === 0
  ) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "checkpoint identity is invalid");
  }
};

const componentId = (prefix, value) =>
  prefix + "-" + hashEvolutionJson(value).slice("sha256:".length);

const requireUnicodeScalarString = (value) => {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        fail(
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          "checkpoint string contains a lone surrogate",
        );
      }
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "checkpoint string contains a lone surrogate",
      );
    }
  }
  return value;
};

const evolutionCanonicalJson = (value, ancestors = new Set()) => {
  if (value === null || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(requireUnicodeScalarString(value));
  }
  if (typeof value === "number") {
    if (
      !Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "checkpoint number is outside the finite safe JSON domain",
      );
    }
    return JSON.stringify(value);
  }
  if (typeof value !== "object" || ancestors.has(value)) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "checkpoint is not acyclic JSON data");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      requireDenseArray(value, "checkpoint array", "EVOLUTION_CHECKPOINT_INPUT_INVALID");
      return `[${value.map((entry) => evolutionCanonicalJson(entry, ancestors)).join(",")}]`;
    }
    const record = requirePlainRecord(value, "checkpoint object", {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    return `{${Object.keys(record)
      .map((key) => requireUnicodeScalarString(key))
      .sort()
      .map((key) =>
        `${JSON.stringify(key)}:${evolutionCanonicalJson(record[key], ancestors)}`)
      .join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
};

export const canonicalEvolutionCheckpointJson = (value) =>
  evolutionCanonicalJson(value);

const hashEvolutionJson = (value) =>
  "sha256:" + createHash("sha256")
    .update(evolutionCanonicalJson(value), "utf8")
    .digest("hex");

const detachedEvolution = (value) =>
  deepFreeze(JSON.parse(evolutionCanonicalJson(value)));

const COUNCIL_LANES = Object.freeze(["codex", "claude"]);

const promptHash = (prompt) =>
  "sha256:" + createHash("sha256").update(prompt, "utf8").digest("hex");

const requireStringArray = (value, label, { minItems = 0 } = {}) => {
  const entries = requireDenseArray(
    value,
    label,
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  if (entries.length < minItems) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", `${label} is incomplete`);
  }
  for (let index = 0; index < entries.length; index += 1) {
    requireString(entries[index], `${label}[${index}]`, {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
  }
  return entries;
};

const validateCouncilAttempt = ({
  value,
  label,
  expectedIndex,
  expectedPromptHash,
  kind,
}) => {
  const attempt = requirePlainRecord(value, label, {
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  if (
    !Number.isSafeInteger(attempt.attempt_index) ||
    attempt.attempt_index !== expectedIndex ||
    attempt.prompt_hash !== expectedPromptHash ||
    !new Set(["FAILED", "SUCCEEDED"]).has(attempt.status)
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      `${label} index, prompt, or status is invalid`,
    );
  }
  requireHash(
    attempt.prompt_hash,
    `${label}.prompt_hash`,
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  requirePlainRecord(attempt.model_routing_receipt, `${label}.model_routing_receipt`, {
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  if (attempt.status === "FAILED") {
    exactKeys(
      attempt,
      [
        "attempt_index",
        "prompt_hash",
        "model_routing_receipt",
        "status",
        "failure_class",
      ],
      label,
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    requireString(attempt.failure_class, `${label}.failure_class`, {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    return attempt;
  }
  if (kind === "proposal") {
    exactKeys(
      attempt,
      [
        "attempt_index",
        "prompt_hash",
        "model_routing_receipt",
        "status",
        "brief",
        "council_brief_artifact",
      ],
      label,
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    requirePlainRecord(attempt.brief, `${label}.brief`, {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    requirePlainRecord(
      attempt.council_brief_artifact,
      `${label}.council_brief_artifact`,
      { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
    );
    return attempt;
  }
  exactKeys(
    attempt,
    [
      "attempt_index",
      "prompt_hash",
      "model_routing_receipt",
      "status",
      "cross_examination",
      "cross_examination_artifacts",
    ],
    label,
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  requirePlainRecord(attempt.cross_examination, `${label}.cross_examination`, {
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  const artifacts = requireDenseArray(
    attempt.cross_examination_artifacts,
    `${label}.cross_examination_artifacts`,
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  if (artifacts.length === 0) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      `${label} has no cross-examination artifact`,
    );
  }
  return attempt;
};

const validateCouncilAttemptRound = (
  value,
  captured,
  evolutionRunId,
  { expectedGeneration, complete },
) => {
  const partial = exactKeys(
    value,
    [
      "record_version",
      "evolution_run_id",
      "generation",
      "parent_ids",
      "phase",
      "proposal_prompts",
      "proposal_attempts",
      "cross_exam_prompts",
      "cross_exam_attempts",
      "round_hash",
    ],
    "partial council round",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  const parentIds = requireStringArray(
    partial.parent_ids,
    "partial council round.parent_ids",
  );
  const proposalPrompts = exactKeys(
    partial.proposal_prompts,
    COUNCIL_LANES,
    "partial council proposal prompts",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  const proposalAttempts = exactKeys(
    partial.proposal_attempts,
    COUNCIL_LANES,
    "partial council proposal attempts",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  const crossAttempts = exactKeys(
    partial.cross_exam_attempts,
    COUNCIL_LANES,
    "partial council cross-examination attempts",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  if (
    partial.record_version !== "council-partial-v1" ||
    partial.evolution_run_id !== evolutionRunId ||
    partial.generation !== expectedGeneration ||
    parentIds.length !== (expectedGeneration === 0 ? 0 : 1) ||
    !(complete
      ? partial.phase === "COMPLETE"
      : new Set(["PROPOSALS", "CROSS_EXAMINATION"]).has(partial.phase)) ||
    partial.round_hash !== hashEvolutionJson(withoutKey(partial, "round_hash"))
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "partial council round does not re-derive",
    );
  }
  requireHash(
    partial.round_hash,
    "partial council round.round_hash",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  const populationIds = new Set(
    captured.population.map((candidate) => candidate.candidate_id),
  );
  if (parentIds.some((candidateId) => !populationIds.has(candidateId))) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "partial council parent is absent from the checkpoint population",
    );
  }
  let crossPrompts = null;
  if (partial.cross_exam_prompts !== null) {
    crossPrompts = exactKeys(
      partial.cross_exam_prompts,
      COUNCIL_LANES,
      "partial council cross-examination prompts",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
  }
  const proposalSucceeded = new Map();
  const crossSucceeded = new Map();
  let attemptedCount = 0;
  for (const lane of COUNCIL_LANES) {
    const proposalPrompt = requireString(
      proposalPrompts[lane],
      `partial council proposal prompt ${lane}`,
      { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
    );
    const laneProposalAttempts = requireDenseArray(
      proposalAttempts[lane],
      `partial council proposal attempts ${lane}`,
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    ).map((attempt, index) => validateCouncilAttempt({
      value: attempt,
      label: `partial council proposal attempt ${lane}[${index}]`,
      expectedIndex: index + 1,
      expectedPromptHash: promptHash(proposalPrompt),
      kind: "proposal",
    }));
    attemptedCount += laneProposalAttempts.length;
    const proposalSuccesses = laneProposalAttempts.filter(
      (attempt) => attempt.status === "SUCCEEDED",
    );
    if (
      proposalSuccesses.length > 1 ||
      (proposalSuccesses.length === 1 &&
        laneProposalAttempts.at(-1) !== proposalSuccesses[0])
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "partial council proposal attempts continued after success",
      );
    }
    proposalSucceeded.set(lane, proposalSuccesses.at(0) ?? null);

    const expectedCrossPrompt = crossPrompts === null
      ? null
      : requireString(
          crossPrompts[lane],
          `partial council cross-examination prompt ${lane}`,
          { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
        );
    const laneCrossAttempts = requireDenseArray(
      crossAttempts[lane],
      `partial council cross-examination attempts ${lane}`,
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    if (expectedCrossPrompt === null && laneCrossAttempts.length !== 0) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "partial council cross-examination ran before prompts were sealed",
      );
    }
    const validatedCrossAttempts = laneCrossAttempts.map((attempt, index) =>
      validateCouncilAttempt({
        value: attempt,
        label: `partial council cross-examination attempt ${lane}[${index}]`,
        expectedIndex: index + 1,
        expectedPromptHash: promptHash(expectedCrossPrompt ?? ""),
        kind: "cross_examination",
      }));
    attemptedCount += validatedCrossAttempts.length;
    const crossSuccesses = validatedCrossAttempts.filter(
      (attempt) => attempt.status === "SUCCEEDED",
    );
    if (
      crossSuccesses.length > 1 ||
      (crossSuccesses.length === 1 &&
        validatedCrossAttempts.at(-1) !== crossSuccesses[0])
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "partial council cross-examination attempts continued after success",
      );
    }
    crossSucceeded.set(lane, crossSuccesses.at(0) ?? null);
  }
  const allProposalsSucceeded = COUNCIL_LANES.every(
    (lane) => proposalSucceeded.get(lane) !== null,
  );
  const allCrossExaminationsSucceeded = COUNCIL_LANES.every(
    (lane) => crossSucceeded.get(lane) !== null,
  );
  const phaseIsInvalid = complete
    ? partial.phase !== "COMPLETE" ||
      !allProposalsSucceeded ||
      crossPrompts === null ||
      !allCrossExaminationsSucceeded
    : (partial.phase === "PROPOSALS" &&
        (crossPrompts !== null || allProposalsSucceeded)) ||
      (partial.phase === "CROSS_EXAMINATION" &&
        (!allProposalsSucceeded ||
          crossPrompts === null ||
          allCrossExaminationsSucceeded));
  if (attemptedCount === 0 || phaseIsInvalid) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "partial council phase is inconsistent with its sealed attempts",
    );
  }
  return partial;
};

const validatePartialCouncilRound = (value, captured, evolutionRunId) =>
  validateCouncilAttemptRound(value, captured, evolutionRunId, {
    expectedGeneration: captured.generation,
    complete: false,
  });

const validateCompletedCouncilRound = (
  value,
  captured,
  evolutionRunId,
  expectedGeneration,
) => validateCouncilAttemptRound(value, captured, evolutionRunId, {
  expectedGeneration,
  complete: true,
});

/** Validate the canonical StageEvaluationResult schema and its self-hash.
 *
 * This is shared by checkpoint persistence and terminal replay so the two
 * authorities cannot silently accept different representations of a hidden
 * or replication-stage result.
 */
export const validateEvolutionStageEvaluationResult = (value) => {
  const result = exactKeys(
    value,
    STAGE_EVALUATION_RESULT_KEYS,
    "stage evaluation result",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  for (const field of [
    "stage_result_id",
    "cascade_plan_id",
    "candidate_id",
    "stage_id",
    "uncertainty_summary",
  ]) {
    requireString(result[field], `stage evaluation result.${field}`, {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
  }
  if (!STAGE_EVALUATION_RESULT_STATUSES.has(result.status)) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "stage evaluation result.status is invalid",
    );
  }
  requirePlainRecord(result.metric_values, "stage evaluation result.metric_values", {
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  requireStringArray(
    result.artifact_ids,
    "stage evaluation result.artifact_ids",
  );
  requireStringArray(
    result.effect_receipt_ids,
    "stage evaluation result.effect_receipt_ids",
  );
  requireTimestamp(
    result.started_at,
    "stage evaluation result.started_at",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  requireTimestamp(
    result.completed_at,
    "stage evaluation result.completed_at",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  requireHash(
    result.result_hash,
    "stage evaluation result.result_hash",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  if (result.result_hash !== hashEvolutionJson(withoutKey(result, "result_hash"))) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "stage evaluation result self-hash changed",
    );
  }
  return detachedEvolution(result);
};

const negativeKnowledgeCandidateId = (entry, index) => {
  if (typeof entry === "string" && entry.length > 0) return entry;
  const record = requirePlainRecord(
    entry,
    `checkpoint state.negative_knowledge[${index}]`,
    { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
  );
  return requireString(
    record.candidate_id,
    `checkpoint state.negative_knowledge[${index}].candidate_id`,
    { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
  );
};

const validateEvolutionCheckpoint = (value, evolutionRunId) => {
  const checkpoint = requirePlainRecord(value, "evolution checkpoint", {
    allowedKeys: EVOLUTION_CHECKPOINT_ALLOWED_KEYS,
    requiredKeys: EVOLUTION_CHECKPOINT_REQUIRED_KEYS,
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  requireString(checkpoint.checkpoint_id, "evolution checkpoint.checkpoint_id", {
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  requireString(
    checkpoint.evolution_run_id,
    "evolution checkpoint.evolution_run_id",
    { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
  );
  if (checkpoint.evolution_run_id !== evolutionRunId) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "checkpoint belongs to another run");
  }
  if (!Number.isSafeInteger(checkpoint.generation) || checkpoint.generation < 0) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "checkpoint generation is invalid");
  }
  requireStringArray(
    checkpoint.population_artifact_ids,
    "evolution checkpoint.population_artifact_ids",
    { minItems: 1 },
  );
  requireStringArray(
    checkpoint.island_state_ids,
    "evolution checkpoint.island_state_ids",
    { minItems: 1 },
  );
  for (const key of [
    "archive_snapshot_id",
    "operator_bandit_state_id",
    "budget_state_id",
    "sequential_testing_ledger_id",
  ]) {
    requireString(checkpoint[key], `evolution checkpoint.${key}`, {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
  }
  requireHash(
    checkpoint.evaluator_bundle_hash,
    "evolution checkpoint.evaluator_bundle_hash",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  requireHash(
    checkpoint.checkpoint_hash,
    "evolution checkpoint.checkpoint_hash",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  requireTimestamp(
    checkpoint.created_at,
    "evolution checkpoint.created_at",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  const hasExternalId = Object.hasOwn(
    checkpoint,
    "external_backend_state_artifact_id",
  );
  const hasExternalHash = Object.hasOwn(
    checkpoint,
    "external_backend_state_hash",
  );
  if (hasExternalId !== hasExternalHash) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "external backend checkpoint binding is incomplete",
    );
  }
  if (hasExternalId) {
    requireString(
      checkpoint.external_backend_state_artifact_id,
      "evolution checkpoint.external_backend_state_artifact_id",
      { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
    );
    requireHash(
      checkpoint.external_backend_state_hash,
      "evolution checkpoint.external_backend_state_hash",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
  }
  if (
    checkpoint.checkpoint_hash !==
      hashEvolutionJson(withoutKey(checkpoint, "checkpoint_hash"))
  ) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "checkpoint self-hash changed");
  }
  return checkpoint;
};

const validateImportedRunRecord = (value) => {
  const record = exactKeys(
    value,
    IMPORTED_RUN_RECORD_KEYS,
    "external backend imported run record",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  for (const [key, constraints] of [
    ["import_id", { min: 3, max: 128 }],
    ["source_version", { min: 0 }],
    ["target_version", { min: 0 }],
    ["source_run_id", { min: 3, max: 128 }],
    ["target_session_id", { min: 3, max: 128 }],
    ["migration_plan_id", { min: 3, max: 128 }],
  ]) {
    requireString(record[key], `imported run record.${key}`, {
      ...constraints,
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
  }
  requireHash(
    record.source_snapshot_hash,
    "imported run record.source_snapshot_hash",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  if (!IMPORTED_RUN_PHASES.has(record.derived_phase)) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "imported run phase is invalid");
  }
  requireStringArray(
    record.unconverted_fields,
    "imported run record.unconverted_fields",
  );
  if (typeof record.manufactured_receipts !== "boolean") {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "imported run manufactured_receipts is invalid",
    );
  }
  requireTimestamp(
    record.imported_at,
    "imported run record.imported_at",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  requireHash(
    record.record_hash,
    "imported run record.record_hash",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  if (record.record_hash !== hashEvolutionJson(withoutKey(record, "record_hash"))) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "imported run record self-hash changed");
  }
  return record;
};

const genomeComponentReferences = (genome) => [
  { relationship: "scope_vector", logical_id: genome.scope_vector_id },
  { relationship: "mechanism_graph", logical_id: genome.mechanism_graph_id },
  ...genome.prediction_gene_ids.map((logical_id) => ({
    relationship: "prediction_gene",
    logical_id,
  })),
  ...genome.falsifier_gene_ids.map((logical_id) => ({
    relationship: "falsifier_gene",
    logical_id,
  })),
  ...genome.alternative_hypothesis_ids.map((logical_id) => ({
    relationship: "alternative_hypothesis",
    logical_id,
  })),
  ...genome.measurement_contract_ids.map((logical_id) => ({
    relationship: "measurement_contract",
    logical_id,
  })),
  { relationship: "validation_plan", logical_id: genome.validation_plan_id },
];

const compareCodePoints = (left, right) => left < right ? -1 : left > right ? 1 : 0;

const candidateGenomeVariant = (genome) => {
  const matches = CANDIDATE_GENOME_VARIANTS.filter(
    (variant) =>
      typeof genome[variant.identityField] === "string" &&
      genome[variant.identityField].length > 0,
  );
  if (matches.length !== 1) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "candidate genome type is ambiguous");
  }
  return matches[0];
};

const validateCandidateClosure = (dossier, variant) => {
  const genome = dossier.genome;
  if (!variant.hasComponentClosure) {
    const closure = exactKeys(
      dossier.component_closure,
      COMPONENT_CLOSURE_KEYS,
      "checkpoint population candidate.component_closure",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    const isSeed =
      dossier.lane === "seed" &&
      closure.status === "PREEXISTING_REFERENCES" &&
      typeof dossier.source_artifact_id === "string" &&
      dossier.source_artifact_id.length > 0;
    const isShinkaImplementation =
      variant.identityField === "experiment_genome_id" &&
      dossier.lane === "shinka" &&
      closure.status === "IMPLEMENTATION_ONLY_FROM_PARENT" &&
      dossier.source_artifact_id === null &&
      dossier.parent_ids.length === 1;
    if (
      (!isSeed && !isShinkaImplementation) ||
      requireDenseArray(
        dossier.component_artifacts,
        "checkpoint population candidate.component_artifacts",
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      ).length !== 0 ||
      requireDenseArray(
        closure.references,
        "checkpoint population candidate.component_closure.references",
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      ).length !== 0 ||
      requireStringArray(
        closure.unresolved_logical_ids,
        "checkpoint population candidate.component_closure.unresolved_logical_ids",
      ).length !== 0
    ) {
      fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "seed component closure is invalid");
    }
    return dossier.component_artifacts;
  }
  for (const key of [
    "scope_vector_id",
    "mechanism_graph_id",
    "validation_plan_id",
  ]) {
    requireString(genome[key], `checkpoint population candidate.genome.${key}`, {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
  }
  for (const key of [
    "prediction_gene_ids",
    "falsifier_gene_ids",
    "alternative_hypothesis_ids",
    "measurement_contract_ids",
  ]) {
    requireStringArray(
      genome[key],
      `checkpoint population candidate.genome.${key}`,
      { minItems: key === "alternative_hypothesis_ids" ? 0 : 1 },
    );
  }
  const componentArtifacts = requireDenseArray(
    dossier.component_artifacts,
    "checkpoint population candidate.component_artifacts",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  const artifactsByReference = new Map();
  const artifactIds = new Set();
  for (let index = 0; index < componentArtifacts.length; index += 1) {
    const component = exactKeys(
      componentArtifacts[index],
      COMPONENT_ARTIFACT_KEYS,
      `checkpoint population candidate.component_artifacts[${index}]`,
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    for (const key of ["artifact_id", "logical_id", "artifact_type"] ) {
      requireString(
        component[key],
        `checkpoint population candidate.component_artifacts[${index}].${key}`,
        { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
      );
    }
    requireHash(
      component.content_hash,
      `checkpoint population candidate.component_artifacts[${index}].content_hash`,
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    if (!Object.hasOwn(COMPONENT_PREFIXES, component.artifact_type)) {
      fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "candidate component type is invalid");
    }
    const expectedHash = hashEvolutionJson(component.value);
    const expectedId =
      COMPONENT_PREFIXES[component.artifact_type] +
      "-" +
      expectedHash.slice("sha256:".length);
    if (
      component.content_hash !== expectedHash ||
      component.artifact_id !== expectedId ||
      artifactIds.has(component.artifact_id)
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "candidate component identity does not match its exact bytes",
      );
    }
    artifactIds.add(component.artifact_id);
    const referenceKey = `${component.artifact_type}\0${component.logical_id}`;
    if (artifactsByReference.has(referenceKey)) {
      fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "candidate component is duplicated");
    }
    artifactsByReference.set(referenceKey, component);
  }
  const closure = exactKeys(
    dossier.component_closure,
    COMPONENT_CLOSURE_KEYS,
    "checkpoint population candidate.component_closure",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  requireString(closure.status, "checkpoint population candidate.component_closure.status", {
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  const references = requireDenseArray(
    closure.references,
    "checkpoint population candidate.component_closure.references",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  ).map((reference, index) => {
    const validated = exactKeys(
      reference,
      COMPONENT_REFERENCE_KEYS,
      `checkpoint population candidate.component_closure.references[${index}]`,
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    for (const key of COMPONENT_REFERENCE_KEYS) {
      requireString(
        validated[key],
        `checkpoint population candidate.component_closure.references[${index}].${key}`,
        { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
      );
    }
    return validated;
  });
  const unresolved = requireStringArray(
    closure.unresolved_logical_ids,
    "checkpoint population candidate.component_closure.unresolved_logical_ids",
  );
  const genomeReferences = genomeComponentReferences(genome);
  if (dossier.lane === "seed") {
    if (
      closure.status !== "PREEXISTING_REFERENCES" ||
      componentArtifacts.length !== 0 ||
      references.length !== 0 ||
      evolutionCanonicalJson([...unresolved].sort()) !==
        evolutionCanonicalJson(
          [...new Set(genomeReferences.map((entry) => entry.logical_id))].sort(),
        ) ||
      typeof dossier.source_artifact_id !== "string" ||
      dossier.source_artifact_id.length === 0
    ) {
      fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "seed component closure is invalid");
    }
    return componentArtifacts;
  }
  const unresolvedGenomeIds = [
    ...new Set(genomeReferences.map((entry) => entry.logical_id)),
  ].sort(compareCodePoints);
  if (closure.status === "DRAFT_UNRESOLVED_COMPONENTS") {
    if (
      genome.status !== "DRAFT" ||
      componentArtifacts.length !== 0 ||
      references.length !== 0 ||
      evolutionCanonicalJson([...unresolved].sort(compareCodePoints)) !==
        evolutionCanonicalJson(unresolvedGenomeIds) ||
      dossier.source_artifact_id !== null
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "draft candidate component closure is invalid",
      );
    }
    return componentArtifacts;
  }
  fail(
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    "generated hypothesis component closure is unsupported until every canonical component schema is ratified",
  );
};

const candidateArtifactId = (candidate) => {
  const dossier = exactKeys(
    candidate,
    CANDIDATE_DOSSIER_KEYS,
    "checkpoint population candidate",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  const logicalId = requireString(
    dossier.candidate_id,
    "checkpoint population candidate.candidate_id",
    { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
  );
  const genome = requirePlainRecord(
    dossier.genome,
    "checkpoint population candidate.genome",
    { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
  );
  const variant = candidateGenomeVariant(genome);
  if (genome[variant.identityField] !== logicalId) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "candidate logical identity does not match its genome",
    );
  }
  if (
    !Number.isSafeInteger(dossier.generation) ||
    dossier.generation < 0 ||
    typeof dossier.lane !== "string" ||
    dossier.lane.length === 0
  ) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "candidate dossier generation or lane is invalid");
  }
  requireStringArray(dossier.parent_ids, "checkpoint population candidate.parent_ids");
  requireString(dossier.operator, "checkpoint population candidate.operator", {
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  requireStringArray(
    dossier.evidence_links,
    "checkpoint population candidate.evidence_links",
  );
  if (!(dossier.brief === null || typeof dossier.brief === "object")) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "candidate dossier brief is invalid");
  }
  for (const key of ["admission", "novelty_status"]) {
    requireString(dossier[key], `checkpoint population candidate.${key}`, {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
  }
  for (const key of ["admission_record", "model_routing_receipt"]) {
    if (!(dossier[key] === null || typeof dossier[key] === "object")) {
      fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", `candidate dossier ${key} is invalid`);
    }
  }
  const artifactId = dossier.artifact_id;
  requireString(artifactId, "checkpoint population candidate.artifact_id", {
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  if (artifactId !== componentId(variant.prefix, genome)) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "candidate artifact identity does not match its exact genome bytes",
    );
  }
  validateCandidateClosure(dossier, variant);
  return artifactId;
};

const candidateArtifactRegistration = (candidate) => {
  const variant = candidateGenomeVariant(candidate.genome);
  return {
    artifactId: candidate.artifact_id,
    artifactType: variant.artifactType,
    schemaRef: variant.schemaRef,
  };
};

const checkpointComponents = (captured) => {
  const archiveComponent = {
    archive: captured.archive,
    negative_knowledge: captured.negative_knowledge,
  };
  const lanes = [...new Set(captured.population.map((candidate) => candidate.lane))]
    .sort();
  if (
    lanes.length === 0 ||
    lanes.some((lane) => typeof lane !== "string" || lane.length === 0)
  ) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "checkpoint population lane is invalid");
  }
  const islandComponents = lanes.map((lane) => ({
    lane,
    generation: captured.generation,
    occupant_ids: captured.population
      .filter((candidate) => candidate.lane === lane)
      .map((candidate) => candidate.candidate_id),
  }));
  const budgetComponent = captured.budget_state === undefined
    ? {
        generation: captured.generation,
        candidate_count: captured.population.length,
      }
    : requirePlainRecord(captured.budget_state, "checkpoint state.budget_state", {
        code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      });
  if (
    budgetComponent.generation !== captured.generation ||
    budgetComponent.candidate_count !== captured.population.length
  ) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "checkpoint budget state is inconsistent");
  }
  return { archiveComponent, budgetComponent, islandComponents };
};

const checkpointScientificArtifacts = (captured) => {
  const collected = new Map();
  const addSelfHashed = ({
    value,
    idField,
    hashField,
    artifactType,
    inputArtifactIds = [],
    schemaRef = null,
  }) => {
    const artifact = requirePlainRecord(value, artifactType, {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    const artifactId = requireString(artifact[idField], `${artifactType}.${idField}`, {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    requireHash(
      artifact[hashField],
      `${artifactType}.${hashField}`,
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    if (artifact[hashField] !== hashEvolutionJson(withoutKey(artifact, hashField))) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        `${artifactType} self-hash changed`,
      );
    }
    const serialized = evolutionCanonicalJson(artifact);
    const prior = collected.get(artifactId);
    if (prior !== undefined && prior.serialized !== serialized) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        `${artifactType} identity names different bytes`,
      );
    }
    collected.set(artifactId, {
      artifactId,
      artifactType,
      inputArtifactIds: [
        ...new Set([
          ...(prior?.inputArtifactIds ?? []),
          ...inputArtifactIds,
        ]),
      ],
      schemaRef,
      serialized,
      value: artifact,
    });
  };
  const addContentIdentified = ({
    value,
    idField,
    idPrefix,
    artifactType,
    schemaRef,
  }) => {
    const artifact = requirePlainRecord(value, artifactType, {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    const artifactId = requireString(
      artifact[idField],
      `${artifactType}.${idField}`,
      { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
    );
    if (artifactId !== componentId(idPrefix, withoutKey(artifact, idField))) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        `${artifactType} identity changed`,
      );
    }
    const serialized = evolutionCanonicalJson(artifact);
    const prior = collected.get(artifactId);
    if (prior !== undefined && prior.serialized !== serialized) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        `${artifactType} identity names different bytes`,
      );
    }
    collected.set(artifactId, {
      artifactId,
      artifactType,
      schemaRef,
      serialized,
      value: artifact,
    });
  };
  const addCouncilBrief = (value, routingReceiptId = null) => addSelfHashed({
    value,
    idField: "brief_id",
    hashField: "brief_hash",
    artifactType: "council_brief",
    inputArtifactIds: routingReceiptId === null ? [] : [routingReceiptId],
    schemaRef:
      "https://epistemic-foundry.local/schemas/council-brief.schema.json",
  });
  const addCrossExamination = (value) => addSelfHashed({
    value,
    idField: "cross_exam_id",
    hashField: "record_hash",
    artifactType: "cross_examination",
    schemaRef:
      "https://epistemic-foundry.local/schemas/cross-examination.schema.json",
  });
  const addRoutingReceipt = (value) => addSelfHashed({
    value,
    idField: "receipt_id",
    hashField: "receipt_hash",
    artifactType: "model_routing_receipt",
    schemaRef:
      "https://epistemic-foundry.local/schemas/model-routing-receipt.schema.json",
  });
  const addParentSelectionReceipt = (value) => {
    const receipt = requirePlainRecord(value, "parent selection receipt", {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    const eligible = requireStringArray(
      receipt.eligible_candidate_ids,
      "parent selection receipt.eligible_candidate_ids",
      { minItems: 1 },
    );
    const selected = requireStringArray(
      receipt.selected_parent_ids,
      "parent selection receipt.selected_parent_ids",
      { minItems: 1 },
    );
    const populationIds = new Set(captured.population.map((candidate) => candidate.candidate_id));
    const eligibleSet = new Set(eligible);
    if (
      receipt.evolution_run_id !== captured.checkpoint.evolution_run_id ||
      eligible.some((candidateId) => !populationIds.has(candidateId)) ||
      selected.some((candidateId) => !eligibleSet.has(candidateId))
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "parent selection receipt is not bound to the checkpoint population",
      );
    }
    addSelfHashed({
      value: receipt,
      idField: "receipt_id",
      hashField: "receipt_hash",
      artifactType: "parent_selection_receipt",
      schemaRef:
        "https://epistemic-foundry.local/schemas/parent-selection-receipt.schema.json",
    });
  };
  const addContentBoundEnvelope = ({
    value,
    expectedArtifactType,
    idPrefix,
  }) => {
    const envelope = requirePlainRecord(value, expectedArtifactType, {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    exactKeys(
      envelope,
      ["artifact_id", "artifact_type", "content_hash", "value"],
      expectedArtifactType,
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    const artifactId = requireString(
      envelope.artifact_id,
      `${expectedArtifactType}.artifact_id`,
      { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
    );
    const contentHash = requireHash(
      envelope.content_hash,
      `${expectedArtifactType}.content_hash`,
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    if (
      envelope.artifact_type !== expectedArtifactType ||
      contentHash !== hashEvolutionJson(envelope.value) ||
      artifactId !== idPrefix + contentHash.slice("sha256:".length)
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        `${expectedArtifactType} envelope does not re-derive`,
      );
    }
    const serialized = evolutionCanonicalJson(envelope.value);
    const prior = collected.get(artifactId);
    if (prior !== undefined && prior.serialized !== serialized) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        `${expectedArtifactType} identity names different bytes`,
      );
    }
    collected.set(artifactId, {
      artifactId,
      artifactType: expectedArtifactType,
      schemaRef: null,
      serialized,
      value: envelope.value,
    });
  };
  const addLane = (value) => {
    const lane = requirePlainRecord(value, "checkpoint council lane", {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    if (lane.council_brief_artifact !== undefined) {
      addCouncilBrief(
        lane.council_brief_artifact,
        lane.model_routing_receipt?.receipt_id ?? null,
      );
    }
    if (lane.model_routing_receipt !== undefined) {
      addRoutingReceipt(lane.model_routing_receipt);
    }
    if (lane.cross_examination_routing_receipt !== undefined) {
      addRoutingReceipt(lane.cross_examination_routing_receipt);
    }
    if (lane.cross_examination_artifacts !== undefined) {
      for (const record of requireDenseArray(
        lane.cross_examination_artifacts,
        "checkpoint council cross-examinations",
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      )) {
        addCrossExamination(record);
      }
    }
  };

  if (captured.council !== undefined && captured.council !== null) {
    const council = requirePlainRecord(captured.council, "checkpoint council", {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    for (const laneName of Object.keys(council).sort()) addLane(council[laneName]);
  }
  if (captured.partial_council_round !== undefined) {
    const partial = requirePlainRecord(
      captured.partial_council_round,
      "partial council round",
      { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
    );
    for (const lane of COUNCIL_LANES) {
      for (const attempt of partial.proposal_attempts[lane]) {
        addRoutingReceipt(attempt.model_routing_receipt);
        if (attempt.status === "SUCCEEDED") {
          addCouncilBrief(
            attempt.council_brief_artifact,
            attempt.model_routing_receipt.receipt_id,
          );
        }
      }
      for (const attempt of partial.cross_exam_attempts[lane]) {
        addRoutingReceipt(attempt.model_routing_receipt);
        if (attempt.status === "SUCCEEDED") {
          for (const artifact of attempt.cross_examination_artifacts) {
            addCrossExamination(artifact);
          }
        }
      }
    }
  }
  if (captured.challenge_history !== undefined) {
    for (const rawChallenge of requireDenseArray(
      captured.challenge_history,
      "checkpoint challenge history",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    )) {
      const challenge = requirePlainRecord(rawChallenge, "Red Queen round dossier", {
        code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      });
      const challengeId = requireString(
        challenge.challenge_artifact_id,
        "Red Queen round dossier.challenge_artifact_id",
        { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
      );
      const round = exactKeys(
        challenge.red_queen_round,
        [
          "round_id",
          "evolution_run_id",
          "generation",
          "hypothesis_candidate_ids",
          "challenge_candidate_ids",
          "match_ids",
          "survivor_ids",
          "refuted_ids",
          "new_boundary_condition_ids",
          "challenge_overfit_checks",
          "round_hash",
        ],
        "Red Queen round",
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      );
      const hypothesisCandidateIds = requireStringArray(
        round.hypothesis_candidate_ids,
        "Red Queen hypothesis candidate IDs",
        { minItems: 1 },
      );
      const populationGenomeByCandidate = new Map(
        captured.population.map((candidate) => [
          candidate.candidate_id,
          candidate.genome.genome_id ??
            candidate.genome.experiment_genome_id ??
            candidate.genome.challenge_genome_id,
        ]),
      );
      const populationCandidateById = new Map(
        captured.population.map((candidate) => [candidate.candidate_id, candidate]),
      );
      const challengeCandidateIds = requireStringArray(
        round.challenge_candidate_ids,
        "Red Queen challenge candidate IDs",
        { minItems: 1 },
      );
      const matchIds = requireStringArray(
        round.match_ids,
        "Red Queen match IDs",
        { minItems: 1 },
      );
      requireStringArray(round.survivor_ids, "Red Queen survivor IDs");
      requireStringArray(round.refuted_ids, "Red Queen refuted IDs");
      requireStringArray(
        round.new_boundary_condition_ids,
        "Red Queen boundary condition IDs",
      );
      requireStringArray(
        round.challenge_overfit_checks,
        "Red Queen challenge overfit checks",
        { minItems: 1 },
      );
      if (
        challengeId !== round.round_id ||
        round.evolution_run_id !== captured.checkpoint.evolution_run_id ||
        round.generation !== challenge.generation ||
        !Number.isSafeInteger(round.generation) ||
        round.generation < 0 ||
        round.generation > captured.generation ||
        challenge.scientific_survival_claimed !== false ||
        challenge.candidate_execution_status !== "NOT_RUN" ||
        challenge.challenge_status !== "UNRESOLVED" ||
        round.survivor_ids.length !== 0 ||
        round.refuted_ids.length !== 0
      ) {
        fail(
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          "Red Queen dossier overstates an unexecuted challenge",
        );
      }
      if (
        hypothesisCandidateIds.some(
          (candidateId) => !populationGenomeByCandidate.has(candidateId),
        )
      ) {
        fail(
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          "Red Queen round targets a candidate outside the checkpoint population",
        );
      }
      const completedAttempts = validateCompletedCouncilRound(
        challenge.council_attempt_round,
        captured,
        captured.checkpoint.evolution_run_id,
        challenge.generation,
      );
      const proposalSuccesses = new Map();
      const crossSuccesses = new Map();
      for (const lane of COUNCIL_LANES) {
        const proposal = latestSuccessfulAttempt(
          completedAttempts.proposal_attempts[lane],
        );
        const crossExam = latestSuccessfulAttempt(
          completedAttempts.cross_exam_attempts[lane],
        );
        if (proposal === null || crossExam === null) {
          fail(
            "EVOLUTION_CHECKPOINT_INPUT_INVALID",
            "completed council attempt round lost a successful lane",
          );
        }
        proposalSuccesses.set(lane, proposal);
        crossSuccesses.set(lane, crossExam);
        for (const attempt of completedAttempts.proposal_attempts[lane]) {
          addRoutingReceipt(attempt.model_routing_receipt);
          if (attempt.status === "SUCCEEDED") {
            addCouncilBrief(
              attempt.council_brief_artifact,
              attempt.model_routing_receipt.receipt_id,
            );
          }
        }
        for (const attempt of completedAttempts.cross_exam_attempts[lane]) {
          addRoutingReceipt(attempt.model_routing_receipt);
          if (attempt.status === "SUCCEEDED") {
            for (const artifact of attempt.cross_examination_artifacts) {
              addCrossExamination(artifact);
            }
          }
        }
      }
      const hypothesisCandidates = hypothesisCandidateIds.map(
        (candidateId) => populationCandidateById.get(candidateId),
      );
      const expectedCouncilBriefs = COUNCIL_LANES.map(
        (lane) => proposalSuccesses.get(lane).council_brief_artifact,
      );
      const expectedCrossExaminations = COUNCIL_LANES.flatMap(
        (lane) => crossSuccesses.get(lane).cross_examination_artifacts,
      );
      const councilBriefs = requireDenseArray(
        challenge.council_brief_artifacts,
        "red queen challenge council briefs",
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      );
      const crossExaminations = requireDenseArray(
        challenge.cross_examination_artifacts,
        "red queen challenge cross-examinations",
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      );
      if (
        hypothesisCandidates.length !== COUNCIL_LANES.length ||
        hypothesisCandidates.some(
          (candidate, index) =>
            candidate === undefined ||
            candidate.lane !== COUNCIL_LANES[index] ||
            candidate.generation !== challenge.generation ||
            !sameEvolutionValue(
              candidate.parent_ids,
              completedAttempts.parent_ids,
            ) ||
            !sameEvolutionValue(
              candidate.brief,
              proposalSuccesses.get(COUNCIL_LANES[index]).brief,
            ) ||
            !sameEvolutionValue(
              candidate.model_routing_receipt,
              proposalSuccesses.get(COUNCIL_LANES[index]).model_routing_receipt,
            ),
        ) ||
        !sameEvolutionValue(councilBriefs, expectedCouncilBriefs) ||
        !sameEvolutionValue(crossExaminations, expectedCrossExaminations)
      ) {
        fail(
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          "completed council attempts do not bind their generated candidates and challenges",
        );
      }
      addSelfHashed({
        value: round,
        idField: "round_id",
        hashField: "round_hash",
        artifactType: "red_queen_round",
        schemaRef:
          "https://epistemic-foundry.local/schemas/red-queen-round.schema.json",
      });
      const challengeGenomes = requireDenseArray(
        challenge.challenge_genomes,
        "Red Queen challenge genomes",
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      );
      const stageResults = requireDenseArray(
        challenge.stage_evaluation_results,
        "Red Queen stage results",
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      );
      const challengeResults = requireDenseArray(
        challenge.challenge_results,
        "Red Queen challenge results",
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      );
      const genomesById = new Map();
      for (const rawGenome of challengeGenomes) {
        const genome = exactKeys(
          rawGenome,
          [
            "challenge_genome_id",
            "target_genome_id",
            "challenge_class",
            "construction",
            "success_criterion",
            "required_capabilities",
            "safety_class",
            "lineage_id",
          ],
          "Red Queen challenge genome",
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        );
        for (const field of [
          "challenge_genome_id",
          "target_genome_id",
          "construction",
          "success_criterion",
          "lineage_id",
        ]) {
          requireString(genome[field], `Red Queen challenge genome.${field}`, {
            code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          });
        }
        requireStringArray(
          genome.required_capabilities,
          "Red Queen challenge genome.required_capabilities",
        );
        if (
          !new Set([
            "counterexample",
            "null_model",
            "confounder",
            "measurement_artifact",
            "scope_shift",
            "ood_shift",
            "leakage_probe",
            "adversarial_input",
            "replication_failure",
          ]).has(genome.challenge_class) ||
          !new Set(["safe", "controlled", "restricted"]).has(
            genome.safety_class,
          ) ||
          genomesById.has(genome.challenge_genome_id)
        ) {
          fail(
            "EVOLUTION_CHECKPOINT_INPUT_INVALID",
            "Red Queen challenge genome is invalid or duplicated",
          );
        }
        genomesById.set(genome.challenge_genome_id, genome);
        addContentIdentified({
          value: genome,
          idField: "challenge_genome_id",
          idPrefix: "CG",
          artifactType: "challenge_genome",
          schemaRef:
            "https://epistemic-foundry.local/schemas/challenge-genome.schema.json",
        });
      }
      const stagesById = new Map();
      for (const rawStageResult of stageResults) {
        const stageResult = validateEvolutionStageEvaluationResult(
          rawStageResult,
        );
        if (
          stageResult.status !== "NOT_RUN" ||
          stageResult.effect_receipt_ids.length !== 0 ||
          stagesById.has(stageResult.stage_result_id)
        ) {
          fail(
            "EVOLUTION_CHECKPOINT_INPUT_INVALID",
            "conceptual Red Queen stage is not a unique NOT_RUN result",
          );
        }
        stagesById.set(stageResult.stage_result_id, stageResult);
        addSelfHashed({
          value: stageResult,
          idField: "stage_result_id",
          hashField: "result_hash",
          artifactType: "stage_evaluation_result",
          schemaRef:
            "https://epistemic-foundry.local/schemas/stage-evaluation-result.schema.json",
        });
      }
      for (const result of challengeResults) {
        const capturedResult = exactKeys(
          result,
          [
            "challenge_result_id",
            "challenge_genome_id",
            "target_candidate_id",
            "stage_result_id",
            "outcome",
            "severity",
            "observed_effect",
            "reproduction_artifact_ids",
            "result_hash",
          ],
          "Red Queen challenge result",
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        );
        for (const field of [
          "challenge_result_id",
          "challenge_genome_id",
          "target_candidate_id",
          "stage_result_id",
          "observed_effect",
        ]) {
          requireString(capturedResult[field], `Red Queen challenge result.${field}`, {
            code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          });
        }
        const reproductionIds = requireStringArray(
          capturedResult.reproduction_artifact_ids,
          "Red Queen challenge reproduction artifact IDs",
        );
        const stageResult = stagesById.get(capturedResult.stage_result_id);
        if (
          capturedResult.outcome !== "INCONCLUSIVE" ||
          !new Set(["critical", "major", "minor"]).has(
            capturedResult.severity,
          ) ||
          reproductionIds.length !== 0 ||
          !genomesById.has(capturedResult.challenge_genome_id) ||
          genomesById.get(capturedResult.challenge_genome_id)?.target_genome_id !==
            populationGenomeByCandidate.get(capturedResult.target_candidate_id) ||
          stageResult === undefined ||
          stageResult.candidate_id !== capturedResult.target_candidate_id ||
          !hypothesisCandidateIds.includes(capturedResult.target_candidate_id)
        ) {
          fail(
            "EVOLUTION_CHECKPOINT_INPUT_INVALID",
            "a NOT_RUN conceptual challenge is not canonically candidate-bound",
          );
        }
        addSelfHashed({
          value: capturedResult,
          idField: "challenge_result_id",
          hashField: "result_hash",
          artifactType: "challenge_result",
          schemaRef:
            "https://epistemic-foundry.local/schemas/challenge-result.schema.json",
        });
      }
      const genomeIds = challengeGenomes.map(
        (genome) => genome.challenge_genome_id,
      );
      const resultIds = challengeResults.map(
        (result) => result.challenge_result_id,
      );
      if (
        challengeGenomes.length !== stageResults.length ||
        stageResults.length !== challengeResults.length ||
        new Set(genomeIds).size !== genomeIds.length ||
        new Set(resultIds).size !== resultIds.length ||
        evolutionCanonicalJson(round.challenge_candidate_ids) !==
          evolutionCanonicalJson(genomeIds) ||
        evolutionCanonicalJson(round.match_ids) !==
          evolutionCanonicalJson(resultIds) ||
        evolutionCanonicalJson(challengeCandidateIds) !==
          evolutionCanonicalJson(genomeIds) ||
        evolutionCanonicalJson(matchIds) !== evolutionCanonicalJson(resultIds)
      ) {
        fail(
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          "Red Queen round does not reconcile its canonical challenge records",
        );
      }
      for (const brief of councilBriefs) {
        addCouncilBrief(brief);
      }
      for (const crossExam of crossExaminations) {
        addCrossExamination(crossExam);
      }
    }
  }
  if (captured.parent_selection_history !== undefined) {
    for (const receipt of requireDenseArray(
      captured.parent_selection_history,
      "checkpoint parent selection history",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    )) {
      addParentSelectionReceipt(receipt);
    }
  }
  for (const candidate of captured.population) {
    if (candidate.model_routing_receipt !== null) {
      addRoutingReceipt(candidate.model_routing_receipt);
    }
  }
  if (captured.evaluations !== undefined) {
    const evaluations = requirePlainRecord(
      captured.evaluations,
      "checkpoint evaluations",
      { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
    );
    for (const candidateId of Object.keys(evaluations).sort()) {
      const evaluation = requirePlainRecord(
        evaluations[candidateId],
        `checkpoint evaluation ${candidateId}`,
        { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
      );
      if (evaluation.candidate_output_artifact !== undefined &&
          evaluation.candidate_output_artifact !== null) {
        addContentBoundEnvelope({
          value: evaluation.candidate_output_artifact,
          expectedArtifactType: "candidate_public_output",
          idPrefix: "COUT-",
        });
      }
      if (evaluation.public_evaluation_artifact !== undefined &&
          evaluation.public_evaluation_artifact !== null) {
        addContentBoundEnvelope({
          value: evaluation.public_evaluation_artifact,
          expectedArtifactType: "public_evaluation",
          idPrefix: "PEVAL-",
        });
      }
      if (evaluation.evidence_receipts === undefined) continue;
      for (const receipt of requireDenseArray(
        evaluation.evidence_receipts,
        `checkpoint evaluation ${candidateId} evidence receipts`,
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      )) {
        addSelfHashed({
          value: receipt,
          idField: "receipt_id",
          hashField: "receipt_hash",
          artifactType: "literature_structure_evaluation_receipt",
        });
      }
    }
  }
  if (captured.fitness_vectors !== undefined) {
    const vectors = requirePlainRecord(
      captured.fitness_vectors,
      "checkpoint fitness vectors",
      { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
    );
    for (const candidateId of Object.keys(vectors).sort()) {
      const vector = requirePlainRecord(
        vectors[candidateId],
        `fitness vector ${candidateId}`,
        { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
      );
      const artifactId = requireString(
        vector.fitness_vector_id,
        `fitness vector ${candidateId}.fitness_vector_id`,
        { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
      );
      if (vector.candidate_id !== candidateId) {
        fail(
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          "fitness vector is not candidate-bound",
        );
      }
      const serialized = evolutionCanonicalJson(vector);
      const prior = collected.get(artifactId);
      if (prior !== undefined && prior.serialized !== serialized) {
        fail(
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          "fitness vector identity names different bytes",
        );
      }
      collected.set(artifactId, {
        artifactId,
        artifactType: "fitness_vector",
        schemaRef:
          "https://epistemic-foundry.local/schemas/fitness-vector.schema.json",
        serialized,
        value: vector,
      });
    }
  }
  if (captured.hidden_evaluations !== undefined) {
    for (const evaluation of requireDenseArray(
      captured.hidden_evaluations,
      "checkpoint hidden evaluations",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    )) {
      const record = requirePlainRecord(
        evaluation,
        "checkpoint hidden evaluation",
        { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
      );
      if (record.stage_result === undefined) continue;
      const stageResult = validateEvolutionStageEvaluationResult(
        record.stage_result,
      );
      addSelfHashed({
        value: stageResult,
        idField: "stage_result_id",
        hashField: "result_hash",
        artifactType: "stage_evaluation_result",
        schemaRef:
          "https://epistemic-foundry.local/schemas/stage-evaluation-result.schema.json",
      });
    }
  }
  if (captured.aporia !== undefined && captured.aporia !== null) {
    const aporia = requirePlainRecord(captured.aporia, "aporia contradiction", {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    const artifactId = componentId("APO", aporia);
    collected.set(artifactId, {
      artifactId,
      artifactType: "aporia_contradiction",
      schemaRef: null,
      serialized: evolutionCanonicalJson(aporia),
      value: aporia,
    });
  }
  return [...collected.values()].sort((left, right) =>
    compareCodePoints(left.artifactId, right.artifactId));
};

const readExactArtifact = (artifactStore, artifactId, expected, message) => {
  let bytes;
  try {
    bytes = artifactStore.readArtifact(artifactId);
  } catch {
    fail("EVOLUTION_CHECKPOINT_INVALID", message);
  }
  if (bytes.toString("utf8") !== evolutionCanonicalJson(expected)) {
    fail("EVOLUTION_CHECKPOINT_INVALID", message);
  }
};

const validateGenerationExternalProviderAccounting = (
  captured,
  { required = false } = {},
) => {
  if (!Object.hasOwn(captured, "control_state")) {
    if (required) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "checkpoint lacks generation external provider-call accounting",
      );
    }
    return 0;
  }
  const control = requirePlainRecord(
    captured.control_state,
    "checkpoint state.control_state",
    { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
  );
  if (
    !Number.isSafeInteger(control.provider_calls) ||
    control.provider_calls < 0
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "checkpoint provider-call count is invalid",
    );
  }
  const calls = control.generation_external_provider_calls;
  if (
    !Number.isSafeInteger(calls) ||
    calls < 0 ||
    calls > control.provider_calls
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "same-generation external provider-call count is invalid",
    );
  }
  const externalState = captured.external_backend_state;
  const hasCurrentSnapshot =
    externalState !== undefined &&
    externalState !== null &&
    Object.keys(externalState).length > 0 &&
    externalState.generation === captured.generation;
  if (!hasCurrentSnapshot) {
    if (calls !== 0) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "same-generation external provider calls lack a bound backend snapshot",
      );
    }
    return calls;
  }
  const snapshotCalls = externalState.result?.provider_requests_serviced;
  if (!Number.isSafeInteger(snapshotCalls) || snapshotCalls < 0) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "same-generation backend snapshot provider-call count is invalid",
    );
  }
  const rolledBack =
    Array.isArray(control.backend_transition_history) &&
    control.backend_transition_history.includes(
      "shinka_cache_rolled_back_to_generation_baseline",
    );
  if (
    (rolledBack &&
      (!new Set([
        "shinka_failed_quiesced",
        "native_fallback_after_shinka_failure",
      ]).has(captured.backend_mode) || snapshotCalls > calls)) ||
    (!rolledBack && snapshotCalls !== calls)
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "same-generation external provider calls do not reconcile with the backend snapshot",
    );
  }
  return calls;
};

const validateCheckpointState = (value, evolutionRunId) => {
  const captured = requirePlainRecord(value, "checkpoint state", {
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  if (
    !Number.isSafeInteger(captured.generation) ||
    captured.generation < 0 ||
    !Array.isArray(captured.population) ||
    captured.population.length === 0 ||
    !Array.isArray(captured.archive) ||
    !Array.isArray(captured.negative_knowledge) ||
    typeof captured.state_hash !== "string" ||
    !HASH_PATTERN.test(captured.state_hash) ||
    captured.state_hash !== hashEvolutionJson(withoutKey(captured, "state_hash"))
  ) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "checkpoint state is not run-bound");
  }
  const generationPhase = captured.generation_phase ?? "COMPLETE";
  if (!new Set(["COMPLETE", "PARTIAL_SHINKA", "PARTIAL_COUNCIL"]).has(generationPhase)) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "checkpoint generation phase is invalid");
  }
  validateGenerationExternalProviderAccounting(captured);
  const forbiddenPartialTerminalFields = [
    "stop_certificate",
    "hidden_evaluations",
    "promotion_ceiling",
    "promotion_ceilings",
    "replication_stage",
    "replication_stages",
    "post_search_status",
    "terminal_public_shortlist",
  ];
  if (
    generationPhase !== "COMPLETE" &&
    forbiddenPartialTerminalFields.some((field) => Object.hasOwn(captured, field))
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "partial checkpoint carries terminal scientific state",
    );
  }
  if (generationPhase === "PARTIAL_SHINKA") {
    const baseline = requireStringArray(
      captured.recovery_previous_pareto_candidate_ids,
      "checkpoint recovery Pareto baseline",
    );
    const transitionHistory = captured.control_state?.backend_transition_history;
    if (
      captured.fallback_native_next_invocation !== true ||
      captured.backend_mode !== "shinka_failed_quiesced" ||
      Object.hasOwn(captured, "partial_council_round") ||
      Object.hasOwn(captured, "retry_council_next_invocation") ||
      !Array.isArray(transitionHistory) ||
      !transitionHistory.includes("shinka_mid_batch_failure") ||
      new Set(baseline).size !== baseline.length
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "partial Shinka checkpoint is not a quiesced generation",
      );
    }
  } else if (generationPhase === "PARTIAL_COUNCIL") {
    if (
      captured.retry_council_next_invocation !== true ||
      Object.hasOwn(captured, "recovery_previous_pareto_candidate_ids")
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "partial council checkpoint is not a sealed retry boundary",
      );
    }
    validatePartialCouncilRound(
      captured.partial_council_round,
      captured,
      evolutionRunId,
    );
  } else if (
    Object.hasOwn(captured, "recovery_previous_pareto_candidate_ids") ||
    Object.hasOwn(captured, "partial_council_round") ||
    Object.hasOwn(captured, "retry_council_next_invocation")
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "complete checkpoint carries partial recovery state",
    );
  }
  requireDenseArray(
    captured.population,
    "checkpoint state.population",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  requireStringArray(captured.archive, "checkpoint state.archive");
  const negativeKnowledge = requireDenseArray(
    captured.negative_knowledge,
    "checkpoint state.negative_knowledge",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  const negativeCandidateIds = negativeKnowledge.map(negativeKnowledgeCandidateId);
  const artifactIds = captured.population.map(candidateArtifactId);
  if (new Set(artifactIds).size !== artifactIds.length) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "population artifact IDs are not unique");
  }
  const logicalIds = captured.population.map((candidate) => candidate.candidate_id);
  const logicalIdSet = new Set(logicalIds);
  if (logicalIdSet.size !== logicalIds.length) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "population candidate IDs are not unique");
  }
  // Membership is asked once per archive entry and once per negative-knowledge
  // entry. Asking it with `Array.includes` rescans the whole population every
  // time, so a run whose archive grows with its population pays quadratic cost
  // for a question the uniqueness check above already built a set to answer.
  // The set is the same membership predicate, so no verdict changes.
  if (
    captured.archive.some((candidateId) => !logicalIdSet.has(candidateId)) ||
    negativeCandidateIds.some((candidateId) => !logicalIdSet.has(candidateId))
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "archive or negative knowledge contains an unknown candidate",
    );
  }
  requirePlainRecord(captured.operator_bandit, "checkpoint state.operator_bandit", {
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  requirePlainRecord(
    captured.sequential_testing,
    "checkpoint state.sequential_testing",
    { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
  );
  if (Object.hasOwn(captured, "adaptive_selection")) {
    requirePlainRecord(
      captured.adaptive_selection,
      "checkpoint state.adaptive_selection",
      { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
    );
    if (
      evolutionCanonicalJson(captured.adaptive_selection) !==
      evolutionCanonicalJson(captured.sequential_testing)
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "checkpoint adaptive and sequential selection state diverged",
      );
    }
  }
  validateAdaptiveSelectionStateExact(
    captured.adaptive_selection ?? captured.sequential_testing,
    evolutionRunId,
    captured,
  );
  const checkpoint = validateEvolutionCheckpoint(captured.checkpoint, evolutionRunId);
  if (
    checkpoint.generation !== captured.generation ||
    evolutionCanonicalJson(checkpoint.population_artifact_ids) !==
      evolutionCanonicalJson(artifactIds)
  ) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "checkpoint state binding is inconsistent");
  }
  const { archiveComponent, budgetComponent, islandComponents } =
    checkpointComponents(captured);
  if (
    Object.hasOwn(captured, "control_state") &&
    !sameEvolutionValue(budgetComponent, {
      generation: captured.generation,
      candidate_count: captured.population.length,
      ...captured.control_state,
    })
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "checkpoint budget state differs from its control-state accounting",
    );
  }
  if (
    checkpoint.archive_snapshot_id !== componentId("ARCH", archiveComponent) ||
    evolutionCanonicalJson(checkpoint.island_state_ids) !== evolutionCanonicalJson(
      islandComponents.map((component) => componentId("ISL", component)),
    ) ||
    checkpoint.operator_bandit_state_id !==
      componentId("OBS", captured.operator_bandit) ||
    checkpoint.budget_state_id !== componentId("BUD", budgetComponent) ||
    checkpoint.sequential_testing_ledger_id !==
      componentId("STL", captured.sequential_testing)
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "checkpoint component identities do not match their exact bytes",
    );
  }
  const hasExternalRecord = Object.hasOwn(
    captured,
    "external_backend_imported_run_record",
  );
  const hasExternalBinding = Object.hasOwn(
    checkpoint,
    "external_backend_state_artifact_id",
  );
  const externalState = Object.hasOwn(captured, "external_backend_state")
    ? requirePlainRecord(
        captured.external_backend_state,
        "checkpoint state.external_backend_state",
        { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
      )
    : {};
  const hasExternalState = Object.keys(externalState).length > 0;
  if (
    hasExternalRecord !== hasExternalBinding ||
    hasExternalState !== hasExternalBinding
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "external backend checkpoint binding is incomplete",
    );
  }
  if (hasExternalRecord) {
    const imported = validateImportedRunRecord(
      captured.external_backend_imported_run_record,
    );
    if (
      imported.source_snapshot_hash !== hashEvolutionJson(externalState) ||
      checkpoint.external_backend_state_artifact_id !==
        componentId("IRR", imported) ||
      checkpoint.external_backend_state_hash !== hashEvolutionJson(imported)
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "external backend artifact does not match its exact record bytes",
      );
    }
  }
  if (generationPhase === "PARTIAL_SHINKA" && !hasExternalBinding) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "partial Shinka checkpoint has no exact external snapshot",
    );
  }
  return captured;
};

const checkpointPhase = (state) => state.generation_phase ?? "COMPLETE";

const assertSameGenerationShinkaRecovery = (prior, captured) => {
  const same = (left, right) =>
    evolutionCanonicalJson(left) === evolutionCanonicalJson(right);
  if (
    checkpointPhase(prior) !== "PARTIAL_SHINKA" ||
    checkpointPhase(captured) !== "COMPLETE" ||
    captured.generation !== prior.generation ||
    captured.checkpoint.created_at !== prior.checkpoint.created_at ||
    captured.checkpoint.evaluator_bundle_hash !==
      prior.checkpoint.evaluator_bundle_hash ||
    !same(captured.population, prior.population) ||
    !same(captured.council, prior.council) ||
    !same(captured.aporia, prior.aporia) ||
    !same(captured.challenge_history, prior.challenge_history) ||
    !same(captured.parent_selection_history, prior.parent_selection_history) ||
    !same(captured.external_backend_state, prior.external_backend_state) ||
    !same(
      captured.external_backend_imported_run_record,
      prior.external_backend_imported_run_record,
    ) ||
    captured.fallback_native_next_invocation !== true ||
    captured.backend_mode !== "native_fallback_after_shinka_failure" ||
    captured.control_state?.provider_calls !== prior.control_state?.provider_calls ||
    captured.control_state?.generation_external_provider_calls !==
      prior.control_state?.generation_external_provider_calls
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "same-generation Shinka recovery changed immutable state",
    );
  }
  for (const [candidateId, evaluation] of Object.entries(prior.evaluations ?? {})) {
    if (!same(captured.evaluations?.[candidateId], evaluation)) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "same-generation Shinka recovery changed a prior evaluation",
      );
    }
  }
  const populationIds = new Set(
    captured.population.map((candidate) => candidate.candidate_id),
  );
  const missing = captured.candidate_reconciliation?.missing_candidate_ids;
  if (
    !Array.isArray(missing) ||
    missing.length !== 0 ||
    Object.keys(captured.evaluations ?? {}).some(
      (candidateId) => !populationIds.has(candidateId),
    ) ||
    captured.archive.some((candidateId) => !populationIds.has(candidateId)) ||
    prior.archive.some((candidateId) => !captured.archive.includes(candidateId)) ||
    prior.negative_knowledge.some(
      (entry) => !captured.negative_knowledge.some((item) => same(item, entry)),
    )
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "same-generation Shinka recovery did not reconcile the fixed population",
    );
  }
  const priorTransitions = prior.control_state?.backend_transition_history;
  const capturedTransitions = captured.control_state?.backend_transition_history;
  if (
    !Array.isArray(priorTransitions) ||
    !same(
      capturedTransitions,
      [...priorTransitions, "native_recovery_of_quiesced_shinka_candidates"],
    )
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "same-generation Shinka recovery transition history is invalid",
    );
  }
  assertAdaptiveSelectionContinuation(prior, captured);
};

const sameEvolutionValue = (left, right) =>
  left === undefined || right === undefined
    ? left === right
    : evolutionCanonicalJson(left) === evolutionCanonicalJson(right);

const requireProviderCallCount = (state, label) => {
  const control = requirePlainRecord(state.control_state, `${label}.control_state`, {
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  if (!Number.isSafeInteger(control.provider_calls) || control.provider_calls < 0) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      `${label} provider-call count is invalid`,
    );
  }
  return control.provider_calls;
};

const latestSuccessfulAttempt = (attempts) =>
  [...attempts].reverse().find((attempt) => attempt.status === "SUCCEEDED") ?? null;

const assertAttemptPrefix = (priorAttempts, capturedAttempts, label) => {
  if (
    capturedAttempts.length < priorAttempts.length ||
    priorAttempts.some(
      (attempt, index) => !sameEvolutionValue(attempt, capturedAttempts[index]),
    )
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      `${label} rewrote a sealed provider attempt`,
    );
  }
  return capturedAttempts.length - priorAttempts.length;
};

const assertCouncilAttemptRoundExtension = (priorRound, capturedRound) => {
  for (const field of [
    "record_version",
    "evolution_run_id",
    "generation",
    "parent_ids",
    "proposal_prompts",
  ]) {
    if (!sameEvolutionValue(priorRound[field], capturedRound[field])) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        `partial council retry changed sealed ${field}`,
      );
    }
  }
  if (
    priorRound.cross_exam_prompts !== null &&
    !sameEvolutionValue(
      priorRound.cross_exam_prompts,
      capturedRound.cross_exam_prompts,
    )
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "partial council retry changed sealed cross-examination prompts",
    );
  }
  let appendedAttempts = 0;
  for (const lane of COUNCIL_LANES) {
    appendedAttempts += assertAttemptPrefix(
      priorRound.proposal_attempts[lane],
      capturedRound.proposal_attempts[lane],
      `partial council proposal lane ${lane}`,
    );
    appendedAttempts += assertAttemptPrefix(
      priorRound.cross_exam_attempts[lane],
      capturedRound.cross_exam_attempts[lane],
      `partial council cross-examination lane ${lane}`,
    );
  }
  if (appendedAttempts === 0) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "partial council retry appended no provider attempt",
    );
  }
  return appendedAttempts;
};

const assertPartialCouncilExtension = (prior, captured) =>
  assertCouncilAttemptRoundExtension(
    prior.partial_council_round,
    captured.partial_council_round,
  );

const sameGenerationExternalProviderCalls = (captured) => {
  return validateGenerationExternalProviderAccounting(captured, {
    required: true,
  });
};

const assertStoredCouncilSuccesses = (partial, council) => {
  for (const lane of COUNCIL_LANES) {
    const laneResult = requirePlainRecord(council[lane], `completed council lane ${lane}`, {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    if (laneResult.prompt_hash !== promptHash(partial.proposal_prompts[lane])) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "completed council lane changed its sealed proposal prompt",
      );
    }
    const proposal = latestSuccessfulAttempt(partial.proposal_attempts[lane]);
    if (
      proposal !== null &&
      (!sameEvolutionValue(laneResult.brief, proposal.brief) ||
        !sameEvolutionValue(
          laneResult.council_brief_artifact,
          proposal.council_brief_artifact,
        ) ||
        !sameEvolutionValue(
          laneResult.model_routing_receipt,
          proposal.model_routing_receipt,
        ))
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        `completed council rewrote the successful ${lane} proposal`,
      );
    }
    const cross = latestSuccessfulAttempt(partial.cross_exam_attempts[lane]);
    if (
      cross !== null &&
      (!sameEvolutionValue(laneResult.cross_examination, cross.cross_examination) ||
        !sameEvolutionValue(
          laneResult.cross_examination_artifacts,
          cross.cross_examination_artifacts,
        ) ||
        !sameEvolutionValue(
          laneResult.cross_examination_routing_receipt,
          cross.model_routing_receipt,
        ))
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        `completed council rewrote the successful ${lane} cross-examination`,
      );
    }
  }
};

const assertSameGenerationCouncilRecovery = (prior, captured) => {
  const capturedPhase = checkpointPhase(captured);
  if (
    checkpointPhase(prior) !== "PARTIAL_COUNCIL" ||
    !new Set(["PARTIAL_COUNCIL", "PARTIAL_SHINKA", "COMPLETE"]).has(
      capturedPhase,
    ) ||
    captured.generation !== prior.generation ||
    captured.checkpoint.created_at !== prior.checkpoint.created_at ||
    captured.checkpoint.evaluator_bundle_hash !==
      prior.checkpoint.evaluator_bundle_hash
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "same-generation council recovery changed its run boundary",
    );
  }
  const priorCalls = requireProviderCallCount(prior, "prior council checkpoint");
  const capturedCalls = requireProviderCallCount(
    captured,
    "recovered council checkpoint",
  );
  if (capturedPhase === "PARTIAL_COUNCIL") {
    const immutableFields = [
      "population",
      "archive",
      "pareto_candidate_ids",
      "pareto_front_snapshot",
      "fitness_vectors",
      "fitness_input_rejection_receipts",
      "pareto_excluded_candidate_ids",
      "operator_bandit",
      "operator_bandit_reward_updates",
      "negative_knowledge",
      "sequential_testing",
      "adaptive_selection",
      "evaluations",
      "candidate_reconciliation",
      "external_backend_state",
      "external_backend_imported_run_record",
      "council",
      "aporia",
      "challenge_history",
      "parent_selection_history",
      "backend_mode",
      "fallback_native_next_invocation",
    ];
    if (
      immutableFields.some(
        (field) => !sameEvolutionValue(prior[field], captured[field]),
      ) ||
      !sameEvolutionValue(
        withoutKey(prior.control_state, "provider_calls"),
        withoutKey(captured.control_state, "provider_calls"),
      )
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "partial council retry changed state outside its provider attempts",
      );
    }
    const appendedAttempts = assertPartialCouncilExtension(prior, captured);
    if (capturedCalls !== priorCalls + appendedAttempts) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "partial council retry provider-call accounting is inconsistent",
      );
    }
    return;
  }

  if (
    Object.hasOwn(captured, "partial_council_round") ||
    Object.hasOwn(captured, "retry_council_next_invocation")
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "completed council recovery retained partial lane state",
    );
  }
  if (
    captured.population.length < prior.population.length + COUNCIL_LANES.length ||
    prior.population.some(
      (candidate, index) => !sameEvolutionValue(candidate, captured.population[index]),
    ) ||
    !sameEvolutionValue(
      captured.parent_selection_history,
      prior.parent_selection_history,
    )
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "completed council recovery changed its prior population or parent selection",
    );
  }
  for (const [candidateId, evaluation] of Object.entries(prior.evaluations ?? {})) {
    if (!sameEvolutionValue(captured.evaluations?.[candidateId], evaluation)) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "completed council recovery changed a prior evaluation",
      );
    }
  }
  if (
    prior.archive.some((candidateId) => !captured.archive.includes(candidateId)) ||
    prior.negative_knowledge.some(
      (entry) =>
        !captured.negative_knowledge.some((item) => sameEvolutionValue(item, entry)),
    ) ||
    captured.challenge_history.length !== prior.challenge_history.length + 1 ||
    prior.challenge_history.some(
      (round, index) =>
        !sameEvolutionValue(round, captured.challenge_history?.[index]),
    )
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "completed council recovery discarded prior archive or challenge state",
    );
  }
  const council = exactKeys(
    captured.council,
    COUNCIL_LANES,
    "completed council",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  const generatedByLane = new Map();
  for (const candidate of captured.population.slice(prior.population.length)) {
    if (
      COUNCIL_LANES.includes(candidate.lane) &&
      candidate.generation === captured.generation
    ) {
      if (generatedByLane.has(candidate.lane)) {
        fail(
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          "completed council recovery generated a duplicate model lane",
        );
      }
      generatedByLane.set(candidate.lane, candidate);
    }
  }
  for (const lane of COUNCIL_LANES) {
    const candidate = generatedByLane.get(lane);
    const expectedOperator = captured.generation === 0
      ? "council_proposal"
      : "provider_mutation";
    if (
      candidate === undefined ||
      candidate.operator !== expectedOperator ||
      !sameEvolutionValue(candidate.parent_ids, prior.partial_council_round.parent_ids) ||
      !sameEvolutionValue(candidate.brief, council[lane].brief) ||
      !sameEvolutionValue(
        candidate.model_routing_receipt,
        council[lane].model_routing_receipt,
      )
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        `completed council recovery did not bind the ${lane} candidate`,
      );
    }
  }
  const firstNewChallenge = captured.challenge_history?.[prior.challenge_history.length];
  const generatedCandidateIds = COUNCIL_LANES.map(
    (lane) => generatedByLane.get(lane).candidate_id,
  );
  if (
    firstNewChallenge === undefined ||
    firstNewChallenge.red_queen_round?.generation !== captured.generation ||
    !sameEvolutionValue(
      firstNewChallenge.red_queen_round?.hypothesis_candidate_ids,
      generatedCandidateIds,
    )
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "completed council recovery lacks its candidate-bound Red Queen round",
    );
  }
  const completedAttempts = validateCompletedCouncilRound(
    firstNewChallenge.council_attempt_round,
    captured,
    captured.checkpoint.evolution_run_id,
    captured.generation,
  );
  const appendedCouncilAttempts = assertCouncilAttemptRoundExtension(
    prior.partial_council_round,
    completedAttempts,
  );
  assertStoredCouncilSuccesses(completedAttempts, council);
  if (prior.aporia !== null && prior.aporia !== undefined) {
    const priorRounds = requireDenseArray(
      prior.aporia.rounds,
      "prior aporia rounds",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    const capturedRounds = requireDenseArray(
      captured.aporia?.rounds,
      "captured aporia rounds",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    if (
      capturedRounds.length !== priorRounds.length + 1 ||
      priorRounds.some(
        (round, index) => !sameEvolutionValue(round, capturedRounds[index]),
      )
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "completed council recovery rewrote prior Aporia contradictions",
      );
    }
  } else if (
    !Array.isArray(captured.aporia?.rounds) ||
    captured.aporia.rounds.length !== 1
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "completed initial council recovery lacks its Aporia contradiction",
    );
  }
  const externalCalls = sameGenerationExternalProviderCalls(captured);
  if (
    appendedCouncilAttempts === 0 ||
    capturedCalls !== priorCalls + appendedCouncilAttempts + externalCalls
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "completed council recovery provider-call accounting is inconsistent",
    );
  }
  if (capturedPhase === "COMPLETE") {
    assertAdaptiveSelectionContinuation(prior, captured);
  } else {
    assertPartialScientificStatePreserved(prior, captured);
  }
};

const assertArrayPrefix = (prior, captured, label) => {
  if (
    !Array.isArray(prior) ||
    !Array.isArray(captured) ||
    captured.length < prior.length ||
    prior.some((item, index) => !sameEvolutionValue(item, captured[index]))
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      `next generation rewrote ${label}`,
    );
  }
  return captured.length - prior.length;
};

const PARTIAL_SCIENTIFIC_STATE_FIELDS = Object.freeze([
  "archive",
  "pareto_candidate_ids",
  "pareto_front_snapshot",
  "fitness_vectors",
  "fitness_input_rejection_receipts",
  "pareto_excluded_candidate_ids",
  "operator_bandit",
  "operator_bandit_reward_updates",
  "negative_knowledge",
  "sequential_testing",
  "adaptive_selection",
]);

const ADAPTIVE_SELECTION_STATE_KEYS = Object.freeze([
  "adaptive_selection_state_id",
  "state_version",
  "evolution_run_id",
  "policy",
  "evaluation_events",
  "selection_events",
  "families",
  "sequential_testing",
  "multiplicity_adjustments",
  "selective_inference_reports",
  "candidate_statistics",
  "alpha_spent",
  "remaining_alpha",
  "state_hash",
]);
const ADAPTIVE_UNASSESSED_STATE_KEYS = Object.freeze([
  "adaptive_selection_state_id",
  "state_version",
  "evolution_run_id",
  "generation",
  "statistical_plan_hash",
  "statistical_status",
  "unassessed_reason",
  "evaluation_candidate_ids",
  "selected_candidate_ids",
  "sequential_testing",
  "multiplicity_adjustments",
  "selective_inference_reports",
  "candidate_statistics",
  "promotion_admissible",
  "state_hash",
]);
const ADAPTIVE_UNASSESSED_CANDIDATE_KEYS = Object.freeze([
  "candidate_statistical_result_id",
  "candidate_id",
  "family_id",
  "evaluation_hash",
  "fitness_vector_id",
  "fitness_vector_hash",
  "statistical_status",
  "unassessed_reason",
  "promotion_admissible",
  "result_hash",
]);
const ADAPTIVE_SELECTION_POLICY_KEYS = Object.freeze([
  "testing_policy",
  "initial_alpha_budget",
  "alpha_spend_per_test",
  "multiplicity_method",
  "target_error_rate",
  "selection_mechanism",
]);
const ADAPTIVE_EVALUATION_EVENT_KEYS = Object.freeze([
  "evaluation_event_id",
  "candidate_id",
  "family_id",
  "generation",
  "evaluation_status",
  "evaluation_hash",
  "fitness_vector_id",
  "fitness_vector_hash",
  "hard_gate_status",
  "inferential_input",
  "statistical_status",
  "unassessed_reason",
  "event_hash",
]);
const ADAPTIVE_SELECTION_EVENT_KEYS = Object.freeze([
  "selection_event_id",
  "generation",
  "selection_mechanism",
  "candidate_ids",
  "evaluation_event_ids",
  "fitness_vector_ids",
  "candidates_considered",
  "event_hash",
]);
const ADAPTIVE_INFERENCE_KEYS = Object.freeze([
  "raw_p_value",
  "naive_estimate",
  "bias_corrected_estimate",
  "uncertainty_interval",
  "correction_method",
]);
const ADAPTIVE_EVALUATION_STATUSES = new Set([
  "PASS",
  "FAIL",
  "BLOCKED",
  "UNASSESSED",
]);
const ADAPTIVE_HARD_GATE_STATUSES = new Set([
  "PASS",
  "FAIL",
  "PARTIAL",
  "NOT_ASSESSED",
]);
const PYTHON_FLOAT_FIELDS = new Set([
  "initial_budget",
  "statistic",
  "threshold",
  "spent",
  "remaining_budget",
  "target_error_rate",
  "raw_value",
  "adjusted_value",
  "naive_estimate",
  "bias_corrected_estimate",
  "uncertainty_interval",
]);

const comparePythonStrings = (left, right) => {
  const leftPoints = [...left].map((character) => character.codePointAt(0));
  const rightPoints = [...right].map((character) => character.codePointAt(0));
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    if (leftPoints[index] !== rightPoints[index]) {
      return leftPoints[index] - rightPoints[index];
    }
  }
  return leftPoints.length - rightPoints.length;
};

const pythonFloatRepresentation = (value) => {
  if (!Number.isFinite(value)) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "adaptive-selection artifact contains a non-finite float",
    );
  }
  if (value === 0) return "0.0";
  const sign = value < 0 ? "-" : "";
  const token = Math.abs(value).toString().toLowerCase();
  const [mantissa, exponentText] = token.split("e");
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  const [integerPart, fractionalPart = ""] = mantissa.split(".");
  let digits = integerPart + fractionalPart;
  let decimalPosition = integerPart.length + exponent;
  while (digits.length > 1 && digits.startsWith("0")) {
    digits = digits.slice(1);
    decimalPosition -= 1;
  }
  while (digits.length > 1 && digits.endsWith("0")) {
    digits = digits.slice(0, -1);
  }
  const scientificExponent = decimalPosition - 1;
  if (scientificExponent < -4 || scientificExponent >= 16) {
    const coefficient =
      digits.length === 1 ? digits : `${digits[0]}.${digits.slice(1)}`;
    const exponentSign = scientificExponent >= 0 ? "+" : "-";
    const exponentMagnitude = String(Math.abs(scientificExponent)).padStart(2, "0");
    return `${sign}${coefficient}e${exponentSign}${exponentMagnitude}`;
  }
  let fixed;
  if (decimalPosition <= 0) {
    fixed = `0.${"0".repeat(-decimalPosition)}${digits}`;
  } else if (decimalPosition >= digits.length) {
    fixed = digits + "0".repeat(decimalPosition - digits.length);
  } else {
    fixed = `${digits.slice(0, decimalPosition)}.${digits.slice(decimalPosition)}`;
  }
  if (!fixed.includes(".")) fixed += ".0";
  return sign + fixed;
};

const pythonC03CanonicalJson = (
  value,
  forceFloat = false,
  ancestors = new Set(),
) => {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    return JSON.stringify(requireUnicodeScalarString(value));
  }
  if (typeof value === "number") {
    if (
      !Number.isFinite(value) ||
      (!Number.isSafeInteger(value) && Number.isInteger(value))
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "adaptive-selection artifact number is outside the finite safe JSON domain",
      );
    }
    return forceFloat ? pythonFloatRepresentation(value) : JSON.stringify(value);
  }
  if (typeof value !== "object" || ancestors.has(value)) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "adaptive-selection artifact is not acyclic JSON data",
    );
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      requireDenseArray(
        value,
        "adaptive-selection artifact array",
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      );
      return `[${value
        .map((entry) => pythonC03CanonicalJson(entry, forceFloat, ancestors))
        .join(",")}]`;
    }
    const record = requirePlainRecord(value, "adaptive-selection artifact object", {
      code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    });
    return `{${Object.keys(record)
      .sort(comparePythonStrings)
      .map((key) => {
        const childFloat = PYTHON_FLOAT_FIELDS.has(key);
        return `${JSON.stringify(key)}:${pythonC03CanonicalJson(
          record[key],
          childFloat,
          ancestors,
        )}`;
      })
      .join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
};

const pythonC03HashExcluding = (value, excludedKey) => {
  const reduced = Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== excludedKey),
  );
  return "sha256:" + createHash("sha256")
    .update(pythonC03CanonicalJson(reduced), "utf8")
    .digest("hex");
};

const adaptiveFiniteNumber = (value, label) => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", `${label} is not finite`);
  }
  return value === 0 ? 0 : value;
};

const adaptiveText = (value, label) => {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", `${label} is not non-empty text`);
  }
  return value;
};

const stableBinary64Sum = (values) => {
  let total = 0;
  let compensation = 0;
  for (const value of values) {
    const candidate = total + value;
    compensation +=
      Math.abs(total) >= Math.abs(value)
        ? (total - candidate) + value
        : (value - candidate) + total;
    total = candidate;
  }
  const result = total + compensation;
  return result === 0 ? 0 : result;
};

const normalizeAdaptiveInference = (value) => {
  const inference = exactKeys(
    value,
    ADAPTIVE_INFERENCE_KEYS,
    "adaptive-selection inferential input",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  const rawPValue = adaptiveFiniteNumber(inference.raw_p_value, "raw p-value");
  const naiveEstimate = adaptiveFiniteNumber(
    inference.naive_estimate,
    "naive estimate",
  );
  const correctedEstimate = adaptiveFiniteNumber(
    inference.bias_corrected_estimate,
    "bias-corrected estimate",
  );
  const interval = requireDenseArray(
    inference.uncertainty_interval,
    "adaptive-selection uncertainty interval",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  if (
    rawPValue < 0 ||
    rawPValue > 1 ||
    Math.abs(correctedEstimate) > Math.abs(naiveEstimate) ||
    interval.length !== 2
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "adaptive-selection inferential input is outside its sealed domain",
    );
  }
  const lower = adaptiveFiniteNumber(interval[0], "uncertainty lower bound");
  const upper = adaptiveFiniteNumber(interval[1], "uncertainty upper bound");
  if (lower > upper || correctedEstimate < lower || correctedEstimate > upper) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "adaptive-selection uncertainty interval is inconsistent",
    );
  }
  return {
    raw_p_value: rawPValue,
    naive_estimate: naiveEstimate,
    bias_corrected_estimate: correctedEstimate,
    uncertainty_interval: [lower, upper],
    correction_method: adaptiveText(
      inference.correction_method,
      "adaptive-selection correction method",
    ),
  };
};

const deriveAdaptiveSelectionState = (value, expectedEvolutionRunId) => {
  const captured = exactKeys(
    value,
    ADAPTIVE_SELECTION_STATE_KEYS,
    "adaptive-selection state",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  if (
    captured.state_version !== "adaptive-selection-v1" ||
    adaptiveText(captured.evolution_run_id, "adaptive-selection run id") !==
      expectedEvolutionRunId
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "adaptive-selection state is not bound to the checkpoint run",
    );
  }
  const policy = exactKeys(
    captured.policy,
    ADAPTIVE_SELECTION_POLICY_KEYS,
    "adaptive-selection policy",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  const initialAlpha = adaptiveFiniteNumber(
    policy.initial_alpha_budget,
    "adaptive-selection initial alpha",
  );
  const spendPerTest = adaptiveFiniteNumber(
    policy.alpha_spend_per_test,
    "adaptive-selection alpha spend",
  );
  const targetErrorRate = adaptiveFiniteNumber(
    policy.target_error_rate,
    "adaptive-selection target error rate",
  );
  const selectionMechanism = adaptiveText(
    policy.selection_mechanism,
    "adaptive-selection mechanism",
  );
  if (
    policy.testing_policy !== "alpha_spending" ||
    policy.multiplicity_method !== "Bonferroni" ||
    !(initialAlpha > 0 && initialAlpha < 1) ||
    !(targetErrorRate > 0 && targetErrorRate <= initialAlpha) ||
    !(spendPerTest > 0 && spendPerTest <= Math.min(initialAlpha, targetErrorRate))
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "adaptive-selection policy is outside the sealed domain",
    );
  }
  const normalizedPolicy = {
    testing_policy: "alpha_spending",
    initial_alpha_budget: initialAlpha,
    alpha_spend_per_test: spendPerTest,
    multiplicity_method: "Bonferroni",
    target_error_rate: targetErrorRate,
    selection_mechanism: selectionMechanism,
  };
  if (!sameEvolutionValue(policy, normalizedPolicy)) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "adaptive-selection policy is not canonically normalized",
    );
  }

  const events = structuredClone(
    requireDenseArray(
      captured.evaluation_events,
      "adaptive-selection evaluation events",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    ),
  );
  const selections = structuredClone(
    requireDenseArray(
      captured.selection_events,
      "adaptive-selection selection events",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    ),
  );
  const candidateIds = new Set();
  const eventIds = new Set();
  let previousGeneration = -1;
  for (const event of events) {
    exactKeys(
      event,
      ADAPTIVE_EVALUATION_EVENT_KEYS,
      "adaptive-selection evaluation event",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    if (
      !Number.isSafeInteger(event.generation) ||
      event.generation < 0 ||
      event.generation < previousGeneration
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "adaptive-selection evaluation generations are not ordered",
      );
    }
    previousGeneration = event.generation;
    const candidateId = adaptiveText(event.candidate_id, "adaptive candidate id");
    adaptiveText(event.family_id, "adaptive family id");
    adaptiveText(event.fitness_vector_id, "adaptive FitnessVector id");
    requireHash(
      event.evaluation_hash,
      "adaptive evaluation hash",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    requireHash(
      event.fitness_vector_hash,
      "adaptive FitnessVector hash",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    if (
      candidateIds.has(candidateId) ||
      eventIds.has(event.evaluation_event_id) ||
      !ADAPTIVE_EVALUATION_STATUSES.has(event.evaluation_status) ||
      !ADAPTIVE_HARD_GATE_STATUSES.has(event.hard_gate_status)
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "adaptive-selection evaluation history is duplicated or has an unknown status",
      );
    }
    candidateIds.add(candidateId);
    eventIds.add(event.evaluation_event_id);
    if (event.inferential_input === null) {
      if (
        event.statistical_status !== "UNASSESSED" ||
        typeof event.unassessed_reason !== "string" ||
        event.unassessed_reason.length === 0
      ) {
        fail(
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          "adaptive-selection event without inference is not UNASSESSED",
        );
      }
    } else {
      const normalizedInference = normalizeAdaptiveInference(event.inferential_input);
      if (
        !sameEvolutionValue(normalizedInference, event.inferential_input) ||
        event.evaluation_status !== "PASS" ||
        event.hard_gate_status !== "PASS" ||
        event.statistical_status !== "ASSESSED" ||
        event.unassessed_reason !== null
      ) {
        fail(
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          "adaptive-selection assessed event is inconsistent",
        );
      }
    }
    const eventBody = Object.fromEntries(
      Object.entries(event).filter(
        ([key]) => key !== "evaluation_event_id" && key !== "event_hash",
      ),
    );
    if (
      event.evaluation_event_id !== componentId("ASE", eventBody) ||
      event.event_hash !== hashEvolutionJson(withoutKey(event, "event_hash"))
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "adaptive-selection evaluation event identity is not canonical",
      );
    }
  }

  const byCandidate = new Map(events.map((event) => [event.candidate_id, event]));
  const selectionIds = new Set();
  const selectionGenerations = new Set();
  let previousSelectionGeneration = -1;
  // Advances monotonically with the selection generations; see the eligible
  // pool comment inside the loop.
  let eligibleEventCount = 0;
  for (const selection of selections) {
    exactKeys(
      selection,
      ADAPTIVE_SELECTION_EVENT_KEYS,
      "adaptive-selection selection event",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
    if (
      !Number.isSafeInteger(selection.generation) ||
      selection.generation < 0 ||
      selection.generation < previousSelectionGeneration ||
      selectionGenerations.has(selection.generation) ||
      selectionIds.has(selection.selection_event_id)
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "adaptive-selection selection history is duplicated or unordered",
      );
    }
    previousSelectionGeneration = selection.generation;
    selectionGenerations.add(selection.generation);
    selectionIds.add(selection.selection_event_id);
    const selected = requireStringArray(
      selection.candidate_ids,
      "adaptive-selection selected candidate ids",
      { minItems: 1 },
    );
    const sortedSelected = [...selected].sort(comparePythonStrings);
    if (
      !sameEvolutionValue(selected, sortedSelected) ||
      new Set(selected).size !== selected.length ||
      selected.some(
        (candidateId) =>
          !byCandidate.has(candidateId) ||
          byCandidate.get(candidateId).generation > selection.generation,
      )
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "adaptive-selection selected candidates are invalid",
      );
    }
    // Only the size of the eligible pool is used below. The evaluation loop
    // above already refuses any event whose generation decreases, so `events`
    // is non-decreasing in generation and the eligible prefix can be advanced
    // once across the whole selection walk instead of rebuilt per selection.
    // Selections are likewise refused unless their generations increase, so the
    // cursor never needs to move backwards. This keeps the same count while
    // turning an events x selections scan into a single pass over each.
    while (
      eligibleEventCount < events.length &&
      events[eligibleEventCount].generation <= selection.generation
    ) {
      eligibleEventCount += 1;
    }
    const expectedEvaluationIds = selected.map(
      (candidateId) => byCandidate.get(candidateId).evaluation_event_id,
    );
    const expectedFitnessIds = selected.map(
      (candidateId) => byCandidate.get(candidateId).fitness_vector_id,
    );
    if (
      selection.candidates_considered !== eligibleEventCount ||
      selection.selection_mechanism !== selectionMechanism ||
      !sameEvolutionValue(selection.evaluation_event_ids, expectedEvaluationIds) ||
      !sameEvolutionValue(selection.fitness_vector_ids, expectedFitnessIds)
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "adaptive-selection event is not bound to its evaluation pool",
      );
    }
    const selectionBody = Object.fromEntries(
      Object.entries(selection).filter(
        ([key]) => key !== "selection_event_id" && key !== "event_hash",
      ),
    );
    if (
      selection.selection_event_id !== componentId("SEL", selectionBody) ||
      selection.event_hash !== hashEvolutionJson(withoutKey(selection, "event_hash"))
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "adaptive-selection selection event identity is not canonical",
      );
    }
  }

  const assessed = events.filter((event) => event.statistical_status === "ASSESSED");
  const alphaSpent = stableBinary64Sum(assessed.map(() => spendPerTest));
  if (alphaSpent > initialAlpha) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "adaptive-selection alpha budget is overspent",
    );
  }
  const remainingAlpha = Math.max(0, initialAlpha - alphaSpent);
  const runFamilyId = componentId("FAM", {
    evolution_run_id: expectedEvolutionRunId,
  });
  if (events.some((event) => event.family_id !== runFamilyId)) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "adaptive-selection event escaped its run-wide testing family",
    );
  }

  let sequential = null;
  if (assessed.length > 0) {
    const entries = assessed.map((event) => ({
      test_id: event.evaluation_event_id,
      generation: event.generation,
      statistic: event.inferential_input.raw_p_value,
      threshold: spendPerTest,
      spent: spendPerTest,
      decision:
        event.inferential_input.raw_p_value <= spendPerTest
          ? "REJECT_NULL"
          : "RETAIN_NULL",
    }));
    const ledgerIdentity = {
      family_id: runFamilyId,
      testing_policy: "alpha_spending",
      initial_budget: initialAlpha,
      entries,
      selection_events: selections.map((selection) => selection.selection_event_id),
    };
    sequential = {
      ledger_id: componentId("STL", ledgerIdentity),
      ...ledgerIdentity,
      remaining_budget: Math.max(
        initialAlpha - stableBinary64Sum(entries.map((entry) => entry.spent)),
        0,
      ),
      ledger_hash: "",
    };
    sequential.ledger_hash = pythonC03HashExcluding(sequential, "ledger_hash");
  }

  const byFamily = new Map();
  for (const event of events) {
    if (!byFamily.has(event.family_id)) byFamily.set(event.family_id, []);
    byFamily.get(event.family_id).push(event);
  }
  const familyRecords = [];
  const adjustments = [];
  const adjustmentByFamily = new Map();
  const adjustedValues = new Map();
  const familyAlphaById = new Map();
  for (const familyId of [...byFamily.keys()].sort(comparePythonStrings)) {
    const familyEvents = byFamily.get(familyId);
    const familyAssessed = familyEvents.filter(
      (event) => event.statistical_status === "ASSESSED",
    );
    const familyAlpha = Math.min(
      targetErrorRate,
      familyAssessed.length * spendPerTest,
    );
    const adjustedResults = familyAssessed.map((event) => {
      const raw = event.inferential_input.raw_p_value;
      const adjusted = Math.min(1, raw * familyAssessed.length);
      adjustedValues.set(event.evaluation_event_id, adjusted);
      return {
        test_id: event.evaluation_event_id,
        raw_value: raw,
        adjusted_value: adjusted,
        decision: adjusted <= familyAlpha ? "REJECT_NULL" : "RETAIN_NULL",
      };
    });
    familyAlphaById.set(familyId, familyAlpha);
    let adjustment = null;
    if (adjustedResults.length > 0) {
      const adjustmentIdentity = {
        family_id: familyId,
        method: "Bonferroni",
        raw_test_count: adjustedResults.length,
        target_error_rate: familyAlpha,
        adjusted_results: adjustedResults,
        assumptions: [
          "Bonferroni family-wise error control is valid without a test-dependence estimate.",
        ],
      };
      adjustment = {
        adjustment_id: componentId("MTA", adjustmentIdentity),
        family_id: familyId,
        method: "Bonferroni",
        raw_test_count: adjustedResults.length,
        effective_test_count: adjustedResults.length,
        target_error_rate: familyAlpha,
        adjusted_results: adjustedResults,
        assumptions: [...adjustmentIdentity.assumptions],
        adjustment_hash: "",
      };
      adjustment.adjustment_hash = pythonC03HashExcluding(
        adjustment,
        "adjustment_hash",
      );
      adjustments.push(adjustment);
      adjustmentByFamily.set(familyId, adjustment);
    }
    const assessedCount = adjustedResults.length;
    familyRecords.push({
      family_id: familyId,
      candidate_ids: familyEvents
        .map((event) => event.candidate_id)
        .sort(comparePythonStrings),
      evaluation_event_ids: familyEvents.map((event) => event.evaluation_event_id),
      statistical_status:
        assessedCount === 0
          ? "UNASSESSED"
          : assessedCount === familyEvents.length
            ? "ASSESSED"
            : "PARTIAL",
      multiplicity_adjustment_id: adjustment?.adjustment_id ?? null,
    });
  }

  const selectionsByCandidate = new Map();
  for (const selection of selections) {
    for (const candidateId of selection.candidate_ids) {
      if (!selectionsByCandidate.has(candidateId)) {
        selectionsByCandidate.set(candidateId, []);
      }
      selectionsByCandidate.get(candidateId).push(selection);
    }
  }
  const reports = [];
  const candidateStatistics = [];
  for (const event of events) {
    const candidateSelections = selectionsByCandidate.get(event.candidate_id) ?? [];
    const inference = event.inferential_input;
    const adjustedPValue = adjustedValues.get(event.evaluation_event_id);
    const familyAlpha = familyAlphaById.get(event.family_id) ?? 0;
    const multiplicityAdmissible = Boolean(
      inference !== null &&
      adjustedPValue !== undefined &&
      adjustedPValue <= familyAlpha &&
      event.evaluation_status === "PASS" &&
      event.hard_gate_status === "PASS",
    );
    let report = null;
    if (inference !== null && candidateSelections.length > 0) {
      const candidatesConsidered = Math.max(
        ...candidateSelections.map((selection) => selection.candidates_considered),
      );
      const reportIdentity = {
        candidate_id: event.candidate_id,
        selection_mechanism: selectionMechanism,
        selection_events: candidateSelections.map(
          (selection) => selection.selection_event_id,
        ),
        naive_estimate: inference.naive_estimate,
        bias_corrected_estimate: inference.bias_corrected_estimate,
        correction_method: inference.correction_method,
        uncertainty_interval: inference.uncertainty_interval,
        candidates_considered: candidatesConsidered,
        replication_count: 0,
      };
      const selectionCount = candidateSelections.length;
      const winnerCurseRisk =
        candidatesConsidered <= 0
          ? "unknown"
          : candidatesConsidered > 50 || selectionCount > 3
            ? "high"
            : "medium";
      const recommendation =
        winnerCurseRisk === "high"
          ? "BLOCK"
          : winnerCurseRisk === "medium"
            ? "REPLICATE_FIRST"
            : "BLOCK";
      report = {
        report_id: componentId("SIR", reportIdentity),
        candidate_id: event.candidate_id,
        selection_mechanism: selectionMechanism,
        selection_events: [...reportIdentity.selection_events],
        naive_estimate: inference.naive_estimate,
        bias_corrected_estimate: inference.bias_corrected_estimate,
        correction_method: inference.correction_method,
        uncertainty_interval: [...inference.uncertainty_interval],
        winner_curse_risk: winnerCurseRisk,
        promotion_recommendation: recommendation,
        report_hash: "",
      };
      report.report_hash = pythonC03HashExcluding(report, "report_hash");
      reports.push(report);
    }
    const promotionAdmissible = Boolean(
      multiplicityAdmissible &&
      report !== null &&
      report.promotion_recommendation === "ALLOW",
    );
    const adjustment = adjustmentByFamily.get(event.family_id);
    const resultBody = {
      candidate_id: event.candidate_id,
      family_id: event.family_id,
      evaluation_event_id: event.evaluation_event_id,
      fitness_vector_id: event.fitness_vector_id,
      sequential_testing_ledger_id: sequential?.ledger_id ?? null,
      multiplicity_adjustment_id: adjustment?.adjustment_id ?? null,
      statistical_status: event.statistical_status,
      unassessed_reason: event.unassessed_reason,
      raw_p_value: inference?.raw_p_value ?? null,
      adjusted_p_value: adjustedPValue ?? null,
      multiplicity_admissible: multiplicityAdmissible,
      selected: candidateSelections.length > 0,
      selective_inference_report_id: report?.report_id ?? null,
      selective_inference_report_hash: report?.report_hash ?? null,
      promotion_admissible: promotionAdmissible,
    };
    const result = {
      candidate_statistical_result_id: componentId("ASR", resultBody),
      ...resultBody,
      result_hash: "",
    };
    result.result_hash = hashEvolutionJson(withoutKey(result, "result_hash"));
    candidateStatistics.push(result);
  }

  const body = {
    state_version: "adaptive-selection-v1",
    evolution_run_id: expectedEvolutionRunId,
    policy: normalizedPolicy,
    evaluation_events: events,
    selection_events: selections,
    families: familyRecords,
    sequential_testing: sequential,
    multiplicity_adjustments: adjustments,
    selective_inference_reports: reports,
    candidate_statistics: candidateStatistics,
    alpha_spent: alphaSpent,
    remaining_alpha: remainingAlpha,
  };
  const state = {
    adaptive_selection_state_id: componentId("ASS", body),
    ...body,
    state_hash: "",
  };
  state.state_hash = hashEvolutionJson(withoutKey(state, "state_hash"));
  return state;
};

const deriveUnassessedAdaptiveSelectionState = (
  value,
  expectedEvolutionRunId,
  checkpointState,
) => {
  const captured = exactKeys(
    value,
    ADAPTIVE_UNASSESSED_STATE_KEYS,
    "unassessed adaptive-selection state",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  if (
    captured.state_version !== "adaptive-selection-unassessed-v1" ||
    adaptiveText(captured.evolution_run_id, "unassessed adaptive-selection run id") !==
      expectedEvolutionRunId ||
    !Number.isSafeInteger(captured.generation) ||
    captured.generation < 0 ||
    captured.statistical_status !== "UNASSESSED" ||
    captured.promotion_admissible !== false ||
    captured.sequential_testing !== null
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "unassessed adaptive-selection state is outside its sealed domain",
    );
  }
  requireHash(
    captured.statistical_plan_hash,
    "unassessed adaptive-selection statistical plan hash",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  const reason = adaptiveText(
    captured.unassessed_reason,
    "unassessed adaptive-selection reason",
  );
  for (const [field, label] of [
    [captured.multiplicity_adjustments, "multiplicity adjustments"],
    [captured.selective_inference_reports, "selective-inference reports"],
  ]) {
    if (
      requireDenseArray(
        field,
        `unassessed adaptive-selection ${label}`,
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      ).length !== 0
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        `unassessed adaptive-selection ${label} must be empty`,
      );
    }
  }

  const evaluationIds = requireStringArray(
    captured.evaluation_candidate_ids,
    "unassessed adaptive-selection candidate ids",
  );
  const selectedIds = requireStringArray(
    captured.selected_candidate_ids,
    "unassessed adaptive-selection selected ids",
  );
  const sortedEvaluationIds = [...evaluationIds].sort(comparePythonStrings);
  const sortedSelectedIds = [...selectedIds].sort(comparePythonStrings);
  if (
    !sameEvolutionValue(evaluationIds, sortedEvaluationIds) ||
    new Set(evaluationIds).size !== evaluationIds.length ||
    !sameEvolutionValue(selectedIds, sortedSelectedIds) ||
    new Set(selectedIds).size !== selectedIds.length
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "unassessed adaptive-selection candidate identities are not canonical",
    );
  }

  const outer = requirePlainRecord(checkpointState, "checkpoint state", {
    code: "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  });
  const evaluations = requirePlainRecord(
    outer.evaluations,
    "checkpoint evaluations",
    { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
  );
  const fitnessVectors = requirePlainRecord(
    outer.fitness_vectors,
    "checkpoint fitness vectors",
    { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
  );
  const fitnessIds = Object.keys(fitnessVectors).sort(comparePythonStrings);
  const paretoIds = requireStringArray(
    outer.pareto_candidate_ids,
    "checkpoint Pareto candidate ids",
  );
  const sortedParetoIds = [...paretoIds].sort(comparePythonStrings);
  if (
    !sameEvolutionValue(evaluationIds, fitnessIds) ||
    !sameEvolutionValue(paretoIds, sortedParetoIds) ||
    new Set(paretoIds).size !== paretoIds.length ||
    !sameEvolutionValue(selectedIds, paretoIds)
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "unassessed adaptive-selection state is detached from FitnessVector or Pareto state",
    );
  }

  const familyId = componentId("FAM", {
    evolution_run_id: expectedEvolutionRunId,
  });
  const candidateStatistics = evaluationIds.map((candidateId) => {
    const evaluation = requirePlainRecord(
      evaluations[candidateId],
      `checkpoint evaluation ${candidateId}`,
      { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
    );
    const vector = requirePlainRecord(
      fitnessVectors[candidateId],
      `checkpoint fitness vector ${candidateId}`,
      { code: "EVOLUTION_CHECKPOINT_INPUT_INVALID" },
    );
    if (vector.candidate_id !== candidateId) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "unassessed adaptive-selection FitnessVector is not candidate-bound",
      );
    }
    const resultBody = {
      candidate_id: candidateId,
      family_id: familyId,
      evaluation_hash: hashEvolutionJson(evaluation),
      fitness_vector_id: adaptiveText(
        vector.fitness_vector_id,
        `unassessed adaptive-selection FitnessVector id ${candidateId}`,
      ),
      fitness_vector_hash: hashEvolutionJson(vector),
      statistical_status: "UNASSESSED",
      unassessed_reason: reason,
      promotion_admissible: false,
    };
    const result = {
      candidate_statistical_result_id: componentId("ASR", resultBody),
      ...resultBody,
      result_hash: "",
    };
    result.result_hash = hashEvolutionJson(withoutKey(result, "result_hash"));
    return result;
  });
  const suppliedStatistics = requireDenseArray(
    captured.candidate_statistics,
    "unassessed adaptive-selection candidate statistics",
    "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  for (const statistic of suppliedStatistics) {
    exactKeys(
      statistic,
      ADAPTIVE_UNASSESSED_CANDIDATE_KEYS,
      "unassessed candidate statistical result",
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
    );
  }

  const body = {
    state_version: "adaptive-selection-unassessed-v1",
    evolution_run_id: expectedEvolutionRunId,
    generation: captured.generation,
    statistical_plan_hash: captured.statistical_plan_hash,
    statistical_status: "UNASSESSED",
    unassessed_reason: reason,
    evaluation_candidate_ids: evaluationIds,
    selected_candidate_ids: selectedIds,
    sequential_testing: null,
    multiplicity_adjustments: [],
    selective_inference_reports: [],
    candidate_statistics: candidateStatistics,
    promotion_admissible: false,
  };
  const state = {
    adaptive_selection_state_id: componentId("ASS", body),
    ...body,
    state_hash: "",
  };
  state.state_hash = hashEvolutionJson(withoutKey(state, "state_hash"));
  return state;
};

const validateAdaptiveSelectionStateExact = (
  value,
  expectedEvolutionRunId,
  checkpointState,
) => {
  let rebuilt;
  let mismatchMessage;
  if (value?.state_version === "adaptive-selection-v1") {
    rebuilt = deriveAdaptiveSelectionState(value, expectedEvolutionRunId);
    mismatchMessage =
      "adaptive-selection state does not rederive exactly from cumulative event history";
  } else if (value?.state_version === "adaptive-selection-unassessed-v1") {
    rebuilt = deriveUnassessedAdaptiveSelectionState(
      value,
      expectedEvolutionRunId,
      checkpointState,
    );
    mismatchMessage =
      "unassessed adaptive-selection state does not rederive exactly from canonical checkpoint inputs";
  } else {
    return;
  }
  if (!sameEvolutionValue(value, rebuilt)) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      mismatchMessage,
    );
  }
};

const assertPartialScientificStatePreserved = (prior, captured) => {
  if (
    PARTIAL_SCIENTIFIC_STATE_FIELDS.some(
      (field) => !sameEvolutionValue(prior[field], captured[field]),
    )
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "partial generation changed completed scientific selection state",
    );
  }
};

const assertInitialPartialScientificStateEmpty = (captured) => {
  const nonemptyArrays = [
    "archive",
    "pareto_candidate_ids",
    "fitness_input_rejection_receipts",
    "pareto_excluded_candidate_ids",
    "negative_knowledge",
  ].some(
    (field) => Array.isArray(captured[field]) && captured[field].length > 0,
  );
  const vectors = captured.fitness_vectors;
  if (
    nonemptyArrays ||
    (captured.pareto_front_snapshot !== undefined &&
      captured.pareto_front_snapshot !== null) ||
    (vectors !== undefined &&
      (vectors === null ||
        typeof vectors !== "object" ||
        Array.isArray(vectors) ||
        Object.keys(vectors).length > 0))
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "initial partial checkpoint created scientific selection authority",
    );
  }
};

const assertAdaptiveSelectionContinuation = (prior, captured) => {
  const priorAdaptive = prior.adaptive_selection ?? prior.sequential_testing;
  const capturedAdaptive =
    captured.adaptive_selection ?? captured.sequential_testing;
  const priorVersion = priorAdaptive?.state_version;
  const capturedVersion = capturedAdaptive?.state_version;

  if (priorVersion === "adaptive-selection-v1") {
    if (
      capturedVersion !== priorVersion ||
      !sameEvolutionValue(
        priorAdaptive.evolution_run_id,
        capturedAdaptive.evolution_run_id,
      ) ||
      !sameEvolutionValue(priorAdaptive.policy, capturedAdaptive.policy)
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "next generation reset the sealed adaptive-selection policy",
      );
    }
    assertArrayPrefix(
      priorAdaptive.evaluation_events,
      capturedAdaptive.evaluation_events,
      "adaptive-selection evaluation events",
    );
    assertArrayPrefix(
      priorAdaptive.selection_events,
      capturedAdaptive.selection_events,
      "adaptive-selection selection events",
    );
    return;
  }

  if (priorVersion === "adaptive-selection-unassessed-v1") {
    const priorIds = priorAdaptive.evaluation_candidate_ids ?? [];
    const priorStatistics = priorAdaptive.candidate_statistics ?? [];
    if (!Array.isArray(priorIds) || !Array.isArray(priorStatistics)) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "prior unassessed adaptive state is malformed",
      );
    }
    if (capturedVersion === "adaptive-selection-v1") {
      if (priorIds.length !== 0 || priorStatistics.length !== 0) {
        fail(
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          "assessed adaptive state discarded prior unassessed candidates",
        );
      }
      return;
    }
    const capturedIds = capturedAdaptive?.evaluation_candidate_ids;
    const capturedStatistics = capturedAdaptive?.candidate_statistics;
    if (
      capturedVersion !== priorVersion ||
      !sameEvolutionValue(
        priorAdaptive.evolution_run_id,
        capturedAdaptive.evolution_run_id,
      ) ||
      priorAdaptive.statistical_plan_hash !==
        capturedAdaptive.statistical_plan_hash ||
      !Array.isArray(capturedIds) ||
      !Array.isArray(capturedStatistics) ||
      priorIds.some((candidateId) => !capturedIds.includes(candidateId)) ||
      priorStatistics.some(
        (entry) =>
          !capturedStatistics.some((item) => sameEvolutionValue(entry, item)),
      )
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "next generation rewrote cumulative unassessed statistics",
      );
    }
    return;
  }

  if (!sameEvolutionValue(priorAdaptive, capturedAdaptive)) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "next generation replaced an unknown sequential-testing state",
    );
  }
};

const councilAttemptCount = (round) =>
  COUNCIL_LANES.reduce(
    (count, lane) =>
      count +
      round.proposal_attempts[lane].length +
      round.cross_exam_attempts[lane].length,
    0,
  );

const assertNextGenerationTransition = (prior, captured) => {
  if (
    Object.hasOwn(prior, "stop_certificate") ||
    Object.hasOwn(prior, "hidden_evaluations")
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "terminal checkpoint cannot advance to another generation",
    );
  }
  if (
    captured.checkpoint.evaluator_bundle_hash !==
      prior.checkpoint.evaluator_bundle_hash
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "next generation changed the sealed evaluator bundle",
    );
  }
  assertArrayPrefix(prior.population, captured.population, "the prior population");
  const priorEvaluations = prior.evaluations ?? {};
  for (const [candidateId, evaluation] of Object.entries(priorEvaluations)) {
    if (!sameEvolutionValue(captured.evaluations?.[candidateId], evaluation)) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "next generation rewrote a prior evaluation",
      );
    }
  }
  if (
    prior.archive.some((candidateId) => !captured.archive.includes(candidateId)) ||
    prior.negative_knowledge.some(
      (entry) =>
        !captured.negative_knowledge.some((item) => sameEvolutionValue(item, entry)),
    )
  ) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "next generation discarded archive or negative knowledge",
    );
  }
  const priorChallenges = prior.challenge_history ?? [];
  const capturedChallenges = captured.challenge_history ?? [];
  const appendedChallenges = assertArrayPrefix(
    priorChallenges,
    capturedChallenges,
    "the Red Queen challenge history",
  );
  if (appendedChallenges > 1) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "next generation appended more than one Red Queen round",
    );
  }
  const priorParents = prior.parent_selection_history ?? [];
  const capturedParents = captured.parent_selection_history ?? [];
  const appendedParents = assertArrayPrefix(
    priorParents,
    capturedParents,
    "the parent-selection history",
  );
  const priorAporia = prior.aporia?.rounds ?? [];
  const capturedAporia = captured.aporia?.rounds ?? [];
  const appendedAporia = assertArrayPrefix(
    priorAporia,
    capturedAporia,
    "the Aporia contradiction history",
  );
  const capturedPhase = checkpointPhase(captured);
  if (capturedPhase === "COMPLETE") {
    assertAdaptiveSelectionContinuation(prior, captured);
  } else {
    assertPartialScientificStatePreserved(prior, captured);
  }
  let councilCalls = 0;
  if (capturedPhase === "PARTIAL_COUNCIL") {
    const immutableFields = [
      "population",
      "archive",
      "pareto_candidate_ids",
      "pareto_front_snapshot",
      "fitness_vectors",
      "fitness_input_rejection_receipts",
      "pareto_excluded_candidate_ids",
      "operator_bandit",
      "operator_bandit_reward_updates",
      "negative_knowledge",
      "sequential_testing",
      "adaptive_selection",
      "evaluations",
      "candidate_reconciliation",
      "external_backend_state",
      "external_backend_imported_run_record",
      "council",
      "aporia",
      "challenge_history",
      "backend_mode",
      "fallback_native_next_invocation",
    ];
    const selectedParentIds = capturedParents.at(-1)?.selected_parent_ids;
    if (
      immutableFields.some(
        (field) => !sameEvolutionValue(prior[field], captured[field]),
      ) ||
      appendedChallenges !== 0 ||
      appendedAporia !== 0 ||
      appendedParents !== 1 ||
      !sameEvolutionValue(
        selectedParentIds,
        captured.partial_council_round.parent_ids,
      )
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "new partial council generation changed state outside its sealed attempt",
      );
    }
    councilCalls = councilAttemptCount(captured.partial_council_round);
  } else {
    if (
      appendedParents !== appendedChallenges ||
      appendedAporia !== appendedChallenges
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "next generation did not reconcile parent selection, challenge, and Aporia histories",
      );
    }
    for (const challenge of capturedChallenges.slice(priorChallenges.length)) {
      if (challenge.red_queen_round?.generation !== captured.generation) {
        fail(
          "EVOLUTION_CHECKPOINT_INPUT_INVALID",
          "next generation appended a Red Queen round for the wrong generation",
        );
      }
      const attempts = validateCompletedCouncilRound(
        challenge.council_attempt_round,
        captured,
        captured.checkpoint.evolution_run_id,
        captured.generation,
      );
      councilCalls += councilAttemptCount(attempts);
    }
  }
  const priorHasControl = Object.hasOwn(prior, "control_state");
  const capturedHasControl = Object.hasOwn(captured, "control_state");
  if (priorHasControl !== capturedHasControl) {
    fail(
      "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      "next generation changed the provider-call accounting contract",
    );
  }
  if (capturedHasControl) {
    const priorCalls = requireProviderCallCount(prior, "prior generation");
    const capturedCalls = requireProviderCallCount(captured, "next generation");
    const externalCalls = validateGenerationExternalProviderAccounting(captured, {
      required: true,
    });
    if (capturedCalls !== priorCalls + councilCalls + externalCalls) {
      fail(
        "EVOLUTION_CHECKPOINT_INPUT_INVALID",
        "next-generation provider-call accounting is inconsistent",
      );
    }
  }
};

const verifyStoredArtifactBatch = (artifactStore, descriptors) => {
  if (descriptors.length === 0) return;
  const artifactIds = [];
  const requestIndexByArtifactId = new Map();
  const requestIndexes = new Array(descriptors.length);
  for (let index = 0; index < descriptors.length; index += 1) {
    const artifactId = descriptors[index].artifactId;
    let requestIndex = requestIndexByArtifactId.get(artifactId);
    if (requestIndex === undefined) {
      requestIndex = artifactIds.length;
      requestIndexByArtifactId.set(artifactId, requestIndex);
      artifactIds.push(artifactId);
    }
    requestIndexes[index] = requestIndex;
  }
  let batch;
  try {
    batch = requireDenseArray(
      artifactStore.readArtifacts(artifactIds),
      "checkpoint artifact batch",
      "EVOLUTION_CHECKPOINT_INVALID",
    );
    if (
      batch.length !== artifactIds.length ||
      batch.some((bytes) => !Buffer.isBuffer(bytes))
    ) {
      fail(
        "EVOLUTION_CHECKPOINT_INVALID",
        "checkpoint artifact batch is unavailable or changed",
      );
    }
  } catch (error) {
    const failedRequestIndex = error?.details?.requestIndex;
    const descriptor = Number.isSafeInteger(failedRequestIndex)
      ? descriptors.find(
          (_candidate, index) => requestIndexes[index] === failedRequestIndex,
        )
      : undefined;
    fail(
      "EVOLUTION_CHECKPOINT_INVALID",
      descriptor?.message ?? descriptors[0].message,
    );
  }
  for (let index = 0; index < descriptors.length; index += 1) {
    const descriptor = descriptors[index];
    const bytes = batch[requestIndexes[index]];
    if (descriptor.equivalentJson) {
      let equivalent = false;
      try {
        const parsed = JSON.parse(bytes.toString("utf8"));
        equivalent =
          evolutionCanonicalJson(parsed) === evolutionCanonicalJson(descriptor.expected);
      } catch {
        // The stable checkpoint error below remains authoritative.
      }
      if (!equivalent) {
        fail("EVOLUTION_CHECKPOINT_INVALID", descriptor.message);
      }
    } else if (bytes.toString("utf8") !== evolutionCanonicalJson(descriptor.expected)) {
      fail("EVOLUTION_CHECKPOINT_INVALID", descriptor.message);
    }
  }
};

const verifyStoredComponents = (artifactStore, state) => {
  const { archiveComponent, budgetComponent, islandComponents } =
    checkpointComponents(state);
  const descriptors = [];
  const addExact = (artifactId, expected, message) => {
    descriptors.push({ artifactId, equivalentJson: false, expected, message });
  };
  const addEquivalentJson = (artifactId, expected, message) => {
    descriptors.push({ artifactId, equivalentJson: true, expected, message });
  };
  for (const candidate of state.population) {
    addExact(
      candidate.artifact_id,
      candidate.genome,
      "checkpoint candidate artifact is unavailable or changed",
    );
    for (const component of candidate.component_artifacts) {
      addExact(
        component.artifact_id,
        component.value,
        "checkpoint candidate component is unavailable or changed",
      );
    }
    if (candidate.source_artifact_id !== null) {
      addEquivalentJson(
        candidate.source_artifact_id,
        candidate.genome,
        "checkpoint seed source artifact is unavailable or changed",
      );
    }
  }
  addExact(
    state.checkpoint.archive_snapshot_id,
    archiveComponent,
    "checkpoint archive artifact is unavailable or changed",
  );
  for (const [index, islandId] of state.checkpoint.island_state_ids.entries()) {
    addExact(
      islandId,
      islandComponents[index],
      "checkpoint island artifact is unavailable or changed",
    );
  }
  addExact(
    state.checkpoint.operator_bandit_state_id,
    state.operator_bandit,
    "checkpoint bandit artifact is unavailable or changed",
  );
  addExact(
    state.checkpoint.budget_state_id,
    budgetComponent,
    "checkpoint budget artifact is unavailable or changed",
  );
  addExact(
    state.checkpoint.sequential_testing_ledger_id,
    state.sequential_testing,
    "checkpoint testing-ledger artifact is unavailable or changed",
  );
  if (state.external_backend_imported_run_record !== undefined) {
    addExact(
      state.checkpoint.external_backend_state_artifact_id,
      state.external_backend_imported_run_record,
      "external backend checkpoint artifact is unavailable or changed",
    );
  }
  for (const artifact of checkpointScientificArtifacts(state)) {
    addExact(
      artifact.artifactId,
      artifact.value,
      "checkpoint scientific artifact is unavailable or changed",
    );
  }
  verifyStoredArtifactBatch(artifactStore, descriptors);
};

// One inspection is one logical read of one committed checkpoint. It resolves
// the state artifact and then every component artifact that state names, and
// D03 revalidates its whole tree per read API. Running the artifact reads of a
// single inspection inside one snapshot scope validates that tree once instead
// of once per artifact, without widening the read: the scope opens and closes
// inside this call, so a caller that inspects again (for example while holding
// a generation lock) still observes a freshly validated store.
const readStoredArtifacts = (artifactStore, read) => {
  const snapshot = artifactStore.readSnapshot;
  if (typeof snapshot !== "function") return read();
  return snapshot.call(artifactStore, read);
};

const readStored = (stateStore, artifactStore, workspaceId, evolutionRunId) => {
  requireIdentity(workspaceId, evolutionRunId);
  const record = stateStore.readRevisionedRecord(
    RECORD_TYPE,
    recordId(workspaceId, evolutionRunId),
  );
  if (record === null) return null;
  let value;
  try {
    value = exactKeys(
      record.value,
      [
        "contract",
        "workspace_id",
        "evolution_run_id",
        "generation",
        "checkpoint_hash",
        "state_artifact_id",
        "state_content_hash",
        "committed_at",
        "record_hash",
      ],
      "evolution checkpoint binding",
      "EVOLUTION_CHECKPOINT_INVALID",
    );
  } catch {
    fail("EVOLUTION_CHECKPOINT_INVALID", "checkpoint binding changed");
  }
  const unsigned = Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== "record_hash"),
  );
  if (
    value.contract !== CONTRACT ||
    value.workspace_id !== workspaceId ||
    value.evolution_run_id !== evolutionRunId ||
    value.record_hash !== hashEvolutionJson(unsigned) ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 0 ||
    typeof value.checkpoint_hash !== "string" ||
    !HASH_PATTERN.test(value.checkpoint_hash) ||
    typeof value.state_content_hash !== "string" ||
    !HASH_PATTERN.test(value.state_content_hash) ||
    typeof value.state_artifact_id !== "string" ||
    value.state_artifact_id.length === 0
  ) {
    fail("EVOLUTION_CHECKPOINT_INVALID", "checkpoint binding changed");
  }
  try {
    requireTimestamp(
      value.committed_at,
      "evolution checkpoint binding.committed_at",
      "EVOLUTION_CHECKPOINT_INVALID",
    );
  } catch {
    fail("EVOLUTION_CHECKPOINT_INVALID", "checkpoint binding changed");
  }
  const state = readStoredArtifacts(artifactStore, () => {
    let bytes;
    try {
      bytes = artifactStore.readArtifact(value.state_artifact_id);
    } catch {
      fail("EVOLUTION_CHECKPOINT_INVALID", "checkpoint state artifact is unavailable");
    }
    const contentHash =
      "sha256:" + createHash("sha256").update(bytes).digest("hex");
    if (contentHash !== value.state_content_hash) {
      fail("EVOLUTION_CHECKPOINT_INVALID", "checkpoint state hash changed");
    }
    if (value.state_artifact_id !== "ECS-" + contentHash.slice("sha256:".length)) {
      fail("EVOLUTION_CHECKPOINT_INVALID", "checkpoint artifact identity changed");
    }
    let captured;
    try {
      captured = validateCheckpointState(
        JSON.parse(bytes.toString("utf8")),
        evolutionRunId,
      );
    } catch {
      fail("EVOLUTION_CHECKPOINT_INVALID", "checkpoint state is not canonical JSON");
    }
    if (
      evolutionCanonicalJson(captured) !== bytes.toString("utf8") ||
      captured.checkpoint?.evolution_run_id !== evolutionRunId ||
      captured.checkpoint?.checkpoint_hash !== value.checkpoint_hash ||
      captured.generation !== value.generation
    ) {
      fail("EVOLUTION_CHECKPOINT_INVALID", "checkpoint state binding is inconsistent");
    }
    verifyStoredComponents(artifactStore, captured);
    return captured;
  });
  return Object.freeze({ revision: record.revision, state: detachedEvolution(state) });
};

export const createEvolutionExecutionCheckpointPort = ({
  stateStore,
  artifactStore,
  clock,
}) => {
  for (const [dependency, methods] of [
    [stateStore, ["readRevisionedRecord", "createRevisionedRecord", "compareAndSwapRevision"]],
    [artifactStore, ["putArtifact", "readArtifact", "readArtifacts"]],
  ]) {
    if (
      dependency === null ||
      typeof dependency !== "object" ||
      methods.some((method) => typeof dependency[method] !== "function")
    ) {
      fail("EVOLUTION_CHECKPOINT_DEPENDENCY_INVALID", "checkpoint dependency is unavailable");
    }
  }
  if (typeof clock !== "function") {
    fail("EVOLUTION_CHECKPOINT_DEPENDENCY_INVALID", "checkpoint clock is unavailable");
  }
  return Object.freeze({
    inspect({ workspaceId, evolutionRunId }) {
      return readStored(stateStore, artifactStore, workspaceId, evolutionRunId);
    },
    commit({ workspaceId, evolutionRunId, expectedRevision, state }) {
      requireIdentity(workspaceId, evolutionRunId);
      if (
        !(
          expectedRevision === null ||
          (Number.isSafeInteger(expectedRevision) && expectedRevision >= 0)
        )
      ) {
        fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "expected revision is invalid");
      }
      let captured;
      try {
        captured = detachedEvolution(validateCheckpointState(state, evolutionRunId));
      } catch (error) {
        if (error instanceof EvolutionExecutionCheckpointError) throw error;
        fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "checkpoint state is invalid");
      }
      const checkpoint = captured.checkpoint;
      const prior = readStored(
        stateStore,
        artifactStore,
        workspaceId,
        evolutionRunId,
      );
      if (prior === null) {
        if (expectedRevision !== null || captured.generation !== 0) {
          fail("EVOLUTION_CHECKPOINT_STALE", "checkpoint predecessor is missing");
        }
        if (
          checkpointPhase(captured) === "PARTIAL_SHINKA" &&
          captured.recovery_previous_pareto_candidate_ids.length !== 0
        ) {
          fail(
            "EVOLUTION_CHECKPOINT_INPUT_INVALID",
            "initial partial checkpoint has a nonempty recovery baseline",
          );
        }
        if (checkpointPhase(captured) !== "COMPLETE") {
          assertInitialPartialScientificStateEmpty(captured);
        }
      } else {
        if (
          prior.state.state_hash === captured.state_hash &&
          prior.state.checkpoint.checkpoint_hash === checkpoint.checkpoint_hash
        ) {
          return prior;
        }
        if (expectedRevision !== prior.revision) {
          fail("EVOLUTION_CHECKPOINT_STALE", "checkpoint revision changed");
        }
        if (checkpointPhase(prior.state) === "PARTIAL_SHINKA") {
          assertSameGenerationShinkaRecovery(prior.state, captured);
        } else if (checkpointPhase(prior.state) === "PARTIAL_COUNCIL") {
          assertSameGenerationCouncilRecovery(prior.state, captured);
        } else {
          if (captured.generation !== prior.state.generation + 1) {
            fail("EVOLUTION_CHECKPOINT_INPUT_INVALID", "checkpoint generation is not next");
          }
          assertNextGenerationTransition(prior.state, captured);
          if (
            checkpointPhase(captured) === "PARTIAL_SHINKA" &&
            evolutionCanonicalJson(
              captured.recovery_previous_pareto_candidate_ids,
            ) !== evolutionCanonicalJson(prior.state.pareto_candidate_ids)
          ) {
            fail(
              "EVOLUTION_CHECKPOINT_INPUT_INVALID",
              "partial checkpoint recovery baseline differs from its complete predecessor",
            );
          }
        }
      }
      const bytes = Buffer.from(evolutionCanonicalJson(captured), "utf8");
      const contentHash =
        "sha256:" + createHash("sha256").update(bytes).digest("hex");
      const digest = contentHash.slice("sha256:".length);
      const artifactId = "ECS-" + digest;
      const committedAt = clock();
      const artifactCreatedAt = captured.checkpoint.created_at;
      try {
        requireTimestamp(
          committedAt,
          "checkpoint committed_at",
          "EVOLUTION_CHECKPOINT_DEPENDENCY_INVALID",
        );
      } catch {
        fail("EVOLUTION_CHECKPOINT_DEPENDENCY_INVALID", "checkpoint clock is invalid");
      }
      const { archiveComponent, budgetComponent, islandComponents } =
        checkpointComponents(captured);
      const scientificArtifacts = checkpointScientificArtifacts(captured);
      const putJsonArtifact = ({
        artifactId: componentArtifactId,
        artifactType,
        value,
        inputArtifactIds = [],
        schemaRef = null,
      }) => {
        const componentBytes = Buffer.from(evolutionCanonicalJson(value), "utf8");
        const componentHash =
          "sha256:" + createHash("sha256").update(componentBytes).digest("hex");
        artifactStore.putArtifact(componentBytes, {
          artifact: {
            artifactId: componentArtifactId,
            artifactType,
            confidentiality: "internal",
            createdAt: artifactCreatedAt,
            createdBy: "AG-PLUGIN-ALPHA-LOCAL-EVOLUTION-WORKER",
            encryption: {
              atRest: true,
              inTransit: true,
              keyRef: "local://evolution-checkpoint-component",
            },
            inputArtifactIds,
            license: null,
            lineageEventIds: [],
            mediaType: "application/json",
            provenanceManifestId: "PROV-EVOLUTION-CHECKPOINT-COMPONENT",
            retentionClass: "project",
          },
          receipt: {
            actionIntentId: null,
            createdAt: artifactCreatedAt,
            createdBy: {
              actorId: "SVC-PLUGIN-ALPHA-LOCAL-STDIO",
              actorType: "service",
            },
            receiptId: "AR-" + componentArtifactId,
            schemaRef,
            validationResults: [
              {
                check: "checkpoint_component_content_hash",
                status: "PASS",
                details: componentHash,
              },
            ],
          },
        });
      };
      for (const candidate of captured.population) {
        for (const component of candidate.component_artifacts) {
          putJsonArtifact({
            artifactId: component.artifact_id,
            artifactType: component.artifact_type,
            value: component.value,
          });
        }
        const registration = candidateArtifactRegistration(candidate);
        if (candidate.source_artifact_id === candidate.artifact_id) {
          readExactArtifact(
            artifactStore,
            candidate.artifact_id,
            candidate.genome,
            "content-addressed seed artifact is unavailable or non-canonical",
          );
        } else {
          putJsonArtifact({
            artifactId: registration.artifactId,
            artifactType: registration.artifactType,
            value: candidate.genome,
            inputArtifactIds: [
              ...(candidate.source_artifact_id === null
                ? []
                : [candidate.source_artifact_id]),
              ...candidate.component_artifacts.map(
                (component) => component.artifact_id,
              ),
            ],
            schemaRef: registration.schemaRef,
          });
        }
      }
      putJsonArtifact({
        artifactId: captured.checkpoint.archive_snapshot_id,
        artifactType: "evolution_archive_snapshot",
        value: archiveComponent,
        inputArtifactIds: [
          ...new Set([
            ...captured.archive,
            ...captured.negative_knowledge.map(negativeKnowledgeCandidateId),
          ].map((candidateId) =>
            captured.population.find(
              (candidate) => candidate.candidate_id === candidateId,
            ).artifact_id)),
        ],
      });
      for (const [index, islandId] of
        captured.checkpoint.island_state_ids.entries()) {
        putJsonArtifact({
          artifactId: islandId,
          artifactType: "evolution_island_state",
          value: islandComponents[index],
        });
      }
      putJsonArtifact({
        artifactId: captured.checkpoint.operator_bandit_state_id,
        artifactType: "operator_bandit_state",
        value: captured.operator_bandit,
      });
      putJsonArtifact({
        artifactId: captured.checkpoint.budget_state_id,
        artifactType: "evolution_budget_state",
        value: budgetComponent,
      });
      putJsonArtifact({
        artifactId: captured.checkpoint.sequential_testing_ledger_id,
        artifactType: "sequential_testing_ledger",
        value: captured.sequential_testing,
      });
      if (captured.external_backend_imported_run_record !== undefined) {
        putJsonArtifact({
          artifactId: captured.checkpoint.external_backend_state_artifact_id,
          artifactType: "imported_run_record",
          value: captured.external_backend_imported_run_record,
          schemaRef:
            "https://epistemic-foundry.local/schemas/imported-run-record.schema.json",
        });
      }
      for (const artifact of scientificArtifacts) {
        putJsonArtifact({
          artifactId: artifact.artifactId,
          artifactType: artifact.artifactType,
          value: artifact.value,
          inputArtifactIds: artifact.inputArtifactIds ?? [],
          schemaRef: artifact.schemaRef,
        });
      }
      artifactStore.putArtifact(bytes, {
        artifact: {
          artifactId,
          artifactType: "evolution_checkpoint_state",
          confidentiality: "internal",
          createdAt: artifactCreatedAt,
          createdBy: "AG-PLUGIN-ALPHA-LOCAL-EVOLUTION-WORKER",
          encryption: {
            atRest: true,
            inTransit: true,
            keyRef: "local://evolution-checkpoint-state",
          },
          inputArtifactIds: [
            ...captured.checkpoint.population_artifact_ids,
            captured.checkpoint.archive_snapshot_id,
            ...captured.checkpoint.island_state_ids,
            captured.checkpoint.operator_bandit_state_id,
            captured.checkpoint.budget_state_id,
            captured.checkpoint.sequential_testing_ledger_id,
            ...(captured.checkpoint.external_backend_state_artifact_id === undefined
              ? []
              : [captured.checkpoint.external_backend_state_artifact_id]),
            ...scientificArtifacts.map((artifact) => artifact.artifactId),
          ],
          license: null,
          lineageEventIds: [],
          mediaType: "application/json",
          provenanceManifestId: "PROV-EVOLUTION-CHECKPOINT-STATE",
          retentionClass: "project",
        },
        receipt: {
          actionIntentId: null,
          createdAt: artifactCreatedAt,
          createdBy: {
            actorId: "SVC-PLUGIN-ALPHA-LOCAL-STDIO",
            actorType: "service",
          },
          receiptId: "AR-" + artifactId,
          schemaRef: null,
          validationResults: [
            {
              check: "evolution_checkpoint_hash",
              status: "PASS",
              details: captured.checkpoint.checkpoint_hash,
            },
          ],
        },
      });
      const binding = {
        contract: CONTRACT,
        workspace_id: workspaceId,
        evolution_run_id: evolutionRunId,
        generation: captured.generation,
        checkpoint_hash: captured.checkpoint.checkpoint_hash,
        state_artifact_id: artifactId,
        state_content_hash: contentHash,
        committed_at: committedAt,
      };
      binding.record_hash = hashEvolutionJson(binding);
      const id = recordId(workspaceId, evolutionRunId);
      if (expectedRevision === null) {
        try {
          stateStore.createRevisionedRecord({
            recordType: RECORD_TYPE,
            recordId: id,
            value: binding,
          });
        } catch (error) {
          if (error?.code !== "RECORD_ALREADY_EXISTS") throw error;
          const existing = readStored(
            stateStore,
            artifactStore,
            workspaceId,
            evolutionRunId,
          );
          if (
            existing?.state?.state_hash === captured.state_hash &&
            existing?.state?.checkpoint?.checkpoint_hash === checkpoint.checkpoint_hash
          ) {
            return existing;
          }
          fail("EVOLUTION_CHECKPOINT_STALE", "checkpoint record already exists");
        }
      } else {
        const result = stateStore.compareAndSwapRevision({
          recordType: RECORD_TYPE,
          recordId: id,
          expectedRevision,
          value: binding,
        });
        if (!result.ok) {
          const existing = readStored(
            stateStore,
            artifactStore,
            workspaceId,
            evolutionRunId,
          );
          if (
            existing?.state?.state_hash === captured.state_hash &&
            existing?.state?.checkpoint?.checkpoint_hash === checkpoint.checkpoint_hash
          ) {
            return existing;
          }
          fail("EVOLUTION_CHECKPOINT_STALE", "checkpoint revision changed");
        }
      }
      return readStored(stateStore, artifactStore, workspaceId, evolutionRunId);
    },
  });
};

export const EVOLUTION_EXECUTION_CHECKPOINT_RECORD_TYPE = RECORD_TYPE;
