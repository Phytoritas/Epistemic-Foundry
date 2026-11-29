"""Create an isolated Shinka backend venv and its hash-bound runtime manifest."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import tempfile
import venv
from pathlib import Path

SOURCE_COMMIT = "c4568adde253cacf185be3a8412c3c2142761ebe"
PACKAGE_VERSION = "0.0.7"
PROTOCOL = "foundry-shinka-bridge-v1"
PATCH_SCHEMA = "epistemic-foundry/shinka-compatibility-patch-inventory/v1"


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


def _venv_python(root: Path) -> Path:
    return root / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def _install_environment() -> dict[str, str]:
    allowed = {
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "TEMP",
        "TMP",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "SSL_CERT_FILE",
        "REQUESTS_CA_BUNDLE",
        "PIP_INDEX_URL",
        "PIP_EXTRA_INDEX_URL",
        "PIP_CERT",
    }
    result = {key: value for key, value in os.environ.items() if key.upper() in allowed}
    result.update(
        {
            "PYTHONHASHSEED": "0",
            "PYTHONNOUSERSITE": "1",
            "PYTHONUTF8": "1",
            "PIP_DISABLE_PIP_VERSION_CHECK": "1",
            "PIP_NO_INPUT": "1",
        }
    )
    return result


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--bootstrap-python", type=Path, required=True)
    parser.add_argument("--runtime-directory", type=Path, required=True)
    parser.add_argument("--wheel", type=Path, required=True)
    parser.add_argument("--wheel-inventory", type=Path, required=True)
    parser.add_argument("--dependency-lock", type=Path, required=True)
    parser.add_argument("--source-inventory", type=Path, required=True)
    parser.add_argument("--compatibility-runner", type=Path, required=True)
    parser.add_argument("--compatibility-patch-inventory", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--sandbox-profile-id", default="SP-SHINKA-S05-LOCAL")
    args = parser.parse_args()
    bootstrap = args.bootstrap_python.resolve(strict=True)
    runtime = args.runtime_directory.resolve()
    wheel = args.wheel.resolve(strict=True)
    wheel_inventory_path = args.wheel_inventory.resolve(strict=True)
    lock = args.dependency_lock.resolve(strict=True)
    inventory_path = args.source_inventory.resolve(strict=True)
    runner = args.compatibility_runner.resolve(strict=True)
    patch_inventory_path = args.compatibility_patch_inventory.resolve(strict=True)
    manifest_path = args.manifest.resolve()
    if runtime.exists() or manifest_path.exists():
        raise SystemExit("runtime and manifest outputs must not already exist")
    inventory = json.loads(inventory_path.read_bytes())
    if (
        type(inventory) is not dict
        or inventory.get("source_commit") != SOURCE_COMMIT
        or inventory.get("package_version") != PACKAGE_VERSION
    ):
        raise SystemExit("source inventory does not match the approved source")
    if "shinka_evolve_0.0.7" not in wheel.name.replace("-", "_"):
        raise SystemExit("wheel filename does not identify shinka-evolve 0.0.7")
    patch_inventory = json.loads(patch_inventory_path.read_bytes())
    patch_unsigned = {
        key: value for key, value in patch_inventory.items() if key != "inventory_hash"
    } if type(patch_inventory) is dict else {}
    expected_runner = [{"path": "tools/shinka/compat_runner.py", "sha256": _sha256(runner)}]
    if (
        type(patch_inventory) is not dict
        or patch_inventory.get("schema") != PATCH_SCHEMA
        or patch_inventory.get("source_commit") != SOURCE_COMMIT
        or patch_inventory.get("package_version") != PACKAGE_VERSION
        or patch_inventory.get("inventory_hash")
        != f"sha256:{hashlib.sha256(_canonical(patch_unsigned)).hexdigest()}"
        or patch_inventory.get("patch_files") != expected_runner
    ):
        raise SystemExit("compatibility patch inventory does not bind the runner")
    wheel_inventory = json.loads(wheel_inventory_path.read_bytes())
    if (
        type(wheel_inventory) is not dict
        or wheel_inventory.get("source_commit") != SOURCE_COMMIT
        or wheel_inventory.get("package_version") != PACKAGE_VERSION
        or wheel_inventory.get("wheel_name") != wheel.name
        or wheel_inventory.get("wheel_digest") != _sha256(wheel)
        or wheel_inventory.get("source_inventory_digest") != _sha256(inventory_path)
        or wheel_inventory.get("compatibility_patch_inventory_digest")
        != _sha256(patch_inventory_path)
        or wheel_inventory.get("compatibility_patch_inventory_hash")
        != patch_inventory["inventory_hash"]
    ):
        raise SystemExit("wheel inventory does not bind clean source and compatibility layer")
    runtime.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix=".efoundry-shinka-runtime-", dir=runtime.parent
    ) as temporary_parent:
        temporary_runtime = Path(temporary_parent) / "venv"
        subprocess.run(
            [str(bootstrap), "-I", "-m", "venv", "--copies", str(temporary_runtime)],
            check=True,
            env=_install_environment(),
        )
        python = _venv_python(temporary_runtime)
        subprocess.run(
            [
                str(python),
                "-I",
                "-m",
                "pip",
                "install",
                "--require-hashes",
                "--no-deps",
                "-r",
                str(lock),
            ],
            check=True,
            env=_install_environment(),
        )
        subprocess.run(
            [
                str(python),
                "-I",
                "-m",
                "pip",
                "install",
                "--no-deps",
                str(wheel),
            ],
            check=True,
            env=_install_environment(),
        )
        version = subprocess.run(
            [
                str(python),
                "-I",
                "-c",
                "import shinka; print(shinka.__version__, end='')",
            ],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            env=_install_environment(),
        ).stdout
        if version != PACKAGE_VERSION:
            raise RuntimeError("isolated runtime did not import ShinkaEvolve v0.0.7")
        os.replace(temporary_runtime, runtime)

    python = _venv_python(runtime).resolve(strict=True)
    artifacts = {
        "python_executable_digest": _sha256(python),
        "compatibility_runner_digest": _sha256(runner),
        "wheel_digest": _sha256(wheel),
        "wheel_inventory_digest": _sha256(wheel_inventory_path),
        "dependency_lock_digest": _sha256(lock),
        "source_inventory_digest": _sha256(inventory_path),
        "compatibility_patch_inventory_digest": _sha256(patch_inventory_path),
    }
    identity = hashlib.sha256(_canonical(artifacts)).hexdigest()[:24]
    manifest: dict[str, object] = {
        "backend_manifest_id": f"SBM-SHINKA-{identity}",
        "backend_name": "ShinkaEvolve",
        "source_repository": "https://github.com/SakanaAI/ShinkaEvolve",
        "source_revision": SOURCE_COMMIT,
        "package_version": PACKAGE_VERSION,
        "license": "Apache-2.0",
        "supported_candidate_types": [
            "executable_analysis_pipeline",
            "executable_benchmark",
            "executable_simulation",
            "executable_solver",
        ],
        "enabled_features": [
            "foundry_admission_callback",
            "foundry_model_provider_callback",
            "foundry_s05_scheduler_bridge",
            "generation_quiesce_state_export",
            "shinka_evolve_block_editing",
            "shinka_prompt_sampler",
            "shinka_program_database",
            "shinka_archive_island_maintenance",
            "shinka_fixed_route_bandit",
            "sqlite_checkpoint_snapshot",
        ],
        "disabled_features": [
            "direct_evaluator_execution",
            "hidden_holdout_access",
            "prompt_coevolution",
            "scientific_promotion_authority",
            "unsealed_provider_fallback",
        ],
        "sandbox_profile_id": args.sandbox_profile_id,
        "adapter_version": "4.0.0",
        "bridge_protocol": PROTOCOL,
        "runtime_artifacts": artifacts,
    }
    manifest["manifest_hash"] = f"sha256:{hashlib.sha256(_canonical(manifest)).hexdigest()}"
    manifest_path.write_bytes(_canonical(manifest))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
