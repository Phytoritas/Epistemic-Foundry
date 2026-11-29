from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

from epistemic_foundry.effects.v4_e05.promotion_commit_adapter import (
    COMMIT_PROMOTION,
    DESCRIBE,
    NodePromotionCommitTransport,
    PromotionCommitAdapter,
    PromotionCommitTransportError,
    promotion_commit_attempt_id,
    promotion_commit_lease_id,
)
from epistemic_foundry.governance.evolution_authority.cas import (
    validate_commit_operation,
)
from epistemic_foundry.domain.hashing import hash_excluding


def _hash(char: str) -> str:
    return f"sha256:{char * 64}"


def _invocation() -> dict[str, Any]:
    base: dict[str, Any] = {
        "operation_id": "OP-E05-ADAPTER",
        "operation": "commit_promotion",
        "run_id": "RUN-E05-ADAPTER",
        "node_id": "commit_promotion_atomically",
        "attempt": 1,
        "action_intent_id": "AI-E05-ADAPTER",
        "action_intent_hash": _hash("1"),
        "attempt_id": promotion_commit_attempt_id("AI-E05-ADAPTER"),
        "capability_lease_id": promotion_commit_lease_id("AI-E05-ADAPTER"),
        "capability_lease_hash": _hash("2"),
        "fencing_token": 1,
        "principal_id": "AG-E05-INSTALLED-PROMOTION-WORKER",
        "capability": "promotion:commit",
        "resource_scopes": ["db.promotion_decisions/CAND-E05"],
        "promotion_pack_artifact_set_id": "PAS-E05",
        "promotion_pack_hash": _hash("3"),
        "candidate_id": "CAND-E05",
        "expected_candidate_revision": 2,
        "passport_id": "HP-E05",
        "expected_passport_revision": 1,
        "idempotency_key": "KEY-E05-ADAPTER",
        "port_binding_id": "PB-E05-ADAPTER",
        "port_binding_hash": _hash("4"),
    }
    return {**base, "request_hash": hash_excluding(base, "request_hash")}


class _InterruptedTransport:
    def invoke(self, operation: str, payload: object) -> dict[str, Any]:
        if operation == DESCRIBE:
            return {
                "binding_id": "PB-E05-ADAPTER",
                "binding_hash": _hash("4"),
                "authority_principal_id": "SVC-E05-INSTALLED-PROMOTION-AUTHORITY",
                "worker_principal_id": "AG-E05-INSTALLED-PROMOTION-WORKER",
                "contract": "E05_PROMOTION_COMMIT_TRANSPORT_V1",
            }
        if operation == COMMIT_PROMOTION:
            raise PromotionCommitTransportError(
                "PROMOTION_COMMIT_TRANSPORT_OUTCOME_UNKNOWN"
            )
        raise AssertionError(operation)


def test_adapter_maps_a_broken_dispatch_to_a_sealed_unknown_outcome() -> None:
    adapter = PromotionCommitAdapter(_InterruptedTransport())
    invocation = _invocation()
    dispatch = {
        **invocation,
        "authorized_promotion_decision": {"decision_id": "PD-E05"},
        "authorization_dispatch_hash": _hash("5"),
    }

    result = dict(adapter.commit_promotion(dispatch))

    assert result["disposition"] == "OUTCOME_UNKNOWN"
    assert result["lease_use_id"] is None
    assert result["result_hash"] == hash_excluding(result, "result_hash")
    validate_commit_operation(invocation, result)


def test_python_and_kernel_use_the_same_deterministic_attempt_and_lease_ids() -> None:
    assert promotion_commit_attempt_id("AI-COMMIT") == (
        "ATT-PROMOTION-"
        "50a5d85e1ba72eb401e128fa340418c321db5843"
    )
    assert promotion_commit_lease_id("AI-COMMIT") == (
        "CL-PROMOTION-"
        "50a5d85e1ba72eb401e128fa340418c321db5843"
    )


def test_node_transport_describes_the_real_kernel_binding(tmp_path: Path) -> None:
    node = shutil.which("node")
    assert node is not None
    repository = Path(__file__).resolve().parents[2]
    handler = (
        repository
        / "packages"
        / "foundry-kernel"
        / "src"
        / "integrations"
        / "evolution-promotion"
        / "promotion-commit-transport.mjs"
    )
    transport = NodePromotionCommitTransport(
        node_executable=node,
        handler_path=handler,
        database_path=tmp_path / "state.sqlite3",
        artifact_root=tmp_path / "artifacts",
    )

    descriptor = transport.invoke(DESCRIBE, None)

    assert descriptor["contract"] == "E05_PROMOTION_COMMIT_TRANSPORT_V1"
    assert descriptor["binding_id"] == (
        "PB-E05-FOUNDRY-KERNEL-PROMOTION-COMMIT-V1"
    )
