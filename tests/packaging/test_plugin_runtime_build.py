"""Regression tests for stable plugin runtime build provenance."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import subprocess

import pytest


ROOT = Path(__file__).resolve().parents[2]
BUILDER_PATH = (
    ROOT / "plugins" / "epistemic-foundry" / "scripts" / "build-python-runtime.py"
)


def _load_builder():
    spec = importlib.util.spec_from_file_location(
        "epistemic_foundry_plugin_runtime_builder",
        BUILDER_PATH,
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _git(repository: Path, *args: str) -> str:
    completed = subprocess.run(
        ["git", *args],
        cwd=repository,
        capture_output=True,
        check=True,
        encoding="utf-8",
    )
    return completed.stdout.strip()


def _commit(repository: Path, message: str) -> str:
    _git(repository, "add", "--all")
    _git(repository, "commit", "--quiet", "--message", message)
    return _git(repository, "rev-parse", "HEAD")


def test_runtime_source_commit_ignores_generated_payload_only_commits(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    builder = _load_builder()
    repository = tmp_path / "repository"
    repository.mkdir()
    _git(repository, "init", "--quiet")
    _git(repository, "config", "user.email", "builder-test@example.invalid")
    _git(repository, "config", "user.name", "Runtime Builder Test")
    hooks = repository / ".disabled-hooks"
    hooks.mkdir()
    _git(repository, "config", "core.hooksPath", str(hooks))

    runtime_source = repository / "src" / "epistemic_foundry" / "__init__.py"
    bootstrap = (
        repository
        / "plugins"
        / "epistemic-foundry"
        / "src"
        / "python-bootstrap.py"
    )
    runner = repository / "tools" / "shinka" / "compat_runner.py"
    for path, content in (
        (runtime_source, "VERSION = '1'\n"),
        (bootstrap, "print('bootstrap')\n"),
        (runner, "print('runner')\n"),
    ):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8", newline="\n")
    source_commit = _commit(repository, "runtime source")

    generated = (
        repository
        / "plugins"
        / "epistemic-foundry"
        / "runtime"
        / "runtime-manifest.json"
    )
    generated.parent.mkdir(parents=True, exist_ok=True)
    generated.write_text("{}\n", encoding="utf-8", newline="\n")
    payload_commit = _commit(repository, "generated payload")
    assert payload_commit != source_commit

    monkeypatch.setattr(builder, "REPOSITORY_ROOT", repository)
    assert builder.runtime_source_commit() == source_commit

    runner.write_text("print('runner v2')\n", encoding="utf-8", newline="\n")
    updated_source_commit = _commit(repository, "update runtime source")
    assert builder.runtime_source_commit() == updated_source_commit


def test_runtime_source_commit_rejects_an_empty_git_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    builder = _load_builder()
    monkeypatch.setattr(builder, "_git", lambda *_args: "")

    with pytest.raises(builder.BuildError, match="runtime source closure"):
        builder.runtime_source_commit()
