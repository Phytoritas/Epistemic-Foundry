"""A refused snapshot and a transport that never delivered one are different.

``cmd_prepare_research_snapshot_stdin`` reads its request through the private
bounded JSON reader, which raises ``_InternalJsonInputError`` with one fixed
code per reason. That class subclasses ``ValueError``, and the command's
content handler catches ``ValueError``. The consequence was that a stdin read
failure -- where no request was ever obtained and nothing is known about the
caller's paper-curation material -- was answered with
``RESEARCH_SNAPSHOT_INVALID``, the verdict that the material itself was
refused. The installed CLI maps that verdict to
``EVOLUTION_SETUP_INPUT_INVALID`` and exit 72, so an operator was told to fix a
brief, evidence set or seed genome that had never been read.

These tests hold the split in both directions. Widening the transport branch to
swallow malformed or misshapen input would be the mirror-image defect: real bad
data would be reported as a broken install and never corrected.
"""

from __future__ import annotations

import argparse
import importlib
import io
import json
import sys
from typing import Any

import pytest

# ``epistemic_foundry.cli`` re-exports an entry-point function also named
# ``main``, which shadows the submodule for both `from ... import main` and
# `import ....main as ...`. Resolve the module itself.
cli_main = importlib.import_module("epistemic_foundry.cli.main")


class _CapturedStdout:
    """Minimal stand-in exposing the ``buffer`` the command writes through."""

    def __init__(self) -> None:
        self.buffer = io.BytesIO()

    def value(self) -> dict[str, Any]:
        return json.loads(self.buffer.getvalue().decode("utf-8"))


class _FailingStdinBuffer:
    def read(self, *_args: object) -> bytes:
        raise OSError("stdin is unavailable")


def _drive(monkeypatch: pytest.MonkeyPatch, buffer: object) -> dict[str, Any]:
    stdin = type("_Stdin", (), {"buffer": buffer})()
    captured = _CapturedStdout()
    monkeypatch.setattr(sys, "stdin", stdin)
    monkeypatch.setattr(sys, "stdout", captured)
    outcome = cli_main.cmd_prepare_research_snapshot_stdin(argparse.Namespace())
    assert outcome is cli_main.ExitStatus.FAIL
    return captured.value()


def test_a_failed_stdin_read_reports_the_transport(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """No request was read, so the research material cannot have been refused."""
    result = _drive(monkeypatch, _FailingStdinBuffer())
    assert result["error_code"] == "VALIDATION_INTERNAL_ERROR"
    assert result["ok"] is False


@pytest.mark.parametrize(
    ("label", "payload"),
    [
        ("not JSON at all", b"{not json"),
        ("valid JSON of the wrong shape", b"{}"),
        ("a JSON root that is not an object", b"[]"),
        ("bytes that are not UTF-8", b"\xff\xfe\x00"),
    ],
)
def test_material_the_command_actually_read_stays_a_refusal(
    monkeypatch: pytest.MonkeyPatch, label: str, payload: bytes
) -> None:
    """Every one of these is a statement about the caller's bytes."""
    result = _drive(monkeypatch, io.BytesIO(payload))
    assert result["error_code"] == "RESEARCH_SNAPSHOT_INVALID", label
    assert result["ok"] is False
