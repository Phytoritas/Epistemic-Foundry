"""Permanent ordering tests for the partially closed G07 validation gate."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

import pytest

from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.domain.hashing import hash_excluding
from epistemic_foundry.governance.evolution_authority import EvolutionAuthorityError
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.promotion import CANONICAL_GATE_IDS


G07 = CANONICAL_GATE_IDS[7]
RUN_ID = "RUN-G07-1"
CANDIDATE_ID = "CANDIDATE-G07-1"
PLAN_ID = "VCP-G07-1"
CONTRACT_STAGE_ID = "STAGE-CONTRACT"
HOLDOUT_STAGE_ID = "STAGE-HOLDOUT"
OOD_STAGE_ID = "STAGE-OOD"
ADVERSARIAL_STAGE_ID = "STAGE-ADVERSARIAL"
METAMORPHIC_STAGE_ID = "STAGE-METAMORPHIC"
CONTRACT_RESULT_ID = "SER-G07-CONTRACT"
HOLDOUT_RESULT_ID = "SER-G07-HOLDOUT"
OOD_RESULT_ID = "SER-G07-OOD"
ADVERSARIAL_RESULT_ID = "SER-G07-ADVERSARIAL"
METAMORPHIC_RESULT_ID = "SER-G07-METAMORPHIC"
AUDIT_ID = "LA-G07-1"
REPORT_ID = "EQR-G07-1"


def _cascade_plan() -> dict[str, Any]:
    plan: dict[str, Any] = {
        "cascade_plan_id": PLAN_ID,
        "candidate_class": "hypothesis",
        "stages": [
            {
                "stage_id": CONTRACT_STAGE_ID,
                "stage_class": "contract",
                "entry_rule": "candidate has a sealed validation contract",
                "pass_rule": "all deterministic contract checks pass",
                "failure_action": "reject",
                "budget_fraction": 0.1,
            },
            {
                "stage_id": HOLDOUT_STAGE_ID,
                "stage_class": "holdout",
                "entry_rule": "contract stage passed",
                "pass_rule": "sealed holdout evaluation passes",
                "failure_action": "reject",
                "budget_fraction": 0.4,
            },
            {
                "stage_id": OOD_STAGE_ID,
                "stage_class": "ood",
                "entry_rule": "sealed holdout stage passed",
                "pass_rule": "prespecified distribution-shift checks pass",
                "failure_action": "restrict",
                "budget_fraction": 0.2,
            },
            {
                "stage_id": ADVERSARIAL_STAGE_ID,
                "stage_class": "adversarial",
                "entry_rule": "sealed holdout stage passed",
                "pass_rule": "prespecified adversarial challenges pass",
                "failure_action": "reject",
                "budget_fraction": 0.15,
            },
            {
                "stage_id": METAMORPHIC_STAGE_ID,
                "stage_class": "metamorphic",
                "entry_rule": "sealed holdout stage passed",
                "pass_rule": "prespecified metamorphic relations pass",
                "failure_action": "reject",
                "budget_fraction": 0.15,
            },
        ],
        "max_total_budget": 100.0,
        "early_stop_policy": "stop immediately after a rejecting stage",
    }
    plan["plan_hash"] = hash_excluding(plan, "plan_hash")
    validate_artifact("validation-cascade-plan", plan)
    return plan


def _stage_result(
    *, stage_id: str, stage_result_id: str, metric_name: str
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "stage_result_id": stage_result_id,
        "cascade_plan_id": PLAN_ID,
        "candidate_id": CANDIDATE_ID,
        "stage_id": stage_id,
        "status": "PASS",
        "metric_values": {metric_name: 1.0},
        "uncertainty_summary": "Prespecified deterministic acceptance rule",
        "artifact_ids": [f"ART-{stage_result_id}"],
        "effect_receipt_ids": [f"ER-{stage_result_id}"],
        "started_at": "2026-08-31T00:00:00Z",
        "completed_at": "2026-08-31T00:01:00Z",
    }
    result["result_hash"] = hash_excluding(result, "result_hash")
    validate_artifact("stage-evaluation-result", result)
    return result


def _leakage_audit() -> dict[str, Any]:
    audit: dict[str, Any] = {
        "leakage_audit_id": AUDIT_ID,
        "run_or_bundle_id": RUN_ID,
        "surfaces_checked": [
            "candidate prompts",
            "tool logs",
            "evaluation caches",
        ],
        "detected_exposures": [],
        "similarity_alerts": [],
        "access_log_artifact_id": "ART-G07-ACCESS-LOG",
        "status": "PASS",
        "required_actions": [],
    }
    audit["audit_hash"] = hash_excluding(audit, "audit_hash")
    validate_artifact("leakage-audit", audit)
    return audit


def _qualification_report() -> dict[str, Any]:
    report: dict[str, Any] = {
        "report_id": REPORT_ID,
        "evaluator_bundle_id": "EB-G07-1",
        "baseline_comparison": "Outperforms the sealed reference baseline",
        "metamorphic_pass_rate": 0.98,
        "adversarial_pass_rate": 0.95,
        "leakage_audit_id": AUDIT_ID,
        "calibration_report_id": "CAL-G07-1",
        "known_blind_spots": ["performance outside preregistered domains"],
        "qualification_status": "QUALIFIED",
        "promotion_ceiling": "VALIDATION_SCREENED",
    }
    report["report_hash"] = hash_excluding(report, "report_hash")
    validate_artifact("evaluator-qualification-report", report)
    return report


def _gate_decision() -> dict[str, Any]:
    evidence_ids = [
        PLAN_ID,
        CONTRACT_RESULT_ID,
        HOLDOUT_RESULT_ID,
        OOD_RESULT_ID,
        ADVERSARIAL_RESULT_ID,
        METAMORPHIC_RESULT_ID,
        AUDIT_ID,
        REPORT_ID,
    ]
    gate: dict[str, Any] = {
        "gate_id": "GD-G07-1",
        "gate_version": "4.0.0",
        "run_id": RUN_ID,
        "name": G07,
        "status": "PASS",
        "reasons": ["caller claims validation and leakage checks pass"],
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
    """Return fresh, mutually consistent G07 evidence with sealed bodies."""
    payload = {
        "gate_decision": _gate_decision(),
        "candidate_id": CANDIDATE_ID,
        "cascade_plan": _cascade_plan(),
        "stage_results": [
            _stage_result(
                stage_id=CONTRACT_STAGE_ID,
                stage_result_id=CONTRACT_RESULT_ID,
                metric_name="contract_pass_rate",
            ),
            _stage_result(
                stage_id=HOLDOUT_STAGE_ID,
                stage_result_id=HOLDOUT_RESULT_ID,
                metric_name="holdout_pass_rate",
            ),
            _stage_result(
                stage_id=OOD_STAGE_ID,
                stage_result_id=OOD_RESULT_ID,
                metric_name="ood_pass_rate",
            ),
            _stage_result(
                stage_id=ADVERSARIAL_STAGE_ID,
                stage_result_id=ADVERSARIAL_RESULT_ID,
                metric_name="adversarial_pass_rate",
            ),
            _stage_result(
                stage_id=METAMORPHIC_STAGE_ID,
                stage_result_id=METAMORPHIC_RESULT_ID,
                metric_name="metamorphic_pass_rate",
            ),
        ],
        "leakage_audit": _leakage_audit(),
        "evaluator_qualification_report": _qualification_report(),
    }
    return deepcopy(payload)


def _reseal_gate(payload: dict[str, Any]) -> None:
    gate = payload["gate_decision"]
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")


def _reseal_plan(payload: dict[str, Any]) -> None:
    plan = payload["cascade_plan"]
    plan["plan_hash"] = hash_excluding(plan, "plan_hash")


def _reseal_result(result: dict[str, Any]) -> None:
    result["result_hash"] = hash_excluding(result, "result_hash")


def _reseal_audit(payload: dict[str, Any]) -> None:
    audit = payload["leakage_audit"]
    audit["audit_hash"] = hash_excluding(audit, "audit_hash")


def _reseal_report(payload: dict[str, Any]) -> None:
    report = payload["evaluator_qualification_report"]
    report["report_hash"] = hash_excluding(report, "report_hash")


def _assert_refused(payload: dict[str, Any], code: str) -> EvolutionAuthorityError:
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g07_validation_leakage(payload)
    assert caught.value.code == code
    return caught.value


def test_g07_returns_gate_after_all_validation_surfaces_pass() -> None:
    payload = deepcopy(_valid_payload())

    assert nodes.gate_g07_validation_leakage(payload) == payload["gate_decision"]


@pytest.mark.parametrize(
    "stage_class", ["ood", "adversarial", "metamorphic"]
)
def test_g07_refuses_a_missing_required_validation_surface(
    stage_class: str,
) -> None:
    payload = deepcopy(_valid_payload())
    stage = next(
        item for item in payload["cascade_plan"]["stages"]
        if item["stage_class"] == stage_class
    )
    payload["cascade_plan"]["stages"].remove(stage)
    _reseal_plan(payload)
    result = next(
        item for item in payload["stage_results"]
        if item["stage_id"] == stage["stage_id"]
    )
    payload["stage_results"].remove(result)
    payload["gate_decision"]["evidence_ids"].remove(result["stage_result_id"])
    _reseal_gate(payload)

    _assert_refused(payload, "VALIDATION_REQUIRED_STAGE_ABSENT")


def test_g07_must_be_non_waivable() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["non_waivable"] = False
    _reseal_gate(payload)

    _assert_refused(payload, "GATE_DECISION_INVALID")


@pytest.mark.parametrize("candidate", [None, "   "], ids=["missing", "blank"])
def test_g07_requires_a_named_candidate(candidate: str | None) -> None:
    payload = deepcopy(_valid_payload())
    if candidate is None:
        del payload["candidate_id"]
    else:
        payload["candidate_id"] = candidate

    _assert_refused(payload, "VALIDATION_LEAKAGE_INCOMPLETE")


def test_g07_refuses_cascade_plan_whose_self_hash_no_longer_derives() -> None:
    payload = deepcopy(_valid_payload())
    payload["cascade_plan"]["plan_hash"] = "sha256:" + "f" * 64

    _assert_refused(payload, "VALIDATION_CASCADE_PLAN_INVALID")


def test_g07_refuses_cascade_plan_whose_budget_exceeds_one() -> None:
    payload = deepcopy(_valid_payload())
    payload["cascade_plan"]["stages"][0]["budget_fraction"] = 0.2
    _reseal_plan(payload)

    _assert_refused(payload, "VALIDATION_CASCADE_PLAN_INVALID")


def test_g07_refuses_stage_result_whose_self_hash_no_longer_derives() -> None:
    payload = deepcopy(_valid_payload())
    payload["stage_results"][0]["uncertainty_summary"] = "altered result bytes"

    _assert_refused(payload, "STAGE_EVALUATION_RESULT_INVALID")


def test_g07_refuses_stage_result_from_a_different_candidate() -> None:
    payload = deepcopy(_valid_payload())
    result = payload["stage_results"][0]
    result["candidate_id"] = "CANDIDATE-G07-OTHER"
    _reseal_result(result)

    _assert_refused(payload, "STAGE_EVALUATION_RESULT_MISBOUND")


def test_g07_refuses_stage_result_from_a_different_cascade_plan() -> None:
    payload = deepcopy(_valid_payload())
    result = payload["stage_results"][0]
    result["cascade_plan_id"] = "VCP-G07-OTHER"
    _reseal_result(result)

    _assert_refused(payload, "STAGE_EVALUATION_RESULT_MISBOUND")


def test_g07_refuses_a_plan_that_declares_no_holdout_stage() -> None:
    payload = deepcopy(_valid_payload())
    payload["cascade_plan"]["stages"] = [payload["cascade_plan"]["stages"][0]]
    payload["cascade_plan"]["stages"][0]["budget_fraction"] = 1.0
    _reseal_plan(payload)
    payload["stage_results"] = [payload["stage_results"][0]]
    payload["gate_decision"]["evidence_ids"].remove(HOLDOUT_RESULT_ID)
    _reseal_gate(payload)

    _assert_refused(payload, "VALIDATION_HOLDOUT_ABSENT")


def test_g07_refuses_a_declared_holdout_whose_result_is_absent() -> None:
    payload = deepcopy(_valid_payload())
    payload["stage_results"] = [payload["stage_results"][0]]
    payload["gate_decision"]["evidence_ids"].remove(HOLDOUT_RESULT_ID)
    _reseal_gate(payload)

    # Aggregation counts the absent declared stage as NOT_RUN before holdout checks.
    _assert_refused(payload, "VALIDATION_CASCADE_INCOMPLETE")


def test_g07_refuses_stages_run_after_a_failed_holdout() -> None:
    payload = deepcopy(_valid_payload())
    holdout_result = payload["stage_results"][1]
    holdout_result["status"] = "FAIL"
    _reseal_result(holdout_result)

    _assert_refused(payload, "VALIDATION_CASCADE_VIOLATED")


@pytest.mark.parametrize(
    ("field", "value"),
    [
        pytest.param(
            "detected_exposures",
            ["candidate prompt contained a holdout label"],
            id="detected-exposure",
        ),
        pytest.param(
            "similarity_alerts",
            ["candidate output matched hidden answer text"],
            id="similarity-alert",
        ),
    ],
)
def test_g07_treats_leakage_as_invalidation_not_a_score(
    field: str, value: list[str]
) -> None:
    payload = deepcopy(_valid_payload())
    payload["leakage_audit"][field] = value
    _reseal_audit(payload)

    _assert_refused(payload, "HOLDOUT_LEAKAGE_DETECTED")


@pytest.mark.parametrize("status", ["INCONCLUSIVE", "NOT_RUN"])
def test_g07_refuses_an_uncleared_leakage_audit(status: str) -> None:
    payload = deepcopy(_valid_payload())
    payload["leakage_audit"]["status"] = status
    _reseal_audit(payload)

    _assert_refused(payload, "HOLDOUT_LEAKAGE_UNCLEARED")


def test_g07_refuses_pass_audit_with_outstanding_required_actions() -> None:
    payload = deepcopy(_valid_payload())
    payload["leakage_audit"]["required_actions"] = [
        "invalidate and rebuild the evaluation cache"
    ]
    _reseal_audit(payload)

    _assert_refused(payload, "HOLDOUT_LEAKAGE_UNCLEARED")


@pytest.mark.parametrize(
    "status", ["CONDITIONAL", "REJECTED", "NOT_ASSESSED"]
)
def test_g07_refuses_an_unqualified_evaluator(status: str) -> None:
    payload = deepcopy(_valid_payload())
    payload["evaluator_qualification_report"]["qualification_status"] = status
    _reseal_report(payload)

    _assert_refused(payload, "EVALUATOR_UNQUALIFIED")


def test_g07_refuses_report_bound_to_a_different_leakage_audit() -> None:
    payload = deepcopy(_valid_payload())
    payload["evaluator_qualification_report"]["leakage_audit_id"] = "LA-G07-OTHER"
    _reseal_report(payload)

    _assert_refused(payload, "EVALUATOR_QUALIFICATION_MISBOUND")


@pytest.mark.parametrize(
    "uncited_id", [PLAN_ID, HOLDOUT_RESULT_ID, AUDIT_ID, REPORT_ID]
)
def test_g07_refuses_uncited_evidence_before_terminal_spec_gap(
    uncited_id: str,
) -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["evidence_ids"].remove(uncited_id)
    _reseal_gate(payload)

    _assert_refused(payload, "VALIDATION_LEAKAGE_EVIDENCE_UNCITED")


def test_g07_refuses_unsupported_pass_decision() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "VALIDATION_LEAKAGE_PASS_UNSUPPORTED")


def test_g07_leakage_refusal_precedes_failed_cascade_verdict() -> None:
    payload = deepcopy(_valid_payload())
    payload["leakage_audit"]["detected_exposures"] = ["hidden item exposed"]
    _reseal_audit(payload)
    payload["stage_results"][1]["status"] = "FAIL"
    _reseal_result(payload["stage_results"][1])

    _assert_refused(payload, "HOLDOUT_LEAKAGE_DETECTED")


def test_g07_uncited_refusal_precedes_leakage_refusal() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["evidence_ids"].remove(PLAN_ID)
    _reseal_gate(payload)
    payload["leakage_audit"]["detected_exposures"] = ["hidden item exposed"]
    _reseal_audit(payload)

    _assert_refused(payload, "VALIDATION_LEAKAGE_EVIDENCE_UNCITED")


def test_g07_report_binding_refusal_precedes_audit_status_refusal() -> None:
    payload = deepcopy(_valid_payload())
    payload["evaluator_qualification_report"]["leakage_audit_id"] = "LA-G07-OTHER"
    _reseal_report(payload)
    payload["leakage_audit"]["status"] = "INCONCLUSIVE"
    _reseal_audit(payload)

    _assert_refused(payload, "EVALUATOR_QUALIFICATION_MISBOUND")


@pytest.mark.parametrize(
    "missing_key",
    [
        "cascade_plan",
        "stage_results",
        "leakage_audit",
        "evaluator_qualification_report",
    ],
)
def test_g07_absent_evidence_is_incomplete_not_spec_gap(missing_key: str) -> None:
    payload = deepcopy(_valid_payload())
    del payload[missing_key]

    _assert_refused(payload, "VALIDATION_LEAKAGE_INCOMPLETE")
