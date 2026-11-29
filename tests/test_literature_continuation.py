"""New-evidence branches retain lineage without reusing scientific assessments."""

from copy import deepcopy
import hashlib
import json

import pytest

from epistemic_foundry.adapters.v4_t05.literature_research import (
    prepare_literature_continuation,
    render_literature_report,
    run_literature_research,
)
from epistemic_foundry.adapters.v4_t05 import research_monitor
from tests.test_literature_virtual_research import CANONICAL_C1, _comparison, _provider


def _literature_provider(**request):
    result = _provider(**request)
    if "mechanism" not in request["output_schema"]["properties"]:
        result.update(_comparison())
    return result


@pytest.fixture
def continuation_case():
    lanes = {
        "codex": {"provider": "openai_codex_cli", "model_id": "test-model-a", "effort": "high"},
        "claude": {"provider": "anthropic_claude_cli", "model_id": "test-model-b", "effort": "high"},
    }
    removed_id = "CLM-" + hashlib.sha256(b"continuation-removed").hexdigest()
    added_id = "CLM-" + hashlib.sha256(b"continuation-added").hexdigest()
    evidence = {
        "research_question": "Which link is measured?",
        "claims": [
            {"claim_id": CANONICAL_C1, "statement": "Reported alpha finding before correction."},
            {"claim_id": removed_id, "statement": "Withdrawn source excerpt."},
        ],
    }
    source = run_literature_research(
        public_evidence=evidence, lanes=lanes, generations=2,
        run_id="LIT-SOURCE", provider_call=_literature_provider,
    )
    assert source["status"] == "COMPLETED"
    parent = next(c for c in source["population"] if c["generation"] == 1 and c["lane"] == "claude")
    updated = deepcopy(evidence)
    updated["claims"] = [
        {"claim_id": CANONICAL_C1, "statement": "Corrected alpha finding in the supplied source."},
        {"claim_id": added_id, "statement": "Additional reported boundary condition."},
    ]
    changes = {"added": [added_id], "changed": [CANONICAL_C1], "removed": [removed_id]}
    return source, parent, updated, lanes, changes


def test_prepare_continuation_preserves_source_and_requires_completed_parent(continuation_case):
    source, parent, updated, lanes, changes = continuation_case
    original_bytes = json.dumps(source, ensure_ascii=False, sort_keys=True).encode("utf-8")
    original_evidence = deepcopy(updated)
    continuation = prepare_literature_continuation(
        source, parent_candidate_id=parent["candidate_id"], public_evidence=updated,
        source_name="source-research.json", reason="Reassess the corrected source and added boundary condition.",
    )
    assert continuation["source_run_id"] == "LIT-SOURCE"
    assert continuation["source_name"] == "source-research.json"
    assert continuation["parent"] == parent
    assert continuation["evidence_changes"] == changes
    assert "rounds" not in continuation
    assert "population" not in continuation
    feedback_parent = continuation["search_feedback"]["parents"][0]
    assert feedback_parent["candidate_id"] == parent["candidate_id"]
    assert feedback_parent["public_evaluation"]["status"] == "UNASSESSED"
    assert feedback_parent["public_evaluation"]["literature_comparison"]["candidate_id"] == parent["candidate_id"]
    assert feedback_parent["conceptual_challenges"]
    assert all(row["target_candidate_id"] == parent["candidate_id"]
               for row in feedback_parent["conceptual_challenges"])

    # The continuation is a detached snapshot, including nested proposal and
    # feedback data; changing it must not rewrite the old run or input evidence.
    continuation["parent"]["brief"]["predictions"].append("Changed only in caller memory")
    feedback_parent["public_evaluation"]["literature_comparison"]["literature_tests"].clear()
    assert json.dumps(source, ensure_ascii=False, sort_keys=True).encode("utf-8") == original_bytes
    assert updated == original_evidence

    # Presence in population alone is insufficient: the parent must belong to
    # a completed round, not an uncommitted in-flight proposal.
    uncompleted = deepcopy(source)
    for row in uncompleted["rounds"]:
        row["candidate_ids"] = [cid for cid in row["candidate_ids"] if cid != parent["candidate_id"]]
    with pytest.raises(ValueError):
        prepare_literature_continuation(
            uncompleted, parent_candidate_id=parent["candidate_id"], public_evidence=updated,
        )
    with pytest.raises(ValueError):
        prepare_literature_continuation(
            source, parent_candidate_id="missing-parent", public_evidence=updated,
        )
    with pytest.raises(ValueError, match="resume requires"):
        run_literature_research(
            public_evidence=updated, lanes=lanes, generations=2, run_id="LIT-SOURCE",
            resume=source, provider_call=lambda **_: pytest.fail("changed evidence must fail before model calls"),
        )
    assert json.dumps(source, ensure_ascii=False, sort_keys=True).encode("utf-8") == original_bytes


def test_new_evidence_branch_resumes_frozen_prompts_and_advances_only_new_rounds(continuation_case, monkeypatch):
    source, parent, updated, lanes, changes = continuation_case
    source_before = deepcopy(source)
    continuation = prepare_literature_continuation(
        source, parent_candidate_id=parent["candidate_id"], public_evidence=updated,
        source_name="source-research.json", reason="Reassess the corrected source and added boundary condition.",
    )
    frozen_continuation = deepcopy(continuation)
    requests = []

    def interrupted_provider(**request):
        requests.append(deepcopy(request))
        if ("mechanism" in request["output_schema"]["properties"]
                and request["provider"] == "anthropic_claude_cli"):
            raise RuntimeError("deterministic interruption of first branch proposal")
        return _literature_provider(**request)

    partial = run_literature_research(
        public_evidence=updated, lanes=lanes, generations=2, run_id="LIT-BRANCH",
        continuation=continuation, provider_call=interrupted_provider,
    )
    assert partial["status"] == "PARTIAL"
    assert partial["rounds"] == []
    assert partial["population"] == []
    assert partial["evaluations"] == {}
    assert partial["configuration"]["continuation"] == frozen_continuation
    assert partial["provider_calls"] == 2
    first_round = partial["partial_council_round"]
    assert first_round["generation"] == parent["generation"] + 1
    successful_attempt = deepcopy(first_round["proposal_attempts"]["codex"][0])
    assert successful_attempt["status"] == "SUCCEEDED"
    assert first_round["proposal_attempts"]["claude"][0]["status"] == "FAILED"
    assert len(requests) == 2
    expected_update = {
        "source_run_id": "LIT-SOURCE",
        "source_question": source["configuration"]["public_evidence"]["research_question"],
        "reason": frozen_continuation["reason"],
        "feedback_context": "PRIOR_EVIDENCE",
        **changes,
    }
    for request in requests:
        prompt = json.loads(request["prompt"])
        assert prompt["generation"] == 2
        assert prompt["parents"] == [parent["brief"]]
        assert prompt["public_evidence"] == updated
        assert prompt["evidence_update"] == expected_update
        assert "previous snapshot" in prompt["task"]
        assert "historical interpretations" in prompt["task"]
        assert "only current public_evidence.claims are citable" in prompt["task"]
        assert prompt["search_feedback"] == frozen_continuation["search_feedback"]
        feedback_parent = prompt["search_feedback"]["parents"][0]
        assert feedback_parent == frozen_continuation["search_feedback"]["parents"][0]
        assert feedback_parent["candidate_id"] == parent["candidate_id"]

    continuation["parent"]["brief"]["scope"] = "Caller mutation after checkpoint"
    assert partial["configuration"]["continuation"] == frozen_continuation
    partial_before = deepcopy(partial)
    resumed_requests = []

    def resume_provider(**request):
        resumed_requests.append(deepcopy(request))
        return _literature_provider(**request)

    # No continuation argument: restore the saved branch instead of silently
    # restarting at generation zero or abandoning the original selected parent.
    resumed = run_literature_research(
        public_evidence=updated, lanes=lanes, generations=2, run_id="LIT-BRANCH",
        resume=partial, provider_call=resume_provider,
    )
    assert partial == partial_before
    assert source == source_before
    assert resumed["status"] == "COMPLETED"
    assert resumed["configuration"]["continuation"] == frozen_continuation
    assert [row["generation"] for row in resumed["rounds"]] == [2, 3]
    assert [row["generation"] for row in resumed["challenge_history"]] == [2, 3]
    assert len(resumed["population"]) == 4
    source_ids = {candidate["candidate_id"] for candidate in source["population"]}
    branch_ids = {candidate["candidate_id"] for candidate in resumed["population"]}
    assert source_ids.isdisjoint(branch_ids)
    assert set(resumed["evaluations"]) == branch_ids
    first_candidates = [candidate for candidate in resumed["population"] if candidate["generation"] == 2]
    assert len(first_candidates) == 2
    assert all(candidate["parent_ids"] == [parent["candidate_id"]] for candidate in first_candidates)
    next_parent = next(candidate for candidate in first_candidates if candidate["lane"] == "codex")
    assert all(candidate["parent_ids"] == [next_parent["candidate_id"]]
               for candidate in resumed["population"] if candidate["generation"] == 3)
    retry_proposals = [request for request in resumed_requests
                       if "mechanism" in request["output_schema"]["properties"]
                       and json.loads(request["prompt"])["generation"] == 2]
    assert len(retry_proposals) == 1
    assert retry_proposals[0]["provider"] == "anthropic_claude_cli"
    assert retry_proposals[0]["prompt"] == first_round["proposal_prompts"]["claude"]
    attempts = resumed["challenge_history"][0]["council_attempt_round"]["proposal_attempts"]
    assert attempts["codex"] == [successful_attempt]
    assert len(attempts["claude"]) == 2
    assert resumed["provider_calls"] == partial["provider_calls"] + len(resumed_requests) == 9
    next_prompts = [json.loads(request["prompt"]) for request in resumed_requests
                    if "mechanism" in request["output_schema"]["properties"]
                    and json.loads(request["prompt"])["generation"] == 3]
    assert len(next_prompts) == 2
    current_update = {
        **expected_update,
        "feedback_context": "CURRENT_EVIDENCE",
        "historical_search_feedback": frozen_continuation["search_feedback"],
    }
    for prompt in next_prompts:
        assert prompt["parents"] == [next_parent["brief"]]
        assert prompt["evidence_update"] == current_update
        feedback_parent = prompt["search_feedback"]["parents"][0]
        assert feedback_parent["candidate_id"] == next_parent["candidate_id"]
        assert feedback_parent["public_evaluation"]["present"] is True
        assert feedback_parent["public_evaluation"]["literature_comparison"]["candidate_id"] == next_parent["candidate_id"]
        # The external parent is available lineage, but its old assessment is
        # historical only. Current diagnostics must not relabel it as assessed
        # against the new evidence or drop its proposal from the ancestry.
        ancestor = next(row for row in prompt["search_feedback"]["related_attempts"]
                        if row["candidate_id"] == parent["candidate_id"])
        assert ancestor["relation"] == "ancestor"
        assert ancestor["lineage_distance"] == 1
        assert ancestor["public_evaluation"]["present"] is False
        assert ancestor["public_evaluation"]["status"] is None
        assert "literature_comparison" not in ancestor["public_evaluation"]
        assert ancestor["conceptual_challenges"] == []
        for field in ("mechanism", "scope"):
            assert ancestor["proposal_excerpt"][field] == {"text": parent["brief"][field], "truncated": False}
        for field in ("predictions", "falsifiers", "alternatives"):
            assert ancestor["proposal_excerpt"][field] == [
                {"text": value, "truncated": False} for value in parent["brief"][field]
            ]
            assert ancestor["proposal_excerpt"][f"omitted_{field}"] == 0
        assert all(row["candidate_id"] in branch_ids | {parent["candidate_id"]}
                   for row in prompt["search_feedback"]["related_attempts"])
        # Only the original parent's own older parent is absent from this
        # bounded branch snapshot; neither new child's parent link is missing.
        assert len(parent["parent_ids"]) == 1
        assert prompt["search_feedback"]["unavailable_lineage_link_count"] == len(parent["parent_ids"])
    cross_requests = [request for request in resumed_requests
                      if "mechanism" not in request["output_schema"]["properties"]]
    assert len(cross_requests) == 4
    for record in resumed["challenge_history"]:
        cross_prompts = record["council_attempt_round"]["cross_exam_prompts"]
        assert set(cross_prompts) == {"codex", "claude"}
        for serialized in cross_prompts.values():
            assert sum(request["prompt"] == serialized for request in cross_requests) == 1
            prompt = json.loads(serialized)
            assert prompt["public_evidence"] == updated
            if record["generation"] == 2:
                assert prompt["evidence_update"] == expected_update
                assert "previous snapshot" in prompt["task"]
                assert "against current public_evidence only" in prompt["task"]
                assert prompt["prior_literature_feedback"] == frozen_continuation["search_feedback"]
            else:
                assert prompt["evidence_update"] == current_update
                assert "evidence_update.feedback_context" in prompt["task"]
                assert "previous snapshot" in prompt["task"]
                assert "against current public_evidence only" in prompt["task"]
                assert prompt["prior_literature_feedback"]["parents"][0]["candidate_id"] == next_parent["candidate_id"]
    assert resumed["scientific_promotion"] is False
    assert resumed["new_empirical_data"] is False
    for evaluation in resumed["evaluations"].values():
        assert evaluation["status"] == "UNASSESSED"
        diagnostic = evaluation["literature_comparison"]
        assert diagnostic["scientific_promotion"] is False
        assert diagnostic["new_empirical_data"] is False
        assert diagnostic["literature_tests"][0]["reported_evidence"] == [updated["claims"][0]]

    # Both presentation paths use the saved continuation offset. The external
    # parent is lineage context, not an invented completed step in the branch.
    resumed_before_projection = deepcopy(resumed)
    monkeypatch.setattr(research_monitor, "process_state", lambda pid: "UNKNOWN")
    projected = research_monitor.project_research(resumed, name="branch.json", modified=0)
    assert {step["id"] for step in projected["steps"]} == {
        f"g{generation}:{phase}:{lane}"
        for generation in (2, 3) for phase in ("proposal", "cross") for lane in ("codex", "claude")
    }
    assert {step["generation"] for step in projected["steps"]} == {2, 3}
    assert all(step["status"] == "DONE" for step in projected["steps"])
    assert projected["completed_generations"] == projected["generations"] == 2
    assert projected["continuation"]["source_run_id"] == "LIT-SOURCE"
    assert projected["continuation"]["parent_candidate_id"] == parent["candidate_id"]
    assert projected["continuation"]["evidence_changes"] == changes
    assert set(projected["population"]) == branch_ids | {parent["candidate_id"]}
    assert projected["population"][parent["candidate_id"]]["generation"] == 1
    for candidate in first_candidates:
        assert projected["population"][candidate["candidate_id"]]["parent_ids"] == [parent["candidate_id"]]
    report = render_literature_report(resumed)
    assert f"Continued from: LIT-SOURCE / {parent['candidate_id']}." in report
    assert "Source document: source-research.json." in report
    assert f"Evidence IDs added: {changes['added'][0]}" in report
    assert f"changed (including metadata/locators): {CANONICAL_C1}" in report
    assert f"removed: {changes['removed'][0]}" in report
    assert [line for line in report.splitlines() if line.startswith("## Round ")] == ["## Round 3", "## Round 4"]
    assert resumed == resumed_before_projection

    completed = run_literature_research(
        public_evidence=updated, lanes=lanes, generations=2, run_id="LIT-BRANCH",
        resume=resumed, provider_call=lambda **_: pytest.fail("completed branch must not call models"),
    )
    assert completed == resumed
    with pytest.raises(ValueError):
        run_literature_research(
            public_evidence=updated, lanes=lanes, generations=2, run_id="LIT-BRANCH",
            resume=resumed, continuation=continuation,
            provider_call=lambda **_: pytest.fail("changed continuation must fail before model calls"),
        )

    # Branching again must resolve the donor's saved external parent as an
    # ancestor. Its original evaluation belongs to the earlier source run;
    # merely recovering its lineage does not supply a donor-run evaluation.
    donor_before = deepcopy(resumed)
    evidence_before = deepcopy(updated)
    continued_again = prepare_literature_continuation(
        resumed, parent_candidate_id=next_parent["candidate_id"],
        public_evidence=updated, source_name="branch.json",
    )
    assert continued_again["source_run_id"] == "LIT-BRANCH"
    assert continued_again["parent"] == next_parent
    assert continued_again["evidence_changes"] == {"added": [], "changed": [], "removed": []}
    assert not {"population", "rounds", "evaluations", "challenge_history"} & continued_again.keys()
    continued_feedback = continued_again["search_feedback"]
    assert continued_feedback["parents"][0]["candidate_id"] == next_parent["candidate_id"]
    assert continued_feedback["parents"][0]["public_evaluation"]["present"] is True
    stored_ancestor = next(row for row in continued_feedback["related_attempts"]
                           if row["candidate_id"] == parent["candidate_id"])
    assert stored_ancestor["relation"] == "ancestor"
    assert stored_ancestor["lineage_distance"] == 1
    assert stored_ancestor["generation"] == parent["generation"]
    assert stored_ancestor["proposal_excerpt"]["mechanism"]["text"] == parent["brief"]["mechanism"]
    assert stored_ancestor["public_evaluation"]["present"] is False
    assert stored_ancestor["public_evaluation"]["status"] is None
    assert "literature_comparison" not in stored_ancestor["public_evaluation"]
    assert stored_ancestor["conceptual_challenges"] == []
    assert continued_feedback["unavailable_lineage_link_count"] == len(parent["parent_ids"]) == 1
    assert set(resumed["evaluations"]) == branch_ids
    assert {candidate["candidate_id"] for candidate in resumed["population"]} == branch_ids
    stored_ancestor["proposal_excerpt"]["mechanism"]["text"] = "Changed only in detached continuation"
    continued_again["parent"]["brief"]["predictions"].append("Detached caller change")
    assert resumed == donor_before
    assert updated == evidence_before
    assert source == source_before

    # The no-literature-feedback comparison arm must not leak the removed
    # diagnostics back through the newly retained historical context.
    ablation_requests = []

    def ablation_provider(**request):
        ablation_requests.append(deepcopy(request))
        return _literature_provider(**request)

    ablated = run_literature_research(
        public_evidence=updated, lanes=lanes, generations=2, run_id="LIT-BRANCH-NO-LITERATURE",
        continuation=frozen_continuation, provider_call=ablation_provider,
        _include_literature_feedback=False,
    )
    assert ablated["status"] == "COMPLETED"
    assert len(ablation_requests) == 8
    expected_historical = deepcopy(frozen_continuation["search_feedback"])
    for group in ("parents", "related_attempts"):
        for row in expected_historical[group]:
            row["public_evaluation"].pop("literature_comparison", None)
    historical_request_count = 0
    for request in ablation_requests:
        prompt = json.loads(request["prompt"])
        field = "search_feedback" if "mechanism" in request["output_schema"]["properties"] else "prior_literature_feedback"
        feedback = prompt[field]
        for group in ("parents", "related_attempts"):
            assert all("literature_comparison" not in row["public_evaluation"] for row in feedback[group])
        update = prompt["evidence_update"]
        if update["feedback_context"] == "CURRENT_EVIDENCE":
            historical_request_count += 1
            assert update["historical_search_feedback"] == expected_historical
    assert historical_request_count == 4
    assert frozen_continuation["search_feedback"]["parents"][0]["public_evaluation"]["literature_comparison"]
    assert source == source_before
