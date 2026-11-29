from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

import epistemic_foundry.adapters.v4_t05.provider_cli as provider_cli


def test_codex_lane_allows_its_ephemeral_non_repository_workdir(monkeypatch) -> None:
    monkeypatch.setenv("EFOUNDRY_CODEX_TRANSPORT", "direct")
    observed: dict[str, object] = {}

    def complete(command, *, prompt, cwd, timeout_seconds):
        observed.update(
            command=list(command),
            prompt=prompt,
            cwd=cwd,
            timeout_seconds=timeout_seconds,
        )
        output_path = Path(command[command.index("-o") + 1])
        output_path.write_text(json.dumps({"answer": "bounded"}), encoding="utf-8")
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr(provider_cli, "_run", complete)

    prompt = 'Use only the supplied public evidence.\n{"claim": "원문 그대로"}'
    result = provider_cli.invoke_provider_cli(
        provider="openai_codex_cli",
        model_id="gpt-exact-test-model",
        effort="high",
        prompt=prompt,
        output_schema={
            "additionalProperties": False,
            "properties": {"answer": {"type": "string"}},
            "required": ["answer"],
            "type": "object",
        },
    )

    command = observed["command"]
    assert isinstance(command, list)
    assert "--ephemeral" in command
    assert "--ignore-user-config" in command
    assert command[command.index("--disable") + 1] == "shell_tool"
    instruction_values = [
        command[index + 1].split("=", 1)[1]
        for index, value in enumerate(command)
        if value == "-c" and command[index + 1].startswith("developer_instructions=")
    ]
    assert len(instruction_values) == 1
    assert json.loads(instruction_values[0]) == provider_cli._CODEX_SCIENTIFIC_LANE_INSTRUCTIONS
    assert observed["prompt"] == prompt
    assert command[command.index("--sandbox") + 1] == "read-only"
    assert "--ignore-rules" in command
    assert "--skip-git-repo-check" in command
    assert not (Path(observed["cwd"]) / ".git").exists()
    assert result == {"answer": "bounded"}


def test_codex_stream_failure_ignores_echoed_research_prompt() -> None:
    # The provider can echo the supplied prompt before reporting a stream error.
    stderr = (
        "OpenAI Codex\n--------\nuser\n"
        '{"competing_explanation": "substrate limitation", '
        '"instruction": "Assess substrate limitation using the supplied evidence."}\n'
        "ERROR: stream disconnected before completion: adapter_eof\n"
    )
    completed = subprocess.CompletedProcess(["codex"], 1, "", stderr)

    error = provider_cli._process_failure("Codex", completed)

    assert error.failure_code == "PROVIDER_STREAM_INCOMPLETE"
    assert "substrate" not in str(error)


def test_last_terminal_error_is_authoritative() -> None:
    completed = subprocess.CompletedProcess(
        ["codex"], 1, "",
        "ERROR: rate limit exceeded\nRetrying...\n"
        "ERROR: stream disconnected before completion: adapter_eof\n",
    )

    assert provider_cli._process_failure("Codex", completed).failure_code == "PROVIDER_STREAM_INCOMPLETE"


@pytest.mark.parametrize(
    ("diagnostic", "expected"),
    [
        ("ERROR: You've hit your usage limit.", "PROVIDER_USAGE_LIMIT"),
        ("ERROR: insufficient_quota", "PROVIDER_USAGE_LIMIT"),
        ("Error: Your credit balance is too low.", "PROVIDER_USAGE_LIMIT"),
        ("ERROR: rate limit exceeded", "PROVIDER_USAGE_LIMIT"),
        ("ERROR: not authenticated", "PROVIDER_AUTHENTICATION_REQUIRED"),
        ("ERROR: authentication failed", "PROVIDER_AUTHENTICATION_REQUIRED"),
        ("ERROR: invalid api key", "PROVIDER_AUTHENTICATION_REQUIRED"),
        ("ERROR: login required", "PROVIDER_AUTHENTICATION_REQUIRED"),
        ("ERROR: substrate limitation", "PROVIDER_INVOCATION_FAILED"),
        ("ERROR: unknown failure", "PROVIDER_INVOCATION_FAILED"),
    ],
)
def test_terminal_provider_failure_categories(diagnostic: str, expected: str) -> None:
    completed = subprocess.CompletedProcess(["codex"], 1, "", diagnostic)

    assert provider_cli._process_failure("Codex", completed).failure_code == expected


@pytest.mark.parametrize("stream", ["stdout", "stderr"])
def test_research_prose_does_not_classify_provider_failure(stream: str) -> None:
    prose = (
        "Substrate limitation may set the rate limit of assimilation.\n"
        "Discuss usage limit, credit balance, authentication failed and adapter_eof as text."
    )
    completed = subprocess.CompletedProcess(
        ["codex"], 1, prose if stream == "stdout" else "", prose if stream == "stderr" else "",
    )

    assert provider_cli._process_failure("Codex", completed).failure_code == "PROVIDER_INVOCATION_FAILED"


@pytest.mark.parametrize(
    ("envelope", "expected"),
    [
        ({"error": {"type": "rate_limit_error", "message": "Too many requests"}}, "PROVIDER_USAGE_LIMIT"),
        ({"error": {"code": "insufficient_quota"}}, "PROVIDER_USAGE_LIMIT"),
        ({"error": "invalid_api_key"}, "PROVIDER_AUTHENTICATION_REQUIRED"),
        ({"type": "error", "message": "authentication failed"}, "PROVIDER_AUTHENTICATION_REQUIRED"),
        ({"type": "result", "is_error": True, "result": "Credit balance too low"}, "PROVIDER_USAGE_LIMIT"),
        ({"type": "result", "is_error": True, "errors": ["login required"]}, "PROVIDER_AUTHENTICATION_REQUIRED"),
        ({"type": "result", "is_error": False, "result": "rate limit"}, "PROVIDER_INVOCATION_FAILED"),
        ({"result": "rate limit", "prompt": "insufficient_quota"}, "PROVIDER_INVOCATION_FAILED"),
    ],
)
def test_structured_provider_error_categories(envelope: dict, expected: str) -> None:
    completed = subprocess.CompletedProcess(["claude"], 1, json.dumps(envelope, indent=2), "")

    assert provider_cli._process_failure("Claude", completed).failure_code == expected


@pytest.mark.parametrize("route", ["/v1", "/v1/", "/backend-api/codex", "/backend-api/codex/"])
def test_ocx_transport_preserves_supported_configured_endpoint(monkeypatch, tmp_path: Path, route: str) -> None:
    endpoint = f"http://127.0.0.1:10100{route}"
    (tmp_path / "config.toml").write_text(
        f"openai_base_url = {json.dumps(endpoint)}\n", encoding="utf-8",
    )
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    monkeypatch.setenv("EFOUNDRY_CODEX_TRANSPORT", "ocx")

    assert provider_cli._codex_transport_arguments() == ["-c", f"openai_base_url={json.dumps(endpoint)}"]


@pytest.mark.parametrize("route", ["/", "/arbitrary", "/v1/responses", "/backend-api", "/backend-api/codex/other"])
def test_ocx_transport_rejects_arbitrary_configured_paths(monkeypatch, tmp_path: Path, route: str) -> None:
    endpoint = f"http://127.0.0.1:10100{route}"
    (tmp_path / "config.toml").write_text(
        f"openai_base_url = {json.dumps(endpoint)}\n", encoding="utf-8",
    )
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    monkeypatch.setenv("EFOUNDRY_CODEX_TRANSPORT", "ocx")

    with pytest.raises(provider_cli.ProviderInvocationError) as raised:
        provider_cli._codex_transport_arguments()

    assert raised.value.failure_code == "OCX_ROUTE_UNAVAILABLE"


@pytest.mark.parametrize("duplicate", [False, True], ids=["unique", "duplicate"])
def test_codex_projects_schema_keywords_and_preserves_original_contract(monkeypatch, duplicate: bool) -> None:
    monkeypatch.setenv("EFOUNDRY_CODEX_TRANSPORT", "direct")
    schema = {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "claims": {
                "type": "array", "minItems": 1, "maxItems": 3, "uniqueItems": True,
                "items": {"$ref": "#/$defs/claim"},
            },
            "uniqueItems": {"type": "string", "enum": ["preserved"]},
            "payload": {"const": {"uniqueItems": True}, "enum": [{"uniqueItems": True}]},
        },
        "required": ["claims", "uniqueItems", "payload"],
        "$defs": {
            "claim": {
                "type": "object", "additionalProperties": False,
                "properties": {
                    "ids": {"type": "array", "items": {"type": "string"}, "uniqueItems": True},
                },
                "required": ["ids"],
            },
        },
    }
    original = json.dumps(schema, sort_keys=True)
    expected_wire = json.loads(original)
    del expected_wire["properties"]["claims"]["uniqueItems"]
    del expected_wire["$defs"]["claim"]["properties"]["ids"]["uniqueItems"]
    answer = {
        "claims": [{"ids": ["E1", "E1" if duplicate else "E2"]}],
        "uniqueItems": "preserved", "payload": {"uniqueItems": True},
    }

    def complete(command, *, prompt, cwd, timeout_seconds):
        wire_path = Path(command[command.index("--output-schema") + 1])
        assert json.loads(wire_path.read_text(encoding="utf-8")) == expected_wire
        Path(command[command.index("-o") + 1]).write_text(json.dumps(answer), encoding="utf-8")
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr(provider_cli, "_run", complete)
    def invoke():
        return provider_cli.invoke_provider_cli(
            provider="openai_codex_cli", model_id="gpt-exact-test-model", effort="high",
            prompt="Use only the supplied public evidence.", output_schema=schema,
        )

    if duplicate:
        with pytest.raises(provider_cli.ProviderInvocationError, match="outside the requested schema"):
            invoke()
    else:
        assert invoke() == answer
    assert json.dumps(schema, sort_keys=True) == original


def test_codex_wraps_invalid_original_schema_after_projection(monkeypatch) -> None:
    monkeypatch.setenv("EFOUNDRY_CODEX_TRANSPORT", "direct")

    def complete(command, *, prompt, cwd, timeout_seconds):
        Path(command[command.index("-o") + 1]).write_text("{}", encoding="utf-8")
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr(provider_cli, "_run", complete)

    with pytest.raises(provider_cli.ProviderInvocationError, match="invalid JSON Schema"):
        provider_cli.invoke_provider_cli(
            provider="openai_codex_cli", model_id="gpt-exact-test-model", effort="high",
            prompt="Use only the supplied public evidence.",
            output_schema={"type": "object", "uniqueItems": "invalid"},
        )


def test_claude_receives_original_schema_with_unique_items(monkeypatch) -> None:
    schema = {
        "type": "object", "properties": {
            "claims": {"type": "array", "items": {"type": "string"}, "uniqueItems": True},
        },
    }
    original = json.dumps(schema, sort_keys=True)

    def complete(command, *, prompt, cwd, timeout_seconds):
        assert json.loads(command[command.index("--json-schema") + 1]) == schema
        return subprocess.CompletedProcess(command, 0, json.dumps({"structured_output": {"claims": ["E1"]}}), "")

    monkeypatch.setattr(provider_cli, "_run", complete)
    result = provider_cli.invoke_provider_cli(
        provider="anthropic_claude_cli", model_id="claude-exact-test-model", effort="high",
        prompt="Use only the supplied public evidence.", output_schema=schema,
    )

    assert result == {"claims": ["E1"]}
    assert json.dumps(schema, sort_keys=True) == original
