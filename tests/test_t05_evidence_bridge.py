from __future__ import annotations

import hashlib
import json
from copy import deepcopy
from pathlib import Path

import pytest

from epistemic_foundry.adapters.v4_t05.evidence_bridge import (
    EvidenceProjectionError,
    _execution_targets,
    prepare_research_snapshot,
)
from epistemic_foundry.budgets import build_budget_envelope
from epistemic_foundry.contracts import validate_artifact
from epistemic_foundry.domain.evolution_hashing import (
    canonical_json as evolution_canonical_json,
)
from epistemic_foundry.domain.hashing import canonical_json, hash_excluding


def _paper_input(
    *,
    paper_slug: str = "paper-a",
    claim_id: str = "clm-1",
) -> tuple[dict, str, bytes, str, bytes]:
    source_text = "# Results\n\nObserved alpha increased.\n"
    quote = "Observed alpha increased."
    start = source_text.index(quote)
    end = start + len(quote)
    source_bytes = source_text.encode("utf-8")
    source_sha256 = hashlib.sha256(source_bytes).hexdigest()
    evidence = {
        "schema_version": 2,
        "artifact_type": "paper_evidence",
        "paper_slug": paper_slug,
        "source": {
            "kind": "text_md",
            "relative_path": f"papers/{paper_slug}/text.md",
            "sha256": source_sha256,
        },
        "anchors": [
            {
                "anchor_id": f"ANC-{paper_slug}",
                "paper_slug": paper_slug,
                "source_kind": "text_md",
                "section": "results",
                "page_start": None,
                "page_end": None,
                "paragraph_index": 0,
                "char_start": start,
                "char_end": end,
                "quote": quote,
                "quote_sha256": hashlib.sha256(quote.encode("utf-8")).hexdigest(),
                "source_sha256": source_sha256,
                "locator_quality": "exact",
                "evidence_kind": "body_text",
                "figure_id": None,
            }
        ],
        "claims": [
            {
                "claim_id": claim_id,
                "text": quote,
                "claim_type": "finding",
                "epistemic_status": "author_claimed",
                "supporting_anchor_ids": [f"ANC-{paper_slug}"],
                "counter_anchor_ids": [],
            }
        ],
    }
    evidence_bytes = canonical_json(evidence)
    evidence_path = f"docs/papers/{paper_slug}/evidence_v2.json"
    source_path = f"docs/papers/{paper_slug}/text.md"
    entry = {
        "evidence_v2_file": evidence_path,
        "evidence_v2_sha256": hashlib.sha256(evidence_bytes).hexdigest(),
        "source_file": source_path,
        "dependency_cluster_id": f"DC-{paper_slug}",
        "lane_assignments": {
            "support": {"state": "SEARCHED_WITH_RESULTS", "claim_ids": [claim_id]},
            "counter": {"state": "UNSEARCHED", "claim_ids": []},
            "null": {"state": "UNSEARCHED", "claim_ids": []},
            "boundary": {"state": "SEARCHED_NONE", "claim_ids": []},
            "method": {"state": "SEARCHED_NONE", "claim_ids": []},
        },
    }
    return entry, evidence_path, evidence_bytes, source_path, source_bytes


def _canonical_claim_id(paper_slug: str, source_claim_id: str) -> str:
    return "CLM-" + hashlib.sha256(
        f"{paper_slug}\0{source_claim_id}".encode("utf-8")
    ).hexdigest()


def _brief(entries: list[dict]) -> dict:
    return {
        "brief_id": "BR-EGRAPH-1",
        "research_question": "What explains the observed alpha response?",
        "evidence_sources": entries,
        "hidden_evaluation": {
            "kind": "simulation_validation",
            "simulation_case_ids": ["SIM-SEALED-1"],
        },
        "execution_targets": [],
    }


def _execution_target_with_budget(soft_cost_amount: float) -> dict:
    target_manifest = json.loads(
        (Path(__file__).parents[1] / "examples" / "sample_validation_target.json")
        .read_text(encoding="utf-8")
    )
    budget = build_budget_envelope(
        enforcement="HARD_PREALLOCATED",
        hard_limits={"calls": 1},
        soft_cost_currency="USD",
        soft_cost_amount=soft_cost_amount,
        metering_authority="test fixture",
        breach_policy="CANCEL",
        budget_id="BE-T05-WIRE-NUMBER",
        created_at="2026-08-27T00:00:00Z",
    )
    digest = "sha256:" + "a" * 64
    return {
        "target_id": "TARGET-T05-WIRE-NUMBER",
        "genome_kind": "experiment",
        "prompt_genome": False,
        "execution_kind": "simulation",
        "validation_plan_id": "VP-T05-WIRE-NUMBER",
        "protected_artifact_hashes": {
            "equations": digest,
            "units": digest,
            "initial_conditions": digest,
            "evaluator": digest,
        },
        "public_search_scalar": {
            "metric": "metrics.rmse",
            "direction": "minimize",
        },
        "evolve_block": {
            "start_marker": "# EVOLVE-BLOCK-START",
            "end_marker": "# EVOLVE-BLOCK-END",
        },
        "candidate_execution_request": {
            "target_manifest": target_manifest,
            "budget_envelope": budget,
        },
    }


@pytest.mark.parametrize("amount", [0.0, -0.0, 2.0, 0.125])
def test_execution_target_preserves_domain_hashed_budget_number_tokens(
    amount: float,
) -> None:
    target = _execution_target_with_budget(amount)
    original = deepcopy(target)

    projected = _execution_targets([target])[0]
    budget = projected["candidate_execution_request"]["budget_envelope"]

    assert target == original
    assert projected is not target
    assert type(budget["soft_cost_amount"]) is float
    assert budget["budget_hash"] == hash_excluding(budget, "budget_hash")
    assert canonical_json(budget) == canonical_json(
        original["candidate_execution_request"]["budget_envelope"]
    )


def test_execution_target_rejects_invalid_budget_self_hash_before_snapshot() -> None:
    target = _execution_target_with_budget(0.0)
    target["candidate_execution_request"]["budget_envelope"]["budget_hash"] = (
        "sha256:" + "0" * 64
    )

    with pytest.raises(EvidenceProjectionError, match="budget_envelope.budget_hash"):
        _execution_targets([target])


def _semantic_normalization() -> dict:
    return {
        "version": 1,
        "verbatim_text": "Observed alpha increased.",
        "claim_type": "observation",
        "author_stance": "asserted",
        "subject": "alpha",
        "relation": "increased",
        "object": "observed response",
        "direction": "positive",
        "scope": {
            "domain": "fixture",
            "population": None,
            "entity_type": "alpha system",
            "entity_subtype": None,
            "unit_of_analysis": None,
            "setting": None,
            "geography": None,
            "jurisdiction": None,
            "language": "en",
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
        },
        "method_ids": ["METHOD-1"],
        "dataset_family_id": None,
        "quantitative": {
            "effect_size": None,
            "effect_size_type": None,
            "ci_low": None,
            "ci_high": None,
            "p_value": None,
            "sample_size": None,
            "magnitude_text": None,
        },
        "hedging_level": 0,
        "evidence_layer": "direct_measurement",
        "extraction_confidence": 1.0,
        "provenance": {
            "parser_version": "claim-forge-fixture-1",
            "extractor_model": "fixture",
            "prompt_hash": "sha256:" + "a" * 64,
            "created_at": "2026-08-25T00:00:00Z",
            "human_review": "unreviewed",
        },
        "claim_status": "candidate",
        "construct_ids": [],
        "integrity_flags": ["none"],
        "lifecycle_event_ids": ["CLE-1"],
        "supersedes_claim_id": None,
    }


def test_projection_emits_deterministic_source_bound_evidence_graph() -> None:
    entry, evidence_path, evidence_bytes, source_path, source_bytes = _paper_input()
    brief = _brief([entry])
    normalizations = {"clm-1": _semantic_normalization()}
    canonical_claim_id = _canonical_claim_id("paper-a", "clm-1")
    original_brief = deepcopy(brief)
    original_normalizations = deepcopy(normalizations)

    first = prepare_research_snapshot(
        brief=brief,
        evidence_files={evidence_path: evidence_bytes},
        source_files={source_path: source_bytes},
        semantic_normalizations=normalizations,
    )
    second = prepare_research_snapshot(
        brief=brief,
        evidence_files={evidence_path: evidence_bytes},
        source_files={source_path: source_bytes},
        semantic_normalizations=normalizations,
    )

    assert first == second
    assert brief == original_brief
    assert normalizations == original_normalizations
    assert first["claim_candidate_count"] == 1
    assert first["claim_card_count"] == 1
    assert first["unresolved_claim_count"] == 0
    paper = first["papers"][0]
    assert paper["evidence_v2_hash_status"] == "DECLARED_MATCH"
    assert paper["anchor_bindings"] == [
        {
            "anchor_id": "ANC-paper-a",
            "span_id": paper["source_spans"][0]["span_id"],
            "quote_hash": paper["source_spans"][0]["text_hash"],
        }
    ]
    validate_artifact("source-span", paper["source_spans"][0])
    validate_artifact("claim-card", paper["claim_cards"][0])
    assert paper["claim_cards"][0]["claim_id"] == canonical_claim_id
    assert paper["claim_card_bindings"] == [
        {
            "source_claim_id": "clm-1",
            "claim_card_id": canonical_claim_id,
        }
    ]
    assert first["evidence_pack"]["supporting_ids"] == [canonical_claim_id]
    supporting = {
        artifact["artifact_id"]: artifact
        for artifact in first["supporting_artifacts"]
    }
    pack = first["evidence_pack"]
    assert len(pack["search_lane_receipt_ids"]) == 11
    assert {
        pack["retrieval_manifest_id"],
        pack["retrieval_run_id"],
        pack["bias_risk_register_id"],
        *pack["search_lane_receipt_ids"],
    }.issubset(supporting)
    assert all(
        artifact["content_hash"]
        == "sha256:"
        + hashlib.sha256(evolution_canonical_json(artifact["document"])).hexdigest()
        for artifact in supporting.values()
    )
    receipts = [
        supporting[receipt_id]["document"]
        for receipt_id in pack["search_lane_receipt_ids"]
    ]
    assert {receipt["search_state"] for receipt in receipts} == {"UNSEARCHED"}
    assert {receipt["sentinel_reason"] for receipt in receipts} == {
        "NOT_APPLICABLE"
    }
    certificate = next(
        artifact["document"]
        for artifact in supporting.values()
        if artifact["artifact_type"] == "search_completeness_certificate"
    )
    assert certificate["certificate_hash"] == pack[
        "completeness_certificate_hash"
    ]
    assert certificate["completion_state"] == "NOT_REQUIRED"
    assert certificate["novelty_claim_ceiling"] == "NOT_ASSESSED"

    graph = first["evidence_graph"]
    assert graph["unsearched_lane_node_ids"] == [
        "lane:paper-a:counter",
        "lane:paper-a:null",
    ]
    relations = {
        (edge["source_node_id"], edge["target_node_id"], edge["relation"])
        for edge in graph["edges"]
    }
    candidate_node = next(
        node for node in graph["nodes"] if node["node_type"] == "CLAIM_CANDIDATE"
    )
    assert candidate_node["source_claim_id"] == "clm-1"
    assert candidate_node["canonical_claim_id"] == canonical_claim_id
    span_node_id = f"source-span:{paper['source_spans'][0]['span_id']}"
    assert ("document:paper-a", span_node_id, "CONTAINS_SOURCE_SPAN") in relations
    assert (
        span_node_id,
        "claim-candidate:paper-a:clm-1",
        "GROUNDS_CLAIM_CANDIDATE",
    ) in relations
    assert (
        "claim-candidate:paper-a:clm-1",
        f"claim-card:{canonical_claim_id}",
        "NORMALIZED_AS_CLAIM_CARD",
    ) in relations
    assert (
        f"claim-card:{canonical_claim_id}",
        "lane:paper-a:support",
        "CLASSIFIED_IN_LANE",
    ) in relations
    assert (
        f"claim-card:{canonical_claim_id}",
        "dependency-cluster:DC-paper-a",
        "MEMBER_OF_DEPENDENCY_CLUSTER",
    ) in relations


def test_partial_semantic_normalization_remains_typed_unresolved() -> None:
    entry, evidence_path, evidence_bytes, source_path, source_bytes = _paper_input()
    snapshot = prepare_research_snapshot(
        brief=_brief([entry]),
        evidence_files={evidence_path: evidence_bytes},
        source_files={source_path: source_bytes},
        semantic_normalizations={"clm-1": {"subject": "alpha"}},
    )

    candidate = snapshot["papers"][0]["claim_candidates"][0]
    assert candidate["semantic_resolution"]["status"] == "UNRESOLVED"
    assert candidate["semantic_resolution"]["reason_codes"] == [
        "SEMANTIC_FIELDS_MISSING"
    ]
    assert snapshot["claim_card_count"] == 0
    assert snapshot["unresolved_claim_count"] == 1
    assert snapshot["evidence_pack"]["supporting_ids"] == []
    assert not any(
        node["node_type"] == "CLAIM_CARD"
        for node in snapshot["evidence_graph"]["nodes"]
    )


def test_complete_but_noncanonical_semantics_remain_unresolved() -> None:
    entry, evidence_path, evidence_bytes, source_path, source_bytes = _paper_input()
    normalization = _semantic_normalization()
    normalization["direction"] = "invented-direction"
    snapshot = prepare_research_snapshot(
        brief=_brief([entry]),
        evidence_files={evidence_path: evidence_bytes},
        source_files={source_path: source_bytes},
        semantic_normalizations={"clm-1": normalization},
    )

    candidate = snapshot["papers"][0]["claim_candidates"][0]
    assert candidate["semantic_resolution"]["reason_codes"] == [
        "SEMANTIC_NORMALIZATION_SCHEMA_INVALID"
    ]
    assert snapshot["claim_card_count"] == 0
    assert snapshot["evidence_pack"]["supporting_ids"] == []


def test_semantic_normalization_cannot_rewrite_claim_text() -> None:
    entry, evidence_path, evidence_bytes, source_path, source_bytes = _paper_input()
    normalization = _semantic_normalization()
    normalization["verbatim_text"] = "A rewritten claim."
    snapshot = prepare_research_snapshot(
        brief=_brief([entry]),
        evidence_files={evidence_path: evidence_bytes},
        source_files={source_path: source_bytes},
        semantic_normalizations={"clm-1": normalization},
    )

    candidate = snapshot["papers"][0]["claim_candidates"][0]
    assert candidate["semantic_resolution"]["reason_codes"] == [
        "SEMANTIC_NORMALIZATION_VERBATIM_MISMATCH"
    ]
    assert snapshot["claim_card_count"] == 0


def test_source_offsets_replay_paper_curation_newline_normalization() -> None:
    entry, evidence_path, evidence_bytes, source_path, source_bytes = _paper_input()
    crlf_source_bytes = source_bytes.replace(b"\n", b"\r\n")
    snapshot = prepare_research_snapshot(
        brief=_brief([entry]),
        evidence_files={evidence_path: evidence_bytes},
        source_files={source_path: crlf_source_bytes},
    )

    paper = snapshot["papers"][0]
    assert paper["source"]["sha256"] == hashlib.sha256(source_bytes).hexdigest()
    assert paper["source"]["raw_file_content_hash"] == (
        "sha256:" + hashlib.sha256(crlf_source_bytes).hexdigest()
    )
    assert paper["source"]["text_representation"] == "canonical_unicode"
    assert paper["source_spans"][0]["verbatim_text"] == "Observed alpha increased."


def test_source_offsets_replay_legacy_utf16_low_code_unit_projection() -> None:
    paper_slug = "paper-legacy-unicode"
    source_text = "# Equation\n\nMarginal response 𝜕A/𝜕g.\n"
    legacy_text = "".join(
        chr(ord(character) & 0xFFFF) if ord(character) > 0xFFFF else character
        for character in source_text
    )
    quote = "Marginal response 휕A/휕g."
    start = legacy_text.index(quote)
    end = start + len(quote)
    declared_source_hash = hashlib.sha256(legacy_text.encode("utf-8")).hexdigest()
    claim_id = "clm-legacy-unicode"
    anchor_id = "ANC-legacy-unicode"
    evidence = {
        "schema_version": 2,
        "artifact_type": "paper_evidence",
        "paper_slug": paper_slug,
        "source": {
            "kind": "text_md",
            "relative_path": f"papers/{paper_slug}/text.md",
            "sha256": declared_source_hash,
        },
        "anchors": [
            {
                "anchor_id": anchor_id,
                "paper_slug": paper_slug,
                "source_kind": "text_md",
                "section": "equation",
                "page_start": None,
                "page_end": None,
                "paragraph_index": 0,
                "char_start": start,
                "char_end": end,
                "quote": quote,
                "quote_sha256": hashlib.sha256(quote.encode("utf-8")).hexdigest(),
                "source_sha256": declared_source_hash,
                "locator_quality": "exact",
                "evidence_kind": "body_text",
                "figure_id": None,
            }
        ],
        "claims": [
            {
                "claim_id": claim_id,
                "text": quote,
                "claim_type": "method",
                "epistemic_status": "author_claimed",
                "supporting_anchor_ids": [anchor_id],
                "counter_anchor_ids": [],
            }
        ],
    }
    evidence_bytes = canonical_json(evidence)
    evidence_path = f"docs/papers/{paper_slug}/evidence_v2.json"
    source_path = f"docs/papers/{paper_slug}/text.md"
    entry = {
        "evidence_v2_file": evidence_path,
        "evidence_v2_sha256": hashlib.sha256(evidence_bytes).hexdigest(),
        "source_file": source_path,
        "dependency_cluster_id": f"DC-{paper_slug}",
        "lane_assignments": {
            "support": {"state": "SEARCHED_WITH_RESULTS", "claim_ids": [claim_id]},
            "counter": {"state": "UNSEARCHED", "claim_ids": []},
            "null": {"state": "UNSEARCHED", "claim_ids": []},
            "boundary": {"state": "UNSEARCHED", "claim_ids": []},
            "method": {"state": "SEARCHED_WITH_RESULTS", "claim_ids": [claim_id]},
        },
    }

    source_bytes = source_text.encode("utf-8")
    snapshot = prepare_research_snapshot(
        brief=_brief([entry]),
        evidence_files={evidence_path: evidence_bytes},
        source_files={source_path: source_bytes},
    )

    paper = snapshot["papers"][0]
    assert paper["source"]["sha256"] == declared_source_hash
    assert paper["source"]["raw_file_content_hash"] == (
        "sha256:" + hashlib.sha256(source_bytes).hexdigest()
    )
    assert paper["source"]["text_representation"] == (
        "legacy_utf16_low_code_unit_projection"
    )
    assert paper["source_spans"][0]["verbatim_text"] == quote


def test_projection_rejects_evidence_hash_and_anchor_position_drift() -> None:
    entry, evidence_path, evidence_bytes, source_path, source_bytes = _paper_input()
    changed_hash_entry = deepcopy(entry)
    changed_hash_entry["evidence_v2_sha256"] = "0" * 64
    with pytest.raises(EvidenceProjectionError, match="evidence_v2 hash mismatch"):
        prepare_research_snapshot(
            brief=_brief([changed_hash_entry]),
            evidence_files={evidence_path: evidence_bytes},
            source_files={source_path: source_bytes},
        )

    changed_evidence = json.loads(evidence_bytes)
    changed_evidence["anchors"][0]["char_start"] += 1
    changed_evidence_bytes = canonical_json(changed_evidence)
    changed_position_entry = deepcopy(entry)
    changed_position_entry["evidence_v2_sha256"] = hashlib.sha256(
        changed_evidence_bytes
    ).hexdigest()
    with pytest.raises(EvidenceProjectionError, match="quote does not match"):
        prepare_research_snapshot(
            brief=_brief([changed_position_entry]),
            evidence_files={evidence_path: changed_evidence_bytes},
            source_files={source_path: source_bytes},
        )


def test_projection_rejects_duplicate_claim_ids_across_documents() -> None:
    first = _paper_input(paper_slug="paper-a", claim_id="clm-dup")
    second = _paper_input(paper_slug="paper-b", claim_id="clm-dup")
    entries = [first[0], second[0]]
    evidence_files = {first[1]: first[2], second[1]: second[2]}
    source_files = {first[3]: first[4], second[3]: second[4]}

    with pytest.raises(EvidenceProjectionError, match="globally unique"):
        prepare_research_snapshot(
            brief=_brief(entries),
            evidence_files=evidence_files,
            source_files=source_files,
        )
