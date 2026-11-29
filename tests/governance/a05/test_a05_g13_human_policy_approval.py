"""Permanent refusal and ordering tests for the closed G13 gate."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

import pytest

from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.domain.hashing import hash_excluding
from epistemic_foundry.governance.evolution_authority import EvolutionAuthorityError
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.promotion import CANONICAL_GATE_IDS


G13 = CANONICAL_GATE_IDS[13]
RUN_ID = "RUN-G13-1"
SUBJECT_ID = "CANDIDATE-G13-1"
APPROVAL_ID = "AR-G13-1"
AUTHORITY_ID = "ACTOR-G13-AUTHORITY"
MAKER_ID = "ACTOR-G13-MAKER"
EXPIRES_AT = "2026-09-30T00:00:00Z"


def _approval_record() -> dict[str, Any]:
    record: dict[str, Any] = {
        "approval_id": APPROVAL_ID,
        "run_id": RUN_ID,
        "subject_id": SUBJECT_ID,
        "approval_type": "high_risk_validation",
        "decision": "APPROVE",
        "authority_id": AUTHORITY_ID,
        "authority_role": "research_director",
        "reason": "Independent director approval for this promotion request",
        "evidence_artifact_ids": ["ART-G13-1"],
        "conditions": ["Approval applies only to the named run and subject"],
        "issued_at": "2026-08-31T00:00:00Z",
        "expires_at": EXPIRES_AT,
    }
    record["record_hash"] = hash_excluding(record, "record_hash")
    validate_artifact("approval-record", record)
    return record


def _gate_decision() -> dict[str, Any]:
    gate: dict[str, Any] = {
        "gate_id": "GD-G13-1",
        "gate_version": "4.0.0",
        "run_id": RUN_ID,
        "name": G13,
        "status": "PASS",
        "reasons": ["caller claims the sealed human approval supports passage"],
        "evidence_ids": [APPROVAL_ID],
        "input_artifact_ids": [APPROVAL_ID],
        "policy_bundle_hash": "sha256:" + "3" * 64,
        "decision": "PASS",
        "blocker_ids": [],
        "waiver_authority": None,
        "waiver_reason": None,
        "evaluated_at": "2026-08-31T00:02:00Z",
        "created_at": "2026-08-31T00:02:00Z",
        "policy_version": "4.0.0",
        "non_waivable": False,
        "evaluator_type": "human",
        "input_hash": "sha256:" + "4" * 64,
    }
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")
    validate_artifact("gate-decision", gate)
    return gate


def _valid_payload() -> dict[str, Any]:
    """Return fresh, mutually consistent G13 evidence with sealed bodies."""
    payload = {
        "gate_decision": _gate_decision(),
        "approval_record": _approval_record(),
        "subject_id": SUBJECT_ID,
        "maker_ids": [MAKER_ID],
    }
    return deepcopy(payload)


def _reseal_record(payload: dict[str, Any]) -> None:
    record = payload["approval_record"]
    record["record_hash"] = hash_excluding(record, "record_hash")


def _reseal_gate(payload: dict[str, Any]) -> None:
    gate = payload["gate_decision"]
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")


def _assert_refused(payload: dict[str, Any], code: str) -> EvolutionAuthorityError:
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g13_human_policy_approval(payload)
    assert caught.value.code == code
    return caught.value


def test_g13_bounded_approval_returns_the_sealed_gate() -> None:
    payload = deepcopy(_valid_payload())

    assert nodes.gate_g13_human_policy_approval(payload) == payload["gate_decision"]


def test_g13_refuses_an_expired_approval_against_sealed_gate_time() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["evaluated_at"] = "2026-10-01T00:00:00Z"
    _reseal_gate(payload)

    _assert_refused(payload, "APPROVAL_RECORD_EXPIRED")


def test_g13_refuses_an_approval_issued_after_sealed_gate_time() -> None:
    payload = deepcopy(_valid_payload())
    payload["approval_record"]["issued_at"] = "2026-09-01T00:00:00Z"
    payload["approval_record"]["expires_at"] = "2026-10-01T00:00:00Z"
    _reseal_record(payload)

    _assert_refused(payload, "APPROVAL_RECORD_NOT_YET_VALID")


def test_g13_refuses_a_non_positive_approval_window() -> None:
    payload = deepcopy(_valid_payload())
    payload["approval_record"]["expires_at"] = payload["approval_record"]["issued_at"]
    _reseal_record(payload)

    _assert_refused(payload, "APPROVAL_RECORD_WINDOW_INVALID")


def test_g13_forbids_a_maker_approving_their_own_promotion() -> None:
    payload = deepcopy(_valid_payload())
    payload["approval_record"]["authority_id"] = MAKER_ID
    _reseal_record(payload)

    _assert_refused(payload, "SELF_APPROVAL_FORBIDDEN")


def test_g13_refuses_a_denial_as_approval() -> None:
    payload = deepcopy(_valid_payload())
    payload["approval_record"]["decision"] = "DENY"
    _reseal_record(payload)

    _assert_refused(payload, "APPROVAL_RECORD_INVALID")


def test_g13_refuses_a_revocation_as_approval() -> None:
    payload = deepcopy(_valid_payload())
    payload["approval_record"]["decision"] = "REVOKE"
    _reseal_record(payload)

    _assert_refused(payload, "APPROVAL_RECORD_INVALID")


def test_g13_refuses_an_expiration_as_approval() -> None:
    payload = deepcopy(_valid_payload())
    payload["approval_record"]["decision"] = "EXPIRE"
    _reseal_record(payload)

    _assert_refused(payload, "APPROVAL_RECORD_INVALID")


def test_g13_refuses_approval_bound_to_a_different_run() -> None:
    payload = deepcopy(_valid_payload())
    payload["approval_record"]["run_id"] = "RUN-G13-OTHER"
    _reseal_record(payload)

    _assert_refused(payload, "APPROVAL_RECORD_MISBOUND")


def test_g13_refuses_approval_bound_to_a_different_subject() -> None:
    payload = deepcopy(_valid_payload())
    payload["approval_record"]["subject_id"] = "CANDIDATE-G13-OTHER"
    _reseal_record(payload)

    _assert_refused(payload, "APPROVAL_RECORD_MISBOUND")


def test_g13_refuses_a_never_expiring_approval() -> None:
    """A never-expiring approval is a standing waiver, not approval of this request."""
    payload = deepcopy(_valid_payload())
    payload["approval_record"]["expires_at"] = None
    _reseal_record(payload)

    _assert_refused(payload, "APPROVAL_RECORD_UNBOUNDED")


def test_g13_refuses_a_gate_that_does_not_cite_the_approval() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["evidence_ids"] = ["ART-G13-UNCITED"]
    _reseal_gate(payload)

    _assert_refused(payload, "HUMAN_POLICY_APPROVAL_EVIDENCE_UNCITED")


def test_g13_refuses_not_required_without_a_policy_rule() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "HUMAN_POLICY_APPROVAL_PASS_UNSUPPORTED")


def test_g13_refuses_an_approval_body_altered_without_resealing() -> None:
    payload = deepcopy(_valid_payload())
    payload["approval_record"]["reason"] = "altered after approval was sealed"

    _assert_refused(payload, "APPROVAL_RECORD_INVALID")


def test_g13_requires_the_subject_under_promotion() -> None:
    payload = deepcopy(_valid_payload())
    del payload["subject_id"]

    _assert_refused(payload, "HUMAN_POLICY_APPROVAL_INCOMPLETE")


def test_g13_requires_an_approval_record_in_the_sealed_payload() -> None:
    payload = deepcopy(_valid_payload())
    del payload["approval_record"]

    _assert_refused(payload, "NODE_INPUT_INVALID")


def test_g13_missing_maker_context_is_incomplete() -> None:
    payload = deepcopy(_valid_payload())
    del payload["maker_ids"]

    error = _assert_refused(payload, "HUMAN_POLICY_APPROVAL_INCOMPLETE")
    message = str(error)
    assert "maker_ids" in message
    assert "expires_at" not in message


def test_g13_self_approval_refusal_precedes_run_binding() -> None:
    payload = deepcopy(_valid_payload())
    payload["approval_record"]["authority_id"] = MAKER_ID
    payload["approval_record"]["run_id"] = "RUN-G13-OTHER"
    _reseal_record(payload)

    _assert_refused(payload, "SELF_APPROVAL_FORBIDDEN")


def test_g13_uncited_refusal_precedes_unbounded_expiry() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["evidence_ids"] = ["ART-G13-UNCITED"]
    _reseal_gate(payload)
    payload["approval_record"]["expires_at"] = None
    _reseal_record(payload)

    _assert_refused(payload, "HUMAN_POLICY_APPROVAL_EVIDENCE_UNCITED")
