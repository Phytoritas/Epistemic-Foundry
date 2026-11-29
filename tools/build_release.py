#!/usr/bin/env python3
"""Build and verify a deterministic Epistemic Foundry release archive.

The archive holds the repository's tracked source tree, chosen by
`release_inventory`, plus a SHA-256 `PACKAGE_MANIFEST.json` and its digest in
`MANIFEST.sha256`.  Ignored and untracked files in the working tree never
enter the archive, and the build writes nothing into the source tree:

1. copy the bundle files into a temporary staging directory;
2. validate the staged bundle with its own `tools/validate_spec_bundle.py`;
3. write the manifest and digest into the staging directory;
4. write the ZIP with fixed timestamps, so equal inputs give equal bytes;
5. extract the ZIP, compare every member with the staged bytes, and validate
   the extracted archive, manifest included, with the archived validator.

The manifest's readiness block reports specification validation only.  It does
not claim an implemented production plugin.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

# Bundle membership is decided in one place; the builder and validator both
# import it so they cannot drift apart.
from release_inventory import SELF_EXCLUDED, copy_bundle, is_git_checkout  # noqa: E402

FIXED_ZIP_TIME = (2026, 7, 26, 0, 0, 0)

PACKAGE_MANIFEST = "PACKAGE_MANIFEST.json"
MANIFEST_DIGEST = "MANIFEST.sha256"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run_validator(bundle_root: Path, report_path: Path) -> tuple[int, str, dict[str, Any]]:
    """Validate `bundle_root` with the validator it carries; nothing is written inside it."""
    environment = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    proc = subprocess.run(
        [
            sys.executable,
            str(bundle_root / "tools/validate_spec_bundle.py"),
            "--root",
            str(bundle_root),
            "--json-report",
            str(report_path),
        ],
        text=True,
        capture_output=True,
        env=environment,
    )
    report = json.loads(report_path.read_text(encoding="utf-8")) if report_path.exists() else {}
    return proc.returncode, (proc.stdout + proc.stderr).strip(), report


def write_manifest(staging: Path, members: tuple[str, ...], validation: dict[str, Any]) -> dict[str, Any]:
    audit = validation.get("audit_288")
    audit_total = sum(audit.get(key, 0) for key in ("PASS", "CONDITIONAL", "FAIL")) if isinstance(audit, dict) else None
    entries = [
        {"path": rel, "bytes": (staging / rel).stat().st_size, "sha256": sha256_file(staging / rel)}
        for rel in members
    ]
    manifest = {
        "package_name": "Epistemic Foundry",
        "package_version": (staging / "VERSION").read_text(encoding="utf-8").strip(),
        "architecture_name": "Epistemic Foundry",
        "scope": "tracked_source_tree_with_specification_bundle",
        "readiness": {
            "specification_validation": validation.get("summary", {}).get("status", "UNKNOWN"),
            "plugin_blueprint": "REFERENCE_BLUEPRINT_NOT_IMPLEMENTED",
            "architecture_freeze": "CONDITIONAL_PASS",
            "production_implementation": "NOT_CLAIMED",
        },
        "counts": {
            "manifested_files": len(entries),
            "schemas": validation.get("schemas", {}).get("count"),
            "examples_json": validation.get("schemas", {}).get("examples"),
            "workflows": validation.get("workflows", {}).get("count"),
            "workflow_nodes": validation.get("workflows", {}).get("total_nodes"),
            "prompts": validation.get("text_and_adapters", {}).get("prompts"),
            "work_packages": validation.get("development", {}).get("work_packages"),
            "invariants": validation.get("development", {}).get("invariants"),
            "plugin_skills": validation.get("plugin_blueprint", {}).get("skills"),
            "plugin_hook_bundles": validation.get("plugin_blueprint", {}).get("hook_bundles"),
            "audit_lenses": audit_total,
        },
        "audit_288": audit,
        "manifest_algorithm": "SHA-256 over final file bytes before manifest creation",
        "excluded_from_recursive_manifest": sorted(SELF_EXCLUDED),
        "files": entries,
    }
    manifest_path = staging / PACKAGE_MANIFEST
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (staging / MANIFEST_DIGEST).write_text(f"{sha256_file(manifest_path)}  {PACKAGE_MANIFEST}\n", encoding="utf-8")
    return manifest


def archive_members(members: tuple[str, ...]) -> list[str]:
    """Bundle files plus the two manifest files the bundle inventory excludes."""
    return sorted([*members, PACKAGE_MANIFEST, MANIFEST_DIGEST])


def create_zip(staging: Path, output: Path, prefix: str, names: list[str]) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    output.unlink(missing_ok=True)
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for rel in names:
            path = staging / rel
            info = zipfile.ZipInfo(f"{prefix}/{rel}", date_time=FIXED_ZIP_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = (0o755 if path.stat().st_mode & 0o111 else 0o644) << 16
            archive.writestr(info, path.read_bytes())


def unsafe_zip_name(name: str) -> bool:
    p = PurePosixPath(name)
    return p.is_absolute() or ".." in p.parts or "\\" in name or not name


def verify_zip(staging: Path, output: Path, prefix: str, names: list[str], scratch: Path) -> dict[str, Any]:
    expected = {f"{prefix}/{rel}": sha256_file(staging / rel) for rel in names}
    with zipfile.ZipFile(output, "r") as archive:
        entries = archive.namelist()
        crc_error = archive.testzip()
        duplicates = sorted({n for n in entries if entries.count(n) > 1})
        unsafe = sorted(n for n in entries if unsafe_zip_name(n))
        missing = sorted(set(expected) - set(entries))
        extra = sorted(set(entries) - set(expected))
        hash_mismatches = sorted(
            n for n, h in expected.items() if n in entries and hashlib.sha256(archive.read(n)).hexdigest() != h
        )
        extracted_root = scratch / "extracted"
        if not unsafe:
            archive.extractall(extracted_root)

    extraction_errors = sorted(
        rel
        for rel in names
        if not (extracted_root / prefix / rel).is_file()
        or sha256_file(extracted_root / prefix / rel) != expected[f"{prefix}/{rel}"]
    )
    code, output_text, report = run_validator(extracted_root / prefix, scratch / "archive_validation.json")
    archive_validation_errors = report.get("errors", [output_text] if code else [])

    failed = any(
        [crc_error, duplicates, unsafe, missing, extra, hash_mismatches, extraction_errors, archive_validation_errors, code]
    )
    return {
        "zip_path": str(output),
        "zip_bytes": output.stat().st_size,
        "zip_sha256": sha256_file(output),
        "entries": len(entries),
        "crc_error_entry": crc_error,
        "duplicate_entries": duplicates,
        "unsafe_entries": unsafe,
        "missing_entries": missing,
        "extra_entries": extra,
        "hash_mismatches": hash_mismatches,
        "clean_extraction_mismatches": extraction_errors,
        "archive_validation_errors": archive_validation_errors,
        "package_manifest": report.get("package_manifest"),
        "status": "FAIL" if failed else "PASS",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1], help="Git checkout to package")
    parser.add_argument("--output", type=Path, required=True, help="ZIP file to write")
    parser.add_argument("--prefix", help="top-level folder inside the ZIP (default: epistemic-foundry-<VERSION>)")
    parser.add_argument("--report", type=Path, help="also write the verification result as JSON")
    args = parser.parse_args()

    root = args.root.resolve()
    output = args.output.resolve()
    if not is_git_checkout(root):
        print(f"RELEASE BUILD: FAIL ({root} is not a Git checkout; bundle membership comes from tracked files)")
        return 2
    prefix = args.prefix or f"epistemic-foundry-{(root / 'VERSION').read_text(encoding='utf-8').strip()}"

    with tempfile.TemporaryDirectory(prefix="efoundry-release-") as temp:
        scratch = Path(temp)
        staging = scratch / "staging"
        members = copy_bundle(root, staging)
        code, output_text, validation = run_validator(staging, scratch / "prebuild_validation.json")
        if code != 0:
            print("RELEASE BUILD: FAIL (the staged bundle does not validate)")
            print(output_text)
            return 1
        write_manifest(staging, members, validation)
        names = archive_members(members)
        create_zip(staging, output, prefix, names)
        result = verify_zip(staging, output, prefix, names, scratch)

    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())

