from __future__ import annotations

import importlib.util
import sys
import types
from pathlib import Path

import pytest


def _runner_module():
    path = Path(__file__).resolve().parents[1] / "tools" / "shinka" / "compat_runner.py"
    spec = importlib.util.spec_from_file_location("test_foundry_compat_runner", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _install_fake_edit(monkeypatch: pytest.MonkeyPatch, evolved: str) -> None:
    shinka = types.ModuleType("shinka")
    edit = types.ModuleType("shinka.edit")

    def apply(_patch_text, *, original_str, language, verbose):
        assert original_str
        assert language == "python"
        assert verbose is False
        return evolved, 1, None, None, None, None

    edit.apply_diff_patch = apply
    edit.apply_full_patch = apply
    shinka.edit = edit
    monkeypatch.setitem(sys.modules, "shinka", shinka)
    monkeypatch.setitem(sys.modules, "shinka.edit", edit)


def _target() -> dict:
    return {
        "language": "python",
        "patch_type": "diff",
        "evolve_block": {
            "start_marker": "# EVOLVE-BLOCK-START",
            "end_marker": "# EVOLVE-BLOCK-END",
        },
    }


def test_compat_runner_restores_only_upstream_terminal_newline_normalization(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runner = _runner_module()
    source = (
        "header\n# EVOLVE-BLOCK-START\nold()\n"
        "# EVOLVE-BLOCK-END\nfooter()"
    )
    evolved = (
        "header\n# EVOLVE-BLOCK-START\nnew()\n"
        "# EVOLVE-BLOCK-END\nfooter()\n"
    )
    _install_fake_edit(monkeypatch, evolved)

    result = runner._apply_patch(_target(), source, "patch", "diff")

    assert result == (
        "header\n# EVOLVE-BLOCK-START\nnew()\n"
        "# EVOLVE-BLOCK-END\nfooter()"
    )


def test_compat_runner_rejects_any_substantive_shell_edit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    runner = _runner_module()
    source = (
        "header\n# EVOLVE-BLOCK-START\nold()\n"
        "# EVOLVE-BLOCK-END\nfooter()"
    )
    evolved = (
        "header\n# EVOLVE-BLOCK-START\nnew()\n"
        "# EVOLVE-BLOCK-END\nchanged_footer()\n"
    )
    _install_fake_edit(monkeypatch, evolved)

    with pytest.raises(
        runner.ProtocolError,
        match="changed code outside the EVOLVE-BLOCK",
    ):
        runner._apply_patch(_target(), source, "patch", "diff")
