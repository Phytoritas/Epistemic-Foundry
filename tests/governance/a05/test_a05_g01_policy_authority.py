"""Permanent positive, refusal, and ordering tests for the closed G01 gate."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

import pytest

from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.domain.hashing import hash_excluding
from epistemic_foundry.governance.evolution_authority import EvolutionAuthorityError
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.promotion import CANONICAL_GATE_IDS


G01 = CANONICAL_GATE_IDS[1]
POLICY_BUNDLE_ID = "PB-G01-1"
LEASE_ID = "CL-G01-1"
APPROVER_ID = "POLICY-APPROVER-G01"
PHASE_SET_ID = "PAS-G01-1"
CANDIDATE_ARTIFACT_ID = "HG-G01-1"
LINEAGE_ARTIFACT_ID = "CLIN-G01-1"
CANDIDATE_RECEIPT_ID = "AR-G01-CANDIDATE"
LINEAGE_RECEIPT_ID = "AR-G01-LINEAGE"
CANDIDATE_AUTHOR_ID = "AG-CANDIDATE-AUTHOR-G01"
LINEAGE_AUTHOR_ID = "AG-LINEAGE-AUTHOR-G01"
CANDIDATE_CONTENT_HASH = "sha256:" + "7" * 64
LINEAGE_CONTENT_HASH = "sha256:" + "8" * 64


def _policy_bundle() -> dict[str, Any]:
    bundle: dict[str, Any] = {
        "policy_bundle_id": POLICY_BUNDLE_ID,
        "version": "4.0.0",
        "capability_policy_ref": "policies/capability.yaml",
        "retrieval_policy_ref": "policies/retrieval.yaml",
        "model_policy_ref": "policies/model.yaml",
        "data_governance_policy_ref": "policies/data-governance.yaml",
        "security_policy_ref": "policies/security.yaml",
        "retention_policy_ref": "policies/retention.yaml",
        "non_waivable_gate_ids": list(CANONICAL_GATE_IDS),
        "artifact_hashes": {
            "policies/capability.yaml": "sha256:" + "1" * 64,
        },
        "approved_by": APPROVER_ID,
        "approved_at": "2026-08-31T00:00:00Z",
    }
    bundle["bundle_hash"] = hash_excluding(bundle, "bundle_hash")
    validate_artifact("policy-bundle", bundle)
    return bundle


def _run_spec() -> dict[str, Any]:
    run_spec: dict[str, Any] = {
        "run_id": "RUN-G01-1",
        "run_type": "evaluate",
        "input_artifact_ids": [POLICY_BUNDLE_ID, PHASE_SET_ID],
        "corpus_snapshot_hash": "sha256:" + "2" * 64,
        "ontology_version": "4.0.0",
        "workflow_id": "evolution_promotion",
        "workflow_version": "4.0.0",
        "model_policy_version": "4.0.0",
        "allowed_capabilities": ["artifact_read", "artifact_write"],
        "budget": {
            "max_tokens": 10_000,
            "max_cost_usd": 10.0,
            "max_wall_seconds": 600,
            "max_concurrency": 2,
        },
        "approval_policy": "high_risk_only",
        "created_at": "2026-08-31T00:00:00Z",
        "schema_bundle_version": "4.0.0",
        "policy_bundle_id": POLICY_BUNDLE_ID,
        "domain_pack_refs": [],
        "security_profile_version": "4.0.0",
        "expected_node_ids": [G01],
        "convergence_policy": {
            "loop_contract_ids": [],
            "default_max_iterations": 1,
            "nonconvergence_action": "BLOCK",
        },
        "retention_policy_version": "4.0.0",
    }
    run_spec["run_hash"] = hash_excluding(run_spec, "run_hash")
    validate_artifact("run-spec", run_spec)
    return run_spec


def _capability_lease(policy_hash: str) -> dict[str, Any]:
    lease: dict[str, Any] = {
        "lease_id": LEASE_ID,
        "principal_id": "SERVICE-G01",
        "principal_type": "service",
        "capabilities": ["artifact_read", "artifact_write"],
        "resource_scopes": ["workspace:G01"],
        "issued_at": "2026-08-31T00:00:00Z",
        "expires_at": "2026-08-31T01:00:00Z",
        "fencing_token": 7,
        "policy_hash": policy_hash,
        "approval_ids": [],
        "revoked": False,
        "revocation_reason": None,
    }
    lease["lease_hash"] = hash_excluding(lease, "lease_hash")
    validate_artifact("capability-lease", lease)
    return lease


def _artifact_receipt(
    *,
    artifact_id: str,
    receipt_id: str,
    content_hash: str,
    actor_id: str,
    schema_ref: str,
) -> dict[str, Any]:
    receipt: dict[str, Any] = {
        "receipt_id": receipt_id,
        "artifact_id": artifact_id,
        "action_intent_id": None,
        "media_type": "application/json",
        "content_hash": content_hash,
        "byte_size": 256,
        "created_by": {"actor_id": actor_id, "actor_type": "agent"},
        "created_at": "2026-08-31T00:00:00Z",
        "locator": f"artifacts/{artifact_id}",
        "schema_ref": schema_ref,
        "validation_results": [
            {
                "check": "json_schema",
                "status": "PASS",
                "details": "Validated against the canonical schema.",
            }
        ],
    }
    receipt["receipt_hash"] = hash_excluding(receipt, "receipt_hash")
    validate_artifact("artifact-receipt", receipt)
    return receipt


def _phase_artifact_set() -> dict[str, Any]:
    phase_set: dict[str, Any] = {
        "set_id": PHASE_SET_ID,
        "session_id": "SESSION-G01-1",
        "phase": "E",
        "required_artifacts": [
            {
                "artifact_id": CANDIDATE_ARTIFACT_ID,
                "kind": "CandidateGenome",
                "schema_ref": "hypothesis-genome.schema.json",
                "content_hash": CANDIDATE_CONTENT_HASH,
                "receipt_id": CANDIDATE_RECEIPT_ID,
                "status": "VALID",
            },
            {
                "artifact_id": LINEAGE_ARTIFACT_ID,
                "kind": "CandidateLineage",
                "schema_ref": "candidate-lineage.schema.json",
                "content_hash": LINEAGE_CONTENT_HASH,
                "receipt_id": LINEAGE_RECEIPT_ID,
                "status": "VALID",
            },
        ],
        "optional_artifacts": [],
        "complete": True,
        "missing_kinds": [],
        "validated_at": "2026-08-31T00:00:00Z",
    }
    phase_set["set_hash"] = hash_excluding(phase_set, "set_hash")
    validate_artifact("phase-artifact-set", phase_set)
    return phase_set


def _gate_decision(policy_hash: str) -> dict[str, Any]:
    evidence_ids = [
        POLICY_BUNDLE_ID,
        LEASE_ID,
        PHASE_SET_ID,
        CANDIDATE_RECEIPT_ID,
        LINEAGE_RECEIPT_ID,
    ]
    gate: dict[str, Any] = {
        "gate_id": "GD-G01-1",
        "gate_version": "4.0.0",
        "run_id": "RUN-G01-1",
        "name": G01,
        "status": "PASS",
        "reasons": ["caller claims policy authority checks pass"],
        "evidence_ids": list(evidence_ids),
        "input_artifact_ids": list(evidence_ids),
        "policy_bundle_hash": policy_hash,
        "decision": "PASS",
        "blocker_ids": [],
        "waiver_authority": None,
        "waiver_reason": None,
        "evaluated_at": "2026-08-31T00:01:00Z",
        "created_at": "2026-08-31T00:01:00Z",
        "policy_version": "4.0.0",
        "non_waivable": True,
        "evaluator_type": "deterministic",
        "input_hash": "sha256:" + "3" * 64,
    }
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")
    validate_artifact("gate-decision", gate)
    return gate


def _valid_payload() -> dict[str, Any]:
    """Return fresh, mutually bound G01 evidence with sealed bodies."""
    bundle = _policy_bundle()
    artifact_receipts = [
        _artifact_receipt(
            artifact_id=CANDIDATE_ARTIFACT_ID,
            receipt_id=CANDIDATE_RECEIPT_ID,
            content_hash=CANDIDATE_CONTENT_HASH,
            actor_id=CANDIDATE_AUTHOR_ID,
            schema_ref="hypothesis-genome.schema.json",
        ),
        _artifact_receipt(
            artifact_id=LINEAGE_ARTIFACT_ID,
            receipt_id=LINEAGE_RECEIPT_ID,
            content_hash=LINEAGE_CONTENT_HASH,
            actor_id=LINEAGE_AUTHOR_ID,
            schema_ref="candidate-lineage.schema.json",
        ),
    ]
    payload = {
        "gate_decision": _gate_decision(bundle["bundle_hash"]),
        "policy_bundle": bundle,
        "run_spec": _run_spec(),
        "capability_lease": _capability_lease(bundle["bundle_hash"]),
        "phase_artifact_set": _phase_artifact_set(),
        "artifact_receipts": artifact_receipts,
    }
    return deepcopy(payload)


def _reseal_gate(payload: dict[str, Any]) -> None:
    gate = payload["gate_decision"]
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")


def _reseal_run_spec(payload: dict[str, Any]) -> None:
    run_spec = payload["run_spec"]
    run_spec["run_hash"] = hash_excluding(run_spec, "run_hash")


def _reseal_lease(payload: dict[str, Any]) -> None:
    lease = payload["capability_lease"]
    lease["lease_hash"] = hash_excluding(lease, "lease_hash")


def _reseal_phase_set(payload: dict[str, Any]) -> None:
    phase_set = payload["phase_artifact_set"]
    phase_set["set_hash"] = hash_excluding(phase_set, "set_hash")


def _reseal_receipt(receipt: dict[str, Any]) -> None:
    receipt["receipt_hash"] = hash_excluding(receipt, "receipt_hash")


def _reseal_policy_binding(payload: dict[str, Any]) -> None:
    bundle = payload["policy_bundle"]
    bundle["bundle_hash"] = hash_excluding(bundle, "bundle_hash")
    payload["gate_decision"]["policy_bundle_hash"] = bundle["bundle_hash"]
    _reseal_gate(payload)
    payload["capability_lease"]["policy_hash"] = bundle["bundle_hash"]
    _reseal_lease(payload)


def _assert_refused(payload: dict[str, Any], code: str) -> EvolutionAuthorityError:
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g01_policy_authority(payload)
    assert caught.value.code == code
    return caught.value


def test_g01_accepts_receipt_bound_independent_policy_authority() -> None:
    payload = _valid_payload()

    assert nodes.gate_g01_policy_authority(payload) == payload["gate_decision"]


@pytest.mark.parametrize("author_id", [CANDIDATE_AUTHOR_ID, LINEAGE_AUTHOR_ID])
def test_g01_refuses_policy_approval_by_a_candidate_author(author_id: str) -> None:
    payload = _valid_payload()
    payload["policy_bundle"]["approved_by"] = author_id
    _reseal_policy_binding(payload)

    _assert_refused(payload, "SELF_APPROVAL_FORBIDDEN")


def test_g01_refuses_a_candidate_receipt_from_a_different_artifact() -> None:
    payload = _valid_payload()
    payload["artifact_receipts"][0]["artifact_id"] = "HG-G01-OTHER"
    _reseal_receipt(payload["artifact_receipts"][0])

    _assert_refused(payload, "POLICY_AUTHORSHIP_UNRESOLVED")


def test_g01_refuses_duplicate_candidate_author_receipts() -> None:
    payload = _valid_payload()
    payload["artifact_receipts"].append(
        deepcopy(payload["artifact_receipts"][0])
    )

    _assert_refused(payload, "ARTIFACT_RECEIPT_INVALID")


def test_g01_refuses_duplicate_candidate_genome_entries() -> None:
    payload = _valid_payload()
    payload["phase_artifact_set"]["required_artifacts"].append(
        deepcopy(payload["phase_artifact_set"]["required_artifacts"][0])
    )
    _reseal_phase_set(payload)

    _assert_refused(payload, "POLICY_AUTHORSHIP_UNRESOLVED")


def test_g01_refuses_a_missing_candidate_lineage_entry() -> None:
    payload = _valid_payload()
    payload["phase_artifact_set"]["required_artifacts"] = [
        payload["phase_artifact_set"]["required_artifacts"][0]
    ]
    _reseal_phase_set(payload)

    _assert_refused(payload, "POLICY_AUTHORSHIP_UNRESOLVED")


def test_g01_refuses_a_phase_set_changed_without_resealing() -> None:
    payload = _valid_payload()
    payload["phase_artifact_set"]["session_id"] = "SESSION-G01-ALTERED"

    _assert_refused(payload, "PHASE_ARTIFACT_SET_INVALID")


def test_g01_refuses_a_receipt_changed_without_resealing() -> None:
    payload = _valid_payload()
    payload["artifact_receipts"][0]["created_by"]["actor_id"] = (
        "AG-CANDIDATE-ALTERED"
    )

    _assert_refused(payload, "ARTIFACT_RECEIPT_INVALID")


def test_g01_refuses_a_receipt_bound_to_a_different_schema() -> None:
    payload = _valid_payload()
    payload["artifact_receipts"][0]["schema_ref"] = (
        "experiment-genome.schema.json"
    )
    _reseal_receipt(payload["artifact_receipts"][0])

    _assert_refused(payload, "POLICY_AUTHORSHIP_UNRESOLVED")


def test_g01_refuses_a_non_export_phase_set() -> None:
    payload = _valid_payload()
    payload["phase_artifact_set"]["phase"] = "G"
    _reseal_phase_set(payload)

    _assert_refused(payload, "PHASE_ARTIFACT_SET_INVALID")


def test_g01_refuses_a_phase_set_not_bound_to_the_run_spec() -> None:
    payload = _valid_payload()
    payload["run_spec"]["input_artifact_ids"].remove(PHASE_SET_ID)
    _reseal_run_spec(payload)

    _assert_refused(payload, "POLICY_AUTHORSHIP_UNRESOLVED")


def test_g01_refuses_a_run_spec_for_a_different_gate_run() -> None:
    payload = _valid_payload()
    payload["run_spec"]["run_id"] = "RUN-G01-OTHER"
    _reseal_run_spec(payload)

    _assert_refused(payload, "RUN_SPEC_MISBOUND")


def test_g01_must_be_non_waivable() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["non_waivable"] = False
    _reseal_gate(payload)

    _assert_refused(payload, "GATE_DECISION_INVALID")


def test_g01_refuses_policy_bundle_omitting_a_canonical_gate() -> None:
    """An omitted gate is how a non-waivable gate silently becomes waivable."""
    payload = _valid_payload()
    payload["policy_bundle"]["non_waivable_gate_ids"].remove(
        "G02_EVALUATOR_HOLDOUT_FIREWALL"
    )
    _reseal_policy_binding(payload)

    _assert_refused(payload, "POLICY_BUNDLE_GATE_SET_INCOMPLETE")


def test_g01_refuses_policy_bundle_naming_an_unregistered_gate() -> None:
    payload = _valid_payload()
    payload["policy_bundle"]["non_waivable_gate_ids"].append("G99_NOT_CANONICAL")
    _reseal_policy_binding(payload)

    _assert_refused(payload, "POLICY_BUNDLE_GATE_SET_INVALID")


def test_g01_refuses_a_revoked_lease_even_when_otherwise_well_formed() -> None:
    """A revoked lease is well-formed otherwise, so it needs its own refusal."""
    payload = _valid_payload()
    payload["capability_lease"]["revoked"] = True
    payload["capability_lease"]["revocation_reason"] = "authority withdrawn"
    _reseal_lease(payload)

    _assert_refused(payload, "CAPABILITY_LEASE_REVOKED")


def test_g01_refuses_lease_capabilities_outside_the_run_spec() -> None:
    payload = _valid_payload()
    payload["capability_lease"]["capabilities"].append("network_access")
    _reseal_lease(payload)

    _assert_refused(payload, "CAPABILITY_LEASE_ESCALATED")


def test_g01_refuses_lease_bound_to_a_different_policy() -> None:
    payload = _valid_payload()
    payload["capability_lease"]["policy_hash"] = "sha256:" + "4" * 64
    _reseal_lease(payload)

    _assert_refused(payload, "CAPABILITY_LEASE_MISBOUND")


def test_g01_refuses_gate_bound_to_a_different_policy_bundle() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["policy_bundle_hash"] = "sha256:" + "5" * 64
    _reseal_gate(payload)

    _assert_refused(payload, "POLICY_BUNDLE_MISBOUND")


def test_g01_refuses_run_spec_naming_a_different_policy_bundle() -> None:
    payload = _valid_payload()
    payload["run_spec"]["policy_bundle_id"] = "PB-G01-OTHER"
    _reseal_run_spec(payload)

    _assert_refused(payload, "POLICY_BUNDLE_MISBOUND")


def test_g01_refuses_gate_policy_version_drift() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["policy_version"] = "4.0.1"
    _reseal_gate(payload)

    _assert_refused(payload, "POLICY_BUNDLE_MISBOUND")


def test_g01_refuses_policy_bundle_altered_without_resealing() -> None:
    payload = _valid_payload()
    payload["policy_bundle"]["approved_by"] = "POLICY-APPROVER-ALTERED"

    _assert_refused(payload, "POLICY_BUNDLE_INVALID")


def test_g01_refuses_run_spec_altered_without_resealing() -> None:
    payload = _valid_payload()
    payload["run_spec"]["ontology_version"] = "4.0.1"

    _assert_refused(payload, "RUN_SPEC_INVALID")


def test_g01_refuses_capability_lease_altered_without_resealing() -> None:
    payload = _valid_payload()
    payload["capability_lease"]["resource_scopes"] = ["workspace:OTHER"]

    _assert_refused(payload, "CAPABILITY_LEASE_INVALID")


def test_g01_refuses_gate_that_does_not_cite_the_policy_bundle() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["evidence_ids"].remove(POLICY_BUNDLE_ID)
    _reseal_gate(payload)

    _assert_refused(payload, "POLICY_AUTHORITY_EVIDENCE_UNCITED")


def test_g01_refuses_gate_that_does_not_cite_the_capability_lease() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["evidence_ids"].remove(LEASE_ID)
    _reseal_gate(payload)

    _assert_refused(payload, "POLICY_AUTHORITY_EVIDENCE_UNCITED")


@pytest.mark.parametrize(
    "uncited_id", [PHASE_SET_ID, CANDIDATE_RECEIPT_ID, LINEAGE_RECEIPT_ID]
)
def test_g01_refuses_uncited_candidate_authorship(uncited_id: str) -> None:
    payload = _valid_payload()
    payload["gate_decision"]["evidence_ids"].remove(uncited_id)
    _reseal_gate(payload)

    _assert_refused(payload, "POLICY_AUTHORITY_EVIDENCE_UNCITED")


def test_g01_refuses_unsupported_pass_decision() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "POLICY_AUTHORITY_PASS_UNSUPPORTED")


def test_g01_absent_policy_bundle_is_incomplete_not_spec_gap() -> None:
    payload = _valid_payload()
    del payload["policy_bundle"]

    _assert_refused(payload, "POLICY_AUTHORITY_INCOMPLETE")


def test_g01_absent_run_spec_is_incomplete_not_spec_gap() -> None:
    payload = _valid_payload()
    del payload["run_spec"]

    _assert_refused(payload, "POLICY_AUTHORITY_INCOMPLETE")


def test_g01_absent_capability_lease_is_incomplete_not_spec_gap() -> None:
    payload = _valid_payload()
    del payload["capability_lease"]

    _assert_refused(payload, "POLICY_AUTHORITY_INCOMPLETE")


def test_g01_absent_phase_artifact_set_is_incomplete_not_spec_gap() -> None:
    payload = _valid_payload()
    del payload["phase_artifact_set"]

    _assert_refused(payload, "POLICY_AUTHORITY_INCOMPLETE")


def test_g01_absent_artifact_receipts_is_incomplete_not_spec_gap() -> None:
    payload = _valid_payload()
    del payload["artifact_receipts"]

    _assert_refused(payload, "POLICY_AUTHORITY_INCOMPLETE")


def test_g01_gate_binding_refusal_precedes_gate_set_refusal() -> None:
    payload = _valid_payload()
    payload["policy_bundle"]["non_waivable_gate_ids"].remove(
        "G02_EVALUATOR_HOLDOUT_FIREWALL"
    )
    _reseal_policy_binding(payload)
    payload["gate_decision"]["policy_bundle_hash"] = "sha256:" + "6" * 64
    _reseal_gate(payload)

    _assert_refused(payload, "POLICY_BUNDLE_MISBOUND")


def test_g01_gate_set_refusal_precedes_lease_revocation() -> None:
    payload = _valid_payload()
    payload["policy_bundle"]["non_waivable_gate_ids"].remove(
        "G02_EVALUATOR_HOLDOUT_FIREWALL"
    )
    _reseal_policy_binding(payload)
    payload["capability_lease"]["revoked"] = True
    payload["capability_lease"]["revocation_reason"] = "authority withdrawn"
    _reseal_lease(payload)

    _assert_refused(payload, "POLICY_BUNDLE_GATE_SET_INCOMPLETE")


def test_g01_lease_revocation_precedes_capability_escalation() -> None:
    payload = _valid_payload()
    payload["capability_lease"]["revoked"] = True
    payload["capability_lease"]["revocation_reason"] = "authority withdrawn"
    payload["capability_lease"]["capabilities"].append("network_access")
    _reseal_lease(payload)

    _assert_refused(payload, "CAPABILITY_LEASE_REVOKED")


def test_g01_citation_refusal_precedes_unsupported_pass_refusal() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["evidence_ids"].remove(POLICY_BUNDLE_ID)
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "POLICY_AUTHORITY_EVIDENCE_UNCITED")
