from __future__ import annotations

import json
import math

import pytest

from epistemic_foundry.domain.evolution_hashing import canonical_json, hash_excluding
from epistemic_foundry.evaluation import build_fitness_vector
from epistemic_foundry.evaluation.fitness import FITNESS_DIMENSIONS
from epistemic_foundry.evaluation.v4_q05.adaptive_selection import (
    AdaptiveSelectionError,
    _build_state,
    _content_id,
    advance_adaptive_selection_state,
    candidate_statistical_result,
)
from epistemic_foundry.statistics.sequential import stable_binary64_sum


def _fitness(candidate_id: str) -> dict:
    return build_fitness_vector(
        candidate_id=candidate_id,
        hard_gate_status="PASS",
        hard_gate_failures=[],
        dimensions={name: 0.5 for name in FITNESS_DIMENSIONS},
        uncertainty={name: 0.05 for name in FITNESS_DIMENSIONS},
        evidence_receipt_ids=["EF-1"],
        pareto_rank=1,
        domination_count=0,
    )


def _evaluation(raw_p_value: float) -> dict:
    return {
        "status": "PASS",
        "raw_metrics": {
            "statistical_inference": {
                "raw_p_value": raw_p_value,
                "naive_estimate": 1.0,
                "bias_corrected_estimate": 0.0,
                "uncertainty_interval": [-1.0, 1.0],
                "correction_method": "fixture_bias_correction",
            }
        },
    }


def _wire_round_trip(value: object) -> dict:
    decoded = json.loads(canonical_json(value))
    assert type(decoded) is dict
    return decoded


@pytest.mark.parametrize("first_p_value", [-0.0, 0.0, 1.0])
def test_integral_float_inference_replays_after_safe_jcs_round_trip(
    first_p_value: float,
) -> None:
    run_id = "ER-INTEGRAL-FLOAT-REPLAY"
    family_id = _content_id("FAM", {"evolution_run_id": run_id})
    policy = {
        "initial_alpha_budget": 0.05,
        "alpha_spend_per_test": 0.01,
        "target_error_rate": 0.05,
        "multiplicity_method": "Bonferroni",
        "selection_mechanism": "uncertainty_aware_pareto",
    }
    first = advance_adaptive_selection_state(
        evolution_run_id=run_id,
        generation=0,
        evaluations={"HG-0": _evaluation(first_p_value)},
        fitness_vectors={"HG-0": _fitness("HG-0")},
        candidate_families={"HG-0": family_id},
        selected_candidate_ids=[],
        **policy,
    )
    normalized_first = first["evaluation_events"][0]["inferential_input"][
        "raw_p_value"
    ]
    assert math.copysign(1.0, normalized_first) == 1.0

    wire_first = _wire_round_trip(first)
    first_result = candidate_statistical_result(wire_first, "HG-0")
    assert first_result["raw_p_value"] == first_p_value

    second = advance_adaptive_selection_state(
        evolution_run_id=run_id,
        generation=1,
        evaluations={"HG-1": _evaluation(1.0)},
        fitness_vectors={"HG-1": _fitness("HG-1")},
        candidate_families={"HG-1": family_id},
        selected_candidate_ids=[],
        previous_state=wire_first,
        **policy,
    )
    wire_second = _wire_round_trip(second)
    assert (
        candidate_statistical_result(wire_second, "HG-0")["raw_p_value"]
        == first_p_value
    )
    assert candidate_statistical_result(wire_second, "HG-1")["raw_p_value"] == 1
    assert wire_second["alpha_spent"] == pytest.approx(0.02)
    assert wire_second["remaining_alpha"] == pytest.approx(0.03)


def test_compensated_alpha_sum_is_stable_across_checkpoint_round_trip() -> None:
    run_id = "ER-COMPENSATED-ALPHA"
    family_id = _content_id("FAM", {"evolution_run_id": run_id})
    candidate_ids = [f"HG-{index}" for index in range(9)]
    state = advance_adaptive_selection_state(
        evolution_run_id=run_id,
        generation=0,
        evaluations={candidate_id: _evaluation(0.5) for candidate_id in candidate_ids},
        fitness_vectors={
            candidate_id: _fitness(candidate_id) for candidate_id in candidate_ids
        },
        candidate_families={candidate_id: family_id for candidate_id in candidate_ids},
        selected_candidate_ids=[],
        initial_alpha_budget=0.99,
        alpha_spend_per_test=0.1,
        target_error_rate=0.99,
        multiplicity_method="Bonferroni",
        selection_mechanism="uncertainty_aware_pareto",
    )
    assert stable_binary64_sum([0.1] * 9) == 0.9
    assert state["alpha_spent"] == 0.9
    assert state["remaining_alpha"] == pytest.approx(0.09)

    wire_state = _wire_round_trip(state)
    assert candidate_statistical_result(wire_state, candidate_ids[-1])[
        "statistical_status"
    ] == "ASSESSED"


def test_tiny_alpha_budget_cannot_hide_real_overspend_behind_a_tolerance() -> None:
    run_id = "ER-TINY-ALPHA"
    family_id = _content_id("FAM", {"evolution_run_id": run_id})
    candidate_ids = ["HG-0", "HG-1"]
    with pytest.raises(AdaptiveSelectionError, match="ALPHA_OVERSPENT"):
        advance_adaptive_selection_state(
            evolution_run_id=run_id,
            generation=0,
            evaluations={
                candidate_id: _evaluation(0.5) for candidate_id in candidate_ids
            },
            fitness_vectors={
                candidate_id: _fitness(candidate_id) for candidate_id in candidate_ids
            },
            candidate_families={
                candidate_id: family_id for candidate_id in candidate_ids
            },
            selected_candidate_ids=[],
            initial_alpha_budget=1e-15,
            alpha_spend_per_test=1e-15,
            target_error_rate=1e-15,
            multiplicity_method="Bonferroni",
            selection_mechanism="uncertainty_aware_pareto",
        )


def test_tiny_bias_correction_cannot_move_away_from_the_null() -> None:
    run_id = "ER-TINY-BIAS-CORRECTION"
    family_id = _content_id("FAM", {"evolution_run_id": run_id})
    evaluation = _evaluation(0.5)
    inference = evaluation["raw_metrics"]["statistical_inference"]
    inference["naive_estimate"] = 0.0
    inference["bias_corrected_estimate"] = 1e-15
    inference["uncertainty_interval"] = [0.0, 1e-15]
    state = advance_adaptive_selection_state(
        evolution_run_id=run_id,
        generation=0,
        evaluations={"HG-0": evaluation},
        fitness_vectors={"HG-0": _fitness("HG-0")},
        candidate_families={"HG-0": family_id},
        selected_candidate_ids=[],
        initial_alpha_budget=0.05,
        alpha_spend_per_test=0.01,
        target_error_rate=0.05,
        multiplicity_method="Bonferroni",
        selection_mechanism="uncertainty_aware_pareto",
    )
    result = candidate_statistical_result(_wire_round_trip(state), "HG-0")
    assert result["statistical_status"] == "UNASSESSED"
    assert result["unassessed_reason"] == (
        "bias correction moves the estimate away from the null"
    )
    assert state["alpha_spent"] == 0


def test_replay_rejects_boolean_substitution_for_a_derived_numeric_field() -> None:
    run_id = "ER-BOOLEAN-NUMERIC-SUBSTITUTION"
    family_id = _content_id("FAM", {"evolution_run_id": run_id})
    state = advance_adaptive_selection_state(
        evolution_run_id=run_id,
        generation=0,
        evaluations={"HG-0": _evaluation(0.01)},
        fitness_vectors={"HG-0": _fitness("HG-0")},
        candidate_families={"HG-0": family_id},
        selected_candidate_ids=["HG-0"],
        initial_alpha_budget=0.05,
        alpha_spend_per_test=0.01,
        target_error_rate=0.05,
        multiplicity_method="Bonferroni",
        selection_mechanism="uncertainty_aware_pareto",
    )
    tampered = _wire_round_trip(state)
    tampered["multiplicity_adjustments"][0]["raw_test_count"] = True

    with pytest.raises(
        AdaptiveSelectionError,
        match="does not rederive exactly",
    ):
        candidate_statistical_result(tampered, "HG-0")


def test_selection_pool_size_requires_an_exact_integer() -> None:
    run_id = "ER-BOOLEAN-SELECTION-POOL"
    family_id = _content_id("FAM", {"evolution_run_id": run_id})
    state = advance_adaptive_selection_state(
        evolution_run_id=run_id,
        generation=0,
        evaluations={"HG-0": _evaluation(0.01)},
        fitness_vectors={"HG-0": _fitness("HG-0")},
        candidate_families={"HG-0": family_id},
        selected_candidate_ids=["HG-0"],
        initial_alpha_budget=0.05,
        alpha_spend_per_test=0.01,
        target_error_rate=0.05,
        multiplicity_method="Bonferroni",
        selection_mechanism="uncertainty_aware_pareto",
    )
    selection = _wire_round_trip(state["selection_events"][0])
    selection["candidates_considered"] = True
    selection_body = {
        key: value
        for key, value in selection.items()
        if key not in {"selection_event_id", "event_hash"}
    }
    selection["selection_event_id"] = _content_id("SEL", selection_body)
    selection["event_hash"] = hash_excluding(selection, "event_hash")

    with pytest.raises(
        AdaptiveSelectionError,
        match="candidate-pool size",
    ):
        _build_state(
            evolution_run_id=run_id,
            policy=state["policy"],
            evaluation_events=state["evaluation_events"],
            selection_events=[selection],
        )
