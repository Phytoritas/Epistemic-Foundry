from copy import deepcopy
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from threading import Event, get_ident

import pytest

from epistemic_foundry.adapters.v4_t05 import native_driver as driver, provider_cli
from epistemic_foundry.adapters.v4_t05.literature_experiments import normalize_virtual_comparisons
from epistemic_foundry.adapters.v4_t05.literature_research import (
    prepare_literature_input, render_literature_report, run_literature_research,
)
from tests.test_t05_recursive_feedback import _research_case
from tests.test_t05_research_evolution_driver import CANONICAL_C1, _provider


def _comparison():
    return {
        "literature_tests": [{
            "prediction_index": 0, "test_scope": "reported tissue and time only",
            "focal_expectation": "the frozen focal prediction",
            "competing_expectation": "the frozen rival predicts the opposite",
            "alternative_index": 0, "alternative_origin": "FROZEN_BRIEF",
            "evidence_links": [CANONICAL_C1], "comparability": "COMPARABLE",
            "outcome": "CONSISTENT", "competing_outcome": "CONTRADICTED",
            "discriminates": "YES", "reasoning": "source-bound interpretation",
            "limitation": "No independent replication or whole-chain identification.",
        }],
        "insights": [{"connection": "A condition changes the interpretation.",
                      "what_changes": "Restrict the proposed link, retaining the original unresolved question.",
                      "evidence_links": [CANONICAL_C1], "status": "HYPOTHESIS",
                      "limitation": "The bridge is not directly measured."}],
    }


@pytest.mark.parametrize("phase", ["PROPOSALS", "CROSS_EXAMINATION"])
@pytest.mark.parametrize("save_failure", ["dispatch", "result"])
def test_callback_failure_drains_submitted_responses_and_resume_reuses_them(phase, save_failure):
    evidence = {"research_question": "Which link is measured?", "claims": [
        {"claim_id": CANONICAL_C1, "statement": "Reported finding."},
    ]}
    lanes = {
        "codex": {"provider": "openai_codex_cli", "model_id": "test-model-a", "effort": "high"},
        "claude": {"provider": "anthropic_claude_cli", "model_id": "test-model-b", "effort": "high"},
    }
    snapshots, calls = [], []
    injected = False
    failure = PermissionError("checkpoint temporarily unavailable")

    def provider(**request):
        current = "PROPOSALS" if "mechanism" in request["output_schema"]["properties"] else "CROSS_EXAMINATION"
        calls.append((current, request["provider"]))
        result = _provider(**request)
        if current == "CROSS_EXAMINATION":
            result.update(_comparison())
        return result

    def save(state):
        nonlocal injected
        partial = state.get("partial_council_round") or {}
        activity = state.get("activity", {})
        if partial.get("phase") == phase and not injected:
            if save_failure == "dispatch":
                trigger = activity.get(f"0:{phase}:codex", {}).get("status") == "RUNNING"
            else:
                trigger = any(row["phase"] == phase and row["status"] == "SUCCEEDED"
                              for row in activity.values())
            if trigger:
                injected = True
                raise failure
        snapshots.append(deepcopy(state))

    with pytest.raises(PermissionError) as raised:
        run_literature_research(public_evidence=evidence, lanes=lanes, generations=1,
                                provider_call=provider, save=save)
    assert raised.value is failure, "persistence failure must remain visible"
    assert injected
    field = "proposal_attempts" if phase == "PROPOSALS" else "cross_exam_attempts"
    attempts = snapshots[-1]["partial_council_round"][field]
    assert attempts["claude"][-1]["status"] == "SUCCEEDED"
    if save_failure == "dispatch":
        assert attempts["codex"] == []
        assert (phase, "openai_codex_cli") not in calls, "failed checkpoint must precede dispatch"
    else:
        assert attempts["codex"][-1]["status"] == "SUCCEEDED"

    completed_before_resume = list(calls)
    result = run_literature_research(public_evidence=evidence, lanes=lanes, generations=1,
                                     provider_call=provider, resume=snapshots[-1])
    assert result["status"] == "COMPLETED"
    # Every provider that actually ran is reused, including the response whose
    # first save failed; a later sibling checkpoint contains both responses.
    assert len(calls) == 4 and len(set(calls)) == 4
    assert all(calls.count(call) == 1 for call in completed_before_resume)


def test_native_literature_feedback_and_resumable_direct_research(tmp_path):
    case = _research_case()
    snapshot = json.loads(case["resolved_materials"]["corpus_evidence_snapshot"])
    evidence = driver._public_evidence(snapshot)
    proposals, examinations = [], []

    def provider(**request):
        prompt = json.loads(request["prompt"])
        result = _provider(**request)
        if "mechanism" in request["output_schema"]["properties"]:
            proposals.append(prompt)
        else:
            examinations.append(prompt)
            result.update(_comparison())
        return result

    native = driver.drive_native_evolution(**case, provider_call=provider)
    diagnostics = [row["literature_comparison"] for row in native["evaluations"].values()
                   if "literature_comparison" in row]
    assert diagnostics and all(not row["scientific_promotion"] for row in diagnostics)
    assert all(row["status"] == "UNASSESSED" for row in native["evaluations"].values())
    next_proposals = [p for p in proposals if p["generation"] > 0]
    assert next_proposals
    for prompt in next_proposals:
        parent = prompt["search_feedback"]["parents"][0]
        diagnostic = parent["public_evaluation"]["literature_comparison"]
        assert diagnostic["candidate_id"] == parent["candidate_id"]
        assert diagnostic["literature_tests"][0]["target_prediction"]
    assert any("prior_literature_feedback" in prompt for prompt in examinations)
    assert native["passport_created"] is False

    # A real source excerpt is copied, not a model-authored observation.
    source = tmp_path / "paper.txt"
    source.write_text("Observed alpha response.\nNo further endpoint measured.", encoding="utf-8")
    packet = {"research_question": "Which link is measured?", "claims": [{
        "claim_id": CANONICAL_C1, "statement": "Observed alpha response.",
        "source": {"path": "paper.txt", "char_start": 0, "char_end": 24,
                   "quote": "Observed alpha response."},
    }]}
    prepared = prepare_literature_input(packet, tmp_path)
    bad = deepcopy(packet)
    bad["claims"][0]["source"]["quote"] = "Invented observation."
    with pytest.raises(ValueError, match="does not match"):
        prepare_literature_input(bad, tmp_path)
    assert source.read_text(encoding="utf-8") == "Observed alpha response.\nNo further endpoint measured."

    lanes = {"codex": {"provider": "openai_codex_cli", "model_id": "test-model-a", "effort": "high"},
             "claude": {"provider": "anthropic_claude_cli", "model_id": "test-model-b", "effort": "high"}}
    failed = False
    counts = {"proposal": 0, "cross": 0}
    def interrupted(**request):
        nonlocal failed
        phase = "proposal" if "mechanism" in request["output_schema"]["properties"] else "cross"
        counts[phase] += 1
        if phase == "cross" and request["provider"].startswith("anthropic") and not failed:
            failed = True
            raise RuntimeError("one transient provider failure")
        return provider(**request)
    snapshots = []
    partial = run_literature_research(public_evidence=prepared, lanes=lanes, generations=2,
                                      provider_call=interrupted, save=lambda state: snapshots.append(deepcopy(state)))
    assert any(any(row["status"] == "RUNNING" for row in s.get("activity", {}).values()) for s in snapshots)
    assert snapshots[-1]["status"] == "PARTIAL"
    assert [s["provider_calls"] for s in snapshots] == sorted(s["provider_calls"] for s in snapshots)
    assert partial["status"] == "PARTIAL"
    assert partial["provider_calls"] == 4
    resumed = run_literature_research(public_evidence=prepared, lanes=lanes, generations=2,
                                      provider_call=interrupted, resume=partial)
    assert resumed["status"] == "COMPLETED"
    assert counts == {"proposal": 4, "cross": 5}
    assert resumed["provider_calls"] == 9
    assert resumed["new_empirical_data"] is False
    assert resumed["evaluations"][resumed["population"][0]["candidate_id"]]["literature_comparison"]["literature_tests"][0]["reported_evidence"] == prepared["claims"]
    run_literature_research(public_evidence=prepared, lanes=lanes, generations=2,
                            provider_call=lambda **_: pytest.fail("completed run must not call models"), resume=resumed)


def test_competing_predictions_and_missing_evidence_are_not_manufactured():
    claims = [{"claim_id": CANONICAL_C1, "statement": "reported finding"}]
    brief = {"predictions": ["frozen prediction"], "alternatives": ["frozen alternative"]}
    normalized = normalize_virtual_comparisons(_comparison(), claims=claims, target_brief=brief)
    assert normalized["literature_tests"][0]["target_prediction"] == "frozen prediction"
    for field, value in [("prediction_index", 1), ("alternative_index", 3),
                         ("evidence_links", ["MISSING-ID"]), ("comparability", "INCOMPARABLE"),
                         ("competing_outcome", "CONSISTENT")]:
        invalid = _comparison()
        invalid["literature_tests"][0][field] = value
        with pytest.raises(ValueError):
            normalize_virtual_comparisons(invalid, claims=claims, target_brief=brief)
    missing = _comparison()
    missing["literature_tests"][0].update(evidence_links=[], comparability="UNKNOWN",
                                          outcome="NOT_TESTED", competing_outcome="NOT_TESTED", discriminates="UNASSESSED")
    result = normalize_virtual_comparisons(missing, claims=claims, target_brief=brief)
    assert result["literature_tests"][0]["reported_evidence"] == []


@pytest.mark.parametrize("phase", ["PROPOSALS", "CROSS_EXAMINATION"])
@pytest.mark.parametrize("outcome", ["success", "provider_failure", "invalid_output"])
def test_completed_lane_checkpoint_survives_while_peer_is_running(tmp_path, phase, outcome):
    lanes = {
        "codex": {"provider": "openai_codex_cli", "model_id": "test-model-a", "effort": "high"},
        "claude": {"provider": "anthropic_claude_cli", "model_id": "test-model-b", "effort": "high"},
    }
    evidence = {"research_question": "Which link is measured?", "claims": [
        {"claim_id": CANONICAL_C1, "statement": "Reported finding."},
    ]}
    blocked, release, saved = Event(), Event(), Event()
    checkpoint = tmp_path / "checkpoint.json"
    coordinator_threads, save_threads = [], []

    def request_phase(request):
        return "PROPOSALS" if "mechanism" in request["output_schema"]["properties"] else "CROSS_EXAMINATION"

    def valid_response(request):
        result = _provider(**request)
        if request_phase(request) == "CROSS_EXAMINATION":
            result.update(_comparison())
        return result

    def provider(**request):
        current_phase = request_phase(request)
        if current_phase == phase:
            if request["provider"].startswith("anthropic"):
                blocked.set()
                if not release.wait(10):
                    raise RuntimeError("test failed to release peer lane")
            elif outcome == "provider_failure":
                raise provider_cli.ProviderInvocationError("deterministic provider failure")
            elif outcome == "invalid_output":
                result = valid_response(request)
                if phase == "PROPOSALS":
                    result["evidence_links"] = ["MISSING-ID"]
                else:
                    # A response can arrive successfully and still fail scientific
                    # validation: untested predictions cannot discriminate.
                    result["literature_tests"][0]["outcome"] = "NOT_TESTED"
                return result
        return valid_response(request)

    def save(state):
        save_threads.append(get_ident())
        activity = state.get("activity", {}).get(f"0:{phase}:codex", {})
        if activity.get("status") in {"RESPONSE_RECEIVED", "SUCCEEDED", "FAILED"} and not saved.is_set():
            checkpoint.write_text(json.dumps(state), encoding="utf-8")
            saved.set()

    def run():
        coordinator_threads.append(get_ident())
        return run_literature_research(public_evidence=evidence, lanes=lanes,
                                       generations=1, provider_call=provider, save=save)

    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(run)
        try:
            assert blocked.wait(10), "peer lane never started"
            assert saved.wait(10), "ready lane was not checkpointed"
            assert not future.done(), "peer must still be waiting at the checkpoint"
            snapshot = json.loads(checkpoint.read_text(encoding="utf-8"))
            partial = snapshot["partial_council_round"]
            field = "proposal_attempts" if phase == "PROPOSALS" else "cross_exam_attempts"
            attempts = partial[field]
            assert len(attempts["codex"]) == 1
            assert attempts["claude"] == []
            attempt = attempts["codex"][0]
            assert attempt["status"] == ("SUCCEEDED" if outcome == "success" else "FAILED")
            assert snapshot["activity"][f"0:{phase}:codex"]["status"] == attempt["status"]
            assert partial["round_hash"] == driver.hash_excluding(partial, "round_hash")
            assert snapshot["provider_calls"] == (2 if phase == "PROPOSALS" else 4)
            if outcome == "provider_failure":
                assert attempt["failure_class"] == "ProviderInvocationError:PROVIDER_INVOCATION_FAILED"
            elif outcome == "invalid_output":
                failure = "EVIDENCE_LINKS_UNKNOWN" if phase == "PROPOSALS" else "LITERATURE_COMPARISON_INVALID"
                assert attempt["failure_class"] == f"EvolutionDriverError:{failure}"
                if phase == "CROSS_EXAMINATION":
                    assert "untested contrast" in attempt["failure_detail"]
        finally:
            release.set()
        finished = future.result(timeout=10)
    assert set(save_threads) == set(coordinator_threads)
    assert finished["status"] == ("COMPLETED" if outcome == "success" else "PARTIAL")

    # Resume the on-disk checkpoint taken before the slow lane returned, as if
    # the original process had exited at that point. Reuse frozen successful bytes.
    resumed_requests = []
    def resume_provider(**request):
        resumed_requests.append(request)
        return valid_response(request)
    resumed = run_literature_research(public_evidence=evidence, lanes=lanes,
                                      generations=1, provider_call=resume_provider, resume=snapshot)
    assert resumed["status"] == "COMPLETED"
    resumed_phase_requests = [request for request in resumed_requests if request_phase(request) == phase]
    assert len(resumed_phase_requests) == (1 if outcome == "success" else 2)
    for request in resumed_phase_requests:
        lane = "codex" if request["provider"].startswith("openai") else "claude"
        if outcome == "success":
            assert lane == "claude", "completed successful lane must not be called again"
        prompt_field = "proposal_prompts" if phase == "PROPOSALS" else "cross_exam_prompts"
        assert request["prompt"] == partial[prompt_field][lane]
    completed_attempts = resumed["challenge_history"][0]["council_attempt_round"][field]
    assert completed_attempts["codex"][0] == attempt
    assert len(completed_attempts["codex"]) == (1 if outcome == "success" else 2)
    assert resumed["provider_calls"] == snapshot["provider_calls"] + len(resumed_requests)


def test_ocx_route_survives_isolated_codex_configuration(monkeypatch, tmp_path):
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    monkeypatch.delenv("EFOUNDRY_CODEX_TRANSPORT", raising=False)
    catalog = tmp_path / "opencodex-catalog.json"
    catalog.write_text("{}", encoding="utf-8")
    (tmp_path / "config.toml").write_text(
        'openai_base_url = "http://127.0.0.1:10100/v1"\n'
        'model_catalog_json = "opencodex-catalog.json"\n'
        'developer_instructions = "MUST NOT ENTER CHILD"\n', encoding="utf-8")
    observed = []
    def complete(command, **kwargs):
        import subprocess
        observed.extend(command)
        Path(command[command.index("-o") + 1]).write_text('{"answer":"from ocx"}', encoding="utf-8")
        return subprocess.CompletedProcess(command, 0, "", "")
    monkeypatch.setattr(provider_cli, "_run", complete)
    provider_cli.invoke_provider_cli(provider="openai_codex_cli", model_id="exact-model",
                                     effort="high", prompt="bounded", output_schema={})
    assert "--ignore-user-config" in observed
    assert 'openai_base_url="http://127.0.0.1:10100/v1"' in observed
    assert "MUST NOT ENTER CHILD" not in " ".join(observed)
    (tmp_path / "config.toml").write_text("", encoding="utf-8")
    with pytest.raises(provider_cli.ProviderInvocationError) as error:
        provider_cli._codex_transport_arguments()
    assert error.value.failure_code == "OCX_ROUTE_UNAVAILABLE"


@pytest.mark.parametrize("status", ["COMPLETED", "RUNNING"])
@pytest.mark.parametrize("review_state", ["present", "missing", "empty"])
def test_render_literature_report_preserves_peer_reviews_and_input(status, review_state):
    council = {}
    for lane, target in (("codex", "claude"), ("claude", "codex")):
        marker = f"review-{lane}-target-{target}"
        brief = {
            "mechanism": f"{lane}-mechanism", "scope": f"{lane}-scope",
            "validation_plan": {"design": f"{lane}-design"},
            "missing_evidence": [f"{lane}-gap-0", f"{lane}-gap-1"],
            **{field: [f"{lane}-{field}-0", f"{lane}-{field}-1"] for field in (
                "predictions", "alternatives", "measurements", "falsifiers",
            )},
        }
        tests = []
        for index in range(2):
            comparison = deepcopy(_comparison()["literature_tests"][0])
            comparison.update(
                target_prediction=f"{target}-predictions-{index}",
                target_alternative=f"{target}-alternatives-{index}",
                test_scope=f"{marker}-comparison-scope-{index}",
                focal_expectation=f"{marker}-focal-{index}",
                competing_expectation=f"{marker}-rival-{index}",
                reasoning=f"{marker}-reasoning-{index}", limitation=f"{marker}-limit-{index}",
            )
            if index:
                comparison.update(outcome="NOT_TESTED", competing_outcome="NOT_TESTED",
                                  discriminates="UNASSESSED", comparability="UNKNOWN", evidence_links=[])
            tests.append(comparison)
        council[lane] = {"brief": brief, "cross_examination": {
            "objections": [{
                "target_assertion": f"{marker}-assertion-{index}",
                "objection": f"{marker}-objection-{index}",
                "alternative_explanation": f"{marker}-explanation-{index}",
                "evidence_links": [f"{marker}-claim-{index}"],
            } for index in range(2)],
            "unresolved_contradictions": [f"{marker}-unresolved-{index}" for index in range(2)],
            "literature_tests": tests,
            "insights": [{
                "status": "HYPOTHESIS", "connection": f"{marker}-connection-{index}",
                "what_changes": f"{marker}-change-{index}", "limitation": f"{marker}-insight-limit-{index}",
                "evidence_links": [f"{marker}-claim-{index}"],
            } for index in range(2)],
        }}
    if review_state == "missing":
        council["claude"].pop("cross_examination")
    elif review_state == "empty":
        council["claude"]["cross_examination"] = {
            "objections": [], "unresolved_contradictions": [], "literature_tests": [], "insights": [],
        }
    state = {
        "configuration": {"public_evidence": {"research_question": "Fixture question", "claims": [
            {"claim_id": CANONICAL_C1, "statement": "Preserved source statement"},
        ]}},
        "interpretation": "Model interpretation only.", "status": status, "provider_calls": 4,
        "rounds": [{"generation": 0, "council": council}],
    }
    original = deepcopy(state)
    report = render_literature_report(state)
    assert state == original
    assert f"Execution: {status}; provider call attempts: 4." in report
    assert "Assessment: unadjudicated model judgments." in report
    assert "Execution completion does not establish hypothesis acceptance." in report
    final_notice = "The final-round proposals have not been revised after the final peer reviews."
    assert (final_notice in report) == (status == "COMPLETED")
    for target, reviewer in (("codex", "claude"), ("claude", "codex")):
        section = report.split(f"### Proposal: {target}\n", 1)[1].split("\n### Proposal: ", 1)[0]
        section = section.split("\n## Source excerpts", 1)[0]
        assert f"#### Peer review: {reviewer} → {target}" in section
        brief = council[target]["brief"]
        for field in ("mechanism", "scope"):
            assert brief[field] in section
        assert brief["validation_plan"]["design"] in section
        for field in ("missing_evidence", "predictions", "alternatives", "measurements", "falsifiers"):
            assert all(item in section for item in brief[field])
        assert f"review-{target}-target-{reviewer}" not in section
        if target == "codex" and review_state == "missing":
            assert "Peer review unavailable; no assessment is recorded." in section
            continue
        if target == "codex" and review_state == "empty":
            assert "No objections recorded; this does not establish support." in section
            assert "No structured literature comparisons recorded." in section
            continue
        cross = council[reviewer]["cross_examination"]
        for objection in cross["objections"]:
            assert all(objection[field] in section for field in (
                "target_assertion", "objection", "alternative_explanation",
            ))
            assert all(claim in section for claim in objection["evidence_links"])
        assert all(item in section for item in cross["unresolved_contradictions"])
        for test in cross["literature_tests"]:
            assert all(test[field] in section for field in (
                "target_prediction", "target_alternative", "alternative_origin", "test_scope",
                "focal_expectation", "competing_expectation", "reasoning", "limitation",
            ))
            for label, field in (("Focal outcome", "outcome"), ("Competing outcome", "competing_outcome"),
                                 ("Comparability", "comparability"), ("Discriminates", "discriminates")):
                assert f"{label}: {test[field]}" in section
        for insight in cross["insights"]:
            assert all(insight[field] in section for field in ("connection", "what_changes", "limitation"))
    assert "Preserved source statement" in report
    partial = deepcopy(state)
    partial.update(status="RUNNING", rounds=[])
    partial_before = deepcopy(partial)
    partial_report = render_literature_report(partial)
    assert partial == partial_before
    assert "### Proposal:" not in partial_report
    assert "Preserved source statement" in partial_report
