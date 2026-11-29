"""Source rereading requests remain bounded actions outside scientific assessment."""

from copy import deepcopy

from jsonschema import Draft202012Validator, ValidationError
import pytest

from epistemic_foundry.adapters.v4_t05 import native_driver as driver
from epistemic_foundry.adapters.v4_t05.literature_experiments import (
    SOURCE_CONTEXT_REQUESTS_SCHEMA, literature_diagnostic,
)
from tests.test_literature_virtual_research import _comparison
from tests.test_t05_research_evolution_driver import CANONICAL_C1, _provider


def _request(**changes):
    return {"claim_id": CANONICAL_C1, "query": "control measurement",
            "purpose": "Reread the conditions and caption for this contrast.", **changes}


@pytest.mark.parametrize("case,requests,valid", [
    pytest.param("old-base", None, True, id="old-base-unchanged"),
    pytest.param("old-virtual", None, True, id="old-virtual-unchanged"),
    pytest.param("new", [_request(), _request(claim_id="CURRENT-C2")], True,
                 id="current-claim-ids"),
    pytest.param("new", [], True, id="empty-requests"),
    pytest.param("new", [_request(query="1 mM missing comparison")], True,
                 id="no-match-kind-query-is-a-request"),
    pytest.param("new", [_request(query="Fig. 3 (control + treatment)")], True,
                 id="literal-phrase-with-punctuation"),
    pytest.param("new", [_request(query="q" * 240, purpose="p" * 1600)] * 3, True,
                 id="inclusive-limits"),
    pytest.param("empty-comparisons", [_request()], True, id="empty-comparison-arrays"),
    pytest.param("new", [_request(claim_id="UNKNOWN")], False, id="unknown-id"),
    pytest.param("historical-id", [_request(claim_id="OLD-C1")], False,
                 id="historical-id-is-not-current"),
    pytest.param("new", [_request(claim_id=f" {CANONICAL_C1}")], False, id="non-bare-id"),
    pytest.param("new", [_request(claim_id="")], False, id="blank-id"),
    pytest.param("new", [_request(query="")], False, id="empty-query"),
    pytest.param("new", [_request(query=" \t\u2009\r\n")], False, id="blank-query"),
    pytest.param("new", [_request(query="q" * 241)], False, id="long-query"),
    pytest.param("new", [_request(purpose="")], False, id="empty-purpose"),
    pytest.param("new", [_request(purpose=" \t\u2009\r\n")], False, id="blank-purpose"),
    pytest.param("new", [_request(purpose="p" * 1601)], False, id="long-purpose"),
    pytest.param("new", [_request()] * 4, False, id="too-many-requests"),
    pytest.param("requests-only", [_request()], False, id="requests-without-comparisons"),
    pytest.param("missing-insights", [_request()], False, id="incomplete-virtual-shape"),
    pytest.param("new", [{"claim_id": CANONICAL_C1, "query": "control"}], False,
                 id="missing-request-field"),
    pytest.param("new", [_request(observation="invented")], False, id="closed-request-item"),
    pytest.param("extra-field", [_request()], False, id="closed-cross-output"),
    pytest.param("new", _request(), False, id="requests-must-be-array"),
    pytest.param("new", ["control"], False, id="request-must-be-object"),
    pytest.param("new", [_request(query=1)], False, id="query-must-be-text"),
    pytest.param("new", [_request(purpose=None)], False, id="purpose-must-be-text"),
])
def test_source_context_request_contract(case, requests, valid):
    claims = [{"claim_id": CANONICAL_C1, "statement": "Reported finding."},
              {"claim_id": "CURRENT-C2", "statement": "Another current finding."}]
    current_ids = {card["claim_id"] for card in claims}
    if case == "historical-id":
        claims.append({"claim_id": "OLD-C1", "statement": "Historical finding."})
    brief = {"predictions": ["frozen prediction"], "alternatives": ["frozen alternative"]}
    cross = _provider(provider="openai_codex_cli", output_schema=driver.CROSS_EXAM_SCHEMA)
    if case not in {"old-base", "requests-only"}:
        cross.update(_comparison())
    if case not in {"old-base", "old-virtual"}:
        cross["source_context_requests"] = deepcopy(requests)
    if case == "empty-comparisons":
        cross.update(literature_tests=[], insights=[])
    elif case == "missing-insights":
        del cross["insights"]
    elif case == "extra-field":
        cross["observation"] = "invented"
    before = deepcopy((cross, claims, brief))

    schema = driver._cross_exam_schema(current_ids, virtual_experiments=True)
    validator = Draft202012Validator(schema)
    assert "source_context_requests" in schema["required"]
    assert schema["properties"]["source_context_requests"]["items"]["properties"]["claim_id"]["enum"] == sorted(current_ids)
    assert "enum" not in SOURCE_CONTEXT_REQUESTS_SCHEMA["items"]["properties"]["claim_id"]
    assert "source_context_requests" not in driver._cross_exam_schema(current_ids)["properties"]

    if not valid:
        with pytest.raises(ValidationError):
            validator.validate(cross)
        with pytest.raises((driver.EvolutionDriverError, ValidationError)):
            driver._normalize_cross_exam(cross, known_evidence_ids=current_ids,
                                         claims=claims, target_brief=brief)
        assert (cross, claims, brief) == before
        return

    if case in {"old-base", "old-virtual"}:
        # New provider responses require the field; saved older responses do not.
        with pytest.raises(ValidationError):
            validator.validate(cross)
        if case == "old-base":
            Draft202012Validator(driver._cross_exam_schema(current_ids)).validate(cross)
    else:
        validator.validate(cross)

    normalized = driver._normalize_cross_exam(cross, known_evidence_ids=current_ids,
                                              claims=claims, target_brief=brief)
    expected = deepcopy(cross)
    for row in expected.get("literature_tests", []):
        row.update(target_prediction=brief["predictions"][0],
                   target_alternative=brief["alternatives"][0],
                   reported_evidence=[deepcopy(claims[0])])
    for row in expected.get("insights", []):
        row["reported_evidence"] = [deepcopy(claims[0])]
    assert normalized == expected
    assert (cross, claims, brief) == before
    if case in {"old-base", "old-virtual"}:
        assert "source_context_requests" not in normalized
    else:
        assert normalized["source_context_requests"] is not cross["source_context_requests"]
    without_requests = {key: value for key, value in normalized.items()
                        if key != "source_context_requests"}
    assert literature_diagnostic(normalized, candidate_id="candidate", reviewer_lane="codex") == literature_diagnostic(
        without_requests, candidate_id="candidate", reviewer_lane="codex",
    )
