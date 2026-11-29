import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  hashJson,
  withoutKey,
} from "../../packages/foundry-kernel/src/forge/session/canonical-json.mjs";
import { openContentAddressedArtifactStore } from "../../packages/foundry-kernel/src/artifacts/content-addressed-artifact-store.mjs";
import {
  EvolutionExecutionCheckpointError,
  canonicalEvolutionCheckpointJson,
  createEvolutionExecutionCheckpointPort,
} from "../../packages/foundry-kernel/src/integrations/evolution-promotion/evolution-execution-checkpoint-port.mjs";
import { openSQLiteStateStore } from "../../packages/foundry-kernel/src/state/sqlite/sqlite-state-store.mjs";

const HASH = "sha256:" + "a".repeat(64);
const CREATED_AT = "2026-08-25T00:00:00.000Z";
const FITNESS_DIMENSIONS = Object.freeze([
  "grounding",
  "support",
  "counterevidence_resistance",
  "predictive_accuracy",
  "calibration",
  "robustness",
  "causal_identifiability",
  "falsifiability",
  "novelty",
  "parsimony",
  "information_gain",
  "coverage_value",
  "replicability",
  "cost_efficiency",
  "safety",
]);
const evolutionHash = (value) =>
  "sha256:" + createHash("sha256")
    .update(canonicalEvolutionCheckpointJson(value), "utf8")
    .digest("hex");
const componentId = (prefix, value) =>
  `${prefix}-${evolutionHash(value).slice("sha256:".length)}`;
const promptHash = (value) =>
  "sha256:" + createHash("sha256").update(value, "utf8").digest("hex");
const selfHashed = (value, hashField) => {
  const sealed = structuredClone(value);
  sealed[hashField] = hashJson(sealed);
  return sealed;
};

test("evolution checkpoint canonical JSON matches the Python safe JCS profile", () => {
  assert.equal(canonicalEvolutionCheckpointJson(-0), "0");
  assert.equal(canonicalEvolutionCheckpointJson(1e-6), "0.000001");
  assert.equal(canonicalEvolutionCheckpointJson(1e-7), "1e-7");
  assert.equal(
    canonicalEvolutionCheckpointJson(Number.MAX_SAFE_INTEGER),
    "9007199254740991",
  );
  assert.throws(
    () => canonicalEvolutionCheckpointJson(2 ** 53),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  assert.throws(
    () => canonicalEvolutionCheckpointJson("\ud800"),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  assert.equal(
    canonicalEvolutionCheckpointJson({ "\ue000": 1, "😀": 2 }),
    '{"😀":2,"\ue000":1}',
  );
  assert.equal(
    canonicalEvolutionCheckpointJson({
      "\ue000": 1e-7,
      "😀": [-0, 1e-6, 333333333.33333329, 5e-324],
    }),
    '{"😀":[0,0.000001,333333333.3333333,5e-324],"\ue000":1e-7}',
  );
});

const stateValue = (generation = 0) => {
  const genome = {
    genome_id: "HG-1",
    revision: 1,
    status: "DRAFT",
    canonical_claim: "candidate",
    scope_vector_id: "SV-1",
    mechanism_graph_id: "MG-1",
    prediction_gene_ids: ["PG-1"],
    falsifier_gene_ids: ["FG-1"],
    alternative_hypothesis_ids: ["AH-1"],
    measurement_contract_ids: ["MC-1"],
    evidence_pack_id: "EP-1",
    validation_plan_id: "VP-1",
    lineage_id: "LIN-1",
    complexity_budget: 1,
    uncertainty_notes: [],
    provenance_hash: HASH,
    created_at: CREATED_AT,
  };
  const population = [
    {
      candidate_id: "HG-1",
      artifact_id: componentId("HG", genome),
      generation: 0,
      lane: "codex",
      parent_ids: [],
      operator: "council_seed",
      genome,
      source_artifact_id: null,
      brief: {},
      evidence_links: [],
      component_artifacts: [],
      component_closure: {
        status: "DRAFT_UNRESOLVED_COMPONENTS",
        references: [],
        unresolved_logical_ids: [
          "AH-1",
          "FG-1",
          "MC-1",
          "MG-1",
          "PG-1",
          "SV-1",
          "VP-1",
        ],
      },
      admission: "BLOCKED_UNRESOLVED_COMPONENTS",
      admission_record: null,
      novelty_status: "UNASSESSED",
      model_routing_receipt: null,
    },
  ];
  const archive = [];
  const negativeKnowledge = [];
  const operatorBandit = { codex: 1, claude: 1 };
  const sequentialTesting = { looks: 0, winner_selection_only: true };
  const islandComponents = ["codex"].map((lane) => ({
    lane,
    generation,
    occupant_ids: population
      .filter((candidate) => candidate.lane === lane)
      .map((candidate) => candidate.candidate_id),
  }));
  const checkpoint = {
    checkpoint_id: `ECP-${generation + 1}`,
    evolution_run_id: "ER-1",
    generation,
    population_artifact_ids: population.map((candidate) => candidate.artifact_id),
    archive_snapshot_id: componentId("ARCH", {
      archive,
      negative_knowledge: negativeKnowledge,
    }),
    island_state_ids: islandComponents.map((component) =>
      componentId("ISL", component)),
    operator_bandit_state_id: componentId("OBS", operatorBandit),
    evaluator_bundle_hash: HASH,
    budget_state_id: componentId("BUD", {
      generation,
      candidate_count: population.length,
    }),
    sequential_testing_ledger_id: componentId("STL", sequentialTesting),
    created_at: CREATED_AT,
  };
  checkpoint.checkpoint_hash = hashJson(checkpoint);
  const state = {
    generation,
    population,
    archive,
    operator_bandit: operatorBandit,
    negative_knowledge: negativeKnowledge,
    sequential_testing: sequentialTesting,
    checkpoint,
  };
  state.state_hash = hashJson(state);
  return state;
};

const resealState = (state) => {
  const lanes = [...new Set(state.population.map((candidate) => candidate.lane))]
    .sort();
  const islandComponents = lanes.map((lane) => ({
    lane,
    generation: state.generation,
    occupant_ids: state.population
      .filter((candidate) => candidate.lane === lane)
      .map((candidate) => candidate.candidate_id),
  }));
  const budgetState = state.budget_state ?? {
    generation: state.generation,
    candidate_count: state.population.length,
  };
  state.checkpoint.generation = state.generation;
  state.checkpoint.population_artifact_ids = state.population.map(
    (candidate) => candidate.artifact_id,
  );
  state.checkpoint.archive_snapshot_id = componentId("ARCH", {
    archive: state.archive,
    negative_knowledge: state.negative_knowledge,
  });
  state.checkpoint.island_state_ids = islandComponents.map((component) =>
    componentId("ISL", component));
  state.checkpoint.operator_bandit_state_id = componentId(
    "OBS",
    state.operator_bandit,
  );
  state.checkpoint.budget_state_id = componentId("BUD", budgetState);
  state.checkpoint.sequential_testing_ledger_id = componentId(
    "STL",
    state.sequential_testing,
  );
  state.checkpoint.checkpoint_hash = evolutionHash(
    withoutKey(state.checkpoint, "checkpoint_hash"),
  );
  state.state_hash = evolutionHash(withoutKey(state, "state_hash"));
  return state;
};

const resealAdaptiveSelectionState = (state) => {
  const body = withoutKey(
    withoutKey(state, "adaptive_selection_state_id"),
    "state_hash",
  );
  state.adaptive_selection_state_id = componentId("ASS", body);
  state.state_hash = evolutionHash(withoutKey(state, "state_hash"));
  return state;
};

const stableFixtureSum = (values) => {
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
  return total + compensation;
};

const adaptiveSelectionState = ({
  empty = false,
  eventCount = 1,
  initialAlpha = 0.05,
  spendPerTest = 0.01,
  targetErrorRate = 0.05,
} = {}) => {
  const policy = {
    testing_policy: "alpha_spending",
    initial_alpha_budget: initialAlpha,
    alpha_spend_per_test: spendPerTest,
    multiplicity_method: "Bonferroni",
    target_error_rate: targetErrorRate,
    selection_mechanism: "uncertainty_aware_pareto",
  };
  const familyId = componentId("FAM", { evolution_run_id: "ER-1" });
  if (empty) {
    return resealAdaptiveSelectionState({
      adaptive_selection_state_id: "",
      state_version: "adaptive-selection-v1",
      evolution_run_id: "ER-1",
      policy,
      evaluation_events: [],
      selection_events: [],
      families: [],
      sequential_testing: null,
      multiplicity_adjustments: [],
      selective_inference_reports: [],
      candidate_statistics: [],
      alpha_spent: 0,
      remaining_alpha: initialAlpha,
      state_hash: "",
    });
  }
  const evaluationEvents = Array.from({ length: eventCount }, (_, index) => {
    const candidateId = `HG-${index + 1}`;
    const eventBody = {
      candidate_id: candidateId,
      family_id: familyId,
      generation: 0,
      evaluation_status: "PASS",
      evaluation_hash: HASH,
      fitness_vector_id: `FV-${index + 1}`,
      fitness_vector_hash: HASH,
      hard_gate_status: "PASS",
      inferential_input: {
        raw_p_value: 0.01,
        naive_estimate: 0.5,
        bias_corrected_estimate: 0.4,
        uncertainty_interval: [0.2, 0.6],
        correction_method: "fixture_bias_correction",
      },
      statistical_status: "ASSESSED",
      unassessed_reason: null,
    };
    const event = {
      evaluation_event_id: componentId("ASE", eventBody),
      ...eventBody,
      event_hash: "",
    };
    event.event_hash = evolutionHash(withoutKey(event, "event_hash"));
    return event;
  });
  const ledgerIdentity = {
    family_id: familyId,
    testing_policy: "alpha_spending",
    initial_budget: initialAlpha,
    entries: evaluationEvents.map((event) => ({
      test_id: event.evaluation_event_id,
      generation: 0,
      statistic: event.inferential_input.raw_p_value,
      threshold: spendPerTest,
      spent: spendPerTest,
      decision:
        event.inferential_input.raw_p_value <= spendPerTest
          ? "REJECT_NULL"
          : "RETAIN_NULL",
    })),
    selection_events: [],
  };
  const alphaSpent = stableFixtureSum(ledgerIdentity.entries.map((entry) => entry.spent));
  const sequential = {
    ledger_id: componentId("STL", ledgerIdentity),
    ...ledgerIdentity,
    remaining_budget: Math.max(initialAlpha - alphaSpent, 0),
    ledger_hash: "",
  };
  sequential.ledger_hash = evolutionHash(withoutKey(sequential, "ledger_hash"));
  const familyAlpha = Math.min(targetErrorRate, eventCount * spendPerTest);
  const adjustedPValue = Math.min(1, 0.01 * eventCount);
  const adjustedResults = evaluationEvents.map((event) => ({
    test_id: event.evaluation_event_id,
    raw_value: 0.01,
    adjusted_value: adjustedPValue,
    decision: adjustedPValue <= familyAlpha ? "REJECT_NULL" : "RETAIN_NULL",
  }));
  const adjustmentIdentity = {
    family_id: familyId,
    method: "Bonferroni",
    raw_test_count: eventCount,
    target_error_rate: familyAlpha,
    adjusted_results: adjustedResults,
    assumptions: [
      "Bonferroni family-wise error control is valid without a test-dependence estimate.",
    ],
  };
  const adjustment = {
    adjustment_id: componentId("MTA", adjustmentIdentity),
    family_id: familyId,
    method: "Bonferroni",
    raw_test_count: eventCount,
    effective_test_count: eventCount,
    target_error_rate: familyAlpha,
    adjusted_results: adjustedResults,
    assumptions: [...adjustmentIdentity.assumptions],
    adjustment_hash: "",
  };
  adjustment.adjustment_hash = evolutionHash(
    withoutKey(adjustment, "adjustment_hash"),
  );
  const candidateResults = evaluationEvents.map((event) => {
    const resultBody = {
      candidate_id: event.candidate_id,
      family_id: familyId,
      evaluation_event_id: event.evaluation_event_id,
      fitness_vector_id: event.fitness_vector_id,
      sequential_testing_ledger_id: sequential.ledger_id,
      multiplicity_adjustment_id: adjustment.adjustment_id,
      statistical_status: "ASSESSED",
      unassessed_reason: null,
      raw_p_value: 0.01,
      adjusted_p_value: adjustedPValue,
      multiplicity_admissible: adjustedPValue <= familyAlpha,
      selected: false,
      selective_inference_report_id: null,
      selective_inference_report_hash: null,
      promotion_admissible: false,
    };
    const result = {
      candidate_statistical_result_id: componentId("ASR", resultBody),
      ...resultBody,
      result_hash: "",
    };
    result.result_hash = evolutionHash(withoutKey(result, "result_hash"));
    return result;
  });
  return resealAdaptiveSelectionState({
    adaptive_selection_state_id: "",
    state_version: "adaptive-selection-v1",
    evolution_run_id: "ER-1",
    policy,
    evaluation_events: evaluationEvents,
    selection_events: [],
    families: [{
      family_id: familyId,
      candidate_ids: evaluationEvents.map((event) => event.candidate_id),
      evaluation_event_ids: evaluationEvents.map(
        (event) => event.evaluation_event_id,
      ),
      statistical_status: "ASSESSED",
      multiplicity_adjustment_id: adjustment.adjustment_id,
    }],
    sequential_testing: sequential,
    multiplicity_adjustments: [adjustment],
    selective_inference_reports: [],
    candidate_statistics: candidateResults,
    alpha_spent: alphaSpent,
    remaining_alpha: Math.max(initialAlpha - alphaSpent, 0),
    state_hash: "",
  });
};

const unassessedCheckpointState = () => {
  const state = stateValue(0);
  const candidateId = "HG-1";
  const evaluation = {
    status: "PASS",
    reason: "public evaluator returned no inferential payload",
    raw_metrics: {},
  };
  const vectorBody = {
    candidate_id: candidateId,
    hard_gate_status: "FAIL",
    hard_gate_failures: ["fixture hard gate"],
    dimensions: Object.fromEntries(
      FITNESS_DIMENSIONS.map((name) => [name, 0.5]),
    ),
    uncertainty: Object.fromEntries(
      FITNESS_DIMENSIONS.map((name) => [name, 0.1]),
    ),
    evidence_receipt_ids: ["ER-1"],
    pareto_rank: 1,
    domination_count: 0,
    computed_at: CREATED_AT,
  };
  const vector = {
    fitness_vector_id: componentId("FV", vectorBody),
    ...vectorBody,
  };
  const reason = "sealed statistical plan is not executable";
  const familyId = componentId("FAM", { evolution_run_id: "ER-1" });
  const resultBody = {
    candidate_id: candidateId,
    family_id: familyId,
    evaluation_hash: evolutionHash(evaluation),
    fitness_vector_id: vector.fitness_vector_id,
    fitness_vector_hash: evolutionHash(vector),
    statistical_status: "UNASSESSED",
    unassessed_reason: reason,
    promotion_admissible: false,
  };
  const candidateResult = {
    candidate_statistical_result_id: componentId("ASR", resultBody),
    ...resultBody,
    result_hash: "",
  };
  candidateResult.result_hash = evolutionHash(
    withoutKey(candidateResult, "result_hash"),
  );
  const adaptive = resealAdaptiveSelectionState({
    adaptive_selection_state_id: "",
    state_version: "adaptive-selection-unassessed-v1",
    evolution_run_id: "ER-1",
    generation: 0,
    statistical_plan_hash: HASH,
    statistical_status: "UNASSESSED",
    unassessed_reason: reason,
    evaluation_candidate_ids: [candidateId],
    selected_candidate_ids: [],
    sequential_testing: null,
    multiplicity_adjustments: [],
    selective_inference_reports: [],
    candidate_statistics: [candidateResult],
    promotion_admissible: false,
    state_hash: "",
  });
  Object.assign(state, {
    evaluations: { [candidateId]: evaluation },
    fitness_vectors: { [candidateId]: vector },
    pareto_candidate_ids: [],
    pareto_front_snapshot: null,
    sequential_testing: structuredClone(adaptive),
    adaptive_selection: structuredClone(adaptive),
  });
  return resealState(state);
};

const resealUnassessedCheckpoint = (state) => {
  resealAdaptiveSelectionState(state.adaptive_selection);
  state.sequential_testing = structuredClone(state.adaptive_selection);
  return resealState(state);
};

const routingReceipt = (lane, attemptIndex, taskClass = "initial_scientific_council") =>
  selfHashed({
    receipt_id: `MRR-${lane.toUpperCase()}-${attemptIndex}-${taskClass}`,
    task_class: taskClass,
    eligible_model_ids: [lane === "codex" ? "gpt-fixed" : "claude-fixed"],
    selected_model_id: lane === "codex" ? "gpt-fixed" : "claude-fixed",
    policy: "fixed",
    reward_basis: "none",
    estimated_cost: 0,
    estimated_latency_ms: 0,
    exploration_probability: 0,
    safety_constraints: ["silent_substitution_forbidden"],
  }, "receipt_hash");

const councilBriefArtifact = (lane) => selfHashed({
  brief_id: `CB-${lane.toUpperCase()}-1`,
  run_id: "ER-1",
  round: 1,
  role: "other",
  blind: true,
  context_manifest_id: "EP-1",
  verdict_candidate: "UNDERDETERMINED",
  assertions: [{
    assertion_id: `AS-${lane.toUpperCase()}-1`,
    text: `${lane} mechanism assertion`,
    evidence_ids: [],
    argument_node_ids: [],
    scope_limitations: ["fixture scope"],
    confidence: 0,
  }],
  strongest_counterargument: "The competing mechanism remains viable.",
  conditions_that_change_verdict: ["Run the discriminating experiment."],
  missing_evidence: ["independent experiment"],
  schema_version: "1.0.0",
  created_at: CREATED_AT,
}, "brief_hash");

const crossArtifact = (attackerLane, targetLane) => selfHashed({
  cross_exam_id: `CE-${attackerLane.toUpperCase()}-${targetLane.toUpperCase()}-1`,
  run_id: "ER-1",
  attacker_role: attackerLane,
  target_brief_id: `CB-${targetLane.toUpperCase()}-1`,
  target_assertion_id: `AS-${targetLane.toUpperCase()}-1`,
  attack_type: "alternative_explanation",
  challenge: `${attackerLane} challenges ${targetLane}`,
  evidence_ids: [],
  resolution_condition: "Execute an independent discriminating test.",
  response: null,
  resolution_status: "unanswered",
  created_at: CREATED_AT,
}, "record_hash");

const partialCouncilState = ({ claudeFailures = 1 } = {}) => {
  const state = stateValue(0);
  const prompts = {
    codex: "frozen codex proposal prompt",
    claude: "frozen claude proposal prompt",
  };
  const codexBrief = { mechanism: "codex mechanism" };
  const proposalAttempts = {
    codex: [{
      attempt_index: 1,
      prompt_hash: promptHash(prompts.codex),
      model_routing_receipt: routingReceipt("codex", 1),
      status: "SUCCEEDED",
      brief: codexBrief,
      council_brief_artifact: councilBriefArtifact("codex"),
    }],
    claude: Array.from({ length: claudeFailures }, (_, index) => ({
      attempt_index: index + 1,
      prompt_hash: promptHash(prompts.claude),
      model_routing_receipt: routingReceipt("claude", index + 1),
      status: "FAILED",
      failure_class: "PROVIDER_UNAVAILABLE",
    })),
  };
  const partial = {
    record_version: "council-partial-v1",
    evolution_run_id: "ER-1",
    generation: 0,
    parent_ids: [],
    phase: "PROPOSALS",
    proposal_prompts: prompts,
    proposal_attempts: proposalAttempts,
    cross_exam_prompts: null,
    cross_exam_attempts: { codex: [], claude: [] },
  };
  partial.round_hash = hashJson(partial);
  const providerCalls = 1 + claudeFailures;
  const control = {
    provider_calls: providerCalls,
    generation_external_provider_calls: 0,
    provider_call_limit: 20,
    dry_rounds: 0,
    pareto_stability_rounds: 0,
    stop_policy_unassessed_fields: [],
    backend_transition_history: [],
  };
  Object.assign(state, {
    generation_phase: "PARTIAL_COUNCIL",
    evaluations: {},
    external_backend_state: {},
    council: null,
    aporia: null,
    challenge_history: [],
    parent_selection_history: [],
    control_state: control,
    budget_state: {
      generation: 0,
      candidate_count: state.population.length,
      ...control,
    },
    partial_council_round: partial,
    backend_mode: "native",
    fallback_native_next_invocation: false,
    retry_council_next_invocation: true,
  });
  return resealState(state);
};

const generatedCouncilCandidate = (lane, laneResult) => {
  const candidateId = `HG-${lane.toUpperCase()}-GENERATED`;
  const genome = {
    ...structuredClone(stateValue().population[0].genome),
    genome_id: candidateId,
    canonical_claim: `${lane} generated candidate`,
  };
  return {
    candidate_id: candidateId,
    artifact_id: componentId("HG", genome),
    generation: 0,
    lane,
    parent_ids: [],
    operator: "council_proposal",
    genome,
    source_artifact_id: null,
    brief: laneResult.brief,
    evidence_links: [],
    component_artifacts: [],
    component_closure: {
      status: "DRAFT_UNRESOLVED_COMPONENTS",
      references: [],
      unresolved_logical_ids: [
        "AH-1",
        "FG-1",
        "MC-1",
        "MG-1",
        "PG-1",
        "SV-1",
        "VP-1",
      ],
    },
    admission: "BLOCKED_UNRESOLVED_COMPONENTS",
    admission_record: null,
    novelty_status: "UNASSESSED",
    model_routing_receipt: laneResult.model_routing_receipt,
  };
};

const conceptualChallenge = ({ targetCandidate, crossExamId, suffix }) => {
  const body = {
    target_genome_id: targetCandidate.genome.genome_id,
    challenge_class: "counterexample",
    construction: `conceptual objection ${suffix}`,
    success_criterion: "Resolve the competing explanation experimentally.",
    required_capabilities: [],
    safety_class: "safe",
    lineage_id: `CGL-${suffix}`,
  };
  const genome = {
    challenge_genome_id: componentId("CG", body),
    ...body,
  };
  const stage = selfHashed({
    stage_result_id: `SER-${suffix}`,
    cascade_plan_id: "VCP-RED-QUEEN",
    candidate_id: targetCandidate.candidate_id,
    stage_id: "red_queen_conceptual_challenge",
    status: "NOT_RUN",
    metric_values: {},
    uncertainty_summary: "Conceptual objection only; no challenge was executed.",
    artifact_ids: [crossExamId],
    effect_receipt_ids: [],
    started_at: CREATED_AT,
    completed_at: CREATED_AT,
  }, "result_hash");
  const result = selfHashed({
    challenge_result_id: `CR-${suffix}`,
    challenge_genome_id: genome.challenge_genome_id,
    target_candidate_id: targetCandidate.candidate_id,
    stage_result_id: stage.stage_result_id,
    outcome: "INCONCLUSIVE",
    severity: "major",
    observed_effect: "The conceptual objection remains unresolved.",
    reproduction_artifact_ids: [],
  }, "result_hash");
  return { genome, stage, result };
};

const completedCouncilState = (partialState) => {
  const state = structuredClone(partialState);
  const codexProposal = partialState.partial_council_round.proposal_attempts.codex[0];
  const claudeBrief = { mechanism: "claude mechanism" };
  const laneResults = {
    codex: {
      brief: codexProposal.brief,
      council_brief_artifact: codexProposal.council_brief_artifact,
      model_routing_receipt: codexProposal.model_routing_receipt,
      prompt_hash: codexProposal.prompt_hash,
    },
    claude: {
      brief: claudeBrief,
      council_brief_artifact: councilBriefArtifact("claude"),
      model_routing_receipt: routingReceipt("claude", 2),
      prompt_hash: promptHash(
        partialState.partial_council_round.proposal_prompts.claude,
      ),
    },
  };
  for (const lane of ["codex", "claude"]) {
    const targetLane = lane === "codex" ? "claude" : "codex";
    const artifact = crossArtifact(lane, targetLane);
    Object.assign(laneResults[lane], {
      cross_examination: { objections: [`${lane} objection`] },
      cross_examination_artifacts: [artifact],
      cross_examination_routing_receipt: routingReceipt(
        lane,
        1,
        "red_queen_cross_examination",
      ),
    });
  }
  const completedAttempts = structuredClone(
    partialState.partial_council_round,
  );
  completedAttempts.phase = "COMPLETE";
  completedAttempts.proposal_attempts.claude.push({
    attempt_index: 2,
    prompt_hash: promptHash(completedAttempts.proposal_prompts.claude),
    model_routing_receipt: laneResults.claude.model_routing_receipt,
    status: "SUCCEEDED",
    brief: laneResults.claude.brief,
    council_brief_artifact: laneResults.claude.council_brief_artifact,
  });
  completedAttempts.cross_exam_prompts = {
    codex: "frozen codex cross-examination prompt",
    claude: "frozen claude cross-examination prompt",
  };
  for (const lane of ["codex", "claude"]) {
    completedAttempts.cross_exam_attempts[lane].push({
      attempt_index: 1,
      prompt_hash: promptHash(completedAttempts.cross_exam_prompts[lane]),
      model_routing_receipt:
        laneResults[lane].cross_examination_routing_receipt,
      status: "SUCCEEDED",
      cross_examination: laneResults[lane].cross_examination,
      cross_examination_artifacts:
        laneResults[lane].cross_examination_artifacts,
    });
  }
  completedAttempts.round_hash = hashJson(
    withoutKey(completedAttempts, "round_hash"),
  );
  const codexCandidate = generatedCouncilCandidate("codex", laneResults.codex);
  const claudeCandidate = generatedCouncilCandidate("claude", laneResults.claude);
  const codexChallenge = conceptualChallenge({
    targetCandidate: claudeCandidate,
    crossExamId: laneResults.codex.cross_examination_artifacts[0].cross_exam_id,
    suffix: "CODEX-TO-CLAUDE",
  });
  const claudeChallenge = conceptualChallenge({
    targetCandidate: codexCandidate,
    crossExamId: laneResults.claude.cross_examination_artifacts[0].cross_exam_id,
    suffix: "CLAUDE-TO-CODEX",
  });
  const challenges = [codexChallenge, claudeChallenge];
  const round = selfHashed({
    round_id: "RQR-COUNCIL-1",
    evolution_run_id: "ER-1",
    generation: 0,
    hypothesis_candidate_ids: [
      codexCandidate.candidate_id,
      claudeCandidate.candidate_id,
    ],
    challenge_candidate_ids: challenges.map(
      (challenge) => challenge.genome.challenge_genome_id,
    ),
    match_ids: challenges.map(
      (challenge) => challenge.result.challenge_result_id,
    ),
    survivor_ids: [],
    refuted_ids: [],
    new_boundary_condition_ids: [],
    challenge_overfit_checks: ["No survival credit for NOT_RUN challenges."],
  }, "round_hash");
  const challengeRecord = {
    generation: 0,
    challenge_scope: "CONCEPTUAL_CROSS_EXAMINATION",
    council_attempt_round: completedAttempts,
    council_brief_artifacts: [
      laneResults.codex.council_brief_artifact,
      laneResults.claude.council_brief_artifact,
    ],
    cross_examination_artifacts: [
      ...laneResults.codex.cross_examination_artifacts,
      ...laneResults.claude.cross_examination_artifacts,
    ],
    unresolved_contradictions: ["competing mechanisms remain unresolved"],
    consensus_forced: false,
    challenge_artifact_id: round.round_id,
    candidate_execution_status: "NOT_RUN",
    scientific_survival_claimed: false,
    challenge_status: "UNRESOLVED",
    challenge_genomes: challenges.map((challenge) => challenge.genome),
    stage_evaluation_results: challenges.map((challenge) => challenge.stage),
    challenge_results: challenges.map((challenge) => challenge.result),
    red_queen_round: round,
  };
  state.population.push(codexCandidate, claudeCandidate);
  state.generation_phase = "COMPLETE";
  state.council = laneResults;
  state.aporia = {
    artifact_type: "aporia_contradiction",
    rounds: [{
      generation: 0,
      assertions: {
        codex: "codex mechanism",
        claude: "claude mechanism",
      },
      unresolved_contradictions: ["competing mechanisms remain unresolved"],
    }],
  };
  state.challenge_history = [challengeRecord];
  state.control_state.provider_calls += 3;
  state.budget_state = {
    generation: 0,
    candidate_count: state.population.length,
    ...state.control_state,
  };
  delete state.partial_council_round;
  delete state.retry_council_next_invocation;
  return resealState(state);
};

test("checkpoint artifact survives a crash before D01 and resumes exactly", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const clock = () => "2026-08-25T00:00:00.000Z";
  let failCreate = true;
  const interruptedStore = {
    readRevisionedRecord: stateStore.readRevisionedRecord.bind(stateStore),
    compareAndSwapRevision: stateStore.compareAndSwapRevision.bind(stateStore),
    createRevisionedRecord(input) {
      if (failCreate) {
        failCreate = false;
        throw new Error("injected crash after D03 put");
      }
      return stateStore.createRevisionedRecord(input);
    },
  };
  const interrupted = createEvolutionExecutionCheckpointPort({
    stateStore: interruptedStore,
    artifactStore,
    clock,
  });
  assert.throws(() => interrupted.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: stateValue(),
  }), /injected crash/u);

  const resumed = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock,
  });
  const committed = resumed.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: stateValue(),
  });
  assert.equal(committed.revision, 0);
  assert.deepEqual(committed.state, stateValue());
  assert.deepEqual(
    resumed.inspect({ workspaceId: "WS-1", evolutionRunId: "ER-1" }),
    committed,
  );
  assert.throws(
    () => {
      const next = stateValue();
      next.checkpoint.checkpoint_id = "ECP-2";
      next.checkpoint.checkpoint_hash = hashJson(
        withoutKey(next.checkpoint, "checkpoint_hash"),
      );
      next.state_hash = hashJson(withoutKey(next, "state_hash"));
      resumed.commit({
        workspaceId: "WS-1",
        evolutionRunId: "ER-1",
        expectedRevision: null,
        state: next,
      });
    },
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_STALE",
  );
  artifactStore.close();
  stateStore.close();
});

test("checkpoint inspect uses one state read and one deduplicated component batch", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-batch-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const clock = () => CREATED_AT;
  const writer = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock,
  });
  const committed = writer.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: stateValue(),
  });
  const calls = { batch: 0, single: 0 };
  let requestedIds = null;
  const observedArtifactStore = {
    putArtifact: artifactStore.putArtifact.bind(artifactStore),
    readArtifact(artifactId) {
      calls.single += 1;
      return artifactStore.readArtifact(artifactId);
    },
    readArtifacts(artifactIds) {
      calls.batch += 1;
      requestedIds = [...artifactIds];
      return artifactStore.readArtifacts(artifactIds);
    },
  };
  const reader = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore: observedArtifactStore,
    clock,
  });

  assert.deepEqual(
    reader.inspect({ workspaceId: "WS-1", evolutionRunId: "ER-1" }),
    committed,
  );
  assert.deepEqual(calls, { batch: 1, single: 1 });
  assert.equal(requestedIds.length, new Set(requestedIds).size);

  artifactStore.close();
  stateStore.close();
});

test("checkpoint batch reads a seed artifact shared with its candidate only once", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-seed-batch-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const clock = () => CREATED_AT;
  const writer = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock,
  });
  writer.commit({
    workspaceId: "WS-source",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: stateValue(),
  });
  const seeded = stateValue();
  seeded.population[0].lane = "seed";
  seeded.population[0].source_artifact_id = seeded.population[0].artifact_id;
  seeded.population[0].component_closure.status = "PREEXISTING_REFERENCES";
  resealState(seeded);
  const committed = writer.commit({
    workspaceId: "WS-seeded",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: seeded,
  });
  let requestedIds = null;
  const observedArtifactStore = {
    putArtifact: artifactStore.putArtifact.bind(artifactStore),
    readArtifact: artifactStore.readArtifact.bind(artifactStore),
    readArtifacts(artifactIds) {
      requestedIds = [...artifactIds];
      return artifactStore.readArtifacts(artifactIds);
    },
  };
  const reader = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore: observedArtifactStore,
    clock,
  });

  assert.deepEqual(
    reader.inspect({ workspaceId: "WS-seeded", evolutionRunId: "ER-1" }),
    committed,
  );
  assert.equal(
    requestedIds.filter(
      (artifactId) => artifactId === seeded.population[0].artifact_id,
    ).length,
    1,
  );

  artifactStore.close();
  stateStore.close();
});

test("checkpoint inspect does not read D03 when the D01 binding is absent", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-null-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const calls = { batch: 0, single: 0 };
  const observedArtifactStore = {
    putArtifact: artifactStore.putArtifact.bind(artifactStore),
    readArtifact(artifactId) {
      calls.single += 1;
      return artifactStore.readArtifact(artifactId);
    },
    readArtifacts(artifactIds) {
      calls.batch += 1;
      return artifactStore.readArtifacts(artifactIds);
    },
  };
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore: observedArtifactStore,
    clock: () => CREATED_AT,
  });

  assert.equal(
    port.inspect({ workspaceId: "WS-1", evolutionRunId: "ER-missing" }),
    null,
  );
  assert.deepEqual(calls, { batch: 0, single: 0 });

  artifactStore.close();
  stateStore.close();
});

test("checkpoint component batch corruption keeps the existing typed error", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-batch-corrupt-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const clock = () => CREATED_AT;
  const expectedState = stateValue();
  const writer = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock,
  });
  writer.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: expectedState,
  });
  const corruptingArtifactStore = {
    putArtifact: artifactStore.putArtifact.bind(artifactStore),
    readArtifact: artifactStore.readArtifact.bind(artifactStore),
    readArtifacts(artifactIds) {
      const result = [...artifactStore.readArtifacts(artifactIds)];
      const candidateIndex = artifactIds.indexOf(
        expectedState.population[0].artifact_id,
      );
      assert.notEqual(candidateIndex, -1);
      result[candidateIndex] = Buffer.from("corrupt checkpoint candidate", "utf8");
      return Object.freeze(result);
    },
  };
  const reader = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore: corruptingArtifactStore,
    clock,
  });

  assert.throws(
    () => reader.inspect({ workspaceId: "WS-1", evolutionRunId: "ER-1" }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INVALID" &&
      /checkpoint candidate artifact is unavailable or changed/u.test(error.message),
  );

  artifactStore.close();
  stateStore.close();
});

test("checkpoint batch dependency errors retain descriptor-specific messages", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-batch-error-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const clock = () => CREATED_AT;
  const expectedState = stateValue();
  const writer = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock,
  });
  writer.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: expectedState,
  });
  const failingArtifactStore = {
    putArtifact: artifactStore.putArtifact.bind(artifactStore),
    readArtifact: artifactStore.readArtifact.bind(artifactStore),
    readArtifacts(artifactIds) {
      const requestIndex = artifactIds.indexOf(
        expectedState.checkpoint.budget_state_id,
      );
      assert.notEqual(requestIndex, -1);
      const error = new Error("injected batch read failure");
      error.details = { requestIndex };
      throw error;
    },
  };
  const reader = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore: failingArtifactStore,
    clock,
  });

  assert.throws(
    () => reader.inspect({ workspaceId: "WS-1", evolutionRunId: "ER-1" }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INVALID" &&
      /checkpoint budget artifact is unavailable or changed/u.test(error.message),
  );

  artifactStore.close();
  stateStore.close();
});

test("checkpoint CAS admits only the exact next generation", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-cas-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => "2026-08-25T00:00:00.000Z",
  });
  const first = port.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: stateValue(0),
  });
  const rewritten = stateValue(1);
  rewritten.population[0].brief = { mechanism: "rewritten prior candidate" };
  resealState(rewritten);
  assert.throws(
    () => port.commit({
      workspaceId: "WS-1",
      evolutionRunId: "ER-1",
      expectedRevision: first.revision,
      state: rewritten,
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
      /rewrote the prior population/u.test(error.message),
  );
  const second = port.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: first.revision,
    state: stateValue(1),
  });
  assert.equal(second.revision, 1);
  assert.equal(second.state.generation, 1);
  assert.throws(
    () => port.commit({
      workspaceId: "WS-1",
      evolutionRunId: "ER-1",
      expectedRevision: second.revision,
      state: stateValue(3),
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID",
  );
  artifactStore.close();
  stateStore.close();
});

test("checkpoint refuses a reset of cumulative adaptive-selection history", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-statistics-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => CREATED_AT,
  });
  const prior = stateValue(0);
  const cumulative = adaptiveSelectionState();
  prior.sequential_testing = structuredClone(cumulative);
  prior.adaptive_selection = structuredClone(cumulative);
  resealState(prior);
  const committed = port.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: prior,
  });

  const reset = stateValue(1);
  const empty = adaptiveSelectionState({ empty: true });
  reset.sequential_testing = structuredClone(empty);
  reset.adaptive_selection = structuredClone(empty);
  resealState(reset);
  assert.throws(
    () => port.commit({
      workspaceId: "WS-1",
      evolutionRunId: "ER-1",
      expectedRevision: committed.revision,
      state: reset,
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
      /adaptive-selection evaluation events/u.test(error.message),
  );
  artifactStore.close();
  stateStore.close();
});

test("checkpoint exactly rederives unassessed adaptive-selection state", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-unassessed-derived-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => CREATED_AT,
  });
  const invalidCases = [
    {
      label: "boolean generation",
      mutate(state) {
        state.adaptive_selection.generation = true;
        resealUnassessedCheckpoint(state);
      },
    },
    {
      label: "dropped candidate statistics",
      mutate(state) {
        state.adaptive_selection.candidate_statistics = [];
        resealUnassessedCheckpoint(state);
      },
    },
    {
      label: "detached FitnessVector keys",
      mutate(state) {
        state.fitness_vectors = {};
        resealState(state);
      },
    },
    {
      label: "detached Pareto selection",
      mutate(state) {
        state.adaptive_selection.selected_candidate_ids = ["HG-1"];
        resealUnassessedCheckpoint(state);
      },
    },
  ];
  for (const { label, mutate } of invalidCases) {
    const state = unassessedCheckpointState();
    mutate(state);
    assert.throws(
      () => port.commit({
        workspaceId: "WS-1",
        evolutionRunId: "ER-1",
        expectedRevision: null,
        state,
      }),
      (error) =>
        error instanceof EvolutionExecutionCheckpointError &&
        error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
        /unassessed adaptive-selection/u.test(error.message),
      label,
    );
  }

  const committed = port.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: unassessedCheckpointState(),
  });
  assert.equal(
    committed.state.adaptive_selection.state_version,
    "adaptive-selection-unassessed-v1",
  );
  assert.deepEqual(
    committed.state.adaptive_selection.evaluation_candidate_ids,
    ["HG-1"],
  );
  artifactStore.close();
  stateStore.close();
});

test("checkpoint rederives the complete adaptive-selection state from events", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-statistics-derived-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => CREATED_AT,
  });
  const state = stateValue(0);
  const tampered = adaptiveSelectionState();
  tampered.alpha_spent = 0;
  tampered.remaining_alpha = 0.05;
  resealAdaptiveSelectionState(tampered);
  state.sequential_testing = structuredClone(tampered);
  state.adaptive_selection = structuredClone(tampered);
  resealState(state);
  assert.throws(
    () => port.commit({
      workspaceId: "WS-1",
      evolutionRunId: "ER-1",
      expectedRevision: null,
      state,
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
      /does not rederive exactly from cumulative event history/u.test(error.message),
  );
  artifactStore.close();
  stateStore.close();
});

test("checkpoint uses the cross-runtime compensated alpha accumulator", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-alpha-sum-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => CREATED_AT,
  });
  const state = stateValue(0);
  for (let index = 2; index <= 9; index += 1) {
    const candidate = structuredClone(state.population[0]);
    candidate.candidate_id = `HG-${index}`;
    candidate.genome.genome_id = candidate.candidate_id;
    candidate.artifact_id = componentId("HG", candidate.genome);
    state.population.push(candidate);
  }
  const adaptive = adaptiveSelectionState({
    eventCount: 9,
    initialAlpha: 0.99,
    spendPerTest: 0.1,
    targetErrorRate: 0.99,
  });
  assert.equal(adaptive.alpha_spent, 0.9);
  state.sequential_testing = structuredClone(adaptive);
  state.adaptive_selection = structuredClone(adaptive);
  resealState(state);
  const committed = port.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state,
  });
  assert.equal(committed.state.adaptive_selection.alpha_spent, 0.9);
  assert.equal(
    committed.state.adaptive_selection.sequential_testing.remaining_budget,
    adaptive.remaining_alpha,
  );
  artifactStore.close();
  stateStore.close();
});

test("checkpoint refuses tiny-budget alpha overspend without an absolute tolerance", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-tiny-alpha-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => CREATED_AT,
  });
  const state = stateValue(0);
  const secondCandidate = structuredClone(state.population[0]);
  secondCandidate.candidate_id = "HG-2";
  secondCandidate.genome.genome_id = secondCandidate.candidate_id;
  secondCandidate.artifact_id = componentId("HG", secondCandidate.genome);
  state.population.push(secondCandidate);
  const adaptive = adaptiveSelectionState({
    eventCount: 2,
    initialAlpha: 1e-15,
    spendPerTest: 1e-15,
    targetErrorRate: 1e-15,
  });
  state.sequential_testing = structuredClone(adaptive);
  state.adaptive_selection = structuredClone(adaptive);
  resealState(state);
  assert.throws(
    () => port.commit({
      workspaceId: "WS-1",
      evolutionRunId: "ER-1",
      expectedRevision: null,
      state,
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
      /alpha budget is overspent/u.test(error.message),
  );
  artifactStore.close();
  stateStore.close();
});

test("checkpoint refuses a tiny bias correction that moves away from the null", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-tiny-bias-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => CREATED_AT,
  });
  const state = stateValue(0);
  const adaptive = adaptiveSelectionState();
  const inference = adaptive.evaluation_events[0].inferential_input;
  inference.naive_estimate = 0;
  inference.bias_corrected_estimate = 1e-15;
  inference.uncertainty_interval = [0, 1e-15];
  resealAdaptiveSelectionState(adaptive);
  state.sequential_testing = structuredClone(adaptive);
  state.adaptive_selection = structuredClone(adaptive);
  resealState(state);
  assert.throws(
    () => port.commit({
      workspaceId: "WS-1",
      evolutionRunId: "ER-1",
      expectedRevision: null,
      state,
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
      /inferential input is outside its sealed domain/u.test(error.message),
  );
  artifactStore.close();
  stateStore.close();
});

test("checkpoint refuses an unratified generated hypothesis component closure", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-components-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => "2026-08-25T00:00:00.000Z",
  });
  const state = stateValue();
  state.population[0].component_closure.status = "COMPLETE_GENERATED";
  state.state_hash = hashJson(withoutKey(state, "state_hash"));
  assert.throws(
    () => port.commit({
      workspaceId: "WS-1",
      evolutionRunId: "ER-1",
      expectedRevision: null,
      state,
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
      /canonical component schema is ratified/u.test(error.message),
  );
  artifactStore.close();
  stateStore.close();
});

test("partial council checkpoint appends failed-lane attempts without rewriting success", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-council-partial-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => CREATED_AT,
  });
  const inconsistentBudget = partialCouncilState();
  inconsistentBudget.budget_state.generation_external_provider_calls = 1;
  resealState(inconsistentBudget);
  assert.throws(
    () => port.commit({
      workspaceId: "WS-1",
      evolutionRunId: "ER-1",
      expectedRevision: null,
      state: inconsistentBudget,
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
      /budget state differs/u.test(error.message),
  );
  const prematurePareto = partialCouncilState();
  prematurePareto.pareto_front_snapshot = { generation: 0 };
  resealState(prematurePareto);
  assert.throws(
    () => port.commit({
      workspaceId: "WS-1",
      evolutionRunId: "ER-1",
      expectedRevision: null,
      state: prematurePareto,
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
      /created scientific selection authority/u.test(error.message),
  );
  const first = port.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: partialCouncilState(),
  });
  const retried = port.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: first.revision,
    state: partialCouncilState({ claudeFailures: 2 }),
  });
  assert.equal(retried.revision, 1);
  assert.equal(retried.state.generation, 0);
  assert.equal(retried.state.generation_phase, "PARTIAL_COUNCIL");
  assert.equal(
    retried.state.partial_council_round.proposal_attempts.codex.length,
    1,
  );
  assert.equal(
    retried.state.partial_council_round.proposal_attempts.claude.length,
    2,
  );

  const tampered = partialCouncilState({ claudeFailures: 3 });
  tampered.partial_council_round.proposal_attempts.codex[0].brief.mechanism =
    "rewritten successful lane";
  tampered.partial_council_round.round_hash = hashJson(
    withoutKey(tampered.partial_council_round, "round_hash"),
  );
  resealState(tampered);
  assert.throws(
    () => port.commit({
      workspaceId: "WS-1",
      evolutionRunId: "ER-1",
      expectedRevision: retried.revision,
      state: tampered,
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
      /rewrote a sealed provider attempt/u.test(error.message),
  );
  artifactStore.close();
  stateStore.close();
});

test("partial council checkpoint closes the same generation with canonical challenges", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-council-complete-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => CREATED_AT,
  });
  const partialState = partialCouncilState();
  const first = port.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: partialState,
  });
  const completedState = completedCouncilState(partialState);
  const tampered = structuredClone(completedState);
  tampered.council.codex.brief.mechanism = "substituted mechanism";
  tampered.population[1].brief = tampered.council.codex.brief;
  resealState(tampered);
  assert.throws(
    () => port.commit({
      workspaceId: "WS-1",
      evolutionRunId: "ER-1",
      expectedRevision: first.revision,
      state: tampered,
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
      /rewrote the successful codex proposal/u.test(error.message),
  );

  const completed = port.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: first.revision,
    state: completedState,
  });
  assert.equal(completed.revision, 1);
  assert.equal(completed.state.generation, 0);
  assert.equal(completed.state.generation_phase, "COMPLETE");
  assert.equal(completed.state.challenge_history.length, 1);
  assert.deepEqual(
    completed.state.challenge_history[0].red_queen_round.survivor_ids,
    [],
  );
  artifactStore.close();
  stateStore.close();
});

// One inspection is one logical read: it resolves the state artifact and then
// the component batch that state names. D03 revalidates its whole tree per
// read API, so the inspection groups those artifact reads into a single
// snapshot scope. Two properties must hold together, and the second is the
// dangerous one, because the store refuses nested snapshots fail-closed and
// the replay path inspects while already holding a scope of its own.
test("a committed inspection validates the store tree once", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-inspect-scope-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const clock = () => CREATED_AT;
  const writer = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock,
  });
  const committed = writer.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: stateValue(),
  });

  let snapshotScopes = 0;
  const observed = {
    putArtifact: artifactStore.putArtifact.bind(artifactStore),
    readArtifact: artifactStore.readArtifact.bind(artifactStore),
    readArtifacts: artifactStore.readArtifacts.bind(artifactStore),
    readSnapshot(callback) {
      snapshotScopes += 1;
      return artifactStore.readSnapshot(callback);
    },
  };
  const reader = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore: observed,
    clock,
  });

  assert.deepEqual(
    reader.inspect({ workspaceId: "WS-1", evolutionRunId: "ER-1" }),
    committed,
  );
  assert.equal(snapshotScopes, 1, "the artifact reads share one scope");

  artifactStore.close();
  stateStore.close();
});

test("a committed inspection nested in a caller scope is refused, not silently stale", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-inspect-nested-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const clock = () => CREATED_AT;
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock,
  });
  port.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: stateValue(),
  });

  // A caller that already holds a scope must not get a stale answer. The
  // store's nesting guard is what makes that observable rather than silent.
  assert.throws(
    () =>
      artifactStore.readSnapshot(() =>
        port.inspect({ workspaceId: "WS-1", evolutionRunId: "ER-1" }),
      ),
    (error) => error?.code === "ARTIFACT_READ_SNAPSHOT_NESTED",
  );

  artifactStore.close();
  stateStore.close();
});

test("inspection keeps working against a store port without the snapshot capability", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-inspect-fallback-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const clock = () => CREATED_AT;
  const writer = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock,
  });
  const committed = writer.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: stateValue(),
  });
  const withoutSnapshot = {
    putArtifact: artifactStore.putArtifact.bind(artifactStore),
    readArtifact: artifactStore.readArtifact.bind(artifactStore),
    readArtifacts: artifactStore.readArtifacts.bind(artifactStore),
  };
  const reader = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore: withoutSnapshot,
    clock,
  });
  assert.deepEqual(
    reader.inspect({ workspaceId: "WS-1", evolutionRunId: "ER-1" }),
    committed,
  );

  artifactStore.close();
  stateStore.close();
});

// Two membership checks in this port were never reached by any fixture above:
// every checkpoint state here carried an empty `archive`, an empty
// `negative_knowledge`, and an empty `selection_events` list, so the loops that
// read them ran zero times. Deliberately breaking those checks left the whole
// file green, which means the suite was asserting nothing about them. The
// fixtures below populate the three lists so the checks actually execute.

const populatedArchiveState = () => {
  const state = stateValue(0);
  const known = state.population[0].candidate_id;
  state.archive = [known];
  state.negative_knowledge = [
    {
      candidate_id: known,
      generation: 0,
      reason: "fixture negative knowledge",
    },
  ];
  return resealState(state);
};

// An adaptive-selection state that actually contains selection events, across
// two generations, so the eligible-pool walk runs more than once. Every fixture
// before this one left `selection_events` empty, which is why breaking that walk
// changed nothing anywhere in the suite.
//
// The port rederives this whole structure and demands an exact match, so the
// fixture is built the way the port builds it rather than by hand.
const selectionBearingAdaptiveState = ({ consideredOverride = null } = {}) => {
  const initialAlpha = 0.05;
  const spendPerTest = 0.01;
  const targetErrorRate = 0.05;
  const selectionMechanism = "uncertainty_aware_pareto";
  const policy = {
    testing_policy: "alpha_spending",
    initial_alpha_budget: initialAlpha,
    alpha_spend_per_test: spendPerTest,
    multiplicity_method: "Bonferroni",
    target_error_rate: targetErrorRate,
    selection_mechanism: selectionMechanism,
  };
  const familyId = componentId("FAM", { evolution_run_id: "ER-1" });

  // Two evaluations in generation 0 and one in generation 1. A selection at
  // generation 0 may therefore only consider the first two, and a selection at
  // generation 1 may consider all three. A cursor that never advances reports 0
  // for both; a cursor that ignores the bound reports 3 for both. Neither
  // matches, so both are caught.
  const generations = [0, 0, 1];
  const evaluationEvents = generations.map((generation, index) => {
    const eventBody = {
      candidate_id: `HG-${index + 1}`,
      family_id: familyId,
      generation,
      evaluation_status: "PASS",
      evaluation_hash: HASH,
      fitness_vector_id: `FV-${index + 1}`,
      fitness_vector_hash: HASH,
      hard_gate_status: "PASS",
      inferential_input: {
        raw_p_value: 0.001,
        naive_estimate: 0.5,
        bias_corrected_estimate: 0.4,
        uncertainty_interval: [0.2, 0.6],
        correction_method: "fixture_bias_correction",
      },
      statistical_status: "ASSESSED",
      unassessed_reason: null,
    };
    const event = {
      evaluation_event_id: componentId("ASE", eventBody),
      ...eventBody,
      event_hash: "",
    };
    event.event_hash = evolutionHash(withoutKey(event, "event_hash"));
    return event;
  });

  const byCandidate = new Map(
    evaluationEvents.map((event) => [event.candidate_id, event]),
  );
  const selectionAt = (generation, candidateIds, considered) => {
    const selected = [...candidateIds].sort();
    const body = {
      generation,
      selection_mechanism: selectionMechanism,
      candidate_ids: selected,
      evaluation_event_ids: selected.map(
        (candidateId) => byCandidate.get(candidateId).evaluation_event_id,
      ),
      fitness_vector_ids: selected.map(
        (candidateId) => byCandidate.get(candidateId).fitness_vector_id,
      ),
      candidates_considered: considered,
    };
    const selection = {
      selection_event_id: componentId("SEL", body),
      ...body,
      event_hash: "",
    };
    selection.event_hash = evolutionHash(withoutKey(selection, "event_hash"));
    return selection;
  };

  const selections = [
    selectionAt(0, ["HG-1"], consideredOverride ?? 2),
    selectionAt(1, ["HG-3"], 3),
  ];

  const entries = evaluationEvents.map((event) => ({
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
    family_id: familyId,
    testing_policy: "alpha_spending",
    initial_budget: initialAlpha,
    entries,
    selection_events: selections.map((selection) => selection.selection_event_id),
  };
  const alphaSpent = stableFixtureSum(entries.map((entry) => entry.spent));
  const sequential = {
    ledger_id: componentId("STL", ledgerIdentity),
    ...ledgerIdentity,
    remaining_budget: Math.max(initialAlpha - alphaSpent, 0),
    ledger_hash: "",
  };
  sequential.ledger_hash = evolutionHash(withoutKey(sequential, "ledger_hash"));

  const familyAlpha = Math.min(
    targetErrorRate,
    evaluationEvents.length * spendPerTest,
  );
  const adjustedResults = evaluationEvents.map((event) => {
    const raw = event.inferential_input.raw_p_value;
    const adjusted = Math.min(1, raw * evaluationEvents.length);
    return {
      test_id: event.evaluation_event_id,
      raw_value: raw,
      adjusted_value: adjusted,
      decision: adjusted <= familyAlpha ? "REJECT_NULL" : "RETAIN_NULL",
    };
  });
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
  const adjustment = {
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
  adjustment.adjustment_hash = evolutionHash(
    withoutKey(adjustment, "adjustment_hash"),
  );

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
  for (const event of evaluationEvents) {
    const candidateSelections = selectionsByCandidate.get(event.candidate_id) ?? [];
    const inference = event.inferential_input;
    const adjusted = Math.min(1, inference.raw_p_value * evaluationEvents.length);
    const multiplicityAdmissible = adjusted <= familyAlpha;
    let report = null;
    if (candidateSelections.length > 0) {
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
      const winnerCurseRisk =
        candidatesConsidered <= 0
          ? "unknown"
          : candidatesConsidered > 50 || candidateSelections.length > 3
            ? "high"
            : "medium";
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
        promotion_recommendation:
          winnerCurseRisk === "high" ? "BLOCK" : "REPLICATE_FIRST",
        report_hash: "",
      };
      report.report_hash = evolutionHash(withoutKey(report, "report_hash"));
      reports.push(report);
    }
    const resultBody = {
      candidate_id: event.candidate_id,
      family_id: event.family_id,
      evaluation_event_id: event.evaluation_event_id,
      fitness_vector_id: event.fitness_vector_id,
      sequential_testing_ledger_id: sequential.ledger_id,
      multiplicity_adjustment_id: adjustment.adjustment_id,
      statistical_status: event.statistical_status,
      unassessed_reason: event.unassessed_reason,
      raw_p_value: inference.raw_p_value,
      adjusted_p_value: adjusted,
      multiplicity_admissible: multiplicityAdmissible,
      selected: candidateSelections.length > 0,
      selective_inference_report_id: report?.report_id ?? null,
      selective_inference_report_hash: report?.report_hash ?? null,
      promotion_admissible: false,
    };
    const result = {
      candidate_statistical_result_id: componentId("ASR", resultBody),
      ...resultBody,
      result_hash: "",
    };
    result.result_hash = evolutionHash(withoutKey(result, "result_hash"));
    candidateStatistics.push(result);
  }

  return resealAdaptiveSelectionState({
    adaptive_selection_state_id: "",
    state_version: "adaptive-selection-v1",
    evolution_run_id: "ER-1",
    policy,
    evaluation_events: evaluationEvents,
    selection_events: selections,
    families: [{
      family_id: familyId,
      candidate_ids: evaluationEvents
        .map((event) => event.candidate_id)
        .sort(),
      evaluation_event_ids: evaluationEvents.map(
        (event) => event.evaluation_event_id,
      ),
      statistical_status: "ASSESSED",
      multiplicity_adjustment_id: adjustment.adjustment_id,
    }],
    sequential_testing: sequential,
    multiplicity_adjustments: [adjustment],
    selective_inference_reports: reports,
    candidate_statistics: candidateStatistics,
    alpha_spent: alphaSpent,
    remaining_alpha: Math.max(initialAlpha - alphaSpent, 0),
    state_hash: "",
  });
};

const withSelectionHistory = (adaptive) => {
  const state = stateValue(0);
  state.sequential_testing = structuredClone(adaptive);
  state.adaptive_selection = structuredClone(adaptive);
  return resealState(state);
};

test("checkpoint binds each selection to the pool its generation admits", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-selection-pool-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => CREATED_AT,
  });

  // The honest pool sizes are accepted. Without this the test could pass by
  // rejecting everything.
  port.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: withSelectionHistory(selectionBearingAdaptiveState()),
  });

  // Every other declared pool size for the generation-0 selection is refused.
  // 0 is what a frozen cursor produces and 3 is what an unbounded one produces.
  for (const considered of [0, 1, 3]) {
    assert.throws(
      () => port.commit({
        workspaceId: `WS-considered-${considered}`,
        evolutionRunId: "ER-1",
        expectedRevision: null,
        state: withSelectionHistory(
          selectionBearingAdaptiveState({ consideredOverride: considered }),
        ),
      }),
      (error) =>
        error instanceof EvolutionExecutionCheckpointError &&
        error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID",
      `a selection declaring ${considered} considered candidates was accepted`,
    );
  }

  artifactStore.close();
  stateStore.close();
});

test("checkpoint refuses an archive entry naming an absent candidate", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-archive-member-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => CREATED_AT,
  });

  // The populated fixture must itself be acceptable, otherwise the rejection
  // below could come from any unrelated defect in the fixture.
  const accepted = populatedArchiveState();
  port.commit({
    workspaceId: "WS-1",
    evolutionRunId: "ER-1",
    expectedRevision: null,
    state: accepted,
  });

  const stray = populatedArchiveState();
  stray.archive = ["HG-absent"];
  resealState(stray);
  assert.throws(
    () => port.commit({
      workspaceId: "WS-2",
      evolutionRunId: "ER-1",
      expectedRevision: null,
      state: stray,
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
      /archive or negative knowledge contains an unknown candidate/u.test(
        error.message,
      ),
  );

  artifactStore.close();
  stateStore.close();
});

test("checkpoint refuses negative knowledge naming an absent candidate", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-t05-checkpoint-negative-member-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => CREATED_AT,
  });

  const stray = populatedArchiveState();
  stray.negative_knowledge = [
    {
      candidate_id: "HG-absent",
      generation: 0,
      reason: "fixture negative knowledge",
    },
  ];
  resealState(stray);
  assert.throws(
    () => port.commit({
      workspaceId: "WS-1",
      evolutionRunId: "ER-1",
      expectedRevision: null,
      state: stray,
    }),
    (error) =>
      error instanceof EvolutionExecutionCheckpointError &&
      error.code === "EVOLUTION_CHECKPOINT_INPUT_INVALID" &&
      /archive or negative knowledge contains an unknown candidate/u.test(
        error.message,
      ),
  );

  artifactStore.close();
  stateStore.close();
});
