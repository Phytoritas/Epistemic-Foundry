"""Known-paper rereading preserves original paragraphs and never changes evidence."""

import json

import pytest

from epistemic_foundry.adapters.v4_t05 import literature_source_context as context
from epistemic_foundry.adapters.v4_t05.literature_research import prepare_literature_input


@pytest.mark.parametrize("newline", ["\n", "\r\n"], ids=["LF", "CRLF"])
def test_source_context_reads_complete_matching_paragraphs_from_saved_claim(tmp_path, capsys, newline):
    source_root = tmp_path / "sources"
    source_root.mkdir()
    paper = source_root / "paper.md"
    opening = "# Original paper\n\nReported 1 mM sucrose response only."
    first = (
        "  Results: 1\u2009mM MANNITOL was included.\n"
        "The remainder of this paragraph must survive.  "
    )
    caption = (
        "Fig. 3 | 전체 설명. f, Sucrose (1 mM) but not １\u202fｍＭ\tmannitol\n"
        "enhances conductance; higher concentrations inhibit it."
    )
    last = "Later discussion: 1 mM mannitol appears twice: 1 mM mannitol."
    text = (opening + "\n\n" + first + "\n \t\n"
            + "An unrelated paragraph.\n\n" + caption + "\n\n"
            + "A Straße label exercises casefold expansion.\n\n" + last + "\n")
    paper.write_bytes(text.replace("\n", newline).encode("utf-8"))
    other_paper = source_root / "other.md"
    other_paper.write_bytes(b"1 mM mannitol in another known paper must not be searched.")
    outside_paper = tmp_path / "outside.md"
    outside_paper.write_bytes(b"1 mM mannitol outside source_root.")
    source_run = tmp_path / "saved-run.json"
    state = {
        "format": "literature-research-v1",
        "configuration": {
            "public_evidence": {
                "projection_kind": "SOURCE_EXCERPT_RESEARCH_INPUT",
                "research_question": "What comparison did the known paper report?",
                "claims": [
                    {"claim_id": "P236-LIGHT-DOSE", "statement": "Reported sucrose response.",
                     "verbatim_quote": "Reported 1 mM sucrose response only.",
                     "paper_id": "paper.md", "source_locator": {
                         "path": "paper.md", "char_start": text.index("Reported"),
                         "char_end": len(opening),
                     }},
                    {"claim_id": "OTHER", "source_locator": {"path": "other.md"}},
                    {"claim_id": "OUTSIDE", "source_locator": {"path": "../outside.md"}},
                    {"claim_id": "NO-LOCATOR"},
                ],
            },
            "continuation": {"parent": {"public_evidence": {"claims": [
                {"claim_id": "OLD-CLAIM", "source_locator": {"path": "other.md"}},
            ]}}},
        },
        "status": "RUNNING", "rounds": [], "population": [], "provider_calls": 0,
    }
    source_run.write_bytes(json.dumps(state, ensure_ascii=False).encode("utf-8"))
    before = {path: path.read_bytes() for path in tmp_path.rglob("*") if path.is_file()}

    def arguments(claim_id="P236-LIGHT-DOSE", query="1 mM mannitol"):
        return ["--from-run", str(source_run), "--source-root", str(source_root),
                "--claim-id", claim_id, "--query", query]

    expected = [{"path": "paper.md", "char_start": text.index(quote),
                 "char_end": text.index(quote) + len(quote), "quote": quote}
                for quote in (first, caption, last)]
    assert context.main(arguments()) == 0
    output = capsys.readouterr()
    assert not output.err
    assert "전체 설명" in output.out
    result = json.loads(output.out)
    prepared = prepare_literature_input({
        "research_question": "What comparison did the known paper report?",
        "claims": [{"claim_id": f"CONTEXT-{index}", "statement": "Complete paragraph context.",
                    "source": match} for index, match in enumerate(result["matches"])],
    }, source_root)
    assert prepared["claims"] == [
        {"claim_id": f"CONTEXT-{index}", "statement": "Complete paragraph context.",
         "verbatim_quote": match["quote"], "paper_id": "paper.md",
         "source_locator": {key: match[key] for key in ("path", "char_start", "char_end")}}
        for index, match in enumerate(expected)
    ]
    assert result == {"matches": expected, "total_matches": 3, "omitted_matches": 0}
    for match in result["matches"]:
        original = (source_root / match["path"]).read_text(encoding="utf-8")
        assert original[match["char_start"]:match["char_end"]] == match["quote"]
    assert "\n" in result["matches"][1]["quote"]

    assert context.main(arguments() + ["--limit", "2"]) == 0
    assert json.loads(capsys.readouterr().out) == {
        "matches": expected[:2], "total_matches": 3, "omitted_matches": 1,
    }
    assert context.main(arguments(query="STRASSE")) == 0
    casefold_result = json.loads(capsys.readouterr().out)
    assert casefold_result["total_matches"] == 1
    assert casefold_result["matches"][0]["quote"] == "A Straße label exercises casefold expansion."
    assert context.main(arguments(query="1 mM missing comparison")) == 0
    assert json.loads(capsys.readouterr().out) == {
        "matches": [], "total_matches": 0, "omitted_matches": 0,
    }

    for argv, message in (
        (arguments(claim_id="UNKNOWN"), "unknown claim_id"),
        (arguments(claim_id="OLD-CLAIM"), "unknown claim_id"),
        (arguments(claim_id="OUTSIDE"), "source must be inside source_root"),
        (arguments(claim_id="NO-LOCATOR"), "source_locator.path is required"),
        (arguments(query=" \t\u2009\r\n"), "query must be a nonblank literal phrase"),
        (arguments() + ["--limit", "0"], "limit must be a positive integer"),
    ):
        with pytest.raises(SystemExit) as error:
            context.main(argv)
        assert error.value.code == 2
        output = capsys.readouterr()
        assert not output.out and message in output.err
    assert {path: path.read_bytes() for path in tmp_path.rglob("*") if path.is_file()} == before


@pytest.mark.parametrize("newline", ["\n", "\r\n"], ids=["LF", "CRLF"])
@pytest.mark.parametrize(
    "query,paragraphs,excluded,expected,total,covered,query_terms",
    [
        pytest.param(
            "reduced steady-state gs greater overall amplitude Figure 1C EV2A stp4-1",
            ["The overall amplitude was reported.",
             "Results for stp4-1: reduced $g_{s}$ at steady state, with a greater\n"
             "overall amplitude (Figure 1C and EV2A)."],
            None, [1], 1, 0, {"gs", "steady", "state", "stp4-1", "ev2a"},
            id="ranked-term-query",
        ),
        pytest.param(
            "Extended Data Fig. 3d darkness sucrose stomatal conductance",
            ["Stomatal responses were recorded.",
             "Sucrose did not enhance stomatal conductance in darkness\n"
             "(Extended Data Fig. 3d)."],
            None, [1], 1, 0, {"3d", "darkness", "sucrose", "conductance"},
            id="figure-term-query",
        ),
        pytest.param(
            "H+, K+, and Cl- transport across the guard cell plasma membrane is unaltered",
            ["The cell was counted in the control.",
             r"Ion measurements: $ \mathrm{H}^{+} $, $ K^{+} $, and $ Cl^{-} $"
             "\ntransport across the guard cell plasma membrane is unaltered."],
            None, [1], 1, 0, {"h+", "k+", "cl-", "transport", "unaltered"},
            id="latex-ions",
        ),
        pytest.param(
            r"$H^{+}$ $K^{+}$ $Cl^{-}$ transport membrane unaltered",
            ["Membrane analysis was described.",
             "Transport of H⁺, K⁺ and Cl⁻ across the membrane was unaltered."],
            None, [1], 1, 0, {"h+", "k+", "cl-", "transport", "membrane"},
            id="superscript-ions",
        ),
        pytest.param(
            "capacity to transport ions",
            ["Abstract: The capacity to transport ions was unchanged.",
             "Methods: We measured the capacity for transport of ions with patch clamp\n"
             "recordings in isolated guard cells.",
             "Discussion: Transport of ions requires further measurements."],
            "abstract", [1], 3, 1, {"capacity", "transport", "ions"},
            id="exclude-before-top-k",
        ),
        pytest.param(
            "capacity to transport ions",
            ["Abstract: The capacity to transport ions was unchanged.\n"
             "Later context in the same paragraph must also be read.",
             "Methods: Transport of ions was measured."],
            "subset", [0], 2, 0, {"capacity", "transport", "ions"},
            id="subset-keeps-complete-paragraph",
        ),
        pytest.param(
            "capacity to transport ions",
            ["Transport of ions and the capacity were measured.",
             "The capacity to transport ions was measured directly."],
            None, [1], 2, 0, {"capacity", "transport", "ions"},
            id="exact-phrase-preferred",
        ),
        pytest.param(
            "unreported isotope xenon",
            ["The guard cell plasma membrane transports ions."],
            None, [], 0, 0, {"unreported", "isotope", "xenon"},
            id="no-match",
        ),
        pytest.param(
            "and the with",
            ["The cell and the membrane were measured with care."],
            None, [], 0, 0, set(), id="stopwords-only",
        ),
    ],
)
def test_ranked_source_context_contract(
    tmp_path, newline, query, paragraphs, excluded, expected, total, covered, query_terms,
):
    source_root = tmp_path / "sources"
    source_root.mkdir()
    paper = source_root / "paper.md"
    text = "# Source 원문\n\n" + "\n\n".join(paragraphs) + "\n"
    paper.write_bytes(text.replace("\n", newline).encode("utf-8"))
    other = source_root / "other.md"
    other.write_bytes(query.encode("utf-8"))
    before = {path: path.read_bytes() for path in (paper, other)}
    claim = {"claim_id": "KNOWN", "source_locator": {"path": "paper.md"}}

    def span(quote):
        start = text.index(quote)
        return {"path": "paper.md", "char_start": start,
                "char_end": start + len(quote), "quote": quote}

    # Equal offsets/quotes from another file must not suppress this paper.
    exclusions = [{**span(quote), "path": "other.md"} for quote in paragraphs]
    if excluded:
        old_quote = paragraphs[0].split("\n")[0] if excluded == "subset" else paragraphs[0]
        exclusions.extend([span(old_quote), span(old_quote)])
    # A changed quote cannot establish that a current source span was covered.
    exclusions.extend({**span(quote), "quote": "Stale source text."} for quote in paragraphs)
    result = context.search_claim_context(
        claim, source_root, query, limit=1, exclude_spans=iter(exclusions),
    )
    assert result["search_method"] == "ranked_terms"
    assert query_terms <= set(result["query_terms"])
    assert not {"and", "the", "with", "to", "fig", "figure"} & set(result["query_terms"])
    assert len(result["query_terms"]) == len(set(result["query_terms"]))
    assert result["total_matches"] == total
    assert result["covered_matches"] == covered
    assert result["omitted_matches"] == total - covered - len(expected)
    assert [match["quote"] for match in result["matches"]] == [paragraphs[i] for i in expected]
    for match in result["matches"]:
        assert {key: match[key] for key in ("path", "char_start", "char_end", "quote")} == span(match["quote"])
        assert paper.read_text(encoding="utf-8")[match["char_start"]:match["char_end"]] == match["quote"]
        assert match["search_score"] > 0
    if result["matches"]:
        prepared = prepare_literature_input({
            "research_question": "Which source paragraph should be read next?",
            "claims": [{"claim_id": "CONTEXT", "statement": "Reading context.",
                        "source": result["matches"][0]}],
        }, source_root)
        match = result["matches"][0]
        assert prepared["claims"][0]["verbatim_quote"] == match["quote"]
        assert prepared["claims"][0]["source_locator"] == {
            key: match[key] for key in ("path", "char_start", "char_end")
        }
    assert context.search_claim_context(
        claim, source_root, query, limit=1, exclude_spans=exclusions,
    ) == result
    assert {path: path.read_bytes() for path in (paper, other)} == before
