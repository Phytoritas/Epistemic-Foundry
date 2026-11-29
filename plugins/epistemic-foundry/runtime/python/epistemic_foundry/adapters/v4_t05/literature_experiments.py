"""Retrospective tests of competing predictions against supplied paper evidence.

These are model interpretations of published observations, not new observations,
independent validation, numerical fitness, or scientific promotion decisions.
"""

from __future__ import annotations

from collections import Counter
from copy import deepcopy
from typing import Any, Mapping, Sequence

from epistemic_foundry.domain.vocabularies import WireToken

TEXT = {"type": "string", "minLength": 1, "maxLength": 1600}
LINKS = {
    "type": "array", "maxItems": 8, "uniqueItems": True,
    "items": {"type": "string", "minLength": 1},
}
TEST_FIELDS = {
    "prediction_index": {"type": "integer", "minimum": 0},
    "test_scope": TEXT,
    "focal_expectation": TEXT,
    "competing_expectation": TEXT,
    "alternative_index": {"type": ["integer", WireToken.LOWER_NULL.value], "minimum": 0},
    "alternative_origin": {"type": "string", "enum": ["FROZEN_BRIEF", "REVIEWER_PROPOSED"]},
    "evidence_links": LINKS,
    "comparability": {"type": "string", "enum": ["COMPARABLE", "PARTIAL", "INCOMPARABLE", "UNKNOWN"],
                      "description": "INCOMPARABLE or UNKNOWN requires both outcomes NOT_TESTED and discriminates UNASSESSED."},
    "outcome": {"type": "string", "enum": ["CONSISTENT", "CONTRADICTED", "NOT_TESTED"]},
    "competing_outcome": {"type": "string", "enum": ["CONSISTENT", "CONTRADICTED", "NOT_TESTED"]},
    "discriminates": {"type": "string", "enum": ["YES", "NO", "UNASSESSED"],
                     "description": "If either outcome is NOT_TESTED, use UNASSESSED (not NO). YES requires COMPARABLE and one CONSISTENT versus one CONTRADICTED outcome. Use NO for measured shared outcomes."},
    "reasoning": TEXT,
    "limitation": TEXT,
}
INSIGHT_FIELDS = {
    "connection": TEXT,
    "what_changes": TEXT,
    "evidence_links": LINKS,
    "status": {"type": "string", "enum": ["SUPPORTED_CONNECTION", "HYPOTHESIS", "UNRESOLVED"]},
    "limitation": TEXT,
}
SOURCE_CONTEXT_REQUESTS_SCHEMA = {
    "type": "array", "maxItems": 3,
    "items": {
        "type": "object", "additionalProperties": False,
        "properties": {
            "claim_id": {"type": "string", "minLength": 1},
            "query": {"type": "string", "minLength": 1, "maxLength": 240, "pattern": r"\S"},
            "purpose": {**TEXT, "pattern": r"\S"},
        },
        WireToken.LOWER_REQUIRED.value: ["claim_id", "query", "purpose"],
    },
}
VIRTUAL_PROPERTIES = {
    "literature_tests": {
        "type": "array", "maxItems": 4,
        "items": {"type": "object", "additionalProperties": False,
                  "properties": TEST_FIELDS, WireToken.LOWER_REQUIRED.value: list(TEST_FIELDS)},
    },
    "insights": {
        "type": "array", "maxItems": 2,
        "items": {"type": "object", "additionalProperties": False,
                  "properties": INSIGHT_FIELDS, WireToken.LOWER_REQUIRED.value: list(INSIGHT_FIELDS)},
    },
    "source_context_requests": SOURCE_CONTEXT_REQUESTS_SCHEMA,
}

VIRTUAL_INSTRUCTIONS = (
    "Conduct a literature-based virtual experiment on the OTHER lane's frozen "
    "predictions. This is retrospective evidence comparison, not a new biological "
    "experiment or an independent held-out test. Use literature_tests to compare "
    "up to four prediction/condition contrasts with rival expectations and the "
    "observations in the supplied papers. prediction_index is a zero-based index "
    "into other_lane_brief.predictions. Explicitly compare species, tissue or "
    "compartment, intervention and dose, measurement, time scale, and controls. "
    "Do not transfer measurements between physiological compartments, chronic "
    "adaptation to acute responses, correlation to mediation, or review/model results to new "
    "measurements without identifying the missing bridge. Outcome concerns only "
    "the stated test_scope; a partial match cannot validate the whole prediction. "
    "Use NOT_TESTED for missing or incomparable observations, not CONTRADICTED. "
    "If either outcome is NOT_TESTED, discriminates MUST be UNASSESSED, not NO. "
    "INCOMPARABLE or UNKNOWN comparability requires both outcomes NOT_TESTED. "
    "One row concerns one reported contrast; do not pool incompatible experiments. "
    "Assess competing_outcome on the SAME reported contrast. alternative_index "
    "references other_lane_brief.alternatives for FROZEN_BRIEF. "
    "Derive competing_expectation from what the full frozen rival necessarily predicts "
    "under test_scope, including coexisting pathways it permits; do not assume an allowed "
    "pathway is absent or insensitive. Extra assumptions that narrow its prediction "
    "create a stricter rival. Mark new or stricter rivals REVIEWER_PROPOSED with "
    "alternative_index=null; their refutation does not refute the original rival. "
    "Models allowing opposing contributions, "
    "compensation or saturation must be tested against their net prediction: a null or "
    "shared net result cannot exclude a component unless the full model requires a "
    "different result in those conditions. A nonselective manipulation does not by itself "
    "attribute an effect to one component, but it can discriminate rival models when "
    "their required net predictions differ under the measured conditions. "
    "Use discriminates=YES only for observed contrasts "
    "that separate model-required predictions; a measured selective contrast can do so, "
    "shared allowed outcomes cannot. "
    "Cite exact supplied claim IDs. Never invent outcomes, values, units, effect "
    "sizes, statistical significance or citations. "
    "A missing dose or effect magnitude remains unknown: do not borrow another "
    "study's concentration or equate shared response direction with equal effects. "
    "Duplicate reports and reviews of the same study are not independent replications. Return insights only "
    "when a justified connection, boundary or unresolved bridge changes the "
    "interpretation; a restatement is not a new insight. Label an extrapolation "
    "HYPOTHESIS. Recheck SUPPORTED_CONNECTION against reported contrasts: a baseline "
    "direction cannot exclude unmeasured treatment-dependent changes or assign their "
    "contribution elsewhere. "
    "No novelty claim follows from this bounded corpus. "
    "Use source_context_requests for up to three actions to reread the known local "
    "source behind an exact bare current public_evidence.claims claim_id. Request "
    "relevant missing measurement, conditions, control or caption context with a "
    "nonblank query of at most 240 characters using a discriminating literal phrase or "
    "informative search terms, and a nonblank purpose "
    "of at most 1600 characters. Return [] when no rereading is needed. These requests "
    "are reading actions, not observations, evidence, literature_tests, insights, "
    "scientific assessments or fitness. A no-match result in a source search or "
    "excerpt is not proof of paper-wide absence. Do not request redundant review "
    "merely to collect support."
)


def normalize_virtual_comparisons(
    value: Mapping[str, Any], *, claims: Sequence[Mapping[str, Any]],
    target_brief: Mapping[str, Any],
) -> dict[str, Any]:
    """Check references and scope semantics; observations are copied, not generated."""
    from jsonschema import Draft202012Validator

    schema = {"type": "object", "additionalProperties": False,
              "properties": VIRTUAL_PROPERTIES, WireToken.LOWER_REQUIRED.value: ["literature_tests", "insights"]}
    raw = {key: value[key] for key in VIRTUAL_PROPERTIES if key in value}
    Draft202012Validator(schema).validate(raw)
    cards = {card["claim_id"]: card for card in claims}
    result = deepcopy(raw)
    for request in result.get("source_context_requests", []):
        claim_id = request["claim_id"]
        if claim_id not in cards or claim_id != claim_id.strip():
            raise ValueError("source context request references an unknown or non-bare claim ID")
    for kind in ("literature_tests", "insights"):
        for row in result[kind]:
            links = row["evidence_links"]
            if any(link not in cards or link != link.strip() for link in links):
                raise ValueError("virtual comparison cites an unknown or non-bare claim ID")
            if kind == "literature_tests":
                index = row["prediction_index"]
                if type(index) is not int or index >= len(target_brief["predictions"]):
                    raise ValueError("virtual comparison does not target a frozen prediction")
                row["target_prediction"] = target_brief["predictions"][index]
                alternative = row["alternative_index"]
                if row["alternative_origin"] == "FROZEN_BRIEF":
                    if type(alternative) is not int or alternative >= len(target_brief["alternatives"]):
                        raise ValueError("virtual comparison has no frozen alternative")
                    row["target_alternative"] = target_brief["alternatives"][alternative]
                elif alternative is not None:
                    raise ValueError("reviewer-proposed alternative cannot claim a frozen index")
                if not links or row["comparability"] in {"INCOMPARABLE", "UNKNOWN"}:
                    if (row["outcome"] != "NOT_TESTED" or row["competing_outcome"] != "NOT_TESTED"
                            or row["discriminates"] != "UNASSESSED"):
                        raise ValueError("unobserved or incomparable test cannot claim a result")
                if "NOT_TESTED" in {row["outcome"], row["competing_outcome"]} and row["discriminates"] != "UNASSESSED":
                    raise ValueError("untested contrast cannot discriminate hypotheses")
                if row["comparability"] != "COMPARABLE" and row["discriminates"] == "YES":
                    raise ValueError("partial comparison cannot establish discrimination")
                if row["discriminates"] == "YES" and {row["outcome"], row["competing_outcome"]} != {"CONSISTENT", "CONTRADICTED"}:
                    raise ValueError("shared outcomes do not discriminate the competing predictions")
            elif row["status"] == "SUPPORTED_CONNECTION" and not links:
                raise ValueError("supported connection requires supplied evidence")
            # Keep the complete source statement and original metadata in the
            # saved report. A model's reasoning never becomes an observation.
            row["reported_evidence"] = [deepcopy(cards[link]) for link in links]
    return result


def literature_diagnostic(
    cross: Mapping[str, Any], *, candidate_id: str, reviewer_lane: str,
) -> dict[str, Any] | None:
    if "literature_tests" not in cross:
        return None
    tests = deepcopy(cross["literature_tests"])
    insights = deepcopy(cross.get("insights", []))
    claim_ids = sorted({link for row in tests for link in row["evidence_links"]})
    documents: set[str] = set()
    clusters: set[str] = set()
    for row in tests:
        for card in row.get("reported_evidence", []):
            document = card.get("paper_id") or card.get("paper_version_id")
            if document:
                documents.add(str(document))
            cluster = card.get("dependency_cluster_id")
            if cluster:
                clusters.add(str(cluster))
    return {
        "candidate_id": candidate_id,
        "assessment_kind": "RETROSPECTIVE_LITERATURE_COMPARISON",
        "assessment_status": "MODEL_ASSESSED" if tests else "NO_TESTS_REPORTED",
        "reviewer_lane": reviewer_lane,
        "literature_tests": tests,
        "insights": insights,
        "outcome_counts": dict(sorted(Counter(row["outcome"] for row in tests).items())),
        "distinct_claim_count": len(claim_ids),
        "distinct_document_count": len(documents),
        "known_dependency_cluster_count": len(clusters),
        "independent_replication_count": None,
        "new_empirical_data": False,
        "novelty_assessed": False,
        "scientific_promotion": False,
    }


def attach_literature_diagnostics(
    evaluations: dict[str, Any], history: Sequence[Mapping[str, Any]],
) -> None:
    for record in history:
        for candidate_id, diagnostic in record.get("literature_assessments", {}).items():
            if candidate_id in evaluations:
                evaluations[candidate_id]["literature_comparison"] = deepcopy(diagnostic)


def bounded_literature_feedback(diagnostic: Mapping[str, Any]) -> dict[str, Any]:
    """The full paper rows stay in the report; prompts get bounded interpretation."""
    result = {key: deepcopy(diagnostic[key]) for key in (
        "candidate_id", "assessment_kind", "assessment_status", "outcome_counts",
        "distinct_claim_count", "independent_replication_count",
    )}
    tests = diagnostic.get("literature_tests", [])
    # Preserve adverse/unknown tests first. More supportive prose must not push
    # an existing contradiction out of the next-generation prompt.
    order = {"CONTRADICTED": 0, "MIXED": 1, "NOT_TESTED": 2, "CONSISTENT": 3}
    ordered = sorted(tests, key=lambda row: (order[row["outcome"]], row["prediction_index"]))
    result["literature_tests"] = [
        {key: deepcopy(value)
         for key, value in row.items() if key != "reported_evidence"}
        for row in ordered[:3]
    ]
    result["omitted_test_count"] = max(0, len(tests) - 3)
    result["insights"] = [
        {key: deepcopy(value)
         for key, value in row.items() if key != "reported_evidence"}
        for row in diagnostic.get("insights", [])[:2]
    ]
    return result
