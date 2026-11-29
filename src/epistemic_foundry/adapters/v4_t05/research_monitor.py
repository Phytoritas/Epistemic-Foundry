"""Local, read-only browser view of literature research documents.

The monitor reads the JSON documents that run_literature_research writes; it
never launches research, calls a model, or edits a document. A saved model
response is an execution fact, not scientific support.
"""
from __future__ import annotations

import argparse
import json
import os
import threading
from copy import deepcopy
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

from epistemic_foundry.domain.vocabularies import WireToken

LANES = (WireToken.LOWER_CODEX.value, WireToken.LOWER_CLAUDE.value)
PHASES = {"PROPOSALS": "proposal", "CROSS_EXAMINATION": "cross"}
MAX_DOCUMENT_BYTES = 48 * 1024 * 1024


def process_state(pid: object) -> str:
    """ALIVE, STOPPED or UNKNOWN. Never sends signal 0 on Windows (it is Ctrl+C)."""
    if type(pid) is not int or pid <= 0:
        return "UNKNOWN"
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return "UNKNOWN" if ctypes.get_last_error() == 5 else "STOPPED"
        try:
            code = wintypes.DWORD()
            if not kernel.GetExitCodeProcess(handle, ctypes.byref(code)):
                return "UNKNOWN"
            return "ALIVE" if code.value == 259 else "STOPPED"
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return "ALIVE"
    except ProcessLookupError:
        return "STOPPED"
    except PermissionError:
        return "UNKNOWN"


def _strip_reported_evidence(value: dict) -> dict:
    """Source cards are served once in claims; drop the per-test copies."""
    result = deepcopy(value)
    for kind in ("literature_tests", "insights"):
        for row in result.get(kind, []):
            row.pop("reported_evidence", None)
    return result


def _arm_of(name: str) -> str:
    stem = name[:-5] if name.endswith(".json") else name
    parts = stem.split(".")
    return parts[-1] if len(parts) >= 2 else "research"


def _case_of(name: str) -> str:
    stem = name[:-5] if name.endswith(".json") else name
    parts = stem.split(".")
    return ".".join(parts[:-1]) if len(parts) >= 2 else stem


def _attempt_view(attempt: dict) -> dict:
    view = {key: attempt[key] for key in ("attempt_index", "status") if key in attempt}
    for key in ("failure_class", "failure_detail"):
        if key in attempt:
            view[key] = attempt[key]
    if "brief" in attempt:
        view["brief"] = deepcopy(attempt["brief"])
    if "cross_examination" in attempt:
        view["cross_examination"] = _strip_reported_evidence(attempt["cross_examination"])
    receipt = attempt.get("model_routing_receipt") or {}
    if receipt.get("selected_model_id"):
        view["model_id"] = receipt["selected_model_id"]
    return view


def _steps(state: dict, live: str) -> list[dict]:
    """One row per (generation, lane, phase): the unit the graph draws."""
    if state["status"] == "NO_NEW_EVIDENCE" and not state["rounds"]:
        return []
    config = state["configuration"]
    generations = len(state["rounds"]) if state["status"] == "STOPPED" else config["generations"]
    continuation = config.get("continuation")
    start_generation = continuation["parent"]["generation"] + 1 if continuation else 0
    models = {lane: route["model_id"] for lane, route in config["lanes"].items()}
    completed = {record["generation"]: record for record in state["rounds"]}
    partial = state.get("partial_council_round") or {}
    activity = state.get("activity", {})
    steps = []
    for generation in range(start_generation, start_generation + generations):
        record = completed.get(generation)
        is_partial = partial.get("generation") == generation
        for lane in LANES:
            for phase_key, phase in PHASES.items():
                attempts_field = "proposal_attempts" if phase == "proposal" else "cross_exam_attempts"
                attempts = [_attempt_view(a) for a in (partial.get(attempts_field, {}).get(lane, []) if is_partial else [])]
                act = activity.get(f"{generation}:{phase_key}:{lane}") or {}
                content = None
                status = "PLANNED"
                if record is not None:
                    output = record["council"][lane]
                    content = deepcopy(output["brief"]) if phase == "proposal" else _strip_reported_evidence(output["cross_examination"])
                    status = "DONE"
                else:
                    success = next((a for a in reversed(attempts) if a.get("status") == WireToken.SUCCEEDED.value), None)
                    if success is not None:
                        content = success.get("brief") if phase == "proposal" else success.get("cross_examination")
                        status = "DONE"
                    elif act.get("status") == "RUNNING":
                        status = "STALLED" if live == "STOPPED" else ("RUNNING" if live != "UNKNOWN" else "UNKNOWN")
                    elif act.get("status") == "RESPONSE_RECEIVED":
                        status = "STALLED" if live == "STOPPED" else "RUNNING"
                    elif attempts and attempts[-1].get("status") == WireToken.FAILED.value:
                        status = "FAILED"
                    elif act.get("status") == "FAILED":
                        status = "FAILED"
                steps.append({
                    "id": f"g{generation}:{phase}:{lane}", "generation": generation, "lane": lane,
                    "phase": phase, "model_id": models.get(lane), "status": status,
                    "attempts": attempts, "content": content,
                    "started_at": act.get("started_at"), "updated_at": act.get("updated_at"),
                    "activity_status": act.get("status"),
                })
    return steps


def _reading_context_view(context: dict | None, live: str) -> dict | None:
    context_view = None
    if isinstance(context, dict):
        context_view = {key: deepcopy(context[key]) for key in (
            "phase", "reviewer_lane", "reader_lane", "requests", "search_results", "matches",
            "summary", "unresolved", "added_claim_ids", "stop_reason", "failure_class", "failure_detail",
            "version", "active_batch", "limits", "documents", "pending_requests",
            "source_root", "generation", "parent_candidate_id", "request_origin",
        ) if key in context}
        attempts = []
        for index, attempt in enumerate(context.get("attempts", [])):
            view = {key: deepcopy(attempt[key]) for key in (
                "attempt_index", "status", "model_id", "started_at", "completed_at", "batch_index",
                "failure_class", "failure_detail",
            ) if key in attempt}
            if view.get("status") == "RUNNING":
                if index < len(context["attempts"]) - 1 or live == "UNKNOWN":
                    view["status"] = "UNKNOWN"
                elif live == "STOPPED":
                    view["status"] = "STALLED"
            attempts.append(view)
        context_view["attempts"] = attempts
        context_view["batches"] = [{key: deepcopy(batch[key]) for key in (
            "batch_index", "request_indices", "match_indices", "phase", "summary",
            "unresolved", "added_claim_ids",
        ) if key in batch} for batch in context.get("batches", [])]
    return context_view


def _research_decisions_view(state: dict, live: str) -> list[dict]:
    result = []
    rows = state.get("research_decisions", [])
    for index, row in enumerate(rows):
        view = {key: deepcopy(row[key]) for key in (
            "generation", "phase", "planner_lane", "decision", "reading_index",
            "reading_stop_reason", "failure_class", "failure_detail",
        ) if key in row}
        attempts = []
        for attempt_index, attempt in enumerate(row.get("attempts", [])):
            item = {key: deepcopy(attempt[key]) for key in (
                "attempt_index", "status", "model_id", "started_at", "completed_at",
                "failure_class", "failure_detail",
            ) if key in attempt}
            if item.get("status") == "RUNNING":
                if index != len(rows) - 1 or attempt_index != len(row["attempts"]) - 1 or row["phase"] != "PLANNING":
                    item["status"] = "UNKNOWN"
                else:
                    item["status"] = {"ALIVE": "RUNNING", "STOPPED": "STALLED"}.get(live, "UNKNOWN")
            attempts.append(item)
        view["attempts"] = attempts
        result.append(view)
    return result


def project_research(state: dict, *, name: str, modified: float) -> dict:
    config = state["configuration"]
    evidence = config["public_evidence"]
    live = process_state(state.get("process_id"))
    lanes = {lane: route["model_id"] for lane, route in config["lanes"].items()}
    steps = _steps(state, live)
    context_view = _reading_context_view(state.get("source_context"), live)
    context_history = [_reading_context_view(context, "STOPPED") for context in state.get("source_context_history", [])]
    decisions = _research_decisions_view(state, live)
    current_decision = decisions[-1] if decisions else None
    summary = {
        "name": name, "case": _case_of(name), "arm": "continuation" if config.get("continuation") else _arm_of(name),
        "run_id": config["run_id"], "question": evidence["research_question"],
        "parent_run_id": config.get("continuation", {}).get("source_run_id"),
        "status": state["status"], "process_state": live,
        "completed_generations": len(state["rounds"]), "generations": config["generations"],
        "provider_calls": state["provider_calls"], "models": lanes,
        "literature_feedback": config.get("literature_feedback"),
        "adaptive_research": bool(config.get("adaptive_research")), "stop_reason": state.get("stop_reason"),
        "updated_at": state.get("updated_at") or datetime.fromtimestamp(modified, timezone.utc).isoformat(),
        "started_at": state.get("partial_created_at"),
        "failed_steps": sum(1 for s in steps if s["status"] == "FAILED"),
        "running_steps": sum(1 for s in steps if s["status"] in {"RUNNING", "STALLED"}),
    }
    if context_view and state["status"] == "SOURCE_CONTEXT":
        summary["running_steps"] += 1
    if current_decision and state["status"] == "PLANNING":
        summary["running_steps"] += 1
    if current_decision and current_decision.get("failure_class"):
        summary["failed_steps"] += 1
    parents = {}
    continuation = config.get("continuation")
    origin = None
    if continuation:
        parent = continuation["parent"]
        origin = {key: deepcopy(continuation.get(key)) for key in (
            "source_run_id", "source_name", "source_question", "reason", "evidence_changes",
        )}
        origin["parent_candidate_id"] = parent["candidate_id"]
        parents[parent["candidate_id"]] = {
            "lane": parent["lane"], "generation": parent["generation"],
            "parent_ids": list(parent.get("parent_ids", [])), "source_run_id": continuation["source_run_id"],
        }
    for candidate in state.get("population", []):
        parents[candidate["candidate_id"]] = {
            "lane": candidate.get("lane"), "generation": candidate.get("generation"),
            "parent_ids": list(candidate.get("parent_ids", [])),
        }
    return {
        **summary, "summary": summary, "steps": steps,
        "claims": deepcopy(evidence["claims"]), "searched_scope": evidence.get("searched_scope", ""),
        "population": parents, "interpretation": state.get("interpretation", ""),
        "continuation": origin,
        "source_context": context_view,
        "source_context_history": context_history, "research_decisions": decisions,
        "partial_phase": ("PLANNING" if current_decision and current_decision["phase"] == "PLANNING" else
                          (state.get("partial_council_round") or {}).get("phase")
                          or (context_view or {}).get("phase")),
    }


def _is_proposal_record(state: dict) -> bool:
    """Recognize saved single-node requests, excluding reviews and diagnostics."""
    prompt = state.get("prompt")
    if not isinstance(prompt, dict):
        return False
    evidence = prompt.get("public_evidence")
    response = state.get("response")
    return (
        state.get("format") is None
        and state.get("status") in {"RUNNING", "SUCCEEDED", "FAILED"}
        and isinstance(state.get("model_id"), str)
        and prompt.get("lane") in LANES
        and type(prompt.get("generation")) is int and prompt["generation"] >= 0
        and isinstance(prompt.get("parents"), list)
        and isinstance(evidence, dict)
        and isinstance(evidence.get("research_question"), str)
        and isinstance(evidence.get("claims"), list)
        and (state["status"] != "SUCCEEDED" or (
            isinstance(response, dict) and isinstance(response.get(WireToken.LOWER_MECHANISM.value), str)
            and isinstance(response.get("predictions"), list)
        ))
    )


def project_proposal(state: dict, *, name: str, modified: float) -> dict:
    """Show the one observed proposal without inventing a council or review."""
    prompt = state["prompt"]
    evidence = prompt["public_evidence"]
    lane, generation = prompt["lane"], prompt["generation"]
    live = process_state(state.get("process_id"))
    source_status = state["status"]
    status = {"SUCCEEDED": "DONE", "FAILED": "FAILED"}.get(source_status)
    if status is None:
        status = {"ALIVE": "RUNNING", "STOPPED": "STALLED"}.get(live, "UNKNOWN")
    updated = datetime.fromtimestamp(modified, timezone.utc).isoformat()
    started = state.get("started_at_utc")
    content = deepcopy(state["response"]) if source_status == "SUCCEEDED" else None
    attempts = []
    if source_status == "FAILED":
        attempts.append({"attempt_index": 1, "status": WireToken.FAILED.value,
                         "failure_class": state.get("failure_code", "PROVIDER_INVOCATION_FAILED"),
                         "failure_detail": state.get("failure_detail", "")})
    step = {
        "id": f"g{generation}:proposal:{lane}", "generation": generation,
        "lane": lane, "phase": "proposal", "model_id": state["model_id"],
        "status": status, "attempts": attempts, "content": content,
        "started_at": started, "updated_at": updated,
        "activity_status": source_status,
    }
    summary = {
        "document_kind": "single_proposal", "name": name, "case": _case_of(name),
        "arm": "proposal", "run_id": name.removesuffix(".json"),
        "question": evidence["research_question"],
        "status": "COMPLETED" if source_status == "SUCCEEDED" else source_status,
        "process_state": live, "completed_generations": 0, "generations": 0,
        "provider_calls": 1, "models": {lane: state["model_id"]},
        "literature_feedback": None, "updated_at": updated, "started_at": started,
        "failed_steps": int(status == "FAILED"),
        "running_steps": int(status in {"RUNNING", "STALLED"}),
    }
    return {
        **summary, "summary": summary, "steps": [step],
        "claims": deepcopy(evidence["claims"]), "searched_scope": evidence.get("searched_scope", ""),
        "population": {}, "interpretation": state.get("purpose", ""),
        "parent_proposal": state.get("parent_proposal"), "partial_phase": None,
    }


class ResearchFiles:
    def __init__(self, root: Path):
        self.root = root.resolve(strict=True)
        self.cache: dict[str, tuple[tuple[int, int], dict]] = {}
        self.lock = threading.Lock()

    def _load(self, name: str) -> tuple[dict, float]:
        path = (self.root / name).resolve(strict=True)
        if path.parent != self.root or path.suffix != ".json":
            raise FileNotFoundError(name)
        metadata = path.stat()
        if metadata.st_size > MAX_DOCUMENT_BYTES:
            raise ValueError("document exceeds monitor read limit")
        signature = (metadata.st_mtime_ns, metadata.st_size)
        with self.lock:
            cached = self.cache.get(name)
            if cached is not None and cached[0] == signature:
                return cached[1], metadata.st_mtime
        try:
            state = json.loads(path.read_text(encoding="utf-8"))
        except (ValueError, OSError):
            # A writer may be mid-replace; serve the last good parse if any.
            if cached is None:
                raise
            return cached[1], metadata.st_mtime
        if not isinstance(state, dict) or (
            state.get("format") != "literature-research-v1" and not _is_proposal_record(state)
        ):
            raise ValueError("not a literature research document")
        with self.lock:
            self.cache[name] = (signature, state)
        return state, metadata.st_mtime

    def read(self, name: str) -> dict:
        state, modified = self._load(name)
        project = project_research if state.get("format") == "literature-research-v1" else project_proposal
        return project(state, name=name, modified=modified)

    def listing(self) -> list[dict]:
        result = []
        for path in sorted(self.root.glob("*.json")):
            try:
                result.append(self.read(path.name)["summary"])
            except (OSError, ValueError, KeyError, TypeError):
                continue
        return result


CSP = ("default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
       "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")


def create_server(*, runs_root: Path, assets_root: Path, port: int = 8765) -> ThreadingHTTPServer:
    files = ResearchFiles(runs_root)
    assets = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
              "/style.css": ("style.css", "text/css")}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            host = urlsplit("//" + self.headers.get("Host", "")).hostname
            if host not in {"127.0.0.1", "localhost", "::1"}:
                self.send_error(403)
                return
            route = unquote(urlsplit(self.path).path)
            try:
                if route in assets:
                    filename, mime = assets[route]
                    body = (assets_root / filename).read_bytes()
                elif route == "/api/runs":
                    body = json.dumps({"runs": files.listing(), "server_time": datetime.now(timezone.utc).isoformat()},
                                      ensure_ascii=False).encode("utf-8")
                    mime = "application/json"
                elif route.startswith("/api/runs/"):
                    payload = files.read(route.removeprefix("/api/runs/"))
                    payload["server_time"] = datetime.now(timezone.utc).isoformat()
                    body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
                    mime = "application/json"
                else:
                    self.send_error(404)
                    return
            except (OSError, ValueError, KeyError, TypeError):
                self.send_error(404, "Research document unavailable")
                return
            self.send_response(200)
            self.send_header("Content-Type", mime + "; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy", CSP)
            self.end_headers()
            self.wfile.write(body)

    return ThreadingHTTPServer(("127.0.0.1", port), Handler)


def main(argv=None, *, assets_root: Path | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs-root", required=True, type=Path)
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args(argv)
    if assets_root is None:
        raise ValueError("Use the installed research-monitor.py entry point")
    server = create_server(runs_root=args.runs_root, assets_root=assets_root, port=args.port)
    print(f"Research monitor: http://127.0.0.1:{server.server_port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0
