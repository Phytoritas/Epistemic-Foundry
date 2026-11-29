"""Bounded public search experience for the next native mutation.

This is a prompt projection of existing dossiers, public evaluations and
candidate-bound conceptual challenges. It owns no persistent state, evidence,
fitness or verdict. Hidden/replication results and arbitrary evaluator payloads
are not inputs. Ancestor objections remain attributed to that ancestor; they
are never relabelled as a refutation of its child.
"""

from __future__ import annotations

from collections import defaultdict, deque
from copy import deepcopy
from typing import Any, Mapping, Sequence

from ...domain.evolution_hashing import canonical_json
from ...domain.vocabularies import WireToken
from ...evaluation.fitness import FITNESS_DIMENSIONS
from .literature_experiments import bounded_literature_feedback

MAX_RELATED_ATTEMPTS = 4
MAX_CHALLENGES_PER_CANDIDATE = 3
MAX_TEXT_CHARS = 1200
MAX_TEXT_ITEMS = 4
MAX_FEEDBACK_BYTES = 16_384


def _excerpt(value: object) -> dict[str, Any]:
    text = value if isinstance(value, str) else ""
    return {"text": text[:MAX_TEXT_CHARS], "truncated": len(text) > MAX_TEXT_CHARS}


def _brief_excerpt(brief: Mapping[str, Any]) -> dict[str, Any]:
    result: dict[str, Any] = {
        field: _excerpt(brief.get(field)) for field in (WireToken.LOWER_MECHANISM.value, "scope")
    }
    for field in ("predictions", "falsifiers", "alternatives"):
        values = brief.get(field, [])
        result[field] = [_excerpt(value) for value in values[:MAX_TEXT_ITEMS]]
        result[f"omitted_{field}"] = max(0, len(values) - MAX_TEXT_ITEMS)
    return result


def _public_result(
    candidate_id: str,
    evaluations: Mapping[str, Mapping[str, Any]],
    fitness_vectors: Mapping[str, Mapping[str, Any]],
) -> dict[str, Any]:
    evaluation = evaluations.get(candidate_id)
    vector = fitness_vectors.get(candidate_id)
    result: dict[str, Any] = {
        "present": evaluation is not None,
        "status": evaluation.get("status") if evaluation is not None else None,
        "reason": _excerpt(evaluation.get("reason") if evaluation else "No public evaluation is recorded."),
        "execution_kind": evaluation.get("execution_kind") if evaluation else None,
        "status_before_conceptual_challenges": (
            evaluation.get("public_evaluation_status_before_red_queen") if evaluation else None
        ),
        "fitness": None,
        "search_scalar": None,
    }
    # These are canonical public vectors computed by the preceding checkpoint.
    # Do not forward raw_metrics, execution telemetry, or arbitrary extra keys.
    if vector is not None and vector.get("candidate_id") == candidate_id:
        result["fitness"] = {
            "hard_gate_status": vector["hard_gate_status"],
            "hard_gate_failures": [_excerpt(value) for value in vector["hard_gate_failures"][:MAX_TEXT_ITEMS]],
            "omitted_hard_gate_failure_count": max(0, len(vector["hard_gate_failures"]) - MAX_TEXT_ITEMS),
            "dimensions": {name: vector["dimensions"][name] for name in FITNESS_DIMENSIONS},
            "uncertainty": {name: vector["uncertainty"][name] for name in FITNESS_DIMENSIONS},
        }
    scalar = evaluation.get("search_scalar") if evaluation else None
    literature = evaluation.get("literature_comparison") if evaluation else None
    if isinstance(literature, dict) and literature.get("candidate_id") == candidate_id:
        result["literature_comparison"] = bounded_literature_feedback(literature)
    if isinstance(scalar, dict):
        result["search_scalar"] = {
            name: deepcopy(scalar[name]) for name in ("metric", "direction", "value")
        }
    return result


def _challenge_index(
    history: Sequence[Mapping[str, Any]], generation: int,
    candidates: Mapping[str, Mapping[str, Any]],
) -> dict[str, list[dict[str, Any]]]:
    indexed: dict[str, list[dict[str, Any]]] = defaultdict(list)
    seen: set[str] = set()
    for record in sorted(history, key=lambda item: (item["generation"], item["challenge_artifact_id"])):
        if record["generation"] >= generation:
            continue
        if record.get("challenge_scope") != "CONCEPTUAL_CROSS_EXAMINATION":
            continue
        genomes = {item["challenge_genome_id"]: item for item in record.get("challenge_genomes", [])}
        stages = {item["stage_result_id"]: item for item in record.get("stage_evaluation_results", [])}
        for result in record.get("challenge_results", []):
            challenge = genomes.get(result["challenge_genome_id"])
            stage = stages.get(result["stage_result_id"])
            if challenge is None or stage is None or result["challenge_result_id"] in seen:
                continue
            target_id = result["target_candidate_id"]
            target = candidates.get(target_id)
            if (
                stage["candidate_id"] != target_id or target is None
                or challenge["target_genome_id"] != target.get("genome", {}).get("genome_id")
            ):
                continue
            seen.add(result["challenge_result_id"])
            indexed[target_id].append({
                "challenge_result_id": result["challenge_result_id"],
                "challenge_genome_id": result["challenge_genome_id"],
                "target_candidate_id": target_id,
                "generation": record["generation"],
                "construction": _excerpt(challenge["construction"]),
                "success_criterion": _excerpt(challenge["success_criterion"]),
                "outcome": result["outcome"],
                "execution_status": stage["status"],
            })
    for rows in indexed.values():
        rows.sort(key=lambda row: (-row["generation"], row["challenge_result_id"]))
    return indexed


def build_search_feedback(
    *,
    parents: Sequence[Mapping[str, Any]],
    candidates: Sequence[Mapping[str, Any]],
    evaluations: Mapping[str, Mapping[str, Any]],
    fitness_vectors: Mapping[str, Mapping[str, Any]],
    challenge_history: Sequence[Mapping[str, Any]],
    generation: int,
) -> dict[str, Any]:
    """Project parents and a bounded selection of related past attempts.

    Traverse ancestry and descendants once. Include a recent negative attempt
    first when one exists, then the nearest ancestor, then recent remaining
    relatives. Bounds affect model context only; the checkpoint retains every
    attempt and challenge. No score is computed from model confidence or prose.
    """
    by_id = {candidate["candidate_id"]: candidate for candidate in candidates if candidate["generation"] < generation}
    parent_ids = {parent["candidate_id"] for parent in parents}
    children: dict[str, list[str]] = defaultdict(list)
    parent_links: dict[str, list[str]] = defaultdict(list)
    unavailable_lineage_links = 0
    for candidate_id, candidate in by_id.items():
        for parent_id in candidate.get("parent_ids", []):
            parent = by_id.get(parent_id)
            if parent is None or parent_id == candidate_id or parent["generation"] > candidate["generation"]:
                unavailable_lineage_links += 1
                continue
            children[parent_id].append(candidate_id)
            parent_links[candidate_id].append(parent_id)
    relatives: dict[str, tuple[str, int]] = {}
    for relation in ("ancestor", "descendant"):
        queue = deque((candidate_id, 0) for candidate_id in sorted(parent_ids))
        seen = set(parent_ids)
        while queue:
            candidate_id, depth = queue.popleft()
            adjacent = (
                parent_links.get(candidate_id, [])
                if relation == "ancestor" else children.get(candidate_id, [])
            )
            for next_id in sorted(adjacent):
                if next_id in seen or next_id not in by_id:
                    continue
                seen.add(next_id)
                relatives[next_id] = (relation, depth + 1)
                queue.append((next_id, depth + 1))

    def recent_key(candidate_id: str) -> tuple[int, str]:
        return -by_id[candidate_id]["generation"], candidate_id

    def is_failed(candidate_id: str) -> bool:
        status = evaluations.get(candidate_id, {}).get("status")
        admission = str(by_id[candidate_id].get("admission", ""))
        blocked_statuses = (WireToken.FAIL.value, WireToken.BLOCKED.value)
        return status in blocked_statuses or admission.startswith(blocked_statuses)

    ordered = sorted(relatives, key=recent_key)
    failed = [candidate_id for candidate_id in ordered if is_failed(candidate_id)]
    ancestors = sorted(
        (candidate_id for candidate_id in ordered if relatives[candidate_id][0] == "ancestor"),
        key=lambda candidate_id: (relatives[candidate_id][1], recent_key(candidate_id)),
    )
    selected = list(dict.fromkeys(failed[:1] + ancestors[:1] + ordered))[:MAX_RELATED_ATTEMPTS]
    challenges = _challenge_index(challenge_history, generation, by_id)

    def project(candidate: Mapping[str, Any], relation: str, depth: int) -> dict[str, Any]:
        candidate_id = candidate["candidate_id"]
        objections = challenges.get(candidate_id, [])
        closure = candidate.get("component_closure", {})
        unresolved = closure.get("unresolved_logical_ids", [])
        row = {
            "candidate_id": candidate_id,
            "generation": candidate["generation"],
            "relation": relation,
            "lineage_distance": depth,
            "admission": candidate.get("admission"),
            "genome_status": candidate.get("genome", {}).get("status"),
            "component_status": closure.get("status"),
            "unresolved_component_ids": list(unresolved[:MAX_TEXT_ITEMS]),
            "omitted_unresolved_component_count": max(0, len(unresolved) - MAX_TEXT_ITEMS),
            "operator": candidate.get("operator"),
            "public_evaluation": _public_result(candidate_id, evaluations, fitness_vectors),
            "conceptual_challenges": deepcopy(objections[:MAX_CHALLENGES_PER_CANDIDATE]),
            "omitted_challenge_count": max(0, len(objections) - MAX_CHALLENGES_PER_CANDIDATE),
        }
        if relation != "parent":
            row["proposal_excerpt"] = _brief_excerpt(candidate.get("brief") or {})
        return row

    feedback = {
        "feedback_kind": "PUBLIC_SEARCH_DIAGNOSTICS",
        "parents": [project(parent, "parent", 0) for parent in sorted(parents, key=lambda item: item["candidate_id"])],
        "related_attempts": [project(by_id[candidate_id], *relatives[candidate_id]) for candidate_id in selected],
        "omitted_related_attempt_count": len(relatives) - len(selected),
        "omitted_failed_attempt_count": len(set(failed) - set(selected)),
        "unavailable_lineage_link_count": unavailable_lineage_links,
        "context_budget_bytes": MAX_FEEDBACK_BYTES,
        "required_core_exceeds_budget": False,
    }

    def exceeds_budget() -> bool:
        return len(canonical_json(feedback)) > MAX_FEEDBACK_BYTES

    # Remove whole, lower-priority items rather than cutting serialized JSON.
    # Exact parent IDs remain intact even for an unusually oversized ID; report
    # that irreducible case instead of blocking an otherwise valid research run.
    while feedback["related_attempts"] and exceeds_budget():
        removed = feedback["related_attempts"].pop()
        feedback["omitted_related_attempt_count"] += 1
        if removed["candidate_id"] in failed:
            feedback["omitted_failed_attempt_count"] += 1
    # Reserve one item of each diagnostic kind while trimming extras across
    # all parents, so long literature arrays cannot evict every objection.
    for parent in reversed(feedback["parents"]):
        while len(parent["conceptual_challenges"]) > 1 and exceeds_budget():
            parent["conceptual_challenges"].pop()
            parent["omitted_challenge_count"] += 1
        while parent["unresolved_component_ids"] and exceeds_budget():
            parent["unresolved_component_ids"].pop()
            parent["omitted_unresolved_component_count"] += 1
        evaluation = parent["public_evaluation"]
        literature = evaluation.get("literature_comparison")
        if literature is not None:
            while len(literature["insights"]) > 1 and exceeds_budget():
                literature["insights"].pop()
                literature["insights_omitted_for_context_budget"] = True
            while len(literature["literature_tests"]) > 1 and exceeds_budget():
                literature["literature_tests"].pop()
                literature["omitted_test_count"] += 1
        if exceeds_budget() and evaluation["fitness"] is not None:
            evaluation["fitness"] = None
            evaluation["fitness_omitted_for_context_budget"] = True
        if exceeds_budget() and evaluation["search_scalar"] is not None:
            evaluation["search_scalar"] = None
            evaluation["search_scalar_omitted_for_context_budget"] = True
    # The reserved items are still optional when they cannot fit together.
    # Keep explicit parent criticism until the final whole-item removals.
    for parent in reversed(feedback["parents"]):
        literature = parent["public_evaluation"].get("literature_comparison")
        if literature is not None:
            while literature["insights"] and exceeds_budget():
                literature["insights"].pop()
                literature["insights_omitted_for_context_budget"] = True
            while literature["literature_tests"] and exceeds_budget():
                literature["literature_tests"].pop()
                literature["omitted_test_count"] += 1
        while parent["conceptual_challenges"] and exceeds_budget():
            parent["conceptual_challenges"].pop()
            parent["omitted_challenge_count"] += 1
    feedback["required_core_exceeds_budget"] = exceeds_budget()
    return feedback
