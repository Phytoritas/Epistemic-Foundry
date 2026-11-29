"""Inventory the exact Foundry compatibility layer for the clean upstream wheel."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

SOURCE_COMMIT = "c4568adde253cacf185be3a8412c3c2142761ebe"
PACKAGE_VERSION = "0.0.7"
SCHEMA = "epistemic-foundry/shinka-compatibility-patch-inventory/v1"
RUNNER_PATH = "tools/shinka/compat_runner.py"


def _canonical(value: object) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return f"sha256:{digest.hexdigest()}"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repository-root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    repository_root = args.repository_root.resolve(strict=True)
    output = args.output.resolve()
    runner = (repository_root / RUNNER_PATH).resolve(strict=True)
    if runner.parent != (repository_root / "tools/shinka").resolve(strict=True):
        raise SystemExit("compatibility runner resolved outside tools/shinka")
    if output.exists():
        raise SystemExit("compatibility patch inventory output already exists")
    record: dict[str, object] = {
        "schema": SCHEMA,
        "source_commit": SOURCE_COMMIT,
        "package_version": PACKAGE_VERSION,
        "patch_files": [{"path": RUNNER_PATH, "sha256": _sha256(runner)}],
    }
    record["inventory_hash"] = f"sha256:{hashlib.sha256(_canonical(record)).hexdigest()}"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(_canonical(record))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
