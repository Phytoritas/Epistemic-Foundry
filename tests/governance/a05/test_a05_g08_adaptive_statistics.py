"""Permanent tests for the fail-closed G08 adaptive-statistics gate."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

import pytest

from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.domain.hashing import hash_excluding
from epistemic_foundry.governance.evolution_authority import EvolutionAuthorityError
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.promotion import CANONICAL_GATE_IDS
from epistemic_foundry.statistics import (
    build_multiplicity_adjustment,
    build_selective_inference_report,
    build_sequential_ledger,
)


G08 = CANONICAL_GATE_IDS[8]
LEDGER_ID = "STL-G08-1"
ADJUSTMENT_ID = "MTA-G08-1"
REPORT_ID = "SIR-G08-1"
CANDIDATE_ID = "CANDIDATE-G08-1"
HIDDEN_STAGE_RESULT_ID = "SER-G08-HIDDEN-1"
REPLICATION_STAGE_RESULT_ID = "SER-G08-REPLICATION-1"
HIDDEN_EXPOSURE_LOG_ID = "sha256:" + "8" * 64
HIDDEN_HOLDOUT_CANARY = "HIDDEN-HOLDOUT-CONTENT-MUST-NEVER-LEAK"
HIDDEN_TEST_CANARY = "HIDDEN-TEST-MATERIAL-MUST-NEVER-LEAK"


def _stage_result(
    *,
    stage_result_id: str,
    stage_id: str,
    status: str,
    metric_values: dict[str, Any],
    artifact_ids: list[str],
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "stage_result_id": stage_result_id,
        "cascade_plan_id": "VCP-G08-1",
        "candidate_id": CANDIDATE_ID,
        "stage_id": stage_id,
        "status": status,
        "metric_values": metric_values,
        "uncertainty_summary": (
            "Sealed verifier consumption record"
            if status == "PASS"
            else "Independent empirical replication is outside the v1 run scope."
        ),
        "artifact_ids": artifact_ids,
        "effect_receipt_ids": [],
        "started_at": "2026-08-31T00:00:00Z",
        "completed_at": "2026-08-31T00:00:00Z",
    }
    result["result_hash"] = hash_excluding(result, "result_hash")
    validate_artifact("stage-evaluation-result", result)
    return result


def _valid_payload() -> dict[str, Any]:
    """Return a fresh, mutually consistent set of sealed G08 evidence."""
    selection_events = ["screen eligible candidates", "select final winner"]
    ledger = build_sequential_ledger(
        family_id="FAMILY-G08-1",
        testing_policy="alpha_spending",
        initial_budget=0.05,
        entries=[
            {
                "test_id": "TEST-G08-1",
                "generation": 1,
                "statistic": 2.8,
                "threshold": 2.4,
                "spent": 0.01,
                "decision": "continue",
            },
            {
                "test_id": "TEST-G08-2",
                "generation": 2,
                "statistic": 3.1,
                "threshold": 2.6,
                "spent": 0.01,
                "decision": "select",
            },
        ],
        selection_events=selection_events,
        ledger_id=LEDGER_ID,
    )
    adjustment = build_multiplicity_adjustment(
        family_id="FAMILY-G08-1",
        method="BH_FDR",
        raw_test_count=12,
        target_error_rate=0.05,
        adjusted_results=[
            {
                "test_id": "TEST-G08-2",
                "raw_value": 0.001,
                "adjusted_value": 0.012,
                "decision": "reject_null",
            }
        ],
        assumptions=["positive dependence within the declared candidate family"],
        adjustment_id=ADJUSTMENT_ID,
    )
    report = build_selective_inference_report(
        candidate_id=CANDIDATE_ID,
        selection_mechanism="preregistered two-stage ranking",
        selection_events=selection_events,
        naive_estimate=0.42,
        bias_corrected_estimate=0.31,
        correction_method="conditional-likelihood shrinkage",
        uncertainty_interval=[0.08, 0.54],
        candidates_considered=3,
        replication_count=2,
        report_id=REPORT_ID,
    )
    hidden_stage = _stage_result(
        stage_result_id=HIDDEN_STAGE_RESULT_ID,
        stage_id="hidden_simulation_validation",
        status="PASS",
        metric_values={
            "binding_hash": "sha256:" + "7" * 64,
            "verifier_result_hash": HIDDEN_EXPOSURE_LOG_ID,
        },
        artifact_ids=[
            "CANDIDATE-ART-G08-1",
            "CANDIDATE-OUTPUT-G08-1",
            "PUBLIC-EVALUATION-G08-1",
            "FITNESS-VECTOR-G08-1",
        ],
    )
    replication_stage = _stage_result(
        stage_result_id=REPLICATION_STAGE_RESULT_ID,
        stage_id="replication",
        status="NOT_RUN",
        metric_values={},
        artifact_ids=[],
    )
    evidence_ids = [
        LEDGER_ID,
        ADJUSTMENT_ID,
        REPORT_ID,
        HIDDEN_STAGE_RESULT_ID,
        REPLICATION_STAGE_RESULT_ID,
    ]
    gate: dict[str, Any] = {
        "gate_id": "GD-G08-1",
        "gate_version": "4.0.0",
        "run_id": "RUN-G08-1",
        "name": G08,
        "status": "PASS",
        "reasons": ["caller claims adaptive-search statistics permit promotion"],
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
    payload = {
        "gate_decision": gate,
        "sequential_testing_ledger": ledger,
        "multiple_testing_adjustment": adjustment,
        "selective_inference_report": report,
        "family_id": "FAMILY-G08-1",
        "candidate_id": CANDIDATE_ID,
        "hidden_evaluation": {
            "candidate_id": CANDIDATE_ID,
            "hidden_result_hash": HIDDEN_EXPOSURE_LOG_ID,
            "hidden_verifier_passed": True,
            "public_simulation_fitness_passed": True,
            "stage_result": hidden_stage,
            "status": "COMPLETED",
        },
        "replication_stage_result": replication_stage,
        "candidate_lineage_id": "LINEAGE-G08-1",
    }
    return deepcopy(payload)


def _reseal(document: dict[str, Any], hash_field: str) -> None:
    document[hash_field] = hash_excluding(document, hash_field)


def _assert_refused(
    payload: dict[str, Any], code: str
) -> EvolutionAuthorityError:
    guarded_payload = deepcopy(payload)
    guarded_payload["untrusted_hidden_holdout_content"] = HIDDEN_HOLDOUT_CANARY
    guarded_payload["untrusted_hidden_test_material"] = HIDDEN_TEST_CANARY
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g08_adaptive_statistics(guarded_payload)
    assert caught.value.code == code
    message = str(caught.value)
    assert HIDDEN_EXPOSURE_LOG_ID not in message
    assert HIDDEN_HOLDOUT_CANARY not in message
    assert HIDDEN_TEST_CANARY not in message
    return caught.value


def test_g08_returns_gate_after_native_holdout_consumption_is_bound() -> None:
    payload = deepcopy(_valid_payload())

    assert nodes.gate_g08_adaptive_statistics(payload) == payload["gate_decision"]


def test_g08_refuses_winner_without_sequential_ledger_selection_entry() -> None:
    payload = deepcopy(_valid_payload())
    report = payload["selective_inference_report"]
    report["selection_events"] = ["unrecorded winning test"]
    _reseal(report, "report_hash")

    _assert_refused(payload, "ADAPTIVE_STATISTICS_SELECTION_PATH_INVALID")


def test_g08_refuses_missing_multiplicity_adjustment_before_terminal_gap() -> None:
    payload = deepcopy(_valid_payload())
    del payload["multiple_testing_adjustment"]

    _assert_refused(payload, "ADAPTIVE_STATISTICS_INCOMPLETE")


def test_g08_refuses_broken_sequential_ledger_self_hash() -> None:
    payload = deepcopy(_valid_payload())
    payload["sequential_testing_ledger"]["ledger_hash"] = "sha256:" + "a" * 64

    _assert_refused(payload, "SEQUENTIAL_TESTING_LEDGER_HASH_MISMATCH")


def test_g08_refuses_broken_multiplicity_adjustment_self_hash() -> None:
    payload = deepcopy(_valid_payload())
    payload["multiple_testing_adjustment"]["adjustment_hash"] = (
        "sha256:" + "b" * 64
    )

    _assert_refused(payload, "MULTIPLE_TESTING_ADJUSTMENT_HASH_MISMATCH")


def test_g08_refuses_broken_selective_inference_report_self_hash() -> None:
    payload = deepcopy(_valid_payload())
    payload["selective_inference_report"]["report_hash"] = "sha256:" + "c" * 64

    _assert_refused(payload, "SELECTIVE_INFERENCE_REPORT_HASH_MISMATCH")


def test_g08_refuses_candidate_disagreement() -> None:
    payload = deepcopy(_valid_payload())
    payload["candidate_id"] = "CANDIDATE-G08-OTHER"

    _assert_refused(payload, "ADAPTIVE_STATISTICS_INCONSISTENT")


def test_g08_refuses_statistical_family_disagreement() -> None:
    payload = deepcopy(_valid_payload())
    adjustment = payload["multiple_testing_adjustment"]
    adjustment["family_id"] = "FAMILY-G08-OTHER"
    _reseal(adjustment, "adjustment_hash")

    _assert_refused(payload, "ADAPTIVE_STATISTICS_INCONSISTENT")


def test_g08_refuses_multiplicity_test_count_below_sequential_look_floor() -> None:
    payload = deepcopy(_valid_payload())
    adjustment = payload["multiple_testing_adjustment"]
    adjustment["raw_test_count"] = 1
    _reseal(adjustment, "adjustment_hash")

    _assert_refused(payload, "ADAPTIVE_STATISTICS_INCONSISTENT")


def test_g08_accepts_ordered_strict_subsequence() -> None:
    payload = deepcopy(_valid_payload())
    ledger = payload["sequential_testing_ledger"]
    ledger["selection_events"] = [
        "screen eligible candidates",
        "independent tie break",
        "select final winner",
    ]
    _reseal(ledger, "ledger_hash")

    assert nodes.gate_g08_adaptive_statistics(payload) == payload["gate_decision"]


def test_g08_refuses_reordered_selection_path() -> None:
    payload = deepcopy(_valid_payload())
    report = payload["selective_inference_report"]
    report["selection_events"] = list(reversed(report["selection_events"]))
    _reseal(report, "report_hash")

    _assert_refused(payload, "ADAPTIVE_STATISTICS_SELECTION_PATH_INVALID")


@pytest.mark.parametrize(
    "uncited_id",
    [
        pytest.param(LEDGER_ID, id="sequential-ledger"),
        pytest.param(ADJUSTMENT_ID, id="multiplicity-adjustment"),
        pytest.param(REPORT_ID, id="selective-inference-report"),
        pytest.param(HIDDEN_STAGE_RESULT_ID, id="hidden-stage"),
        pytest.param(REPLICATION_STAGE_RESULT_ID, id="replication-stage"),
    ],
)
def test_g08_refuses_uncited_statistical_evidence(uncited_id: str) -> None:
    payload = deepcopy(_valid_payload())
    gate = payload["gate_decision"]
    gate["evidence_ids"].remove(uncited_id)
    _reseal(gate, "decision_hash")

    _assert_refused(payload, "ADAPTIVE_STATISTICS_EVIDENCE_UNCITED")


def test_g08_refuses_pass_over_selection_aware_failing_verdict() -> None:
    payload = deepcopy(_valid_payload())
    report = payload["selective_inference_report"]
    report["promotion_recommendation"] = "BLOCK"
    _reseal(report, "report_hash")

    _assert_refused(payload, "ADAPTIVE_STATISTICS_PASS_UNSUPPORTED")


def test_g08_must_be_non_waivable() -> None:
    payload = deepcopy(_valid_payload())
    gate = payload["gate_decision"]
    gate["non_waivable"] = False
    _reseal(gate, "decision_hash")

    _assert_refused(payload, "GATE_DECISION_INVALID")


@pytest.mark.parametrize(
    "missing_key",
    [
        pytest.param("family_id", id="family-id"),
        pytest.param("candidate_id", id="candidate-id"),
        pytest.param("candidate_lineage_id", id="candidate-lineage-id"),
    ],
)
def test_g08_missing_required_context_is_narrow_spec_gap(missing_key: str) -> None:
    payload = deepcopy(_valid_payload())
    del payload[missing_key]

    error = _assert_refused(payload, "SPEC_GAP")
    assert missing_key in str(error)


@pytest.mark.parametrize(
    "missing_key",
    [
        pytest.param("hidden_evaluation", id="hidden-evaluation"),
        pytest.param("replication_stage_result", id="replication-stage"),
    ],
)
def test_g08_missing_native_evidence_is_incomplete(missing_key: str) -> None:
    payload = deepcopy(_valid_payload())
    del payload[missing_key]

    _assert_refused(payload, "ADAPTIVE_STATISTICS_INCOMPLETE")


def test_g08_refuses_raw_hidden_result_in_public_state() -> None:
    payload = deepcopy(_valid_payload())
    payload["hidden_evaluation"]["hidden_result"] = {"status": "PASS"}

    _assert_refused(payload, "HOLDOUT_CONSUMPTION_INVALID")


def test_g08_refuses_hidden_result_hash_not_bound_to_stage() -> None:
    payload = deepcopy(_valid_payload())
    payload["hidden_evaluation"]["hidden_result_hash"] = "sha256:" + "9" * 64

    _assert_refused(payload, "HOLDOUT_CONSUMPTION_INVALID")


def test_g08_refuses_fabricated_v1_replication_artifact() -> None:
    payload = deepcopy(_valid_payload())
    stage = payload["replication_stage_result"]
    stage["artifact_ids"] = ["RR-G08-FABRICATED"]
    _reseal(stage, "result_hash")

    _assert_refused(payload, "REPLICATION_STATUS_ARTIFACT_INVALID")


def test_g08_present_but_malformed_context_is_incomplete_not_spec_gap() -> None:
    payload = deepcopy(_valid_payload())
    payload["family_id"] = ""

    error = _assert_refused(payload, "ADAPTIVE_STATISTICS_INCOMPLETE")
    assert "family_id" in str(error)
