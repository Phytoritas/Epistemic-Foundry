"""Permanent integrity and ordering tests for the closed G10 gate."""

from __future__ import annotations

import ast
from copy import deepcopy
import inspect
import textwrap
from typing import Any

import pytest

from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.domain.hashing import hash_excluding
from epistemic_foundry.governance.evolution_authority import EvolutionAuthorityError
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.promotion import CANONICAL_GATE_IDS


G10 = CANONICAL_GATE_IDS[10]
RUN_ID = "RUN-G10-1"
CANDIDATE_ID = "CANDIDATE-G10-1"
PLAN_ID = "RP-G10-1"
RESULT_ID = "RR-G10-1"
REPLICATION_STAGE_ID = "SER-G10-REPLICATION-1"


def _schema_enum(schema_name: str, field: str) -> tuple[str, ...]:
    values = (
        nodes.default_registry()
        .document(schema_name)
        .get("properties", {})
        .get(field, {})
        .get("enum")
    )
    assert isinstance(values, list) and values
    assert all(isinstance(value, str) for value in values)
    return tuple(values)


def _schema_token(schema_name: str, field: str, expected: str) -> str:
    values = _schema_enum(schema_name, field)
    assert expected in values
    return values[values.index(expected)]


PROMOTION_REPLICATION_STATUSES = _schema_enum(
    "promotion-decision", "replication_status"
)
RESULT_REPLICATION_STATUSES = _schema_enum("replication-result", "status")
NOT_RUN = _schema_token("promotion-decision", "replication_status", "NOT_RUN")
REPLICATED = _schema_token(
    "promotion-decision", "replication_status", "REPLICATED"
)
PARTIAL = _schema_token("promotion-decision", "replication_status", "PARTIAL")
BLOCK_EFFECT = _schema_token("replication-result", "promotion_effect", "BLOCK")
LOWER_EFFECT = _schema_token("replication-result", "promotion_effect", "LOWER")


def _replication_plan() -> dict[str, Any]:
    plan: dict[str, Any] = {
        "replication_plan_id": PLAN_ID,
        "candidate_id": CANDIDATE_ID,
        "replication_class": "independent_team",
        "executor_independence": (
            "The replication team did not generate or evaluate the candidate"
        ),
        "environment_ids": ["ENV-G10-INDEPENDENT-1"],
        "data_ids": ["DATA-G10-INDEPENDENT-1"],
        "seeds": [11, 12, 13],
        "preregistered_metrics": ["primary_effect_size"],
        "success_rule": "The preregistered primary effect exceeds its threshold",
        "failure_rule": "The preregistered primary effect does not exceed its threshold",
    }
    plan["plan_hash"] = hash_excluding(plan, "plan_hash")
    validate_artifact("replication-plan", plan)
    return plan


def _replication_result() -> dict[str, Any]:
    result: dict[str, Any] = {
        "replication_result_id": RESULT_ID,
        "replication_plan_id": PLAN_ID,
        "candidate_id": CANDIDATE_ID,
        "status": _schema_token(
            "replication-result", "status", "REPLICATED"
        ),
        "metric_summary": {
            "primary_effect_size": {
                "estimate": 0.71,
                "unit": "dimensionless standardized effect",
            }
        },
        "heterogeneity": "No cross-seed sign reversal was observed",
        "failure_analysis": [],
        "promotion_effect": _schema_token(
            "replication-result", "promotion_effect", "RAISE"
        ),
        "artifact_ids": ["ART-G10-RESULT-1"],
    }
    result["result_hash"] = hash_excluding(result, "result_hash")
    validate_artifact("replication-result", result)
    return result


def _gate_decision() -> dict[str, Any]:
    evidence_ids = [PLAN_ID, RESULT_ID]
    gate: dict[str, Any] = {
        "gate_id": "GD-G10-1",
        "gate_version": "4.0.0",
        "run_id": RUN_ID,
        "name": G10,
        "status": "PASS",
        "reasons": ["caller claims the replication ceiling gate passes"],
        "evidence_ids": list(evidence_ids),
        "input_artifact_ids": list(evidence_ids),
        "policy_bundle_hash": "sha256:" + "3" * 64,
        "decision": "PASS",
        "blocker_ids": [],
        "waiver_authority": None,
        "waiver_reason": None,
        "evaluated_at": "2026-08-31T00:02:00Z",
        "created_at": "2026-08-31T00:02:00Z",
        "policy_version": "4.0.0",
        "non_waivable": True,
        "evaluator_type": "deterministic",
        "input_hash": "sha256:" + "4" * 64,
    }
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")
    validate_artifact("gate-decision", gate)
    return gate


def _valid_payload() -> dict[str, Any]:
    """Return fresh, mutually bound G10 evidence with sealed bodies."""
    return deepcopy(
        {
            "gate_decision": _gate_decision(),
            "candidate_id": CANDIDATE_ID,
            "replication_status": REPLICATED,
            "replication_plan": _replication_plan(),
            "replication_results": [_replication_result()],
        }
    )


def _not_run_payload() -> dict[str, Any]:
    payload = _valid_payload()
    payload["replication_status"] = NOT_RUN
    payload["replication_results"] = []
    payload["replication_stage_result"] = _replication_stage_not_run()
    payload["gate_decision"]["evidence_ids"] = [PLAN_ID, REPLICATION_STAGE_ID]
    payload["gate_decision"]["input_artifact_ids"] = [
        PLAN_ID,
        REPLICATION_STAGE_ID,
    ]
    _reseal_gate(payload)
    return payload


def _replication_stage_not_run() -> dict[str, Any]:
    result: dict[str, Any] = {
        "stage_result_id": REPLICATION_STAGE_ID,
        "cascade_plan_id": "VCP-G10-1",
        "candidate_id": CANDIDATE_ID,
        "stage_id": "replication",
        "status": "NOT_RUN",
        "metric_values": {},
        "uncertainty_summary": "Independent empirical replication was not run in v1",
        "artifact_ids": [],
        "effect_receipt_ids": [],
        "started_at": "2026-08-31T00:01:00Z",
        "completed_at": "2026-08-31T00:01:00Z",
    }
    result["result_hash"] = hash_excluding(result, "result_hash")
    validate_artifact("stage-evaluation-result", result)
    return result


def _reseal_gate(payload: dict[str, Any]) -> None:
    gate = payload["gate_decision"]
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")


def _reseal_plan(payload: dict[str, Any]) -> None:
    plan = payload["replication_plan"]
    plan["plan_hash"] = hash_excluding(plan, "plan_hash")


def _reseal_result(result: dict[str, Any]) -> None:
    result["result_hash"] = hash_excluding(result, "result_hash")


def _assert_refused(payload: dict[str, Any], code: str) -> EvolutionAuthorityError:
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g10_replication_ceiling(payload)
    assert caught.value.code == code
    return caught.value


def test_g10_valid_replication_evidence_returns_the_sealed_gate() -> None:
    payload = _valid_payload()

    assert nodes.gate_g10_replication_ceiling(payload) == payload["gate_decision"]


def test_g10_legitimate_not_run_requires_the_native_status_artifact() -> None:
    """NOT_RUN is a declaration; no ReplicationResult can report that status."""
    assert NOT_RUN in PROMOTION_REPLICATION_STATUSES
    assert NOT_RUN not in RESULT_REPLICATION_STATUSES

    payload = _not_run_payload()
    assert nodes.gate_g10_replication_ceiling(payload) == payload["gate_decision"]


def test_g10_not_run_without_status_artifact_is_incomplete() -> None:
    payload = _not_run_payload()
    del payload["replication_stage_result"]

    _assert_refused(payload, "REPLICATION_CEILING_INCOMPLETE")


def test_g10_not_run_refuses_fabricated_replication_metrics() -> None:
    payload = _not_run_payload()
    payload["replication_stage_result"]["metric_values"] = {"effect": 1.0}
    payload["replication_stage_result"]["result_hash"] = hash_excluding(
        payload["replication_stage_result"], "result_hash"
    )

    _assert_refused(payload, "REPLICATION_STATUS_ARTIFACT_INVALID")


def test_g10_not_run_status_artifact_must_describe_the_same_candidate() -> None:
    payload = _not_run_payload()
    payload["replication_stage_result"]["candidate_id"] = "CANDIDATE-G10-OTHER"
    payload["replication_stage_result"]["result_hash"] = hash_excluding(
        payload["replication_stage_result"], "result_hash"
    )

    _assert_refused(payload, "REPLICATION_RESULT_MISBOUND")


def test_g10_not_run_gate_must_cite_the_status_artifact() -> None:
    payload = _not_run_payload()
    payload["gate_decision"]["evidence_ids"].remove(REPLICATION_STAGE_ID)
    _reseal_gate(payload)

    _assert_refused(payload, "REPLICATION_CEILING_EVIDENCE_UNCITED")


def test_g10_must_be_non_waivable() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["non_waivable"] = False
    _reseal_gate(payload)

    _assert_refused(payload, "GATE_DECISION_INVALID")


def test_g10_not_run_cannot_supply_replication_results() -> None:
    payload = _valid_payload()
    payload["replication_status"] = NOT_RUN

    error = _assert_refused(payload, "REPLICATION_STATUS_CONTRADICTED")
    assert "NOT_RUN replication status cannot carry ReplicationResults" in str(error)
    assert RESULT_ID in str(error)


def test_g10_replicated_requires_a_resolving_result() -> None:
    """An empty array is not evidence of replication."""
    payload = _valid_payload()
    payload["replication_results"] = []

    _assert_refused(payload, "REPLICATION_STATUS_UNRESOLVED")


def test_g10_declared_status_must_be_reported_by_a_sealed_result() -> None:
    payload = _valid_payload()
    payload["replication_status"] = PARTIAL

    _assert_refused(payload, "REPLICATION_STATUS_CONTRADICTED")


def test_g10_replicated_cannot_coexist_with_a_blocking_result() -> None:
    payload = _valid_payload()
    payload["replication_results"][0]["promotion_effect"] = BLOCK_EFFECT
    _reseal_result(payload["replication_results"][0])

    _assert_refused(payload, "REPLICATION_STATUS_CONTRADICTED")


def test_g10_replicated_cannot_coexist_with_a_lowering_result() -> None:
    payload = _valid_payload()
    payload["replication_results"][0]["promotion_effect"] = LOWER_EFFECT
    _reseal_result(payload["replication_results"][0])

    _assert_refused(payload, "REPLICATION_STATUS_CONTRADICTED")


def test_g10_refuses_result_from_a_different_candidate() -> None:
    payload = _valid_payload()
    payload["replication_results"][0]["candidate_id"] = "CANDIDATE-G10-OTHER"
    _reseal_result(payload["replication_results"][0])

    _assert_refused(payload, "REPLICATION_RESULT_MISBOUND")


def test_g10_refuses_result_from_a_different_plan() -> None:
    payload = _valid_payload()
    payload["replication_results"][0]["replication_plan_id"] = "RP-G10-OTHER"
    _reseal_result(payload["replication_results"][0])

    _assert_refused(payload, "REPLICATION_RESULT_MISBOUND")


def test_g10_refuses_plan_for_a_different_candidate() -> None:
    payload = _valid_payload()
    payload["replication_plan"]["candidate_id"] = "CANDIDATE-G10-OTHER"
    _reseal_plan(payload)

    _assert_refused(payload, "REPLICATION_PLAN_MISBOUND")


def test_g10_refuses_result_body_changed_without_resealing() -> None:
    payload = _valid_payload()
    payload["replication_results"][0]["heterogeneity"] = (
        "altered after result sealing"
    )

    _assert_refused(payload, "REPLICATION_RESULT_INVALID")


def test_g10_refuses_plan_body_changed_without_resealing() -> None:
    payload = _valid_payload()
    payload["replication_plan"]["success_rule"] = "altered after plan sealing"

    _assert_refused(payload, "REPLICATION_PLAN_INVALID")


def test_g10_refuses_status_outside_the_canonical_promotion_vocabulary() -> None:
    payload = _valid_payload()
    invalid_status = "OUTSIDE_CANONICAL_REPLICATION_VOCABULARY"
    assert invalid_status not in PROMOTION_REPLICATION_STATUSES
    payload["replication_status"] = invalid_status

    _assert_refused(payload, "REPLICATION_STATUS_INVALID")


def test_g10_refuses_duplicate_replication_result_ids() -> None:
    payload = _valid_payload()
    payload["replication_results"].append(
        deepcopy(payload["replication_results"][0])
    )

    _assert_refused(payload, "REPLICATION_RESULT_INVALID")


def test_g10_citation_refusal_precedes_success() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["evidence_ids"].remove(RESULT_ID)
    _reseal_gate(payload)

    _assert_refused(payload, "REPLICATION_CEILING_EVIDENCE_UNCITED")


def test_g10_refuses_an_unsupported_pass_decision() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "REPLICATION_CEILING_PASS_UNSUPPORTED")


def test_g10_absent_replication_plan_is_incomplete() -> None:
    payload = _valid_payload()
    del payload["replication_plan"]

    _assert_refused(payload, "REPLICATION_CEILING_INCOMPLETE")


def test_g10_absent_candidate_id_is_incomplete() -> None:
    payload = _valid_payload()
    del payload["candidate_id"]

    _assert_refused(payload, "REPLICATION_CEILING_INCOMPLETE")


def test_g10_replication_results_must_be_a_sequence() -> None:
    payload = _valid_payload()
    payload["replication_results"] = {"result": _replication_result()}

    _assert_refused(payload, "REPLICATION_CEILING_INCOMPLETE")


def test_g10_has_no_terminal_spec_gap() -> None:
    source = textwrap.dedent(inspect.getsource(nodes.gate_g10_replication_ceiling))
    function = ast.parse(source).body[0]
    assert isinstance(function, ast.FunctionDef)

    spec_gap_raises = []
    for statement in ast.walk(function):
        if not isinstance(statement, ast.Raise):
            continue
        exception = statement.exc
        if not isinstance(exception, ast.Call) or not exception.args:
            continue
        code = exception.args[0]
        if isinstance(code, ast.Constant) and code.value == "SPEC_GAP":
            spec_gap_raises.append(statement)

    assert spec_gap_raises == []
    assert isinstance(function.body[-1], ast.Return)


def test_g10_result_binding_precedes_status_consistency() -> None:
    payload = _valid_payload()
    payload["replication_status"] = NOT_RUN
    payload["replication_results"][0]["candidate_id"] = "CANDIDATE-G10-OTHER"
    _reseal_result(payload["replication_results"][0])

    _assert_refused(payload, "REPLICATION_RESULT_MISBOUND")


def test_g10_status_consistency_precedes_citation_checks() -> None:
    payload = _valid_payload()
    payload["replication_status"] = NOT_RUN
    payload["gate_decision"]["evidence_ids"].remove(RESULT_ID)
    _reseal_gate(payload)

    _assert_refused(payload, "REPLICATION_STATUS_CONTRADICTED")
