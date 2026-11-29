"""The A05 provider-neutral trusted runtime ports.

A05 declares what a promotion commit *is*; it never decides that a lease is
authoritative and never persists anything.  The concrete adapter that composes
E02 effects, E03 leases, and the Foundry Kernel lease-protected transaction is
owned by E05 and injected here.  Without a trusted binding this module fails
closed: there is no in-memory fallback committer, because a fabricated commit
would be indistinguishable from a real one to every downstream receipt.

Receipt resolution follows the same operator-bound pattern.  Promotion-pack
receipt bodies come only from an explicitly registered D03 adapter, never from
the node payload whose claims those receipts are meant to verify.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

import re
from collections.abc import Mapping, Sequence
from typing import Any, Final, Protocol, runtime_checkable

from ...contracts import ContractViolation
from ...contracts.validation import validate_artifact
from ...domain.hashing import hash_excluding
from .errors import EvolutionAuthorityError
from .models import (
    COMMIT_CAPABILITY,
    COMMIT_OPERATION,
    COMMIT_DISPOSITIONS,
    OUTCOME_UNKNOWN,
    RESOLVED_DISPOSITIONS,
    PromotionCommitOutcome,
    PromotionCommitRequest,
)

#: Contract kind for the provider-neutral operation binding.  The runtime
#: validates the narrow transport structurally here so every adapter, including
#: a remote Kernel adapter, observes the same fail-closed rules.
COMMIT_OPERATION_KIND = "promotion-commit-operation"

#: Canonical content-hash shape used across the v4 contracts.
_SHA256: Final = re.compile(r"^sha256:[0-9a-f]{64}$")

#: Fields the result must carry for a resolved Kernel transaction.  ``result_hash``
#: is deliberately absent: it is the digest of the answer itself, so an honest
#: "we do not know" is still a hashable record.
_RESOLVED_RESULT_FIELDS = (
    "lease_use_id",
    "lease_use_hash",
    "promotion_decision_id",
    "promotion_decision_hash",
    "passport_revision_id",
    "passport_revision_hash",
    "event_record_id",
    "event_record_hash",
    "effect_receipt_id",
    "effect_receipt_hash",
    "artifact_receipt_bindings",
    "committed_candidate_revision",
    "committed_passport_revision",
)

#: Every answer, including OUTCOME_UNKNOWN, must identify the exact authorized
#: PromotionDecision bytes that were dispatched.  This is separate from
#: request_hash because the request is sealed before the decision is derived.
_AUTHORIZATION_RESULT_FIELD: Final = "authorization_dispatch_hash"

#: Fields every invocation binding must carry before anything is dispatched.
_REQUIRED_INVOCATION_FIELDS: Final = (
    "operation_id",
    "operation",
    "run_id",
    "node_id",
    "attempt",
    "action_intent_id",
    "action_intent_hash",
    "attempt_id",
    "capability_lease_id",
    "capability_lease_hash",
    "fencing_token",
    "principal_id",
    WireToken.LOWER_CAPABILITY.value,
    "resource_scopes",
    "promotion_pack_artifact_set_id",
    "promotion_pack_hash",
    "candidate_id",
    "expected_candidate_revision",
    "passport_id",
    "expected_passport_revision",
    "idempotency_key",
    "port_binding_id",
    "port_binding_hash",
    "request_hash",
)

#: Process-local registry of ports an operator explicitly trusted, keyed by
#: binding ID and pinned to the exact binding hash that was registered.
_TRUSTED_PORTS: dict[str, tuple[str, "PromotionCommitPort"]] = {}
# Receipt resolution has a separate registry so a binding trusted only for
# commit operations can never be resolved as a receipt reader (or vice versa).
_TRUSTED_RECEIPT_RESOLUTION_PORTS: dict[str, tuple[str, "ReceiptResolutionPort"]] = {}


@runtime_checkable
class PromotionCommitPort(Protocol):
    """The three closed operations A05 may ask a trusted adapter to perform."""

    def acquire_commit_lease(
        self, request: Mapping[str, Any]
    ) -> Mapping[str, Any]: ...

    def commit_promotion(
        self, invocation: Mapping[str, Any]
    ) -> Mapping[str, Any]: ...

    def reconcile_promotion(
        self, identity: Mapping[str, Any]
    ) -> Mapping[str, Any]: ...


@runtime_checkable
class ReceiptResolutionPort(Protocol):
    """The one closed D03 operation A05 may use to resolve sealed receipts."""

    def resolve_receipts(
        self, receipt_ids: Sequence[str]
    ) -> Sequence[Mapping[str, Any]]: ...


def register_commit_port(binding_id: str, binding_hash: str, port: object) -> None:
    """Register one E05 adapter under an explicit, stable binding ID.

    Registration is how a deployment states which adapter it trusts.  A payload
    cannot introduce a port, so a caller who controls node input still cannot
    supply the object that decides whether a promotion committed.

    The binding hash is pinned here rather than accepted from node input.  If a
    caller could assert it, the hash would only echo the request instead of
    identifying the adapter that was actually trusted.
    """

    if not isinstance(binding_id, str) or not binding_id.strip():
        raise EvolutionAuthorityError(
            "COMMIT_PORT_INVALID", "a port binding ID must be a non-empty string"
        )
    if not isinstance(binding_hash, str) or not _SHA256.fullmatch(binding_hash):
        raise EvolutionAuthorityError(
            "COMMIT_PORT_INVALID",
            "a port binding hash must be a canonical sha256 digest",
        )
    missing = [
        name
        for name in ("acquire_commit_lease", "commit_promotion", "reconcile_promotion")
        if not callable(getattr(port, name, None))
    ]
    if missing:
        raise EvolutionAuthorityError(
            "COMMIT_PORT_INVALID",
            f"promotion-commit port lacks required operations: {sorted(missing)}",
        )
    existing = _TRUSTED_PORTS.get(binding_id)
    if existing is not None and (existing[0] != binding_hash or existing[1] is not port):
        raise EvolutionAuthorityError(
            "COMMIT_PORT_CONFLICT",
            f"port binding {binding_id!r} is already bound to another adapter",
        )
    _TRUSTED_PORTS[binding_id] = (binding_hash, port)  # type: ignore[assignment]


def require_commit_port(
    binding_id: object, binding_hash: object
) -> PromotionCommitPort:
    """Resolve the registered adapter for one binding, or refuse.

    Both the ID and the hash must match what was registered, so a caller cannot
    point a real binding ID at a different claimed adapter identity.
    """

    if not isinstance(binding_id, str) or not binding_id.strip():
        raise EvolutionAuthorityError(
            "COMMIT_PORT_UNBOUND",
            "the node payload does not name a promotion-commit port binding",
        )
    registered = _TRUSTED_PORTS.get(binding_id)
    if registered is None:
        raise EvolutionAuthorityError(
            "COMMIT_PORT_UNBOUND",
            f"no trusted promotion-commit port is registered as {binding_id!r}; "
            "A05 cannot commit a promotion without the E05 adapter",
        )
    if registered[0] != binding_hash:
        raise EvolutionAuthorityError(
            "COMMIT_PORT_UNBOUND",
            f"port binding {binding_id!r} does not have the claimed identity",
        )
    return registered[1]


def register_receipt_resolution_port(
    binding_id: str, binding_hash: str, port: object
) -> None:
    """Register one D03 receipt reader under an explicit, stable binding ID."""

    if not isinstance(binding_id, str) or not binding_id.strip():
        raise EvolutionAuthorityError(
            "RECEIPT_PORT_INVALID", "a port binding ID must be a non-empty string"
        )
    if not isinstance(binding_hash, str) or not _SHA256.fullmatch(binding_hash):
        raise EvolutionAuthorityError(
            "RECEIPT_PORT_INVALID",
            "a port binding hash must be a canonical sha256 digest",
        )
    if not callable(getattr(port, "resolve_receipts", None)):
        raise EvolutionAuthorityError(
            "RECEIPT_PORT_INVALID",
            "receipt-resolution port lacks required operation: resolve_receipts",
        )
    existing = _TRUSTED_RECEIPT_RESOLUTION_PORTS.get(binding_id)
    if existing is not None and (
        existing[0] != binding_hash or existing[1] is not port
    ):
        raise EvolutionAuthorityError(
            "RECEIPT_PORT_CONFLICT",
            f"port binding {binding_id!r} is already bound to another adapter",
        )
    _TRUSTED_RECEIPT_RESOLUTION_PORTS[binding_id] = (  # type: ignore[assignment]
        binding_hash,
        port,
    )


def require_receipt_resolution_port(
    binding_id: object, binding_hash: object
) -> ReceiptResolutionPort:
    """Resolve the registered D03 receipt reader for one pinned binding."""

    if not isinstance(binding_id, str) or not binding_id.strip():
        raise EvolutionAuthorityError(
            "RECEIPT_PORT_UNBOUND",
            "the node payload does not name a receipt-resolution port binding",
        )
    registered = _TRUSTED_RECEIPT_RESOLUTION_PORTS.get(binding_id)
    if registered is None:
        raise EvolutionAuthorityError(
            "RECEIPT_PORT_UNBOUND",
            f"no trusted receipt-resolution port is registered as {binding_id!r}; "
            "A05 cannot verify the promotion-pack receipt closure without D03",
        )
    if registered[0] != binding_hash:
        raise EvolutionAuthorityError(
            "RECEIPT_PORT_UNBOUND",
            f"port binding {binding_id!r} does not have the claimed identity",
        )
    return registered[1]


def validate_commit_operation(
    invocation: Mapping[str, Any], result: Mapping[str, Any] | None
) -> dict[str, Any]:
    """Structurally validate one operation binding.

    An unknown outcome may not carry any committed record: that is the exact
    difference between "we do not know" and "it committed", and collapsing it
    would let an interrupted dispatch be reported as a promotion.
    """

    record = {
        "invocation": dict(invocation),
        "result": None if result is None else dict(result),
    }
    try:
        validate_artifact(COMMIT_OPERATION_KIND, record)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "COMMIT_OPERATION_INVALID", str(error)
        ) from error
    binding = record["invocation"]
    absent = [field for field in _REQUIRED_INVOCATION_FIELDS if binding.get(field) is None]
    if absent:
        raise EvolutionAuthorityError(
            "COMMIT_OPERATION_INVALID",
            f"the commit invocation lacks required bindings: {sorted(absent)}",
        )
    if binding["operation"] != COMMIT_OPERATION:
        raise EvolutionAuthorityError(
            "COMMIT_OPERATION_INVALID",
            f"only {COMMIT_OPERATION} may be requested",
        )
    if binding[WireToken.LOWER_CAPABILITY.value] != COMMIT_CAPABILITY:
        raise EvolutionAuthorityError(
            "COMMIT_OPERATION_INVALID",
            f"the commit operation requires {COMMIT_CAPABILITY}",
        )
    if record["result"] is None:
        return record
    reported = record["result"]
    disposition = reported.get("disposition")
    if disposition not in COMMIT_DISPOSITIONS:
        raise EvolutionAuthorityError(
            "COMMIT_OPERATION_INVALID",
            f"unknown commit disposition {disposition!r}",
        )
    authorization_hash = reported.get(_AUTHORIZATION_RESULT_FIELD)
    if not isinstance(authorization_hash, str) or not _SHA256.fullmatch(
        authorization_hash
    ):
        raise EvolutionAuthorityError(
            "COMMIT_OPERATION_INVALID",
            "the commit result must bind a canonical authorization_dispatch_hash",
        )
    # Every answer carries its own digest, including an unresolved one, so a
    # result cannot be edited in transit without the change being visible.
    if reported.get("result_hash") != hash_excluding(dict(reported), "result_hash"):
        raise EvolutionAuthorityError(
            "COMMIT_OPERATION_INVALID",
            "the commit result result_hash does not cover the reported result",
        )
    if disposition == OUTCOME_UNKNOWN:
        asserted = [
            field for field in _RESOLVED_RESULT_FIELDS if reported.get(field) is not None
        ]
        if asserted:
            raise EvolutionAuthorityError(
                "COMMIT_OPERATION_INVALID",
                "an unknown outcome cannot assert committed records: "
                f"{sorted(asserted)}",
            )
    else:
        missing = [
            field for field in _RESOLVED_RESULT_FIELDS if reported.get(field) is None
        ]
        if missing:
            raise EvolutionAuthorityError(
                "COMMIT_OPERATION_INVALID",
                f"a {disposition} transaction must resolve: {sorted(missing)}",
            )
        for field in (
            "lease_use_hash",
            "promotion_decision_hash",
            "passport_revision_hash",
            "event_record_hash",
            "effect_receipt_hash",
        ):
            if not isinstance(reported.get(field), str) or not _SHA256.fullmatch(
                str(reported[field])
            ):
                raise EvolutionAuthorityError(
                    "COMMIT_OPERATION_INVALID",
                    f"resolved commit result {field} must be a canonical sha256 digest",
                )
        bindings = reported.get("artifact_receipt_bindings")
        if not isinstance(bindings, list) or not bindings:
            raise EvolutionAuthorityError(
                "COMMIT_OPERATION_INVALID",
                "resolved commit result must bind a non-empty ArtifactReceipt set",
            )
        receipt_ids: list[str] = []
        artifact_ids: list[str] = []
        for index, binding in enumerate(bindings):
            if not isinstance(binding, Mapping) or set(binding) != {
                "receipt_id",
                "receipt_hash",
                "artifact_id",
                "content_hash",
            }:
                raise EvolutionAuthorityError(
                    "COMMIT_OPERATION_INVALID",
                    f"artifact_receipt_bindings[{index}] has an invalid shape",
                )
            for field in ("receipt_id", "artifact_id"):
                if not isinstance(binding.get(field), str) or not str(
                    binding[field]
                ).strip():
                    raise EvolutionAuthorityError(
                        "COMMIT_OPERATION_INVALID",
                        f"artifact_receipt_bindings[{index}].{field} must be non-empty",
                    )
            for field in ("receipt_hash", "content_hash"):
                if not isinstance(binding.get(field), str) or not _SHA256.fullmatch(
                    str(binding[field])
                ):
                    raise EvolutionAuthorityError(
                        "COMMIT_OPERATION_INVALID",
                        f"artifact_receipt_bindings[{index}].{field} must be a canonical digest",
                    )
            receipt_ids.append(str(binding["receipt_id"]))
            artifact_ids.append(str(binding["artifact_id"]))
        if len(receipt_ids) != len(set(receipt_ids)) or len(artifact_ids) != len(
            set(artifact_ids)
        ):
            raise EvolutionAuthorityError(
                "COMMIT_OPERATION_INVALID",
                "artifact receipt result bindings must have unique receipt and artifact IDs",
            )
    return record


def require_commit_outcome(
    request: PromotionCommitRequest,
    reported: Mapping[str, Any],
    *,
    authorization_dispatch_hash: str,
    authorized_promotion_decision: Mapping[str, Any],
) -> PromotionCommitOutcome:
    """Bind a port result to the exact request that authorized it.

    An adapter that answers about a different operation, request, or port
    binding is refused rather than trusted, so a stale or foreign transaction
    can never be reported as this promotion's outcome.
    """

    if not isinstance(reported, Mapping):
        raise EvolutionAuthorityError(
            "COMMIT_RESULT_INVALID", "the commit port must return an object"
        )
    result = dict(reported)
    invocation = request.as_invocation()
    validate_commit_operation(invocation, result)
    for field, expected in (
        ("operation_id", request.operation_id),
        ("request_hash", request.request_hash),
        ("port_binding_id", request.port_binding_id),
        ("port_binding_hash", request.port_binding_hash),
        (_AUTHORIZATION_RESULT_FIELD, authorization_dispatch_hash),
    ):
        if result.get(field) != expected:
            raise EvolutionAuthorityError(
                "COMMIT_RESULT_UNBOUND",
                f"commit result {field} does not resolve the authorized request",
            )
    disposition = str(result["disposition"])
    if disposition != OUTCOME_UNKNOWN:
        if result.get("capability_lease_id") != request.capability_lease_id:
            raise EvolutionAuthorityError(
                "COMMIT_RESULT_UNBOUND",
                "commit result does not resolve the acquired capability lease",
            )
        if result.get("fencing_token") != request.fencing_token:
            raise EvolutionAuthorityError(
                "COMMIT_RESULT_UNBOUND",
                "commit result does not resolve the acquired fencing token",
            )
        if result.get("observed_candidate_revision") != request.expected_candidate_revision:
            raise EvolutionAuthorityError(
                "COMMIT_REVISION_MISMATCH",
                "committed transaction observed a different candidate revision",
            )
        if result.get("observed_passport_revision") != request.expected_passport_revision:
            raise EvolutionAuthorityError(
                "COMMIT_REVISION_MISMATCH",
                "committed transaction observed a different Passport revision",
            )
        if result.get("promotion_decision_id") != authorized_promotion_decision.get(
            "decision_id"
        ) or result.get("promotion_decision_hash") != authorized_promotion_decision.get(
            "decision_hash"
        ):
            raise EvolutionAuthorityError(
                "COMMIT_RESULT_UNBOUND",
                "commit result does not resolve the authorized PromotionDecision",
            )
        if result.get("effect_receipt_id") != authorized_promotion_decision.get(
            "effect_receipt_id"
        ):
            raise EvolutionAuthorityError(
                "COMMIT_RESULT_UNBOUND",
                "commit result does not resolve the reserved EffectReceipt identity",
            )
        bindings = list(result["artifact_receipt_bindings"])
        if [binding["receipt_id"] for binding in bindings] != list(
            authorized_promotion_decision.get("artifact_receipt_ids", ())
        ):
            raise EvolutionAuthorityError(
                "COMMIT_RESULT_UNBOUND",
                "commit result does not resolve the reserved ArtifactReceipt identities",
            )
        artifacts = {
            str(binding["artifact_id"]): str(binding["content_hash"])
            for binding in bindings
        }
        expected_artifact_ids = {
            str(authorized_promotion_decision["decision_id"]),
            str(result["passport_revision_id"]),
        }
        if set(artifacts) != expected_artifact_ids or artifacts[
            str(result["passport_revision_id"])
        ] != str(result["passport_revision_hash"]):
            raise EvolutionAuthorityError(
                "COMMIT_RESULT_UNBOUND",
                "commit result ArtifactReceipts do not bind the exact decision "
                "and Passport artifacts",
            )
    return PromotionCommitOutcome(
        disposition=disposition,
        operation_id=request.operation_id,
        request_hash=request.request_hash,
        authorization_dispatch_hash=authorization_dispatch_hash,
        port_binding_id=request.port_binding_id,
        port_binding_hash=request.port_binding_hash,
        result=result,
    )
