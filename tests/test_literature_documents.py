"""Portable document resolution contract; transports never access the network."""

from copy import deepcopy
from io import BytesIO
import json
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit

import pytest

from epistemic_foundry.adapters.v4_t05 import literature_documents as documents


@pytest.mark.parametrize("case", [
    "no_doi", "body_reference", "second_heading", "header_doi", "header_source",
    "header_url", "explicit_doi", "local_list", "local_wrapped", "local_no_fuzzy",
    "external_corpus", "external_disabled", "slug_escape", "source_escape",
    "acquisition_escape", "reuse_doi", "reuse_path", "reuse_missing_pdf",
    "reuse_missing_text", "reuse_wrong_doi", "reuse_escape", "reuse_unavailable",
    "reuse_local_source", "pmc_unavailable",
    "wrong_converter_doi", "wrong_s3_doi", "no_versions", "wrong_version",
    "missing_license", "not_oa", "s3_urls", "https_urls", "latest_version",
    "paged_versions", "missing_pdf", "pdf_failure", "outside_text_url",
    "wrong_object_url", "oversized_text", "invalid_utf8", "html_text",
    "redirect", "network_failure", "malformed_json", "xml_entities",
])
def test_document_resolution_contract(tmp_path, monkeypatch, case):
    root = tmp_path / "sources"
    root.mkdir()
    source = root / "excerpt.md"
    source.write_bytes(b"# Excerpt\r\n\r\nReported original finding.\r\n")
    doi = "10.15252/embr.201949719"
    other_doi = "10.3389/fpls.2015.01114"
    pmcid = "PMC7403697"
    claim = {"source_locator": {"path": "excerpt.md", "char_start": 15, "char_end": 41},
             "source_document": {"doi": "https://doi.org/10.15252/EMBR.201949719",
                                 "title": "Explicit source title"}}
    acquisition = root / "acquired"
    index = None
    previous = []
    requests = []
    text_bytes = "Article title\r\n\r\nComplete source: αβγ.\r\n".encode("utf-8")
    pdf_bytes = b"%PDF-1.7\nfixture provider PDF bytes\n%%EOF\n"
    version = 2 if case in {"latest_version", "paged_versions"} else 1
    article = f"{pmcid}.{version}"
    s3 = "https://pmc-oa-opendata.s3.amazonaws.com/"
    text_url = f"{s3}{article}/{article}.txt?md5=text-digest"
    pdf_url = f"{s3}{article}/{article}.pdf?md5=pdf-digest"
    metadata = {
        "pmcid": pmcid, "version": version, "pmid": 32542807, "doi": doi,
        "title": "Provider source title", "citation": "Fixture journal citation",
        "is_pmc_openaccess": True, "is_manuscript": False,
        "is_historical_ocr": False, "is_retracted": False, "license_code": "CC BY",
        "xml_url": f"s3://pmc-oa-opendata/{article}/{article}.xml?md5=xml-digest",
        "pdf_url": f"s3://pmc-oa-opendata/{article}/{article}.pdf?md5=pdf-digest",
        "media_urls": [],
        "text_url": f"s3://pmc-oa-opendata/{article}/{article}.txt?md5=text-digest",
    }

    if case in {"no_doi", "body_reference", "second_heading"}:
        claim.pop("source_document")
        if case == "body_reference":
            source.write_text(f"# Excerpt\n\nOriginal finding.\n\nDOI: {doi}\n", encoding="utf-8")
        elif case == "second_heading":
            source.write_text(f"# Excerpt\n\n# References\nDOI: {doi}\n", encoding="utf-8")
    elif case in {"header_doi", "header_source", "header_url"}:
        claim.pop("source_document")
        line = {
            "header_doi": f"DOI: https://doi.org/{doi.upper()}",
            "header_source": f"Source: Author et al. DOI: {doi}.",
            "header_url": f"Source: Author et al.\nhttps://link.springer.com/article/{doi}",
        }[case]
        source.write_text(f"# Excerpt\n\n{line}\nLocator: Figure 2\n\nBody.\nDOI: {other_doi}",
                          encoding="utf-8")
    elif case == "explicit_doi":
        source.write_text(f"# Excerpt\nDOI: {other_doi}\n\nOriginal finding.", encoding="utf-8")

    local_cases = {"local_list", "local_wrapped", "local_no_fuzzy", "external_corpus",
                   "external_disabled", "slug_escape"}
    if case in local_cases:
        corpus = (tmp_path if case.startswith("external") else root) / "corpus"
        (corpus / "exact-paper").mkdir(parents=True)
        (corpus / "exact-paper" / "text.md").write_bytes(text_bytes)
        index = corpus / "_papers_index.json"
        entries = [{"doi": doi.upper(), "title": "Explicit source title", "slug": "exact-paper"}]
        if case == "local_no_fuzzy":
            entries[0]["doi"] = other_doi
        if case == "slug_escape":
            entries[0]["slug"] = "../outside"
        index.write_text(json.dumps(entries if case == "local_list" else {"papers": entries}),
                         encoding="utf-8")
        if case != "external_corpus":
            acquisition = None

    if case.startswith("reuse_"):
        saved = root / "saved.txt"
        saved.write_bytes(text_bytes)
        previous = [{"original_path": "./excerpt.md", "path": "./saved.txt", "doi": doi.upper(),
                     "scope": "FULL_TEXT", "status": "ACQUIRED", "pmcid": pmcid,
                     "version": 1, "metadata_url": f"{s3}{pmcid}.1/{pmcid}.1.json",
                     "title": "Preserved title"}]
        if case == "reuse_doi":
            previous[0]["original_path"] = "a-different-excerpt.md"
        if case == "reuse_path":
            claim.pop("source_document")
            previous[0].pop("doi")
        if case == "reuse_missing_pdf":
            previous[0]["pdf_path"] = "missing.pdf"
        if case == "reuse_missing_text":
            previous[0]["path"] = "missing.txt"
        if case == "reuse_wrong_doi":
            previous[0]["doi"] = other_doi
        if case == "reuse_escape":
            previous[0]["path"] = "../outside.txt"
            (tmp_path / "outside.txt").write_bytes(text_bytes)
        if case in {"reuse_unavailable", "reuse_local_source"}:
            previous[0].update(scope="LOCATOR", path="./excerpt.md",
                               status="UNAVAILABLE" if case == "reuse_unavailable" else "LOCAL_SOURCE",
                               detail="Preserved resolution outcome.")

    if case == "source_escape":
        claim["source_locator"]["path"] = "../outside.md"
        (tmp_path / "outside.md").write_bytes(b"Original outside source.")
    if case == "acquisition_escape":
        acquisition = tmp_path / "outside-acquisition"
    if case == "wrong_s3_doi":
        metadata["doi"] = other_doi
    if case == "wrong_version":
        metadata["version"] = 99
    if case == "missing_license":
        metadata.pop("license_code")
    if case == "not_oa":
        metadata["is_pmc_openaccess"] = False
    if case == "https_urls":
        metadata.update(text_url=text_url, pdf_url=pdf_url)
    if case == "missing_pdf":
        metadata.pop("pdf_url")
        metadata.update(is_manuscript=True, is_pmc_openaccess=False, license_code="TDM")
    if case == "outside_text_url":
        metadata["text_url"] = "https://example.com/private.txt"
    if case == "wrong_object_url":
        metadata["text_url"] = f"{s3}PMC4679854.1/PMC4679854.1.txt"

    class Response(BytesIO):
        def __init__(self, raw, length=None):
            super().__init__(raw)
            self.headers = {"Content-Length": str(len(raw) if length is None else length)}

    class Transport:
        def open(self, request, timeout):
            assert timeout == 30
            url = request.full_url
            requests.append(url)
            assert url.startswith("https://") and "oa.fcgi" not in url
            parts = urlsplit(url)
            query = parse_qs(parts.query)
            if parts.path == "/tools/idconv/api/v1/articles/":
                assert parts.hostname == "pmc.ncbi.nlm.nih.gov"
                assert query["ids"] == [doi] and query["idtype"] == ["doi"]
                assert query["format"] == ["json"]
                if case == "network_failure":
                    raise URLError("fixture connection unavailable")
                if case == "redirect":
                    raise HTTPError(url, 302, "redirect disabled", {}, None)
                if case == "malformed_json":
                    return Response(b"not JSON")
                records = [{"doi": other_doi if case == "wrong_converter_doi" else doi,
                            "pmcid": pmcid, "requested-id": doi}]
                if case == "pmc_unavailable":
                    records = [{"requested-id": doi, "status": "error", "errmsg": "not found"}]
                return Response(json.dumps({"status": "ok", "records": records}).encode())
            assert parts.hostname == "pmc-oa-opendata.s3.amazonaws.com"
            if parts.path == "/" and query.get("list-type") == ["2"]:
                assert query["prefix"] == [pmcid + "."] and query["delimiter"] == ["/"]
                if case == "xml_entities":
                    return Response(b'<!DOCTYPE foo [<!ENTITY test "value">]><ListBucketResult/>')
                prefixes = [1, 2] if version == 2 else [1]
                truncated = "false"
                next_token = ""
                if case == "paged_versions":
                    if "continuation-token" in query:
                        assert query["continuation-token"] == ["page-2"]
                        prefixes = [2]
                    else:
                        prefixes, truncated = [1], "true"
                        next_token = "<NextContinuationToken>page-2</NextContinuationToken>"
                if case == "no_versions":
                    prefixes = []
                values = "".join(f"<CommonPrefixes><Prefix>{pmcid}.{v}/</Prefix></CommonPrefixes>"
                                 for v in prefixes)
                xml = (f'<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                       f"<IsTruncated>{truncated}</IsTruncated>{values}{next_token}</ListBucketResult>")
                return Response(xml.encode())
            if parts.path == f"/{article}/{article}.json":
                return Response(json.dumps(metadata).encode())
            if url == text_url:
                if case == "oversized_text":
                    return Response(text_bytes, documents._TEXT_LIMIT + 1)
                if case == "invalid_utf8":
                    return Response(b"\xff\xfe invalid UTF-8")
                if case == "html_text":
                    return Response(b"<!DOCTYPE html><html>Provider error</html>")
                return Response(text_bytes)
            if url == pdf_url:
                if case == "pdf_failure":
                    raise HTTPError(url, 404, "fixture PDF unavailable", {}, None)
                return Response(pdf_bytes)
            pytest.fail(f"unexpected transport request: {url}")

    def opener(*handlers):
        assert len(handlers) == 1
        assert handlers[0].redirect_request(None, None, 302, "", {}, "http://outside/") is None
        return Transport()

    monkeypatch.setattr(documents, "build_opener", opener)
    before_claim = deepcopy(claim)
    before_previous = deepcopy(previous)
    before_files = {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}
    result = documents.resolve_claim_document(
        claim, root, acquisition_dir=acquisition, corpus_index=index, prior_documents=previous,
    )
    assert result["original_path"] == claim["source_locator"]["path"]
    assert claim == before_claim and previous == before_previous
    for path, content in before_files.items():
        assert path.read_bytes() == content

    reused = case in {"reuse_doi", "reuse_path", "reuse_missing_pdf"}
    local = case in {"local_list", "local_wrapped", "external_corpus"}
    fallback_local = case in {"no_doi", "body_reference", "second_heading", "local_no_fuzzy",
                              "external_disabled", "slug_escape", "reuse_local_source"}
    failed = case in {
        "source_escape", "acquisition_escape", "pmc_unavailable", "wrong_converter_doi",
        "wrong_s3_doi", "no_versions", "wrong_version", "missing_license", "not_oa",
        "outside_text_url", "wrong_object_url", "oversized_text", "invalid_utf8",
        "html_text", "redirect", "network_failure", "malformed_json", "xml_entities",
        "reuse_missing_text", "reuse_escape", "reuse_unavailable",
    }
    if fallback_local or failed:
        assert result["scope"] == "LOCATOR"
        assert result["status"] == ("LOCAL_SOURCE" if fallback_local else "UNAVAILABLE")
        assert result["path"] == claim["source_locator"]["path"]
        assert result["detail"]
        assert {p for p in tmp_path.rglob("*") if p.is_file()} == set(before_files)
        if case in {"no_doi", "body_reference", "second_heading"}:
            assert "doi" not in result
        if fallback_local or case in {"source_escape", "acquisition_escape", "reuse_missing_text",
                                      "reuse_escape", "reuse_unavailable"}:
            assert not requests
        if case in {"reuse_missing_text", "reuse_escape"}:
            assert "acquisition not retried" in result["detail"]
        if case in {"reuse_unavailable", "reuse_local_source"}:
            assert result["detail"] == previous[0]["detail"]
        if case == "wrong_s3_doi":
            assert "DOI does not exactly match" in result["detail"]
        return

    assert result["scope"] == "FULL_TEXT"
    assert not Path(result["path"]).is_absolute()
    resolved = (root / result["path"]).resolve()
    assert resolved.is_relative_to(root) and resolved.read_bytes() == text_bytes
    if case != "reuse_path":
        assert result["doi"] == doi
    if reused:
        assert not requests and result["status"] == "ACQUIRED"
        assert result["title"] == "Preserved title" and resolved == root / "saved.txt"
        if case == "reuse_missing_pdf":
            assert "pdf_path" not in result and "PDF unavailable" in result["detail"]
        return
    if local:
        assert not requests and result["status"] == "LOCAL_FULL_TEXT"
        if case == "external_corpus":
            assert resolved.is_relative_to(acquisition)
        else:
            assert resolved == root / "corpus" / "exact-paper" / "text.md"
        return

    assert result["status"] == "ACQUIRED" and result["pmcid"] == pmcid
    assert result["version"] == version and result["title"] == "Provider source title"
    assert result["metadata_url"] == f"{s3}{article}/{article}.json"
    assert result["text_url"] == text_url
    assert resolved.is_relative_to(acquisition) and resolved.parent != acquisition
    if case in {"missing_pdf", "pdf_failure"}:
        assert "pdf_path" not in result and "PDF unavailable" in result["detail"]
        if case == "missing_pdf":
            assert "license_code=TDM" in result["detail"] and "is_manuscript=True" in result["detail"]
    else:
        assert (root / result["pdf_path"]).read_bytes() == pdf_bytes
        assert result["pdf_url"] == pdf_url
    request_count = len(requests)
    again = documents.resolve_claim_document(claim, root, acquisition_dir=acquisition,
                                              prior_documents=[result])
    assert again == result and len(requests) == request_count
    if case == "s3_urls":
        another = documents.resolve_claim_document(claim, root, acquisition_dir=acquisition)
        assert another["path"] != result["path"]
        assert resolved.read_bytes() == text_bytes
