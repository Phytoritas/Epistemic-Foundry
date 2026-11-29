"""Rereading branches preserve source history and resume durable reader results."""

from copy import deepcopy
import json

import pytest

from epistemic_foundry.adapters.v4_t05 import literature_reread as reread
from epistemic_foundry.adapters.v4_t05 import research_monitor
from epistemic_foundry.adapters.v4_t05.literature_research import (
    prepare_literature_input,
    render_literature_report,
    run_literature_research,
)
from epistemic_foundry.adapters.v4_t05.literature_storage import write_research_output
from tests.test_literature_virtual_research import CANONICAL_C1, _comparison, _provider


@pytest.mark.parametrize("mode", [
    "normal",
    "reader_saved_interrupt",
    "ready_saved_interrupt",
    "no_literal_match",
    "legacy_review",
    "reader_zero_additions",
    "duplicate_whole_paragraph",
    "context_budget",
    "capacity_128",
    "capacity_127",
    "source_missing",
    "source_changed_after_response",
    "float_match_index",
    "dispatch_save_failure",
    "cli_parent_json",
    "cli_derived_markdown",
    "cli_lock_source",
    "external_output",
])
def test_reread_resume_and_branch_contract(tmp_path, monkeypatch, mode):
    opening = "Observed alpha response."
    paragraph = (
        "Methods: the control measurement was limited to cultivar A.\n"
        "The endpoint was recorded at thirty minutes; mechanism remains unresolved."
    )
    if mode == "context_budget":
        paragraph += " " + "Additional reported context. " * 1000
        assert len(paragraph) > 24000
    other_paragraph = "Discussion: an unrelated endpoint requires a separate interpretation."
    paper_name = {
        "cli_derived_markdown": "branch.md",
        "cli_lock_source": "branch.json.lock",
    }.get(mode, "paper.txt")
    paper = tmp_path / paper_name
    text = opening + "\n\n" + paragraph + "\n\n" + other_paragraph + "\n"
    fillers = []
    if mode in {"capacity_127", "capacity_128"}:
        for index in range(1, int(mode.rsplit("_", 1)[1])):
            quote = f"Previously supplied source paragraph {index}."
            text += "\n" + quote + "\n"
            fillers.append((f"EXISTING-{index:03d}", quote))
    paper.write_bytes(text.encode("utf-8"))
    raw_before = paper.read_bytes()

    def input_card(claim_id, quote):
        start = text.index(quote)
        return {
            "claim_id": claim_id, "statement": quote,
            "source": {"path": paper_name, "char_start": start,
                       "char_end": start + len(quote), "quote": quote},
            "dependency_cluster_id": "CLUSTER-paper",
        }

    claims = [input_card(CANONICAL_C1, opening)]
    claims.extend(input_card(claim_id, quote) for claim_id, quote in fillers)
    if mode == "duplicate_whole_paragraph":
        claims.append(input_card("EXISTING-CONTEXT", paragraph))
    evidence = prepare_literature_input({
        "research_question": "Which conditions qualify the reported alpha response?",
        "claims": claims,
    }, tmp_path)
    lanes = {
        "codex": {"provider": "openai_codex_cli", "model_id": "test-model-a", "effort": "high"},
        "claude": {"provider": "anthropic_claude_cli", "model_id": "test-model-b", "effort": "high"},
    }
    peer_request = {
        "claim_id": CANONICAL_C1,
        "query": "absent literal phrase" if mode == "no_literal_match" else "control measurement",
        "purpose": "Reread the conditions qualifying the selected Codex proposal.",
    }
    other_request = {
        "claim_id": CANONICAL_C1, "query": "unrelated endpoint",
        "purpose": "A different request addressed to the Claude proposal.",
    }

    def council_response(request):
        response = _provider(**request)
        if "mechanism" not in request["output_schema"]["properties"]:
            response.update(_comparison())
            response["source_context_requests"] = [deepcopy(
                peer_request if request["provider"] == lanes["claude"]["provider"] else other_request
            )]
        return response

    parent_calls = []

    def parent_provider(**request):
        parent_calls.append(deepcopy(request))
        return council_response(request)

    source = run_literature_research(
        public_evidence=evidence, lanes=lanes, generations=1,
        run_id="LIT-PARENT", provider_call=parent_provider,
    )
    assert source["status"] == "COMPLETED"
    assert source["provider_calls"] == len(parent_calls) == 4
    parent = next(candidate for candidate in source["population"] if candidate["lane"] == "codex")
    if mode == "legacy_review":
        # Only this owned fixture is made to resemble a pre-request saved review.
        del source["rounds"][0]["council"]["claude"]["cross_examination"]["source_context_requests"]
    source_before = deepcopy(source)
    parent_file = tmp_path / "parent.json"
    write_research_output(parent_file, source, render_literature_report(source))
    parent_bytes = parent_file.read_bytes()
    parent_report_bytes = parent_file.with_suffix(".md").read_bytes()
    output = tmp_path / "branch.json"
    calls, saved_reader_statuses = [], []
    monkeypatch.setattr(research_monitor, "process_state", lambda _: "STOPPED")

    def monitor(state):
        before = deepcopy(state)
        view = research_monitor.project_research(state, name=output.name, modified=0)
        assert state == before
        context = view["source_context"]
        assert context is not None and "prompt" not in context
        assert all("response" not in attempt and "prompt" not in attempt
                   for attempt in context["attempts"])
        assert context["phase"] == state["source_context"]["phase"]
        assert view["status"] == state["status"]
        return view

    if mode.startswith("cli_"):
        target = parent_file if mode == "cli_parent_json" else output

        def forbidden(*args, **kwargs):
            pytest.fail("protected CLI outputs must be rejected before locking or provider dispatch")

        monkeypatch.setattr(reread, "exclusive_output", forbidden)
        monkeypatch.setattr(reread, "run_literature_reread", forbidden)
        monkeypatch.setattr(reread, "invoke_provider_cli", forbidden)
        before_files = {path: path.read_bytes() for path in tmp_path.iterdir() if path.is_file()}
        with pytest.raises(ValueError, match="must not replace a parent run or source file"):
            reread.main([
                "--source-root", str(tmp_path), "--output", str(target),
                "--from-run", str(parent_file), "--parent-candidate", parent["candidate_id"],
            ])
        assert {path: path.read_bytes() for path in tmp_path.iterdir() if path.is_file()} == before_files
        assert source == source_before
        return

    reader_response = {
        "additions": [{
            "match_index": 0,
            "statement": "The reported endpoint is restricted to cultivar A at thirty minutes.",
            "scope": {"species": "reported cultivar A", "compartment": "not reported",
                      "conditions": "reported control measurement", "timescale": "thirty minutes"},
            "evidence_layer": "reported source evidence", "claim_type": "conditional finding",
            "author_stance": "observation", "direction": "scope qualification",
        }],
        "summary": "The complete methods paragraph qualifies the original excerpt.",
        "unresolved": ["The causal mechanism remains unresolved."],
    }
    if mode == "reader_zero_additions":
        reader_response["additions"] = []

    def provider(**request):
        is_reader = "additions" in request["output_schema"]["properties"]
        calls.append(("reader" if is_reader else "council", deepcopy(request)))
        if not is_reader:
            return council_response(request)
        assert request["provider"] == lanes["codex"]["provider"]
        payload = json.loads(request["prompt"].split("\n\n", 1)[1])
        assert payload["target_brief"] == parent["brief"]
        assert payload["requests"] == [peer_request]
        assert payload["current_claims"] == evidence["claims"]
        assert payload["matches"] == [{
            "match_index": 0, "claim_id": CANONICAL_C1, "path": paper_name,
            "char_start": text.index(paragraph), "char_end": text.index(paragraph) + len(paragraph),
            "quote": paragraph,
        }]
        assert other_paragraph not in request["prompt"]
        assert payload["output_schema"] == request["output_schema"]
        assert request["output_schema"]["properties"]["additions"]["maxItems"] == (
            1 if mode == "capacity_127" else 6
        )
        response = deepcopy(reader_response)
        reader_count = sum(phase == "reader" for phase, _ in calls)
        if mode == "float_match_index" and reader_count == 1:
            response["additions"][0]["match_index"] = 0.0
        if mode == "source_changed_after_response":
            paper.write_bytes(b"Changed after the reader received its source.\n" + raw_before)
        return response

    if mode == "external_output":
        root = tmp_path / "sources"
        root.mkdir()
        (root / paper.name).write_bytes(raw_before)
        output = tmp_path / "results" / "branch.json"
        run = reread.run_literature_reread
        monkeypatch.setattr(reread, "run_literature_reread",
                            lambda **kwargs: run(**kwargs, provider_call=provider))
        assert reread.main([
            "--source-root", str(root), "--output", str(output),
            "--from-run", str(parent_file), "--parent-candidate", parent["candidate_id"],
            "--reading-batches", "1", "--generations", "1",
        ]) == 0
        saved = json.loads(output.read_text(encoding="utf-8"))
        assert saved["status"] == "COMPLETED"
        assert saved["source_context"]["acquisition_dir"] == str(root / "branch.sources")
        assert saved["source_context"]["added_claim_ids"] == ["CTX-001"]
        assert parent_file.read_bytes() == parent_bytes
        assert (root / paper.name).read_bytes() == raw_before
        return

    class OwnedCheckpointInterrupt(RuntimeError):
        pass

    interruption = OwnedCheckpointInterrupt(mode)
    injected = False

    def save(state):
        nonlocal injected
        context = state["source_context"]
        attempts = context["attempts"]
        latest = attempts[-1]["status"] if attempts else None
        if mode == "dispatch_save_failure" and latest == "RUNNING" and not injected:
            injected = True
            raise interruption
        write_research_output(output, state, render_literature_report(state))
        saved_reader_statuses.append([attempt["status"] for attempt in attempts])
        should_interrupt = (
            mode == "reader_saved_interrupt" and latest == "SUCCEEDED"
            and context["phase"] == "INTERPRETING"
        ) or (mode == "ready_saved_interrupt" and context["phase"] == "READY")
        if should_interrupt and not injected:
            injected = True
            raise interruption

    def resume_from_disk():
        snapshot = json.loads(output.read_text(encoding="utf-8"))
        snapshot_before = deepcopy(snapshot)
        result = reread.run_literature_reread(
            source_root=tmp_path, resume=snapshot, provider_call=provider, save=save,
        )
        assert snapshot == snapshot_before
        return result

    arguments = {
        "source_root": tmp_path, "source": source, "source_name": str(parent_file),
        "parent_candidate_id": parent["candidate_id"], "generations": 1,
        "reading_batches": 1, "run_id": "LIT-REREAD-BRANCH", "provider_call": provider, "save": save,
    }
    if mode == "source_missing":
        paper.unlink()  # Deliberately remove only the owned temporary source fixture.
    if mode in {"reader_saved_interrupt", "ready_saved_interrupt", "dispatch_save_failure"}:
        with pytest.raises(OwnedCheckpointInterrupt) as raised:
            reread.run_literature_reread(**arguments)
        assert raised.value is interruption and injected
        snapshot = json.loads(output.read_text(encoding="utf-8"))
        context = snapshot["source_context"]
        if mode == "dispatch_save_failure":
            assert calls == [] and snapshot["provider_calls"] == 0
            assert context["phase"] == "INTERPRETING" and context["attempts"] == []
        else:
            assert [phase for phase, _ in calls] == ["reader"]
            assert context["attempts"][0]["status"] == "SUCCEEDED"
            assert context["attempts"][0]["response"] == reader_response
            assert snapshot["rounds"] == [] and snapshot["population"] == []
            assert len(snapshot["configuration"]["public_evidence"]["claims"]) == (
                len(claims) + (mode == "ready_saved_interrupt")
            )
        monitor(snapshot)
        parent_file.unlink()  # A branch must be self-contained after its checkpoint.
        assert not parent_file.exists()
        result = resume_from_disk()
        assert not parent_file.exists(), "resume must not reconstruct or require the old JSON"
        parent_file.write_bytes(parent_bytes)
    else:
        result = reread.run_literature_reread(**arguments)

    if mode in {"source_missing", "source_changed_after_response", "float_match_index"}:
        assert result["status"] == "PARTIAL"
        context = result["source_context"]
        assert "stop_reason" not in context
        assert result["rounds"] == [] and result["population"] == [] and result["evaluations"] == {}
        assert all(phase == "reader" for phase, _ in calls)
        view = monitor(result)
        assert view["source_context"]["failure_class"] == context["failure_class"]
        assert view["source_context"]["failure_detail"] == context["failure_detail"]
        assert context["failure_detail"]
        if mode == "source_missing":
            assert calls == [] and context["attempts"] == []
            assert context["failure_class"] == "FileNotFoundError"
        elif mode == "source_changed_after_response":
            assert [attempt["status"] for attempt in context["attempts"]] == ["SUCCEEDED"]
            assert context["attempts"][0]["response"] == reader_response
            assert context["failure_class"] == "ValueError"
            assert "excerpt does not match" in context["failure_detail"]
            assert paper.read_bytes() != raw_before
        else:
            assert [attempt["status"] for attempt in context["attempts"]] == ["FAILED"]
            assert context["failure_class"] == "ValueError"
            assert "match_index" in context["failure_detail"] and "integer" in context["failure_detail"]
            assert type(context["attempts"][0]["response"]["additions"][0]["match_index"]) is float
            assert all("SUCCEEDED" not in statuses for statuses in saved_reader_statuses)
            assert view["source_context"]["attempts"][0]["status"] == "FAILED"
        assert json.loads(output.read_text(encoding="utf-8")) == result
        paper.write_bytes(raw_before)
        result = resume_from_disk()

    context = result["source_context"]
    expected_requests = [] if mode == "legacy_review" else [peer_request]
    assert context["reviewer_lane"] == "claude" and context["reader_lane"] == "codex"
    assert context["requests"] == expected_requests
    assert result["configuration"]["continuation"]["parent"] == parent
    no_new_reasons = {
        "no_literal_match": "NO_LITERAL_MATCH", "legacy_review": "NO_REQUESTS",
        "reader_zero_additions": "NO_ADMISSIBLE_ADDITIONS",
        "duplicate_whole_paragraph": "DUPLICATE_ONLY", "context_budget": "CONTEXT_BUDGET",
        "capacity_128": "EVIDENCE_CAPACITY",
    }
    view = monitor(result)
    if mode in no_new_reasons:
        assert result["status"] == context["phase"] == "NO_NEW_EVIDENCE"
        assert context["stop_reason"] == no_new_reasons[mode]
        assert context["added_claim_ids"] == []
        assert result["rounds"] == [] and result["population"] == [] and result["evaluations"] == {}
        assert result["configuration"]["public_evidence"] == evidence
        assert [phase for phase, _ in calls] == (["reader"] if mode == "reader_zero_additions" else [])
        assert view["steps"] == []
        if mode == "duplicate_whole_paragraph":
            assert context["search_results"][0]["existing_matches"] == 1
        elif mode == "context_budget":
            assert context["search_results"][0]["omitted_by_budget"] == 1
        assert reread.run_literature_reread(
            source_root=tmp_path, resume=result,
            provider_call=lambda **_: pytest.fail("terminal no-new state must not call a provider"),
        ) == result
    else:
        assert result["status"] == "COMPLETED" and context["phase"] == "READY"
        expected_attempts = ["FAILED", "SUCCEEDED"] if mode == "float_match_index" else ["SUCCEEDED"]
        assert [attempt["status"] for attempt in context["attempts"]] == expected_attempts
        assert context["attempts"][-1]["response"] == reader_response
        assert [phase for phase, _ in calls].count("reader") == len(expected_attempts)
        assert [phase for phase, _ in calls].count("council") == 4
        current = result["configuration"]["public_evidence"]
        assert current["claims"][:-1] == evidence["claims"]
        added = current["claims"][-1]
        assert context["added_claim_ids"] == [added["claim_id"]] == ["CTX-001"]
        assert added["verbatim_quote"] == paragraph
        assert added["source_locator"] == {
            "path": paper_name, "char_start": text.index(paragraph),
            "char_end": text.index(paragraph) + len(paragraph),
        }
        assert added["dependency_cluster_id"] == evidence["claims"][0]["dependency_cluster_id"]
        assert current["research_question"] == evidence["research_question"]
        changes = {"added": ["CTX-001"], "changed": [], "removed": []}
        assert result["configuration"]["continuation"]["evidence_changes"] == changes
        generation = parent["generation"] + 1
        assert [record["generation"] for record in result["rounds"]] == [generation]
        assert [record["generation"] for record in result["challenge_history"]] == [generation]
        assert len(result["population"]) == 2
        assert all(candidate["generation"] == generation and candidate["parent_ids"] == [parent["candidate_id"]]
                   for candidate in result["population"])
        assert set(result["evaluations"]) == {candidate["candidate_id"] for candidate in result["population"]}
        assert not set(result["evaluations"]) & set(source["evaluations"])
        proposals = [json.loads(request["prompt"]) for phase, request in calls
                     if phase == "council" and "mechanism" in request["output_schema"]["properties"]]
        assert len(proposals) == 2 and {prompt["lane"] for prompt in proposals} == {"codex", "claude"}
        for prompt in proposals:
            assert prompt["generation"] == generation and prompt["parents"] == [parent["brief"]]
            assert prompt["public_evidence"] == current
            assert prompt["evidence_update"]["feedback_context"] == "PRIOR_EVIDENCE"
            assert {key: prompt["evidence_update"][key] for key in changes} == changes
            assert prompt["search_feedback"]["parents"][0]["candidate_id"] == parent["candidate_id"]
        assert {step["generation"] for step in view["steps"]} == {generation}
        assert all(step["status"] == "DONE" for step in view["steps"])
        assert reread.run_literature_reread(
            source_root=tmp_path, resume=result,
            provider_call=lambda **_: pytest.fail("completed branch must not call a provider"),
        ) == result

    assert result["provider_calls"] == len(calls)
    assert result["scientific_promotion"] is False and result["new_empirical_data"] is False
    assert source == source_before
    assert parent_file.read_bytes() == parent_bytes
    assert parent_file.with_suffix(".md").read_bytes() == parent_report_bytes
    assert paper.read_bytes() == raw_before
    assert json.loads(output.read_text(encoding="utf-8")) == result


@pytest.mark.parametrize("mode", [
    "reformulate_no_match",
    "no_additions_after_reflection",
    "later_success_saved",
    "later_batch_queued",
    "total_six_card_budget",
    "total_character_budget",
    "repeated_same_file_request",
    "invalid_claim_request_retry",
    "active_provider_retry",
    "reading_batch_budget",
    "legacy_resume",
])
def test_adaptive_reread_contract(tmp_path, monkeypatch, mode):
    opening = "The original excerpt reports an alpha response."
    queries = ["controlmarker", "timingmarker", "endpointmarker", "unreadmarker"]
    groups = [[f"{query}: source paragraph qualifies the reported endpoint at stage {index}."]
              for index, query in enumerate(queries)]
    if mode in {"reformulate_no_match", "no_additions_after_reflection"}:
        queries = ["absentkeyword", "controlmarker"]
        groups = [[], ["controlmarker: the methods qualify the original reported endpoint."]]
        if mode == "no_additions_after_reflection":
            queries[1], groups[1] = "anotherabsentkeyword", []
    elif mode == "total_six_card_budget":
        queries = ["cohortalpha", "cohortbeta", "cohortgamma"]
        groups = [[f"{query}: distinct source paragraph {index} describes its reported condition."
                   for index in range(3)] for query in queries]
    elif mode == "total_character_budget":
        queries = queries[:2]
        groups = [[group[0] + " " + "Reported context. " * 720] for group in groups[:2]]
        assert all(12000 < len(group[0]) < 24000 for group in groups)
    elif mode in {"invalid_claim_request_retry", "active_provider_retry"}:
        queries, groups = queries[:2], groups[:2]
    elif mode in {"legacy_resume", "repeated_same_file_request"}:
        queries, groups = queries[:1], groups[:1]
    elif mode != "reading_batch_budget":
        queries, groups = queries[:3], groups[:3]

    alias_quote = "A second original excerpt belongs to the same paper."
    paragraphs = [opening, alias_quote, *[quote for group in groups for quote in group]]
    text = "\n\n".join(paragraphs) + "\n"
    paper = tmp_path / "paper.txt"
    paper.write_bytes(text.encode("utf-8"))
    raw_before = paper.read_bytes()

    def card(claim_id, quote):
        start = text.index(quote)
        return {
            "claim_id": claim_id, "statement": quote,
            "source": {"path": paper.name, "char_start": start,
                       "char_end": start + len(quote), "quote": quote},
            "dependency_cluster_id": "CLUSTER-paper",
        }

    inputs = [card(CANONICAL_C1, opening)]
    source_document = {"doi": "10.1234/local-test", "title": "Local source"}
    inputs[0]["source_document"] = deepcopy(source_document)
    if mode == "repeated_same_file_request":
        inputs.append(card("SAME-PAPER-ANCHOR", alias_quote))
    evidence = prepare_literature_input({
        "research_question": "Which reported conditions qualify the original alpha response?",
        "claims": inputs,
    }, tmp_path)
    lanes = {
        "codex": {"provider": "openai_codex_cli", "model_id": "test-model-a", "effort": "high"},
        "claude": {"provider": "anthropic_claude_cli", "model_id": "test-model-b", "effort": "high"},
    }

    def context_request(query, claim_id=CANONICAL_C1):
        return {"claim_id": claim_id, "query": query,
                "purpose": "Read the missing conditions without resolving the causal mechanism."}

    parent_requests = [context_request(queries[0])]

    def council_provider(**request):
        response = _provider(**request)
        if "mechanism" not in request["output_schema"]["properties"]:
            response.update(_comparison())
            response["source_context_requests"] = deepcopy(
                parent_requests if request["provider"] == lanes["claude"]["provider"]
                else [context_request("unselectedreviewkeyword")]
            )
        return response

    source = run_literature_research(
        public_evidence=evidence, lanes=lanes, generations=1,
        run_id="LIT-ADAPTIVE-PARENT", provider_call=council_provider,
    )
    assert source["status"] == "COMPLETED" and source["provider_calls"] == 4
    parent = next(candidate for candidate in source["population"] if candidate["lane"] == "codex")
    source_before = deepcopy(source)
    parent_file, output = tmp_path / "parent.json", tmp_path / "adaptive.json"
    write_research_output(parent_file, source, render_literature_report(source))
    parent_bytes = parent_file.read_bytes()
    report_bytes = parent_file.with_suffix(".md").read_bytes()
    reader_calls, council_calls, observed_statuses = [], [], []
    successful_responses = {}
    unresolved = "The original causal mechanism remains unmeasured and unresolved."
    legacy = mode == "legacy_resume"
    monkeypatch.setattr(research_monitor, "process_state", lambda _: "STOPPED")

    class OwnedReaderFailure(RuntimeError):
        pass

    def provider(**request):
        schema = request["output_schema"]
        if "additions" not in schema["properties"]:
            council_calls.append(deepcopy(request))
            return council_provider(**request)
        payload = json.loads(request["prompt"].split("\n\n", 1)[1])
        batch_index = queries.index(payload["requests"][0]["query"])
        reader_calls.append((batch_index, deepcopy(request)))
        assert request["provider"] == lanes["codex"]["provider"]
        assert payload["target_brief"] == parent["brief"]
        assert payload["research_question"] == evidence["research_question"]
        assert payload["requests"] == [context_request(queries[batch_index])]
        assert payload["output_schema"] == schema and schema["additionalProperties"] is False
        expected_fields = {"additions", "summary", "unresolved"}
        if legacy:
            assert "prior_reading" not in payload
        else:
            expected_fields.add("source_context_requests")
            followups = schema["properties"]["source_context_requests"]
            assert followups["maxItems"] == 3
            assert followups["items"]["additionalProperties"] is False
            assert set(followups["items"]["required"]) == {"claim_id", "query", "purpose"}
            history = payload["prior_reading"]
            assert len(history) == batch_index
            for previous_index, previous in enumerate(history):
                assert previous["summary"] == successful_responses[previous_index]["summary"]
                assert previous["unresolved"] == [unresolved]
                assert queries[previous_index] in json.dumps(previous)
        assert set(schema["properties"]) == set(schema["required"]) == expected_fields
        previous_quotes = [quote for group in groups[:batch_index] for quote in group]
        current_claims = payload["current_claims"]
        assert current_claims[:len(inputs)] == evidence["claims"]
        assert [claim["verbatim_quote"] for claim in current_claims[len(inputs):]] == previous_quotes
        expected_matches = groups[batch_index]
        if mode == "total_character_budget" and batch_index == 1:
            expected_matches = []
        assert [match["quote"] for match in payload["matches"]] == expected_matches
        assert [match["match_index"] for match in payload["matches"]] == list(range(len(expected_matches)))
        for match in payload["matches"]:
            assert match["claim_id"] == CANONICAL_C1 and match["path"] == paper.name
            assert text[match["char_start"]:match["char_end"]] == match["quote"]
        for row in payload["search_results"]:
            assert all(0 <= index < len(payload["matches"]) for index in row["match_indices"])
            assert [payload["matches"][index]["quote"] for index in row["match_indices"]] == expected_matches
            for index in row["match_indices"]:
                match = payload["matches"][index]
                assert match["claim_id"] == row["claim_id"] and match["path"] == row["document"]["path"]
                assert match["char_start"] == text.index(match["quote"])
                assert match["char_end"] == match["char_start"] + len(match["quote"])
        remaining_cards = 6 - len(previous_quotes)
        assert schema["properties"]["additions"]["maxItems"] == (
            remaining_cards if expected_matches else 0
        )
        if not expected_matches:
            index_schema = schema["properties"]["additions"]["items"]["properties"]["match_index"]
            assert index_schema["minimum"] == index_schema["maximum"] == 0
        if mode == "active_provider_retry" and batch_index == 1 and sum(
            index == 1 for index, _ in reader_calls
        ) == 1:
            raise OwnedReaderFailure("Only the active reading batch failed.")
        response = {
            "additions": [{
                "match_index": index, "statement": f"Reported qualification: {quote[:120]}",
                "scope": {"species": "not specified", "compartment": "not specified",
                          "conditions": "reported source conditions", "timescale": "not specified"},
                "evidence_layer": "reported source evidence", "claim_type": "conditional finding",
                "author_stance": "observation", "direction": "scope qualification",
            } for index, quote in enumerate(expected_matches)],
            "summary": f"Reading batch {batch_index} retained the original research question.",
            "unresolved": [unresolved],
        }
        if not legacy:
            response["source_context_requests"] = (
                [context_request(queries[batch_index + 1])] if batch_index + 1 < len(queries) else []
            )
        if mode == "repeated_same_file_request":
            response["source_context_requests"] = [
                context_request("  CONTROLMARKER  ", "SAME-PAPER-ANCHOR")
            ]
        if mode == "invalid_claim_request_retry" and batch_index == 1 and sum(
            index == 1 for index, _ in reader_calls
        ) == 1:
            response["source_context_requests"] = [context_request("unreadmarker", "UNKNOWN-CLAIM")]
        else:
            successful_responses[batch_index] = deepcopy(response)
        return response

    class OwnedSaveInterrupt(RuntimeError):
        pass

    interruption = OwnedSaveInterrupt(mode)
    injected = False

    def save(state):
        nonlocal injected
        write_research_output(output, state, render_literature_report(state))
        context = state["source_context"]
        attempts, batches = context["attempts"], context.get("batches", [])
        observed_statuses.append([(attempt.get("batch_index", 0), attempt["status"])
                                  for attempt in attempts])
        success_saved = bool(attempts and attempts[-1]["status"] == "SUCCEEDED")
        if mode == "later_success_saved":
            trigger = success_saved and attempts[-1]["batch_index"] == 1 and batches[1]["phase"] == "INTERPRETING"
        elif mode == "later_batch_queued":
            trigger = (len(batches) == 3 and batches[1]["phase"] == "COMPLETED"
                       and batches[2]["phase"] == "SEARCHING" and context["active_batch"] == 2)
        else:
            trigger = legacy and success_saved and context["phase"] == "INTERPRETING"
        if trigger and not injected:
            injected = True
            raise interruption

    def resume():
        snapshot = json.loads(output.read_text(encoding="utf-8"))
        before = deepcopy(snapshot)
        result = reread.run_literature_reread(
            source_root=tmp_path, resume=snapshot, provider_call=provider, save=save,
        )
        assert snapshot == before
        return result

    arguments = {
        "source_root": tmp_path, "source": source, "source_name": str(parent_file),
        "parent_candidate_id": parent["candidate_id"], "generations": 1,
        "run_id": "LIT-ADAPTIVE-BRANCH", "provider_call": provider, "save": save,
    }
    if legacy:
        arguments["reading_batches"] = 1
    if mode in {"later_success_saved", "later_batch_queued", "legacy_resume"}:
        with pytest.raises(OwnedSaveInterrupt) as raised:
            reread.run_literature_reread(**arguments)
        assert raised.value is interruption and injected
        snapshot = json.loads(output.read_text(encoding="utf-8"))
        context = snapshot["source_context"]
        before_attempts = deepcopy(context["attempts"])
        assert snapshot["rounds"] == [] and council_calls == []
        if legacy:
            # Reconstruct the old saved envelope using the actual successful reader
            # response and frozen prompt; old documents did not have batch metadata.
            if "batches" in context:
                context["prompt"] = context["batches"][0]["prompt"]
            for key in ("version", "batches", "active_batch"):
                context.pop(key, None)
            context["limits"].pop("reading_batches", None)
            for attempt in context["attempts"]:
                attempt.pop("batch_index", None)
            write_research_output(output, snapshot, render_literature_report(snapshot))
        else:
            expected_added = 1 if mode == "later_success_saved" else 2
            assert context["added_claim_ids"] == [f"CTX-{index:03d}" for index in range(1, expected_added + 1)]
            assert len(snapshot["configuration"]["public_evidence"]["claims"]) == len(inputs) + expected_added
            assert context["batches"][0]["phase"] == "COMPLETED"
            assert context["batches"][0]["added_claim_ids"] == ["CTX-001"]
            assert context["attempts"][-1]["response"] == successful_responses[1]
            if mode == "later_batch_queued":
                assert context["batches"][1]["added_claim_ids"] == ["CTX-002"]
                assert context["batches"][2]["request_indices"] == [2]
                assert context["requests"][2] == context_request(queries[2])
                assert context["pending_requests"] == []
        parent_file.unlink()
        result = resume()
        assert not parent_file.exists()
        parent_file.write_bytes(parent_bytes)
        if not legacy:
            assert result["source_context"]["attempts"][:len(before_attempts)] == before_attempts
    else:
        result = reread.run_literature_reread(**arguments)

    if mode in {"invalid_claim_request_retry", "active_provider_retry"}:
        assert result["status"] == "PARTIAL" and council_calls == []
        context = result["source_context"]
        assert [(attempt["batch_index"], attempt["status"]) for attempt in context["attempts"]] == [
            (0, "SUCCEEDED"), (1, "FAILED"),
        ]
        first_batch, first_attempt = deepcopy(context["batches"][0]), deepcopy(context["attempts"][0])
        frozen_prompt = context["batches"][1]["prompt"]
        assert first_batch["phase"] == "COMPLETED" and context["added_claim_ids"] == ["CTX-001"]
        assert len(result["configuration"]["public_evidence"]["claims"]) == len(inputs) + 1
        assert context["failure_detail"]
        if mode == "invalid_claim_request_retry":
            assert context["attempts"][-1]["response"]["source_context_requests"][0]["claim_id"] == "UNKNOWN-CLAIM"
            assert all((1, "SUCCEEDED") not in statuses for statuses in observed_statuses)
        else:
            assert context["attempts"][-1]["failure_class"] == "OwnedReaderFailure"
        view = research_monitor.project_research(result, name=output.name, modified=0)
        assert view["status"] == "PARTIAL" and view["source_context"]["failure_detail"] == context["failure_detail"]
        result = resume()
        assert result["source_context"]["batches"][0] == first_batch
        assert result["source_context"]["attempts"][0] == first_attempt
        retries = [request for index, request in reader_calls if index == 1]
        assert len(retries) == 2 and all(request["prompt"] == frozen_prompt for request in retries)

    context = result["source_context"]
    current = result["configuration"]["public_evidence"]
    added = current["claims"][len(inputs):]
    if mode == "total_six_card_budget":
        expected_quotes, expected_readers = [quote for group in groups[:2] for quote in group], [0, 1]
    elif mode in {"total_character_budget", "repeated_same_file_request", "legacy_resume"}:
        expected_quotes, expected_readers = groups[0], [0]
    elif mode in {"invalid_claim_request_retry", "active_provider_retry"}:
        expected_quotes, expected_readers = [quote for group in groups for quote in group], [0, 1, 1]
    else:
        expected_quotes = [quote for group in groups[:3] for quote in group]
        expected_readers = list(range(min(3, len(groups))))
    expected_ids = [f"CTX-{index:03d}" for index in range(1, len(expected_quotes) + 1)]
    assert [index for index, _ in reader_calls] == expected_readers
    assert [claim["verbatim_quote"] for claim in added] == expected_quotes
    assert [claim["claim_id"] for claim in added] == context["added_claim_ids"] == expected_ids
    assert current["claims"][:len(inputs)] == evidence["claims"]
    assert current["research_question"] == evidence["research_question"]
    for claim in added:
        locator = claim["source_locator"]
        assert text[locator["char_start"]:locator["char_end"]] == claim["verbatim_quote"]
        assert claim["dependency_cluster_id"] == "CLUSTER-paper"
        assert claim["source_document"] == source_document
    assert sum(len(match["quote"]) for match in context["matches"]) <= 24000
    assert len(added) <= 6 and len(current["claims"]) <= 128
    if not legacy:
        assert context["version"] == 2 and context["limits"]["reading_batches"] == 3
        batches = context["batches"]
        assert [batch["batch_index"] for batch in batches] == list(range(len(batches)))
        assert len(batches) <= 3
        for batch in batches:
            assert batch["phase"] == "COMPLETED"
            assert batch["request_indices"] == [batch["batch_index"]]
            assert context["requests"][batch["request_indices"][0]] == context_request(queries[batch["batch_index"]])
            expected_matches = groups[batch["batch_index"]]
            if mode == "total_character_budget" and batch["batch_index"] == 1:
                expected_matches = []
            assert [context["matches"][index]["quote"] for index in batch["match_indices"]] == expected_matches
            row = next(row for row in context["search_results"]
                       if row["request_index"] == batch["request_indices"][0])
            assert row["match_indices"] == batch["match_indices"]
        assert [claim_id for batch in batches for claim_id in batch.get("added_claim_ids", [])] == expected_ids
    if mode in {"reformulate_no_match", "no_additions_after_reflection"}:
        assert context["search_results"][0]["total_matches"] == 0
        assert context["batches"][0]["match_indices"] == []
        assert context["batches"][0]["added_claim_ids"] == []
        assert context["stop_reason"] == "NO_FOLLOWUP"
    if mode == "repeated_same_file_request":
        assert context["stop_reason"] == "REPEATED_REQUESTS"
    elif mode == "total_six_card_budget":
        assert context["stop_reason"] == "ADDITION_BUDGET"
        assert len(context["batches"]) == 2
        assert context["pending_requests"] == [context_request(queries[-1])]
    elif mode == "total_character_budget":
        assert context["stop_reason"] == "CONTEXT_BUDGET"
        assert any(row["omitted_by_budget"] for row in context["search_results"])
    elif mode == "reading_batch_budget":
        assert context["stop_reason"] == "READING_BUDGET"
        assert context["pending_requests"] == [context_request(queries[-1])]
        assert queries[-1] not in [row["query"] for row in context["search_results"]]
        assert context["batches"][-1]["unresolved"] == [unresolved]
        assert context["attempts"][-1]["response"]["source_context_requests"] == [context_request(queries[-1])]
        assert unresolved in render_literature_report(result)

    if expected_ids:
        assert result["status"] == "COMPLETED" and context["phase"] == "READY"
        assert len(council_calls) == 4
        assert result["configuration"]["continuation"]["evidence_changes"] == {
            "added": expected_ids, "changed": [], "removed": [],
        }
        assert [record["generation"] for record in result["rounds"]] == [parent["generation"] + 1]
        proposals = [json.loads(request["prompt"]) for request in council_calls
                     if "mechanism" in request["output_schema"]["properties"]]
        assert {prompt["lane"] for prompt in proposals} == {"codex", "claude"}
        for prompt in proposals:
            assert prompt["public_evidence"] == current
            assert prompt["evidence_update"]["added"] == expected_ids
            assert prompt["evidence_update"]["feedback_context"] == "PRIOR_EVIDENCE"
    else:
        assert result["status"] == context["phase"] == "NO_NEW_EVIDENCE"
        assert council_calls == [] and result["rounds"] == [] and result["population"] == []
        assert current == evidence
    view = research_monitor.project_research(result, name=output.name, modified=0)
    assert view["source_context"] is not None and "prompt" not in view["source_context"]
    assert all("response" not in attempt for attempt in view["source_context"]["attempts"])
    assert all("prompt" not in batch for batch in view["source_context"].get("batches", []))
    if not expected_ids:
        assert view["steps"] == []
    assert result["provider_calls"] == len(reader_calls) + len(council_calls)
    assert result["scientific_promotion"] is False and result["new_empirical_data"] is False
    assert all(evaluation["status"] == "UNASSESSED" for evaluation in result["evaluations"].values())
    assert source == source_before
    assert parent_file.read_bytes() == parent_bytes and parent_file.with_suffix(".md").read_bytes() == report_bytes
    assert paper.read_bytes() == raw_before
    assert json.loads(output.read_text(encoding="utf-8")) == result
