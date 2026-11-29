"""CLI surface: typed exit codes and honest maturity reporting."""

from __future__ import annotations

import base64
import io
import json
import sys
from hashlib import sha256

import pytest

from epistemic_foundry.cli.main import (
    EXIT_CODES,
    _research_snapshot_transport_bytes,
    main,
)
from epistemic_foundry.cli.internal_transport import (
    QUALIFY_EVOLUTION_RUN,
    VALIDATE_JSON,
    VALIDATE_JSON_BATCH,
    main as internal_transport_main,
)
from epistemic_foundry.contracts import repo_root
from epistemic_foundry.domain.status import ExitStatus
from epistemic_foundry.domain.hashing import canonical_json, hash_excluding
from epistemic_foundry.noetic_ledger import NoeticLedger
from epistemic_foundry.verifier_firewall import (
    build_evaluator_bundle,
    build_holdout_manifest,
)


def _stdin_from_bytes(payload: bytes) -> io.TextIOWrapper:
    return io.TextIOWrapper(io.BytesIO(payload), encoding="utf-8")


def test_research_snapshot_transport_preserves_domain_hashed_number_tokens() -> None:
    snapshot = {
        "execution_targets": [
            {"candidate_execution_request": {"budget_envelope": {"amount": 0.0}}}
        ]
    }

    raw = _research_snapshot_transport_bytes(snapshot)

    assert b'"amount":0.0' in raw
    assert type(
        json.loads(raw)["execution_targets"][0]["candidate_execution_request"][
            "budget_envelope"
        ]["amount"]
    ) is float


def test_every_typed_outcome_has_a_distinct_exit_code() -> None:
    """A caller must be able to tell BLOCKED from FAIL from success."""
    assert set(EXIT_CODES) == set(ExitStatus)
    assert len(set(EXIT_CODES.values())) == len(EXIT_CODES)
    assert EXIT_CODES[ExitStatus.PASS] == 0
    assert all(
        code != 0
        for status, code in EXIT_CODES.items()
        if status is not ExitStatus.PASS
    )


def test_status_reports_partial_implementation(capsys) -> None:
    """`status` must not imply a working plugin."""
    assert main(["--json", "status"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["runtime_status"] == "PARTIAL_IMPLEMENTATION"
    assert payload["release_level"] == "SPEC_BUNDLE"
    assert "noetic_ledger" in payload["implemented"]
    assert payload["canonical_schemas_loaded"] == 128


def test_status_still_refuses_to_claim_plugin_alpha(capsys) -> None:
    """Having a package for every component does not advance the release level.

    PLUGIN_ALPHA requires install-matrix, sandbox, hook-degradation, and UI
    evidence that no unit test supplies, so the runtime must keep reporting
    SPEC_BUNDLE and PARTIAL_IMPLEMENTATION.

    Corrected 2026-08-02: this test previously also asserted
    ``specified_only == []``. That assertion did not test the refusal its name
    describes — it *required* the maturity report to claim that nothing is
    specified-only, which is how `retrieval`, `providers` and `shinka_adapter`
    came to be reported as implemented while none of them could execute. An
    empty specified-only list is a claim about the world, not an invariant, and
    a test must not pin it.
    """
    main(["--json", "status"])
    payload = json.loads(capsys.readouterr().out)
    assert payload["release_level"] == "SPEC_BUNDLE"
    assert payload["runtime_status"] == "PARTIAL_IMPLEMENTATION"
    assert "production" in payload["note"] or "working-plugin" in payload["note"]


def test_status_does_not_list_a_component_as_both_states(capsys) -> None:
    main(["--json", "status"])
    payload = json.loads(capsys.readouterr().out)
    assert not set(payload["implemented"]) & set(payload["specified_only"])


def test_implemented_list_matches_the_shipped_packages(capsys) -> None:
    """The maturity report must track the code, not a stale hand-edited list.

    Claiming a component is implemented when no package exists is exactly the
    overclaim `docs/status_taxonomy.md` separates SPECIFIED from IMPLEMENTED to
    prevent, so the claim is checked against the filesystem.

    Corrected 2026-08-02: the previous version also asserted that a
    specified-only component has NO package directory. That encoded
    "a package exists therefore the component is implemented", which is false
    and was the mechanism by which the overclaim was enforced: a component can
    ship its verification half (contracts, gates, refusals) while its execution
    half does not exist at all. `retrieval` has lane-coverage gates but no
    index, `providers` has neutrality assertions but no transport. Both have
    packages and neither is implemented.

    The invariant kept is the one that is actually true: every shipped component
    package must be classified, so a new package cannot silently escape the
    maturity report in either direction.

    Corrected again after review: an earlier version of this docstring called
    that "strictly stronger than before". It is not. The old assertion said
    ``specified_only`` and the package listing are disjoint; the new one says
    ``specified_only`` is drawn from it. Those are close to negations of each
    other, so the claim is incomparable, not stronger, and describing it as a
    strengthening overstated the change in the same direction the correction was
    supposed to fix. The same review also removed a check that ``specified_only``
    may only name shipped packages: `docs/status_taxonomy.md` defines SPECIFIED
    as a normative contract with production code *not* implied, so a
    specified-only capability with no package at all is exactly the case the
    taxonomy exists to express, and forbidding it would have made the maturity
    report a pure function of the directory listing.
    """
    main(["--json", "status"])
    payload = json.loads(capsys.readouterr().out)
    package_root = repo_root() / "src" / "epistemic_foundry"
    implemented = set(payload["implemented"])
    specified_only = set(payload["specified_only"])

    for name in implemented:
        assert (package_root / name).is_dir(), (
            f"{name} is claimed implemented but has no package"
        )

    shipped = {
        entry.name
        for entry in package_root.iterdir()
        if entry.is_dir()
        and (entry / "__init__.py").is_file()
        and not entry.name.startswith("_")
        and entry.name != "cli"
    }
    unclassified = shipped - implemented - specified_only
    assert not unclassified, (
        f"shipped component packages missing from the maturity report: {sorted(unclassified)}"
    )
    # No converse assertion. A specified-only component is permitted to have no
    # package: that is what SPECIFIED means. Constraining it to shipped names
    # would quietly convert this report into a directory listing.


def test_validate_passes_a_conformant_artifact(capsys) -> None:
    sample = repo_root() / "examples" / "sample_forge-session-state.json"
    assert main(["--json", "validate", "forge-session-state", str(sample)]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["outcome"] == "PASS"
    assert payload["error_count"] == 0


def test_validate_fails_a_nonconformant_artifact(tmp_path, capsys) -> None:
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"session_id": "FS-001"}), encoding="utf-8")
    assert (
        main(["--json", "validate", "forge-session-state", str(bad)])
        == EXIT_CODES[ExitStatus.FAIL]
    )
    payload = json.loads(capsys.readouterr().out)
    assert payload["outcome"] == "FAIL"
    assert payload["error_count"] > 0


def test_validate_unknown_schema_is_spec_gap(tmp_path, capsys) -> None:
    """An undefined contract is a SPEC_GAP, not a generic failure."""
    artifact = tmp_path / "a.json"
    artifact.write_text("{}", encoding="utf-8")
    code = main(["--json", "validate", "no-such-contract", str(artifact)])
    assert code == EXIT_CODES[ExitStatus.SPEC_GAP]
    assert json.loads(capsys.readouterr().out)["outcome"] == "SPEC_GAP"


def _content_hash(payload: bytes) -> str:
    return f"sha256:{sha256(payload).hexdigest()}"


def _qualification_materials() -> tuple[dict, bytes, bytes, bytes]:
    sample = repo_root() / "examples" / "sample_evolution-run-spec.json"
    run_spec = json.loads(sample.read_text(encoding="utf-8"))
    evaluator_id = run_spec["evaluator_bundle_id"]
    holdout_id = run_spec["holdout_manifest_id"]
    holdout = build_holdout_manifest(
        evaluator_id=evaluator_id,
        split_strategy="temporal",
        public_partition_refs=["ART-HOLDOUT-PUBLIC-QUALIFICATION"],
        hidden_partition_handles=["opaque://holdout/qualification/hidden"],
        ood_partition_handles=[],
        adversarial_partition_handles=[],
        content_hashes=["sha256:" + "1" * 64],
        holdout_read_principal_ids=[],
        log_redaction_policy="redact concealed qualification handles",
        cache_isolation_policy="isolated qualification cache",
        holdout_id=holdout_id,
        sealed_at="2026-07-30T00:00:00Z",
    )
    evaluator = build_evaluator_bundle(
        evaluator_version="4.0.0",
        code_artifact_id="ART-EVALUATOR-CODE-QUALIFICATION",
        code_hash="sha256:" + "2" * 64,
        metric_contract_hash="sha256:" + "3" * 64,
        environment_digest="sha256:" + "4" * 64,
        dependency_lock_hash="sha256:" + "5" * 64,
        data_contract_hash="sha256:" + "6" * 64,
        policy_bundle_hash="sha256:" + "7" * 64,
        qualification_report_id="EQR-QUALIFICATION",
        holdout_manifest_id=holdout_id,
        evaluator_id=evaluator_id,
        sealed_at="2026-07-30T00:00:00Z",
    )
    evaluator_bytes = canonical_json(evaluator)
    holdout_bytes = canonical_json(holdout)
    run_spec["resolved_refs"]["evaluator_bundle"]["logical_id"] = evaluator_id
    run_spec["resolved_refs"]["evaluator_bundle"]["content_hash"] = _content_hash(
        evaluator_bytes
    )
    run_spec["resolved_refs"]["holdout_manifest"]["logical_id"] = holdout_id
    run_spec["resolved_refs"]["holdout_manifest"]["content_hash"] = _content_hash(
        holdout_bytes
    )
    run_spec["spec_hash"] = hash_excluding(run_spec, "spec_hash")
    return run_spec, canonical_json(run_spec), evaluator_bytes, holdout_bytes


def _qualification_transport(
    run_spec_bytes: bytes,
    evaluator_bundle_bytes: bytes,
    holdout_manifest_bytes: bytes,
    **extra: object,
) -> bytes:
    return canonical_json(
        {
            "run_spec_base64": base64.b64encode(run_spec_bytes).decode("ascii"),
            "evaluator_bundle_base64": base64.b64encode(
                evaluator_bundle_bytes
            ).decode("ascii"),
            "holdout_manifest_base64": base64.b64encode(
                holdout_manifest_bytes
            ).decode("ascii"),
            **extra,
        }
    )


def _invoke_private_qualification(
    monkeypatch,
    run_spec_bytes: bytes,
    evaluator_bundle_bytes: bytes,
    holdout_manifest_bytes: bytes,
    **extra: object,
) -> int:
    monkeypatch.setattr(
        sys,
        "stdin",
        _stdin_from_bytes(
            _qualification_transport(
                run_spec_bytes,
                evaluator_bundle_bytes,
                holdout_manifest_bytes,
                **extra,
            )
        ),
    )
    return internal_transport_main(QUALIFY_EVOLUTION_RUN)


def test_private_transport_is_absent_from_public_cli() -> None:
    for operation in (
        QUALIFY_EVOLUTION_RUN,
        "_validate-json-batch-stdin",
        "_validate-json-stdin",
    ):
        with pytest.raises(SystemExit):
            main([operation])


def test_private_validation_transport_requires_exact_internal_arguments(
    monkeypatch, capsys
) -> None:
    monkeypatch.setattr(sys, "stdin", _stdin_from_bytes(b"{}"))
    assert internal_transport_main(
        VALIDATE_JSON, ("--", "forge-session-state")
    ) == EXIT_CODES[ExitStatus.FAIL]
    assert json.loads(capsys.readouterr().out)["error_code"] == (
        "SCHEMA_VALIDATION_FAILED"
    )
    with pytest.raises(ValueError, match="arguments"):
        internal_transport_main(VALIDATE_JSON)


def test_private_batch_validation_checks_multiple_exact_artifacts_once(
    monkeypatch, capsys
) -> None:
    scope = {
        "domain": None,
        "population": None,
        "entity_type": None,
        "entity_subtype": None,
        "unit_of_analysis": None,
        "setting": None,
        "geography": None,
        "jurisdiction": None,
        "language": None,
        "lifecycle_stage": None,
        "spatial_scale": None,
        "temporal_scale": None,
        "time_period": None,
        "measurement_time": None,
        "intervention_or_exposure": None,
        "comparator": None,
        "inclusion_criteria": [],
        "exclusion_criteria": [],
        "conditions": {},
        "domain_extensions": {},
    }
    encoded = base64.b64encode(canonical_json(scope)).decode("ascii")
    transport = canonical_json(
        {
            "items": [
                {"schema": "scope-vector", "payload_base64": encoded},
                {"schema": "scope-vector", "payload_base64": encoded},
            ]
        }
    )
    monkeypatch.setattr(sys, "stdin", _stdin_from_bytes(transport))

    assert internal_transport_main(VALIDATE_JSON_BATCH) == 0
    assert json.loads(capsys.readouterr().out) == {"validated_count": 2}


def _decode_evolution_run_qualification(output: str) -> tuple[dict, dict]:
    envelope = json.loads(output)
    assert set(envelope) == {
        "canonical_run_spec_base64",
        "evaluator_bundle_content_hash",
        "evaluator_bundle_hash",
        "evaluator_bundle_id",
        "evolution_run_id",
        "holdout_manifest_content_hash",
        "holdout_manifest_hash",
        "holdout_manifest_id",
        "spec_hash",
    }
    canonical = base64.b64decode(
        envelope["canonical_run_spec_base64"], validate=True
    )
    return envelope, json.loads(canonical)


def test_private_evolution_run_qualification_rebuilds_the_complete_spec(
    monkeypatch, capsys
) -> None:
    expected, run_spec_bytes, evaluator_bytes, holdout_bytes = (
        _qualification_materials()
    )

    assert (
        _invoke_private_qualification(
            monkeypatch, run_spec_bytes, evaluator_bytes, holdout_bytes
        )
        == 0
    )
    envelope, rebuilt = _decode_evolution_run_qualification(
        capsys.readouterr().out
    )
    assert rebuilt == expected
    assert envelope["evolution_run_id"] == expected["evolution_run_id"]
    assert envelope["evaluator_bundle_id"] == expected["evaluator_bundle_id"]
    assert envelope["evaluator_bundle_content_hash"] == expected[
        "resolved_refs"
    ]["evaluator_bundle"]["content_hash"]
    assert envelope["holdout_manifest_id"] == expected["holdout_manifest_id"]
    assert envelope["holdout_manifest_content_hash"] == expected[
        "resolved_refs"
    ]["holdout_manifest"]["content_hash"]
    assert envelope["spec_hash"] == expected["spec_hash"]
    assert envelope["evaluator_bundle_hash"] == json.loads(evaluator_bytes)[
        "bundle_hash"
    ]
    assert envelope["holdout_manifest_hash"] == json.loads(holdout_bytes)[
        "manifest_hash"
    ]


def test_private_evolution_run_qualification_preserves_fractional_parameters_and_long_ids(
    monkeypatch, capsys
) -> None:
    payload, _, evaluator_bytes, holdout_bytes = _qualification_materials()
    payload["evolution_run_id"] = f'ER-{"x" * 600}'
    remote_model = payload["resolved_refs"]["provider_adapter_manifest"][
        "remote_models"
    ][0]
    remote_model["decoding_parameters"]["temperature"] = 0.2
    payload["spec_hash"] = hash_excluding(payload, "spec_hash")
    assert _invoke_private_qualification(
        monkeypatch, canonical_json(payload), evaluator_bytes, holdout_bytes
    ) == 0
    envelope, rebuilt = _decode_evolution_run_qualification(
        capsys.readouterr().out
    )
    assert rebuilt == payload
    assert envelope["evolution_run_id"] == payload["evolution_run_id"]


def test_private_evolution_run_qualification_preserves_schema_valid_big_integers(
    monkeypatch, capsys
) -> None:
    payload, _, evaluator_bytes, holdout_bytes = _qualification_materials()
    payload["max_generations"] = 9_007_199_254_740_993
    payload["max_candidates"] = 9_007_199_254_740_995
    payload["random_seed"] = 9_007_199_254_740_997
    payload["spec_hash"] = hash_excluding(payload, "spec_hash")
    assert _invoke_private_qualification(
        monkeypatch, canonical_json(payload), evaluator_bytes, holdout_bytes
    ) == 0
    _, rebuilt = _decode_evolution_run_qualification(capsys.readouterr().out)
    assert rebuilt == payload


def test_private_evolution_run_qualification_preserves_integer_beyond_default_digit_limit(
    monkeypatch, capsys
) -> None:
    payload, _, evaluator_bytes, holdout_bytes = _qualification_materials()
    marker = "__C03_DECIMAL_INTEGER_MARKER__"
    marker_bytes = canonical_json(marker)
    integer_bytes = b"1" + (b"0" * 5_000)
    payload["max_generations"] = marker
    payload.pop("spec_hash")
    reduced_bytes = canonical_json(payload)
    assert reduced_bytes.count(marker_bytes) == 1
    reduced_bytes = reduced_bytes.replace(marker_bytes, integer_bytes)
    payload["spec_hash"] = f"sha256:{sha256(reduced_bytes).hexdigest()}"
    source_bytes = canonical_json(payload)
    assert source_bytes.count(marker_bytes) == 1
    source_bytes = source_bytes.replace(marker_bytes, integer_bytes)
    previous_limit = sys.get_int_max_str_digits()
    assert _invoke_private_qualification(
        monkeypatch, source_bytes, evaluator_bytes, holdout_bytes
    ) == 0
    assert sys.get_int_max_str_digits() == previous_limit
    envelope = json.loads(capsys.readouterr().out)
    assert base64.b64decode(
        envelope["canonical_run_spec_base64"], validate=True
    ) == source_bytes


def test_private_evolution_run_qualification_refuses_a_stale_spec_hash(
    monkeypatch, capsys
) -> None:
    payload, _, evaluator_bytes, holdout_bytes = _qualification_materials()
    payload["objective"] = f'{payload["objective"]} tampered'
    assert _invoke_private_qualification(
        monkeypatch, canonical_json(payload), evaluator_bytes, holdout_bytes
    ) == EXIT_CODES[
        ExitStatus.FAIL
    ]
    assert json.loads(capsys.readouterr().out)["error_code"] == (
        "RUN_SPEC_QUALIFICATION_FAILED"
    )


def test_private_evolution_run_qualification_refuses_duplicate_json_members(
    monkeypatch, capsys
) -> None:
    _, run_spec_bytes, evaluator_bytes, holdout_bytes = _qualification_materials()
    duplicate = run_spec_bytes.replace(
        b"{",
        b'{"evolution_run_id":"ER-DUPLICATE",',
        1,
    )
    assert _invoke_private_qualification(
        monkeypatch, duplicate, evaluator_bytes, holdout_bytes
    ) == EXIT_CODES[
        ExitStatus.FAIL
    ]
    assert json.loads(capsys.readouterr().out)["error_code"] == (
        "RUN_SPEC_QUALIFICATION_FAILED"
    )


def test_private_evolution_run_qualification_refuses_nonfinite_json_numbers(
    monkeypatch, capsys
) -> None:
    _, _, evaluator_bytes, holdout_bytes = _qualification_materials()
    assert _invoke_private_qualification(
        monkeypatch,
        b'{"max_generations":1e400}',
        evaluator_bytes,
        holdout_bytes,
    ) == EXIT_CODES[
        ExitStatus.FAIL
    ]
    assert json.loads(capsys.readouterr().out)["error_code"] == (
        "RUN_SPEC_QUALIFICATION_FAILED"
    )


@pytest.mark.parametrize("material", ["evaluator", "holdout"])
@pytest.mark.parametrize("failure", ["outer_hash", "inner_hash", "logical_id"])
def test_private_evolution_run_qualification_refuses_unclosed_materials(
    material: str, failure: str, monkeypatch, capsys
) -> None:
    run_spec, run_spec_bytes, evaluator_bytes, holdout_bytes = (
        _qualification_materials()
    )
    selected = evaluator_bytes if material == "evaluator" else holdout_bytes
    if failure == "outer_hash":
        selected += b"\n"
    else:
        document = json.loads(selected)
        hash_field = "bundle_hash" if material == "evaluator" else "manifest_hash"
        id_field = "evaluator_id" if material == "evaluator" else "holdout_id"
        if failure == "inner_hash":
            document[hash_field] = "sha256:" + "0" * 64
        else:
            document[id_field] += "-OTHER"
            document[hash_field] = hash_excluding(document, hash_field)
        selected = canonical_json(document)
        reference = "evaluator_bundle" if material == "evaluator" else "holdout_manifest"
        run_spec["resolved_refs"][reference]["content_hash"] = _content_hash(selected)
        run_spec["spec_hash"] = hash_excluding(run_spec, "spec_hash")
        run_spec_bytes = canonical_json(run_spec)
    if material == "evaluator":
        evaluator_bytes = selected
    else:
        holdout_bytes = selected

    assert _invoke_private_qualification(
        monkeypatch, run_spec_bytes, evaluator_bytes, holdout_bytes
    ) == EXIT_CODES[ExitStatus.FAIL]
    assert json.loads(capsys.readouterr().out)["error_code"] == (
        "RUN_SPEC_QUALIFICATION_FAILED"
    )


def test_private_evolution_run_qualification_requires_closed_transport(
    monkeypatch, capsys
) -> None:
    _, run_spec_bytes, evaluator_bytes, holdout_bytes = _qualification_materials()

    assert _invoke_private_qualification(
        monkeypatch,
        run_spec_bytes,
        evaluator_bytes,
        holdout_bytes,
        unexpected=True,
    ) == EXIT_CODES[ExitStatus.FAIL]
    assert json.loads(capsys.readouterr().out)["error_code"] == (
        "RUN_SPEC_QUALIFICATION_FAILED"
    )


def test_ledger_verify_passes_an_intact_chain(tmp_path, capsys) -> None:
    ledger = NoeticLedger(tmp_path / "ledger.jsonl")
    ledger.append(
        event_type="t",
        aggregate_type="a",
        aggregate_id="A-1",
        actor_id="ACTOR-1",
        run_id="RUN-1",
        payload={"n": 1},
    )
    assert main(["--json", "ledger", "verify", str(tmp_path / "ledger.jsonl")]) == 0
    assert json.loads(capsys.readouterr().out)["events"] == 1


def test_ledger_verify_reports_invalidated_on_tampering(tmp_path, capsys) -> None:
    """A broken chain is INVALIDATED: previously accepted output is void."""
    path = tmp_path / "ledger.jsonl"
    ledger = NoeticLedger(path)
    for index in range(2):
        ledger.append(
            event_type="t",
            aggregate_type="a",
            aggregate_id="A-1",
            actor_id="ACTOR-1",
            run_id="RUN-1",
            payload={"n": index},
        )
    lines = path.read_text(encoding="utf-8").splitlines()
    record = json.loads(lines[0])
    record["payload_hash"] = "sha256:" + "0" * 64
    lines[0] = json.dumps(record, sort_keys=True)
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    code = main(["--json", "ledger", "verify", str(path)])
    assert code == EXIT_CODES[ExitStatus.INVALIDATED]
    assert json.loads(capsys.readouterr().out)["outcome"] == "INVALIDATED"


def test_missing_artifact_fails_without_traceback(tmp_path, capsys) -> None:
    code = main(
        ["--json", "validate", "forge-session-state", str(tmp_path / "absent.json")]
    )
    assert code == EXIT_CODES[ExitStatus.FAIL]


def test_command_is_required() -> None:
    with pytest.raises(SystemExit):
        main([])
