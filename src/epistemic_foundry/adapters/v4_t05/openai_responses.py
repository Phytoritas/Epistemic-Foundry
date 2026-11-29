"""Concrete OpenAI Responses transport for one already-selected T05 model.

This module is a leaf runtime adapter.  It does not choose a provider or model,
alter a sealed run, drive evolution, evaluate a candidate, or promote a result.
The native evolution driver may inject it only after selecting one disclosure
from the qualified ``EvolutionRunSpec``.
"""

from __future__ import annotations

from epistemic_foundry.domain.vocabularies import WireToken

import json
import math
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Mapping

from ...budgets.secrets import SecretLeak, assert_no_secret_material
from ...domain.hashing import is_schema_digest, sha256_hex
from ...providers.untrusted import wrap_untrusted
from .runtime import MAX_RUNTIME_ARTIFACT_BYTES

OPENAI_RESPONSES_ADAPTER_VERSION = "1.0.0"

_OPENAI_RESPONSES_ENDPOINT = "https://api.openai.com/v1/responses"
_REMOTE_MODEL_FIELDS = frozenset(
    {
        "provider",
        "exact_exposed_model_identifier",
        "exposed_snapshot_or_revision",
        "adapter_version",
        "adapter_hash",
        "decoding_parameters",
        "capability_report_hash",
        "reproducibility_class",
    }
)
_SUPPORTED_DECODING_FIELDS = frozenset(
    {
        "max_output_tokens",
        "reasoning_effort",
        "reasoning_summary",
        "temperature",
        "text_verbosity",
        "top_p",
    }
)
_REASONING_EFFORTS = frozenset(
    {"none", "minimal", "low", "medium", "high", "xhigh", "max"}
)
_REASONING_SUMMARIES = frozenset({"auto", "concise", "detailed"})
_TEXT_VERBOSITIES = frozenset({"low", "medium", "high"})


class ProviderCallRefused(RuntimeError):
    """The concrete provider call could not satisfy its sealed runtime contract."""


def _refuse(message: str) -> None:
    raise ProviderCallRefused(message) from None


def _plain_object(value: object, label: str) -> dict[str, Any]:
    if type(value) is not dict:
        _refuse(f"{label} must be a plain object")
    return value


def _exact_text(value: object, label: str) -> str:
    if type(value) is not str or not value:
        _refuse(f"{label} must be a non-empty built-in string")
    return value


def _nonnegative_integer(value: object, label: str) -> int:
    if type(value) is not int or value < 0:
        _refuse(f"{label} must be a non-negative built-in integer")
    return value


def _finite_number(
    value: object,
    label: str,
    *,
    minimum: float,
    maximum: float,
) -> int | float:
    if type(value) not in (int, float):
        _refuse(f"{label} must be a finite built-in number")
    if type(value) is float and not math.isfinite(value):
        _refuse(f"{label} must be a finite built-in number")
    if value < minimum or value > maximum:
        _refuse(f"{label} is outside the supported range")
    return value


def _reject_json_constant(value: str) -> None:
    raise ValueError(f"non-finite JSON value {value!r} is forbidden")


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON member {key!r}")
        result[key] = value
    return result


def openai_responses_adapter_hash() -> str:
    """Return the digest sealed as this disclosure's ``adapter_hash``."""
    try:
        module_bytes = Path(__file__).read_bytes()
    except OSError:
        _refuse("the installed OpenAI Responses adapter bytes are unavailable")
    return sha256_hex(module_bytes)


def _validate_remote_model(remote_model: Mapping[str, Any]) -> tuple[str, dict[str, Any]]:
    disclosure = _plain_object(remote_model, "remote_model")
    if any(type(key) is not str for key in disclosure):
        _refuse("remote_model keys must be built-in strings")
    observed = frozenset(disclosure)
    if observed != _REMOTE_MODEL_FIELDS:
        _refuse("remote_model does not have the required closed shape")

    if disclosure["provider"] != "openai":
        _refuse("remote_model.provider is not openai")
    model = _exact_text(
        disclosure["exact_exposed_model_identifier"],
        "remote_model.exact_exposed_model_identifier",
    )
    if disclosure["adapter_version"] != OPENAI_RESPONSES_ADAPTER_VERSION:
        _refuse("remote_model.adapter_version does not name this adapter")
    adapter_hash = disclosure["adapter_hash"]
    if type(adapter_hash) is not str or not is_schema_digest(adapter_hash):
        _refuse("remote_model.adapter_hash is invalid")
    if adapter_hash != openai_responses_adapter_hash():
        _refuse("remote_model.adapter_hash does not bind the installed adapter bytes")
    capability_hash = disclosure["capability_report_hash"]
    if type(capability_hash) is not str or not is_schema_digest(capability_hash):
        _refuse("remote_model.capability_report_hash is invalid")

    snapshot = disclosure["exposed_snapshot_or_revision"]
    reproducibility = disclosure["reproducibility_class"]
    if snapshot is None:
        if reproducibility != WireToken.LOWER_PROVIDER_VERSIONED_NOT_BYTE_PINNED.value:
            _refuse("an unpinned provider model must declare its reproducibility class")
    else:
        if type(snapshot) is not str or not snapshot:
            _refuse("remote_model.exposed_snapshot_or_revision is invalid")
        if snapshot != model:
            _refuse("the Responses API cannot verify a snapshot distinct from the model ID")
        if reproducibility != WireToken.LOWER_PROVIDER_SNAPSHOT_PINNED.value:
            _refuse("a pinned provider model must declare its reproducibility class")

    decoding = _plain_object(
        disclosure["decoding_parameters"],
        "remote_model.decoding_parameters",
    )
    if any(type(key) is not str for key in decoding):
        _refuse("remote_model.decoding_parameters keys must be built-in strings")
    unsupported = frozenset(decoding) - _SUPPORTED_DECODING_FIELDS
    if unsupported:
        _refuse("remote_model contains decoding parameters unsupported by this adapter")
    if "max_output_tokens" not in decoding:
        _refuse("remote_model.decoding_parameters.max_output_tokens is required")
    return model, decoding.copy()


def _provider_request(
    *,
    model: str,
    instructions: str,
    input_text: str,
    decoding: dict[str, Any],
) -> dict[str, Any]:
    max_output_tokens = decoding["max_output_tokens"]
    if type(max_output_tokens) is not int or max_output_tokens <= 0:
        _refuse("max_output_tokens must be a positive built-in integer")

    payload: dict[str, Any] = {
        "input": input_text,
        "instructions": instructions,
        "max_output_tokens": max_output_tokens,
        WireToken.LOWER_MODEL.value: model,
        "parallel_tool_calls": False,
        "store": False,
        "stream": False,
        "tool_choice": "none",
        "tools": [],
        "truncation": WireToken.LOWER_DISABLED.value,
    }
    if "temperature" in decoding:
        payload["temperature"] = _finite_number(
            decoding["temperature"],
            "temperature",
            minimum=0,
            maximum=2,
        )
    if "top_p" in decoding:
        payload["top_p"] = _finite_number(
            decoding["top_p"],
            "top_p",
            minimum=0,
            maximum=1,
        )

    reasoning: dict[str, str] = {}
    if "reasoning_effort" in decoding:
        effort = decoding["reasoning_effort"]
        if type(effort) is not str or effort not in _REASONING_EFFORTS:
            _refuse("reasoning_effort is unsupported")
        reasoning["effort"] = effort
    if "reasoning_summary" in decoding:
        summary = decoding["reasoning_summary"]
        if type(summary) is not str or summary not in _REASONING_SUMMARIES:
            _refuse("reasoning_summary is unsupported")
        reasoning["summary"] = summary
    if reasoning:
        payload["reasoning"] = reasoning

    if "text_verbosity" in decoding:
        verbosity = decoding["text_verbosity"]
        if type(verbosity) is not str or verbosity not in _TEXT_VERBOSITIES:
            _refuse("text_verbosity is unsupported")
        payload["text"] = {"verbosity": verbosity}
    return payload


def _parse_response(raw_bytes: bytes, expected_model: str) -> dict[str, Any]:
    try:
        parsed = json.loads(
            raw_bytes.decode("utf-8", errors=WireToken.LOWER_STRICT.value),
            object_pairs_hook=_unique_object,
            parse_constant=_reject_json_constant,
        )
    except (UnicodeDecodeError, ValueError, RecursionError):
        _refuse("OpenAI returned invalid UTF-8 JSON")
    response = _plain_object(parsed, "OpenAI response")
    if response.get("status") != WireToken.LOWER_COMPLETED.value:
        _refuse("OpenAI response did not complete")
    if response.get(WireToken.LOWER_MODEL.value) != expected_model:
        _refuse("OpenAI response model differs from the sealed model")
    response_id = _exact_text(response.get("id"), "OpenAI response.id")

    output = response.get("output")
    if type(output) is not list:
        _refuse("OpenAI response.output must be an array")
    text_parts: list[str] = []
    for item in output:
        output_item = _plain_object(item, "OpenAI response output item")
        item_type = output_item.get("type")
        if item_type == "reasoning":
            continue
        if item_type != "message" or output_item.get("role") != "assistant":
            _refuse("OpenAI response contains an unsupported output item")
        content = output_item.get("content")
        if type(content) is not list:
            _refuse("OpenAI response message content must be an array")
        for part in content:
            content_part = _plain_object(part, "OpenAI response content item")
            if content_part.get("type") == "refusal":
                _refuse("OpenAI refused the model request")
            if content_part.get("type") != "output_text":
                _refuse("OpenAI response contains unsupported message content")
            text_parts.append(
                _exact_text(content_part.get("text"), "OpenAI response output_text")
            )
    if not text_parts:
        _refuse("OpenAI response contains no output text")

    usage = _plain_object(response.get("usage"), "OpenAI response.usage")
    input_tokens = _nonnegative_integer(
        usage.get("input_tokens"), "OpenAI response.usage.input_tokens"
    )
    output_tokens = _nonnegative_integer(
        usage.get("output_tokens"), "OpenAI response.usage.output_tokens"
    )
    cached_input_tokens: int | None = None
    input_details = usage.get("input_tokens_details")
    if input_details is not None:
        details = _plain_object(input_details, "OpenAI response input token details")
        if "cached_tokens" in details:
            cached_input_tokens = _nonnegative_integer(
                details["cached_tokens"],
                "OpenAI response cached input tokens",
            )
    reasoning_output_tokens: int | None = None
    output_details = usage.get("output_tokens_details")
    if output_details is not None:
        details = _plain_object(output_details, "OpenAI response output token details")
        if "reasoning_tokens" in details:
            reasoning_output_tokens = _nonnegative_integer(
                details["reasoning_tokens"],
                "OpenAI response reasoning output tokens",
            )

    return {
        "cached_input_tokens": cached_input_tokens,
        "input_tokens": input_tokens,
        WireToken.LOWER_MODEL.value: expected_model,
        "output_text": wrap_untrusted(
            "".join(text_parts),
            origin=f"openai-responses:{response_id}",
            provenance_id=response_id,
        ),
        "output_tokens": output_tokens,
        "provider": "openai",
        "provider_response_id": response_id,
        "reasoning_output_tokens": reasoning_output_tokens,
    }


def invoke_openai_response(
    *,
    remote_model: Mapping[str, Any],
    instructions: str,
    input_text: str,
    api_key: str,
    timeout_seconds: float,
) -> dict[str, Any]:
    """Invoke one sealed OpenAI model without selecting or mutating authority."""
    model, decoding = _validate_remote_model(remote_model)
    instruction_text = _exact_text(instructions, "instructions")
    prompt_text = _exact_text(input_text, "input_text")
    if (
        len(instruction_text.encode("utf-8")) > MAX_RUNTIME_ARTIFACT_BYTES
        or len(prompt_text.encode("utf-8")) > MAX_RUNTIME_ARTIFACT_BYTES
    ):
        _refuse("OpenAI request text exceeds the bounded runtime artifact size")
    credential = _exact_text(api_key, "api_key")
    if not credential.strip():
        _refuse("api_key must contain non-whitespace text")
    timeout = _finite_number(
        timeout_seconds,
        "timeout_seconds",
        minimum=0.001,
        maximum=600,
    )

    payload = _provider_request(
        model=model,
        instructions=instruction_text,
        input_text=prompt_text,
        decoding=decoding,
    )
    try:
        assert_no_secret_material(payload, known_secret_values=(credential,))
    except SecretLeak:
        _refuse("OpenAI request content contains the API credential")
    try:
        request_bytes = json.dumps(
            payload,
            ensure_ascii=False,
            allow_nan=False,
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
    except (TypeError, ValueError, RecursionError):
        _refuse("OpenAI request is not finite JSON")
    if len(request_bytes) > MAX_RUNTIME_ARTIFACT_BYTES:
        _refuse("OpenAI request exceeds the bounded runtime artifact size")

    request = urllib.request.Request(
        _OPENAI_RESPONSES_ENDPOINT,
        data=request_bytes,
        headers={
            "Accept": "application/json",
            "Authorization": f"Bearer {credential}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    started_ns = time.monotonic_ns()
    try:
        with urllib.request.urlopen(request, timeout=timeout) as provider_response:
            status_code = provider_response.getcode()
            if type(status_code) is not int or not 200 <= status_code < 300:
                _refuse("OpenAI returned a non-success HTTP status")
            raw_response = provider_response.read(MAX_RUNTIME_ARTIFACT_BYTES + 1)
    except ProviderCallRefused:
        raise
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError):
        _refuse("OpenAI request failed")
    latency_ms = max(0, (time.monotonic_ns() - started_ns) // 1_000_000)
    if len(raw_response) > MAX_RUNTIME_ARTIFACT_BYTES:
        _refuse("OpenAI response exceeds the bounded runtime artifact size")

    result = _parse_response(raw_response, model)
    result["latency_ms"] = latency_ms
    return result


__all__ = [
    "OPENAI_RESPONSES_ADAPTER_VERSION",
    "ProviderCallRefused",
    "invoke_openai_response",
    "openai_responses_adapter_hash",
]
