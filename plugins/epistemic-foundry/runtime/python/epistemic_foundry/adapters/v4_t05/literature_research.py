"""Direct, resumable literature research using the native council and feedback.

The output is a research working document. It does not enter the canonical
promotion workflow or require a simulation container, evaluator, or holdout.
"""

from __future__ import annotations

import argparse
import json
import os
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping

from epistemic_foundry.domain.vocabularies import WireToken

from . import native_driver
from .literature_experiments import attach_literature_diagnostics
from .provider_cli import invoke_provider_cli
from .search_feedback import build_search_feedback
from .literature_storage import default_acquisition_dir, exclusive_output, write_research_output
from .literature_actions import (
    advance_research_decision, decision_evidence_update, eligible_parents,
    normalize_adaptive_configuration,
)

_READING_SUMMARY_FIELDS = (
    "source_root", "generation", "parent_candidate_id", "requests", "pending_requests",
    "summary", "unresolved", "added_claim_ids", "stop_reason", "documents",
)


def prepare_literature_input(packet: Mapping[str, Any], source_root: Path) -> dict[str, Any]:
    """Read the named excerpts without changing sources or supplying missing facts."""
    question = packet.get("research_question")
    inputs = packet.get("claims")
    if not isinstance(question, str) or not question.strip():
        raise ValueError("research_question is required")
    if not isinstance(inputs, list) or not 1 <= len(inputs) <= 128:
        raise ValueError("provide 1..128 source-excerpt claims per focused research question")
    root = source_root.resolve(strict=True)
    sources: dict[Path, str] = {}
    claims: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in inputs:
        claim_id = item.get("claim_id")
        statement = item.get("statement")
        source = item.get("source", {})
        if not isinstance(claim_id, str) or claim_id != claim_id.strip() or not claim_id or claim_id in seen:
            raise ValueError("claim_id must be a unique, nonblank bare identifier")
        if not isinstance(statement, str) or not statement.strip():
            raise ValueError(f"{claim_id}: statement is required")
        document = item.get("source_document")
        if document is not None and (
            not isinstance(document, Mapping) or not document
            or set(document) - {"doi", "title"}
            or any(not isinstance(value, str) or not value.strip() for value in document.values())
        ):
            raise ValueError(f"{claim_id}: source_document accepts nonblank doi/title strings")
        seen.add(claim_id)
        path = (root / source["path"]).resolve(strict=True)
        if not path.is_relative_to(root):
            raise ValueError(f"{claim_id}: source must be inside source_root")
        if path not in sources:
            sources[path] = path.read_text(encoding="utf-8")
        start, end, quote = source.get("char_start"), source.get("char_end"), source.get("quote")
        if (type(start) is not int or type(end) is not int or not 0 <= start < end
                or not isinstance(quote, str) or not quote or sources[path][start:end] != quote):
            raise ValueError(f"{claim_id}: excerpt does not match the named source span")
        claims.append({
            "claim_id": claim_id, "statement": statement,
            "verbatim_quote": quote, "paper_id": str(path.relative_to(root)).replace("\\", "/"),
            "source_locator": {"path": source["path"], "char_start": start, "char_end": end},
            **{name: deepcopy(item[name]) for name in (
                "scope", "evidence_layer", "claim_type", "author_stance",
                "direction", "quantitative", "dependency_cluster_id", "source_document",
            ) if name in item},
        })
    return {
        "projection_kind": "SOURCE_EXCERPT_RESEARCH_INPUT",
        "research_question": question, "claims": claims,
        "evidence_lane_states": deepcopy(packet.get("evidence_lane_states", [])),
        "execution_targets": [],
        "searched_scope": packet.get("searched_scope", "Only the supplied excerpts; corpus completeness is unknown."),
        "canonical_admission": False,
    }


def prepare_literature_continuation(
    source: Mapping[str, Any], *, parent_candidate_id: str,
    public_evidence: Mapping[str, Any], source_name: str = "", reason: str = "",
) -> dict[str, Any]:
    """Freeze an explicit existing parent and its historical feedback for a new run."""
    if source.get("format") != "literature-research-v1":
        raise ValueError("continuation requires a literature research document")
    completed_ids = {candidate_id for row in source.get("rounds", []) for candidate_id in row["candidate_ids"]}
    matches = [candidate for candidate in source.get("population", [])
               if candidate.get("candidate_id") == parent_candidate_id]
    if len(matches) != 1 or parent_candidate_id not in completed_ids:
        raise ValueError("select one parent candidate from a completed council round")
    parent = matches[0]
    if type(parent.get("generation")) is not int or parent["generation"] < 0:
        raise ValueError("parent generation must be a nonnegative integer")
    old_evidence = source["configuration"]["public_evidence"]
    native_driver._normalize_brief(parent["brief"],
        known_evidence_ids={c["claim_id"] for c in old_evidence["claims"]}, target_ids=set())
    before = {c["claim_id"]: c for c in old_evidence["claims"]}
    after = {c["claim_id"]: c for c in public_evidence["claims"]}
    prior_continuation = source["configuration"].get("continuation")
    lookup_candidates = ([prior_continuation["parent"], *source["population"]]
                         if prior_continuation else source["population"])
    selected_round = next(row for row in source["rounds"] if parent_candidate_id in row["candidate_ids"])
    peer = (
        WireToken.LOWER_CLAUDE.value
        if parent["lane"] == WireToken.LOWER_CODEX.value
        else WireToken.LOWER_CODEX.value
    )
    context = source.get("source_context", {})
    return {
        "source_run_id": source["configuration"]["run_id"], "source_name": source_name,
        "source_question": old_evidence["research_question"], "reason": reason,
        "parent": deepcopy(parent),
        "source_context_requests": deepcopy(selected_round["council"][peer]["cross_examination"].get("source_context_requests", [])),
        "source_context": {key: deepcopy(context[key]) for key in _READING_SUMMARY_FIELDS if key in context},
        "source_context_history": [{key: deepcopy(old[key]) for key in _READING_SUMMARY_FIELDS if key in old}
                                   for old in source.get("source_context_history", [])],
        "search_feedback": build_search_feedback(
            parents=[parent], candidates=lookup_candidates,
            evaluations=source.get("evaluations", {}), fitness_vectors={},
            challenge_history=source.get("challenge_history", []), generation=parent["generation"] + 1,
        ),
        "evidence_changes": {
            "added": sorted(after.keys() - before.keys()),
            "changed": sorted(key for key in before.keys() & after.keys() if before[key] != after[key]),
            "removed": sorted(before.keys() - after.keys()),
        },
    }


def create_literature_state(
    *, public_evidence: Mapping[str, Any], lanes: Mapping[str, Mapping[str, str]],
    generations: int, run_id: str, continuation: Mapping[str, Any] | None = None,
    literature_feedback: bool = True, adaptive_research: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Create the ordinary working document before preparation or model calls."""
    if type(generations) is not int or not 1 <= generations <= 20:
        raise ValueError("generations must be 1..20")
    if set(lanes) != {WireToken.LOWER_CODEX.value, WireToken.LOWER_CLAUDE.value}:
        raise ValueError("supply two explicit model routes under codex and claude lane names")
    if len({lane["model_id"] for lane in lanes.values()}) != 2:
        raise ValueError("the two independent lanes require distinct explicit model identifiers")
    configuration = {"run_id": run_id, "generations": generations,
                     "literature_feedback": literature_feedback,
                     "public_evidence": deepcopy(dict(public_evidence)), "lanes": deepcopy(dict(lanes))}
    if continuation is not None:
        configuration["continuation"] = deepcopy(dict(continuation))
    if adaptive_research is not None:
        configuration["adaptive_research"] = normalize_adaptive_configuration(adaptive_research)
    state = {"format": "literature-research-v1", "configuration": configuration,
            "status": "RUNNING", "rounds": [], "population": [], "evaluations": {},
            "challenge_history": [], "provider_calls": 0,
            "scientific_promotion": False, "new_empirical_data": False,
            "interpretation": "Retrospective, model-assessed literature reasoning; no independent confirmation or novelty claim."}
    if adaptive_research is not None:
        state["initial_input"] = {"claim_ids": [card["claim_id"] for card in public_evidence["claims"]],
                                  "searched_scope": public_evidence.get("searched_scope")}
        state["research_decisions"] = []
    return state


def run_literature_research(
    *, public_evidence: Mapping[str, Any], lanes: Mapping[str, Mapping[str, str]],
    generations: int = 3, run_id: str = "LIT-RESEARCH",
    provider_call: Callable[..., Mapping[str, Any]] = invoke_provider_cli,
    resume: Mapping[str, Any] | None = None,
    continuation: Mapping[str, Any] | None = None,
    adaptive_research: Mapping[str, Any] | None = None,
    save: Callable[[dict[str, Any]], None] | None = None,
    _driver: Any = native_driver,
    _include_literature_feedback: bool = True,
) -> dict[str, Any]:
    """Reuse native proposals, cross-examination, candidate identity and feedback.

    The two model lanes stay independent within each round. Fixed runs alternate
    the prior lane. Adaptive runs select a saved parent and a useful next action
    from current evidence and criticism, without a scientific promotion score.
    """
    if continuation is None and resume is not None:
        continuation = resume.get("configuration", {}).get("continuation")
    if adaptive_research is None and resume is not None:
        adaptive_research = resume.get("configuration", {}).get("adaptive_research")
    state = create_literature_state(
        public_evidence=public_evidence, lanes=lanes, generations=generations, run_id=run_id,
        continuation=continuation, literature_feedback=_include_literature_feedback,
        adaptive_research=adaptive_research,
    )
    configuration = state["configuration"]
    start_generation = continuation["parent"]["generation"] + 1 if continuation else 0
    if resume is not None:
        state = deepcopy(dict(resume))
        if adaptive_research is not None:
            current = state["configuration"]["public_evidence"]
            initial = state.get("initial_input", {})
            original = deepcopy(current)
            original["claims"] = [card for card in current["claims"] if card["claim_id"] in initial.get("claim_ids", [])]
            if initial.get("searched_scope") is None:
                original.pop("searched_scope", None)
            else:
                original["searched_scope"] = initial["searched_scope"]
            if public_evidence != current and public_evidence != original:
                raise ValueError("resume requires the unchanged initial input or the saved expanded evidence")
            configuration["public_evidence"] = deepcopy(current)
        if state.get("configuration") != configuration:
            raise ValueError("resume requires the same research question, evidence, models and budget")
    public_evidence = state["configuration"]["public_evidence"]
    claim_ids = {card["claim_id"] for card in public_evidence["claims"]}
    if state["status"] in {"COMPLETED", "STOPPED"} or (state["status"] == "NO_NEW_EVIDENCE" and adaptive_research is None):
        return state
    if adaptive_research is None and state.get("source_context") and state["source_context"].get("phase") != "READY":
        raise ValueError("finish source preparation with the literature-reread command before council execution")
    state["process_id"] = os.getpid()
    def checkpoint() -> None:
        state["process_id"] = os.getpid()
        state["updated_at"] = datetime.now(timezone.utc).isoformat()
        if save:
            save(state)
    def progress(partial: Mapping[str, Any], lane: str, status: str) -> None:
        # Called only by the coordinator thread; never hold a lock across save
        # callbacks, which may print to a pipe. These are UI observations only.
        state["status"] = "RUNNING"
        state["updated_at"] = datetime.now(timezone.utc).isoformat()
        state["partial_council_round"] = deepcopy(dict(partial))
        key = f"{partial['generation']}:{partial['phase']}:{lane}"
        activity = state.setdefault("activity", {})
        row = activity.setdefault(key, {"generation": partial["generation"], "phase": partial["phase"],
                                        "lane": lane, "model_id": lanes[lane]["model_id"]})
        row.update(status=status, updated_at=state["updated_at"])
        if status == "RUNNING":
            row["started_at"] = state["updated_at"]
            state["provider_calls"] += 1
        if save:
            save(state)
    for generation in range(start_generation + len(state["rounds"]), start_generation + generations):
        prior = state.get("partial_council_round")
        parents = []
        decision_entry = None
        if adaptive_research is not None:
            decision_entry = advance_research_decision(
                state, generation, provider_call=provider_call, checkpoint=checkpoint,
            )
            if decision_entry is not None and state["status"] in {"PARTIAL", "STOPPED"}:
                return state
            if decision_entry is not None:
                selected = decision_entry["decision"]["parent_candidate_id"]
                parents = [next(parent for parent in eligible_parents(state) if parent["candidate_id"] == selected)]
            public_evidence = state["configuration"]["public_evidence"]
            claim_ids = {card["claim_id"] for card in public_evidence["claims"]}
        elif generation == start_generation and continuation:
            parents = [continuation["parent"]]
        elif generation > start_generation:
            preferred = WireToken.LOWER_CODEX.value if generation % 2 else WireToken.LOWER_CLAUDE.value
            parents = [next(c for c in state["population"]
                            if c["generation"] == generation - 1 and c["lane"] == preferred)]
        if prior is not None:
            prompts = prior["proposal_prompts"]
        else:
            feedback_args = {}
            if parents and hasattr(_driver, "build_search_feedback"):
                if continuation and parents[0]["candidate_id"] == continuation["parent"]["candidate_id"]:
                    feedback_args["search_feedback"] = deepcopy(continuation["search_feedback"])
                else:
                    feedback_args["search_feedback"] = build_search_feedback(
                        parents=parents, candidates=(
                            [continuation["parent"], *state["population"]] if continuation else state["population"]
                        ),
                        evaluations=state["evaluations"], fitness_vectors={},
                        challenge_history=state["challenge_history"], generation=generation,
                    )
                if not _include_literature_feedback:
                    for group in ("parents", "related_attempts"):
                        for item in feedback_args["search_feedback"][group]:
                            item["public_evaluation"].pop("literature_comparison", None)
            if continuation:
                feedback_args["evidence_update"] = {
                    "source_run_id": continuation["source_run_id"],
                    "source_question": continuation["source_question"],
                    "reason": continuation.get("reason", ""),
                    "feedback_context": "PRIOR_EVIDENCE" if generation == start_generation else "CURRENT_EVIDENCE",
                    **deepcopy(continuation["evidence_changes"]),
                }
                if generation > start_generation:
                    historical = deepcopy(continuation["search_feedback"])
                    if not _include_literature_feedback:
                        for group in ("parents", "related_attempts"):
                            for item in historical[group]:
                                item["public_evaluation"].pop("literature_comparison", None)
                    feedback_args["evidence_update"]["historical_search_feedback"] = historical
            if decision_entry is not None:
                feedback_args.setdefault("evidence_update", {}).update(decision_evidence_update(state, decision_entry))
            prompts = {lane: _driver._provider_prompt(
                lane=lane, public_evidence=public_evidence, generation=generation,
                parents=[p["brief"] for p in parents], **feedback_args,
            ) for lane in lanes}
        created_at = state.get("partial_created_at") or datetime.now(timezone.utc).isoformat()
        state["partial_created_at"] = created_at
        parent_ids = [p["candidate_id"] for p in parents]
        round_call_base = state["provider_calls"]
        try:
            council, record, calls = _driver._run_council_round(
                provider_call=provider_call, lanes=lanes, public_evidence=public_evidence,
                generation=generation, prompts=prompts, known_evidence_ids=claim_ids,
                target_ids=set(), run_id=run_id, context_manifest_id=run_id,
                created_at=created_at, parent_ids=parent_ids, prior_partial=prior,
                **({"on_progress": progress} if _driver is native_driver else {}),
            )
        except _driver.CouncilRoundIncomplete as error:
            state.update(status="PARTIAL", partial_council_round=error.partial_round,
                         partial_created_at=created_at)
            state["provider_calls"] = round_call_base + error.attempted_calls
            state["updated_at"] = datetime.now(timezone.utc).isoformat()
            if save:
                save(state)
            return state
        state["provider_calls"] = round_call_base + calls
        candidates = {lane: _driver._candidate(
            lane=lane, generation=generation, brief=output["brief"],
            evidence_pack_id=run_id, prompt_hash=output["prompt_hash"],
            created_at=created_at, parent_ids=parent_ids,
            model_routing_receipt=output["model_routing_receipt"],
        ) for lane, output in council.items()}
        record = _driver._materialize_conceptual_red_queen_round(
            draft=record, lane_outputs=council, candidates_by_lane=candidates,
            run_id=run_id, generation=generation, created_at=created_at,
        )
        state["population"].extend(candidates.values())
        state["challenge_history"].append(record)
        for candidate in candidates.values():
            state["evaluations"][candidate["candidate_id"]] = {
                "status": WireToken.UNASSESSED.value, "execution_kind": "literature_virtual_experiment",
                "reason": "Literature comparisons are research interpretations; canonical scientific admission is unassessed.",
            }
        attach_literature_diagnostics(state["evaluations"], state["challenge_history"])
        state["rounds"].append({"generation": generation, "council": council,
                                "candidate_ids": [c["candidate_id"] for c in candidates.values()]})
        if decision_entry is not None:
            decision_entry["phase"] = "COMPLETED"
        state.pop("partial_council_round", None)
        state.pop("partial_created_at", None)
        state["status"] = "COMPLETED" if len(state["rounds"]) == generations else "RUNNING"
        if adaptive_research is not None and state["status"] == "COMPLETED":
            state["stop_reason"] = "GENERATION_BUDGET"
        state["updated_at"] = datetime.now(timezone.utc).isoformat()
        if save:
            save(state)
    return state


def render_literature_report(state: Mapping[str, Any]) -> str:
    lines = ["# Literature research", "", state["configuration"]["public_evidence"]["research_question"],
             "", state["interpretation"], "",
             f"Execution: {state['status']}; provider call attempts: {state['provider_calls']}.", "",
             "Assessment: unadjudicated model judgments. Execution completion does not establish hypothesis acceptance.", "",
             "Each proposal below is shown as submitted before its peer review.", ""]
    continuation = state["configuration"].get("continuation")
    if continuation:
        changes = continuation["evidence_changes"]
        lines.extend([
            f"Continued from: {continuation['source_run_id']} / {continuation['parent']['candidate_id']}.",
            f"Source document: {continuation.get('source_name', '') or 'not recorded'}.",
            f"Reason: {continuation.get('reason', '') or 'not recorded'}.",
            "Prior feedback belongs to the prior evidence snapshot; the rounds below use the new snapshot.",
            f"Evidence IDs added: {', '.join(changes['added']) or 'none'}; "
            f"changed (including metadata/locators): {', '.join(changes['changed']) or 'none'}; "
            f"removed: {', '.join(changes['removed']) or 'none'}.", "",
        ])
    if state["status"] == "COMPLETED":
        lines.extend(["The final-round proposals have not been revised after the final peer reviews.", ""])
    if state.get("research_decisions"):
        lines.extend(["## Research decisions", "", "These choices direct this run; they do not establish scientific support.", ""])
        for entry in state["research_decisions"]:
            lines.append(f"- Before round {entry['generation'] + 1}: {entry['phase']}.")
            decision = entry.get("decision")
            if decision:
                lines.extend([f"  {decision['action']} / parent: {decision['parent_candidate_id'] or 'none'}.",
                              "  " + decision["reason"],
                              *["  Unresolved: " + item for item in decision["unresolved"]]])
            if entry.get("failure_detail"):
                lines.append("  Error: " + entry["failure_detail"])
        if state.get("stop_reason"):
            lines.append("Run stopping reason: " + state["stop_reason"] + ". This is not scientific completeness.")
        lines.append("")
    for old in state.get("source_context_history", []):
        lines.extend([f"### Earlier reading before round {old.get('generation', -1) + 1}", "",
                      old.get("summary", ""), "Stopping reason: " + old.get("stop_reason", "not recorded"),
                      *["- Unresolved: " + item for item in old.get("unresolved", [])], ""])
    context = state.get("source_context")
    if context:
        lines.extend([
            "## Source rereading", "",
            f"Phase: {context['phase']}; requested by: {context.get('request_origin') or context.get('reviewer_lane')}; reader: {context['reader_lane']}.",
            "These are additional passages from existing local sources, not independent replications.", "",
        ])
        if context.get("summary"):
            lines.extend([context["summary"], ""])
        if context.get("stop_reason"):
            lines.extend([f"Reading stopped because: {context['stop_reason']}. Council progress is recorded separately below.", ""])
        if context.get("failure_class"):
            lines.extend([f"Preparation error: {context['failure_class']}: {context.get('failure_detail', '')}", ""])
        for request in context["requests"]:
            lines.append(f"- {request['claim_id']} / query: {request['query']} / purpose: {request['purpose']}")
        lines.append("")
        for row in context["search_results"]:
            lines.append(
                f"- Request {row['request_index'] + 1}: {row['total_matches']} search matches; "
                f"search limit omitted {row['omitted_matches']}; already covered {row['existing_matches']}; "
                f"repeated passages {row['duplicate_matches']}; context budget omitted {row['omitted_by_budget']}."
            )
        lines.extend(["", "No match in a selected local file does not establish paper-wide absence.", ""])
        for index, match in enumerate(context["matches"]):
            lines.extend([f"### Retrieved passage {index + 1}", "",
                          f"{match['path']} characters {match['char_start']}–{match['char_end']}", "",
                          *("> " + line for line in match["quote"].splitlines()), ""])
        for attempt in context["attempts"]:
            lines.append(f"- Reader attempt {attempt['attempt_index']}: {attempt['model_id']} / {attempt['status']}.")
            if attempt.get("failure_detail"):
                lines.append(f"  {attempt['failure_detail']}")
        if context.get("added_claim_ids"):
            lines.extend(["", "Added source cards: " + ", ".join(context["added_claim_ids"]) + "."])
        if context.get("unresolved"):
            lines.extend(["", "Still unresolved:", *[f"- {item}" for item in context["unresolved"]]])
        lines.append("")
    for round_record in state["rounds"]:
        lines.extend([f"## Round {round_record['generation'] + 1}", ""])
        council = round_record["council"]
        for lane, output in council.items():
            brief = output["brief"]
            lines.extend([f"### Proposal: {lane}", "", brief[WireToken.LOWER_MECHANISM.value], "",
                          f"Scope: {brief['scope']}", "",
                          f"Virtual comparison: {brief['validation_plan']['design']}", "",
                          "Remaining gaps: " + "; ".join(brief["missing_evidence"]), ""])
            for title, field in (("Predictions", "predictions"), ("Alternatives", "alternatives"),
                                 ("Measurements", "measurements"), ("Falsifiers", "falsifiers")):
                lines.extend([f"#### {title}", ""])
                lines.extend(f"- {item}" for item in brief.get(field, []))
                if not brief.get(field):
                    lines.append("Not recorded.")
                lines.append("")

            reviewer = (
                WireToken.LOWER_CLAUDE.value
                if lane == WireToken.LOWER_CODEX.value
                else WireToken.LOWER_CODEX.value
            )
            cross = council.get(reviewer, {}).get("cross_examination")
            lines.extend([f"#### Peer review: {reviewer} → {lane}", ""])
            if not cross:
                lines.extend(["Peer review unavailable; no assessment is recorded.", ""])
                continue
            lines.extend(["##### Objections", ""])
            if not cross.get("objections"):
                lines.extend(["No objections recorded; this does not establish support.", ""])
            for index, objection in enumerate(cross.get("objections", []), 1):
                lines.extend([f"Objection {index}:", "",
                              f"- Target assertion: {objection['target_assertion']}",
                              f"- Objection: {objection[WireToken.LOWER_OBJECTION.value]}",
                              f"- Alternative explanation: {objection[WireToken.LOWER_ALTERNATIVE_EXPLANATION.value]}",
                              f"- Claims: {', '.join(objection['evidence_links']) or 'none'}", ""])
            lines.extend(["##### Unresolved contradictions", ""])
            lines.extend(f"- {item}" for item in cross.get("unresolved_contradictions", []))
            if not cross.get("unresolved_contradictions"):
                lines.append("None recorded; resolution has not been independently established.")
            lines.append("")
            for index, test in enumerate(cross.get("literature_tests", []), 1):
                lines.extend([f"##### Literature comparison {index}", "",
                              f"- Target prediction: {test['target_prediction']}",
                              f"- Target alternative: {test.get('target_alternative', 'not recorded')}",
                              f"- Alternative origin: {test['alternative_origin']}",
                              f"- Comparison scope: {test['test_scope']}",
                              f"- Focal expectation: {test['focal_expectation']}",
                              f"- Competing expectation: {test['competing_expectation']}",
                              f"- Comparability: {test['comparability']}",
                              f"- Focal outcome: {test['outcome']}",
                              f"- Competing outcome: {test['competing_outcome']}",
                              f"- Discriminates: {test['discriminates']}",
                              f"- Reasoning: {test['reasoning']}",
                              f"- Limitation: {test['limitation']}",
                              f"- Claims: {', '.join(test['evidence_links']) or 'none'}", ""])
            if not cross.get("literature_tests"):
                lines.extend(["No structured literature comparisons recorded.", ""])
            lines.extend(["##### Model-reported insights", ""])
            for insight in cross.get("insights", []):
                lines.extend([f"- {insight['status']}: {insight['connection']}",
                              f"  {insight['what_changes']} Limitation: {insight['limitation']}",
                              f"  Claims: {', '.join(insight['evidence_links']) or 'none'}", ""])
            if cross.get("source_context_requests"):
                lines.extend(["##### Requested source rereading", ""])
                for request in cross["source_context_requests"]:
                    lines.extend([f"- {request['claim_id']} / query: {request['query']}",
                                  f"  Purpose: {request['purpose']}"])
                lines.append("")
    lines.extend(["## Source excerpts", ""])
    for card in state["configuration"]["public_evidence"]["claims"]:
        locator = card.get("source_locator", {})
        lines.extend([f"- {card['claim_id']}: {card.get('paper_id', 'unknown document')} "
                      f"characters {locator.get('char_start')}–{locator.get('char_end')}",
                      f"  {card.get('verbatim_quote', card.get('statement', ''))}", ""])
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog="Model routes are declared in the input packet. Codex uses the OCX route "
               "by default. With a configured Codex CLI, set EFOUNDRY_CODEX_TRANSPORT=direct "
               "before starting a run to select the direct route.",
    )
    parser.add_argument("--input", type=Path, help="Source packet; omit to reuse --from-run or --resume evidence")
    parser.add_argument("--source-root", required=True, type=Path,
                        help="Directory containing the source files named in the packet")
    parser.add_argument("--output", required=True, type=Path,
                        help="Research JSON path; a Markdown report is saved next to it")
    parser.add_argument("--generations", type=int, help="Maximum council rounds (new runs default to 3)")
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--adaptive", action="store_true", help="Choose parents and REVISE/REREAD/STOP between rounds")
    parser.add_argument("--planner-lane", choices=(WireToken.LOWER_CODEX.value, WireToken.LOWER_CLAUDE.value))
    parser.add_argument("--reading-batches", type=int)
    parser.add_argument("--acquisition-dir", type=Path,
                        help="Directory for source copies inside --source-root")
    parser.add_argument("--corpus-index", type=Path)
    parser.add_argument("--from-run", type=Path, help="Start a new output from a saved council candidate")
    parser.add_argument("--parent-candidate", help="Exact candidate_id in the source run's completed rounds")
    reason_options = parser.add_mutually_exclusive_group()
    reason_options.add_argument("--branch-reason", help="Why the question or evidence is changing")
    reason_options.add_argument("--branch-reason-file", type=Path,
                                help="UTF-8 branch memo; frozen with --from-run and --parent-candidate")
    args = parser.parse_args(argv)
    if ((args.branch_reason is not None or args.branch_reason_file is not None)
            and (args.resume or not args.from_run or not args.parent_candidate)):
        parser.error("--branch-reason and --branch-reason-file require --from-run and --parent-candidate for a new output")
    if bool(args.from_run) != bool(args.parent_candidate) or (args.resume and args.from_run):
        parser.error("use --from-run and --parent-candidate together for a new output; resume separately")
    if not args.input and not args.from_run and not args.resume:
        parser.error("a new research question requires --input; a saved branch can reuse --from-run evidence")
    output_target = args.output.resolve()
    if output_target.suffix.lower() != ".json":
        parser.error("output must be a .json research document")
    source = json.loads(args.from_run.read_text(encoding="utf-8")) if args.from_run else None
    saved = json.loads(output_target.read_text(encoding="utf-8")) if args.resume else None

    def packet_from_state(state: Mapping[str, Any]) -> dict[str, Any]:
        config = state["configuration"]
        evidence = config["public_evidence"]
        return {"research_id": config["run_id"], "research_question": evidence["research_question"],
                "searched_scope": evidence.get("searched_scope", ""),
                "evidence_lane_states": deepcopy(evidence.get("evidence_lane_states", [])),
                "lanes": deepcopy(config["lanes"]),
                "claims": [{**deepcopy(card), "source": {**card["source_locator"], "quote": card["verbatim_quote"]}}
                           for card in evidence["claims"]]}

    packet = (json.loads(args.input.read_text(encoding="utf-8")) if args.input
              else packet_from_state(saved if saved is not None else source))
    evidence = prepare_literature_input(packet, args.source_root)
    protected = {(args.source_root / c["source"]["path"]).resolve() for c in packet["claims"]}
    if args.input:
        protected.add(args.input.resolve())
    if args.from_run:
        protected.add(args.from_run.resolve())
    if args.branch_reason_file is not None:
        protected.add(args.branch_reason_file.resolve())
    targets = {output_target, output_target.with_suffix(".md").resolve(),
               output_target.with_name(output_target.name + ".lock").resolve()}
    if targets & protected:
        parser.error("output, report and lock must not replace the input, sources, parent run or branch reason file")
    branch_reason = args.branch_reason if args.branch_reason is not None else ""
    if args.branch_reason_file is not None:
        with args.branch_reason_file.open(encoding="utf-8", newline="") as memo:
            branch_reason = memo.read()
    with exclusive_output(output_target) as output:
        if output.exists() and not args.resume:
            raise ValueError("output already exists; use --resume with unchanged inputs")
        resume = json.loads(output.read_text(encoding="utf-8")) if args.resume else None
        if resume is not None and not args.input:
            packet = packet_from_state(resume)
            evidence = prepare_literature_input(packet, args.source_root)
        continuation = None
        if args.from_run:
            continuation = prepare_literature_continuation(
                source, parent_candidate_id=args.parent_candidate, public_evidence=evidence,
                source_name=str(args.from_run.resolve()), reason=branch_reason,
            )
        run_id = (resume["configuration"]["run_id"] if resume else output.stem if continuation
                  else packet.get("research_id", args.input.stem if args.input else output.stem))
        generations = (args.generations if args.generations is not None else
                       resume["configuration"]["generations"] if resume else 3)
        adaptive = deepcopy(resume["configuration"].get("adaptive_research")) if resume else None
        if args.adaptive and adaptive is None:
            if resume is not None:
                raise ValueError("adaptive research changes the frozen run configuration; start a new output")
            adaptive = {"source_root": str(args.source_root.resolve()),
                        "acquisition_dir": str(default_acquisition_dir(output, args.source_root))}
        if adaptive is not None:
            adaptive["source_root"] = str(args.source_root.resolve())
            for name in ("planner_lane", "reading_batches", "acquisition_dir", "corpus_index"):
                value = getattr(args, name)
                if value is not None:
                    adaptive[name] = str(value) if isinstance(value, Path) else value
        elif any(getattr(args, name) is not None for name in ("planner_lane", "reading_batches", "acquisition_dir", "corpus_index")):
            parser.error("planner and reading options require --adaptive or a saved adaptive run")
        def save(state: dict[str, Any]) -> None:
            write_research_output(output, state, render_literature_report(state))
        result = run_literature_research(
            public_evidence=evidence, lanes=packet["lanes"], generations=generations,
            run_id=run_id, resume=resume, continuation=continuation, save=save, adaptive_research=adaptive,
        )
    print(json.dumps({"status": result["status"], "provider_calls": result["provider_calls"],
                      "output": str(args.output)}, ensure_ascii=False))
    return 0 if result["status"] in {"COMPLETED", "STOPPED"} else 10


if __name__ == "__main__":
    raise SystemExit(main())
