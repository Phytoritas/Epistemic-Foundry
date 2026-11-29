"""Closed JSONL runner for Foundry's pinned ShinkaEvolve v0.0.7 lane.

This process owns no provider credentials, evaluator, execution token, hidden
material, or scientific authority. It consumes the pinned Shinka prompt/edit,
SQLite program database, archive/island maintenance, and fixed-route bandit
primitives. All effects remain synchronous parent-owned callbacks.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import os
import sys
import zlib
from copy import deepcopy
from pathlib import Path
from typing import Any, Mapping

PROTOCOL = "foundry-shinka-bridge-v1"
SOURCE_COMMIT = "c4568adde253cacf185be3a8412c3c2142761ebe"
SHINKA_VERSION = "0.0.7"
WHEEL_ENV = "EFOUNDRY_SHINKA_WHEEL"
MAX_MESSAGE_BYTES = 16_777_216
MAX_MESSAGES = 4_096
MAX_SQLITE_BYTES = 8_388_608

PATCH_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "properties": {"patch_text": {"type": "string", "minLength": 1}},
    "required": ["patch_text"],
}


class ProtocolError(RuntimeError):
    pass


class GenerationFailed(RuntimeError):
    def __init__(self, message: str, state: Mapping[str, Any]):
        super().__init__(message)
        self.state = deepcopy(dict(state))


def _bounded_error_message(error: BaseException) -> str:
    """Return a closed diagnostic from the public-only compatibility child."""
    message = str(error).strip() or type(error).__name__
    return message[:2_048]


def _canonical(value: Any) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")


def _sha256_bytes(value: bytes) -> str:
    return f"sha256:{hashlib.sha256(value).hexdigest()}"


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return f"sha256:{digest.hexdigest()}"


def _json_safe(value: Any) -> Any:
    if hasattr(value, "tolist"):
        return _json_safe(value.tolist())
    if isinstance(value, Mapping):
        return {str(key): _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    if isinstance(value, float) and not math.isfinite(value):
        raise ProtocolError("upstream state contains a non-finite value")
    if value is None or type(value) in {bool, int, float, str}:
        return value
    raise ProtocolError(f"upstream state contains unsupported {type(value).__name__}")


class Channel:
    def __init__(self) -> None:
        self.protocol = PROTOCOL
        self.nonce: str | None = None
        self.receive_seq = 0
        self.send_seq = 0
        self.messages = 0

    def receive(self, expected: set[str]) -> dict[str, Any]:
        self.messages += 1
        if self.messages > MAX_MESSAGES:
            raise ProtocolError("message count cap exceeded")
        line = sys.stdin.buffer.readline(MAX_MESSAGE_BYTES + 2)
        if not line:
            raise EOFError("Foundry bridge closed")
        if len(line) > MAX_MESSAGE_BYTES or not line.endswith(b"\n"):
            raise ProtocolError("message byte cap exceeded")
        try:
            value = json.loads(line)
        except ValueError as error:
            raise ProtocolError("invalid JSON") from error
        if type(value) is not dict or value.get("type") not in expected:
            raise ProtocolError("unexpected message type")
        if value.get("protocol") != self.protocol or value.get("seq") != self.receive_seq:
            raise ProtocolError("protocol or sequence mismatch")
        incoming_nonce = value.get("run_nonce")
        if self.nonce is None:
            if type(incoming_nonce) is not str or len(incoming_nonce) != 64:
                raise ProtocolError("run nonce is invalid")
            self.nonce = incoming_nonce
        elif incoming_nonce != self.nonce:
            raise ProtocolError("run nonce mismatch")
        self.receive_seq += 1
        return value

    def send(self, message_type: str, **payload: Any) -> None:
        if self.nonce is None:
            raise ProtocolError("cannot send before nonce establishment")
        value = {
            "type": message_type,
            "protocol": self.protocol,
            "run_nonce": self.nonce,
            "seq": self.send_seq,
            **payload,
        }
        encoded = _canonical(value) + b"\n"
        if len(encoded) > MAX_MESSAGE_BYTES:
            raise ProtocolError("outbound message byte cap exceeded")
        sys.stdout.buffer.write(encoded)
        sys.stdout.buffer.flush()
        self.send_seq += 1

    def callback(self, callback_type: str, **payload: Any) -> dict[str, Any]:
        request_id = _sha256_bytes(
            _canonical(
                {
                    "nonce": self.nonce,
                    "send_seq": self.send_seq,
                    "callback_type": callback_type,
                    "payload": payload,
                }
            )
        )
        self.send(f"{callback_type}_request", request_id=request_id, **payload)
        response = self.receive({f"{callback_type}_response"})
        if response.get("request_id") != request_id:
            raise ProtocolError("callback response ID mismatch")
        return response


def _require_mapping(value: Any, name: str) -> dict[str, Any]:
    if type(value) is not dict:
        raise ProtocolError(f"{name} must be an object")
    return dict(value)


def _metric_at(value: Mapping[str, Any], dotted_path: str) -> float | None:
    current: Any = value
    for part in dotted_path.split("."):
        if type(current) is not dict or part not in current:
            return None
        current = current[part]
    if type(current) in {int, float} and not isinstance(current, bool):
        number = float(current)
        return number if math.isfinite(number) else None
    return None


def _stable_program_id(
    *,
    run_id: str,
    generation: int,
    target_id: str,
    parent_backend_program_id: str,
    parent_candidate_id: str,
    inspiration_backend_program_ids: list[str],
    source_hash: str,
) -> str:
    digest = hashlib.sha256(
        _canonical(
            {
                "run_id": run_id,
                "generation": generation,
                "target_id": target_id,
                "parent_backend_program_id": parent_backend_program_id,
                "parent_candidate_id": parent_candidate_id,
                "inspiration_backend_program_ids": inspiration_backend_program_ids,
                "source_hash": source_hash,
            }
        )
    ).hexdigest()
    return f"SHINKA-{digest[:32]}"


def _seed_program_id(run_id: str, target_id: str, source_hash: str) -> str:
    digest = hashlib.sha256(
        _canonical({"run_id": run_id, "target_id": target_id, "source_hash": source_hash})
    ).hexdigest()
    return f"SHINKA-SEED-{digest[:27]}"


def _parent_id(target: Mapping[str, Any], candidates: list[Mapping[str, Any]]) -> str:
    explicit = target.get("parent_candidate_id")
    if type(explicit) is str and explicit:
        return explicit
    for candidate in candidates:
        for key in ("candidate_id", "hypothesis_genome_id", "genome_id"):
            value = candidate.get(key)
            if type(value) is str and value:
                return value
    raise ProtocolError("execution target has no parent candidate identity")


def _make_prompt(
    target: Mapping[str, Any],
    parent_program: Any,
    archive_inspirations: list[Any],
    top_k_inspirations: list[Any],
) -> tuple[str, str]:
    import numpy as np
    from shinka.core.sampler import PromptSampler

    language = target.get("language", "python")
    patch_type = target.get("patch_type", "diff")
    if patch_type not in {"diff", "full"}:
        raise ProtocolError("only diff or full EVOLVE-BLOCK patches are allowed")
    deterministic_seed = int.from_bytes(
        hashlib.sha256(
            _canonical(
                {"parent_id": parent_program.id, "target_id": target.get("target_id")}
            )
        ).digest()[:4],
        "big",
    )
    np.random.seed(deterministic_seed)
    sampler = PromptSampler(
        task_sys_msg=target.get("public_task_prompt"),
        language=language,
        patch_types=[patch_type],
        patch_type_probs=[1.0],
        use_text_feedback=False,
    )
    system_prompt, user_prompt, selected = sampler.sample(
        parent_program, archive_inspirations, top_k_inspirations
    )
    if selected != patch_type:
        raise ProtocolError("Shinka selected an undeclared patch type")
    return f"{system_prompt}\n\n{user_prompt}", selected


def _apply_patch(
    target: Mapping[str, Any], parent_source: str, patch_text: str, patch_type: str
) -> str:
    from shinka.edit import apply_diff_patch, apply_full_patch

    source = parent_source
    language = target.get("language", "python")
    apply = apply_diff_patch if patch_type == "diff" else apply_full_patch
    updated, count, _, error, _, _ = apply(
        patch_text, original_str=source, language=language, verbose=False
    )
    if error is not None or count < 1 or updated == source:
        raise ProtocolError(error or "Shinka patch did not alter the EVOLVE-BLOCK")
    block = _require_mapping(target.get("evolve_block"), "EVOLVE-BLOCK contract")
    start = block.get("start_marker")
    end = block.get("end_marker")
    if (
        type(start) is not str
        or not start
        or type(end) is not str
        or not end
        or start == end
        or source.count(start) != 1
        or source.count(end) != 1
        or updated.count(start) != 1
        or updated.count(end) != 1
    ):
        raise ProtocolError("Shinka patch has an invalid EVOLVE-BLOCK shell")

    def split(value: str) -> tuple[str, str, str]:
        start_at = value.index(start) + len(start)
        end_at = value.index(end, start_at)
        return value[:start_at], value[start_at:end_at], value[end_at:]

    source_prefix, source_block, source_suffix = split(source)
    updated_prefix, updated_block, updated_suffix = split(updated)
    # Shinka's upstream diff applier normalizes a missing terminal newline.
    # Restore the exact sealed shell when that is the only outside-block byte
    # difference; every other prefix/suffix edit remains a hard failure.
    if (
        updated_prefix != source_prefix
        or updated_suffix.rstrip("\r\n") != source_suffix.rstrip("\r\n")
    ):
        raise ProtocolError("Shinka patch changed code outside the EVOLVE-BLOCK")
    if updated_block == source_block:
        raise ProtocolError("Shinka patch did not alter the EVOLVE-BLOCK")
    return f"{source_prefix}{updated_block}{source_suffix}"


def _target_context(
    *,
    database: Any,
    target: Mapping[str, Any],
    seed_program: Any,
    root_parent_candidate_id: str,
    prior_crosswalk: list[dict[str, Any]],
) -> tuple[Any, list[Any], list[Any], str, list[str], str]:
    """Select one exact restored parent and bounded inspirations per target."""
    target_id = target["target_id"]
    rows_by_backend = {
        row.get("backend_program_id"): row
        for row in prior_crosswalk
        if row.get("target_id") == target_id
    }
    programs = [
        program
        for program in database.get_all_programs()
        if (program.metadata or {}).get("foundry_target_id") == target_id
    ]
    by_id = {program.id: program for program in programs}
    if seed_program.id not in by_id:
        raise ProtocolError("target seed program disappeared from the restored database")
    for backend_id, row in rows_by_backend.items():
        program = by_id.get(backend_id)
        if program is None:
            raise ProtocolError("crosswalk program is missing from the restored database")
        if (
            row.get("source_text") != program.code
            or row.get("source_hash")
            != _sha256_bytes(program.code.encode("utf-8"))
        ):
            raise ProtocolError("restored program source differs from its crosswalk")

    descendants = [by_id[backend_id] for backend_id in rows_by_backend]

    def rank(program: Any) -> tuple[int, float, int, str]:
        score = program.combined_score
        if isinstance(score, bool) or not isinstance(score, (int, float)):
            score = float("-inf")
        return (
            1 if program.correct else 0,
            float(score),
            int(program.generation),
            str(program.id),
        )

    # Once a target has a scored descendant, continue from the strongest
    # restored descendant even when it is incorrect; silently reseeding would
    # erase the repair lineage and make later scores incomparable.
    parent = max(descendants, key=rank) if descendants else seed_program
    remaining = sorted(
        (program for program in descendants if program.id != parent.id),
        key=rank,
        reverse=True,
    )
    archive = [program for program in remaining if program.in_archive][:1]
    archive_ids = {program.id for program in archive}
    top_k = [program for program in remaining if program.id not in archive_ids][:1]

    if parent.id == seed_program.id:
        parent_candidate_id = root_parent_candidate_id
        root_id = root_parent_candidate_id
    else:
        parent_row = rows_by_backend[parent.id]
        parent_candidate_id = parent_row.get("candidate_id")
        root_id = parent_row.get("root_parent_candidate_id")
        if type(parent_candidate_id) is not str or type(root_id) is not str:
            raise ProtocolError("restored parent has no exact Foundry lineage")
    inspiration_programs = [*archive, *top_k]
    inspiration_candidate_ids = []
    for program in inspiration_programs:
        candidate_id = rows_by_backend[program.id].get("candidate_id")
        if type(candidate_id) is not str or not candidate_id:
            raise ProtocolError("restored inspiration has no Foundry identity")
        inspiration_candidate_ids.append(candidate_id)
    return (
        parent,
        archive,
        top_k,
        parent_candidate_id,
        inspiration_candidate_ids,
        root_id,
    )


def _restore_sqlite(previous_state: Mapping[str, Any], db_path: Path) -> None:
    if db_path.exists() or Path(f"{db_path}-wal").exists() or Path(f"{db_path}-shm").exists():
        raise ProtocolError("fresh Shinka SQLite target is not empty")
    if not previous_state:
        return
    snapshot = _require_mapping(previous_state.get("sqlite_snapshot"), "SQLite snapshot")
    if set(snapshot) != {
        "encoding",
        "raw_sha256",
        "compressed_sha256",
        "compressed_bytes_b64",
        "wal_checkpoint",
    } or snapshot.get("encoding") != "zlib+base64":
        raise ProtocolError("SQLite snapshot has an invalid closed shape")
    try:
        compressed = base64.b64decode(snapshot["compressed_bytes_b64"], validate=True)
    except (KeyError, TypeError, ValueError) as error:
        raise ProtocolError("SQLite snapshot base64 is invalid") from error
    if _sha256_bytes(compressed) != snapshot.get("compressed_sha256"):
        raise ProtocolError("SQLite snapshot compressed digest mismatch")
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
        raise ProtocolError("SQLite snapshot exceeds the decompression bound")
    if not raw.startswith(b"SQLite format 3\x00"):
        raise ProtocolError("SQLite snapshot header is invalid")
    if _sha256_bytes(raw) != snapshot.get("raw_sha256"):
        raise ProtocolError("SQLite snapshot raw digest mismatch")
    db_path.write_bytes(raw)


def _remove_nondeterministic_maintenance_times(database: Any, program: Any) -> None:
    keys = {
        "postprocess_db_maintenance_started_at",
        "postprocess_db_maintenance_finished_at",
        "postprocess_db_maintenance_seconds",
    }
    metadata = {key: value for key, value in (program.metadata or {}).items() if key not in keys}
    program.metadata = metadata
    database.cursor.execute(
        "UPDATE programs SET metadata = ? WHERE id = ?",
        (json.dumps(metadata, sort_keys=True, separators=(",", ":")), program.id),
    )
    database.conn.commit()


def _maintained_add(database: Any, program: Any) -> None:
    database.add(program, defer_maintenance=True)
    database.run_post_add_maintenance(program, recompute_embeddings=False)
    _remove_nondeterministic_maintenance_times(database, program)
    database.check_scheduled_operations()


def _checkpoint_sqlite(database: Any, db_path: Path) -> dict[str, Any]:
    database.conn.commit()
    checkpoint = database.conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
    database.conn.commit()
    raw = db_path.read_bytes()
    if not raw.startswith(b"SQLite format 3\x00") or len(raw) > MAX_SQLITE_BYTES:
        raise ProtocolError("SQLite checkpoint is invalid or too large")
    compressed = zlib.compress(raw, level=9)
    return {
        "encoding": "zlib+base64",
        "raw_sha256": _sha256_bytes(raw),
        "compressed_sha256": _sha256_bytes(compressed),
        "compressed_bytes_b64": base64.b64encode(compressed).decode("ascii"),
        "wal_checkpoint": {
            "mode": "TRUNCATE",
            "busy": int(checkpoint[0]),
            "log_frames": int(checkpoint[1]),
            "checkpointed_frames": int(checkpoint[2]),
        },
    }


def _route_key(route: Mapping[str, Any]) -> str:
    return f"{route.get('provider')}|{route.get('model_id')}|{route.get('effort')}"


def _fixed_bandit(
    *, routes: list[Mapping[str, Any]], run_id: str, generation: int,
    previous_state: Mapping[str, Any]
) -> Any:
    from shinka.llm.prioritization import FixedSampler

    names = [_route_key(route) for route in routes]
    if len(names) != 2 or len(set(names)) != 2:
        raise ProtocolError("fixed bandit requires two distinct sealed routes")
    seed = int.from_bytes(
        hashlib.sha256(
            _canonical(
                {
                    "run_id": run_id,
                    "generation": generation,
                    "high_water_mark": previous_state.get("high_water_mark", 0),
                }
            )
        ).digest()[:8],
        "big",
    )
    bandit = FixedSampler(arm_names=names, seed=seed, prior_probs=None)
    observed = previous_state.get("bandit")
    if observed is not None:
        record = _require_mapping(observed, "bandit checkpoint")
        if (
            record.get("status") != "ENABLED"
            or record.get("class") != "FixedSampler"
            or record.get("arm_names") != names
            or type(record.get("state")) is not dict
        ):
            raise ProtocolError("bandit checkpoint does not match sealed routes")
        bandit.set_state(deepcopy(record["state"]))
    return bandit


def _select_route(bandit: Any, routes: list[Mapping[str, Any]]) -> tuple[dict[str, Any], str]:
    one_hot, _probabilities = bandit.select_llm()
    indices = [index for index, value in enumerate(one_hot.tolist()) if float(value) == 1.0]
    if len(indices) != 1:
        raise ProtocolError("upstream fixed bandit returned no unique route")
    route = _require_mapping(routes[indices[0]], "provider route")
    return route, _route_key(route)


def _bandit_export(bandit: Any, routes: list[Mapping[str, Any]]) -> dict[str, Any]:
    names = [_route_key(route) for route in routes]
    return {
        "status": "ENABLED",
        "class": "FixedSampler",
        "policy": "sealed_equal_prior_no_reward_learning",
        "arm_names": names,
        "state": _json_safe(bandit.get_state()),
    }


def _database_observations(database: Any) -> dict[str, Any]:
    programs = sorted(database.get_all_programs(), key=lambda item: item.id)
    islands: dict[int, list[str]] = {}
    combined: list[dict[str, Any]] = []
    for program in programs:
        island = int(program.island_idx or 0)
        islands.setdefault(island, []).append(program.id)
        combined.append(
            {
                "backend_program_id": program.id,
                "combined_score": float(program.combined_score),
                "correct": bool(program.correct),
            }
        )
    return {
        "archive": [program.id for program in programs if program.in_archive],
        "island": [
            {"island_id": island, "backend_program_ids": sorted(ids)}
            for island, ids in sorted(islands.items())
        ],
        "combined_score": combined,
        "novelty": {
            "status": "UNASSESSED",
            "reason": "embedding_and_llm_novelty_judgment_not_admitted_to_compatibility_lane",
        },
    }


def _export_state(
    *, database: Any, db_path: Path, run_id: str, generation: int,
    prior_crosswalk: list[dict[str, Any]], current_crosswalk: list[dict[str, Any]],
    result: Mapping[str, Any], bandit: Any, routes: list[Mapping[str, Any]]
) -> dict[str, Any]:
    all_crosswalk = [*deepcopy(prior_crosswalk), *deepcopy(current_crosswalk)]
    backend_ids = [item.get("backend_program_id") for item in all_crosswalk]
    candidate_ids = [item.get("candidate_id") for item in all_crosswalk]
    if len(backend_ids) != len(set(backend_ids)) or len(candidate_ids) != len(set(candidate_ids)):
        raise ProtocolError("candidate crosswalk contains duplicate identities")
    return {
        "protocol": PROTOCOL,
        "source_commit": SOURCE_COMMIT,
        "evolution_run_id": run_id,
        "generation": generation,
        "high_water_mark": len(database.get_all_programs()),
        "sqlite_snapshot": _checkpoint_sqlite(database, db_path),
        "candidate_crosswalk": all_crosswalk,
        "result": deepcopy(dict(result)),
        "bandit": _bandit_export(bandit, routes),
    }


def _run_generation(
    channel: Channel, start: Mapping[str, Any]
) -> tuple[dict[str, Any], dict[str, Any]]:
    from shinka.database import DatabaseConfig, Program, ProgramDatabase

    run_id = start.get("evolution_run_id")
    generation = start.get("generation")
    candidates = start.get("candidates")
    targets = start.get("execution_targets")
    routes = start.get("provider_routes")
    previous_state = start.get("previous_state")
    if (
        type(run_id) is not str or type(generation) is not int or generation < 0
        or type(candidates) is not list or type(targets) is not list
        or type(routes) is not list or len(routes) != 2 or type(previous_state) is not dict
    ):
        raise ProtocolError("start_generation payload is malformed")
    if previous_state and (
        previous_state.get("protocol") != PROTOCOL
        or previous_state.get("source_commit") != SOURCE_COMMIT
        or previous_state.get("evolution_run_id") != run_id
        or type(previous_state.get("generation")) is not int
        or previous_state["generation"] >= generation
    ):
        raise ProtocolError("previous checkpoint is not an earlier state of this run")
    db_path = Path.cwd() / "shinka-cache.sqlite3"
    _restore_sqlite(previous_state, db_path)
    database = ProgramDatabase(
        DatabaseConfig(
            db_path=str(db_path), num_islands=1, archive_size=40,
            migration_interval=0, migration_rate=0.0, enable_dynamic_islands=False,
        ),
        embedding_model="",
    )
    bandit = _fixed_bandit(
        routes=routes, run_id=run_id, generation=generation, previous_state=previous_state
    )
    prior_crosswalk = previous_state.get("candidate_crosswalk", [])
    if type(prior_crosswalk) is not list or any(type(item) is not dict for item in prior_crosswalk):
        database.close()
        raise ProtocolError("previous candidate crosswalk is malformed")
    crosswalk: list[dict[str, Any]] = []
    raw_outputs: list[dict[str, Any]] = []
    raw_evaluations: dict[str, dict[str, Any]] = {}
    scalar_values: list[dict[str, Any]] = []
    provider_requests_serviced = 0
    result: dict[str, Any] = {
        "advisory_backend_signals": {}, "admitted_candidates": [],
        "raw_evaluator_outputs": [], "raw_evaluations": {},
        "provider_requests_serviced": 0,
        "provider_request_upper_bound": len(targets),
        "provider_request_count_policy": (
            "counts each unique validated request immediately before invoking the parent "
            "provider callback; failed callback invocations are consumed but end the batch"
        ),
    }

    def partial_state() -> dict[str, Any]:
        result["advisory_backend_signals"] = _database_observations(database)
        result["advisory_backend_signals"]["public_metric"] = deepcopy(scalar_values)
        result["advisory_backend_signals"]["bandit_state"] = _bandit_export(bandit, routes)
        result["admitted_candidates"] = deepcopy(crosswalk)
        result["raw_evaluator_outputs"] = deepcopy(raw_outputs)
        result["raw_evaluations"] = deepcopy(raw_evaluations)
        result["provider_requests_serviced"] = provider_requests_serviced
        return _export_state(
            database=database, db_path=db_path, run_id=run_id, generation=generation,
            prior_crosswalk=prior_crosswalk, current_crosswalk=crosswalk, result=result,
            bandit=bandit, routes=routes,
        )

    # Do not declare the batch started until the previous snapshot, database,
    # and bandit have all been restored and a current-generation rollback
    # point can be exported.  If the child is killed before a later partial
    # export, the parent can bind this exact baseline and discard the
    # disposable cache mutations while preserving already completed Foundry
    # admission/evaluation effects separately.
    baseline_state = partial_state()
    channel.send(
        "generation_started",
        generation=generation,
        baseline_state=baseline_state,
    )

    try:
        for raw_target in targets:
            target = _require_mapping(raw_target, "execution target")
            target_id = target.get("target_id")
            source = target.get("source_text")
            if type(target_id) is not str or not target_id or type(source) is not str or not source:
                raise ProtocolError("execution target identity or source is invalid")
            parent_id = _parent_id(target, candidates)
            source_hash = _sha256_bytes(source.encode("utf-8"))
            seed_id = _seed_program_id(run_id, target_id, source_hash)
            seed_program = database.get(seed_id)
            if seed_program is None:
                seed_program = Program(
                    id=seed_id, code=source, language=target.get("language", "python"),
                    parent_id=None, generation=0, timestamp=0.0, combined_score=0.0,
                    public_metrics={}, private_metrics={}, correct=False,
                    metadata={"foundry_target_id": target_id, "foundry_parent_id": parent_id},
                )
                _maintained_add(database, seed_program)
            elif seed_program.code != source:
                raise ProtocolError("restored initial program does not match target source")
            (
                parent_program,
                archive_inspirations,
                top_k_inspirations,
                parent_candidate_id,
                inspiration_candidate_ids,
                root_parent_candidate_id,
            ) = _target_context(
                database=database,
                target=target,
                seed_program=seed_program,
                root_parent_candidate_id=parent_id,
                prior_crosswalk=prior_crosswalk,
            )
            inspiration_programs = [*archive_inspirations, *top_k_inspirations]
            inspiration_backend_program_ids = [
                program.id for program in inspiration_programs
            ]

            prompt, patch_type = _make_prompt(
                target,
                parent_program,
                archive_inspirations,
                top_k_inspirations,
            )
            route, route_name = _select_route(bandit, routes)
            provider_requests_serviced += 1
            provider_response = channel.callback(
                "provider", provider=route.get("provider"), model_id=route.get("model_id"),
                effort=route.get("effort"), prompt=prompt, output_schema=PATCH_SCHEMA,
            )
            if (
                provider_response.get("provider") != route.get("provider")
                or provider_response.get("model_id") != route.get("model_id")
                or provider_response.get("effort") != route.get("effort")
            ):
                raise ProtocolError("provider response route mismatch")
            bandit.update(route_name, reward=None, baseline=None)
            response_value = _require_mapping(provider_response.get("result"), "provider result")
            patch_text = response_value.get("patch_text")
            if type(patch_text) is not str or not patch_text:
                raise ProtocolError("provider result omitted patch_text")
            evolved_source = _apply_patch(
                target, parent_program.code, patch_text, patch_type
            )
            evolved_hash = _sha256_bytes(evolved_source.encode("utf-8"))
            backend_program_id = _stable_program_id(
                run_id=run_id, generation=generation, target_id=target_id,
                parent_backend_program_id=parent_program.id,
                parent_candidate_id=parent_candidate_id,
                inspiration_backend_program_ids=inspiration_backend_program_ids,
                source_hash=evolved_hash,
            )
            candidate = {
                "backend_program_id": backend_program_id, "target_id": target_id,
                "source_text": evolved_source, "source_hash": evolved_hash,
                "language": target.get("language", "python"), "patch_type": patch_type,
                "protected_artifact_hashes": deepcopy(target.get("protected_artifact_hashes")),
                "parent_backend_program_id": parent_program.id,
                "parent_source_hash": _sha256_bytes(
                    parent_program.code.encode("utf-8")
                ),
                "inspiration_backend_program_ids": inspiration_backend_program_ids,
                "root_parent_candidate_id": root_parent_candidate_id,
                "lineage": {"parent_ids": [parent_candidate_id],
                            "inspiration_ids": inspiration_candidate_ids,
                            "generation": generation},
            }
            admission_response = channel.callback("admission", candidate=candidate)
            admitted = _require_mapping(admission_response.get("admitted"), "admission")
            candidate_id = admitted.get("candidate_id")
            artifact_id = admitted.get("candidate_artifact_id")
            if (
                type(candidate_id) is not str or not candidate_id
                or type(artifact_id) is not str or not artifact_id
                or any(item.get("candidate_id") == candidate_id for item in crosswalk)
            ):
                raise ProtocolError("admission omitted or duplicated Foundry identity")
            row = {
                "backend_program_id": backend_program_id, "candidate_id": candidate_id,
                "candidate_artifact_id": artifact_id, "target_id": target_id,
                "source_hash": evolved_hash, "source_text": evolved_source,
                "parent_backend_program_id": parent_program.id,
                "parent_candidate_id": parent_candidate_id,
                "parent_source_hash": candidate["parent_source_hash"],
                "inspiration_backend_program_ids": inspiration_backend_program_ids,
                "inspiration_candidate_ids": inspiration_candidate_ids,
                "root_parent_candidate_id": root_parent_candidate_id,
                "lineage": deepcopy(candidate["lineage"]),
                "generation": generation, "patch_type": patch_type,
            }
            crosswalk.append(deepcopy(row))
            execution_response = channel.callback(
                "execute", candidate_id=candidate_id, target_id=target_id
            )
            raw_evaluator_output = _require_mapping(
                execution_response.get("result"), "raw evaluator output"
            )
            _canonical(raw_evaluator_output)
            public_scalar = _require_mapping(
                target.get("public_search_scalar"), "public search scalar"
            )
            scalar = _metric_at(raw_evaluator_output, str(public_scalar.get("metric", "")))
            if scalar is not None:
                scalar_values.append(
                    {"candidate_id": candidate_id, "metric": public_scalar["metric"],
                     "direction": public_scalar.get("direction"), "value": scalar}
                )
            combined_score = 0.0 if scalar is None else (
                scalar if public_scalar.get("direction") == "maximize" else -scalar
            )
            program = Program(
                id=backend_program_id, code=evolved_source,
                language=target.get("language", "python"), parent_id=parent_program.id,
                archive_inspiration_ids=[
                    program.id for program in archive_inspirations
                ],
                top_k_inspiration_ids=[
                    program.id for program in top_k_inspirations
                ],
                generation=generation, timestamp=float(generation), code_diff=patch_text,
                combined_score=combined_score,
                public_metrics=({str(public_scalar["metric"]): scalar} if scalar is not None else {}),
                private_metrics={}, correct=raw_evaluator_output.get("correct") is True,
                metadata={
                    "foundry_candidate_id": candidate_id,
                    "foundry_candidate_artifact_id": artifact_id,
                    "foundry_target_id": target_id,
                    "foundry_parent_candidate_id": parent_candidate_id,
                    "root_parent_candidate_id": root_parent_candidate_id,
                    "score_transform": (
                        "identity" if public_scalar.get("direction") == "maximize" else "negate"
                    ),
                },
            )
            _maintained_add(database, program)
            raw_row = {
                "candidate_id": candidate_id, "candidate_artifact_id": artifact_id,
                "target_id": target_id,
                "raw_evaluator_output": deepcopy(raw_evaluator_output),
            }
            raw_outputs.append(raw_row)
            raw_evaluations[candidate_id] = deepcopy(raw_evaluator_output)
        state = partial_state()
        return state, deepcopy(result)
    except BaseException as error:
        try:
            state = partial_state()
        except BaseException:
            state = {}
        raise GenerationFailed(str(error), state) from error
    finally:
        database.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--foundry-bridge", required=True)
    args = parser.parse_args(argv)
    if args.foundry_bridge != PROTOCOL:
        return 64
    import shinka

    if getattr(shinka, "__version__", None) != SHINKA_VERSION:
        return 65
    wheel_raw = os.environ.get(WHEEL_ENV, "")
    wheel = Path(wheel_raw)
    if not wheel_raw or not wheel.is_absolute() or not wheel.is_file():
        return 66
    wheel_digest = _sha256_file(wheel)
    channel = Channel()
    state: dict[str, Any] = {}
    generation: int | None = None
    try:
        hello = channel.receive({"hello"})
        if (
            hello.get("shinka_version") != SHINKA_VERSION
            or hello.get("source_commit") != SOURCE_COMMIT
            or hello.get("wheel_digest") != wheel_digest
        ):
            raise ProtocolError("source handshake mismatch")
        channel.send(
            "hello", shinka_version=SHINKA_VERSION,
            source_commit=SOURCE_COMMIT, wheel_digest=wheel_digest,
        )
        start = channel.receive({"start_generation"})
        generation = start.get("generation")
        state, result = _run_generation(channel, start)
        channel.send("state_export", state=state)
        channel.send("generation_complete", result=result)
        quiesce = channel.receive({"quiesce"})
        if quiesce.get("generation") != generation:
            raise ProtocolError("quiesce generation mismatch")
        channel.send("quiesced", generation=generation)
        return 0
    except BaseException as error:
        if isinstance(error, GenerationFailed):
            state = error.state
        if channel.nonce is not None and generation is not None:
            try:
                channel.send(
                    "generation_failed", generation=generation, state=state,
                    error_type=type(error).__name__,
                    error_message=_bounded_error_message(error),
                )
            except BaseException:
                pass
        return 70


if __name__ == "__main__":
    raise SystemExit(main())
