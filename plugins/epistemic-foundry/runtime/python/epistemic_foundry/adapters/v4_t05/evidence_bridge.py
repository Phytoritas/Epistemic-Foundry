"""Read-only ``paper-curation`` evidence_v2 projection for T05.

The bridge deliberately performs only deterministic work.  It verifies the
source and quote hashes carried by evidence_v2 and projects anchors to the
canonical :class:`SourceSpan` contract.  Free-form claim text remains a typed
claim candidate unless a caller supplies every semantic field needed for a
canonical ``ClaimCard``.  Missing fields remain unresolved; this bridge never
guesses a subject, relation, object, scope, method, or quantitative value.

File access is dependency injected as exact bytes.  The installed Node shell
therefore remains responsible for workspace-relative path confinement while
this module remains replayable and cannot mutate the research workspace.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

import hashlib
import json
from copy import deepcopy
from typing import Any, Mapping

from ...contracts import ContractViolation, validate_artifact
from ...domain.evolution_hashing import canonical_json, hash_excluding
from ...domain.hashing import hash_excluding as contract_hash_excluding
from ...domain.hashing import is_schema_digest, sha256_hex
from ...domain.status import WorkClass
from ...retrieval.search_state import (
    CANONICAL_LANES,
    MANDATORY_LANES,
    RECEIPT_KIND_SENTINEL,
    SENTINEL_NOT_APPLICABLE,
)
from .execution_target_contract import (
    validate_protected_source_bindings,
    validate_source_execution_request,
)

LANES = MANDATORY_LANES
SEARCH_LANES = CANONICAL_LANES
LANE_STATES = frozenset(
    {WireToken.UNSEARCHED.value, WireToken.SEARCHED_NONE.value, WireToken.SEARCHED_WITH_RESULTS.value}
)
CLAIM_CARD_SEMANTIC_FIELDS = frozenset(
    {
        "version",
        "verbatim_text",
        "claim_type",
        "author_stance",
        "subject",
        "relation",
        "object",
        "direction",
        "scope",
        "method_ids",
        "dataset_family_id",
        "quantitative",
        "hedging_level",
        "evidence_layer",
        WireToken.LOWER_EXTRACTION_CONFIDENCE.value,
        "provenance",
        "claim_status",
        "construct_ids",
        "integrity_flags",
        "lifecycle_event_ids",
        "supersedes_claim_id",
    }
)
SEMANTIC_UNITS = frozenset(
    {
        WireToken.LOWER_TITLE.value,
        WireToken.LOWER_ABSTRACT.value,
        WireToken.LOWER_INTRODUCTION.value,
        WireToken.LOWER_METHODS.value,
        WireToken.LOWER_RESULTS.value,
        WireToken.LOWER_DISCUSSION.value,
        WireToken.LOWER_CONCLUSION.value,
        WireToken.LOWER_FIGURE_CAPTION.value,
        WireToken.LOWER_TABLE_CAPTION.value,
        WireToken.LOWER_TABLE_CELL.value,
        WireToken.LOWER_EQUATION.value,
        WireToken.LOWER_FOOTNOTE.value,
        WireToken.LOWER_REFERENCE.value,
        "other",
    }
)


class EvidenceProjectionError(ValueError):
    """The supplied research brief or evidence_v2 bytes are not closed."""


def _content_id(prefix: str, value: object) -> str:
    return f"{prefix}-{sha256_hex(canonical_json(value))[len('sha256:'):]}"


def _supporting_descriptor(
    *,
    artifact_id: str,
    artifact_type: str,
    document: Mapping[str, Any],
    schema_name: str | None,
) -> dict[str, Any]:
    value = deepcopy(dict(document))
    content_hash = sha256_hex(canonical_json(value))
    return {
        "artifact_id": artifact_id,
        "artifact_type": artifact_type,
        "schema_name": schema_name,
        "content_hash": content_hash,
        "document": value,
    }


def _paper_curation_import_artifacts(
    *,
    brief_id: str,
    insight_id: str,
    research_question: str,
    corpus_hash: str,
    source_document_ids: list[str],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Create resolvable receipts for a read-only import, not a fake search.

    ``paper-curation`` already performed its own curation.  Foundry therefore
    records all eleven live retrieval lanes as truthful ``UNSEARCHED`` sentinels
    and keeps the five source evidence lanes in the Evidence Graph.  The fixed
    epoch is explicitly a missing event-time sentinel for these content-derived
    projection records; D03 records the actual setup time in its ArtifactManifest.
    """

    sentinel_time = "1970-01-01T00:00:00Z"
    import_scope = f"paper-curation:{brief_id}:live-retrieval-not-run"
    manifest_body = {
        "artifact_type": "paper_curation_import_manifest",
        "brief_id": brief_id,
        "insight_id": insight_id,
        "research_question_hash": sha256_hex(research_question.encode("utf-8")),
        "corpus_snapshot_hash": corpus_hash,
        "source_document_ids": sorted(source_document_ids),
        "source_system": "paper-curation/evidence_v2",
        "import_mode": "READ_ONLY_PROJECTION",
        "live_retrieval_performed": False,
        "event_time_status": "UNAVAILABLE",
    }
    manifest = {
        "manifest_id": _content_id("PCRIM", manifest_body),
        **manifest_body,
        "manifest_hash": "",
    }
    manifest["manifest_hash"] = hash_excluding(manifest, "manifest_hash")

    plan_body = {
        "artifact_type": "paper_curation_import_search_plan",
        "brief_id": brief_id,
        "run_id": _content_id("PCRR", {"brief_id": brief_id, "corpus": corpus_hash}),
        "corpus_snapshot_hash": corpus_hash,
        "work_class": "E0_IMPORT_ONLY",
        "lane_dispositions": {
            lane: SENTINEL_NOT_APPLICABLE for lane in SEARCH_LANES
        },
        "searched_sources": [],
        "unsearched_sources": [import_scope],
        "decision_evidence_ids": [manifest["manifest_id"]],
        "live_retrieval_performed": False,
    }
    plan = {
        "query_plan_id": _content_id("QPI", plan_body),
        **plan_body,
        "plan_hash": "",
    }
    plan["plan_hash"] = hash_excluding(plan, "plan_hash")

    receipts: list[dict[str, Any]] = []
    for lane in SEARCH_LANES:
        body = {
            "run_id": plan["run_id"],
            "query_plan_id": plan["query_plan_id"],
            "plan_hash": plan["plan_hash"],
            "lane": lane,
            "receipt_kind": RECEIPT_KIND_SENTINEL,
            "sentinel_reason": SENTINEL_NOT_APPLICABLE,
            "lane_decision_evidence_ids": [manifest["manifest_id"]],
            "query_text": None,
            "query_hash": None,
            "scope_filter": None,
            "corpus_snapshot_hash": None,
            "index_versions": None,
            "result_ids": None,
            "result_count": None,
            "excluded_count": None,
            "stop_reason": None,
            "search_state": WireToken.UNSEARCHED.value,
            "recall_proxy": None,
            "errors": [],
            "started_at": None,
            "finished_at": None,
        }
        receipt = {
            "receipt_id": _content_id("SLR", body),
            **body,
            "receipt_hash": "",
        }
        receipt["receipt_hash"] = hash_excluding(receipt, "receipt_hash")
        validate_artifact("search-lane-receipt", receipt)
        receipts.append(receipt)

    reconciliations = [
        {
            "lane": receipt["lane"],
            "selected": False,
            "plan_disposition": SENTINEL_NOT_APPLICABLE,
            "receipt_ids": [receipt["receipt_id"]],
            "receipt_states": [WireToken.UNSEARCHED.value],
            "reconciled_state": WireToken.UNSEARCHED.value,
            "executed_scope_ids": [],
            "unsearched_scope_ids": [import_scope],
        }
        for receipt in receipts
    ]
    certificate_body = {
        "run_id": plan["run_id"],
        "subject_ref": insight_id,
        "query_plan_id": plan["query_plan_id"],
        "plan_hash": plan["plan_hash"],
        "work_class": WorkClass.E0.value,
        "required_lanes": [],
        "lane_receipt_ids": [receipt["receipt_id"] for receipt in receipts],
        "lane_reconciliations": reconciliations,
        "completed_lanes": [],
        "partial_lanes": [],
        "blocked_lanes": [],
        "failed_lanes": [],
        "unsearched_lanes": list(SEARCH_LANES),
        "searched_scope": [],
        "unsearched_scope": [import_scope],
        "completion_state": WireToken.NOT_REQUIRED.value,
        "absence_claim_ceiling": WireToken.NONE.value,
        "novelty_claim_ceiling": WireToken.NOT_ASSESSED.value,
        "known_failures": [],
        "generated_at": sentinel_time,
    }
    certificate = {
        "certificate_id": _content_id("SCC", certificate_body),
        **certificate_body,
        "certificate_hash": "",
    }
    certificate["certificate_hash"] = hash_excluding(
        certificate, "certificate_hash"
    )
    validate_artifact("search-completeness-certificate", certificate)

    bias_body = {
        "subject_id": insight_id,
        "risks": [],
        "overall_residual_risk": "unknown",
        "created_at": sentinel_time,
    }
    bias_register = {
        "register_id": _content_id("BRR", bias_body),
        **bias_body,
        "register_hash": "",
    }
    bias_register["register_hash"] = hash_excluding(
        bias_register, "register_hash"
    )
    validate_artifact("bias-risk-register", bias_register)

    run_body = {
        "artifact_type": "paper_curation_import_run",
        "retrieval_run_id": plan["run_id"],
        "manifest_id": manifest["manifest_id"],
        "query_plan_id": plan["query_plan_id"],
        "lane_receipt_ids": [receipt["receipt_id"] for receipt in receipts],
        "bias_risk_register_id": bias_register["register_id"],
        "completeness_certificate_id": certificate["certificate_id"],
        "completeness_certificate_hash": certificate["certificate_hash"],
        "coverage_state": WireToken.NOT_STARTED.value,
        "live_retrieval_performed": False,
        "event_time_status": "UNAVAILABLE",
    }
    import_run = {**run_body, "run_hash": ""}
    import_run["run_hash"] = hash_excluding(import_run, "run_hash")

    supporting = [
        _supporting_descriptor(
            artifact_id=manifest["manifest_id"],
            artifact_type="paper_curation_import_manifest",
            document=manifest,
            schema_name=None,
        ),
        _supporting_descriptor(
            artifact_id=plan["query_plan_id"],
            artifact_type="paper_curation_import_search_plan",
            document=plan,
            schema_name=None,
        ),
        *[
            _supporting_descriptor(
                artifact_id=receipt["receipt_id"],
                artifact_type="search_lane_receipt",
                document=receipt,
                schema_name="search-lane-receipt",
            )
            for receipt in receipts
        ],
        _supporting_descriptor(
            artifact_id=certificate["certificate_id"],
            artifact_type="search_completeness_certificate",
            document=certificate,
            schema_name="search-completeness-certificate",
        ),
        _supporting_descriptor(
            artifact_id=bias_register["register_id"],
            artifact_type="bias_risk_register",
            document=bias_register,
            schema_name="bias-risk-register",
        ),
        _supporting_descriptor(
            artifact_id=import_run["retrieval_run_id"],
            artifact_type="paper_curation_import_run",
            document=import_run,
            schema_name=None,
        ),
    ]
    bindings = {
        "retrieval_manifest_id": manifest["manifest_id"],
        "retrieval_run_id": import_run["retrieval_run_id"],
        "search_lane_receipt_ids": [
            receipt["receipt_id"] for receipt in receipts
        ],
        "bias_risk_register_id": bias_register["register_id"],
        "completeness_certificate_hash": certificate["certificate_hash"],
    }
    return bindings, supporting


def _plain(value: object, label: str) -> dict[str, Any]:
    if type(value) is not dict:
        raise EvidenceProjectionError(f"{label} must be a plain object")
    return value


def _text(value: object, label: str) -> str:
    if type(value) is not str or not value:
        raise EvidenceProjectionError(f"{label} must be a non-empty string")
    return value


def _parse(raw: bytes, label: str) -> dict[str, Any]:
    if type(raw) is not bytes or not raw:
        raise EvidenceProjectionError(f"{label} must be non-empty exact bytes")
    try:
        value = json.loads(raw.decode("utf-8", errors=WireToken.LOWER_STRICT.value))
    except (UnicodeDecodeError, ValueError) as error:
        raise EvidenceProjectionError(f"{label} is not UTF-8 JSON") from error
    return _plain(value, label)


def _raw_sha256(raw: bytes) -> str:
    """Return evidence_v2's unprefixed SHA-256 representation."""
    return hashlib.sha256(raw).hexdigest()


def _declared_sha256(value: object, label: str) -> str:
    digest = _text(value, label)
    if digest.startswith("sha256:"):
        digest = digest[7:]
    if len(digest) != 64 or any(character not in "0123456789abcdef" for character in digest):
        raise EvidenceProjectionError(f"{label} must be a lowercase SHA-256 digest")
    return digest


def _paper_curation_source_text(source_bytes: bytes, paper_slug: str) -> str:
    """Reproduce paper-curation's text hash/offset representation.

    ``Path.read_text(encoding="utf-8-sig")`` strips an optional BOM and Python's
    universal-newline reader maps CRLF/CR to LF before evidence_v2 hashes and
    character offsets are computed.  Replaying that normalization is necessary
    on Windows while the original bytes remain untouched and separately hashed.
    """
    try:
        decoded = source_bytes.decode("utf-8-sig", errors=WireToken.LOWER_STRICT.value)
    except UnicodeDecodeError as error:
        raise EvidenceProjectionError(
            f"source text for {paper_slug} is not UTF-8"
        ) from error
    return decoded.replace("\r\n", "\n").replace("\r", "\n")


def _legacy_utf16_low_code_unit_projection(value: str) -> str | None:
    """Replay one historical paper-curation Unicode representation.

    Some existing ``evidence_v2`` files were hashed and character-anchored
    after supplementary-plane Unicode characters had been reduced to their
    low UTF-16 code unit.  The source files now preserve the correct Unicode.
    This projection is therefore accepted only when it reproduces the exact
    source hash declared by the immutable evidence file; it is never used as
    a best-effort repair.
    """
    projected: list[str] = []
    changed = False
    for character in value:
        codepoint = ord(character)
        if codepoint <= 0xFFFF:
            projected.append(character)
            continue
        low_code_unit = codepoint & 0xFFFF
        if low_code_unit == 0 or 0xD800 <= low_code_unit <= 0xDFFF:
            return None
        projected.append(chr(low_code_unit))
        changed = True
    return "".join(projected) if changed else None


def _source_text_for_declared_hash(
    *,
    source_bytes: bytes,
    paper_slug: str,
    declared_source_hash: str,
) -> tuple[str, str]:
    canonical_text = _paper_curation_source_text(source_bytes, paper_slug)
    canonical_hash = _raw_sha256(canonical_text.encode("utf-8"))
    if canonical_hash == declared_source_hash:
        return canonical_text, "canonical_unicode"

    legacy_text = _legacy_utf16_low_code_unit_projection(canonical_text)
    if (
        legacy_text is not None
        and _raw_sha256(legacy_text.encode("utf-8")) == declared_source_hash
    ):
        return legacy_text, "legacy_utf16_low_code_unit_projection"

    raise EvidenceProjectionError(
        f"source hash mismatch for {paper_slug}: "
        f"{declared_source_hash} != {canonical_hash}"
    )


def _semantic_unit(section: object, evidence_kind: object) -> str:
    section_text = str(section or "").strip().lower().replace(" ", "_")
    if section_text in SEMANTIC_UNITS:
        return section_text
    kind = str(evidence_kind or "").lower()
    if "figure" in kind:
        return WireToken.LOWER_FIGURE_CAPTION.value
    if "table" in kind:
        return WireToken.LOWER_TABLE_CAPTION.value
    return "other"


def _span_id(
    paper_slug: str,
    source_hash: str,
    anchor_id: str,
    quote_hash: str,
) -> str:
    digest = hashlib.sha256(
        f"{paper_slug}\0{source_hash}\0{anchor_id}\0{quote_hash}".encode("utf-8")
    ).hexdigest()
    return f"SS-{digest}"


def _canonical_claim_id(paper_slug: str, source_claim_id: str) -> str:
    digest = hashlib.sha256(
        f"{paper_slug}\0{source_claim_id}".encode("utf-8")
    ).hexdigest()
    return f"CLM-{digest}"


def _normalize_lane_assignments(value: object) -> dict[str, dict[str, Any]]:
    supplied = _plain(value, "lane_assignments")
    unknown = sorted(set(supplied) - set(LANES))
    missing = [lane for lane in LANES if lane not in supplied]
    if unknown or missing:
        raise EvidenceProjectionError(
            f"lane_assignments must name exactly {list(LANES)}"
        )
    result: dict[str, dict[str, Any]] = {}
    for lane in LANES:
        entry = _plain(supplied[lane], f"lane_assignments.{lane}")
        state = _text(entry.get("state"), f"lane_assignments.{lane}.state")
        if state not in LANE_STATES:
            raise EvidenceProjectionError(
                f"lane_assignments.{lane}.state must preserve an exact searched state"
            )
        claim_ids = entry.get("claim_ids", [])
        if type(claim_ids) is not list or any(
            type(item) is not str or not item for item in claim_ids
        ):
            raise EvidenceProjectionError(
                f"lane_assignments.{lane}.claim_ids must be a string list"
            )
        if len(claim_ids) != len(set(claim_ids)):
            raise EvidenceProjectionError(
                f"lane_assignments.{lane}.claim_ids must be unique"
            )
        if state in {WireToken.UNSEARCHED.value, WireToken.SEARCHED_NONE.value} and claim_ids:
            raise EvidenceProjectionError(
                f"lane_assignments.{lane} cannot contain claims in state {state}"
            )
        if state == WireToken.SEARCHED_WITH_RESULTS.value and not claim_ids:
            raise EvidenceProjectionError(
                f"lane_assignments.{lane} must contain claims when SEARCHED_WITH_RESULTS"
            )
        result[lane] = {"state": state, "claim_ids": sorted(claim_ids)}
    return result


def _claim_source_locator(span: Mapping[str, Any]) -> dict[str, Any]:
    """Project only source-bound ClaimCard fields from a verified SourceSpan."""
    return {
        "paper_version_id": span["paper_version_id"],
        "page": span["page"],
        "section": span["section"],
        "bbox": span["bbox"],
        "coordinate_system": span["coordinate_system"],
        "char_start": span["char_start"],
        "char_end": span["char_end"],
        "passage_hash": span["text_hash"],
    }


def _materialize_claim_card(
    *,
    paper: Mapping[str, Any],
    candidate: Mapping[str, Any],
    normalization: object,
) -> tuple[dict[str, Any] | None, list[str], list[str]]:
    """Return a canonical card or typed reasons why normalization was refused.

    The caller owns every semantic and workflow field.  The bridge contributes
    only identities and locators that are already established by verified
    source bytes.  Schema failures stay attached to the unresolved candidate
    rather than causing the source evidence to disappear.
    """
    if type(normalization) is not dict:
        return None, ["SEMANTIC_NORMALIZATION_NOT_OBJECT"], []
    supplied_fields = set(normalization)
    missing = sorted(CLAIM_CARD_SEMANTIC_FIELDS - supplied_fields)
    extra = sorted(supplied_fields - CLAIM_CARD_SEMANTIC_FIELDS)
    reason_codes: list[str] = []
    details: list[str] = []
    if missing:
        reason_codes.append("SEMANTIC_FIELDS_MISSING")
        details.append(f"missing semantic fields: {missing}")
    if extra:
        reason_codes.append("SEMANTIC_FIELDS_UNRECOGNIZED")
        details.append(f"unrecognized semantic fields: {extra}")
    if reason_codes:
        return None, reason_codes, details
    if normalization.get("claim_status") != WireToken.LOWER_CANDIDATE.value:
        return (
            None,
            ["SEMANTIC_NORMALIZATION_CANNOT_PROMOTE"],
            ["claim_status must be candidate at evidence projection"],
        )
    if normalization.get("verbatim_text") != candidate["text"]:
        return (
            None,
            ["SEMANTIC_NORMALIZATION_VERBATIM_MISMATCH"],
            ["verbatim_text must exactly equal the verified evidence_v2 claim text"],
        )

    span_by_id = {
        span["span_id"]: span for span in paper["source_spans"]
    }
    source_span_ids = candidate["source_span_ids"]
    if not source_span_ids:
        return (
            None,
            ["SOURCE_SPAN_REQUIRED"],
            ["a canonical ClaimCard requires at least one verified SourceSpan"],
        )
    try:
        semantic_fields = json.loads(canonical_json(normalization))
    except (TypeError, ValueError) as error:
        return None, ["SEMANTIC_NORMALIZATION_NOT_CANONICAL"], [str(error)]
    semantic_fields["verbatim_text"] = candidate["text"]
    card = {
        "claim_id": candidate["canonical_claim_id"],
        "paper_id": paper["paper_slug"],
        "paper_version_id": paper["paper_version_id"],
        "source_spans": [
            _claim_source_locator(span_by_id[span_id])
            for span_id in source_span_ids
        ],
        "source_span_ids": list(source_span_ids),
        **semantic_fields,
    }
    try:
        validate_artifact("claim-card", card)
    except ContractViolation as error:
        return None, ["SEMANTIC_NORMALIZATION_SCHEMA_INVALID"], list(error.errors)
    return card, [], []


def _project_one(
    *,
    entry: Mapping[str, Any],
    evidence_bytes: bytes,
    source_bytes: bytes,
) -> dict[str, Any]:
    evidence = _parse(evidence_bytes, "evidence_v2")
    if type(source_bytes) is not bytes or not source_bytes:
        raise EvidenceProjectionError("source input must be non-empty exact bytes")
    if evidence.get("schema_version") != 2 or evidence.get("artifact_type") != "paper_evidence":
        raise EvidenceProjectionError("evidence input is not evidence_v2 paper_evidence")
    observed_evidence_hash = _raw_sha256(evidence_bytes)
    expected_evidence_hash = entry.get("evidence_v2_sha256")
    if expected_evidence_hash is not None and _declared_sha256(
        expected_evidence_hash,
        "evidence_v2_sha256",
    ) != observed_evidence_hash:
        raise EvidenceProjectionError("evidence_v2 hash mismatch")
    paper_slug = _text(evidence.get("paper_slug"), "evidence_v2.paper_slug")
    source = _plain(evidence.get("source"), "evidence_v2.source")
    source_kind = _text(source.get("kind"), "evidence_v2.source.kind")
    declared_source_hash = _declared_sha256(
        source.get("sha256"),
        "evidence_v2.source.sha256",
    )
    source_text, text_representation = _source_text_for_declared_hash(
        source_bytes=source_bytes,
        paper_slug=paper_slug,
        declared_source_hash=declared_source_hash,
    )
    anchors_value = evidence.get("anchors")
    claims_value = evidence.get("claims")
    if type(anchors_value) is not list or type(claims_value) is not list:
        raise EvidenceProjectionError("evidence_v2 anchors and claims must be lists")

    spans: list[dict[str, Any]] = []
    anchor_to_span: dict[str, str] = {}
    anchor_bindings: list[dict[str, str]] = []
    for index, candidate in enumerate(anchors_value):
        anchor = _plain(candidate, f"anchors[{index}]")
        anchor_id = _text(anchor.get("anchor_id"), f"anchors[{index}].anchor_id")
        if anchor.get("paper_slug") != paper_slug:
            raise EvidenceProjectionError(
                f"anchor {anchor_id} belongs to a different paper"
            )
        if anchor.get("source_kind") != source_kind:
            raise EvidenceProjectionError(
                f"anchor {anchor_id} source kind does not match evidence_v2"
            )
        quote = _text(anchor.get("quote"), f"anchors[{index}].quote")
        start = anchor.get("char_start")
        end = anchor.get("char_end")
        if (
            type(start) is not int
            or type(end) is not int
            or start < 0
            or end <= start
            or end > len(source_text)
        ):
            raise EvidenceProjectionError(f"anchor {anchor_id} has invalid character positions")
        observed_quote = source_text[start:end]
        if observed_quote != quote:
            raise EvidenceProjectionError(f"anchor {anchor_id} quote does not match source bytes")
        quote_hash = _raw_sha256(quote.encode("utf-8"))
        if _declared_sha256(
            anchor.get("quote_sha256"),
            f"anchor {anchor_id} quote_sha256",
        ) != quote_hash:
            raise EvidenceProjectionError(f"anchor {anchor_id} quote hash mismatch")
        if _declared_sha256(
            anchor.get("source_sha256"),
            f"anchor {anchor_id} source_sha256",
        ) != declared_source_hash:
            raise EvidenceProjectionError(f"anchor {anchor_id} source hash mismatch")
        page = anchor.get("page_start")
        page_end = anchor.get("page_end")
        if page is not None and (type(page) is not int or page < 1):
            raise EvidenceProjectionError(f"anchor {anchor_id} page is invalid")
        if page_end is not None and (type(page_end) is not int or page_end < 1):
            raise EvidenceProjectionError(f"anchor {anchor_id} page_end is invalid")
        if page != page_end:
            raise EvidenceProjectionError(
                f"anchor {anchor_id} must resolve to one page or no page"
            )
        paragraph_index = anchor.get("paragraph_index")
        if type(paragraph_index) is not int or paragraph_index < 0:
            raise EvidenceProjectionError(
                f"anchor {anchor_id} paragraph_index is invalid"
            )
        _text(anchor.get("locator_quality"), f"anchor {anchor_id} locator_quality")
        span_id = _span_id(
            paper_slug,
            declared_source_hash,
            anchor_id,
            quote_hash,
        )
        span = {
            "span_id": span_id,
            "document_id": paper_slug,
            "paper_version_id": f"PV-{declared_source_hash}",
            "page": page,
            "section": anchor.get("section") if isinstance(anchor.get("section"), str) else None,
            "semantic_unit": _semantic_unit(
                anchor.get("section"), anchor.get("evidence_kind")
            ),
            "bbox": None,
            "char_start": start,
            "char_end": end,
            "verbatim_text": quote,
            "text_hash": f"sha256:{quote_hash}",
            "parser_name": "paper-curation-evidence-v2",
            "parser_version": "2",
            "coordinate_system": WireToken.LOWER_NOT_AVAILABLE.value,
            "reconciliation_status": WireToken.LOWER_SINGLE_PARSER.value,
            "provenance_manifest_id": f"PROV-EV2-{declared_source_hash}",
        }
        try:
            validate_artifact("source-span", span)
        except ContractViolation as error:
            raise EvidenceProjectionError(
                f"anchor {anchor_id} cannot form a canonical SourceSpan: {error}"
            ) from error
        if anchor_id in anchor_to_span:
            raise EvidenceProjectionError(f"duplicate anchor_id {anchor_id}")
        anchor_to_span[anchor_id] = span_id
        anchor_bindings.append(
            {
                "anchor_id": anchor_id,
                "span_id": span_id,
                "quote_hash": f"sha256:{quote_hash}",
            }
        )
        spans.append(span)

    claim_candidates: list[dict[str, Any]] = []
    claim_ids: set[str] = set()
    for index, candidate in enumerate(claims_value):
        claim = _plain(candidate, f"claims[{index}]")
        claim_id = _text(claim.get("claim_id"), f"claims[{index}].claim_id")
        text = _text(claim.get("text"), f"claims[{index}].text")
        if claim_id in claim_ids:
            raise EvidenceProjectionError(f"duplicate claim_id {claim_id}")
        claim_ids.add(claim_id)
        anchor_ids_by_role: dict[str, list[str]] = {}
        for key in ("supporting_anchor_ids", "counter_anchor_ids"):
            values = claim.get(key, [])
            if type(values) is not list or any(
                type(item) is not str or not item for item in values
            ):
                raise EvidenceProjectionError(
                    f"claim {claim_id} {key} must be a non-empty string list"
                )
            if len(values) != len(set(values)):
                raise EvidenceProjectionError(
                    f"claim {claim_id} {key} must contain unique anchor IDs"
                )
            anchor_ids_by_role[key] = values
        evidence_anchor_ids = [
            anchor_id
            for values in anchor_ids_by_role.values()
            for anchor_id in values
        ]
        missing_anchors = sorted(set(evidence_anchor_ids) - set(anchor_to_span))
        if missing_anchors:
            raise EvidenceProjectionError(
                f"claim {claim_id} refers to unknown anchors {missing_anchors}"
            )
        claim_candidates.append(
            {
                "claim_id": claim_id,
                "source_claim_id": claim_id,
                "canonical_claim_id": _canonical_claim_id(paper_slug, claim_id),
                "text": text,
                "claim_type": claim.get("claim_type"),
                "epistemic_status": claim.get("epistemic_status"),
                "supporting_source_span_ids": sorted(
                    anchor_to_span[item]
                    for item in anchor_ids_by_role["supporting_anchor_ids"]
                ),
                "counter_source_span_ids": sorted(
                    anchor_to_span[item]
                    for item in anchor_ids_by_role["counter_anchor_ids"]
                ),
                "source_span_ids": sorted(
                    {anchor_to_span[item] for item in evidence_anchor_ids}
                ),
                "claim_card_status": "OMITTED_UNRESOLVED_SEMANTICS",
                "semantic_resolution": {
                    "status": WireToken.UNRESOLVED.value,
                    "canonical_claim_id": _canonical_claim_id(paper_slug, claim_id),
                    "reason_codes": ["SEMANTIC_NORMALIZATION_NOT_SUPPLIED"],
                    "details": [],
                },
            }
        )

    lanes = _normalize_lane_assignments(entry.get("lane_assignments"))
    for lane, assignment in lanes.items():
        missing_claims = sorted(set(assignment["claim_ids"]) - claim_ids)
        if missing_claims:
            raise EvidenceProjectionError(
                f"{lane} lane refers to unknown claims {missing_claims}"
            )
    cluster_id = _text(entry.get("dependency_cluster_id"), "dependency_cluster_id")
    paper_version_id = f"PV-{declared_source_hash}"
    return {
        "paper_slug": paper_slug,
        "paper_version_id": paper_version_id,
        "source": {
            "relative_path": _text(source.get("relative_path"), "source.relative_path"),
            "sha256": declared_source_hash,
            "content_hash": f"sha256:{declared_source_hash}",
            "raw_file_content_hash": f"sha256:{_raw_sha256(source_bytes)}",
            "text_representation": text_representation,
        },
        "evidence_v2_sha256": observed_evidence_hash,
        "evidence_v2_content_hash": f"sha256:{observed_evidence_hash}",
        "evidence_v2_hash_status": (
            "DECLARED_MATCH"
            if expected_evidence_hash is not None
            else "COMPUTED_FROM_EXACT_BYTES"
        ),
        "dependency_cluster_id": cluster_id,
        "anchor_bindings": sorted(
            anchor_bindings,
            key=lambda item: item["anchor_id"],
        ),
        "source_spans": sorted(spans, key=lambda item: item["span_id"]),
        "claim_candidates": sorted(claim_candidates, key=lambda item: item["claim_id"]),
        "claim_cards": [],
        "claim_card_bindings": [],
        "lane_assignments": lanes,
    }


def _apply_semantic_normalizations(
    *,
    papers: list[dict[str, Any]],
    claim_ids: set[str],
    semantic_normalizations: object,
) -> None:
    if semantic_normalizations is None:
        normalizations: dict[str, Any] = {}
    else:
        normalizations = _plain(
            semantic_normalizations,
            "semantic_normalizations",
        )
    if any(type(claim_id) is not str or not claim_id for claim_id in normalizations):
        raise EvidenceProjectionError(
            "semantic_normalizations keys must be non-empty claim IDs"
        )
    unknown_claim_ids = sorted(set(normalizations) - claim_ids)
    if unknown_claim_ids:
        raise EvidenceProjectionError(
            "semantic_normalizations refer to unknown claims "
            f"{unknown_claim_ids}"
        )

    for paper in papers:
        claim_cards: list[dict[str, Any]] = []
        claim_card_bindings: list[dict[str, str]] = []
        for candidate in paper["claim_candidates"]:
            source_claim_id = candidate["source_claim_id"]
            if source_claim_id not in normalizations:
                continue
            card, reason_codes, details = _materialize_claim_card(
                paper=paper,
                candidate=candidate,
                normalization=normalizations[source_claim_id],
            )
            if card is None:
                candidate["semantic_resolution"] = {
                    "status": WireToken.UNRESOLVED.value,
                    "canonical_claim_id": candidate["canonical_claim_id"],
                    "reason_codes": reason_codes,
                    "details": details,
                }
                continue
            candidate["claim_card_status"] = "CANONICAL_CLAIM_CARD"
            candidate["semantic_resolution"] = {
                "status": "RESOLVED",
                "reason_codes": [],
                "details": [],
                "claim_card_id": card["claim_id"],
            }
            claim_cards.append(card)
            claim_card_bindings.append(
                {
                    "source_claim_id": candidate["source_claim_id"],
                    "claim_card_id": card["claim_id"],
                }
            )
        paper["claim_cards"] = sorted(
            claim_cards,
            key=lambda item: item["claim_id"],
        )
        paper["claim_card_bindings"] = sorted(
            claim_card_bindings,
            key=lambda item: item["source_claim_id"],
        )


def _graph_edge(
    source_node_id: str,
    target_node_id: str,
    relation: str,
    **attributes: Any,
) -> dict[str, Any]:
    body = {
        "source_node_id": source_node_id,
        "target_node_id": target_node_id,
        "relation": relation,
        **attributes,
    }
    return {
        "edge_id": f"EGE-{_raw_sha256(canonical_json(body))}",
        **body,
    }


def _build_evidence_graph(papers: list[dict[str, Any]]) -> dict[str, Any]:
    """Build the explicit public E-Graph projection without semantic inference."""
    nodes: dict[str, dict[str, Any]] = {}
    edges: list[dict[str, Any]] = []

    def add_node(node: dict[str, Any]) -> None:
        node_id = node["node_id"]
        if node_id in nodes and nodes[node_id] != node:
            raise EvidenceProjectionError(
                f"evidence graph node identity collision: {node_id}"
            )
        nodes[node_id] = node

    for paper in papers:
        paper_slug = paper["paper_slug"]
        document_node_id = f"document:{paper_slug}"
        add_node(
            {
                "node_id": document_node_id,
                "node_type": "DOCUMENT",
                "paper_slug": paper_slug,
                "paper_version_id": paper["paper_version_id"],
                "source_content_hash": paper["source"]["content_hash"],
                "evidence_v2_content_hash": paper["evidence_v2_content_hash"],
            }
        )
        cluster_id = paper["dependency_cluster_id"]
        cluster_node_id = f"dependency-cluster:{cluster_id}"
        add_node(
            {
                "node_id": cluster_node_id,
                "node_type": "DEPENDENCY_CLUSTER",
                "dependency_cluster_id": cluster_id,
            }
        )

        anchor_id_by_span = {
            binding["span_id"]: binding["anchor_id"]
            for binding in paper["anchor_bindings"]
        }
        for span in paper["source_spans"]:
            span_node_id = f"source-span:{span['span_id']}"
            add_node(
                {
                    "node_id": span_node_id,
                    "node_type": "SOURCE_SPAN",
                    "span_id": span["span_id"],
                    "source_anchor_id": anchor_id_by_span[span["span_id"]],
                    "paper_version_id": span["paper_version_id"],
                    "char_start": span["char_start"],
                    "char_end": span["char_end"],
                    "text_hash": span["text_hash"],
                }
            )
            edges.append(
                _graph_edge(
                    document_node_id,
                    span_node_id,
                    "CONTAINS_SOURCE_SPAN",
                )
            )

        cards_by_id = {
            card["claim_id"]: card for card in paper["claim_cards"]
        }
        card_id_by_source_claim_id = {
            binding["source_claim_id"]: binding["claim_card_id"]
            for binding in paper["claim_card_bindings"]
        }
        for candidate in paper["claim_candidates"]:
            source_claim_id = candidate["source_claim_id"]
            candidate_node_id = (
                f"claim-candidate:{paper_slug}:{source_claim_id}"
            )
            add_node(
                {
                    "node_id": candidate_node_id,
                    "node_type": "CLAIM_CANDIDATE",
                    "source_claim_id": source_claim_id,
                    "canonical_claim_id": candidate["canonical_claim_id"],
                    "semantic_status": candidate["semantic_resolution"]["status"],
                    "source_span_ids": candidate["source_span_ids"],
                }
            )
            for role, span_ids in (
                (WireToken.LOWER_SUPPORT.value, candidate["supporting_source_span_ids"]),
                (WireToken.LOWER_COUNTER.value, candidate["counter_source_span_ids"]),
            ):
                for span_id in span_ids:
                    edges.append(
                        _graph_edge(
                            f"source-span:{span_id}",
                            candidate_node_id,
                            "GROUNDS_CLAIM_CANDIDATE",
                            evidence_role=role,
                        )
                    )

            claim_node_id = candidate_node_id
            card_id = card_id_by_source_claim_id.get(source_claim_id)
            card = cards_by_id.get(card_id) if card_id is not None else None
            if card is not None:
                claim_node_id = f"claim-card:{card['claim_id']}"
                add_node(
                    {
                        "node_id": claim_node_id,
                        "node_type": "CLAIM_CARD",
                        "claim_id": card["claim_id"],
                        "source_claim_id": source_claim_id,
                        "claim_card_hash": sha256_hex(canonical_json(card)),
                        "source_span_ids": card["source_span_ids"],
                    }
                )
                edges.append(
                    _graph_edge(
                        candidate_node_id,
                        claim_node_id,
                        "NORMALIZED_AS_CLAIM_CARD",
                    )
                )

            edges.append(
                _graph_edge(
                    claim_node_id,
                    cluster_node_id,
                    "MEMBER_OF_DEPENDENCY_CLUSTER",
                )
            )

        for lane in LANES:
            assignment = paper["lane_assignments"][lane]
            lane_node_id = f"lane:{paper_slug}:{lane}"
            add_node(
                {
                    "node_id": lane_node_id,
                    "node_type": "EVIDENCE_LANE",
                    "paper_slug": paper_slug,
                    "lane": lane,
                    "search_state": assignment["state"],
                }
            )
            for source_claim_id in assignment["claim_ids"]:
                card_id = card_id_by_source_claim_id.get(source_claim_id)
                claim_node_id = (
                    f"claim-card:{card_id}"
                    if card_id is not None
                    else f"claim-candidate:{paper_slug}:{source_claim_id}"
                )
                edges.append(
                    _graph_edge(
                        claim_node_id,
                        lane_node_id,
                        "CLASSIFIED_IN_LANE",
                    )
                )

    ordered_nodes = sorted(nodes.values(), key=lambda item: item["node_id"])
    ordered_edges = sorted(edges, key=lambda item: item["edge_id"])
    graph = {
        "graph_version": 1,
        "nodes": ordered_nodes,
        "edges": ordered_edges,
        "unsearched_lane_node_ids": sorted(
            node["node_id"]
            for node in ordered_nodes
            if node["node_type"] == "EVIDENCE_LANE"
            and node["search_state"] == WireToken.UNSEARCHED.value
        ),
        "graph_hash": "",
    }
    graph["graph_hash"] = hash_excluding(graph, "graph_hash")
    return graph


def _execution_targets(value: object) -> list[dict[str, Any]]:
    if value is None:
        return []
    if type(value) is not list:
        raise EvidenceProjectionError("execution_targets must be a list")
    required = {
        "target_id",
        "genome_kind",
        "prompt_genome",
        "execution_kind",
        "validation_plan_id",
        "protected_artifact_hashes",
        "public_search_scalar",
        "evolve_block",
        "candidate_execution_request",
    }
    optional = {
        "source_text",
        "protected_artifact_refs",
        "protected_source_bindings",
    }
    normalized: list[dict[str, Any]] = []
    for index, candidate in enumerate(value):
        target = _plain(candidate, f"execution_targets[{index}]")
        if not required.issubset(target) or set(target) - required - optional:
            raise EvidenceProjectionError(
                f"execution_targets[{index}] has an invalid closed shape"
            )
        for name in ("target_id", "genome_kind", "execution_kind", "validation_plan_id"):
            _text(target.get(name), f"execution_targets[{index}].{name}")
        if type(target.get("prompt_genome")) is not bool:
            raise EvidenceProjectionError("execution target prompt_genome must be boolean")
        protected = _plain(
            target.get("protected_artifact_hashes"),
            f"execution_targets[{index}].protected_artifact_hashes",
        )
        if set(protected) != {"equations", "units", "initial_conditions", "evaluator"} or any(
            not is_schema_digest(protected.get(name)) for name in protected
        ):
            raise EvidenceProjectionError(
                "execution target must pin equations, units, initial conditions, and evaluator"
            )
        scalar = _plain(
            target.get("public_search_scalar"),
            f"execution_targets[{index}].public_search_scalar",
        )
        if (
            set(scalar) != {"metric", "direction"}
            or type(scalar.get("metric")) is not str
            or not scalar["metric"]
            or scalar.get("direction") not in {"maximize", "minimize"}
        ):
            raise EvidenceProjectionError("execution target search scalar is invalid")
        block = _plain(target.get("evolve_block"), f"execution_targets[{index}].evolve_block")
        if set(block) != {"start_marker", "end_marker"} or any(
            type(block.get(name)) is not str or not block[name] for name in block
        ):
            raise EvidenceProjectionError("execution target EVOLVE-BLOCK is invalid")
        source_text = target.get("source_text")
        if source_text is not None:
            if type(source_text) is not str or not source_text:
                raise EvidenceProjectionError(
                    "execution target source_text must be a non-empty string"
                )
            start_marker = block["start_marker"]
            end_marker = block["end_marker"]
            if (
                source_text.count(start_marker) != 1
                or source_text.count(end_marker) != 1
                or source_text.index(start_marker) >= source_text.index(end_marker)
            ):
                raise EvidenceProjectionError(
                    "execution target source_text must contain exactly one ordered EVOLVE-BLOCK"
                )
            material_binding_fields = (
                target.get("protected_artifact_refs"),
                target.get("protected_source_bindings"),
            )
            if any(value is None for value in material_binding_fields):
                raise EvidenceProjectionError(
                    "source execution targets require protected artifact references and source bindings"
                )
            mutable_start = source_text.index(start_marker) + len(start_marker)
            mutable_end = source_text.index(end_marker, mutable_start)
            try:
                validate_protected_source_bindings(
                    target=target,
                    source=source_text,
                    mutable_start=mutable_start,
                    mutable_end=mutable_end,
                )
            except ValueError as error:
                raise EvidenceProjectionError(str(error)) from error
        elif (
            target.get("protected_source_bindings") is not None
            or target.get("protected_artifact_refs") is not None
        ):
            raise EvidenceProjectionError(
                "protected material bindings require exact source_text"
            )
        execution_request = _plain(
            target.get("candidate_execution_request"),
            f"execution_targets[{index}].candidate_execution_request",
        )
        budget_envelope = _plain(
            execution_request.get("budget_envelope"),
            f"execution_targets[{index}].budget_envelope",
        )
        try:
            validate_artifact(
                "validation-target-manifest",
                _plain(
                    execution_request.get("target_manifest"),
                    f"execution_targets[{index}].target_manifest",
                ),
            )
            validate_artifact(
                "budget-envelope",
                budget_envelope,
            )
            if budget_envelope["budget_hash"] != contract_hash_excluding(
                budget_envelope, "budget_hash"
            ):
                raise ValueError(
                    "candidate budget_envelope.budget_hash does not match its "
                    "canonical content"
                )
            if source_text is not None:
                validate_source_execution_request(target)
        except (ContractViolation, ValueError) as error:
            raise EvidenceProjectionError(
                f"execution_targets[{index}] is not executable: {error}"
            ) from error
        # Validate the safe cross-runtime value domain, but do not round-trip the
        # object through JCS. BudgetEnvelope is a legacy domain-canonical,
        # self-hashed artifact: changing 0.0 to 0 (or -0.0 to 0) would leave its
        # sealed hash attached to different content. The installed transport
        # persists exact snapshot bytes, so a detached copy preserves that
        # authority-bearing numeric representation without mutating the caller.
        canonical_json(target)
        normalized.append(deepcopy(target))
    ids = [target["target_id"] for target in normalized]
    if len(ids) != len(set(ids)):
        raise EvidenceProjectionError("execution target IDs must be unique")
    return sorted(normalized, key=lambda item: item["target_id"])


def prepare_research_snapshot(
    *,
    brief: Mapping[str, Any],
    evidence_files: Mapping[str, bytes],
    source_files: Mapping[str, bytes],
    semantic_normalizations: Mapping[str, Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Build a deterministic public Evidence Graph snapshot.

    ``brief`` names workspace-relative inputs.  Callers must have resolved and
    read those paths without following links before supplying the byte maps.
    Hidden evaluation is represented only by dependency-cluster or simulation
    case identifiers; no hidden bytes or placeholder artifacts enter the public
    snapshot. ``semantic_normalizations`` maps evidence_v2 claim IDs to the
    complete semantic portion of a canonical ClaimCard.  It may also be carried
    by the brief under the same key, but never in both places.
    """
    brief_value = _plain(dict(brief), "research brief")
    brief_id = _text(brief_value.get("brief_id"), "brief_id")
    research_question = _text(
        brief_value.get("research_question"), "research_question"
    )
    entries = brief_value.get("evidence_sources")
    if type(entries) is not list or not entries:
        raise EvidenceProjectionError("evidence_sources must be a non-empty list")

    hidden = _plain(brief_value.get("hidden_evaluation"), "hidden_evaluation")
    hidden_kind = hidden.get("kind")
    hidden_ids = hidden.get("dependency_cluster_ids") if hidden_kind == "publication_cutoff" else hidden.get("simulation_case_ids")
    if hidden_kind not in {"publication_cutoff", "simulation_validation"}:
        raise EvidenceProjectionError(
            "hidden_evaluation.kind must be publication_cutoff or simulation_validation"
        )
    expected_hidden_key = (
        "dependency_cluster_ids"
        if hidden_kind == "publication_cutoff"
        else "simulation_case_ids"
    )
    if set(hidden) != {"kind", expected_hidden_key}:
        raise EvidenceProjectionError("hidden_evaluation has an invalid closed shape")
    if type(hidden_ids) is not list or not hidden_ids or any(
        type(item) is not str or not item for item in hidden_ids
    ):
        raise EvidenceProjectionError("hidden_evaluation identifiers are required")
    if len(hidden_ids) != len(set(hidden_ids)):
        raise EvidenceProjectionError(
            "hidden_evaluation identifiers must be unique"
        )

    papers: list[dict[str, Any]] = []
    for index, candidate in enumerate(entries):
        entry = _plain(candidate, f"evidence_sources[{index}]")
        evidence_path = _text(
            entry.get("evidence_v2_file"),
            f"evidence_sources[{index}].evidence_v2_file",
        )
        source_path = _text(
            entry.get("source_file"), f"evidence_sources[{index}].source_file"
        )
        if evidence_path not in evidence_files or source_path not in source_files:
            raise EvidenceProjectionError(
                f"exact bytes are missing for evidence source {index}"
            )
        papers.append(
            _project_one(
                entry=entry,
                evidence_bytes=evidence_files[evidence_path],
                source_bytes=source_files[source_path],
            )
        )

    claim_rows = [
        claim for paper in papers for claim in paper["claim_candidates"]
    ]
    claim_ids = [claim["claim_id"] for claim in claim_rows]
    if len(claim_ids) != len(set(claim_ids)):
        raise EvidenceProjectionError(
            "claim_id values must be globally unique across the research snapshot"
        )
    paper_slugs = [paper["paper_slug"] for paper in papers]
    if len(paper_slugs) != len(set(paper_slugs)):
        raise EvidenceProjectionError(
            "paper_slug values must be globally unique across the research snapshot"
        )
    all_claims = {claim["claim_id"]: claim for claim in claim_rows}
    brief_normalizations = brief_value.get("semantic_normalizations")
    if semantic_normalizations is not None and brief_normalizations is not None:
        raise EvidenceProjectionError(
            "semantic_normalizations must be supplied either by argument or brief, not both"
        )
    _apply_semantic_normalizations(
        papers=papers,
        claim_ids=set(claim_ids),
        semantic_normalizations=(
            semantic_normalizations
            if semantic_normalizations is not None
            else brief_normalizations
        ),
    )
    ordered_papers = sorted(papers, key=lambda item: item["paper_slug"])
    evidence_graph = _build_evidence_graph(ordered_papers)
    claim_reference_by_source_id = {
        candidate["source_claim_id"]: candidate["semantic_resolution"][
            "claim_card_id"
        ]
        for paper in ordered_papers
        for candidate in paper["claim_candidates"]
        if candidate["semantic_resolution"]["status"] == "RESOLVED"
    }
    lane_ids: dict[str, list[str]] = {lane: [] for lane in LANES}
    unsearched: list[str] = []
    completeness: dict[str, bool] = {}
    for lane in LANES:
        assignments = [paper["lane_assignments"][lane] for paper in papers]
        lane_ids[lane] = sorted(
            {
                claim_reference_by_source_id[source_claim_id]
                for assignment in assignments
                for source_claim_id in assignment["claim_ids"]
                if source_claim_id in claim_reference_by_source_id
            }
        )
        complete = all(
            assignment["state"] != WireToken.UNSEARCHED.value for assignment in assignments
        )
        completeness[f"{lane}_lane_complete"] = complete
        if not complete:
            unsearched.append(lane)
    completeness["novelty_lane_complete"] = False
    unsearched.append("novelty")

    public_material = {
        "brief_id": brief_id,
        "research_question": research_question,
        "papers": ordered_papers,
        "evidence_graph": evidence_graph,
        "execution_targets": _execution_targets(
            brief_value.get("execution_targets")
        ),
        "hidden_evaluation_descriptor": {
            "kind": hidden_kind,
            "identifier_count": len(set(hidden_ids)),
            "identifiers_hash": sha256_hex(canonical_json(sorted(set(hidden_ids)))),
        },
    }
    corpus_hash = sha256_hex(canonical_json(public_material))
    import_bindings, supporting_artifacts = _paper_curation_import_artifacts(
        brief_id=brief_id,
        insight_id=f"RESEARCH-{brief_id}",
        research_question=research_question,
        corpus_hash=corpus_hash,
        source_document_ids=[paper["paper_slug"] for paper in ordered_papers],
    )
    pack = {
        "pack_id": f"EP-{corpus_hash[7:]}",
        "insight_id": f"RESEARCH-{brief_id}",
        "corpus_snapshot_hash": corpus_hash,
        "supporting_ids": lane_ids[WireToken.LOWER_SUPPORT.value],
        "counter_ids": lane_ids[WireToken.LOWER_COUNTER.value],
        "null_ids": lane_ids[WireToken.LOWER_NULL.value],
        "boundary_ids": lane_ids[WireToken.LOWER_BOUNDARY.value],
        "method_ids": lane_ids["method"],
        "alternative_ids": [],
        "dependency_clusters": [
            [paper["dependency_cluster_id"]] for paper in public_material["papers"]
        ],
        "unsearched_scopes": sorted(set(unsearched)),
        "retrieval_manifest_id": import_bindings["retrieval_manifest_id"],
        "completeness": completeness,
        "retrieval_run_id": import_bindings["retrieval_run_id"],
        "search_lane_receipt_ids": import_bindings[
            "search_lane_receipt_ids"
        ],
        "effective_independent_count": float(
            len({paper["dependency_cluster_id"] for paper in papers})
        ),
        "bias_risk_register_id": import_bindings["bias_risk_register_id"],
        "role_quota_report": {},
        "completeness_certificate_hash": import_bindings[
            "completeness_certificate_hash"
        ],
        "stale": False,
    }
    validate_artifact("evidence-pack", pack)
    snapshot = {
        "artifact_type": "paper_curation_research_snapshot",
        "schema_version": 1,
        **public_material,
        "evidence_pack": pack,
        "supporting_artifacts": supporting_artifacts,
        "claim_candidate_count": len(all_claims),
        "claim_card_count": sum(
            len(paper["claim_cards"]) for paper in ordered_papers
        ),
        "unresolved_claim_count": sum(
            candidate["semantic_resolution"]["status"] == WireToken.UNRESOLVED.value
            for paper in ordered_papers
            for candidate in paper["claim_candidates"]
        ),
        "snapshot_hash": "",
    }
    snapshot["snapshot_hash"] = hash_excluding(snapshot, "snapshot_hash")
    return deepcopy(snapshot)


__all__ = [
    "CLAIM_CARD_SEMANTIC_FIELDS",
    "EvidenceProjectionError",
    "LANES",
    "SEARCH_LANES",
    "prepare_research_snapshot",
]
