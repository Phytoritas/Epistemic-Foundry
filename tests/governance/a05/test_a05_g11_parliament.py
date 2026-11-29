"""Permanent refusal and ordering tests for the closed G11 gate."""

from __future__ import annotations

from copy import deepcopy
import inspect
from typing import Any

import pytest

from epistemic_foundry.claim_forge.evidence import build_evidence_node
from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.domain.hashing import canonical_json, hash_excluding, sha256_hex
from epistemic_foundry.governance.evolution_authority import EvolutionAuthorityError
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.promotion import CANONICAL_GATE_IDS


G11 = CANONICAL_GATE_IDS[11]
RUN_ID = "RUN-G11-1"
HYPOTHESIS_ID = "HYPOTHESIS-G11-1"
ADJUDICATION_ID = "ADJ-G11-1"
BRIEF_ROLES = (
    "defender",
    "prosecutor",
    "method_auditor",
    "scope_auditor",
    "causal_auditor",
    "novelty_examiner",
    "dependency_auditor",
)
BRIEF_IDS = tuple(f"CB-G11-{position}" for position in range(1, 8))
MINORITY_REPORT_ID = "MR-G11-1"
COUNTEREVIDENCE_ID = "EV-G11-2"
COUNTEREVIDENCE_ARTIFACT_ID = "ART-G11-COUNTEREVIDENCE"


def _scope() -> dict[str, Any]:
    return {
        "domain": "plant physiology",
        "population": "prespecified experimental population",
        "entity_type": "plant",
        "entity_subtype": "study organism",
        "unit_of_analysis": "experimental unit",
        "setting": "controlled validation",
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
        "directness": 0.8,
        "design_strength": 0.8,
        "measurement_validity": 0.8,
        "statistical_precision": 0.8,
        "replication": 0.6,
        "independence": 0.8,
        "scope_match": 0.8,
        "extraction_confidence": 0.9,
    }


def _strongest_counterevidence() -> dict[str, Any]:
    return build_evidence_node(
        claim_ids=["CLAIM-G11-COUNTER-1"],
        source_spans=[
            {
                "paper_version_id": "PV-G11-1",
                "page": 3,
                "section": "Results",
                "bbox": None,
                "coordinate_system": "not_available",
                "char_start": 10,
                "char_end": 42,
                "passage_hash": "sha256:" + "a" * 64,
            }
        ],
        experiment_id=None,
        role="counter",
        scope=_scope(),
        method_ids=["METHOD-G11-1"],
        dataset_family_id="DATASET-G11-1",
        quality=_quality(),
        provenance_manifest_id="PM-G11-1",
        evidence_class="primary_empirical",
        source_integrity_report_id="SIR-G11-1",
        dependency_cluster_ids=["CLUSTER-G11-1"],
        bias_flags=[],
        status="verified",
        validity_status="active",
        lifecycle_event_ids=[],
        evidence_id=COUNTEREVIDENCE_ID,
    )


def _phase_artifact_set(counterevidence: dict[str, Any]) -> dict[str, Any]:
    core_kinds, _conditional, phase, status = nodes._phase_e_promotion_pack_contract()
    required_artifacts = []
    for position, kind in enumerate(core_kinds):
        is_counterevidence = kind == "StrongestCounterevidence"
        required_artifacts.append(
            {
                "artifact_id": (
                    COUNTEREVIDENCE_ARTIFACT_ID
                    if is_counterevidence
                    else f"ART-G11-PACK-{position:02d}"
                ),
                "kind": kind,
                "schema_ref": (
                    "schemas/evidence-node.schema.json"
                    if is_counterevidence
                    else f"schemas/g11-{position:02d}.schema.json"
                ),
                "content_hash": (
                    sha256_hex(canonical_json(counterevidence))
                    if is_counterevidence
                    else sha256_hex(canonical_json({"kind": kind}))
                ),
                "receipt_id": f"AR-G11-PACK-{position:02d}",
                "status": status,
            }
        )
    phase_set: dict[str, Any] = {
        "set_id": "PAS-G11-1",
        "session_id": "SESSION-G11-1",
        "phase": phase,
        "required_artifacts": required_artifacts,
        "optional_artifacts": [],
        "complete": True,
        "missing_kinds": [],
        "validated_at": "2026-08-31T00:00:00Z",
    }
    phase_set["set_hash"] = hash_excluding(phase_set, "set_hash")
    validate_artifact("phase-artifact-set", phase_set)
    return phase_set


def _council_brief(*, brief_id: str, role: str) -> dict[str, Any]:
    brief: dict[str, Any] = {
        "brief_id": brief_id,
        "run_id": RUN_ID,
        "round": 1,
        "role": role,
        "blind": True,
        "context_manifest_id": "CM-G11-1",
        "verdict_candidate": "CONDITIONAL",
        "assertions": [
            {
                "assertion_id": f"ASSERT-{brief_id}",
                "text": "The evidence supports only a scope-limited verdict.",
                "evidence_ids": ["EV-G11-1", COUNTEREVIDENCE_ID],
                "argument_node_ids": [f"ARG-{brief_id}"],
                "confidence": 0.6,
                "scope_limitations": ["Only the prespecified population."],
            }
        ],
        "strongest_counterargument": "The counterevidence may reverse the verdict.",
        "conditions_that_change_verdict": [
            "An independent replication resolves the counterevidence."
        ],
        "missing_evidence": ["Independent replication evidence"],
        "schema_version": "4.0.0",
        "created_at": "2026-08-31T00:00:00Z",
    }
    brief["brief_hash"] = hash_excluding(brief, "brief_hash")
    validate_artifact("council-brief", brief)
    return brief


def _minority_report() -> dict[str, Any]:
    report: dict[str, Any] = {
        "minority_report_id": MINORITY_REPORT_ID,
        "run_id": RUN_ID,
        "author_role": "prosecutor",
        "minority_claim": "The counterevidence warrants a narrower conclusion.",
        "evidence_ids": [COUNTEREVIDENCE_ID],
        "why_majority_may_be_wrong": "The majority underweights the negative lane.",
        "unresolved_test": "Replicate under the counterevidence boundary condition.",
        "expected_information_gain": 0.4,
        "preservation_status": "preserved",
        "created_at": "2026-08-31T00:00:00Z",
    }
    report["report_hash"] = hash_excluding(report, "report_hash")
    validate_artifact("minority-report", report)
    return report


def _adjudication() -> dict[str, Any]:
    adjudication: dict[str, Any] = {
        "adjudication_id": ADJUDICATION_ID,
        "run_id": RUN_ID,
        "hypothesis_id": HYPOTHESIS_ID,
        "gate_decision_ids": ["GD-G11-PREREQUISITE"],
        "brief_ids": list(BRIEF_IDS),
        "cross_examination_ids": [],
        "minority_report_ids": [MINORITY_REPORT_ID],
        "verdict": "CONDITIONAL",
        "scope_narrowing": ["Only the prespecified population."],
        "strongest_support_id": "EV-G11-1",
        "strongest_counterevidence_id": COUNTEREVIDENCE_ID,
        "unresolved_issue_ids": ["ISSUE-G11-1"],
        "promotion_recommendation": "LITERATURE_GROUNDED",
        "rationale": "The sealed docket supports a conditional recommendation.",
        "deterministic_gate_override_attempted": False,
        "created_at": "2026-08-31T00:01:00Z",
    }
    adjudication["adjudication_hash"] = hash_excluding(
        adjudication, "adjudication_hash"
    )
    validate_artifact("adjudication", adjudication)
    return adjudication


def _gate_decision() -> dict[str, Any]:
    evidence_ids = [
        ADJUDICATION_ID,
        *BRIEF_IDS,
        MINORITY_REPORT_ID,
        COUNTEREVIDENCE_ID,
        COUNTEREVIDENCE_ARTIFACT_ID,
    ]
    gate: dict[str, Any] = {
        "gate_id": "GD-G11-1",
        "gate_version": "4.0.0",
        "run_id": RUN_ID,
        "name": G11,
        "status": "PASS",
        "reasons": ["caller claims the sealed Parliament docket passes"],
        "evidence_ids": list(evidence_ids),
        "input_artifact_ids": list(evidence_ids),
        "policy_bundle_hash": "sha256:" + "3" * 64,
        "decision": "PASS",
        "blocker_ids": [],
        "waiver_authority": None,
        "waiver_reason": None,
        "evaluated_at": "2026-08-31T00:02:00Z",
        "created_at": "2026-08-31T00:02:00Z",
        "policy_version": "4.0.0",
        "non_waivable": True,
        "evaluator_type": "deterministic",
        "input_hash": "sha256:" + "4" * 64,
    }
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")
    validate_artifact("gate-decision", gate)
    return gate


def _valid_payload() -> dict[str, Any]:
    """Return a fresh, schema-valid, mutually bound and fully cited G11 docket."""
    counterevidence = _strongest_counterevidence()
    payload = {
        "gate_decision": _gate_decision(),
        "hypothesis_id": HYPOTHESIS_ID,
        "adjudication": _adjudication(),
        "council_briefs": [
            _council_brief(brief_id=brief_id, role=role)
            for brief_id, role in zip(BRIEF_IDS, BRIEF_ROLES, strict=True)
        ],
        "minority_reports": [_minority_report()],
        "strongest_counterevidence": counterevidence,
        "phase_artifact_set": _phase_artifact_set(counterevidence),
    }
    return deepcopy(payload)


def _reseal_gate(payload: dict[str, Any]) -> None:
    gate = payload["gate_decision"]
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")


def _reseal_adjudication(payload: dict[str, Any]) -> None:
    adjudication = payload["adjudication"]
    adjudication["adjudication_hash"] = hash_excluding(
        adjudication, "adjudication_hash"
    )


def _reseal_brief(brief: dict[str, Any]) -> None:
    brief["brief_hash"] = hash_excluding(brief, "brief_hash")


def _reseal_minority_report(report: dict[str, Any]) -> None:
    report["report_hash"] = hash_excluding(report, "report_hash")


def _reseal_phase_artifact_set(payload: dict[str, Any]) -> None:
    phase_set = payload["phase_artifact_set"]
    phase_set["set_hash"] = hash_excluding(phase_set, "set_hash")


def _counterevidence_entry(payload: dict[str, Any]) -> dict[str, Any]:
    entries = [
        artifact
        for artifact in payload["phase_artifact_set"]["required_artifacts"]
        if artifact["kind"] == "StrongestCounterevidence"
    ]
    assert len(entries) == 1
    return entries[0]


def _assert_refused(payload: dict[str, Any], code: str) -> EvolutionAuthorityError:
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g11_parliament(payload)
    assert caught.value.code == code
    return caught.value


def test_g11_complete_docket_returns_the_sealed_gate() -> None:
    payload = _valid_payload()

    assert nodes.gate_g11_parliament(payload) == payload["gate_decision"]


@pytest.mark.parametrize("missing_role", BRIEF_ROLES[1:])
def test_g11_requires_every_charter_mandated_blind_role(missing_role: str) -> None:
    payload = _valid_payload()
    missing_position = BRIEF_ROLES.index(missing_role)
    missing_brief_id = BRIEF_IDS[missing_position]
    del payload["council_briefs"][missing_position]
    payload["adjudication"]["brief_ids"].remove(missing_brief_id)
    _reseal_adjudication(payload)
    payload["gate_decision"]["evidence_ids"].remove(missing_brief_id)
    _reseal_gate(payload)

    _assert_refused(payload, "COUNCIL_BRIEF_ROLE_INCOMPLETE")


def test_g11_requires_the_strongest_counterevidence_body() -> None:
    payload = _valid_payload()
    del payload["strongest_counterevidence"]

    _assert_refused(payload, "PARLIAMENT_INCOMPLETE")


def test_g11_resolves_the_adjudicated_counterevidence_id_exactly() -> None:
    payload = _valid_payload()
    payload["adjudication"]["strongest_counterevidence_id"] = "EV-G11-OTHER"
    _reseal_adjudication(payload)

    _assert_refused(payload, "STRONGEST_COUNTEREVIDENCE_UNRESOLVED")


def test_g11_refuses_non_counter_or_inactive_strongest_evidence() -> None:
    payload = _valid_payload()
    payload["strongest_counterevidence"]["role"] = "support"

    _assert_refused(payload, "STRONGEST_COUNTEREVIDENCE_INVALID")


def test_g11_requires_a_blind_brief_to_examine_the_counterevidence() -> None:
    payload = _valid_payload()
    for brief in payload["council_briefs"]:
        for assertion in brief["assertions"]:
            assertion["evidence_ids"].remove(COUNTEREVIDENCE_ID)
        _reseal_brief(brief)

    _assert_refused(payload, "STRONGEST_COUNTEREVIDENCE_UNREVIEWED")


def test_g11_binds_counterevidence_bytes_to_the_phase_e_pack() -> None:
    payload = _valid_payload()
    _counterevidence_entry(payload)["content_hash"] = "sha256:" + "f" * 64
    _reseal_phase_artifact_set(payload)

    _assert_refused(payload, "STRONGEST_COUNTEREVIDENCE_BINDING_INVALID")


def test_g11_must_be_non_waivable() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["non_waivable"] = False
    _reseal_gate(payload)

    _assert_refused(payload, "GATE_DECISION_INVALID")


def test_g11_refuses_a_non_blind_brief_as_correlated_review() -> None:
    """A sighted council yields one correlated opinion, not independent review."""
    payload = _valid_payload()
    payload["council_briefs"][0]["blind"] = False
    _reseal_brief(payload["council_briefs"][0])

    _assert_refused(payload, "COUNCIL_BRIEF_NOT_BLIND")


def test_g11_reports_cited_but_absent_dissent_as_dropped_not_incomplete() -> None:
    payload = _valid_payload()
    payload["minority_reports"] = []

    error = _assert_refused(payload, "MINORITY_DISSENT_DROPPED")
    assert error.code != "PARLIAMENT_INCOMPLETE"


def test_g11_refuses_an_attempt_to_override_a_deterministic_gate() -> None:
    payload = _valid_payload()
    payload["adjudication"]["deterministic_gate_override_attempted"] = True
    _reseal_adjudication(payload)

    _assert_refused(payload, "PARLIAMENT_OVERRIDE_ATTEMPTED")


def test_g11_refuses_adjudication_for_a_different_hypothesis() -> None:
    payload = _valid_payload()
    payload["hypothesis_id"] = "HYPOTHESIS-G11-OTHER"

    _assert_refused(payload, "ADJUDICATION_MISBOUND")


def test_g11_refuses_adjudication_for_a_different_gate_run() -> None:
    payload = _valid_payload()
    payload["adjudication"]["run_id"] = "RUN-G11-OTHER"
    _reseal_adjudication(payload)

    _assert_refused(payload, "ADJUDICATION_MISBOUND")


def test_g11_refuses_an_adjudication_that_names_an_unsupplied_brief() -> None:
    payload = _valid_payload()
    payload["adjudication"]["brief_ids"][1] = "CB-G11-MISSING"
    _reseal_adjudication(payload)

    _assert_refused(payload, "COUNCIL_BRIEF_UNRESOLVED")


def test_g11_refuses_a_supplied_brief_the_adjudication_does_not_name() -> None:
    payload = _valid_payload()
    payload["adjudication"]["brief_ids"] = [BRIEF_IDS[0]]
    _reseal_adjudication(payload)

    _assert_refused(payload, "COUNCIL_BRIEF_UNRESOLVED")


def test_g11_refuses_duplicate_adjudication_brief_references() -> None:
    payload = _valid_payload()
    payload["adjudication"]["brief_ids"].append(BRIEF_IDS[0])
    _reseal_adjudication(payload)

    _assert_refused(payload, "COUNCIL_BRIEF_UNRESOLVED")


def test_g11_refuses_a_brief_from_a_different_adjudication_run() -> None:
    payload = _valid_payload()
    payload["council_briefs"][0]["run_id"] = "RUN-G11-OTHER"
    _reseal_brief(payload["council_briefs"][0])

    _assert_refused(payload, "COUNCIL_BRIEF_MISBOUND")


def test_g11_refuses_adjudication_body_changed_without_resealing() -> None:
    payload = _valid_payload()
    payload["adjudication"]["rationale"] = "Altered after sealing."

    _assert_refused(payload, "ADJUDICATION_INVALID")


def test_g11_refuses_brief_body_changed_without_resealing() -> None:
    payload = _valid_payload()
    payload["council_briefs"][0]["strongest_counterargument"] = (
        "Altered after sealing."
    )

    _assert_refused(payload, "COUNCIL_BRIEF_INVALID")


def test_g11_refuses_minority_report_body_changed_without_resealing() -> None:
    payload = _valid_payload()
    payload["minority_reports"][0]["minority_claim"] = "Altered after sealing."

    _assert_refused(payload, "MINORITY_REPORT_INVALID")


def test_g11_refuses_a_minority_report_from_a_different_run() -> None:
    payload = _valid_payload()
    payload["minority_reports"][0]["run_id"] = "RUN-G11-OTHER"
    _reseal_minority_report(payload["minority_reports"][0])

    _assert_refused(payload, "MINORITY_REPORT_MISBOUND")


def test_g11_refuses_duplicate_supplied_minority_report_ids() -> None:
    payload = _valid_payload()
    payload["minority_reports"].append(deepcopy(payload["minority_reports"][0]))

    _assert_refused(payload, "MINORITY_REPORT_INVALID")


def test_g11_refuses_duplicate_adjudication_minority_report_references() -> None:
    payload = _valid_payload()
    payload["adjudication"]["minority_report_ids"].append(MINORITY_REPORT_ID)
    _reseal_adjudication(payload)

    _assert_refused(payload, "MINORITY_REPORT_UNRESOLVED")


def test_g11_refuses_a_supplied_minority_report_not_named_by_adjudication() -> None:
    payload = _valid_payload()
    extra = deepcopy(payload["minority_reports"][0])
    extra["minority_report_id"] = "MR-G11-EXTRA"
    _reseal_minority_report(extra)
    payload["minority_reports"].append(extra)
    payload["gate_decision"]["evidence_ids"].append(extra["minority_report_id"])
    payload["gate_decision"]["input_artifact_ids"].append(
        extra["minority_report_id"]
    )
    _reseal_gate(payload)

    _assert_refused(payload, "MINORITY_REPORT_UNRESOLVED")


@pytest.mark.parametrize(
    "uncited_id",
    [
        pytest.param(BRIEF_IDS[0], id="brief"),
        pytest.param(MINORITY_REPORT_ID, id="minority-report"),
        pytest.param(COUNTEREVIDENCE_ID, id="counterevidence"),
        pytest.param(COUNTEREVIDENCE_ARTIFACT_ID, id="counterevidence-artifact"),
    ],
)
def test_g11_refuses_uncited_parliament_evidence(
    uncited_id: str,
) -> None:
    payload = _valid_payload()
    payload["gate_decision"]["evidence_ids"].remove(uncited_id)
    _reseal_gate(payload)

    _assert_refused(payload, "PARLIAMENT_EVIDENCE_UNCITED")


def test_g11_refuses_a_pass_status_with_not_required_decision() -> None:
    payload = _valid_payload()
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "PARLIAMENT_PASS_UNSUPPORTED")


@pytest.mark.parametrize(
    ("missing_key", "empty_sequence"),
    [
        pytest.param("adjudication", False, id="absent-adjudication"),
        pytest.param("council_briefs", False, id="absent-council-briefs"),
        pytest.param("council_briefs", True, id="empty-council-briefs"),
    ],
)
def test_g11_absent_or_empty_core_docket_is_incomplete(
    missing_key: str, empty_sequence: bool
) -> None:
    payload = _valid_payload()
    if empty_sequence:
        payload[missing_key] = []
    else:
        del payload[missing_key]

    _assert_refused(payload, "PARLIAMENT_INCOMPLETE")


def test_g11_has_no_terminal_spec_gap() -> None:
    source = inspect.getsource(nodes.gate_g11_parliament)

    assert '"SPEC_GAP"' not in source
    assert "_context_or_spec_gap" not in source
    assert nodes.gate_g11_parliament(_valid_payload())["name"] == G11


def test_g11_override_refusal_precedes_brief_blindness() -> None:
    payload = _valid_payload()
    payload["adjudication"]["deterministic_gate_override_attempted"] = True
    _reseal_adjudication(payload)
    payload["council_briefs"][0]["blind"] = False
    _reseal_brief(payload["council_briefs"][0])

    _assert_refused(payload, "PARLIAMENT_OVERRIDE_ATTEMPTED")


def test_g11_blindness_refusal_precedes_dissent_preservation() -> None:
    payload = _valid_payload()
    payload["council_briefs"][0]["blind"] = False
    _reseal_brief(payload["council_briefs"][0])
    payload["minority_reports"] = []

    _assert_refused(payload, "COUNCIL_BRIEF_NOT_BLIND")


def test_g11_adjudication_binding_precedes_brief_resolution() -> None:
    payload = _valid_payload()
    payload["hypothesis_id"] = "HYPOTHESIS-G11-OTHER"
    payload["adjudication"]["brief_ids"][1] = "CB-G11-MISSING"
    _reseal_adjudication(payload)

    _assert_refused(payload, "ADJUDICATION_MISBOUND")


def test_g11_refuses_duplicate_supplied_brief_ids() -> None:
    payload = _valid_payload()
    payload["council_briefs"] = [
        payload["council_briefs"][0],
        deepcopy(payload["council_briefs"][0]),
    ]
    payload["adjudication"]["brief_ids"] = [BRIEF_IDS[0]]
    _reseal_adjudication(payload)

    _assert_refused(payload, "COUNCIL_BRIEF_INVALID")
