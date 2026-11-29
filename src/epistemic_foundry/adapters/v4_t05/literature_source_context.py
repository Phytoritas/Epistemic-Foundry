"""Read complete matching paragraphs from a saved claim's known source paper."""

from __future__ import annotations

import argparse
from collections import Counter
import json
import math
from pathlib import Path
import re
from typing import Any, Iterable, Iterator, Mapping
import unicodedata


def _match_text(text: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def _paragraph_spans(text: str) -> Iterator[tuple[int, int]]:
    start = None
    end = offset = 0
    for line in text.splitlines(keepends=True):
        if line.strip():
            if start is None:
                start = offset
            end = offset + len(line.rstrip("\r\n"))
        elif start is not None:
            yield start, end
            start = None
        offset += len(line)
    if start is not None:
        yield start, end


def read_claim_context(
    claim: Mapping[str, Any], source_root: Path, query: str, limit: int = 8,
) -> dict[str, Any]:
    """Search a known claim's paper and return complete matching paragraphs."""
    needle = _match_text(query)
    if not needle:
        raise ValueError("query must be a nonblank literal phrase")
    if type(limit) is not int or limit <= 0:
        raise ValueError("limit must be a positive integer")
    claim_id = claim.get("claim_id")
    locator = claim.get("source_locator")
    source_name = locator.get("path") if isinstance(locator, Mapping) else None
    if not isinstance(source_name, str) or not source_name.strip():
        raise ValueError(f"{claim_id}: source_locator.path is required")
    root = source_root.resolve(strict=True)
    if not root.is_dir():
        raise ValueError("source_root must be a directory")
    path = (root / source_name).resolve()
    if not path.is_relative_to(root):
        raise ValueError(f"{claim_id}: source must be inside source_root")
    # Use the same decoded-text offsets and newlines as prepare_literature_input.
    text = path.read_text(encoding="utf-8")
    matches = []
    total = 0
    for start, end in _paragraph_spans(text):
        quote = text[start:end]
        if needle in _match_text(quote):
            total += 1
            if len(matches) < limit:
                matches.append({
                    "path": source_name, "char_start": start, "char_end": end,
                    "quote": quote,
                })
    return {"matches": matches, "total_matches": total,
            "omitted_matches": total - len(matches)}


_SEARCH_STOPWORDS = frozenset("""
a an and are as at be been being by can could did do does for from had has have
how if in into is it its may of on or our should than that the their them these
they this those to was were what when where which while who will with would
we you your fig figs figure figures table tables
""".split())


def _search_tokens(text: str) -> list[str]:
    """Normalize lexical typography only; never change returned source text."""
    text = unicodedata.normalize("NFKC", text).casefold().translate(
        str.maketrans({mark: "-" for mark in "−‐‑‒–—"})
    )
    text = re.sub(
        r"\\(?:mathrm|textrm|textsuperscript|text|mathit|mathbf|mathsf|operatorname)\b\s*",
        "", text,
    )
    # Preserve subscripts such as g_{s} as lexical gs, and H^{+} as H+.
    text = re.sub(r"_\s*\{\s*([a-z0-9]+)\s*\}", r"\1", text)
    text = re.sub(r"_([a-z0-9]+)", r"\1", text)
    text = text.translate(str.maketrans("", "", "{}^$"))
    text = re.sub(r"\b(h|k|cl)\s*([+-])", r"\1\2", text)
    tokens = []
    for token in re.findall(r"\b(?:h|k|cl)[+-]|[^\W_]+(?:-[^\W_]+)*", text):
        # Hyphenated prose can also be spaced; retain numbered identifiers.
        if not token.endswith("-") and not any(char.isdigit() for char in token):
            tokens.extend(token.split("-"))
        else:
            tokens.append(token)
    return tokens


def search_claim_context(
    claim: Mapping[str, Any], source_root: Path, query: str, limit: int = 3, *,
    exclude_spans: Iterable[Mapping[str, Any]] = (),
) -> dict[str, Any]:
    """Rank a known paper's paragraphs by lexical coverage and BM25 term weights.

    Exact token phrases rank first. Other candidates need at least one third
    of the distinct informative query terms (at least two for multi-term
    queries). Scores are retrieval hints, never scientific relevance judgments.
    Only source-validated spans covering a whole paragraph exclude it. Totals
    include covered matches; omitted_matches counts unread matches beyond limit.
    """
    if not isinstance(query, str) or not query.strip():
        raise ValueError("query must be a nonblank search phrase")
    if type(limit) is not int or limit <= 0:
        raise ValueError("limit must be a positive integer")
    claim_id = claim.get("claim_id")
    locator = claim.get("source_locator")
    source_name = locator.get("path") if isinstance(locator, Mapping) else None
    if not isinstance(source_name, str) or not source_name.strip():
        raise ValueError(f"{claim_id}: source_locator.path is required")
    root = source_root.resolve(strict=True)
    if not root.is_dir():
        raise ValueError("source_root must be a directory")
    path = (root / source_name).resolve()
    if not path.is_relative_to(root):
        raise ValueError(f"{claim_id}: source must be inside source_root")
    # The existing source-card handoff uses UTF-8 with universal newlines.
    text = path.read_text(encoding="utf-8")
    query_tokens = _search_tokens(query)
    query_terms = list(dict.fromkeys(
        term for term in query_tokens if len(term) > 1 and term not in _SEARCH_STOPWORDS
    ))
    result = {"matches": [], "total_matches": 0, "omitted_matches": 0,
              "search_method": "ranked_terms", "query_terms": query_terms,
              "covered_matches": 0}
    if not query_terms:
        return result

    covered = []
    for span in exclude_spans:
        span_path = span.get("path")
        if not isinstance(span_path, str) or (root / span_path).resolve() != path:
            continue
        start, end, quote = span.get("char_start"), span.get("char_end"), span.get("quote")
        if (type(start) is int and type(end) is int and 0 <= start < end <= len(text)
                and isinstance(quote, str) and text[start:end] == quote):
            covered.append((start, end))

    paragraphs = []
    frequencies: Counter[str] = Counter()
    for start, end in _paragraph_spans(text):
        tokens = _search_tokens(text[start:end])
        terms = Counter(term for term in tokens
                        if len(term) > 1 and term not in _SEARCH_STOPWORDS)
        frequencies.update(terms.keys())
        paragraphs.append((start, end, tokens, terms))
    if not paragraphs:
        return result
    weights = {term: math.log(1 + (len(paragraphs) - frequencies[term] + 0.5)
                              / (frequencies[term] + 0.5)) for term in query_terms}
    total_weight = sum(weights.values())
    average_length = max(1.0, sum(sum(terms.values()) for _, _, _, terms in paragraphs)
                         / len(paragraphs))
    required_terms = min(len(query_terms), max(2, math.ceil(len(query_terms) / 3)))
    phrase = " " + " ".join(query_tokens) + " "
    ranked = []
    for start, end, tokens, terms in paragraphs:
        shared = [term for term in query_terms if terms[term]]
        exact = phrase in " " + " ".join(tokens) + " "
        if not exact and len(shared) < required_terms:
            continue
        result["total_matches"] += 1
        if any(old_start <= start and end <= old_end for old_start, old_end in covered):
            result["covered_matches"] += 1
            continue
        coverage = sum(weights[term] for term in shared) / total_weight
        length_penalty = 1.2 * (0.25 + 0.75 * sum(terms.values()) / average_length)
        score = coverage * sum(weights[term] * terms[term] * 2.2
                               / (terms[term] + length_penalty) for term in shared)
        # BM25 is bounded by 2.2 * total_weight, so exact phrases always lead.
        if exact:
            score += 2.2 * total_weight + 1
        ranked.append({"path": source_name, "char_start": start, "char_end": end,
                       "quote": text[start:end], "search_score": score})
    ranked.sort(key=lambda match: (-match["search_score"], match["char_start"]))
    result["matches"] = ranked[:limit]
    result["omitted_matches"] = len(ranked) - len(result["matches"])
    return result


def read_source_context(
    from_run: Path, source_root: Path, claim_id: str, query: str, limit: int = 8,
) -> dict[str, Any]:
    """Search only the named current claim's paper without changing saved evidence."""
    state = json.loads(from_run.read_text(encoding="utf-8"))
    try:
        claims = state["configuration"]["public_evidence"]["claims"]
    except (KeyError, TypeError) as error:
        raise ValueError("saved run requires configuration.public_evidence.claims") from error
    if not isinstance(claims, list):
        raise ValueError("saved run requires configuration.public_evidence.claims as a list")
    claim = next((item for item in claims
                  if isinstance(item, dict) and item.get("claim_id") == claim_id), None)
    if claim is None:
        raise ValueError(f"unknown claim_id in current saved evidence: {claim_id}")
    return read_claim_context(claim, source_root, query, limit)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from-run", required=True, type=Path)
    parser.add_argument("--source-root", required=True, type=Path)
    parser.add_argument("--claim-id", required=True)
    parser.add_argument("--query", required=True, help="One literal phrase to match")
    parser.add_argument("--limit", type=int, default=8)
    args = parser.parse_args(argv)
    try:
        result = read_source_context(
            args.from_run, args.source_root, args.claim_id, args.query, args.limit,
        )
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
