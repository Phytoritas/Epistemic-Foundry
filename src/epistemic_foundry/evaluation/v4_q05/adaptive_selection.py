"""Deterministic adaptive-selection accounting for evolution runs (Q05).

The evolution driver may rank candidates with public search scalars, but those
scalars are not inferential evidence.  This module therefore spends alpha and
performs multiplicity adjustment only when the public evaluator supplies the
closed ``raw_metrics.statistical_inference`` payload documented by
``advance_adaptive_selection_state``.  Missing or malformed inferential input is
preserved as ``UNASSESSED`` and can never become statistically admissible.

The returned state is cumulative and content addressed.  Replaying a previous
state first rebuilds every derived ledger, adjustment, report, id and hash from
its immutable event history; altered state is refused rather than extended.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

import math
from copy import deepcopy
from typing import Any, Mapping, Sequence

from ...contracts import ContractViolation, validate_artifact
from ...domain.evolution_hashing import (
    canonical_json,
    hash_excluding,
    sha256_of_payload,
)
from ...domain.hashing import is_schema_digest, sha256_hex
from ...statistics.multiplicity import build_multiplicity_adjustment
from ...statistics.selective import (
    SelectiveInferenceRefused,
    build_selective_inference_report,
)
from ...statistics.sequential import (
    SequentialBudgetExhausted,
    build_sequential_ledger,
    stable_binary64_sum,
)

STATE_VERSION = "adaptive-selection-v1"
SUPPORTED_EVALUATION_STATUSES = frozenset({WireToken.PASS.value, WireToken.FAIL.value, WireToken.BLOCKED.value, WireToken.UNASSESSED.value})
SUPPORTED_MULTIPLICITY_METHOD = WireToken.TITLE_BONFERRONI.value
_FITNESS_GATE_STATUSES = frozenset({WireToken.PASS.value, WireToken.FAIL.value, WireToken.PARTIAL.value, WireToken.NOT_ASSESSED.value})

_INFERENCE_FIELDS = frozenset(
    {
        "raw_p_value",
        "naive_estimate",
        "bias_corrected_estimate",
        "uncertainty_interval",
        "correction_method",
    }
)
_POLICY_FIELDS = frozenset(
    {
        "testing_policy",
        "initial_alpha_budget",
        "alpha_spend_per_test",
        "multiplicity_method",
        "target_error_rate",
        "selection_mechanism",
    }
)
_EVALUATION_EVENT_FIELDS = frozenset(
    {
        "evaluation_event_id",
        "candidate_id",
        "family_id",
        "generation",
        "evaluation_status",
        "evaluation_hash",
        "fitness_vector_id",
        "fitness_vector_hash",
        "hard_gate_status",
        "inferential_input",
        "statistical_status",
        "unassessed_reason",
        "event_hash",
    }
)
_SELECTION_EVENT_FIELDS = frozenset(
    {
        "selection_event_id",
        "generation",
        "selection_mechanism",
        "candidate_ids",
        "evaluation_event_ids",
        "fitness_vector_ids",
        "candidates_considered",
        "event_hash",
    }
)
_STATE_FIELDS = frozenset(
    {
        "adaptive_selection_state_id",
        "state_version",
        "evolution_run_id",
        WireToken.LOWER_POLICY.value,
        "evaluation_events",
        "selection_events",
        "families",
        "sequential_testing",
        "multiplicity_adjustments",
        "selective_inference_reports",
        "candidate_statistics",
        "alpha_spent",
        "remaining_alpha",
        "state_hash",
    }
)


class AdaptiveSelectionError(ValueError):
    """Adaptive-selection state or input violates the sealed policy."""

    def __init__(self, code: str, message: str) -> None:
        self.code = code
        super().__init__(f"{code}: {message}")


def _fail(code: str, message: str) -> None:
    raise AdaptiveSelectionError(code, message)


def _text(value: object, field: str) -> str:
    if type(value) is not str or not value.strip():
        _fail("ADAPTIVE_SELECTION_INPUT_INVALID", f"{field} must be non-empty text")
    return value


def _finite_number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not math.isfinite(number):
        return None
    # Evolution checkpoints cross a JSON boundary where ``-0.0`` is serialized
    # as ``0``.  Normalize the sign here so nested C03 artifact hashes remain
    # reproducible from the Node checkpoint port as well as from Python replay.
    return 0.0 if number == 0.0 else number


def _content_id(prefix: str, value: object) -> str:
    digest = sha256_hex(canonical_json(value))
    return f"{prefix}-{digest[len('sha256:') :]}"


def _canonical_hash(value: object, field: str) -> str:
    try:
        return sha256_of_payload(value)
    except (TypeError, ValueError) as error:
        _fail(
            "ADAPTIVE_SELECTION_INPUT_INVALID",
            f"{field} is not canonical JSON: {error}",
        )
    raise AssertionError  # pragma: no cover - _fail always raises


def _policy(
    *,
    initial_alpha_budget: float,
    alpha_spend_per_test: float,
    target_error_rate: float | None,
    multiplicity_method: str,
    selection_mechanism: str,
) -> dict[str, Any]:
    initial = _finite_number(initial_alpha_budget)
    spend = _finite_number(alpha_spend_per_test)
    target = _finite_number(
        initial_alpha_budget if target_error_rate is None else target_error_rate
    )
    if initial is None or not 0.0 < initial < 1.0:
        _fail(
            "ADAPTIVE_SELECTION_POLICY_INVALID",
            "initial_alpha_budget must lie strictly between zero and one",
        )
    if target is None or not 0.0 < target <= initial:
        _fail(
            "ADAPTIVE_SELECTION_POLICY_INVALID",
            "target_error_rate must be positive and no larger than the initial budget",
        )
    if spend is None or spend <= 0.0 or spend > min(initial, target):
        _fail(
            "ADAPTIVE_SELECTION_POLICY_INVALID",
            "alpha_spend_per_test must be positive and no larger than the sealed family-wise cap",
        )
    if multiplicity_method != SUPPORTED_MULTIPLICITY_METHOD:
        _fail(
            "ADAPTIVE_SELECTION_POLICY_INVALID",
            "only the dependence-robust Bonferroni policy is implemented",
        )
    mechanism = _text(selection_mechanism, "selection_mechanism")
    return {
        "testing_policy": WireToken.LOWER_ALPHA_SPENDING.value,
        "initial_alpha_budget": initial,
        "alpha_spend_per_test": spend,
        "multiplicity_method": multiplicity_method,
        "target_error_rate": target,
        "selection_mechanism": mechanism,
    }


def _inferential_input(
    evaluation: Mapping[str, Any], fitness_vector: Mapping[str, Any]
) -> tuple[dict[str, Any] | None, str | None]:
    if evaluation["status"] != WireToken.PASS.value:
        return None, "public evaluator status is not PASS"
    if fitness_vector.get("hard_gate_status") != WireToken.PASS.value:
        return None, "FitnessVector hard gate is not PASS"

    raw_metrics = evaluation.get("raw_metrics")
    supplied = (
        raw_metrics.get("statistical_inference")
        if type(raw_metrics) is dict
        else None
    )
    return _normalize_inferential_payload(supplied)


def _normalize_inferential_payload(
    supplied: object,
) -> tuple[dict[str, Any] | None, str | None]:
    if type(supplied) is not dict or set(supplied) != set(_INFERENCE_FIELDS):
        return None, "raw evaluator supplied no valid statistical_inference payload"

    raw_p_value = _finite_number(supplied.get("raw_p_value"))
    naive = _finite_number(supplied.get("naive_estimate"))
    corrected = _finite_number(supplied.get("bias_corrected_estimate"))
    interval = supplied.get("uncertainty_interval")
    method = supplied.get("correction_method")
    if raw_p_value is None or not 0.0 <= raw_p_value <= 1.0:
        return None, "statistical_inference raw_p_value is invalid"
    if naive is None or corrected is None:
        return None, "statistical_inference estimates are invalid"
    if abs(corrected) > abs(naive):
        return None, "bias correction moves the estimate away from the null"
    if type(interval) is not list or len(interval) != 2:
        return None, "statistical_inference uncertainty_interval is invalid"
    lower = _finite_number(interval[0])
    upper = _finite_number(interval[1])
    if (
        lower is None
        or upper is None
        or lower > upper
        or not lower <= corrected <= upper
    ):
        return None, "statistical_inference uncertainty_interval is invalid"
    if type(method) is not str or not method.strip():
        return None, "statistical_inference correction_method is invalid"
    return (
        {
            "raw_p_value": raw_p_value,
            "naive_estimate": naive,
            "bias_corrected_estimate": corrected,
            "uncertainty_interval": [lower, upper],
            "correction_method": method,
        },
        None,
    )


def _evaluation_event(
    *,
    candidate_id: str,
    family_id: str,
    generation: int,
    evaluation: Mapping[str, Any],
    fitness_vector: Mapping[str, Any],
) -> dict[str, Any]:
    status = evaluation.get("status")
    if status not in SUPPORTED_EVALUATION_STATUSES:
        _fail(
            "ADAPTIVE_SELECTION_STATUS_UNKNOWN",
            f"candidate {candidate_id!r} has unknown evaluation status {status!r}",
        )
    try:
        validate_artifact("fitness-vector", fitness_vector)
    except ContractViolation as error:
        _fail(
            "ADAPTIVE_SELECTION_FITNESS_INVALID",
            f"candidate {candidate_id!r} has an invalid FitnessVector: {error}",
        )
    if fitness_vector.get("candidate_id") != candidate_id:
        _fail(
            "ADAPTIVE_SELECTION_CANDIDATE_MISMATCH",
            f"FitnessVector for {candidate_id!r} names another candidate",
        )

    inference, unassessed_reason = _inferential_input(evaluation, fitness_vector)
    body = {
        "candidate_id": candidate_id,
        "family_id": family_id,
        "generation": generation,
        "evaluation_status": status,
        "evaluation_hash": _canonical_hash(dict(evaluation), "evaluation"),
        "fitness_vector_id": fitness_vector["fitness_vector_id"],
        "fitness_vector_hash": _canonical_hash(dict(fitness_vector), "fitness_vector"),
        "hard_gate_status": fitness_vector["hard_gate_status"],
        "inferential_input": inference,
        "statistical_status": WireToken.ASSESSED.value if inference is not None else WireToken.UNASSESSED.value,
        "unassessed_reason": unassessed_reason,
    }
    event = {"evaluation_event_id": _content_id("ASE", body), **body, "event_hash": ""}
    event["event_hash"] = hash_excluding(event, "event_hash")
    return event


def _selection_event(
    *,
    generation: int,
    candidate_ids: Sequence[str],
    mechanism: str,
    events: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    by_candidate = {str(event["candidate_id"]): event for event in events}
    selected = sorted(candidate_ids)
    missing = sorted(set(selected) - set(by_candidate))
    if missing:
        _fail(
            "ADAPTIVE_SELECTION_CANDIDATE_UNKNOWN",
            f"selection references candidates without evaluation events: {missing}",
        )
    body = {
        "generation": generation,
        "selection_mechanism": mechanism,
        "candidate_ids": selected,
        "evaluation_event_ids": [
            by_candidate[candidate_id]["evaluation_event_id"] for candidate_id in selected
        ],
        "fitness_vector_ids": [
            by_candidate[candidate_id]["fitness_vector_id"] for candidate_id in selected
        ],
        "candidates_considered": len(events),
    }
    event = {"selection_event_id": _content_id("SEL", body), **body, "event_hash": ""}
    event["event_hash"] = hash_excluding(event, "event_hash")
    return event


def _bonferroni_adjustments(
    events: Sequence[Mapping[str, Any]], family_alpha: float
) -> tuple[list[dict[str, Any]], dict[str, float]]:
    assessed = [event for event in events if event["statistical_status"] == WireToken.ASSESSED.value]
    count = len(assessed)
    adjusted_by_event: dict[str, float] = {}
    results: list[dict[str, Any]] = []
    for event in assessed:
        raw = float(event["inferential_input"]["raw_p_value"])
        adjusted = min(1.0, raw * count)
        event_id = str(event["evaluation_event_id"])
        adjusted_by_event[event_id] = adjusted
        results.append(
            {
                "test_id": event_id,
                "raw_value": raw,
                "adjusted_value": adjusted,
                "decision": (
                    "REJECT_NULL" if adjusted <= family_alpha else "RETAIN_NULL"
                ),
            }
        )
    return results, adjusted_by_event


def _validate_event_history(
    *,
    policy: Mapping[str, Any],
    evaluation_events: Sequence[Mapping[str, Any]],
    selection_events: Sequence[Mapping[str, Any]],
) -> None:
    candidate_ids: set[str] = set()
    event_ids: set[str] = set()
    previous_generation = -1
    for raw_event in evaluation_events:
        if type(raw_event) is not dict or set(raw_event) != set(_EVALUATION_EVENT_FIELDS):
            _fail(
                "ADAPTIVE_SELECTION_STATE_INVALID",
                "evaluation history contains an event with a non-canonical shape",
            )
        event = raw_event
        generation = event["generation"]
        if (
            isinstance(generation, bool)
            or not isinstance(generation, int)
            or generation < previous_generation
        ):
            _fail(
                "ADAPTIVE_SELECTION_STATE_INVALID",
                "evaluation events are not ordered by non-decreasing generation",
            )
        previous_generation = generation
        candidate_id = _text(event["candidate_id"], "candidate_id")
        _text(event["family_id"], "family_id")
        _text(event["fitness_vector_id"], "fitness_vector_id")
        if not is_schema_digest(event["evaluation_hash"]) or not is_schema_digest(
            event["fitness_vector_hash"]
        ):
            _fail(
                "ADAPTIVE_SELECTION_STATE_INVALID",
                "evaluation or FitnessVector content hash is malformed",
            )
        if candidate_id in candidate_ids or event["evaluation_event_id"] in event_ids:
            _fail(
                "ADAPTIVE_SELECTION_DUPLICATE",
                "evaluation history contains a duplicate candidate or event id",
            )
        candidate_ids.add(candidate_id)
        event_ids.add(event["evaluation_event_id"])
        if event["evaluation_status"] not in SUPPORTED_EVALUATION_STATUSES:
            _fail(
                "ADAPTIVE_SELECTION_STATUS_UNKNOWN",
                f"event has unknown evaluation status {event['evaluation_status']!r}",
            )
        if event["hard_gate_status"] not in _FITNESS_GATE_STATUSES:
            _fail(
                "ADAPTIVE_SELECTION_STATUS_UNKNOWN",
                f"event has unknown FitnessVector status {event['hard_gate_status']!r}",
            )
        inference = event["inferential_input"]
        if inference is None:
            if (
                event["statistical_status"] != WireToken.UNASSESSED.value
                or not isinstance(event["unassessed_reason"], str)
                or not event["unassessed_reason"]
            ):
                _fail(
                    "ADAPTIVE_SELECTION_STATE_INVALID",
                    "an event without inferential input is not marked UNASSESSED",
                )
        else:
            normalized, _ = _normalize_inferential_payload(inference)
            if (
                normalized != inference
                or event["evaluation_status"] != WireToken.PASS.value
                or event["hard_gate_status"] != WireToken.PASS.value
                or event["statistical_status"] != WireToken.ASSESSED.value
                or event["unassessed_reason"] is not None
            ):
                _fail(
                    "ADAPTIVE_SELECTION_STATE_INVALID",
                    "an assessed event has malformed normalized inferential input",
                )
            # A checkpoint's safe-JCS wire form intentionally renders integral
            # floats as JSON integers.  Replace the replayed payload with the
            # typed normalized values before rebuilding nested C03 artifacts;
            # Python equality alone cannot distinguish ``0`` from ``0.0``, but
            # their C03 bytes (and therefore ledger/report hashes) do differ.
            event["inferential_input"] = normalized
        body = {
            key: value
            for key, value in event.items()
            if key not in {"evaluation_event_id", "event_hash"}
        }
        if event["evaluation_event_id"] != _content_id("ASE", body):
            _fail(
                "ADAPTIVE_SELECTION_STATE_CONFLICT",
                "evaluation event id does not match its canonical content",
            )
        if event["event_hash"] != hash_excluding(event, "event_hash"):
            _fail(
                "ADAPTIVE_SELECTION_STATE_CONFLICT",
                "evaluation event hash does not match its canonical content",
            )

    by_candidate = {event["candidate_id"]: event for event in evaluation_events}
    selection_ids: set[str] = set()
    selection_generations: set[int] = set()
    previous_selection_generation = -1
    for raw_selection in selection_events:
        if type(raw_selection) is not dict or set(raw_selection) != set(
            _SELECTION_EVENT_FIELDS
        ):
            _fail(
                "ADAPTIVE_SELECTION_STATE_INVALID",
                "selection history contains an event with a non-canonical shape",
            )
        selection = raw_selection
        generation = selection["generation"]
        if (
            isinstance(generation, bool)
            or not isinstance(generation, int)
            or generation < 0
            or generation in selection_generations
            or generation < previous_selection_generation
        ):
            _fail(
                "ADAPTIVE_SELECTION_DUPLICATE",
                "selection history contains an invalid or repeated generation",
            )
        selection_generations.add(generation)
        previous_selection_generation = generation
        selection_id = selection["selection_event_id"]
        if selection_id in selection_ids:
            _fail("ADAPTIVE_SELECTION_DUPLICATE", "selection event id is duplicated")
        selection_ids.add(selection_id)
        selected = selection["candidate_ids"]
        if (
            type(selected) is not list
            or not selected
            or selected != sorted(selected)
            or len(selected) != len(set(selected))
            or any(candidate_id not in by_candidate for candidate_id in selected)
            or any(
                by_candidate[candidate_id]["generation"] > generation
                for candidate_id in selected
            )
        ):
            _fail(
                "ADAPTIVE_SELECTION_STATE_INVALID",
                "selection candidate identities are invalid or not yet evaluated",
            )
        eligible_events = [
            event for event in evaluation_events if event["generation"] <= generation
        ]
        candidates_considered = selection["candidates_considered"]
        if (
            type(candidates_considered) is not int
            or candidates_considered < 0
            or candidates_considered != len(eligible_events)
        ):
            _fail(
                "ADAPTIVE_SELECTION_STATE_CONFLICT",
                "selection candidate-pool size does not match evaluation history",
            )
        if selection["selection_mechanism"] != policy["selection_mechanism"]:
            _fail(
                "ADAPTIVE_SELECTION_STATE_CONFLICT",
                "selection mechanism differs from the sealed policy",
            )
        expected_event_ids = [
            by_candidate[candidate_id]["evaluation_event_id"] for candidate_id in selected
        ]
        expected_fitness_ids = [
            by_candidate[candidate_id]["fitness_vector_id"] for candidate_id in selected
        ]
        if (
            selection["evaluation_event_ids"] != expected_event_ids
            or selection["fitness_vector_ids"] != expected_fitness_ids
        ):
            _fail(
                "ADAPTIVE_SELECTION_STATE_CONFLICT",
                "selection event is not bound to the selected evaluations and FitnessVectors",
            )
        body = {
            key: value
            for key, value in selection.items()
            if key not in {"selection_event_id", "event_hash"}
        }
        if selection_id != _content_id("SEL", body):
            _fail(
                "ADAPTIVE_SELECTION_STATE_CONFLICT",
                "selection event id does not match its canonical content",
            )
        if selection["event_hash"] != hash_excluding(selection, "event_hash"):
            _fail(
                "ADAPTIVE_SELECTION_STATE_CONFLICT",
                "selection event hash does not match its canonical content",
            )


def _build_state(
    *,
    evolution_run_id: str,
    policy: Mapping[str, Any],
    evaluation_events: Sequence[Mapping[str, Any]],
    selection_events: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    events = [deepcopy(dict(event)) for event in evaluation_events]
    selections = [deepcopy(dict(event)) for event in selection_events]
    _validate_event_history(
        policy=policy,
        evaluation_events=events,
        selection_events=selections,
    )
    assessed = [event for event in events if event["statistical_status"] == WireToken.ASSESSED.value]
    alpha_spent = stable_binary64_sum(
        float(policy["alpha_spend_per_test"]) for _ in assessed
    )
    initial_alpha = float(policy["initial_alpha_budget"])
    if alpha_spent > initial_alpha:
        _fail(
            "ADAPTIVE_SELECTION_ALPHA_OVERSPENT",
            f"inferential looks spend {alpha_spent} from an alpha budget of {initial_alpha}",
        )
    remaining_alpha = max(0.0, initial_alpha - alpha_spent)
    run_family_id = _content_id("FAM", {"evolution_run_id": evolution_run_id})
    if any(event["family_id"] != run_family_id for event in events):
        _fail(
            "ADAPTIVE_SELECTION_STATE_CONFLICT",
            "candidate families differ from the sealed run-wide testing family",
        )

    sequential: dict[str, Any] | None = None
    if assessed:
        ledger_entries = [
            {
                "test_id": event["evaluation_event_id"],
                "generation": event["generation"],
                "statistic": event["inferential_input"]["raw_p_value"],
                "threshold": policy["alpha_spend_per_test"],
                "spent": policy["alpha_spend_per_test"],
                "decision": (
                    "REJECT_NULL"
                    if float(event["inferential_input"]["raw_p_value"])
                    <= float(policy["alpha_spend_per_test"])
                    else "RETAIN_NULL"
                ),
            }
            for event in assessed
        ]
        ledger_identity = {
            "family_id": run_family_id,
            "testing_policy": policy["testing_policy"],
            "initial_budget": initial_alpha,
            "entries": ledger_entries,
            "selection_events": [event["selection_event_id"] for event in selections],
        }
        try:
            sequential = build_sequential_ledger(
                **ledger_identity,
                ledger_id=_content_id("STL", ledger_identity),
            )
        except (ContractViolation, SequentialBudgetExhausted, ValueError) as error:
            _fail("ADAPTIVE_SELECTION_LEDGER_INVALID", str(error))

    by_family: dict[str, list[dict[str, Any]]] = {}
    for event in events:
        by_family.setdefault(str(event["family_id"]), []).append(event)

    family_records: list[dict[str, Any]] = []
    adjustments: list[dict[str, Any]] = []
    adjustment_by_family: dict[str, dict[str, Any]] = {}
    adjusted_values: dict[str, float] = {}
    family_alpha_by_id: dict[str, float] = {}
    for family_id in sorted(by_family):
        family_events = by_family[family_id]
        assessed_count = sum(
            event["statistical_status"] == WireToken.ASSESSED.value for event in family_events
        )
        family_alpha = min(
            float(policy["target_error_rate"]),
            assessed_count * float(policy["alpha_spend_per_test"]),
        )
        results, family_adjusted = _bonferroni_adjustments(
            family_events, family_alpha
        )
        adjusted_values.update(family_adjusted)
        family_alpha_by_id[family_id] = family_alpha
        adjustment: dict[str, Any] | None = None
        if results:
            identity = {
                "family_id": family_id,
                "method": policy["multiplicity_method"],
                "raw_test_count": len(results),
                "target_error_rate": family_alpha,
                "adjusted_results": results,
                "assumptions": [
                    "Bonferroni family-wise error control is valid without a test-dependence estimate."
                ],
            }
            try:
                adjustment = build_multiplicity_adjustment(
                    **identity,
                    adjustment_id=_content_id("MTA", identity),
                )
            except (ContractViolation, ValueError) as error:
                _fail("ADAPTIVE_SELECTION_MULTIPLICITY_INVALID", str(error))
            adjustments.append(adjustment)
            adjustment_by_family[family_id] = adjustment
        assessed_count = len(results)
        status = (
            WireToken.UNASSESSED.value
            if assessed_count == 0
            else WireToken.ASSESSED.value
            if assessed_count == len(family_events)
            else WireToken.PARTIAL.value
        )
        family_records.append(
            {
                "family_id": family_id,
                "candidate_ids": sorted(event["candidate_id"] for event in family_events),
                "evaluation_event_ids": [
                    event["evaluation_event_id"] for event in family_events
                ],
                "statistical_status": status,
                "multiplicity_adjustment_id": (
                    adjustment["adjustment_id"] if adjustment is not None else None
                ),
            }
        )

    selections_by_candidate: dict[str, list[dict[str, Any]]] = {}
    for selection in selections:
        for candidate_id in selection["candidate_ids"]:
            selections_by_candidate.setdefault(candidate_id, []).append(selection)

    reports: list[dict[str, Any]] = []
    candidate_statistics: list[dict[str, Any]] = []
    for event in events:
        candidate_id = str(event["candidate_id"])
        inference = event["inferential_input"]
        candidate_selections = selections_by_candidate.get(candidate_id, [])
        adjusted_p_value = adjusted_values.get(str(event["evaluation_event_id"]))
        family_alpha = family_alpha_by_id.get(str(event["family_id"]), 0.0)
        multiplicity_admissible = bool(
            inference is not None
            and adjusted_p_value is not None
            and adjusted_p_value <= family_alpha
            and event["evaluation_status"] == WireToken.PASS.value
            and event["hard_gate_status"] == WireToken.PASS.value
        )
        report: dict[str, Any] | None = None
        if inference is not None and candidate_selections:
            report_identity = {
                "candidate_id": candidate_id,
                "selection_mechanism": policy["selection_mechanism"],
                "selection_events": [
                    selection["selection_event_id"] for selection in candidate_selections
                ],
                "naive_estimate": inference["naive_estimate"],
                "bias_corrected_estimate": inference["bias_corrected_estimate"],
                "correction_method": inference["correction_method"],
                "uncertainty_interval": inference["uncertainty_interval"],
                "candidates_considered": max(
                    selection["candidates_considered"] for selection in candidate_selections
                ),
                # No replication artifact enters this Q05 state.  Treating search
                # reuse as replication would manufacture scientific independence.
                "replication_count": 0,
            }
            try:
                report = build_selective_inference_report(
                    **report_identity,
                    report_id=_content_id("SIR", report_identity),
                )
            except (ContractViolation, SelectiveInferenceRefused, ValueError) as error:
                _fail("ADAPTIVE_SELECTION_SELECTIVE_REPORT_INVALID", str(error))
            reports.append(report)

        promotion_admissible = bool(
            multiplicity_admissible
            and report is not None
            and report["promotion_recommendation"] == WireToken.ALLOW.value
        )
        adjustment = adjustment_by_family.get(str(event["family_id"]))
        result_body = {
            "candidate_id": candidate_id,
            "family_id": event["family_id"],
            "evaluation_event_id": event["evaluation_event_id"],
            "fitness_vector_id": event["fitness_vector_id"],
            "sequential_testing_ledger_id": (
                sequential["ledger_id"] if sequential is not None else None
            ),
            "multiplicity_adjustment_id": (
                adjustment["adjustment_id"] if adjustment is not None else None
            ),
            "statistical_status": event["statistical_status"],
            "unassessed_reason": event["unassessed_reason"],
            "raw_p_value": (
                inference["raw_p_value"] if inference is not None else None
            ),
            "adjusted_p_value": adjusted_p_value,
            "multiplicity_admissible": multiplicity_admissible,
            "selected": bool(candidate_selections),
            "selective_inference_report_id": (
                report["report_id"] if report is not None else None
            ),
            "selective_inference_report_hash": (
                report["report_hash"] if report is not None else None
            ),
            "promotion_admissible": promotion_admissible,
        }
        candidate_result = {
            "candidate_statistical_result_id": _content_id("ASR", result_body),
            **result_body,
            "result_hash": "",
        }
        candidate_result["result_hash"] = hash_excluding(
            candidate_result, "result_hash"
        )
        candidate_statistics.append(candidate_result)

    body: dict[str, Any] = {
        "state_version": STATE_VERSION,
        "evolution_run_id": evolution_run_id,
        WireToken.LOWER_POLICY.value: deepcopy(dict(policy)),
        "evaluation_events": events,
        "selection_events": selections,
        "families": family_records,
        "sequential_testing": sequential,
        "multiplicity_adjustments": adjustments,
        "selective_inference_reports": reports,
        "candidate_statistics": candidate_statistics,
        "alpha_spent": alpha_spent,
        "remaining_alpha": remaining_alpha,
    }
    state = {
        "adaptive_selection_state_id": _content_id("ASS", body),
        **body,
        "state_hash": "",
    }
    state["state_hash"] = hash_excluding(state, "state_hash")
    return state


def _validated_previous_state(value: Mapping[str, Any]) -> dict[str, Any]:
    if type(value) is not dict or set(value) != set(_STATE_FIELDS):
        _fail(
            "ADAPTIVE_SELECTION_STATE_INVALID",
            "previous state does not have the closed adaptive-selection shape",
        )
    if value.get("state_version") != STATE_VERSION:
        _fail("ADAPTIVE_SELECTION_STATE_INVALID", "previous state version is unsupported")
    if type(value.get(WireToken.LOWER_POLICY.value)) is not dict or set(value[WireToken.LOWER_POLICY.value]) != set(
        _POLICY_FIELDS
    ):
        _fail("ADAPTIVE_SELECTION_STATE_INVALID", "previous policy is not an object")
    if type(value.get("evaluation_events")) is not list or type(
        value.get("selection_events")
    ) is not list:
        _fail("ADAPTIVE_SELECTION_STATE_INVALID", "previous event history is not an array")
    try:
        normalized_policy = _policy(
            initial_alpha_budget=value[WireToken.LOWER_POLICY.value]["initial_alpha_budget"],
            alpha_spend_per_test=value[WireToken.LOWER_POLICY.value]["alpha_spend_per_test"],
            target_error_rate=value[WireToken.LOWER_POLICY.value]["target_error_rate"],
            multiplicity_method=value[WireToken.LOWER_POLICY.value]["multiplicity_method"],
            selection_mechanism=value[WireToken.LOWER_POLICY.value]["selection_mechanism"],
        )
        if value[WireToken.LOWER_POLICY.value] != normalized_policy:
            _fail(
                "ADAPTIVE_SELECTION_STATE_CONFLICT",
                "previous policy does not match its canonical normalized form",
            )
        rebuilt = _build_state(
            evolution_run_id=_text(value.get("evolution_run_id"), "evolution_run_id"),
            policy=normalized_policy,
            evaluation_events=value["evaluation_events"],
            selection_events=value["selection_events"],
        )
    except (KeyError, TypeError) as error:
        _fail(
            "ADAPTIVE_SELECTION_STATE_INVALID",
            f"previous event history is malformed: {error}",
        )
    try:
        exact_wire_match = canonical_json(rebuilt) == canonical_json(value)
    except (TypeError, ValueError) as error:
        _fail(
            "ADAPTIVE_SELECTION_STATE_INVALID",
            f"previous state is outside the canonical evolution JSON domain: {error}",
        )
    if not exact_wire_match:
        _fail(
            "ADAPTIVE_SELECTION_STATE_CONFLICT",
            "previous state does not rederive exactly from its cumulative event history",
        )
    return rebuilt


def validate_adaptive_selection_state(
    value: Mapping[str, Any],
) -> dict[str, Any]:
    """Re-derive and return one sealed cumulative adaptive-selection state.

    The comparison uses the cross-runtime evolution JSON bytes, rather than
    Python equality, so JSON booleans cannot impersonate numeric fields while
    integral floats remain compatible with Node's single Number domain.
    """

    return deepcopy(_validated_previous_state(value))


def advance_adaptive_selection_state(
    *,
    evolution_run_id: str,
    generation: int,
    evaluations: Mapping[str, Mapping[str, Any]],
    fitness_vectors: Mapping[str, Mapping[str, Any]],
    candidate_families: Mapping[str, str],
    selected_candidate_ids: Sequence[str],
    initial_alpha_budget: float,
    alpha_spend_per_test: float,
    target_error_rate: float | None = None,
    multiplicity_method: str = SUPPORTED_MULTIPLICITY_METHOD,
    selection_mechanism: str = "uncertainty_aware_pareto",
    previous_state: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Append new public-evaluation events and rebuild sealed statistics.

    ``evaluations`` and ``fitness_vectors`` use the existing native-driver maps
    keyed by candidate id.  A statistically assessed evaluator result must place
    exactly these fields at ``raw_metrics.statistical_inference``::

        raw_p_value, naive_estimate, bias_corrected_estimate,
        uncertainty_interval, correction_method

    The function never derives a p-value or effect estimate from a search scalar
    or FitnessVector.  Each candidate id may enter the cumulative run exactly
    once; a scientifically distinct repeat must be admitted as a new candidate
    revision with a new id.
    """
    run_id = _text(evolution_run_id, "evolution_run_id")
    if isinstance(generation, bool) or not isinstance(generation, int) or generation < 0:
        _fail("ADAPTIVE_SELECTION_INPUT_INVALID", "generation must be a non-negative integer")
    if type(evaluations) is not dict or not evaluations:
        _fail("ADAPTIVE_SELECTION_INPUT_INVALID", "evaluations must be a non-empty mapping")
    if type(fitness_vectors) is not dict or set(fitness_vectors) != set(evaluations):
        _fail(
            "ADAPTIVE_SELECTION_INPUT_INVALID",
            "fitness_vectors must name exactly the evaluated candidates",
        )
    if type(candidate_families) is not dict or set(candidate_families) != set(evaluations):
        _fail(
            "ADAPTIVE_SELECTION_INPUT_INVALID",
            "candidate_families must name exactly the evaluated candidates",
        )
    expected_family_id = _content_id("FAM", {"evolution_run_id": run_id})
    if set(candidate_families.values()) != {expected_family_id}:
        _fail(
            "ADAPTIVE_SELECTION_INPUT_INVALID",
            "all candidates must use the conservative run-wide testing family",
        )
    if type(selected_candidate_ids) not in {list, tuple}:
        _fail(
            "ADAPTIVE_SELECTION_INPUT_INVALID",
            "selected_candidate_ids must be an ordered sequence",
        )
    if len(selected_candidate_ids) != len(set(selected_candidate_ids)):
        _fail("ADAPTIVE_SELECTION_DUPLICATE", "selected_candidate_ids contains duplicates")
    if any(type(candidate_id) is not str or not candidate_id for candidate_id in selected_candidate_ids):
        _fail("ADAPTIVE_SELECTION_INPUT_INVALID", "selected candidate ids must be non-empty text")

    sealed_policy = _policy(
        initial_alpha_budget=initial_alpha_budget,
        alpha_spend_per_test=alpha_spend_per_test,
        target_error_rate=target_error_rate,
        multiplicity_method=multiplicity_method,
        selection_mechanism=selection_mechanism,
    )
    prior_events: list[dict[str, Any]] = []
    prior_selections: list[dict[str, Any]] = []
    if previous_state is not None:
        prior = _validated_previous_state(previous_state)
        if prior["evolution_run_id"] != run_id:
            _fail("ADAPTIVE_SELECTION_STATE_CONFLICT", "previous state belongs to another run")
        if prior[WireToken.LOWER_POLICY.value] != sealed_policy:
            _fail("ADAPTIVE_SELECTION_STATE_CONFLICT", "sealed statistical policy changed")
        prior_events = deepcopy(prior["evaluation_events"])
        prior_selections = deepcopy(prior["selection_events"])
        if prior_events and generation < max(event["generation"] for event in prior_events):
            _fail(
                "ADAPTIVE_SELECTION_STATE_CONFLICT",
                "new evaluations precede the last completed generation",
            )

    prior_by_candidate = {event["candidate_id"]: event for event in prior_events}
    if any(event["generation"] == generation for event in prior_selections):
        _fail(
            "ADAPTIVE_SELECTION_DUPLICATE",
            f"generation {generation} is already closed by a selection event",
        )

    new_events: list[dict[str, Any]] = []
    for candidate_id in sorted(evaluations):
        candidate = _text(candidate_id, "candidate_id")
        family_id = _text(candidate_families[candidate_id], "family_id")
        evaluation = evaluations[candidate_id]
        fitness = fitness_vectors[candidate_id]
        if type(evaluation) is not dict or type(fitness) is not dict:
            _fail(
                "ADAPTIVE_SELECTION_INPUT_INVALID",
                f"candidate {candidate!r} evaluation and FitnessVector must be objects",
            )
        proposed_event = _evaluation_event(
            candidate_id=candidate,
            family_id=family_id,
            generation=generation,
            evaluation=evaluation,
            fitness_vector=fitness,
        )
        previous_event = prior_by_candidate.get(candidate)
        if previous_event is not None:
            if previous_event == proposed_event:
                _fail(
                    "ADAPTIVE_SELECTION_DUPLICATE",
                    f"candidate {candidate!r} evaluation event already exists",
                )
            _fail(
                "ADAPTIVE_SELECTION_EVENT_CONFLICT",
                f"candidate {candidate!r} conflicts with its recorded evaluation event",
            )
        new_events.append(proposed_event)

    all_events = [*prior_events, *new_events]
    all_selections = list(prior_selections)
    if selected_candidate_ids:
        all_selections.append(
            _selection_event(
                generation=generation,
                candidate_ids=selected_candidate_ids,
                mechanism=sealed_policy["selection_mechanism"],
                events=all_events,
            )
        )

    return _build_state(
        evolution_run_id=run_id,
        policy=sealed_policy,
        evaluation_events=all_events,
        selection_events=all_selections,
    )


def candidate_statistical_result(
    state: Mapping[str, Any], candidate_id: str
) -> dict[str, Any]:
    """Return one candidate's replay-validated statistical handoff record."""
    validated = _validated_previous_state(state)
    expected = _text(candidate_id, "candidate_id")
    for result in validated["candidate_statistics"]:
        if result["candidate_id"] == expected:
            return deepcopy(result)
    _fail(
        "ADAPTIVE_SELECTION_CANDIDATE_UNKNOWN",
        f"adaptive-selection state has no candidate {expected!r}",
    )
    raise AssertionError  # pragma: no cover - _fail always raises


__all__ = [
    "AdaptiveSelectionError",
    "STATE_VERSION",
    "SUPPORTED_EVALUATION_STATUSES",
    "SUPPORTED_MULTIPLICITY_METHOD",
    "advance_adaptive_selection_state",
    "candidate_statistical_result",
    "validate_adaptive_selection_state",
]
