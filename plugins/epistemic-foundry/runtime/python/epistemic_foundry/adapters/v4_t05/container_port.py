"""Bind T05 candidate execution to the concrete Phase-1 container boundary."""

from __future__ import annotations

import os
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from ...security.container_executor import (
    CandidateContainerRefused,
    create_candidate_container_executor,
)


def create_phase1_candidate_container_port(
    *,
    execution_authority_id: str,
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
    """Create the T05 port with one execution authority fixed by composition."""
    if type(execution_authority_id) is not str or not execution_authority_id:
        raise CandidateContainerRefused(
            "execution_authority_id must be a non-empty built-in string"
        )
    authority_id = execution_authority_id
    execute_phase1 = create_candidate_container_executor(
        runtime_executable=runtime_executable,
        trusted_runtime_parent=trusted_runtime_parent,
        expected_runtime_sha256=expected_runtime_sha256,
        trusted_host_cwd=trusted_host_cwd,
        resolve_candidate_artifact=resolve_candidate_artifact,
        resolve_execution_authority=resolve_execution_authority,
        trusted_candidate_artifact_byte_cap=trusted_candidate_artifact_byte_cap,
        trusted_stdin_byte_cap=trusted_stdin_byte_cap,
        trusted_output_byte_cap=trusted_output_byte_cap,
    )

    def execute_candidate_container(
        *,
        execution_qualification: Mapping[str, Any],
        expected_evaluator_bundle_hash: str,
        expected_evaluator_bundle_id: str,
        expected_holdout_manifest_id: str,
        expected_target_id: str,
        expected_candidate_content_hash: str,
        expected_implementation_source: bool,
        expected_implementation_source_hash: str | None,
        candidate_artifact_id: str,
        image_reference: str,
        entrypoint: str,
        argv: Sequence[str],
        stdin_text: str = "",
        network_requested: bool = False,
    ) -> dict[str, Any]:
        return execute_phase1(
            candidate_artifact_id=candidate_artifact_id,
            execution_authority_id=authority_id,
            execution_qualification=execution_qualification,
            expected_evaluator_bundle_hash=expected_evaluator_bundle_hash,
            expected_evaluator_bundle_id=expected_evaluator_bundle_id,
            expected_holdout_manifest_id=expected_holdout_manifest_id,
            expected_target_id=expected_target_id,
            expected_candidate_content_hash=expected_candidate_content_hash,
            expected_implementation_source=expected_implementation_source,
            expected_implementation_source_hash=expected_implementation_source_hash,
            image_reference=image_reference,
            entrypoint=entrypoint,
            argv=argv,
            stdin_text=stdin_text,
            network_requested=network_requested,
        )

    return execute_candidate_container


__all__ = ["create_phase1_candidate_container_port"]
