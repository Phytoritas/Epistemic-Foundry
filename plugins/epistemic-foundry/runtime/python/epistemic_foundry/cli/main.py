"""`efoundry` CLI.

Canonical CLI name from `manifests/development_manifest.yaml`
(`execution_policy.canonical_cli: efoundry`).

Exit codes carry the typed vocabulary rather than a generic 0/1, because a
truthful stop is part of the product: a `BLOCKED` or `SPEC_GAP` outcome must be
distinguishable by a caller from both success and a crash.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import json
import math
import sys
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Mapping, NoReturn, Sequence

from .. import __version__
from ..adapters.v4_t05 import (
    MAX_RUNTIME_ARTIFACT_BYTES,
    AdapterGateError,
    LocalPortConfigurationError,
    create_installed_local_run_ports,
    drive_native_evolution,
    execute_qualified_run,
    load_evaluator_bundle,
    load_qualified_run_spec,
    prepare_research_snapshot,
)
from ..contracts import ContractViolation, default_registry, validate_artifact
from ..contracts.validation import artifact_errors
from ..domain.evolution_hashing import (
    canonical_json as evolution_canonical_json,
)
from ..domain.hashing import canonical_json, sha256_hex
from ..domain.status import CapabilityStatus, ExitStatus
from ..evaluation.v4_q05 import HoldoutResolutionRefused, load_holdout_manifest
from ..evolution_chamber.run_spec import build_evolution_run_spec
from ..noetic_ledger import NoeticLedger
from ..noetic_ledger.ledger import LedgerIntegrityError
from ..plugin_shell import AlphaInvocationError, alpha_check
from ..retrieval import lanes as retrieval_lanes
from ..retrieval import lexical_index

#: Process exit codes for the typed outcomes the CLI can report.
EXIT_CODES: dict[ExitStatus, int] = {
    ExitStatus.PASS: 0,
    ExitStatus.CONDITIONAL: 10,
    ExitStatus.FAIL: 20,
    ExitStatus.BLOCKED: 30,
    ExitStatus.SPEC_GAP: 40,
    ExitStatus.UNDERDETERMINED: 50,
    ExitStatus.UNASSESSED: 60,
    ExitStatus.INVALIDATED: 70,
    ExitStatus.REPLICATION_FAILED: 80,
}

_INTERNAL_JSON_MAX_BYTES = 8 * 1024 * 1024
_INTERNAL_VALIDATION_BATCH_MAX_ITEMS = 256
_INTERNAL_RUN_MATERIALS_INPUT_MAX_BYTES = 40 * 1024 * 1024
_INTERNAL_QUALIFIED_RUN_INPUT_MAX_BYTES = 40 * 1024 * 1024
_INTERNAL_RESEARCH_SNAPSHOT_INPUT_MAX_BYTES = 40 * 1024 * 1024
_JS_SAFE_INTEGER_MIN = -9_007_199_254_740_991
_JS_SAFE_INTEGER_MAX = 9_007_199_254_740_991
_INTERNAL_VALIDATION_MESSAGES: dict[str, str] = {
    "INPUT_TOO_LARGE": "input exceeds the 8 MiB limit",
    "QUALIFIED_RUN_INPUT_TOO_LARGE": (
        "qualified evolution-run input exceeds the 40 MiB limit"
    ),
    "INVALID_UTF8": "input is not valid UTF-8",
    "INVALID_JSON": "input is not valid finite JSON",
    "ROOT_NOT_OBJECT": "input JSON root must be an object",
    "SCHEMA_NOT_FOUND": "the requested schema is unavailable",
    "SCHEMA_VALIDATION_FAILED": "input object does not satisfy the requested schema",
    "RUN_SPEC_QUALIFICATION_FAILED": (
        "evolution run materials could not be qualified as one closed set"
    ),
    "VALIDATION_INTERNAL_ERROR": "validation could not be completed",
}


def _research_snapshot_transport_bytes(snapshot: Mapping[str, Any]) -> bytes:
    """Preserve nested domain-canonical self-hashes in exact D03 bytes.

    Evolution state uses safe JCS, but a paper-curation snapshot may embed a
    legacy ``BudgetEnvelope`` whose self-hash distinguishes ``0.0`` from ``0``.
    The Node qualification worker stores and returns this byte string without
    reserializing it, so the domain serializer is the correct outer transport.
    """
    return canonical_json(snapshot)

#: What this runtime actually implements. Kept explicit so `efoundry status`
#: cannot imply a working plugin the bundle does not ship.
#:
#: "Implemented" here means the package ships an executable surface whose
#: functions run and are gated by tests — NOT that the component's full
#: specification is delivered. Partial delivery is recorded where it is
#: measurable rather than hidden behind this label: the console, for example,
#: projects four of the ten views MASTER_SPEC section 36 requires, which is
#: tracked in the source-requirement coverage ledger, not here.
#:
#: The 15 phase packages below (adapters .. validation) were added 2026-08-02
#: after `test_implemented_list_matches_the_shipped_packages` was corrected and
#: immediately found them shipped but entirely absent from this report — the
#: maturity surface was silent about them in either direction.
IMPLEMENTED_COMPONENTS = (
    "adapters",
    "application",
    "cartography",
    "console",
    "effects",
    "evidence",
    "evolution",
    "intake",
    "operations",
    "operators",
    "parliament",
    "reasoning",
    "recovery",
    "retrieval",
    "scheduler",
    "validation",
    "contracts",
    "domain",
    "noetic_ledger",
    "foundry_kernel",
    "verifier_firewall",
    "governance",
    "claim_forge",
    "evidence_parliament",
    "validation_bay",
    "evolution_chamber",
    "red_queen_lab",
    "epistemic_species_archive",
    "aporia_engine",
    "hypothesis_passport",
    "epistemic_atlas",
    "plugin_shell",
    "ingest",
    "memory",
    "observability",
    "security",
    "budgets",
    "updates",
    "evaluation",
    "statistics",
    "release",
)

# This field describes core component qualification. Installed model drivers
# and an external Shinka backend have their own configuration and checks.
SPECIFIED_ONLY_COMPONENTS: tuple[str, ...] = (
    "providers",
    "shinka_adapter",
)


def _emit(payload: dict[str, Any], *, as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, indent=2, ensure_ascii=False, sort_keys=True))
        return
    for key, value in payload.items():
        if isinstance(value, (list, tuple)):
            print(f"{key}:")
            for item in value:
                print(f"  - {item}")
        else:
            print(f"{key}: {value}")


def cmd_status(args: argparse.Namespace) -> ExitStatus:
    """Report maturity truthfully: implemented vs specified-only."""
    registry = default_registry()
    payload = {
        "version": __version__,
        "release_level": "SPEC_BUNDLE",
        "runtime_status": "PARTIAL_IMPLEMENTATION",
        "canonical_schemas_loaded": len(registry.names()),
        "implemented": list(IMPLEMENTED_COMPONENTS),
        "specified_only": list(SPECIFIED_ONLY_COMPONENTS),
        "specified_only_status": str(CapabilityStatus.DEGRADED),
        "note": (
            "This report describes the Python core. The literature plugin can call "
            "configured model CLIs. Shinka execution requires a separately "
            "qualified backend. See release_level for the current production "
            "qualification status."
        ),
    }
    _emit(payload, as_json=args.json)
    return ExitStatus.PASS


def cmd_validate(args: argparse.Namespace) -> ExitStatus:
    """Validate one artifact file against a named canonical schema."""
    path = Path(args.artifact)
    if not path.is_file():
        _emit({"outcome": str(ExitStatus.FAIL), "error": f"no such artifact: {path}"}, as_json=args.json)
        return ExitStatus.FAIL
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        _emit(
            {"outcome": str(ExitStatus.FAIL), "error": f"{path} is not valid JSON: {exc}"},
            as_json=args.json,
        )
        return ExitStatus.FAIL
    try:
        errors = artifact_errors(args.schema, payload)
    except LookupError as exc:
        _emit({"outcome": str(ExitStatus.SPEC_GAP), "error": str(exc)}, as_json=args.json)
        return ExitStatus.SPEC_GAP
    outcome = ExitStatus.PASS if not errors else ExitStatus.FAIL
    _emit(
        {
            "outcome": str(outcome),
            "schema": args.schema,
            "artifact": str(path),
            "error_count": len(errors),
            "errors": errors,
        },
        as_json=args.json,
    )
    return outcome


def cmd_ledger_verify(args: argparse.Namespace) -> ExitStatus:
    """Replay a ledger's hash chain and report integrity."""
    # An absent ledger is not an empty one.  Constructing the store first would
    # create the parent directory and then verify zero events, reporting PASS
    # for a file that never existed.
    path = Path(args.path)
    if not path.is_file():
        _emit(
            {
                "outcome": str(ExitStatus.FAIL),
                "path": args.path,
                "error": "no ledger file exists at this path",
            },
            as_json=args.json,
        )
        return ExitStatus.FAIL
    ledger = NoeticLedger(path)
    try:
        ledger.verify()
    except LedgerIntegrityError as exc:
        _emit(
            {"outcome": str(ExitStatus.INVALIDATED), "path": args.path, "error": str(exc)},
            as_json=args.json,
        )
        return ExitStatus.INVALIDATED
    except ContractViolation as exc:
        _emit(
            {"outcome": str(ExitStatus.FAIL), "path": args.path, "error": str(exc)},
            as_json=args.json,
        )
        return ExitStatus.FAIL
    _emit(
        {"outcome": str(ExitStatus.PASS), "path": args.path, "events": ledger.length()},
        as_json=args.json,
    )
    return ExitStatus.PASS


def cmd_schemas(args: argparse.Namespace) -> ExitStatus:
    registry = default_registry()
    names = registry.names()
    _emit({"count": len(names), "schema_dir": str(registry.schema_dir), "schemas": names}, as_json=args.json)
    return ExitStatus.PASS


def cmd_retrieve_build(args: argparse.Namespace) -> ExitStatus:
    """Build or reuse the SQLite FTS5 lexical index over a corpus.

    The corpus is read-only. Output is deterministic and carries the
    content-addressed snapshot identity that later receipts bind to, so the
    searched scope of a run is auditable rather than assumed.
    """
    try:
        stats = lexical_index.build_index(
            Path(args.corpus_root),
            Path(args.db_path),
            rebuild=args.rebuild,
            public_corpus_policy=(
                Path(args.public_corpus_policy)
                if args.public_corpus_policy is not None
                else None
            ),
        )
    except lexical_index.LexicalIndexError as exc:
        _emit({"outcome": str(ExitStatus.FAIL), "error": str(exc)}, as_json=args.json)
        return ExitStatus.FAIL
    except OSError as exc:
        _emit({"outcome": str(ExitStatus.FAIL), "error": str(exc)}, as_json=args.json)
        return ExitStatus.FAIL
    _emit({"outcome": str(ExitStatus.PASS), **stats}, as_json=args.json)
    return ExitStatus.PASS


def _lane_binding_context(
    args: argparse.Namespace, stats: dict[str, Any]
) -> retrieval_lanes.LaneContext:
    return retrieval_lanes.LaneContext.from_index_stats(
        stats,
        run_id=args.run_id,
        query_plan_id=args.query_plan_id,
        plan_hash=args.plan_hash,
        policy_bundle_hash=args.policy_bundle_hash,
        capability_lease_id=args.capability_lease_id,
        cutoff_policy_id=args.cutoff_policy_id,
        lane_decision_evidence_ids=tuple(args.lane_decision_evidence_id),
        started_at=args.started_at,
        finished_at=args.finished_at,
        max_candidates=args.limit,
    )


def _run_lane(
    args: argparse.Namespace, stats: dict[str, Any]
) -> retrieval_lanes.LaneResult:
    context = _lane_binding_context(args, stats)
    db_path = Path(args.db_path)
    if args.lane == "lexical":
        return retrieval_lanes.lexical(db_path, context, expression=args.expression)
    if args.lane == "citation":
        return retrieval_lanes.citation(
            db_path,
            context,
            seed_document_ids=args.seed_document_id,
            citation_keys=args.citation_key,
        )
    if args.lane == "entity_variable":
        groups = [group.split("|") for group in args.term_group]
        return retrieval_lanes.entity_variable(
            db_path, context, term_groups=groups, window_chars=args.window_chars
        )
    # A canonical lane this backend does not serve is reported as the single
    # UNSEARCHED sentinel it is entitled to — never as an empty result set.
    return retrieval_lanes.absent_lane_result(context, args.lane)


def cmd_retrieve_query(args: argparse.Namespace) -> ExitStatus:
    """Query the lexical index, optionally through a canonical retrieval lane.

    Without ``--lane`` this is a raw index read: ranked documents with
    re-extractable offsets and no sealed receipt, because a receipt would have to
    invent the plan bindings it claims to bind. With ``--lane`` the caller
    supplies those bindings and gets schema-valid candidates and a receipt.
    """
    db_path = Path(args.db_path)
    try:
        stats = lexical_index.read_index_stats(db_path)
    except lexical_index.LexicalIndexError as exc:
        _emit(
            {
                "outcome": str(ExitStatus.BLOCKED),
                "error": str(exc),
                "remedy": "run `efoundry retrieve build <corpus_root> <db_path>` first",
            },
            as_json=args.json,
        )
        return ExitStatus.BLOCKED

    if args.metadata_only:
        if args.lane is not None or args.expression is not None:
            _emit(
                {
                    "outcome": str(ExitStatus.FAIL),
                    "error": "--metadata-only cannot be combined with --lane or --expression",
                },
                as_json=args.json,
            )
            return ExitStatus.FAIL
        _emit(
            {"outcome": str(ExitStatus.PASS), "metadata_only": True, **stats},
            as_json=args.json,
        )
        return ExitStatus.PASS

    if args.lane is None:
        if not args.expression:
            _emit(
                {
                    "outcome": str(ExitStatus.FAIL),
                    "error": "--expression is required without --lane",
                },
                as_json=args.json,
            )
            return ExitStatus.FAIL
        try:
            rows = lexical_index.query(db_path, args.expression, limit=args.limit)
        except lexical_index.LexicalIndexError as exc:
            _emit(
                {"outcome": str(ExitStatus.FAIL), "error": str(exc)}, as_json=args.json
            )
            return ExitStatus.FAIL
        _emit(
            {
                "outcome": str(ExitStatus.PASS),
                "corpus_snapshot_hash": stats["corpus_snapshot_hash"],
                "index_versions": stats["index_versions"],
                "expression": args.expression,
                "result_count": len(rows),
                "results": rows,
            },
            as_json=args.json,
        )
        return ExitStatus.PASS

    missing = [
        name
        for name in (
            "run_id",
            "query_plan_id",
            "plan_hash",
            "policy_bundle_hash",
            "started_at",
            "finished_at",
        )
        if not getattr(args, name)
    ]
    if missing or not args.lane_decision_evidence_id:
        _emit(
            {
                "outcome": str(ExitStatus.FAIL),
                "error": (
                    "a sealed lane receipt binds the plan it executed; supply "
                    "--run-id, --query-plan-id, --plan-hash, --policy-bundle-hash, "
                    "--started-at, --finished-at and at least one "
                    "--lane-decision-evidence-id"
                ),
                "missing": missing,
            },
            as_json=args.json,
        )
        return ExitStatus.FAIL

    try:
        result = _run_lane(args, stats)
    except (retrieval_lanes.LaneContractError, lexical_index.LexicalIndexError) as exc:
        _emit({"outcome": str(ExitStatus.FAIL), "error": str(exc)}, as_json=args.json)
        return ExitStatus.FAIL

    context = _lane_binding_context(args, stats)
    reconciliation = retrieval_lanes.reconcile_lanes(context, [result])
    try:
        for receipt in reconciliation["receipts"]:
            artifact_errors_found = artifact_errors("search-lane-receipt", receipt)
            if artifact_errors_found:
                raise ContractViolation("search-lane-receipt", artifact_errors_found)
        for candidate in result.candidates:
            candidate_errors = artifact_errors("retrieval-candidate", candidate)
            if candidate_errors:
                raise ContractViolation("retrieval-candidate", candidate_errors)
    except LookupError as exc:
        _emit(
            {"outcome": str(ExitStatus.SPEC_GAP), "error": str(exc)}, as_json=args.json
        )
        return ExitStatus.SPEC_GAP
    except ContractViolation as exc:
        _emit({"outcome": str(ExitStatus.FAIL), "error": str(exc)}, as_json=args.json)
        return ExitStatus.FAIL

    _emit(
        {
            "outcome": str(ExitStatus.PASS),
            "lane": result.lane,
            "search_state": result.search_state.value,
            "absence_of_evidence": result.is_absence_of_evidence,
            "run_ceiling": reconciliation["run_ceiling"],
            "all_lane_reconciliation_count": reconciliation[
                "all_lane_reconciliation_count"
            ],
            "non_vector_release_origins": reconciliation["non_vector_release_origins"],
            "unsearched_lanes": reconciliation["unsearched_lanes"],
            "diagnostics": result.diagnostics,
            "candidates": list(result.candidates),
            "receipts": reconciliation["receipts"],
        },
        as_json=args.json,
    )
    return ExitStatus.PASS


def _reject_nonfinite_json_constant(value: str) -> NoReturn:
    raise AlphaInvocationError(
        f"alpha-check invocation contains non-finite JSON constant {value!r}"
    )


def _parse_finite_json_float(value: str) -> float:
    parsed = float(value)
    if not math.isfinite(parsed):
        raise AlphaInvocationError(
            f"alpha-check invocation contains non-finite JSON number {value!r}"
        )
    return parsed


def _parse_js_safe_json_float(value: str) -> float:
    parsed = _parse_finite_json_float(value)
    try:
        exact = Decimal(value)
    except InvalidOperation as error:
        raise ValueError("JSON number has an invalid decimal representation") from error

    if exact == exact.to_integral_value():
        if not _JS_SAFE_INTEGER_MIN <= exact <= _JS_SAFE_INTEGER_MAX:
            raise ValueError(
                "JSON number is outside the JavaScript safe integer range"
            )
    elif parsed.is_integer():
        raise ValueError("fractional JSON number rounds to an integer")
    return parsed


def _reject_duplicate_json_members(
    pairs: list[tuple[str, Any]],
) -> dict[str, Any]:
    parsed: dict[str, Any] = {}
    for key, value in pairs:
        if key in parsed:
            raise ValueError("duplicate JSON object member")
        parsed[key] = value
    return parsed


def _parse_js_safe_json_int(value: str) -> int:
    parsed = int(value, 10)
    if not _JS_SAFE_INTEGER_MIN <= parsed <= _JS_SAFE_INTEGER_MAX:
        raise ValueError("JSON integer is outside the JavaScript safe range")
    return parsed


def _write_internal_json(payload: dict[str, Any]) -> None:
    sys.stdout.buffer.write(canonical_json(payload))
    sys.stdout.buffer.flush()


def _internal_validation_failure(
    error_code: str, outcome: ExitStatus
) -> ExitStatus:
    _write_internal_json(
        {
            "error_code": error_code,
            "message": _INTERNAL_VALIDATION_MESSAGES[error_code],
            "ok": False,
        }
    )
    return outcome


class _InternalJsonInputError(ValueError):
    """A fixed-code refusal from the private bounded JSON reader."""

    def __init__(self, code: str) -> None:
        super().__init__(_INTERNAL_VALIDATION_MESSAGES[code])
        self.code = code


def _decode_internal_json_object(raw: bytes) -> dict[str, Any]:
    """Decode one duplicate-free finite object with JavaScript-safe numbers."""
    try:
        text = raw.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        raise _InternalJsonInputError("INVALID_UTF8") from None

    try:
        payload = json.loads(
            text,
            object_pairs_hook=_reject_duplicate_json_members,
            parse_constant=_reject_nonfinite_json_constant,
            parse_float=_parse_js_safe_json_float,
            parse_int=_parse_js_safe_json_int,
        )
    except (AlphaInvocationError, ValueError, RecursionError):
        raise _InternalJsonInputError("INVALID_JSON") from None
    if not isinstance(payload, dict):
        raise _InternalJsonInputError("ROOT_NOT_OBJECT")
    return payload


def _read_internal_json_object(
    *,
    allow_arbitrary_integers: bool = False,
    max_bytes: int = _INTERNAL_JSON_MAX_BYTES,
    too_large_code: str = "INPUT_TOO_LARGE",
) -> dict[str, Any]:
    """Read one finite object, retaining Python integers when C03 is authoritative."""
    try:
        raw = sys.stdin.buffer.read(max_bytes)
        overflow = sys.stdin.buffer.read(1)
    except OSError:
        raise _InternalJsonInputError("VALIDATION_INTERNAL_ERROR") from None
    if overflow:
        raise _InternalJsonInputError(too_large_code)

    if allow_arbitrary_integers:
        try:
            text = raw.decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            raise _InternalJsonInputError("INVALID_UTF8") from None
        try:
            payload = json.loads(
                text,
                object_pairs_hook=_reject_duplicate_json_members,
                parse_constant=_reject_nonfinite_json_constant,
                parse_float=_parse_js_safe_json_float,
                parse_int=int,
            )
        except (AlphaInvocationError, ValueError, RecursionError):
            raise _InternalJsonInputError("INVALID_JSON") from None
        if not isinstance(payload, dict):
            raise _InternalJsonInputError("ROOT_NOT_OBJECT")
        return payload
    return _decode_internal_json_object(raw)


def cmd_validate_json_stdin(args: argparse.Namespace) -> ExitStatus:
    """Validate one bounded in-memory object for the bundled Node bridge."""
    try:
        payload = _read_internal_json_object()
    except _InternalJsonInputError as error:
        return _internal_validation_failure(error.code, ExitStatus.FAIL)

    try:
        errors = artifact_errors(args.schema, payload)
    except LookupError:
        return _internal_validation_failure("SCHEMA_NOT_FOUND", ExitStatus.SPEC_GAP)
    except Exception:  # noqa: BLE001 - private bridge must never expose a traceback
        return _internal_validation_failure(
            "VALIDATION_INTERNAL_ERROR", ExitStatus.FAIL
        )
    if errors:
        return _internal_validation_failure(
            "SCHEMA_VALIDATION_FAILED", ExitStatus.FAIL
        )

    try:
        _write_internal_json(payload)
    except (UnicodeEncodeError, ValueError, RecursionError):
        return _internal_validation_failure("INVALID_JSON", ExitStatus.FAIL)
    return ExitStatus.PASS


def cmd_validate_json_batch_stdin(_args: argparse.Namespace) -> ExitStatus:
    """Validate a bounded set of exact JSON byte strings in one interpreter."""
    try:
        transport = _read_internal_json_object()
        if set(transport) != {"items"} or type(transport["items"]) is not list:
            raise _InternalJsonInputError("INVALID_JSON")
        items = transport["items"]
        if not 1 <= len(items) <= _INTERNAL_VALIDATION_BATCH_MAX_ITEMS:
            raise _InternalJsonInputError("INVALID_JSON")
        for item in items:
            if type(item) is not dict or set(item) != {"payload_base64", "schema"}:
                raise _InternalJsonInputError("INVALID_JSON")
            schema = item["schema"]
            if (
                type(schema) is not str
                or not schema
                or len(schema) > 255
                or "\0" in schema
            ):
                raise _InternalJsonInputError("INVALID_JSON")
            try:
                raw = _bounded_canonical_base64(
                    item["payload_base64"], "payload_base64"
                )
            except ValueError:
                raise _InternalJsonInputError("INVALID_JSON") from None
            payload = _decode_internal_json_object(raw)
            try:
                errors = artifact_errors(schema, payload)
            except LookupError:
                return _internal_validation_failure(
                    "SCHEMA_NOT_FOUND", ExitStatus.SPEC_GAP
                )
            except Exception:  # noqa: BLE001 - never expose validator internals
                return _internal_validation_failure(
                    "VALIDATION_INTERNAL_ERROR", ExitStatus.FAIL
                )
            if errors:
                return _internal_validation_failure(
                    "SCHEMA_VALIDATION_FAILED", ExitStatus.FAIL
                )
    except _InternalJsonInputError as error:
        return _internal_validation_failure(error.code, ExitStatus.FAIL)

    try:
        _write_internal_json({"validated_count": len(items)})
    except (UnicodeEncodeError, ValueError, RecursionError):
        return _internal_validation_failure("INVALID_JSON", ExitStatus.FAIL)
    return ExitStatus.PASS


_EVOLUTION_RUN_MATERIAL_TRANSPORT_FIELDS = frozenset(
    {
        "evaluator_bundle_base64",
        "holdout_manifest_base64",
        "run_spec_base64",
    }
)


def _parse_c03_run_spec(raw_bytes: bytes) -> dict[str, Any]:
    """Parse exact RunSpec bytes without narrowing schema-valid integers."""
    try:
        payload = json.loads(
            raw_bytes.decode("utf-8", errors="strict"),
            object_pairs_hook=_reject_duplicate_json_members,
            parse_constant=_reject_nonfinite_json_constant,
            parse_float=_parse_js_safe_json_float,
            parse_int=int,
        )
    except (AlphaInvocationError, UnicodeDecodeError, ValueError, RecursionError):
        raise ValueError("EvolutionRunSpec is not finite duplicate-free UTF-8 JSON") from None
    if type(payload) is not dict:
        raise ValueError("EvolutionRunSpec must be a JSON object")
    return payload


def _qualify_evolution_run_spec_stdin() -> ExitStatus:
    """Qualify the three setup materials while C03's decimal limit is active."""
    try:
        transport = _read_internal_json_object(
            max_bytes=_INTERNAL_RUN_MATERIALS_INPUT_MAX_BYTES,
            too_large_code="QUALIFIED_RUN_INPUT_TOO_LARGE",
        )
    except _InternalJsonInputError as error:
        return _internal_validation_failure(error.code, ExitStatus.FAIL)

    try:
        if set(transport) != _EVOLUTION_RUN_MATERIAL_TRANSPORT_FIELDS:
            raise ValueError("evolution run material transport has an invalid shape")
        run_spec_bytes = _bounded_canonical_base64(
            transport["run_spec_base64"], "run_spec_base64"
        )
        evaluator_bundle_bytes = _bounded_canonical_base64(
            transport["evaluator_bundle_base64"], "evaluator_bundle_base64"
        )
        holdout_manifest_bytes = _bounded_canonical_base64(
            transport["holdout_manifest_base64"], "holdout_manifest_base64"
        )
        payload = _parse_c03_run_spec(run_spec_bytes)
        if artifact_errors("evolution-run-spec", payload):
            return _internal_validation_failure(
                "RUN_SPEC_QUALIFICATION_FAILED", ExitStatus.FAIL
            )
        rebuilt = build_evolution_run_spec(
            base_run_spec_id=payload["base_run_spec_id"],
            objective=payload["objective"],
            population_types=payload["population_types"],
            seed_genome_ids=payload["seed_genome_ids"],
            evaluator_bundle_id=payload["evaluator_bundle_id"],
            holdout_manifest_id=payload["holdout_manifest_id"],
            operator_registry_version=payload["operator_registry_version"],
            max_generations=payload["max_generations"],
            max_candidates=payload["max_candidates"],
            budget_envelope_id=payload["budget_envelope_id"],
            selection_policy=payload["selection_policy"],
            stop_policy=payload["stop_policy"],
            random_seed=payload["random_seed"],
            external_backend_enabled=payload["external_backend_enabled"],
            resolved_refs=payload["resolved_refs"],
            evolution_run_id=payload["evolution_run_id"],
        )
        if canonical_json(rebuilt) != canonical_json(payload):
            return _internal_validation_failure(
                "RUN_SPEC_QUALIFICATION_FAILED", ExitStatus.FAIL
            )
        evaluator_bundle = load_evaluator_bundle(
            raw_bytes=evaluator_bundle_bytes,
            expected_content_hash=rebuilt["resolved_refs"]["evaluator_bundle"][
                "content_hash"
            ],
            expected_evaluator_id=rebuilt["evaluator_bundle_id"],
        )
        holdout_manifest = load_holdout_manifest(
            raw_bytes=holdout_manifest_bytes,
            expected_content_hash=rebuilt["resolved_refs"]["holdout_manifest"][
                "content_hash"
            ],
            expected_holdout_id=rebuilt["holdout_manifest_id"],
        )
        if (
            evaluator_bundle["holdout_manifest_id"]
            != rebuilt["holdout_manifest_id"]
            or holdout_manifest["evaluator_id"] != rebuilt["evaluator_bundle_id"]
        ):
            raise ValueError("evaluator and holdout identities are not closed")
        canonical_run_spec = canonical_json(rebuilt)
        _write_internal_json(
            {
                "canonical_run_spec_base64": base64.b64encode(
                    canonical_run_spec
                ).decode("ascii"),
                "evaluator_bundle_id": rebuilt["evaluator_bundle_id"],
                "evaluator_bundle_content_hash": rebuilt["resolved_refs"][
                    "evaluator_bundle"
                ]["content_hash"],
                "evaluator_bundle_hash": evaluator_bundle["bundle_hash"],
                "evolution_run_id": rebuilt["evolution_run_id"],
                "holdout_manifest_id": rebuilt["holdout_manifest_id"],
                "holdout_manifest_content_hash": rebuilt["resolved_refs"][
                    "holdout_manifest"
                ]["content_hash"],
                "holdout_manifest_hash": holdout_manifest["manifest_hash"],
                "spec_hash": rebuilt["spec_hash"],
            }
        )
    except (
        AdapterGateError,
        ContractViolation,
        HoldoutResolutionRefused,
        KeyError,
        TypeError,
        ValueError,
    ):
        return _internal_validation_failure(
            "RUN_SPEC_QUALIFICATION_FAILED", ExitStatus.FAIL
        )
    except Exception:  # noqa: BLE001 - the private bridge exposes no traceback
        return _internal_validation_failure(
            "VALIDATION_INTERNAL_ERROR", ExitStatus.FAIL
        )
    return ExitStatus.PASS


def cmd_qualify_evolution_run_spec_stdin(
    _args: argparse.Namespace,
) -> ExitStatus:
    """Qualify one closed RunSpec/evaluator/holdout material set."""
    previous_limit = sys.get_int_max_str_digits()
    if previous_limit == 0 or previous_limit >= _INTERNAL_JSON_MAX_BYTES:
        return _qualify_evolution_run_spec_stdin()

    sys.set_int_max_str_digits(_INTERNAL_JSON_MAX_BYTES)
    try:
        return _qualify_evolution_run_spec_stdin()
    finally:
        sys.set_int_max_str_digits(previous_limit)


_QUALIFIED_RUN_REQUEST_FIELDS = frozenset(
    {
        "authenticated_execution_context",
        "evaluator_bundle_base64",
        "generation_limit",
        "holdout_manifest_base64",
        "persisted_run_id",
        "qualified_binding",
        "resolved_materials",
        "run_spec_base64",
        "seed_artifacts",
        "resume_state",
    }
)
_RESOLVED_MATERIAL_TRANSPORT_FIELDS = frozenset(
    {"bytes_base64", "content_hash", "reference_name"}
)
_SEED_ARTIFACT_TRANSPORT_FIELDS = frozenset(
    {"artifact_id", "bytes_base64", "content_hash", "manifest"}
)


def _bounded_canonical_base64(value: object, label: str) -> bytes:
    if not isinstance(value, str) or not value:
        raise ValueError(f"{label} must be non-empty canonical base64")
    maximum_characters = 4 * ((MAX_RUNTIME_ARTIFACT_BYTES + 2) // 3)
    if len(value) > maximum_characters:
        raise ValueError(f"{label} exceeds the runtime artifact limit")
    try:
        decoded = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise ValueError(f"{label} must be canonical base64") from None
    if (
        not decoded
        or len(decoded) > MAX_RUNTIME_ARTIFACT_BYTES
        or base64.b64encode(decoded).decode("ascii") != value
    ):
        raise ValueError(f"{label} must be bounded canonical base64")
    return decoded


def _decode_resolved_materials(value: object) -> list[dict[str, Any]]:
    if type(value) is not list:
        raise ValueError("resolved_materials must be a plain list")
    decoded: list[dict[str, Any]] = []
    for index, candidate in enumerate(value):
        if type(candidate) is not dict or set(candidate) != (
            _RESOLVED_MATERIAL_TRANSPORT_FIELDS
        ):
            raise ValueError("resolved material transport has an invalid shape")
        decoded.append(
            {
                "bytes": _bounded_canonical_base64(
                    candidate["bytes_base64"],
                    f"resolved_materials[{index}].bytes_base64",
                ),
                "content_hash": candidate["content_hash"],
                "reference_name": candidate["reference_name"],
            }
        )
    return decoded


def _decode_seed_artifacts(value: object) -> list[dict[str, Any]]:
    if type(value) is not list:
        raise ValueError("seed_artifacts must be a plain list")
    decoded: list[dict[str, Any]] = []
    for index, candidate in enumerate(value):
        if type(candidate) is not dict or set(candidate) != (
            _SEED_ARTIFACT_TRANSPORT_FIELDS
        ):
            raise ValueError("seed artifact transport has an invalid shape")
        manifest = candidate["manifest"]
        if type(manifest) is not dict:
            raise ValueError("seed artifact manifest must be a plain object")
        decoded.append(
            {
                "artifact_id": candidate["artifact_id"],
                "bytes": _bounded_canonical_base64(
                    candidate["bytes_base64"],
                    f"seed_artifacts[{index}].bytes_base64",
                ),
                "content_hash": candidate["content_hash"],
                "manifest": manifest,
            }
        )
    return decoded


def _decode_named_files(value: object, label: str) -> dict[str, bytes]:
    if type(value) is not list:
        raise ValueError(f"{label} must be a list")
    result: dict[str, bytes] = {}
    for index, candidate in enumerate(value):
        if type(candidate) is not dict or set(candidate) != {"path", "bytes_base64"}:
            raise ValueError(f"{label}[{index}] has an invalid shape")
        path = candidate["path"]
        if type(path) is not str or not path or path in result:
            raise ValueError(f"{label}[{index}].path is invalid")
        result[path] = _bounded_canonical_base64(
            candidate["bytes_base64"], f"{label}[{index}].bytes_base64"
        )
    return result


def cmd_prepare_research_snapshot_stdin(_args: argparse.Namespace) -> ExitStatus:
    """Project exact paper-curation inputs to one deterministic public snapshot."""
    try:
        payload = _read_internal_json_object(
            allow_arbitrary_integers=True,
            max_bytes=_INTERNAL_RESEARCH_SNAPSHOT_INPUT_MAX_BYTES,
            too_large_code="QUALIFIED_RUN_INPUT_TOO_LARGE",
        )
        if set(payload) != {
            "brief_base64",
            "evidence_files",
            "source_files",
            "seed_genome_files",
        }:
            raise ValueError("research snapshot request has an invalid shape")
        brief_bytes = _bounded_canonical_base64(
            payload["brief_base64"], "brief_base64"
        )
        brief = json.loads(brief_bytes.decode("utf-8", errors="strict"))
        if type(brief) is not dict:
            raise ValueError("research brief root must be an object")
        snapshot = prepare_research_snapshot(
            brief=brief,
            evidence_files=_decode_named_files(
                payload["evidence_files"], "evidence_files"
            ),
            source_files=_decode_named_files(payload["source_files"], "source_files"),
        )
        snapshot_bytes = _research_snapshot_transport_bytes(snapshot)
        supporting_artifacts: list[dict[str, Any]] = []
        raw_supporting = snapshot.get("supporting_artifacts")
        if type(raw_supporting) is not list or not raw_supporting:
            raise ValueError("research snapshot has no supporting evidence artifacts")
        for index, candidate in enumerate(raw_supporting):
            if type(candidate) is not dict or set(candidate) != {
                "artifact_id",
                "artifact_type",
                "schema_name",
                "content_hash",
                "document",
            }:
                raise ValueError(
                    f"supporting_artifacts[{index}] has an invalid shape"
                )
            document = candidate["document"]
            if type(document) is not dict:
                raise ValueError(
                    f"supporting_artifacts[{index}].document must be an object"
                )
            raw = evolution_canonical_json(document)
            if (
                type(candidate["artifact_id"]) is not str
                or not candidate["artifact_id"]
                or type(candidate["artifact_type"]) is not str
                or not candidate["artifact_type"]
                or candidate["schema_name"] is not None
                and (
                    type(candidate["schema_name"]) is not str
                    or not candidate["schema_name"]
                )
                or candidate["content_hash"] != sha256_hex(raw)
            ):
                raise ValueError(
                    f"supporting_artifacts[{index}] does not re-derive"
                )
            supporting_artifacts.append(
                {
                    "artifact_id": candidate["artifact_id"],
                    "artifact_type": candidate["artifact_type"],
                    "bytes_base64": base64.b64encode(raw).decode("ascii"),
                    "content_hash": candidate["content_hash"],
                    "schema_name": candidate["schema_name"],
                }
            )
        seed_files = _decode_named_files(
            payload["seed_genome_files"], "seed_genome_files"
        )
        if not seed_files:
            raise ValueError("research brief must supply at least one seed genome")
        seed_artifacts: list[dict[str, Any]] = []
        schemas = (
            ("hypothesis-genome", "genome_id"),
            ("challenge-genome", "challenge_genome_id"),
            ("experiment-genome", "experiment_genome_id"),
        )
        for path, raw in sorted(seed_files.items()):
            document = json.loads(raw.decode("utf-8", errors="strict"))
            matches: list[tuple[str, str]] = []
            for schema_name, identity_field in schemas:
                try:
                    validate_artifact(schema_name, document)
                except ContractViolation:
                    continue
                matches.append((schema_name, identity_field))
            if len(matches) != 1:
                raise ValueError(f"seed genome {path} does not match one canonical schema")
            schema_name, identity_field = matches[0]
            artifact_id = document.get(identity_field)
            if type(artifact_id) is not str or not artifact_id:
                raise ValueError(f"seed genome {path} has no canonical identity")
            seed_artifacts.append(
                {
                    "artifact_id": artifact_id,
                    "bytes_base64": base64.b64encode(raw).decode("ascii"),
                    "content_hash": sha256_hex(raw),
                    "schema_name": schema_name,
                    "source_path": path,
                }
            )
    except _InternalJsonInputError as error:
        # The private reader raises one fixed code per reason, and they are not
        # the same kind of fact. VALIDATION_INTERNAL_ERROR means stdin I/O
        # failed, so no request was ever read and nothing is known about the
        # research material. The remaining codes describe the bytes the caller
        # supplied and stay a refusal of that material.
        #
        # Because this class subclasses ValueError, the content handler below
        # used to catch every one of them and answer RESEARCH_SNAPSHOT_INVALID,
        # which told the operator their paper-curation inputs were malformed
        # even when the transport, not the input, had failed.
        if error.code == "VALIDATION_INTERNAL_ERROR":
            return _internal_validation_failure(error.code, ExitStatus.FAIL)
        _write_internal_json(
            {
                "error_code": "RESEARCH_SNAPSHOT_INVALID",
                "message": (
                    "paper-curation research snapshot preparation was refused"
                ),
                "ok": False,
            }
        )
        return ExitStatus.FAIL
    except (KeyError, TypeError, UnicodeDecodeError, ValueError):
        _write_internal_json(
            {
                "error_code": "RESEARCH_SNAPSHOT_INVALID",
                "message": "paper-curation research snapshot preparation was refused",
                "ok": False,
            }
        )
        return ExitStatus.FAIL
    digest = sha256_hex(snapshot_bytes)
    _write_internal_json(
        {
            "ok": True,
            "snapshot_artifact_id": f"PCRS-{digest[7:]}",
            "snapshot_base64": base64.b64encode(snapshot_bytes).decode("ascii"),
            "snapshot_content_hash": digest,
            "seed_artifacts": seed_artifacts,
            "supporting_artifacts": supporting_artifacts,
        }
    )
    return ExitStatus.PASS


def _installed_evolution_driver(
    *,
    run_spec: Mapping[str, Any],
    evaluator_bundle: Mapping[str, Any],
    resolved_materials: Mapping[str, bytes],
    evaluator_materials: Mapping[str, bytes],
    seed_genomes: list[Mapping[str, Any]],
    execute_candidate: object,
    evaluate_literature: object,
    evaluate_hidden: object,
    resume_state: Mapping[str, Any],
    admit_candidate: object | None = None,
    generation_limit: int | None = None,
    forbidden_material_tokens: tuple[str, ...] = (),
    forbidden_material_hashes: tuple[str, ...] = (),
) -> dict[str, Any]:
    """Run the installed provider-neutral native/Shinka coordinator."""
    return drive_native_evolution(
        run_spec=run_spec,
        evaluator_bundle=evaluator_bundle,
        resolved_materials=resolved_materials,
        evaluator_materials=evaluator_materials,
        seed_genomes=seed_genomes,
        execute_candidate=execute_candidate,
        evaluate_literature=evaluate_literature,
        evaluate_hidden=evaluate_hidden,
        admit_candidate=admit_candidate,
        generation_limit=generation_limit,
        resume_state=resume_state,
        forbidden_material_tokens=forbidden_material_tokens,
        forbidden_material_hashes=forbidden_material_hashes,
    )


def cmd_execute_qualified_evolution_run_stdin(
    _args: argparse.Namespace,
) -> ExitStatus:
    """Reopen a persisted run through T05 and report missing execution ports."""
    try:
        payload = _read_internal_json_object(
            allow_arbitrary_integers=True,
            max_bytes=_INTERNAL_QUALIFIED_RUN_INPUT_MAX_BYTES,
            too_large_code="QUALIFIED_RUN_INPUT_TOO_LARGE",
        )
    except _InternalJsonInputError as error:
        return _internal_validation_failure(error.code, ExitStatus.FAIL)

    try:
        if set(payload) != _QUALIFIED_RUN_REQUEST_FIELDS:
            raise ValueError("qualified evolution-run request has an invalid shape")
        authentication = payload["authenticated_execution_context"]
        binding = payload["qualified_binding"]
        if (
            not isinstance(authentication, dict)
            or not isinstance(binding, dict)
            or payload["generation_limit"] != 1
            or authentication.get("workspace_id") != binding.get("workspace_id")
            or (
                payload["resume_state"] is not None
                and type(payload["resume_state"]) is not dict
            )
        ):
            raise ValueError("qualified evolution-run authority is not an object")
        run_spec_bytes = _bounded_canonical_base64(
            payload["run_spec_base64"], "run_spec_base64"
        )
        evaluator_bundle_bytes = _bounded_canonical_base64(
            payload["evaluator_bundle_base64"], "evaluator_bundle_base64"
        )
        holdout_manifest_bytes = _bounded_canonical_base64(
            payload["holdout_manifest_base64"], "holdout_manifest_base64"
        )
        run_spec = load_qualified_run_spec(
            raw_bytes=run_spec_bytes,
            expected_content_hash=binding["run_spec_content_hash"],
            expected_run_id=payload["persisted_run_id"],
            expected_spec_hash=binding["spec_hash"],
        )
        evaluator_bundle = load_evaluator_bundle(
            raw_bytes=evaluator_bundle_bytes,
            expected_content_hash=binding["evaluator_bundle_content_hash"],
            expected_evaluator_id=binding["evaluator_bundle_id"],
        )
        holdout_manifest = load_holdout_manifest(
            raw_bytes=holdout_manifest_bytes,
            expected_content_hash=binding["holdout_manifest_content_hash"],
            expected_holdout_id=binding["holdout_manifest_id"],
        )
        if (
            run_spec["spec_hash"] != binding["spec_hash"]
            or run_spec["evaluator_bundle_id"] != binding["evaluator_bundle_id"]
            or run_spec["holdout_manifest_id"] != binding["holdout_manifest_id"]
            or run_spec["resolved_refs"]["evaluator_bundle"]["content_hash"]
            != binding["evaluator_bundle_content_hash"]
            or run_spec["resolved_refs"]["holdout_manifest"]["content_hash"]
            != binding["holdout_manifest_content_hash"]
            or evaluator_bundle["holdout_manifest_id"]
            != holdout_manifest["holdout_id"]
        ):
            raise ValueError("qualified local port inputs are not closed")
        local_ports = create_installed_local_run_ports(
            evolution_run_id=run_spec["evolution_run_id"],
            spec_hash=run_spec["spec_hash"],
            workspace_id=authentication["workspace_id"],
            evaluator_bundle=evaluator_bundle,
            holdout_manifest=holdout_manifest,
            holdout_manifest_bytes=holdout_manifest_bytes,
            holdout_manifest_content_hash=binding[
                "holdout_manifest_content_hash"
            ],
        )
        if local_ports.generation_limit not in (None, payload["generation_limit"]):
            raise LocalPortConfigurationError(
                "local generation limit conflicts with the one-generation transport"
            )
        result = execute_qualified_run(
            persisted_run_id=payload["persisted_run_id"],
            authenticated_execution_context=authentication,
            qualified_binding=binding,
            run_spec_bytes=run_spec_bytes,
            evaluator_bundle_bytes=evaluator_bundle_bytes,
            holdout_manifest_bytes=holdout_manifest_bytes,
            resolved_materials=_decode_resolved_materials(
                payload["resolved_materials"]
            ),
            seed_artifacts=_decode_seed_artifacts(payload["seed_artifacts"]),
            drive_run=_installed_evolution_driver,
            execute_candidate_container=local_ports.execute_candidate_container,
            evaluate_public_operation=local_ports.evaluate_public,
            public_evaluator_materials=local_ports.public_evaluator_materials,
            evaluate_hidden_operation=local_ports.evaluate_hidden,
            admit_candidate=local_ports.admit_candidate,
            generation_limit=payload["generation_limit"],
            resume_state=(
                payload["resume_state"]
                if type(payload["resume_state"]) is dict
                else None
            ),
        )
    except LocalPortConfigurationError:
        _write_internal_json(
            {
                "error_code": "RUN_EXECUTOR_UNAVAILABLE",
                "message": "run-scoped local execution prerequisites are unavailable",
                "ok": False,
            }
        )
        return ExitStatus.BLOCKED
    except AdapterGateError as error:
        _write_internal_json(
            {
                "error_code": error.code,
                "message": "qualified evolution-run execution was refused",
                "ok": False,
            }
        )
        return (
            ExitStatus.BLOCKED
            if error.code == "RUN_EXECUTOR_UNAVAILABLE"
            else ExitStatus.FAIL
        )
    except (HoldoutResolutionRefused, KeyError, TypeError, ValueError):
        _write_internal_json(
            {
                "error_code": "RUN_BINDING_INVALID",
                "message": "qualified evolution-run input is invalid",
                "ok": False,
            }
        )
        return ExitStatus.FAIL

    _write_internal_json({"ok": True, "result": result})
    return (
        ExitStatus.PASS
        if result.get("status") == "COMPLETED"
        else ExitStatus.BLOCKED
    )


def cmd_evolve_alpha_check(args: argparse.Namespace) -> ExitStatus:
    """Observe EVOLVE invariants over one ephemeral UTF-8 JSON invocation."""
    path = Path(args.input_path)
    try:
        invocation = json.loads(
            path.read_text(encoding="utf-8"),
            parse_constant=_reject_nonfinite_json_constant,
            parse_float=_parse_finite_json_float,
        )
    except (OSError, ValueError) as exc:
        _emit(
            {
                "outcome": str(ExitStatus.FAIL),
                "error": f"cannot read alpha-check invocation {path}: {exc}",
            },
            as_json=True,
        )
        return ExitStatus.FAIL

    try:
        observation = alpha_check(invocation)
    except AlphaInvocationError as exc:
        _emit(
            {"outcome": str(ExitStatus.FAIL), "error": str(exc)},
            as_json=True,
        )
        return ExitStatus.FAIL

    # Producing an observation is the CLI success condition.  Individual checks
    # truthfully remain BLOCKED or UNASSESSED without changing the process exit.
    _emit(observation, as_json=True)
    return ExitStatus.PASS


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="efoundry",
        description=(
            "Epistemic Foundry v4 runtime CLI. Exit codes encode the typed outcome "
            "vocabulary (PASS=0, FAIL=20, BLOCKED=30, SPEC_GAP=40, INVALIDATED=70, ...)."
        ),
    )
    parser.add_argument("--version", action="version", version=f"efoundry {__version__}")
    parser.add_argument("--json", action="store_true", help="emit machine-readable JSON")
    sub = parser.add_subparsers(dest="command", required=True)

    status = sub.add_parser("status", help="report version and honest maturity")
    status.set_defaults(handler=cmd_status)

    schemas = sub.add_parser("schemas", help="list canonical schemas")
    schemas.set_defaults(handler=cmd_schemas)

    validate = sub.add_parser("validate", help="validate an artifact against a canonical schema")
    validate.add_argument("schema", help="canonical schema name, e.g. forge-session-state")
    validate.add_argument("artifact", help="path to a JSON artifact")
    validate.set_defaults(handler=cmd_validate)

    ledger = sub.add_parser("ledger", help="Noetic Ledger operations")
    ledger_sub = ledger.add_subparsers(dest="ledger_command", required=True)
    verify = ledger_sub.add_parser("verify", help="replay a ledger hash chain")
    verify.add_argument("path", help="path to a ledger JSONL file")
    verify.set_defaults(handler=cmd_ledger_verify)

    retrieve = sub.add_parser("retrieve", help="lexical index and retrieval lanes")
    retrieve_sub = retrieve.add_subparsers(dest="retrieve_command", required=True)

    build = retrieve_sub.add_parser("build", help="build the SQLite FTS5 lexical index")
    build.add_argument("corpus_root", help="corpus directory (read-only)")
    build.add_argument("db_path", help="index database path to write")
    build.add_argument(
        "--public-corpus-policy",
        help="authority policy that explicitly classifies the admitted corpus as public",
    )
    build.add_argument(
        "--rebuild",
        action="store_true",
        help="rebuild even when the recorded corpus snapshot is unchanged",
    )
    build.set_defaults(handler=cmd_retrieve_build)

    query = retrieve_sub.add_parser("query", help="query the lexical index")
    query.add_argument("db_path", help="index database path")
    query.add_argument("--expression", help="FTS5 MATCH expression (lexical lane)")
    query.add_argument(
        "--metadata-only",
        action="store_true",
        help="read the immutable index snapshot metadata without executing a query",
    )
    query.add_argument(
        "--lane",
        choices=retrieval_lanes.CANONICAL_LANES,
        help="run a canonical retrieval lane and emit receipts; lanes this backend "
        "does not serve return their UNSEARCHED sentinel",
    )
    query.add_argument(
        "--limit", type=int, default=retrieval_lanes.DEFAULT_MAX_CANDIDATES
    )
    query.add_argument(
        "--seed-document-id", action="append", default=[], help="citation lane seed"
    )
    query.add_argument(
        "--citation-key", action="append", default=[], help="citation lane key"
    )
    query.add_argument(
        "--term-group",
        action="append",
        default=[],
        help="entity_variable term group, terms separated by '|'",
    )
    query.add_argument(
        "--window-chars",
        type=int,
        default=retrieval_lanes.DEFAULT_COOCCURRENCE_WINDOW,
        help="entity_variable co-occurrence window",
    )
    query.add_argument("--run-id", default="")
    query.add_argument("--query-plan-id", default="")
    query.add_argument("--plan-hash", default="")
    query.add_argument("--policy-bundle-hash", default="")
    query.add_argument("--capability-lease-id", default="CLI-LOCAL-READ")
    query.add_argument("--cutoff-policy-id", default="CLI-TOP-K")
    query.add_argument("--lane-decision-evidence-id", action="append", default=[])
    query.add_argument(
        "--started-at",
        default="",
        help="caller-supplied RFC 3339 start time; nothing here reads a clock",
    )
    query.add_argument(
        "--finished-at", default="", help="caller-supplied RFC 3339 end time"
    )
    query.set_defaults(handler=cmd_retrieve_query)

    evolve = sub.add_parser("evolve", help="EVOLVE runtime observations")
    evolve_sub = evolve.add_subparsers(dest="evolve_command", required=True)
    alpha = evolve_sub.add_parser(
        "alpha-check",
        help="compose existing EVOLVE invariant checks over an ephemeral JSON input",
    )
    alpha.add_argument("input_path", help="UTF-8 JSON invocation file")
    alpha.set_defaults(handler=cmd_evolve_alpha_check)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    outcome = args.handler(args)
    return EXIT_CODES[outcome]


if __name__ == "__main__":  # pragma: no cover - process entry point
    sys.exit(main())
