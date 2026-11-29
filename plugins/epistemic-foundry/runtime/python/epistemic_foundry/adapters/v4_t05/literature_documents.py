"""Resolve a claim's explicit DOI to preserved, source-root-contained full text.

PMC contracts: https://pmc.ncbi.nlm.nih.gov/tools/id-converter-api/ and
https://pmc-oa-opendata.s3.amazonaws.com/README.txt. Only public HTTPS is used;
the retired PMC OA Web Service is not a fallback.
"""

from __future__ import annotations

import json
from http.client import HTTPException
from pathlib import Path
import re
import tempfile
from typing import Any, Mapping, Sequence
from urllib.parse import quote, unquote, urlencode, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from xml.etree import ElementTree


_ID_CONVERTER = "https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/"
_S3 = "https://pmc-oa-opendata.s3.amazonaws.com/"
_METADATA_LIMIT = 2 * 1024 * 1024
_INDEX_LIMIT = 32 * 1024 * 1024
_TEXT_LIMIT = 32 * 1024 * 1024
_PDF_LIMIT = 64 * 1024 * 1024
_TIMEOUT = 30
_MAX_VERSIONS = 32
_DOI = re.compile(r"10\.\d{4,9}/[^\s<>\"?#]+", re.IGNORECASE)
_HEADER_FIELD = re.compile(
    r"^(?:[-*]\s+)?(?:\*\*)?(Source|DOI|URL|Title|Authors?|Year|Journal|"
    r"Locator|Corroborating caption)(?:\*\*)?\s*:\s*(?:\*\*)?(.*)$",
    re.IGNORECASE,
)


def _normalize_doi(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    value = value.strip().strip("<>`")
    if value.lower().startswith("doi:"):
        value = value[4:].strip()
    if value.lower().startswith(("https://doi.org/", "http://doi.org/",
                                 "https://dx.doi.org/", "http://dx.doi.org/")):
        value = unquote(urlsplit(value).path.lstrip("/"))
    if len(value) <= 512 and _DOI.fullmatch(value):
        return value.casefold()
    return None


def _header_doi(value: str) -> str | None:
    # An explicit header URL may belong to a publisher, not just doi.org.
    match = _DOI.search(unquote(value))
    if match is None:
        return None
    candidate = match.group().rstrip(".,;`*")
    while candidate.endswith(")") and candidate.count(")") > candidate.count("("):
        candidate = candidate[:-1]
    candidate = candidate.split("]", 1)[0]
    if "http" in value.casefold():
        candidate = re.sub(r"/(?:full|abstract|pdf|html)/?$", "", candidate,
                           flags=re.IGNORECASE)
    return _normalize_doi(candidate)


def _source_header(path: Path) -> dict[str, str]:
    """Stop at the first body line or section; never scan reference-list DOIs."""
    with path.open(encoding="utf-8-sig") as stream:
        header = stream.read(16 * 1024)
    result: dict[str, str] = {}
    first_line = True
    for line in header.splitlines():
        line = line.strip()
        if not line:
            continue
        if line.startswith("# ") and first_line:
            first_line = False
            continue
        first_line = False
        field = _HEADER_FIELD.fullmatch(line)
        if field:
            name, value = field.groups()
            if name.lower() == "title" and value.strip():
                result.setdefault("title", value.strip())
            if name.lower() in {"source", "doi", "url"}:
                doi = _header_doi(value)
                if doi:
                    result.setdefault("doi", doi)
            continue
        if re.fullmatch(r"<?https?://\S+>?", line, re.IGNORECASE):
            doi = _header_doi(line)
            if doi:
                result.setdefault("doi", doi)
            continue
        break
    return result


def _inside(root: Path, value: Any) -> Path:
    if not isinstance(value, (str, Path)) or not str(value).strip():
        raise ValueError("a nonblank local path is required")
    path = (root / value).resolve()
    if not path.is_relative_to(root):
        raise ValueError("path must be inside source_root")
    return path


def _read_bytes(path: Path, limit: int) -> bytes:
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"file exceeds {limit}-byte limit")
    return data


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Do not follow a provider response into a different trust boundary.
        return None


def _fetch_bytes(url: str, limit: int) -> bytes:
    parsed = urlsplit(url)
    if (len(url) > 4096 or parsed.scheme != "https" or parsed.fragment
            or parsed.username or parsed.password or parsed.port not in (None, 443)
            or parsed.hostname not in {
                "pmc.ncbi.nlm.nih.gov", "pmc-oa-opendata.s3.amazonaws.com",
            }):
        raise ValueError("provider URL is outside the permitted HTTPS endpoints")
    request = Request(url, headers={"User-Agent": "epistemic-foundry/4",
                                    "Accept-Encoding": "identity"})
    with build_opener(_NoRedirect()).open(request, timeout=_TIMEOUT) as response:
        length = response.headers.get("Content-Length")
        if length is not None and int(length) > limit:
            raise ValueError(f"provider response exceeds {limit}-byte limit")
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"provider response exceeds {limit}-byte limit")
    return data


def _json_document(raw: bytes) -> Mapping[str, Any]:
    value = json.loads(raw.decode("utf-8-sig"))
    if not isinstance(value, dict):
        raise ValueError("provider metadata must be a JSON object")
    return value


def _article_versions(pmcid: str) -> list[int]:
    versions: set[int] = set()
    token = None
    seen_tokens: set[str] = set()
    for _ in range(4):
        query = {"list-type": "2", "prefix": pmcid + ".", "delimiter": "/",
                 "max-keys": "1000"}
        if token:
            query["continuation-token"] = token
        raw = _fetch_bytes(_S3 + "?" + urlencode(query), _METADATA_LIMIT)
        if b"<!DOCTYPE" in raw.upper() or b"<!ENTITY" in raw.upper():
            raise ValueError("S3 listing cannot contain XML entity declarations")
        listing = ElementTree.fromstring(raw)
        if listing.tag.rsplit("}", 1)[-1] != "ListBucketResult":
            raise ValueError("S3 did not return a ListObjectsV2 listing")
        for prefix in listing.findall("{*}CommonPrefixes/{*}Prefix"):
            match = re.fullmatch(re.escape(pmcid) + r"\.([1-9][0-9]{0,5})/",
                                 prefix.text or "")
            if match:
                versions.add(int(match.group(1)))
        if len(versions) > _MAX_VERSIONS:
            raise ValueError("S3 article version limit exceeded")
        if listing.findtext("{*}IsTruncated", "false").lower() == "false":
            return sorted(versions, reverse=True)
        token = listing.findtext("{*}NextContinuationToken")
        if not token or token in seen_tokens:
            raise ValueError("S3 listing has no usable continuation token")
        seen_tokens.add(token)
    raise ValueError("S3 listing page limit exceeded")


def _object_url(value: Any, article: str, suffix: str) -> str:
    """Translate only this article's advertised bucket object to public HTTPS."""
    if not isinstance(value, str) or len(value) > 4096:
        raise ValueError(f"metadata has no usable {suffix} URL")
    parsed = urlsplit(value)
    if parsed.username or parsed.password or parsed.fragment:
        raise ValueError(f"metadata {suffix} URL is outside this article")
    bucket = "pmc-oa-opendata"
    hosts = {bucket + ".s3.amazonaws.com", bucket + ".s3.us-east-1.amazonaws.com"}
    path = unquote(parsed.path)
    if parsed.scheme == "s3" and parsed.netloc == bucket:
        pass
    elif parsed.scheme == "https" and parsed.netloc in hosts:
        pass
    elif parsed.scheme == "https" and parsed.netloc in {
        "s3.amazonaws.com", "s3.us-east-1.amazonaws.com",
    } and path.startswith("/" + bucket + "/"):
        path = path[len(bucket) + 1:]
    else:
        raise ValueError(f"metadata {suffix} URL is outside the PMC S3 bucket")
    if path != f"/{article}/{article}.{suffix}":
        raise ValueError(f"metadata {suffix} URL is outside this article version")
    return urlunsplit(("https", "pmc-oa-opendata.s3.amazonaws.com",
                       quote(path, safe="/"), parsed.query, ""))


def _fresh_text(root: Path, acquisition: Path, raw: bytes, prefix: str) -> Path:
    # Validate before reserving a directory. Preserve the provider bytes exactly:
    # downstream readers use the saved UTF-8 file when calculating text offsets.
    decoded = raw.decode("utf-8").strip()
    if not decoded:
        raise ValueError("full text is empty")
    if decoded.lower().startswith(("<html", "<!doctype html", "%pdf-")):
        raise ValueError("provider response is not plain text")
    acquisition = _inside(root, acquisition)
    acquisition.mkdir(parents=True, exist_ok=True)
    acquisition = _inside(root, acquisition)
    folder = Path(tempfile.mkdtemp(prefix=prefix + "-", dir=acquisition)).resolve()
    path = _inside(root, folder / "text.txt")
    with path.open("xb") as stream:
        stream.write(raw)
    return path


def _reuse_document(prior_documents: Sequence[Mapping], result: dict,
                    root: Path, source: Path) -> dict | None:
    doi = result.get("doi")
    for previous in prior_documents:
        if not isinstance(previous, Mapping):
            continue
        old_doi = _normalize_doi(previous.get("doi"))
        if doi and old_doi and doi != old_doi:
            continue
        try:
            same_path = False
            for key in ("original_path", "path"):
                try:
                    same_path = same_path or _inside(root, previous.get(key)) == source
                except (OSError, ValueError, RuntimeError):
                    continue
            if (previous.get("scope") == "LOCATOR"
                    and previous.get("status") in {"LOCAL_SOURCE", "UNAVAILABLE"}
                    and old_doi == doi and same_path and source.is_file()):
                frozen = dict(previous)
                frozen.update(original_path=result["original_path"], path=result["path"])
                if doi:
                    frozen["doi"] = doi
                return frozen
            if (previous.get("scope") != "FULL_TEXT"
                    or previous.get("status") not in {"LOCAL_FULL_TEXT", "ACQUIRED"}
                    or not ((doi and old_doi == doi) or same_path)):
                continue
            try:
                path = _inside(root, previous.get("path"))
                if not path.is_file() or path.stat().st_size == 0:
                    raise ValueError("preserved full text is missing or empty")
            except (OSError, ValueError, RuntimeError) as error:
                unavailable = dict(previous)
                unavailable.update(original_path=result["original_path"], path=result["path"],
                                   scope="LOCATOR", status="UNAVAILABLE",
                                   detail=f"Preserved full text unavailable; acquisition not retried: {error}")
                unavailable.pop("pdf_path", None)
                if doi or old_doi:
                    unavailable["doi"] = doi or old_doi
                return unavailable
            reused = dict(previous)
            reused.update(original_path=result["original_path"],
                          path=path.relative_to(root).as_posix())
            if doi or old_doi:
                reused["doi"] = doi or old_doi
            if result.get("title") and not reused.get("title"):
                reused["title"] = result["title"]
            if reused.get("pdf_path"):
                try:
                    pdf = _inside(root, reused["pdf_path"])
                    if not pdf.is_file() or pdf.stat().st_size == 0:
                        raise ValueError("preserved PDF is missing")
                    reused["pdf_path"] = pdf.relative_to(root).as_posix()
                except (OSError, ValueError, RuntimeError):
                    reused.pop("pdf_path", None)
                    reused["detail"] = str(reused.get("detail", "")) + "; preserved PDF unavailable"
            return reused
        except (OSError, ValueError, RuntimeError):
            continue
    return None


def resolve_claim_document(
    claim: Mapping, source_root: Path, *, acquisition_dir: Path | None = None,
    corpus_index: Path | None = None, prior_documents: Sequence[Mapping] = (),
) -> dict:
    """Return a locator fallback or a preserved full-text document record.

    Relative acquisition/index paths are relative to source_root. The only local
    corpus format is a list (or {"papers": [...]}) of exact doi/slug entries,
    resolving to index.parent / slug / "text.md". External corpus text is copied
    only when acquisition_dir is supplied. No implicit corpus discovery occurs.
    Prior outcomes freeze successful or failed acquisition for the same source;
    a missing preserved full-text file is reported without downloading it again.
    """
    locator = claim.get("source_locator")
    original = locator.get("path") if isinstance(locator, Mapping) else None
    result: dict[str, Any] = {"original_path": original, "path": original,
                              "scope": "LOCATOR", "status": "UNAVAILABLE"}
    try:
        root = Path(source_root).resolve(strict=True)
        if not root.is_dir():
            raise ValueError("source_root must be a directory")
        source = _inside(root, original)
        acquisition = _inside(root, acquisition_dir) if acquisition_dir is not None else None
        explicit = claim.get("source_document")
        if isinstance(explicit, Mapping):
            doi = _normalize_doi(explicit.get("doi"))
            if doi:
                result["doi"] = doi
            if isinstance(explicit.get("title"), str) and explicit["title"].strip():
                result["title"] = explicit["title"].strip()
        if not result.get("doi") and source.is_file():
            for key, value in _source_header(source).items():
                result.setdefault(key, value)
        reused = _reuse_document(prior_documents, result, root, source)
        if reused is not None:
            return reused
    except (OSError, ValueError, RuntimeError) as error:
        result["detail"] = str(error)
        return result

    doi = result.get("doi")
    if not doi:
        result["status"] = "LOCAL_SOURCE" if source.is_file() else "UNAVAILABLE"
        result["detail"] = "No explicit DOI in source_document or source header."
        return result

    failures: list[str] = []
    if corpus_index is not None:
        try:
            index = (root / corpus_index).resolve(strict=True)
            raw = json.loads(_read_bytes(index, _INDEX_LIMIT).decode("utf-8-sig"))
            entries = raw if isinstance(raw, list) else raw.get("papers", [])
            if not isinstance(entries, list):
                raise ValueError("corpus index must contain a papers list")
            for entry in entries:
                if not isinstance(entry, Mapping) or _normalize_doi(entry.get("doi")) != doi:
                    continue
                slug = entry.get("slug")
                if (not isinstance(slug, str) or not slug or slug in {".", ".."}
                        or any(char in slug for char in "/\\:")):
                    raise ValueError("corpus slug must be one directory name")
                text = (index.parent / slug / "text.md").resolve(strict=True)
                if not text.is_relative_to(index.parent):
                    raise ValueError("corpus text must be inside the supplied index directory")
                content = _read_bytes(text, _TEXT_LIMIT)
                if not content.decode("utf-8").strip():
                    raise ValueError("corpus full text is empty")
                if not text.is_relative_to(root):
                    if acquisition is None:
                        raise ValueError("external corpus text requires acquisition_dir inside source_root")
                    text = _fresh_text(root, acquisition, content, "corpus")
                result.update(path=text.relative_to(root).as_posix(),
                              scope="FULL_TEXT", status="LOCAL_FULL_TEXT")
                if isinstance(entry.get("title"), str) and entry["title"].strip():
                    result.setdefault("title", entry["title"].strip())
                return result
            failures.append("No exact DOI match in the supplied corpus index.")
        except (OSError, ValueError, AttributeError, RuntimeError) as error:
            failures.append("Supplied corpus index: " + str(error))

    if acquisition is None:
        result["status"] = "LOCAL_SOURCE" if source.is_file() else "UNAVAILABLE"
        result["detail"] = " ".join(failures + ["Remote acquisition disabled (no acquisition_dir)."])
        return result

    try:
        query = urlencode({"ids": doi, "idtype": "doi", "format": "json",
                           "tool": "epistemic-foundry"})
        converted = _json_document(_fetch_bytes(_ID_CONVERTER + "?" + query, _METADATA_LIMIT))
        records = converted.get("records", [])
        if not isinstance(records, list):
            raise ValueError("PMC ID Converter returned no records list")
        pmcids = {
            item["pmcid"] for item in records if isinstance(item, Mapping)
            and _normalize_doi(item.get("doi")) == doi
            and isinstance(item.get("pmcid"), str)
            and re.fullmatch(r"PMC[1-9][0-9]*", item["pmcid"])
        }
        if len(pmcids) != 1:
            raise ValueError("PMC ID Converter did not return one exact DOI-to-PMCID match")
        pmcid = pmcids.pop()
        result["pmcid"] = pmcid
        versions = _article_versions(pmcid)
        if not versions:
            raise ValueError(f"No article versions listed in the PMC S3 bucket for {pmcid}")
        for version in versions:
            article = f"{pmcid}.{version}"
            metadata_url = _S3 + f"{article}/{article}.json"
            try:
                metadata = _json_document(_fetch_bytes(metadata_url, _METADATA_LIMIT))
                if _normalize_doi(metadata.get("doi")) != doi:
                    raise ValueError("S3 metadata DOI does not exactly match the requested DOI")
                if (metadata.get("pmcid") != pmcid
                        or str(metadata.get("version")) != str(version)):
                    raise ValueError("S3 metadata PMCID/version does not match the listed article")
                manuscript = metadata.get("is_manuscript") is True
                if metadata.get("is_pmc_openaccess") is not True and not manuscript:
                    raise ValueError("S3 metadata does not identify an OA article or author manuscript")
                license_code = metadata.get("license_code")
                if not isinstance(license_code, str) or not license_code.strip():
                    raise ValueError("S3 metadata has no license_code")
                text_url = _object_url(metadata.get("text_url"), article, "txt")
                raw_text = _fetch_bytes(text_url, _TEXT_LIMIT)
                text = _fresh_text(root, acquisition, raw_text, article)
            except (OSError, ValueError, RuntimeError, HTTPException) as error:
                failures.append(f"{article}: {error}")
                continue
            result.update(path=text.relative_to(root).as_posix(), scope="FULL_TEXT",
                          status="ACQUIRED", version=version,
                          metadata_url=metadata_url, text_url=text_url)
            if isinstance(metadata.get("title"), str) and metadata["title"].strip():
                result["title"] = metadata["title"].strip()
            detail = [f"PMC {article}; license_code={license_code}; is_manuscript={manuscript}"]
            if metadata.get("is_retracted") is True:
                detail.append("Provider metadata marks this article as retracted")
            try:
                pdf_url = _object_url(metadata.get("pdf_url"), article, "pdf")
                result["pdf_url"] = pdf_url
                raw_pdf = _fetch_bytes(pdf_url, _PDF_LIMIT)
                if not raw_pdf.startswith(b"%PDF-"):
                    raise ValueError("provider response is not a PDF")
                pdf = _inside(root, text.parent / "article.pdf")
                with pdf.open("xb") as stream:
                    stream.write(raw_pdf)
                result["pdf_path"] = pdf.relative_to(root).as_posix()
            except (OSError, ValueError, RuntimeError, HTTPException) as error:
                detail.append("PDF unavailable: " + str(error))
            result["detail"] = "; ".join(detail)
            return result
        raise ValueError("No listed PMC article version yielded matching, available full text")
    except (OSError, ValueError, RuntimeError, HTTPException, ElementTree.ParseError) as error:
        failures.append(str(error))
        result["detail"] = " ".join(failures)[:2000]
        return result
