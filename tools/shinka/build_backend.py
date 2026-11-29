"""Build a reproducible wheel from the approved clean ShinkaEvolve source."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import tempfile
import zipfile
from pathlib import Path

SOURCE_COMMIT = "c4568adde253cacf185be3a8412c3c2142761ebe"
PACKAGE_VERSION = "0.0.7"
PATCH_SCHEMA = "epistemic-foundry/shinka-compatibility-patch-inventory/v1"


def _canonical(value: object) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")


def _run(*args: str, cwd: Path) -> str:
    return subprocess.run(
        list(args),
        cwd=cwd,
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    ).stdout


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return f"sha256:{digest.hexdigest()}"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", type=Path, required=True)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--source-inventory", type=Path, required=True)
    parser.add_argument("--compatibility-patch-inventory", type=Path, required=True)
    parser.add_argument("--output-directory", type=Path, required=True)
    parser.add_argument("--wheel-inventory", type=Path, required=True)
    args = parser.parse_args()
    python = args.python.resolve(strict=True)
    source = args.source.resolve(strict=True)
    source_inventory = args.source_inventory.resolve(strict=True)
    patch_inventory_path = args.compatibility_patch_inventory.resolve(strict=True)
    output = args.output_directory.resolve()
    wheel_inventory = args.wheel_inventory.resolve()
    if not python.is_file():
        raise SystemExit("--python must name an executable file")
    if any(output.glob("*.whl")) or wheel_inventory.exists():
        raise SystemExit("wheel outputs must not already exist")
    head = _run("git", "rev-parse", "HEAD", cwd=source).strip()
    status = _run(
        "git", "status", "--porcelain=v1", "--untracked-files=all", cwd=source
    )
    if head != SOURCE_COMMIT or status:
        raise SystemExit("source must be the clean approved detached commit")
    inventory = json.loads(source_inventory.read_bytes())
    if (
        type(inventory) is not dict
        or inventory.get("source_commit") != SOURCE_COMMIT
        or inventory.get("package_version") != PACKAGE_VERSION
    ):
        raise SystemExit("source inventory does not match the approved source")
    patch_inventory = json.loads(patch_inventory_path.read_bytes())
    patch_unsigned = {
        key: value for key, value in patch_inventory.items() if key != "inventory_hash"
    } if type(patch_inventory) is dict else {}
    if (
        type(patch_inventory) is not dict
        or patch_inventory.get("schema") != PATCH_SCHEMA
        or patch_inventory.get("source_commit") != SOURCE_COMMIT
        or patch_inventory.get("package_version") != PACKAGE_VERSION
        or patch_inventory.get("inventory_hash")
        != f"sha256:{hashlib.sha256(_canonical(patch_unsigned)).hexdigest()}"
        or type(patch_inventory.get("patch_files")) is not list
        or len(patch_inventory["patch_files"]) != 1
        or patch_inventory["patch_files"][0].get("path")
        != "tools/shinka/compat_runner.py"
    ):
        raise SystemExit("compatibility patch inventory is not the approved layer")
    epoch = str(inventory.get("source_date_epoch"))
    if not epoch.isdigit():
        raise SystemExit("source inventory has no valid SOURCE_DATE_EPOCH")
    output.mkdir(parents=True, exist_ok=True)
    wheel_inventory.parent.mkdir(parents=True, exist_ok=True)
    environment = {
        key: value
        for key, value in os.environ.items()
        if key.upper()
        in {"SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR"}
    }
    environment.update(
        {
            "PYTHONHASHSEED": "0",
            "PYTHONUTF8": "1",
            "SOURCE_DATE_EPOCH": epoch,
            "TZ": "UTC",
        }
    )
    with tempfile.TemporaryDirectory(prefix="efoundry-shinka-wheel-") as temp_dir:
        subprocess.run(
            [
                str(python),
                "-I",
                "-m",
                "build",
                "--wheel",
                "--no-isolation",
                "--outdir",
                temp_dir,
            ],
            cwd=source,
            env=environment,
            check=True,
        )
        wheels = list(Path(temp_dir).glob("*.whl"))
        if len(wheels) != 1:
            raise RuntimeError("build did not produce exactly one wheel")
        wheel = wheels[0]
        destination = output / wheel.name
        destination.write_bytes(wheel.read_bytes())
    entries: list[dict[str, object]] = []
    metadata_version: str | None = None
    with zipfile.ZipFile(destination) as archive:
        for name in sorted(archive.namelist()):
            data = archive.read(name)
            entries.append(
                {
                    "path": name,
                    "size": len(data),
                    "sha256": f"sha256:{hashlib.sha256(data).hexdigest()}",
                }
            )
            if name.endswith(".dist-info/METADATA"):
                for line in data.decode("utf-8").splitlines():
                    if line.startswith("Version: "):
                        metadata_version = line.removeprefix("Version: ").strip()
                        break
    if metadata_version != PACKAGE_VERSION:
        raise RuntimeError("built wheel metadata does not report version 0.0.7")
    record = {
        "source_commit": SOURCE_COMMIT,
        "package_version": PACKAGE_VERSION,
        "source_inventory_digest": _sha256(source_inventory),
        "compatibility_patch_inventory_digest": _sha256(patch_inventory_path),
        "compatibility_patch_inventory_hash": patch_inventory["inventory_hash"],
        "wheel_name": destination.name,
        "wheel_digest": _sha256(destination),
        "entries": entries,
    }
    wheel_inventory.write_text(
        json.dumps(record, sort_keys=True, separators=(",", ":")),
        encoding="utf-8",
        newline="\n",
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
