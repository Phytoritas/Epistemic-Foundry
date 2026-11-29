"""Run-scoped installed bindings for S05 execution and Q05 verification.

The installed CLI owns no execution authority.  It may only reopen an exact,
hash-pinned local configuration that is already bound to the qualified run.
Candidate implementations admitted during that process live in a durable,
content-addressed run journal; concealed holdout bytes live in a separate
local store and are consumed only by Q05's atomic verifier operation.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

import base64
import hashlib
import json
import os
import subprocess
import threading
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from ...domain.evolution_hashing import canonical_json
from ...domain.hashing import is_schema_digest, sha256_hex
from ...evaluation.v4_q05 import (
    INSTALLED_VERIFIER_PRINCIPAL_ID,
    INSTALLED_VERIFIER_PRINCIPAL_TYPE,
    evaluate_hidden,
)
from ...evaluation.v4_q05.holdout_resolver import validate_verifier_binding
from ...security.container_executor import CandidateContainerRefused
from ...security.concealed_material import (
    ConcealedMaterialViolation,
    MAX_FORBIDDEN_MATERIAL_BYTE_VALUE_BYTES,
    MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES,
    MAX_FORBIDDEN_MATERIAL_VALUE_BYTES,
    MAX_FORBIDDEN_MATERIAL_VALUES,
    MIN_FORBIDDEN_MATERIAL_TOKEN_BYTES,
    assert_no_hidden_material as _assert_no_hidden_material,
    concealed_material_guard as _concealed_material_guard,
)
from ...security.owned_process import (
    OwnedProcessError,
    owned_popen,
    quiesce_owned_process,
)
from .container_port import create_phase1_candidate_container_port
from .execution_target_contract import IMPLEMENTATION_ARTIFACT_PATH

LOCAL_PORTS_CONFIG_ENV = "EFOUNDRY_EVOLUTION_LOCAL_PORTS_CONFIG"
LOCAL_PORTS_CONFIG_HASH_ENV = "EFOUNDRY_EVOLUTION_LOCAL_PORTS_SHA256"
LOCAL_PORTS_CONFIG_VERSION = "LOCAL_RUN_PORTS_V3"
_PREVIOUS_LOCAL_PORTS_CONFIG_VERSION = "LOCAL_RUN_PORTS_V2"
_LEGACY_LOCAL_PORTS_CONFIG_VERSION = "LOCAL_RUN_PORTS_V1"
MAX_LOCAL_CONFIG_BYTES = 1024 * 1024
MAX_CONCEALED_INDEX_BYTES = 8 * 1024 * 1024
MAX_PUBLIC_EVALUATOR_MATERIAL_BYTES = 8 * 1024 * 1024

_CONFIG_FIELDS_V1 = frozenset(
    {
        "candidate_execution",
        "evolution_run_id",
        "generation_limit",
        "hidden_evaluation",
        "schema_version",
        "spec_hash",
        "workspace_id",
    }
)
_CONFIG_FIELDS = frozenset((*_CONFIG_FIELDS_V1, "public_evaluation"))
_EXECUTION_FIELDS = frozenset(
    {
        "admission_store_root",
        "candidate_artifact_byte_cap",
        "execution_authority_id",
        "execution_authority_path",
        "execution_authority_sha256",
        "output_byte_cap",
        "runtime_executable",
        "runtime_parent",
        "runtime_sha256",
        "stdin_byte_cap",
        "trusted_host_cwd",
    }
)
_HIDDEN_FIELDS = frozenset(
    {
        "concealed_store_index_path",
        "concealed_store_index_sha256",
        "concealed_store_root",
        "input_byte_cap",
        "output_byte_cap",
        "timeout_seconds",
        "verifier_cwd",
        "verifier_program_path",
        "verifier_program_sha256",
        "verifier_runtime_executable",
        "verifier_runtime_sha256",
    }
)
_PUBLIC_EVALUATION_FIELDS_V2 = frozenset(
    {
        "evaluator_cwd",
        "evaluator_program_path",
        "evaluator_program_sha256",
        "evaluator_runtime_executable",
        "evaluator_runtime_sha256",
        "input_byte_cap",
        "output_byte_cap",
        "timeout_seconds",
    }
)
_PUBLIC_EVALUATION_FIELDS = frozenset(
    (*_PUBLIC_EVALUATION_FIELDS_V2, "material_files")
)
_PUBLIC_MATERIAL_FILE_FIELDS = frozenset({"path", "sha256"})
_PUBLIC_MATERIAL_HASH_FIELDS = {
    "data_contract": "data_contract_hash",
    "dependency_lock": "dependency_lock_hash",
    "environment": "environment_digest",
    "metric_contract": "metric_contract_hash",
    "policy_bundle": "policy_bundle_hash",
}
_INDEX_FIELDS = frozenset({"entries", "schema_version"})
_INDEX_ENTRY_FIELDS = frozenset({"content_hash", "relative_path"})
_INDEX_VERSION = "CONCEALED_STORE_INDEX_V1"
_ADMISSION_VERSION = "LOCAL_CANDIDATE_ADMISSION_V1"
_ADMISSION_FIELDS = frozenset(
    {
        WireToken.LOWER_CANDIDATE.value,
        "candidate_artifact_id",
        "candidate_content_hash",
        "evolution_run_id",
        "lineage",
        "schema_version",
        "spec_hash",
    }
)
_AUTHORITY_BINDING_FIELDS = frozenset(
    {"authority_id", "evaluator_bundle_id", "holdout_manifest_id"}
)
_HOLDOUT_HANDLE_FIELDS = (
    "hidden_partition_handles",
    "ood_partition_handles",
    "adversarial_partition_handles",
)
_PUBLIC_CANDIDATE_RECORD_FIELDS = frozenset(
    {"candidate_artifact_id", "files", "reachable_resource_ids"}
)
_PUBLIC_CANDIDATE_FILE_FIELDS = frozenset({"bytes", "path"})
_CANDIDATE_GENOME_IDENTITIES = (
    ("genome_id", "HG"),
    ("experiment_genome_id", "EG"),
    ("challenge_genome_id", "CG"),
)
_VERIFIER_PUBLIC_BINDING_FIELDS = (
    "candidate_id",
    "candidate_artifact_id",
    "candidate_output_artifact_id",
    "candidate_output_artifact_hash",
    "public_evaluation_artifact_id",
    "public_evaluation_artifact_hash",
    "evaluator_bundle_id",
    "evaluator_bundle_hash",
    "fitness_vector_id",
    "fitness_vector_hash",
)


class LocalPortConfigurationError(RuntimeError):
    """A run-scoped local port prerequisite is absent or no longer exact."""


@dataclass(frozen=True, slots=True)
class LocalRunPorts:
    """The run-scoped capabilities the installed coordinator may receive."""

    admit_candidate: Callable[[Mapping[str, Any]], dict[str, Any]] | None
    execute_candidate_container: Callable[..., dict[str, Any]] | None
    evaluate_public: Callable[[Mapping[str, Any]], dict[str, Any]] | None
    evaluate_hidden: Callable[[Mapping[str, Any]], dict[str, Any]] | None
    public_evaluator_materials: Mapping[str, bytes] | None
    generation_limit: int | None


def _refuse(message: str) -> None:
    raise LocalPortConfigurationError(message)


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON member")
        result[key] = value
    return result


def _reject_json_constant(value: str) -> None:
    raise ValueError(f"non-finite JSON value {value!r} is forbidden")


def _parse_object(raw_bytes: bytes, label: str) -> dict[str, Any]:
    try:
        value = json.loads(
            raw_bytes.decode("utf-8", errors=WireToken.LOWER_STRICT.value),
            object_pairs_hook=_unique_object,
            parse_constant=_reject_json_constant,
        )
    except (UnicodeDecodeError, ValueError, RecursionError):
        _refuse(f"{label} is not finite duplicate-free UTF-8 JSON")
    if type(value) is not dict:
        _refuse(f"{label} must be a JSON object")
    return value


def _exact_object(
    value: object, fields: frozenset[str], label: str
) -> dict[str, Any]:
    if type(value) is not dict or set(value) != fields:
        _refuse(f"{label} does not have the required closed shape")
    return value


def _text(value: object, label: str) -> str:
    if type(value) is not str or not value:
        _refuse(f"{label} must be a non-empty built-in string")
    return value


def _digest(value: object, label: str) -> str:
    digest = _text(value, label)
    if not is_schema_digest(digest):
        _refuse(f"{label} must use sha256:<64 lowercase hex>")
    return digest


def _positive_integer(value: object, label: str) -> int:
    if type(value) is not int or value <= 0:
        _refuse(f"{label} must be a positive built-in integer")
    return value


def _absolute_path(value: object, label: str, *, directory: bool = False) -> Path:
    raw = _text(value, label)
    candidate = Path(raw)
    if not candidate.is_absolute():
        _refuse(f"{label} must be an absolute path")
    try:
        resolved = candidate.resolve(strict=True)
    except OSError:
        _refuse(f"{label} is unavailable")
    if directory and not resolved.is_dir():
        _refuse(f"{label} is not a directory")
    if not directory and not resolved.is_file():
        _refuse(f"{label} is not a regular file")
    return resolved


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    try:
        with path.open("rb") as stream:
            while True:
                chunk = stream.read(64 * 1024)
                if not chunk:
                    break
                digest.update(chunk)
    except OSError:
        _refuse("a hash-pinned local file became unavailable")
    return f"sha256:{digest.hexdigest()}"


def _verify_file(path: Path, expected_hash: str, label: str) -> None:
    if _file_sha256(path) != expected_hash:
        _refuse(f"{label} no longer matches its configured SHA-256")


def _read_hashed_file(
    path: Path, expected_hash: str, maximum_bytes: int, label: str
) -> bytes:
    try:
        with path.open("rb") as stream:
            content = stream.read(maximum_bytes + 1)
    except OSError:
        _refuse(f"{label} is unavailable")
    if len(content) > maximum_bytes:
        _refuse(f"{label} exceeds its local byte cap")
    if not content or sha256_hex(content) != expected_hash:
        _refuse(f"{label} no longer matches its configured SHA-256")
    return content


def _load_configuration(
    environment: Mapping[str, str],
) -> dict[str, Any] | None:
    configured_path = environment.get(LOCAL_PORTS_CONFIG_ENV)
    configured_hash = environment.get(LOCAL_PORTS_CONFIG_HASH_ENV)
    if configured_path is None and configured_hash is None:
        return None
    if not configured_path or not configured_hash:
        _refuse("local port configuration path and SHA-256 must be supplied together")
    path = _absolute_path(configured_path, "local port configuration")
    content = _read_hashed_file(
        path,
        _digest(configured_hash, "local port configuration SHA-256"),
        MAX_LOCAL_CONFIG_BYTES,
        "local port configuration",
    )
    parsed = _parse_object(content, "local port configuration")
    version = parsed.get("schema_version")
    if version == _LEGACY_LOCAL_PORTS_CONFIG_VERSION:
        legacy = _exact_object(
            parsed,
            _CONFIG_FIELDS_V1,
            "legacy local port configuration",
        )
        return {**legacy, "public_evaluation": None}
    if version == _PREVIOUS_LOCAL_PORTS_CONFIG_VERSION:
        return _exact_object(
            parsed, _CONFIG_FIELDS, "previous local port configuration"
        )
    return _exact_object(
        parsed, _CONFIG_FIELDS, "local port configuration"
    )


def _holdout_handles(manifest: Mapping[str, Any]) -> tuple[str, ...]:
    handles: list[str] = []
    handle_bytes = 0
    for field in _HOLDOUT_HANDLE_FIELDS:
        values = manifest.get(field)
        if type(values) is not list:
            _refuse("qualified holdout manifest has invalid opaque handles")
        if len(handles) + len(values) > MAX_FORBIDDEN_MATERIAL_VALUES:
            _refuse("qualified holdout handles exceed the bounded qualification budget")
        for value in values:
            if type(value) is not str or not value:
                _refuse("qualified holdout manifest has invalid opaque handles")
            try:
                encoded = value.encode("utf-8")
            except UnicodeEncodeError:
                _refuse("qualified holdout manifest has invalid opaque handles")
            handle_bytes += len(encoded)
            if (
                len(encoded) > MAX_FORBIDDEN_MATERIAL_VALUE_BYTES
                or handle_bytes > MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES
            ):
                _refuse(
                    "qualified holdout handles exceed the bounded qualification budget"
                )
            handles.append(value)
    if len(handles) != len(set(handles)):
        _refuse("qualified holdout manifest reuses an opaque handle")
    return tuple(handles)


def _safe_relative_path(value: object) -> Path:
    text = _text(value, "concealed-store relative path")
    path = Path(text)
    if path.is_absolute() or text in {".", ".."} or ".." in path.parts:
        _refuse("concealed-store index contains an unsafe relative path")
    return path


def _load_concealed_index(
    configuration: Mapping[str, Any],
    *,
    holdout_manifest: Mapping[str, Any],
) -> tuple[Path, dict[str, tuple[Path, str]]]:
    root = _absolute_path(
        configuration["concealed_store_root"],
        "concealed-store root",
        directory=True,
    )
    index_path = _absolute_path(
        configuration["concealed_store_index_path"], "concealed-store index"
    )
    if not index_path.is_relative_to(root):
        _refuse("concealed-store index must be below its configured root")
    index_bytes = _read_hashed_file(
        index_path,
        _digest(
            configuration["concealed_store_index_sha256"],
            "concealed-store index SHA-256",
        ),
        MAX_CONCEALED_INDEX_BYTES,
        "concealed-store index",
    )
    index = _exact_object(
        _parse_object(index_bytes, "concealed-store index"),
        _INDEX_FIELDS,
        "concealed-store index",
    )
    if index["schema_version"] != _INDEX_VERSION or type(index["entries"]) is not dict:
        _refuse("concealed-store index version or entries are invalid")

    expected_handles = set(_holdout_handles(holdout_manifest))
    declared_hashes = holdout_manifest.get("content_hashes")
    if type(declared_hashes) is not list:
        _refuse("qualified holdout manifest content hashes are invalid")
    expected_hashes = set(declared_hashes)
    entries: dict[str, tuple[Path, str]] = {}
    for handle, raw_entry in index["entries"].items():
        if type(handle) is not str or not handle:
            _refuse("concealed-store index contains an invalid handle")
        entry = _exact_object(raw_entry, _INDEX_ENTRY_FIELDS, "concealed-store entry")
        content_hash = _digest(entry["content_hash"], "concealed-store content hash")
        try:
            path = (root / _safe_relative_path(entry["relative_path"])).resolve(strict=True)
        except OSError:
            _refuse("concealed-store entry is unavailable")
        if not path.is_relative_to(root) or not path.is_file():
            _refuse("concealed-store entry escapes its configured root")
        entries[handle] = (path, content_hash)
    if set(entries) != expected_handles or {value[1] for value in entries.values()} != expected_hashes:
        _refuse("concealed-store index does not exactly close over the qualified holdout")
    return root, entries


def _refuse_concealed_material(
    value: object,
    *,
    label: str,
    guard: Any,
    reject_forbidden_keys: bool = True,
) -> None:
    try:
        _assert_no_hidden_material(
            value,
            path=label,
            guard=guard,
            reject_forbidden_keys=reject_forbidden_keys,
        )
    except ConcealedMaterialViolation:
        _refuse(f"{label} attempted to expose concealed material")


def _public_candidate_bundle(
    *,
    candidate_id: str,
    candidate_artifact_id: str,
    candidate_resolver: Callable[[str], Mapping[str, Any]],
) -> dict[str, Any]:
    """Resolve admitted public bytes and bind every transported byte by hash."""
    resolved = _exact_object(
        candidate_resolver(candidate_artifact_id),
        _PUBLIC_CANDIDATE_RECORD_FIELDS,
        "admitted public candidate artifact",
    )
    if resolved["candidate_artifact_id"] != candidate_artifact_id:
        _refuse("admitted public candidate artifact identity changed during resolution")
    if resolved["reachable_resource_ids"] != []:
        _refuse("hidden verification cannot omit admitted candidate dependencies")
    raw_files = resolved["files"]
    if type(raw_files) is not list or not raw_files:
        _refuse("admitted public candidate artifact has no files")

    files: list[dict[str, str]] = []
    seen_paths: set[str] = set()
    candidate_bytes: bytes | None = None
    for raw_file in raw_files:
        record = _exact_object(
            raw_file,
            _PUBLIC_CANDIDATE_FILE_FIELDS,
            "admitted public candidate file",
        )
        path_text = _text(record["path"], "admitted public candidate path")
        path = Path(path_text)
        if (
            path.is_absolute()
            or path_text in {".", ".."}
            or ".." in path.parts
            or path_text in seen_paths
        ):
            _refuse("admitted public candidate artifact contains an unsafe path")
        content = record["bytes"]
        if type(content) is not bytes or not content:
            _refuse("admitted public candidate file must contain exact non-empty bytes")
        seen_paths.add(path_text)
        if path_text == "candidate.json":
            candidate_bytes = content
        files.append(
            {
                "bytes_base64": base64.b64encode(content).decode("ascii"),
                "content_hash": sha256_hex(content),
                "path": path_text,
            }
        )
    if candidate_bytes is None:
        _refuse("admitted public candidate artifact has no canonical candidate.json")
    candidate = _parse_object(candidate_bytes, "admitted public candidate.json")
    dossier: object = candidate.get("candidate_dossier")
    if type(dossier) is not dict or type(dossier.get("genome")) is not dict:
        dossier = candidate
    genome = dossier.get("genome") if type(dossier) is dict else None
    identity_matches = (
        [
            genome[field]
            for field, _prefix in _CANDIDATE_GENOME_IDENTITIES
            if type(genome) is dict
            and type(genome.get(field)) is str
            and genome[field]
        ]
        if type(genome) is dict
        else []
    )
    if type(genome) is dict and len(identity_matches) != 1:
        _refuse("admitted public candidate genome identity is ambiguous")
    observed_candidate_id = (
        identity_matches[0]
        if identity_matches
        else f"CAND-{sha256_hex(canonical_json(candidate))[7:]}"
    )
    if observed_candidate_id != candidate_id:
        _refuse("admitted public candidate bytes do not bind the requested candidate")

    body = {
        "candidate_artifact_id": candidate_artifact_id,
        "candidate_content_hash": sha256_hex(candidate_bytes),
        "files": sorted(files, key=lambda item: item["path"]),
    }
    return {**body, "artifact_hash": sha256_hex(canonical_json(body))}


def _verifier_public_artifact_bundle(
    *,
    request: Mapping[str, Any],
    candidate_artifact: Mapping[str, Any] | None,
) -> dict[str, Any]:
    body = {
        "binding": {field: request[field] for field in _VERIFIER_PUBLIC_BINDING_FIELDS},
        "candidate_output_artifact": deepcopy(
            dict(request["candidate_output_artifact"])
        ),
        "public_evaluation_artifact": deepcopy(
            dict(request["public_evaluation_artifact"])
        ),
        "candidate_artifact": (
            None if candidate_artifact is None else deepcopy(dict(candidate_artifact))
        ),
    }
    return {**body, "bundle_hash": sha256_hex(canonical_json(body))}


def _bounded_process(
    *,
    argv: Sequence[str],
    cwd: Path,
    input_bytes: bytes,
    output_byte_cap: int,
    timeout_seconds: int,
) -> bytes:
    environment = {
        key: value
        for key, value in os.environ.items()
        if key.upper() in {"SYSTEMROOT", "WINDIR", "TEMP", "TMP"}
    }
    environment.update(
        {
            "MKL_NUM_THREADS": "1",
            "OMP_NUM_THREADS": "1",
            "OPENBLAS_NUM_THREADS": "1",
            "PYTHONIOENCODING": "utf-8",
            "PYTHONUTF8": "1",
        }
    )
    try:
        process = owned_popen(
            list(argv),
            cwd=str(cwd),
            env=environment,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
    except (OSError, OwnedProcessError):
        _refuse("hidden verifier process could not start")
    if process.stdin is None or process.stdout is None:
        try:
            quiesce_owned_process(process)
        except OwnedProcessError:
            pass
        _refuse("hidden verifier process has no bounded transport")

    output = bytearray()
    overflow = threading.Event()
    input_failed = threading.Event()

    def read_output() -> None:
        try:
            while True:
                chunk = process.stdout.read(64 * 1024)
                if not chunk:
                    return
                remaining = output_byte_cap + 1 - len(output)
                if remaining > 0:
                    output.extend(chunk[:remaining])
                if len(output) > output_byte_cap:
                    overflow.set()
                    try:
                        quiesce_owned_process(process)
                    except OwnedProcessError:
                        pass
                    return
        except (OSError, ValueError):
            overflow.set()
            try:
                quiesce_owned_process(process)
            except OwnedProcessError:
                pass

    reader = threading.Thread(target=read_output, daemon=True)
    def write_input() -> None:
        try:
            process.stdin.write(input_bytes)
            process.stdin.close()
        except (BrokenPipeError, OSError, ValueError):
            input_failed.set()
            try:
                quiesce_owned_process(process)
            except OwnedProcessError:
                pass

    writer = threading.Thread(target=write_input, daemon=True)
    reader.start()
    writer.start()
    try:
        process.wait(timeout=timeout_seconds)
    except (OSError, subprocess.TimeoutExpired):
        try:
            quiesce_owned_process(process)
        except OwnedProcessError:
            pass
        _refuse("hidden verifier process did not complete safely")
    finally:
        writer.join(timeout=5)
        reader.join(timeout=5)
    try:
        quiesce_owned_process(process)
    except OwnedProcessError:
        _refuse("hidden verifier process tree did not quiesce")
    if (
        writer.is_alive()
        or reader.is_alive()
        or input_failed.is_set()
        or overflow.is_set()
        or len(output) > output_byte_cap
    ):
        _refuse("hidden verifier transport did not stay within its configured bounds")
    if process.returncode != 0 or not output:
        _refuse("hidden verifier process failed")
    return bytes(output)


def _create_admission_registry(
    *,
    evolution_run_id: str,
    spec_hash: str,
    concealed_guard: Any,
    admission_store_root: Path | None,
) -> tuple[
    Callable[[Mapping[str, Any]], dict[str, Any]],
    Callable[[str], Mapping[str, Any]],
]:
    registry: dict[str, Path] = {}

    def identities(candidate: Mapping[str, Any]) -> tuple[str, str, str]:
        dossier: object = candidate.get("candidate_dossier")
        if type(dossier) is not dict or type(dossier.get("genome")) is not dict:
            dossier = candidate
        genome = dossier.get("genome") if type(dossier) is dict else None
        if type(genome) is dict:
            identity_matches = [
                (genome[field], prefix)
                for field, prefix in _CANDIDATE_GENOME_IDENTITIES
                if type(genome.get(field)) is str and genome[field]
            ]
            if len(identity_matches) != 1:
                _refuse("candidate genome has no unique stable identity")
            genome_id, artifact_prefix = identity_matches[0]
            artifact_hash = sha256_hex(canonical_json(genome))
            artifact_id = f"{artifact_prefix}-{artifact_hash[7:]}"
            if dossier.get("candidate_id", genome_id) != genome_id:
                _refuse("candidate dossier and genome identities differ")
            supplied_artifact = dossier.get("artifact_id", artifact_id)
            if supplied_artifact != artifact_id:
                _refuse("candidate artifact ID does not bind its exact genome bytes")
            return genome_id, artifact_id, sha256_hex(canonical_json(candidate))
        content_hash = sha256_hex(canonical_json(candidate))
        return f"CAND-{content_hash[7:]}", f"CAND-{content_hash[7:]}", content_hash

    def envelope_path(candidate_artifact_id: str) -> Path:
        prefix = next(
            (
                candidate_prefix
                for candidate_prefix in ("CAND-", "HG-", "EG-", "CG-")
                if type(candidate_artifact_id) is str
                and candidate_artifact_id.startswith(candidate_prefix)
            ),
            None,
        )
        if (
            prefix is None
            or len(candidate_artifact_id) != len(prefix) + 64
            or any(
                character not in "0123456789abcdef"
                for character in candidate_artifact_id[len(prefix) :]
            )
            or admission_store_root is None
        ):
            _refuse("candidate artifact was not admitted to a durable run journal")
        return admission_store_root / f"{candidate_artifact_id}.json"

    def reopen(candidate_artifact_id: str) -> tuple[dict[str, Any], Path]:
        path = registry.get(candidate_artifact_id) or envelope_path(
            candidate_artifact_id
        )
        try:
            content = path.read_bytes()
        except OSError:
            _refuse("candidate admission envelope is unavailable")
        if not content or len(content) > MAX_LOCAL_CONFIG_BYTES:
            _refuse("candidate admission envelope exceeds its local bound")
        envelope = _exact_object(
            _parse_object(content, "candidate admission envelope"),
            _ADMISSION_FIELDS,
            "candidate admission envelope",
        )
        candidate = envelope.get(WireToken.LOWER_CANDIDATE.value)
        if type(candidate) is not dict:
            _refuse("candidate admission envelope has no detached candidate")
        candidate_bytes = canonical_json(candidate)
        _, expected_candidate_id, content_hash = identities(candidate)
        lineage = envelope.get("lineage")
        if (
            envelope.get("schema_version") != _ADMISSION_VERSION
            or envelope.get("evolution_run_id") != evolution_run_id
            or envelope.get("spec_hash") != spec_hash
            or envelope.get("candidate_artifact_id") != expected_candidate_id
            or envelope.get("candidate_artifact_id") != candidate_artifact_id
            or envelope.get("candidate_content_hash") != content_hash
            or type(lineage) is not dict
            or lineage.get("candidate_artifact_id") != candidate_artifact_id
            or lineage.get("candidate_content_hash") != content_hash
        ):
            _refuse("candidate admission envelope does not re-derive")
        registry[candidate_artifact_id] = path
        return deepcopy(candidate), path

    def write_envelope(path: Path, content: bytes) -> None:
        if path.exists():
            try:
                if path.read_bytes() != content:
                    _refuse("candidate admission journal contains a conflicting envelope")
            except OSError:
                _refuse("candidate admission journal cannot be reopened")
            return
        temporary = path.with_name(
            f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp"
        )
        descriptor: int | None = None
        try:
            descriptor = os.open(
                temporary,
                os.O_CREAT | os.O_EXCL | os.O_WRONLY,
                0o600,
            )
            with os.fdopen(descriptor, "wb", closefd=True) as stream:
                descriptor = None
                stream.write(content)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
        except FileExistsError:
            _refuse("candidate admission journal has a stale atomic write")
        except OSError:
            _refuse("candidate admission envelope could not be written atomically")
        finally:
            if descriptor is not None:
                os.close(descriptor)
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass

    def admit(candidate: Mapping[str, Any]) -> dict[str, Any]:
        if type(candidate) is not dict:
            _refuse("candidate admission requires a plain JSON object")
        try:
            detached = json.loads(canonical_json(candidate))
        except (TypeError, ValueError, RecursionError):
            _refuse("candidate admission requires detached finite JSON")
        if type(detached) is not dict:
            _refuse("candidate admission refused concealed holdout material")
        _refuse_concealed_material(
            detached,
            label="candidate admission",
            guard=concealed_guard,
        )
        source_text = detached.get("source_text")
        source_hash = detached.get("source_hash")
        if source_text is not None or source_hash is not None:
            implementation_binding = detached.get("implementation_binding")
            dossier = detached.get("candidate_dossier")
            if type(dossier) is not dict and type(detached.get("genome")) is dict:
                dossier = detached
            dossier_binding = (
                dossier.get("implementation_binding")
                if type(dossier) is dict
                else None
            )
            if (
                type(source_text) is not str
                or not source_text
                or not is_schema_digest(source_hash)
                or sha256_hex(source_text.encode("utf-8")) != source_hash
                or type(implementation_binding) is not dict
                or implementation_binding.get("implementation_source_hash")
                != source_hash
                or type(implementation_binding.get("target_id")) is not str
                or not implementation_binding["target_id"]
                or dossier_binding != implementation_binding
            ):
                _refuse("candidate implementation source is not bound to its dossier")
        candidate_bytes = canonical_json(detached)
        stable_candidate_id, candidate_id, content_hash = identities(detached)
        if admission_store_root is None:
            ineligible = deepcopy(detached)
            ineligible["execution_eligible"] = False
            ineligible["admission"] = {
                "candidate_content_hash": content_hash,
                "reason": "durable_admission_store_unavailable",
                "status": "INELIGIBLE",
            }
            return ineligible
        parent_ids = detached.get("parent_ids")
        if type(parent_ids) is not list or any(type(value) is not str or not value for value in parent_ids):
            parent_ids = []
        source_lineage_id = detached.get("lineage_id")
        if (
            (type(source_lineage_id) is not str or not source_lineage_id)
            and type(detached.get("genome")) is dict
        ):
            source_lineage_id = detached["genome"].get("lineage_id")
        if type(source_lineage_id) is not str or not source_lineage_id:
            source_lineage_id = None
        lineage_payload = {
            "candidate_artifact_id": candidate_id,
            "candidate_content_hash": content_hash,
            "declared_parent_ids": list(parent_ids),
            "source_lineage_id": source_lineage_id,
        }
        lineage_id = f"LIN-{sha256_hex(canonical_json(lineage_payload))[7:]}"
        lineage = {
            **lineage_payload,
            "lineage_id": lineage_id,
        }
        envelope = {
            WireToken.LOWER_CANDIDATE.value: detached,
            "candidate_artifact_id": candidate_id,
            "candidate_content_hash": content_hash,
            "evolution_run_id": evolution_run_id,
            "lineage": lineage,
            "schema_version": _ADMISSION_VERSION,
            "spec_hash": spec_hash,
        }
        path = envelope_path(candidate_id)
        write_envelope(path, canonical_json(envelope))
        reopened, reopened_path = reopen(candidate_id)
        if canonical_json(reopened) != candidate_bytes:
            _refuse("candidate admission journal changed the candidate bytes")
        registry[candidate_id] = reopened_path
        admitted = deepcopy(detached)
        admitted["candidate_id"] = stable_candidate_id
        admitted["artifact_id"] = candidate_id
        admitted["candidate_artifact_id"] = candidate_id
        admitted["execution_eligible"] = True
        admitted["admission"] = {
            "candidate_content_hash": content_hash,
            "lineage_id": lineage_id,
            "declared_parent_ids": list(parent_ids),
            "source_lineage_id": source_lineage_id,
            "status": "ADMITTED",
        }
        return admitted

    def resolve(candidate_artifact_id: str) -> Mapping[str, Any]:
        candidate, _ = reopen(candidate_artifact_id)
        candidate_bytes = canonical_json(candidate)
        files = [{"path": "candidate.json", "bytes": candidate_bytes}]
        source_text = candidate.get("source_text")
        source_hash = candidate.get("source_hash")
        if source_text is not None or source_hash is not None:
            if type(source_text) is not str or not source_text:
                _refuse("admitted implementation source is unavailable")
            try:
                source_bytes = source_text.encode("utf-8", errors=WireToken.LOWER_STRICT.value)
            except UnicodeEncodeError:
                _refuse("admitted implementation source is not UTF-8")
            if not is_schema_digest(source_hash) or sha256_hex(source_bytes) != source_hash:
                _refuse("admitted implementation source hash does not re-derive")
            files.append(
                {"path": IMPLEMENTATION_ARTIFACT_PATH, "bytes": source_bytes}
            )
        return {
            "candidate_artifact_id": candidate_artifact_id,
            "files": files,
            "reachable_resource_ids": [],
        }

    return admit, resolve


def create_installed_local_run_ports(
    *,
    evolution_run_id: str,
    spec_hash: str,
    workspace_id: str,
    evaluator_bundle: Mapping[str, Any],
    holdout_manifest: Mapping[str, Any],
    holdout_manifest_bytes: bytes,
    holdout_manifest_content_hash: str,
    environment: Mapping[str, str] | None = None,
) -> LocalRunPorts:
    """Compose exact installed ports without granting authority from requests."""
    run_id = _text(evolution_run_id, "evolution_run_id")
    expected_spec_hash = _digest(spec_hash, "spec_hash")
    expected_workspace_id = _text(workspace_id, "workspace_id")
    if type(evaluator_bundle) is not dict or type(holdout_manifest) is not dict:
        _refuse("qualified evaluator and holdout records must be detached objects")
    if type(holdout_manifest_bytes) is not bytes:
        _refuse("holdout manifest must remain exact immutable bytes")
    manifest_bytes = holdout_manifest_bytes
    manifest_content_hash = _digest(
        holdout_manifest_content_hash, "holdout manifest content hash"
    )
    if sha256_hex(manifest_bytes) != manifest_content_hash:
        _refuse("holdout manifest bytes do not match the qualified content hash")
    concealed_handles = _holdout_handles(holdout_manifest)
    raw_concealed_hashes = holdout_manifest.get("content_hashes")
    if type(raw_concealed_hashes) is not list:
        _refuse("qualified holdout manifest content hashes are invalid")
    if (
        len(concealed_handles) + len(raw_concealed_hashes)
        > MAX_FORBIDDEN_MATERIAL_VALUES
    ):
        _refuse("qualified holdout material exceeds the bounded qualification budget")
    if any(not is_schema_digest(value) for value in raw_concealed_hashes):
        _refuse("qualified holdout manifest content hashes are invalid")
    concealed_hashes = tuple(raw_concealed_hashes)
    try:
        concealed_guard = _concealed_material_guard(
            forbidden_material_tokens=concealed_handles,
            forbidden_material_hashes=concealed_hashes,
        )
    except (ConcealedMaterialViolation, ValueError):
        _refuse("qualified holdout material exceeds the bounded qualification budget")
    concealed_content_hashes = frozenset(concealed_hashes)
    concealed_metadata_value_count = len(concealed_handles) + len(concealed_hashes)
    concealed_metadata_bytes = sum(
        len(value.encode("utf-8"))
        for value in (*concealed_handles, *concealed_hashes)
    )

    configuration = _load_configuration(environment or os.environ)

    def unavailable_candidate_resolver(_candidate_id: str) -> Mapping[str, Any]:
        _refuse("candidate execution requires a durable admission journal")

    if configuration is None:
        return LocalRunPorts(
            admit_candidate=None,
            execute_candidate_container=None,
            evaluate_public=None,
            evaluate_hidden=None,
            public_evaluator_materials=None,
            generation_limit=None,
        )
    if (
        configuration["schema_version"]
        not in {
            LOCAL_PORTS_CONFIG_VERSION,
            _PREVIOUS_LOCAL_PORTS_CONFIG_VERSION,
            _LEGACY_LOCAL_PORTS_CONFIG_VERSION,
        }
        or configuration["evolution_run_id"] != run_id
        or configuration["spec_hash"] != expected_spec_hash
        or configuration["workspace_id"] != expected_workspace_id
    ):
        _refuse("local port configuration is not bound to the qualified run")
    generation_limit_value = configuration["generation_limit"]
    generation_limit = (
        None
        if generation_limit_value is None
        else _positive_integer(generation_limit_value, "generation_limit")
    )

    execute_candidate_container: Callable[..., dict[str, Any]] | None = None
    raw_execution = configuration["candidate_execution"]
    execution = (
        None
        if raw_execution is None
        else _exact_object(
            raw_execution, _EXECUTION_FIELDS, "candidate_execution configuration"
        )
    )
    admission_store_root = None
    if execution is not None and execution["admission_store_root"] is not None:
        admission_store_root = _absolute_path(
            execution["admission_store_root"],
            "candidate admission store root",
            directory=True,
        )
    if execution is not None and admission_store_root is None:
        _refuse("candidate execution requires a durable admission store")
    admission = None
    candidate_resolver = unavailable_candidate_resolver
    if admission_store_root is not None:
        admission, candidate_resolver = _create_admission_registry(
            evolution_run_id=run_id,
            spec_hash=expected_spec_hash,
            concealed_guard=concealed_guard,
            admission_store_root=admission_store_root,
        )
    if execution is not None:
        authority_path = _absolute_path(
            execution["execution_authority_path"], "execution authority"
        )
        authority = _parse_object(
            _read_hashed_file(
                authority_path,
                _digest(
                    execution["execution_authority_sha256"],
                    "execution authority SHA-256",
                ),
                MAX_LOCAL_CONFIG_BYTES,
                "execution authority",
            ),
            "execution authority",
        )
        authority_id = _text(
            execution["execution_authority_id"], "execution_authority_id"
        )
        if (
            not _AUTHORITY_BINDING_FIELDS.issubset(authority)
            or authority.get("authority_id") != authority_id
            or authority.get("evaluator_bundle_id") != evaluator_bundle.get("evaluator_id")
            or authority.get("holdout_manifest_id") != holdout_manifest.get("holdout_id")
        ):
            _refuse("execution authority is not bound to the qualified evaluator and holdout")
        _refuse_concealed_material(
            authority,
            label="execution authority",
            guard=concealed_guard,
            reject_forbidden_keys=False,
        )

        def resolve_authority(requested_id: str) -> Mapping[str, Any]:
            if requested_id != authority_id:
                _refuse("execution authority resolver received another identity")
            return deepcopy(authority)

        try:
            execute_candidate_container = create_phase1_candidate_container_port(
                execution_authority_id=authority_id,
                runtime_executable=_absolute_path(
                    execution["runtime_executable"], "candidate container runtime"
                ),
                trusted_runtime_parent=_absolute_path(
                    execution["runtime_parent"],
                    "candidate runtime parent",
                    directory=True,
                ),
                expected_runtime_sha256=_digest(
                    execution["runtime_sha256"], "candidate runtime SHA-256"
                ),
                trusted_host_cwd=_absolute_path(
                    execution["trusted_host_cwd"],
                    "candidate host cwd",
                    directory=True,
                ),
                resolve_candidate_artifact=candidate_resolver,
                resolve_execution_authority=resolve_authority,
                trusted_candidate_artifact_byte_cap=_positive_integer(
                    execution["candidate_artifact_byte_cap"],
                    "candidate artifact byte cap",
                ),
                trusted_stdin_byte_cap=_positive_integer(
                    execution["stdin_byte_cap"], "candidate stdin byte cap"
                ),
                trusted_output_byte_cap=_positive_integer(
                    execution["output_byte_cap"], "candidate output byte cap"
                ),
            )
        except CandidateContainerRefused:
            _refuse("candidate container runtime configuration was refused")

    evaluate_public_port: Callable[[Mapping[str, Any]], dict[str, Any]] | None = None
    public_evaluator_materials: Mapping[str, bytes] | None = None
    raw_public = configuration["public_evaluation"]
    if raw_public is not None:
        if configuration["schema_version"] != LOCAL_PORTS_CONFIG_VERSION:
            _refuse(
                "public evaluator exact material files require LOCAL_RUN_PORTS_V3"
            )
        public = _exact_object(
            raw_public,
            _PUBLIC_EVALUATION_FIELDS,
            "public_evaluation configuration",
        )
        evaluator_runtime = _absolute_path(
            public["evaluator_runtime_executable"],
            "public evaluator runtime",
        )
        evaluator_runtime_hash = _digest(
            public["evaluator_runtime_sha256"],
            "public evaluator runtime SHA-256",
        )
        evaluator_program = _absolute_path(
            public["evaluator_program_path"],
            "public evaluator program",
        )
        evaluator_program_hash = _digest(
            public["evaluator_program_sha256"],
            "public evaluator program SHA-256",
        )
        if evaluator_program_hash != evaluator_bundle.get("code_hash"):
            _refuse(
                "public evaluator program differs from EvaluatorBundle.code_hash"
            )
        if evaluator_program_hash in concealed_content_hashes:
            _refuse("public evaluator program aliases concealed holdout content")
        evaluator_cwd = _absolute_path(
            public["evaluator_cwd"], "public evaluator cwd", directory=True
        )
        public_input_cap = _positive_integer(
            public["input_byte_cap"], "public evaluator input byte cap"
        )
        public_output_cap = _positive_integer(
            public["output_byte_cap"], "public evaluator output byte cap"
        )
        public_timeout = _positive_integer(
            public["timeout_seconds"], "public evaluator timeout"
        )
        _verify_file(
            evaluator_runtime, evaluator_runtime_hash, "public evaluator runtime"
        )
        _verify_file(
            evaluator_program, evaluator_program_hash, "public evaluator program"
        )

        material_files = _exact_object(
            public["material_files"],
            frozenset(_PUBLIC_MATERIAL_HASH_FIELDS),
            "public evaluator material_files",
        )
        material_paths: dict[str, Path] = {}
        material_hashes: dict[str, str] = {}
        for material_name, bundle_field in _PUBLIC_MATERIAL_HASH_FIELDS.items():
            record = _exact_object(
                material_files[material_name],
                _PUBLIC_MATERIAL_FILE_FIELDS,
                f"public evaluator material {material_name}",
            )
            material_path = _absolute_path(
                record["path"], f"public evaluator material {material_name}"
            )
            material_hash = _digest(
                record["sha256"],
                f"public evaluator material {material_name} SHA-256",
            )
            if material_hash != evaluator_bundle.get(bundle_field):
                _refuse(
                    f"public evaluator material {material_name} differs from EvaluatorBundle.{bundle_field}"
                )
            if material_hash in concealed_content_hashes:
                _refuse(
                    f"public evaluator material {material_name} aliases concealed holdout content"
                )
            material_paths[material_name] = material_path
            material_hashes[material_name] = material_hash

        def read_public_evaluator_materials() -> dict[str, bytes]:
            current = {
                "evaluator_code": _read_hashed_file(
                    evaluator_program,
                    evaluator_program_hash,
                    MAX_PUBLIC_EVALUATOR_MATERIAL_BYTES,
                    "public evaluator program",
                )
            }
            for material_name in sorted(material_paths):
                current[material_name] = _read_hashed_file(
                    material_paths[material_name],
                    material_hashes[material_name],
                    MAX_PUBLIC_EVALUATOR_MATERIAL_BYTES,
                    f"public evaluator material {material_name}",
                )
            _refuse_concealed_material(
                current,
                label="public evaluator material",
                guard=concealed_guard,
            )
            return current

        public_evaluator_materials = read_public_evaluator_materials()

        def expected_public_material_projection(
            current: Mapping[str, bytes],
        ) -> dict[str, dict[str, str]]:
            projection: dict[str, dict[str, str]] = {
                "code": {
                    "bytes_base64": base64.b64encode(
                        current["evaluator_code"]
                    ).decode("ascii"),
                    "content_hash": evaluator_program_hash,
                    "logical_id": _text(
                        evaluator_bundle.get("code_artifact_id"),
                        "EvaluatorBundle.code_artifact_id",
                    ),
                }
            }
            for material_name, bundle_field in _PUBLIC_MATERIAL_HASH_FIELDS.items():
                projection[material_name] = {
                    "bytes_base64": base64.b64encode(current[material_name]).decode(
                        "ascii"
                    ),
                    "content_hash": _digest(
                        evaluator_bundle.get(bundle_field),
                        f"EvaluatorBundle.{bundle_field}",
                    ),
                }
            return projection

        def evaluate_public_port(request: Mapping[str, Any]) -> dict[str, Any]:
            if type(request) is not dict:
                _refuse("public evaluator request must be a plain object")
            _verify_file(
                evaluator_runtime,
                evaluator_runtime_hash,
                "public evaluator runtime",
            )
            current_materials = read_public_evaluator_materials()
            try:
                request_materials = request["evaluator_material_bundle"][
                    "public_materials"
                ]
            except (KeyError, TypeError, ValueError):
                _refuse("public evaluator request omitted its sealed material bytes")
            expected_materials = expected_public_material_projection(current_materials)
            if type(request_materials) is not dict or any(
                request_materials.get(name) != expected
                for name, expected in expected_materials.items()
            ):
                _refuse(
                    "public evaluator request materials differ from the configured exact bytes"
                )
            input_bytes = canonical_json(deepcopy(dict(request)))
            if len(input_bytes) > public_input_cap:
                _refuse("public evaluator input exceeds its configured bound")
            output = _bounded_process(
                argv=(str(evaluator_runtime), str(evaluator_program)),
                cwd=evaluator_cwd,
                input_bytes=input_bytes,
                output_byte_cap=public_output_cap,
                timeout_seconds=public_timeout,
            )
            result = _parse_object(output, "public evaluator result")
            _refuse_concealed_material(
                result,
                label="public evaluator result",
                guard=concealed_guard,
            )
            return result

    evaluate_hidden_port: Callable[[Mapping[str, Any]], dict[str, Any]] | None = None
    raw_hidden = configuration["hidden_evaluation"]
    if raw_hidden is not None:
        hidden = _exact_object(
            raw_hidden, _HIDDEN_FIELDS, "hidden_evaluation configuration"
        )
        _, concealed_entries = _load_concealed_index(
            hidden, holdout_manifest=holdout_manifest
        )
        verifier_runtime = _absolute_path(
            hidden["verifier_runtime_executable"], "hidden verifier runtime"
        )
        verifier_runtime_hash = _digest(
            hidden["verifier_runtime_sha256"], "hidden verifier runtime SHA-256"
        )
        verifier_program = _absolute_path(
            hidden["verifier_program_path"], "hidden verifier program"
        )
        verifier_program_hash = _digest(
            hidden["verifier_program_sha256"], "hidden verifier program SHA-256"
        )
        verifier_cwd = _absolute_path(
            hidden["verifier_cwd"], "hidden verifier cwd", directory=True
        )
        input_cap = _positive_integer(hidden["input_byte_cap"], "verifier input byte cap")
        output_cap = _positive_integer(hidden["output_byte_cap"], "verifier output byte cap")
        timeout_seconds = _positive_integer(hidden["timeout_seconds"], "verifier timeout")
        _verify_file(verifier_runtime, verifier_runtime_hash, "hidden verifier runtime")
        _verify_file(verifier_program, verifier_program_hash, "hidden verifier program")
        hidden_resolution_budget = threading.local()
        raw_partition_value_budget = (
            MAX_FORBIDDEN_MATERIAL_VALUES - concealed_metadata_value_count
        )
        raw_partition_byte_budget = (
            MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES - concealed_metadata_bytes
        )
        if (
            raw_partition_value_budget < len(concealed_handles)
            or raw_partition_byte_budget
            < len(concealed_handles) * MIN_FORBIDDEN_MATERIAL_TOKEN_BYTES
        ):
            _refuse(
                "qualified holdout cannot fit the bounded partition verification budget"
            )

        def resolve_handle(handle: str) -> Mapping[str, Any]:
            if type(handle) is not str or handle not in concealed_entries:
                _refuse("opaque holdout handle is absent from the sealed local index")
            remaining_values = getattr(
                hidden_resolution_budget, "remaining_values", None
            )
            remaining_bytes = getattr(
                hidden_resolution_budget, "remaining_bytes", None
            )
            if (
                type(remaining_values) is not int
                or type(remaining_bytes) is not int
                or remaining_values < 1
                or remaining_bytes < 1
            ):
                _refuse("opaque holdout resolution exceeded its invocation budget")
            path, content_hash = concealed_entries[handle]
            read_limit = min(
                MAX_FORBIDDEN_MATERIAL_BYTE_VALUE_BYTES,
                remaining_bytes,
            )
            content = _read_hashed_file(
                path,
                content_hash,
                read_limit,
                "concealed holdout blob",
            )
            if len(content) < MIN_FORBIDDEN_MATERIAL_TOKEN_BYTES:
                _refuse(
                    "concealed holdout blob is too short for encoded leakage inspection"
                )
            hidden_resolution_budget.remaining_values = remaining_values - 1
            hidden_resolution_budget.remaining_bytes = remaining_bytes - len(content)
            return {"bytes": content, "content_hash": content_hash, "handle": handle}

        def run_hidden_verifier(
            request: Mapping[str, Any],
            partitions: Sequence[Mapping[str, Any]],
            public_artifact_bundle: Mapping[str, Any],
        ) -> Mapping[str, Any]:
            try:
                hidden_result_guard = _concealed_material_guard(
                    forbidden_material_tokens=concealed_handles,
                    forbidden_material_hashes=concealed_hashes,
                    forbidden_material_bytes=tuple(
                        partition["bytes"] for partition in partitions
                    ),
                )
            except (ConcealedMaterialViolation, ValueError):
                _refuse(
                    "hidden partition material exceeds the bounded concealment budget"
                )
            _verify_file(verifier_runtime, verifier_runtime_hash, "hidden verifier runtime")
            _verify_file(verifier_program, verifier_program_hash, "hidden verifier program")
            transport = {
                "partitions": [
                    {
                        "bytes_base64": base64.b64encode(partition["bytes"]).decode("ascii"),
                        "content_hash": partition["content_hash"],
                        "handle": partition["handle"],
                    }
                    for partition in partitions
                ],
                "public_artifact_bundle": deepcopy(dict(public_artifact_bundle)),
                "verifier_request": deepcopy(dict(request)),
            }
            input_bytes = canonical_json(transport)
            if len(input_bytes) > input_cap:
                _refuse("hidden verifier input exceeds its configured bound")
            output = _bounded_process(
                argv=(str(verifier_runtime), str(verifier_program)),
                cwd=verifier_cwd,
                input_bytes=input_bytes,
                output_byte_cap=output_cap,
                timeout_seconds=timeout_seconds,
            )
            result = _parse_object(output, "hidden verifier result")
            _refuse_concealed_material(
                result,
                label="hidden verifier result",
                guard=hidden_result_guard,
                reject_forbidden_keys=False,
            )
            return result

        def evaluate_hidden_port(request: Mapping[str, Any]) -> dict[str, Any]:
            if type(request) is not dict:
                _refuse("hidden verifier request must be a plain object")
            detached_request = validate_verifier_binding(
                verifier_request=request,
                evaluator_bundle=evaluator_bundle,
            )
            requires_admitted_candidate = detached_request.get(
                "requires_admitted_candidate"
            )
            if type(requires_admitted_candidate) is not bool:
                _refuse(
                    "hidden verifier request must declare whether admitted candidate bytes are required"
                )
            candidate_artifact = (
                _public_candidate_bundle(
                    candidate_id=detached_request["candidate_id"],
                    candidate_artifact_id=detached_request["candidate_artifact_id"],
                    candidate_resolver=candidate_resolver,
                )
                if requires_admitted_candidate
                else None
            )
            if candidate_artifact is not None:
                output_value = detached_request.get(
                    "candidate_output_artifact", {}
                ).get("value")
                if (
                    type(output_value) is not dict
                    or output_value.get("candidate_content_hash")
                    != candidate_artifact["candidate_content_hash"]
                ):
                    _refuse(
                        "hidden verification candidate bytes differ from public execution"
                    )
            public_artifact_bundle = _verifier_public_artifact_bundle(
                request=detached_request,
                candidate_artifact=candidate_artifact,
            )

            def verify_bound_hidden(
                bound_request: Mapping[str, Any],
                partitions: Sequence[Mapping[str, Any]],
            ) -> Mapping[str, Any]:
                return run_hidden_verifier(
                    bound_request,
                    partitions,
                    public_artifact_bundle,
                )

            if hasattr(hidden_resolution_budget, "remaining_values"):
                _refuse("nested hidden evaluation is not permitted")
            hidden_resolution_budget.remaining_values = raw_partition_value_budget
            hidden_resolution_budget.remaining_bytes = raw_partition_byte_budget
            try:
                return evaluate_hidden(
                    evaluator_bundle=deepcopy(dict(evaluator_bundle)),
                    manifest_bytes=manifest_bytes,
                    expected_manifest_content_hash=manifest_content_hash,
                    expected_holdout_id=_text(
                        holdout_manifest.get("holdout_id"), "holdout_id"
                    ),
                    effective_holdout_read_principal_ids=(
                        INSTALLED_VERIFIER_PRINCIPAL_ID,
                    ),
                    authenticated_principal_id=INSTALLED_VERIFIER_PRINCIPAL_ID,
                    authenticated_principal_type=INSTALLED_VERIFIER_PRINCIPAL_TYPE,
                    authenticated_role="independent_verifier",
                    resolve_handle=resolve_handle,
                    verify_hidden=verify_bound_hidden,
                    verifier_request=detached_request,
                )
            finally:
                del hidden_resolution_budget.remaining_values
                del hidden_resolution_budget.remaining_bytes

    return LocalRunPorts(
        admit_candidate=admission,
        execute_candidate_container=execute_candidate_container,
        evaluate_public=evaluate_public_port,
        evaluate_hidden=evaluate_hidden_port,
        public_evaluator_materials=public_evaluator_materials,
        generation_limit=generation_limit,
    )


__all__ = [
    "LOCAL_PORTS_CONFIG_ENV",
    "LOCAL_PORTS_CONFIG_HASH_ENV",
    "LOCAL_PORTS_CONFIG_VERSION",
    "LocalPortConfigurationError",
    "LocalRunPorts",
    "create_installed_local_run_ports",
]
