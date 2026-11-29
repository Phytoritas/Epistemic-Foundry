"""Deterministic uncertainty-aware Pareto projection for Q05.

Only an evaluator-provided, complete ``foundry_fitness`` payload can enter the
scientific frontier.  Public search scalars and external-backend aggregate
scores are deliberately ignored here.  Incomplete inputs still produce a
schema-valid non-assessed/failed FitnessVector plus a content-bound rejection
receipt, but their sentinel values never participate in dominance.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

import math
from copy import deepcopy
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

from ...contracts import validate_artifact
from ...domain.evolution_hashing import canonical_json, hash_excluding
from ...domain.hashing import sha256_hex
from ..fitness import FITNESS_DIMENSIONS, build_fitness_vector

_FITNESS_FIELDS = frozenset(
    {
        "dimensions",
        "uncertainty",
        "evidence_receipt_ids",
        "hard_gate_status",
        "hard_gate_failures",
    }
)
_GATE_STATUSES = frozenset({WireToken.PASS.value, WireToken.FAIL.value, WireToken.PARTIAL.value, WireToken.NOT_ASSESSED.value})


class ParetoProjectionError(ValueError):
    """Evaluator fitness or frontier state violates the sealed contract."""


@dataclass(frozen=True)
class PreparedFitnessProjection:
    """Fitness inputs and vectors prepared before frontier authority is sealed.

    Adaptive-search statistics consume the canonical vectors, but no
    ParetoFrontSnapshot or archive decision exists until
    :func:`finalize_pareto_projection` is called after that accounting step.
    """

    evaluation_ids: tuple[str, ...]
    eligible_candidate_ids: tuple[str, ...]
    inputs: Mapping[str, Mapping[str, Any]]
    fitness_vectors: Mapping[str, Mapping[str, Any]]
    rejection_receipts: tuple[Mapping[str, Any], ...]


class _HypervolumeBudgetExceeded(RuntimeError):
    """Exact recursive slicing exceeded its deterministic work budget."""


def _content_id(prefix: str, value: object) -> str:
    return f"{prefix}-{sha256_hex(canonical_json(value))[len('sha256:'):]}"


def _wire_numbers(value: object) -> Any:
    if type(value) is float:
        if not math.isfinite(value):
            raise ParetoProjectionError("non-finite fitness value is forbidden")
        return int(value) if value.is_integer() else value
    if type(value) is list:
        return [_wire_numbers(item) for item in value]
    if type(value) is dict:
        return {key: _wire_numbers(item) for key, item in value.items()}
    return value


def _bounded_vector(value: object) -> dict[str, float] | None:
    if type(value) is not dict or set(value) != set(FITNESS_DIMENSIONS):
        return None
    result: dict[str, float] = {}
    for name in FITNESS_DIMENSIONS:
        observed = value[name]
        if (
            isinstance(observed, bool)
            or not isinstance(observed, (int, float))
            or not math.isfinite(float(observed))
            or not 0.0 <= float(observed) <= 1.0
        ):
            return None
        result[name] = _wire_numbers(float(observed))
    return result


def _text_list(value: object, *, allow_empty: bool) -> list[str] | None:
    if type(value) is not list or (not allow_empty and not value):
        return None
    if any(type(item) is not str or not item for item in value):
        return None
    if len(value) != len(set(value)):
        return None
    return list(value)


def _rejection_receipt(
    *, candidate_id: str, evaluation: Mapping[str, Any], reason: str
) -> dict[str, Any]:
    body = {
        "artifact_type": "fitness_input_rejection",
        "candidate_id": candidate_id,
        "reason": reason,
        "evaluation_status": str(evaluation.get("status", WireToken.UNASSESSED.value)),
        "raw_metrics_hash": sha256_hex(
            canonical_json(_wire_numbers(deepcopy(evaluation.get("raw_metrics", {}))))
        ),
        "scientific_score_imputed": False,
    }
    receipt = {
        "receipt_id": _content_id("FIR", body),
        **body,
        "receipt_hash": "",
    }
    receipt["receipt_hash"] = hash_excluding(receipt, "receipt_hash")
    return receipt


def _fitness_input(
    *, candidate_id: str, evaluation: Mapping[str, Any]
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, bool]:
    raw_metrics = evaluation.get("raw_metrics")
    payload = raw_metrics.get("foundry_fitness") if type(raw_metrics) is dict else None
    reason = "foundry_fitness payload is absent"
    normalized: dict[str, Any] | None = None
    if type(payload) is dict and set(payload) == _FITNESS_FIELDS:
        dimensions = _bounded_vector(payload.get("dimensions"))
        uncertainty = _bounded_vector(payload.get("uncertainty"))
        receipts = _text_list(payload.get("evidence_receipt_ids"), allow_empty=False)
        failures = _text_list(payload.get("hard_gate_failures"), allow_empty=True)
        status = payload.get("hard_gate_status")
        if dimensions is None:
            reason = "foundry_fitness dimensions are incomplete or out of range"
        elif uncertainty is None:
            reason = "foundry_fitness uncertainty is incomplete or out of range"
        elif receipts is None:
            reason = "foundry_fitness evidence receipt IDs are absent or invalid"
        elif failures is None or status not in _GATE_STATUSES:
            reason = "foundry_fitness hard-gate information is invalid"
        elif status == WireToken.PASS.value and failures:
            reason = "foundry_fitness reports PASS with hard-gate failures"
        elif status in {WireToken.FAIL.value, WireToken.PARTIAL.value} and not failures:
            reason = "foundry_fitness reports a non-pass gate without a reason"
        else:
            normalized = {
                "dimensions": dimensions,
                "uncertainty": uncertainty,
                "evidence_receipt_ids": receipts,
                "hard_gate_status": status,
                "hard_gate_failures": failures,
            }
    elif type(payload) is dict:
        reason = "foundry_fitness payload does not have the required closed shape"

    if normalized is not None and evaluation.get("status") == WireToken.PASS.value:
        return normalized, None, normalized["hard_gate_status"] == WireToken.PASS.value

    if normalized is not None:
        reason = "public evaluator execution did not complete successfully"
    receipt = _rejection_receipt(
        candidate_id=candidate_id, evaluation=evaluation, reason=reason
    )
    # Rejection provenance is deliberately kept outside FitnessVector.  The
    # canonical vector contract requires evaluator evidence, so manufacturing a
    # sentinel vector would either mislabel this local receipt as evidence or
    # violate the schema's non-empty evidence binding.
    return None, receipt, False


def _interval_dominates(left: Mapping[str, Any], right: Mapping[str, Any]) -> bool:
    """Return True only for strict, non-overlapping interval dominance."""
    strict = False
    for name in FITNESS_DIMENSIONS:
        left_lower = max(0.0, float(left["dimensions"][name]) - float(left["uncertainty"][name]))
        right_upper = min(1.0, float(right["dimensions"][name]) + float(right["uncertainty"][name]))
        if left_lower < right_upper:
            return False
        strict = strict or left_lower > right_upper
    return strict


def _ranks(
    eligible: Mapping[str, Mapping[str, Any]],
) -> tuple[dict[str, int], dict[str, int]]:
    candidate_ids = sorted(eligible)
    dominators: dict[str, set[str]] = {candidate_id: set() for candidate_id in candidate_ids}
    dominates: dict[str, set[str]] = {candidate_id: set() for candidate_id in candidate_ids}
    for left_id in candidate_ids:
        for right_id in candidate_ids:
            if left_id == right_id:
                continue
            if _interval_dominates(eligible[left_id], eligible[right_id]):
                dominates[left_id].add(right_id)
                dominators[right_id].add(left_id)

    remaining = set(candidate_ids)
    assigned: dict[str, int] = {}
    rank = 0
    while remaining:
        front = sorted(
            candidate_id
            for candidate_id in remaining
            if not (dominators[candidate_id] & remaining)
        )
        if not front:  # Defensive only; strict dominance cannot form a cycle.
            raise ParetoProjectionError("uncertainty dominance formed a cycle")
        for candidate_id in front:
            assigned[candidate_id] = rank
            remaining.remove(candidate_id)
        rank += 1
    return assigned, {candidate_id: len(dominators[candidate_id]) for candidate_id in candidate_ids}


def _nonredundant_boxes(
    points: Sequence[Sequence[float]],
) -> list[tuple[float, ...]]:
    unique = sorted(
        {
            tuple(float(coordinate) for coordinate in point)
            for point in points
            if all(float(coordinate) > 0.0 for coordinate in point)
        }
    )
    return [
        point
        for point in unique
        if not any(
            point != other
            and all(left <= right for left, right in zip(point, other, strict=True))
            for other in unique
        )
    ]


def _hypervolume(
    points: Sequence[Sequence[float]],
    dimensions: int,
    work_budget: list[int],
) -> float:
    """Exact union volume of origin-anchored boxes for a small frontier."""
    work_budget[0] -= 1
    if work_budget[0] < 0:
        raise _HypervolumeBudgetExceeded
    if not points:
        return 0.0
    if dimensions == 1:
        return max(point[0] for point in points)
    levels = sorted({point[0] for point in points if point[0] > 0.0})
    total = 0.0
    previous = 0.0
    for level in levels:
        active = [point[1:] for point in points if point[0] >= level]
        total += (level - previous) * _hypervolume(
            active, dimensions - 1, work_budget
        )
        previous = level
    return total


def _bounded_hypervolume(
    points: Sequence[Sequence[float]], dimensions: int
) -> tuple[float, str]:
    boxes = _nonredundant_boxes(points)
    if not boxes:
        return 0.0, "exact-v1"
    # The canonical FitnessVector currently has fifteen axes.  Exact recursive
    # slicing is useful for tiny fronts but grows combinatorially.  A largest
    # contained box is a deterministic lower bound on the union and never
    # overstates explored volume.
    if dimensions > 6 and len(boxes) > 2:
        return max(math.prod(point) for point in boxes), "max-box-lower-bound-v1"
    try:
        return _hypervolume(boxes, dimensions, [50_000]), "exact-v1"
    except _HypervolumeBudgetExceeded:
        return max(math.prod(point) for point in boxes), "max-box-lower-bound-v1"


def prepare_fitness_projection(
    *,
    evaluations: Mapping[str, Mapping[str, Any]],
    computed_at: str,
) -> PreparedFitnessProjection:
    """Build canonical vectors without yet sealing frontier/archive authority."""
    inputs: dict[str, dict[str, Any]] = {}
    rejection_receipts: list[dict[str, Any]] = []
    eligible: dict[str, dict[str, Any]] = {}
    for candidate_id in sorted(evaluations):
        value, rejection, may_rank = _fitness_input(
            candidate_id=candidate_id, evaluation=evaluations[candidate_id]
        )
        if value is not None:
            inputs[candidate_id] = value
        if rejection is not None:
            rejection_receipts.append(rejection)
        if may_rank and value is not None:
            eligible[candidate_id] = value

    ranks, domination_counts = _ranks(eligible)
    excluded_rank = len(eligible) + 1
    vectors: dict[str, dict[str, Any]] = {}
    for candidate_id in sorted(inputs):
        value = inputs[candidate_id]
        rank = ranks.get(candidate_id, excluded_rank)
        identity = _wire_numbers({
            "candidate_id": candidate_id,
            **value,
            "pareto_rank": rank,
            "domination_count": domination_counts.get(candidate_id, 0),
            "computed_at": computed_at,
        })
        vectors[candidate_id] = build_fitness_vector(
            candidate_id=candidate_id,
            hard_gate_status=value["hard_gate_status"],
            hard_gate_failures=value["hard_gate_failures"],
            dimensions=value["dimensions"],
            uncertainty=value["uncertainty"],
            evidence_receipt_ids=value["evidence_receipt_ids"],
            pareto_rank=rank,
            domination_count=domination_counts.get(candidate_id, 0),
            fitness_vector_id=_content_id("FV", identity),
            computed_at=computed_at,
        )

    return PreparedFitnessProjection(
        evaluation_ids=tuple(sorted(evaluations)),
        eligible_candidate_ids=tuple(sorted(eligible)),
        inputs=deepcopy(inputs),
        fitness_vectors=deepcopy(vectors),
        rejection_receipts=tuple(deepcopy(rejection_receipts)),
    )


def prepared_front_candidate_ids(
    prepared: PreparedFitnessProjection,
) -> tuple[str, ...]:
    if type(prepared) is not PreparedFitnessProjection:
        raise ParetoProjectionError("prepared fitness projection is invalid")
    return tuple(
        sorted(
            candidate_id
            for candidate_id in prepared.eligible_candidate_ids
            if prepared.fitness_vectors[candidate_id]["pareto_rank"] == 0
        )
    )


def finalize_pareto_projection(
    *,
    evolution_run_id: str,
    generation: int,
    prepared: PreparedFitnessProjection,
    constraint_policy_version: str = "foundry-interval-dominance-v1",
) -> dict[str, Any]:
    """Seal the frontier only after caller-owned statistical accounting."""
    if type(prepared) is not PreparedFitnessProjection:
        raise ParetoProjectionError("prepared fitness projection is invalid")
    inputs = prepared.inputs
    vectors = prepared.fitness_vectors
    front_ids = list(prepared_front_candidate_ids(prepared))

    snapshot: dict[str, Any] | None = None
    if front_ids:
        conservative_points = [
            [
                max(
                    0.0,
                    float(inputs[candidate_id]["dimensions"][name])
                    - float(inputs[candidate_id]["uncertainty"][name]),
                )
                for name in FITNESS_DIMENSIONS
            ]
            for candidate_id in front_ids
        ]
        hypervolume, hypervolume_method = _bounded_hypervolume(
            conservative_points, len(FITNESS_DIMENSIONS)
        )
        snapshot_body = _wire_numbers({
            "evolution_run_id": evolution_run_id,
            "generation": int(generation),
            "candidate_ids": front_ids,
            "fitness_vector_ids": [vectors[candidate_id]["fitness_vector_id"] for candidate_id in front_ids],
            "objective_dimensions": list(FITNESS_DIMENSIONS),
            "constraint_policy_version": (
                f"{constraint_policy_version};hypervolume={hypervolume_method}"
            ),
            "hypervolume": hypervolume,
            "reference_point": [0 for _ in FITNESS_DIMENSIONS],
        })
        snapshot = {
            "snapshot_id": _content_id("PFS", snapshot_body),
            **snapshot_body,
            "snapshot_hash": "",
        }
        snapshot["snapshot_hash"] = hash_excluding(snapshot, "snapshot_hash")
        validate_artifact("pareto-front-snapshot", snapshot)

    return {
        "fitness_vectors": deepcopy(dict(vectors)),
        "fitness_input_rejection_receipts": [
            deepcopy(dict(receipt)) for receipt in prepared.rejection_receipts
        ],
        "pareto_front_snapshot": snapshot,
        "pareto_candidate_ids": front_ids,
        "pareto_excluded_candidate_ids": sorted(
            set(prepared.evaluation_ids) - set(prepared.eligible_candidate_ids)
        ),
    }


def build_pareto_projection(
    *,
    evolution_run_id: str,
    generation: int,
    evaluations: Mapping[str, Mapping[str, Any]],
    computed_at: str,
    constraint_policy_version: str = "foundry-interval-dominance-v1",
) -> dict[str, Any]:
    """Compatibility wrapper for callers without an adaptive-statistics stage."""
    prepared = prepare_fitness_projection(
        evaluations=evaluations,
        computed_at=computed_at,
    )
    return finalize_pareto_projection(
        evolution_run_id=evolution_run_id,
        generation=generation,
        prepared=prepared,
        constraint_policy_version=constraint_policy_version,
    )


__all__ = [
    "ParetoProjectionError",
    "PreparedFitnessProjection",
    "build_pareto_projection",
    "finalize_pareto_projection",
    "prepare_fitness_projection",
    "prepared_front_candidate_ids",
]
