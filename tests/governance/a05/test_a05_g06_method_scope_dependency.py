"""Permanent ordering tests for the partially closed G06 method/scope gate."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

import pytest

from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.domain.hashing import canonical_json, hash_excluding, sha256_hex
from epistemic_foundry.governance.dependency import build_dependency_cluster
from epistemic_foundry.governance.evolution_authority import EvolutionAuthorityError
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.promotion import CANONICAL_GATE_IDS


G06 = CANONICAL_GATE_IDS[6]
RUN_ID = "RUN-G06-1"
REPORT_ID = "MCR-G06-1"
CLUSTER_ID = "EDC-G06-1"
PACK_ID = "EP-G06-1"


def _measurement_report() -> dict[str, Any]:
    measurement = {
        "measurement_id": "MEASUREMENT-G06-1",
        "construct_id": "CONSTRUCT-G06-1",
        "method_id": "METHOD-G06-1",
        "protocol_version": "1.0.0",
        "unit": "dimensionless",
        "timing": "endpoint",
        "calibration_ref": "CAL-G06-1",
    }
    report: dict[str, Any] = {
        "report_id": REPORT_ID,
        "run_id": RUN_ID,
        "left": dict(measurement),
        "right": {**measurement, "measurement_id": "MEASUREMENT-G06-2"},
        "compatibility_status": "DIRECTLY_COMPARABLE",
        "construct_equivalence": "SAME",
        "required_transformations": [],
        "method_threats": [],
        "promotion_ceiling": "NO_RESTRICTION",
        "domain_pack_id": "DOMAIN-PACK-G06-1",
        "domain_pack_version": "1.0.0",
        "reviewer_ref": "REVIEWER-G06-1",
        "reviewed_at": "2026-08-31T00:00:00Z",
    }
    report["report_hash"] = hash_excluding(report, "report_hash")
    validate_artifact("measurement-compatibility-report", report)
    return report


def _dependency_cluster() -> dict[str, Any]:
    return build_dependency_cluster(
        run_id=RUN_ID,
        evidence_ids=["EV-G06-1", "EV-G06-2", "EV-G06-3"],
        dependency_types=["SAME_DATASET"],
        representative_evidence_ids=["EV-G06-1"],
        independence_confidence=0.8,
        rationale="Three analyses share one dataset and count as one unit",
        provenance_refs=["PROV-G06-1"],
        independent_unit_count=1,
        support_count_adjusted=1,
        cluster_id=CLUSTER_ID,
        created_at="2026-08-31T00:00:00Z",
    )


def _declared_types(property_schema: dict[str, Any]) -> set[str]:
    declared = property_schema.get("type")
    if isinstance(declared, str):
        return {declared}
    if isinstance(declared, list):
        return {item for item in declared if isinstance(item, str)}
    return set()


def _scope_vector(*, bounded: bool = True) -> dict[str, Any]:
    properties = nodes.default_registry().document("scope-vector")["properties"]
    scope: dict[str, Any] = {}
    for field, property_schema in properties.items():
        declared_types = _declared_types(property_schema)
        if "object" in declared_types:
            scope[field] = {}
        elif "array" in declared_types:
            scope[field] = []
        else:
            scope[field] = None
    if bounded:
        scope["domain"] = "method-comparison"
        scope["population"] = "registered evidence corpus"
    validate_artifact("scope-vector", scope)
    return scope


def _artifact_receipt(body: dict[str, Any]) -> dict[str, Any]:
    canonical_body = canonical_json(body)
    receipt: dict[str, Any] = {
        "receipt_id": "AR-G06-SCOPE-1",
        "artifact_id": "SCOPE-G06-1",
        "action_intent_id": None,
        "media_type": "application/json",
        "content_hash": sha256_hex(canonical_body),
        "byte_size": len(canonical_body),
        "created_by": {"actor_id": "SVC-G06-TEST", "actor_type": "service"},
        "created_at": "2026-08-31T00:00:00Z",
        "locator": "cas://g06/SCOPE-G06-1",
        "schema_ref": "schemas/scope-vector.schema.json",
        "validation_results": [
            {
                "check": "canonical-validation",
                "status": "PASS",
                "details": "valid ScopeVector body",
            }
        ],
    }
    receipt["receipt_hash"] = hash_excluding(receipt, "receipt_hash")
    validate_artifact("artifact-receipt", receipt)
    return receipt


def _evidence_pack() -> dict[str, Any]:
    pack: dict[str, Any] = {
        "pack_id": PACK_ID,
        "insight_id": "INSIGHT-G06-1",
        "corpus_snapshot_hash": "sha256:" + "1" * 64,
        "supporting_ids": ["EV-G06-1", "EV-G06-2", "EV-G06-3"],
        "counter_ids": [],
        "null_ids": [],
        "boundary_ids": [],
        "method_ids": ["METHOD-G06-1"],
        "alternative_ids": [],
        "dependency_clusters": [[CLUSTER_ID]],
        "unsearched_scopes": [],
        "retrieval_manifest_id": "RM-G06-1",
        "completeness": {
            "support_lane_complete": True,
            "counter_lane_complete": True,
            "null_lane_complete": True,
            "boundary_lane_complete": True,
            "method_lane_complete": True,
            "novelty_lane_complete": True,
        },
        "retrieval_run_id": "RETRIEVAL-G06-1",
        "search_lane_receipt_ids": ["SLR-G06-1"],
        "effective_independent_count": 1.0,
        "bias_risk_register_id": "BRR-G06-1",
        "role_quota_report": {},
        "completeness_certificate_hash": "sha256:" + "2" * 64,
        "stale": False,
    }
    validate_artifact("evidence-pack", pack)
    return pack


def _phase_artifact_set(
    receipts: list[dict[str, Any]], evidence_pack: dict[str, Any]
) -> dict[str, Any]:
    core_kinds, _conditional, phase, status = nodes._phase_e_promotion_pack_contract()
    bodies: dict[str, Any] = {
        "ArtifactReceipts": receipts,
        "EvidencePack": evidence_pack,
    }
    artifacts = []
    for position, kind in enumerate(core_kinds):
        body = bodies.get(kind, {"kind": kind})
        artifacts.append(
            {
                "artifact_id": f"ART-G06-PACK-{position:02d}",
                "kind": kind,
                "schema_ref": f"schemas/g06-{position:02d}.schema.json",
                "content_hash": sha256_hex(canonical_json(body)),
                "receipt_id": f"AR-G06-PACK-{position:02d}",
                "status": status,
            }
        )
    phase_set: dict[str, Any] = {
        "set_id": "PAS-G06-1",
        "session_id": "SESSION-G06-1",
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
    evidence_ids = [REPORT_ID, CLUSTER_ID, PACK_ID]
    gate: dict[str, Any] = {
        "gate_id": "GD-G06-1",
        "gate_version": "4.0.0",
        "run_id": RUN_ID,
        "name": G06,
        "status": "PASS",
        "reasons": ["caller claims method, scope, and dependency checks pass"],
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
    """Return fresh, mutually consistent G06 evidence and phase-E bindings."""
    scope_vector = _scope_vector()
    artifact_receipts = [_artifact_receipt(scope_vector)]
    evidence_pack = _evidence_pack()
    payload = {
        "gate_decision": _gate_decision(),
        "measurement_compatibility_report": _measurement_report(),
        "dependency_clusters": [_dependency_cluster()],
        "evidence_pack": evidence_pack,
        "artifact_receipts": artifact_receipts,
        "scope_vector": scope_vector,
        "phase_artifact_set": _phase_artifact_set(
            artifact_receipts, evidence_pack
        ),
    }
    return deepcopy(payload)


def _reseal_gate(payload: dict[str, Any]) -> None:
    gate = payload["gate_decision"]
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")


def _reseal_report(payload: dict[str, Any]) -> None:
    report = payload["measurement_compatibility_report"]
    report["report_hash"] = hash_excluding(report, "report_hash")


def _reseal_phase_bindings(payload: dict[str, Any]) -> None:
    payload["phase_artifact_set"] = _phase_artifact_set(
        payload["artifact_receipts"], payload["evidence_pack"]
    )


def _reseal_scope_binding(payload: dict[str, Any]) -> None:
    payload["artifact_receipts"] = [_artifact_receipt(payload["scope_vector"])]
    _reseal_phase_bindings(payload)


def _assert_refused(payload: dict[str, Any], code: str) -> EvolutionAuthorityError:
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g06_method_scope_dependency(payload)
    assert caught.value.code == code
    return caught.value


def test_g06_returns_gate_after_method_scope_and_dependency_checks_pass() -> None:
    payload = deepcopy(_valid_payload())

    assert nodes.gate_g06_method_scope_dependency(payload) == payload["gate_decision"]


def test_g06_must_be_non_waivable() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["non_waivable"] = False
    _reseal_gate(payload)

    _assert_refused(payload, "GATE_DECISION_INVALID")


def test_g06_refuses_measurement_report_hash_mismatch() -> None:
    payload = deepcopy(_valid_payload())
    payload["measurement_compatibility_report"]["report_hash"] = (
        "sha256:" + "f" * 64
    )

    _assert_refused(payload, "MEASUREMENT_COMPATIBILITY_REPORT_INVALID")


@pytest.mark.parametrize(
    ("field", "value"),
    [
        pytest.param("compatibility_status", "NOT_COMPARABLE", id="not-comparable"),
        pytest.param("construct_equivalence", "DIFFERENT", id="different-construct"),
        pytest.param("compatibility_status", "UNKNOWN", id="status-unknown"),
        pytest.param("construct_equivalence", "UNKNOWN", id="construct-unknown"),
    ],
)
def test_g06_refuses_incompatible_or_unassessed_measurement_axis(
    field: str, value: str
) -> None:
    payload = deepcopy(_valid_payload())
    payload["measurement_compatibility_report"][field] = value
    _reseal_report(payload)

    _assert_refused(payload, "MEASUREMENT_COMPATIBILITY_REFUSED")


def test_g06_refuses_dependency_cluster_hash_mismatch() -> None:
    payload = deepcopy(_valid_payload())
    payload["dependency_clusters"][0]["cluster_hash"] = "sha256:" + "f" * 64

    _assert_refused(payload, "DEPENDENCY_CLUSTER_INVALID")


def test_g06_refuses_raw_count_inflation_before_terminal_spec_gap() -> None:
    payload = deepcopy(_valid_payload())
    payload["evidence_pack"]["effective_independent_count"] = 3.0
    _reseal_phase_bindings(payload)

    _assert_refused(payload, "DEPENDENCY_CORRECTION_INVALID")


@pytest.mark.parametrize("direction", ["pack-extra", "sealed-extra"])
def test_g06_refuses_unreconciled_dependency_cluster_enumeration(
    direction: str,
) -> None:
    payload = deepcopy(_valid_payload())
    if direction == "pack-extra":
        payload["evidence_pack"]["dependency_clusters"] = [["EDC-G06-MISSING"]]
    else:
        payload["evidence_pack"]["dependency_clusters"] = []
    _reseal_phase_bindings(payload)

    _assert_refused(payload, "DEPENDENCY_CLUSTER_UNRESOLVED")


def test_g06_refuses_evidence_pack_changed_without_phase_binding() -> None:
    payload = deepcopy(_valid_payload())
    payload["evidence_pack"]["unsearched_scopes"] = ["scope-added-after-seal"]

    _assert_refused(payload, "EVIDENCE_PACK_RECEIPT_BINDING_INVALID")


def test_g06_refuses_receipt_list_changed_without_phase_binding() -> None:
    payload = deepcopy(_valid_payload())
    receipt = payload["artifact_receipts"][0]
    receipt["locator"] = "cas://g06/SCOPE-G06-ALTERED"
    receipt["receipt_hash"] = hash_excluding(receipt, "receipt_hash")

    _assert_refused(payload, "METHOD_SCOPE_DEPENDENCY_RECEIPT_BINDING_INVALID")


def test_g06_refuses_schema_derived_unbounded_scope_vector() -> None:
    payload = deepcopy(_valid_payload())
    payload["scope_vector"] = _scope_vector(bounded=False)
    _reseal_scope_binding(payload)

    _assert_refused(payload, "SCOPE_VECTOR_UNBOUNDED")


def test_g06_refuses_scope_vector_changed_without_exact_byte_receipt() -> None:
    payload = deepcopy(_valid_payload())
    payload["scope_vector"]["domain"] = "altered-after-receipt"

    _assert_refused(payload, "SCOPE_VECTOR_RECEIPT_BINDING_INVALID")


@pytest.mark.parametrize("uncited_id", [REPORT_ID, CLUSTER_ID, PACK_ID])
def test_g06_refuses_uncited_evidence_before_terminal_spec_gap(
    uncited_id: str,
) -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["evidence_ids"].remove(uncited_id)
    _reseal_gate(payload)

    _assert_refused(payload, "METHOD_SCOPE_DEPENDENCY_EVIDENCE_UNCITED")


def test_g06_refuses_unsupported_pass_decision() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "METHOD_SCOPE_DEPENDENCY_PASS_UNSUPPORTED")


@pytest.mark.parametrize(
    "missing_key",
    [
        "measurement_compatibility_report",
        "dependency_clusters",
        "evidence_pack",
        "scope_vector",
        "artifact_receipts",
    ],
)
def test_g06_absent_evidence_is_incomplete_not_spec_gap(missing_key: str) -> None:
    payload = deepcopy(_valid_payload())
    del payload[missing_key]

    _assert_refused(payload, "METHOD_SCOPE_DEPENDENCY_INCOMPLETE")


def test_g06_absent_phase_contract_is_spec_gap_not_incomplete() -> None:
    payload = deepcopy(_valid_payload())
    del payload["phase_artifact_set"]

    _assert_refused(payload, "SPEC_GAP")
