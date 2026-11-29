"""Permanent ordering tests for the fully closed G09 Red Queen gate."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

import pytest

from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.domain.hashing import canonical_json, hash_excluding, sha256_hex
from epistemic_foundry.evolution_chamber.genome import build_hypothesis_genome
from epistemic_foundry.governance.evolution_authority import EvolutionAuthorityError
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.promotion import CANONICAL_GATE_IDS
from epistemic_foundry.red_queen_lab.challenges import (
    build_challenge_genome,
    build_challenge_result,
    build_red_queen_round,
)


G09 = CANONICAL_GATE_IDS[9]
RUN_ID = "RUN-G09-1"
TARGET = "CANDIDATE-G09-1"
TARGET_GENOME = "GENOME-G09-1"
LINEAGE = "LINEAGE-G09-CANDIDATE"
CHALLENGE_ID = "CG-G09-1"
RESULT_ID = "CR-G09-1"
ROUND_ID = "RQR-G09-1"


def _candidate_genome() -> dict[str, Any]:
    return build_hypothesis_genome(
        canonical_claim="The target makes a falsifiable claim under its stated scope",
        scope_vector_id="SCOPE-G09-1",
        mechanism_graph_id="MECHANISM-G09-1",
        prediction_gene_ids=["PREDICTION-G09-1"],
        falsifier_gene_ids=["FALSIFIER-G09-1"],
        alternative_hypothesis_ids=["ALTERNATIVE-G09-1"],
        measurement_contract_ids=["MEASUREMENT-G09-1"],
        evidence_pack_id="EVIDENCE-G09-1",
        validation_plan_id="VALIDATION-G09-1",
        lineage_id=LINEAGE,
        complexity_budget=8,
        uncertainty_notes=["effect magnitude remains uncertain"],
        provenance_hash="sha256:" + "a" * 64,
        genome_id=TARGET_GENOME,
        created_at="2026-08-31T00:00:00Z",
    )


def _candidate_lineage() -> dict[str, Any]:
    lineage = {
        "lineage_id": LINEAGE,
        "candidate_id": TARGET,
        "parent_ids": [],
        "inspiration_ids": [],
        "mutation_operator_ids": [],
        "crossover_parent_ids": [],
        "generation": 3,
        "island_id": "ISLAND-G09-1",
        "ancestor_hashes": [],
        "created_at": "2026-08-31T00:00:00Z",
    }
    validate_artifact("candidate-lineage", lineage)
    return lineage


def _challenge_genome() -> dict[str, Any]:
    return build_challenge_genome(
        target_genome_id=TARGET_GENOME,
        challenge_class="counterexample",
        construction="Hold the measurement contract fixed and probe a counterexample",
        success_criterion="The prespecified counterexample does not overturn the claim",
        required_capabilities=[],
        lineage_id="LINEAGE-G09-CHALLENGE",
        safety_class="safe",
        challenge_genome_id=CHALLENGE_ID,
    )


def _challenge_result() -> dict[str, Any]:
    return build_challenge_result(
        challenge_genome_id=CHALLENGE_ID,
        target_candidate_id=TARGET,
        stage_result_id="SER-G09-1",
        outcome="SURVIVED",
        severity="major",
        observed_effect="The target survived the prespecified counterexample",
        reproduction_artifact_ids=["REPRO-G09-1"],
        challenge_result_id=RESULT_ID,
    )


def _artifact_receipt(genome: dict[str, Any]) -> dict[str, Any]:
    body = canonical_json(genome)
    receipt: dict[str, Any] = {
        "receipt_id": "AR-G09-CHALLENGE-1",
        "artifact_id": CHALLENGE_ID,
        "action_intent_id": None,
        "media_type": "application/json",
        "content_hash": sha256_hex(body),
        "byte_size": len(body),
        "created_by": {"actor_id": "SVC-G09-TEST", "actor_type": "service"},
        "created_at": "2026-08-31T00:00:00Z",
        "locator": "cas://g09/CG-G09-1",
        "schema_ref": "schemas/challenge-genome.schema.json",
        "validation_results": [
            {
                "check": "canonical-validation",
                "status": "PASS",
                "details": "valid challenge genome",
            }
        ],
    }
    receipt["receipt_hash"] = hash_excluding(receipt, "receipt_hash")
    validate_artifact("artifact-receipt", receipt)
    return receipt


def _phase_artifact_set(
    receipts: list[dict[str, Any]],
    candidate_genome: dict[str, Any],
    candidate_lineage: dict[str, Any],
) -> dict[str, Any]:
    core_kinds, _conditional, phase, status = nodes._phase_e_promotion_pack_contract()
    bodies = {
        "ArtifactReceipts": receipts,
        "CandidateGenome": candidate_genome,
        "CandidateLineage": candidate_lineage,
    }
    artifacts = []
    for position, kind in enumerate(core_kinds):
        body = bodies.get(kind, {"kind": kind})
        artifacts.append(
            {
                "artifact_id": f"ART-G09-PACK-{position:02d}",
                "kind": kind,
                "schema_ref": f"schemas/g09-{position:02d}.schema.json",
                "content_hash": sha256_hex(canonical_json(body)),
                "receipt_id": f"AR-G09-PACK-{position:02d}",
                "status": status,
            }
        )
    phase_set: dict[str, Any] = {
        "set_id": "PAS-G09-1",
        "session_id": "SESSION-G09-1",
        "phase": phase,
        "required_artifacts": artifacts,
        "optional_artifacts": [],
        "complete": True,
        "missing_kinds": [],
        "validated_at": "2026-08-31T00:00:00Z",
    }
    phase_set["set_hash"] = hash_excluding(phase_set, "set_hash")
    validate_artifact("phase-artifact-set", phase_set)
    return phase_set


def _gate_decision() -> dict[str, Any]:
    evidence_ids = [RESULT_ID, CHALLENGE_ID, ROUND_ID]
    gate: dict[str, Any] = {
        "gate_id": "GD-G09-1",
        "gate_version": "4.0.0",
        "run_id": RUN_ID,
        "name": G09,
        "status": "PASS",
        "reasons": ["caller claims the target survived Red Queen review"],
        "evidence_ids": list(evidence_ids),
        "input_artifact_ids": list(evidence_ids),
        "policy_bundle_hash": "sha256:" + "3" * 64,
        "decision": "PASS",
        "blocker_ids": [],
        "waiver_authority": None,
        "waiver_reason": None,
        "evaluated_at": "2026-08-31T00:01:00Z",
        "created_at": "2026-08-31T00:01:00Z",
        "policy_version": "4.0.0",
        "non_waivable": True,
        "evaluator_type": "deterministic",
        "input_hash": "sha256:" + "4" * 64,
    }
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")
    validate_artifact("gate-decision", gate)
    return gate


def _valid_payload() -> dict[str, Any]:
    """Return fresh, mutually consistent Red Queen evidence and phase-E bindings."""
    candidate_genome = _candidate_genome()
    candidate_lineage = _candidate_lineage()
    challenge_genome = _challenge_genome()
    challenge_result = _challenge_result()
    receipt = _artifact_receipt(challenge_genome)
    red_queen_round = build_red_queen_round(
        evolution_run_id=RUN_ID,
        generation=3,
        hypothesis_candidate_ids=[TARGET],
        challenge_candidate_ids=[CHALLENGE_ID],
        results=[challenge_result],
        challenge_overfit_checks=["held-out challenge family"],
        new_boundary_condition_ids=[],
        match_ids=[RESULT_ID],
        round_id=ROUND_ID,
    )
    payload = {
        "gate_decision": _gate_decision(),
        "target_candidate_id": TARGET,
        "challenge_results": [challenge_result],
        "challenge_genomes": [challenge_genome],
        "artifact_receipts": [receipt],
        "red_queen_round": red_queen_round,
        "phase_artifact_set": _phase_artifact_set(
            [receipt], candidate_genome, candidate_lineage
        ),
        "candidate_genome": candidate_genome,
        "candidate_lineage": candidate_lineage,
    }
    return deepcopy(payload)


def _reseal_gate(payload: dict[str, Any]) -> None:
    gate = payload["gate_decision"]
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")


def _reseal_result(result: dict[str, Any]) -> None:
    result["result_hash"] = hash_excluding(result, "result_hash")


def _rebuild_round(
    payload: dict[str, Any], *, hypothesis_candidate_ids: list[str] | None = None
) -> None:
    current = payload["red_queen_round"]
    results = payload["challenge_results"]
    payload["red_queen_round"] = build_red_queen_round(
        evolution_run_id=str(current["evolution_run_id"]),
        generation=int(current["generation"]),
        hypothesis_candidate_ids=(
            hypothesis_candidate_ids
            if hypothesis_candidate_ids is not None
            else list(current["hypothesis_candidate_ids"])
        ),
        challenge_candidate_ids=list(current["challenge_candidate_ids"]),
        results=results,
        challenge_overfit_checks=list(current["challenge_overfit_checks"]),
        new_boundary_condition_ids=list(current["new_boundary_condition_ids"]),
        match_ids=[str(result["challenge_result_id"]) for result in results],
        round_id=str(current["round_id"]),
    )


def _reseal_round(payload: dict[str, Any]) -> None:
    red_queen_round = payload["red_queen_round"]
    red_queen_round["round_hash"] = hash_excluding(
        red_queen_round, "round_hash"
    )


def _reseal_phase_bindings(payload: dict[str, Any]) -> None:
    payload["phase_artifact_set"] = _phase_artifact_set(
        payload["artifact_receipts"],
        payload["candidate_genome"],
        payload["candidate_lineage"],
    )


def _reseal_challenge_genome(payload: dict[str, Any]) -> None:
    payload["artifact_receipts"] = [
        _artifact_receipt(payload["challenge_genomes"][0])
    ]
    _reseal_phase_bindings(payload)


def _assert_refused(payload: dict[str, Any], code: str) -> EvolutionAuthorityError:
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g09_red_queen(payload)
    assert caught.value.code == code
    return caught.value


def test_g09_accepts_mutually_consistent_red_queen_evidence() -> None:
    decision = nodes.gate_g09_red_queen(deepcopy(_valid_payload()))

    assert decision["name"] == G09
    assert decision["decision"] == "PASS"


def test_g09_must_be_non_waivable() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["non_waivable"] = False
    _reseal_gate(payload)

    _assert_refused(payload, "GATE_DECISION_INVALID")


@pytest.mark.parametrize("target", [None, "   "], ids=["missing", "blank"])
def test_g09_requires_a_named_target_candidate(target: str | None) -> None:
    payload = deepcopy(_valid_payload())
    if target is None:
        del payload["target_candidate_id"]
    else:
        payload["target_candidate_id"] = target

    _assert_refused(payload, "RED_QUEEN_INCOMPLETE")


def test_g09_refuses_result_whose_self_hash_no_longer_derives() -> None:
    payload = deepcopy(_valid_payload())
    payload["challenge_results"][0]["observed_effect"] = "altered result bytes"

    _assert_refused(payload, "CHALLENGE_RESULT_INVALID")


def test_g09_refuses_irreproducible_adverse_result() -> None:
    payload = deepcopy(_valid_payload())
    result = payload["challenge_results"][0]
    result["outcome"] = "REFUTED"
    result["observed_effect"] = "The counterexample appeared to refute the target"
    result["reproduction_artifact_ids"] = []
    _reseal_result(result)
    validate_artifact("challenge-result", result)

    _assert_refused(payload, "RED_QUEEN_REPRODUCTION_MISSING")


def test_g09_refuses_inconclusive_challenge_as_unresolved() -> None:
    payload = deepcopy(_valid_payload())
    result = payload["challenge_results"][0]
    result["outcome"] = "INCONCLUSIVE"
    _reseal_result(result)
    _rebuild_round(payload)

    _assert_refused(payload, "RED_QUEEN_CHALLENGE_UNRESOLVED")


def test_g09_refuses_replicated_refutation_that_stands() -> None:
    payload = deepcopy(_valid_payload())
    first = build_challenge_result(
        challenge_genome_id=CHALLENGE_ID,
        target_candidate_id=TARGET,
        stage_result_id="SER-G09-REFUTED-1",
        outcome="REFUTED",
        severity="major",
        observed_effect="First independent run refuted the target",
        reproduction_artifact_ids=["REPRO-G09-REFUTED-1"],
        challenge_result_id="CR-G09-REFUTED-1",
    )
    second = build_challenge_result(
        challenge_genome_id=CHALLENGE_ID,
        target_candidate_id=TARGET,
        stage_result_id="SER-G09-REFUTED-2",
        outcome="REFUTED",
        severity="major",
        observed_effect="Second independent run refuted the target",
        reproduction_artifact_ids=["REPRO-G09-REFUTED-2"],
        challenge_result_id="CR-G09-REFUTED-2",
    )
    payload["challenge_results"] = [first, second]
    _rebuild_round(payload)
    payload["gate_decision"]["evidence_ids"] = [
        "CR-G09-REFUTED-1",
        "CR-G09-REFUTED-2",
        CHALLENGE_ID,
        ROUND_ID,
    ]
    _reseal_gate(payload)

    _assert_refused(payload, "RED_QUEEN_REFUTATION_STANDS")


def test_g09_refuses_a_single_scope_restriction_as_owing_a_rerun() -> None:
    payload = deepcopy(_valid_payload())
    payload["challenge_results"] = [
        build_challenge_result(
            challenge_genome_id=CHALLENGE_ID,
            target_candidate_id=TARGET,
            stage_result_id="SER-G09-SCOPE-1",
            outcome="SCOPE_RESTRICTED",
            severity="major",
            observed_effect="The stated scope failed at the measured boundary",
            reproduction_artifact_ids=["REPRO-G09-SCOPE-1"],
            challenge_result_id=RESULT_ID,
        )
    ]
    _rebuild_round(payload)

    _assert_refused(payload, "RED_QUEEN_REFUTATION_UNREPLICATED")


def test_g09_separates_a_replicated_refutation_from_an_unreplicated_one() -> None:
    """An unreplicated adverse result is neither survival nor a refutation."""
    single = deepcopy(_valid_payload())
    single["challenge_results"] = [
        build_challenge_result(
            challenge_genome_id=CHALLENGE_ID,
            target_candidate_id=TARGET,
            stage_result_id="SER-G09-ONE-1",
            outcome="REFUTED",
            severity="major",
            observed_effect="One run refuted the target and has not repeated",
            reproduction_artifact_ids=["REPRO-G09-ONE-1"],
            challenge_result_id=RESULT_ID,
        )
    ]
    _rebuild_round(single)

    unreplicated = _assert_refused(single, "RED_QUEEN_REFUTATION_UNREPLICATED")

    assert "owes a rerun" in str(unreplicated)


def test_g09_refuses_unchallenged_target_as_survival_unproven() -> None:
    payload = deepcopy(_valid_payload())
    other = "CANDIDATE-G09-OTHER"
    payload["challenge_results"][0]["target_candidate_id"] = other
    _reseal_result(payload["challenge_results"][0])
    _rebuild_round(payload, hypothesis_candidate_ids=[TARGET, other])

    _assert_refused(payload, "RED_QUEEN_SURVIVAL_UNPROVEN")


def test_g09_refuses_hand_edited_round_survivor_membership() -> None:
    payload = deepcopy(_valid_payload())
    payload["red_queen_round"]["survivor_ids"] = []
    _reseal_round(payload)

    _assert_refused(payload, "RED_QUEEN_ROUND_MISMATCH")


def test_g09_refuses_round_whose_self_hash_no_longer_derives() -> None:
    payload = deepcopy(_valid_payload())
    payload["red_queen_round"]["round_hash"] = "sha256:" + "f" * 64

    _assert_refused(payload, "RED_QUEEN_ROUND_INVALID")


def test_g09_refuses_round_from_a_different_evolution_run() -> None:
    payload = deepcopy(_valid_payload())
    payload["red_queen_round"]["evolution_run_id"] = "RUN-G09-OTHER"
    _reseal_round(payload)

    _assert_refused(payload, "RED_QUEEN_ROUND_MISMATCH")


def test_g09_refuses_challenge_genome_not_bound_to_exact_receipt_bytes() -> None:
    payload = deepcopy(_valid_payload())
    payload["challenge_genomes"][0]["construction"] = "altered challenge bytes"

    _assert_refused(payload, "CHALLENGE_GENOME_RECEIPT_BINDING_INVALID")


def test_g09_refuses_result_with_no_sealed_challenge_genome() -> None:
    payload = deepcopy(_valid_payload())
    payload["challenge_results"][0]["challenge_genome_id"] = "CG-G09-MISSING"
    _reseal_result(payload["challenge_results"][0])

    _assert_refused(payload, "CHALLENGE_GENOME_UNRESOLVED")


def test_g09_refuses_lineage_that_does_not_resolve_target_candidate() -> None:
    payload = deepcopy(_valid_payload())
    payload["candidate_lineage"]["candidate_id"] = "CANDIDATE-G09-OTHER"
    _reseal_phase_bindings(payload)

    _assert_refused(payload, "CHALLENGE_TARGET_UNRESOLVED")


def test_g09_refuses_challenge_aimed_at_a_different_genome() -> None:
    payload = deepcopy(_valid_payload())
    payload["challenge_genomes"][0]["target_genome_id"] = "GENOME-G09-OTHER"
    _reseal_challenge_genome(payload)

    _assert_refused(payload, "RED_QUEEN_CHALLENGE_IRRELEVANT")


def test_g09_refuses_unsupported_pass_decision() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "RED_QUEEN_PASS_UNSUPPORTED")


def test_g09_unresolved_match_precedes_unsupported_pass_refusal() -> None:
    payload = deepcopy(_valid_payload())
    payload["challenge_results"][0]["outcome"] = "INCONCLUSIVE"
    _reseal_result(payload["challenge_results"][0])
    _rebuild_round(payload)
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "RED_QUEEN_CHALLENGE_UNRESOLVED")


def test_g09_uncited_body_precedes_survival_refusal() -> None:
    payload = deepcopy(_valid_payload())
    other = "CANDIDATE-G09-OTHER"
    payload["challenge_results"][0]["target_candidate_id"] = other
    _reseal_result(payload["challenge_results"][0])
    _rebuild_round(payload, hypothesis_candidate_ids=[TARGET, other])
    payload["gate_decision"]["evidence_ids"].remove(CHALLENGE_ID)
    _reseal_gate(payload)

    _assert_refused(payload, "RED_QUEEN_EVIDENCE_UNCITED")


@pytest.mark.parametrize(
    "missing_key", ["candidate_genome", "candidate_lineage"]
)
def test_g09_absent_target_evidence_is_incomplete_not_spec_gap(
    missing_key: str,
) -> None:
    payload = deepcopy(_valid_payload())
    del payload[missing_key]

    _assert_refused(payload, "RED_QUEEN_INCOMPLETE")


def test_g09_absent_phase_contract_is_spec_gap_not_incomplete() -> None:
    payload = deepcopy(_valid_payload())
    del payload["phase_artifact_set"]

    _assert_refused(payload, "SPEC_GAP")
