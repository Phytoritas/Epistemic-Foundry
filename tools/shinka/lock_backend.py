"""Resolve a hash-locked ShinkaEvolve dependency set with an explicit uv binary."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path

SOURCE_COMMIT = "c4568adde253cacf185be3a8412c3c2142761ebe"
PACKAGE_VERSION = "0.0.7"


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return f"sha256:{digest.hexdigest()}"


def _validate_lock(text: str) -> None:
    if "-e " in text or " --editable " in text or " @ file:" in text:
        raise RuntimeError("dependency lock contains an editable or local dependency")
    logical_lines: list[str] = []
    current = ""
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        current += stripped.removesuffix("\\").strip()
        if stripped.endswith("\\"):
            current += " "
            continue
        logical_lines.append(current)
        current = ""
    if current:
        logical_lines.append(current)
    requirements = [line for line in logical_lines if not line.startswith(("--", "-f"))]
    if not requirements:
        raise RuntimeError("dependency lock is empty")
    for requirement in requirements:
        if "==" not in requirement or "--hash=sha256:" not in requirement:
            raise RuntimeError(f"unhashed or unpinned dependency: {requirement!r}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--uv", type=Path, required=True)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--metadata", type=Path, required=True)
    parser.add_argument("--python-version", default="3.11")
    args = parser.parse_args()
    uv = args.uv.resolve(strict=True)
    source = args.source.resolve(strict=True)
    output = args.output.resolve()
    metadata = args.metadata.resolve()
    if not uv.is_file():
        raise SystemExit("--uv must name an executable file")
    if output.exists() or metadata.exists():
        raise SystemExit("lock outputs must not already exist")
    pyproject = source / "pyproject.toml"
    if not pyproject.is_file():
        raise SystemExit("source pyproject.toml is missing")
    output.parent.mkdir(parents=True, exist_ok=True)
    metadata.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="efoundry-shinka-lock-") as temp_dir:
        temporary_lock = Path(temp_dir) / "requirements.lock"
        allowed = {
            "SYSTEMROOT",
            "WINDIR",
            "COMSPEC",
            "PATHEXT",
            "TEMP",
            "TMP",
            "TMPDIR",
            "SSL_CERT_FILE",
            "REQUESTS_CA_BUNDLE",
        }
        environment = {
            key: value for key, value in os.environ.items() if key.upper() in allowed
        }
        environment.update(
            {
                "PYTHONHASHSEED": "0",
                "UV_NO_PROGRESS": "1",
                "UV_LINK_MODE": "copy",
            }
        )
        subprocess.run(
            [
                str(uv),
                "pip",
                "compile",
                str(pyproject),
                "--universal",
                "--python-version",
                args.python_version,
                "--generate-hashes",
                "--no-header",
                "--output-file",
                str(temporary_lock),
            ],
            cwd=source,
            check=True,
            env=environment,
        )
        lock_text = temporary_lock.read_text("utf-8").replace("\r\n", "\n")
    _validate_lock(lock_text)
    output.write_text(lock_text, encoding="utf-8", newline="\n")
    record = {
        "source_commit": SOURCE_COMMIT,
        "package_version": PACKAGE_VERSION,
        "python_version": args.python_version,
        "resolver_executable_digest": _sha256(uv),
        "dependency_lock_digest": _sha256(output),
    }
    metadata.write_text(
        json.dumps(record, sort_keys=True, separators=(",", ":")),
        encoding="utf-8",
        newline="\n",
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
