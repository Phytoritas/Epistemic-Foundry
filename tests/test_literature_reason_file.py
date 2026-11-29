"""CLI branch memos become frozen continuation text, never a resume input."""

from copy import deepcopy
from functools import partial
import json

import pytest

from epistemic_foundry.adapters.v4_t05 import literature_research as research
from tests.test_literature_continuation import (
    _literature_provider,
    continuation_case as continuation_case,
)


def test_branch_reason_file_cli_freezes_memo_and_rejects_ignored_or_conflicting_inputs(
    tmp_path, monkeypatch, capsys, continuation_case,
):
    source, parent, updated, lanes, _changes = continuation_case
    source_run = tmp_path / "parent.json"
    source_run.write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
    source_bytes = source_run.read_bytes()
    paper = tmp_path / "paper.txt"
    paper_text = ""
    packet = {**deepcopy(updated), "lanes": lanes}
    for claim in packet["claims"]:
        quote = claim["statement"]
        claim["source"] = {
            "path": paper.name, "char_start": len(paper_text),
            "char_end": len(paper_text) + len(quote), "quote": quote,
        }
        paper_text += quote + "\n"
    paper.write_bytes(paper_text.encode("utf-8"))
    input_path = tmp_path / "input.json"
    input_path.write_text(json.dumps(packet, ensure_ascii=False), encoding="utf-8")
    memo_path = tmp_path / "correction memo.md"
    memo = (
        "  문헌 근거를 반영한 교정 메모\r\n\n"
        + (f"{packet['claims'][0]['claim_id']}: {packet['claims'][0]['statement']}\r\n"
           "해당 관측의 범위와 대안 설명을 유지하고 미검증 연결을 구분한다.\n\n") * 64
        + "마지막 문장의 공백도 보존한다.  \r\n"
    )
    memo_path.write_bytes(memo.encode("utf-8"))
    output = tmp_path / "branch.json"

    def arguments(target=output, packet_path=input_path):
        return [
            "--input", str(packet_path), "--source-root", str(tmp_path),
            "--output", str(target), "--generations", "2",
        ]

    branch_args = ["--from-run", str(source_run), "--parent-candidate", parent["candidate_id"]]
    requests = []
    interrupt = True

    def provider(**request):
        requests.append(deepcopy(request))
        if (interrupt and "mechanism" in request["output_schema"]["properties"]
                and request["provider"] == "anthropic_claude_cli"):
            raise RuntimeError("fixture interruption before the branch finishes")
        return _literature_provider(**request)

    monkeypatch.setattr(research, "run_literature_research",
                        partial(research.run_literature_research, provider_call=provider))
    assert research.main(arguments() + branch_args + ["--branch-reason-file", str(memo_path)]) == 10
    snapshot = json.loads(output.read_text(encoding="utf-8"))
    assert snapshot["status"] == "PARTIAL"
    continuation = deepcopy(snapshot["configuration"]["continuation"])
    assert continuation["reason"] == memo
    assert continuation["parent"]["candidate_id"] == parent["candidate_id"]
    saved_prompt = snapshot["partial_council_round"]["proposal_prompts"]["claude"]
    assert json.loads(saved_prompt)["evidence_update"]["reason"] == memo
    assert requests and all(json.loads(request["prompt"])["evidence_update"]["reason"] == memo
                            for request in requests)

    # Resume has no memo argument: changed original bytes cannot change either
    # the retried frozen prompt or later prompts derived from the saved context.
    changed_memo = "수정된 외부 파일은 저장된 분기 사유를 대체하지 않는다.\n"
    memo_path.write_bytes(changed_memo.encode("utf-8"))
    requests.clear()
    interrupt = False
    assert research.main(arguments() + ["--resume"]) == 0
    resumed = json.loads(output.read_text(encoding="utf-8"))
    assert resumed["status"] == "COMPLETED"
    assert resumed["configuration"]["continuation"] == continuation
    assert requests and all(json.loads(request["prompt"])["evidence_update"]["reason"] == memo
                            for request in requests)
    retried = [request for request in requests
               if "mechanism" in request["output_schema"]["properties"]
               and json.loads(request["prompt"])["generation"] == parent["generation"] + 1]
    assert len(retried) == 1 and retried[0]["prompt"] == saved_prompt
    assert memo_path.read_bytes() == changed_memo.encode("utf-8")
    assert source_run.read_bytes() == source_bytes
    assert paper.read_bytes() == paper_text.encode("utf-8")
    capsys.readouterr()

    def reject(argv, message):
        before = {path: path.read_bytes() for path in tmp_path.rglob("*") if path.is_file()}
        calls_before = len(requests)
        with pytest.raises(SystemExit) as error:
            research.main(argv)
        assert error.value.code == 2
        assert message in capsys.readouterr().err
        assert len(requests) == calls_before
        assert {path: path.read_bytes() for path in tmp_path.rglob("*") if path.is_file()} == before

    # Missing input deliberately makes the parsing order observable. Explicit
    # empty text is still a supplied option and must not be silently ignored.
    missing_input = tmp_path / "missing-input.json"
    forbidden_output = tmp_path / "must-not-be-created" / "ignored.json"
    for mode in ([], ["--resume"], ["--from-run", str(source_run)],
                 ["--parent-candidate", parent["candidate_id"]], ["--resume", *branch_args]):
        for reason_args in (["--branch-reason-file", str(memo_path)],
                            ["--branch-reason", ""], ["--branch-reason", "explicit correction"]):
            reject(arguments(forbidden_output, missing_input) + mode + reason_args,
                   "require --from-run and --parent-candidate for a new output")
            assert not forbidden_output.parent.exists()
    reject(arguments(forbidden_output, missing_input) + branch_args
           + ["--branch-reason", "inline", "--branch-reason-file", str(memo_path)],
           "not allowed with argument")
    assert not forbidden_output.parent.exists()

    # All output files protect the resolved memo path, including the lock.
    alias = tmp_path / "alias"
    alias.mkdir()
    for suffix in (".json", ".md", ".json.lock"):
        conflict_output = tmp_path / ("protected-" + suffix[1:].replace(".", "-") + ".json")
        protected_memo = conflict_output.with_suffix(suffix)
        protected_memo.write_bytes(b"" if suffix.endswith(".lock") else memo.encode("utf-8"))
        memo_alias = alias / ".." / protected_memo.name
        reject(arguments(conflict_output) + branch_args
               + ["--branch-reason-file", str(memo_alias)],
               "must not replace the input, sources, parent run or branch reason file")
        lock = conflict_output.with_name(conflict_output.name + ".lock")
        if lock == protected_memo:
            assert lock.read_bytes() == b""
        else:
            assert not lock.exists()
