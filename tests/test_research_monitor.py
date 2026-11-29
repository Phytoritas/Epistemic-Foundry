import json
import threading
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import urlopen

import pytest

from epistemic_foundry.adapters.v4_t05.research_monitor import create_server


def test_monitor_preserves_single_proposal_lifecycle_without_inventing_council(tmp_path, monkeypatch):
    from copy import deepcopy
    from epistemic_foundry.adapters.v4_t05 import research_monitor as monitor

    state = {
        "status": "RUNNING", "model_id": "gpt-exact", "generation": 3,
        "started_at_utc": "2026-09-05T04:57:10+00:00", "parent_proposal": "parent.json",
        "purpose": "One proposal, not a full council.",
        "prompt": {"generation": 3, "lane": "codex", "parents": [{"mechanism": "parent"}],
                   "public_evidence": {"research_question": "Sugar and stomata?",
                                       "claims": [{"claim_id": "P1", "statement": "Observed"}]}},
    }
    path = tmp_path / "proposal.json"
    path.write_text(json.dumps(state), encoding="utf-8")
    files = monitor.ResearchFiles(tmp_path)
    monkeypatch.setattr(monitor, "process_state", lambda pid: "UNKNOWN")
    view = files.read(path.name)
    assert len(files.listing()) == 1
    assert view["document_kind"] == "single_proposal"
    assert view["models"] == {"codex": "gpt-exact"}
    assert view["completed_generations"] == view["generations"] == 0
    assert len(view["steps"]) == 1
    assert view["steps"][0]["id"] == "g3:proposal:codex"
    assert view["steps"][0]["status"] == "UNKNOWN"
    assert view["steps"][0]["content"] is None
    assert json.loads(path.read_text(encoding="utf-8")) == state

    for live, expected in (("ALIVE", "RUNNING"), ("STOPPED", "STALLED")):
        monkeypatch.setattr(monitor, "process_state", lambda pid, live=live: live)
        assert files.read(path.name)["steps"][0]["status"] == expected

    state.update(status="FAILED", failure_code="PROVIDER_STREAM_INCOMPLETE", failure_detail="stream ended")
    path.write_text(json.dumps(state), encoding="utf-8")
    failed = files.read(path.name)["steps"][0]
    assert failed["status"] == "FAILED" and failed["content"] is None
    assert failed["attempts"][0]["failure_class"] == "PROVIDER_STREAM_INCOMPLETE"

    response = {"mechanism": "Conditional supply", "predictions": ["P"], "evidence_links": ["P1"]}
    state.update(status="SUCCEEDED", response=response, elapsed_seconds=205.453)
    path.write_text(json.dumps(state), encoding="utf-8")
    complete = files.read(path.name)
    assert complete["status"] == "COMPLETED"
    assert complete["steps"][0]["status"] == "DONE"
    assert complete["steps"][0]["content"] == response
    assert complete["claims"][0]["claim_id"] == "P1"
    assert complete["parent_proposal"] == "parent.json"
    complete["steps"][0]["content"]["mechanism"] = "changed in browser projection"
    assert files.read(path.name)["steps"][0]["content"] == response
    assert json.loads(path.read_text(encoding="utf-8")) == state

    review = deepcopy(state)
    review["prompt"].pop("parents")
    review["prompt"]["other_lane_brief"] = response
    (tmp_path / "review.json").write_text(json.dumps(review), encoding="utf-8")
    assert [row["name"] for row in files.listing()] == [path.name]


def test_monitor_reads_live_research_and_refuses_outside_files(tmp_path):
    root = tmp_path / "runs"
    root.mkdir()
    document = {"format": "literature-research-v1", "configuration": {
        "run_id": "test", "generations": 2, "lanes": {"codex": {"model_id": "a"}, "claude": {"model_id": "b"}},
        "public_evidence": {"research_question": "<script>not executable</script>", "claims": [{"claim_id": "C1", "verbatim_quote": "A reported observation."}]}},
        "status": "RUNNING", "rounds": [], "provider_calls": 1, "interpretation": "Retrospective only",
        "activity": {"0:PROPOSALS:codex": {"generation": 0, "phase": "PROPOSALS", "lane": "codex", "status": "RUNNING"}}}
    path = root / "study.json"
    path.write_text(json.dumps(document), encoding="utf-8")
    (tmp_path / "private.json").write_text(json.dumps(document), encoding="utf-8")
    assets = Path(__file__).resolve().parents[1] / "plugins/epistemic-foundry/ui"
    server = create_server(runs_root=root, assets_root=assets, port=0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{server.server_port}"
    try:
        with urlopen(base) as response:
            assert b"/app.js" in response.read()
            assert "frame-ancestors 'none'" in response.headers["Content-Security-Policy"]
        with urlopen(base + "/api/runs") as response:
            listing = json.load(response)["runs"][0]
        assert listing["provider_calls"] == 1
        assert listing["case"] == "study" and listing["arm"] == "research"
        document.update(status="PARTIAL", provider_calls=2)
        path.write_text(json.dumps(document), encoding="utf-8")
        with urlopen(base + "/api/runs/study.json") as response:
            value = json.load(response)
        assert value["status"] == "PARTIAL" and value["provider_calls"] == 2
        assert value["claims"][0]["verbatim_quote"] == "A reported observation."
        # One step per generation x lane x phase; the live proposal is RUNNING or
        # UNKNOWN (no process_id recorded), never DONE.
        steps = {s["id"]: s for s in value["steps"]}
        assert len(steps) == 2 * 2 * 2
        assert steps["g0:proposal:codex"]["status"] in {"RUNNING", "UNKNOWN"}
        assert steps["g0:proposal:codex"]["content"] is None
        assert steps["g1:cross:claude"]["status"] == "PLANNED"
        with pytest.raises(HTTPError) as caught:
            urlopen(base + "/api/runs/%2E%2E/private.json")
        assert caught.value.code == 404
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
