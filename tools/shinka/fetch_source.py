"""Fetch the one approved ShinkaEvolve source commit and inventory Git blobs."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

REPOSITORY = "https://github.com/SakanaAI/ShinkaEvolve.git"
SOURCE_COMMIT = "c4568adde253cacf185be3a8412c3c2142761ebe"
PACKAGE_VERSION = "0.0.7"


def _run(*args: str, cwd: Path | None = None, text: bool = True) -> str | bytes:
    completed = subprocess.run(
        list(args),
        cwd=cwd,
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=text,
        encoding="utf-8" if text else None,
    )
    return completed.stdout


def _canonical(value: object) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")


def _inventory(source: Path) -> dict[str, object]:
    records = _run("git", "ls-files", "-s", "-z", cwd=source, text=False)
    assert isinstance(records, bytes)
    files: list[dict[str, str]] = []
    for raw in records.split(b"\0"):
        if not raw:
            continue
        metadata, raw_path = raw.split(b"\t", 1)
        mode, object_id, stage = metadata.decode("ascii").split(" ")
        if stage != "0":
            raise RuntimeError("source index contains an unresolved stage")
        path = raw_path.decode("utf-8")
        blob = _run("git", "cat-file", "blob", object_id, cwd=source, text=False)
        assert isinstance(blob, bytes)
        files.append(
            {
                "path": path,
                "git_mode": mode,
                "git_object_id": object_id,
                "sha256": f"sha256:{hashlib.sha256(blob).hexdigest()}",
            }
        )
    files.sort(key=lambda item: item["path"])
    tree = str(_run("git", "rev-parse", "HEAD^{tree}", cwd=source)).strip()
    epoch = int(str(_run("git", "show", "-s", "--format=%ct", "HEAD", cwd=source)).strip())
    source_tree_digest = f"sha256:{hashlib.sha256(_canonical(files)).hexdigest()}"
    return {
        "repository": REPOSITORY.removesuffix(".git"),
        "source_commit": SOURCE_COMMIT,
        "source_tree_object": tree,
        "source_date_epoch": epoch,
        "package_version": PACKAGE_VERSION,
        "license": "Apache-2.0",
        "source_tree_digest": source_tree_digest,
        "files": files,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--destination", type=Path, required=True)
    parser.add_argument("--inventory", type=Path, required=True)
    args = parser.parse_args()
    destination = args.destination.resolve()
    inventory_path = args.inventory.resolve()
    if destination.exists():
        raise SystemExit("destination must not already exist")
    if inventory_path.exists():
        raise SystemExit("inventory output must not already exist")
    destination.parent.mkdir(parents=True, exist_ok=True)
    inventory_path.parent.mkdir(parents=True, exist_ok=True)

    _run("git", "init", str(destination))
    _run("git", "config", "core.autocrlf", "false", cwd=destination)
    _run("git", "config", "core.eol", "lf", cwd=destination)
    _run("git", "remote", "add", "origin", REPOSITORY, cwd=destination)
    _run("git", "fetch", "--depth=1", "origin", SOURCE_COMMIT, cwd=destination)
    _run("git", "checkout", "--detach", SOURCE_COMMIT, cwd=destination)
    head = str(_run("git", "rev-parse", "HEAD", cwd=destination)).strip()
    if head != SOURCE_COMMIT:
        raise RuntimeError("fetched source does not match the approved commit")
    status = str(
        _run("git", "status", "--porcelain=v1", "--untracked-files=all", cwd=destination)
    )
    if status:
        raise RuntimeError("fetched source tree is not clean")
    version_source = (destination / "shinka" / "__init__.py").read_text("utf-8")
    match = re.search(r"^__version__\s*=\s*['\"]([^'\"]+)['\"]", version_source, re.M)
    if match is None or match.group(1) != PACKAGE_VERSION:
        raise RuntimeError("source package version does not match v0.0.7")
    inventory_path.write_bytes(_canonical(_inventory(destination)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
