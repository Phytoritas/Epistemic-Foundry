"""Context cards retain complete source paragraphs and existing evidence boundaries."""

from copy import deepcopy
import json

import pytest

from epistemic_foundry.adapters.v4_t05.literature_context_cards import (
    context_card_prompt,
    context_card_schema,
    prepare_context_additions,
)
from epistemic_foundry.adapters.v4_t05.literature_research import prepare_literature_input
from epistemic_foundry.adapters.v4_t05.literature_source_context import (
    read_claim_context,
    read_source_context,
)


@pytest.mark.parametrize("newline", ["\n", "\r\n"], ids=["LF", "CRLF"])
def test_context_cards_handoff(tmp_path, newline):
    source_root = tmp_path / "sources"
    source_root.mkdir()
    paper = source_root / "paper.md"
    opening = "A reported sucrose response in cultivar A guard cells."
    paragraphs = [
        "  Results: １\u202fｍＭ MANNITOL was also tested.\n"
        "The observed null was restricted to cultivar A at 30 minutes.  ",
        "Discussion: the 1 mM mannitol comparison leaves mechanism unresolved.\n"
        "Shared responses do not demonstrate equivalent effects.",
    ]
    text = "# Example source\n\n" + opening + "\n\n" + "\n \t\n".join(paragraphs) + "\n"
    paper.write_bytes(text.replace("\n", newline).encode("utf-8"))
    source = {"path": "paper.md", "char_start": text.index(opening),
              "char_end": text.index(opening) + len(opening), "quote": opening}
    evidence = prepare_literature_input({
        "research_question": "Which conditions distinguish the reported responses?",
        "claims": [
            {"claim_id": "CTX-001", "statement": opening, "source": source,
             "dependency_cluster_id": "CLUSTER-paper", "quantitative": {"sample_size": 12}},
            {"claim_id": "CTX-003", "statement": "Existing coverage.", "source": source},
        ],
    }, source_root)
    saved = tmp_path / "run.json"
    saved.write_bytes(json.dumps({"configuration": {"public_evidence": evidence}}).encode("utf-8"))
    original_files = {path: path.read_bytes() for path in (paper, saved)}
    original_evidence = deepcopy(evidence)

    read = read_claim_context(evidence["claims"][0], source_root, "1 mM mannitol")
    assert read == read_source_context(saved, source_root, "CTX-001", "1 mM mannitol")
    assert read == {
        "matches": [{"path": "paper.md", "char_start": text.index(quote),
                     "char_end": text.index(quote) + len(quote), "quote": quote}
                    for quote in paragraphs],
        "total_matches": 2, "omitted_matches": 0,
    }
    matches = [{**match, "claim_id": evidence["claims"][index]["claim_id"],
                "internal_only": "must not appear in provider input or source cards"}
               for index, match in enumerate(read["matches"])]
    response = {
        "additions": [{
            "match_index": index, "statement": " " + statement + " ",
            "scope": {"species": " potato, cultivar A ", "compartment": "guard cells",
                      "conditions": "1 mM mannitol; reported response endpoint",
                      "timescale": "30 minutes" if index == 0 else "unknown"},
            "evidence_layer": " reported source evidence ", "claim_type": "conditional finding",
            "author_stance": "observation" if index == 0 else "interpretation",
            "direction": "conditional null" if index == 0 else "unknown",
        } for index, statement in enumerate((
            "The reported null applies to the stated cultivar and time.",
            "The authors leave the mechanism unresolved.",
        ))],
        "summary": "Additional paragraphs qualify the original comparison.",
        "unresolved": ["A dose series remains unsupported by the supplied paragraphs."],
    }
    original_response, original_matches = deepcopy(response), deepcopy(matches)
    prepared = prepare_context_additions(response, matches=matches,
                                         current_evidence=evidence, source_root=source_root)
    assert [card["claim_id"] for card in prepared["claims"]] == ["CTX-002", "CTX-004"]
    for index, card in enumerate(prepared["claims"]):
        assert card["verbatim_quote"] == paragraphs[index]
        assert card["source_locator"] == {
            name: matches[index][name] for name in ("path", "char_start", "char_end")
        }
        assert card["paper_id"] == "paper.md"
        assert card["scope"] == {name: value.strip()
                                 for name, value in response["additions"][index]["scope"].items()}
        for name in ("statement", "evidence_layer", "claim_type", "author_stance", "direction"):
            assert card[name] == response["additions"][index][name].strip()
        assert "quantitative" not in card and "internal_only" not in card
    assert prepared["claims"][0]["dependency_cluster_id"] == "CLUSTER-paper"
    assert "dependency_cluster_id" not in prepared["claims"][1]
    assert prepared["summary"] == response["summary"]
    assert prepared["unresolved"] == response["unresolved"]
    assert prepare_context_additions(response, matches=matches,
                                     current_evidence=evidence, source_root=source_root) == prepared

    updated = deepcopy(evidence)
    updated["claims"].extend(deepcopy(prepared["claims"]))
    updated_before = deepcopy(updated)
    assert prepare_context_additions(response, matches=matches,
                                     current_evidence=updated, source_root=source_root) == {
        "claims": [], "summary": response["summary"], "unresolved": response["unresolved"],
    }
    partial = deepcopy(evidence)
    duplicate = deepcopy(prepared["claims"][0])
    duplicate["claim_id"] = "EXISTING-CONTEXT"
    duplicate["source_locator"]["label"] = "Extra locator metadata does not create a new span."
    partial["claims"].append(duplicate)
    remaining = prepare_context_additions(response, matches=matches,
                                          current_evidence=partial, source_root=source_root)
    assert [card["claim_id"] for card in remaining["claims"]] == ["CTX-002"]
    assert remaining["claims"][0]["verbatim_quote"] == paragraphs[1]
    empty = {"additions": [], "summary": "No new supported coverage.", "unresolved": []}
    assert prepare_context_additions(empty, matches=[], current_evidence=evidence,
                                     source_root=source_root) == {
        "claims": [], "summary": empty["summary"], "unresolved": [],
    }

    target = {"scope": "Original cultivar, dose, time and endpoint stay fixed."}
    requests = [{"claim_id": "CTX-001", "query": "1 mM mannitol"}]
    search_results = [{"total_matches": 2, "omitted_matches": 0}]
    prompt = context_card_prompt(research_question=evidence["research_question"],
                                 target_brief=target, current_claims=evidence["claims"],
                                 requests=requests, matches=matches, search_results=search_results)
    payload = json.loads(prompt.split("\n\n", 1)[1])
    assert payload["target_brief"] == target
    assert payload["current_claims"] == evidence["claims"]
    assert payload["requests"] == requests and payload["search_results"] == search_results
    assert payload["matches"] == [
        {"match_index": index, **{name: match[name] for name in (
            "claim_id", "path", "char_start", "char_end", "quote",
        )}} for index, match in enumerate(matches)
    ]
    assert payload["output_schema"] == context_card_schema(len(matches))

    invalid = []
    for index in (-1, len(matches), 0.0, True):
        bad = deepcopy(response)
        bad["additions"][0]["match_index"] = index
        invalid.append(bad)
    repeated = deepcopy(response)
    repeated["additions"][1]["match_index"] = 0
    invalid.append(repeated)
    for path in (("summary",), ("unresolved", 0), ("additions", 0, "statement"),
                 ("additions", 0, "scope", "species"), ("additions", 0, "direction")):
        bad = deepcopy(response)
        parent = bad
        for key in path[:-1]:
            parent = parent[key]
        parent[path[-1]] = " \t\u2009\n"
        invalid.append(bad)
    for path, field in (((), "invented"), (("additions", 0), "quantitative"),
                        (("additions", 0, "scope"), "invented")):
        bad = deepcopy(response)
        parent = bad
        for key in path:
            parent = parent[key]
        parent[field] = "not allowed"
        invalid.append(bad)
    for bad in invalid:
        with pytest.raises(ValueError):
            prepare_context_additions(bad, matches=matches,
                                      current_evidence=evidence, source_root=source_root)

    assert evidence == original_evidence and updated == updated_before
    assert matches == original_matches and response == original_response
    assert {path: path.read_bytes() for path in (paper, saved)} == original_files
    paper.write_bytes(("Changed before handoff.\n" + text).replace("\n", newline).encode("utf-8"))
    changed_bytes = paper.read_bytes()
    for current in (evidence, updated):
        with pytest.raises(ValueError, match="excerpt does not match the named source span"):
            prepare_context_additions(response, matches=matches,
                                      current_evidence=current, source_root=source_root)
    assert paper.read_bytes() == changed_bytes and saved.read_bytes() == original_files[saved]
    assert evidence == original_evidence and updated == updated_before
