"""Container-backed execution from trusted in-memory resolver snapshots.

The public factory pins host execution authority once.  Per invocation, trusted
synchronous resolvers provide a detached candidate artifact and the current
execution authority.  Candidate files are serialized into a deterministic,
bounded in-memory tar stream, copied through a never-started staging container
into a resolver-owned Docker volume, read back exactly, and mounted read-only
for execution.  No caller path or host bind mount exists.

This module returns bounded raw observations only.  It does not create an
effect receipt, gate result, scientific value, or acceptance claim.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import (
    CandidateContainerRole,
    DockerContainerStatus,
    WireToken,
)

import hashlib
import hmac
import inspect
import io
import json
import os
import re
import signal
import stat
import subprocess
import tarfile
import threading
import time
import unicodedata
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, BinaryIO

from ..budgets.envelope import LIMIT_DIMENSIONS
from ..domain.hashing import hash_excluding
from .sandbox import REQUIRED_QUOTAS, require_execution_permitted

__all__ = [
    "CandidateContainerRefused",
    "create_candidate_container_executor",
    "quiesce_generation_candidate_containers",
]

_IMAGE_REFERENCE = re.compile(
    r"^(?P<name>[A-Za-z0-9][^\s@]*)@(?P<digest>sha256:[0-9a-f]{64})$"
)
_SHA256 = re.compile(r"^sha256:[0-9a-f]{64}$")
_CONTAINER_ID = re.compile(r"^[0-9a-f]{64}$")
_CONTAINER_NAME = re.compile(r"^ef[cs]-[0-9a-f]{48}$")
_EXECUTION_CONTAINER_NAME = re.compile(r"^efc-[0-9a-f]{48}$")
_STAGING_CONTAINER_NAME = re.compile(r"^efs-[0-9a-f]{48}$")
_CANDIDATE_VOLUME_NAME = re.compile(r"^efv-[0-9a-f]{48}$")
_CONTAINER_OWNERSHIP_TOKEN = re.compile(r"^[0-9a-f]{64}$")
_GENERATION_JOURNAL_NAME = re.compile(
    r"^[0-9a-f]{64}\.containers\.json$"
)
_GENERATION_CONTAINER_JOURNAL_ENV = (
    "EFOUNDRY_EVOLUTION_CONTAINER_JOURNAL"
)
_PORTABLE_FORBIDDEN = re.compile(r"[<>:\"\\|?*\x00-\x1f]")
_WINDOWS_RESERVED = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{number}" for number in range(1, 10)}
    | {f"LPT{number}" for number in range(1, 10)}
)
_CANDIDATE_KEYS = frozenset(
    {"candidate_artifact_id", "files", "reachable_resource_ids"}
)
_CANDIDATE_FILE_KEYS = frozenset({"path", "bytes"})
_PROFILE_KEYS = frozenset({'profile_id', 'profile_name', 'declared_capabilities', 'quotas', 'network_policy', 'network_allowlist', 'profile_hash'})
_LEASE_KEYS = frozenset({'lease_id', 'principal_id', 'principal_type', 'capabilities', 'resource_scopes', 'issued_at', 'expires_at', 'fencing_token', 'policy_hash', 'approval_ids', 'revoked', 'revocation_reason', 'lease_hash'})
_EXECUTION_AUTHORITY_KEYS = frozenset({'authority_id', 'profile', 'lease', 'current_fencing_token', 'requested_capabilities', 'now', 'evaluator_bundle_id', 'holdout_manifest_id'})
_EXECUTION_AUTHORITY_REQUIRED_KEYS = frozenset({'profile', 'lease', 'current_fencing_token', 'requested_capabilities', 'now', 'evaluator_bundle_id', 'holdout_manifest_id'})
_EXECUTION_QUALIFICATION_KEYS = frozenset({'budget_enforcement', 'budget_hash', 'budget_id', 'candidate_kind', 'capability_requirements', 'effect_receipt_channel_id', 'evaluator_bundle_hash', 'hard_limits', 'network_policy', 'qualification_id', 'safety_class', 'sandbox_profile', 'target_id', 'threats_controlled', 'qualification_hash'})
_QUALIFICATION_HARD_LIMIT_KEYS = frozenset(LIMIT_DIMENSIONS)
_QUOTA_KEYS = frozenset(REQUIRED_QUOTAS)

_READ_CHUNK_BYTES = 64 * 1024
_CONTROL_OUTPUT_BYTES = 1024 * 1024
_CONTROL_TIMEOUT_SECONDS = 10.0
_STATE_INSPECT_TIMEOUT_SECONDS = 1.0
_CLEANUP_TIMEOUT_SECONDS = 3.0
_CLAIM_ABSENCE_STABILITY_SECONDS = 0.5
_POLL_SECONDS = 0.01
_TERMINATE_GRACE_SECONDS = 0.5
_KILL_WAIT_SECONDS = 1.0
_THREAD_JOIN_SECONDS = 1.0
_CFS_PERIOD_US = 1_000_000
_CFS_MIN_QUOTA_US = 1_000
_MAX_SIGNED_QUOTA = (1 << 63) - 1
_MAX_TEXT_BYTES = 1024 * 1024
_MAX_ID_BYTES = 128
_MAX_PORTABLE_PATH_BYTES = 100
_TAR_BLOCK_BYTES = 512
_TAR_RECORD_BLOCKS = 20
_CANDIDATE_DIRECTORY = "/candidate"
_IMPLEMENTATION_ARCHIVE_PATH = "implementation.py"
_IMPLEMENTATION_CONTAINER_PATH = "/candidate/implementation.py"
_INVOCATION_NONCE_BYTES = 16
_CONTAINER_OWNERSHIP_TOKEN_BYTES = 32
_CONTAINER_OWNERSHIP_LABEL = (
    "org.epistemic-foundry.generation-container"
)
_VOLUME_OWNERSHIP_LABEL = "org.epistemic-foundry.generation-volume"
_DOCKER_CONTEXT_ARGUMENTS = ("--context", "default")
_REPARSE_POINT = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x0400)
_GENERATION_JOURNAL_VERSION = 3
_LEGACY_GENERATION_JOURNAL_VERSION = 2
_VOLUME_STATES = frozenset({"ABSENT", "CLAIMED", "CREATED", "SEALED"})
_CONTAINER_ROLES = frozenset(role.value for role in CandidateContainerRole)
_GENERATION_JOURNAL_BYTE_CAP = 64 * 1024
_GENERATION_JOURNAL_RECORD_CAP = 32
_GENERATION_JOURNAL_NONCE_BYTES = 16
_GENERATION_JOURNAL_LOCK = threading.RLock()


class CandidateContainerRefused(RuntimeError):
    """The local adapter refused an unsafe or unlaunchable execution."""


@dataclass(frozen=True, slots=True)
class _PathPin:
    path: str
    device: int
    inode: int
    executable: bool


@dataclass(frozen=True, slots=True)
class _CandidateArtifact:
    artifact_id: str
    files: tuple[tuple[str, bytes], ...]
    directories: tuple[str, ...]
    reachable_resource_ids: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class _ExecutionAuthority:
    authority_id: str
    profile: dict[str, Any]
    lease: dict[str, Any]
    current_fencing_token: int
    now: str
    evaluator_bundle_id: str
    holdout_manifest_id: str
    requested_capabilities: tuple[str, ...]
    quotas: dict[str, int]


@dataclass(slots=True)
class _PipeCapture:
    retained: bytearray = field(default_factory=bytearray)
    byte_count: int = 0
    digest: Any = field(default_factory=hashlib.sha256)
    truncated: bool = False


@dataclass(frozen=True, slots=True)
class _PipeSnapshot:
    retained: bytes
    byte_count: int
    digest_hexdigest: str
    truncated: bool


@dataclass(slots=True)
class _OutputBudget:
    limit: int
    exceeded: threading.Event = field(default_factory=threading.Event)
    lock: threading.Lock = field(default_factory=threading.Lock)
    observed_bytes: int = 0
    retained_bytes: int = 0

    def observe(self, capture: _PipeCapture, chunk: bytes) -> None:
        with self.lock:
            capture.byte_count += len(chunk)
            capture.digest.update(chunk)
            self.observed_bytes += len(chunk)
            remaining = max(0, self.limit - self.retained_bytes)
            retained = chunk[:remaining]
            if retained:
                capture.retained.extend(retained)
                self.retained_bytes += len(retained)
            if len(retained) != len(chunk):
                capture.truncated = True
            if self.observed_bytes > self.limit:
                self.exceeded.set()

    def snapshot(
        self,
        stdout: _PipeCapture,
        stderr: _PipeCapture,
    ) -> tuple[_PipeSnapshot, _PipeSnapshot, int, int, bool]:
        with self.lock:
            return (
                _PipeSnapshot(
                    retained=bytes(stdout.retained),
                    byte_count=stdout.byte_count,
                    digest_hexdigest=stdout.digest.hexdigest(),
                    truncated=stdout.truncated,
                ),
                _PipeSnapshot(
                    retained=bytes(stderr.retained),
                    byte_count=stderr.byte_count,
                    digest_hexdigest=stderr.digest.hexdigest(),
                    truncated=stderr.truncated,
                ),
                self.observed_bytes,
                self.retained_bytes,
                self.exceeded.is_set(),
            )


@dataclass(slots=True)
class _StdinWrite:
    byte_count: int = 0
    complete: bool = False
    lock: threading.Lock = field(default_factory=threading.Lock)

    def observe(self, written: int) -> None:
        with self.lock:
            self.byte_count += written

    def finish(self, payload_size: int) -> None:
        with self.lock:
            self.complete = self.byte_count == payload_size

    def snapshot(self) -> tuple[int, bool]:
        with self.lock:
            return (self.byte_count, self.complete)


@dataclass(slots=True)
class _ProcessObservation:
    returncode: int | None
    stdout: _PipeSnapshot
    stderr: _PipeSnapshot
    output_bytes: int
    retained_output_bytes: int
    stdin_bytes_written: int
    stdin_complete: bool
    timed_out: bool
    output_limit_exceeded: bool
    capture_error: bool
    terminate_sent: bool
    kill_sent: bool
    stopped: bool
    started_monotonic: float
    wall_deadline_monotonic: float
    duration_seconds: float
    exit_observed_duration_seconds: float | None
    live_at_wall_deadline: bool | None

@dataclass(slots=True)
class _WallDeadlineObservation:
    started: float
    deadline: float
    exit_observed_at: float | None = None
    live_at_deadline: bool | None = None

    def observe(self, process: subprocess.Popen[bytes]) -> int | None:
        probe_started_at = time.monotonic()
        returncode = process.poll()
        probe_finished_at = time.monotonic()
        if returncode is None:
            if probe_started_at >= self.deadline:
                self.live_at_deadline = True
        elif self.exit_observed_at is None:
            self.exit_observed_at = probe_finished_at
            if probe_finished_at < self.deadline and self.live_at_deadline is None:
                self.live_at_deadline = False
        return returncode

    def exit_duration_seconds(self) -> float | None:
        if self.exit_observed_at is None:
            return None
        return max(0.0, self.exit_observed_at - self.started)

class _BoundedBytesIO(io.BytesIO):
    def __init__(self, limit: int) -> None:
        super().__init__()
        self._limit = limit

    def write(self, value: bytes | bytearray) -> int:
        if self.tell() > self._limit - len(value):
            _refuse("candidate tar exceeds the trusted artifact byte cap")
        return super().write(value)


def _refuse(message: str) -> None:
    raise CandidateContainerRefused(message)


def _snapshot_mapping(value: object, label: str, *, allowed_keys: frozenset[str], required_keys: frozenset[str] | None=None, captured_keys: frozenset[str] | None=None) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        _refuse(f'{label} must be a mapping')
    required = allowed_keys if required_keys is None else required_keys
    captured = required if captured_keys is None else captured_keys
    if not required.issubset(allowed_keys) or not captured.issubset(allowed_keys):
        raise AssertionError('trusted mapping shape is inconsistent')
    snapshot: dict[str, Any] = {}
    seen: set[str] = set()
    try:
        iterator = iter(value)
        while True:
            try:
                key = next(iterator)
            except StopIteration:
                break
            if len(seen) >= len(allowed_keys):
                _refuse(f'{label} is too large')
            if type(key) is not str:
                _refuse(f'{label} keys must be built-in strings')
            if key not in allowed_keys:
                _refuse(f'{label} contains an unsupported key')
            if key in seen:
                _refuse(f'{label} contains duplicate keys')
            seen.add(key)
            if key in captured:
                snapshot[key] = value[key]
    except CandidateContainerRefused:
        raise
    except (KeyboardInterrupt, SystemExit, GeneratorExit):
        raise
    except BaseException:
        raise CandidateContainerRefused(f'{label} could not be snapshotted') from None
    if not required.issubset(seen):
        _refuse(f'{label} does not contain its required keys')
    return snapshot

def _iter_bounded_sequence(value: object, label: str, *, maximum_items: int) -> Iterator[Any]:
    if isinstance(value, (str, bytes, bytearray)) or not isinstance(value, Sequence):
        _refuse(f'{label} must be a sequence')
    try:
        iterator = iter(value)
    except (KeyboardInterrupt, SystemExit, GeneratorExit):
        raise
    except BaseException:
        raise CandidateContainerRefused(f'{label} could not be snapshotted') from None
    item_count = 0
    while True:
        try:
            item = next(iterator)
        except StopIteration:
            return
        except (KeyboardInterrupt, SystemExit, GeneratorExit):
            raise
        except BaseException:
            raise CandidateContainerRefused(f'{label} could not be snapshotted') from None
        if item_count >= maximum_items:
            _refuse(f'{label} is too large')
        item_count += 1
        yield item

def _require_text(value: object, label: str, *, maximum: int=_MAX_TEXT_BYTES) -> str:
    if type(value) is not str or not value or '\x00' in value:
        _refuse(f'{label} must be a non-empty built-in string')
    try:
        encoded = str.encode(value, 'utf-8')
    except UnicodeEncodeError:
        _refuse(f'{label} must be UTF-8 encodable')
    if len(encoded) > maximum:
        _refuse(f'{label} is too large')
    return value

def _require_id(value: object, label: str) -> str:
    return _require_text(value, label, maximum=_MAX_ID_BYTES)

def _require_text_sequence(value: object, label: str, *, nonempty: bool) -> tuple[str, ...]:
    result: list[str] = []
    total_bytes = 0
    seen: set[str] = set()
    for item in _iter_bounded_sequence(value, label, maximum_items=_MAX_TEXT_BYTES):
        text = _require_text(item, label)
        encoded_size = len(str.encode(text, 'utf-8'))
        if total_bytes > _MAX_TEXT_BYTES - encoded_size:
            _refuse(f'{label} is too large')
        if text in seen:
            _refuse(f'{label} must not contain duplicates')
        seen.add(text)
        total_bytes += encoded_size
        result.append(text)
    if nonempty and (not result):
        _refuse(f'{label} must not be empty')
    return tuple(result)

def _require_text_list(value: object, label: str, *, nonempty: bool) -> list[str]:
    result: list[str] = []
    total_bytes = 0
    for item in _iter_bounded_sequence(value, label, maximum_items=_MAX_TEXT_BYTES):
        text = _require_text(item, label)
        encoded_size = len(str.encode(text, 'utf-8'))
        if total_bytes > _MAX_TEXT_BYTES - encoded_size:
            _refuse(f'{label} is too large')
        total_bytes += encoded_size
        result.append(text)
    if nonempty and (not result):
        _refuse(f'{label} must not be empty')
    return result

def _require_argv(value: object) -> tuple[str, ...]:
    result: list[str] = []
    total_bytes = 0
    for item in _iter_bounded_sequence(value, 'argv', maximum_items=_MAX_TEXT_BYTES):
        if type(item) is not str or '\x00' in item:
            _refuse('argv must contain only built-in strings without NUL characters')
        try:
            encoded = str.encode(item, 'utf-8')
        except UnicodeEncodeError:
            _refuse('argv must be UTF-8 encodable')
        if total_bytes > _MAX_TEXT_BYTES - len(encoded):
            _refuse('argv is too large')
        total_bytes += len(encoded)
        result.append(item)
    return tuple(result)


def _require_entrypoint(value: object) -> str:
    if type(value) is not str or not value.startswith("/") or "\x00" in value:
        _refuse("container entrypoint must be an absolute POSIX path")
    try:
        encoded = value.encode("utf-8", errors=WireToken.LOWER_STRICT.value)
    except UnicodeEncodeError:
        _refuse("container entrypoint must be UTF-8 encodable")
    parts = value.split("/")
    if (
        len(encoded) > _MAX_PORTABLE_PATH_BYTES
        or len(parts) < 2
        or any(part in {"", ".", ".."} for part in parts[1:])
    ):
        _refuse("container entrypoint must be a normalized absolute POSIX path")
    return value

def _positive_integer(value: object, label: str) -> int:
    if type(value) is not int or value <= 0:
        _refuse(f'{label} must be a positive built-in integer')
    if value > _MAX_SIGNED_QUOTA:
        _refuse(f'{label} cannot be represented safely')
    return value

def _require_boolean(value: object, label: str) -> bool:
    if type(value) is not bool:
        _refuse(f'{label} must be a built-in boolean')
    return value

def _optional_text(value: object, label: str, *, maximum: int=_MAX_TEXT_BYTES) -> str | None:
    if value is None:
        return None
    return _require_text(value, label, maximum=maximum)

def _async_callable(value: object) -> bool:
    try:
        call = getattr(value, '__call__', None)
        return inspect.iscoroutinefunction(value) or inspect.isasyncgenfunction(value) or inspect.iscoroutinefunction(call) or inspect.isasyncgenfunction(call)
    except (KeyboardInterrupt, SystemExit, GeneratorExit):
        raise
    except BaseException:
        return True

def _trusted_resolver(value: object, label: str) -> Callable[[str], object]:
    if not callable(value) or _async_callable(value):
        _refuse(f'{label} must be a trusted synchronous callable')
    return value

def _resolve_sync(resolver: Callable[[str], object], identifier: str, label: str) -> object:
    try:
        result = resolver(identifier)
    except Exception:
        raise CandidateContainerRefused(f'{label} resolver failed') from None
    try:
        asynchronous = inspect.isawaitable(result) or inspect.isasyncgen(result)
    except (KeyboardInterrupt, SystemExit, GeneratorExit):
        raise
    except BaseException:
        raise CandidateContainerRefused(f'{label} resolver returned an uninspectable result') from None
    if asynchronous:
        try:
            close = getattr(result, 'close', None)
            if callable(close):
                close()
        except (KeyboardInterrupt, SystemExit, GeneratorExit):
            raise
        except BaseException:
            pass
        _refuse(f'{label} resolver returned an asynchronous result')
    return result

def _portable_relative_path(value: object) -> str:
    path = _require_text(value, "candidate file path", maximum=_MAX_PORTABLE_PATH_BYTES)
    if unicodedata.normalize("NFC", path) != path:
        _refuse("candidate file paths must use NFC Unicode normalization")
    if (
        path.startswith("/")
        or path.endswith("/")
        or "//" in path
        or _PORTABLE_FORBIDDEN.search(path)
    ):
        _refuse("candidate file path must be portable and relative")
    components = path.split("/")
    for component in components:
        if component in {"", ".", ".."} or component.endswith((" ", ".")):
            _refuse("candidate file path must be portable and relative")
        if component.split(".", 1)[0].upper() in _WINDOWS_RESERVED:
            _refuse("candidate file path uses a reserved portable name")
    return path


def _implicit_directories(paths: Sequence[str]) -> tuple[str, ...]:
    directories: set[str] = set()
    for path in paths:
        components = path.split("/")[:-1]
        for index in range(1, len(components) + 1):
            directories.add("/".join(components[:index]))
    return tuple(sorted(directories, key=lambda item: (item.count("/"), item)))


def _tar_bytes_for_blocks(blocks: int) -> int:
    records = (blocks + _TAR_RECORD_BLOCKS - 1) // _TAR_RECORD_BLOCKS
    return records * _TAR_RECORD_BLOCKS * _TAR_BLOCK_BYTES


def _expected_tar_bytes(
    files: Sequence[tuple[str, bytes]],
    directories: Sequence[str],
) -> int:
    blocks = 3 + len(directories)
    for _, content in files:
        blocks += 1 + (len(content) + _TAR_BLOCK_BYTES - 1) // _TAR_BLOCK_BYTES
    return _tar_bytes_for_blocks(blocks)


def _snapshot_candidate_artifact(value: object, *, expected_artifact_id: str, trusted_byte_cap: int, disk_byte_cap: int) -> _CandidateArtifact:
    source = _snapshot_mapping(value, 'candidate artifact', allowed_keys=_CANDIDATE_KEYS)
    resolved_id = _require_id(source['candidate_artifact_id'], 'resolved candidate_artifact_id')
    if resolved_id != expected_artifact_id:
        _refuse('candidate resolver returned a different artifact identity')
    maximum_file_headers = max(0, trusted_byte_cap // _TAR_BLOCK_BYTES - 3)
    files: list[tuple[str, bytes]] = []
    path_keys: set[str] = set()
    directory_spellings: dict[str, str] = {}
    total_bytes = 0
    tar_blocks = 3
    content_limit = min(trusted_byte_cap, disk_byte_cap)
    for raw_file in _iter_bounded_sequence(source['files'], 'candidate artifact files', maximum_items=maximum_file_headers):
        file_source = _snapshot_mapping(raw_file, 'candidate file', allowed_keys=_CANDIDATE_FILE_KEYS)
        path = _portable_relative_path(file_source['path'])
        path_key = path.casefold()
        if path_key in path_keys:
            _refuse('candidate artifact contains duplicate portable paths')
        if path_key in directory_spellings:
            _refuse('candidate artifact path is both a file and a directory')
        pending_directories: list[tuple[str, str]] = []
        for directory in _implicit_directories((path,)):
            directory_key = directory.casefold()
            existing = directory_spellings.get(directory_key)
            if existing is not None:
                if existing != directory:
                    _refuse('candidate artifact contains colliding portable directories')
                continue
            if directory_key in path_keys:
                _refuse('candidate artifact path is both a file and a directory')
            pending_directories.append((directory_key, directory))
        content = file_source['bytes']
        if type(content) is not bytes:
            _refuse('candidate file content must be immutable in-memory bytes')
        next_total_bytes = total_bytes + len(content)
        if next_total_bytes > content_limit:
            _refuse('candidate artifact exceeds its trusted or profile byte cap')
        next_tar_blocks = tar_blocks + len(pending_directories) + 1 + (len(content) + _TAR_BLOCK_BYTES - 1) // _TAR_BLOCK_BYTES
        if _tar_bytes_for_blocks(next_tar_blocks) > trusted_byte_cap:
            _refuse('candidate tar exceeds the trusted artifact byte cap')
        path_keys.add(path_key)
        for directory_key, directory in pending_directories:
            directory_spellings[directory_key] = directory
        total_bytes = next_total_bytes
        tar_blocks = next_tar_blocks
        files.append((path, content))
    if not files:
        _refuse('candidate artifact must contain at least one regular file')
    files.sort(key=lambda item: item[0])
    directories = tuple(sorted(directory_spellings.values(), key=lambda item: (item.count('/'), item)))
    if _expected_tar_bytes(files, directories) > trusted_byte_cap:
        _refuse('candidate tar exceeds the trusted artifact byte cap')
    reachable = set(_require_text_sequence(source['reachable_resource_ids'], 'reachable_resource_ids', nonempty=False))
    reachable.add(resolved_id)
    return _CandidateArtifact(artifact_id=resolved_id, files=tuple(files), directories=directories, reachable_resource_ids=tuple(sorted(reachable)))


def _unique_json_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON member")
        result[key] = value
    return result


def _reject_json_constant(value: str) -> None:
    raise ValueError(f"non-finite JSON value {value!r}")


def _validate_candidate_implementation_binding(
    candidate: _CandidateArtifact,
    *,
    expected_candidate_content_hash: str,
    expected_source_hash: str,
    expected_target_id: str,
) -> None:
    files = dict(candidate.files)
    candidate_bytes = files.get("candidate.json")
    source_bytes = files.get(_IMPLEMENTATION_ARCHIVE_PATH)
    if type(candidate_bytes) is not bytes or type(source_bytes) is not bytes:
        _refuse("candidate artifact lacks its dossier or implementation source")
    try:
        document = json.loads(
            candidate_bytes.decode("utf-8", errors=WireToken.LOWER_STRICT.value),
            object_pairs_hook=_unique_json_object,
            parse_constant=_reject_json_constant,
        )
        source_text = source_bytes.decode("utf-8", errors=WireToken.LOWER_STRICT.value)
    except (UnicodeDecodeError, ValueError, RecursionError):
        _refuse("candidate implementation binding is not canonical UTF-8 JSON")
    if type(document) is not dict:
        _refuse("candidate implementation dossier must be an object")
    implementation_binding = document.get("implementation_binding")
    dossier = document.get("candidate_dossier")
    if type(dossier) is not dict and type(document.get("genome")) is dict:
        dossier = document
    dossier_binding = (
        dossier.get("implementation_binding") if type(dossier) is dict else None
    )
    source_hash = f"sha256:{hashlib.sha256(source_bytes).hexdigest()}"
    if (
        f"sha256:{hashlib.sha256(candidate_bytes).hexdigest()}"
        != expected_candidate_content_hash
        or source_hash != expected_source_hash
        or document.get("source_text") != source_text
        or document.get("source_hash") != source_hash
        or type(implementation_binding) is not dict
        or dossier_binding != implementation_binding
        or implementation_binding.get("implementation_source_hash") != source_hash
        or implementation_binding.get("target_id") != expected_target_id
    ):
        _refuse("candidate implementation bytes do not match the admitted dossier")


def _tar_info(name: str, *, directory: bool, size: int = 0) -> tarfile.TarInfo:
    info = tarfile.TarInfo(name=name)
    info.type = tarfile.DIRTYPE if directory else tarfile.REGTYPE
    info.mode = 0o555
    info.uid = 0
    info.gid = 0
    info.uname = ""
    info.gname = ""
    info.mtime = 0
    info.size = 0 if directory else size
    return info


def _build_candidate_tar(
    candidate: _CandidateArtifact,
    *,
    trusted_byte_cap: int,
) -> tuple[bytes, str]:
    stream = _BoundedBytesIO(trusted_byte_cap)
    try:
        with tarfile.open(
            fileobj=stream,
            mode="w",
            format=tarfile.USTAR_FORMAT,
        ) as archive:
            for directory in candidate.directories:
                archive.addfile(
                    _tar_info(
                        directory,
                        directory=True,
                    )
                )
            for path, content in candidate.files:
                archive.addfile(
                    _tar_info(
                        path,
                        directory=False,
                        size=len(content),
                    ),
                    io.BytesIO(content),
                )
        payload = stream.getvalue()
    except CandidateContainerRefused:
        raise
    except (OSError, tarfile.TarError, ValueError):
        raise CandidateContainerRefused(
            "candidate artifact could not be serialized safely"
        ) from None
    return payload, f"sha256:{hashlib.sha256(payload).hexdigest()}"


def _snapshot_profile(value: object) -> tuple[dict[str, Any], dict[str, int]]:
    source = _snapshot_mapping(value, 'authority profile', allowed_keys=_PROFILE_KEYS)
    quotas_source = _snapshot_mapping(source['quotas'], 'authority profile quotas', allowed_keys=_QUOTA_KEYS)
    quotas = {name: _positive_integer(quotas_source[name], f'quota {name}') for name in REQUIRED_QUOTAS}
    profile = {'profile_id': _require_id(source['profile_id'], 'profile_id'), 'profile_name': _require_text(source['profile_name'], 'profile_name'), 'declared_capabilities': _require_text_sequence(source['declared_capabilities'], 'declared_capabilities', nonempty=True), 'quotas': quotas, 'network_policy': _require_text(source['network_policy'], 'network_policy', maximum=_MAX_ID_BYTES), 'network_allowlist': _require_text_sequence(source['network_allowlist'], 'network_allowlist', nonempty=False), 'profile_hash': _require_id(source['profile_hash'], 'profile_hash')}
    return (profile, quotas)

def _snapshot_lease(value: object) -> dict[str, Any]:
    source = _snapshot_mapping(value, 'authority lease', allowed_keys=_LEASE_KEYS)
    revoked = _require_boolean(source['revoked'], 'lease revoked')
    revocation_reason = _optional_text(source['revocation_reason'], 'lease revocation_reason')
    if revoked and revocation_reason is None:
        _refuse('revoked lease must carry a revocation reason')
    if not revoked and revocation_reason is not None:
        _refuse('active lease must not carry a revocation reason')
    return {'lease_id': _require_id(source['lease_id'], 'lease_id'), 'principal_id': _require_id(source['principal_id'], 'lease principal_id'), 'principal_type': _require_text(source['principal_type'], 'lease principal_type', maximum=_MAX_ID_BYTES), 'capabilities': _require_text_sequence(source['capabilities'], 'lease capabilities', nonempty=True), 'resource_scopes': _require_text_sequence(source['resource_scopes'], 'lease resource_scopes', nonempty=True), 'issued_at': _require_text(source['issued_at'], 'lease issued_at'), 'expires_at': _require_text(source['expires_at'], 'lease expires_at'), 'fencing_token': _positive_integer(source['fencing_token'], 'lease fencing_token'), 'policy_hash': _require_id(source['policy_hash'], 'lease policy_hash'), 'approval_ids': _require_text_sequence(source['approval_ids'], 'lease approval_ids', nonempty=False), 'revoked': revoked, 'revocation_reason': revocation_reason, 'lease_hash': _require_id(source['lease_hash'], 'lease_hash')}

def _snapshot_execution_authority(value: object, *, authority_id: str) -> _ExecutionAuthority:
    source = _snapshot_mapping(value, 'execution authority', allowed_keys=_EXECUTION_AUTHORITY_KEYS, required_keys=_EXECUTION_AUTHORITY_REQUIRED_KEYS, captured_keys=_EXECUTION_AUTHORITY_KEYS)
    if 'authority_id' in source:
        resolved_authority_id = _require_id(source['authority_id'], 'resolved execution_authority_id')
        if resolved_authority_id != authority_id:
            _refuse('authority resolver returned a different authority identity')
    profile, quotas = _snapshot_profile(source['profile'])
    lease = _snapshot_lease(source['lease'])
    current_fence = _positive_integer(source['current_fencing_token'], 'current fencing token')
    if lease['fencing_token'] != current_fence:
        _refuse('lease fencing token is not current')
    requested = _require_text_sequence(source['requested_capabilities'], 'requested_capabilities', nonempty=True)
    if 'compute' not in requested:
        _refuse('requested_capabilities must include compute')
    return _ExecutionAuthority(authority_id=authority_id, profile=profile, lease=lease, current_fencing_token=current_fence, now=_require_text(source['now'], 'authority now'), evaluator_bundle_id=_require_id(source['evaluator_bundle_id'], 'evaluator_bundle_id'), holdout_manifest_id=_require_id(source['holdout_manifest_id'], 'holdout_manifest_id'), requested_capabilities=requested, quotas=quotas)

def _snapshot_execution_qualification(value: object) -> dict[str, Any]:
    source = _snapshot_mapping(value, 'execution qualification', allowed_keys=_EXECUTION_QUALIFICATION_KEYS)
    hard_limit_source = _snapshot_mapping(source['hard_limits'], 'execution qualification hard_limits', allowed_keys=_QUALIFICATION_HARD_LIMIT_KEYS)
    hard_limits: dict[str, int | None] = {}
    for name in LIMIT_DIMENSIONS:
        limit = hard_limit_source[name]
        if limit is not None and (type(limit) is not int or limit < 0):
            _refuse(f'execution qualification hard limit {name} must be null or a non-negative built-in integer')
        hard_limits[name] = limit
    qualification = {
        'budget_enforcement': _require_text(source['budget_enforcement'], 'execution qualification budget_enforcement', maximum=_MAX_ID_BYTES),
        'budget_hash': _require_id(source['budget_hash'], 'execution qualification budget_hash'),
        'budget_id': _require_id(source['budget_id'], 'execution qualification budget_id'),
        'candidate_kind': _require_text(source['candidate_kind'], 'execution qualification candidate_kind', maximum=_MAX_ID_BYTES),
        'capability_requirements': _require_text_list(source['capability_requirements'], 'execution qualification capability_requirements', nonempty=False),
        'effect_receipt_channel_id': _require_id(source['effect_receipt_channel_id'], 'execution qualification effect_receipt_channel_id'),
        'evaluator_bundle_hash': _require_id(source['evaluator_bundle_hash'], 'execution qualification evaluator_bundle_hash'),
        'hard_limits': hard_limits,
        'network_policy': _require_text(source['network_policy'], 'execution qualification network_policy', maximum=_MAX_ID_BYTES),
        'qualification_id': _require_id(source['qualification_id'], 'execution qualification qualification_id'),
        'safety_class': _require_text(source['safety_class'], 'execution qualification safety_class', maximum=_MAX_ID_BYTES),
        'sandbox_profile': _require_text(source['sandbox_profile'], 'execution qualification sandbox_profile', maximum=_MAX_ID_BYTES),
        'target_id': _require_id(source['target_id'], 'execution qualification target_id'),
        'threats_controlled': list(_require_text_sequence(source['threats_controlled'], 'execution qualification threats_controlled', nonempty=False)),
        'qualification_hash': _require_id(source['qualification_hash'], 'execution qualification hash'),
    }
    for hash_field in ('budget_hash', 'evaluator_bundle_hash', 'qualification_hash'):
        if _SHA256.fullmatch(qualification[hash_field]) is None:
            _refuse(f'execution qualification {hash_field} must use sha256:<64 lowercase hex>')
    derived_hash = hash_excluding(qualification, 'qualification_hash')
    if not hmac.compare_digest(qualification['qualification_hash'], derived_hash):
        _refuse('execution qualification does not re-derive its own hash')
    return qualification

def _permission_guard(
    authority: _ExecutionAuthority,
    reachable_resource_ids: Sequence[str],
) -> None:
    try:
        require_execution_permitted(
            profile=authority.profile,
            lease=authority.lease,
            requested_capabilities=authority.requested_capabilities,
            now=authority.now,
            evaluator_bundle_id=authority.evaluator_bundle_id,
            holdout_manifest_id=authority.holdout_manifest_id,
            reachable_resource_ids=reachable_resource_ids,
        )
    except Exception:
        raise CandidateContainerRefused(
            "candidate execution permission was refused"
        ) from None


def _path_key(value: str) -> str:
    return os.path.normcase(os.path.normpath(value))


def _is_link_or_junction(path: str, details: os.stat_result) -> bool:
    junction_check = getattr(os.path, "isjunction", None)
    is_junction = bool(junction_check(path)) if junction_check is not None else False
    attributes = int(getattr(details, "st_file_attributes", 0))
    return (
        stat.S_ISLNK(details.st_mode)
        or is_junction
        or bool(attributes & _REPARSE_POINT)
    )


def _is_network_path(raw: str, absolute: str) -> bool:
    if raw.startswith(("\\\\", "//")) or absolute.startswith(("\\\\", "//")):
        return True
    if os.name != "nt":
        return False
    drive, _ = os.path.splitdrive(absolute)
    if not drive:
        return True
    try:
        import ctypes

        drive_type = int(ctypes.windll.kernel32.GetDriveTypeW(f"{drive}\\"))
    except Exception:
        _refuse("trusted host path locality could not be verified")
    return drive_type == 4


def _ancestors_are_plain(path: str) -> bool:
    current = path
    while True:
        try:
            details = os.lstat(current)
        except (OSError, ValueError):
            return False
        if _is_link_or_junction(current, details):
            return False
        parent = os.path.dirname(current)
        if _path_key(parent) == _path_key(current):
            return True
        current = parent


def _pin_existing_path(
    value: str | os.PathLike[str],
    *,
    label: str,
    executable: bool = False,
) -> _PathPin:
    try:
        raw = os.fspath(value)
    except TypeError:
        _refuse(f'{label} is invalid')
    if type(raw) is not str:
        _refuse(f'{label} must resolve to a built-in string path')
    if not raw or '\x00' in raw or (not os.path.isabs(raw)):
        _refuse(f'{label} must be absolute')
    absolute = os.path.abspath(raw)
    if _is_network_path(raw, absolute):
        _refuse(f'{label} must be on a local filesystem')
    try:
        details = os.lstat(absolute)
        canonical = os.path.realpath(absolute, strict=True)
    except (OSError, ValueError):
        _refuse(f'{label} is unavailable')
    if _path_key(absolute) != _path_key(canonical) or not _ancestors_are_plain(absolute):
        _refuse(f'{label} must not cross a link, junction, or reparse point')
    if executable:
        if not stat.S_ISREG(details.st_mode) or not os.access(canonical, os.X_OK):
            _refuse('container runtime must be an executable regular file')
    elif not stat.S_ISDIR(details.st_mode):
        _refuse(f'{label} must be a directory')
    return _PathPin(path=canonical, device=int(details.st_dev), inode=int(details.st_ino), executable=executable)

def _verify_pin(pin: _PathPin, label: str) -> None:
    current = _pin_existing_path(
        pin.path,
        label=label,
        executable=pin.executable,
    )
    if current.device != pin.device or current.inode != pin.inode:
        _refuse(f"{label} changed after it was pinned")


def _is_within(path: str, parent: str) -> bool:
    try:
        common = os.path.commonpath((path, parent))
    except ValueError:
        return False
    return _path_key(common) == _path_key(parent) and _path_key(path) != _path_key(
        parent
    )


def _file_identity(details: os.stat_result) -> tuple[int, int, int, int, int, int]:
    return (
        int(details.st_dev),
        int(details.st_ino),
        int(details.st_mode),
        int(details.st_size),
        int(details.st_mtime_ns),
        int(details.st_ctime_ns),
    )


def _cross_api_file_identity(
    details: os.stat_result,
) -> tuple[int, int, int, int, int]:
    """Return fields stable between Windows path and descriptor stat APIs.

    Windows may report different permission bits and ``ctime`` for ``lstat``
    and ``fstat`` on the same open file.  File type, volume/file identity,
    size, and modification time remain comparable across those APIs.  Strong
    full identities are still used before/after within each API below.
    """
    return (
        int(details.st_dev),
        int(details.st_ino),
        int(stat.S_IFMT(details.st_mode)),
        int(details.st_size),
        int(details.st_mtime_ns),
    )


def _stable_file_digest(path: str) -> str:
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        before = os.lstat(path)
        descriptor = os.open(path, flags)
    except (OSError, ValueError):
        _refuse("container runtime could not be verified")
    digest = hashlib.sha256()
    try:
        opened = os.fstat(descriptor)
        if (
            not stat.S_ISREG(before.st_mode)
            or not stat.S_ISREG(opened.st_mode)
            or _cross_api_file_identity(before)
            != _cross_api_file_identity(opened)
        ):
            _refuse("container runtime changed while it was verified")
        while True:
            chunk = os.read(descriptor, _READ_CHUNK_BYTES)
            if not chunk:
                break
            digest.update(chunk)
        after_open = os.fstat(descriptor)
    except OSError:
        _refuse("container runtime could not be verified")
    finally:
        os.close(descriptor)
    try:
        after_path = os.lstat(path)
    except OSError:
        _refuse("container runtime changed while it was verified")
    if _file_identity(opened) != _file_identity(after_open) or _file_identity(
        before
    ) != _file_identity(after_path):
        _refuse("container runtime changed while it was verified")
    return f"sha256:{digest.hexdigest()}"


def _verify_runtime(
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_digest: str,
) -> None:
    _verify_pin(runtime_parent, "trusted runtime parent")
    _verify_pin(runtime, "container runtime")
    if not _is_within(runtime.path, runtime_parent.path):
        _refuse("container runtime escaped its trusted parent")
    observed = _stable_file_digest(runtime.path)
    if not hmac.compare_digest(observed, expected_digest):
        _refuse("container runtime digest does not match its trusted pin")


def _parse_image_reference(image_reference: object) -> tuple[str, str]:
    if type(image_reference) is not str or '\x00' in image_reference:
        _refuse('container image must be digest-pinned')
    matched = _IMAGE_REFERENCE.fullmatch(image_reference)
    if matched is None:
        _refuse('container image must use <name>@sha256:<64 lowercase hex>')
    return (image_reference, matched.group('digest'))

def _read_pipe(
    descriptor: int,
    capture: _PipeCapture,
    budget: _OutputBudget,
    capture_error: threading.Event,
    stopping: threading.Event,
) -> None:
    try:
        while not stopping.is_set():
            chunk = os.read(descriptor, _READ_CHUNK_BYTES)
            if not chunk:
                break
            if stopping.is_set():
                break
            budget.observe(capture, chunk)
    except Exception:
        if not stopping.is_set():
            capture_error.set()
    finally:
        _close_descriptor(descriptor)


def _write_stdin(
    descriptor: int,
    payload: bytes,
    state: _StdinWrite,
    stopping: threading.Event,
) -> None:
    try:
        remaining = memoryview(payload)
        while remaining and not stopping.is_set():
            written = os.write(descriptor, remaining[:_READ_CHUNK_BYTES])
            if written is None or written <= 0 or stopping.is_set():
                break
            state.observe(written)
            remaining = remaining[written:]
    except (BrokenPipeError, OSError, ValueError):
        pass
    finally:
        state.finish(len(payload))
        _close_descriptor(descriptor)


def _send_process_signal(process: subprocess.Popen[bytes], observation: _WallDeadlineObservation, *, kill: bool) -> bool:
    if observation.observe(process) is not None:
        return False
    try:
        if os.name == 'posix':
            os.killpg(process.pid, signal.SIGKILL if kill else signal.SIGTERM)
        elif kill:
            process.kill()
        else:
            process.terminate()
        return True
    except (OSError, ProcessLookupError):
        observation.observe(process)
        return False

def _wait_for_process_exit(process: subprocess.Popen[bytes], observation: _WallDeadlineObservation, timeout_seconds: float) -> bool:
    wait_deadline = time.monotonic() + timeout_seconds
    while True:
        if observation.observe(process) is not None:
            return True
        now = time.monotonic()
        if now >= wait_deadline:
            observation.observe(process)
            return False
        time.sleep(min(_POLL_SECONDS, max(0.0, wait_deadline - now)))

def _stop_process(process: subprocess.Popen[bytes], observation: _WallDeadlineObservation) -> tuple[bool, bool, bool]:
    terminate_sent = _send_process_signal(process, observation, kill=False)
    if _wait_for_process_exit(process, observation, _TERMINATE_GRACE_SECONDS):
        return (terminate_sent, False, True)
    kill_sent = _send_process_signal(process, observation, kill=True)
    stopped = _wait_for_process_exit(process, observation, _KILL_WAIT_SECONDS)
    return (terminate_sent, kill_sent, stopped)

def _join_thread_observing_process(thread: threading.Thread, *, process: subprocess.Popen[bytes], observation: _WallDeadlineObservation, timeout_seconds: float) -> None:
    join_deadline = time.monotonic() + timeout_seconds
    while thread.is_alive():
        remaining = join_deadline - time.monotonic()
        if remaining <= 0:
            break
        thread.join(timeout=min(_POLL_SECONDS, remaining))
        observation.observe(process)
    observation.observe(process)

def _close_stream(stream: BinaryIO | None) -> None:
    if stream is None:
        return
    try:
        stream.close()
    except Exception:
        pass


def _close_descriptor(descriptor: int | None) -> None:
    if descriptor is None:
        return
    try:
        os.close(descriptor)
    except OSError:
        pass


def _duplicate_stream_descriptor(stream: BinaryIO) -> int | None:
    descriptor = None
    try:
        descriptor = os.dup(stream.fileno())
        os.set_inheritable(descriptor, False)
        return descriptor
    except (AttributeError, OSError, TypeError, ValueError):
        _close_descriptor(descriptor)
        return None


def _popen_kwargs(cwd: str, *, attached_stdin: bool) -> dict[str, Any]:
    result: dict[str, Any] = {
        "bufsize": 0,
        "close_fds": True,
        "cwd": cwd,
        "env": {},
        "shell": False,
        "stderr": subprocess.PIPE,
        "stdin": subprocess.PIPE if attached_stdin else subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
    }
    if os.name == "posix":
        result["start_new_session"] = True
    elif os.name == "nt":
        result["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    return result


def _run_process(*, runtime: _PathPin, runtime_parent: _PathPin, expected_runtime_digest: str, trusted_cwd: _PathPin, arguments: Sequence[str], timeout_seconds: float, output_byte_cap: int, stdin_payload: bytes | None) -> _ProcessObservation:
    _verify_runtime(runtime, runtime_parent, expected_runtime_digest)
    _verify_pin(trusted_cwd, 'trusted host working directory')
    started = time.monotonic()
    wall_observation = _WallDeadlineObservation(started=started, deadline=started + timeout_seconds)
    try:
        process = subprocess.Popen([runtime.path, *_DOCKER_CONTEXT_ARGUMENTS, *arguments], **_popen_kwargs(trusted_cwd.path, attached_stdin=stdin_payload is not None))
    except (OSError, ValueError, subprocess.SubprocessError):
        raise CandidateContainerRefused('container runtime could not be launched') from None
    stdout_capture = _PipeCapture()
    stderr_capture = _PipeCapture()
    budget = _OutputBudget(output_byte_cap)
    stdin_state = _StdinWrite(complete=stdin_payload is None)
    capture_error = threading.Event()
    stopping = threading.Event()
    terminate_sent = False
    kill_sent = False
    stopped = True
    if process.stdout is None or process.stderr is None or (stdin_payload is not None and process.stdin is None):
        capture_error.set()
        stopping.set()
        terminate_sent, kill_sent, stopped = _stop_process(process, wall_observation)
        _close_stream(process.stdin)
        _close_stream(process.stdout)
        _close_stream(process.stderr)
        wall_observation.observe(process)
        stdout_snapshot, stderr_snapshot, output_bytes, retained_output_bytes, output_limit_exceeded = budget.snapshot(stdout_capture, stderr_capture)
        stdin_bytes_written, stdin_complete = stdin_state.snapshot()
        return _ProcessObservation(returncode=process.returncode, stdout=stdout_snapshot, stderr=stderr_snapshot, output_bytes=output_bytes, retained_output_bytes=retained_output_bytes, stdin_bytes_written=stdin_bytes_written, stdin_complete=stdin_complete, timed_out=False, output_limit_exceeded=output_limit_exceeded, capture_error=True, terminate_sent=terminate_sent, kill_sent=kill_sent, stopped=stopped, started_monotonic=started, wall_deadline_monotonic=wall_observation.deadline, duration_seconds=max(0.0, time.monotonic() - started), exit_observed_duration_seconds=wall_observation.exit_duration_seconds(), live_at_wall_deadline=wall_observation.live_at_deadline)
    stdout_descriptor = _duplicate_stream_descriptor(process.stdout)
    stderr_descriptor = _duplicate_stream_descriptor(process.stderr)
    stdin_descriptor = None if stdin_payload is None or process.stdin is None else _duplicate_stream_descriptor(process.stdin)
    if stdout_descriptor is None or stderr_descriptor is None or (stdin_payload is not None and stdin_descriptor is None):
        _close_descriptor(stdout_descriptor)
        _close_descriptor(stderr_descriptor)
        _close_descriptor(stdin_descriptor)
        capture_error.set()
        stopping.set()
        terminate_sent, kill_sent, stopped = _stop_process(process, wall_observation)
        _close_stream(process.stdin)
        _close_stream(process.stdout)
        _close_stream(process.stderr)
        wall_observation.observe(process)
        stdout_snapshot, stderr_snapshot, output_bytes, retained_output_bytes, output_limit_exceeded = budget.snapshot(stdout_capture, stderr_capture)
        stdin_bytes_written, stdin_complete = stdin_state.snapshot()
        return _ProcessObservation(returncode=process.returncode, stdout=stdout_snapshot, stderr=stderr_snapshot, output_bytes=output_bytes, retained_output_bytes=retained_output_bytes, stdin_bytes_written=stdin_bytes_written, stdin_complete=stdin_complete, timed_out=False, output_limit_exceeded=output_limit_exceeded, capture_error=True, terminate_sent=terminate_sent, kill_sent=kill_sent, stopped=stopped, started_monotonic=started, wall_deadline_monotonic=wall_observation.deadline, duration_seconds=max(0.0, time.monotonic() - started), exit_observed_duration_seconds=wall_observation.exit_duration_seconds(), live_at_wall_deadline=wall_observation.live_at_deadline)
    # Each worker exclusively owns a non-inheritable duplicate. Closing a descriptor
    # from another thread is not portable cancellation on POSIX or Windows and can
    # let its number be reused while a blocked syscall still exists.
    _close_stream(process.stdin)
    _close_stream(process.stdout)
    _close_stream(process.stderr)
    stdout_thread = threading.Thread(target=_read_pipe, args=(stdout_descriptor, stdout_capture, budget, capture_error, stopping), daemon=True, name='candidate-container-stdout')
    stderr_thread = threading.Thread(target=_read_pipe, args=(stderr_descriptor, stderr_capture, budget, capture_error, stopping), daemon=True, name='candidate-container-stderr')
    stdin_thread = None
    if stdin_payload is not None and stdin_descriptor is not None:
        stdin_thread = threading.Thread(target=_write_stdin, args=(stdin_descriptor, stdin_payload, stdin_state, stopping), daemon=True, name='candidate-container-stdin')
    threads = [stdout_thread, stderr_thread]
    if stdin_thread is not None:
        threads.append(stdin_thread)
    thread_descriptors = [(stdout_thread, stdout_descriptor), (stderr_thread, stderr_descriptor)]
    if stdin_thread is not None and stdin_descriptor is not None:
        thread_descriptors.append((stdin_thread, stdin_descriptor))
    started_threads: list[threading.Thread] = []
    try:
        for thread in threads:
            thread.start()
            started_threads.append(thread)
    except RuntimeError:
        capture_error.set()
        stopping.set()
        terminate_sent, kill_sent, stopped = _stop_process(process, wall_observation)
        for thread, descriptor in thread_descriptors:
            if thread not in started_threads:
                _close_descriptor(descriptor)
    timed_out = False
    if len(started_threads) == len(threads):
        while True:
            returncode = wall_observation.observe(process)
            if returncode is not None:
                break
            if wall_observation.live_at_deadline is True:
                timed_out = True
                stopping.set()
                terminate_sent, kill_sent, stopped = _stop_process(process, wall_observation)
                break
            if budget.exceeded.is_set() or capture_error.is_set():
                stopping.set()
                terminate_sent, kill_sent, stopped = _stop_process(process, wall_observation)
                break
            remaining = max(0.0, wall_observation.deadline - time.monotonic())
            time.sleep(min(_POLL_SECONDS, remaining))
    if stdin_thread is not None and stdin_thread in started_threads:
        _join_thread_observing_process(stdin_thread, process=process, observation=wall_observation, timeout_seconds=_THREAD_JOIN_SECONDS)
        if stdin_thread.is_alive():
            capture_error.set()
            stopping.set()
            _join_thread_observing_process(stdin_thread, process=process, observation=wall_observation, timeout_seconds=_THREAD_JOIN_SECONDS)
        if stdin_thread.is_alive():
            capture_error.set()
    for thread in (stdout_thread, stderr_thread):
        if thread in started_threads:
            _join_thread_observing_process(thread, process=process, observation=wall_observation, timeout_seconds=_THREAD_JOIN_SECONDS)
            if thread.is_alive():
                stopping.set()
                capture_error.set()
                _join_thread_observing_process(thread, process=process, observation=wall_observation, timeout_seconds=_THREAD_JOIN_SECONDS)
            if thread.is_alive():
                stopped = False
    _close_stream(process.stdin)
    _close_stream(process.stdout)
    _close_stream(process.stderr)
    wall_observation.observe(process)
    stdout_snapshot, stderr_snapshot, output_bytes, retained_output_bytes, output_limit_exceeded = budget.snapshot(stdout_capture, stderr_capture)
    stdin_bytes_written, stdin_complete = stdin_state.snapshot()
    return _ProcessObservation(returncode=process.returncode, stdout=stdout_snapshot, stderr=stderr_snapshot, output_bytes=output_bytes, retained_output_bytes=retained_output_bytes, stdin_bytes_written=stdin_bytes_written, stdin_complete=stdin_complete, timed_out=timed_out, output_limit_exceeded=output_limit_exceeded, capture_error=capture_error.is_set(), terminate_sent=terminate_sent, kill_sent=kill_sent, stopped=stopped, started_monotonic=started, wall_deadline_monotonic=wall_observation.deadline, duration_seconds=max(0.0, time.monotonic() - started), exit_observed_duration_seconds=wall_observation.exit_duration_seconds(), live_at_wall_deadline=wall_observation.live_at_deadline)

def _control_clean(result: _ProcessObservation) -> bool:
    return (
        result.returncode == 0
        and result.stdin_complete
        and not result.timed_out
        and not result.output_limit_exceeded
        and not result.capture_error
        and result.stopped
    )


def _run_control(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    arguments: Sequence[str],
    timeout_seconds: float,
    stdin_payload: bytes | None = None,
) -> _ProcessObservation:
    return _run_process(
        runtime=runtime,
        runtime_parent=runtime_parent,
        expected_runtime_digest=expected_runtime_digest,
        trusted_cwd=trusted_cwd,
        arguments=arguments,
        timeout_seconds=timeout_seconds,
        output_byte_cap=_CONTROL_OUTPUT_BYTES,
        stdin_payload=stdin_payload,
    )


def _force_remove_container(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    container_id: str,
) -> bool:
    if _CONTAINER_ID.fullmatch(container_id) is None:
        return False
    try:
        _verify_runtime(runtime, runtime_parent, expected_runtime_digest)
        _verify_pin(trusted_cwd, "trusted host working directory")
        kwargs: dict[str, Any] = {
            "close_fds": True,
            "cwd": trusted_cwd.path,
            "env": {},
            "shell": False,
            "stderr": subprocess.DEVNULL,
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.DEVNULL,
        }
        if os.name == "posix":
            kwargs["start_new_session"] = True
        elif os.name == "nt":
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        process = subprocess.Popen(
            [
                runtime.path,
                *_DOCKER_CONTEXT_ARGUMENTS,
                "container",
                "rm",
                "-f",
                "-v",
                container_id,
            ],
            **kwargs,
        )
        try:
            process.wait(timeout=_CLEANUP_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            cleanup_started = time.monotonic()
            cleanup_observation = _WallDeadlineObservation(
                started=cleanup_started,
                deadline=cleanup_started + _CLEANUP_TIMEOUT_SECONDS,
            )
            _stop_process(process, cleanup_observation)
            return False
        if process.returncode == 0:
            return True
        return _container_absence_confirmed(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            container_id=container_id,
        )
    except Exception:
        return False


def _container_absence_confirmed(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    container_id: str,
) -> bool:
    """Prove that the daemon has no container matching the full owned ID."""
    if _CONTAINER_ID.fullmatch(container_id) is None:
        return False
    try:
        result = _run_control(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            arguments=(
                "container",
                "ls",
                "--all",
                "--no-trunc",
                "--filter",
                f"id={container_id}",
                "--format",
                "{{.ID}}",
            ),
            timeout_seconds=_CLEANUP_TIMEOUT_SECONDS,
        )
    except CandidateContainerRefused:
        return False
    if not _control_clean(result):
        return False
    try:
        observed = bytes(result.stdout.retained).decode(
            "ascii", errors=WireToken.LOWER_STRICT.value
        )
    except UnicodeDecodeError:
        return False
    rows = [row.strip() for row in observed.splitlines() if row.strip()]
    return rows == []


def _container_name_absence_confirmed(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    container_name: str,
) -> bool:
    if _CONTAINER_NAME.fullmatch(container_name) is None:
        return False
    try:
        result = _run_control(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            arguments=(
                "container",
                "ls",
                "--all",
                "--no-trunc",
                "--filter",
                f"name={container_name}",
                "--format",
                "{{.ID}}",
            ),
            timeout_seconds=_CLEANUP_TIMEOUT_SECONDS,
        )
    except CandidateContainerRefused:
        return False
    if not _control_clean(result):
        return False
    try:
        observed = bytes(result.stdout.retained).decode(
            "ascii", errors=WireToken.LOWER_STRICT.value
        )
    except UnicodeDecodeError:
        return False
    rows = [row.strip() for row in observed.splitlines() if row.strip()]
    return rows == []


def _volume_absence_confirmed(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    volume_name: str,
) -> bool:
    if _CANDIDATE_VOLUME_NAME.fullmatch(volume_name) is None:
        return False
    try:
        result = _run_control(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            arguments=(
                "volume",
                "ls",
                "--filter",
                f"name=^{volume_name}$",
                "--format",
                "{{.Name}}",
            ),
            timeout_seconds=_CLEANUP_TIMEOUT_SECONDS,
        )
    except CandidateContainerRefused:
        return False
    if not _control_clean(result):
        return False
    try:
        observed = bytes(result.stdout.retained).decode(
            "ascii", errors=WireToken.LOWER_STRICT.value
        )
    except UnicodeDecodeError:
        return False
    rows = [row.strip() for row in observed.splitlines() if row.strip()]
    return rows == []


def _inspect_volume(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    volume_name: str,
    timeout_seconds: float,
) -> Mapping[str, Any] | None:
    if _CANDIDATE_VOLUME_NAME.fullmatch(volume_name) is None:
        return None
    try:
        result = _run_control(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            arguments=("volume", "inspect", volume_name),
            timeout_seconds=timeout_seconds,
        )
    except CandidateContainerRefused:
        return None
    payload = _decode_control_json(result)
    if (
        not isinstance(payload, list)
        or len(payload) != 1
        or not isinstance(payload[0], Mapping)
    ):
        return None
    return payload[0]


def _validate_owned_volume(
    record: Mapping[str, Any], *, volume_name: str, ownership_token: str
) -> bool:
    labels = record.get("Labels")
    options = record.get("Options")
    return (
        record.get("Name") == volume_name
        and record.get("Driver") == "local"
        and (record.get("Scope") is None or record.get("Scope") == "local")
        and isinstance(labels, Mapping)
        and dict(labels) == {_VOLUME_OWNERSHIP_LABEL: ownership_token}
        and (options is None or options == {})
    )


def _force_remove_volume(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    volume_name: str,
) -> bool:
    if _CANDIDATE_VOLUME_NAME.fullmatch(volume_name) is None:
        return False
    try:
        result = _run_control(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            arguments=("volume", "rm", "-f", volume_name),
            timeout_seconds=_CLEANUP_TIMEOUT_SECONDS,
        )
    except CandidateContainerRefused:
        return False
    if _control_clean(result):
        return True
    return _volume_absence_confirmed(
        runtime=runtime,
        runtime_parent=runtime_parent,
        expected_runtime_digest=expected_runtime_digest,
        trusted_cwd=trusted_cwd,
        volume_name=volume_name,
    )


def _force_remove_claimed_volume(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    volume_name: str | None,
    ownership_token: str,
) -> bool:
    """Remove only the exact named volume carrying this ownership token."""
    if volume_name is None:
        return True
    if (
        _CANDIDATE_VOLUME_NAME.fullmatch(volume_name) is None
        or _CONTAINER_OWNERSHIP_TOKEN.fullmatch(ownership_token) is None
    ):
        return False
    for observation in range(2):
        record = _inspect_volume(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            volume_name=volume_name,
            timeout_seconds=_CLEANUP_TIMEOUT_SECONDS,
        )
        if record is None:
            if not _volume_absence_confirmed(
                runtime=runtime,
                runtime_parent=runtime_parent,
                expected_runtime_digest=expected_runtime_digest,
                trusted_cwd=trusted_cwd,
                volume_name=volume_name,
            ):
                return False
            if observation == 0:
                time.sleep(_CLAIM_ABSENCE_STABILITY_SECONDS)
                continue
            return True
        if not _validate_owned_volume(
            record,
            volume_name=volume_name,
            ownership_token=ownership_token,
        ):
            return False
        if not _force_remove_volume(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            volume_name=volume_name,
        ):
            return False
        return _volume_absence_confirmed(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            volume_name=volume_name,
        )
    return False


def _create_owned_volume(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    volume_name: str,
    ownership_token: str,
    control_timeout: float,
) -> None:
    if (
        _CANDIDATE_VOLUME_NAME.fullmatch(volume_name) is None
        or _CONTAINER_OWNERSHIP_TOKEN.fullmatch(ownership_token) is None
    ):
        _refuse("candidate volume ownership claim is invalid")
    for observation in range(2):
        if not _volume_absence_confirmed(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            volume_name=volume_name,
        ):
            _refuse("candidate volume name is not fresh")
        if observation == 0:
            time.sleep(_CLAIM_ABSENCE_STABILITY_SECONDS)
    result = _run_control(
        runtime=runtime,
        runtime_parent=runtime_parent,
        expected_runtime_digest=expected_runtime_digest,
        trusted_cwd=trusted_cwd,
        arguments=(
            "volume",
            "create",
            "--driver",
            "local",
            "--label",
            f"{_VOLUME_OWNERSHIP_LABEL}={ownership_token}",
            volume_name,
        ),
        timeout_seconds=control_timeout,
    )
    try:
        observed = bytes(result.stdout.retained).decode(
            "ascii", errors=WireToken.LOWER_STRICT.value
        ).strip()
    except UnicodeDecodeError:
        observed = ""
    if not _control_clean(result) or observed != volume_name:
        _refuse("candidate volume create did not resolve cleanly")


def _force_remove_claimed_container(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    container_name: str,
    ownership_token: str,
    container_id: str | None,
) -> bool:
    """Remove only the daemon object carrying this exact pre-create claim."""
    if (
        _CONTAINER_NAME.fullmatch(container_name) is None
        or _CONTAINER_OWNERSHIP_TOKEN.fullmatch(ownership_token) is None
        or (
            container_id is not None
            and _CONTAINER_ID.fullmatch(container_id) is None
        )
    ):
        return False
    if container_id is not None:
        return _force_remove_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            container_id=container_id,
        )
    for observation in range(2):
        try:
            result = _run_control(
                runtime=runtime,
                runtime_parent=runtime_parent,
                expected_runtime_digest=expected_runtime_digest,
                trusted_cwd=trusted_cwd,
                arguments=("container", "inspect", container_name),
                timeout_seconds=_CLEANUP_TIMEOUT_SECONDS,
            )
        except CandidateContainerRefused:
            return False
        payload = _decode_control_json(result)
        if payload is None:
            if not _container_name_absence_confirmed(
                runtime=runtime,
                runtime_parent=runtime_parent,
                expected_runtime_digest=expected_runtime_digest,
                trusted_cwd=trusted_cwd,
                container_name=container_name,
            ):
                return False
            if observation == 0:
                time.sleep(_CLAIM_ABSENCE_STABILITY_SECONDS)
                continue
            return True
        if (
            not isinstance(payload, list)
            or len(payload) != 1
            or not isinstance(payload[0], Mapping)
        ):
            return False
        record = payload[0]
        config = record.get("Config")
        labels = config.get("Labels") if isinstance(config, Mapping) else None
        observed_id = record.get("Id")
        if (
            record.get("Name") != f"/{container_name}"
            or not isinstance(labels, Mapping)
            or labels.get(_CONTAINER_OWNERSHIP_LABEL) != ownership_token
            or type(observed_id) is not str
            or _CONTAINER_ID.fullmatch(observed_id) is None
        ):
            return False
        return _force_remove_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            container_id=observed_id,
        )
    return False


def _generation_journal_path() -> str | None:
    raw = os.environ.get(_GENERATION_CONTAINER_JOURNAL_ENV)
    if raw is None:
        return None
    if type(raw) is not str or not raw or "\x00" in raw or not os.path.isabs(raw):
        _refuse("generation container journal path is invalid")
    absolute = os.path.abspath(raw)
    normalized = os.path.normpath(raw)
    if (
        raw != normalized
        or _path_key(normalized) != _path_key(absolute)
        or _GENERATION_JOURNAL_NAME.fullmatch(os.path.basename(absolute)) is None
        or _is_network_path(raw, absolute)
    ):
        _refuse("generation container journal path is invalid")
    parent = _pin_existing_path(
        os.path.dirname(absolute), label="generation journal directory"
    )
    if _path_key(parent.path) != _path_key(os.path.dirname(absolute)):
        _refuse("generation container journal directory is not canonical")
    return absolute


def _journal_pin(value: object, label: str, *, executable: bool) -> _PathPin:
    if type(value) is not dict or set(value) != {
        "device",
        "executable",
        "inode",
        "path",
    }:
        _refuse(f"{label} pin is malformed")
    path = value.get("path")
    device = value.get("device")
    inode = value.get("inode")
    if (
        type(path) is not str
        or not path
        or type(device) is not int
        or device < 0
        or type(inode) is not int
        or inode < 0
        or value.get("executable") is not executable
    ):
        _refuse(f"{label} pin is malformed")
    return _PathPin(
        path=path,
        device=device,
        inode=inode,
        executable=executable,
    )


def _journal_record(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    container_name: str,
    container_role: str,
    ownership_token: str,
    container_id: str | None,
    volume_name: str | None,
    volume_state: str,
) -> dict[str, Any]:
    return {
        "container_id": container_id,
        "container_name": container_name,
        "container_role": container_role,
        "expected_runtime_digest": expected_runtime_digest,
        "ownership_token": ownership_token,
        "runtime": {
            "path": runtime.path,
            "device": runtime.device,
            "inode": runtime.inode,
            "executable": runtime.executable,
        },
        "runtime_parent": {
            "path": runtime_parent.path,
            "device": runtime_parent.device,
            "inode": runtime_parent.inode,
            "executable": runtime_parent.executable,
        },
        "trusted_cwd": {
            "path": trusted_cwd.path,
            "device": trusted_cwd.device,
            "inode": trusted_cwd.inode,
            "executable": trusted_cwd.executable,
        },
        "volume_name": volume_name,
        "volume_state": volume_state,
    }


def _validated_journal_record(
    value: object,
) -> tuple[
    _PathPin,
    _PathPin,
    str,
    _PathPin,
    str,
    str,
    str,
    str | None,
    str | None,
    str,
]:
    if type(value) is not dict or set(value) != {
        "container_id",
        "container_name",
        "container_role",
        "expected_runtime_digest",
        "ownership_token",
        "runtime",
        "runtime_parent",
        "trusted_cwd",
        "volume_name",
        "volume_state",
    }:
        _refuse("generation container journal record is malformed")
    container_id = value.get("container_id")
    container_name = value.get("container_name")
    container_role = value.get("container_role")
    ownership_token = value.get("ownership_token")
    volume_name = value.get("volume_name")
    volume_state = value.get("volume_state")
    digest = value.get("expected_runtime_digest")
    if (
        (
            container_id is not None
            and (
                type(container_id) is not str
                or _CONTAINER_ID.fullmatch(container_id) is None
            )
        )
        or type(container_name) is not str
        or _CONTAINER_NAME.fullmatch(container_name) is None
        or type(container_role) is not str
        or container_role not in _CONTAINER_ROLES
        or (
            container_role == "STAGING"
            and _STAGING_CONTAINER_NAME.fullmatch(container_name) is None
        )
        or (
            container_role == CandidateContainerRole.EXECUTION.value
            and _EXECUTION_CONTAINER_NAME.fullmatch(container_name) is None
        )
        or type(ownership_token) is not str
        or _CONTAINER_OWNERSHIP_TOKEN.fullmatch(ownership_token) is None
        or type(volume_state) is not str
        or volume_state not in _VOLUME_STATES
        or (
            volume_name is None
            and volume_state != "ABSENT"
        )
        or (
            volume_name is not None
            and (
                type(volume_name) is not str
                or _CANDIDATE_VOLUME_NAME.fullmatch(volume_name) is None
                or volume_state == "ABSENT"
            )
        )
        or type(digest) is not str
        or _SHA256.fullmatch(digest) is None
    ):
        _refuse("generation container journal record is malformed")
    runtime = _journal_pin(value.get("runtime"), "runtime", executable=True)
    runtime_parent = _journal_pin(
        value.get("runtime_parent"), "runtime parent", executable=False
    )
    trusted_cwd = _journal_pin(
        value.get("trusted_cwd"), "trusted cwd", executable=False
    )
    return (
        runtime,
        runtime_parent,
        digest,
        trusted_cwd,
        container_name,
        container_role,
        ownership_token,
        container_id,
        volume_name,
        volume_state,
    )


def _normalize_legacy_journal_record(value: object) -> dict[str, Any]:
    if type(value) is not dict or set(value) != {
        "container_id",
        "container_name",
        "expected_runtime_digest",
        "ownership_token",
        "runtime",
        "runtime_parent",
        "trusted_cwd",
    }:
        _refuse("legacy generation container journal record is malformed")
    container_id = value.get("container_id")
    container_name = value.get("container_name")
    ownership_token = value.get("ownership_token")
    digest = value.get("expected_runtime_digest")
    if (
        (
            container_id is not None
            and (
                type(container_id) is not str
                or _CONTAINER_ID.fullmatch(container_id) is None
            )
        )
        or type(container_name) is not str
        or _EXECUTION_CONTAINER_NAME.fullmatch(container_name) is None
        or type(ownership_token) is not str
        or _CONTAINER_OWNERSHIP_TOKEN.fullmatch(ownership_token) is None
        or type(digest) is not str
        or _SHA256.fullmatch(digest) is None
    ):
        _refuse("legacy generation container journal record is malformed")
    runtime = _journal_pin(value.get("runtime"), "runtime", executable=True)
    runtime_parent = _journal_pin(
        value.get("runtime_parent"), "runtime parent", executable=False
    )
    trusted_cwd = _journal_pin(
        value.get("trusted_cwd"), "trusted cwd", executable=False
    )
    return _journal_record(
        runtime=runtime,
        runtime_parent=runtime_parent,
        expected_runtime_digest=digest,
        trusted_cwd=trusted_cwd,
        container_name=container_name,
        container_role=CandidateContainerRole.EXECUTION.value,
        ownership_token=ownership_token,
        container_id=container_id,
        volume_name=None,
        volume_state="ABSENT",
    )


def _read_generation_journal(path: str) -> list[dict[str, Any]]:
    try:
        details = os.lstat(path)
    except FileNotFoundError:
        return []
    except OSError:
        _refuse("generation container journal is unavailable")
    if (
        not stat.S_ISREG(details.st_mode)
        or details.st_size <= 0
        or details.st_size > _GENERATION_JOURNAL_BYTE_CAP
        or _is_link_or_junction(path, details)
    ):
        _refuse("generation container journal is malformed")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        descriptor = os.open(path, flags)
        with os.fdopen(descriptor, "rb") as stream:
            raw = stream.read(_GENERATION_JOURNAL_BYTE_CAP + 1)
    except OSError:
        _refuse("generation container journal is unavailable")
    try:
        value = json.loads(raw.decode("utf-8", errors=WireToken.LOWER_STRICT.value))
    except (UnicodeDecodeError, json.JSONDecodeError):
        _refuse("generation container journal is malformed")
    if (
        type(value) is not dict
        or set(value) != {"records", "version"}
        or type(value.get("version")) is not int
        or value.get("version")
        not in {
            _LEGACY_GENERATION_JOURNAL_VERSION,
            _GENERATION_JOURNAL_VERSION,
        }
        or type(value.get("records")) is not list
        or len(value["records"]) > _GENERATION_JOURNAL_RECORD_CAP
    ):
        _refuse("generation container journal is malformed")
    records = (
        [
            _normalize_legacy_journal_record(record)
            for record in value["records"]
        ]
        if value["version"] == _LEGACY_GENERATION_JOURNAL_VERSION
        else value["records"]
    )
    identities: set[tuple[str, str, str | None]] = set()
    for record in records:
        validated = _validated_journal_record(record)
        container_name = validated[4]
        ownership_token = validated[6]
        volume_name = validated[8]
        identity = (container_name, ownership_token, volume_name)
        if identity in identities:
            _refuse("generation container journal contains duplicate resources")
        identities.add(identity)
    return records


def _write_generation_journal(path: str, records: Sequence[Mapping[str, Any]]) -> None:
    if not records:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        except OSError:
            _refuse("generation container journal could not be cleared")
        return
    payload = json.dumps(
        {"records": list(records), "version": _GENERATION_JOURNAL_VERSION},
        allow_nan=False,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    if len(payload) > _GENERATION_JOURNAL_BYTE_CAP:
        _refuse("generation container journal exceeds its byte cap")
    try:
        nonce = os.urandom(_GENERATION_JOURNAL_NONCE_BYTES).hex()
    except OSError:
        _refuse("generation container journal nonce is unavailable")
    temporary = (
        f"{path}.{os.getpid()}.{threading.get_ident()}.{nonce}.tmp"
    )
    descriptor: int | None = None
    try:
        flags = (
            os.O_CREAT
            | os.O_EXCL
            | os.O_WRONLY
            | getattr(os, "O_BINARY", 0)
        )
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        descriptor = os.open(
            temporary,
            flags,
            0o600,
        )
        with os.fdopen(descriptor, "wb") as stream:
            descriptor = None
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except OSError:
        if descriptor is not None:
            os.close(descriptor)
        try:
            os.unlink(temporary)
        except OSError:
            pass
        _refuse("generation container journal could not be persisted")


def _register_generation_resources(record: Mapping[str, Any]) -> str | None:
    _validated_journal_record(record)
    path = _generation_journal_path()
    if path is None:
        return None
    with _GENERATION_JOURNAL_LOCK:
        if _read_generation_journal(path):
            _refuse("prior generation resources are not quiescent")
        _write_generation_journal(path, [record])
    return path


def _replace_generation_resource_record(
    journal_path: str | None,
    expected_record: Mapping[str, Any],
    replacement_record: Mapping[str, Any],
    *,
    error_message: str,
) -> None:
    if journal_path is None:
        return
    _validated_journal_record(expected_record)
    _validated_journal_record(replacement_record)
    with _GENERATION_JOURNAL_LOCK:
        if _read_generation_journal(journal_path) != [dict(expected_record)]:
            _refuse(error_message)
        _write_generation_journal(journal_path, [replacement_record])


def _unregister_generation_resources(
    journal_path: str | None,
    expected_record: Mapping[str, Any],
) -> bool:
    if journal_path is None:
        return True
    try:
        _validated_journal_record(expected_record)
        with _GENERATION_JOURNAL_LOCK:
            records = _read_generation_journal(journal_path)
            if records != [dict(expected_record)]:
                return False
            _write_generation_journal(journal_path, [])
        return True
    except CandidateContainerRefused:
        return False


def quiesce_generation_candidate_containers(journal_path: str) -> None:
    """Force-remove every owned container and volume for one generation."""
    expected = _generation_journal_path()
    if expected is None or _path_key(expected) != _path_key(journal_path):
        _refuse("generation container journal is not process-bound")
    with _GENERATION_JOURNAL_LOCK:
        records = _read_generation_journal(expected)
        remaining: list[dict[str, Any]] = []
        for record in records:
            (
                runtime,
                runtime_parent,
                digest,
                trusted_cwd,
                container_name,
                _container_role,
                ownership_token,
                container_id,
                volume_name,
                _volume_state,
            ) = _validated_journal_record(record)
            container_removed = _force_remove_claimed_container(
                runtime=runtime,
                runtime_parent=runtime_parent,
                expected_runtime_digest=digest,
                trusted_cwd=trusted_cwd,
                container_name=container_name,
                ownership_token=ownership_token,
                container_id=container_id,
            )
            volume_removed = container_removed and _force_remove_claimed_volume(
                runtime=runtime,
                runtime_parent=runtime_parent,
                expected_runtime_digest=digest,
                trusted_cwd=trusted_cwd,
                volume_name=volume_name,
                ownership_token=ownership_token,
            )
            if not (container_removed and volume_removed):
                remaining.append(record)
        _write_generation_journal(expected, remaining)
        if remaining:
            _refuse("generation resource quiescence could not be confirmed")


def _decode_control_json(result: _ProcessObservation) -> object | None:
    if not _control_clean(result):
        return None
    try:
        return json.loads(bytes(result.stdout.retained).decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None


def _inspect_image_volumes(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    image_reference: str,
    control_timeout: float,
) -> None:
    result = _run_control(
        runtime=runtime,
        runtime_parent=runtime_parent,
        expected_runtime_digest=expected_runtime_digest,
        trusted_cwd=trusted_cwd,
        arguments=(
            "image",
            "inspect",
            "--format",
            "{{json .Config.Volumes}}",
            image_reference,
        ),
        timeout_seconds=control_timeout,
    )
    volumes = _decode_control_json(result)
    if volumes is None:
        stripped = bytes(result.stdout.retained).strip()
        if _control_clean(result) and stripped == b"null":
            return
        _refuse("container image configuration could not be inspected safely")
    if not isinstance(volumes, Mapping) or volumes:
        _refuse("container image declares writable volumes")


def _cpu_controls(quotas: Mapping[str, int]) -> tuple[int, int]:
    numerator = quotas["cpu_seconds"] * _CFS_PERIOD_US
    quota_us = numerator // quotas["wall_clock_seconds"]
    if quota_us < _CFS_MIN_QUOTA_US or quota_us > _MAX_SIGNED_QUOTA:
        _refuse("CPU quota cannot be represented safely by the container runtime")
    return _CFS_PERIOD_US, quota_us


def _writable_mount_budgets(quotas: Mapping[str, int]) -> tuple[int, int]:
    disk_bytes = quotas["disk_write_bytes"]
    if disk_bytes < 2:
        _refuse("disk quota cannot bound both tmpfs and shared memory")
    tmp_bytes = disk_bytes // 2
    return tmp_bytes, disk_bytes - tmp_bytes


def _container_create_arguments(
    *,
    container_name: str,
    ownership_token: str,
    candidate_volume_name: str,
    candidate_volume_read_only: bool,
    image_reference: str,
    entrypoint: str,
    argv: Sequence[str],
    quotas: Mapping[str, int],
) -> tuple[str, ...]:
    if (
        _CONTAINER_NAME.fullmatch(container_name) is None
        or _CONTAINER_OWNERSHIP_TOKEN.fullmatch(ownership_token) is None
        or _CANDIDATE_VOLUME_NAME.fullmatch(candidate_volume_name) is None
        or type(candidate_volume_read_only) is not bool
    ):
        _refuse("container ownership claim is invalid")
    cpu_period, cpu_quota = _cpu_controls(quotas)
    tmp_bytes, shm_bytes = _writable_mount_budgets(quotas)
    candidate_mount = (
        "type=volume,"
        f"src={candidate_volume_name},"
        f"dst={_CANDIDATE_DIRECTORY},"
        + ("readonly," if candidate_volume_read_only else "")
        + "volume-nocopy"
    )
    return (
        "container",
        "create",
        "--name",
        container_name,
        "--label",
        f"{_CONTAINER_OWNERSHIP_LABEL}={ownership_token}",
        "--pull",
        "never",
        "--network",
        "none",
        "--restart",
        "no",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        "65532:65532",
        "--pids-limit",
        str(quotas["process_count"]),
        "--memory",
        f"{quotas['memory_bytes']}b",
        "--memory-swap",
        f"{quotas['memory_bytes']}b",
        "--memory-swappiness",
        "0",
        "--cpu-period",
        str(cpu_period),
        "--cpu-quota",
        str(cpu_quota),
        "--ulimit",
        f"cpu={quotas['cpu_seconds']}:{quotas['cpu_seconds']}",
        "--tmpfs",
        f"/tmp:rw,noexec,nosuid,nodev,size={tmp_bytes},mode=1777",
        "--mount",
        candidate_mount,
        "--shm-size",
        f"{shm_bytes}b",
        "--ipc",
        "private",
        "--cgroupns",
        "private",
        "--no-healthcheck",
        "--workdir",
        _CANDIDATE_DIRECTORY,
        "--interactive",
        "--log-driver",
        "none",
        "--entrypoint",
        entrypoint,
        image_reference,
        *argv,
    )


def _create_container(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    arguments: Sequence[str],
    control_timeout: float,
) -> str:
    result = _run_control(
        runtime=runtime,
        runtime_parent=runtime_parent,
        expected_runtime_digest=expected_runtime_digest,
        trusted_cwd=trusted_cwd,
        arguments=arguments,
        timeout_seconds=control_timeout,
    )
    identifier = bytes(result.stdout.retained).decode("ascii", errors="ignore").strip()
    owned_id = identifier if _CONTAINER_ID.fullmatch(identifier) else None
    if _control_clean(result) and owned_id is not None:
        return owned_id
    if owned_id is not None:
        cleaned = _force_remove_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            container_id=owned_id,
        )
        if not cleaned:
            _refuse("owned container creation outcome could not be cleaned up safely")
    _refuse("container create did not return a clean owned identifier")


def _inspect_container(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    container_id: str,
    timeout_seconds: float,
) -> Mapping[str, Any] | None:
    try:
        result = _run_control(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            arguments=("container", "inspect", container_id),
            timeout_seconds=timeout_seconds,
        )
    except CandidateContainerRefused:
        return None
    payload = _decode_control_json(result)
    if (
        not isinstance(payload, list)
        or len(payload) != 1
        or not isinstance(payload[0], Mapping)
    ):
        return None
    return payload[0]


def _empty_sequence(value: object) -> bool:
    return value is None or value == [] or value == ()


def _validate_host_candidate_mount(
    value: object, *, volume_name: str, read_only: bool
) -> bool:
    if not isinstance(value, Mapping):
        return False
    volume_options = value.get("VolumeOptions")
    if not isinstance(volume_options, Mapping):
        return False
    driver_config = volume_options.get("DriverConfig")
    driver_config_valid = driver_config in (None, {}) or (
        isinstance(driver_config, Mapping)
        and driver_config.get("Name") in (None, "")
        and driver_config.get("Options") in (None, {})
    )
    return (
        value.get("Type") == "volume"
        and value.get("Source") == volume_name
        and value.get("Target") == _CANDIDATE_DIRECTORY
        and (
            value.get("ReadOnly") is True
            if read_only
            else value.get("ReadOnly") in (None, False)
        )
        and value.get("Consistency") in (None, "")
        and value.get("BindOptions") is None
        and value.get("TmpfsOptions") is None
        and value.get("ImageOptions") is None
        and volume_options.get("NoCopy") is True
        and volume_options.get("Labels") in (None, {})
        and volume_options.get("Subpath") in (None, "")
        and driver_config_valid
    )


def _validate_created_container(
    record: Mapping[str, Any],
    *,
    container_id: str,
    container_name: str,
    ownership_token: str,
    candidate_volume_name: str,
    candidate_volume_read_only: bool,
    image_reference: str,
    entrypoint: str,
    argv: Sequence[str],
    quotas: Mapping[str, int],
) -> bool:
    host = record.get("HostConfig")
    config = record.get("Config")
    mounts = record.get("Mounts")
    if not isinstance(host, Mapping) or not isinstance(config, Mapping):
        return False
    if not isinstance(mounts, list):
        return False
    if (
        _CANDIDATE_VOLUME_NAME.fullmatch(candidate_volume_name) is None
        or type(candidate_volume_read_only) is not bool
    ):
        return False
    cpu_period, cpu_quota = _cpu_controls(quotas)
    tmp_bytes, shm_bytes = _writable_mount_budgets(quotas)
    if record.get("Id") != container_id or record.get("Name") != f"/{container_name}":
        return False
    if config.get("Image") != image_reference:
        return False
    labels = config.get("Labels")
    if (
        not isinstance(labels, Mapping)
        or labels.get(_CONTAINER_OWNERSHIP_LABEL) != ownership_token
    ):
        return False
    if config.get("Entrypoint") != [entrypoint] or config.get("Cmd") != list(argv):
        return False
    if config.get("User") != "65532:65532" or config.get("WorkingDir") != _CANDIDATE_DIRECTORY:
        return False
    if config.get("OpenStdin") is not True:
        return False
    healthcheck = config.get("Healthcheck")
    if healthcheck is not None and (
        not isinstance(healthcheck, Mapping)
        or healthcheck.get("Test") != [WireToken.NONE.value]
    ):
        return False
    declared_volumes = config.get("Volumes")
    if declared_volumes is not None and declared_volumes != {}:
        return False
    expected_scalars = {
        "NetworkMode": "none",
        "ReadonlyRootfs": True,
        "Privileged": False,
        "PidsLimit": quotas["process_count"],
        "Memory": quotas["memory_bytes"],
        "MemorySwap": quotas["memory_bytes"],
        "CpuPeriod": cpu_period,
        "CpuQuota": cpu_quota,
        "ShmSize": shm_bytes,
        "AutoRemove": False,
    }
    if any(host.get(key) != expected for key, expected in expected_scalars.items()):
        return False
    if host.get("MemorySwappiness") not in (None, 0):
        return False
    if (
        host.get("PidMode") != ""
        or host.get("IpcMode") != "private"
        or host.get("CgroupnsMode") != "private"
    ):
        return False
    restart_policy = host.get("RestartPolicy")
    if not isinstance(restart_policy, Mapping) or restart_policy.get("Name") not in (
        "",
        "no",
    ):
        return False
    if restart_policy.get("MaximumRetryCount") not in (0, None):
        return False
    if set(host.get("CapDrop") or ()) != {"ALL"} or not _empty_sequence(
        host.get("CapAdd")
    ):
        return False
    security_options = set(host.get("SecurityOpt") or ())
    if not any(option.startswith("no-new-privileges") for option in security_options):
        return False
    if not _empty_sequence(host.get("Devices")) or not _empty_sequence(
        host.get("DeviceRequests")
    ):
        return False
    if not _empty_sequence(host.get("Binds")) or not _empty_sequence(
        host.get("VolumesFrom")
    ):
        return False
    host_mounts = host.get("Mounts")
    if (
        not isinstance(host_mounts, list)
        or len(host_mounts) != 1
        or not _validate_host_candidate_mount(
            host_mounts[0],
            volume_name=candidate_volume_name,
            read_only=candidate_volume_read_only,
        )
    ):
        return False
    if host.get("PublishAllPorts") not in (False, None) or host.get("PortBindings") not in (
        None,
        {},
    ):
        return False
    log_config = host.get("LogConfig")
    if not isinstance(log_config, Mapping) or log_config.get("Type") != "none":
        return False
    tmpfs = host.get("Tmpfs")
    if not isinstance(tmpfs, Mapping) or set(tmpfs) != {"/tmp"}:
        return False
    tmp_options = set(str(tmpfs["/tmp"]).split(","))
    if not {
        "rw",
        "noexec",
        "nosuid",
        "nodev",
        f"size={tmp_bytes}",
        "mode=1777",
    }.issubset(tmp_options):
        return False
    ulimits = host.get("Ulimits")
    if not isinstance(ulimits, list):
        return False
    cpu_ulimits = [
        item
        for item in ulimits
        if isinstance(item, Mapping) and item.get("Name") == "cpu"
    ]
    if len(cpu_ulimits) != 1 or cpu_ulimits[0].get("Soft") != quotas[
        "cpu_seconds"
    ] or cpu_ulimits[0].get("Hard") != quotas["cpu_seconds"]:
        return False
    candidate_volume_observed = False
    for mount in mounts:
        if not isinstance(mount, Mapping):
            return False
        if mount.get("Type") == "bind":
            return False
        if mount.get("Type") == "volume":
            if candidate_volume_observed:
                return False
            if (
                mount.get("Name") != candidate_volume_name
                or mount.get("Driver") != "local"
                or mount.get("Destination") != _CANDIDATE_DIRECTORY
                or mount.get("RW") is not (not candidate_volume_read_only)
                or mount.get("Mode") not in (
                    "z",
                    "ro" if candidate_volume_read_only else "rw",
                    "z,ro" if candidate_volume_read_only else "z,rw",
                )
            ):
                return False
            candidate_volume_observed = True
            continue
        if (
            mount.get("Type") != "tmpfs"
            or mount.get("Destination") not in {"/tmp", "/dev/shm"}
            or mount.get("RW") is not True
        ):
            return False
    return candidate_volume_observed


def _validate_never_started_container(record: Mapping[str, Any]) -> bool:
    state = record.get("State")
    zero_times = {
        "0001-01-01T00:00:00Z",
        "0001-01-01T00:00:00.000000000Z",
    }
    return (
        isinstance(state, Mapping)
        and state.get("Status") == DockerContainerStatus.CREATED.value
        and state.get("Running") is False
        and state.get("Restarting") is False
        and state.get("Dead") is False
        and state.get("Pid") == 0
        and type(state.get("StartedAt")) is str
        and state.get("StartedAt") in zero_times
        and type(state.get("FinishedAt")) is str
        and state.get("FinishedAt") in zero_times
        and record.get("RestartCount") == 0
    )


def _populate_container(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    container_id: str,
    tar_payload: bytes,
    control_timeout: float,
) -> None:
    result = _run_control(
        runtime=runtime,
        runtime_parent=runtime_parent,
        expected_runtime_digest=expected_runtime_digest,
        trusted_cwd=trusted_cwd,
        arguments=(
            "container",
            "cp",
            "-",
            f"{container_id}:{_CANDIDATE_DIRECTORY}",
        ),
        timeout_seconds=control_timeout,
        stdin_payload=tar_payload,
    )
    if not _control_clean(result):
        _refuse("stopped staging container could not populate the candidate volume")


def _candidate_files_from_copied_tar(
    payload: bytes, *, byte_cap: int
) -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    seen_paths: set[str] = set()
    total_bytes = 0
    try:
        with tarfile.open(fileobj=io.BytesIO(payload), mode="r:*") as archive:
            for member in archive:
                name = member.name
                while name.startswith("./"):
                    name = name[2:]
                if name in {"", "."}:
                    if not member.isdir():
                        _refuse("candidate volume readback root is not a directory")
                    continue
                normalized = name.rstrip("/") if member.isdir() else name
                path = _portable_relative_path(normalized)
                path_key = path.casefold()
                if path_key in seen_paths:
                    _refuse("candidate volume readback contains duplicate paths")
                seen_paths.add(path_key)
                if member.isdir():
                    continue
                if not member.isfile():
                    _refuse("candidate volume readback contains an unsafe tar member")
                stream = archive.extractfile(member)
                if stream is None:
                    _refuse("candidate volume readback file is unavailable")
                content = stream.read(member.size + 1)
                if len(content) != member.size:
                    _refuse("candidate volume readback file length changed")
                total_bytes += len(content)
                if total_bytes > byte_cap:
                    _refuse("candidate volume readback exceeds its trusted byte cap")
                files[path] = content
    except CandidateContainerRefused:
        raise
    except (OSError, tarfile.TarError, ValueError):
        _refuse("candidate volume readback is not a safe tar archive")
    return files


def _verify_populated_candidate_volume(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    container_id: str,
    expected_files: Sequence[tuple[str, bytes]],
    tar_payload_size: int,
    control_timeout: float,
) -> None:
    output_cap = max(_CONTROL_OUTPUT_BYTES, tar_payload_size * 4)
    result = _run_process(
        runtime=runtime,
        runtime_parent=runtime_parent,
        expected_runtime_digest=expected_runtime_digest,
        trusted_cwd=trusted_cwd,
        arguments=(
            "container",
            "cp",
            f"{container_id}:{_CANDIDATE_DIRECTORY}/.",
            "-",
        ),
        timeout_seconds=control_timeout,
        output_byte_cap=output_cap,
        stdin_payload=None,
    )
    if not _control_clean(result) or result.stderr.byte_count != 0:
        _refuse("candidate volume could not be read back safely")
    observed_files = _candidate_files_from_copied_tar(
        bytes(result.stdout.retained), byte_cap=tar_payload_size
    )
    if observed_files != dict(expected_files):
        _refuse("candidate volume bytes differ from the admitted artifact")


def _bounded_redacted_text(payload: bytes, host_paths: Sequence[str]) -> str:
    text = payload.decode("utf-8", errors="replace")
    variants: set[str] = set()
    for path in host_paths:
        if path:
            variants.update(
                {
                    path,
                    path.replace("\\", "/"),
                    path.replace("/", "\\"),
                    path.replace("\\", "\\\\"),
                }
            )
    flags = re.IGNORECASE if os.name == "nt" else 0
    for path in sorted(variants, key=len, reverse=True):
        text = re.sub(re.escape(path), "<host-path>", text, flags=flags)
    maximum = len(payload)
    encoded = text.encode("utf-8")
    if len(encoded) > maximum:
        text = encoded[:maximum].decode("utf-8", errors="ignore")
    return text


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _quota_exceeded(observations: Mapping[str, bool | None]) -> bool | None:
    values = tuple(observations.values())
    if any(value is True for value in values):
        return True
    if all(value is False for value in values):
        return False
    return None


def _container_deadline_observation(*, process: _ProcessObservation, running: bool | None, state_probe_started_at: float, state_probe_finished_at: float, cleanup_failed: bool, cleanup_observed_at: float) -> tuple[bool | None, float | None]:
    exit_observed_at: float | None = None
    if running is False:
        exit_observed_at = state_probe_finished_at
    if not cleanup_failed and (exit_observed_at is None or cleanup_observed_at < exit_observed_at):
        exit_observed_at = cleanup_observed_at
    if running is True and state_probe_started_at >= process.wall_deadline_monotonic:
        return (True, exit_observed_at)
    if exit_observed_at is not None and exit_observed_at < process.wall_deadline_monotonic:
        return (False, exit_observed_at)
    return (None, exit_observed_at)

def _wall_quota_observation(process: _ProcessObservation, *, wall_quota: float, forced_stop: bool, container_live_at_wall_deadline: bool | None, container_exit_observed_at: float | None) -> bool | None:
    if process.live_at_wall_deadline is True or container_live_at_wall_deadline is True:
        return True
    if forced_stop:
        if container_exit_observed_at is not None and container_exit_observed_at < process.wall_deadline_monotonic:
            return False
        return None
    observed_exit = process.exit_observed_duration_seconds
    if observed_exit is not None and observed_exit < wall_quota:
        return False
    if container_exit_observed_at is not None and container_exit_observed_at < process.wall_deadline_monotonic:
        return False
    return None

def _container_state(
    record: Mapping[str, Any] | None,
) -> tuple[int | None, bool | None, bool | None, bool]:
    if record is None:
        return None, None, None, True
    state = record.get("State")
    if not isinstance(state, Mapping):
        return None, None, None, True
    running = state.get("Running")
    oom_killed = state.get("OOMKilled")
    exit_code = state.get("ExitCode")
    container_status = state.get("Status")
    if (
        not isinstance(running, bool)
        or not isinstance(oom_killed, bool)
        or not isinstance(container_status, str)
    ):
        return None, None, None, True
    if running:
        observed_exit = None
    elif container_status in {"exited", "dead"} and isinstance(
        exit_code, int
    ) and not isinstance(exit_code, bool):
        observed_exit = exit_code
    else:
        observed_exit = None
    state_error = state.get("Error")
    observation_error = (
        not isinstance(state_error, str)
        or bool(state_error)
        or (not running and observed_exit is None)
    )
    return observed_exit, running, oom_killed, observation_error


def _invocation_nonce() -> str:
    try:
        return os.urandom(_INVOCATION_NONCE_BYTES).hex()
    except (OSError, NotImplementedError):
        _refuse("container invocation nonce could not be generated")


def _container_name(
    *,
    factory_fingerprint: str,
    candidate_artifact_id: str,
    candidate_tar_digest: str,
    authority: _ExecutionAuthority,
    image_digest: str,
    entrypoint: str,
    argv: Sequence[str],
    stdin_payload: bytes,
    invocation_nonce: str,
) -> str:
    payload = json.dumps(
        {
            "argv": list(argv),
            "authority": authority.authority_id,
            WireToken.LOWER_CANDIDATE.value: candidate_artifact_id,
            "candidate_tar": candidate_tar_digest,
            "factory": factory_fingerprint,
            "fence": authority.current_fencing_token,
            "image": image_digest,
            "entrypoint": entrypoint,
            "invocation_nonce": invocation_nonce,
            "lease": authority.lease["lease_id"],
            "profile": authority.profile["profile_id"],
            "stdin": f"sha256:{hashlib.sha256(stdin_payload).hexdigest()}",
        },
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return f"efc-{hashlib.sha256(payload).hexdigest()[:48]}"


def _staging_container_name(execution_container_name: str) -> str:
    if _EXECUTION_CONTAINER_NAME.fullmatch(execution_container_name) is None:
        _refuse("execution container name is invalid")
    return f"efs-{execution_container_name.removeprefix('efc-')}"


def _candidate_volume_name(execution_container_name: str) -> str:
    if _EXECUTION_CONTAINER_NAME.fullmatch(execution_container_name) is None:
        _refuse("execution container name is invalid")
    return f"efv-{execution_container_name.removeprefix('efc-')}"


def _execute_container(
    *,
    runtime: _PathPin,
    runtime_parent: _PathPin,
    expected_runtime_digest: str,
    trusted_cwd: _PathPin,
    image_reference: str,
    image_digest: str,
    entrypoint: str,
    argv: Sequence[str],
    stdin_payload: bytes,
    stdin_byte_cap: int,
    output_byte_cap: int,
    tar_payload: bytes,
    expected_files: Sequence[tuple[str, bytes]],
    quotas: Mapping[str, int],
    container_name: str,
) -> dict[str, Any]:
    control_timeout = min(
        _CONTROL_TIMEOUT_SECONDS, float(quotas["wall_clock_seconds"])
    )
    _inspect_image_volumes(
        runtime=runtime,
        runtime_parent=runtime_parent,
        expected_runtime_digest=expected_runtime_digest,
        trusted_cwd=trusted_cwd,
        image_reference=image_reference,
        control_timeout=control_timeout,
    )
    try:
        ownership_token = os.urandom(
            _CONTAINER_OWNERSHIP_TOKEN_BYTES
        ).hex()
    except OSError:
        _refuse("container ownership token is unavailable")
    if _EXECUTION_CONTAINER_NAME.fullmatch(container_name) is None:
        _refuse("execution container name is invalid")
    staging_name = _staging_container_name(container_name)
    volume_name = _candidate_volume_name(container_name)
    current_record = _journal_record(
        runtime=runtime,
        runtime_parent=runtime_parent,
        expected_runtime_digest=expected_runtime_digest,
        trusted_cwd=trusted_cwd,
        container_name=staging_name,
        container_role=CandidateContainerRole.STAGING.value,
        ownership_token=ownership_token,
        container_id=None,
        volume_name=volume_name,
        volume_state="CLAIMED",
    )
    generation_journal = _register_generation_resources(current_record)
    container_id: str | None = None

    def transition_record(
        *, error_message: str, **updates: Any
    ) -> None:
        nonlocal current_record, container_id
        replacement = dict(current_record)
        replacement.update(updates)
        _replace_generation_resource_record(
            generation_journal,
            current_record,
            replacement,
            error_message=error_message,
        )
        current_record = replacement
        container_id = current_record["container_id"]

    def cleanup_current_container_only() -> bool:
        if not _force_remove_claimed_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            container_name=current_record["container_name"],
            ownership_token=ownership_token,
            container_id=current_record["container_id"],
        ):
            return False
        try:
            transition_record(
                error_message=(
                    "generation journal changed while removing a staging container"
                ),
                container_id=None,
            )
        except CandidateContainerRefused:
            return False
        return True

    def cleanup_owned_resources() -> bool:
        container_removed = _force_remove_claimed_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            container_name=current_record["container_name"],
            ownership_token=ownership_token,
            container_id=current_record["container_id"],
        )
        if not container_removed:
            return False
        volume_removed = _force_remove_claimed_volume(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            volume_name=volume_name,
            ownership_token=ownership_token,
        )
        if not volume_removed:
            return False
        return _unregister_generation_resources(
            generation_journal, current_record
        )

    cleanup_attempted = False
    cleanup_failed = False
    try:
        _create_owned_volume(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            volume_name=volume_name,
            ownership_token=ownership_token,
            control_timeout=control_timeout,
        )
        volume_record = _inspect_volume(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            volume_name=volume_name,
            timeout_seconds=control_timeout,
        )
        if volume_record is None or not _validate_owned_volume(
            volume_record,
            volume_name=volume_name,
            ownership_token=ownership_token,
        ):
            _refuse("created candidate volume did not preserve its ownership contract")
        transition_record(
            error_message="generation journal changed before volume creation resolved",
            volume_state="CREATED",
        )

        staging_id = _create_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            arguments=_container_create_arguments(
                container_name=staging_name,
                ownership_token=ownership_token,
                candidate_volume_name=volume_name,
                candidate_volume_read_only=False,
                image_reference=image_reference,
                entrypoint=entrypoint,
                argv=argv,
                quotas=quotas,
            ),
            control_timeout=control_timeout,
        )
        transition_record(
            error_message="generation journal changed before staging ID binding",
            container_id=staging_id,
        )
        if container_id is None:
            raise AssertionError("staging container creation returned no identity")
        created = _inspect_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            container_id=container_id,
            timeout_seconds=control_timeout,
        )
        if created is None or not _validate_created_container(
            created,
            container_id=container_id,
            container_name=staging_name,
            ownership_token=ownership_token,
            candidate_volume_name=volume_name,
            candidate_volume_read_only=False,
            image_reference=image_reference,
            entrypoint=entrypoint,
            argv=argv,
            quotas=quotas,
        ) or not _validate_never_started_container(created):
            _refuse("staging container did not preserve its never-started contract")
        _populate_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            container_id=container_id,
            tar_payload=tar_payload,
            control_timeout=control_timeout,
        )
        populated = _inspect_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            container_id=container_id,
            timeout_seconds=control_timeout,
        )
        if populated is None or not _validate_created_container(
            populated,
            container_id=container_id,
            container_name=staging_name,
            ownership_token=ownership_token,
            candidate_volume_name=volume_name,
            candidate_volume_read_only=False,
            image_reference=image_reference,
            entrypoint=entrypoint,
            argv=argv,
            quotas=quotas,
        ) or not _validate_never_started_container(populated):
            _refuse("populated staging container was started or changed")
        _verify_populated_candidate_volume(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            container_id=container_id,
            expected_files=expected_files,
            tar_payload_size=len(tar_payload),
            control_timeout=control_timeout,
        )
        transition_record(
            error_message="generation journal changed before candidate volume seal",
            volume_state="SEALED",
        )
        if not cleanup_current_container_only():
            _refuse("staging container cleanup was not confirmed")
        transition_record(
            error_message="generation journal changed before execution claim",
            container_name=container_name,
            container_role=CandidateContainerRole.EXECUTION.value,
        )
        execution_id = _create_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            arguments=_container_create_arguments(
                container_name=container_name,
                ownership_token=ownership_token,
                candidate_volume_name=volume_name,
                candidate_volume_read_only=True,
                image_reference=image_reference,
                entrypoint=entrypoint,
                argv=argv,
                quotas=quotas,
            ),
            control_timeout=control_timeout,
        )
        transition_record(
            error_message="generation journal changed before execution ID binding",
            container_id=execution_id,
        )
        if container_id is None:
            raise AssertionError("execution container creation returned no identity")
        executable = _inspect_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            container_id=container_id,
            timeout_seconds=control_timeout,
        )
        if executable is None or not _validate_created_container(
            executable,
            container_id=container_id,
            container_name=container_name,
            ownership_token=ownership_token,
            candidate_volume_name=volume_name,
            candidate_volume_read_only=True,
            image_reference=image_reference,
            entrypoint=entrypoint,
            argv=argv,
            quotas=quotas,
        ) or not _validate_never_started_container(executable):
            _refuse("execution container did not mount the sealed candidate read-only")
        sealed_volume = _inspect_volume(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            volume_name=volume_name,
            timeout_seconds=control_timeout,
        )
        if sealed_volume is None or not _validate_owned_volume(
            sealed_volume,
            volume_name=volume_name,
            ownership_token=ownership_token,
        ):
            _refuse("sealed candidate volume changed before execution")

        started_at = _utc_now()
        started_monotonic = time.monotonic()
        try:
            process = _run_process(
                runtime=runtime,
                runtime_parent=runtime_parent,
                expected_runtime_digest=expected_runtime_digest,
                trusted_cwd=trusted_cwd,
                arguments=("container", "start", "--attach", "--interactive", container_id),
                timeout_seconds=float(quotas["wall_clock_seconds"]),
                output_byte_cap=output_byte_cap,
                stdin_payload=stdin_payload,
            )
        except CandidateContainerRefused:
            cleanup_attempted = True
            cleanup_failed = not cleanup_owned_resources()
            if cleanup_failed:
                _refuse("container launch failed and daemon cleanup was not confirmed")
            _refuse("container candidate could not be launched safely")

        state_probe_started_at = time.monotonic()
        state_record = _inspect_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_digest,
            trusted_cwd=trusted_cwd,
            container_id=container_id,
            timeout_seconds=min(control_timeout, _STATE_INSPECT_TIMEOUT_SECONDS),
        )
        state_probe_finished_at = time.monotonic()
        exit_code, running, oom_killed, state_error = _container_state(state_record)
        cleanup_attempted = True
        cleanup_failed = not cleanup_owned_resources()
        cleanup_observed_at = time.monotonic()
        (
            container_live_at_wall_deadline,
            container_exit_observed_at,
        ) = _container_deadline_observation(
            process=process,
            running=running,
            state_probe_started_at=state_probe_started_at,
            state_probe_finished_at=state_probe_finished_at,
            cleanup_failed=cleanup_failed,
            cleanup_observed_at=cleanup_observed_at,
        )
        finished_monotonic = cleanup_observed_at
        finished_at = _utc_now()

        forced_stop = (
            process.timed_out
            or process.output_limit_exceeded
            or process.capture_error
            or process.terminate_sent
            or process.kill_sent
        )
        if not forced_stop and running is not False:
            state_error = True
        elapsed = max(0.0, finished_monotonic - started_monotonic)
        wall_quota = float(quotas["wall_clock_seconds"])
        wall_observation = _wall_quota_observation(
            process,
            wall_quota=wall_quota,
            forced_stop=forced_stop,
            container_live_at_wall_deadline=(
                container_live_at_wall_deadline
            ),
            container_exit_observed_at=container_exit_observed_at,
        )
        quota_observations: dict[str, bool | None] = {
            "wall_clock_seconds": wall_observation,
            "cpu_seconds": None,
            "memory_bytes": True if oom_killed is True else None,
            "disk_write_bytes": None,
            "process_count": None,
        }
        quota_exceeded = _quota_exceeded(quota_observations)
        observation_error = (
            process.capture_error
            or not process.stopped
            or state_record is None
            or state_error
            or cleanup_failed
        )
        if observation_error:
            status = "OBSERVATION_ERROR"
        elif process.output_limit_exceeded:
            status = "OUTPUT_LIMIT_EXCEEDED"
        elif process.timed_out:
            status = "TIMED_OUT"
        elif quota_exceeded is True:
            status = "QUOTA_EXCEEDED"
        else:
            status = "EXITED"

        host_paths = (runtime.path, runtime_parent.path, trusted_cwd.path)
        return {
            "status": status,
            "exit_code": exit_code,
            "timed_out": process.timed_out,
            "quota_exceeded": quota_exceeded,
            "quota_observations": quota_observations,
            "output_limit_exceeded": process.output_limit_exceeded,
            "capture_error": process.capture_error,
            "state_observation_error": state_record is None or state_error,
            "terminate_sent": process.terminate_sent,
            "kill_sent": process.kill_sent,
            "daemon_cleanup_attempted": cleanup_attempted,
            "daemon_cleanup_failed": cleanup_failed,
            "container_running_when_observed": running,
            "exit_observed_duration_seconds": (
                process.exit_observed_duration_seconds
            ),
            "container_exit_observed_duration_seconds": (
                None
                if container_exit_observed_at is None
                else max(
                    0.0,
                    container_exit_observed_at - process.started_monotonic,
                )
            ),
            "process_live_at_wall_deadline": (
                process.live_at_wall_deadline
            ),
            "container_live_at_wall_deadline": (
                container_live_at_wall_deadline
            ),
            "live_at_wall_deadline": wall_observation,
            "stdin_bytes": len(stdin_payload),
            "stdin_bytes_written": process.stdin_bytes_written,
            "stdin_byte_cap": stdin_byte_cap,
            "stdout": _bounded_redacted_text(bytes(process.stdout.retained), host_paths),
            "stderr": _bounded_redacted_text(bytes(process.stderr.retained), host_paths),
            "stdout_bytes": process.stdout.byte_count,
            "stderr_bytes": process.stderr.byte_count,
            "output_bytes": process.output_bytes,
            "retained_output_bytes": process.retained_output_bytes,
            "output_byte_cap": output_byte_cap,
            "stdout_truncated": process.stdout.truncated,
            "stderr_truncated": process.stderr.truncated,
            "stdout_sha256": f"sha256:{process.stdout.digest_hexdigest}",
            "stderr_sha256": f"sha256:{process.stderr.digest_hexdigest}",
            "started_at": started_at,
            "finished_at": finished_at,
            "duration_seconds": elapsed,
            "image_digest": image_digest,
        }
    except Exception as error:
        if not cleanup_attempted:
            cleanup_attempted = True
            cleanup_failed = not cleanup_owned_resources()
        if cleanup_failed:
            raise CandidateContainerRefused(
                "container lifecycle failed and daemon cleanup was not confirmed"
            ) from None
        if isinstance(error, CandidateContainerRefused):
            raise
        raise CandidateContainerRefused(
            "container lifecycle failed closed "
            f"({type(error).__name__})"
        ) from None


def create_candidate_container_executor(
    *,
    runtime_executable: str | os.PathLike[str],
    trusted_runtime_parent: str | os.PathLike[str],
    expected_runtime_sha256: str,
    trusted_host_cwd: str | os.PathLike[str],
    resolve_candidate_artifact: Callable[[str], Mapping[str, Any]],
    resolve_execution_authority: Callable[[str], Mapping[str, Any]],
    trusted_candidate_artifact_byte_cap: int,
    trusted_stdin_byte_cap: int,
    trusted_output_byte_cap: int,
) -> Callable[..., dict[str, Any]]:
    """Create an executor whose candidate and authority inputs are resolver-owned."""

    if type(expected_runtime_sha256) is not str or not _SHA256.fullmatch(
        expected_runtime_sha256
    ):
        _refuse("expected runtime digest must use sha256:<64 lowercase hex>")
    candidate_cap = _positive_integer(
        trusted_candidate_artifact_byte_cap,
        "trusted candidate artifact byte cap",
    )
    stdin_cap = _positive_integer(trusted_stdin_byte_cap, "trusted stdin byte cap")
    output_cap = _positive_integer(trusted_output_byte_cap, "trusted output byte cap")
    candidate_resolver = _trusted_resolver(
        resolve_candidate_artifact, "candidate artifact"
    )
    authority_resolver = _trusted_resolver(
        resolve_execution_authority, "execution authority"
    )
    runtime_parent = _pin_existing_path(
        trusted_runtime_parent, label="trusted runtime parent"
    )
    runtime = _pin_existing_path(
        runtime_executable, label="container runtime", executable=True
    )
    trusted_cwd = _pin_existing_path(
        trusted_host_cwd, label="trusted host working directory"
    )
    if not _is_within(runtime.path, runtime_parent.path):
        _refuse("container runtime must be below its trusted parent")
    _verify_runtime(runtime, runtime_parent, expected_runtime_sha256)

    fingerprint_payload = json.dumps(
        {
            "candidate_cap": candidate_cap,
            "cwd": trusted_cwd.path,
            "output_cap": output_cap,
            "runtime": expected_runtime_sha256,
            "stdin_cap": stdin_cap,
        },
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    factory_fingerprint = hashlib.sha256(fingerprint_payload).hexdigest()

    def execute_candidate(
        *,
        candidate_artifact_id: str,
        execution_authority_id: str,
        execution_qualification: Mapping[str, Any],
        expected_evaluator_bundle_hash: str,
        expected_evaluator_bundle_id: str,
        expected_holdout_manifest_id: str,
        expected_target_id: str,
        expected_candidate_content_hash: str,
        expected_implementation_source: bool,
        expected_implementation_source_hash: str | None,
        image_reference: str,
        entrypoint: str,
        argv: Sequence[str],
        stdin_text: str = "",
        network_requested: bool = False,
    ) -> dict[str, Any]:
        candidate_id = _require_id(candidate_artifact_id, "candidate_artifact_id")
        authority_id = _require_id(
            execution_authority_id, "execution_authority_id"
        )
        qualification = _snapshot_execution_qualification(execution_qualification)
        evaluator_hash = _require_id(expected_evaluator_bundle_hash, 'expected_evaluator_bundle_hash')
        evaluator_id = _require_id(expected_evaluator_bundle_id, 'expected_evaluator_bundle_id')
        holdout_id = _require_id(expected_holdout_manifest_id, 'expected_holdout_manifest_id')
        target_id = _require_id(expected_target_id, "expected_target_id")
        candidate_content_hash = _require_id(
            expected_candidate_content_hash,
            "expected_candidate_content_hash",
        )
        implementation_required = _require_boolean(
            expected_implementation_source,
            "expected_implementation_source",
        )
        implementation_source_hash = expected_implementation_source_hash
        if (
            _SHA256.fullmatch(candidate_content_hash) is None
            or (
                implementation_required
                and (
                    type(implementation_source_hash) is not str
                    or _SHA256.fullmatch(implementation_source_hash) is None
                )
            )
            or (not implementation_required and implementation_source_hash is not None)
        ):
            _refuse("candidate execution hash binding is invalid")
        if _SHA256.fullmatch(evaluator_hash) is None:
            _refuse('expected_evaluator_bundle_hash must use sha256:<64 lowercase hex>')
        if qualification['evaluator_bundle_hash'] != evaluator_hash:
            _refuse('execution qualification names a different evaluator bundle hash')
        if qualification['network_policy'] != WireToken.LOWER_DISABLED.value:
            _refuse('candidate container execution requires a disabled S05 network policy')
        image, image_digest = _parse_image_reference(image_reference)
        command_entrypoint = _require_entrypoint(entrypoint)
        command_argv = _require_argv(argv)
        if type(stdin_text) is not str:
            _refuse("stdin_text must be a built-in UTF-8 string")
        try:
            stdin_payload = str.encode(stdin_text, "utf-8")
        except UnicodeEncodeError:
            _refuse("stdin_text must be a built-in UTF-8 string")
        if len(stdin_payload) > stdin_cap:
            _refuse("stdin_text exceeds the trusted adapter byte cap")
        _require_boolean(network_requested, "network_requested")

        authority = _snapshot_execution_authority(
            _resolve_sync(authority_resolver, authority_id, "execution authority"),
            authority_id=authority_id,
        )
        if authority.evaluator_bundle_id != evaluator_id:
            _refuse('execution authority names a different evaluator bundle')
        if authority.holdout_manifest_id != holdout_id:
            _refuse('execution authority names a different holdout manifest')
        if not set(qualification['capability_requirements']).issubset(authority.requested_capabilities):
            _refuse('execution authority does not cover the qualified capability requirements')
        if authority.profile["network_policy"] != "DENY_ALL":
            _refuse("candidate container execution requires a DENY_ALL network policy")
        if network_requested or "network" in authority.requested_capabilities:
            _refuse("candidate container execution refuses requested network access")
        candidate = _snapshot_candidate_artifact(
            _resolve_sync(candidate_resolver, candidate_id, "candidate artifact"),
            expected_artifact_id=candidate_id,
            trusted_byte_cap=candidate_cap,
            disk_byte_cap=authority.quotas["disk_write_bytes"],
        )
        if implementation_required:
            if (
                not command_argv
                or command_argv[0] != _IMPLEMENTATION_CONTAINER_PATH
                or _IMPLEMENTATION_ARCHIVE_PATH
                not in {path for path, _content in candidate.files}
            ):
                _refuse(
                    "candidate execution is not bound to the admitted implementation source"
                )
            _validate_candidate_implementation_binding(
                candidate,
                expected_candidate_content_hash=candidate_content_hash,
                expected_source_hash=implementation_source_hash,
                expected_target_id=target_id,
            )
        else:
            candidate_files = dict(candidate.files)
            candidate_bytes = candidate_files.get("candidate.json")
            if (
                type(candidate_bytes) is not bytes
                or f"sha256:{hashlib.sha256(candidate_bytes).hexdigest()}"
                != candidate_content_hash
            ):
                _refuse("candidate bytes differ from the checkpoint admission")
        _permission_guard(authority, candidate.reachable_resource_ids)
        tar_payload, tar_digest = _build_candidate_tar(
            candidate,
            trusted_byte_cap=candidate_cap,
        )

        _verify_runtime(runtime, runtime_parent, expected_runtime_sha256)
        _verify_pin(trusted_cwd, "trusted host working directory")
        name = _container_name(
            factory_fingerprint=factory_fingerprint,
            candidate_artifact_id=candidate.artifact_id,
            candidate_tar_digest=tar_digest,
            authority=authority,
            image_digest=image_digest,
            entrypoint=command_entrypoint,
            argv=command_argv,
            stdin_payload=stdin_payload,
            invocation_nonce=_invocation_nonce(),
        )
        return _execute_container(
            runtime=runtime,
            runtime_parent=runtime_parent,
            expected_runtime_digest=expected_runtime_sha256,
            trusted_cwd=trusted_cwd,
            image_reference=image,
            image_digest=image_digest,
            entrypoint=command_entrypoint,
            argv=command_argv,
            stdin_payload=stdin_payload,
            stdin_byte_cap=stdin_cap,
            output_byte_cap=output_cap,
            tar_payload=tar_payload,
            expected_files=candidate.files,
            quotas=authority.quotas,
            container_name=name,
        )

    return execute_candidate
