"""Permanent ordering tests for the fail-closed G03 lineage/count gate."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

import pytest

from epistemic_foundry.contracts.validation import validate_artifact
from epistemic_foundry.domain.hashing import canonical_json, hash_excluding, sha256_hex
from epistemic_foundry.evolution_chamber.genome import build_hypothesis_genome
from epistemic_foundry.governance.evolution_authority import EvolutionAuthorityError
from epistemic_foundry.governance.evolution_authority import nodes
from epistemic_foundry.governance.promotion import CANONICAL_GATE_IDS


G03 = CANONICAL_GATE_IDS[3]
ROOT_ID = "CANDIDATE-G03-ROOT"
CHILD_ID = "CANDIDATE-G03-CHILD"
ROOT_LINEAGE_ID = "LINEAGE-G03-ROOT"
CHILD_LINEAGE_ID = "LINEAGE-G03-CHILD"
CANDIDATE_IDS = (ROOT_ID, CHILD_ID)
LINEAGE_IDS = (ROOT_LINEAGE_ID, CHILD_LINEAGE_ID)


def _genome(candidate_id: str, lineage_id: str) -> dict[str, Any]:
    return build_hypothesis_genome(
        canonical_claim=f"{candidate_id} makes a falsifiable prediction",
        scope_vector_id=f"SCOPE-{candidate_id}",
        mechanism_graph_id=f"MECHANISM-{candidate_id}",
        prediction_gene_ids=[f"PREDICTION-{candidate_id}"],
        falsifier_gene_ids=[f"FALSIFIER-{candidate_id}"],
        alternative_hypothesis_ids=[f"ALTERNATIVE-{candidate_id}"],
        measurement_contract_ids=[f"MEASUREMENT-{candidate_id}"],
        evidence_pack_id=f"EVIDENCE-{candidate_id}",
        validation_plan_id=f"VALIDATION-{candidate_id}",
        lineage_id=lineage_id,
        complexity_budget=8,
        uncertainty_notes=["effect magnitude remains uncertain"],
        provenance_hash="sha256:" + "a" * 64,
        genome_id=candidate_id,
        created_at="2026-08-31T00:00:00Z",
    )


def _lineage(
    candidate_id: str,
    lineage_id: str,
    *,
    parents: list[str],
    generation: int,
) -> dict[str, Any]:
    lineage = {
        "lineage_id": lineage_id,
        "candidate_id": candidate_id,
        "parent_ids": list(parents),
        "inspiration_ids": [],
        "mutation_operator_ids": ["MUTATION-G03-1"] if parents else [],
        "crossover_parent_ids": [],
        "generation": generation,
        "island_id": "ISLAND-G03-1",
        "ancestor_hashes": ["sha256:" + "b" * 64] if parents else [],
        "created_at": "2026-08-31T00:00:00Z",
    }
    validate_artifact("candidate-lineage", lineage)
    return lineage


def _phase_artifact_set(
    genomes: list[dict[str, Any]], lineages: list[dict[str, Any]]
) -> dict[str, Any]:
    core_kinds, _conditional, phase, status = nodes._phase_e_promotion_pack_contract()
    bodies = {
        "CandidateGenome": (
            genomes,
            "schemas/hypothesis-genome.schema.json",
        ),
        "CandidateLineage": (
            lineages,
            "schemas/candidate-lineage.schema.json",
        ),
    }
    artifacts: list[dict[str, Any]] = []
    for position, kind in enumerate(core_kinds):
        if kind in bodies:
            documents, schema_ref = bodies[kind]
            for body_position, document in enumerate(documents):
                artifacts.append(
                    {
                        "artifact_id": f"ART-G03-{kind}-{body_position}",
                        "kind": kind,
                        "schema_ref": schema_ref,
                        "content_hash": sha256_hex(canonical_json(document)),
                        "receipt_id": f"AR-G03-{kind}-{body_position}",
                        "status": status,
                    }
                )
            continue
        artifacts.append(
            {
                "artifact_id": f"ART-G03-PACK-{position:02d}",
                "kind": kind,
                "schema_ref": f"schemas/g03-{position:02d}.schema.json",
                "content_hash": sha256_hex(canonical_json({"kind": kind})),
                "receipt_id": f"AR-G03-PACK-{position:02d}",
                "status": status,
            }
        )
    phase_set: dict[str, Any] = {
        "set_id": "PAS-G03-1",
        "session_id": "SESSION-G03-1",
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
    evidence_ids = [*CANDIDATE_IDS, *LINEAGE_IDS]
    gate: dict[str, Any] = {
        "gate_id": "GD-G03-1",
        "gate_version": "4.0.0",
        "run_id": "RUN-G03-1",
        "name": G03,
        "status": "PASS",
        "reasons": ["caller claims the candidate lineage and count are complete"],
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
    """Return fresh, mutually consistent candidate, lineage, pack, and stages."""
    genomes = [
        _genome(ROOT_ID, ROOT_LINEAGE_ID),
        _genome(CHILD_ID, CHILD_LINEAGE_ID),
    ]
    lineages = [
        _lineage(ROOT_ID, ROOT_LINEAGE_ID, parents=[], generation=0),
        _lineage(CHILD_ID, CHILD_LINEAGE_ID, parents=[ROOT_ID], generation=1),
    ]
    payload = {
        "candidate_genomes": genomes,
        "candidate_lineages": lineages,
        "phase_artifact_set": _phase_artifact_set(genomes, lineages),
        "gate_decision": _gate_decision(),
        "proposed": list(CANDIDATE_IDS),
        "generated": list(CANDIDATE_IDS),
        "evaluated": list(CANDIDATE_IDS),
        "persisted": list(CANDIDATE_IDS),
        "failed": [],
        "cancelled": [],
    }
    return deepcopy(payload)


def _reseal_gate(payload: dict[str, Any]) -> None:
    gate = payload["gate_decision"]
    gate["decision_hash"] = hash_excluding(gate, "decision_hash")


def _reseal_body_bindings(payload: dict[str, Any]) -> None:
    payload["phase_artifact_set"] = _phase_artifact_set(
        payload["candidate_genomes"], payload["candidate_lineages"]
    )


def _assert_refused(payload: dict[str, Any], code: str) -> EvolutionAuthorityError:
    with pytest.raises(EvolutionAuthorityError) as caught:
        nodes.gate_g03_schema_lineage_count(payload)
    assert caught.value.code == code
    return caught.value


def test_g03_returns_validated_gate_when_sealed_roster_reconciles() -> None:
    payload = deepcopy(_valid_payload())

    assert nodes.gate_g03_schema_lineage_count(payload) == payload["gate_decision"]


def test_g03_refuses_sealed_candidate_omitted_from_proposed_roster() -> None:
    payload = deepcopy(_valid_payload())
    for stage in ("proposed", "generated", "evaluated", "persisted"):
        payload[stage].remove(CHILD_ID)

    error = _assert_refused(payload, "CANDIDATE_RECONCILIATION_EXPECTED_MISMATCH")

    assert CHILD_ID in str(error)


def test_g03_distinguishes_unknown_candidate_reconciliation() -> None:
    payload = deepcopy(_valid_payload())
    payload["generated"].append("CANDIDATE-G03-UNKNOWN")

    _assert_refused(payload, "CANDIDATE_RECONCILIATION_UNKNOWN")


def test_g03_distinguishes_missing_candidate_reconciliation() -> None:
    payload = deepcopy(_valid_payload())
    payload["proposed"].append("CANDIDATE-G03-MISSING")

    _assert_refused(payload, "CANDIDATE_RECONCILIATION_MISSING")


def test_g03_distinguishes_noninitial_pipeline_gap() -> None:
    payload = deepcopy(_valid_payload())
    payload["persisted"].remove(CHILD_ID)

    _assert_refused(payload, "CANDIDATE_RECONCILIATION_GAP")


def test_g03_refuses_absent_lineage_parent() -> None:
    payload = deepcopy(_valid_payload())
    payload["candidate_lineages"][1]["parent_ids"] = ["CANDIDATE-G03-ABSENT"]
    _reseal_body_bindings(payload)

    _assert_refused(payload, "CANDIDATE_LINEAGE_UNRESOLVED")


def test_g03_refuses_absent_crossover_parent() -> None:
    payload = deepcopy(_valid_payload())
    payload["candidate_lineages"][1]["crossover_parent_ids"] = [
        "CANDIDATE-G03-ABSENT"
    ]
    _reseal_body_bindings(payload)

    _assert_refused(payload, "CANDIDATE_LINEAGE_UNRESOLVED")


def test_g03_refuses_lineage_cycle() -> None:
    payload = deepcopy(_valid_payload())
    payload["candidate_lineages"][0]["parent_ids"] = [CHILD_ID]
    _reseal_body_bindings(payload)

    _assert_refused(payload, "CANDIDATE_LINEAGE_UNRESOLVED")


def test_g03_refuses_genome_body_not_bound_to_sealed_content_hash() -> None:
    payload = deepcopy(_valid_payload())
    payload["candidate_genomes"][0]["canonical_claim"] = "altered canonical bytes"

    _assert_refused(payload, "CANDIDATE_GENOME_RECEIPT_BINDING_INVALID")


def test_g03_refuses_lineage_body_not_bound_to_sealed_content_hash() -> None:
    payload = deepcopy(_valid_payload())
    payload["candidate_lineages"][0]["island_id"] = "ISLAND-G03-ALTERED"

    _assert_refused(payload, "CANDIDATE_LINEAGE_RECEIPT_BINDING_INVALID")


def test_g03_refuses_uncited_candidate_or_lineage_body() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["evidence_ids"].remove(CHILD_LINEAGE_ID)
    _reseal_gate(payload)

    _assert_refused(payload, "SCHEMA_LINEAGE_COUNT_EVIDENCE_UNCITED")


def test_g03_refuses_unsupported_pass_decision() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "SCHEMA_LINEAGE_COUNT_PASS_UNSUPPORTED")


def test_g03_must_be_non_waivable() -> None:
    payload = deepcopy(_valid_payload())
    payload["gate_decision"]["non_waivable"] = False
    _reseal_gate(payload)

    _assert_refused(payload, "GATE_DECISION_INVALID")


def test_g03_reconciliation_failure_precedes_unsupported_pass_refusal() -> None:
    payload = deepcopy(_valid_payload())
    payload["proposed"].append("CANDIDATE-G03-MISSING")
    payload["gate_decision"]["decision"] = "NOT_REQUIRED"
    _reseal_gate(payload)

    _assert_refused(payload, "CANDIDATE_RECONCILIATION_MISSING")


def test_g03_absent_evidence_document_is_incomplete_not_spec_gap() -> None:
    payload = deepcopy(_valid_payload())
    del payload["candidate_genomes"]

    _assert_refused(payload, "SCHEMA_LINEAGE_COUNT_INCOMPLETE")


def test_g03_malformed_evidence_document_is_incomplete_not_spec_gap() -> None:
    payload = deepcopy(_valid_payload())
    payload["candidate_lineages"] = "not-a-sealed-sequence"

    _assert_refused(payload, "SCHEMA_LINEAGE_COUNT_INCOMPLETE")


def test_g03_refuses_malformed_candidate_genome() -> None:
    payload = deepcopy(_valid_payload())
    del payload["candidate_genomes"][0]["canonical_claim"]

    _assert_refused(payload, "CANDIDATE_GENOME_INVALID")


def test_g03_refuses_schema_valid_but_unevolvable_hypothesis() -> None:
    payload = deepcopy(_valid_payload())
    payload["candidate_genomes"][0]["alternative_hypothesis_ids"] = []
    _reseal_body_bindings(payload)

    _assert_refused(payload, "CANDIDATE_GENOME_INCOMPLETE")


def test_g03_refuses_malformed_candidate_lineage() -> None:
    payload = deepcopy(_valid_payload())
    del payload["candidate_lineages"][0]["island_id"]

    _assert_refused(payload, "CANDIDATE_LINEAGE_INVALID")


def test_g03_refuses_genome_lineage_id_mismatch() -> None:
    payload = deepcopy(_valid_payload())
    payload["candidate_genomes"][0]["lineage_id"] = "LINEAGE-G03-OTHER"
    _reseal_body_bindings(payload)

    _assert_refused(payload, "CANDIDATE_LINEAGE_MISMATCH")


def test_g03_refuses_duplicate_reconciliation_identity() -> None:
    payload = deepcopy(_valid_payload())
    payload["generated"].append(ROOT_ID)

    _assert_refused(payload, "CANDIDATE_RECONCILIATION_INPUT_INVALID")
