"""Exact-model Codex and Claude CLI provider port for T05.

Each call is an ephemeral, read-only process and accepts a JSON Schema for the
answer.  The caller supplies the exact exposed model identifier and effort
sealed in ``EvolutionRunSpec``; this adapter never substitutes a default.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

import json
import os
import re
import subprocess
import tempfile
import tomllib
from pathlib import Path
from typing import Any, Mapping
from urllib.parse import urlsplit

from jsonschema import SchemaError, ValidationError, validate

from ...security.owned_process import (
    OwnedProcessError,
    owned_popen,
    quiesce_owned_process,
)


class ProviderInvocationError(RuntimeError):
    """A provider lane did not return its requested structured result."""

    def __init__(self, message: str, *, failure_code: str = "PROVIDER_INVOCATION_FAILED"):
        super().__init__(message)
        self.failure_code = failure_code


def _failure_diagnostic(completed: subprocess.CompletedProcess[str]) -> str:
    # Codex echoes the research prompt into its log. Only terminal errors or
    # explicit error envelopes may determine a transport failure category.
    for stream in (completed.stderr, completed.stdout):
        errors = re.findall(r"^\s*error:\s*(.+)$", stream, re.IGNORECASE | re.MULTILINE)
        if errors:
            return errors[-1]
    for stream in (completed.stderr, completed.stdout):
        # Accept both a complete Claude JSON envelope and line-delimited errors.
        for candidate in (stream, *reversed(stream.splitlines())):
            try:
                envelope = json.loads(candidate)
            except ValueError:
                continue
            if not isinstance(envelope, dict) or envelope.get("is_error") is False:
                continue
            error = envelope.get("error")
            if isinstance(error, str):
                return error
            if isinstance(error, dict):
                return " ".join(
                    error[key] for key in ("type", "code", "message")
                    if isinstance(error.get(key), str)
                )
            if envelope.get("is_error") is True or envelope.get("type") == "error":
                messages = [
                    envelope[key] for key in ("type", "code", "subtype", "message", "result")
                    if isinstance(envelope.get(key), str)
                ]
                if isinstance(envelope.get("errors"), list):
                    messages.extend(item for item in envelope["errors"] if isinstance(item, str))
                return " ".join(messages)
    return ""


def _process_failure(provider: str, completed: subprocess.CompletedProcess[str]) -> ProviderInvocationError:
    # Expose a useful category without copying private provider logs.
    diagnostic = _failure_diagnostic(completed).lower()
    if re.search(
        r"\b(?:usage[ _]limit(?:s|_reached)?|insufficient_quota|credit balance|rate[ _]limit(?:s|_error|_exceeded)?)\b",
        diagnostic,
    ):
        code = "PROVIDER_USAGE_LIMIT"
    elif re.search(
        r"\b(?:not authenticated|authentication[ _](?:failed|error)|invalid[ _-](?:x-)?api[ _-]key|login required)\b",
        diagnostic,
    ):
        code = "PROVIDER_AUTHENTICATION_REQUIRED"
    elif "adapter_eof" in diagnostic or "stream disconnected before completion" in diagnostic:
        code = "PROVIDER_STREAM_INCOMPLETE"
    else:
        code = "PROVIDER_INVOCATION_FAILED"
    return ProviderInvocationError(f"{provider} lane failed: {code}", failure_code=code)


def _finite_object(value: object, label: str) -> dict[str, Any]:
    if type(value) is not dict:
        raise ProviderInvocationError(f"{label} did not return a JSON object")
    try:
        return json.loads(
            json.dumps(value, allow_nan=False, ensure_ascii=False)
        )
    except (TypeError, ValueError) as error:
        raise ProviderInvocationError(f"{label} returned non-finite JSON") from error


_COMMON_PROVIDER_ENVIRONMENT = frozenset(
    {
        "ALL_PROXY",
        "APPDATA",
        "COLORTERM",
        "COMSPEC",
        "HOMEDRIVE",
        "HOMEPATH",
        "HOME",
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "LANG",
        "LC_ALL",
        "LOCALAPPDATA",
        "NO_PROXY",
        "PATH",
        "PATHEXT",
        "PROGRAMDATA",
        "REQUESTS_CA_BUNDLE",
        "SSL_CERT_FILE",
        "SYSTEMDRIVE",
        "SYSTEMROOT",
        "TEMP",
        "TERM",
        "TMP",
        "USERPROFILE",
        "WINDIR",
    }
)
_PROVIDER_AUTH_ENVIRONMENT = {
    WireToken.LOWER_CODEX.value: frozenset(
        {
            "CODEX_HOME",
            "OPENAI_API_KEY",
            "OPENAI_BASE_URL",
            "OPENAI_ORG_ID",
            "OPENAI_PROJECT_ID",
        }
    ),
    WireToken.LOWER_CLAUDE.value: frozenset(
        {
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_BASE_URL",
            "CLAUDE_CODE_OAUTH_TOKEN",
        }
    ),
}


def _clean_environment(executable: str) -> dict[str, str]:
    provider = WireToken.LOWER_CODEX.value if Path(executable).stem.lower() == WireToken.LOWER_CODEX.value else WireToken.LOWER_CLAUDE.value
    allowed = _COMMON_PROVIDER_ENVIRONMENT | _PROVIDER_AUTH_ENVIRONMENT[provider]
    environment = {
        key: value
        for key, value in os.environ.items()
        if key.upper() in allowed
    }
    # Provider lanes may run concurrently.  Prevent numerical libraries loaded
    # by either CLI or a plugin from multiplying process-level parallelism.
    environment["OMP_NUM_THREADS"] = "1"
    environment["MKL_NUM_THREADS"] = "1"
    environment["OPENBLAS_NUM_THREADS"] = "1"
    return environment


def _run(
    command: list[str],
    *,
    prompt: str,
    cwd: Path,
    timeout_seconds: int,
) -> subprocess.CompletedProcess[str]:
    process: subprocess.Popen[str] | None = None
    try:
        process = owned_popen(
            command,
            text=True,
            encoding="utf-8",
            errors=WireToken.LOWER_STRICT.value,
            cwd=str(cwd),
            env=_clean_environment(command[0]),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        stdout, stderr = process.communicate(
            input=prompt, timeout=timeout_seconds
        )
        quiesce_owned_process(process)
        return subprocess.CompletedProcess(
            command, process.returncode, stdout, stderr
        )
    except (OSError, OwnedProcessError, subprocess.SubprocessError) as error:
        if process is not None:
            try:
                quiesce_owned_process(process)
            except OwnedProcessError:
                pass
        raise ProviderInvocationError(
            f"provider process {command[0]!r} could not complete"
        ) from error


def _codex_output_schema(schema: Mapping[str, Any]) -> tuple[dict[str, Any], bool]:
    """Omit uniqueItems on the Codex wire and flag required local validation."""
    projected = json.loads(json.dumps(schema, ensure_ascii=False, allow_nan=False))
    changed = False

    def visit(node: object) -> None:
        nonlocal changed
        if not isinstance(node, dict):
            return
        if "uniqueItems" in node:
            del node["uniqueItems"]
            changed = True
        # These containers contain schemas, while const/enum/default/examples
        # contain instance data. A property named uniqueItems is also data here.
        for keyword in (
            "properties", "patternProperties", "$defs", "definitions",
            "dependentSchemas", "dependencies",
        ):
            children = node.get(keyword)
            if isinstance(children, dict):
                for child in children.values():
                    visit(child)
        for keyword in ("allOf", "anyOf", "oneOf", "prefixItems"):
            children = node.get(keyword)
            if isinstance(children, list):
                for child in children:
                    visit(child)
        for keyword in (
            "items", "additionalItems", "additionalProperties", "contains",
            "not", "if", "then", "else", "propertyNames",
            "unevaluatedItems", "unevaluatedProperties", "contentSchema",
        ):
            child = node.get(keyword)
            if keyword == "items" and isinstance(child, list):
                for item in child:
                    visit(item)
            else:
                visit(child)

    visit(projected)
    return projected, changed


_CODEX_SCIENTIFIC_LANE_INSTRUCTIONS = (
    "Perform bounded scientific JSON reasoning using only the supplied packet. "
    "Do not use tools, access the filesystem, or perform repository maintenance. "
    "uncertainties and missing_evidence must describe research limitations only, "
    "not operational notes. Return only JSON matching the output schema, respect "
    "the supplied evidence limits, and do not invent scientific facts."
)


def _codex(
    *,
    model_id: str,
    effort: str,
    prompt: str,
    schema: Mapping[str, Any],
    cwd: Path,
    timeout_seconds: int,
) -> dict[str, Any]:
    wire_schema, requires_local_validation = _codex_output_schema(schema)
    with tempfile.TemporaryDirectory(prefix="efoundry-codex-") as directory:
        root = Path(directory)
        schema_path = root / "answer.schema.json"
        output_path = root / "answer.json"
        schema_path.write_text(
            json.dumps(wire_schema, ensure_ascii=False, allow_nan=False),
            encoding="utf-8",
        )
        command = [
            WireToken.LOWER_CODEX.value,
            "exec",
            "--ephemeral",
            "--ignore-user-config",
            "--disable",
            "shell_tool",
            "--sandbox",
            "read-only",
            "--ignore-rules",
            # The lane runs from a new ephemeral directory that deliberately
            # is not a Git checkout.  Codex otherwise refuses before model
            # dispatch, even though the process is already ephemeral,
            # tool-isolated, and read-only.
            "--skip-git-repo-check",
            "-C",
            str(root),
            "-m",
            model_id,
            "-c",
            f'model_reasoning_effort="{effort}"',
            "-c",
            "developer_instructions=" + json.dumps(_CODEX_SCIENTIFIC_LANE_INSTRUCTIONS),
            *_codex_transport_arguments(),
            "--output-schema",
            str(schema_path),
            "-o",
            str(output_path),
            "-",
        ]
        completed = _run(
            command, prompt=prompt, cwd=root, timeout_seconds=timeout_seconds
        )
        if completed.returncode != 0 or not output_path.is_file():
            raise _process_failure("Codex", completed)
        try:
            value = json.loads(output_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise ProviderInvocationError("Codex lane returned invalid JSON") from error
        result = _finite_object(value, "Codex lane")
        if requires_local_validation:
            try:
                validate(result, schema)
            except SchemaError as error:
                raise ProviderInvocationError("Codex lane requested an invalid JSON Schema") from error
            except ValidationError as error:
                raise ProviderInvocationError("Codex lane returned JSON outside the requested schema") from error
        return result


def _codex_transport_arguments() -> list[str]:
    """Carry only OCX's routing settings into the isolated Codex process.

    OCX currently launches Codex by configuring its built-in openai_base_url;
    there is no `ocx codex` command. Ignoring user config previously dropped
    that route and sent research calls directly to the native account instead.
    OAuth and account selection remain inside the running OCX proxy.
    """
    transport = os.environ.get("EFOUNDRY_CODEX_TRANSPORT", "ocx")
    if transport == "direct":
        return []
    if transport != "ocx":
        raise ProviderInvocationError("unknown Codex transport", failure_code="CODEX_TRANSPORT_INVALID")
    codex_root = Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex")))
    try:
        with (codex_root / "config.toml").open("rb") as stream:
            configuration = tomllib.load(stream)
        endpoint = configuration.get("openai_base_url")
        parsed = urlsplit(endpoint if isinstance(endpoint, str) else "")
        if (parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "localhost", "::1"}
                or parsed.username or parsed.password or parsed.query or parsed.fragment
                or parsed.path.rstrip("/") not in {"/v1", "/backend-api/codex"}):
            raise ValueError("no OCX loopback route")
        arguments = ["-c", f"openai_base_url={json.dumps(endpoint)}"]
        catalog = configuration.get("model_catalog_json")
        if isinstance(catalog, str):
            catalog_path = Path(catalog)
            if not catalog_path.is_absolute():
                catalog_path = codex_root / catalog_path
            if not catalog_path.is_file():
                raise ValueError("OCX model catalog is unavailable")
            arguments.extend(["-c", f"model_catalog_json={json.dumps(str(catalog_path))}"])
        return arguments
    except (OSError, ValueError) as error:
        raise ProviderInvocationError(
            "OCX routing is unavailable; start/configure OCX before this research run.",
            failure_code="OCX_ROUTE_UNAVAILABLE",
        ) from error


def _claude(
    *,
    model_id: str,
    effort: str,
    prompt: str,
    schema: Mapping[str, Any],
    cwd: Path,
    timeout_seconds: int,
) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="efoundry-claude-") as directory:
        root = Path(directory)
        command = [
            WireToken.LOWER_CLAUDE.value,
            "-p",
            "--model",
            model_id,
            "--effort",
            effort,
            "--tools",
            "",
            "--no-session-persistence",
            "--safe-mode",
            "--setting-sources",
            "",
            "--output-format",
            "json",
            "--json-schema",
            json.dumps(schema, ensure_ascii=False, allow_nan=False),
        ]
        completed = _run(
            command, prompt=prompt, cwd=root, timeout_seconds=timeout_seconds
        )
    if completed.returncode != 0:
        raise _process_failure("Claude", completed)
    try:
        envelope = json.loads(completed.stdout)
    except ValueError as error:
        raise ProviderInvocationError("Claude lane returned invalid JSON") from error
    if type(envelope) is dict and type(envelope.get("structured_output")) is dict:
        envelope = envelope["structured_output"]
    elif type(envelope) is dict and type(envelope.get("result")) is str:
        try:
            envelope = json.loads(envelope["result"])
        except ValueError:
            pass
    return _finite_object(envelope, "Claude lane")


def invoke_provider_cli(
    *,
    provider: str,
    model_id: str,
    effort: str,
    prompt: str,
    output_schema: Mapping[str, Any],
    workspace: str | Path | None = None,
    timeout_seconds: int = 1800,
) -> dict[str, Any]:
    """Invoke one exact provider lane without fallback or model substitution."""
    if provider not in {"openai_codex_cli", "anthropic_claude_cli"}:
        raise ProviderInvocationError(f"unsupported provider {provider!r}")
    if (
        type(model_id) is not str
        or not model_id
        or model_id.strip() != model_id
        or model_id in {"default", WireToken.LOWER_LATEST.value}
    ):
        raise ProviderInvocationError("an exact model identifier is required")
    if provider == "anthropic_claude_cli" and model_id.casefold() in {
        "opus",
        "sonnet",
        "haiku",
        "fable",
    }:
        raise ProviderInvocationError(
            "Claude family aliases are not exact exposed model identifiers"
        )
    if type(effort) is not str or not effort or effort.strip() != effort:
        raise ProviderInvocationError("an exact reasoning effort is required")
    if type(prompt) is not str or not prompt:
        raise ProviderInvocationError("provider prompt is empty")
    cwd = Path(workspace or Path.cwd()).resolve(strict=True)
    if provider == "openai_codex_cli":
        return _codex(
            model_id=model_id,
            effort=effort,
            prompt=prompt,
            schema=output_schema,
            cwd=cwd,
            timeout_seconds=timeout_seconds,
        )
    return _claude(
        model_id=model_id,
        effort=effort,
        prompt=prompt,
        schema=output_schema,
        cwd=cwd,
        timeout_seconds=timeout_seconds,
    )


__all__ = ["ProviderInvocationError", "invoke_provider_cli"]
