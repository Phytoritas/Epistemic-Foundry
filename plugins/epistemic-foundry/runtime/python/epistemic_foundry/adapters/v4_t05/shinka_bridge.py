"""Fail-closed process bridge for the pinned ShinkaEvolve v0.0.7 backend.

The compatibility runner is outside Foundry authority. This module verifies
the complete local runtime bundle, owns protocol nonce/order, services only the
four approved callbacks, and independently verifies EVOLVE-BLOCK confinement.
Hidden material never crosses the process boundary and scores stay advisory.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

import base64
import hashlib
import json
import os
import queue
import secrets
import subprocess
import tempfile
import threading
import time
import zlib
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO, Callable, Mapping

from ...contracts import validate_artifact
from ...domain.evolution_hashing import canonical_json
from ...domain.hashing import is_schema_digest, sha256_hex
from ...security.owned_process import (
    OwnedProcessError,
    owned_popen,
    quiesce_owned_process,
)
from ...security.concealed_material import (
    ConcealedMaterialGuard as _ConcealedMaterialGuard,
    ConcealedMaterialViolation,
    MAX_MESSAGE_BYTES,
    assert_no_hidden_material as _assert_no_hidden_material,
    concealed_material_guard as _concealed_material_guard,
)
from .execution_target_contract import (
    validate_protected_material_bindings,
    validate_protected_source_bindings,
    validate_source_execution_request,
)

SHINKA_VERSION = "0.0.7"
SHINKA_COMMIT = "c4568adde253cacf185be3a8412c3c2142761ebe"
BRIDGE_PROTOCOL = "foundry-shinka-bridge-v1"
COMMAND_ENV = "EFOUNDRY_SHINKA_BACKEND_COMMAND"
RUNNER_ENV = "EFOUNDRY_SHINKA_COMPAT_RUNNER"
WHEEL_ENV = "EFOUNDRY_SHINKA_WHEEL"
WHEEL_INVENTORY_ENV = "EFOUNDRY_SHINKA_WHEEL_INVENTORY"
LOCK_ENV = "EFOUNDRY_SHINKA_DEPENDENCY_LOCK"
SOURCE_INVENTORY_ENV = "EFOUNDRY_SHINKA_SOURCE_INVENTORY"
COMPATIBILITY_PATCH_INVENTORY_ENV = "EFOUNDRY_SHINKA_COMPATIBILITY_PATCH_INVENTORY"
RUNTIME_MANIFEST_ENV = "EFOUNDRY_SHINKA_RUNTIME_MANIFEST"

MAX_PROTOCOL_MESSAGES = 4_096
MAX_SQLITE_BYTES = 8_388_608
GENERATION_TIMEOUT_SECONDS = 900.0

_RUNTIME_ARTIFACT_ENVS = {
    "python_executable_digest": COMMAND_ENV,
    "compatibility_runner_digest": RUNNER_ENV,
    "wheel_digest": WHEEL_ENV,
    "wheel_inventory_digest": WHEEL_INVENTORY_ENV,
    "dependency_lock_digest": LOCK_ENV,
    "source_inventory_digest": SOURCE_INVENTORY_ENV,
    "compatibility_patch_inventory_digest": COMPATIBILITY_PATCH_INVENTORY_ENV,
}
_ADVISORY_SIGNAL_KEYS = frozenset(
    {
        "archive",
        "archive_state",
        "bandit_state",
        "combined_score",
        WireToken.LOWER_CORRECT.value,
        "fitness",
        "island",
        "island_id",
        "lineage",
        "novelty",
        "novelty_score",
        "operator_bandit",
        "public_metric",
    }
)
_CANDIDATE_EXECUTION_FIELDS = frozenset(
    {
        "budget_envelope",
        "candidate_kind",
        "container_request",
        "effect_receipt_channel_id",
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


class ShinkaUnavailable(RuntimeError):
    """The backend could not be qualified before the generation started."""


class ShinkaGenerationFailed(RuntimeError):
    """The backend failed after a generation batch had started."""

    def __init__(
        self,
        message: str,
        state: Mapping[str, Any] | None = None,
        *,
        raw_evaluations: Mapping[str, Any] | None = None,
        public_evaluation_bindings: Mapping[str, Any] | None = None,
        provider_requests_serviced: int = 0,
        state_recovery_mode: str = "EXPORTED_PARTIAL",
    ):
        super().__init__(message)
        self.state = deepcopy(dict(state or {}))
        self.raw_evaluations = deepcopy(dict(raw_evaluations or {}))
        self.public_evaluation_bindings = deepcopy(
            dict(public_evaluation_bindings or {})
        )
        self.provider_requests_serviced = provider_requests_serviced
        self.state_recovery_mode = state_recovery_mode


@dataclass(frozen=True)
class _QualifiedRuntime:
    python: Path
    runner: Path
    wheel: Path
    wheel_inventory: Path
    dependency_lock: Path
    source_inventory: Path
    compatibility_patch_inventory: Path
    manifest: Path
    digests: dict[str, str]


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    try:
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
    except OSError as error:
        raise ShinkaUnavailable(
            f"qualified runtime artifact could not be read: {path.name}"
        ) from error
    return f"sha256:{digest.hexdigest()}"


def _absolute_file(env_name: str) -> Path:
    raw = os.environ.get(env_name, "")
    candidate = Path(raw)
    if not raw or not candidate.is_absolute() or not candidate.is_file():
        raise ShinkaUnavailable(f"{env_name} must name an absolute existing file")
    return candidate.resolve(strict=True)


def _manifest_self_hash(value: Mapping[str, Any]) -> str:
    unsigned = {
        key: deepcopy(item) for key, item in value.items() if key != "manifest_hash"
    }
    return sha256_hex(canonical_json(unsigned))


def _source_pin(run_spec: Mapping[str, Any]) -> tuple[str, str]:
    try:
        reference = run_spec["resolved_refs"]["external_backend_manifest"]
        pin = reference["source_pin"]
        commit = pin["exact_source_commit"]
        wheel_digest = pin["immutable_package_digest"]
        manifest_content_hash = reference["content_hash"]
    except (KeyError, TypeError) as error:
        raise ShinkaUnavailable("external backend source pin is incomplete") from error
    if (
        commit != SHINKA_COMMIT
        or not is_schema_digest(wheel_digest)
        or not is_schema_digest(manifest_content_hash)
    ):
        raise ShinkaUnavailable("external backend is not the approved ShinkaEvolve pin")
    return wheel_digest, manifest_content_hash


def _qualified_runtime(run_spec: Mapping[str, Any]) -> _QualifiedRuntime:
    wheel_digest, manifest_content_hash = _source_pin(run_spec)
    manifest_path = _absolute_file(RUNTIME_MANIFEST_ENV)
    raw_manifest = manifest_path.read_bytes()
    if sha256_hex(raw_manifest) != manifest_content_hash:
        raise ShinkaUnavailable(
            "runtime manifest bytes do not match the sealed D03 reference"
        )
    try:
        manifest = json.loads(raw_manifest)
    except ValueError as error:
        raise ShinkaUnavailable("runtime manifest is not valid JSON") from error
    if type(manifest) is not dict:
        raise ShinkaUnavailable("runtime manifest must be an object")
    expected_identity = {
        "backend_name": "ShinkaEvolve",
        "source_repository": "https://github.com/SakanaAI/ShinkaEvolve",
        "source_revision": SHINKA_COMMIT,
        "package_version": SHINKA_VERSION,
        "license": "Apache-2.0",
        "bridge_protocol": BRIDGE_PROTOCOL,
    }
    for key, expected in expected_identity.items():
        if manifest.get(key) != expected:
            raise ShinkaUnavailable(
                f"runtime manifest {key} does not match the approved pin"
            )
    if manifest.get("manifest_hash") != _manifest_self_hash(manifest):
        raise ShinkaUnavailable("runtime manifest self-hash is invalid")
    artifacts = manifest.get("runtime_artifacts")
    if type(artifacts) is not dict or set(artifacts) != set(_RUNTIME_ARTIFACT_ENVS):
        raise ShinkaUnavailable(
            "runtime manifest does not seal the exact runtime artifact set"
        )

    paths: dict[str, Path] = {}
    digests: dict[str, str] = {}
    for digest_name, env_name in _RUNTIME_ARTIFACT_ENVS.items():
        expected_digest = artifacts.get(digest_name)
        if not is_schema_digest(expected_digest):
            raise ShinkaUnavailable(f"runtime manifest {digest_name} is invalid")
        path = _absolute_file(env_name)
        actual_digest = _sha256_file(path)
        if actual_digest != expected_digest:
            raise ShinkaUnavailable(
                f"{env_name} does not match the sealed runtime manifest"
            )
        paths[digest_name] = path
        digests[digest_name] = actual_digest
    if digests["wheel_digest"] != wheel_digest:
        raise ShinkaUnavailable("configured wheel does not match the RunSpec source pin")
    try:
        inventory = json.loads(paths["source_inventory_digest"].read_bytes())
    except ValueError as error:
        raise ShinkaUnavailable("source inventory is not valid JSON") from error
    if (
        type(inventory) is not dict
        or inventory.get("source_commit") != SHINKA_COMMIT
        or inventory.get("package_version") != SHINKA_VERSION
    ):
        raise ShinkaUnavailable("source inventory does not describe the approved source")
    try:
        patch_inventory = json.loads(
            paths["compatibility_patch_inventory_digest"].read_bytes()
        )
    except ValueError as error:
        raise ShinkaUnavailable(
            "compatibility patch inventory is not valid JSON"
        ) from error
    if type(patch_inventory) is not dict:
        raise ShinkaUnavailable("compatibility patch inventory must be an object")
    patch_unsigned = {
        key: deepcopy(value)
        for key, value in patch_inventory.items()
        if key != "inventory_hash"
    }
    patch_files = patch_inventory.get("patch_files")
    if (
        patch_inventory.get("schema")
        != "epistemic-foundry/shinka-compatibility-patch-inventory/v1"
        or patch_inventory.get("source_commit") != SHINKA_COMMIT
        or patch_inventory.get("package_version") != SHINKA_VERSION
        or patch_inventory.get("inventory_hash")
        != sha256_hex(canonical_json(patch_unsigned))
        or type(patch_files) is not list
        or patch_files
        != [
            {
                "path": "tools/shinka/compat_runner.py",
                "sha256": digests["compatibility_runner_digest"],
            }
        ]
    ):
        raise ShinkaUnavailable(
            "compatibility patch inventory does not bind the exact approved runner"
        )
    try:
        wheel_inventory = json.loads(paths["wheel_inventory_digest"].read_bytes())
    except ValueError as error:
        raise ShinkaUnavailable("wheel inventory is not valid JSON") from error
    if (
        type(wheel_inventory) is not dict
        or wheel_inventory.get("source_commit") != SHINKA_COMMIT
        or wheel_inventory.get("package_version") != SHINKA_VERSION
        or wheel_inventory.get("wheel_name") != paths["wheel_digest"].name
        or wheel_inventory.get("wheel_digest") != digests["wheel_digest"]
        or wheel_inventory.get("source_inventory_digest")
        != digests["source_inventory_digest"]
        or wheel_inventory.get("compatibility_patch_inventory_digest")
        != digests["compatibility_patch_inventory_digest"]
        or wheel_inventory.get("compatibility_patch_inventory_hash")
        != patch_inventory["inventory_hash"]
    ):
        raise ShinkaUnavailable(
            "wheel inventory does not bind clean source and compatibility layer"
        )
    return _QualifiedRuntime(
        python=paths["python_executable_digest"],
        runner=paths["compatibility_runner_digest"],
        wheel=paths["wheel_digest"],
        wheel_inventory=paths["wheel_inventory_digest"],
        dependency_lock=paths["dependency_lock_digest"],
        source_inventory=paths["source_inventory_digest"],
        compatibility_patch_inventory=paths[
            "compatibility_patch_inventory_digest"
        ],
        manifest=manifest_path,
        digests=digests,
    )


def _sealed_provider_routes(
    run_spec: Mapping[str, Any],
) -> tuple[tuple[str, str, str], ...]:
    try:
        models = run_spec["resolved_refs"]["provider_adapter_manifest"]["remote_models"]
    except (KeyError, TypeError) as error:
        raise ShinkaUnavailable("sealed provider routes are unavailable") from error
    routes: set[tuple[str, str, str]] = set()
    for model in models:
        provider_name = model.get("provider")
        if provider_name == "openai_codex_cli":
            provider = "openai_codex_cli"
        elif provider_name == "anthropic_claude_cli":
            provider = "anthropic_claude_cli"
        else:
            continue
        parameters = model.get("decoding_parameters")
        effort = parameters.get("effort") if type(parameters) is dict else None
        model_id = model.get("exact_exposed_model_identifier")
        if (
            type(model_id) is not str
            or not model_id
            or type(effort) is not str
            or not effort
        ):
            raise ShinkaUnavailable("sealed provider route is incomplete")
        routes.add((provider, model_id, effort))
    if len(routes) != 2 or {route[0] for route in routes} != {
        "openai_codex_cli",
        "anthropic_claude_cli",
    }:
        raise ShinkaUnavailable("exact Codex and Claude routes must both be sealed")
    return tuple(sorted(routes))


def _split_evolve_block(
    source: str, target: Mapping[str, Any]
) -> tuple[str, str, str]:
    block = target.get("evolve_block")
    if type(block) is not dict:
        raise ValueError("execution target has no EVOLVE-BLOCK contract")
    start = block.get("start_marker")
    end = block.get("end_marker")
    if (
        type(start) is not str
        or not start
        or type(end) is not str
        or not end
        or start == end
        or "EVOLVE-BLOCK-START" not in start
        or "EVOLVE-BLOCK-END" not in end
    ):
        raise ValueError("EVOLVE-BLOCK markers are invalid")
    if source.count(start) != 1 or source.count(end) != 1:
        raise ValueError("exactly one declared EVOLVE-BLOCK is required")
    start_at = source.index(start) + len(start)
    end_at = source.index(end, start_at)
    return source[:start_at], source[start_at:end_at], source[end_at:]


def _validate_evolved_source(
    target: Mapping[str, Any],
    candidate: Mapping[str, Any],
    *,
    parent_source: str,
) -> None:
    original = target.get("source_text")
    evolved = candidate.get("source_text")
    if (
        type(original) is not str
        or not original
        or type(evolved) is not str
        or not evolved
    ):
        raise ValueError("Shinka candidate source is unavailable")
    if (
        type(parent_source) is not str
        or not parent_source
        or candidate.get("parent_source_hash")
        != sha256_hex(parent_source.encode("utf-8"))
    ):
        raise ValueError("Shinka candidate parent source is unbound")
    prefix, _, suffix = _split_evolve_block(original, target)
    parent_prefix, parent_block, parent_suffix = _split_evolve_block(
        parent_source, target
    )
    evolved_prefix, evolved_block, evolved_suffix = _split_evolve_block(evolved, target)
    validate_protected_source_bindings(
        target=target,
        source=original,
        mutable_start=len(prefix),
        mutable_end=len(original) - len(suffix),
    )
    # SourceSpan offsets are anchored to the sealed original source.  A legal
    # EVOLVE-BLOCK may change length, so applying those absolute offsets to a
    # descendant would mis-address immutable suffix spans.  Exact prefix and
    # suffix equality below is the descendant proof: every protected original
    # character remains byte-for-byte identical regardless of block length.
    if (
        parent_prefix != prefix
        or parent_suffix != suffix
        or evolved_prefix != prefix
        or evolved_suffix != suffix
    ):
        raise ValueError("Shinka changed code outside the declared EVOLVE-BLOCK")
    if evolved_block == parent_block:
        raise ValueError("Shinka candidate did not change the EVOLVE-BLOCK")
    if candidate.get("source_hash") != sha256_hex(evolved.encode("utf-8")):
        raise ValueError("Shinka candidate source hash is invalid")
    if candidate.get("protected_artifact_hashes") != target[
        "protected_artifact_hashes"
    ]:
        raise ValueError("Shinka changed a protected scientific artifact hash")


def _candidate_identity(candidate: Mapping[str, Any]) -> str | None:
    candidate_id = candidate.get("candidate_id")
    if type(candidate_id) is str and candidate_id:
        return candidate_id
    genome = candidate.get("genome")
    if type(genome) is not dict:
        return None
    identities = {
        genome.get(field)
        for field in ("genome_id", "experiment_genome_id")
        if type(genome.get(field)) is str and genome.get(field)
    }
    return next(iter(identities)) if len(identities) == 1 else None


def _backend_seed_program_id(run_id: str, target: Mapping[str, Any]) -> str:
    source = target.get("source_text")
    target_id = target.get("target_id")
    if type(source) is not str or type(target_id) is not str:
        raise ValueError("Shinka seed target is incomplete")
    digest = hashlib.sha256(
        canonical_json(
            {
                "run_id": run_id,
                "target_id": target_id,
                "source_hash": sha256_hex(source.encode("utf-8")),
            }
        )
    ).hexdigest()
    return f"SHINKA-SEED-{digest[:27]}"


def _parent_dossier_for_target(
    target: Mapping[str, Any], candidates: list[Mapping[str, Any]]
) -> dict[str, Any]:
    explicit = target.get("parent_candidate_id")
    genome_kind = target.get("genome_kind")
    if genome_kind == WireToken.LOWER_HYPOTHESIS.value:
        identity_field = "genome_id"
    elif genome_kind == WireToken.LOWER_EXPERIMENT.value:
        identity_field = "experiment_genome_id"
    else:
        raise ShinkaUnavailable("Shinka target genome kind is unsupported")
    matches: list[Mapping[str, Any]] = []
    for candidate in candidates:
        candidate_id = _candidate_identity(candidate)
        if explicit is not None and candidate_id != explicit:
            continue
        genome = candidate.get("genome")
        if (
            type(genome) is not dict
            or type(genome.get(identity_field)) is not str
            or not genome[identity_field]
        ):
            continue
        brief = candidate.get("brief")
        validation = brief.get("validation_plan") if type(brief) is dict else None
        matches_brief = (
            type(validation) is dict
            and validation.get("target_id") == target.get("target_id")
        )
        matches_plan = (
            type(genome) is dict
            and genome.get("validation_plan_id") == target.get("validation_plan_id")
        )
        if not matches_brief and not matches_plan:
            continue
        matches.append(candidate)
    if not matches:
        raise ShinkaUnavailable(
            "Shinka target does not resolve to a parent Foundry dossier"
        )
    parent = max(
        matches,
        key=lambda item: (int(item.get("generation", 0)), _candidate_identity(item) or ""),
    )
    genome = parent.get("genome")
    components = parent.get("component_artifacts")
    closure = parent.get("component_closure")
    if type(genome) is not dict or type(components) is not list or type(closure) is not dict:
        raise ShinkaUnavailable(
            "Shinka parent lacks a complete generated scientific component closure"
        )
    if genome_kind == WireToken.LOWER_HYPOTHESIS.value:
        if (
            type(genome.get("genome_id")) is not str
            or closure.get("status") != "COMPLETE_GENERATED"
            or closure.get("unresolved_logical_ids") != []
        ):
            raise ShinkaUnavailable(
                "Shinka hypothesis parent lacks a complete scientific component closure"
            )
        validate_artifact("hypothesis-genome", genome)
        # The repository has canonical schemas for scope, mechanism,
        # prediction, falsifier and validation-plan components, but not yet for
        # alternative-hypothesis and measurement-contract artifacts.  Until
        # that shared contract gap is ratified, COMPLETE_GENERATED metadata
        # cannot prove a hypothesis parent's full semantic closure.
        raise ShinkaUnavailable(
            "Shinka hypothesis optimization requires ratified canonical schemas for every component type"
        )
    elif genome_kind == WireToken.LOWER_EXPERIMENT.value:
        if (
            type(genome.get("experiment_genome_id")) is not str
            or components != []
            or closure.get("references") != []
            or closure.get("unresolved_logical_ids") != []
        ):
            raise ShinkaUnavailable(
                "Shinka experiment parent has unresolved scientific dependencies"
            )
        validate_artifact("experiment-genome", genome)
    else:
        raise ShinkaUnavailable("Shinka target genome kind is unsupported")
    return deepcopy(dict(parent))


def _candidate_with_bound_dossier(
    *,
    target: Mapping[str, Any],
    candidate: Mapping[str, Any],
    parent: Mapping[str, Any],
    generation: int,
) -> dict[str, Any]:
    parent_id = _candidate_identity(parent)
    parent_genome = parent.get("genome")
    if type(parent_id) is not str or type(parent_genome) is not dict:
        raise ValueError("Shinka parent dossier identity is unavailable")
    lineage = candidate.get("lineage")
    inspiration_ids = lineage.get("inspiration_ids") if type(lineage) is dict else None
    if (
        type(lineage) is not dict
        or lineage.get("parent_ids") != [parent_id]
        or type(inspiration_ids) is not list
        or any(type(item) is not str or not item for item in inspiration_ids)
        or len(inspiration_ids) != len(set(inspiration_ids))
        or lineage.get("generation") != generation
    ):
        raise ValueError("Shinka implementation lineage does not match its parent")
    genome_kind = target.get("genome_kind")
    if genome_kind == WireToken.LOWER_HYPOTHESIS.value:
        identity_field = "genome_id"
        artifact_prefix = "HG"
        genome_schema = "hypothesis-genome"
    elif genome_kind == WireToken.LOWER_EXPERIMENT.value:
        identity_field = "experiment_genome_id"
        artifact_prefix = "EG"
        genome_schema = "experiment-genome"
    else:
        raise ValueError("Shinka target genome kind is unsupported")
    parent_genome_id = parent_genome.get(identity_field)
    if type(parent_genome_id) is not str or not parent_genome_id:
        raise ValueError("Shinka parent genome identity is unavailable")
    binding = {
        "backend_program_id": candidate.get("backend_program_id"),
        "implementation_source_hash": candidate.get("source_hash"),
        "target_id": target.get("target_id"),
        "parent_candidate_id": parent_id,
        "parent_genome_id": parent_genome_id,
        "parent_lineage_id": parent_genome.get("lineage_id"),
        "parent_backend_program_id": candidate.get(
            "parent_backend_program_id"
        ),
        "parent_source_hash": candidate.get("parent_source_hash"),
        "inspiration_backend_program_ids": deepcopy(
            candidate.get("inspiration_backend_program_ids")
        ),
        "inspiration_candidate_ids": list(inspiration_ids),
        "root_parent_candidate_id": candidate.get(
            "root_parent_candidate_id"
        ),
        "protected_artifact_hashes": deepcopy(
            target.get("protected_artifact_hashes")
        ),
    }
    if (
        type(binding["backend_program_id"]) is not str
        or type(binding["implementation_source_hash"]) is not str
        or type(binding["parent_backend_program_id"]) is not str
        or type(binding["parent_source_hash"]) is not str
        or type(binding["root_parent_candidate_id"]) is not str
        or type(binding["inspiration_backend_program_ids"]) is not list
        or len(binding["inspiration_backend_program_ids"])
        != len(binding["inspiration_candidate_ids"])
    ):
        raise ValueError("Shinka implementation binding is incomplete")
    identity_hash = sha256_hex(canonical_json(binding))[len("sha256:") :]
    candidate_id = f"{artifact_prefix}-SHINKA-{identity_hash}"
    lineage_id = f"LIN-SHINKA-{sha256_hex(canonical_json({'binding': binding, 'generation': generation}))[len('sha256:') :]}"
    genome = deepcopy(dict(parent_genome))
    mutable_identity_fields = {identity_field}
    genome[identity_field] = candidate_id
    if genome_kind == WireToken.LOWER_HYPOTHESIS.value:
        genome.update(
            {
                "revision": int(parent_genome.get("revision", 1)) + 1,
                "lineage_id": lineage_id,
                "provenance_hash": sha256_hex(
                    canonical_json(
                        {
                            "operator": "shinka_evolve_block",
                            "binding": binding,
                            "parent_provenance_hash": parent_genome.get(
                                "provenance_hash"
                            ),
                        }
                    )
                ),
            }
        )
        mutable_identity_fields.update(
            {"revision", "lineage_id", "provenance_hash"}
        )
    protected_genome_fields = set(parent_genome) - mutable_identity_fields
    if any(genome.get(key) != parent_genome.get(key) for key in protected_genome_fields):
        raise ValueError("Shinka changed a scientific genome component")
    validate_artifact(genome_schema, genome)
    component_artifacts = deepcopy(parent.get("component_artifacts"))
    component_closure = deepcopy(parent.get("component_closure"))
    if (
        canonical_json(component_artifacts)
        != canonical_json(parent.get("component_artifacts"))
        or canonical_json(component_closure)
        != canonical_json(parent.get("component_closure"))
    ):
        raise ValueError("Shinka changed the parent component closure")
    if genome_kind == WireToken.LOWER_EXPERIMENT.value:
        component_artifacts = []
        component_closure = {
            "status": "IMPLEMENTATION_ONLY_FROM_PARENT",
            "references": [],
            "unresolved_logical_ids": [],
        }
    artifact_hash = sha256_hex(canonical_json(genome))[len("sha256:") :]
    dossier = {
        "candidate_id": candidate_id,
        "artifact_id": f"{artifact_prefix}-{artifact_hash}",
        "generation": generation,
        "lane": "shinka",
        "parent_ids": [parent_id],
        "operator": "shinka_evolve_block",
        "brief": deepcopy(parent.get("brief")),
        "evidence_links": deepcopy(parent.get("evidence_links", [])),
        "genome": genome,
        "source_artifact_id": None,
        "component_artifacts": component_artifacts,
        "component_closure": component_closure,
        "admission": "PENDING",
        "admission_record": None,
        WireToken.LOWER_NOVELTY_STATUS.value: WireToken.UNASSESSED.value,
        "model_routing_receipt": None,
        "implementation_binding": binding,
    }
    proposal = deepcopy(dict(candidate))
    proposal["candidate_dossier"] = dossier
    proposal["parent_ids"] = [parent_id]
    proposal["inspiration_ids"] = list(inspiration_ids)
    proposal["implementation_binding"] = deepcopy(binding)
    proposal["lineage_id"] = lineage_id
    return proposal


def _bind_admitted_execution_request(
    target: Mapping[str, Any], candidate_id: str, admitted: Mapping[str, Any]
) -> dict[str, Any]:
    template = target.get("candidate_execution_request")
    if type(template) is not dict or set(template) != _CANDIDATE_EXECUTION_FIELDS:
        raise ValueError("candidate execution request does not match the T05 runtime shape")
    request = deepcopy(template)
    container_request = request.get("container_request")
    if (
        type(container_request) is not dict
        or set(container_request) != _CONTAINER_REQUEST_FIELDS
    ):
        raise ValueError("candidate container request does not match the S05 runtime shape")
    candidate_artifact_id = admitted.get("candidate_artifact_id")
    admission = admitted.get("admission")
    candidate_content_hash = (
        admission.get("candidate_content_hash")
        if type(admission) is dict
        else None
    )
    implementation_source_hash = admitted.get("source_hash")
    if type(candidate_artifact_id) is not str or not candidate_artifact_id:
        raise ValueError("admission returned no candidate artifact identity")
    if type(candidate_id) is not str or not candidate_id:
        raise ValueError("admission returned no candidate identity")
    if (
        not is_schema_digest(candidate_content_hash)
        or not is_schema_digest(implementation_source_hash)
    ):
        raise ValueError("admission returned no exact candidate implementation hashes")
    request["candidate_id"] = candidate_id
    request["candidate_content_hash"] = candidate_content_hash
    request["implementation_source_hash"] = implementation_source_hash
    container_request["candidate_artifact_id"] = candidate_artifact_id
    return request


def _validate_sqlite_snapshot(snapshot: Any) -> None:
    if type(snapshot) is not dict or set(snapshot) != {
        "encoding",
        "raw_sha256",
        "compressed_sha256",
        "compressed_bytes_b64",
        "wal_checkpoint",
    }:
        raise ValueError("Shinka SQLite snapshot has an invalid closed shape")
    if snapshot.get("encoding") != "zlib+base64":
        raise ValueError("Shinka SQLite snapshot encoding is not approved")
    try:
        compressed = base64.b64decode(
            snapshot["compressed_bytes_b64"], validate=True
        )
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError("Shinka SQLite snapshot base64 is invalid") from error
    if sha256_hex(compressed) != snapshot.get("compressed_sha256"):
        raise ValueError("Shinka SQLite snapshot compressed digest mismatch")
    inflater = zlib.decompressobj()
    raw = inflater.decompress(compressed, MAX_SQLITE_BYTES + 1)
    remaining = MAX_SQLITE_BYTES + 1 - len(raw)
    raw += inflater.flush(max(remaining, 1))
    if (
        inflater.unconsumed_tail
        or inflater.unused_data
        or not inflater.eof
        or len(raw) > MAX_SQLITE_BYTES
    ):
        raise ValueError("Shinka SQLite snapshot exceeds its decompression cap")
    if not raw.startswith(b"SQLite format 3\x00"):
        raise ValueError("Shinka SQLite snapshot header is invalid")
    if sha256_hex(raw) != snapshot.get("raw_sha256"):
        raise ValueError("Shinka SQLite snapshot raw digest mismatch")
    checkpoint = snapshot.get("wal_checkpoint")
    if (
        type(checkpoint) is not dict
        or set(checkpoint)
        != {"mode", "busy", "log_frames", "checkpointed_frames"}
        or checkpoint.get("mode") != "TRUNCATE"
        or checkpoint.get("busy") != 0
        or any(
            type(checkpoint.get(key)) is not int or checkpoint[key] < 0
            for key in ("log_frames", "checkpointed_frames")
        )
    ):
        raise ValueError("Shinka SQLite WAL checkpoint is incomplete")


def _validate_backend_state(
    state: Mapping[str, Any],
    *,
    run_id: str,
    generation: int,
    allow_same_generation: bool,
) -> dict[str, Any]:
    expected = {
        "protocol",
        "source_commit",
        "evolution_run_id",
        "generation",
        "high_water_mark",
        "sqlite_snapshot",
        "candidate_crosswalk",
        "result",
        "bandit",
    }
    if type(state) is not dict or set(state) != expected:
        raise ValueError("Shinka state export has an invalid closed shape")
    observed_generation = state.get("generation")
    generation_ok = (
        observed_generation == generation
        if allow_same_generation
        else type(observed_generation) is int and observed_generation < generation
    )
    if (
        state.get("protocol") != BRIDGE_PROTOCOL
        or state.get("source_commit") != SHINKA_COMMIT
        or state.get("evolution_run_id") != run_id
        or not generation_ok
        or type(state.get("high_water_mark")) is not int
        or state["high_water_mark"] < 0
    ):
        raise ValueError("Shinka state export identity is invalid")
    _validate_sqlite_snapshot(state.get("sqlite_snapshot"))
    crosswalk = state.get("candidate_crosswalk")
    if type(crosswalk) is not list or any(type(item) is not dict for item in crosswalk):
        raise ValueError("Shinka state crosswalk is malformed")
    for key in ("backend_program_id", "candidate_id", "candidate_artifact_id"):
        values = [item.get(key) for item in crosswalk]
        if any(type(value) is not str or not value for value in values) or len(
            values
        ) != len(set(values)):
            raise ValueError(f"Shinka state crosswalk has duplicate {key}")
    for row in crosswalk:
        inspiration_backend_ids = row.get("inspiration_backend_program_ids")
        inspiration_candidate_ids = row.get("inspiration_candidate_ids")
        source_text = row.get("source_text")
        if (
            type(row.get("target_id")) is not str
            or type(row.get("parent_backend_program_id")) is not str
            or type(row.get("parent_candidate_id")) is not str
            or type(row.get("parent_source_hash")) is not str
            or type(row.get("root_parent_candidate_id")) is not str
            or type(source_text) is not str
            or row.get("source_hash") != sha256_hex(source_text.encode("utf-8"))
            or type(inspiration_backend_ids) is not list
            or type(inspiration_candidate_ids) is not list
            or len(inspiration_backend_ids) != len(inspiration_candidate_ids)
            or any(
                type(value) is not str or not value
                for value in [
                    *inspiration_backend_ids,
                    *inspiration_candidate_ids,
                ]
            )
        ):
            raise ValueError("Shinka state crosswalk lineage is incomplete")
    result = state.get("result")
    if type(result) is not dict:
        raise ValueError("Shinka state result is malformed")
    raw_evaluations = result.get("raw_evaluations")
    raw_rows = result.get("raw_evaluator_outputs")
    if type(raw_evaluations) is not dict or type(raw_rows) is not list:
        raise ValueError("Shinka state raw evaluations are malformed")
    row_ids: set[str] = set()
    for row in raw_rows:
        if type(row) is not dict or type(row.get("raw_evaluator_output")) is not dict:
            raise ValueError("Shinka state raw evaluator row is malformed")
        candidate_id = row.get("candidate_id")
        if type(candidate_id) is not str or not candidate_id or candidate_id in row_ids:
            raise ValueError("Shinka state raw evaluator IDs are duplicated")
        row_ids.add(candidate_id)
        if raw_evaluations.get(candidate_id) != row["raw_evaluator_output"]:
            raise ValueError("Shinka state raw evaluation mapping does not match rows")
    if set(raw_evaluations) != row_ids:
        raise ValueError("Shinka state raw evaluation mapping is not candidate-bound")
    serviced = result.get("provider_requests_serviced")
    upper_bound = result.get("provider_request_upper_bound")
    if (
        type(serviced) is not int
        or serviced < 0
        or type(upper_bound) is not int
        or upper_bound < 0
        or serviced > upper_bound
        or type(result.get("provider_request_count_policy")) is not str
    ):
        raise ValueError("Shinka state provider request accounting is invalid")
    bandit = state.get("bandit")
    if (
        type(bandit) is not dict
        or bandit.get("status") != "ENABLED"
        or bandit.get("class") != "FixedSampler"
        or type(bandit.get("state")) is not dict
    ):
        raise ValueError("Shinka state bandit observation is invalid")
    _assert_no_hidden_material(state)
    canonical_json(state)
    return deepcopy(dict(state))


def eligible_execution_target(
    target: Mapping[str, Any],
    *,
    resolved_materials: Mapping[str, bytes] | None = None,
    evaluator_materials: Mapping[str, bytes] | None = None,
) -> bool:
    """Whether a target may enter Shinka's code-only optimization lane."""
    try:
        protected = target["protected_artifact_hashes"]
        scalar = target["public_search_scalar"]
        source = target["source_text"]
        prefix, _, suffix = _split_evolve_block(source, target)
        if resolved_materials is None or evaluator_materials is None:
            return False
        validate_protected_material_bindings(
            target=target,
            source=source,
            mutable_start=len(prefix),
            mutable_end=len(source) - len(suffix),
            resolved_materials=resolved_materials,
            evaluator_materials=evaluator_materials,
        )
        validate_source_execution_request(target)
        return (
            target["genome_kind"] in {WireToken.LOWER_HYPOTHESIS.value, WireToken.LOWER_EXPERIMENT.value}
            and target.get("prompt_genome") is not True
            and target.get("language", "python") == "python"
            and target["execution_kind"]
            in {WireToken.LOWER_SIMULATION.value, WireToken.LOWER_ANALYSIS_PIPELINE.value, "solver", WireToken.LOWER_BENCHMARK.value}
            and all(
                is_schema_digest(protected[name])
                for name in ("equations", "units", "initial_conditions", "evaluator")
            )
            and type(scalar["metric"]) is str
            and bool(scalar["metric"])
            and scalar["direction"] in {"maximize", "minimize"}
        )
    except (KeyError, TypeError, ValueError):
        return False


class _MessageReader:
    def __init__(self, stream: BinaryIO):
        self._stream = stream
        self._queue: queue.Queue[object] = queue.Queue()
        threading.Thread(
            target=self._pump, daemon=True, name="foundry-shinka-jsonl"
        ).start()

    def _pump(self) -> None:
        try:
            while True:
                line = self._stream.readline(MAX_MESSAGE_BYTES + 2)
                if not line:
                    self._queue.put(EOFError("backend bridge closed"))
                    return
                if len(line) > MAX_MESSAGE_BYTES or not line.endswith(b"\n"):
                    self._queue.put(
                        ValueError("backend bridge message exceeds the byte cap")
                    )
                    return
                self._queue.put(line)
        except BaseException as error:
            self._queue.put(error)

    def read(self, deadline: float) -> dict[str, Any]:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Shinka generation exceeded its wall-clock limit")
        try:
            item = self._queue.get(timeout=remaining)
        except queue.Empty as error:
            raise TimeoutError(
                "Shinka generation exceeded its wall-clock limit"
            ) from error
        if isinstance(item, BaseException):
            raise item
        try:
            value = json.loads(bytes(item))
        except ValueError as error:
            raise ValueError("backend bridge emitted invalid JSON") from error
        if type(value) is not dict or type(value.get("type")) is not str:
            raise ValueError("backend bridge emitted an invalid message")
        return value


class _Protocol:
    def __init__(
        self,
        *,
        process: subprocess.Popen[bytes],
        run_nonce: str,
        deadline: float,
        concealed_material_guard: _ConcealedMaterialGuard,
    ):
        if process.stdin is None or process.stdout is None:
            raise ShinkaUnavailable("Shinka bridge has no JSON-lines channel")
        self._stdin = process.stdin
        self._reader = _MessageReader(process.stdout)
        self._run_nonce = run_nonce
        self._deadline = deadline
        self._concealed_material_guard = concealed_material_guard
        self._send_seq = 0
        self._receive_seq = 0
        self._messages = 0

    def send(self, message_type: str, **payload: Any) -> None:
        value = {
            "type": message_type,
            "protocol": BRIDGE_PROTOCOL,
            "run_nonce": self._run_nonce,
            "seq": self._send_seq,
            **payload,
        }
        _assert_no_hidden_material(
            value,
            guard=self._concealed_material_guard,
        )
        encoded = canonical_json(value) + b"\n"
        if len(encoded) > MAX_MESSAGE_BYTES:
            raise ValueError("Foundry bridge message exceeds the byte cap")
        self._stdin.write(encoded)
        self._stdin.flush()
        self._send_seq += 1

    def receive(self, expected: set[str]) -> dict[str, Any]:
        self._messages += 1
        if self._messages > MAX_PROTOCOL_MESSAGES:
            raise ValueError("Shinka bridge exceeded the message count cap")
        value = self._reader.read(self._deadline)
        # Concealment has precedence over every protocol error.  Otherwise a
        # backend could attach hidden material to a malformed nonce/sequence
        # frame and have the violation misclassified as pre-start
        # unavailability, which is eligible for native fallback.
        _assert_no_hidden_material(
            value,
            guard=self._concealed_material_guard,
        )
        if (
            value.get("protocol") != BRIDGE_PROTOCOL
            or value.get("run_nonce") != self._run_nonce
        ):
            raise ValueError("Shinka bridge nonce or protocol mismatch")
        if value.get("seq") != self._receive_seq:
            raise ValueError("Shinka bridge message order is invalid")
        self._receive_seq += 1
        if value["type"] not in expected:
            raise ValueError(f"unexpected Shinka bridge message {value['type']!r}")
        return value


def _sanitized_environment(
    runtime: _QualifiedRuntime, *, sandbox_home: Path
) -> dict[str, str]:
    if not sandbox_home.is_absolute() or not sandbox_home.is_dir():
        raise ShinkaUnavailable("Shinka sandbox home is unavailable")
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
    }
    environment = {
        key: value for key, value in os.environ.items() if key.upper() in allowed
    }
    environment.update(
        {
            # ShinkaEvolve v0.0.7 imports its Slurm adapter while importing
            # PromptSampler and eagerly creates ``~/docker_cache``.  Point
            # both platform conventions at the disposable generation root so
            # the pinned upstream never touches the user's real profile and
            # Windows never treats ``~`` as a literal relative directory.
            "HOME": str(sandbox_home),
            "USERPROFILE": str(sandbox_home),
            "PYTHONHASHSEED": "0",
            "PYTHONNOUSERSITE": "1",
            "PYTHONUTF8": "1",
            "OMP_NUM_THREADS": "1",
            "MKL_NUM_THREADS": "1",
            "OPENBLAS_NUM_THREADS": "1",
            WHEEL_ENV: str(runtime.wheel),
        }
    )
    return environment


def run_shinka_generation(
    *,
    run_spec: Mapping[str, Any],
    generation: int,
    candidates: list[Mapping[str, Any]],
    execution_targets: list[Mapping[str, Any]],
    resolved_materials: Mapping[str, bytes],
    evaluator_materials: Mapping[str, bytes],
    previous_backend_state: Mapping[str, Any] | None,
    provider_call: Callable[..., Mapping[str, Any]],
    admit_candidate: Callable[[Mapping[str, Any]], Mapping[str, Any]],
    execute_candidate: Callable[[Mapping[str, Any]], Mapping[str, Any]],
    forbidden_material_tokens: tuple[str, ...] = (),
    forbidden_material_hashes: tuple[str, ...] = (),
) -> dict[str, Any]:
    """Run one quiescent Shinka generation through the closed protocol."""
    if type(generation) is not int or generation < 0:
        raise ShinkaUnavailable("Shinka generation is invalid")
    guard = _concealed_material_guard(
        forbidden_material_tokens=forbidden_material_tokens,
        forbidden_material_hashes=forbidden_material_hashes,
    )
    candidate_inputs = [deepcopy(dict(candidate)) for candidate in candidates]
    targets = [deepcopy(dict(target)) for target in execution_targets]
    for value in (candidate_inputs, targets, previous_backend_state or {}):
        _assert_no_hidden_material(value, guard=guard)
    runtime = _qualified_runtime(run_spec)
    routes = _sealed_provider_routes(run_spec)
    run_id = run_spec.get("evolution_run_id")
    if type(run_id) is not str or not run_id:
        raise ShinkaUnavailable("EvolutionRunSpec has no stable run identity")
    if not targets or any(
        not eligible_execution_target(
            target,
            resolved_materials=resolved_materials,
            evaluator_materials=evaluator_materials,
        )
        for target in targets
    ):
        raise ShinkaUnavailable("no Shinka-eligible executable target is sealed")
    target_by_id = {target.get("target_id"): target for target in targets}
    if (
        None in target_by_id
        or len(target_by_id) != len(targets)
        or any(type(target_id) is not str or not target_id for target_id in target_by_id)
    ):
        raise ShinkaUnavailable("Shinka execution target IDs are missing or duplicated")
    exported_state = (
        _validate_backend_state(
            previous_backend_state,
            run_id=run_id,
            generation=generation,
            allow_same_generation=False,
        )
        if previous_backend_state
        else {}
    )
    previous_high_water = int(exported_state.get("high_water_mark", 0))
    previous_crosswalk = deepcopy(exported_state.get("candidate_crosswalk", []))
    candidates_by_id = {
        _candidate_identity(candidate): candidate for candidate in candidate_inputs
    }
    if None in candidates_by_id or len(candidates_by_id) != len(candidate_inputs):
        raise ShinkaUnavailable("Shinka candidate dossier identities are invalid")
    roots_by_target: dict[str, dict[str, Any]] = {}
    for target_id, target in target_by_id.items():
        prior_rows = [
            row for row in previous_crosswalk if row.get("target_id") == target_id
        ]
        prior_root_ids = {
            row.get("root_parent_candidate_id") for row in prior_rows
        }
        if prior_rows:
            if len(prior_root_ids) != 1 or None in prior_root_ids:
                raise ShinkaUnavailable(
                    "restored Shinka target has inconsistent root lineage"
                )
            root_id = next(iter(prior_root_ids))
            root = candidates_by_id.get(root_id)
            if root is None:
                raise ShinkaUnavailable(
                    "restored Shinka root parent is absent from Foundry population"
                )
        else:
            root = _parent_dossier_for_target(target, candidate_inputs)
            root_id = _candidate_identity(root)
        if type(root_id) is not str:
            raise ShinkaUnavailable("Shinka root parent identity is invalid")
        target["parent_candidate_id"] = root_id
        roots_by_target[str(target_id)] = deepcopy(dict(root))
    public_targets = [
        {
            key: deepcopy(value)
            for key, value in target.items()
            if key != "candidate_execution_request"
        }
        for target in targets
    ]
    previous_by_backend = {
        row.get("backend_program_id"): row for row in previous_crosswalk
    }
    nonce = secrets.token_hex(32)
    deadline = time.monotonic() + GENERATION_TIMEOUT_SECONDS
    started = False
    admissions: dict[str, dict[str, Any]] = {}
    crosswalk: list[dict[str, Any]] = []
    raw_outputs: list[dict[str, Any]] = []
    raw_evaluations: dict[str, dict[str, Any]] = {}
    public_evaluation_bindings: dict[str, dict[str, Any]] = {}
    request_ids: set[str] = set()
    provider_requests_serviced = 0
    state_recovery_mode = "NO_RECOVERABLE_STATE"

    def generation_failure(message: str) -> ShinkaGenerationFailed:
        return ShinkaGenerationFailed(
            message,
            exported_state,
            raw_evaluations=raw_evaluations,
            public_evaluation_bindings=public_evaluation_bindings,
            provider_requests_serviced=provider_requests_serviced,
            state_recovery_mode=state_recovery_mode,
        )

    def reconcile_exported_crosswalk(state: Mapping[str, Any]) -> None:
        exported_rows = state.get("candidate_crosswalk")
        if type(exported_rows) is not list:
            raise ValueError("Shinka exported no candidate crosswalk")
        new_rows = exported_rows[len(previous_crosswalk) :]
        if len(new_rows) != len(crosswalk):
            raise ValueError("Shinka exported candidate count differs from callbacks")
        by_candidate = {row["candidate_id"]: row for row in new_rows}
        for observed in crosswalk:
            exported = by_candidate.get(observed["candidate_id"])
            if exported is None or any(
                canonical_json(exported.get(key)) != canonical_json(value)
                for key, value in observed.items()
            ):
                raise ValueError(
                    "Shinka exported lineage differs from admitted callbacks"
                )

    with tempfile.TemporaryDirectory(prefix="efoundry-shinka-") as work_dir:
        try:
            process = owned_popen(
                [
                    str(runtime.python),
                    "-I",
                    str(runtime.runner),
                    "--foundry-bridge",
                    BRIDGE_PROTOCOL,
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                cwd=work_dir,
                env=_sanitized_environment(
                    runtime, sandbox_home=Path(work_dir).resolve()
                ),
            )
        except (OSError, OwnedProcessError) as error:
            raise ShinkaUnavailable("Shinka bridge process could not start") from error
        protocol = _Protocol(
            process=process,
            run_nonce=nonce,
            deadline=deadline,
            concealed_material_guard=guard,
        )
        concealed_material_violation = False
        try:
            protocol.send(
                "hello",
                shinka_version=SHINKA_VERSION,
                source_commit=SHINKA_COMMIT,
                wheel_digest=runtime.digests["wheel_digest"],
            )
            hello = protocol.receive({"hello"})
            for key, expected in {
                "shinka_version": SHINKA_VERSION,
                "source_commit": SHINKA_COMMIT,
                "wheel_digest": runtime.digests["wheel_digest"],
            }.items():
                if hello.get(key) != expected:
                    raise ShinkaUnavailable(
                        "Shinka bridge handshake does not match the source pin"
                    )
            protocol.send(
                "start_generation",
                evolution_run_id=run_id,
                generation=generation,
                candidates=candidate_inputs,
                execution_targets=public_targets,
                previous_state=exported_state,
                provider_routes=[
                    {"provider": provider, "model_id": model_id, "effort": effort}
                    for provider, model_id, effort in routes
                ],
            )
            message = protocol.receive({"generation_started"})
            baseline_state = message.get("baseline_state")
            if message.get("generation") != generation or type(baseline_state) is not dict:
                raise ValueError("Shinka started without a current-generation rollback state")
            exported_state = _validate_backend_state(
                baseline_state,
                run_id=run_id,
                generation=generation,
                allow_same_generation=True,
            )
            baseline_result = exported_state["result"]
            if (
                exported_state["high_water_mark"] != previous_high_water
                or exported_state["candidate_crosswalk"] != previous_crosswalk
                or baseline_result.get("provider_requests_serviced") != 0
                or baseline_result.get("raw_evaluations") != {}
                or baseline_result.get("raw_evaluator_outputs") != []
                or baseline_result.get("provider_request_upper_bound") != len(targets)
            ):
                raise ValueError("Shinka rollback state is not the exact restored baseline")
            state_recovery_mode = "BASELINE_ROLLBACK"
            started = True
            state_exported = False
            while True:
                message = protocol.receive(
                    {
                        "provider_request",
                        "admission_request",
                        "execute_request",
                        "state_export",
                        "generation_complete",
                        "generation_failed",
                    }
                )
                message_type = message["type"]
                request_id = message.get("request_id")
                if message_type.endswith("_request"):
                    if (
                        type(request_id) is not str
                        or not request_id
                        or request_id in request_ids
                    ):
                        raise ValueError(
                            "Shinka callback request ID is missing or duplicated"
                        )
                    request_ids.add(request_id)
                if message_type == "provider_request":
                    route = (
                        message.get("provider"),
                        message.get("model_id"),
                        message.get("effort"),
                    )
                    if route not in routes:
                        raise ValueError("Shinka requested an unsealed provider route")
                    prompt = message.get("prompt")
                    output_schema = message.get("output_schema")
                    if (
                        type(prompt) is not str
                        or not prompt
                        or type(output_schema) is not dict
                    ):
                        raise ValueError("Shinka provider request is malformed")
                    provider_requests_serviced += 1
                    response = provider_call(
                        provider=route[0],
                        model_id=route[1],
                        effort=route[2],
                        prompt=prompt,
                        output_schema=output_schema,
                    )
                    if type(response) is not dict:
                        raise ValueError(
                            "provider callback returned no structured object"
                        )
                    _assert_no_hidden_material(response, guard=guard)
                    protocol.send(
                        "provider_response",
                        request_id=request_id,
                        provider=route[0],
                        model_id=route[1],
                        effort=route[2],
                        result=deepcopy(dict(response)),
                    )
                    continue
                if message_type == "admission_request":
                    candidate = message.get(WireToken.LOWER_CANDIDATE.value)
                    if type(candidate) is not dict:
                        raise ValueError("Shinka admission candidate is malformed")
                    target = target_by_id.get(candidate.get("target_id"))
                    if target is None:
                        raise ValueError(
                            "Shinka admission targets an undeclared execution target"
                        )
                    lineage = candidate.get("lineage")
                    parent_ids = (
                        lineage.get("parent_ids") if type(lineage) is dict else None
                    )
                    inspiration_ids = (
                        lineage.get("inspiration_ids")
                        if type(lineage) is dict
                        else None
                    )
                    if (
                        type(parent_ids) is not list
                        or len(parent_ids) != 1
                        or type(parent_ids[0]) is not str
                        or type(inspiration_ids) is not list
                    ):
                        raise ValueError("Shinka admission lineage is malformed")
                    parent = candidates_by_id.get(parent_ids[0])
                    if parent is None:
                        raise ValueError(
                            "Shinka admission parent is absent from Foundry population"
                        )
                    backend_parent_id = candidate.get(
                        "parent_backend_program_id"
                    )
                    prior_parent = previous_by_backend.get(backend_parent_id)
                    if prior_parent is None:
                        root = roots_by_target[str(candidate["target_id"])]
                        root_id = _candidate_identity(root)
                        if (
                            backend_parent_id
                            != _backend_seed_program_id(run_id, target)
                            or parent_ids != [root_id]
                        ):
                            raise ValueError(
                                "Shinka seed parent does not match the sealed root dossier"
                            )
                        parent_source = target["source_text"]
                    else:
                        if (
                            prior_parent.get("candidate_id") != parent_ids[0]
                            or prior_parent.get("target_id")
                            != candidate["target_id"]
                            or type(prior_parent.get("source_text")) is not str
                            or prior_parent.get("source_hash")
                            != sha256_hex(
                                prior_parent["source_text"].encode("utf-8")
                            )
                        ):
                            raise ValueError(
                                "Shinka restored parent crosswalk is inconsistent"
                            )
                        parent_source = prior_parent["source_text"]
                    inspiration_backend_ids = candidate.get(
                        "inspiration_backend_program_ids"
                    )
                    if (
                        type(inspiration_backend_ids) is not list
                        or len(inspiration_backend_ids) != len(inspiration_ids)
                    ):
                        raise ValueError("Shinka inspiration lineage is malformed")
                    for backend_id, candidate_id in zip(
                        inspiration_backend_ids, inspiration_ids, strict=True
                    ):
                        row = previous_by_backend.get(backend_id)
                        if (
                            row is None
                            or row.get("candidate_id") != candidate_id
                            or row.get("target_id") != candidate["target_id"]
                            or candidate_id not in candidates_by_id
                        ):
                            raise ValueError(
                                "Shinka inspiration crosswalk is inconsistent"
                            )
                    _validate_evolved_source(
                        target, candidate, parent_source=parent_source
                    )
                    proposal = _candidate_with_bound_dossier(
                        target=target,
                        candidate=candidate,
                        parent=parent,
                        generation=generation,
                    )
                    admitted = admit_candidate(proposal)
                    if type(admitted) is not dict:
                        raise ValueError(
                            "Foundry admission returned no candidate identity"
                        )
                    _assert_no_hidden_material(
                        admitted,
                        path="admission callback result",
                        guard=guard,
                    )
                    candidate_id = admitted.get("candidate_id")
                    artifact_id = admitted.get("candidate_artifact_id")
                    if (
                        type(candidate_id) is not str
                        or not candidate_id
                        or type(artifact_id) is not str
                        or not artifact_id
                    ):
                        raise ValueError(
                            "Foundry admission omitted the stable candidate identity"
                        )
                    if candidate_id in admissions:
                        raise ValueError(
                            "Foundry admission returned a duplicate candidate identity"
                        )
                    admissions[candidate_id] = {
                        "admitted": deepcopy(dict(admitted)),
                        WireToken.LOWER_CANDIDATE.value: deepcopy(proposal),
                        "target_id": candidate["target_id"],
                    }
                    crosswalk.append(
                        {
                            "backend_program_id": candidate.get(
                                "backend_program_id"
                            ),
                            "candidate_id": candidate_id,
                            "candidate_artifact_id": artifact_id,
                            "target_id": candidate["target_id"],
                            "lineage": deepcopy(proposal.get("lineage")),
                            "parent_backend_program_id": backend_parent_id,
                            "parent_candidate_id": parent_ids[0],
                            "parent_source_hash": candidate.get(
                                "parent_source_hash"
                            ),
                            "inspiration_backend_program_ids": deepcopy(
                                inspiration_backend_ids
                            ),
                            "inspiration_candidate_ids": deepcopy(
                                inspiration_ids
                            ),
                            "root_parent_candidate_id": candidate.get(
                                "root_parent_candidate_id"
                            ),
                            "source_hash": candidate.get("source_hash"),
                            "source_text": candidate.get("source_text"),
                            "generation": generation,
                            "patch_type": candidate.get("patch_type"),
                        }
                    )
                    protocol.send(
                        "admission_response",
                        request_id=request_id,
                        admitted={
                            "candidate_id": candidate_id,
                            "candidate_artifact_id": artifact_id,
                            "backend_program_id": candidate.get(
                                "backend_program_id"
                            ),
                        },
                    )
                    continue
                if message_type == "execute_request":
                    candidate_id = message.get("candidate_id")
                    admitted_entry = admissions.get(candidate_id)
                    if admitted_entry is None:
                        raise ValueError(
                            "Shinka requested execution before Foundry admission"
                        )
                    if message.get("target_id") != admitted_entry["target_id"]:
                        raise ValueError(
                            "Shinka execution target does not match admission"
                        )
                    target = target_by_id[admitted_entry["target_id"]]
                    request = _bind_admitted_execution_request(
                        target,
                        candidate_id,
                        admitted_entry["admitted"],
                    )
                    _assert_no_hidden_material(
                        request,
                        path="candidate execution request",
                        guard=guard,
                    )
                    result = execute_candidate(request)
                    if type(result) is not dict:
                        raise ValueError("S05 execution returned no typed result")
                    _assert_no_hidden_material(result, guard=guard)
                    raw = result.get("raw_evaluator_output")
                    if (
                        type(raw) is not dict
                        or result.get("public_evaluation_status") != WireToken.PASS.value
                        or type(result.get("candidate_output_artifact")) is not dict
                        or type(result.get("public_evaluation")) is not dict
                        or type(result.get("public_evaluation_artifact")) is not dict
                    ):
                        raise ValueError(
                            "S05 execution omitted a candidate-bound public evaluation"
                        )
                    canonical_json(raw)
                    if candidate_id in raw_evaluations:
                        raise ValueError(
                            "S05 execution duplicated a candidate evaluator output"
                        )
                    raw_evaluations[candidate_id] = deepcopy(dict(raw))
                    public_evaluation_bindings[candidate_id] = {
                        "candidate_output_artifact": deepcopy(
                            result["candidate_output_artifact"]
                        ),
                        "public_evaluation": deepcopy(result["public_evaluation"]),
                        "public_evaluation_artifact": deepcopy(
                            result["public_evaluation_artifact"]
                        ),
                    }
                    raw_outputs.append(
                        {
                            "candidate_id": candidate_id,
                            "candidate_artifact_id": admitted_entry["admitted"][
                                "candidate_artifact_id"
                            ],
                            "target_id": admitted_entry["target_id"],
                            "raw_evaluator_output": deepcopy(dict(raw)),
                        }
                    )
                    protocol.send(
                        "execute_response",
                        request_id=request_id,
                        result=deepcopy(dict(raw)),
                    )
                    continue
                if message_type == "state_export":
                    if state_exported or type(message.get("state")) is not dict:
                        raise ValueError(
                            "Shinka exported malformed or duplicate generation state"
                        )
                    exported_state = _validate_backend_state(
                        message["state"],
                        run_id=run_id,
                        generation=generation,
                        allow_same_generation=True,
                    )
                    if (
                        exported_state["high_water_mark"] < previous_high_water
                        or exported_state["candidate_crosswalk"][
                            : len(previous_crosswalk)
                        ]
                        != previous_crosswalk
                    ):
                        raise ValueError(
                            "Shinka state export regressed behind its checkpoint"
                        )
                    reconcile_exported_crosswalk(exported_state)
                    state_recovery_mode = "EXPORTED_CURRENT_GENERATION"
                    state_exported = True
                    continue
                if message_type == "generation_failed":
                    error_type = message.get("error_type")
                    error_message = message.get("error_message")
                    if (
                        type(error_type) is not str
                        or not error_type
                        or len(error_type) > 128
                        or type(error_message) is not str
                        or not error_message
                        or len(error_message) > 2_048
                        or any(ord(character) < 32 for character in error_type)
                        or any(
                            ord(character) < 32 and character not in "\t\n\r"
                            for character in error_message
                        )
                    ):
                        raise ValueError(
                            "Shinka generation failure diagnostic is malformed"
                        )
                    failed_state = message.get("state")
                    if type(failed_state) is dict and failed_state:
                        exported_state = _validate_backend_state(
                            failed_state,
                            run_id=run_id,
                            generation=generation,
                            allow_same_generation=True,
                        )
                        if (
                            exported_state["high_water_mark"] < previous_high_water
                            or exported_state["candidate_crosswalk"][
                                : len(previous_crosswalk)
                            ]
                            != previous_crosswalk
                        ):
                            raise ValueError(
                                "Shinka partial state regressed behind its checkpoint"
                            )
                        reconcile_exported_crosswalk(exported_state)
                        failed_result = exported_state["result"]
                        if (
                            failed_result.get("provider_requests_serviced")
                            != provider_requests_serviced
                            or failed_result.get("raw_evaluations")
                            != raw_evaluations
                            or failed_result.get("raw_evaluator_outputs")
                            != raw_outputs
                        ):
                            raise ValueError(
                                "Shinka partial checkpoint does not reconcile callbacks"
                            )
                        state_recovery_mode = "EXPORTED_CURRENT_GENERATION"
                    raise generation_failure(
                        "Shinka generation reported a batch failure: "
                        f"{error_type}: {error_message}"
                    )
                if not state_exported:
                    raise ValueError(
                        "Shinka completed before quiescent state export"
                    )
                result = message.get("result")
                if type(result) is not dict:
                    raise ValueError("Shinka completion is malformed")
                if result != exported_state.get("result"):
                    raise ValueError(
                        "Shinka completion result does not match the exported checkpoint"
                    )
                signals = result.get("advisory_backend_signals", {})
                if (
                    type(signals) is not dict
                    or sorted(set(signals) - _ADVISORY_SIGNAL_KEYS)
                ):
                    raise ValueError(
                        "Shinka returned an unclassified backend signal"
                    )
                if (
                    result.get("raw_evaluations") != raw_evaluations
                    or result.get("raw_evaluator_outputs") != raw_outputs
                    or {
                        item.get("candidate_id")
                        for item in result.get("admitted_candidates", [])
                        if type(item) is dict
                    }
                    != set(admissions)
                    or result.get("provider_requests_serviced")
                    != provider_requests_serviced
                    or result.get("provider_request_upper_bound") != len(targets)
                ):
                    raise ValueError(
                        "Shinka checkpoint does not reconcile parent-owned callbacks"
                    )
                _assert_no_hidden_material(result, guard=guard)
                protocol.send("quiesce", generation=generation)
                quiesced = protocol.receive({"quiesced"})
                if quiesced.get("generation") != generation:
                    raise ValueError("Shinka quiesced the wrong generation")
                response = {
                    "backend": "shinka",
                    "generation": generation,
                    "result": {
                        "admitted_candidates": [
                            deepcopy(item["admitted"])
                            for item in admissions.values()
                        ],
                        "candidate_crosswalk": crosswalk,
                        "raw_evaluator_outputs": raw_outputs,
                        "raw_evaluations": raw_evaluations,
                        "public_evaluation_bindings": deepcopy(
                            public_evaluation_bindings
                        ),
                        "advisory_backend_signals": deepcopy(signals),
                        "provider_requests_serviced": provider_requests_serviced,
                        "provider_request_upper_bound": len(targets),
                        "provider_request_count_policy": result[
                            "provider_request_count_policy"
                        ],
                    },
                    "state": exported_state,
                    "state_hash": sha256_hex(canonical_json(exported_state)),
                    "runtime_artifact_digests": deepcopy(runtime.digests),
                }
                _assert_no_hidden_material(
                    response,
                    path="Shinka generation result",
                    guard=guard,
                )
                return response
        except ConcealedMaterialViolation:
            concealed_material_violation = True
            raise
        except ShinkaGenerationFailed:
            raise
        except ShinkaUnavailable as error:
            if started:
                raise generation_failure(
                    "Shinka became unavailable after the batch started"
                ) from error
            raise
        except BaseException as error:
            if started:
                raise generation_failure(
                    "Shinka generation failed after the batch started"
                ) from error
            raise ShinkaUnavailable(
                "Shinka bridge failed before the batch started"
            ) from error
        finally:
            try:
                quiesce_owned_process(process)
            except OwnedProcessError as error:
                if concealed_material_violation:
                    raise ConcealedMaterialViolation(
                        "concealed material was refused and the Shinka process did not quiesce"
                    ) from error
                if started:
                    raise generation_failure(
                        "Shinka process tree did not quiesce after the batch started"
                    ) from error
                # Pre-start fallback is safe only after the auxiliary tree is
                # gone. Surface an unrecoverable generation failure here so
                # the native lane cannot overlap an unquiesced backend.
                raise generation_failure(
                    "Shinka process tree did not quiesce before fallback"
                ) from error


__all__ = [
    "BRIDGE_PROTOCOL",
    "COMMAND_ENV",
    "COMPATIBILITY_PATCH_INVENTORY_ENV",
    "LOCK_ENV",
    "RUNTIME_MANIFEST_ENV",
    "RUNNER_ENV",
    "SHINKA_COMMIT",
    "SHINKA_VERSION",
    "SOURCE_INVENTORY_ENV",
    "WHEEL_ENV",
    "WHEEL_INVENTORY_ENV",
    "ConcealedMaterialViolation",
    "ShinkaGenerationFailed",
    "ShinkaUnavailable",
    "eligible_execution_target",
    "run_shinka_generation",
]
