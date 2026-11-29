"""Negative coverage for the A05 promotion-commit path.

Every case here was, at some point during review, a way to obtain a promotion
without the authority that is supposed to grant it.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.governance.evolution_authority import cas, promotion, reconciliation
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.evolution_authority.errors import EvolutionAuthorityError
from epistemic_foundry.governance.promotion import (
    CANONICAL_GATE_IDS,
    PROMOTION_ELIGIBILITY_GATE_IDS,
    PromotionRequest,
    promotion_idempotency_key,
)
from epistemic_foundry.domain.hashing import hash_excluding, sha256_of_payload
from epistemic_foundry.governance.evolution_authority.models import (
    canonical_authorization_dispatch_hash,
)


def _hash(char: str) -> str:
    return f"sha256:{char * 64}"


def _sealed_result(result: dict[str, Any]) -> dict[str, Any]:
    """Give a stub result the self-digest a real adapter would carry."""

    sealed = dict(result)
    sealed["result_hash"] = hash_excluding(dict(sealed), "result_hash")
    return sealed


def _request_payload(**overrides: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "operation_id": "OP-A05-TEST",
        "run_id": "RUN-A05-TEST",
        "node_id": "commit_promotion_atomically",
        "attempt": 1,
        "action_intent_id": "AI-COMMIT",
        "action_intent_hash": _hash("1"),
        "attempt_id": "ATT-COMMIT",
        "capability_lease_id": "CL-COMMIT",
        "capability_lease_hash": _hash("2"),
        "fencing_token": 7,
        "principal_id": "AG-Committer",
        "resource_scopes": ["db.promotion_decisions/CAND-1"],
        "promotion_pack_artifact_set_id": "PAS-1",
        "promotion_pack_hash": _hash("3"),
        "candidate_id": "CAND-1",
        "expected_candidate_revision": 4,
        "passport_id": "HP-1",
        "expected_passport_revision": 2,
        "idempotency_key": "KEY-1",
        "port_binding_id": "PB-A05-TEST",
        "port_binding_hash": _hash("4"),
    }
    payload.update(overrides)
    return payload


def _canonical_request_hash(payload: dict[str, Any]) -> str:
    """The hash the runtime seals for this payload, not one we choose."""

    return promotion.build_commit_request(payload).request_hash


def _sealed_request(**overrides: Any) -> PromotionRequest:
    """A structurally complete request whose gate evidence is what decides."""

    fields: dict[str, Any] = {
        "candidate_id": "CAND-1",
        "candidate_revision": 4,
        "current_level": "CANDIDATE",
        "requested_level": "REPLICATED",
        "policy_promotion_ceiling": "REPLICATED",
        "hard_gate_status": "FAIL",
        "fitness_vector_id": "FV-1",
        "phase_e_artifact_set_id": "PAS-1",
        "promotion_pack_artifact_ids": ("ART-1",),
        "promotion_pack_hash": _hash("3"),
        "gate_decision_ids": PROMOTION_ELIGIBILITY_GATE_IDS,
        "artifact_receipt_ids": ("AR-1",),
        "effect_receipt_id": "ER-1",
        "request_action_intent_id": "AI-REQUEST",
        "request_action_intent_hash": _hash("8"),
        "commit_action_intent_id": "AI-COMMIT",
        "commit_action_intent_hash": _hash("1"),
        "policy_bundle_hash": _hash("b"),
        "idempotency_key": "KEY-1",
        "parliament_adjudication_id": "ADJ-1",
        "attestation_id": "ATT-1",
        "replication_status": "REPLICATED",
        "selective_inference_report_id": "SIR-1",
        "gate_decisions": (),
    }
    fields.update(overrides)
    return PromotionRequest(**fields)


class _StubPort:
    """A port that would happily report success if it were ever reached."""

    def __init__(self, result: dict[str, Any] | None = None) -> None:
        self.result = _sealed_result(result or {"disposition": "COMMITTED"})
        self.commit_calls = 0

    def acquire_commit_lease(self, request: Any) -> dict[str, Any]:
        return {}

    def commit_promotion(self, invocation: Any) -> dict[str, Any]:
        self.commit_calls += 1
        return self.result

    def reconcile_promotion(self, identity: Any) -> dict[str, Any]:
        return self.result


def _gate_decisions() -> tuple[dict[str, Any], ...]:
    decisions: list[dict[str, Any]] = []
    for index, gate_id in enumerate(PROMOTION_ELIGIBILITY_GATE_IDS):
        decision: dict[str, Any] = {
            "gate_id": f"GD-{index:02d}",
            "gate_version": "4.0.0",
            "run_id": "RUN-A05-TEST",
            "name": gate_id,
            "status": "PASS",
            "reasons": ["sealed eligibility evidence passed"],
            "evidence_ids": [f"EV-{index:02d}"],
            "input_artifact_ids": [f"ART-{index:02d}"],
            "policy_bundle_hash": _hash("b"),
            "decision": "PASS",
            "blocker_ids": [],
            "waiver_authority": None,
            "waiver_reason": None,
            "evaluated_at": "2026-08-31T00:00:00Z",
            "created_at": "2026-08-31T00:00:00Z",
            "policy_version": "policy-v1",
            "non_waivable": True,
            "evaluator_type": "deterministic",
            "input_hash": _hash("c"),
        }
        decision["decision_hash"] = hash_excluding(decision, "decision_hash")
        decisions.append(decision)
    return tuple(decisions)


def _grantable_request() -> PromotionRequest:
    key = promotion_idempotency_key(
        candidate_id="CAND-1",
        candidate_revision=4,
        requested_level="EMPIRICALLY_TESTED",
        promotion_pack_hash=_hash("3"),
        policy_bundle_hash=_hash("b"),
    )
    return _sealed_request(
        current_level="CANDIDATE",
        requested_level="EMPIRICALLY_TESTED",
        policy_promotion_ceiling="REPLICATED",
        hard_gate_status="PASS",
        idempotency_key=key,
        gate_decision_ids=PROMOTION_ELIGIBILITY_GATE_IDS,
        gate_decisions=_gate_decisions(),
        artifact_receipt_ids=("AR-DECISION", "AR-PASSPORT"),
        replication_status="NOT_RUN",
        replication_result_ids=(),
        conditional_grant_level="VALIDATION_SCREENED",
        grounded_evidence_ids=("CC-1",),
        dependency_cluster_ids=("EDC-1",),
        challenge_survived=True,
        approval_record_ids=("APR-1",),
    )


def _authorized_payload(**overrides: Any) -> dict[str, Any]:
    request = _grantable_request()
    payload = _request_payload(
        idempotency_key=request.idempotency_key,
        promotion_request=request,
        current_level=str(request.current_level),
    )
    payload.update(overrides)
    return payload


def _authorization_hash(payload: Mapping[str, Any]) -> str:
    request = promotion.build_commit_request(payload)
    decision = promotion.derive_promotion_decision(payload)
    return canonical_authorization_dispatch_hash(request.as_invocation(), decision)


class _EchoCommitPort(_StubPort):
    def __init__(self) -> None:
        super().__init__()
        self.last_invocation: dict[str, Any] | None = None
        self.passport_revision: dict[str, Any] | None = None
        self.event_record: dict[str, Any] | None = None
        self.effect_receipt: dict[str, Any] | None = None
        self.artifact_receipts: list[dict[str, Any]] = []

    def commit_promotion(self, invocation: Any) -> dict[str, Any]:
        self.commit_calls += 1
        self.last_invocation = dict(invocation)
        decision = dict(invocation["authorized_promotion_decision"])
        decision_content_hash = sha256_of_payload(decision)
        passport = json.loads(
            (
                Path(__file__).resolve().parents[3]
                / "examples"
                / "sample_passport.json"
            ).read_text(encoding="utf-8")
        )
        passport.update(
            {
                "hypothesis_id": invocation["passport_id"],
                "revision": invocation["expected_passport_revision"] + 1,
                "promotion_level": decision["granted_level"],
                "run_id": invocation["run_id"],
                "attestation_id": decision["attestation_id"],
            }
        )
        event: dict[str, Any] = {
            "event_id": "EV-COMMIT-1",
            "run_id": invocation["run_id"],
            "sequence": 1,
            "event_type": "promotion.committed",
            "aggregate_type": "hypothesis_candidate",
            "aggregate_id": invocation["candidate_id"],
            "actor_id": invocation["principal_id"],
            "payload_artifact_id": decision["decision_id"],
            "payload_hash": decision_content_hash,
            "previous_event_hash": None,
            "occurred_at": "2026-08-31T00:00:02Z",
            "schema_version": "4.0.0",
        }
        event["event_hash"] = hash_excluding(event, "event_hash")
        passport_hash = sha256_of_payload(passport)
        receipt_specs = (
            {
                "artifact_id": decision["decision_id"],
                "receipt_id": decision["artifact_receipt_ids"][0],
                "content_hash": decision_content_hash,
                "schema_ref": "schemas/promotion-decision.schema.json",
            },
            {
                "artifact_id": "HP-1-R3",
                "receipt_id": decision["artifact_receipt_ids"][1],
                "content_hash": passport_hash,
                "schema_ref": "schemas/hypothesis-passport.schema.json",
            },
        )
        receipts: list[dict[str, Any]] = []
        for spec in receipt_specs:
            receipt = _artifact_receipt(spec)
            receipt["action_intent_id"] = invocation["action_intent_id"]
            receipt["receipt_hash"] = hash_excluding(receipt, "receipt_hash")
            receipts.append(receipt)
        effect: dict[str, Any] = {
            "receipt_id": decision["effect_receipt_id"],
            "intent_id": invocation["action_intent_id"],
            "run_id": invocation["run_id"],
            "external_operation_id": invocation["operation_id"],
            "status": "SUCCEEDED",
            "result_artifact_ids": [decision["decision_id"], "HP-1-R3"],
            "error_artifact_ids": [],
            "observed_state_hash": passport_hash,
            "idempotency_key": invocation["idempotency_key"],
            "started_at": "2026-08-31T00:00:01Z",
            "finished_at": "2026-08-31T00:00:03Z",
            "reconciliation_required": False,
        }
        effect["receipt_hash"] = hash_excluding(effect, "receipt_hash")
        self.passport_revision = passport
        self.event_record = event
        self.effect_receipt = effect
        self.artifact_receipts = receipts
        self.result = _sealed_result(
            {
                "disposition": "COMMITTED",
                "operation_id": invocation["operation_id"],
                "request_hash": invocation["request_hash"],
                "authorization_dispatch_hash": invocation[
                    "authorization_dispatch_hash"
                ],
                "port_binding_id": invocation["port_binding_id"],
                "port_binding_hash": invocation["port_binding_hash"],
                "capability_lease_id": invocation["capability_lease_id"],
                "fencing_token": invocation["fencing_token"],
                "lease_use_id": "LU-1",
                "lease_use_hash": _hash("5"),
                "promotion_decision_id": decision["decision_id"],
                "promotion_decision_hash": decision["decision_hash"],
                "passport_revision_id": "HP-1-R3",
                "passport_revision_hash": passport_hash,
                "event_record_id": event["event_id"],
                "event_record_hash": event["event_hash"],
                "effect_receipt_id": effect["receipt_id"],
                "effect_receipt_hash": effect["receipt_hash"],
                "artifact_receipt_bindings": [
                    {
                        "receipt_id": receipt["receipt_id"],
                        "receipt_hash": receipt["receipt_hash"],
                        "artifact_id": receipt["artifact_id"],
                        "content_hash": receipt["content_hash"],
                    }
                    for receipt in receipts
                ],
                "observed_candidate_revision": invocation[
                    "expected_candidate_revision"
                ],
                "committed_candidate_revision": invocation[
                    "expected_candidate_revision"
                ]
                + 1,
                "observed_passport_revision": invocation[
                    "expected_passport_revision"
                ],
                "committed_passport_revision": invocation[
                    "expected_passport_revision"
                ]
                + 1,
            }
        )
        return self.result

    def reconcile_promotion(self, identity: Any) -> dict[str, Any]:
        return self.result


def test_a05_commit_requires_a_registered_operator_port() -> None:
    with pytest.raises(EvolutionAuthorityError) as caught:
        promotion.commit_outcome(
            _request_payload(port_binding_id="PB-NEVER-REGISTERED"),
            decision={"decision_id": "PD-1"},
        )
    assert caught.value.code == "COMMIT_PORT_UNBOUND"


def test_a05_commit_ignores_a_port_supplied_in_the_payload() -> None:
    """A caller who controls node input must not be able to supply the adapter."""

    port = _StubPort()
    with pytest.raises(EvolutionAuthorityError) as caught:
        promotion.commit_outcome(
            _request_payload(port_binding_id="PB-NOT-REGISTERED", commit_port=port),
            decision={"decision_id": "PD-1"},
        )
    assert caught.value.code == "COMMIT_PORT_UNBOUND"
    assert port.commit_calls == 0


def test_a05_failed_g00_g13_eligibility_never_dispatches_the_effect() -> None:
    """A refused pre-commit decision must never reach the Kernel."""

    port = _StubPort()
    cas.register_commit_port("PB-ORDERING", _hash("f"), port)
    with pytest.raises(EvolutionAuthorityError) as caught:
        promotion.commit_promotion_atomically(
            _request_payload(
                port_binding_id="PB-ORDERING",
                port_binding_hash=_hash("f"),
                promotion_request=_sealed_request(),
                current_level="CANDIDATE",
            )
        )
    assert caught.value.code == "PROMOTION_REFUSED"
    assert port.commit_calls == 0


def test_a05_g00_g13_authorization_dispatches_and_binds_kernel_result() -> None:
    port = _EchoCommitPort()
    cas.register_commit_port("PB-G14-CLOSED", _hash("f"), port)
    payload = _authorized_payload(
        port_binding_id="PB-G14-CLOSED",
        port_binding_hash=_hash("f"),
    )

    decision = promotion.commit_promotion_atomically(payload)

    assert decision["decision"] == "CONDITIONAL"
    assert decision["granted_level"] == "VALIDATION_SCREENED"
    assert decision["gate_decision_ids"] == list(PROMOTION_ELIGIBILITY_GATE_IDS)
    assert CANONICAL_GATE_IDS[-1] not in decision["gate_decision_ids"]
    assert port.commit_calls == 1
    assert port.last_invocation is not None
    assert port.last_invocation["authorization_dispatch_hash"] == (
        canonical_authorization_dispatch_hash(
            promotion.build_commit_request(payload).as_invocation(), decision
        )
    )


def _action_intent(
    *, intent_id: str, action_type: str, node_id: str, key: str
) -> dict[str, Any]:
    intent: dict[str, Any] = {
        "intent_id": intent_id,
        "run_id": "RUN-A05-TEST",
        "node_id": node_id,
        "action_type": action_type,
        "target_ref": "CAND-1",
        "arguments_artifact_id": f"ARGS-{intent_id}",
        "arguments_hash": _hash("a"),
        "idempotency_key": key,
        "required_capabilities": (
            ["promotion:commit"] if action_type == "commit_promotion" else ["artifact_write"]
        ),
        "approval_record_ids": ["APR-1"],
        "risk_class": (
            "controlled_effect" if action_type == "commit_promotion" else "bounded_compute"
        ),
        "created_at": "2026-08-31T00:00:00Z",
    }
    intent["intent_hash"] = hash_excluding(intent, "intent_hash")
    return intent


def _g14_commit_payload(*, binding_id: str, binding_hash: str) -> dict[str, Any]:
    request = _grantable_request()
    request_intent = _action_intent(
        intent_id="AI-REQUEST",
        action_type="request_promotion",
        node_id="record_promotion_request_intent",
        key=request.idempotency_key,
    )
    commit_intent = _action_intent(
        intent_id="AI-COMMIT",
        action_type="commit_promotion",
        node_id="commit_promotion_atomically",
        key=request.idempotency_key,
    )
    request = replace(
        request,
        request_action_intent_hash=request_intent["intent_hash"],
        commit_action_intent_hash=commit_intent["intent_hash"],
    )
    lease: dict[str, Any] = {
        "lease_id": "CL-COMMIT",
        "principal_id": "AG-Committer",
        "principal_type": "agent",
        "capabilities": ["promotion:commit"],
        "resource_scopes": ["db.promotion_decisions/CAND-1"],
        "issued_at": "2026-08-31T00:00:01Z",
        "expires_at": "2026-08-31T00:01:00Z",
        "fencing_token": 7,
        "policy_hash": _hash("b"),
        "approval_ids": ["APR-1"],
        "revoked": False,
        "revocation_reason": None,
    }
    lease["lease_hash"] = hash_excluding(lease, "lease_hash")
    return _request_payload(
        idempotency_key=request.idempotency_key,
        promotion_request=request,
        current_level=str(request.current_level),
        port_binding_id=binding_id,
        port_binding_hash=binding_hash,
        action_intent_hash=commit_intent["intent_hash"],
        capability_lease_hash=lease["lease_hash"],
        request_action_intent=request_intent,
        commit_action_intent=commit_intent,
        capability_lease=lease,
    )


def _complete_g14_payload(
    payload: dict[str, Any], port: _EchoCommitPort, decision: Mapping[str, Any]
) -> None:
    assert port.passport_revision is not None
    assert port.event_record is not None
    assert port.effect_receipt is not None
    assert port.artifact_receipts
    payload.update(
        {
            "promotion_decision": dict(decision),
            "passport_revision": port.passport_revision,
            "event_record": port.event_record,
            "effect_receipt": port.effect_receipt,
            "artifact_receipts": port.artifact_receipts,
            # A caller-supplied self-assertion is intentionally ignored; G14 is
            # rebuilt from the authoritative transaction evidence below.
            "gate_decision": {"name": "G14_ATOMIC_PROMOTION_COMMIT", "status": "PASS"},
        }
    )


def test_a05_reconciliation_builds_g14_from_complete_transaction_evidence() -> None:
    port = _EchoCommitPort()
    binding_id = "PB-G14-RECONCILE"
    binding_hash = _hash("d")
    cas.register_commit_port(binding_id, binding_hash, port)
    payload = _g14_commit_payload(binding_id=binding_id, binding_hash=binding_hash)
    decision = promotion.commit_promotion_atomically(payload)
    _complete_g14_payload(payload, port, decision)

    gate = reconciliation.reconcile_commit_receipts(payload)

    validate_artifact("gate-decision", gate)
    assert gate["name"] == "G14_ATOMIC_PROMOTION_COMMIT"
    assert gate["status"] == "PASS"
    assert gate["decision_hash"] == hash_excluding(gate, "decision_hash")
    assert gate != payload["gate_decision"]
    assert decision["decision_id"] in gate["evidence_ids"]
    assert port.result["lease_use_id"] in gate["evidence_ids"]


def test_a05_g14_refuses_event_bytes_not_bound_by_kernel_result() -> None:
    port = _EchoCommitPort()
    binding_id = "PB-G14-EVENT-TAMPER"
    binding_hash = _hash("e")
    cas.register_commit_port(binding_id, binding_hash, port)
    payload = _g14_commit_payload(binding_id=binding_id, binding_hash=binding_hash)
    decision = promotion.commit_promotion_atomically(payload)
    _complete_g14_payload(payload, port, decision)
    payload["event_record"] = {
        **payload["event_record"],
        "aggregate_id": "CAND-OTHER",
    }
    payload["event_record"]["event_hash"] = hash_excluding(
        payload["event_record"], "event_hash"
    )

    with pytest.raises(EvolutionAuthorityError) as caught:
        reconciliation.reconcile_commit_receipts(payload)

    assert caught.value.code == "G14_EVIDENCE_INVALID"


def test_a05_port_binding_hash_must_match_registration() -> None:
    cas.register_commit_port("PB-HASH-CASE", _hash("a"), _StubPort())
    with pytest.raises(EvolutionAuthorityError) as caught:
        cas.require_commit_port("PB-HASH-CASE", _hash("b"))
    assert caught.value.code == "COMMIT_PORT_UNBOUND"


def test_a05_port_binding_cannot_be_rebound() -> None:
    cas.register_commit_port("PB-REBIND", _hash("c"), _StubPort())
    with pytest.raises(EvolutionAuthorityError) as caught:
        cas.register_commit_port("PB-REBIND", _hash("c"), _StubPort())
    assert caught.value.code == "COMMIT_PORT_CONFLICT"


def test_a05_commit_refuses_a_caller_supplied_promotion_decision() -> None:
    """The inflated-ceiling attack: assert PASS and REPLICATED, get a promotion.

    The verdict must be derived from sealed gate evidence, so a schema-valid
    document that simply claims a passing hard gate and the highest ceiling
    cannot become the committed decision.
    """

    forged = {
        "decision_id": "PD-FORGED",
        "candidate_id": "CAND-1",
        "candidate_revision": 4,
        "requested_level": "REPLICATED",
        "granted_level": "REPLICATED",
        "promotion_ceiling": "REPLICATED",
        "hard_gate_status": "PASS",
        "decision": "PROMOTE",
    }
    payload = _request_payload(
        promotion_request=_sealed_request(),
        current_level="CANDIDATE",
        promotion_decision=forged,
    )
    with pytest.raises(EvolutionAuthorityError) as caught:
        promotion.derive_promotion_decision(payload)
    # The refusal must come from the promotion authority, not from a missing
    # input; otherwise this test would pass even if derivation were removed.
    assert caught.value.code in {"PROMOTION_REFUSED", "PROMOTION_DECISION_INVALID"}


def test_a05_derivation_requires_a_sealed_request() -> None:
    """A decision document is never a substitute for sealed gate evidence."""

    with pytest.raises(EvolutionAuthorityError) as caught:
        promotion.derive_promotion_decision(
            _request_payload(promotion_request={"candidate_id": "CAND-1"})
        )
    assert caught.value.code == "NODE_INPUT_INVALID"


@pytest.mark.parametrize(
    "override",
    [
        {"promotion_pack_hash": _hash("9")},
        {"idempotency_key": "KEY-OTHER"},
        {"commit_action_intent_id": "AI-OTHER"},
        {"candidate_revision": 9},
    ],
)
def test_a05_sealed_request_must_describe_the_same_work(override: Any) -> None:
    """Two different requests may not be spliced into one commit.

    Each half would look internally valid, so the mismatch has to be caught
    where the sealed evidence and the operation identity meet.
    """

    payload = _request_payload(
        promotion_request=_sealed_request(**override),
        current_level="CANDIDATE",
    )
    with pytest.raises(EvolutionAuthorityError) as caught:
        promotion.derive_promotion_decision(payload)
    assert caught.value.code == "COMMIT_REQUEST_UNBOUND"


def test_a05_unknown_outcome_is_not_a_completed_commit() -> None:
    cas.register_commit_port(
        "PB-UNKNOWN", _hash("d"), _StubPort({"disposition": "OUTCOME_UNKNOWN"})
    )
    with pytest.raises(EvolutionAuthorityError) as caught:
        reconciliation.reconcile_commit_receipts(
            _authorized_payload(
                port_binding_id="PB-UNKNOWN", port_binding_hash=_hash("d")
            )
        )
    # The stub answers about no particular operation, so identity binding trips
    # first.  Either way the run may not proceed to G14.
    assert caught.value.code == "COMMIT_RESULT_UNBOUND"


def test_a05_unresolved_dispatch_cannot_complete_g14() -> None:
    """An honestly unresolved outcome still refuses completion."""

    payload = _authorized_payload(
        port_binding_id="PB-UNRESOLVED", port_binding_hash=_hash("e")
    )
    unresolved = {
        "disposition": "OUTCOME_UNKNOWN",
        "operation_id": "OP-A05-TEST",
        "request_hash": _canonical_request_hash(payload),
        "port_binding_id": "PB-UNRESOLVED",
        "port_binding_hash": _hash("e"),
        "authorization_dispatch_hash": _authorization_hash(payload),
        "capability_lease_id": "CL-COMMIT",
        "fencing_token": 7,
        "lease_use_id": None,
        "lease_use_hash": None,
        "promotion_decision_id": None,
        "promotion_decision_hash": None,
        "passport_revision_id": None,
        "passport_revision_hash": None,
        "event_record_id": None,
        "event_record_hash": None,
        "effect_receipt_id": None,
        "effect_receipt_hash": None,
        "artifact_receipt_bindings": None,
        "observed_candidate_revision": None,
        "committed_candidate_revision": None,
        "observed_passport_revision": None,
        "committed_passport_revision": None,
    }
    cas.register_commit_port("PB-UNRESOLVED", _hash("e"), _StubPort(unresolved))
    with pytest.raises(EvolutionAuthorityError) as caught:
        reconciliation.reconcile_commit_receipts(payload)
    assert caught.value.code == "COMMIT_OUTCOME_UNKNOWN"


def test_a05_commit_result_must_carry_its_own_digest() -> None:
    """A result edited in transit must not read as the adapter's answer."""

    payload = _authorized_payload(
        port_binding_id="PB-RESULT-DIGEST", port_binding_hash=_hash("7")
    )
    honest = _sealed_result(
        {
            "disposition": "OUTCOME_UNKNOWN",
            "operation_id": "OP-A05-TEST",
            "request_hash": _canonical_request_hash(payload),
            "port_binding_id": "PB-RESULT-DIGEST",
            "port_binding_hash": _hash("7"),
            "authorization_dispatch_hash": _authorization_hash(payload),
            "capability_lease_id": "CL-COMMIT",
            "lease_use_id": None,
            "lease_use_hash": None,
            "promotion_decision_id": None,
            "promotion_decision_hash": None,
            "passport_revision_id": None,
            "passport_revision_hash": None,
            "event_record_id": None,
            "event_record_hash": None,
            "effect_receipt_id": None,
            "effect_receipt_hash": None,
            "artifact_receipt_bindings": None,
            "observed_candidate_revision": None,
            "committed_candidate_revision": None,
            "observed_passport_revision": None,
            "committed_passport_revision": None,
            "fencing_token": 7,
        }
    )
    # Tamper a field the identity comparison does not cover, so the digest is
    # what has to catch it rather than the operation binding.
    tampered = {**honest, "fencing_token": 99}
    port = _StubPort()
    port.result = tampered
    cas.register_commit_port("PB-RESULT-DIGEST", _hash("7"), port)
    with pytest.raises(EvolutionAuthorityError) as caught:
        reconciliation.reconcile_commit_receipts(payload)
    assert caught.value.code == "COMMIT_OPERATION_INVALID"


def test_a05_decision_identity_is_stable_across_retries() -> None:
    """The same promotion must recognize the decision already committed.

    The shared authority mints a random identifier per call.  If a retry kept
    that fresh identifier it would compare it against the one the Kernel
    already stored, disagree, and reject its own successful transaction.
    """

    first = promotion._stable_decision_id("KEY-1")
    assert first == promotion._stable_decision_id("KEY-1")
    assert first != promotion._stable_decision_id("KEY-2")


def test_a05_request_hash_is_sealed_from_the_invocation() -> None:
    """The canonical request hash must cover the request, not echo the caller.

    Idempotent replay compares exactly this value, so a hash the caller merely
    asserts would let one value stand for two different operations.
    """

    payload = _request_payload()
    sealed = promotion.build_commit_request(payload).request_hash
    other = promotion.build_commit_request(
        _request_payload(candidate_id="CAND-OTHER")
    ).request_hash
    assert sealed != other
    # Restating the derived hash is allowed; asserting a different one is not.
    assert promotion.build_commit_request(
        _request_payload(request_hash=sealed)
    ).request_hash == sealed
    with pytest.raises(EvolutionAuthorityError) as caught:
        promotion.build_commit_request(_request_payload(request_hash=_hash("5")))
    assert caught.value.code == "COMMIT_REQUEST_UNBOUND"


def test_a05_authorization_dispatch_hash_binds_request_and_decision() -> None:
    request = promotion.build_commit_request(_request_payload())
    invocation = request.as_invocation()
    authorized = {"decision_id": "PD-1", "decision_hash": _hash("8")}
    sealed = canonical_authorization_dispatch_hash(invocation, authorized)

    assert sealed != canonical_authorization_dispatch_hash(
        invocation, {**authorized, "decision_hash": _hash("9")}
    )
    other_invocation = promotion.build_commit_request(
        _request_payload(candidate_id="CAND-OTHER")
    ).as_invocation()
    assert sealed != canonical_authorization_dispatch_hash(
        other_invocation, authorized
    )


@pytest.fixture(autouse=True)
def _isolate_process_local_port_registries():
    """Restore both trusted-port registries after every test in this module.

    These registries are deliberately process-local production state.  Reaching
    into the module internals here keeps tests independent without adding a
    production-only reset API.
    """

    commit_ports = dict(cas._TRUSTED_PORTS)
    receipt_ports = dict(cas._TRUSTED_RECEIPT_RESOLUTION_PORTS)
    try:
        yield
    finally:
        cas._TRUSTED_PORTS.clear()
        cas._TRUSTED_PORTS.update(commit_ports)
        cas._TRUSTED_RECEIPT_RESOLUTION_PORTS.clear()
        cas._TRUSTED_RECEIPT_RESOLUTION_PORTS.update(receipt_ports)


def _receipt_port_binding_id(test_name: str) -> str:
    return f"PB-RECEIPT-{test_name}"


def _phase_e_pack() -> tuple[dict[str, Any], list[dict[str, Any]]]:
    core_kinds, _conditional, _phase, _status = (
        nodes._phase_e_promotion_pack_contract()
    )
    assert len(core_kinds) == 25, "the real phase-E promotion pack has 25 slots"
    artifacts = [
        {
            "artifact_id": f"ART-{index:02d}",
            "kind": kind,
            "schema_ref": f"schemas/test-{index:02d}.schema.json",
            "content_hash": f"sha256:{index:064x}",
            "receipt_id": f"AR-{index:02d}",
            "status": "VALID",
        }
        for index, kind in enumerate(core_kinds, start=1)
    ]
    pack: dict[str, Any] = {
        "set_id": "PAS-RECEIPT-CLOSURE",
        "session_id": "SESSION-RECEIPT-CLOSURE",
        "phase": "E",
        "required_artifacts": artifacts,
        "optional_artifacts": [],
        "complete": True,
        "missing_kinds": [],
        "validated_at": "2026-08-31T00:00:00Z",
    }
    pack["set_hash"] = hash_excluding(pack, "set_hash")
    return pack, [_artifact_receipt(artifact) for artifact in artifacts]


def _artifact_receipt(artifact: Mapping[str, Any]) -> dict[str, Any]:
    receipt: dict[str, Any] = {
        "receipt_id": artifact["receipt_id"],
        "artifact_id": artifact["artifact_id"],
        "action_intent_id": "AI-RECEIPT-CLOSURE",
        "media_type": "application/json",
        "content_hash": artifact["content_hash"],
        "byte_size": 100,
        "created_by": {"actor_id": "SERVICE-D03", "actor_type": "service"},
        "created_at": "2026-08-31T00:00:00Z",
        "locator": f"cas://{artifact['artifact_id']}",
        "schema_ref": artifact["schema_ref"],
        "validation_results": [
            {"check": "schema", "status": "PASS", "details": "valid"}
        ],
    }
    receipt["receipt_hash"] = hash_excluding(receipt, "receipt_hash")
    return receipt


class _ReceiptPort:
    def __init__(
        self,
        answer: Sequence[Mapping[str, Any]]
        | Callable[[tuple[str, ...]], Sequence[Mapping[str, Any]]],
    ) -> None:
        self.answer = answer
        self.calls: list[tuple[str, ...]] = []

    def resolve_receipts(
        self, receipt_ids: Sequence[str]
    ) -> Sequence[Mapping[str, Any]]:
        requested = tuple(receipt_ids)
        self.calls.append(requested)
        if callable(self.answer):
            return self.answer(requested)
        return self.answer


def _receipt_payload(
    request: pytest.FixtureRequest,
) -> tuple[dict[str, Any], list[dict[str, Any]], str, str]:
    pack, receipts = _phase_e_pack()
    binding_id = _receipt_port_binding_id(request.node.name)
    binding_hash = _hash("a")
    payload = {
        "phase_artifact_set": pack,
        # Put the primary receipt in the middle to exercise both sides of the pack.
        "artifact_receipt": receipts[12],
        "port_binding_id": binding_id,
        "port_binding_hash": binding_hash,
    }
    return payload, receipts, binding_id, binding_hash


def _assert_receipt_invalid(payload: Mapping[str, Any]) -> None:
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.verify_promotion_pack_receipts(payload)
    assert caught.value.code == "ARTIFACT_RECEIPT_INVALID"


def test_a05_receipt_port_verifies_complete_25_entry_closure_and_returns_primary(
    request: pytest.FixtureRequest,
) -> None:
    payload, receipts, binding_id, binding_hash = _receipt_payload(request)
    by_id = {receipt["receipt_id"]: receipt for receipt in receipts}
    port = _ReceiptPort(
        lambda receipt_ids: [by_id[receipt_id] for receipt_id in reversed(receipt_ids)]
    )
    cas.register_receipt_resolution_port(binding_id, binding_hash, port)

    verified = nodes.verify_promotion_pack_receipts(payload)

    expected_ids = [receipt["receipt_id"] for receipt in receipts]
    assert verified == receipts[12]
    validate_artifact("artifact-receipt", verified)
    assert port.calls == [
        tuple(receipt_id for receipt_id in expected_ids if receipt_id != "AR-13")
    ]


def test_a05_payload_artifact_receipt_bodies_are_not_authority(
    request: pytest.FixtureRequest,
) -> None:
    payload, receipts, _binding_id, _binding_hash = _receipt_payload(request)
    payload["artifact_receipts"] = [
        receipt
        for receipt in receipts
        if receipt["receipt_id"] != payload["artifact_receipt"]["receipt_id"]
    ]

    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.verify_promotion_pack_receipts(payload)
    assert caught.value.code == "SPEC_GAP"


def test_a05_multi_entry_receipt_closure_requires_registered_port(
    request: pytest.FixtureRequest,
) -> None:
    payload, _receipts, _binding_id, _binding_hash = _receipt_payload(request)

    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.verify_promotion_pack_receipts(payload)
    assert caught.value.code == "SPEC_GAP"


def test_a05_receipt_port_binding_hash_must_match_registration(
    request: pytest.FixtureRequest,
) -> None:
    payload, receipts, binding_id, binding_hash = _receipt_payload(request)
    unresolved = [receipt for receipt in receipts if receipt["receipt_id"] != "AR-13"]
    cas.register_receipt_resolution_port(
        binding_id, binding_hash, _ReceiptPort(unresolved)
    )
    payload["port_binding_hash"] = _hash("b")

    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.verify_promotion_pack_receipts(payload)
    assert caught.value.code == "SPEC_GAP"


def test_a05_commit_port_binding_cannot_resolve_receipts(
    request: pytest.FixtureRequest,
) -> None:
    payload, _receipts, binding_id, binding_hash = _receipt_payload(request)
    commit_port = _StubPort()
    cas.register_commit_port(binding_id, binding_hash, commit_port)

    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.verify_promotion_pack_receipts(payload)
    assert caught.value.code == "SPEC_GAP"
    assert commit_port.commit_calls == 0


def test_a05_receipt_port_refuses_mismatched_receipt_hash(
    request: pytest.FixtureRequest,
) -> None:
    payload, receipts, binding_id, binding_hash = _receipt_payload(request)
    tampered = [dict(receipt) for receipt in receipts if receipt["receipt_id"] != "AR-13"]
    tampered[0]["byte_size"] += 1
    cas.register_receipt_resolution_port(binding_id, binding_hash, _ReceiptPort(tampered))

    _assert_receipt_invalid(payload)


def test_a05_receipt_port_refuses_schema_invalid_receipt(
    request: pytest.FixtureRequest,
) -> None:
    payload, receipts, binding_id, binding_hash = _receipt_payload(request)
    invalid = [dict(receipt) for receipt in receipts if receipt["receipt_id"] != "AR-13"]
    invalid[0]["byte_size"] = -1
    invalid[0]["receipt_hash"] = hash_excluding(invalid[0], "receipt_hash")
    cas.register_receipt_resolution_port(binding_id, binding_hash, _ReceiptPort(invalid))

    _assert_receipt_invalid(payload)


def test_a05_receipt_port_refuses_exact_binding_mismatch_from_trusted_port(
    request: pytest.FixtureRequest,
) -> None:
    payload, receipts, binding_id, binding_hash = _receipt_payload(request)
    mismatched = [
        dict(receipt) for receipt in receipts if receipt["receipt_id"] != "AR-13"
    ]
    mismatched[0]["artifact_id"] = "ART-WRONG"
    mismatched[0]["receipt_hash"] = hash_excluding(
        mismatched[0], "receipt_hash"
    )
    cas.register_receipt_resolution_port(
        binding_id, binding_hash, _ReceiptPort(mismatched)
    )

    _assert_receipt_invalid(payload)


def test_a05_receipt_port_refuses_one_too_few_receipts(
    request: pytest.FixtureRequest,
) -> None:
    payload, receipts, binding_id, binding_hash = _receipt_payload(request)
    incomplete = [
        receipt for receipt in receipts if receipt["receipt_id"] not in {"AR-13", "AR-25"}
    ]
    cas.register_receipt_resolution_port(
        binding_id, binding_hash, _ReceiptPort(incomplete)
    )

    _assert_receipt_invalid(payload)


def test_a05_receipt_port_refuses_unrequested_extra_receipt(
    request: pytest.FixtureRequest,
) -> None:
    payload, receipts, binding_id, binding_hash = _receipt_payload(request)
    unresolved = [receipt for receipt in receipts if receipt["receipt_id"] != "AR-13"]
    extra_artifact = {
        "artifact_id": "ART-EXTRA",
        "receipt_id": "AR-EXTRA",
        "content_hash": _hash("e"),
        "schema_ref": "schemas/extra.schema.json",
    }
    cas.register_receipt_resolution_port(
        binding_id,
        binding_hash,
        _ReceiptPort([*unresolved, _artifact_receipt(extra_artifact)]),
    )

    _assert_receipt_invalid(payload)


def test_a05_receipt_port_refuses_duplicate_receipt(
    request: pytest.FixtureRequest,
) -> None:
    payload, receipts, binding_id, binding_hash = _receipt_payload(request)
    unresolved = [receipt for receipt in receipts if receipt["receipt_id"] != "AR-13"]
    cas.register_receipt_resolution_port(
        binding_id,
        binding_hash,
        _ReceiptPort([*unresolved, unresolved[0]]),
    )

    _assert_receipt_invalid(payload)


def test_a05_single_entry_receipt_pack_still_needs_no_port(monkeypatch) -> None:
    artifact = {
        "artifact_id": "ART-SINGLE",
        "kind": "EvolutionRunSpec",
        "schema_ref": "schemas/evolution-run-spec.schema.json",
        "content_hash": _hash("c"),
        "receipt_id": "AR-SINGLE",
        "status": "VALID",
    }
    pack: dict[str, Any] = {
        "set_id": "PAS-SINGLE",
        "session_id": "SESSION-SINGLE",
        "phase": "E",
        "required_artifacts": [artifact],
        "optional_artifacts": [],
        "complete": True,
        "missing_kinds": [],
        "validated_at": "2026-08-31T00:00:00Z",
    }
    pack["set_hash"] = hash_excluding(pack, "set_hash")
    receipt = _artifact_receipt(artifact)
    monkeypatch.setattr(
        nodes,
        "_phase_e_promotion_pack_contract",
        lambda: (("EvolutionRunSpec",), frozenset(), "E", "VALID"),
    )

    verified = nodes.verify_promotion_pack_receipts(
        {"phase_artifact_set": pack, "artifact_receipt": receipt}
    )

    assert verified["receipt_id"] == "AR-SINGLE"
    assert verified == receipt
    validate_artifact("artifact-receipt", verified)
