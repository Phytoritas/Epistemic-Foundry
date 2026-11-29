"""Permanent security tests for the receipt-bound G05 search coverage gate."""

from __future__ import annotations

from copy import deepcopy
from pathlib import Path
from typing import Any

import pytest
import yaml

from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.domain.hashing import canonical_json, hash_excluding, sha256_hex
from epistemic_foundry.governance.evolution_authority import EvolutionAuthorityError
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.promotion import CANONICAL_GATE_IDS
from epistemic_foundry.retrieval.v4_o05 import (
    canonical_lane_order,
    derive_content_addressed_record_identity,
)
from epistemic_foundry.retrieval.v4_o06 import CERTIFICATE_ID_PREFIX


ROOT = Path(__file__).resolve().parents[3]
G05 = CANONICAL_GATE_IDS[5]
ALL_TRUE_COMPLETENESS = {
    "support_lane_complete": True,
    "counter_lane_complete": True,
    "null_lane_complete": True,
    "boundary_lane_complete": True,
    "method_lane_complete": True,
    "novelty_lane_complete": True,
}


def _seal_certificate(certificate: dict[str, Any]) -> None:
    certificate_id, certificate_hash = derive_content_addressed_record_identity(
        certificate,
        CERTIFICATE_ID_PREFIX,
        "certificate_id",
        "certificate_hash",
    )
    certificate["certificate_id"] = certificate_id
    certificate["certificate_hash"] = certificate_hash


def _certificate() -> dict[str, Any]:
    lanes = list(canonical_lane_order())
    receipt_ids = [f"SLR-G05-{position:02d}" for position in range(len(lanes))]
    certificate: dict[str, Any] = {
        "certificate_id": "pending",
        "run_id": "RUN-G05-1",
        "subject_ref": "INSIGHT-G05-1",
        "query_plan_id": "QP-G05-1",
        "plan_hash": "sha256:" + "1" * 64,
        "work_class": "E5",
        "required_lanes": list(lanes),
        "lane_receipt_ids": receipt_ids,
        "lane_reconciliations": [
            {
                "lane": lane,
                "selected": True,
                "plan_disposition": "SELECTED",
                "receipt_ids": [receipt_id],
                "receipt_states": ["SEARCHED_NONE"],
                "reconciled_state": "SEARCHED_NONE",
                "executed_scope_ids": ["SCOPE-G05-SEARCHED"],
                "unsearched_scope_ids": [],
            }
            for lane, receipt_id in zip(lanes, receipt_ids, strict=True)
        ],
        "completed_lanes": list(lanes),
        "partial_lanes": [],
        "blocked_lanes": [],
        "failed_lanes": [],
        "unsearched_lanes": [],
        "searched_scope": ["SCOPE-G05-SEARCHED"],
        "unsearched_scope": [],
        "completion_state": "PASS",
        "absence_claim_ceiling": "EXTERNAL_CONDITIONAL",
        "novelty_claim_ceiling": "CORPUS_NOVEL_ONLY",
        "known_failures": [],
        "generated_at": "2026-08-31T00:00:00Z",
        "certificate_hash": "sha256:" + "0" * 64,
    }
    _seal_certificate(certificate)
    validate_artifact("search-completeness-certificate", certificate)
    return certificate


def _evidence_pack(certificate: dict[str, Any]) -> dict[str, Any]:
    pack = {
        "pack_id": "EP-G05-1",
        "insight_id": certificate["subject_ref"],
        "corpus_snapshot_hash": "sha256:" + "2" * 64,
        "supporting_ids": ["EVIDENCE-SUPPORT-1", "EVIDENCE-SUPPORT-2"],
        "counter_ids": ["EVIDENCE-COUNTER-1"],
        "null_ids": [],
        "boundary_ids": ["EVIDENCE-BOUNDARY-1"],
        "method_ids": ["EVIDENCE-METHOD-1"],
        "alternative_ids": [],
        "dependency_clusters": [],
        "unsearched_scopes": list(certificate["unsearched_scope"]),
        "retrieval_manifest_id": "RM-G05-1",
        "completeness": dict(ALL_TRUE_COMPLETENESS),
        "retrieval_run_id": certificate["run_id"],
        "search_lane_receipt_ids": list(certificate["lane_receipt_ids"]),
        "effective_independent_count": 2.0,
        "bias_risk_register_id": "BRR-G05-1",
        "role_quota_report": {},
        "completeness_certificate_hash": certificate["certificate_hash"],
        "stale": False,
    }
    validate_artifact("evidence-pack", pack)
    return pack


def _phase_artifact_set(evidence_pack: dict[str, Any]) -> dict[str, Any]:
    core_kinds, _conditional, phase, status = nodes._phase_e_promotion_pack_contract()
    artifacts = []
    for position, kind in enumerate(core_kinds):
        artifacts.append(
            {
                "artifact_id": f"ART-G05-{position:02d}",
                "kind": kind,
                "schema_ref": f"schemas/g05-{position:02d}.schema.json",
                "content_hash": (
                    sha256_hex(canonical_json(evidence_pack))
                    if kind == "EvidencePack"
                    else sha256_hex(canonical_json({"kind": kind}))
                ),
                "receipt_id": f"AR-G05-{position:02d}",
                "status": status,
            }
        )
    phase_set: dict[str, Any] = {
        "set_id": "PAS-G05-1",
        "session_id": "SESSION-G05-1",
        "phase": phase,
        "required_artifacts": artifacts,
        "optional_artifacts": [],
        "complete": True,
        "missing_kinds": [],
        "validated_at": "2026-08-31T00:00:00Z",
    }
    phase_set["set_hash"] = hash_excluding(phase_set, "set_hash")
    return phase_set


def _gate_decision(certificate: dict[str, Any], pack: dict[str, Any]) -> dict[str, Any]:
    gate: dict[str, Any] = {
        "gate_id": "GD-G05-1",
        "gate_version": "4.0.0",
        "run_id": certificate["run_id"],
        "name": G05,
        "status": "PASS",
        "reasons": ["caller claims the search evidence is complete"],
        "evidence_ids": [pack["pack_id"], certificate["certificate_id"]],
        "input_artifact_ids": [pack["pack_id"], certificate["certificate_id"]],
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
    return gate


def _valid_payload() -> dict[str, Any]:
    certificate = _certificate()
    pack = _evidence_pack(certificate)
    return {
        "search_completeness_certificate": certificate,
        "evidence_pack": pack,
        "phase_artifact_set": _phase_artifact_set(pack),
        "gate_decision": _gate_decision(certificate, pack),
    }


def _evidence_pack_entry(payload: dict[str, Any]) -> dict[str, Any]:
    return next(
        artifact
        for artifact in payload["phase_artifact_set"]["required_artifacts"]
        if artifact["kind"] == "EvidencePack"
    )


def _reseal_pack(payload: dict[str, Any]) -> None:
    _evidence_pack_entry(payload)["content_hash"] = sha256_hex(
        canonical_json(payload["evidence_pack"])
    )
    phase_set = payload["phase_artifact_set"]
    phase_set["set_hash"] = hash_excluding(phase_set, "set_hash")


def _reseal_gate(payload: dict[str, Any]) -> None:
    gate = payload["gate_decision"]
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")


def _replace_certificate_and_rebind(payload: dict[str, Any], certificate: dict[str, Any]) -> None:
    _seal_certificate(certificate)
    payload["search_completeness_certificate"] = certificate
    pack = payload["evidence_pack"]
    pack["insight_id"] = certificate["subject_ref"]
    pack["retrieval_run_id"] = certificate["run_id"]
    pack["search_lane_receipt_ids"] = list(certificate["lane_receipt_ids"])
    pack["unsearched_scopes"] = list(certificate["unsearched_scope"])
    pack["completeness_certificate_hash"] = certificate["certificate_hash"]
    payload["gate_decision"]["evidence_ids"] = [
        pack["pack_id"],
        certificate["certificate_id"],
    ]
    _reseal_pack(payload)
    _reseal_gate(payload)


def _mark_lane_unsearched(certificate: dict[str, Any], lane: str) -> None:
    row = next(row for row in certificate["lane_reconciliations"] if row["lane"] == lane)
    row.update(
        {
            "selected": False,
            "plan_disposition": "NOT_REQUIRED_FOR_CLASS",
            "receipt_states": ["UNSEARCHED"],
            "reconciled_state": "UNSEARCHED",
            "executed_scope_ids": [],
            "unsearched_scope_ids": ["SCOPE-G05-NOT-SEARCHED"],
        }
    )
    certificate["completed_lanes"].remove(lane)
    certificate["unsearched_lanes"].append(lane)


def _assert_refused(payload: dict[str, Any], code: str) -> None:
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g05_search_coverage(payload)
    assert caught.value.code == code


def test_g05_accepts_complete_mutually_bound_evidence_and_returns_declared_schema() -> None:
    workflow = yaml.safe_load(
        (ROOT / "workflows/evolution_promotion.workflow.yaml").read_text(
            encoding="utf-8"
        )
    )
    node = next(node for node in workflow["nodes"] if node["node_id"] == "gate_g05_search_coverage")
    assert node["output_schema_ref"] == "schemas/gate-decision.schema.json"

    payload = _valid_payload()
    result = nodes.gate_g05_search_coverage(payload)

    assert result == payload["gate_decision"]
    validate_artifact("gate-decision", result)


def test_g05_pass_decision_cannot_override_mandatory_unsearched_lane() -> None:
    payload = _valid_payload()
    certificate = deepcopy(payload["search_completeness_certificate"])
    _mark_lane_unsearched(certificate, "counterevidence")
    # Malicious summaries still claim PASS; G05 must derive from the lane row.
    _replace_certificate_and_rebind(payload, certificate)

    assert payload["gate_decision"]["decision"] == "PASS"
    _assert_refused(payload, "SEARCH_COVERAGE_INCOMPLETE")


def test_g05_searched_none_is_genuinely_searched_and_accepted() -> None:
    payload = _valid_payload()
    counter = next(
        row
        for row in payload["search_completeness_certificate"]["lane_reconciliations"]
        if row["lane"] == "counterevidence"
    )
    assert counter["reconciled_state"] == "SEARCHED_NONE"

    assert nodes.gate_g05_search_coverage(payload) == payload["gate_decision"]


def test_g05_refuses_broken_certificate_hash() -> None:
    payload = _valid_payload()
    payload["search_completeness_certificate"]["certificate_hash"] = (
        "sha256:" + "f" * 64
    )

    _assert_refused(payload, "SEARCH_COMPLETENESS_CERTIFICATE_INVALID")


def test_g05_refuses_schema_invalid_certificate() -> None:
    payload = _valid_payload()
    del payload["search_completeness_certificate"]["generated_at"]

    _assert_refused(payload, "SEARCH_COMPLETENESS_CERTIFICATE_INVALID")


def test_g05_refuses_phase_entry_hash_that_does_not_bind_pack_bytes() -> None:
    payload = _valid_payload()
    _evidence_pack_entry(payload)["content_hash"] = "sha256:" + "e" * 64
    phase_set = payload["phase_artifact_set"]
    phase_set["set_hash"] = hash_excluding(phase_set, "set_hash")

    _assert_refused(payload, "EVIDENCE_PACK_RECEIPT_BINDING_INVALID")


def test_g05_refuses_semantically_similar_reordered_pack_body_without_resealing() -> None:
    payload = _valid_payload()
    payload["evidence_pack"]["supporting_ids"].reverse()

    _assert_refused(payload, "EVIDENCE_PACK_RECEIPT_BINDING_INVALID")


def test_g05_refuses_pack_citing_different_certificate() -> None:
    payload = _valid_payload()
    payload["evidence_pack"]["completeness_certificate_hash"] = (
        "sha256:" + "d" * 64
    )
    _reseal_pack(payload)

    _assert_refused(payload, "SEARCH_COVERAGE_EVIDENCE_MISMATCH")


@pytest.mark.parametrize(
    ("field", "value"),
    [
        pytest.param("insight_id", "INSIGHT-OTHER", id="subject"),
        pytest.param("retrieval_run_id", "RUN-OTHER", id="run"),
        pytest.param(
            "search_lane_receipt_ids",
            ["SLR-OTHER", *[f"SLR-G05-{position:02d}" for position in range(1, 11)]],
            id="lane-receipt-ids",
        ),
        pytest.param("unsearched_scopes", ["SCOPE-OTHER"], id="unsearched-scope"),
    ],
)
def test_g05_refuses_cross_document_disagreement(field: str, value: Any) -> None:
    payload = _valid_payload()
    payload["evidence_pack"][field] = value
    _reseal_pack(payload)

    _assert_refused(payload, "SEARCH_COVERAGE_EVIDENCE_MISMATCH")


@pytest.mark.parametrize(
    "omitted",
    [pytest.param("certificate", id="certificate-id"), pytest.param("pack", id="pack-id")],
)
def test_g05_refuses_gate_decision_omitting_required_citation(omitted: str) -> None:
    payload = _valid_payload()
    certificate_id = payload["search_completeness_certificate"]["certificate_id"]
    pack_id = payload["evidence_pack"]["pack_id"]
    payload["gate_decision"]["evidence_ids"] = [
        pack_id if omitted == "certificate" else certificate_id
    ]
    _reseal_gate(payload)

    _assert_refused(payload, "SEARCH_COVERAGE_EVIDENCE_UNCITED")


def test_g05_rederives_completeness_instead_of_trusting_pack_flags() -> None:
    payload = _valid_payload()
    certificate = deepcopy(payload["search_completeness_certificate"])
    certificate["required_lanes"].remove("external_novelty")
    _mark_lane_unsearched(certificate, "external_novelty")
    certificate["absence_claim_ceiling"] = "CORPUS_CONDITIONAL"
    certificate["novelty_claim_ceiling"] = "SEARCH_CONDITIONAL"
    _replace_certificate_and_rebind(payload, certificate)

    assert payload["evidence_pack"]["completeness"]["novelty_lane_complete"] is True
    _assert_refused(payload, "SEARCH_COVERAGE_EVIDENCE_MISMATCH")
