"""Provider-neutral loading and execution boundary for a qualified run (T05).

D03 binds exact stored bytes. ``EvaluatorBundle.bundle_hash`` binds the parsed
canonical record without its self-hash field. They are deliberately checked as
two independent domains and are never compared with each other.

``execute_qualified_run`` is intentionally a dependency-injected composition
boundary.  It does not choose a model, backend, candidate, hidden partition or
promotion outcome.  A trusted driver receives only the immutable public run
inputs and separate closures for S05-qualified container execution, trusted
public evaluation, and Q05's atomic hidden verifier operation. The container closure is pre-bound to the run's
execution authority, so the driver cannot select or relabel that authority.
It never receives hidden bytes or a resolver.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

import base64
import json
import math
from copy import deepcopy
from typing import Any, Callable, Mapping

from ...contracts import ContractViolation, validate_artifact
from ...domain.hashing import canonical_json as contract_canonical_json
from ...domain.hashing import hash_excluding as contract_hash_excluding
from ...domain.hashing import is_schema_digest, sha256_hex
from ...domain.evolution_hashing import canonical_json, hash_excluding
from ...evaluation.v4_q05 import (
    HoldoutResolutionRefused,
    INSTALLED_VERIFIER_PRINCIPAL_ID,
    load_holdout_manifest,
)
from ...evolution_chamber.run_spec import build_evolution_run_spec
from ...security.v4_s05 import qualify_candidate_execution
from ...verifier_firewall.firewall import VerifierFirewall
from .execution_target_contract import SOURCE_EXECUTION_INTERFACE_VERSION
from .findings import AdapterGateError, _fail
from .native_driver import candidate_is_literature_grounded
from .public_evaluator import (
    build_public_evaluator_material_bundle,
    evaluate_public_candidate,
)
from ...security.concealed_material import (
    ConcealedMaterialViolation,
    assert_no_hidden_material as _assert_no_hidden_material,
    concealed_material_guard as _concealed_material_guard,
)

MAX_RUNTIME_ARTIFACT_BYTES = 8 * 1024 * 1024
INSTALLED_EXECUTION_CAPABILITY = "evolution.run.execute"
INSTALLED_SERVICE_PRINCIPAL_ID = "SVC-PLUGIN-ALPHA-LOCAL-STDIO"
INSTALLED_SERVICE_PRINCIPAL_TYPE = WireToken.LOWER_SERVICE.value

_AUTHENTICATION_FIELDS = frozenset(
    {WireToken.LOWER_CAPABILITY.value, "principal_id", "principal_type", "workspace_id"}
)
_BINDING_FIELDS = frozenset(
    {
        "evolution_run_id",
        "evaluator_bundle_content_hash",
        "evaluator_bundle_id",
        "holdout_manifest_content_hash",
        "holdout_manifest_id",
        "run_spec_content_hash",
        "spec_hash",
        "workspace_id",
    }
)
_CANDIDATE_EXECUTION_FIELDS = frozenset(
    {
        "budget_envelope",
        "candidate_content_hash",
        "candidate_id",
        "candidate_kind",
        "container_request",
        "effect_receipt_channel_id",
        "implementation_source_hash",
        "qualification_id",
        "target_manifest",
    }
)
_CONTAINER_REQUEST_FIELDS = frozenset(
    {
        "argv",
        "candidate_artifact_id",
        "entrypoint",
        "image_reference",
        "network_requested",
        "stdin_text",
    }
)
_LITERATURE_EVALUATION_FIELDS = frozenset(
    {"candidate_artifact_id", "candidate_id", "candidate_output"}
)
_TERMINAL_SHORTLIST_FIELDS = frozenset({"candidate_id", "verifier_request"})
_VERIFIER_BINDING_FIELDS = (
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
_VERIFIER_REQUEST_FIELDS = frozenset(
    (
        *_VERIFIER_BINDING_FIELDS,
        "requires_admitted_candidate",
        "candidate_output_artifact",
        "public_evaluation_artifact",
    )
)
_RESOLVED_MATERIAL_FIELDS = frozenset(
    {"bytes", "content_hash", "reference_name"}
)
_SEED_ARTIFACT_FIELDS = frozenset(
    {"artifact_id", "bytes", "content_hash", "manifest"}
)
_DRIVER_HIDDEN_REFERENCE_NAMES = frozenset(
    {"evaluator_bundle", "holdout_manifest"}
)
_SEED_SCHEMA_BY_POPULATION = {
    WireToken.LOWER_CHALLENGE.value: ("challenge-genome", "challenge_genome_id"),
    WireToken.LOWER_EXPERIMENT.value: ("experiment-genome", "experiment_genome_id"),
    WireToken.LOWER_HYPOTHESIS.value: ("hypothesis-genome", "genome_id"),
}


def _reject_json_constant(value: str) -> None:
    raise ValueError(f"non-finite JSON value {value!r} is forbidden")


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON member {key!r}")
        result[key] = value
    return result


def _parse_artifact_object(raw_bytes: bytes, label: str) -> dict[str, Any]:
    if type(raw_bytes) is not bytes or not raw_bytes:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            f"{label} must be non-empty exact bytes",
        )
    if len(raw_bytes) > MAX_RUNTIME_ARTIFACT_BYTES:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            f"{label} exceeds the bounded runtime artifact size",
            {"maximum_bytes": MAX_RUNTIME_ARTIFACT_BYTES},
        )
    try:
        value = json.loads(
            raw_bytes.decode("utf-8", errors=WireToken.LOWER_STRICT.value),
            object_pairs_hook=_unique_object,
            parse_constant=_reject_json_constant,
        )
    except (UnicodeDecodeError, ValueError, RecursionError) as error:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            f"{label} is not finite duplicate-free UTF-8 JSON",
            {WireToken.LOWER_CAUSE.value: type(error).__name__},
        )
    if type(value) is not dict:
        _fail("ARTIFACT_BYTES_UNBOUND", f"{label} must be a JSON object")
    return value


def _plain_mapping(value: object, label: str) -> dict[str, Any]:
    if type(value) is not dict:
        _fail("INPUT_INVALID", f"{label} must be a plain object")
    return value


def _exact_fields(
    value: object, expected: frozenset[str], label: str
) -> dict[str, Any]:
    record = _plain_mapping(value, label)
    observed = set(record)
    if observed != expected or any(type(key) is not str for key in record):
        _fail(
            "INPUT_INVALID",
            f"{label} does not have the required closed shape",
            {
                "missing": sorted(expected - observed),
                "unexpected": sorted(str(key) for key in observed - expected),
            },
        )
    return record


def _exact_text(value: object, label: str) -> str:
    if type(value) is not str or not value:
        _fail("INPUT_INVALID", f"{label} must be a non-empty built-in string")
    return value


def _candidate_schema_kind_for_s05(value: object) -> str:
    """Translate T05 population vocabulary to S05's C05 schema vocabulary.

    Execution targets seal population kinds (for example ``experiment``),
    while S05 qualifies membership in C05's schema-name search space (for
    example ``experiment-genome``).  Only the three already-declared seed
    population bindings are translated.  Every other exact value is left
    unchanged so S05 remains the final fail-closed authority.
    """
    candidate_kind = _exact_text(value, "candidate_kind")
    schema_binding = _SEED_SCHEMA_BY_POPULATION.get(candidate_kind)
    return schema_binding[0] if schema_binding is not None else candidate_kind


def _wire_numbers(value: object) -> Any:
    """Normalize integral JSON floats before any cross-runtime content hash."""
    if type(value) is float:
        if not math.isfinite(value):
            _fail("RUN_RESULT_INVALID", "runtime JSON contains a non-finite number")
        return int(value) if value.is_integer() else value
    if type(value) is list:
        return [_wire_numbers(item) for item in value]
    if type(value) is dict:
        return {key: _wire_numbers(item) for key, item in value.items()}
    return value


def _detached_json_object(value: object, label: str) -> dict[str, Any]:
    if type(value) is not dict:
        _fail("RUN_RESULT_INVALID", f"{label} must be a plain result object")
    try:
        detached = _wire_numbers(json.loads(canonical_json(value)))
    except (TypeError, ValueError, RecursionError):
        _fail(
            "RUN_RESULT_INVALID",
            f"{label} must be finite detached JSON without runtime capabilities",
        )
    if type(detached) is not dict:  # pragma: no cover - guarded above
        _fail("RUN_RESULT_INVALID", f"{label} did not remain an object")
    return detached


def _candidate_public_output(container_result: Mapping[str, Any]) -> dict[str, Any] | None:
    """Detach one successful candidate-output object from bounded S05 stdout.

    Container lifecycle telemetry is not a scientific metric, and candidate
    stdout is never evaluator authority.  A clean zero-exit execution may
    supply only a finite candidate-output object for a distinct trusted
    evaluator to consume.
    """
    if (
        container_result.get("status") != "EXITED"
        or container_result.get("exit_code") != 0
        or container_result.get("capture_error") is not False
        or container_result.get("stdout_truncated") is not False
        or container_result.get("output_limit_exceeded") is not False
        or type(container_result.get("stdout")) is not str
        or not container_result["stdout"]
    ):
        return None
    try:
        value = json.loads(
            container_result["stdout"],
            object_pairs_hook=_unique_object,
            parse_constant=_reject_json_constant,
        )
    except (ValueError, RecursionError):
        return None
    if type(value) is not dict:
        return None
    return _detached_json_object(value, "candidate public output")


_EVALUATOR_MATERIAL_HASH_FIELDS = (
    ("code", "code_hash"),
    ("metric_contract", "metric_contract_hash"),
    ("data_contract", "data_contract_hash"),
    ("environment", "environment_digest"),
    ("dependency_lock", "dependency_lock_hash"),
    ("policy_bundle", "policy_bundle_hash"),
)


def _resolved_public_evaluator_material_bundle(
    *,
    run_spec: Mapping[str, Any],
    evaluator_bundle: Mapping[str, Any],
    evaluator_materials: Mapping[str, bytes],
    forbidden_material_tokens: tuple[str, ...],
    forbidden_material_hashes: tuple[str, ...],
) -> dict[str, Any]:
    """Bind every public evaluator digest to its exact configured bytes."""

    try:
        concealed_guard = _concealed_material_guard(
            forbidden_material_tokens=forbidden_material_tokens,
            forbidden_material_hashes=forbidden_material_hashes,
        )
    except (ConcealedMaterialViolation, ValueError):
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "holdout concealment handles exceed the bounded qualification budget",
        )
    forbidden_hash_set = frozenset(forbidden_material_hashes)
    refs = _plain_mapping(run_spec["resolved_refs"], "resolved_refs")
    evaluator_reference = _plain_mapping(
        refs["evaluator_bundle"], "resolved_refs.evaluator_bundle"
    )
    public_materials: dict[str, Any] = {
        "run_binding": {
            "evaluator_bundle_content_hash": evaluator_reference["content_hash"],
            "evolution_run_id": run_spec["evolution_run_id"],
            "spec_hash": run_spec["spec_hash"],
        }
    }
    expected_material_names = {"evaluator_code"}
    expected_material_names.update(
        material_name
        for material_name, _bundle_hash_field in _EVALUATOR_MATERIAL_HASH_FIELDS
        if material_name != "code"
    )
    if set(evaluator_materials) != expected_material_names:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "public evaluator material files do not have the required closed shape",
        )
    qualified_material_bytes: dict[str, bytes] = {}
    for material_name, bundle_hash_field in _EVALUATOR_MATERIAL_HASH_FIELDS:
        configured_name = (
            "evaluator_code" if material_name == "code" else material_name
        )
        raw = evaluator_materials.get(configured_name)
        if (
            type(raw) is not bytes
            or not raw
            or sha256_hex(raw) != evaluator_bundle[bundle_hash_field]
        ):
            _fail(
                "ARTIFACT_BYTES_UNBOUND",
                f"public evaluator material {material_name!r} does not match its sealed digest",
            )
        if sha256_hex(raw) in forbidden_hash_set:
            _fail(
                "BACKEND_AUTHORITY_LEAK",
                f"public evaluator material {material_name!r} aliases concealed material",
            )
        qualified_material_bytes[material_name] = raw
        public_materials[material_name] = {
            "bytes_base64": base64.b64encode(raw).decode("ascii"),
            "content_hash": evaluator_bundle[bundle_hash_field],
        }
    try:
        _assert_no_hidden_material(
            qualified_material_bytes,
            path="public evaluator material bytes",
            guard=concealed_guard,
        )
    except ConcealedMaterialViolation:
        _fail(
            "BACKEND_AUTHORITY_LEAK",
            "public evaluator material contains concealed material",
        )
    public_materials["code"]["logical_id"] = evaluator_bundle["code_artifact_id"]
    public_materials["qualification_report"] = {
        "logical_id": evaluator_bundle["qualification_report_id"],
    }
    return build_public_evaluator_material_bundle(
        evaluator_bundle=evaluator_bundle,
        public_materials=public_materials,
        forbidden_material_tokens=forbidden_material_tokens,
        forbidden_material_hashes=forbidden_material_hashes,
    )


def _content_bound_artifact(
    *, prefix: str, artifact_type: str, value: Mapping[str, Any]
) -> dict[str, Any]:
    detached = _detached_json_object(value, artifact_type)
    content_hash = sha256_hex(canonical_json(detached))
    return {
        "artifact_id": f"{prefix}-{content_hash[len('sha256:') :]}",
        "artifact_type": artifact_type,
        "content_hash": content_hash,
        "value": detached,
    }


def _stage_evaluation_result(
    *,
    run_spec: Mapping[str, Any],
    candidate_id: str,
    hidden_kind: str,
    verifier_request: Mapping[str, Any],
    verifier_result: Mapping[str, Any] | None,
    status: str,
    occurred_at: str,
) -> dict[str, Any]:
    metric_values = {
        "binding_hash": sha256_hex(
            canonical_json(
                {
                    field: verifier_request[field]
                    for field in _VERIFIER_BINDING_FIELDS
                }
            )
        ),
        "verifier_result_hash": (
            None
            if verifier_result is None
            else sha256_hex(canonical_json(verifier_result))
        ),
    }
    body = {
        "cascade_plan_id": "VCP-"
        + sha256_hex(
            canonical_json(
                {
                    "evolution_run_id": run_spec["evolution_run_id"],
                    "hidden_kind": hidden_kind,
                }
            )
        )[len("sha256:") :],
        "candidate_id": candidate_id,
        "stage_id": f"hidden_{hidden_kind}",
        "status": status,
        "metric_values": metric_values,
        "uncertainty_summary": (
            "Sealed hidden verifier completed for the exact public candidate binding."
            if status in {WireToken.PASS.value, WireToken.FAIL.value}
            else "Sealed hidden verification was unavailable; no hidden score was inferred."
        ),
        "artifact_ids": [
            verifier_request["candidate_artifact_id"],
            verifier_request["candidate_output_artifact_id"],
            verifier_request["public_evaluation_artifact_id"],
            verifier_request["fitness_vector_id"],
        ],
        "effect_receipt_ids": [],
        "started_at": occurred_at,
        "completed_at": occurred_at,
    }
    result = {
        "stage_result_id": "SER-"
        + sha256_hex(canonical_json(body))[len("sha256:") :],
        **body,
        "result_hash": "",
    }
    result["result_hash"] = hash_excluding(result, "result_hash")
    try:
        validate_artifact("stage-evaluation-result", result)
    except ContractViolation:
        _fail("RUN_RESULT_INVALID", "hidden StageEvaluationResult is invalid")
    return result


def _contains_concealed_material(value: object, guard: Any) -> bool:
    try:
        _assert_no_hidden_material(
            value,
            guard=guard,
            reject_forbidden_keys=False,
        )
    except ConcealedMaterialViolation:
        return True
    return False


def _assert_container_result_concealment_free(
    value: object,
    *,
    guard: Any,
) -> None:
    try:
        _assert_no_hidden_material(
            value,
            path="candidate container result",
            guard=guard,
            reject_forbidden_keys=False,
        )
    except ConcealedMaterialViolation:
        _fail(
            "BACKEND_AUTHORITY_LEAK",
            "candidate container result contains concealed evaluation material",
        )


def _assert_runtime_public_material_concealment_free(
    value: object,
    *,
    label: str,
    guard: Any,
) -> None:
    """Reject literal or encoded sealed material before it can be checkpointed."""

    try:
        _assert_no_hidden_material(
            value,
            path=label,
            guard=guard,
            reject_forbidden_keys=False,
        )
    except ConcealedMaterialViolation:
        _fail(
            "BACKEND_AUTHORITY_LEAK",
            f"{label} contains concealed evaluation material",
        )


def _candidate_validation_ceiling(
    *,
    candidate_id: str,
    public_result: Mapping[str, Any],
    hidden_passed: bool,
) -> tuple[str, bool]:
    evaluations = public_result.get("evaluations")
    vectors = public_result.get("fitness_vectors")
    dossiers = public_result.get("candidate_dossiers")
    evaluation = (
        evaluations.get(candidate_id)
        if type(evaluations) is dict
        else None
    )
    vector = vectors.get(candidate_id) if type(vectors) is dict else None
    candidate = next(
        (
            item
            for item in dossiers
            if type(item) is dict and item.get("candidate_id") == candidate_id
        ),
        None,
    ) if type(dossiers) is list else None
    hard_gate_passed = (
        type(vector) is dict
        and vector.get("candidate_id") == candidate_id
        and vector.get("hard_gate_status") == WireToken.PASS.value
        and vector.get("hard_gate_failures") == []
    )
    simulation_passed = (
        type(evaluation) is dict
        and evaluation.get("status") == WireToken.PASS.value
        and evaluation.get("execution_kind") == WireToken.LOWER_SIMULATION.value
        and hard_gate_passed
    )
    literature_grounded = (
        type(candidate) is dict
        and candidate_is_literature_grounded(candidate, vector)
    )
    if literature_grounded and simulation_passed and hidden_passed:
        return WireToken.VALIDATION_SCREENED.value, True
    if literature_grounded:
        return WireToken.LITERATURE_GROUNDED.value, simulation_passed
    return WireToken.INBOX.value, simulation_passed


def _bounded_exact_bytes(value: object, label: str) -> bytes:
    if type(value) is not bytes or not value:
        _fail("ARTIFACT_BYTES_UNBOUND", f"{label} must be non-empty exact bytes")
    if len(value) > MAX_RUNTIME_ARTIFACT_BYTES:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            f"{label} exceeds the bounded runtime artifact size",
            {"maximum_bytes": MAX_RUNTIME_ARTIFACT_BYTES},
        )
    return value


def _load_resolved_materials(
    *,
    run_spec: Mapping[str, Any],
    material_records: object,
) -> dict[str, bytes]:
    """Bind every public resolved reference to its exact D03 bytes."""
    if type(material_records) is not list:
        _fail("INPUT_INVALID", "resolved materials must be a plain list")

    refs = _plain_mapping(run_spec["resolved_refs"], "resolved_refs")
    expected_names = set(refs) - _DRIVER_HIDDEN_REFERENCE_NAMES
    if len(material_records) != len(expected_names):
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "resolved material count differs from the sealed RunSpec",
        )

    material_bytes: dict[str, bytes] = {}
    for index, candidate in enumerate(material_records):
        record = _exact_fields(
            candidate,
            _RESOLVED_MATERIAL_FIELDS,
            f"resolved_materials[{index}]",
        )
        name = _exact_text(
            record["reference_name"],
            f"resolved_materials[{index}].reference_name",
        )
        content_hash = _exact_text(
            record["content_hash"],
            f"resolved_materials[{index}].content_hash",
        )
        raw_bytes = _bounded_exact_bytes(
            record["bytes"], f"resolved material {name!r}"
        )
        if name in material_bytes or name not in expected_names:
            _fail(
                "ARTIFACT_BYTES_UNBOUND",
                "resolved materials do not exactly match the sealed references",
            )
        expected_hash = refs[name]["content_hash"]
        if content_hash != expected_hash or sha256_hex(raw_bytes) != expected_hash:
            _fail(
                "ARTIFACT_BYTES_UNBOUND",
                f"resolved material {name!r} differs from its D03 content hash",
            )
        material_bytes[name] = raw_bytes

    if set(material_bytes) != expected_names:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "resolved materials do not close over the sealed RunSpec references",
        )
    return {name: material_bytes[name] for name in sorted(material_bytes)}


def _load_seed_genomes(
    *,
    run_spec: Mapping[str, Any],
    resolved_materials: Mapping[str, bytes],
    seed_artifacts: object,
) -> list[dict[str, Any]]:
    """Resolve D03 seed IDs into uniquely typed canonical genome documents."""
    unsupported_populations = set(run_spec["population_types"]) - set(
        _SEED_SCHEMA_BY_POPULATION
    )
    if unsupported_populations:
        _fail(
            "RUN_EXECUTOR_UNAVAILABLE",
            "the installed driver has no canonical genome schema for every population",
            {"unsupported_population_types": sorted(unsupported_populations)},
        )

    base_run_spec = _parse_artifact_object(
        resolved_materials["base_run_spec"], "base RunSpec"
    )
    try:
        validate_artifact("run-spec", base_run_spec)
    except ContractViolation as error:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "base RunSpec bytes do not satisfy the canonical RunSpec schema",
            {"schema_errors": list(error.errors)},
        )
    if base_run_spec.get("run_id") != run_spec["base_run_spec_id"]:
        _fail(
            "RUN_BINDING_INVALID",
            "base RunSpec identity differs from EvolutionRunSpec.base_run_spec_id",
        )

    expected_ids = list(run_spec["seed_genome_ids"])
    base_input_ids = set(base_run_spec["input_artifact_ids"])
    if not set(expected_ids).issubset(base_input_ids):
        _fail(
            "RUN_BINDING_INVALID",
            "one or more seed genomes are not inputs of the sealed base RunSpec",
        )
    if type(seed_artifacts) is not list or len(seed_artifacts) != len(expected_ids):
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "seed artifact count differs from EvolutionRunSpec.seed_genome_ids",
        )

    allowed_schemas = [
        (population_type, *_SEED_SCHEMA_BY_POPULATION[population_type])
        for population_type in run_spec["population_types"]
    ]
    loaded: dict[str, dict[str, Any]] = {}
    for index, candidate in enumerate(seed_artifacts):
        record = _exact_fields(
            candidate,
            _SEED_ARTIFACT_FIELDS,
            f"seed_artifacts[{index}]",
        )
        artifact_id = _exact_text(
            record["artifact_id"], f"seed_artifacts[{index}].artifact_id"
        )
        content_hash = _exact_text(
            record["content_hash"], f"seed_artifacts[{index}].content_hash"
        )
        raw_bytes = _bounded_exact_bytes(
            record["bytes"], f"seed artifact {artifact_id!r}"
        )
        manifest = _plain_mapping(
            record["manifest"], f"seed_artifacts[{index}].manifest"
        )
        try:
            validate_artifact("artifact-manifest", manifest)
        except ContractViolation as error:
            _fail(
                "ARTIFACT_BYTES_UNBOUND",
                f"seed artifact {artifact_id!r} has an invalid D03 manifest",
                {"schema_errors": list(error.errors)},
            )
        if (
            artifact_id in loaded
            or artifact_id not in expected_ids
            or manifest.get("artifact_id") != artifact_id
            or manifest.get("content_hash") != content_hash
            or manifest.get("byte_size") != len(raw_bytes)
            or manifest.get("integrity_status") != WireToken.LOWER_VERIFIED.value
            or not is_schema_digest(content_hash)
            or sha256_hex(raw_bytes) != content_hash
        ):
            _fail(
                "ARTIFACT_BYTES_UNBOUND",
                f"seed artifact {artifact_id!r} differs from its D03 registration",
            )

        genome = _parse_artifact_object(raw_bytes, f"seed genome {artifact_id!r}")
        matches: list[tuple[str, str]] = []
        for population_type, schema_name, identity_field in allowed_schemas:
            try:
                validate_artifact(schema_name, genome)
            except ContractViolation:
                continue
            if genome.get(identity_field) == artifact_id:
                matches.append((population_type, schema_name))
        if len(matches) != 1:
            _fail(
                "ARTIFACT_BYTES_UNBOUND",
                f"seed artifact {artifact_id!r} does not resolve to one population schema",
            )
        loaded[artifact_id] = {
            "artifact_id": artifact_id,
            "content_hash": content_hash,
            "genome": deepcopy(genome),
            "population_type": matches[0][0],
        }

    if set(loaded) != set(expected_ids):
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "seed artifacts do not exactly match EvolutionRunSpec.seed_genome_ids",
        )
    return [loaded[artifact_id] for artifact_id in expected_ids]


def load_qualified_run_spec(
    *,
    raw_bytes: bytes,
    expected_content_hash: str,
    expected_run_id: str,
    expected_spec_hash: str,
) -> dict[str, Any]:
    """Rebuild one persisted C03 run from the exact D03 bytes it bound."""
    if type(raw_bytes) is not bytes or not raw_bytes:
        _fail("ARTIFACT_BYTES_UNBOUND", "run spec must be non-empty exact bytes")
    for digest, label in (
        (expected_content_hash, "qualified run-spec content hash"),
        (expected_spec_hash, "qualified run spec hash"),
    ):
        if type(digest) is not str or not is_schema_digest(digest):
            _fail("RUN_BINDING_INVALID", f"{label} is invalid")
    run_id = _exact_text(expected_run_id, "qualified evolution run ID")
    if sha256_hex(raw_bytes) != expected_content_hash:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "EvolutionRunSpec bytes do not match the qualified D03 content hash",
        )
    run_spec = _parse_artifact_object(raw_bytes, "EvolutionRunSpec")
    try:
        validate_artifact("evolution-run-spec", run_spec)
        rebuilt = build_evolution_run_spec(
            base_run_spec_id=run_spec["base_run_spec_id"],
            objective=run_spec["objective"],
            population_types=run_spec["population_types"],
            seed_genome_ids=run_spec["seed_genome_ids"],
            evaluator_bundle_id=run_spec["evaluator_bundle_id"],
            holdout_manifest_id=run_spec["holdout_manifest_id"],
            operator_registry_version=run_spec["operator_registry_version"],
            max_generations=run_spec["max_generations"],
            max_candidates=run_spec["max_candidates"],
            budget_envelope_id=run_spec["budget_envelope_id"],
            selection_policy=run_spec["selection_policy"],
            stop_policy=run_spec["stop_policy"],
            random_seed=run_spec["random_seed"],
            external_backend_enabled=run_spec["external_backend_enabled"],
            resolved_refs=run_spec["resolved_refs"],
            evolution_run_id=run_spec["evolution_run_id"],
        )
    except (ContractViolation, KeyError, TypeError, ValueError):
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "EvolutionRunSpec does not rebuild through the canonical C03 authority",
        )
    if contract_canonical_json(rebuilt) != contract_canonical_json(run_spec):
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "EvolutionRunSpec differs from its canonical C03 rebuild",
        )
    if (
        run_spec.get("evolution_run_id") != run_id
        or run_spec.get("spec_hash") != expected_spec_hash
    ):
        _fail(
            "RUN_BINDING_INVALID",
            "EvolutionRunSpec identity differs from the persisted qualification",
        )
    return deepcopy(run_spec)


def load_evaluator_bundle(
    *,
    raw_bytes: bytes,
    expected_content_hash: str,
    expected_evaluator_id: str,
) -> dict[str, Any]:
    """Resolve one evaluator through all four immutable identity checks."""
    if type(raw_bytes) is not bytes or not raw_bytes:
        _fail("ARTIFACT_BYTES_UNBOUND", "evaluator bundle must be non-empty exact bytes")
    if type(expected_content_hash) is not str or not is_schema_digest(
        expected_content_hash
    ):
        _fail("ARTIFACT_BYTES_UNBOUND", "qualified evaluator content hash is invalid")
    if type(expected_evaluator_id) is not str or not expected_evaluator_id:
        _fail("RUN_BINDING_INVALID", "qualified evaluator logical ID is missing")
    if sha256_hex(raw_bytes) != expected_content_hash:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "evaluator bytes do not match the qualified D03 content hash",
            {"expected_content_hash": expected_content_hash},
        )
    bundle = _parse_artifact_object(raw_bytes, "evaluator bundle")
    try:
        validate_artifact("evaluator-bundle", bundle)
    except ContractViolation as error:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "evaluator bytes do not satisfy the canonical EvaluatorBundle schema",
            {"schema_errors": list(error.errors)},
        )
    expected_self_hash = contract_hash_excluding(bundle, "bundle_hash")
    if bundle.get("bundle_hash") != expected_self_hash:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "EvaluatorBundle.bundle_hash does not re-derive from parsed content",
            {
                "recorded": bundle.get("bundle_hash"),
                "recomputed": expected_self_hash,
            },
        )
    if bundle.get("evaluator_id") != expected_evaluator_id:
        _fail(
            "RUN_BINDING_INVALID",
            "the evaluator logical ID differs from the qualified run binding",
            {
                "expected_evaluator_id": expected_evaluator_id,
                "observed_evaluator_id": bundle.get("evaluator_id"),
            },
        )
    return deepcopy(bundle)


def _qualified_inputs(
    *,
    persisted_run_id: str,
    authenticated_execution_context: Mapping[str, Any],
    qualified_binding: Mapping[str, Any],
    run_spec_bytes: bytes,
    evaluator_bundle_bytes: bytes,
    holdout_manifest_bytes: bytes,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    run_id = _exact_text(persisted_run_id, "persisted_run_id")
    authentication = _exact_fields(
        authenticated_execution_context,
        _AUTHENTICATION_FIELDS,
        "authenticated_execution_context",
    )
    binding_source = _plain_mapping(qualified_binding, "qualified_binding")
    binding = {key: binding_source.get(key) for key in _BINDING_FIELDS}
    if any(key not in binding_source for key in _BINDING_FIELDS):
        _fail("RUN_BINDING_INVALID", "qualified binding is missing runtime identity")

    for key in _AUTHENTICATION_FIELDS:
        _exact_text(authentication[key], f"authenticated_execution_context.{key}")
    if (
        authentication[WireToken.LOWER_CAPABILITY.value] != INSTALLED_EXECUTION_CAPABILITY
        or authentication["principal_id"] != INSTALLED_SERVICE_PRINCIPAL_ID
        or authentication["principal_type"] != INSTALLED_SERVICE_PRINCIPAL_TYPE
        or authentication["workspace_id"] != binding["workspace_id"]
    ):
        _fail(
            "RUN_BINDING_INVALID",
            "installed execution authority does not match the qualified workspace",
        )
    if binding["evolution_run_id"] != run_id:
        _fail(
            "RUN_BINDING_INVALID",
            "requested run ID differs from the persisted qualification binding",
        )

    run_spec = load_qualified_run_spec(
        raw_bytes=run_spec_bytes,
        expected_content_hash=binding["run_spec_content_hash"],
        expected_run_id=run_id,
        expected_spec_hash=binding["spec_hash"],
    )
    refs = run_spec["resolved_refs"]
    expected_bindings = (
        (
            binding["evaluator_bundle_content_hash"],
            refs["evaluator_bundle"]["content_hash"],
        ),
        (binding["evaluator_bundle_id"], run_spec["evaluator_bundle_id"]),
        (
            binding["holdout_manifest_content_hash"],
            refs["holdout_manifest"]["content_hash"],
        ),
        (binding["holdout_manifest_id"], run_spec["holdout_manifest_id"]),
    )
    if any(left != right for left, right in expected_bindings):
        _fail(
            "RUN_BINDING_INVALID",
            "persisted qualification and EvolutionRunSpec D03 bindings differ",
        )
    evaluator_bundle = load_evaluator_bundle(
        raw_bytes=evaluator_bundle_bytes,
        expected_content_hash=binding["evaluator_bundle_content_hash"],
        expected_evaluator_id=binding["evaluator_bundle_id"],
    )
    try:
        holdout_manifest = load_holdout_manifest(
            raw_bytes=holdout_manifest_bytes,
            expected_content_hash=binding["holdout_manifest_content_hash"],
            expected_holdout_id=binding["holdout_manifest_id"],
        )
    except HoldoutResolutionRefused:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "holdout manifest bytes do not satisfy the qualified Q05 binding",
        )
    if evaluator_bundle.get("holdout_manifest_id") != binding["holdout_manifest_id"]:
        _fail(
            "RUN_BINDING_INVALID",
            "qualified evaluator bundle names another holdout manifest",
        )
    return run_spec, evaluator_bundle, holdout_manifest


def execute_qualified_run(
    *,
    persisted_run_id: str,
    authenticated_execution_context: Mapping[str, Any],
    qualified_binding: Mapping[str, Any],
    run_spec_bytes: bytes,
    evaluator_bundle_bytes: bytes,
    holdout_manifest_bytes: bytes,
    resolved_materials: list[Mapping[str, Any]],
    seed_artifacts: list[Mapping[str, Any]],
    drive_run: Callable[..., Mapping[str, Any]],
    execute_candidate_container: Callable[..., Mapping[str, Any]] | None,
    evaluate_hidden_operation: Callable[[Mapping[str, Any]], Mapping[str, Any]] | None,
    evaluate_public_operation: Callable[[Mapping[str, Any]], Mapping[str, Any]] | None = None,
    public_evaluator_materials: Mapping[str, bytes] | None = None,
    admit_candidate: Callable[[Mapping[str, Any]], Mapping[str, Any]] | None = None,
    generation_limit: int | None = None,
    resume_state: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Execute one persisted run without leaking evaluator or holdout authority.

    The injected driver controls the search algorithm but receives neither the
    hidden manifest nor its resolver. Candidate execution is qualified through
    S05 immediately before the trusted outer container port is called. That
    port must already be bound to the run's execution authority and receives
    the qualification as a non-driver-controlled argument. Hidden material is
    authorized, resolved and consumed only inside one Kernel-composed Q05
    operation. T05 receives no resolver, verifier, hidden bytes, or reusable
    holdout authority.
    """
    if not callable(drive_run):
        _fail("RUN_EXECUTOR_UNAVAILABLE", "evolution driver is not bound")
    if admit_candidate is not None and not callable(admit_candidate):
        _fail("RUN_EXECUTOR_UNAVAILABLE", "candidate admission port is invalid")
    if not callable(evaluate_public_operation):
        _fail("RUN_EXECUTOR_UNAVAILABLE", "trusted public evaluator is not bound")
    if type(public_evaluator_materials) is not dict:
        _fail(
            "RUN_EXECUTOR_UNAVAILABLE",
            "trusted public evaluator material bytes are not bound",
        )
    if evaluate_hidden_operation is not None and not callable(
        evaluate_hidden_operation
    ):
        _fail("RUN_EXECUTOR_UNAVAILABLE", "atomic hidden evaluator is invalid")
    if execute_candidate_container is not None and not callable(
        execute_candidate_container
    ):
        _fail("RUN_EXECUTOR_UNAVAILABLE", "candidate container executor is invalid")
    if generation_limit is not None and (
        type(generation_limit) is not int or generation_limit <= 0
    ):
        _fail("INPUT_INVALID", "generation_limit must be a positive integer")

    run_spec, evaluator_bundle, holdout_manifest = _qualified_inputs(
        persisted_run_id=persisted_run_id,
        authenticated_execution_context=authenticated_execution_context,
        qualified_binding=qualified_binding,
        run_spec_bytes=run_spec_bytes,
        evaluator_bundle_bytes=evaluator_bundle_bytes,
        holdout_manifest_bytes=holdout_manifest_bytes,
    )
    resolved_material_bytes = _load_resolved_materials(
        run_spec=run_spec,
        material_records=resolved_materials,
    )
    research_snapshot_bytes = resolved_material_bytes.get(
        "corpus_evidence_snapshot"
    )
    if research_snapshot_bytes is None:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "qualified run has no paper-curation research snapshot",
        )
    research_snapshot = _parse_artifact_object(
        research_snapshot_bytes, "paper-curation research snapshot"
    )
    hidden_descriptor = research_snapshot.get("hidden_evaluation_descriptor")
    hidden_kind = (
        hidden_descriptor.get("kind")
        if type(hidden_descriptor) is dict
        else None
    )
    if hidden_kind not in {"publication_cutoff", "simulation_validation"}:
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "research snapshot has no supported sealed hidden-evaluation kind",
        )
    seed_genomes = _load_seed_genomes(
        run_spec=run_spec,
        resolved_materials=resolved_material_bytes,
        seed_artifacts=seed_artifacts,
    )
    firewall = VerifierFirewall(
        deepcopy(evaluator_bundle),
        deepcopy(holdout_manifest),
        holdout_read_principal_ids=(INSTALLED_VERIFIER_PRINCIPAL_ID,),
    )
    concealed_tokens = tuple(
        handle
        for field in (
            "hidden_partition_handles",
            "ood_partition_handles",
            "adversarial_partition_handles",
        )
        for handle in holdout_manifest[field]
    )
    try:
        runtime_concealment_guard = _concealed_material_guard(
            forbidden_material_tokens=concealed_tokens,
            forbidden_material_hashes=tuple(holdout_manifest["content_hashes"]),
        )
    except (ConcealedMaterialViolation, ValueError):
        _fail(
            "ARTIFACT_BYTES_UNBOUND",
            "holdout concealment handles exceed the bounded qualification budget",
        )
    _assert_runtime_public_material_concealment_free(
        research_snapshot,
        label="paper-curation public research snapshot",
        guard=runtime_concealment_guard,
    )
    public_evaluator_material_bundle = _resolved_public_evaluator_material_bundle(
        run_spec=run_spec,
        evaluator_bundle=evaluator_bundle,
        evaluator_materials=public_evaluator_materials,
        forbidden_material_tokens=concealed_tokens,
        forbidden_material_hashes=tuple(holdout_manifest["content_hashes"]),
    )

    def execute_candidate(request: Mapping[str, Any]) -> dict[str, Any]:
        if execute_candidate_container is None:
            _fail(
                "RUN_EXECUTOR_UNAVAILABLE",
                "an executable candidate has no run-scoped container executor",
            )
        invocation = _exact_fields(
            request, _CANDIDATE_EXECUTION_FIELDS, "candidate execution request"
        )
        target_manifest = _plain_mapping(
            invocation["target_manifest"], "candidate target_manifest"
        )
        candidate_id = _exact_text(invocation["candidate_id"], "candidate_id")
        candidate_content_hash = _exact_text(
            invocation["candidate_content_hash"], "candidate_content_hash"
        )
        implementation_source_hash = invocation["implementation_source_hash"]
        source_execution = (
            target_manifest.get("interface_version")
            == SOURCE_EXECUTION_INTERFACE_VERSION
        )
        if (
            not is_schema_digest(candidate_content_hash)
            or (
                implementation_source_hash is not None
                and not is_schema_digest(implementation_source_hash)
            )
            or source_execution != is_schema_digest(implementation_source_hash)
        ):
            _fail(
                "RUN_BINDING_INVALID",
                "candidate execution is not bound to exact admitted bytes",
            )
        budget_envelope = _plain_mapping(
            invocation["budget_envelope"], "candidate budget_envelope"
        )
        container_request = _exact_fields(
            invocation["container_request"],
            _CONTAINER_REQUEST_FIELDS,
            "candidate container request",
        )
        qualification = qualify_candidate_execution(
            candidate_kind=_candidate_schema_kind_for_s05(
                invocation["candidate_kind"]
            ),
            target_manifest=deepcopy(target_manifest),
            budget_envelope=deepcopy(budget_envelope),
            effect_receipt_channel_id=_exact_text(
                invocation["effect_receipt_channel_id"],
                "effect_receipt_channel_id",
            ),
            firewall=firewall,
            qualification_id=_exact_text(
                invocation["qualification_id"], "qualification_id"
            ),
        )
        try:
            observed = execute_candidate_container(
                execution_qualification=deepcopy(qualification),
                expected_evaluator_bundle_hash=evaluator_bundle["bundle_hash"],
                expected_evaluator_bundle_id=evaluator_bundle["evaluator_id"],
                expected_holdout_manifest_id=holdout_manifest["holdout_id"],
                expected_target_id=qualification["target_id"],
                expected_candidate_content_hash=candidate_content_hash,
                expected_implementation_source=source_execution,
                expected_implementation_source_hash=implementation_source_hash,
                **deepcopy(container_request),
            )
        except BaseException:
            _fail(
                "RUN_EXECUTOR_UNAVAILABLE",
                "S05-qualified candidate container execution failed closed",
            )
        container_result = _detached_json_object(
            observed, "candidate container result"
        )
        _assert_container_result_concealment_free(
            container_result,
            guard=runtime_concealment_guard,
        )
        candidate_output = _candidate_public_output(container_result)
        response: dict[str, Any] = {
            "execution_qualification": deepcopy(qualification),
            "container_result": container_result,
            "public_evaluation_status": WireToken.FAIL.value,
            "raw_evaluator_output": None,
        }
        if candidate_output is None:
            response["public_evaluation_error"] = (
                "candidate execution produced no complete public output object"
            )
            return response

        candidate_output_value = {
            "artifact_type": "candidate_public_output",
            "candidate_artifact_id": container_request["candidate_artifact_id"],
            "candidate_content_hash": candidate_content_hash,
            "candidate_id": candidate_id,
            "output": candidate_output,
        }
        candidate_output_artifact = _content_bound_artifact(
            prefix="COUT",
            artifact_type="candidate_public_output",
            value=candidate_output_value,
        )
        response["candidate_output_artifact"] = candidate_output_artifact
        if evaluate_public_operation is None:
            response["public_evaluation_status"] = WireToken.BLOCKED.value
            response["public_evaluation_error"] = (
                "hash-pinned public evaluator runtime is unavailable"
            )
            return response
        try:
            public_evaluation = evaluate_public_candidate(
                candidate_id=candidate_id,
                candidate_artifact_id=container_request["candidate_artifact_id"],
                candidate_output=candidate_output,
                evaluator_bundle=evaluator_bundle,
                evaluator_material_bundle=public_evaluator_material_bundle,
                evaluate=evaluate_public_operation,
                forbidden_material_tokens=concealed_tokens,
                forbidden_material_hashes=tuple(holdout_manifest["content_hashes"]),
            )
        except AdapterGateError:
            raise
        except BaseException:
            response["public_evaluation_status"] = WireToken.BLOCKED.value
            response["public_evaluation_error"] = (
                "trusted public evaluator refused or failed the candidate-bound request"
            )
            return response
        public_evaluation_artifact = _content_bound_artifact(
            prefix="PEVAL",
            artifact_type="public_evaluation",
            value=public_evaluation,
        )
        response.update(
            {
                "public_evaluation_status": WireToken.PASS.value,
                "public_evaluation": public_evaluation,
                "public_evaluation_artifact": public_evaluation_artifact,
                "raw_evaluator_output": deepcopy(
                    public_evaluation["raw_evaluator_output"]
                ),
            }
        )
        return response

    def evaluate_literature_candidate(
        request: Mapping[str, Any],
    ) -> dict[str, Any]:
        """Evaluate a source-bound proposal through the same trusted evaluator.

        Literature candidates do not need an S05 container, but they also may
        not manufacture a FitnessVector inside the evolution driver.  This
        closure is therefore the only literature scoring boundary and uses the
        exact evaluator program/material binding used after executable runs.
        """

        invocation = _exact_fields(
            request,
            _LITERATURE_EVALUATION_FIELDS,
            "literature public evaluation request",
        )
        candidate_id = _exact_text(invocation["candidate_id"], "candidate_id")
        candidate_artifact_id = _exact_text(
            invocation["candidate_artifact_id"], "candidate_artifact_id"
        )
        candidate_output = _detached_json_object(
            invocation["candidate_output"], "literature candidate output"
        )
        candidate_output_value = {
            "artifact_type": "candidate_public_output",
            "candidate_artifact_id": candidate_artifact_id,
            "candidate_id": candidate_id,
            "output": candidate_output,
        }
        candidate_output_artifact = _content_bound_artifact(
            prefix="COUT",
            artifact_type="candidate_public_output",
            value=candidate_output_value,
        )
        response: dict[str, Any] = {
            "candidate_output_artifact": candidate_output_artifact,
            "public_evaluation_status": WireToken.BLOCKED.value,
            "raw_evaluator_output": None,
        }
        if evaluate_public_operation is None:
            response["public_evaluation_error"] = (
                "hash-pinned public evaluator runtime is unavailable"
            )
            return response
        try:
            public_evaluation = evaluate_public_candidate(
                candidate_id=candidate_id,
                candidate_artifact_id=candidate_artifact_id,
                candidate_output=candidate_output,
                evaluator_bundle=evaluator_bundle,
                evaluator_material_bundle=public_evaluator_material_bundle,
                evaluate=evaluate_public_operation,
                forbidden_material_tokens=concealed_tokens,
                forbidden_material_hashes=tuple(holdout_manifest["content_hashes"]),
            )
        except AdapterGateError:
            raise
        except BaseException:
            response["public_evaluation_error"] = (
                "trusted public evaluator refused or failed the literature request"
            )
            return response
        public_evaluation_artifact = _content_bound_artifact(
            prefix="PEVAL",
            artifact_type="public_evaluation",
            value=public_evaluation,
        )
        response.update(
            {
                "public_evaluation_status": WireToken.PASS.value,
                "public_evaluation": public_evaluation,
                "public_evaluation_artifact": public_evaluation_artifact,
                "raw_evaluator_output": deepcopy(
                    public_evaluation["raw_evaluator_output"]
                ),
            }
        )
        return response

    def hidden_unavailable_during_search(
        _request: Mapping[str, Any],
    ) -> dict[str, Any]:
        _fail(
            "RUN_EXECUTOR_UNAVAILABLE",
            "hidden evaluation is unavailable during candidate search",
        )

    def admit_candidate_run_scoped(
        request: Mapping[str, Any],
    ) -> Mapping[str, Any]:
        try:
            observed = admit_candidate(deepcopy(dict(request)))
        except AdapterGateError:
            raise
        except BaseException:
            _fail(
                "RUN_EXECUTOR_UNAVAILABLE",
                "candidate admission journal failed closed",
            )
        if type(observed) is not dict:
            _fail(
                "RUN_RESULT_INVALID",
                "candidate admission returned no detached record",
            )
        return deepcopy(observed)

    driver_run_spec = deepcopy(run_spec)
    del driver_run_spec["resolved_refs"]["holdout_manifest"]
    driver_invocation: dict[str, Any] = {
        "run_spec": driver_run_spec,
        "evaluator_bundle": deepcopy(evaluator_bundle),
        "resolved_materials": deepcopy(resolved_material_bytes),
        "evaluator_materials": deepcopy(dict(public_evaluator_materials)),
        "seed_genomes": deepcopy(seed_genomes),
        "execute_candidate": execute_candidate,
        "evaluate_literature": evaluate_literature_candidate,
        "evaluate_hidden": hidden_unavailable_during_search,
        "forbidden_material_tokens": concealed_tokens,
        "forbidden_material_hashes": tuple(holdout_manifest["content_hashes"]),
        "admit_candidate": (
            admit_candidate_run_scoped if callable(admit_candidate) else None
        ),
        "resume_state": deepcopy(dict(resume_state or {})),
    }
    if generation_limit is not None:
        driver_invocation["generation_limit"] = generation_limit
    try:
        result = drive_run(**driver_invocation)
    except AdapterGateError:
        raise
    except BaseException:
        _fail("RUN_EXECUTOR_UNAVAILABLE", "evolution driver failed closed")
    detached = _detached_json_object(result, "evolution run result")
    if (
        detached.get("evolution_run_id") != run_spec["evolution_run_id"]
        or detached.get("spec_hash") != run_spec["spec_hash"]
    ):
        _fail(
            "RUN_RESULT_INVALID",
            "evolution result is not bound to the qualified run and spec hash",
        )
    _assert_runtime_public_material_concealment_free(
        detached,
        label="evolution public result",
        guard=runtime_concealment_guard,
    )
    terminal_shortlist = detached.pop("terminal_public_shortlist", None)
    if terminal_shortlist is not None:
        if (
            detached.get("status") != WireToken.COMPLETED.value
            or type(detached.get("stop_certificate")) is not dict
            or type(terminal_shortlist) is not list
        ):
            _fail(
                "RUN_RESULT_INVALID",
                "hidden verification requires a terminal completed public shortlist",
            )
        pareto_ids = detached.get("pareto_candidate_ids")
        if type(pareto_ids) is not list or any(
            type(candidate_id) is not str or not candidate_id
            for candidate_id in pareto_ids
        ):
            _fail("RUN_RESULT_INVALID", "public Pareto shortlist is invalid")
        pareto_set = set(pareto_ids)
        evaluations = detached.get("evaluations")
        vectors = detached.get("fitness_vectors")
        dossiers = detached.get("candidate_dossiers")
        if (
            type(evaluations) is not dict
            or type(vectors) is not dict
            or type(dossiers) is not list
        ):
            _fail(
                "RUN_RESULT_INVALID",
                "terminal verification has no candidate-bound public results",
            )
        candidate_by_id: dict[str, dict[str, Any]] = {}
        for dossier in dossiers:
            if type(dossier) is not dict:
                _fail("RUN_RESULT_INVALID", "candidate dossier is not an object")
            dossier_id = dossier.get("candidate_id")
            if (
                type(dossier_id) is not str
                or not dossier_id
                or dossier_id in candidate_by_id
            ):
                _fail("RUN_RESULT_INVALID", "candidate dossier identities are invalid")
            candidate_by_id[dossier_id] = dossier
        expected_hidden_ids = {
            candidate_id
            for candidate_id in pareto_set
            if type(evaluations.get(candidate_id)) is dict
            and evaluations[candidate_id].get("status") == WireToken.PASS.value
            and _candidate_validation_ceiling(
                candidate_id=candidate_id,
                public_result=detached,
                hidden_passed=True,
            )[0]
            != WireToken.INBOX.value
            and (
                (
                    hidden_kind == "simulation_validation"
                    and evaluations[candidate_id].get("execution_kind")
                    == WireToken.LOWER_SIMULATION.value
                )
                or (
                    hidden_kind == "publication_cutoff"
                    and evaluations[candidate_id].get("execution_kind")
                    == "literature_structural_evaluation"
                )
            )
        }
        checkpoint = detached.get("checkpoint")
        occurred_at = (
            checkpoint.get("created_at") if type(checkpoint) is dict else None
        )
        if type(occurred_at) is not str or not occurred_at:
            _fail("RUN_RESULT_INVALID", "terminal checkpoint timestamp is absent")
        concealed_handles = tuple(
            handle
            for field in (
                "hidden_partition_handles",
                "ood_partition_handles",
                "adversarial_partition_handles",
            )
            for handle in holdout_manifest[field]
        )
        concealed_text_guard = _concealed_material_guard(
            forbidden_material_tokens=concealed_handles,
            forbidden_material_hashes=tuple(holdout_manifest["content_hashes"]),
        )
        requested_ids: set[str] = set()
        hidden_evaluations: list[dict[str, Any]] = []
        hidden_ceilings: dict[str, str] = {}
        blocked = False
        for index, raw_entry in enumerate(terminal_shortlist):
            entry = _exact_fields(
                raw_entry,
                _TERMINAL_SHORTLIST_FIELDS,
                f"terminal_public_shortlist[{index}]",
            )
            candidate_id = _exact_text(
                entry["candidate_id"],
                f"terminal_public_shortlist[{index}].candidate_id",
            )
            verifier_request = _plain_mapping(
                entry["verifier_request"],
                f"terminal_public_shortlist[{index}].verifier_request",
            )
            detached_request = _detached_json_object(
                verifier_request,
                f"terminal_public_shortlist[{index}].verifier_request",
            )
            if (
                candidate_id in requested_ids
                or candidate_id not in expected_hidden_ids
                or set(detached_request) != _VERIFIER_REQUEST_FIELDS
                or _contains_concealed_material(
                    detached_request,
                    concealed_text_guard,
                )
            ):
                _fail(
                    "RUN_RESULT_INVALID",
                    "terminal hidden-verification requests do not match the sealed hidden lane",
                )
            candidate = candidate_by_id.get(candidate_id)
            evaluation = evaluations.get(candidate_id)
            vector = vectors.get(candidate_id)
            if (
                type(candidate) is not dict
                or type(evaluation) is not dict
                or type(vector) is not dict
                or candidate.get("artifact_id") is None
            ):
                _fail(
                    "RUN_RESULT_INVALID",
                    "terminal verifier request has no exact candidate result",
                )
            output_artifact = evaluation.get("candidate_output_artifact")
            public_artifact = evaluation.get("public_evaluation_artifact")
            if type(output_artifact) is not dict or type(public_artifact) is not dict:
                _fail(
                    "RUN_RESULT_INVALID",
                    "terminal verifier request has no public result artifacts",
                )
            expected_output = _content_bound_artifact(
                prefix="COUT",
                artifact_type="candidate_public_output",
                value=_plain_mapping(
                    output_artifact.get("value"), "candidate output artifact value"
                ),
            )
            expected_public = _content_bound_artifact(
                prefix="PEVAL",
                artifact_type="public_evaluation",
                value=_plain_mapping(
                    public_artifact.get("value"), "public evaluation artifact value"
                ),
            )
            if output_artifact != expected_output or public_artifact != expected_public:
                _fail(
                    "RUN_RESULT_INVALID",
                    "terminal public result artifacts do not re-derive",
                )
            if (
                output_artifact["value"].get("candidate_id") != candidate_id
                or output_artifact["value"].get("candidate_artifact_id")
                != candidate["artifact_id"]
                or public_artifact["value"].get("candidate_id") != candidate_id
                or public_artifact["value"].get("candidate_artifact_id")
                != candidate["artifact_id"]
            ):
                _fail(
                    "RUN_RESULT_INVALID",
                    "terminal public result artifacts name another candidate",
                )
            public_value = public_artifact["value"]
            public_evaluator_binding = public_value.get("evaluator_binding")
            if type(public_evaluator_binding) is dict:
                public_evaluator_id = public_evaluator_binding.get("evaluator_id")
                public_evaluator_hash = public_evaluator_binding.get("bundle_hash")
            else:
                public_evaluator_id = public_value.get("evaluator_bundle_id")
                public_evaluator_hash = public_value.get("evaluator_bundle_hash")
            if (
                public_evaluator_id != evaluator_bundle["evaluator_id"]
                or public_evaluator_hash != evaluator_bundle["bundle_hash"]
                or public_value.get("candidate_output_hash")
                != sha256_hex(canonical_json(output_artifact["value"].get("output")))
                or public_value.get("public_evaluation_hash")
                != hash_excluding(public_value, "public_evaluation_hash")
            ):
                _fail(
                    "RUN_RESULT_INVALID",
                    "terminal public evaluation does not bind the exact candidate output and evaluator",
                )
            expected_request = {
                "candidate_id": candidate_id,
                "candidate_artifact_id": candidate["artifact_id"],
                "candidate_output_artifact_id": output_artifact["artifact_id"],
                "candidate_output_artifact_hash": output_artifact["content_hash"],
                "public_evaluation_artifact_id": public_artifact["artifact_id"],
                "public_evaluation_artifact_hash": public_artifact["content_hash"],
                "evaluator_bundle_id": evaluator_bundle["evaluator_id"],
                "evaluator_bundle_hash": evaluator_bundle["bundle_hash"],
                "fitness_vector_id": vector.get("fitness_vector_id"),
                "fitness_vector_hash": sha256_hex(canonical_json(vector)),
                "requires_admitted_candidate": evaluation.get("execution_kind")
                != "literature_structural_evaluation",
                "candidate_output_artifact": output_artifact,
                "public_evaluation_artifact": public_artifact,
            }
            if canonical_json(detached_request) != canonical_json(expected_request):
                _fail(
                    "RUN_RESULT_INVALID",
                    "terminal verifier request differs from the public checkpoint result",
                )
            requested_ids.add(candidate_id)
            try:
                if evaluate_hidden_operation is None:
                    raise RuntimeError("hidden evaluator is not bound")
                observed = evaluate_hidden_operation(deepcopy(detached_request))
            except BaseException:
                ceiling, public_simulation_passed = _candidate_validation_ceiling(
                    candidate_id=candidate_id,
                    public_result=detached,
                    hidden_passed=False,
                )
                stage_result = _stage_evaluation_result(
                    run_spec=run_spec,
                    candidate_id=candidate_id,
                    hidden_kind=hidden_kind,
                    verifier_request=detached_request,
                    verifier_result=None,
                    status=WireToken.BLOCKED.value,
                    occurred_at=occurred_at,
                )
                hidden_evaluations.append(
                    {
                        "candidate_id": candidate_id,
                        "error_code": "HIDDEN_EVALUATION_UNAVAILABLE",
                        "hidden_verifier_passed": False,
                        "public_simulation_fitness_passed": public_simulation_passed,
                        "stage_result": stage_result,
                        "status": WireToken.BLOCKED.value,
                    }
                )
                hidden_ceilings[candidate_id] = ceiling
                blocked = True
                continue
            hidden_result = _detached_json_object(
                observed, "hidden evaluation result"
            )
            if _contains_concealed_material(hidden_result, concealed_text_guard):
                _fail(
                    "RUN_RESULT_INVALID",
                    "hidden evaluator result exposed a concealed handle",
                )
            if (
                hidden_result.get("status")
                not in {WireToken.PASS.value, WireToken.FAIL.value, WireToken.BLOCKED.value, WireToken.ERROR.value}
                or any(
                    hidden_result.get(field) != detached_request[field]
                    for field in _VERIFIER_BINDING_FIELDS
                )
            ):
                _fail(
                    "RUN_RESULT_INVALID",
                    "hidden evaluator result is not bound to the exact public candidate",
                )
            hidden_passed = hidden_result.get("status") == WireToken.PASS.value
            ceiling, public_simulation_passed = _candidate_validation_ceiling(
                candidate_id=candidate_id,
                public_result=detached,
                hidden_passed=hidden_passed,
            )
            hidden_status = hidden_result["status"]
            stage_result = _stage_evaluation_result(
                run_spec=run_spec,
                candidate_id=candidate_id,
                hidden_kind=hidden_kind,
                verifier_request=detached_request,
                verifier_result=hidden_result,
                status=hidden_status,
                occurred_at=occurred_at,
            )
            hidden_evaluations.append(
                {
                    "candidate_id": candidate_id,
                    # Raw verifier diagnostics remain inside the verifier
                    # boundary.  Public CLI/checkpoint state gets only the
                    # content hash and coarse scientific status.
                    "hidden_result_hash": sha256_hex(
                        canonical_json(hidden_result)
                    ),
                    "hidden_verifier_passed": hidden_passed,
                    "public_simulation_fitness_passed": public_simulation_passed,
                    "stage_result": stage_result,
                    "status": (
                        WireToken.COMPLETED.value
                        if hidden_status in {WireToken.PASS.value, WireToken.FAIL.value}
                        else WireToken.BLOCKED.value
                    ),
                }
            )
            hidden_ceilings[candidate_id] = ceiling
            if hidden_status in {WireToken.BLOCKED.value, WireToken.ERROR.value}:
                blocked = True
        if requested_ids != expected_hidden_ids:
            _fail(
                "RUN_RESULT_INVALID",
                "terminal hidden-verification requests must exactly cover the sealed hidden lane",
            )
        detached["hidden_evaluations"] = hidden_evaluations
        # Every stored dossier needs an explicit ceiling, including candidates
        # whose public evaluator input was rejected and therefore produced no
        # FitnessVector.  Keying this projection from ``vectors`` made a
        # terminal checkpoint unable to replay its own full population.
        candidate_ids = sorted(candidate_by_id)
        final_ceilings = {
            candidate_id: _candidate_validation_ceiling(
                candidate_id=candidate_id,
                public_result=detached,
                hidden_passed=False,
            )[0]
            for candidate_id in candidate_ids
        }
        final_ceilings.update(hidden_ceilings)
        detached["promotion_ceilings"] = final_ceilings
        # A runtime-wide ceiling would let one candidate's hidden PASS raise a
        # different candidate.  Once Q05 is requested, only the per-candidate
        # projection above is authoritative.
        detached.pop("promotion_ceiling", None)
        if blocked:
            detached["status"] = WireToken.BLOCKED.value
        checkpoint_state = detached.get("checkpoint_state")
        if type(checkpoint_state) is not dict:
            _fail(
                "RUN_RESULT_INVALID",
                "terminal hidden verification requires a persisted checkpoint state",
            )
        checkpoint_state["hidden_evaluations"] = deepcopy(hidden_evaluations)
        checkpoint_state["promotion_ceilings"] = deepcopy(final_ceilings)
        checkpoint_state.pop("promotion_ceiling", None)
        checkpoint_state["post_search_status"] = detached["status"]
        checkpoint_state["state_hash"] = hash_excluding(
            checkpoint_state, "state_hash"
        )
    _assert_runtime_public_material_concealment_free(
        detached,
        label="final evolution public result",
        guard=runtime_concealment_guard,
    )
    return detached


__all__ = [
    "INSTALLED_EXECUTION_CAPABILITY",
    "INSTALLED_SERVICE_PRINCIPAL_ID",
    "INSTALLED_SERVICE_PRINCIPAL_TYPE",
    "MAX_RUNTIME_ARTIFACT_BYTES",
    "execute_qualified_run",
    "load_evaluator_bundle",
    "load_qualified_run_spec",
]
