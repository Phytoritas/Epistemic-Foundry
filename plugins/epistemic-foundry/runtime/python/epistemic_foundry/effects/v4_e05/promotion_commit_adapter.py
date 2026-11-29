"""Closed Python adapter for the E05 Foundry Kernel promotion port.

Python owns A05 orchestration, but it never receives a transaction callback or
reimplements E02/E03 state.  This adapter sends canonical JSON data to the
Kernel-side handler and treats a broken dispatch as ``OUTCOME_UNKNOWN`` until
the original operation can be reconciled.
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from typing import Any, Final, Protocol, runtime_checkable

from ...contracts import ContractViolation, validate_artifact
from ...domain.hashing import canonical_json, hash_excluding, is_schema_digest
from ...governance.evolution_authority import cas
from ...security.owned_process import (
    OwnedProcessError,
    owned_popen,
    quiesce_owned_process,
)

DESCRIBE: Final = "describe"
ACQUIRE_COMMIT_LEASE: Final = "acquire_commit_lease"
COMMIT_PROMOTION: Final = "commit_promotion"
RECONCILE_PROMOTION: Final = "reconcile_promotion"
_OPERATIONS: Final = frozenset(
    {DESCRIBE, ACQUIRE_COMMIT_LEASE, COMMIT_PROMOTION, RECONCILE_PROMOTION}
)
_MAX_TRANSPORT_BYTES: Final = 8 * 1024 * 1024
_DEFAULT_TIMEOUT_SECONDS: Final = 120
_DESCRIPTOR_FIELDS: Final = frozenset(
    {
        "binding_id",
        "binding_hash",
        "authority_principal_id",
        "worker_principal_id",
        "contract",
    }
)
_INVOCATION_FIELDS: Final = (
    "operation_id",
    "operation",
    "run_id",
    "node_id",
    "attempt",
    "action_intent_id",
    "action_intent_hash",
    "attempt_id",
    "capability_lease_id",
    "capability_lease_hash",
    "fencing_token",
    "principal_id",
    "capability",
    "resource_scopes",
    "promotion_pack_artifact_set_id",
    "promotion_pack_hash",
    "candidate_id",
    "expected_candidate_revision",
    "passport_id",
    "expected_passport_revision",
    "idempotency_key",
    "port_binding_id",
    "port_binding_hash",
    "request_hash",
)


class PromotionCommitAdapterError(RuntimeError):
    """Typed adapter or closed-transport refusal."""

    def __init__(self, code: str, message: str | None = None) -> None:
        super().__init__(message or code)
        self.code = code


class PromotionCommitTransportError(PromotionCommitAdapterError):
    """The caller cannot know whether a dispatched transport request ran."""


@runtime_checkable
class PromotionCommitTransport(Protocol):
    """One closed request/response operation; never a callback transport."""

    def invoke(self, operation: str, payload: object) -> Mapping[str, Any]: ...


def _text(value: object, label: str) -> str:
    if not isinstance(value, str) or not value:
        raise PromotionCommitAdapterError(
            "PROMOTION_COMMIT_ADAPTER_INVALID", f"{label} must be non-empty"
        )
    return value


def _mapping(value: object, label: str) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        raise PromotionCommitAdapterError(
            "PROMOTION_COMMIT_ADAPTER_INVALID", f"{label} must be an object"
        )
    try:
        return json.loads(canonical_json(dict(value)))
    except (TypeError, ValueError) as error:
        raise PromotionCommitAdapterError(
            "PROMOTION_COMMIT_ADAPTER_INVALID",
            f"{label} must contain canonical JSON data",
        ) from error


def promotion_commit_attempt_id(action_intent_id: str) -> str:
    """Return the Kernel's deterministic E02 Attempt identity."""

    intent_id = _text(action_intent_id, "action_intent_id")
    return f"ATT-PROMOTION-{sha256(intent_id.encode('utf-8')).hexdigest()[:40]}"


def promotion_commit_lease_id(action_intent_id: str) -> str:
    """Return the Kernel's deterministic E03 CapabilityLease identity."""

    intent_id = _text(action_intent_id, "action_intent_id")
    return f"CL-PROMOTION-{sha256(intent_id.encode('utf-8')).hexdigest()[:40]}"


def _unknown_result(identity: Mapping[str, Any]) -> dict[str, Any]:
    body: dict[str, Any] = {
        "disposition": "OUTCOME_UNKNOWN",
        "operation_id": identity["operation_id"],
        "request_hash": identity["request_hash"],
        "port_binding_id": identity["port_binding_id"],
        "port_binding_hash": identity["port_binding_hash"],
        "authorization_dispatch_hash": identity["authorization_dispatch_hash"],
        "capability_lease_id": identity["capability_lease_id"],
        "fencing_token": identity["fencing_token"],
        "lease_use_id": None,
        "lease_use_hash": None,
        "promotion_decision_id": None,
        "promotion_decision_hash": None,
        "passport_revision_id": None,
        "passport_revision_hash": None,
        "event_record_id": None,
        "event_record_hash": None,
        "effect_receipt_id": None,
        "effect_receipt_hash": None,
        "artifact_receipt_bindings": None,
        "observed_candidate_revision": None,
        "committed_candidate_revision": None,
        "observed_passport_revision": None,
        "committed_passport_revision": None,
    }
    return {**body, "result_hash": hash_excluding(body, "result_hash")}


def _invocation(candidate: Mapping[str, Any]) -> dict[str, Any]:
    value = _mapping(candidate, "promotion operation")
    missing = [field for field in _INVOCATION_FIELDS if field not in value]
    if missing:
        raise PromotionCommitAdapterError(
            "PROMOTION_COMMIT_ADAPTER_INVALID",
            f"promotion operation is missing {sorted(missing)}",
        )
    return {field: value[field] for field in _INVOCATION_FIELDS}


def _validated_result(
    candidate: object, invocation: Mapping[str, Any]
) -> dict[str, Any]:
    result = _mapping(candidate, "promotion operation result")
    try:
        cas.validate_commit_operation(invocation, result)
    except Exception as error:
        raise PromotionCommitAdapterError(
            "PROMOTION_COMMIT_RESULT_INVALID",
            "Kernel promotion result does not satisfy the A05 operation contract",
        ) from error
    return result


@dataclass(frozen=True, slots=True)
class NodePromotionCommitTransport:
    """Bounded subprocess transport for the Node Kernel handler."""

    node_executable: str
    handler_path: Path
    database_path: Path
    artifact_root: Path
    timeout_seconds: int = _DEFAULT_TIMEOUT_SECONDS
    output_byte_cap: int = _MAX_TRANSPORT_BYTES

    def __post_init__(self) -> None:
        _text(self.node_executable, "node_executable")
        for value, label in (
            (self.handler_path, "handler_path"),
            (self.database_path, "database_path"),
            (self.artifact_root, "artifact_root"),
        ):
            if not isinstance(value, Path) or not value.is_absolute():
                raise PromotionCommitAdapterError(
                    "PROMOTION_COMMIT_TRANSPORT_INVALID",
                    f"{label} must be an absolute Path",
                )
        if (
            type(self.timeout_seconds) is not int
            or self.timeout_seconds < 1
            or type(self.output_byte_cap) is not int
            or not 1024 <= self.output_byte_cap <= _MAX_TRANSPORT_BYTES
        ):
            raise PromotionCommitAdapterError(
                "PROMOTION_COMMIT_TRANSPORT_INVALID",
                "transport bounds are invalid",
            )

    def _run(self, input_bytes: bytes) -> bytes:
        environment = {
            key: value
            for key, value in os.environ.items()
            if key.upper()
            in {"SYSTEMROOT", "WINDIR", "TEMP", "TMP", "PATH", "PATHEXT"}
        }
        environment.update(
            {
                "MKL_NUM_THREADS": "1",
                "OMP_NUM_THREADS": "1",
                "OPENBLAS_NUM_THREADS": "1",
            }
        )
        try:
            process = owned_popen(
                [
                    self.node_executable,
                    str(self.handler_path),
                    "--database-path",
                    str(self.database_path),
                    "--artifact-root",
                    str(self.artifact_root),
                ],
                cwd=str(self.handler_path.parent),
                env=environment,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
        except (OSError, OwnedProcessError) as error:
            raise PromotionCommitTransportError(
                "PROMOTION_COMMIT_TRANSPORT_UNAVAILABLE"
            ) from error
        if process.stdin is None or process.stdout is None:
            try:
                quiesce_owned_process(process)
            except OwnedProcessError:
                pass
            raise PromotionCommitTransportError(
                "PROMOTION_COMMIT_TRANSPORT_UNAVAILABLE"
            )

        output = bytearray()
        output_invalid = threading.Event()
        input_failed = threading.Event()

        def read_output() -> None:
            try:
                while True:
                    chunk = process.stdout.read(64 * 1024)
                    if not chunk:
                        return
                    remaining = self.output_byte_cap + 1 - len(output)
                    if remaining > 0:
                        output.extend(chunk[:remaining])
                    if len(output) > self.output_byte_cap:
                        output_invalid.set()
                        return
            except (OSError, ValueError):
                output_invalid.set()

        def write_input() -> None:
            try:
                process.stdin.write(input_bytes)
                process.stdin.close()
            except (BrokenPipeError, OSError, ValueError):
                input_failed.set()

        reader = threading.Thread(target=read_output, daemon=True)
        writer = threading.Thread(target=write_input, daemon=True)
        reader.start()
        writer.start()
        timed_out = False
        try:
            process.wait(timeout=self.timeout_seconds)
        except (OSError, subprocess.TimeoutExpired):
            timed_out = True
        finally:
            try:
                quiesce_owned_process(process)
            except OwnedProcessError:
                output_invalid.set()
            writer.join(timeout=5)
            reader.join(timeout=5)
        if (
            timed_out
            or writer.is_alive()
            or reader.is_alive()
            or input_failed.is_set()
            or output_invalid.is_set()
            or not output
        ):
            raise PromotionCommitTransportError(
                "PROMOTION_COMMIT_TRANSPORT_OUTCOME_UNKNOWN"
            )
        return bytes(output)

    def invoke(self, operation: str, payload: object) -> Mapping[str, Any]:
        if operation not in _OPERATIONS:
            raise PromotionCommitAdapterError(
                "PROMOTION_COMMIT_TRANSPORT_INVALID",
                "unknown promotion transport operation",
            )
        try:
            request_bytes = canonical_json(
                {"operation": operation, "payload": payload}
            )
        except (TypeError, ValueError) as error:
            raise PromotionCommitAdapterError(
                "PROMOTION_COMMIT_TRANSPORT_INVALID",
                "promotion transport request is not canonical JSON",
            ) from error
        output = self._run(request_bytes)
        try:
            response = json.loads(output)
        except (UnicodeDecodeError, ValueError) as error:
            raise PromotionCommitTransportError(
                "PROMOTION_COMMIT_TRANSPORT_OUTCOME_UNKNOWN"
            ) from error
        try:
            record = _mapping(response, "promotion transport response")
        except PromotionCommitAdapterError as error:
            raise PromotionCommitTransportError(
                "PROMOTION_COMMIT_TRANSPORT_OUTCOME_UNKNOWN"
            ) from error
        if set(record) == {"ok", "result"} and record["ok"] is True:
            try:
                return _mapping(record["result"], "promotion transport result")
            except PromotionCommitAdapterError as error:
                raise PromotionCommitTransportError(
                    "PROMOTION_COMMIT_TRANSPORT_OUTCOME_UNKNOWN"
                ) from error
        if set(record) == {"ok", "error"} and record["ok"] is False:
            error_record = _mapping(record["error"], "promotion transport error")
            code = _text(error_record.get("code"), "promotion transport error code")
            raise PromotionCommitAdapterError(code)
        raise PromotionCommitTransportError(
            "PROMOTION_COMMIT_TRANSPORT_OUTCOME_UNKNOWN"
        )


class PromotionCommitAdapter:
    """A05 port implementation backed by one closed Kernel transport."""

    def __init__(self, transport: PromotionCommitTransport) -> None:
        if not isinstance(transport, PromotionCommitTransport):
            raise PromotionCommitAdapterError(
                "PROMOTION_COMMIT_TRANSPORT_INVALID",
                "transport must implement invoke(operation, payload)",
            )
        self._transport = transport
        descriptor = _mapping(
            transport.invoke(DESCRIBE, None), "promotion transport descriptor"
        )
        if set(descriptor) != _DESCRIPTOR_FIELDS:
            raise PromotionCommitAdapterError(
                "PROMOTION_COMMIT_TRANSPORT_INVALID",
                "promotion transport descriptor has an invalid closed shape",
            )
        self.binding_id = _text(descriptor["binding_id"], "binding_id")
        binding_hash = descriptor["binding_hash"]
        if not is_schema_digest(binding_hash):
            raise PromotionCommitAdapterError(
                "PROMOTION_COMMIT_TRANSPORT_INVALID",
                "binding_hash is not canonical",
            )
        self.binding_hash = str(binding_hash)
        self.authority_principal_id = _text(
            descriptor["authority_principal_id"], "authority_principal_id"
        )
        self.worker_principal_id = _text(
            descriptor["worker_principal_id"], "worker_principal_id"
        )
        self.contract = _text(descriptor["contract"], "contract")

    def register(self) -> None:
        """Bind this exact adapter identity into A05's trusted runtime registry."""

        cas.register_commit_port(self.binding_id, self.binding_hash, self)

    def acquire_commit_lease(
        self, request: Mapping[str, Any]
    ) -> Mapping[str, Any]:
        payload = _mapping(request, "promotion lease request")
        try:
            result = _mapping(
                self._transport.invoke(ACQUIRE_COMMIT_LEASE, payload),
                "CapabilityLease",
            )
            validate_artifact("capability-lease", result)
        except ContractViolation as error:
            raise PromotionCommitAdapterError(
                "PROMOTION_COMMIT_LEASE_INVALID",
                "Kernel returned an invalid CapabilityLease",
            ) from error
        except PromotionCommitAdapterError:
            raise
        except Exception as error:
            raise PromotionCommitAdapterError(
                "PROMOTION_COMMIT_LEASE_ACQUISITION_FAILED"
            ) from error
        return result

    def commit_promotion(
        self, invocation: Mapping[str, Any]
    ) -> Mapping[str, Any]:
        payload = _mapping(invocation, "promotion dispatch")
        identity = _invocation(payload)
        identity["authorization_dispatch_hash"] = payload.get(
            "authorization_dispatch_hash"
        )
        try:
            reported = self._transport.invoke(COMMIT_PROMOTION, payload)
        except PromotionCommitTransportError:
            return _unknown_result(identity)
        except PromotionCommitAdapterError:
            raise
        except Exception:
            return _unknown_result(identity)
        return _validated_result(reported, _invocation(payload))

    def reconcile_promotion(
        self, identity: Mapping[str, Any]
    ) -> Mapping[str, Any]:
        payload = _mapping(identity, "promotion reconciliation identity")
        invocation = _invocation(payload)
        try:
            reported = self._transport.invoke(RECONCILE_PROMOTION, payload)
        except PromotionCommitTransportError:
            return _unknown_result(payload)
        except PromotionCommitAdapterError:
            raise
        except Exception:
            return _unknown_result(payload)
        return _validated_result(reported, invocation)


def register_node_promotion_commit_adapter(
    *,
    node_executable: str,
    handler_path: Path,
    database_path: Path,
    artifact_root: Path,
    timeout_seconds: int = _DEFAULT_TIMEOUT_SECONDS,
) -> PromotionCommitAdapter:
    """Construct and register the production Node-backed A05 port."""

    adapter = PromotionCommitAdapter(
        NodePromotionCommitTransport(
            node_executable=node_executable,
            handler_path=handler_path,
            database_path=database_path,
            artifact_root=artifact_root,
            timeout_seconds=timeout_seconds,
        )
    )
    adapter.register()
    return adapter


__all__ = [
    "ACQUIRE_COMMIT_LEASE",
    "COMMIT_PROMOTION",
    "DESCRIBE",
    "NodePromotionCommitTransport",
    "PromotionCommitAdapter",
    "PromotionCommitAdapterError",
    "PromotionCommitTransport",
    "PromotionCommitTransportError",
    "RECONCILE_PROMOTION",
    "promotion_commit_attempt_id",
    "promotion_commit_lease_id",
    "register_node_promotion_commit_adapter",
]
