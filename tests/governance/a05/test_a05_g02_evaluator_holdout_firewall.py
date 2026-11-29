"""Permanent security tests for the G02 evaluator/holdout firewall gate."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
import yaml

from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.domain.hashing import hash_excluding
from epistemic_foundry.governance.evolution_authority import EvolutionAuthorityError
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.promotion import CANONICAL_GATE_IDS
from epistemic_foundry.verifier_firewall.firewall import (
    build_evaluator_bundle,
    build_holdout_manifest,
)


ROOT = Path(__file__).resolve().parents[3]
G02 = CANONICAL_GATE_IDS[2]
PRINCIPAL_ID = "independent-verifier-g02"


def _valid_payload() -> dict[str, Any]:
    """Return fresh, mutually bound evaluator, holdout, report, and decision evidence."""
    report_id = "EQR-G02-1"
    evaluator_id = "EVAL-G02-1"
    holdout_id = "HO-G02-1"
    principal_ids = [PRINCIPAL_ID]
    holdout = build_holdout_manifest(
        evaluator_id=evaluator_id,
        split_strategy="sealed-random-split-v1",
        public_partition_refs=["PUBLIC-G02-1"],
        hidden_partition_handles=["opaque://g02/hidden/alpha"],
        ood_partition_handles=["opaque://g02/ood/beta"],
        adversarial_partition_handles=["opaque://g02/adversarial/gamma"],
        content_hashes=[
            "sha256:" + "1" * 64,
            "sha256:" + "2" * 64,
            "sha256:" + "3" * 64,
        ],
        holdout_read_principal_ids=principal_ids,
        log_redaction_policy="redact-all-holdout-identifiers",
        cache_isolation_policy="isolated-no-shared-cache",
        holdout_id=holdout_id,
        sealed_at="2026-08-31T00:00:00Z",
    )
    bundle = build_evaluator_bundle(
        evaluator_version="4.0.0-g02-test",
        code_artifact_id="ART-EVALUATOR-G02-1",
        code_hash="sha256:" + "4" * 64,
        metric_contract_hash="sha256:" + "5" * 64,
        environment_digest="sha256:" + "6" * 64,
        dependency_lock_hash="sha256:" + "7" * 64,
        data_contract_hash="sha256:" + "8" * 64,
        policy_bundle_hash="sha256:" + "9" * 64,
        qualification_report_id=report_id,
        holdout_manifest_id=holdout_id,
        evaluator_id=evaluator_id,
        sealed_at="2026-08-31T00:00:00Z",
    )
    report: dict[str, Any] = {
        "report_id": report_id,
        "evaluator_bundle_id": evaluator_id,
        "baseline_comparison": "qualified against sealed baseline",
        "metamorphic_pass_rate": 1.0,
        "adversarial_pass_rate": 1.0,
        "leakage_audit_id": "LA-G02-1",
        "calibration_report_id": "CR-G02-1",
        "known_blind_spots": [],
        "qualification_status": "QUALIFIED",
        "promotion_ceiling": "VALIDATION_SCREENED",
    }
    report["report_hash"] = hash_excluding(report, "report_hash")
    validate_artifact("evaluator-qualification-report", report)

    evidence_ids = [evaluator_id, holdout_id, report_id]
    gate: dict[str, Any] = {
        "gate_id": "GD-G02-1",
        "gate_version": "4.0.0",
        "run_id": "RUN-G02-1",
        "name": G02,
        "status": "PASS",
        "reasons": ["caller claims the evaluator and holdout firewall pass"],
        "evidence_ids": list(evidence_ids),
        "input_artifact_ids": list(evidence_ids),
        "policy_bundle_hash": "sha256:" + "a" * 64,
        "decision": "PASS",
        "blocker_ids": [],
        "waiver_authority": None,
        "waiver_reason": None,
        "evaluated_at": "2026-08-31T00:01:00Z",
        "created_at": "2026-08-31T00:01:00Z",
        "policy_version": "4.0.0",
        "non_waivable": True,
        "evaluator_type": "deterministic",
        "input_hash": "sha256:" + "b" * 64,
    }
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")
    validate_artifact("gate-decision", gate)
    return {
        "evaluator_bundle": bundle,
        "holdout_manifest": holdout,
        "qualification_report": report,
        "holdout_read_principal_ids": list(principal_ids),
        "gate_decision": gate,
    }


def _reseal(document: dict[str, Any], hash_field: str) -> None:
    document[hash_field] = hash_excluding(document, hash_field)


def _reseal_gate(payload: dict[str, Any]) -> None:
    _reseal(payload["gate_decision"], "decision_hash")


def _assert_no_holdout_material_in_error(
    payload: dict[str, Any], error: BaseException
) -> None:
    message = str(error)
    manifest = payload.get("holdout_manifest", {})
    concealed_values = (
        list(manifest.get("hidden_partition_handles", ()))
        + list(manifest.get("ood_partition_handles", ()))
        + list(manifest.get("adversarial_partition_handles", ()))
        + list(manifest.get("content_hashes", ()))
    )
    for concealed_value in concealed_values:
        assert concealed_value not in message
    assert "HIDDEN-TEST-ANSWER-G02" not in message


def _assert_refused(payload: dict[str, Any], code: str) -> None:
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g02_evaluator_holdout_firewall(payload)
    assert caught.value.code == code
    _assert_no_holdout_material_in_error(payload, caught.value)


def test_g02_accepts_mutually_bound_evidence_and_returns_declared_schema() -> None:
    workflow = yaml.safe_load(
        (ROOT / "workflows/evolution_promotion.workflow.yaml").read_text(
            encoding="utf-8"
        )
    )
    node = next(
        node
        for node in workflow["nodes"]
        if node["node_id"] == "gate_g02_evaluator_holdout_firewall"
    )
    assert node["output_schema_ref"] == "schemas/gate-decision.schema.json"

    payload = _valid_payload()
    result = nodes.gate_g02_evaluator_holdout_firewall(payload)

    assert result == payload["gate_decision"]
    validate_artifact("gate-decision", result)


def test_g02_pass_decision_cannot_override_leakage_rejected_qualification() -> None:
    payload = _valid_payload()
    # Leakage invalidates the qualification; it is never converted to a score penalty.
    payload["qualification_report"]["qualification_status"] = "REJECTED"
    _reseal(payload["qualification_report"], "report_hash")

    assert payload["gate_decision"]["decision"] == "PASS"
    _assert_refused(payload, "EVALUATOR_HOLDOUT_PASS_UNSUPPORTED")


def test_g02_pass_status_cannot_treat_firewall_as_not_required() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "EVALUATOR_HOLDOUT_PASS_UNSUPPORTED")


@pytest.mark.parametrize(
    ("document_key", "hash_field", "code"),
    [
        pytest.param(
            "evaluator_bundle",
            "bundle_hash",
            "EVALUATOR_BUNDLE_HASH_MISMATCH",
            id="evaluator-bundle",
        ),
        pytest.param(
            "holdout_manifest",
            "manifest_hash",
            "HOLDOUT_MANIFEST_HASH_MISMATCH",
            id="holdout-manifest",
        ),
        pytest.param(
            "qualification_report",
            "report_hash",
            "EVALUATOR_QUALIFICATION_REPORT_HASH_MISMATCH",
            id="qualification-report",
        ),
    ],
)
def test_g02_refuses_each_broken_self_hash(
    document_key: str, hash_field: str, code: str
) -> None:
    payload = _valid_payload()
    payload[document_key][hash_field] = "sha256:" + "f" * 64

    _assert_refused(payload, code)


@pytest.mark.parametrize(
    ("field", "value"),
    [
        pytest.param("immutable", False, id="mutable"),
        pytest.param("candidate_access", True, id="candidate-accessible"),
    ],
)
def test_g02_refuses_nonimmutable_or_candidate_accessible_evaluator(
    field: str, value: bool
) -> None:
    payload = _valid_payload()
    payload["evaluator_bundle"][field] = value
    _reseal(payload["evaluator_bundle"], "bundle_hash")

    _assert_refused(payload, "EVALUATOR_BUNDLE_INVALID")


def test_g02_refuses_acl_hash_not_bound_to_effective_principal_set() -> None:
    payload = _valid_payload()
    payload["holdout_manifest"]["acl_policy_hash"] = "sha256:" + "e" * 64
    _reseal(payload["holdout_manifest"], "manifest_hash")

    _assert_refused(payload, "EVALUATOR_HOLDOUT_FIREWALL_REFUSED")


def test_g02_refuses_acl_that_allows_candidate_generating_role(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = _valid_payload()

    def flawed_acl_check(self: Any, principal_id: str, role: str) -> bool:
        del role
        return principal_id in self._holdout_read_principal_ids

    monkeypatch.setattr(nodes.VerifierFirewall, "may_read_holdout", flawed_acl_check)

    _assert_refused(payload, "HOLDOUT_CANDIDATE_ACCESS_ALLOWED")


@pytest.mark.parametrize(
    "document_key",
    [
        pytest.param("evaluator_bundle", id="evaluator-bundle"),
        pytest.param("holdout_manifest", id="holdout-manifest"),
        pytest.param("qualification_report", id="qualification-report"),
    ],
)
def test_g02_refuses_gate_decision_omitting_each_required_citation(
    document_key: str,
) -> None:
    payload = _valid_payload()
    evidence_id_field = {
        "evaluator_bundle": "evaluator_id",
        "holdout_manifest": "holdout_id",
        "qualification_report": "report_id",
    }[document_key]
    omitted_id = payload[document_key][evidence_id_field]
    payload["gate_decision"]["evidence_ids"].remove(omitted_id)
    _reseal_gate(payload)

    _assert_refused(payload, "EVALUATOR_HOLDOUT_EVIDENCE_UNCITED")


def test_g02_refuses_report_bound_to_different_evaluator() -> None:
    payload = _valid_payload()
    payload["qualification_report"]["evaluator_bundle_id"] = "EVAL-OTHER"
    _reseal(payload["qualification_report"], "report_hash")

    _assert_refused(payload, "EVALUATOR_QUALIFICATION_BINDING_INVALID")


def test_g02_refuses_manifest_bound_to_different_evaluator() -> None:
    payload = _valid_payload()
    payload["holdout_manifest"]["evaluator_id"] = "EVAL-OTHER"
    _reseal(payload["holdout_manifest"], "manifest_hash")

    _assert_refused(payload, "EVALUATOR_HOLDOUT_FIREWALL_REFUSED")


@pytest.mark.parametrize(
    "missing_key",
    [
        pytest.param("qualification_report", id="qualification-report"),
        pytest.param("holdout_read_principal_ids", id="holdout-read-principals"),
    ],
)
def test_g02_missing_context_is_narrow_spec_gap(missing_key: str) -> None:
    payload = _valid_payload()
    del payload[missing_key]

    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g02_evaluator_holdout_firewall(payload)

    assert caught.value.code == "SPEC_GAP"
    assert missing_key in str(caught.value)
    _assert_no_holdout_material_in_error(payload, caught.value)
