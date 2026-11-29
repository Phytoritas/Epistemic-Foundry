from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path

import pytest

import epistemic_foundry.adapters.v4_t05.native_driver as native_driver_module
from epistemic_foundry.contracts import validate_artifact
from epistemic_foundry.adapters.v4_t05.evidence_bridge import (
    EvidenceProjectionError,
    prepare_research_snapshot,
)
from epistemic_foundry.adapters.v4_t05.native_driver import (
    _admit_generated_candidate,
    _seed_candidate,
    drive_native_evolution,
)
from epistemic_foundry.adapters.v4_t05.local_ports import (
    LocalPortConfigurationError,
    _refuse_concealed_material,
)
from epistemic_foundry.adapters.v4_t05.findings import AdapterGateError
from epistemic_foundry.adapters.v4_t05.public_evaluator import (
    _assert_concealment_free,
)
from epistemic_foundry.adapters.v4_t05.runtime import (
    _assert_container_result_concealment_free,
    _assert_runtime_public_material_concealment_free,
    _candidate_schema_kind_for_s05,
)
from epistemic_foundry.adapters.v4_t05.shinka_bridge import (
    COMMAND_ENV,
    RUNTIME_MANIFEST_ENV,
    SHINKA_COMMIT,
    ShinkaUnavailable,
    _Protocol,
    _QualifiedRuntime,
    _manifest_self_hash,
    _parent_dossier_for_target,
    _sanitized_environment,
    eligible_execution_target,
    run_shinka_generation,
)
from epistemic_foundry.domain.hashing import canonical_json, sha256_hex
from epistemic_foundry.evaluation.fitness import FITNESS_DIMENSIONS
from epistemic_foundry.evolution_chamber.genome import build_hypothesis_genome
from epistemic_foundry.security.concealed_material import (
    ConcealedMaterialViolation,
    MAX_ENCODED_REPRESENTATIONS,
    MAX_FORBIDDEN_MATERIAL_VALUE_BYTES,
    MAX_FORBIDDEN_MATERIAL_VALUES,
    assert_no_hidden_material as _assert_no_hidden_material,
    concealed_material_guard as _concealed_material_guard,
)


CANONICAL_C1 = "CLM-" + hashlib.sha256(b"paper-1\0C1").hexdigest()
STATISTICAL_PLAN_BYTES = canonical_json(
    {
        "alpha_spend_per_test": 0.005,
        "initial_alpha_budget": 0.05,
        "multiplicity_method": "Bonferroni",
        "selection_mechanism": "preregistered generation-wise family",
        "target_error_rate": 0.05,
        "testing_policy": "alpha_spending",
    }
)
STATISTICAL_PLAN_HASH = sha256_hex(STATISTICAL_PLAN_BYTES)


@pytest.mark.parametrize(
    ("submitted", "expected"),
    [
        ("challenge", "challenge-genome"),
        ("experiment", "experiment-genome"),
        ("hypothesis", "hypothesis-genome"),
        ("experiment-genome", "experiment-genome"),
        ("prompt", "prompt"),
        ("unknown-kind", "unknown-kind"),
    ],
)
def test_runtime_maps_only_declared_population_kinds_to_s05_schema_names(
    submitted: str, expected: str
) -> None:
    assert _candidate_schema_kind_for_s05(submitted) == expected


def test_runtime_candidate_kind_mapping_is_exact_and_does_not_repair_input() -> None:
    assert _candidate_schema_kind_for_s05(" experiment ") == " experiment "
    with pytest.raises(AdapterGateError, match="candidate_kind must be"):
        _candidate_schema_kind_for_s05("")


def test_shinka_parent_selection_filters_by_target_genome_kind_before_recency() -> None:
    experiment = _seed_candidate(
        {
            "artifact_id": "EG-SOURCE",
            "population_type": "experiment",
            "genome": {
                "experiment_genome_id": "EG-TYPED-PARENT",
                "target_hypothesis_ids": ["HG-ROOT"],
                "design_type": "simulation",
                "intervention": "run the admitted solver",
                "comparator": "analytic reference",
                "outcomes": ["public RMSE"],
                "controls": ["fixed evaluator"],
                "sample_or_compute_budget": "one bounded batch",
                "expected_information_gain": 0,
                "risk_class": "low",
                "validation_plan_id": "VP-TYPED-PARENT",
            },
        }
    )
    newer_hypothesis = {
        "candidate_id": "HG-NEWER-TARGET-MATCH",
        "generation": 3,
        "genome": {"genome_id": "HG-NEWER-TARGET-MATCH"},
        "brief": {"validation_plan": {"target_id": "TARGET-TYPED-PARENT"}},
    }
    target = {
        "target_id": "TARGET-TYPED-PARENT",
        "genome_kind": "experiment",
        "validation_plan_id": "VP-TYPED-PARENT",
    }

    selected = _parent_dossier_for_target(
        target, [experiment, newer_hypothesis]
    )

    assert selected["candidate_id"] == "EG-TYPED-PARENT"


def test_shinka_explicit_experiment_parent_can_use_unambiguous_genome_identity() -> None:
    experiment = _seed_candidate(
        {
            "artifact_id": "EG-SOURCE",
            "population_type": "experiment",
            "genome": {
                "experiment_genome_id": "EG-BARE-TYPED-PARENT",
                "target_hypothesis_ids": ["HG-ROOT"],
                "design_type": "simulation",
                "intervention": "run the admitted solver",
                "comparator": "analytic reference",
                "outcomes": ["public RMSE"],
                "controls": ["fixed evaluator"],
                "sample_or_compute_budget": "one bounded batch",
                "expected_information_gain": 0,
                "risk_class": "low",
                "validation_plan_id": "VP-BARE-TYPED-PARENT",
            },
        }
    )
    del experiment["candidate_id"]
    selected = _parent_dossier_for_target(
        {
            "target_id": "TARGET-BARE-TYPED-PARENT",
            "genome_kind": "experiment",
            "validation_plan_id": "VP-BARE-TYPED-PARENT",
            "parent_candidate_id": "EG-BARE-TYPED-PARENT",
        },
        [experiment],
    )

    assert selected["genome"]["experiment_genome_id"] == "EG-BARE-TYPED-PARENT"


def test_shinka_same_generation_parent_tie_is_input_order_independent() -> None:
    def experiment(genome_id: str) -> dict:
        return _seed_candidate(
            {
                "artifact_id": f"{genome_id}-SOURCE",
                "population_type": "experiment",
                "genome": {
                    "experiment_genome_id": genome_id,
                    "target_hypothesis_ids": ["HG-ROOT"],
                    "design_type": "simulation",
                    "intervention": "run the admitted solver",
                    "comparator": "analytic reference",
                    "outcomes": ["public RMSE"],
                    "controls": ["fixed evaluator"],
                    "sample_or_compute_budget": "one bounded batch",
                    "expected_information_gain": 0,
                    "risk_class": "low",
                    "validation_plan_id": "VP-DETERMINISTIC-PARENT",
                },
            }
        )

    lower = experiment("EG-DETERMINISTIC-A")
    higher = experiment("EG-DETERMINISTIC-Z")
    target = {
        "target_id": "TARGET-DETERMINISTIC-PARENT",
        "genome_kind": "experiment",
        "validation_plan_id": "VP-DETERMINISTIC-PARENT",
    }

    forward = _parent_dossier_for_target(target, [lower, higher])
    reverse = _parent_dossier_for_target(target, [higher, lower])

    assert forward["candidate_id"] == "EG-DETERMINISTIC-Z"
    assert reverse["candidate_id"] == "EG-DETERMINISTIC-Z"


def test_shinka_explicit_parent_of_wrong_genome_kind_is_refused() -> None:
    target = {
        "target_id": "TARGET-TYPED-PARENT",
        "genome_kind": "experiment",
        "validation_plan_id": "VP-TYPED-PARENT",
        "parent_candidate_id": "HG-WRONG-TYPE",
    }
    wrong_type = {
        "candidate_id": "HG-WRONG-TYPE",
        "generation": 4,
        "genome": {"genome_id": "HG-WRONG-TYPE"},
        "brief": {"validation_plan": {"target_id": "TARGET-TYPED-PARENT"}},
    }

    with pytest.raises(ShinkaUnavailable, match="does not resolve"):
        _parent_dossier_for_target(target, [wrong_type])


def test_shinka_parent_selection_refuses_unsupported_target_genome_kind() -> None:
    with pytest.raises(ShinkaUnavailable, match="genome kind is unsupported"):
        _parent_dossier_for_target(
            {
                "target_id": "TARGET-PROMPT",
                "genome_kind": "prompt",
                "validation_plan_id": "VP-PROMPT",
            },
            [],
        )


def test_shinka_child_profile_is_bound_to_disposable_generation_root(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    inherited_profile = tmp_path / "must-not-be-inherited"
    sandbox_home = tmp_path / "generation-home"
    sandbox_home.mkdir()
    monkeypatch.setenv("HOME", str(inherited_profile))
    monkeypatch.setenv("USERPROFILE", str(inherited_profile))
    runtime = _QualifiedRuntime(
        python=tmp_path / "python",
        runner=tmp_path / "runner",
        wheel=tmp_path / "wheel",
        wheel_inventory=tmp_path / "wheel-inventory",
        dependency_lock=tmp_path / "dependency-lock",
        source_inventory=tmp_path / "source-inventory",
        compatibility_patch_inventory=tmp_path / "compatibility-patch-inventory",
        manifest=tmp_path / "runtime-manifest",
        digests={},
    )

    environment = _sanitized_environment(runtime, sandbox_home=sandbox_home)

    assert environment["HOME"] == str(sandbox_home)
    assert environment["USERPROFILE"] == str(sandbox_home)
    assert str(inherited_profile) not in environment.values()


def test_executable_seed_uses_node_stable_numbers_and_closed_checkpoint_dossier() -> None:
    seed = {
        "artifact_id": "EG-SOURCE",
        "population_type": "experiment",
        "genome": {
            "experiment_genome_id": "EG-SEED",
            "target_hypothesis_ids": ["HG-SEED"],
            "design_type": "simulation",
            "intervention": "run solver",
            "comparator": "baseline solver",
            "outcomes": ["public RMSE"],
            "controls": [],
            "sample_or_compute_budget": "one bounded run",
            "expected_information_gain": 1.0,
            "risk_class": "low",
            "validation_plan_id": "VP-SEED",
        },
    }
    dossier = _seed_candidate(seed)
    assert dossier["genome"]["expected_information_gain"] == 1
    assert type(dossier["genome"]["expected_information_gain"]) is int
    dossier["admission"] = "PENDING"
    dossier["admission_record"] = {"status": "PENDING", "target_id": "TARGET-1"}
    observed_proposal: dict = {}

    def admit(proposal):
        observed_proposal.update(proposal)
        return {
            "candidate_id": dossier["candidate_id"],
            "candidate_artifact_id": dossier["artifact_id"],
            "execution_eligible": True,
            "source_hash": proposal["source_hash"],
            "admission": {
                "candidate_content_hash": "sha256:" + "d" * 64,
                "status": "ADMITTED",
            },
        }

    _admit_generated_candidate(
        dossier,
        admit,
        {"target_id": "TARGET-1", "source_text": "return baseline(x)\n"},
    )
    assert dossier["admission"] == "ADMITTED"
    assert observed_proposal["implementation_binding"]["target_id"] == "TARGET-1"
    assert not ({"source_text", "source_hash", "implementation_binding"} & set(dossier))

    blocked = _seed_candidate(seed)
    blocked["admission"] = "PENDING"
    blocked["admission_record"] = {"status": "PENDING", "target_id": "TARGET-1"}
    _admit_generated_candidate(
        blocked,
        lambda proposal: {
            **proposal,
            "candidate_artifact_id": blocked["artifact_id"],
            "execution_eligible": False,
            "admission": {
                "candidate_content_hash": "sha256:" + "e" * 64,
                "status": "INELIGIBLE",
            },
        },
        {"target_id": "TARGET-1", "source_text": "return baseline(x)\n"},
    )
    assert blocked["admission"] == "BLOCKED_ADMISSION_INELIGIBLE"


def _claim_normalization() -> dict:
    return {
        "version": 1,
        "verbatim_text": "Alpha is associated with beta response.",
        "claim_type": "association",
        "author_stance": "asserted",
        "subject": "alpha",
        "relation": "is associated with",
        "object": "beta response",
        "direction": "unknown",
        "scope": {
            "domain": "fixture",
            "population": None,
            "entity_type": "alpha-beta system",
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
        "method_ids": [],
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


def _evidence_inputs() -> tuple[dict, dict[str, bytes], dict[str, bytes]]:
    source = "alpha β response\nnull response"
    quote = "alpha β response"
    source_bytes = source.encode()
    source_hash = hashlib.sha256(source_bytes).hexdigest()
    evidence = {
        "schema_version": 2,
        "artifact_type": "paper_evidence",
        "paper_slug": "paper-1",
        "source": {
            "kind": "text_md",
            "relative_path": "papers/paper-1/text.md",
            "sha256": source_hash,
        },
        "anchors": [
            {
                "anchor_id": "A1",
                "paper_slug": "paper-1",
                "source_kind": "text_md",
                "section": "results",
                "page_start": None,
                "page_end": None,
                "paragraph_index": 0,
                "char_start": 0,
                "char_end": len(quote),
                "quote": quote,
                "quote_sha256": hashlib.sha256(quote.encode()).hexdigest(),
                "source_sha256": source_hash,
                "locator_quality": "exact",
                "evidence_kind": "text",
                "figure_id": None,
            }
        ],
        "claims": [
            {
                "claim_id": "C1",
                "text": "Alpha is associated with beta response.",
                "claim_type": "association",
                "epistemic_status": "reported",
                "supporting_anchor_ids": ["A1"],
                "counter_anchor_ids": [],
            }
        ],
    }
    lane_assignments = {
        "support": {"state": "SEARCHED_WITH_RESULTS", "claim_ids": ["C1"]},
        "counter": {"state": "UNSEARCHED", "claim_ids": []},
        "null": {"state": "UNSEARCHED", "claim_ids": []},
        "boundary": {"state": "SEARCHED_NONE", "claim_ids": []},
        "method": {"state": "SEARCHED_NONE", "claim_ids": []},
    }
    brief = {
        "brief_id": "BR-1",
        "research_question": "What mechanism links alpha to beta response?",
        "evidence_sources": [
            {
                "evidence_v2_file": "docs/papers/paper-1/evidence_v2.json",
                "source_file": "docs/papers/paper-1/text.md",
                "dependency_cluster_id": "DC-1",
                "lane_assignments": lane_assignments,
            }
        ],
        "hidden_evaluation": {
            "kind": "simulation_validation",
            "simulation_case_ids": ["SIM-SEALED-1"],
        },
        "execution_targets": [],
    }
    return (
        brief,
        {"docs/papers/paper-1/evidence_v2.json": canonical_json(evidence)},
        {"docs/papers/paper-1/text.md": source_bytes},
    )


def test_evidence_v2_projection_preserves_unicode_anchors_and_unsearched() -> None:
    brief, evidence_files, source_files = _evidence_inputs()
    snapshot = prepare_research_snapshot(
        brief=brief,
        evidence_files=evidence_files,
        source_files=source_files,
    )
    span = snapshot["papers"][0]["source_spans"][0]
    assert span["verbatim_text"] == "alpha β response"
    assert span["char_end"] == len("alpha β response")
    assert snapshot["evidence_pack"]["unsearched_scopes"] == [
        "counter",
        "novelty",
        "null",
    ]
    assert snapshot["claim_card_count"] == 0
    assert snapshot["papers"][0]["claim_candidates"][0]["claim_card_status"] == (
        "OMITTED_UNRESOLVED_SEMANTICS"
    )


def test_evidence_v2_projection_refuses_changed_source() -> None:
    brief, evidence_files, source_files = _evidence_inputs()
    source_files["docs/papers/paper-1/text.md"] += b" changed"
    with pytest.raises(EvidenceProjectionError, match="source hash mismatch"):
        prepare_research_snapshot(
            brief=brief,
            evidence_files=evidence_files,
            source_files=source_files,
        )


def test_public_council_projection_keeps_gaps_non_citable_and_hidden_absent() -> None:
    brief, evidence_files, source_files = _evidence_inputs()
    evidence_path = "docs/papers/paper-1/evidence_v2.json"
    evidence = json.loads(evidence_files[evidence_path])
    evidence["claims"].append(
        {
            "claim_id": "C2",
            "text": "UNRESOLVED-FULL-TEXT-CANARY",
            "claim_type": "mechanism",
            "epistemic_status": "reported",
            "supporting_anchor_ids": ["A1"],
            "counter_anchor_ids": [],
        }
    )
    evidence_files[evidence_path] = canonical_json(evidence)
    brief["semantic_normalizations"] = {"C1": _claim_normalization()}
    snapshot = prepare_research_snapshot(
        brief=brief,
        evidence_files=evidence_files,
        source_files=source_files,
    )
    snapshot["hidden_evaluation_descriptor"]["simulation_case_ids"] = [
        "HIDDEN-CANARY-NEVER-PROJECT"
    ]

    projection = native_driver_module._public_evidence(snapshot)
    encoded = canonical_json(projection)
    unresolved = [
        candidate
        for candidate in snapshot["papers"][0]["claim_candidates"]
        if candidate["semantic_resolution"]["status"] == "UNRESOLVED"
    ]
    unresolved_id = unresolved[0]["canonical_claim_id"]

    assert len(projection["claims"]) == 1
    assert projection["unresolved_claim_summary"]["candidate_count"] == 1
    assert projection["unresolved_claim_summary"][
        "canonical_unresolved_list_hash"
    ] == sha256_hex(canonical_json(unresolved))
    assert projection["projection_hash"] == native_driver_module.hash_excluding(
        projection, "projection_hash"
    )
    assert projection["evidence_pack_hash"] == sha256_hex(
        native_driver_module.canonical_json(snapshot["evidence_pack"])
    )
    assert b"UNRESOLVED-FULL-TEXT-CANARY" not in encoded
    assert b"HIDDEN-CANARY-NEVER-PROJECT" not in encoded
    assert unresolved_id.encode() not in encoded
    assert {
        (row["lane"], row["search_state"])
        for row in projection["evidence_lane_states"]
    } >= {("counter", "UNSEARCHED"), ("null", "UNSEARCHED")}

    codex_prompt = json.loads(
        native_driver_module._provider_prompt(
            lane="codex", public_evidence=projection, generation=1
        )
    )
    claude_prompt = json.loads(
        native_driver_module._provider_prompt(
            lane="claude", public_evidence=projection, generation=1
        )
    )
    assert canonical_json(codex_prompt["public_evidence"]) == canonical_json(
        claude_prompt["public_evidence"]
    )

    provider_brief = _provider(
        provider="openai_codex_cli",
        output_schema=native_driver_module.COUNCIL_SCHEMA,
    )
    provider_brief["evidence_links"] = [unresolved_id]
    with pytest.raises(
        native_driver_module.EvolutionDriverError,
        match="invented evidence links",
    ):
        native_driver_module._normalize_brief(
            provider_brief,
            known_evidence_ids={projection["claims"][0]["claim_id"]},
            target_ids=set(),
        )


def test_cross_exam_schema_binds_small_citable_sets_and_bounds_cli_bytes() -> None:
    other_id = "CLM-" + "f" * 64
    proposal_schema = native_driver_module._council_schema(
        {other_id, CANONICAL_C1}
    )
    proposal_items = proposal_schema["properties"]["evidence_links"]["items"]
    assert proposal_items["enum"] == sorted([CANONICAL_C1, other_id])
    assert "enum" not in native_driver_module.COUNCIL_SCHEMA["properties"][
        "evidence_links"
    ]["items"]

    schema = native_driver_module._cross_exam_schema(
        {other_id, CANONICAL_C1}
    )
    evidence_items = schema["properties"]["objections"]["items"][
        "properties"
    ]["evidence_links"]["items"]
    assert evidence_items["enum"] == sorted([CANONICAL_C1, other_id])
    assert "enum" not in native_driver_module.CROSS_EXAM_SCHEMA[
        "properties"
    ]["objections"]["items"]["properties"]["evidence_links"]["items"]

    empty_schema = native_driver_module._cross_exam_schema(set())
    assert "enum" not in empty_schema["properties"]["objections"]["items"][
        "properties"
    ]["evidence_links"]["items"]
    empty_proposal_schema = native_driver_module._council_schema(set())
    assert "enum" not in empty_proposal_schema["properties"]["evidence_links"][
        "items"
    ]

    oversized_ids = {f"CLM-{index:064x}" for index in range(512)}
    bounded_schema = native_driver_module._cross_exam_schema(oversized_ids)
    assert len(canonical_json(bounded_schema)) <= (
        native_driver_module._MAX_PROVIDER_OUTPUT_SCHEMA_BYTES
    )
    assert "enum" not in bounded_schema["properties"]["objections"]["items"][
        "properties"
    ]["evidence_links"]["items"]
    bounded_proposal_schema = native_driver_module._council_schema(oversized_ids)
    assert len(canonical_json(bounded_proposal_schema)) <= (
        native_driver_module._MAX_PROVIDER_OUTPUT_SCHEMA_BYTES
    )
    assert "enum" not in bounded_proposal_schema["properties"][
        "evidence_links"
    ]["items"]

    prompt = json.loads(
        native_driver_module._cross_exam_prompt(
            lane="codex", public_evidence={"claims": []}, own={}, other={}
        )
    )
    assert "exact bare claim_id" in prompt["task"]
    assert "empty evidence_links list" in prompt["task"]
    proposal_prompt = json.loads(
        native_driver_module._provider_prompt(
            lane="codex", public_evidence={"claims": []}, generation=0
        )
    )
    assert "exact bare claim_id" in proposal_prompt["task"]
    assert "empty list" in proposal_prompt["task"]


def test_cross_exam_prompt_grounds_objections_in_current_target_without_mutating_sources() -> None:
    own = {
        "mechanism": "Reviewer mechanism",
        "falsifiers": ["OWN-FALSIFIER: reject if the reviewer prediction fails."],
        "measurements": ["Reviewer endpoint"],
    }
    other = {
        "mechanism": "Current target mechanism",
        "falsifiers": [
            "CURRENT-FALSIFIER: refute if the response persists after confirmed selective restoration.",
        ],
        "measurements": ["CURRENT-MEASUREMENT: verify restoration and measure the response."],
        "scope": "Only conditions supported by the supplied studies.",
        "uncertainties": ["Selective intervention may not be feasible."],
        "validation_plan": {"design": "Conditional intervention comparison", "target_id": None},
    }
    prior = {
        "parents": [{"brief": {"falsifiers": ["PRIOR-FALSIFIER: an earlier criterion."]},
                     "unresolved_contradictions": ["An earlier draft omitted restoration verification."]}],
    }
    evidence = {"claims": [
        {"claim_id": CANONICAL_C1, "paper_id": "shared-review",
         "statement": "Original study A reports intervention A.",
         "scope": {"genotype": None, "timing": None, "dose": None}},
        {"claim_id": "CLM-" + "f" * 64, "paper_id": "shared-review",
         "statement": "Original study B reports intervention B.",
         "scope": {"genotype": None, "timing": None, "dose": None}},
    ]}
    original = canonical_json({"own": own, "other": other, "prior": prior, "evidence": evidence})
    for feedback in (None, prior):
        serialized = native_driver_module._cross_exam_prompt(
            lane="codex", public_evidence=evidence, own=own, other=other, prior_feedback=feedback,
        )
        prompt = json.loads(serialized)
        assert prompt["own_brief"] == own
        assert prompt["other_lane_brief"] == other
        assert prompt["public_evidence"] == evidence
        expected_fields = {"task", "literature_virtual_experiment", "lane", "public_evidence",
                           "own_brief", "other_lane_brief"}
        if feedback is not None:
            expected_fields.update({"prior_literature_feedback", "revision_review"})
            assert prompt["prior_literature_feedback"] == prior
            assert serialized.count("PRIOR-FALSIFIER") == 1
        assert set(prompt) == expected_fields
        assert serialized.count("CURRENT-FALSIFIER") == 1
        assert serialized.count("CURRENT-MEASUREMENT") == 1
        assert serialized.count("OWN-FALSIFIER") == 1
        task = prompt["task"]
        assert "target_assertion must identify a current other_lane_brief field path" in task
        assert "and a short exact quotation" in task
        assert canonical_json({"own": own, "other": other, "prior": prior, "evidence": evidence}) == original


def _run_spec(
    snapshot: dict,
    *,
    external: bool = False,
    external_manifest_hash: str | None = None,
) -> dict:
    digest = "sha256:" + "a" * 64
    resolved_refs = {
        "provider_adapter_manifest": {
            "resolved_at": "2026-08-25T00:00:00Z",
            "remote_models": [
                {
                    "provider": "openai_codex_cli",
                    "exact_exposed_model_identifier": "gpt-5.6-codex-2026-08-01",
                    "decoding_parameters": {"effort": "high"},
                },
                {
                    "provider": "anthropic_claude_cli",
                    "exact_exposed_model_identifier": "claude-opus-5-20260801",
                    "decoding_parameters": {"effort": "max"},
                },
            ],
        },
        "statistical_plan": {
            "logical_id": "STATISTICAL-PLAN-T05-FIXTURE",
            "exact_version_or_revision": "1",
            "content_hash": STATISTICAL_PLAN_HASH,
            "resolver_id": "t05-test-fixture",
            "resolver_version": "1",
            "resolved_artifact_locator": (
                "artifact://sha256/" + STATISTICAL_PLAN_HASH.removeprefix("sha256:")
            ),
            "resolved_at": "2026-08-25T00:00:00Z",
            "authority_source_class": "deterministic_fixture",
            "reproducibility_class": "deterministic_fixture",
        },
    }
    if external:
        if external_manifest_hash is None:
            raise ValueError(
                "external test RunSpec requires exact runtime manifest bytes"
            )
        resolved_refs["external_backend_manifest"] = {
            "logical_id": "SHINKA-RUNTIME-MANIFEST-T05-FIXTURE",
            "exact_version_or_revision": "0.0.7",
            "content_hash": external_manifest_hash,
            "resolver_id": "t05-test-fixture",
            "resolver_version": "1",
            "resolved_artifact_locator": (
                "artifact://sha256/"
                + external_manifest_hash.removeprefix("sha256:")
            ),
            "resolved_at": "2026-08-25T00:00:00Z",
            "authority_source_class": "deterministic_fixture",
            "reproducibility_class": "deterministic_fixture",
            "source_pin": {
                "exact_source_commit": SHINKA_COMMIT,
                "immutable_package_digest": digest,
            }
        }
    return {
        "evolution_run_id": "ER-T05-1",
        "spec_hash": "sha256:" + "b" * 64,
        "max_generations": 2,
        "max_candidates": 5,
        "selection_policy": "fixed_uncertainty_aware_pareto",
        "random_seed": 17,
        "external_backend_enabled": external,
        "resolved_refs": resolved_refs,
    }


def _provider(**request):
    if "mechanism" in request["output_schema"]["properties"]:
        suffix = "Codex" if request["provider"].startswith("openai") else "Claude"
        return {
            "mechanism": f"{suffix} mechanism for alpha response",
            "predictions": [f"{suffix} prediction"],
            "falsifiers": [f"{suffix} falsifier"],
            "alternatives": [f"{suffix} alternative"],
            "scope": "the declared alpha-beta system",
            "measurements": ["beta response"],
            "evidence_links": [CANONICAL_C1],
            "uncertainties": ["mechanism remains hypothetical"],
            "validation_plan": {"design": "literature discrimination", "target_id": None},
            "verdict_candidate": "UNDERDETERMINED",
            "confidence": 0.4,
            "strongest_counterargument": f"{suffix} alternative",
            "conditions_that_change_verdict": [f"{suffix} falsifier"],
            "missing_evidence": ["mechanism remains hypothetical"],
        }
    suffix = "Codex" if request["provider"].startswith("openai") else "Claude"
    return {
        "objections": [
            {
                "target_assertion": "other mechanism",
                "objection": f"{suffix} identifies an unsupported step",
                "alternative_explanation": f"{suffix} alternative",
                "evidence_links": [CANONICAL_C1],
            }
        ],
        "unresolved_contradictions": [f"{suffix} contradiction"],
    }


@pytest.mark.parametrize(
    ("links", "failure_code"),
    [
        ([f" {CANONICAL_C1}"], "EVIDENCE_LINKS_NOT_BARE"),
        ([f"{CANONICAL_C1} — annotation"], "EVIDENCE_LINKS_UNKNOWN"),
        ([CANONICAL_C1, CANONICAL_C1], "EVIDENCE_LINKS_DUPLICATE"),
        (["CLM-" + "0" * 64], "EVIDENCE_LINKS_UNKNOWN"),
    ],
)
def test_evidence_links_are_exact_for_proposals_and_cross_examination(
    links: list[str], failure_code: str
) -> None:
    brief = _provider(
        provider="openai_codex_cli",
        output_schema=native_driver_module.COUNCIL_SCHEMA,
    )
    brief["evidence_links"] = links
    with pytest.raises(native_driver_module.EvolutionDriverError) as brief_error:
        native_driver_module._normalize_brief(
            brief,
            known_evidence_ids={CANONICAL_C1},
            target_ids=set(),
        )
    assert brief_error.value.failure_code == failure_code

    cross = _provider(
        provider="anthropic_claude_cli",
        output_schema=native_driver_module.CROSS_EXAM_SCHEMA,
    )
    cross["objections"][0]["evidence_links"] = links
    with pytest.raises(native_driver_module.EvolutionDriverError) as cross_error:
        native_driver_module._normalize_cross_exam(
            cross,
            known_evidence_ids={CANONICAL_C1},
        )
    assert cross_error.value.failure_code == failure_code


def test_empty_evidence_links_remain_valid_for_both_council_phases() -> None:
    brief = _provider(
        provider="openai_codex_cli",
        output_schema=native_driver_module.COUNCIL_SCHEMA,
    )
    brief["evidence_links"] = []
    normalized_brief = native_driver_module._normalize_brief(
        brief,
        known_evidence_ids={CANONICAL_C1},
        target_ids=set(),
    )
    assert normalized_brief["evidence_links"] == []

    cross = _provider(
        provider="anthropic_claude_cli",
        output_schema=native_driver_module.CROSS_EXAM_SCHEMA,
    )
    cross["objections"][0]["evidence_links"] = []
    normalized_cross = native_driver_module._normalize_cross_exam(
        cross,
        known_evidence_ids={CANONICAL_C1},
    )
    assert normalized_cross["objections"][0]["evidence_links"] == []


def _literature_evaluator(_request):
    dimensions = {name: 0.2 for name in FITNESS_DIMENSIONS}
    dimensions.update({"grounding": 0.7, "falsifiability": 0.7, "safety": 1.0})
    return {
        "public_evaluation_status": "PASS",
        "raw_evaluator_output": {
            "foundry_fitness": {
                "dimensions": dimensions,
                "uncertainty": {name: 0.2 for name in dimensions},
                "evidence_receipt_ids": ["ER-LITERATURE-FIXTURE"],
                "hard_gate_status": "PASS",
                "hard_gate_failures": [],
            }
        },
    }


def test_native_driver_keeps_independent_council_aporia_and_blocks_unresolved_challenges(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    brief, evidence_files, source_files = _evidence_inputs()
    brief["semantic_normalizations"] = {"C1": _claim_normalization()}
    snapshot = prepare_research_snapshot(
        brief=brief,
        evidence_files=evidence_files,
        source_files=source_files,
    )
    seed = build_hypothesis_genome(
        canonical_claim="Seed mechanism",
        scope_vector_id="SV-SEED",
        mechanism_graph_id="MG-SEED",
        prediction_gene_ids=["PG-SEED"],
        falsifier_gene_ids=["FG-SEED"],
        alternative_hypothesis_ids=[],
        measurement_contract_ids=["MC-SEED"],
        evidence_pack_id=snapshot["evidence_pack"]["pack_id"],
        validation_plan_id="VP-SEED",
        lineage_id="LIN-SEED",
        complexity_budget=1,
        uncertainty_notes=["seed remains unassessed"],
        provenance_hash="sha256:" + "e" * 64,
        genome_id="HG-SEED",
        created_at="2026-08-25T00:00:00Z",
    )
    seeds = [{"artifact_id": "HG-SEED", "genome": seed, "population_type": "hypothesis"}]
    generation_order: list[str] = []
    original_advance_statistics = native_driver_module._advance_statistics
    original_finalize_pareto = native_driver_module.finalize_pareto_projection

    def observed_statistics(*args, **kwargs):
        generation_order.append("statistics")
        return original_advance_statistics(*args, **kwargs)

    def observed_pareto(*args, **kwargs):
        generation_order.append("pareto")
        return original_finalize_pareto(*args, **kwargs)

    monkeypatch.setattr(
        native_driver_module, "_advance_statistics", observed_statistics
    )
    monkeypatch.setattr(
        native_driver_module, "finalize_pareto_projection", observed_pareto
    )
    result = drive_native_evolution(
        run_spec=_run_spec(snapshot),
        evaluator_bundle={"bundle_hash": "sha256:" + "c" * 64},
        resolved_materials={
            "corpus_evidence_snapshot": canonical_json(snapshot),
            "statistical_plan": STATISTICAL_PLAN_BYTES,
        },
        evaluator_materials={},
        seed_genomes=seeds,
        execute_candidate=lambda _request: pytest.fail("no executable target exists"),
        evaluate_literature=_literature_evaluator,
        evaluate_hidden=lambda _request: pytest.fail("hidden evaluation must stay outside search"),
        provider_call=_provider,
    )
    assert result["status"] == "BLOCKED"
    assert result["council"]["codex"]["brief"]["mechanism"] != result["council"]["claude"]["brief"]["mechanism"]
    assert result["aporia"]["consensus_forced"] is False
    assert len(result["candidate_dossiers"]) == 5
    assert set(row["status"] for row in result["evaluations"].values()) == {
        "UNASSESSED"
    }
    assert all(
        dossier["genome"]["status"] == "DRAFT"
        and dossier["component_closure"]["status"]
        == "DRAFT_UNRESOLVED_COMPONENTS"
        for dossier in result["candidate_dossiers"]
        if dossier["lane"] != "seed"
    )
    assert set(result["promotion_ceilings"].values()) == {"INBOX"}
    assert len(result["checkpoint_state"]["challenge_history"]) == 2
    assert len(result["checkpoint_state"]["parent_selection_history"]) == 1
    assert result["checkpoint_state"]["parent_selection_history"][0][
        "acquisition_policy"
    ].startswith("draft_exploration_only:")
    assert {
        dossier["operator"]
        for dossier in result["candidate_dossiers"]
        if dossier["generation"] == 1
    } == {"provider_mutation"}
    for challenge in result["checkpoint_state"]["challenge_history"]:
        assert challenge["challenge_status"] == "UNRESOLVED"
        assert challenge["scientific_survival_claimed"] is False
        assert challenge["red_queen_round"]["survivor_ids"] == []
        assert {row["outcome"] for row in challenge["challenge_results"]} == {
            "INCONCLUSIVE"
        }
        assert {
            row["status"] for row in challenge["stage_evaluation_results"]
        } == {"NOT_RUN"}
        successful_proposals = [
            next(
                attempt
                for attempt in reversed(
                    challenge["council_attempt_round"]["proposal_attempts"][lane]
                )
                if attempt["status"] == "SUCCEEDED"
            )
            for lane in ("codex", "claude")
        ]
        assert challenge["council_brief_artifacts"] == [
            attempt["council_brief_artifact"] for attempt in successful_proposals
        ]
        population_by_id = {
            dossier["candidate_id"]: dossier
            for dossier in result["checkpoint_state"]["population"]
        }
        assert [
            population_by_id[candidate_id]["lane"]
            for candidate_id in challenge["red_queen_round"][
                "hypothesis_candidate_ids"
            ]
        ] == ["codex", "claude"]
        for row in challenge["challenge_genomes"]:
            validate_artifact("challenge-genome", row)
        for row in challenge["challenge_results"]:
            validate_artifact("challenge-result", row)
        validate_artifact("red-queen-round", challenge["red_queen_round"])
    assert result["replication_stage"]["status"] == "NOT_RUN"
    validate_artifact("stage-evaluation-result", result["replication_stage"])
    assert result["passport_created"] is False
    assert generation_order
    assert len(generation_order) % 2 == 0
    assert all(
        generation_order[index : index + 2] == ["statistics", "pareto"]
        for index in range(0, len(generation_order), 2)
    )

    resumed = drive_native_evolution(
        run_spec=_run_spec(snapshot),
        evaluator_bundle={"bundle_hash": "sha256:" + "c" * 64},
        resolved_materials={
            "corpus_evidence_snapshot": canonical_json(snapshot),
            "statistical_plan": STATISTICAL_PLAN_BYTES,
        },
        evaluator_materials={},
        seed_genomes=seeds,
        execute_candidate=lambda _request: pytest.fail("resume must not execute"),
        evaluate_hidden=lambda _request: pytest.fail("resume must not unblind"),
        provider_call=lambda **_request: pytest.fail("terminal resume must not call models"),
        resume_state=result["checkpoint_state"],
    )
    assert resumed["resumed_from_completed_checkpoint"] is True
    assert resumed["checkpoint"]["checkpoint_hash"] == result["checkpoint"]["checkpoint_hash"]

    tampered_state = json.loads(json.dumps(result["checkpoint_state"]))
    tampered_state["adaptive_selection"]["generation"] = True
    tampered_state["sequential_testing"] = json.loads(
        json.dumps(tampered_state["adaptive_selection"])
    )
    tampered_state["state_hash"] = native_driver_module.hash_excluding(
        tampered_state, "state_hash"
    )
    with pytest.raises(
        native_driver_module.EvolutionDriverError,
        match="adaptive",
    ):
        drive_native_evolution(
            run_spec=_run_spec(snapshot),
            evaluator_bundle={"bundle_hash": "sha256:" + "c" * 64},
            resolved_materials={
                "corpus_evidence_snapshot": canonical_json(snapshot),
                "statistical_plan": STATISTICAL_PLAN_BYTES,
            },
            evaluator_materials={},
            seed_genomes=seeds,
            execute_candidate=lambda _request: pytest.fail(
                "invalid terminal resume must not execute"
            ),
            evaluate_hidden=lambda _request: pytest.fail(
                "invalid terminal resume must not unblind"
            ),
            provider_call=lambda **_request: pytest.fail(
                "invalid terminal resume must not call models"
            ),
            resume_state=tampered_state,
        )


@pytest.mark.parametrize("failed_phase", ["proposal", "cross"])
def test_native_driver_resumes_only_the_failed_council_lane(
    failed_phase: str,
) -> None:
    brief, evidence_files, source_files = _evidence_inputs()
    brief["semantic_normalizations"] = {"C1": _claim_normalization()}
    snapshot = prepare_research_snapshot(
        brief=brief,
        evidence_files=evidence_files,
        source_files=source_files,
    )
    seed = build_hypothesis_genome(
        canonical_claim="Seed mechanism",
        scope_vector_id="SV-SEED",
        mechanism_graph_id="MG-SEED",
        prediction_gene_ids=["PG-SEED"],
        falsifier_gene_ids=["FG-SEED"],
        alternative_hypothesis_ids=[],
        measurement_contract_ids=["MC-SEED"],
        evidence_pack_id=snapshot["evidence_pack"]["pack_id"],
        validation_plan_id="VP-SEED",
        lineage_id="LIN-SEED",
        complexity_budget=1,
        uncertainty_notes=["seed remains unassessed"],
        provenance_hash="sha256:" + "e" * 64,
        genome_id="HG-SEED",
        created_at="2026-08-25T00:00:00Z",
    )
    seeds = [
        {
            "artifact_id": "HG-SEED",
            "genome": seed,
            "population_type": "hypothesis",
        }
    ]
    calls = {
        "codex_proposal": 0,
        "claude_proposal": 0,
        "codex_cross": 0,
        "claude_cross": 0,
    }
    observed_cross_enums: list[tuple[str, ...]] = []
    observed_proposal_enums: list[tuple[str, ...]] = []
    one_generation_spec = _run_spec(snapshot)
    one_generation_spec["max_generations"] = 1

    def fail_claude_lane_once(**request):
        lane = "codex" if request["provider"].startswith("openai") else "claude"
        phase = (
            "proposal"
            if "mechanism" in request["output_schema"]["properties"]
            else "cross"
        )
        calls[f"{lane}_{phase}"] += 1
        if phase == "proposal":
            evidence_items = request["output_schema"]["properties"][
                "evidence_links"
            ]["items"]
            observed_proposal_enums.append(tuple(evidence_items["enum"]))
        if phase == "cross":
            evidence_items = request["output_schema"]["properties"][
                "objections"
            ]["items"]["properties"]["evidence_links"]["items"]
            observed_cross_enums.append(tuple(evidence_items["enum"]))
        if (
            lane == "claude"
            and phase == failed_phase
            and calls[f"claude_{failed_phase}"] == 1
        ):
            invalid = _provider(**request)
            if phase == "proposal":
                invalid["evidence_links"] = [f"{CANONICAL_C1} — annotation"]
            else:
                invalid["objections"][0]["evidence_links"] = [
                    f"{CANONICAL_C1} — annotation"
                ]
            return invalid
        return _provider(**request)

    partial = drive_native_evolution(
        run_spec=one_generation_spec,
        evaluator_bundle={"bundle_hash": "sha256:" + "c" * 64},
        resolved_materials={
            "corpus_evidence_snapshot": canonical_json(snapshot),
            "statistical_plan": STATISTICAL_PLAN_BYTES,
        },
        evaluator_materials={},
        seed_genomes=seeds,
        execute_candidate=lambda _request: pytest.fail(
            "partial council must not execute a candidate"
        ),
        evaluate_literature=_literature_evaluator,
        evaluate_hidden=lambda _request: pytest.fail(
            "partial council must not unblind"
        ),
        provider_call=fail_claude_lane_once,
    )
    assert partial["status"] == "PARTIAL"
    assert partial["checkpoint_state"]["generation_phase"] == "PARTIAL_COUNCIL"
    assert partial["checkpoint_state"]["pareto_front_snapshot"] is None
    assert partial["checkpoint_state"]["pareto_candidate_ids"] == []
    assert partial["checkpoint_state"]["fitness_vectors"] == {}
    assert partial["checkpoint_state"]["archive"] == []
    attempt_key = (
        "proposal_attempts"
        if failed_phase == "proposal"
        else "cross_exam_attempts"
    )
    attempts = partial["checkpoint_state"]["partial_council_round"][attempt_key]
    assert attempts["codex"][-1]["status"] == "SUCCEEDED"
    assert attempts["claude"][-1]["status"] == "FAILED"
    assert attempts["claude"][-1]["failure_class"] == (
        "EvolutionDriverError:EVIDENCE_LINKS_UNKNOWN"
    )

    resumed = drive_native_evolution(
        run_spec=one_generation_spec,
        evaluator_bundle={"bundle_hash": "sha256:" + "c" * 64},
        resolved_materials={
            "corpus_evidence_snapshot": canonical_json(snapshot),
            "statistical_plan": STATISTICAL_PLAN_BYTES,
        },
        evaluator_materials={},
        seed_genomes=seeds,
        execute_candidate=lambda _request: pytest.fail(
            "no executable target exists"
        ),
        evaluate_literature=_literature_evaluator,
        evaluate_hidden=lambda _request: pytest.fail("resume must not unblind"),
        provider_call=fail_claude_lane_once,
        resume_state=partial["checkpoint_state"],
    )
    assert resumed["status"] == "BLOCKED"
    expected_calls = {
        "codex_proposal": 1,
        "claude_proposal": 1,
        "codex_cross": 1,
        "claude_cross": 1,
    }
    expected_calls[f"claude_{failed_phase}"] = 2
    assert calls == expected_calls
    assert observed_cross_enums
    assert set(observed_cross_enums) == {(CANONICAL_C1,)}
    assert observed_proposal_enums
    assert set(observed_proposal_enums) == {(CANONICAL_C1,)}
    assert resumed["checkpoint_state"]["generation_phase"] == "COMPLETE"
    assert "partial_council_round" not in resumed["checkpoint_state"]
    completed_attempts = resumed["checkpoint_state"]["challenge_history"][0][
        "council_attempt_round"
    ]
    assert completed_attempts["phase"] == "COMPLETE"
    assert [
        attempt["status"]
        for attempt in completed_attempts[attempt_key]["claude"]
    ] == ["FAILED", "SUCCEEDED"]


def test_shinka_eligibility_protects_scientific_artifacts_and_prestart_fallback(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    protected_text = "EQUATION: y = a*x; UNIT: mol; INITIAL: x=1; EVALUATOR: rmse\n"
    protected_bytes = protected_text.encode("utf-8")
    digest = sha256_hex(protected_bytes)
    evaluator_bytes = b"public evaluator program"
    evaluator_digest = sha256_hex(evaluator_bytes)
    image_digest = "sha256:" + "e" * 64
    source_text = (
        protected_text
        + "# EVOLVE-BLOCK-START\nreturn baseline(x)\n# EVOLVE-BLOCK-END\n"
    )
    protected_span = {
        "artifact_hash": digest,
        "artifact_reference": "scientific_material",
        "artifact_char_start": 0,
        "artifact_char_end": len(protected_text),
        "char_start": 0,
        "char_end": len(protected_text),
        "source_hash": sha256_hex(protected_text.encode("utf-8")),
    }
    target = {
        "target_id": "TARGET-1",
        "genome_kind": "experiment",
        "prompt_genome": False,
        "execution_kind": "solver",
        "validation_plan_id": "VP-1",
        "protected_artifact_hashes": {
            "equations": digest,
            "units": digest,
            "initial_conditions": digest,
            "evaluator": evaluator_digest,
        },
        "protected_artifact_refs": {
            "equations": "scientific_material",
            "units": "scientific_material",
            "initial_conditions": "scientific_material",
            "evaluator": "evaluator_code",
        },
        "protected_source_bindings": {
            name: [dict(protected_span)]
            for name in ("equations", "units", "initial_conditions")
        },
        "public_search_scalar": {"metric": "metrics.rmse", "direction": "minimize"},
        "evolve_block": {
            "start_marker": "# EVOLVE-BLOCK-START",
            "end_marker": "# EVOLVE-BLOCK-END",
        },
        "source_text": source_text,
        "candidate_execution_request": {
            "budget_envelope": {},
            "candidate_kind": "experiment",
            "container_request": {
                "argv": ["/candidate/implementation.py"],
                "candidate_artifact_id": "",
                "entrypoint": "/usr/bin/python3",
                "image_reference": f"example/runtime@{image_digest}",
                "network_requested": False,
                "stdin_text": "",
            },
            "effect_receipt_channel_id": "ERC-1",
            "qualification_id": "Q-1",
            "target_manifest": {
                "target_id": "TARGET-1",
                "interface_version": "efoundry-admitted-source-v1",
                "entrypoint": "/candidate/implementation.py",
                "network_policy": "disabled",
                "target_type": "formal_solver",
                "artifact_hashes": [digest, evaluator_digest, image_digest],
                "reproducibility_contract": {
                    "container_digest_required": True,
                    "environment_capture": True,
                    "seed_control": True,
                },
            },
        },
    }
    material_args = {
        "resolved_materials": {"scientific_material": protected_bytes},
        "evaluator_materials": {"evaluator_code": evaluator_bytes},
    }
    assert eligible_execution_target(target, **material_args) is True
    changed = json.loads(json.dumps(target))
    changed["protected_artifact_hashes"]["units"] = "not-a-hash"
    assert eligible_execution_target(changed, **material_args) is False

    runtime_manifest = {
        "backend_manifest_id": "SBM-T05-PRESTART-FIXTURE",
        "backend_name": "ShinkaEvolve",
        "source_repository": "https://github.com/SakanaAI/ShinkaEvolve",
        "source_revision": SHINKA_COMMIT,
        "package_version": "0.0.7",
        "license": "Apache-2.0",
        "supported_candidate_types": ["executable_solver"],
        "enabled_features": ["generation_quiesce_state_export"],
        "disabled_features": ["hidden_holdout_access"],
        "sandbox_profile_id": "SP-T05-FIXTURE",
        "adapter_version": "4.0.0",
        "bridge_protocol": "foundry-shinka-bridge-v1",
        "runtime_artifacts": {
            "python_executable_digest": "sha256:" + "1" * 64,
            "compatibility_runner_digest": "sha256:" + "2" * 64,
            "wheel_digest": "sha256:" + "a" * 64,
            "wheel_inventory_digest": "sha256:" + "3" * 64,
            "dependency_lock_digest": "sha256:" + "4" * 64,
            "source_inventory_digest": "sha256:" + "5" * 64,
            "compatibility_patch_inventory_digest": "sha256:" + "6" * 64,
        },
    }
    runtime_manifest["manifest_hash"] = _manifest_self_hash(runtime_manifest)
    raw_runtime_manifest = canonical_json(runtime_manifest)
    runtime_manifest_path = tmp_path / "shinka-runtime-manifest.json"
    runtime_manifest_path.write_bytes(raw_runtime_manifest)
    external_run_spec = _run_spec(
        {},
        external=True,
        external_manifest_hash=sha256_hex(raw_runtime_manifest),
    )
    monkeypatch.setenv(RUNTIME_MANIFEST_ENV, str(runtime_manifest_path))
    monkeypatch.delenv(COMMAND_ENV, raising=False)
    with pytest.raises(ShinkaUnavailable, match=COMMAND_ENV):
        run_shinka_generation(
            run_spec=external_run_spec,
            generation=0,
            candidates=[],
            execution_targets=[target],
            **material_args,
            previous_backend_state=None,
            provider_call=lambda **_: {},
            admit_candidate=lambda candidate: candidate,
            execute_candidate=lambda request: request,
        )

    concealed_handle = "sealed://holdout/simulation-case-17"
    concealed_hash = "sha256:" + "f" * 64
    wrapped_standard = (
        "A"
        + base64.b64encode(
            f"prefix:{concealed_handle}:suffix".encode("utf-8")
        )
        .decode("ascii")
        .rstrip("=")
        + "A"
    )
    wrapped_urlsafe = (
        "A"
        + base64.urlsafe_b64encode(
            b"\xfb\xef:" + concealed_handle.encode("utf-8") + b":suffix"
        )
        .decode("ascii")
        .rstrip("=")
        + "A"
    )
    percent_with_malformed_tail = "".join(
        f"%{octet:02X}" for octet in concealed_handle.encode("utf-8")
    ) + "%ZZ"
    percent_wrapped_non_ascii = "".join(
        f"%{octet:02X}"
        for octet in f"한글 설명: {wrapped_standard}".encode("utf-8")
    )
    leak_cases = (
        (
            concealed_handle,
            {"forbidden_material_tokens": (concealed_handle,)},
        ),
        (
            base64.b64encode(
                f"prefix:{concealed_handle}:suffix".encode("utf-8")
            ).decode("ascii"),
            {"forbidden_material_tokens": (concealed_handle,)},
        ),
        (
            wrapped_standard,
            {"forbidden_material_tokens": (concealed_handle,)},
        ),
        (
            wrapped_urlsafe,
            {"forbidden_material_tokens": (concealed_handle,)},
        ),
        (
            f"한글 설명: {wrapped_standard}",
            {"forbidden_material_tokens": (concealed_handle,)},
        ),
        (
            percent_with_malformed_tail,
            {"forbidden_material_tokens": (concealed_handle,)},
        ),
        (
            percent_wrapped_non_ascii,
            {"forbidden_material_tokens": (concealed_handle,)},
        ),
        (
            "data:text/plain;base64,"
            + base64.b64encode(concealed_handle.encode("utf-8")).decode("ascii"),
            {"forbidden_material_tokens": (concealed_handle,)},
        ),
        (
            concealed_hash,
            {"forbidden_material_hashes": (concealed_hash,)},
        ),
        (
            base64.urlsafe_b64encode(concealed_hash.encode("utf-8")).decode(
                "ascii"
            ),
            {"forbidden_material_hashes": (concealed_hash,)},
        ),
        (
            base64.b64encode(bytes.fromhex(concealed_hash[7:])).decode(
                "ascii"
            ),
            {"forbidden_material_hashes": (concealed_hash,)},
        ),
        (
            "data:text/plain,sha256%3A" + concealed_hash[7:],
            {"forbidden_material_hashes": (concealed_hash,)},
        ),
    )
    for leaked_text, forbidden in leak_cases:
        leaked_target = json.loads(json.dumps(target))
        leaked_target["source_text"] += f"\n# {leaked_text}"
        with pytest.raises(ValueError, match="concealed"):
            run_shinka_generation(
                run_spec=external_run_spec,
                generation=0,
                candidates=[],
                execution_targets=[leaked_target],
                **material_args,
                previous_backend_state=None,
                provider_call=lambda **_: {},
                admit_candidate=lambda candidate: candidate,
                execute_candidate=lambda request: request,
                **forbidden,
            )

    byte_leaked_target = dict(target)
    byte_leaked_target["opaque_payload"] = concealed_handle.encode("utf-8")
    with pytest.raises(ValueError, match="concealed"):
        run_shinka_generation(
            run_spec=external_run_spec,
            generation=0,
            candidates=[],
            execution_targets=[byte_leaked_target],
            **material_args,
            previous_backend_state=None,
            provider_call=lambda **_: {},
            admit_candidate=lambda candidate: candidate,
            execute_candidate=lambda request: request,
            forbidden_material_tokens=(concealed_handle,),
        )

    guard = _concealed_material_guard(
        forbidden_material_hashes=(concealed_hash,)
    )
    for callback_value in (
        bytes.fromhex(concealed_hash[7:]),
        {
            "candidate_content_hash": base64.b64encode(
                bytes.fromhex(concealed_hash[7:])
            ).decode("ascii")
        },
        {
            "stdin_text": "data:text/plain,sha256%3A"
            + concealed_hash[7:]
        },
    ):
        with pytest.raises(ConcealedMaterialViolation, match="concealed"):
            _assert_no_hidden_material(
                callback_value,
                path="callback boundary",
                guard=guard,
            )

    concealed_bytes = b"\xff\x00sealed-simulation-case\xfe"
    byte_guard = _concealed_material_guard(
        forbidden_material_bytes=(concealed_bytes,)
    )
    encoded_byte_leaks = (
        base64.b64encode(concealed_bytes).decode("ascii"),
        "A"
        + base64.urlsafe_b64encode(
            b"prefix:" + concealed_bytes + b":suffix"
        )
        .decode("ascii")
        .rstrip("=")
        + "A",
        "".join(f"%{octet:02X}" for octet in concealed_bytes) + "%ZZ",
    )
    for encoded in encoded_byte_leaks:
        with pytest.raises(ConcealedMaterialViolation, match="concealed"):
            _assert_no_hidden_material(
                {"result": encoded},
                path="hidden verifier result",
                guard=byte_guard,
            )


def test_concealed_material_qualification_has_hard_resource_bounds() -> None:
    with pytest.raises(ConcealedMaterialViolation, match="too short"):
        _concealed_material_guard(forbidden_material_tokens=("xy",))
    with pytest.raises(ConcealedMaterialViolation, match="too short"):
        _concealed_material_guard(forbidden_material_bytes=(b"xy",))
    with pytest.raises(ValueError, match="canonical SHA-256"):
        _concealed_material_guard(forbidden_material_hashes=("not-a-digest",))

    bilateral_cases = (
        (b"secret", "Ac2VjcmV0A"),
        (b"secret", "c2VjcmV0A"),
        (
            b"secret!",
            base64.b64encode(b"secret!").decode("ascii") + "YY",
        ),
        (
            b"secret!",
            "XX" + base64.b64encode(b"secret!").decode("ascii") + "YY",
        ),
        (
            b"\xfb\xef\xffabcd",
            "A"
            + base64.urlsafe_b64encode(b"\xfb\xef\xffabcd").decode("ascii")
            + "YY",
        ),
    )
    for raw_secret, wrapped in bilateral_cases:
        wrapped_guard = _concealed_material_guard(
            forbidden_material_bytes=(raw_secret,)
        )
        with pytest.raises(ConcealedMaterialViolation, match="concealed"):
            _assert_no_hidden_material(
                {"candidate_output": wrapped},
                guard=wrapped_guard,
            )

    guard = _concealed_material_guard(
        forbidden_material_tokens=("opaque://holdout/utf8-test",)
    )
    harmless_identifiers = " ".join(
        f"id{index:06d}" for index in range(300)
    )
    _assert_no_hidden_material(
        {"source": harmless_identifiers},
        guard=guard,
    )
    harmless_evaluator = "\n".join(
        "total_accumulator = compute_alpha_value(sample_index, "
        "baseline_offset) + seasonal_coefficient + measured_response + "
        "modeled_response + objective_gradient + parameter_vector + "
        "boundary_condition + validation_metric"
        for _ in range(400)
    )
    _assert_no_hidden_material(
        {"source": harmless_evaluator},
        guard=guard,
    )
    unique_identifiers = " ".join(
        f"AAA{index:010d}BBB" for index in range(400)
    )
    _assert_no_hidden_material(
        {"source": unique_identifiers},
        guard=guard,
    )
    depth_secret = b"concealed-depth-cache-secret"
    depth_one = base64.b64encode(depth_secret)
    depth_two = base64.b64encode(depth_one)
    depth_three = base64.b64encode(depth_two)
    depth_guard = _concealed_material_guard(
        forbidden_material_bytes=(depth_secret,)
    )
    with pytest.raises(ConcealedMaterialViolation, match="concealed"):
        _assert_no_hidden_material(
            {
                "source": depth_three.decode("ascii")
                + "."
                + depth_two.decode("ascii")
            },
            guard=depth_guard,
        )

    with pytest.raises(ConcealedMaterialViolation, match="UTF-8"):
        _assert_no_hidden_material({"note": "\ud800"}, guard=guard)

    with pytest.raises(ConcealedMaterialViolation, match="qualification budget"):
        _concealed_material_guard(
            forbidden_material_tokens=(
                "x" * (MAX_FORBIDDEN_MATERIAL_VALUE_BYTES + 1),
            )
        )

    with pytest.raises(ConcealedMaterialViolation, match="qualification budget"):
        _concealed_material_guard(
            forbidden_material_tokens=tuple(
                f"sealed-handle-{index}"
                for index in range(MAX_FORBIDDEN_MATERIAL_VALUES + 1)
            )
        )

    representation_guard = _concealed_material_guard(
        forbidden_material_tokens=("opaque://holdout/representation-budget",)
    )
    _assert_no_hidden_material(
        [""] * MAX_ENCODED_REPRESENTATIONS,
        guard=representation_guard,
    )
    with pytest.raises(ConcealedMaterialViolation, match="scan budget"):
        _assert_no_hidden_material(
            [""] * (MAX_ENCODED_REPRESENTATIONS + 1),
            guard=representation_guard,
        )


def test_trusted_authority_identifier_key_does_not_disable_value_scanning() -> None:
    concealed_handle = "opaque://holdout/hidden/authority-test"
    guard = _concealed_material_guard(
        forbidden_material_tokens=(concealed_handle,)
    )
    authority = {
        "authority_id": "EA-AUTHORITY-TEST",
        "holdout_manifest_id": "HO-AUTHORITY-TEST",
    }

    _refuse_concealed_material(
        authority,
        label="execution authority",
        guard=guard,
        reject_forbidden_keys=False,
    )

    leaked_authority = {
        **authority,
        "note": base64.b64encode(concealed_handle.encode("utf-8")).decode(
            "ascii"
        ),
    }
    with pytest.raises(LocalPortConfigurationError, match="concealed material"):
        _refuse_concealed_material(
            leaked_authority,
            label="execution authority",
            guard=guard,
            reject_forbidden_keys=False,
        )


def test_container_telemetry_cannot_checkpoint_concealed_candidate_output() -> None:
    concealed_handle = "opaque://holdout/hidden/container-output-test-x"
    guard = _concealed_material_guard(
        forbidden_material_tokens=(concealed_handle,)
    )
    padded = base64.b64encode(concealed_handle.encode("utf-8")).decode("ascii")
    assert padded.endswith("=")
    encoded = padded + "YY"

    for container_result in (
        {"stderr": encoded, "stdout": "{}"},
        {"stderr": "", "stdout": "malformed:" + encoded},
    ):
        with pytest.raises(AdapterGateError) as error:
            _assert_container_result_concealment_free(
                container_result,
                guard=guard,
            )
        assert error.value.code == "BACKEND_AUTHORITY_LEAK"


def test_public_result_values_cannot_encode_concealed_material() -> None:
    concealed_handle = "opaque://holdout/hidden/public-result-test-x"
    guard = _concealed_material_guard(
        forbidden_material_tokens=(concealed_handle,)
    )
    encoded = base64.b64encode(concealed_handle.encode("utf-8")).decode(
        "ascii"
    )

    with pytest.raises(AdapterGateError) as error:
        _assert_runtime_public_material_concealment_free(
            {
                "brief": {
                    "mechanism": encoded,
                }
            },
            label="evolution public result",
            guard=guard,
        )
    assert error.value.code == "BACKEND_AUTHORITY_LEAK"


def test_adaptive_accounting_error_cannot_replace_a_cumulative_ledger(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    prior = {
        "state_version": "adaptive-selection-v1",
        "evaluation_events": [{"candidate_id": "HG-OLD"}],
    }

    def refuse_accounting(**_kwargs):
        raise native_driver_module.AdaptiveSelectionError(
            "ADAPTIVE_SELECTION_STATE_CONFLICT",
            "synthetic cumulative-ledger conflict",
        )

    monkeypatch.setattr(
        native_driver_module,
        "advance_adaptive_selection_state",
        refuse_accounting,
    )
    with pytest.raises(
        native_driver_module.EvolutionDriverError,
        match="adaptive statistical accounting refused",
    ):
        native_driver_module._advance_statistics(
            run_spec={"evolution_run_id": "ER-1"},
            generation=1,
            candidates=[],
            evaluations={"HG-NEW": {"status": "PASS"}},
            fitness_vectors={"HG-NEW": {}},
            selected_candidate_ids=["HG-NEW"],
            statistical_policy={
                "initial_alpha_budget": 0.05,
                "alpha_spend_per_test": 0.005,
                "target_error_rate": 0.05,
                "multiplicity_method": "Bonferroni",
                "selection_mechanism": "fixed generation-wise family",
            },
            statistical_plan_hash=STATISTICAL_PLAN_HASH,
            previous_state=prior,
        )
    assert prior["evaluation_events"] == [{"candidate_id": "HG-OLD"}]


def test_no_new_candidates_still_revalidates_the_cumulative_ledger(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    prior = {
        "state_version": "adaptive-selection-v1",
        "evaluation_events": [{"candidate_id": "HG-OLD"}],
    }

    def refuse_resume(_state):
        raise native_driver_module.AdaptiveSelectionError(
            "ADAPTIVE_SELECTION_STATE_CONFLICT",
            "synthetic no-op resume conflict",
        )

    monkeypatch.setattr(
        native_driver_module,
        "validate_adaptive_selection_state",
        refuse_resume,
    )
    with pytest.raises(
        native_driver_module.EvolutionDriverError,
        match="adaptive statistical accounting refused",
    ):
        native_driver_module._advance_statistics(
            run_spec={"evolution_run_id": "ER-1"},
            generation=1,
            candidates=[],
            evaluations={"HG-OLD": {"status": "PASS"}},
            fitness_vectors={"HG-OLD": {}},
            selected_candidate_ids=["HG-OLD"],
            statistical_policy={
                "initial_alpha_budget": 0.05,
                "alpha_spend_per_test": 0.005,
                "target_error_rate": 0.05,
                "multiplicity_method": "Bonferroni",
                "selection_mechanism": "fixed generation-wise family",
            },
            statistical_plan_hash=STATISTICAL_PLAN_HASH,
            previous_state=prior,
        )


def test_no_new_candidates_cannot_switch_the_sealed_statistical_policy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    prior = {
        "state_version": "adaptive-selection-v1",
        "evolution_run_id": "ER-1",
        "policy": {
            "testing_policy": "alpha_spending",
            "initial_alpha_budget": 0.05,
            "alpha_spend_per_test": 0.005,
            "target_error_rate": 0.05,
            "multiplicity_method": "Bonferroni",
            "selection_mechanism": "fixed generation-wise family",
        },
        "evaluation_events": [{"candidate_id": "HG-OLD"}],
    }
    monkeypatch.setattr(
        native_driver_module,
        "validate_adaptive_selection_state",
        lambda _state: prior,
    )

    with pytest.raises(
        native_driver_module.EvolutionDriverError,
        match="sealed policy changed",
    ):
        native_driver_module._advance_statistics(
            run_spec={"evolution_run_id": "ER-1"},
            generation=1,
            candidates=[],
            evaluations={"HG-OLD": {"status": "PASS"}},
            fitness_vectors={"HG-OLD": {}},
            selected_candidate_ids=["HG-OLD"],
            statistical_policy={
                "initial_alpha_budget": 0.05,
                "alpha_spend_per_test": 0.01,
                "target_error_rate": 0.05,
                "multiplicity_method": "Bonferroni",
                "selection_mechanism": "fixed generation-wise family",
                "testing_policy": "alpha_spending",
            },
            statistical_plan_hash=STATISTICAL_PLAN_HASH,
            previous_state=prior,
        )


def test_unassessed_resume_rejects_a_fitness_vector_bound_to_another_candidate() -> None:
    adaptive = {
        "adaptive_selection_state_id": "ASS-TAMPERED",
        "state_version": "adaptive-selection-unassessed-v1",
        "evolution_run_id": "ER-1",
        "generation": 0,
        "statistical_plan_hash": STATISTICAL_PLAN_HASH,
        "statistical_status": "UNASSESSED",
        "unassessed_reason": "fixture remains unassessed",
        "evaluation_candidate_ids": ["HG-A"],
        "selected_candidate_ids": [],
        "sequential_testing": None,
        "multiplicity_adjustments": [],
        "selective_inference_reports": [],
        "candidate_statistics": [],
        "promotion_admissible": False,
        "state_hash": "sha256:" + "a" * 64,
    }
    state = {
        "adaptive_selection": adaptive,
        "sequential_testing": json.loads(json.dumps(adaptive)),
        "evaluations": {"HG-A": {}},
        "fitness_vectors": {
            "HG-A": {
                "candidate_id": "HG-B",
                "fitness_vector_id": "FV-HG-B",
            }
        },
        "pareto_candidate_ids": [],
        "population": [],
    }

    with pytest.raises(
        native_driver_module.EvolutionDriverError,
        match="unassessed adaptive state is malformed",
    ):
        native_driver_module._validate_resumed_adaptive_aliases(
            state,
            run_id="ER-1",
        )


def test_concealment_precedes_protocol_errors_and_covers_native_evaluator() -> None:
    concealed_hash = "sha256:" + "d" * 64
    raw_digest = bytes.fromhex(concealed_hash[7:])
    guard = _concealed_material_guard(
        forbidden_material_hashes=(concealed_hash,)
    )

    class _MalformedLeakingReader:
        @staticmethod
        def read(_deadline: float) -> dict:
            return {
                "protocol": "wrong-protocol",
                "run_nonce": "wrong-nonce",
                "seq": 99,
                "type": "wrong-type",
                "payload": base64.b64encode(raw_digest).decode("ascii"),
            }

    protocol = object.__new__(_Protocol)
    protocol._reader = _MalformedLeakingReader()
    protocol._deadline = 0.0
    protocol._messages = 0
    protocol._receive_seq = 0
    protocol._run_nonce = "expected-nonce"
    protocol._concealed_material_guard = guard
    with pytest.raises(ConcealedMaterialViolation, match="concealed"):
        protocol.receive({"expected-type"})

    encoded_variants = (
        base64.b64encode(raw_digest).decode("ascii"),
        base64.urlsafe_b64encode(raw_digest).decode("ascii"),
        "data:text/plain,sha256%3A" + concealed_hash[7:],
        concealed_hash.upper(),
        concealed_hash[7:].upper(),
        base64.b64encode(concealed_hash.upper().encode("ascii")).decode(
            "ascii"
        ),
        "data:text/plain,SHA256%3A" + concealed_hash[7:].upper(),
    )
    for encoded in encoded_variants:
        with pytest.raises(AdapterGateError) as error:
            _assert_concealment_free(
                {"raw_metrics": encoded},
                label="native public evaluator result",
                guard=guard,
            )
        assert error.value.code == "BACKEND_AUTHORITY_LEAK"
