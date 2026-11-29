"""Behavioral probes for feedback carried across native research generations."""

from __future__ import annotations

import json
from copy import deepcopy
from pathlib import Path

import pytest

from epistemic_foundry.adapters.v4_t05 import native_driver as driver
from epistemic_foundry.adapters.v4_t05.evidence_bridge import prepare_research_snapshot
from epistemic_foundry.adapters.v4_t05.search_feedback import (
    MAX_CHALLENGES_PER_CANDIDATE,
    MAX_FEEDBACK_BYTES,
    MAX_RELATED_ATTEMPTS,
    build_search_feedback,
)
from epistemic_foundry.domain.hashing import canonical_json
from epistemic_foundry.evolution_chamber.genome import build_hypothesis_genome
from tests.test_t05_research_evolution_driver import (
    STATISTICAL_PLAN_BYTES,
    _claim_normalization,
    _evidence_inputs,
    _literature_evaluator,
    _provider,
    _run_spec,
)


def _research_case():
    brief, evidence_files, source_files = _evidence_inputs()
    brief["semantic_normalizations"] = {"C1": _claim_normalization()}
    snapshot = prepare_research_snapshot(
        brief=brief, evidence_files=evidence_files, source_files=source_files,
    )
    genome = build_hypothesis_genome(
        canonical_claim="Seed mechanism", scope_vector_id="SV-SEED",
        mechanism_graph_id="MG-SEED", prediction_gene_ids=["PG-SEED"],
        falsifier_gene_ids=["FG-SEED"], alternative_hypothesis_ids=[],
        measurement_contract_ids=["MC-SEED"],
        evidence_pack_id=snapshot["evidence_pack"]["pack_id"],
        validation_plan_id="VP-SEED", lineage_id="LIN-SEED",
        complexity_budget=1, uncertainty_notes=["unassessed seed"],
        provenance_hash="sha256:" + "e" * 64, genome_id="HG-SEED",
        created_at="2026-08-25T00:00:00Z",
    )
    return {
        "run_spec": _run_spec(snapshot),
        "evaluator_bundle": {"bundle_hash": "sha256:" + "c" * 64},
        "resolved_materials": {
            "corpus_evidence_snapshot": canonical_json(snapshot),
            "statistical_plan": STATISTICAL_PLAN_BYTES,
        },
        "evaluator_materials": {},
        "seed_genomes": [{
            "artifact_id": "HG-SEED", "genome": genome,
            "population_type": "hypothesis",
        }],
        "execute_candidate": _unexpected_execution,
        "evaluate_literature": _literature_evaluator,
        "evaluate_hidden": _unexpected_execution,
    }


def _unexpected_execution(_request):
    raise AssertionError("A draft feedback probe cannot execute or unblind")


def _observed_run():
    prompts = []

    def provider(**request):
        prompt = json.loads(request["prompt"])
        if "mechanism" in request["output_schema"]["properties"]:
            prompts.append(deepcopy(prompt))
        return _provider(**request)

    result = driver.drive_native_evolution(**_research_case(), provider_call=provider)
    return result, prompts


def _parent_selection_case():
    root = Path(__file__).resolve().parents[1]
    genome = json.loads((root / "examples/sample_experiment-genome.json").read_text())
    vector = json.loads((root / "examples/sample_fitness-vector.json").read_text())
    parents, vectors = [], {}
    for candidate_id in ("XG-A", "XG-B"):
        candidate_genome = {**genome, "experiment_genome_id": candidate_id}
        candidate = driver._seed_candidate({
            "artifact_id": candidate_id, "genome": candidate_genome,
            "population_type": "experiment",
        })
        candidate["brief"] = _provider(
            provider="openai_codex_cli", output_schema=driver.COUNCIL_SCHEMA,
        )
        parents.append(candidate)
        vectors[candidate_id] = {**deepcopy(vector), "candidate_id": candidate_id}
    descendants = [
        {**deepcopy(parents[0]), "candidate_id": f"XG-CHILD-{i}",
         "generation": 1, "parent_ids": ["XG-A"]}
        for i in range(2)
    ]
    case = {
        "run_spec": {"evolution_run_id": "ER-PROBE", "selection_policy": "fixed_uncertainty_aware_pareto", "random_seed": 17},
        "generation": 3, "candidates": parents + descendants,
        "fitness_vectors": vectors, "pareto_candidate_ids": list(vectors),
        "archive": [], "parent_selection_history": [],
    }
    # Real receipt shapes for two prior A selections; these attempts need not
    # have produced any child to represent spent search effort.
    for generation in (1, 2):
        _, receipt = driver._select_parents(**{
            **case, "generation": generation, "pareto_candidate_ids": ["XG-A"],
        })
        case["parent_selection_history"].append(receipt)
    return case


@pytest.mark.parametrize("failed_phase", [None, "proposal", "cross"])
def test_recursive_driver_carries_feedback_and_reuses_frozen_prompts(monkeypatch, failed_phase):
    case = _research_case()
    if failed_phase is None:
        case["run_spec"].update(max_generations=3, max_candidates=7)
    calls, prompts = {}, {}
    failed = False

    def provider(**request):
        nonlocal failed
        prompt = json.loads(request["prompt"])
        lane = "codex" if request["provider"].startswith("openai") else "claude"
        phase = "proposal" if "mechanism" in request["output_schema"]["properties"] else "cross"
        generation = prompt["generation"] if phase == "proposal" else int(prompt["own_brief"]["mechanism"][1])
        key = (generation, lane, phase)
        calls[key] = calls.get(key, 0) + 1
        prompts.setdefault(key, []).append(request["prompt"])
        response = _provider(**request)
        if phase == "proposal":
            response["mechanism"] = f"G{generation} {lane} mechanism"
            if generation:
                feedback = prompt["search_feedback"]
                parent = feedback["parents"][0]
                assert parent["candidate_id"]
                assert parent["public_evaluation"]["status"] == "UNASSESSED"
                assert parent["public_evaluation"]["present"] is True
                assert parent["public_evaluation"]["fitness"] is None
                assert "component references are unresolved" in parent["public_evaluation"]["reason"]["text"]
                objection = parent["conceptual_challenges"][0]
                assert objection["target_candidate_id"] == parent["candidate_id"]
                assert objection["execution_status"] == "NOT_RUN"
                # A deterministic provider stand-in makes the information path
                # observable; this does not assert real-model research quality.
                response["predictions"] = ["Discriminate: " + objection["construction"]["text"]]
                if generation == 2:
                    assert any(row["relation"] == "ancestor" for row in feedback["related_attempts"])
        if generation == 1 and lane == "claude" and phase == failed_phase and not failed:
            failed = True
            if phase == "proposal":
                response["evidence_links"] = ["not-a-claim"]
            else:
                response["objections"][0]["evidence_links"] = ["not-a-claim"]
        return response

    result = driver.drive_native_evolution(**case, provider_call=provider)
    if failed_phase:
        assert result["status"] == "PARTIAL"
        state = result["checkpoint_state"]
        frozen = deepcopy(state["partial_council_round"]["proposal_prompts"])
        before_calls = dict(calls)

        def unexpected_feedback(**_kwargs):
            pytest.fail("A partial council must reuse the original feedback prompt")

        monkeypatch.setattr(driver, "build_search_feedback", unexpected_feedback)
        result = driver.drive_native_evolution(**case, provider_call=provider, resume_state=state)
        for lane in ("codex", "claude"):
            assert all(prompt == frozen[lane] for prompt in prompts[(1, lane, "proposal")])
        assert calls[(1, "claude", failed_phase)] == before_calls[(1, "claude", failed_phase)] + 1
        assert calls[(1, "codex", "proposal")] == 1
        if failed_phase == "cross":
            assert calls[(1, "codex", "cross")] == 1
    assert result["passport_created"] is False
    assert set(result["promotion_ceilings"].values()) == {"INBOX"}
    revised = [row for row in result["candidate_dossiers"] if row["generation"] >= 1]
    assert revised
    assert all(row["brief"]["predictions"][0].startswith("Discriminate: ") for row in revised)
    assert all(row["genome"]["status"] == "DRAFT" for row in revised)


def test_public_feedback_is_bounded_candidate_attributed_and_order_independent():
    result, _ = _observed_run()
    state = result["checkpoint_state"]
    population = deepcopy(state["population"])
    parent_id = state["parent_selection_history"][0]["selected_parent_ids"][0]
    parent = next(row for row in population if row["candidate_id"] == parent_id)
    evaluations = deepcopy(result["evaluations"])
    expected = next(
        row for row in state["challenge_history"][0]["challenge_results"]
        if row["target_candidate_id"] == parent_id
    )
    # Keep an older failed attempt even when more recent descendants fill the
    # context. Zero-valued public results are measurements, not missing values.
    for index in range(7):
        candidate_id = f"HG-DESCENDANT-{index}"
        child = {**deepcopy(parent), "candidate_id": candidate_id,
                 "generation": index + 1, "parent_ids": [parent_id]}
        child["brief"]["mechanism"] = "long prior attempt " * 200
        population.append(child)
        evaluations[candidate_id] = {
            "status": "FAIL" if index == 0 else "PASS",
            "reason": "null response" if index == 0 else "public simulation completed",
            "execution_kind": "simulation",
            "search_scalar": {"metric": "response", "direction": "maximize", "value": 0},
            "raw_metrics": {"hidden_partition": "DO-NOT-COPY-RAW-MATERIAL"},
            "execution_telemetry": {"stdout": "DO-NOT-COPY-RAW-MATERIAL"},
        }
    arguments = {
        "parents": [parent], "candidates": population, "evaluations": evaluations,
        "fitness_vectors": {}, "challenge_history": state["challenge_history"],
        "generation": 9,
    }
    before = deepcopy(arguments)
    feedback = build_search_feedback(**arguments)
    assert arguments == before
    assert feedback == build_search_feedback(**{
        **arguments, "candidates": list(reversed(population)),
        "challenge_history": list(reversed(state["challenge_history"])),
        "evaluations": dict(reversed(list(evaluations.items()))),
    })
    assert feedback["parents"][0]["conceptual_challenges"][0]["challenge_result_id"] == expected["challenge_result_id"]
    assert all(row["target_candidate_id"] == parent_id for row in feedback["parents"][0]["conceptual_challenges"])
    assert len(feedback["related_attempts"]) == MAX_RELATED_ATTEMPTS
    assert feedback["omitted_related_attempt_count"] > 0
    failed_row = next(row for row in feedback["related_attempts"] if row["candidate_id"] == "HG-DESCENDANT-0")
    assert failed_row["public_evaluation"]["status"] == "FAIL"
    assert failed_row["public_evaluation"]["reason"]["text"] == "null response"
    assert failed_row["public_evaluation"]["search_scalar"]["value"] == 0
    assert failed_row["proposal_excerpt"]["mechanism"]["truncated"] is True
    passed_row = next(row for row in feedback["related_attempts"] if row["candidate_id"] == "HG-DESCENDANT-6")
    assert passed_row["public_evaluation"]["status"] == "PASS"
    assert passed_row["public_evaluation"]["search_scalar"]["value"] == 0
    assert "DO-NOT-COPY-RAW-MATERIAL" not in json.dumps(feedback)
    assert all(len(row["conceptual_challenges"]) <= MAX_CHALLENGES_PER_CANDIDATE for row in feedback["related_attempts"])
    missing = build_search_feedback(**{**arguments, "evaluations": {}})
    assert missing["parents"][0]["public_evaluation"]["present"] is False
    assert missing["parents"][0]["public_evaluation"]["status"] is None
    assert missing["parents"][0]["public_evaluation"]["fitness"] is None
    assessed = _parent_selection_case()
    scientific_feedback = build_search_feedback(
        parents=assessed["candidates"][:1], candidates=assessed["candidates"],
        evaluations={"XG-A": {"status": "PASS", "reason": "public simulation completed"}},
        fitness_vectors=assessed["fitness_vectors"], challenge_history=[], generation=2,
    )
    public_fitness = scientific_feedback["parents"][0]["public_evaluation"]["fitness"]
    assert public_fitness["dimensions"] == assessed["fitness_vectors"]["XG-A"]["dimensions"]
    assert public_fitness["uncertainty"] == assessed["fitness_vectors"]["XG-A"]["uncertainty"]
    assessed["fitness_vectors"]["XG-A"].update(hard_gate_status="FAIL", hard_gate_failures=["measurement invalid"])
    gated = build_search_feedback(
        parents=assessed["candidates"][:1], candidates=assessed["candidates"],
        evaluations={"XG-A": {"status": "PASS", "reason": "public simulation completed"}},
        fitness_vectors=assessed["fitness_vectors"], challenge_history=[], generation=3,
    )["parents"][0]["public_evaluation"]
    assert gated["status"] == "PASS"
    assert gated["fitness"]["hard_gate_status"] == "FAIL"

    wrong_binding = deepcopy(arguments)
    for record in wrong_binding["challenge_history"]:
        for challenge in record["challenge_genomes"]:
            challenge["target_genome_id"] = "HG-UNRELATED"
    assert build_search_feedback(**wrong_binding)["parents"][0]["conceptual_challenges"] == []

    reversed_link = deepcopy(arguments)
    reversed_link["parents"][0]["parent_ids"] = ["HG-FUTURE-PARENT"]
    next(row for row in reversed_link["candidates"] if row["candidate_id"] == parent_id)["parent_ids"] = ["HG-FUTURE-PARENT"]
    reversed_link["candidates"].append({
        **deepcopy(parent), "candidate_id": "HG-FUTURE-PARENT", "generation": 8,
        "parent_ids": [],
    })
    disconnected = build_search_feedback(**reversed_link)
    assert disconnected["unavailable_lineage_link_count"] > 0
    assert "HG-FUTURE-PARENT" not in [row["candidate_id"] for row in disconnected["related_attempts"]]

    oversized = deepcopy(arguments)
    for record in oversized["challenge_history"]:
        for challenge in record["challenge_genomes"]:
            challenge["construction"] = "긴 비판 내용 " * 2000
            challenge["success_criterion"] = "구별 관측 조건 " * 2000
    bounded = build_search_feedback(**oversized)
    assert len(canonical_json(bounded)) <= MAX_FEEDBACK_BYTES
    assert bounded["required_core_exceeds_budget"] is False
    assert bounded["parents"][0]["candidate_id"] == parent_id
    assert bounded["omitted_related_attempt_count"] > 0


def test_feedback_budget_retains_parent_criticism_with_literature_diagnostics():
    def provider(**request):
        response = _provider(**request)
        if "mechanism" in request["output_schema"]["properties"]:
            response["predictions"] = [f"Frozen prediction {index}" for index in range(4)]
            return response
        objection = response["objections"][0]
        response["objections"] = [
            {**deepcopy(objection), "objection": f"{index}: " + "비" * 1300,
             "alternative_explanation": "관" * 1300}
            for index in range(5)
        ]
        # Full normalized literature rows compete with UTF-8 critic excerpts
        # under the real 16 KiB cap; no projection or budget is monkeypatched.
        response["literature_tests"] = [
            {
                "prediction_index": index, "test_scope": "s" * 500,
                "focal_expectation": "f" * 500, "competing_expectation": "c" * 500,
                "alternative_index": 0, "alternative_origin": "FROZEN_BRIEF",
                "evidence_links": deepcopy(objection["evidence_links"]),
                "comparability": "COMPARABLE", "outcome": outcome,
                "competing_outcome": "NOT_TESTED" if outcome == "NOT_TESTED" else "CONSISTENT",
                "discriminates": (
                    "UNASSESSED" if outcome == "NOT_TESTED"
                    else "YES" if outcome == "CONTRADICTED" else "NO"
                ),
                "reasoning": "r" * 500, "limitation": "l" * 500,
            }
            for index, outcome in enumerate(("CONSISTENT", "CONSISTENT", "NOT_TESTED", "CONTRADICTED"))
        ]
        response["insights"] = [
            {
                "connection": f"{index}: " + "i" * 500, "what_changes": "w" * 500,
                "evidence_links": deepcopy(objection["evidence_links"]),
                "status": "HYPOTHESIS", "limitation": "l" * 500,
            }
            for index in range(2)
        ]
        return response

    result = driver.drive_native_evolution(**_research_case(), provider_call=provider)
    state = result["checkpoint_state"]
    parent_id = state["parent_selection_history"][0]["selected_parent_ids"][0]
    parent = next(row for row in state["population"] if row["candidate_id"] == parent_id)
    arguments = {
        "parents": [parent], "candidates": state["population"],
        "evaluations": result["evaluations"], "fitness_vectors": {},
        "challenge_history": state["challenge_history"], "generation": parent["generation"] + 1,
    }
    before = deepcopy(arguments)
    feedback = build_search_feedback(**arguments)
    projected = feedback["parents"][0]
    literature = projected["public_evaluation"]["literature_comparison"]
    diagnostic = arguments["evaluations"][parent_id]["literature_comparison"]
    assert len(canonical_json(feedback)) <= MAX_FEEDBACK_BYTES
    assert feedback["required_core_exceeds_budget"] is False
    assert len(projected["conceptual_challenges"]) == 1
    assert projected["omitted_challenge_count"] == 5 - len(projected["conceptual_challenges"])
    assert projected["omitted_challenge_count"] > 5 - MAX_CHALLENGES_PER_CANDIDATE
    criticism = projected["conceptual_challenges"][0]
    assert criticism["target_candidate_id"] == parent_id
    assert criticism["execution_status"] == "NOT_RUN"
    source_challenge = next(
        row for record in arguments["challenge_history"] for row in record["challenge_genomes"]
        if row["challenge_genome_id"] == criticism["challenge_genome_id"]
    )
    for field in ("construction", "success_criterion"):
        assert criticism[field] == {"text": source_challenge[field][:1200], "truncated": True}
    assert literature["literature_tests"]
    assert literature["literature_tests"][0]["outcome"] == "CONTRADICTED"
    assert literature["literature_tests"][0]["prediction_index"] == 3
    assert literature["literature_tests"][0] == {
        key: value for key, value in diagnostic["literature_tests"][3].items()
        if key != "reported_evidence"
    }
    assert literature["omitted_test_count"] == 4 - len(literature["literature_tests"])
    assert literature["omitted_test_count"] > 1
    assert literature["insights"] == [
        {key: value for key, value in diagnostic["insights"][0].items() if key != "reported_evidence"}
    ]
    assert literature["insights_omitted_for_context_budget"] is True
    reordered = deepcopy(arguments)
    reordered["candidates"].reverse()
    reordered["challenge_history"].reverse()
    reordered["evaluations"] = dict(reversed(list(reordered["evaluations"].items())))
    for record in reordered["challenge_history"]:
        for field in ("challenge_genomes", "stage_evaluation_results", "challenge_results"):
            record[field].reverse()
    reordered["evaluations"][parent_id]["literature_comparison"]["literature_tests"].reverse()
    assert build_search_feedback(**reordered) == feedback
    assert arguments == before


def test_changed_public_diagnostic_changes_the_next_candidate(monkeypatch):
    original_evaluation = driver._evaluate_literature_candidate
    predictions = []
    for diagnostic in ("resolve response timing", "resolve measurement specificity"):
        def evaluator(*args, **kwargs):
            observed = original_evaluation(*args, **kwargs)
            return {**observed, "reason": diagnostic}

        def provider(**request):
            response = _provider(**request)
            prompt = json.loads(request["prompt"])
            if "mechanism" in request["output_schema"]["properties"] and prompt["generation"] == 1:
                parent = prompt["search_feedback"]["parents"][0]
                response["predictions"] = [parent["public_evaluation"]["reason"]["text"]]
            return response

        # Only this test's diagnostic is changed. The real driver, evidence,
        # generation-0 provider responses and selected parent remain identical.
        monkeypatch.setattr(driver, "_evaluate_literature_candidate", evaluator)
        result = driver.drive_native_evolution(**_research_case(), provider_call=provider)
        selected = result["checkpoint_state"]["parent_selection_history"][0]["selected_parent_ids"]
        predictions.append((selected, [
            row["brief"]["predictions"] for row in result["candidate_dossiers"]
            if row["generation"] == 1
        ]))
    assert predictions[0][0] == predictions[1][0]
    assert predictions[0][1] == [["resolve response timing"]] * 2
    assert predictions[1][1] == [["resolve measurement specificity"]] * 2


def test_parent_rotation_uses_lineage_without_weakening_pareto():
    case = _parent_selection_case()
    case["candidates"] = case["candidates"][:2]
    before = deepcopy(case)
    selected, receipt = driver._select_parents(**case)
    assert selected[0]["candidate_id"] == "XG-B"
    assert case == before
    assert "least_used" in receipt["acquisition_policy"]
    assert driver._select_parents(**{**case, "candidates": list(reversed(case["candidates"]))}) == (selected, receipt)

    # Lower Pareto rank stays primary, even when that parent was used more.
    case["fitness_vectors"]["XG-B"]["pareto_rank"] = 2
    selected, receipt = driver._select_parents(**case)
    assert selected[0]["candidate_id"] == "XG-A"
    assert receipt["acquisition_components"]["lineage_saturation"] == pytest.approx(2 / 3)
    case["fitness_vectors"]["XG-B"]["pareto_rank"] = 1
    for generation in (3, 4, 5):
        _, prior = driver._select_parents(**{
            **case, "generation": generation, "pareto_candidate_ids": ["XG-B"],
        })
        case["parent_selection_history"].append(prior)
    case["generation"] = 6
    case["parent_selection_history"].append(deepcopy(case["parent_selection_history"][0]))
    selected, receipt = driver._select_parents(**case)
    assert selected[0]["candidate_id"] == "XG-A"
    assert receipt["acquisition_components"]["lineage_saturation"] == pytest.approx(2 / 3)
    future = {**deepcopy(case["candidates"][0]), "candidate_id": "XG-FUTURE", "generation": 6}
    case["candidates"].append(future)
    case["fitness_vectors"]["XG-FUTURE"] = {**deepcopy(case["fitness_vectors"]["XG-A"]), "candidate_id": "XG-FUTURE", "pareto_rank": 0}
    case["pareto_candidate_ids"].append("XG-FUTURE")
    assert driver._select_parents(**case)[0][0]["candidate_id"] == "XG-A"


if __name__ == "__main__":
    result, prompts = _observed_run()
    mutation = next(prompt for prompt in prompts if prompt["generation"] == 1)
    parent = result["checkpoint_state"]["parent_selection_history"][0]["selected_parent_ids"][0]
    evaluation = result["evaluations"][parent]
    print(json.dumps({
        "mutation_prompt_fields": sorted(mutation),
        "parent_evaluation_status": evaluation["status"],
        "parent_evaluation_reason": evaluation["reason"],
        "evaluation_reason_in_mutation_prompt": evaluation["reason"] in json.dumps(mutation),
        "parent_id_in_mutation_prompt": parent in json.dumps(mutation),
        "prompt_feedback": mutation.get("search_feedback"),
    }, indent=2))
    selected, receipt = driver._select_parents(**_parent_selection_case())
    print(json.dumps({
        "parent_with_two_children": "XG-A", "untried_parent": "XG-B",
        "selected": selected[0]["candidate_id"],
        "recorded_lineage_saturation": receipt["acquisition_components"]["lineage_saturation"],
    }, indent=2))
