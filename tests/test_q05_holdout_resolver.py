"""Exact aggregate reconciliation for Q05 concealed holdout partitions."""

from __future__ import annotations

import base64
from unittest.mock import Mock

import pytest

from epistemic_foundry.domain.hashing import canonical_json, hash_excluding, sha256_hex
from epistemic_foundry.evaluation.v4_q05.holdout_resolver import (
    HoldoutResolutionRefused,
    INSTALLED_VERIFIER_PRINCIPAL_ID,
    INSTALLED_VERIFIER_PRINCIPAL_TYPE,
    evaluate_hidden,
)
from epistemic_foundry.security.concealed_material import (
    MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES,
)
from epistemic_foundry.verifier_firewall import (
    build_evaluator_bundle,
    build_holdout_manifest,
)


_HANDLES = (
    "opaque://holdout/hidden/q05-1",
    "opaque://holdout/hidden/q05-2",
)
_DEFAULT_CONTENTS = (
    b"q05 concealed blob one",
    b"q05 concealed blob two",
)
_SEALED_AT = "2026-08-24T00:00:00+00:00"


def _sealed_inputs(
    contents: tuple[bytes, bytes] = _DEFAULT_CONTENTS,
) -> tuple[dict, dict]:
    manifest = build_holdout_manifest(
        evaluator_id="EVAL-Q05-TEST",
        split_strategy="temporal",
        public_partition_refs=[],
        hidden_partition_handles=_HANDLES,
        ood_partition_handles=[],
        adversarial_partition_handles=[],
        content_hashes=[sha256_hex(content) for content in contents],
        holdout_read_principal_ids=[INSTALLED_VERIFIER_PRINCIPAL_ID],
        log_redaction_policy="redact all concealed holdout material",
        cache_isolation_policy="isolated verifier-only cache",
        holdout_id="HO-Q05-TEST",
        sealed_at=_SEALED_AT,
    )
    digests = [sha256_hex(f"q05-bundle-field-{index}".encode()) for index in range(6)]
    bundle = build_evaluator_bundle(
        evaluator_version="1.0.0",
        code_artifact_id="ART-EVALUATOR-CODE-Q05",
        code_hash=digests[0],
        metric_contract_hash=digests[1],
        environment_digest=digests[2],
        dependency_lock_hash=digests[3],
        data_contract_hash=digests[4],
        policy_bundle_hash=digests[5],
        qualification_report_id="EQR-Q05-TEST",
        holdout_manifest_id=manifest["holdout_id"],
        evaluator_id=manifest["evaluator_id"],
        sealed_at=_SEALED_AT,
    )
    return manifest, bundle


def _evaluate(
    *,
    manifest: dict,
    bundle: dict,
    resolve_handle: object,
    verify_hidden: object,
    verifier_request: object | None = None,
) -> dict:
    manifest_bytes = canonical_json(manifest)
    candidate_output_value = {
        "candidate_id": "CAND-Q05-TEST",
        "prediction": "bounded public prediction",
    }
    candidate_output_hash = sha256_hex(canonical_json(candidate_output_value))
    public_evaluation_value = {
        "candidate_id": "CAND-Q05-TEST",
        "status": "PASS",
    }
    public_evaluation_hash = sha256_hex(
        canonical_json(public_evaluation_value)
    )
    bound_request = {
        "candidate_id": "CAND-Q05-TEST",
        "candidate_artifact_id": "HG-Q05-TEST",
        "candidate_output_artifact_id": "ART-CANDIDATE-OUTPUT-Q05",
        "candidate_output_artifact_hash": candidate_output_hash,
        "candidate_output_artifact": {
            "artifact_id": "ART-CANDIDATE-OUTPUT-Q05",
            "artifact_type": "candidate_output",
            "content_hash": candidate_output_hash,
            "value": candidate_output_value,
        },
        "public_evaluation_artifact_id": "ART-PUBLIC-EVALUATION-Q05",
        "public_evaluation_artifact_hash": public_evaluation_hash,
        "public_evaluation_artifact": {
            "artifact_id": "ART-PUBLIC-EVALUATION-Q05",
            "artifact_type": "public_evaluation",
            "content_hash": public_evaluation_hash,
            "value": public_evaluation_value,
        },
        "evaluator_bundle_id": bundle["evaluator_id"],
        "evaluator_bundle_hash": bundle["bundle_hash"],
        "fitness_vector_id": "FV-Q05-TEST",
        "fitness_vector_hash": sha256_hex(b"q05-public-fitness-vector"),
        "requires_admitted_candidate": True,
    }
    return evaluate_hidden(
        evaluator_bundle=bundle,
        manifest_bytes=manifest_bytes,
        expected_manifest_content_hash=sha256_hex(manifest_bytes),
        expected_holdout_id=manifest["holdout_id"],
        effective_holdout_read_principal_ids=[INSTALLED_VERIFIER_PRINCIPAL_ID],
        authenticated_principal_id=INSTALLED_VERIFIER_PRINCIPAL_ID,
        authenticated_principal_type=INSTALLED_VERIFIER_PRINCIPAL_TYPE,
        authenticated_role="independent_verifier",
        resolve_handle=resolve_handle,  # type: ignore[arg-type]
        verify_hidden=verify_hidden,  # type: ignore[arg-type]
        verifier_request=(
            bound_request
            if verifier_request is None
            else verifier_request
        ),  # type: ignore[arg-type]
    )


def test_rejects_content_hash_reused_by_a_different_handle() -> None:
    shared_bytes = b"q05 concealed blob reused across handles"
    distinct_bytes = b"q05 distinct declared blob"
    manifest, bundle = _sealed_inputs((shared_bytes, distinct_bytes))
    shared_hash = manifest["content_hashes"][0]
    seen_handles: list[str] = []

    def resolve_handle(handle: str) -> dict:
        seen_handles.append(handle)
        return {"handle": handle, "content_hash": shared_hash, "bytes": shared_bytes}

    verifier = Mock(return_value={"status": "PASS"})

    with pytest.raises(HoldoutResolutionRefused, match="same content hash"):
        _evaluate(
            manifest=manifest,
            bundle=bundle,
            resolve_handle=resolve_handle,
            verify_hidden=verifier,
        )

    assert seen_handles == list(_HANDLES)
    verifier.assert_not_called()


def test_rejects_declared_hash_cardinality_mismatch_before_resolution() -> None:
    manifest, bundle = _sealed_inputs()
    manifest["content_hashes"] = manifest["content_hashes"][:1]
    manifest["manifest_hash"] = hash_excluding(manifest, "manifest_hash")
    resolver = Mock()
    verifier = Mock(return_value={"status": "PASS"})

    with pytest.raises(HoldoutResolutionRefused, match="cardinality"):
        _evaluate(
            manifest=manifest,
            bundle=bundle,
            resolve_handle=resolver,
            verify_hidden=verifier,
        )

    resolver.assert_not_called()
    verifier.assert_not_called()


def test_rejects_oversized_partition_before_hidden_verifier() -> None:
    oversized = b"x" * (MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES + 1)
    contents = (oversized, _DEFAULT_CONTENTS[1])
    manifest, bundle = _sealed_inputs(contents)
    content_by_handle = dict(zip(_HANDLES, contents, strict=True))

    def resolve_handle(handle: str) -> dict:
        content = content_by_handle[handle]
        return {
            "handle": handle,
            "content_hash": sha256_hex(content),
            "bytes": content,
        }

    verifier = Mock(return_value={"status": "PASS"})
    with pytest.raises(HoldoutResolutionRefused, match="bounded verification budget"):
        _evaluate(
            manifest=manifest,
            bundle=bundle,
            resolve_handle=resolve_handle,
            verify_hidden=verifier,
        )

    verifier.assert_not_called()


def test_rejects_nested_deepcopy_trap_before_secret_resolution() -> None:
    class DeepcopyTrap:
        calls = 0

        def __deepcopy__(self, memo: dict) -> object:
            type(self).calls += 1
            raise AssertionError("caller-controlled deepcopy ran")

    manifest, bundle = _sealed_inputs()
    resolver = Mock()
    verifier = Mock(return_value={"status": "PASS"})

    with pytest.raises(HoldoutResolutionRefused, match="exact detached finite JSON"):
        _evaluate(
            manifest=manifest,
            bundle=bundle,
            resolve_handle=resolver,
            verify_hidden=verifier,
            verifier_request={"nested": {"trap": DeepcopyTrap()}},
        )

    assert DeepcopyTrap.calls == 0
    resolver.assert_not_called()
    verifier.assert_not_called()


def test_rejects_str_subclass_handle_without_invoking_equality() -> None:
    class EqualitySpoof(str):
        comparisons = 0

        def __eq__(self, other: object) -> bool:
            type(self).comparisons += 1
            return True

        def __ne__(self, other: object) -> bool:
            type(self).comparisons += 1
            return False

    manifest, bundle = _sealed_inputs()
    first_content = _DEFAULT_CONTENTS[0]

    def resolve_handle(handle: str) -> dict:
        return {
            "handle": EqualitySpoof(handle),
            "content_hash": sha256_hex(first_content),
            "bytes": first_content,
        }

    verifier = Mock(return_value={"status": "PASS"})

    with pytest.raises(HoldoutResolutionRefused, match="handle and declared hash"):
        _evaluate(
            manifest=manifest,
            bundle=bundle,
            resolve_handle=resolve_handle,
            verify_hidden=verifier,
        )

    assert EqualitySpoof.comparisons == 0
    verifier.assert_not_called()


@pytest.mark.parametrize("leak_kind", ("wrapped_base64", "malformed_percent"))
def test_rejects_encoded_secret_from_hidden_verifier_result(
    leak_kind: str,
) -> None:
    manifest, bundle = _sealed_inputs()
    content_by_handle = dict(zip(_HANDLES, _DEFAULT_CONTENTS, strict=True))

    def resolve_handle(handle: str) -> dict:
        content = content_by_handle[handle]
        return {
            "handle": handle,
            "content_hash": sha256_hex(content),
            "bytes": content,
        }

    secret = _DEFAULT_CONTENTS[0]
    if leak_kind == "wrapped_base64":
        leaked = (
            "A"
            + base64.urlsafe_b64encode(b"prefix:" + secret + b":suffix")
            .decode("ascii")
            .rstrip("=")
            + "A"
        )
    else:
        leaked = "".join(f"%{octet:02X}" for octet in secret) + "%ZZ"

    def verify_hidden(request: dict, _partitions: tuple[dict, ...]) -> dict:
        return {**request, "diagnostic": leaked, "status": "PASS"}

    with pytest.raises(HoldoutResolutionRefused, match="concealed material"):
        _evaluate(
            manifest=manifest,
            bundle=bundle,
            resolve_handle=resolve_handle,
            verify_hidden=verify_hidden,
        )


def _contains_secret_marker(
    value: object,
    marker: bytes,
    seen: set[int] | None = None,
) -> bool:
    if seen is None:
        seen = set()
    value_id = id(value)
    if value_id in seen:
        return False
    seen.add(value_id)
    if type(value) is bytes:
        return marker in value
    if type(value) is str:
        return marker.decode("ascii") in value
    if type(value) is dict:
        return any(
            _contains_secret_marker(key, marker, seen)
            or _contains_secret_marker(item, marker, seen)
            for key, item in value.items()
        )
    if type(value) in (list, tuple, set, frozenset):
        return any(_contains_secret_marker(item, marker, seen) for item in value)
    return False


def test_public_refusal_chain_and_owned_frames_do_not_retain_secret_bytes() -> None:
    secret_marker = b"Q05-CONCEALED-TRACE-SECRET"
    contents = (secret_marker, b"q05 second distinct concealed blob")
    manifest, bundle = _sealed_inputs(contents)
    content_by_handle = dict(zip(_HANDLES, contents, strict=True))

    def resolve_handle(handle: str) -> dict:
        content = content_by_handle[handle]
        return {
            "handle": handle,
            "content_hash": sha256_hex(content),
            "bytes": content,
        }

    def verify_hidden(request: dict, partitions: tuple[dict, ...]) -> dict:
        concealed = partitions[0]["bytes"]
        raise RuntimeError(concealed)

    with pytest.raises(HoldoutResolutionRefused, match="verifier execution") as excinfo:
        _evaluate(
            manifest=manifest,
            bundle=bundle,
            resolve_handle=resolve_handle,
            verify_hidden=verify_hidden,
        )

    assert excinfo.value.__cause__ is None
    assert excinfo.value.__context__ is None
    pending = [excinfo.value]
    seen_exceptions: set[int] = set()
    owned_frame_count = 0
    while pending:
        current = pending.pop()
        if id(current) in seen_exceptions:
            continue
        seen_exceptions.add(id(current))
        assert not _contains_secret_marker(current.args, secret_marker)
        assert not _contains_secret_marker(vars(current), secret_marker)
        traceback = current.__traceback__
        while traceback is not None:
            frame = traceback.tb_frame
            if frame.f_globals.get("__name__") == evaluate_hidden.__module__:
                owned_frame_count += 1
                assert not _contains_secret_marker(frame.f_locals, secret_marker)
            traceback = traceback.tb_next
        if current.__cause__ is not None:
            pending.append(current.__cause__)
        if current.__context__ is not None:
            pending.append(current.__context__)

    assert owned_frame_count > 0
