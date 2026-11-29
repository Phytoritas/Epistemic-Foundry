"""Adaptive actions use native councils and exact local, synthetic source spans.

These fixtures exercise orchestration, not scientific validity: no biological
observations, empirical measurements, calibration data, or promotion are claimed.
Only provider responses are replaced; planning, reading and council code run normally.
"""

from copy import deepcopy
import json

import pytest

from epistemic_foundry.adapters.v4_t05 import literature_reread, literature_research, research_monitor
from epistemic_foundry.adapters.v4_t05.literature_actions import normalize_adaptive_configuration
from epistemic_foundry.adapters.v4_t05.literature_research import (
    prepare_literature_continuation,
    prepare_literature_input,
    render_literature_report,
    run_literature_research,
)
from tests.test_literature_virtual_research import CANONICAL_C1, _comparison, _provider


@pytest.mark.parametrize("case", [
    "configuration_defaults", "invalid_batch_zero", "invalid_batch_seven",
    "invalid_batch_bool", "seed_only", "revise", "stop", "older_parent",
    "continuation_parent", "reread", "zero_additions", "reading_history",
    "planner_failure", "invalid_parent", "invalid_claim", "nonbare_claim",
    "revise_requests", "stop_parent", "too_many_requests", "planner_saved",
    "reader_saved", "reader_failure", "council_partial", "carry_pending",
    "changed_source_root", "changed_model", "changed_budget", "changed_input",
    "seed_cli_resume", "cli_external_output",
])
def test_adaptive_research_contract(tmp_path, monkeypatch, case):
    opening = "Fixture record: the original excerpt contains the alpha label."
    paragraphs = [
        "Fixture methods: control measurement is a label in this synthetic document.\n"
        "No organism, numeric measurement, or causal observation is represented.",
        "Fixture appendix: archival notation identifies a separate paragraph.\n"
        "This passage does not supply an independent replication.",
    ]
    text = "\n\n".join([opening, *paragraphs]) + "\n"
    paper = tmp_path / "fixture.txt"
    paper.write_bytes(text.encode("utf-8"))
    source_bytes = paper.read_bytes()
    evidence = prepare_literature_input({
        "research_question": "Which passages qualify this synthetic excerpt?",
        "searched_scope": "Only the opening fixture paragraph has been supplied.",
        "claims": [{
            "claim_id": CANONICAL_C1, "statement": opening,
            "dependency_cluster_id": "SYNTHETIC-DOCUMENT",
            "source": {"path": paper.name, "char_start": 0,
                       "char_end": len(opening), "quote": opening},
        }],
    }, tmp_path)
    evidence_before = deepcopy(evidence)
    lanes = {
        "codex": {"provider": "openai_codex_cli", "model_id": "test-model-a", "effort": "high"},
        "claude": {"provider": "anthropic_claude_cli", "model_id": "test-model-b", "effort": "high"},
    }
    adaptive = {"source_root": str(tmp_path)}
    if case == "configuration_defaults":
        normalized = normalize_adaptive_configuration(adaptive)
        assert normalized == {
            "version": 1, "source_root": str(tmp_path.resolve()), "planner_lane": "codex",
            "reading_batches": 3, "acquisition_dir": None, "corpus_index": None,
        }
        assert adaptive == {"source_root": str(tmp_path)}
        for boundary in (1, 6):
            assert normalize_adaptive_configuration({**adaptive, "reading_batches": boundary})["reading_batches"] == boundary
        return
    if case.startswith("invalid_batch_"):
        value = {"zero": 0, "seven": 7, "bool": True}[case.removeprefix("invalid_batch_")]
        with pytest.raises(ValueError, match="1..6"):
            normalize_adaptive_configuration({**adaptive, "reading_batches": value})
        return

    peer_request = {
        "claim_id": CANONICAL_C1, "query": "control measurement",
        "purpose": "Read the fixture methods paragraph without inferring an observation.",
    }
    pending_request = {
        "claim_id": CANONICAL_C1, "query": "archival notation",
        "purpose": "Read the still-unseen appendix paragraph.",
    }

    def council_response(request):
        response = _provider(**request)
        if "mechanism" not in request["output_schema"]["properties"]:
            response.update(_comparison())
            response["source_context_requests"] = [deepcopy(
                peer_request if request["provider"] == lanes["claude"]["provider"] else pending_request
            )]
        return response

    if case == "cli_external_output":
        root = tmp_path / "sources"
        root.mkdir()
        (root / paper.name).write_bytes(source_bytes)
        packet = tmp_path / "input.json"
        packet.write_text(json.dumps({
            "research_question": evidence["research_question"],
            "claims": [{
                "claim_id": CANONICAL_C1, "statement": opening,
                "source": {"path": paper.name, "char_start": 0,
                           "char_end": len(opening), "quote": opening},
            }],
            "lanes": lanes,
        }), encoding="utf-8")
        output = tmp_path / "results" / "run.json"
        monkeypatch.setattr(literature_research, "run_literature_research",
                            lambda **kwargs: run_literature_research(
                                **kwargs, provider_call=lambda **request: council_response(request)))
        assert literature_research.main([
            "--input", str(packet), "--source-root", str(root),
            "--output", str(output), "--adaptive", "--generations", "1",
        ]) == 0
        saved = json.loads(output.read_text(encoding="utf-8"))
        assert saved["configuration"]["adaptive_research"]["acquisition_dir"] == str(root / "run.sources")
        assert saved["status"] == "COMPLETED" and len(saved["rounds"]) == 1
        assert (root / paper.name).read_bytes() == source_bytes
        return

    if case == "seed_cli_resume":
        calls = []
        interrupted = False
        def interrupted_provider(**request):
            nonlocal interrupted
            calls.append(deepcopy(request))
            if ("mechanism" not in request["output_schema"]["properties"]
                    and request["provider"] == lanes["claude"]["provider"] and not interrupted):
                interrupted = True
                raise RuntimeError("synthetic interrupted seed council")
            return council_response(request)
        partial = run_literature_research(
            public_evidence=evidence, lanes=lanes, generations=1,
            adaptive_research=adaptive, provider_call=interrupted_provider,
        )
        assert partial["status"] == "PARTIAL" and partial["rounds"] == []
        output = tmp_path / "seed.json"
        output.write_text(json.dumps(partial), encoding="utf-8")
        before = len(calls)
        monkeypatch.setattr(literature_research, "run_literature_research",
                            lambda **kwargs: run_literature_research(**kwargs, provider_call=interrupted_provider))
        assert literature_research.main([
            "--source-root", str(tmp_path), "--output", str(output), "--resume",
        ]) == 0
        saved = json.loads(output.read_text(encoding="utf-8"))
        assert saved["status"] == "COMPLETED" and len(saved["rounds"]) == 1
        assert len(calls) - before == 1
        assert calls[-1]["prompt"] == partial["partial_council_round"]["cross_exam_prompts"]["claude"]
        assert saved["research_decisions"] == []
        assert paper.read_bytes() == source_bytes
        return

    continuation = None
    original_parent_id = None
    if case in {"continuation_parent", "carry_pending"}:
        source = run_literature_research(
            public_evidence=evidence, lanes=lanes, generations=1,
            run_id="LIT-ADAPTIVE-PARENT", provider_call=lambda **request: council_response(request),
        )
        assert source["status"] == "COMPLETED"
        original_parent = next(row for row in source["population"] if row["lane"] == "codex")
        original_parent_id = original_parent["candidate_id"]
        if case == "carry_pending":
            source["source_context"] = literature_reread.create_reading_context(
                evidence=evidence, requests=[peer_request], source_root=tmp_path,
                reader_lane="codex", reading_batches=1,
            )
            source["source_context"].update(
                phase="NO_NEW_EVIDENCE", pending_requests=[deepcopy(peer_request), deepcopy(pending_request)],
                summary="Fixture budget ended before the appendix was read.",
                unresolved=["The appendix remains unread."], stop_reason="READING_BUDGET",
            )
        source_before = deepcopy(source)
        continuation = prepare_literature_continuation(
            source, parent_candidate_id=original_parent_id, public_evidence=evidence,
            reason="Reconsider the original saved hypothesis.",
        )
        assert continuation["source_context_requests"] == [peer_request]
        if case == "carry_pending":
            metadata = source["source_context"]
            for key in ("source_root", "requests", "pending_requests", "summary", "unresolved", "stop_reason", "documents"):
                assert continuation["source_context"][key] == metadata[key]
            branch = literature_reread._initial_state(
                source, parent_candidate_id=original_parent_id, source_name="fixture-parent",
                source_root=tmp_path, reader_lane=None, generations=1, run_id="LIT-PENDING", reading_batches=1,
            )
            assert branch["source_context"]["requests"] == [peer_request, pending_request]
            assert source == source_before
            continuation["source_context"]["pending_requests"][0]["query"] = "changed copy"
            assert source == source_before, "continuation metadata must not alias the source"
            return
        assert source == source_before

    reading_cases = {"reread", "zero_additions", "reading_history", "reader_saved", "reader_failure", "council_partial", "changed_input"}
    invalid_cases = {"invalid_parent", "invalid_claim", "nonbare_claim", "revise_requests", "stop_parent", "too_many_requests"}
    resume_cases = invalid_cases | {"planner_failure", "planner_saved", "reader_saved", "reader_failure", "council_partial"}
    generations = 1 if case == "seed_only" else 3 if case in {"older_parent", "reading_history", "stop"} else 2
    if case == "reader_failure":
        adaptive["reading_batches"] = 2
    calls, snapshots, decisions = [], [], []
    injected = False

    def provider(**request):
        nonlocal injected
        properties = request["output_schema"]["properties"]
        phase = "planner" if "action" in properties else "reader" if "additions" in properties else "proposal" if "mechanism" in properties else "cross"
        calls.append((phase, deepcopy(request)))
        if phase == "planner":
            payload = json.loads(request["prompt"])
            assert request["provider"] == lanes["codex"]["provider"]
            parents = payload["eligible_parents"]
            assert parents, "a seed council must run before planning without a continuation"
            parent = next(row for row in parents if row["candidate_id"] == original_parent_id) if original_parent_id else next(
                row for row in parents if row["generation"] == 0 and row["lane"] == "codex"
            )
            action = "STOP" if case == "stop" else "REREAD" if case in reading_cases else "REVISE"
            selected_request = pending_request if case == "reading_history" and payload["generation"] == 2 else peer_request
            response = {
                "action": action, "parent_candidate_id": "" if action == "STOP" else parent["candidate_id"],
                "reason": "The saved hypothesis and named source scope define this bounded next action.",
                "source_context_requests": [deepcopy(selected_request)] if action == "REREAD" else [],
                "unresolved": ["Scientific support and the causal explanation remain unassessed."],
            }
            if case == "planner_failure" and not injected:
                injected = True
                raise RuntimeError("deterministic planner interruption")
            if case in invalid_cases and not injected:
                injected = True
                if case == "invalid_parent":
                    response["parent_candidate_id"] = "NOT-A-SAVED-CANDIDATE"
                elif case in {"invalid_claim", "nonbare_claim", "too_many_requests"}:
                    response["action"] = "REREAD"
                    response["source_context_requests"] = [deepcopy(peer_request)]
                    if case == "too_many_requests":
                        response["source_context_requests"] *= 4
                    else:
                        response["source_context_requests"][0]["claim_id"] = "MISSING" if case == "invalid_claim" else " " + CANONICAL_C1
                elif case == "revise_requests":
                    response["source_context_requests"] = [deepcopy(peer_request)]
                else:
                    response["action"] = "STOP"
            decisions.append(deepcopy(response))
            return response
        if phase == "reader":
            payload = json.loads(request["prompt"].split("\n\n", 1)[1])
            assert payload["target_brief"]["mechanism"].startswith("Codex")
            assert payload["matches"], "fixture queries must reach actual local paragraphs"
            match = payload["matches"][0]
            assert text[match["char_start"]:match["char_end"]] == match["quote"]
            assert match["quote"] in paragraphs
            reader_calls = sum(phase == "reader" for phase, _ in calls)
            if case == "reader_failure" and reader_calls == 2 and not injected:
                injected = True
                raise RuntimeError("deterministic second reader interruption")
            response = {
                "additions": [] if case == "zero_additions" else [{
                    "match_index": 0, "statement": match["quote"],
                    "scope": {"species": "not applicable", "compartment": "synthetic text",
                              "conditions": "fixture only", "timescale": "not reported"},
                    "evidence_layer": "synthetic source text", "claim_type": "scope qualification",
                    "author_stance": "fixture description", "direction": "not a biological observation",
                }],
                "summary": "Only the supplied synthetic paragraph was interpreted.",
                "unresolved": ["No causal observation is present in the fixture."],
            }
            if "source_context_requests" in properties:
                response["source_context_requests"] = [deepcopy(pending_request)] if case == "reader_failure" and reader_calls == 1 else []
            return response
        if case == "council_partial" and phase == "cross" and decisions and request["provider"] == lanes["claude"]["provider"] and not injected:
            injected = True
            raise RuntimeError("deterministic revised-council interruption")
        return council_response(request)

    class CheckpointInterrupted(RuntimeError):
        pass

    def save(state):
        nonlocal injected
        snapshots.append(deepcopy(state))
        entries = state.get("research_decisions", [])
        entry = entries[-1] if entries else {}
        context = state.get("source_context", {})
        planner_saved = (case == "planner_saved" and entry.get("phase") == "PLANNING"
                         and any(row["status"] == "SUCCEEDED" for row in entry.get("attempts", [])))
        reader_saved = (case == "reader_saved" and context.get("phase") == "INTERPRETING"
                        and any(row["status"] == "SUCCEEDED" for row in context.get("attempts", [])))
        if (planner_saved or reader_saved) and not injected:
            injected = True
            raise CheckpointInterrupted("saved response before application")

    arguments = dict(public_evidence=evidence, lanes=lanes, generations=generations,
                     adaptive_research=adaptive, provider_call=provider, save=save,
                     continuation=continuation)
    if case in {"planner_saved", "reader_saved"}:
        with pytest.raises(CheckpointInterrupted, match="before application"):
            run_literature_research(**arguments)
        result = snapshots[-1]
    else:
        result = run_literature_research(**arguments)

    if case in resume_cases:
        assert injected
        assert len(result["rounds"]) == 1, "failure must preserve the completed seed council"
        before_resume = deepcopy(result)
        checkpoint_before = deepcopy(before_resume)
        before_calls = len(calls)
        entry = result["research_decisions"][0]
        if case in invalid_cases | {"planner_failure"}:
            assert result["status"] == "PARTIAL" and entry["phase"] == "PLANNING"
            assert entry["attempts"][0]["status"] == "FAILED"
            assert entry["failure_detail"]
            assert len(calls) == 5 and not any(phase == "reader" for phase, _ in calls)
        elif case == "planner_saved":
            assert entry["phase"] == "PLANNING" and "decision" not in entry
            assert entry["attempts"][0]["status"] == "SUCCEEDED"
        elif case in {"reader_saved", "reader_failure"}:
            assert entry["phase"] == "READING"
            attempts = result["source_context"]["attempts"]
            assert attempts[0]["status"] == "SUCCEEDED"
            if case == "reader_failure":
                assert result["status"] == "PARTIAL" and attempts[1]["status"] == "FAILED"
                assert len(result["configuration"]["public_evidence"]["claims"]) == 2
            else:
                assert len(result["configuration"]["public_evidence"]["claims"]) == 1
        else:
            partial = result["partial_council_round"]
            assert result["status"] == "PARTIAL"
            assert partial["cross_exam_attempts"]["codex"][0]["status"] == "SUCCEEDED"
            assert partial["cross_exam_attempts"]["claude"][0]["status"] == "FAILED"
        result = run_literature_research(**arguments, resume=before_resume)
        assert before_resume == checkpoint_before, "resume must not mutate the supplied checkpoint"
        resumed_calls = calls[before_calls:]
        planner_retries = [request for phase, request in resumed_calls if phase == "planner"]
        assert len(planner_retries) == (1 if case in invalid_cases | {"planner_failure"} else 0)
        if planner_retries:
            assert planner_retries[0]["prompt"] == entry["prompt"]
            assert [row["status"] for row in result["research_decisions"][0]["attempts"]] == ["FAILED", "SUCCEEDED"]
        if case == "reader_saved":
            assert not any(phase == "reader" for phase, _ in resumed_calls)
        if case == "reader_failure":
            reader_retries = [request for phase, request in resumed_calls if phase == "reader"]
            assert len(reader_retries) == 1
            assert reader_retries[0]["prompt"] == before_resume["source_context"]["batches"][1]["prompt"]
            assert result["source_context"]["attempts"][0] == attempts[0]
        if case == "council_partial":
            assert len(resumed_calls) == 1 and resumed_calls[0][0] == "cross"
            assert resumed_calls[0][1]["prompt"] == partial["cross_exam_prompts"]["claude"]
            assert result["challenge_history"][-1]["council_attempt_round"]["cross_exam_attempts"]["codex"] == partial["cross_exam_attempts"]["codex"]

    assert result["format"] == "literature-research-v1"
    assert result["status"] == ("STOPPED" if case == "stop" else "COMPLETED")
    assert len(result["rounds"]) == (1 if case == "stop" else generations)
    assert result["provider_calls"] == len(calls)
    assert result["scientific_promotion"] is False and result["new_empirical_data"] is False
    assert all(row["status"] == "UNASSESSED" for row in result["evaluations"].values())
    assert result["initial_input"] == {"claim_ids": [CANONICAL_C1], "searched_scope": evidence["searched_scope"]}
    assert evidence == evidence_before and paper.read_bytes() == source_bytes
    assert all(row["phase"] == ("STOPPED" if case == "stop" else "COMPLETED") for row in result["research_decisions"])
    if case == "seed_only":
        assert result["research_decisions"] == [] and len(calls) == 4
    if case == "stop":
        assert len(calls) == 5
        assert result["stop_reason"] == decisions[-1]["reason"]
        assert result["rounds"] == next(state["rounds"] for state in snapshots if len(state["rounds"]) == 1)
    if case in {"revise", "older_parent", "continuation_parent"}:
        assert "source_context" not in result
        assert not any(phase == "reader" for phase, _ in calls)
    for entry in result["research_decisions"]:
        if entry["decision"]["action"] == "STOP":
            continue
        children = [row for row in result["population"] if row["generation"] == entry["generation"]]
        assert len(children) == 2
        assert all(row["parent_ids"] == [entry["decision"]["parent_candidate_id"]] for row in children)
    if case in {"older_parent", "continuation_parent"}:
        last = result["research_decisions"][-1]
        parents = json.loads(last["prompt"])["eligible_parents"]
        chosen = next(row for row in parents if row["candidate_id"] == last["decision"]["parent_candidate_id"])
        assert chosen["generation"] == 0
        assert any(row["generation"] == 1 for row in parents)
        if original_parent_id:
            assert chosen["candidate_id"] == original_parent_id
    if case in reading_cases:
        report = render_literature_report(result)
        assert "Reading stopped because:" in report
        assert "No new council was run" not in report
        assert f"## Round {result['rounds'][-1]['generation'] + 1}" in report
        cards = result["configuration"]["public_evidence"]["claims"]
        added = cards[1:]
        assert len(added) == (0 if case == "zero_additions" else 2 if case in {"reading_history", "reader_failure"} else 1)
        assert len({card["claim_id"] for card in cards}) == len(cards)
        for card in added:
            locator = card["source_locator"]
            assert card["verbatim_quote"] == text[locator["char_start"]:locator["char_end"]]
            assert card["dependency_cluster_id"] == "SYNTHETIC-DOCUMENT"
        revised_prompts = [json.loads(request["prompt"]) for phase, request in calls
                           if phase == "proposal" and json.loads(request["prompt"])["generation"] > 0]
        assert revised_prompts
        for prompt in revised_prompts:
            reading = prompt["evidence_update"]["reading"]
            assert reading["summary"] and reading["unresolved"] and reading["stop_reason"]
            assert prompt["evidence_update"]["research_decision"]["action"] == "REREAD"
            assert set(prompt["evidence_update"]["added"]) <= {card["claim_id"] for card in prompt["public_evidence"]["claims"]}
        if case == "zero_additions":
            assert result["source_context"]["phase"] == "NO_NEW_EVIDENCE"
            assert revised_prompts[0]["evidence_update"]["added"] == []
        if case == "reading_history":
            history = result["source_context_history"]
            assert len(history) == 1 and history[0]["generation"] == 1
            assert result["source_context"]["generation"] == 2
            assert history[0]["parent_candidate_id"] == result["research_decisions"][0]["decision"]["parent_candidate_id"]
            assert history[0]["matches"][0]["quote"] == paragraphs[0]
            assert result["source_context"]["matches"][0]["quote"] == paragraphs[1]
            assert json.loads(result["research_decisions"][1]["prompt"])["prior_reading"][0]["added_claim_ids"] == history[0]["added_claim_ids"]

    def no_provider(**_request):
        pytest.fail("completed or configuration-rejected resume must not dispatch a provider")

    if case.startswith("changed_"):
        changed = {**arguments, "provider_call": no_provider, "resume": result}
        if case == "changed_source_root":
            other_root = tmp_path / "other-root"
            other_root.mkdir()
            changed["adaptive_research"] = {"source_root": str(other_root)}
        elif case == "changed_model":
            changed["lanes"] = deepcopy(lanes)
            changed["lanes"]["codex"]["model_id"] = "different-model"
        elif case == "changed_budget":
            changed["adaptive_research"] = {**adaptive, "reading_batches": 4}
        else:
            changed["public_evidence"] = deepcopy(evidence)
            changed["public_evidence"]["claims"][0]["statement"] = "Changed input statement"
        with pytest.raises(ValueError, match="resume requires"):
            run_literature_research(**changed)

    result_before = deepcopy(result)
    for supplied in (evidence, result["configuration"]["public_evidence"]):
        resumed = run_literature_research(**{**arguments, "public_evidence": supplied, "provider_call": no_provider}, resume=result)
        assert resumed == result_before and result == result_before

    monkeypatch.setattr(research_monitor, "process_state", lambda _pid: "STOPPED")
    projected = research_monitor.project_research(result, name="adaptive.json", modified=0)
    assert result == result_before, "monitor projection must not mutate the working document"
    assert projected["status"] == result["status"]
    assert projected["completed_generations"] == len(result["rounds"])
    if case == "stop":
        assert len(projected["steps"]) == 4
        assert all(step["status"] == "DONE" and step["generation"] == 0 for step in projected["steps"])
    assert [row["phase"] for row in projected["research_decisions"]] == [row["phase"] for row in result["research_decisions"]]
    for row in projected["research_decisions"]:
        assert "prompt" not in row
        assert all("response" not in attempt and "prompt" not in attempt for attempt in row["attempts"])
    if case == "reading_history":
        assert projected["source_context_history"][0]["generation"] == 1
        assert projected["source_context"]["generation"] == 2
        for context in [*projected["source_context_history"], projected["source_context"]]:
            assert context["parent_candidate_id"]
            assert "prompt" not in context
            assert all("response" not in attempt and "prompt" not in attempt for attempt in context["attempts"])
    if case in {"reread", "planner_failure", "reader_failure", "zero_additions"}:
        # Use actual intermediate checkpoints, including the transient no-card
        # reading outcome, rather than fabricating a completed projection state.
        for status in ("PLANNING", "SOURCE_CONTEXT", "PARTIAL", "NO_NEW_EVIDENCE"):
            snapshot = next((state for state in snapshots if state["status"] == status), None)
            if snapshot is None:
                continue
            snapshot_before = deepcopy(snapshot)
            view = research_monitor.project_research(snapshot, name="adaptive.json", modified=0)
            assert snapshot == snapshot_before and view["status"] == status
            assert view["completed_generations"] == len(snapshot["rounds"])
            if status == "NO_NEW_EVIDENCE":
                assert any(step["status"] == "DONE" for step in view["steps"])
        running_planner = next(state for state in snapshots if state["status"] == "PLANNING"
                               and state["research_decisions"][-1]["attempts"]
                               and state["research_decisions"][-1]["attempts"][-1]["status"] == "RUNNING")
        view = research_monitor.project_research(running_planner, name="adaptive.json", modified=0)
        assert view["partial_phase"] == "PLANNING"
        assert view["research_decisions"][-1]["attempts"][-1]["status"] == "STALLED"
