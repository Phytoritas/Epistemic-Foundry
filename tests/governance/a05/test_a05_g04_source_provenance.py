"""Permanent tests for the receipt-bound G04 source-provenance gate."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

import pytest

from epistemic_foundry.claim_forge.evidence import build_evidence_node
from epistemic_foundry.claim_forge.grounding import build_source_span
from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.domain.hashing import canonical_json, hash_excluding, sha256_hex
from epistemic_foundry.governance.evolution_authority import EvolutionAuthorityError
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.promotion import CANONICAL_GATE_IDS
from epistemic_foundry.release.integrity import build_source_integrity_report


G04 = CANONICAL_GATE_IDS[4]
DOCUMENT = (
    "The sealed source begins here. "
    "Independent verification preserved the reported effect. "
    "The boundary analysis found no unsupported extrapolation."
)
FINDINGS = (
    "Independent verification preserved the reported effect.",
    "The boundary analysis found no unsupported extrapolation.",
)
PROVENANCE_MANIFEST_ID = "PM-G04-1"
REPORT_ID = "SIR-G04-1"


def _source_span(position: int, finding: str) -> dict[str, Any]:
    start = DOCUMENT.index(finding)
    return build_source_span(
        document_id="DOC-G04-1",
        paper_version_id="PV-G04-1",
        page=7,
        section="Results",
        semantic_unit="results",
        char_start=start,
        char_end=start + len(finding),
        verbatim_text=finding,
        parser_name="grobid",
        parser_version="0.8.0",
        provenance_manifest_id=PROVENANCE_MANIFEST_ID,
        bbox=None,
        coordinate_system="not_available",
        reconciliation_status="single_parser",
        span_id=f"SPAN-G04-{position}",
    )


def _source_locator(span: dict[str, Any]) -> dict[str, Any]:
    return {
        "paper_version_id": span["paper_version_id"],
        "page": span["page"],
        "section": span["section"],
        "bbox": deepcopy(span["bbox"]),
        "coordinate_system": span["coordinate_system"],
        "char_start": span["char_start"],
        "char_end": span["char_end"],
        "passage_hash": span["text_hash"],
    }


def _scope() -> dict[str, Any]:
    return {
        "domain": "verification_science",
        "population": "sealed source records",
        "entity_type": "document",
        "entity_subtype": "scientific report",
        "unit_of_analysis": "source document",
        "setting": "independent validation",
        "geography": None,
        "jurisdiction": None,
        "language": "English",
        "lifecycle_stage": None,
        "spatial_scale": None,
        "temporal_scale": None,
        "time_period": None,
        "measurement_time": None,
        "intervention_or_exposure": None,
        "comparator": None,
        "inclusion_criteria": [],
        "exclusion_criteria": [],
        "conditions": {},
        "domain_extensions": {},
    }


def _quality() -> dict[str, float]:
    return {
        "directness": 0.95,
        "design_strength": 0.9,
        "measurement_validity": 0.92,
        "statistical_precision": 0.88,
        "replication": 0.8,
        "independence": 0.94,
        "scope_match": 0.91,
        "extraction_confidence": 0.99,
    }


def _receipt(
    *, artifact_id: str, content: bytes, schema_ref: str | None
) -> dict[str, Any]:
    receipt: dict[str, Any] = {
        "receipt_id": f"AR-{artifact_id}",
        "artifact_id": artifact_id,
        "action_intent_id": None,
        "media_type": "application/json" if schema_ref else "text/plain; charset=utf-8",
        "content_hash": sha256_hex(content),
        "byte_size": len(content),
        "created_by": {"actor_id": "SVC-G04-TEST", "actor_type": "service"},
        "created_at": "2026-08-31T00:00:00Z",
        "locator": f"cas://g04/{artifact_id}",
        "schema_ref": schema_ref,
        "validation_results": [
            {"check": "canonical-validation", "status": "PASS", "details": "valid"}
        ],
    }
    receipt["receipt_hash"] = hash_excluding(receipt, "receipt_hash")
    validate_artifact("artifact-receipt", receipt)
    return receipt


def _phase_artifact_set(receipts: list[dict[str, Any]]) -> dict[str, Any]:
    core_kinds, _conditional, phase, status = nodes._phase_e_promotion_pack_contract()
    artifacts = []
    for position, kind in enumerate(core_kinds):
        content_hash = (
            sha256_hex(canonical_json(receipts))
            if kind == "ArtifactReceipts"
            else sha256_hex(canonical_json({"kind": kind}))
        )
        artifacts.append(
            {
                "artifact_id": f"ART-G04-PACK-{position:02d}",
                "kind": kind,
                "schema_ref": f"schemas/g04-{position:02d}.schema.json",
                "content_hash": content_hash,
                "receipt_id": f"AR-G04-PACK-{position:02d}",
                "status": status,
            }
        )
    phase_set: dict[str, Any] = {
        "set_id": "PAS-G04-1",
        "session_id": "SESSION-G04-1",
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


def _gate_decision(evidence_ids: list[str]) -> dict[str, Any]:
    gate: dict[str, Any] = {
        "gate_id": "GD-G04-1",
        "gate_version": "4.0.0",
        "run_id": "RUN-G04-1",
        "name": G04,
        "status": "PASS",
        "reasons": ["caller claims the source provenance is complete"],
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
    """Return fresh, mutually consistent provenance bodies and receipt bindings."""
    spans = [_source_span(position, finding) for position, finding in enumerate(FINDINGS, 1)]
    source_bytes = DOCUMENT.encode("utf-8")
    report = build_source_integrity_report(
        document_id="DOC-G04-1",
        content_hash=sha256_hex(source_bytes),
        checks=[
            {
                "check_id": "provenance_verified",
                "status": "PASS",
                "details": "source identity and bytes agree",
                "evidence_artifact_ids": ["ART-G04-SOURCE"],
            }
        ],
        policy_version="4.0.0",
        report_id=REPORT_ID,
        evaluated_at="2026-08-31T00:00:00Z",
    )
    evidence = build_evidence_node(
        claim_ids=["CLAIM-G04-1"],
        source_spans=[_source_locator(span) for span in spans],
        experiment_id=None,
        role="support",
        scope=_scope(),
        method_ids=["METHOD-G04-1"],
        dataset_family_id="DATASET-G04-1",
        quality=_quality(),
        provenance_manifest_id=PROVENANCE_MANIFEST_ID,
        evidence_class="primary_empirical",
        source_integrity_report_id=report["report_id"],
        dependency_cluster_ids=["CLUSTER-G04-1"],
        bias_flags=[],
        status="verified",
        validity_status="active",
        lifecycle_event_ids=[],
        evidence_id="EVIDENCE-G04-1",
    )
    receipts = [
        _receipt(
            artifact_id=span["span_id"],
            content=canonical_json(span),
            schema_ref="schemas/source-span.schema.json",
        )
        for span in spans
    ]
    receipts.extend(
        [
            _receipt(
                artifact_id=report["report_id"],
                content=canonical_json(report),
                schema_ref="schemas/source-integrity-report.schema.json",
            ),
            _receipt(
                artifact_id=evidence["evidence_id"],
                content=canonical_json(evidence),
                schema_ref="schemas/evidence-node.schema.json",
            ),
            _receipt(
                artifact_id="DOC-G04-1",
                content=source_bytes,
                schema_ref=None,
            ),
        ]
    )
    evidence_ids = [
        *(span["span_id"] for span in spans),
        report["report_id"],
        evidence["evidence_id"],
    ]
    return {
        "source_spans": spans,
        "source_integrity_reports": [report],
        "source_document_texts": {"DOC-G04-1": DOCUMENT},
        "evidence_nodes": [evidence],
        "artifact_receipts": receipts,
        "phase_artifact_set": _phase_artifact_set(receipts),
        "gate_decision": _gate_decision(evidence_ids),
    }


def _artifact_receipts_entry(payload: dict[str, Any]) -> dict[str, Any]:
    return next(
        artifact
        for artifact in payload["phase_artifact_set"]["required_artifacts"]
        if artifact["kind"] == "ArtifactReceipts"
    )


def _reseal_gate(payload: dict[str, Any]) -> None:
    gate = payload["gate_decision"]
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")


def _reseal_receipt_pack(payload: dict[str, Any]) -> None:
    phase_set = payload["phase_artifact_set"]
    _artifact_receipts_entry(payload)["content_hash"] = sha256_hex(
        canonical_json(payload["artifact_receipts"])
    )
    phase_set["set_hash"] = hash_excluding(phase_set, "set_hash")


def _replace_body_receipt(
    payload: dict[str, Any], *, artifact_id: str, body: dict[str, Any]
) -> None:
    receipt = next(
        receipt
        for receipt in payload["artifact_receipts"]
        if receipt["artifact_id"] == artifact_id
    )
    body_bytes = canonical_json(body)
    receipt["content_hash"] = sha256_hex(body_bytes)
    receipt["byte_size"] = len(body_bytes)
    receipt["receipt_hash"] = hash_excluding(receipt, "receipt_hash")
    _reseal_receipt_pack(payload)


def _assert_refused(payload: dict[str, Any], code: str) -> EvolutionAuthorityError:
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g04_source_provenance(payload)
    assert caught.value.code == code
    return caught.value


def test_g04_returns_validated_gate_for_hash_bound_source_offsets() -> None:
    payload = _valid_payload()

    assert nodes.gate_g04_source_provenance(payload) == payload["gate_decision"]


def test_g04_refuses_span_shifted_within_otherwise_valid_source() -> None:
    payload = _valid_payload()
    span = payload["source_spans"][0]
    width = span["char_end"] - span["char_start"]
    span["char_start"] = 0
    span["char_end"] = width
    _replace_body_receipt(payload, artifact_id=span["span_id"], body=span)

    _assert_refused(payload, "SOURCE_SPAN_GROUNDING_INVALID")


def test_g04_refuses_source_text_that_does_not_reproduce_integrity_hash() -> None:
    payload = _valid_payload()
    payload["source_document_texts"]["DOC-G04-1"] += " altered"

    _assert_refused(payload, "SOURCE_DOCUMENT_HASH_MISMATCH")


def test_g04_refuses_untrusted_source_before_terminal_gap() -> None:
    payload = _valid_payload()
    report = build_source_integrity_report(
        document_id="DOC-G04-1",
        content_hash=payload["source_integrity_reports"][0]["content_hash"],
        checks=[
            {
                "check_id": "provenance_verified",
                "status": "FAIL",
                "details": "source identity could not be verified",
                "evidence_artifact_ids": ["ART-G04-SOURCE"],
            }
        ],
        policy_version="4.0.0",
        report_id=REPORT_ID,
        evaluated_at="2026-08-31T00:00:00Z",
    )
    payload["source_integrity_reports"][0] = report
    _replace_body_receipt(payload, artifact_id=REPORT_ID, body=report)

    _assert_refused(payload, "SOURCE_NOT_TRUSTED_FOR_EXTRACTION")


def test_g04_refuses_broken_artifact_receipt_self_hash() -> None:
    payload = _valid_payload()
    payload["artifact_receipts"][0]["receipt_hash"] = "sha256:" + "f" * 64

    _assert_refused(payload, "ARTIFACT_RECEIPT_INVALID")


def test_g04_refuses_receipt_body_not_bound_to_sealed_phase_content_hash() -> None:
    payload = _valid_payload()
    _artifact_receipts_entry(payload)["content_hash"] = "sha256:" + "e" * 64
    phase_set = payload["phase_artifact_set"]
    phase_set["set_hash"] = hash_excluding(phase_set, "set_hash")

    _assert_refused(payload, "SOURCE_PROVENANCE_RECEIPT_BINDING_INVALID")


def test_g04_refuses_provenance_body_without_exact_byte_receipt() -> None:
    payload = _valid_payload()
    payload["source_spans"][0]["parser_version"] = "0.8.1"

    _assert_refused(payload, "SOURCE_PROVENANCE_RECEIPT_BINDING_INVALID")


def test_g04_refuses_span_not_linked_by_any_evidence_node() -> None:
    payload = _valid_payload()
    evidence = payload["evidence_nodes"][0]
    evidence["source_spans"] = evidence["source_spans"][:1]
    _replace_body_receipt(
        payload, artifact_id=evidence["evidence_id"], body=evidence
    )

    _assert_refused(payload, "EVIDENCE_LINKAGE_INVALID")


def test_g04_refuses_gate_omitting_provenance_evidence_citation() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["evidence_ids"].remove("SPAN-G04-2")
    _reseal_gate(payload)

    _assert_refused(payload, "SOURCE_PROVENANCE_EVIDENCE_UNCITED")


def test_g04_must_be_non_waivable() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["non_waivable"] = False
    _reseal_gate(payload)

    _assert_refused(payload, "GATE_DECISION_INVALID")


def test_g04_pass_status_cannot_treat_provenance_as_not_required() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "SOURCE_PROVENANCE_PASS_UNSUPPORTED")


@pytest.mark.parametrize(
    "missing_key",
    [
        pytest.param("source_spans", id="source-spans"),
        pytest.param("source_integrity_reports", id="source-integrity-reports"),
        pytest.param("source_document_texts", id="source-document-texts"),
        pytest.param("evidence_nodes", id="evidence-nodes"),
        pytest.param("artifact_receipts", id="artifact-receipts"),
        pytest.param("phase_artifact_set", id="phase-artifact-set"),
    ],
)
def test_g04_missing_required_context_is_narrow_spec_gap(missing_key: str) -> None:
    payload = _valid_payload()
    del payload[missing_key]

    error = _assert_refused(payload, "SPEC_GAP")
    assert missing_key in str(error)
