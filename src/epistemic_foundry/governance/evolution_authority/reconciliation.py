"""A05 post-commit reconciliation and G14 completion.

G14 completes only after the committed transaction actually reconciles to its
ledger event, effect receipt, and artifact receipt.  An interrupted dispatch
stays ``OUTCOME_UNKNOWN`` and is resolved by re-asking the port about the same
bound operation identity; it is never retried blindly and never inferred to
have succeeded.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

from collections.abc import Mapping
from datetime import datetime
from typing import Any

from ...contracts import ContractViolation
from ...contracts.validation import validate_artifact
from ...domain.hashing import hash_excluding, sha256_of_payload
from ..promotion import CANONICAL_GATE_IDS
from .cas import require_commit_port, validate_commit_operation
from .errors import EvolutionAuthorityError
from .models import (
    COMMIT_CAPABILITY,
    COMMIT_OPERATION,
    OUTCOME_UNKNOWN,
    RESOLVED_DISPOSITIONS,
    canonical_authorization_dispatch_hash,
)
from .promotion import build_commit_request, derive_promotion_decision
from .registry import schema_enum_token

G14_GATE_ID = CANONICAL_GATE_IDS[14]


#: The only EffectReceipt status that resolves an effect as durably succeeded.
#: A failed, rolled-back, or not-executed effect is a truthful outcome, but it
#: is not a committed promotion and may never complete G14.
_SUCCEEDED_RECEIPT_STATUS = schema_enum_token("effect-receipt", "status", WireToken.SUCCEEDED.value)
#: The only GateDecision status that completes a gate.
_PASSING_GATE_STATUS = schema_enum_token("gate-decision", "status", WireToken.PASS.value)
def _payload(value: Mapping[str, Any], key: str) -> Any:
    if not isinstance(value, Mapping) or key not in value:
        raise EvolutionAuthorityError(
            "NODE_INPUT_INVALID", f"sealed node payload lacks {key}"
        )
    return value[key]


def _artifact(
    payload: Mapping[str, Any],
    *,
    key: str,
    kind: str,
    hash_field: str | None = None,
) -> dict[str, Any]:
    raw = _payload(payload, key)
    if not isinstance(raw, Mapping):
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID", f"{key} must be a {kind} object"
        )
    record = dict(raw)
    try:
        validate_artifact(kind, record)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID", f"{key}: {error}"
        ) from error
    if hash_field is not None and record.get(hash_field) != hash_excluding(
        record, hash_field
    ):
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID", f"{key}.{hash_field} mismatch"
        )
    return record


def _artifact_receipts(payload: Mapping[str, Any]) -> tuple[dict[str, Any], ...]:
    raw = payload.get("artifact_receipts")
    if raw is None and "artifact_receipt" in payload:
        raw = (payload["artifact_receipt"],)
    if isinstance(raw, (str, bytes)) or not isinstance(raw, (list, tuple)) or not raw:
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            "artifact_receipts must contain the complete non-empty commit receipt set",
        )
    receipts: list[dict[str, Any]] = []
    for index, value in enumerate(raw):
        if not isinstance(value, Mapping):
            raise EvolutionAuthorityError(
                "G14_EVIDENCE_INVALID",
                f"artifact_receipts[{index}] must be an ArtifactReceipt object",
            )
        record = dict(value)
        try:
            validate_artifact("artifact-receipt", record)
        except ContractViolation as error:
            raise EvolutionAuthorityError(
                "G14_EVIDENCE_INVALID",
                f"artifact_receipts[{index}]: {error}",
            ) from error
        if record.get("receipt_hash") != hash_excluding(record, "receipt_hash"):
            raise EvolutionAuthorityError(
                "G14_EVIDENCE_INVALID",
                f"artifact_receipts[{index}].receipt_hash mismatch",
            )
        receipts.append(record)
    ids = [str(record["receipt_id"]) for record in receipts]
    if len(ids) != len(set(ids)):
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID", "artifact_receipts contain duplicate receipt IDs"
        )
    return tuple(receipts)


def _instant(value: object, *, label: str) -> datetime:
    try:
        moment = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError as error:
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID", f"{label} must be an absolute RFC 3339 instant"
        ) from error
    if moment.tzinfo is None or moment.tzinfo.utcoffset(moment) is None:
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID", f"{label} must carry an explicit UTC offset"
        )
    return moment


def _build_g14_decision(
    *,
    request: Any,
    promotion_request: Any,
    commit_result: Mapping[str, Any],
    decision: Mapping[str, Any],
    request_intent: Mapping[str, Any],
    commit_intent: Mapping[str, Any],
    lease: Mapping[str, Any],
    passport: Mapping[str, Any],
    event: Mapping[str, Any],
    effect_receipt: Mapping[str, Any],
    artifact_receipts: tuple[Mapping[str, Any], ...],
) -> dict[str, Any]:
    """Build G14 from the exact post-commit transaction evidence."""

    receipt_bindings = [
        {
            "receipt_id": record["receipt_id"],
            "receipt_hash": record["receipt_hash"],
            "artifact_id": record["artifact_id"],
            "content_hash": record["content_hash"],
        }
        for record in artifact_receipts
    ]
    carrier = {
        "operation_id": request.operation_id,
        "request_hash": request.request_hash,
        "authorization_dispatch_hash": commit_result[
            "authorization_dispatch_hash"
        ],
        "request_action_intent_id": request_intent["intent_id"],
        "request_action_intent_hash": request_intent["intent_hash"],
        "commit_action_intent_id": commit_intent["intent_id"],
        "commit_action_intent_hash": commit_intent["intent_hash"],
        "capability_lease_id": lease["lease_id"],
        "capability_lease_hash": lease["lease_hash"],
        "fencing_token": lease["fencing_token"],
        "lease_use_id": commit_result["lease_use_id"],
        "lease_use_hash": commit_result["lease_use_hash"],
        "promotion_decision_id": decision["decision_id"],
        "promotion_decision_hash": decision["decision_hash"],
        "passport_revision_id": commit_result["passport_revision_id"],
        "passport_revision_hash": commit_result["passport_revision_hash"],
        "event_record_id": event["event_id"],
        "event_record_hash": event["event_hash"],
        "effect_receipt_id": effect_receipt["receipt_id"],
        "effect_receipt_hash": effect_receipt["receipt_hash"],
        "artifact_receipts": receipt_bindings,
        "observed_candidate_revision": commit_result[
            "observed_candidate_revision"
        ],
        "committed_candidate_revision": commit_result[
            "committed_candidate_revision"
        ],
        "observed_passport_revision": commit_result[
            "observed_passport_revision"
        ],
        "committed_passport_revision": commit_result[
            "committed_passport_revision"
        ],
    }
    input_hash = sha256_of_payload(carrier)
    evidence_ids = [
        request_intent["intent_id"],
        commit_intent["intent_id"],
        lease["lease_id"],
        commit_result["lease_use_id"],
        decision["decision_id"],
        commit_result["passport_revision_id"],
        event["event_id"],
        effect_receipt["receipt_id"],
        *(record["receipt_id"] for record in artifact_receipts),
    ]
    policy_versions = {
        str(gate.get("policy_version")) for gate in promotion_request.gate_decisions
    }
    if len(policy_versions) != 1 or "" in policy_versions or "None" in policy_versions:
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            "G00-G13 do not bind one explicit policy_version",
        )
    gate: dict[str, Any] = {
        "gate_id": "GD-G14-" + input_hash.split(":", 1)[1][:24],
        "gate_version": "4.0.0",
        "run_id": request.run_id,
        "name": G14_GATE_ID,
        "status": _PASSING_GATE_STATUS,
        "reasons": [
            "atomic promotion transaction and all resolving records reconciled"
        ],
        "evidence_ids": evidence_ids,
        "input_artifact_ids": evidence_ids,
        "policy_bundle_hash": decision["policy_bundle_hash"],
        "decision": _PASSING_GATE_STATUS,
        "blocker_ids": [],
        "waiver_authority": None,
        "waiver_reason": None,
        "evaluated_at": event["occurred_at"],
        "created_at": event["occurred_at"],
        "policy_version": next(iter(policy_versions)),
        "non_waivable": True,
        "evaluator_type": "deterministic",
        "input_hash": input_hash,
    }
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")
    try:
        validate_artifact("gate-decision", gate)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{G14_GATE_ID}: {error}"
        ) from error
    return gate


def resolve_unknown_outcome(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Ask the port to resolve one previously unknown commit operation."""

    request = build_commit_request(payload)
    port = require_commit_port(request.port_binding_id, request.port_binding_hash)
    invocation = request.as_invocation()
    authorized = derive_promotion_decision(payload)
    authorization_hash = canonical_authorization_dispatch_hash(
        invocation, authorized
    )
    identity = {
        **invocation,
        "authorization_dispatch_hash": authorization_hash,
    }
    resolved = port.reconcile_promotion(identity)
    if not isinstance(resolved, Mapping):
        raise EvolutionAuthorityError(
            "COMMIT_RESULT_INVALID", "the commit port must return an object"
        )
    result = dict(resolved)
    for field in ("operation_id", "request_hash", "port_binding_id", "port_binding_hash"):
        if result.get(field) != identity.get(field):
            raise EvolutionAuthorityError(
                "COMMIT_RESULT_UNBOUND",
                f"reconciled result {field} does not resolve the original operation",
            )
    validate_commit_operation(invocation, result)
    if result.get("authorization_dispatch_hash") != authorization_hash:
        raise EvolutionAuthorityError(
            "COMMIT_RESULT_UNBOUND",
            "reconciled result does not resolve the authorized PromotionDecision bytes",
        )
    return result


def reconcile_commit_receipts(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Reconcile the commit's receipts, then emit the G14 GateDecision.

    The EffectReceipt records an effect that was already attempted; it is not a
    precondition of the compare-and-swap.  Completion requires that the receipt,
    ledger event, and artifact receipt all resolve the same committed
    transaction.
    """

    # Ask the trusted adapter what actually happened instead of trusting a
    # commit result carried in this node's payload.  A payload-supplied result
    # is a claim; only the port can answer for the Kernel transaction, so a
    # fabricated COMMITTED can never substitute for an unresolved dispatch.
    request = build_commit_request(payload)
    commit_result = resolve_unknown_outcome(payload)
    disposition = commit_result.get("disposition")
    if disposition == OUTCOME_UNKNOWN:
        raise EvolutionAuthorityError(
            "COMMIT_OUTCOME_UNKNOWN",
            "the commit outcome is unresolved; reconcile the original operation "
            "before completing G14",
        )
    if disposition not in RESOLVED_DISPOSITIONS:
        raise EvolutionAuthorityError(
            "COMMIT_RESULT_INVALID",
            f"unknown commit disposition {disposition!r}",
        )
    validate_commit_operation(request.as_invocation(), commit_result)
    for field, expected in (
        ("operation_id", request.operation_id),
        ("request_hash", request.request_hash),
        ("port_binding_id", request.port_binding_id),
        ("port_binding_hash", request.port_binding_hash),
        ("capability_lease_id", request.capability_lease_id),
        ("fencing_token", request.fencing_token),
        ("observed_candidate_revision", request.expected_candidate_revision),
        ("observed_passport_revision", request.expected_passport_revision),
    ):
        if commit_result.get(field) != expected:
            raise EvolutionAuthorityError(
                "COMMIT_RESULT_UNBOUND",
                f"commit result {field} does not resolve the authorized operation",
            )

    promotion_request = _payload(payload, "promotion_request")
    decision = dict(_payload(payload, "promotion_decision"))
    authorized_decision = derive_promotion_decision(payload)
    if decision != authorized_decision:
        raise EvolutionAuthorityError(
            "PROMOTION_DECISION_INVALID",
            "the reconciled PromotionDecision does not match the sealed G00-G13 "
            "authorization",
        )
    try:
        validate_artifact("promotion-decision", decision)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "PROMOTION_DECISION_INVALID", str(error)
        ) from error
    if decision.get("decision_hash") != hash_excluding(dict(decision), "decision_hash"):
        raise EvolutionAuthorityError(
            "PROMOTION_DECISION_INVALID",
            "PromotionDecision decision_hash mismatch",
        )
    for field, expected in (
        ("promotion_decision_id", decision.get("decision_id")),
        ("promotion_decision_hash", decision.get("decision_hash")),
    ):
        if commit_result.get(field) != expected:
            raise EvolutionAuthorityError(
                "COMMIT_RESULT_UNBOUND",
                f"the committed transaction does not bind {field}",
            )
    if decision.get("candidate_id") != request.candidate_id:
        raise EvolutionAuthorityError(
            "COMMIT_RESULT_UNBOUND",
            "the PromotionDecision targets a different candidate",
        )
    if decision.get("candidate_revision") != request.expected_candidate_revision:
        raise EvolutionAuthorityError(
            "COMMIT_RESULT_UNBOUND",
            "the PromotionDecision targets a different candidate revision",
        )
    if commit_result.get("committed_candidate_revision") != (
        request.expected_candidate_revision + 1
    ):
        raise EvolutionAuthorityError(
            "COMMIT_REVISION_MISMATCH",
            "the promotion transaction must advance the candidate by one revision",
        )
    if commit_result.get("committed_passport_revision") != (
        request.expected_passport_revision + 1
    ):
        raise EvolutionAuthorityError(
            "COMMIT_REVISION_MISMATCH",
            "the promotion transaction must advance the Passport by one revision",
        )

    request_intent = _artifact(
        payload,
        key="request_action_intent",
        kind="action-intent",
        hash_field="intent_hash",
    )
    commit_intent = _artifact(
        payload,
        key="commit_action_intent",
        kind="action-intent",
        hash_field="intent_hash",
    )
    for intent, expected_id, expected_type in (
        (request_intent, decision.get("request_action_intent_id"), "request_promotion"),
        (commit_intent, request.action_intent_id, COMMIT_OPERATION),
    ):
        if (
            intent.get("intent_id") != expected_id
            or intent.get("run_id") != request.run_id
            or intent.get("action_type") != expected_type
            or intent.get("idempotency_key") != request.idempotency_key
        ):
            raise EvolutionAuthorityError(
                "G14_EVIDENCE_INVALID",
                f"ActionIntent {intent.get('intent_id')!r} does not resolve this operation",
            )
    if request_intent.get("intent_hash") != decision.get(
        "request_action_intent_hash"
    ):
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            "request ActionIntent hash does not match the committed decision",
        )
    if commit_intent.get("intent_hash") != request.action_intent_hash:
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            "commit ActionIntent hash does not match the authorized request",
        )
    if commit_intent.get("intent_hash") != decision.get("commit_action_intent_hash"):
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            "commit ActionIntent hash does not match the committed decision",
        )
    if COMMIT_CAPABILITY not in tuple(commit_intent.get("required_capabilities", ())):
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            f"commit ActionIntent does not require {COMMIT_CAPABILITY}",
        )

    lease = _artifact(
        payload,
        key="capability_lease",
        kind="capability-lease",
        hash_field="lease_hash",
    )
    if (
        lease.get("lease_id") != request.capability_lease_id
        or lease.get("lease_hash") != request.capability_lease_hash
        or lease.get("principal_id") != request.principal_id
        or lease.get("fencing_token") != request.fencing_token
        or tuple(lease.get("resource_scopes", ())) != request.resource_scopes
        or COMMIT_CAPABILITY not in tuple(lease.get("capabilities", ()))
        or lease.get("revoked") is not False
    ):
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            "CapabilityLease does not resolve the authorized commit scope",
        )

    passport = _artifact(
        payload, key="passport_revision", kind="hypothesis-passport"
    )
    passport_hash = sha256_of_payload(passport)
    if (
        passport_hash != commit_result.get("passport_revision_hash")
        or passport.get("hypothesis_id") != request.passport_id
        or passport.get("revision") != commit_result.get("committed_passport_revision")
        or passport.get("run_id") != request.run_id
        or passport.get("promotion_level") != decision.get("granted_level")
        or passport.get("attestation_id") != decision.get("attestation_id")
    ):
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            "HypothesisPassport revision does not resolve the committed decision",
        )

    event = _artifact(
        payload, key="event_record", kind="event-record", hash_field="event_hash"
    )
    decision_content_hash = sha256_of_payload(decision)
    if (
        event.get("event_id") != commit_result.get("event_record_id")
        or event.get("event_hash") != commit_result.get("event_record_hash")
        or event.get("run_id") != request.run_id
        or event.get("event_type") != "promotion.committed"
        or event.get("aggregate_id") != request.candidate_id
        or event.get("payload_artifact_id") != decision.get("decision_id")
        or event.get("payload_hash") != decision_content_hash
    ):
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            "EventRecord does not resolve the committed PromotionDecision",
        )
    event_time = _instant(event["occurred_at"], label="event_record.occurred_at")
    if not (
        _instant(lease["issued_at"], label="capability_lease.issued_at")
        <= event_time
        < _instant(lease["expires_at"], label="capability_lease.expires_at")
    ):
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            "the promotion event occurred outside the CapabilityLease validity window",
        )

    receipt = _artifact(
        payload,
        key="effect_receipt",
        kind="effect-receipt",
        hash_field="receipt_hash",
    )
    if receipt.get("reconciliation_required"):
        raise EvolutionAuthorityError(
            "EFFECT_RECEIPT_UNRESOLVED",
            "an unreconciled EffectReceipt cannot complete G14",
        )
    if receipt.get("status") != _SUCCEEDED_RECEIPT_STATUS:
        raise EvolutionAuthorityError(
            "EFFECT_RECEIPT_UNRESOLVED",
            f"an effect with status {receipt.get('status')!r} did not commit a "
            "promotion and cannot complete G14",
        )
    if receipt.get("run_id") != request.run_id:
        raise EvolutionAuthorityError(
            "EFFECT_RECEIPT_INVALID",
            "EffectReceipt belongs to a different run",
        )
    if receipt.get("intent_id") != request.action_intent_id:
        raise EvolutionAuthorityError(
            "EFFECT_RECEIPT_INVALID",
            "EffectReceipt does not resolve the commit ActionIntent",
        )
    if receipt.get("idempotency_key") != request.idempotency_key:
        raise EvolutionAuthorityError(
            "EFFECT_RECEIPT_INVALID",
            "EffectReceipt does not carry the authorized idempotency key",
        )
    if receipt.get("external_operation_id") != request.operation_id:
        raise EvolutionAuthorityError(
            "EFFECT_RECEIPT_INVALID",
            "EffectReceipt does not name the committed operation",
        )
    if receipt.get("receipt_id") != decision.get("effect_receipt_id"):
        raise EvolutionAuthorityError(
            "EFFECT_RECEIPT_INVALID",
            "EffectReceipt does not resolve the committed PromotionDecision",
        )
    if (
        receipt.get("receipt_id") != commit_result.get("effect_receipt_id")
        or receipt.get("receipt_hash") != commit_result.get("effect_receipt_hash")
    ):
        raise EvolutionAuthorityError(
            "EFFECT_RECEIPT_INVALID",
            "EffectReceipt bytes do not match the trusted commit result",
        )
    expected_result_ids = {
        str(decision["decision_id"]),
        str(commit_result["passport_revision_id"]),
    }
    if not expected_result_ids.issubset(
        {str(value) for value in receipt.get("result_artifact_ids", ())}
    ):
        raise EvolutionAuthorityError(
            "EFFECT_RECEIPT_INVALID",
            "EffectReceipt does not enumerate the committed decision and Passport",
        )

    artifact_receipts = _artifact_receipts(payload)
    cited_receipt_ids = tuple(str(value) for value in decision["artifact_receipt_ids"])
    if tuple(str(record["receipt_id"]) for record in artifact_receipts) != cited_receipt_ids:
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            "artifact_receipts are not the exact ordered set reserved by the decision",
        )
    expected_artifacts = {
        str(decision["decision_id"]): decision_content_hash,
        str(commit_result["passport_revision_id"]): str(
            commit_result["passport_revision_hash"]
        ),
    }
    actual_artifacts = {
        str(record["artifact_id"]): str(record["content_hash"])
        for record in artifact_receipts
    }
    result_artifact_bindings = list(commit_result["artifact_receipt_bindings"])
    if [
        {
            "receipt_id": record["receipt_id"],
            "receipt_hash": record["receipt_hash"],
            "artifact_id": record["artifact_id"],
            "content_hash": record["content_hash"],
        }
        for record in artifact_receipts
    ] != result_artifact_bindings:
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            "ArtifactReceipt bytes do not match the trusted commit result",
        )
    if actual_artifacts != expected_artifacts or any(
        record.get("action_intent_id") != request.action_intent_id
        for record in artifact_receipts
    ):
        raise EvolutionAuthorityError(
            "G14_EVIDENCE_INVALID",
            "ArtifactReceipts do not resolve exactly the committed decision and Passport",
        )

    return _build_g14_decision(
        request=request,
        promotion_request=promotion_request,
        commit_result=commit_result,
        decision=decision,
        request_intent=request_intent,
        commit_intent=commit_intent,
        lease=lease,
        passport=passport,
        event=event,
        effect_receipt=receipt,
        artifact_receipts=artifact_receipts,
    )


__all__ = [
    "G14_GATE_ID",
    "reconcile_commit_receipts",
    "resolve_unknown_outcome",
]
