"""Atomic hidden-partition resolution and verifier consumption (Q05).

The resolver is intentionally a private dependency of ``evaluate_hidden``.
There is no public admission token and no operation that returns resolved
partition bytes to an outer service.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

import json
import math
from copy import deepcopy
from typing import Any, Callable, Mapping, Sequence

from ...contracts import ContractViolation, validate_artifact
from ...domain.evolution_hashing import canonical_json as evolution_canonical_json
from ...domain.hashing import hash_excluding, is_schema_digest, sha256_hex
from ...security.concealed_material import (
    ConcealedMaterialViolation,
    MAX_FORBIDDEN_MATERIAL_BYTE_VALUE_BYTES,
    MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES,
    MAX_FORBIDDEN_MATERIAL_VALUES,
    MIN_FORBIDDEN_MATERIAL_TOKEN_BYTES,
    assert_no_hidden_material,
    concealed_material_guard,
)
from ...verifier_firewall.firewall import (
    CANDIDATE_GENERATING_ROLES,
    FirewallRefusal,
    HoldoutAccessDenied,
    VerifierFirewall,
)

INSTALLED_VERIFIER_PRINCIPAL_ID = "AG-PLUGIN-ALPHA-LOCAL-VERIFIER"
INSTALLED_VERIFIER_PRINCIPAL_TYPE = WireToken.LOWER_AGENT.value
MAX_HOLDOUT_MANIFEST_BYTES = 8 * 1024 * 1024
_RESOLUTION_FIELDS = frozenset({"bytes", "content_hash", "handle"})
_VERIFIER_BINDING_ID_FIELDS = (
    "candidate_id",
    "candidate_artifact_id",
    "candidate_output_artifact_id",
    "public_evaluation_artifact_id",
    "evaluator_bundle_id",
    "fitness_vector_id",
)
_VERIFIER_BINDING_HASH_FIELDS = (
    "candidate_output_artifact_hash",
    "public_evaluation_artifact_hash",
    "evaluator_bundle_hash",
    "fitness_vector_hash",
)
_VERIFIER_BINDING_FIELDS = (
    *_VERIFIER_BINDING_ID_FIELDS,
    *_VERIFIER_BINDING_HASH_FIELDS,
)
_VERIFIER_INLINE_ARTIFACT_FIELDS = (
    "candidate_output_artifact",
    "public_evaluation_artifact",
)
_VERIFIER_REQUEST_FIELDS = frozenset(
    (*_VERIFIER_BINDING_FIELDS, *_VERIFIER_INLINE_ARTIFACT_FIELDS, "requires_admitted_candidate")
)
_INLINE_ARTIFACT_FIELDS = frozenset(
    {"artifact_id", "artifact_type", "content_hash", "value"}
)


class HoldoutResolutionRefused(RuntimeError):
    """The hidden material could not be checked and consumed safely."""


def _refuse(message: str) -> None:
    raise HoldoutResolutionRefused(message)


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON member {key!r}")
        result[key] = value
    return result


def _reject_json_constant(value: str) -> None:
    raise ValueError(f"non-finite JSON value {value!r} is forbidden")


def load_holdout_manifest(
    *,
    raw_bytes: bytes,
    expected_content_hash: str,
    expected_holdout_id: str,
) -> dict[str, Any]:
    """Resolve one holdout through outer hash, schema, self-hash and ID."""
    if type(raw_bytes) is not bytes or not raw_bytes:
        _refuse("holdout manifest must be non-empty exact bytes")
    if len(raw_bytes) > MAX_HOLDOUT_MANIFEST_BYTES:
        _refuse("holdout manifest exceeds the bounded runtime artifact size")
    if (
        type(expected_content_hash) is not str
        or not is_schema_digest(expected_content_hash)
        or sha256_hex(raw_bytes) != expected_content_hash
    ):
        _refuse("holdout manifest bytes do not match the qualified D03 content hash")
    if type(expected_holdout_id) is not str or not expected_holdout_id:
        _refuse("qualified holdout logical ID is missing")
    try:
        manifest = json.loads(
            raw_bytes.decode("utf-8", errors=WireToken.LOWER_STRICT.value),
            object_pairs_hook=_unique_object,
            parse_constant=_reject_json_constant,
        )
    except (UnicodeDecodeError, ValueError, RecursionError):
        _refuse("holdout manifest is not finite duplicate-free UTF-8 JSON")
    if type(manifest) is not dict:
        _refuse("holdout manifest must be a JSON object")
    try:
        validate_artifact("holdout-manifest", manifest)
    except ContractViolation:
        _refuse("holdout bytes do not satisfy the canonical HoldoutManifest schema")
    recomputed = hash_excluding(manifest, "manifest_hash")
    if manifest.get("manifest_hash") != recomputed:
        _refuse("HoldoutManifest.manifest_hash does not re-derive from parsed content")
    if manifest.get("holdout_id") != expected_holdout_id:
        _refuse("holdout logical ID differs from the qualified run binding")
    return deepcopy(manifest)


def _manifest_handles(manifest: Mapping[str, Any]) -> tuple[str, ...]:
    handles: list[str] = []
    for field in (
        "hidden_partition_handles",
        "ood_partition_handles",
        "adversarial_partition_handles",
    ):
        values = manifest.get(field)
        if type(values) is not list:
            _refuse(f"{field} is not a canonical array")
        for value in values:
            if type(value) is not str or not value:
                _refuse(f"{field} contains an invalid handle")
            handles.append(value)
    if len(handles) != len(set(handles)):
        _refuse("a holdout handle appears in more than one partition lane")
    return tuple(handles)


def _is_exact_json_value(value: object) -> bool:
    value_type = type(value)
    if value is None or value_type in (bool, int, str):
        return True
    if value_type is float:
        return math.isfinite(value)
    if value_type is list:
        return all(_is_exact_json_value(item) for item in value)
    if value_type is dict:
        return all(
            type(key) is str and _is_exact_json_value(item)
            for key, item in value.items()
        )
    return False


def _detached_exact_json_object(value: object) -> dict[str, Any] | None:
    """Return an owned built-in JSON object without invoking custom hooks."""
    try:
        if type(value) is not dict or not _is_exact_json_value(value):
            return None
        detached = json.loads(evolution_canonical_json(value))
    except BaseException:
        return None
    return detached if type(detached) is dict else None


def validate_verifier_binding(
    *,
    verifier_request: Mapping[str, Any],
    evaluator_bundle: Mapping[str, Any],
) -> dict[str, Any]:
    """Detach and validate the immutable public artifacts a verifier judges."""
    detached = _detached_exact_json_object(verifier_request)
    if detached is None:
        _refuse("verifier_request must be an exact detached finite JSON object")
    if set(detached) != _VERIFIER_REQUEST_FIELDS:
        _refuse("verifier_request does not have the required closed public-artifact shape")
    for field in _VERIFIER_BINDING_ID_FIELDS:
        value = detached.get(field)
        if type(value) is not str or not value:
            _refuse(f"verifier_request.{field} must be a non-empty built-in string")
    for field in _VERIFIER_BINDING_HASH_FIELDS:
        value = detached.get(field)
        if type(value) is not str or not is_schema_digest(value):
            _refuse(f"verifier_request.{field} must be an exact SHA-256 digest")
    if (
        detached["evaluator_bundle_id"] != evaluator_bundle.get("evaluator_id")
        or detached["evaluator_bundle_hash"] != evaluator_bundle.get("bundle_hash")
    ):
        _refuse("verifier_request is not bound to the sealed evaluator bundle")
    if type(detached.get("requires_admitted_candidate")) is not bool:
        _refuse("verifier_request requires_admitted_candidate must be a boolean")
    inline_bindings = (
        (
            "candidate_output_artifact",
            "candidate_output_artifact_id",
            "candidate_output_artifact_hash",
        ),
        (
            "public_evaluation_artifact",
            "public_evaluation_artifact_id",
            "public_evaluation_artifact_hash",
        ),
    )
    for artifact_field, id_field, hash_field in inline_bindings:
        artifact = detached.get(artifact_field)
        if type(artifact) is not dict or set(artifact) != _INLINE_ARTIFACT_FIELDS:
            _refuse(f"verifier_request.{artifact_field} has an invalid closed shape")
        if (
            artifact.get("artifact_id") != detached[id_field]
            or artifact.get("content_hash") != detached[hash_field]
            or sha256_hex(evolution_canonical_json(artifact.get("value")))
            != detached[hash_field]
        ):
            _refuse(f"verifier_request.{artifact_field} does not re-derive its binding")
    return detached


def _result_echoes_verifier_binding(
    *, request: Mapping[str, Any], result: Mapping[str, Any]
) -> bool:
    return all(
        type(result.get(field)) is str and result.get(field) == request[field]
        for field in _VERIFIER_BINDING_FIELDS
    )


def _consume_concealed_partitions(
    *,
    handles: tuple[str, ...],
    declared_hashes: set[str],
    resolve_handle: Callable[[str], Mapping[str, Any]],
    verify_hidden: Callable[
        [Mapping[str, Any], Sequence[Mapping[str, Any]]], Mapping[str, Any]
    ],
    detached_request: dict[str, Any],
) -> tuple[bool, str, dict[str, Any] | None]:
    """Resolve and consume secret bytes, returning only a detached safe outcome."""
    observed_hashes: set[str] = set()
    partitions: list[dict[str, Any]] = []
    resolved: object = None
    content: object = None
    verifier_result: object = None
    outcome: tuple[bool, str, dict[str, Any] | None] = (
        False,
        "concealed holdout evaluation failed",
        None,
    )
    try:
        ordered_hashes = tuple(sorted(declared_hashes))
        try:
            concealed_material_guard(
                forbidden_material_tokens=handles,
                forbidden_material_hashes=ordered_hashes,
            )
        except (ConcealedMaterialViolation, ValueError):
            outcome = (
                False,
                "concealed holdout material exceeds the bounded verification budget",
                None,
            )
            return outcome
        remaining_raw_values = (
            MAX_FORBIDDEN_MATERIAL_VALUES - len(handles) - len(ordered_hashes)
        )
        remaining_raw_bytes = MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES - sum(
            len(value.encode("utf-8"))
            for value in (*handles, *ordered_hashes)
        )
        if (
            remaining_raw_values < len(handles)
            or remaining_raw_bytes
            < len(handles) * MIN_FORBIDDEN_MATERIAL_TOKEN_BYTES
        ):
            outcome = (
                False,
                "concealed holdout material exceeds the bounded verification budget",
                None,
            )
            return outcome

        for handle in handles:
            resolver_failed = False
            try:
                resolved = resolve_handle(handle)
            except BaseException:
                resolver_failed = True
            if resolver_failed:
                outcome = (False, "opaque holdout handle resolution failed", None)
                return outcome

            if type(resolved) is not dict:
                outcome = (
                    False,
                    "opaque holdout resolver returned an invalid closed record",
                    None,
                )
                return outcome
            record_keys = tuple(dict.keys(resolved))
            if (
                any(type(key) is not str for key in record_keys)
                or frozenset(record_keys) != _RESOLUTION_FIELDS
            ):
                outcome = (
                    False,
                    "opaque holdout resolver returned an invalid closed record",
                    None,
                )
                return outcome

            resolved_handle = dict.__getitem__(resolved, "handle")
            content = dict.__getitem__(resolved, "bytes")
            content_hash = dict.__getitem__(resolved, "content_hash")
            if (
                type(resolved_handle) is not str
                or resolved_handle != handle
                or type(content) is not bytes
                or type(content_hash) is not str
                or content_hash not in declared_hashes
            ):
                outcome = (
                    False,
                    "resolved holdout bytes do not match their handle and declared hash",
                    None,
                )
                return outcome
            if (
                len(content) < MIN_FORBIDDEN_MATERIAL_TOKEN_BYTES
                or remaining_raw_values < 1
                or len(content) > MAX_FORBIDDEN_MATERIAL_BYTE_VALUE_BYTES
                or len(content) > remaining_raw_bytes
            ):
                outcome = (
                    False,
                    "concealed holdout material exceeds the bounded verification budget",
                    None,
                )
                return outcome
            remaining_raw_values -= 1
            remaining_raw_bytes -= len(content)
            if sha256_hex(content) != content_hash:
                outcome = (
                    False,
                    "resolved holdout bytes do not match their handle and declared hash",
                    None,
                )
                return outcome
            if content_hash in observed_hashes:
                outcome = (
                    False,
                    "different holdout handles resolved to the same content hash",
                    None,
                )
                return outcome
            observed_hashes.add(content_hash)
            partitions.append(
                {"handle": handle, "content_hash": content_hash, "bytes": content}
            )

        partition_handles = {partition["handle"] for partition in partitions}
        partition_hashes = {partition["content_hash"] for partition in partitions}
        if not (
            len(partitions)
            == len(partition_handles)
            == len(partition_hashes)
            == len(observed_hashes)
            == len(declared_hashes)
            == len(handles)
            and partition_handles == set(handles)
            and partition_hashes == observed_hashes == declared_hashes
        ):
            outcome = (
                False,
                "resolved holdout partitions do not reconcile to declared content hashes",
                None,
            )
            return outcome

        try:
            result_guard = concealed_material_guard(
                forbidden_material_tokens=handles,
                forbidden_material_hashes=ordered_hashes,
                forbidden_material_bytes=tuple(
                    partition["bytes"] for partition in partitions
                ),
            )
        except (ConcealedMaterialViolation, ValueError):
            outcome = (
                False,
                "concealed holdout material exceeds the bounded verification budget",
                None,
            )
            return outcome

        verifier_failed = False
        try:
            verifier_result = verify_hidden(detached_request, tuple(partitions))
        except BaseException:
            verifier_failed = True
        if verifier_failed:
            outcome = (False, "hidden verifier execution failed", None)
            return outcome

        detached_result = _detached_exact_json_object(verifier_result)
        if detached_result is None:
            outcome = (
                False,
                "hidden verifier result is not a detached finite JSON object",
                None,
            )
            return outcome
        try:
            assert_no_hidden_material(
                detached_result,
                path="hidden verifier result",
                guard=result_guard,
                reject_forbidden_keys=False,
            )
        except ConcealedMaterialViolation:
            outcome = (
                False,
                "hidden verifier result attempted to expose concealed material",
                None,
            )
            return outcome
        if (
            type(detached_result.get("status")) is not str
            or not detached_result["status"]
        ):
            outcome = (
                False,
                "hidden verifier result has no explicit status",
                None,
            )
            return outcome
        outcome = (True, "", detached_result)
    except BaseException:
        outcome = (False, "concealed holdout evaluation failed", None)
    finally:
        resolved = None
        content = None
        verifier_result = None
        partitions.clear()
        observed_hashes.clear()
    return outcome


def evaluate_hidden(
    *,
    evaluator_bundle: Mapping[str, Any],
    manifest_bytes: bytes,
    expected_manifest_content_hash: str,
    expected_holdout_id: str,
    effective_holdout_read_principal_ids: Sequence[str],
    authenticated_principal_id: str,
    authenticated_principal_type: str,
    authenticated_role: str,
    resolve_handle: Callable[[str], Mapping[str, Any]],
    verify_hidden: Callable[[Mapping[str, Any], Sequence[Mapping[str, Any]]], Mapping[str, Any]],
    verifier_request: Mapping[str, Any],
) -> dict[str, Any]:
    """Authorize, resolve and consume all hidden lanes in one call."""
    if (
        type(authenticated_principal_id) is not str
        or authenticated_principal_id != INSTALLED_VERIFIER_PRINCIPAL_ID
        or type(authenticated_principal_type) is not str
        or authenticated_principal_type != INSTALLED_VERIFIER_PRINCIPAL_TYPE
        or type(authenticated_role) is not str
        or authenticated_role != "independent_verifier"
        or authenticated_role in CANDIDATE_GENERATING_ROLES
    ):
        _refuse("hidden evaluation requires the fixed non-generating verifier principal")
    if (
        type(effective_holdout_read_principal_ids) not in (list, tuple)
        or tuple(effective_holdout_read_principal_ids)
        != (INSTALLED_VERIFIER_PRINCIPAL_ID,)
    ):
        _refuse("installed holdout policy must allow only the fixed verifier principal")
    if not callable(resolve_handle) or not callable(verify_hidden):
        _refuse("hidden resolver and verifier ports are required")
    if type(evaluator_bundle) is not dict:
        _refuse("evaluator_bundle must be a detached validated object")
    if type(verifier_request) is not dict:
        _refuse("verifier_request must be a plain object")

    manifest = load_holdout_manifest(
        raw_bytes=manifest_bytes,
        expected_content_hash=expected_manifest_content_hash,
        expected_holdout_id=expected_holdout_id,
    )
    firewall_refused = False
    try:
        firewall = VerifierFirewall(
            dict(evaluator_bundle),
            manifest,
            holdout_read_principal_ids=effective_holdout_read_principal_ids,
        )
        firewall.require_holdout_access(
            authenticated_principal_id,
            authenticated_role,
        )
    except (ContractViolation, FirewallRefusal, HoldoutAccessDenied):
        firewall_refused = True
    if firewall_refused:
        _refuse("holdout firewall refused the effective verifier authority")

    handles = _manifest_handles(manifest)
    declared_hash_values = manifest["content_hashes"]
    declared_hashes = set(declared_hash_values)
    if not (
        len(declared_hash_values) == len(declared_hashes) == len(handles)
    ):
        _refuse(
            "declared holdout content-hash cardinality does not match unique handles"
        )

    detached_request = validate_verifier_binding(
        verifier_request=verifier_request,
        evaluator_bundle=evaluator_bundle,
    )
    del verifier_request

    outcome = _consume_concealed_partitions(
        handles=handles,
        declared_hashes=declared_hashes,
        resolve_handle=resolve_handle,
        verify_hidden=verify_hidden,
        detached_request=detached_request,
    )
    del resolve_handle, verify_hidden
    succeeded, refusal_message, detached_result = outcome
    if not succeeded or detached_result is None:
        _refuse(refusal_message)
    if not _result_echoes_verifier_binding(
        request=detached_request,
        result=detached_result,
    ):
        _refuse(
            "hidden verifier result does not echo the exact public artifact binding"
        )
    del detached_request
    return detached_result


__all__ = [
    "HoldoutResolutionRefused",
    "INSTALLED_VERIFIER_PRINCIPAL_ID",
    "INSTALLED_VERIFIER_PRINCIPAL_TYPE",
    "evaluate_hidden",
    "load_holdout_manifest",
    "validate_verifier_binding",
]
