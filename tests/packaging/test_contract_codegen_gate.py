"""The cross-language contract generator must be run, and its state declared.

`packages/contracts/codegen/generate.py` owns the canonical TypeScript,
JavaScript, Python, and UI contract projections. The adjacent
`web/src/generated/ui-client/` subtree belongs to the route-client generator and
is now explicitly excluded from this generator's inventory. This gate proves
the projections are current, the foreign subtree is not claimed, and the
generator's own verdict and process exit code are both successful.
"""

from __future__ import annotations

import json
import subprocess
import sys

import pytest

from epistemic_foundry.contracts import repo_root

GENERATOR = "packages/contracts/codegen/generate.py"

FOREIGN_OUTPUT = {
    "web/src/generated/ui-client/index.d.ts",
    "web/src/generated/ui-client/index.mjs",
    "web/src/generated/ui-client/route-manifest.json",
}


def _check() -> dict:
    result = subprocess.run(
        [sys.executable, "-B", GENERATOR, "--check"],
        cwd=repo_root(),
        capture_output=True,
        text=True,
    )
    try:
        report = json.loads(result.stdout)
        report["_exit_code"] = result.returncode
        return report
    except json.JSONDecodeError:  # pragma: no cover - generator broke
        pytest.fail(f"generator produced no JSON report: {result.stdout[:400]}")


def test_no_generated_projection_is_stale() -> None:
    """The failure that ships a wrong digest to consumers."""
    failures = _check().get("failures") or []
    stale = sorted(item for item in failures if item.startswith("stale generated file"))
    assert not stale, (
        "cross-language contract projections no longer match the schemas they "
        f"were generated from; run `python {GENERATOR} --write`: {stale}"
    )


def test_foreign_generated_subtree_is_not_claimed_by_contract_generator() -> None:
    failures = _check().get("failures") or []
    assert not [
        item for item in failures if item.startswith("unexpected generated file")
    ]
    assert all((repo_root() / path).is_file() for path in FOREIGN_OUTPUT)


def test_the_generators_own_verdict_and_exit_code_pass() -> None:
    report = _check()
    assert report["status"] == "PASS"
    assert report["_exit_code"] == 0
    assert report.get("failures") == []
