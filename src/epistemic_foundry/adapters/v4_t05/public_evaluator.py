"""Trusted public-evaluator boundary for executable T05 candidates.

Candidate execution produces *candidate output*, never fitness or evaluator
authority.  This module binds that output to one already-qualified
``EvaluatorBundle`` and invokes a separately injected public evaluator.  The
evaluator must echo every candidate and evaluator-material binding before its
raw output can enter the native evolution driver.

Only public evaluator material crosses this boundary.  The canonical
``holdout_manifest_id`` is deliberately omitted from the material projection,
and callers may provide the run's opaque concealed-handle tokens so accidental
or malicious leakage is rejected in both directions.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

import json
import math
from copy import deepcopy
from typing import Any, Callable, Mapping, Sequence

from ...contracts import ContractViolation, validate_artifact
from ...domain.hashing import hash_excluding as contract_hash_excluding
from ...domain.hashing import is_schema_digest
from ...domain.evolution_hashing import (
    canonical_json as evolution_canonical_json,
    hash_excluding as evolution_hash_excluding,
    sha256_of_payload as evolution_sha256_of_payload,
)
from .findings import _fail
from ...security.concealed_material import (
    ConcealedMaterialViolation,
    MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES,
    MAX_FORBIDDEN_MATERIAL_VALUE_BYTES,
    MAX_FORBIDDEN_MATERIAL_VALUES,
    assert_no_hidden_material as _assert_no_hidden_material,
    concealed_material_guard as _concealed_material_guard,
)

PUBLIC_EVALUATOR_MATERIAL_TYPE = (
    "epistemic-foundry.public-evaluator-material/v1"
)
PUBLIC_EVALUATION_TYPE = "epistemic-foundry.public-evaluation/v1"
PUBLIC_EVALUATION_REQUEST_TYPE = (
    "epistemic-foundry.public-evaluation-request/v1"
)

_PUBLIC_BINDING_FIELDS = frozenset(
    {
        "bundle_hash",
        "code_artifact_id",
        "code_hash",
        "data_contract_hash",
        "dependency_lock_hash",
        "environment_digest",
        "evaluator_id",
        "evaluator_version",
        "metric_contract_hash",
        "policy_bundle_hash",
        "qualification_report_id",
    }
)
_MATERIAL_BUNDLE_FIELDS = frozenset(
    {
        "binding",
        "material_bundle_hash",
        "material_type",
        "public_materials",
        "public_materials_hash",
    }
)
_EVALUATOR_RESULT_FIELDS = frozenset(
    {
        "candidate_artifact_id",
        "candidate_id",
        "candidate_output_hash",
        "code_artifact_id",
        "code_hash",
        "data_contract_hash",
        "dependency_lock_hash",
        "environment_digest",
        "evaluation_request_hash",
        "evaluator_bundle_hash",
        "evaluator_bundle_id",
        "evaluator_version",
        "material_bundle_hash",
        "metric_contract_hash",
        "policy_bundle_hash",
        "qualification_report_id",
        "raw_evaluator_output",
    }
)
_HIDDEN_FIELD_TOKENS = frozenset(
    {
        "adversarial_partition",
        "concealed",
        "hidden",
        WireToken.LOWER_HOLDOUT.value,
        "ood_partition",
        "unblind",
    }
)


def _plain_object(value: object, label: str) -> dict[str, Any]:
    if type(value) is not dict:
        _fail("INPUT_INVALID", f"{label} must be a plain object")
    return value


def _exact_object(
    value: object, fields: frozenset[str], label: str
) -> dict[str, Any]:
    record = _plain_object(value, label)
    observed = set(record)
    if observed != fields or any(type(key) is not str for key in record):
        _fail(
            "INPUT_INVALID",
            f"{label} does not have the required closed shape",
            {
                "missing": sorted(fields - observed),
                "unexpected": sorted(str(key) for key in observed - fields),
            },
        )
    return record


def _text(value: object, label: str) -> str:
    if type(value) is not str or not value:
        _fail("INPUT_INVALID", f"{label} must be a non-empty built-in string")
    return value


def _digest(value: object, label: str) -> str:
    if not is_schema_digest(value):
        _fail("INPUT_INVALID", f"{label} must be a canonical SHA-256 digest")
    return value  # type: ignore[return-value]


def _wire_numbers(value: object) -> Any:
    """Use the JSON number representation shared with the Node checkpoint."""
    if type(value) is float:
        if not math.isfinite(value):
            _fail("INPUT_INVALID", "public evaluator JSON contains a non-finite number")
        return int(value) if value.is_integer() else value
    if type(value) is list:
        return [_wire_numbers(item) for item in value]
    if type(value) is dict:
        return {key: _wire_numbers(item) for key, item in value.items()}
    return value


def _detached_object(value: object, label: str) -> dict[str, Any]:
    record = _plain_object(value, label)
    try:
        detached = _wire_numbers(json.loads(evolution_canonical_json(record)))
    except (TypeError, ValueError, RecursionError):
        _fail(
            "INPUT_INVALID",
            f"{label} must be finite detached JSON without runtime capabilities",
        )
    if type(detached) is not dict:  # pragma: no cover - guarded above
        _fail("INPUT_INVALID", f"{label} did not remain an object")
    return detached


def _qualified_concealment_guard(
    forbidden_material_tokens: Sequence[str],
    forbidden_material_hashes: Sequence[str],
) -> Any:
    if isinstance(
        forbidden_material_tokens, (str, bytes)
    ) or not isinstance(forbidden_material_tokens, Sequence):
        _fail("INPUT_INVALID", "forbidden_material_tokens must be an array")
    if isinstance(
        forbidden_material_hashes, (str, bytes)
    ) or not isinstance(forbidden_material_hashes, Sequence):
        _fail("INPUT_INVALID", "forbidden_material_hashes must be an array")
    if (
        len(forbidden_material_tokens) + len(forbidden_material_hashes)
        > MAX_FORBIDDEN_MATERIAL_VALUES
    ):
        _fail(
            "INPUT_INVALID",
            "forbidden material exceeds the bounded qualification budget",
        )

    normalized_tokens: list[str] = []
    normalized_hashes: list[str] = []
    total_bytes = 0
    for index, value in enumerate(forbidden_material_tokens):
        token = _text(value, f"forbidden_material_tokens[{index}]")
        try:
            encoded = token.encode("utf-8")
        except UnicodeEncodeError:
            _fail("INPUT_INVALID", f"forbidden_material_tokens[{index}] is not UTF-8")
        total_bytes += len(encoded)
        if (
            len(encoded) > MAX_FORBIDDEN_MATERIAL_VALUE_BYTES
            or total_bytes > MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES
        ):
            _fail(
                "INPUT_INVALID",
                "forbidden material exceeds the bounded qualification budget",
            )
        normalized_tokens.append(token)
    for index, value in enumerate(forbidden_material_hashes):
        digest = _digest(value, f"forbidden_material_hashes[{index}]")
        total_bytes += len(digest.encode("ascii"))
        if total_bytes > MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES:
            _fail(
                "INPUT_INVALID",
                "forbidden material exceeds the bounded qualification budget",
            )
        normalized_hashes.append(digest)

    tokens = frozenset(normalized_tokens)
    hashes = tuple(sorted(set(normalized_hashes)))
    try:
        guard = _concealed_material_guard(
            forbidden_material_tokens=tuple(sorted(tokens)),
            forbidden_material_hashes=hashes,
        )
    except (ConcealedMaterialViolation, ValueError):
        _fail(
            "INPUT_INVALID",
            "forbidden material exceeds the bounded qualification budget",
        )
    return guard


def _assert_concealment_free(value: object, *, label: str, guard: Any) -> None:
    try:
        _assert_no_hidden_material(value, path=label, guard=guard)
    except ConcealedMaterialViolation:
        _fail(
            "BACKEND_AUTHORITY_LEAK",
            f"{label} contains concealed evaluation material",
        )


def _assert_public_material(
    value: object,
    *,
    label: str,
) -> None:
    if type(value) is str:
        return
    if type(value) is list:
        for index, item in enumerate(value):
            _assert_public_material(
                item,
                label=f"{label}[{index}]",
            )
        return
    if type(value) is dict:
        for key, item in value.items():
            if type(key) is not str:
                _fail("INPUT_INVALID", f"{label} contains a non-string key")
            lowered = key.casefold()
            if any(token in lowered for token in _HIDDEN_FIELD_TOKENS):
                _fail(
                    "BACKEND_AUTHORITY_LEAK",
                    f"{label} contains a concealed-material field",
                    {"field": key},
                )
            _assert_public_material(
                item,
                label=f"{label}.{key}",
            )


def _validated_evaluator_bundle(
    evaluator_bundle: Mapping[str, Any],
) -> dict[str, Any]:
    bundle = _detached_object(evaluator_bundle, "evaluator_bundle")
    try:
        validate_artifact("evaluator-bundle", bundle)
    except ContractViolation as error:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "evaluator_bundle does not satisfy the canonical contract",
            {"schema_errors": list(error.errors)},
        )
    recomputed = contract_hash_excluding(bundle, "bundle_hash")
    if bundle["bundle_hash"] != recomputed:
        _fail(
            "RECORD_HASH_MISMATCH",
            "evaluator_bundle does not re-derive its bundle_hash",
            {"declared": bundle["bundle_hash"], "derived": recomputed},
        )
    return bundle


def _public_binding(evaluator_bundle: Mapping[str, Any]) -> dict[str, str]:
    return {
        "bundle_hash": _digest(
            evaluator_bundle["bundle_hash"], "evaluator_bundle.bundle_hash"
        ),
        "code_artifact_id": _text(
            evaluator_bundle["code_artifact_id"],
            "evaluator_bundle.code_artifact_id",
        ),
        "code_hash": _digest(
            evaluator_bundle["code_hash"], "evaluator_bundle.code_hash"
        ),
        "data_contract_hash": _digest(
            evaluator_bundle["data_contract_hash"],
            "evaluator_bundle.data_contract_hash",
        ),
        "dependency_lock_hash": _digest(
            evaluator_bundle["dependency_lock_hash"],
            "evaluator_bundle.dependency_lock_hash",
        ),
        "environment_digest": _digest(
            evaluator_bundle["environment_digest"],
            "evaluator_bundle.environment_digest",
        ),
        "evaluator_id": _text(
            evaluator_bundle["evaluator_id"], "evaluator_bundle.evaluator_id"
        ),
        "evaluator_version": _text(
            evaluator_bundle["evaluator_version"],
            "evaluator_bundle.evaluator_version",
        ),
        "metric_contract_hash": _digest(
            evaluator_bundle["metric_contract_hash"],
            "evaluator_bundle.metric_contract_hash",
        ),
        "policy_bundle_hash": _digest(
            evaluator_bundle["policy_bundle_hash"],
            "evaluator_bundle.policy_bundle_hash",
        ),
        "qualification_report_id": _text(
            evaluator_bundle["qualification_report_id"],
            "evaluator_bundle.qualification_report_id",
        ),
    }


def build_public_evaluator_material_bundle(
    *,
    evaluator_bundle: Mapping[str, Any],
    public_materials: Mapping[str, Any],
    forbidden_material_tokens: Sequence[str] = (),
    forbidden_material_hashes: Sequence[str] = (),
) -> dict[str, Any]:
    """Build the closed public projection supplied to a trusted evaluator.

    ``public_materials`` is the public identity projection made by the
    composition root.  This function freezes that projection and binds it to
    every evaluator code, metric, data, dependency and environment digest
    without exposing the bundle's holdout reference.  The local evaluator port
    independently re-hashes the configured evaluator program before execution.
    """

    guard = _qualified_concealment_guard(
        forbidden_material_tokens,
        forbidden_material_hashes,
    )
    _assert_concealment_free(
        public_materials, label="public_materials", guard=guard
    )
    bundle = _validated_evaluator_bundle(evaluator_bundle)
    materials = _detached_object(public_materials, "public_materials")
    _assert_public_material(
        materials,
        label="public_materials",
    )
    material_bundle: dict[str, Any] = {
        "binding": _public_binding(bundle),
        "material_bundle_hash": "",
        "material_type": PUBLIC_EVALUATOR_MATERIAL_TYPE,
        "public_materials": materials,
        "public_materials_hash": evolution_sha256_of_payload(materials),
    }
    material_bundle["material_bundle_hash"] = evolution_hash_excluding(
        material_bundle, "material_bundle_hash"
    )
    _assert_concealment_free(
        material_bundle, label="public evaluator material bundle", guard=guard
    )
    return material_bundle


def _validated_material_bundle(
    *,
    evaluator_bundle: Mapping[str, Any],
    evaluator_material_bundle: Mapping[str, Any],
    concealed_guard: Any,
) -> dict[str, Any]:
    _assert_concealment_free(
        evaluator_material_bundle,
        label="evaluator material bundle",
        guard=concealed_guard,
    )
    material = _exact_object(
        _detached_object(evaluator_material_bundle, "evaluator_material_bundle"),
        _MATERIAL_BUNDLE_FIELDS,
        "evaluator_material_bundle",
    )
    if material["material_type"] != PUBLIC_EVALUATOR_MATERIAL_TYPE:
        _fail("INPUT_INVALID", "evaluator material type is unsupported")
    binding = _exact_object(
        material["binding"], _PUBLIC_BINDING_FIELDS, "evaluator material binding"
    )
    expected_binding = _public_binding(evaluator_bundle)
    if binding != expected_binding:
        _fail(
            "RUN_BINDING_INVALID",
            "evaluator material binding differs from the qualified evaluator bundle",
        )
    materials = _detached_object(
        material["public_materials"], "evaluator public materials"
    )
    _assert_public_material(
        materials,
        label="evaluator public materials",
    )
    if material["public_materials_hash"] != evolution_sha256_of_payload(materials):
        _fail(
            "RECORD_HASH_MISMATCH",
            "evaluator public materials do not re-derive their content hash",
        )
    if material["material_bundle_hash"] != evolution_hash_excluding(
        material, "material_bundle_hash"
    ):
        _fail(
            "RECORD_HASH_MISMATCH",
            "evaluator material bundle does not re-derive its content hash",
        )
    return material


def evaluate_public_candidate(
    *,
    candidate_id: str,
    candidate_artifact_id: str,
    candidate_output: Mapping[str, Any],
    evaluator_bundle: Mapping[str, Any],
    evaluator_material_bundle: Mapping[str, Any],
    evaluate: Callable[[Mapping[str, Any]], Mapping[str, Any]],
    forbidden_material_tokens: Sequence[str] = (),
    forbidden_material_hashes: Sequence[str] = (),
) -> dict[str, Any]:
    """Evaluate candidate output through a distinct, binding-aware callback.

    The callback receives one detached request and must return exactly the
    binding echoes plus ``raw_evaluator_output``.  Candidate output is never
    interpreted as metrics by this adapter.
    """

    bound_candidate_id = _text(candidate_id, "candidate_id")
    bound_artifact_id = _text(candidate_artifact_id, "candidate_artifact_id")
    if not callable(evaluate):
        _fail("RUN_EXECUTOR_UNAVAILABLE", "trusted public evaluator is not bound")

    guard = _qualified_concealment_guard(
        forbidden_material_tokens,
        forbidden_material_hashes,
    )
    _assert_concealment_free(
        candidate_output, label="candidate_output", guard=guard
    )
    _assert_concealment_free(
        evaluator_material_bundle,
        label="evaluator material bundle",
        guard=guard,
    )
    output = _detached_object(candidate_output, "candidate_output")
    _assert_public_material(
        output,
        label="candidate_output",
    )
    bundle = _validated_evaluator_bundle(evaluator_bundle)
    material = _validated_material_bundle(
        evaluator_bundle=bundle,
        evaluator_material_bundle=evaluator_material_bundle,
        concealed_guard=guard,
    )
    binding = material["binding"]
    candidate_output_hash = evolution_sha256_of_payload(output)
    request: dict[str, Any] = {
        "candidate_artifact_id": bound_artifact_id,
        "candidate_id": bound_candidate_id,
        "candidate_output": output,
        "candidate_output_hash": candidate_output_hash,
        "evaluation_request_hash": "",
        "evaluator_material_bundle": material,
        "request_type": PUBLIC_EVALUATION_REQUEST_TYPE,
    }
    request["evaluation_request_hash"] = evolution_hash_excluding(
        request, "evaluation_request_hash"
    )
    _assert_concealment_free(
        request, label="public evaluator request", guard=guard
    )

    try:
        observed = evaluate(deepcopy(request))
    except ConcealedMaterialViolation:
        _fail(
            "BACKEND_AUTHORITY_LEAK",
            "trusted public evaluator surfaced concealed evaluation material",
        )
    except BaseException:
        _fail("RUN_EXECUTOR_UNAVAILABLE", "trusted public evaluator failed closed")
    _assert_concealment_free(
        observed, label="public evaluator result", guard=guard
    )
    result = _exact_object(
        _detached_object(observed, "public evaluator result"),
        _EVALUATOR_RESULT_FIELDS,
        "public evaluator result",
    )
    _assert_public_material(
        result,
        label="public evaluator result",
    )

    expected_echoes = {
        "candidate_artifact_id": bound_artifact_id,
        "candidate_id": bound_candidate_id,
        "candidate_output_hash": candidate_output_hash,
        "code_artifact_id": binding["code_artifact_id"],
        "code_hash": binding["code_hash"],
        "data_contract_hash": binding["data_contract_hash"],
        "dependency_lock_hash": binding["dependency_lock_hash"],
        "environment_digest": binding["environment_digest"],
        "evaluation_request_hash": request["evaluation_request_hash"],
        "evaluator_bundle_hash": binding["bundle_hash"],
        "evaluator_bundle_id": binding["evaluator_id"],
        "evaluator_version": binding["evaluator_version"],
        "material_bundle_hash": material["material_bundle_hash"],
        "metric_contract_hash": binding["metric_contract_hash"],
        "policy_bundle_hash": binding["policy_bundle_hash"],
        "qualification_report_id": binding["qualification_report_id"],
    }
    if any(result.get(key) != value for key, value in expected_echoes.items()):
        _fail(
            "RUN_RESULT_INVALID",
            "public evaluator result does not echo the exact candidate and evaluator bindings",
        )
    raw_output = _detached_object(
        result["raw_evaluator_output"], "raw_evaluator_output"
    )
    evaluator_result_hash = evolution_sha256_of_payload(result)
    public_evaluation: dict[str, Any] = {
        "candidate_artifact_id": bound_artifact_id,
        "candidate_id": bound_candidate_id,
        "candidate_output_hash": candidate_output_hash,
        "evaluation_request_hash": request["evaluation_request_hash"],
        "evaluation_type": PUBLIC_EVALUATION_TYPE,
        "evaluator_binding": deepcopy(binding),
        "evaluator_material_bundle_hash": material["material_bundle_hash"],
        "evaluator_result_hash": evaluator_result_hash,
        "public_evaluation_hash": "",
        "raw_evaluator_output": raw_output,
    }
    public_evaluation["public_evaluation_hash"] = evolution_hash_excluding(
        public_evaluation, "public_evaluation_hash"
    )
    _assert_concealment_free(
        public_evaluation, label="public evaluation artifact", guard=guard
    )
    return public_evaluation


__all__ = [
    "PUBLIC_EVALUATION_REQUEST_TYPE",
    "PUBLIC_EVALUATION_TYPE",
    "PUBLIC_EVALUATOR_MATERIAL_TYPE",
    "build_public_evaluator_material_bundle",
    "evaluate_public_candidate",
]
