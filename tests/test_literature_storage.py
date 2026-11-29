from contextlib import contextmanager
import json
import multiprocessing
import os
from pathlib import Path
import threading
from types import SimpleNamespace

import pytest

from epistemic_foundry.adapters.v4_t05 import literature_storage as storage


def _hold_output(path, connection):
    try:
        with storage.exclusive_output(Path(path)) as output:
            connection.send(("acquired", str(output)))
            if connection.recv() == "crash":
                os._exit(19)
    except Exception as exc:
        connection.send((type(exc).__name__, str(exc)))
    finally:
        connection.close()


@contextmanager
def _child_lock(path):
    context = multiprocessing.get_context("spawn")
    connection, child_connection = context.Pipe()
    process = context.Process(target=_hold_output, args=(str(path), child_connection))
    process.start()
    child_connection.close()
    try:
        assert connection.poll(15), "child did not report its lock attempt"
        yield process, connection, connection.recv()
    finally:
        if process.is_alive():
            process.terminate()
        process.join(15)
        connection.close()
        assert not process.is_alive(), "lock test child did not exit"
        process.close()


@pytest.mark.parametrize("use_alias", [False, True])
def test_same_output_refuses_second_process_and_resolves_alias(tmp_path, use_alias):
    output = tmp_path / "nested" / "research.json"
    contender = output.parent / "alias" / ".." / output.name if use_alias else output
    with storage.exclusive_output(output) as resolved:
        assert resolved == output.resolve()
        with _child_lock(contender) as (process, connection, result):
            assert result == ("RuntimeError", "research output is already in use")
            process.join(15)
            assert process.exitcode == 0
    assert output.with_name(output.name + ".lock").read_bytes() == b"\0"


def test_distinct_output_can_be_locked_by_second_process(tmp_path):
    other = tmp_path / "other.json"
    with storage.exclusive_output(tmp_path / "research.json"):
        with _child_lock(other) as (process, connection, result):
            assert result == ("acquired", str(other.resolve()))
            connection.send("release")
            process.join(15)
            assert process.exitcode == 0


@pytest.mark.parametrize("action, exitcode", [("release", 0), ("crash", 19)])
def test_holder_exit_releases_lock_without_removing_lockfile(tmp_path, action, exitcode):
    output = tmp_path / "research.json"
    lockfile = output.with_name(output.name + ".lock")
    with _child_lock(output) as (process, connection, result):
        assert result == ("acquired", str(output.resolve()))
        with pytest.raises(RuntimeError, match="research output is already in use"):
            with storage.exclusive_output(output):
                pytest.fail("concurrent writer entered the locked output")
        connection.send(action)
        process.join(15)
        assert process.exitcode == exitcode
    assert lockfile.read_bytes() == b"\0"
    with storage.exclusive_output(output) as resolved:
        assert resolved == output.resolve()


def test_filesystem_failure_is_not_reported_as_lock_contention(tmp_path):
    output = tmp_path / "research.json"
    output.with_name(output.name + ".lock").mkdir()
    with pytest.raises(OSError):
        with storage.exclusive_output(output):
            pytest.fail("a directory cannot be opened as the lockfile")


@pytest.mark.parametrize("value", [float("nan"), float("inf"), object()])
def test_serialization_failure_preserves_previous_outputs(tmp_path, value):
    output = tmp_path / "research.json"
    report = output.with_suffix(".md")
    output.write_bytes(b'{"previous": true}')
    report.write_bytes(b"Previous report")
    with pytest.raises((TypeError, ValueError)):
        storage.write_research_output(output, {"invalid": value}, "New report")
    assert output.read_bytes() == b'{"previous": true}'
    assert report.read_bytes() == b"Previous report"
    assert set(tmp_path.iterdir()) == {output, report}


def test_successive_writes_replace_both_outputs_without_stale_temps(tmp_path):
    output = tmp_path / "nested" / "research.json"
    source = tmp_path / "source.txt"
    source.write_bytes(b"Immutable source")
    output.parent.mkdir()
    unrelated_temp = output.parent / "research.json.tmp"
    unrelated_temp.write_bytes(b"Another owner's temporary file")
    with storage.exclusive_output(output) as resolved:
        for generation in (1, 2):
            state = {"generation": generation, "question": "관측된 반응은?", "missing": None}
            report = f"# 세대 {generation}\n"
            storage.write_research_output(resolved, state, report)
            assert json.loads(output.read_text(encoding="utf-8")) == state
            assert "관측된 반응은?" in output.read_text(encoding="utf-8")
            assert output.with_suffix(".md").read_bytes() == report.encode("utf-8")
    assert source.read_bytes() == b"Immutable source"
    assert unrelated_temp.read_bytes() == b"Another owner's temporary file"
    assert set(output.parent.iterdir()) == {
        output, output.with_suffix(".md"), output.with_name(output.name + ".lock"),
        unrelated_temp,
    }


@pytest.mark.skipif(os.name != "nt", reason="Windows reader handles deny replacement")
@pytest.mark.parametrize("locked_suffix", [".json", ".md"])
def test_atomic_write_retries_temporary_windows_reader_lock(tmp_path, monkeypatch, locked_suffix):
    output = tmp_path / "research.json"
    report = output.with_suffix(".md")
    output.write_bytes(b'{"previous": true}')
    report.write_bytes(b"Previous report")
    ready, release = threading.Event(), threading.Event()
    reader_errors = []

    def hold_reader():
        try:
            with output.with_suffix(locked_suffix).open("rb"):
                ready.set()
                assert release.wait(5), "writer did not release the reader"
        except BaseException as exc:
            reader_errors.append(exc)

    reader = threading.Thread(target=hold_reader)
    replace = storage.os.replace
    failures = []

    def observed_replace(source, destination):
        try:
            replace(source, destination)
        except OSError as exc:
            failures.append(exc)
            raise

    def release_reader(delay):
        assert 0 < delay <= 0.1
        release.set()
        reader.join(5)
        assert not reader.is_alive(), "reader did not close its handle"

    monkeypatch.setattr(storage.os, "replace", observed_replace)
    monkeypatch.setattr(storage.time, "sleep", release_reader)
    reader.start()
    try:
        assert ready.wait(5), "reader did not open the output"
        storage.write_research_output(output, {"generation": 1}, "New report")
    finally:
        release.set()
        reader.join(5)
    assert not reader.is_alive()
    assert not reader_errors
    assert len(failures) == 1 and failures[0].winerror in {5, 32, 33}
    assert json.loads(output.read_text(encoding="utf-8")) == {"generation": 1}
    assert report.read_bytes() == b"New report"
    assert set(tmp_path.iterdir()) == {output, report}


@pytest.mark.parametrize(
    "platform, winerror, attempts",
    [
        ("nt", None, 1),
        ("nt", 5, 5),
        ("nt", 32, 5),
        ("nt", 33, 5),
        ("nt", 87, 1),
        ("posix", 5, 1),
        ("posix", 32, 1),
        ("posix", 33, 1),
    ],
)
def test_failed_replace_preserves_old_json_and_cleans_owned_temp(
    tmp_path, monkeypatch, platform, winerror, attempts,
):
    output = tmp_path / "research.json"
    output.write_bytes(b'{"previous": true}')
    observed = []
    failure = PermissionError("replacement denied")
    if winerror is not None:
        failure.winerror = winerror

    def failed_replace(source, destination):
        source, destination = Path(source), Path(destination)
        assert destination == output
        assert source.parent == output.parent and source != output
        assert json.loads(source.read_text(encoding="utf-8")) == {"generation": 1}
        assert output.read_bytes() == b'{"previous": true}'
        observed.append(source)
        raise failure

    monkeypatch.setattr(storage, "os", SimpleNamespace(name=platform, replace=failed_replace))
    delays = []
    monkeypatch.setattr(storage.time, "sleep", delays.append)
    with pytest.raises(PermissionError, match="replacement denied") as raised:
        storage.write_research_output(output, {"generation": 1}, "New report")
    assert raised.value is failure
    assert len(observed) == attempts and len(set(observed)) == 1
    assert delays == [0.025] * (attempts - 1)
    assert observed and all(not path.exists() for path in observed)
    assert output.read_bytes() == b'{"previous": true}'
    assert set(tmp_path.iterdir()) == {output}
