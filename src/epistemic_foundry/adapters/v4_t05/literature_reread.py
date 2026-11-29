"""Reread requested local passages and continue an explicit saved hypothesis.

Preparation and the resulting council share one research working document.
Earlier runs and source files are read-only. A model interprets passages; it
does not choose source locators or turn rereading into independent evidence.
"""

from __future__ import annotations

import argparse
from copy import deepcopy
from datetime import datetime, timezone
import json
import os
import unicodedata
from pathlib import Path
from typing import Any, Callable, Mapping

from jsonschema import Draft202012Validator

from epistemic_foundry.domain.vocabularies import WireToken

from .literature_context_cards import (
    context_card_prompt, context_card_schema, prepare_context_additions,
)
from .literature_experiments import SOURCE_CONTEXT_REQUESTS_SCHEMA
from .literature_research import (
    create_literature_state, prepare_literature_continuation, prepare_literature_input,
    render_literature_report, run_literature_research,
)
from .literature_source_context import read_claim_context, search_claim_context
from .literature_documents import resolve_claim_document
from .literature_storage import default_acquisition_dir, exclusive_output, write_research_output
from .provider_cli import invoke_provider_cli


def _span_key(source: Mapping[str, Any], root: Path) -> tuple:
    return ((root / source["path"]).resolve(), source["char_start"],
            source["char_end"], source["quote"])


def _source_of(card: Mapping[str, Any]) -> dict[str, Any]:
    return {**card["source_locator"], "quote": card["verbatim_quote"]}


def _check_all_spans(evidence: Mapping[str, Any], root: Path) -> None:
    # The input reader remains the source-span contract for the combined branch.
    # No second input file or alternative source representation is written.
    prepare_literature_input({
        "research_question": evidence["research_question"],
        "claims": [{"claim_id": card["claim_id"], "statement": card["statement"],
                    "source": _source_of(card)} for card in evidence["claims"]],
    }, root)


def create_reading_context(
    *, evidence: Mapping[str, Any], requests: list[dict[str, Any]], source_root: Path,
    reader_lane: str, reviewer_lane: str | None = None, reading_batches: int = 3,
    acquisition_dir: Path | None = None, corpus_index: Path | None = None,
    documents: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Create the same reading state for an explicit branch or an in-run decision."""
    if type(reading_batches) is not int or not 1 <= reading_batches <= 6:
        raise ValueError("reading_batches must be 1..6")
    return {
        "version": 2, "phase": "SEARCHING", "source_root": str(source_root),
        "reviewer_lane": reviewer_lane, "reader_lane": reader_lane,
        "requests": deepcopy(requests), "search_results": [], "matches": [], "attempts": [],
        "limits": {"matches_per_request": 3, "characters": 24000,
                   "reading_batches": reading_batches},
        "max_additions": min(6, 128 - len(evidence["claims"])),
        "added_claim_ids": [], "active_batch": 0,
        "documents": deepcopy(documents or []), "pending_requests": [],
        "acquisition_dir": str(acquisition_dir) if acquisition_dir else None,
        "corpus_index": str(corpus_index) if corpus_index else None,
        "batches": [{"batch_index": 0, "request_indices": list(range(len(requests))),
                     "match_indices": [], "phase": "SEARCHING"}],
    }


def _initial_state(
    source: Mapping[str, Any], *, parent_candidate_id: str, source_name: str,
    source_root: Path, reader_lane: str | None, generations: int, run_id: str,
    reading_batches: int = 3, acquisition_dir: Path | None = None,
    corpus_index: Path | None = None,
) -> dict[str, Any]:
    if type(reading_batches) is not int or not 1 <= reading_batches <= 6:
        raise ValueError("reading_batches must be 1..6")
    evidence = source["configuration"]["public_evidence"]
    if not 1 <= len(evidence["claims"]) <= 128:
        raise ValueError("the saved source-excerpt input must contain 1..128 cards")
    continuation = prepare_literature_continuation(
        source, parent_candidate_id=parent_candidate_id, public_evidence=evidence,
        source_name=source_name,
        reason="Reread the selected parent's peer-review requests in known local sources.",
    )
    parent = continuation["parent"]
    if parent["lane"] not in {WireToken.LOWER_CODEX.value, WireToken.LOWER_CLAUDE.value}:
        raise ValueError("selected parent must have a council lane")
    reviewer_lane = (
        WireToken.LOWER_CLAUDE.value
        if parent["lane"] == WireToken.LOWER_CODEX.value
        else WireToken.LOWER_CODEX.value
    )
    selected_round = next(row for row in source["rounds"]
                          if parent_candidate_id in row["candidate_ids"])
    cross = selected_round["council"][reviewer_lane]["cross_examination"]
    requests = deepcopy(cross.get("source_context_requests", []))
    Draft202012Validator(SOURCE_CONTEXT_REQUESTS_SCHEMA).validate(requests)
    # A new branch must not silently lose the reader's unfinished work merely
    # because a later examiner chose different queries. These remain requests,
    # not accepted criticism; the ordinary reading budget still applies.
    inherited = source.get("source_context", {}).get("pending_requests", [])
    Draft202012Validator(SOURCE_CONTEXT_REQUESTS_SCHEMA).validate(inherited)
    for request in inherited:
        if request not in requests:
            requests.append(deepcopy(request))
    claim_ids = {card["claim_id"] for card in evidence["claims"]}
    if any(r["claim_id"] not in claim_ids or r["claim_id"] != r["claim_id"].strip()
           for r in requests):
        raise ValueError("rereading requests must name bare current claim IDs")
    reader_lane = reader_lane or parent["lane"]
    if reader_lane not in {WireToken.LOWER_CODEX.value, WireToken.LOWER_CLAUDE.value}:
        raise ValueError("reader_lane must be codex or claude")
    state = create_literature_state(
        public_evidence=evidence, lanes=source["configuration"]["lanes"],
        generations=generations, run_id=run_id, continuation=continuation,
        literature_feedback=source["configuration"].get("literature_feedback", True),
    )
    state["status"] = "SOURCE_CONTEXT"
    state["source_context"] = create_reading_context(
        evidence=evidence, requests=requests, source_root=source_root,
        reviewer_lane=reviewer_lane, reader_lane=reader_lane, reading_batches=reading_batches,
        acquisition_dir=acquisition_dir, corpus_index=corpus_index,
        documents=source.get("source_context", {}).get("documents", []),
    )
    return state


def _advance_reading(
    state: dict[str, Any], root: Path, *, provider_call: Callable,
    checkpoint: Callable, failed: Callable,
    target_brief: Mapping[str, Any] | None = None, update_continuation: bool = True,
) -> None:
    """Advance durable reading batches; card application and next work save together."""
    context = state["source_context"]
    config = state["configuration"]
    target = target_brief if target_brief is not None else config["continuation"]["parent"]["brief"]
    budget = context["limits"]["reading_batches"]
    adaptive = budget > 1
    state["status"] = "SOURCE_CONTEXT"
    context.pop("failure_class", None)
    context.pop("failure_detail", None)
    checkpoint()

    def finish(reason: str, summary: str | None = None) -> None:
        context["stop_reason"] = reason
        if summary:
            context["summary"] = summary
        if context["added_claim_ids"]:
            evidence = config["public_evidence"]
            evidence["searched_scope"] = (evidence.get("searched_scope", "")
                + "\nAdditional paragraphs were read within a bounded document search. "
                  "See source_context for actual files, queries, reading batches and omissions. "
                  "Additional passages of a paper are not independent replications; unreturned "
                  "text, figure pixels and supplements have not thereby been inspected.")
            if update_continuation:
                continuation = config["continuation"]
                continuation["evidence_changes"] = {
                    "added": sorted(context["added_claim_ids"]), "changed": [], "removed": [],
                }
                continuation["reason"] += (
                    "\nReader interpretations and prior criticisms remain advisory. "
                    "Rereading stopped because: " + reason
                    + "\nReader summary: " + context.get("summary", "")
                    + "\nUnresolved after rereading: " + "; ".join(context.get("unresolved", []))
                )
            context["phase"] = "READY"
            state["status"] = "RUNNING"
        else:
            context["phase"] = "NO_NEW_EVIDENCE"
            state["status"] = "NO_NEW_EVIDENCE"
        checkpoint()

    if not context["requests"]:
        finish("NO_REQUESTS", "The selected peer review has no structured reading requests.")
        return
    if not context["max_additions"]:
        finish("EVIDENCE_CAPACITY", "The 128-card input has no room for additions; this is not evidence completeness.")
        return

    while context["phase"] != "READY":
        batch = context["batches"][context["active_batch"]]
        evidence = config["public_evidence"]
        cards = {card["claim_id"]: card for card in evidence["claims"]}
        remaining = context["max_additions"] - len(context["added_claim_ids"])
        if batch["phase"] == "SEARCHING":
            completed_requests = {row["request_index"] for row in context["search_results"]}
            for index in batch["request_indices"]:
                if index in completed_requests:
                    continue
                request = context["requests"][index]
                try:
                    card = cards[request["claim_id"]]
                    document = resolve_claim_document(
                        card, root,
                        acquisition_dir=Path(context["acquisition_dir"]) if context.get("acquisition_dir") else None,
                        corpus_index=Path(context["corpus_index"]) if context.get("corpus_index") else None,
                        prior_documents=context["documents"],
                    )
                    search_card = {**card, "source_locator": {"path": document["path"]}}
                    exclusions = [_source_of(item) for item in cards.values()] + context["matches"]
                    found = search_claim_context(
                        search_card, root, request["query"], context["limits"]["matches_per_request"],
                        exclude_spans=exclusions,
                    )
                except (OSError, ValueError, KeyError, TypeError) as error:
                    failed(error)
                    return
                if document not in context["documents"]:
                    context["documents"].append(document)
                row = {"request_index": index, "batch_index": batch["batch_index"],
                       **deepcopy(request), "document_index": context["documents"].index(document),
                       "total_matches": found["total_matches"],
                       "omitted_matches": found["omitted_matches"],
                       "existing_matches": found.get("covered_matches", 0),
                       "duplicate_matches": 0, "omitted_by_budget": 0, "match_indices": [],
                       **{key: deepcopy(found[key]) for key in (
                           "search_method", "query_terms", "covered_matches",
                       ) if key in found}}
                used = sum(len(match["quote"]) for match in context["matches"])
                for match in found["matches"]:
                    if used + len(match["quote"]) > context["limits"]["characters"]:
                        row["omitted_by_budget"] += 1
                        continue
                    match_index = len(context["matches"])
                    row["match_indices"].append(match_index)
                    batch["match_indices"].append(match_index)
                    item = {"claim_id": request["claim_id"], **match}
                    if document.get("doi"):
                        item["source_document"] = {key: document[key] for key in ("doi", "title") if document.get(key)}
                    context["matches"].append(item)
                    used += len(match["quote"])
                context["search_results"].append(row)
                checkpoint()
            rows = [row for row in context["search_results"] if row["request_index"] in batch["request_indices"]]
            if not batch["match_indices"] and (not adaptive or context["active_batch"] + 1 >= budget
                                                or any(row["omitted_by_budget"] for row in rows)):
                reason = ("CONTEXT_BUDGET" if any(row["omitted_by_budget"] for row in rows) else
                          "READING_BUDGET" if adaptive else
                          "DUPLICATE_ONLY" if any(row["total_matches"] for row in rows) else "NO_LITERAL_MATCH")
                batch.update(phase="COMPLETED", summary="No new paragraphs were available within this reading budget.",
                             unresolved=[context["requests"][i]["purpose"] for i in batch["request_indices"]], added_claim_ids=[])
                context["unresolved"] = list(dict.fromkeys(context.get("unresolved", []) + batch["unresolved"]))
                finish(reason, batch["summary"] + " This does not establish source-wide absence or resolve the research question.")
                return
            matches = [context["matches"][i] for i in batch["match_indices"]]
            local_indices = {index: local for local, index in enumerate(batch["match_indices"])}
            prior = [{key: deepcopy(old[key]) for key in ("batch_index", "summary", "unresolved") if key in old}
                     | {"requests": [context["requests"][i] for i in old["request_indices"]]}
                     for old in context["batches"][:context["active_batch"]]]
            batch["prompt"] = context_card_prompt(
                research_question=evidence["research_question"], target_brief=target,
                current_claims=evidence["claims"],
                requests=[context["requests"][i] for i in batch["request_indices"]],
                matches=matches, search_results=[{
                    **row, "match_indices": [local_indices[index] for index in row["match_indices"]],
                    "document": context["documents"][row["document_index"]],
                } for row in rows],
                max_additions=remaining, allow_followup=adaptive, prior_reading=prior,
                remaining_batches=budget - context["active_batch"] - 1,
            )
            context["prompt"] = batch["prompt"]
            batch["phase"] = context["phase"] = "INTERPRETING"
            checkpoint()
        matches = [context["matches"][i] for i in batch["match_indices"]]
        schema = context_card_schema(len(matches), max_additions=remaining, allow_followup=adaptive)
        success = next((attempt for attempt in reversed(context["attempts"])
                        if attempt.get("batch_index") == batch["batch_index"] and attempt["status"] == "SUCCEEDED"), None)
        if success is None:
            route = config["lanes"][context["reader_lane"]]
            attempt = {"attempt_index": len(context["attempts"]) + 1, "batch_index": batch["batch_index"],
                       "status": "RUNNING", "model_id": route["model_id"],
                       "started_at": datetime.now(timezone.utc).isoformat()}
            context["attempts"].append(attempt)
            state["provider_calls"] += 1
            checkpoint()
            try:
                response = provider_call(provider=route["provider"], model_id=route["model_id"],
                                         effort=route["effort"], prompt=batch["prompt"], output_schema=schema)
                attempt["response"] = deepcopy(response)
                if type(response) is not dict:
                    raise ValueError("the source reader returned no structured object")
                Draft202012Validator(schema).validate(response)
                indices = [item["match_index"] for item in response["additions"]]
                if any(type(index) is not int for index in indices) or len(set(indices)) != len(indices):
                    raise ValueError("each match_index must be a distinct integer")
                if any(r["claim_id"] not in cards or r["claim_id"] != r["claim_id"].strip()
                       for r in response.get("source_context_requests", [])):
                    raise ValueError("rereading requests must name bare current claim IDs")
            except Exception as error:
                attempt.update(status="FAILED", failure_class=type(error).__name__, failure_detail=str(error),
                               completed_at=datetime.now(timezone.utc).isoformat())
                failed(error)
                return
            attempt.update(status="SUCCEEDED", completed_at=datetime.now(timezone.utc).isoformat())
            checkpoint()
            success = attempt
        try:
            additions = prepare_context_additions(success["response"], matches=matches, current_evidence=evidence,
                                                  source_root=root, allow_followup=adaptive)
            merged = deepcopy(evidence)
            merged["claims"].extend(additions["claims"])
            _check_all_spans(merged, root)
        except (OSError, ValueError, KeyError, TypeError) as error:
            failed(error)
            return
        added = [card["claim_id"] for card in additions["claims"]]
        config["public_evidence"] = merged
        context["added_claim_ids"].extend(added)
        context.update(summary=additions["summary"], unresolved=additions["unresolved"])
        batch.update(phase="COMPLETED", summary=additions["summary"], unresolved=additions["unresolved"], added_claim_ids=added)
        requests = success["response"].get("source_context_requests", [])
        context["pending_requests"] = deepcopy(requests)
        if len(context["added_claim_ids"]) >= context["max_additions"]:
            finish("ADDITION_BUDGET")
            return
        if not requests:
            finish("NO_FOLLOWUP" if adaptive or added else "NO_ADMISSIBLE_ADDITIONS")
            return
        if context["active_batch"] + 1 >= budget:
            finish("READING_BUDGET")
            return

        def signature(request: Mapping[str, Any]) -> tuple[str, str]:
            card = cards[request["claim_id"]]
            path = str((root / card["source_locator"]["path"]).resolve())
            metadata = card.get("source_document")
            doi = metadata.get("doi") if isinstance(metadata, Mapping) else None
            for document in context["documents"]:
                if card["source_locator"]["path"] in {document["original_path"], document["path"]}:
                    doi = document.get("doi", doi)
                    break
            query = " ".join(unicodedata.normalize("NFKC", request["query"]).casefold().split())
            return str(doi or path).casefold(), query

        seen = {signature(request) for request in context["requests"]}
        following = []
        for request in requests:
            key = signature(request)
            if key not in seen:
                following.append(deepcopy(request))
                seen.add(key)
        if not following:
            finish("REPEATED_REQUESTS")
            return
        start = len(context["requests"])
        context["requests"].extend(following)
        context["pending_requests"] = []
        context["active_batch"] += 1
        context["batches"].append({"batch_index": context["active_batch"],
                                  "request_indices": list(range(start, len(context["requests"]))),
                                  "match_indices": [], "phase": "SEARCHING"})
        context["phase"] = "SEARCHING"
        # One replacement applies the interpretation, evidence and next batch.
        if update_continuation:
            config["continuation"]["evidence_changes"] = {
                "added": sorted(context["added_claim_ids"]), "changed": [], "removed": [],
            }
        checkpoint()


def run_literature_reread(
    *, source_root: Path, source: Mapping[str, Any] | None = None,
    parent_candidate_id: str | None = None, source_name: str = "",
    reader_lane: str | None = None, generations: int | None = None,
    run_id: str | None = None, resume: Mapping[str, Any] | None = None,
    reading_batches: int | None = None, acquisition_dir: Path | None = None,
    corpus_index: Path | None = None,
    provider_call: Callable[..., Mapping[str, Any]] = invoke_provider_cli,
    save: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Read and reformulate within a frozen budget, then continue the saved parent.

    The explicit parent supplies the interpreter's default lane. Its peer's
    requests select the passages. This is a routing choice, not a vote or a
    claim that either interpretation has been accepted.
    """
    root = source_root.resolve(strict=True)
    if not root.is_dir():
        raise ValueError("source_root must be a directory")
    acquisition_dir = acquisition_dir.resolve() if acquisition_dir else None
    corpus_index = corpus_index.resolve() if corpus_index else None
    if acquisition_dir and not acquisition_dir.is_relative_to(root):
        raise ValueError("acquisition_dir must be inside source_root")
    if resume is None:
        if source is None or not parent_candidate_id:
            raise ValueError("a saved run and an explicit parent candidate are required")
        state = _initial_state(
            source, parent_candidate_id=parent_candidate_id, source_name=source_name,
            source_root=root, reader_lane=reader_lane,
            generations=1 if generations is None else generations,
            run_id=run_id or "LIT-REREAD",
            reading_batches=3 if reading_batches is None else reading_batches,
            acquisition_dir=acquisition_dir, corpus_index=corpus_index,
        )
    else:
        if source is not None:
            raise ValueError("resume uses the saved rereading snapshot, not the original run")
        state = deepcopy(dict(resume))
        if state.get("format") != "literature-research-v1" or not isinstance(state.get("source_context"), dict):
            raise ValueError("resume requires a literature rereading document")
        config = state["configuration"]
        context = state["source_context"]
        if (context["source_root"] != str(root)
                or (reader_lane is not None and reader_lane != context["reader_lane"])
                or (generations is not None and generations != config["generations"])
                or (run_id is not None and run_id != config["run_id"])
                or (reading_batches is not None and reading_batches != context["limits"].get("reading_batches", 1))
                or (acquisition_dir is not None and str(acquisition_dir) != context.get("acquisition_dir"))
                or (corpus_index is not None and str(corpus_index) != context.get("corpus_index"))
                or (parent_candidate_id is not None
                    and parent_candidate_id != config["continuation"]["parent"]["candidate_id"])):
            raise ValueError("resume requires the frozen source root, reader, parent and budget")
    config = state["configuration"]
    context = state["source_context"]
    if state["status"] in {"COMPLETED", "NO_NEW_EVIDENCE"}:
        return state

    def checkpoint() -> None:
        state["process_id"] = os.getpid()
        state["updated_at"] = datetime.now(timezone.utc).isoformat()
        if save:
            save(state)

    def failed(error: Exception) -> dict[str, Any]:
        state["status"] = "PARTIAL"
        context["failure_class"] = type(error).__name__
        context["failure_detail"] = str(error)
        checkpoint()
        return state

    def no_additions(reason: str, summary: str) -> dict[str, Any]:
        state["status"] = "NO_NEW_EVIDENCE"
        context.update(phase="NO_NEW_EVIDENCE", stop_reason=reason, summary=summary,
                       added_claim_ids=[])
        checkpoint()
        return state

    if context.get("version") == 2 and context["phase"] != "READY":
        _advance_reading(state, root, provider_call=provider_call,
                         checkpoint=checkpoint, failed=failed)
        if context["phase"] != "READY":
            return state

    if context["phase"] != "READY":
        state["status"] = "SOURCE_CONTEXT"
        context.pop("failure_class", None)
        context.pop("failure_detail", None)
        checkpoint()
        if not context["requests"]:
            return no_additions("NO_REQUESTS", "The selected peer review contains no structured rereading requests. No source search or new council was run.")
        if context["max_additions"] == 0:
            return no_additions("EVIDENCE_CAPACITY", "The current 128-card evidence window has no room for additions. No source search or new council was run; this is a capacity limit, not evidence completeness.")
        evidence = config["public_evidence"]
        cards = {card["claim_id"]: card for card in evidence["claims"]}
        existing = {_span_key(_source_of(card), root) for card in cards.values()}
        if context["phase"] == "SEARCHING":
            for index in range(len(context["search_results"]), len(context["requests"])):
                request = context["requests"][index]
                try:
                    found = read_claim_context(
                        cards[request["claim_id"]], root, request["query"],
                        context["limits"]["matches_per_request"],
                    )
                except (OSError, ValueError, KeyError, TypeError) as error:
                    return failed(error)
                row = {"request_index": index, **deepcopy(request),
                       "total_matches": found["total_matches"],
                       "omitted_matches": found["omitted_matches"],
                       "existing_matches": 0, "duplicate_matches": 0,
                       "omitted_by_budget": 0, "match_indices": []}
                seen = {_span_key(match, root) for match in context["matches"]}
                used = sum(len(match["quote"]) for match in context["matches"])
                for match in found["matches"]:
                    key = _span_key(match, root)
                    if key in existing:
                        row["existing_matches"] += 1
                    elif key in seen:
                        row["duplicate_matches"] += 1
                    elif used + len(match["quote"]) > context["limits"]["characters"]:
                        row["omitted_by_budget"] += 1
                    else:
                        row["match_indices"].append(len(context["matches"]))
                        context["matches"].append({"claim_id": request["claim_id"], **match})
                        seen.add(key)
                        used += len(match["quote"])
                context["search_results"].append(row)
                checkpoint()
            if not context["matches"]:
                rows = context["search_results"]
                if any(row["omitted_by_budget"] for row in rows):
                    return no_additions("CONTEXT_BUDGET", "Matching paragraphs exceeded this batch's context budget. This does not establish absence in the source.")
                if any(row["total_matches"] for row in rows):
                    return no_additions("DUPLICATE_ONLY", "Returned paragraphs were already present in the current evidence. Limited search coverage does not establish paper-wide completeness.")
                return no_additions("NO_LITERAL_MATCH", "No requested literal phrase matched the selected local files. An excerpt file may omit the requested context; paper-wide absence is not established.")
            context["prompt"] = context_card_prompt(
                research_question=evidence["research_question"],
                target_brief=config["continuation"]["parent"]["brief"],
                current_claims=evidence["claims"], requests=context["requests"],
                matches=context["matches"], search_results=context["search_results"],
                max_additions=context["max_additions"],
            )
            context["phase"] = "INTERPRETING"
            checkpoint()
        success = next((attempt for attempt in reversed(context["attempts"])
                        if attempt["status"] == "SUCCEEDED"), None)
        if success is None:
            route = config["lanes"][context["reader_lane"]]
            attempt = {"attempt_index": len(context["attempts"]) + 1, "status": "RUNNING",
                       "model_id": route["model_id"], "started_at": datetime.now(timezone.utc).isoformat()}
            context["attempts"].append(attempt)
            state["provider_calls"] += 1
            checkpoint()  # A failed save must not dispatch a request.
            try:
                response = provider_call(
                    provider=route["provider"], model_id=route["model_id"],
                    effort=route["effort"], prompt=context["prompt"],
                    output_schema=context_card_schema(len(context["matches"]), max_additions=context["max_additions"]),
                )
                attempt["response"] = deepcopy(response)
                if type(response) is not dict:
                    raise ValueError("the source reader returned no structured object")
                Draft202012Validator(context_card_schema(
                    len(context["matches"]), max_additions=context["max_additions"],
                )).validate(response)
                indices = [item["match_index"] for item in response["additions"]]
                if any(type(index) is not int for index in indices):
                    raise ValueError("match_index must be an integer")
                if len(set(indices)) != len(indices):
                    raise ValueError("a source interpretation may select each match only once")
            except Exception as error:
                attempt.update(status="FAILED", failure_class=type(error).__name__,
                               failure_detail=str(error), completed_at=datetime.now(timezone.utc).isoformat())
                return failed(error)
            attempt.update(status="SUCCEEDED", completed_at=datetime.now(timezone.utc).isoformat())
            checkpoint()  # Preserve a successful response before source checks or council calls.
            success = attempt
        try:
            additions = prepare_context_additions(
                success["response"], matches=context["matches"],
                current_evidence=evidence, source_root=root,
            )
            merged = deepcopy(evidence)
            merged["claims"].extend(additions["claims"])
            if additions["claims"]:
                _check_all_spans(merged, root)
        except (OSError, ValueError, KeyError, TypeError) as error:
            return failed(error)
        context.update(summary=additions["summary"], unresolved=additions["unresolved"])
        if not additions["claims"]:
            reason = "DUPLICATE_ONLY" if success["response"]["additions"] else "NO_ADMISSIBLE_ADDITIONS"
            return no_additions(reason, additions["summary"])
        added_ids = [card["claim_id"] for card in additions["claims"]]
        merged["searched_scope"] = (evidence.get("searched_scope", "")
            + "\nAdditional complete paragraphs were read from named local sources using frozen reviewer requests. "
              "See source_context for literal queries and omissions. These are existing papers, not independent replications or a whole-corpus search.")
        continuation = config["continuation"]
        continuation["evidence_changes"] = {"added": sorted(added_ids), "changed": [], "removed": []}
        continuation["reason"] += (
            "\nThe reader's source interpretation is advisory; the prior criticism is not automatically accepted."
            "\nReader summary: " + additions["summary"]
            + "\nUnresolved after rereading: " + "; ".join(additions["unresolved"])
        )
        config["public_evidence"] = merged
        context.update(phase="READY", added_claim_ids=added_ids)
        state["status"] = "RUNNING"
        checkpoint()  # Evidence, change list and READY commit in the same JSON replacement.
    return run_literature_research(
        public_evidence=config["public_evidence"], lanes=config["lanes"],
        generations=config["generations"], run_id=config["run_id"],
        continuation=config["continuation"], resume=state, provider_call=provider_call,
        save=save, _include_literature_feedback=config["literature_feedback"],
    )


def _protect_output(output: Path, state: Mapping[str, Any], source_root: Path, source_name: str) -> None:
    protected = {(source_root / card["source_locator"]["path"]).resolve()
                 for card in state["configuration"]["public_evidence"]["claims"]}
    for document in state.get("source_context", {}).get("documents", []):
        protected.update((source_root / document[key]).resolve()
                         for key in ("path", "pdf_path") if document.get(key))
    if source_name:
        protected.add(Path(source_name).resolve())
    targets = {output, output.with_suffix(".md").resolve(),
               output.with_name(output.name + ".lock").resolve()}
    if targets & protected:
        raise ValueError("output, report and lock must not replace a parent run or source file")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--from-run", type=Path)
    parser.add_argument("--parent-candidate")
    parser.add_argument("--reader-lane", choices=(WireToken.LOWER_CODEX.value, WireToken.LOWER_CLAUDE.value))
    parser.add_argument("--generations", type=int)
    parser.add_argument("--reading-batches", type=int,
                        help="Maximum search/interpret batches (new branches default to 3; 1 disables reformulation)")
    parser.add_argument("--acquisition-dir", type=Path,
                        help="New source copies under source_root; defaults to OUTPUT-STEM.sources")
    parser.add_argument("--corpus-index", type=Path,
                        help="Optional local DOI index to consult before public PMC acquisition")
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args(argv)
    if args.resume and (args.from_run or args.parent_candidate):
        parser.error("resume uses only the saved output and source root; omit parent inputs")
    if not args.resume and (not args.from_run or not args.parent_candidate):
        parser.error("a new rereading branch requires --from-run and --parent-candidate")
    output = args.output.resolve()
    if output.suffix.lower() != ".json":
        parser.error("output must be a .json research document")
    source = None if args.resume else json.loads(args.from_run.read_text(encoding="utf-8"))
    initial = json.loads(output.read_text(encoding="utf-8")) if args.resume else source
    source_name = (initial.get("configuration", {}).get("continuation", {}).get("source_name", "")
                   if args.resume else str(args.from_run.resolve()))
    _protect_output(output, initial, args.source_root, source_name)
    with exclusive_output(output) as target:
        if target.exists() and not args.resume:
            raise ValueError("output already exists; resume the saved rereading document")
        resume = json.loads(target.read_text(encoding="utf-8")) if args.resume else None
        # Recheck after locking in case another completed writer updated the file.
        if resume is not None:
            _protect_output(target, resume, args.source_root,
                            resume["configuration"]["continuation"].get("source_name", ""))
        result = run_literature_reread(
            source_root=args.source_root, source=source, source_name=source_name,
            parent_candidate_id=args.parent_candidate, reader_lane=args.reader_lane,
            generations=args.generations, run_id=None if args.resume else target.stem,
            reading_batches=args.reading_batches, corpus_index=args.corpus_index,
            acquisition_dir=(args.acquisition_dir if args.resume else
                             args.acquisition_dir or default_acquisition_dir(target, args.source_root)),
            resume=resume,
            save=lambda state: write_research_output(target, state, render_literature_report(state)),
        )
    print(json.dumps({"status": result["status"], "provider_calls": result["provider_calls"],
                      "added_claim_ids": result["source_context"].get("added_claim_ids", []),
                      "stop_reason": result["source_context"].get("stop_reason"),
                      "output": str(output)}, ensure_ascii=False))
    return 0 if result["status"] in {"COMPLETED", "NO_NEW_EVIDENCE"} else 10


if __name__ == "__main__":
    raise SystemExit(main())
