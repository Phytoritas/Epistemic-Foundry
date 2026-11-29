"""Exact source, material, and process bindings for executable targets."""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

from typing import Any, Mapping

from ...domain.hashing import is_schema_digest, sha256_hex

PROTECTED_ARTIFACT_CLASSES = (
    "equations",
    "units",
    "initial_conditions",
    "evaluator",
)
PROTECTED_SOURCE_CLASSES = (
    "equations",
    "units",
    "initial_conditions",
)
EVALUATOR_MATERIAL_REFERENCE = "evaluator_code"
IMPLEMENTATION_ARTIFACT_PATH = "implementation.py"
IMPLEMENTATION_CONTAINER_PATH = "/candidate/implementation.py"
SOURCE_EXECUTION_INTERFACE_VERSION = "efoundry-admitted-source-v1"
_EXECUTION_TARGET_TYPES = {
    WireToken.LOWER_SIMULATION.value: WireToken.LOWER_SIMULATION_MODEL.value,
    WireToken.LOWER_ANALYSIS_PIPELINE.value: WireToken.LOWER_ANALYSIS_PIPELINE.value,
    "solver": WireToken.LOWER_FORMAL_SOLVER.value,
    WireToken.LOWER_BENCHMARK.value: WireToken.LOWER_BENCHMARK_HARNESS.value,
}
_CANDIDATE_EXECUTION_REQUEST_FIELDS = {
    "budget_envelope",
    "candidate_kind",
    "container_request",
    "effect_receipt_channel_id",
    "qualification_id",
    "target_manifest",
}
_CONTAINER_REQUEST_FIELDS = {
    "argv",
    "candidate_artifact_id",
    "entrypoint",
    "image_reference",
    "network_requested",
    "stdin_text",
}


def _source_binding_rows(target: Mapping[str, Any]) -> Mapping[str, Any]:
    artifacts = target.get("protected_artifact_hashes")
    references = target.get("protected_artifact_refs")
    bindings = target.get("protected_source_bindings")
    if (
        type(artifacts) is not dict
        or set(artifacts) != set(PROTECTED_ARTIFACT_CLASSES)
        or type(references) is not dict
        or set(references) != set(PROTECTED_ARTIFACT_CLASSES)
        or type(bindings) is not dict
        or set(bindings) != set(PROTECTED_SOURCE_CLASSES)
    ):
        raise ValueError("protected execution-target bindings have an invalid closed shape")
    for category in PROTECTED_ARTIFACT_CLASSES:
        if (
            not is_schema_digest(artifacts.get(category))
            or type(references.get(category)) is not str
            or not references[category]
        ):
            raise ValueError(f"protected artifact class {category!r} is unbound")
    if references["evaluator"] != EVALUATOR_MATERIAL_REFERENCE:
        raise ValueError("evaluator protection must resolve the sealed evaluator code")
    if any(
        references[category] == EVALUATOR_MATERIAL_REFERENCE
        for category in PROTECTED_SOURCE_CLASSES
    ):
        raise ValueError("scientific source material cannot alias evaluator code")
    return bindings


def validate_protected_source_bindings(
    *,
    target: Mapping[str, Any],
    source: str,
    mutable_start: int,
    mutable_end: int,
) -> None:
    """Validate the immutable source half of each scientific material binding."""
    if (
        type(source) is not str
        or not source
        or type(mutable_start) is not int
        or type(mutable_end) is not int
        or isinstance(mutable_start, bool)
        or isinstance(mutable_end, bool)
        or mutable_start < 0
        or mutable_start >= mutable_end
        or mutable_end > len(source)
    ):
        raise ValueError("execution target mutable source range is invalid")
    artifacts = target["protected_artifact_hashes"]
    references = target["protected_artifact_refs"]
    bindings = _source_binding_rows(target)
    for category in PROTECTED_SOURCE_CLASSES:
        rows = bindings.get(category)
        if type(rows) is not list or not rows:
            raise ValueError(f"protected source class {category!r} is unbound")
        for row in rows:
            if type(row) is not dict or set(row) != {
                "artifact_char_end",
                "artifact_char_start",
                "artifact_hash",
                "artifact_reference",
                "char_end",
                "char_start",
                "source_hash",
            }:
                raise ValueError("protected source span has an invalid closed shape")
            start = row.get("char_start")
            end = row.get("char_end")
            artifact_start = row.get("artifact_char_start")
            artifact_end = row.get("artifact_char_end")
            if (
                type(start) is not int
                or type(end) is not int
                or type(artifact_start) is not int
                or type(artifact_end) is not int
                or isinstance(start, bool)
                or isinstance(end, bool)
                or isinstance(artifact_start, bool)
                or isinstance(artifact_end, bool)
                or start < 0
                or start >= end
                or end > len(source)
                or artifact_start < 0
                or artifact_start >= artifact_end
                or row.get("artifact_hash") != artifacts[category]
                or row.get("artifact_reference") != references[category]
                or not is_schema_digest(row.get("source_hash"))
                or sha256_hex(source[start:end].encode("utf-8"))
                != row["source_hash"]
                or not (end <= mutable_start or start >= mutable_end)
            ):
                raise ValueError("protected source span is invalid or mutable")


def validate_protected_material_bindings(
    *,
    target: Mapping[str, Any],
    source: str,
    mutable_start: int,
    mutable_end: int,
    resolved_materials: Mapping[str, bytes],
    evaluator_materials: Mapping[str, bytes],
) -> None:
    """Prove protected hashes and source spans against the exact runtime bytes."""
    validate_protected_source_bindings(
        target=target,
        source=source,
        mutable_start=mutable_start,
        mutable_end=mutable_end,
    )
    artifacts = target["protected_artifact_hashes"]
    references = target["protected_artifact_refs"]
    bindings = target["protected_source_bindings"]
    material_bytes: dict[str, bytes] = {}
    for category in PROTECTED_ARTIFACT_CLASSES:
        reference = references[category]
        source_map = (
            evaluator_materials
            if reference == EVALUATOR_MATERIAL_REFERENCE
            else resolved_materials
        )
        raw = source_map.get(reference)
        if type(raw) is not bytes or not raw or sha256_hex(raw) != artifacts[category]:
            raise ValueError(f"protected artifact class {category!r} has no exact material bytes")
        material_bytes[category] = raw

    for category in PROTECTED_SOURCE_CLASSES:
        try:
            artifact_text = material_bytes[category].decode("utf-8", errors=WireToken.LOWER_STRICT.value)
        except UnicodeDecodeError as error:
            raise ValueError("protected scientific material must be exact UTF-8 text") from error
        ordered_rows = sorted(
            bindings[category], key=lambda row: row["artifact_char_start"]
        )
        expected_artifact_offset = 0
        reconstructed: list[str] = []
        for row in ordered_rows:
            artifact_start = row["artifact_char_start"]
            artifact_end = row["artifact_char_end"]
            source_slice = source[row["char_start"] : row["char_end"]]
            if (
                artifact_start != expected_artifact_offset
                or artifact_end > len(artifact_text)
                or artifact_text[artifact_start:artifact_end] != source_slice
            ):
                raise ValueError("protected artifact text does not match its source span")
            reconstructed.append(source_slice)
            expected_artifact_offset = artifact_end
        if expected_artifact_offset != len(artifact_text) or "".join(
            reconstructed
        ) != artifact_text:
            raise ValueError("protected source spans do not reconstruct the exact artifact")


def validate_source_execution_request(target: Mapping[str, Any]) -> None:
    """Require the container to execute the admitted Shinka source artifact."""
    request = target.get("candidate_execution_request")
    container = request.get("container_request") if type(request) is dict else None
    target_manifest = request.get("target_manifest") if type(request) is dict else None
    if (
        type(request) is not dict
        or set(request) != _CANDIDATE_EXECUTION_REQUEST_FIELDS
        or type(container) is not dict
        or set(container) != _CONTAINER_REQUEST_FIELDS
        or type(target_manifest) is not dict
    ):
        raise ValueError("execution target has no candidate container request")
    entrypoint = container.get("entrypoint")
    argv = container.get("argv")
    image_reference = container.get("image_reference")
    image_digest = (
        image_reference.rsplit("@", 1)[1]
        if type(image_reference) is str and "@" in image_reference
        else None
    )
    reproducibility = target_manifest.get("reproducibility_contract")
    artifact_hashes = target_manifest.get("artifact_hashes")
    protected_hashes = target.get("protected_artifact_hashes")
    protected_hashes_valid = (
        type(protected_hashes) is dict
        and set(protected_hashes) == set(PROTECTED_ARTIFACT_CLASSES)
        and all(is_schema_digest(value) for value in protected_hashes.values())
    )
    required_hashes = (
        {image_digest, *protected_hashes.values()}
        if image_digest is not None and protected_hashes_valid
        else set()
    )
    if (
        type(entrypoint) is not str
        or not entrypoint.startswith("/")
        or any(ord(character) < 32 for character in entrypoint)
        or type(argv) is not list
        or not argv
        or argv[0] != IMPLEMENTATION_CONTAINER_PATH
        or any(type(item) is not str or not item for item in argv)
        or container.get("candidate_artifact_id") != ""
        or container.get("network_requested") is not False
        or type(container.get("stdin_text")) is not str
        or request.get("candidate_kind") != target.get("genome_kind")
        or target_manifest.get("target_id") != target.get("target_id")
        or target_manifest.get("target_type")
        != _EXECUTION_TARGET_TYPES.get(target.get("execution_kind"))
        or target_manifest.get("interface_version")
        != SOURCE_EXECUTION_INTERFACE_VERSION
        or target_manifest.get("entrypoint") != IMPLEMENTATION_CONTAINER_PATH
        or target_manifest.get("network_policy") != WireToken.LOWER_DISABLED.value
        or type(artifact_hashes) is not list
        or any(not is_schema_digest(value) for value in artifact_hashes)
        or len(artifact_hashes) != len(set(artifact_hashes))
        or not protected_hashes_valid
        or not required_hashes.issubset(set(artifact_hashes))
        or type(reproducibility) is not dict
        or set(reproducibility)
        != {"container_digest_required", "environment_capture", "seed_control"}
        or any(value is not True for value in reproducibility.values())
    ):
        raise ValueError("candidate container does not execute the admitted implementation source")


__all__ = [
    "EVALUATOR_MATERIAL_REFERENCE",
    "IMPLEMENTATION_ARTIFACT_PATH",
    "IMPLEMENTATION_CONTAINER_PATH",
    "PROTECTED_ARTIFACT_CLASSES",
    "PROTECTED_SOURCE_CLASSES",
    "SOURCE_EXECUTION_INTERFACE_VERSION",
    "validate_protected_material_bindings",
    "validate_protected_source_bindings",
    "validate_source_execution_request",
]
