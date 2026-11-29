"""Cross-authority regression coverage for the A-to-Z development pipeline.

The repository already owns one structural implementation-graph validator in
``tools/validate_spec_bundle.py``.  These tests deliberately reuse that owner
instead of creating a second graph implementation, and make the existing
validator part of the ordinary pytest/PR path.

The final test protects a different boundary: bytes included in the installed
payload are not equivalent to an installed handler being reachable.  After
cutover, the source composition must therefore advertise the exact merged
T01/T02 catalog rather than merely carrying dormant write-runtime bytes.
"""

from __future__ import annotations

from collections import Counter
import importlib.util
import json
from pathlib import Path
import re
import shutil
import subprocess

import yaml


ROOT = Path(__file__).resolve().parents[2]
VALIDATOR_PATH = ROOT / "tools" / "validate_spec_bundle.py"
MASTER_SPEC_PATH = ROOT / "MASTER_SPEC.md"
DEVELOPMENT_PATH = ROOT / "manifests" / "development_manifest.yaml"
ACCEPTANCE_PATH = ROOT / "manifests" / "acceptance_matrix.yaml"
PLUGIN_SOURCE_PATH = ROOT / "plugins" / "epistemic-foundry" / "src"
PLUGIN_BUILD_PATH = (
    ROOT / "plugins" / "epistemic-foundry" / "scripts" / "build.mjs"
)
PLUGIN_PAYLOAD_CLOSURE_PATH = (
    ROOT
    / "plugins"
    / "epistemic-foundry"
    / "scripts"
    / "payload-closure.mjs"
)
INSTALLED_AUTHORITY_PATH = PLUGIN_SOURCE_PATH / "installed-service-authority.mjs"
INSTALLED_FORGE_RUNTIME_PATH = PLUGIN_SOURCE_PATH / "installed-forge-runtime.mjs"
INSTALLED_COMPOSITION_PATHS = (
    PLUGIN_SOURCE_PATH / "cli.mjs",
    PLUGIN_SOURCE_PATH / "mcp-server.mjs",
)
T01_DESCRIPTOR_PATH = (
    ROOT
    / "packages"
    / "plugin-host"
    / "src"
    / "mcp"
    / "generated"
    / "tool-descriptors.json"
)
T02_DESCRIPTOR_PATH = (
    ROOT
    / "packages"
    / "plugin-host"
    / "src"
    / "mcp"
    / "write"
    / "generated"
    / "t02-tool-descriptors.json"
)
PACKAGED_MODULE_SOURCES = (
    (ROOT / "packages" / "foundry-kernel" / "src", "foundry-kernel"),
    (ROOT / "packages" / "plugin-host" / "src", "plugin-host"),
    (ROOT / "packages" / "workspace-map" / "src", "workspace-map"),
)

MASTER_INVENTORY_RE = re.compile(r"(?m)^- \*\*([A-Z]\d{2}) — ")
MASTER_TOTAL_RE = re.compile(r"Total: \*\*(\d+) work packages\*\*")


def _frozen_js_string_array(source: str, name: str) -> tuple[str, ...]:
    match = re.search(
        rf"const\s+{re.escape(name)}\s*=\s*Object\.freeze\(\[(.*?)\]\);",
        source,
        re.DOTALL,
    )
    assert match is not None, f"missing frozen JavaScript array: {name}"
    body = match.group(1)
    values = tuple(re.findall(r'"([^"\\]*(?:\\.[^"\\]*)*)"', body))
    assert values, f"{name} must contain string members"
    residual = re.sub(r'"[^"\\]*(?:\\.[^"\\]*)*"', "", body)
    assert re.fullmatch(r"[\s,]*", residual), f"{name} must be a string-only array"
    return values


def _object_argument_for_call(source: str, callee: str) -> str:
    match = re.search(rf"\b{re.escape(callee)}\s*\(\s*\{{", source)
    assert match is not None, f"missing object call: {callee}"
    start = source.find("{", match.start())
    depth = 0
    for index in range(start, len(source)):
        token = source[index]
        if token == "{":
            depth += 1
        elif token == "}":
            depth -= 1
            if depth == 0:
                return source[start + 1 : index]
    raise AssertionError(f"unterminated object call: {callee}")


def _load_yaml(path: Path) -> dict:
    document = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert isinstance(document, dict), f"{path} must contain a YAML object"
    return document


def _load_validator():
    spec = importlib.util.spec_from_file_location(
        "ef_a_to_z_validate_spec_bundle",
        VALIDATOR_PATH,
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _a_to_z_master_section() -> str:
    text = MASTER_SPEC_PATH.read_text(encoding="utf-8")
    marker = "# Part XIII — A–Z implementation graph"
    next_marker = "# Part XIV — Data and contract inventory"
    assert marker in text and next_marker in text
    return text.split(marker, 1)[1].split(next_marker, 1)[0]


def test_canonical_a_to_z_graph_validator_runs_inside_pytest() -> None:
    """CI must execute the existing graph validator, not merely ship it."""

    validator = _load_validator()
    errors: list[str] = []
    validator.EXPECTED.clear()
    validator.EXPECTED.update(validator.load_expected_counts(ROOT, errors))

    report: dict = {}
    work_package_ids = validator.validate_development(ROOT, errors, report)

    assert errors == [], "\n".join(errors)
    assert report["development"]["work_packages"] == len(work_package_ids)
    assert (
        report["development"]["work_packages"]
        == validator.EXPECTED["work_packages"]
    )


def test_master_spec_manifest_and_acceptance_inventory_stay_synchronized() -> None:
    """The three authorities must describe one A-to-Z package inventory."""

    development = _load_yaml(DEVELOPMENT_PATH)
    acceptance = _load_yaml(ACCEPTANCE_PATH)
    work_packages = development.get("work_packages")
    assert isinstance(work_packages, list) and work_packages

    manifest_ids = [item.get("id") for item in work_packages]
    assert all(isinstance(item, str) for item in manifest_ids)
    assert len(manifest_ids) == len(set(manifest_ids))

    master_section = _a_to_z_master_section()
    master_ids = MASTER_INVENTORY_RE.findall(master_section)
    assert Counter(master_ids) == Counter(manifest_ids)

    total_matches = MASTER_TOTAL_RE.findall(master_section)
    assert total_matches == [str(len(manifest_ids))]

    spec_bundle_gates = acceptance["release_levels"]["SPEC_BUNDLE"]["gates"]
    assert int(str(spec_bundle_gates["work_package_count"])) == len(manifest_ids)
    assert int(
        str(spec_bundle_gates["work_package_cycle_or_missing_dependency_errors"])
    ) == 0

    declared_work_package_gates = acceptance.get("work_package_gates", {})
    assert isinstance(declared_work_package_gates, dict)
    assert set(declared_work_package_gates) <= set(manifest_ids)


def test_source_mcp_process_advertises_the_composed_catalog_after_cutover(
    tmp_path: Path,
) -> None:
    """The executable source composition reaches the merged T01/T02 surface."""

    node = shutil.which("node")
    assert node is not None, "the pinned Node runtime is required"
    payload = tmp_path / "payload"
    shutil.copytree(PLUGIN_SOURCE_PATH, payload)
    for source, relative in PACKAGED_MODULE_SOURCES:
        shutil.copytree(source, payload / relative)

    request = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
    completed = subprocess.run(
        [node, str(payload / "mcp-server.mjs")],
        input=f"{json.dumps(request, separators=(',', ':'))}\n",
        capture_output=True,
        check=False,
        encoding="utf-8",
        timeout=15,
    )
    assert completed.returncode == 0, completed.stderr
    responses = [
        json.loads(line)
        for line in completed.stdout.splitlines()
        if line.strip()
    ]
    assert len(responses) == 1
    response = responses[0]
    assert response.get("id") == 1
    assert "error" not in response

    t01_tools = json.loads(T01_DESCRIPTOR_PATH.read_text(encoding="utf-8"))["tools"]
    t02_tools = json.loads(T02_DESCRIPTOR_PATH.read_text(encoding="utf-8"))["tools"]
    composed_tools = [*t01_tools, *t02_tools]
    assert len(t01_tools) == 13
    assert len(t02_tools) == 11
    assert len(composed_tools) == 24
    assert response["result"]["tools"] == composed_tools


def test_installed_authority_sources_are_in_the_build_and_runtime_closure() -> None:
    """The installed entrypoints construct authority outside the runtime API."""

    build_source = PLUGIN_BUILD_PATH.read_text(encoding="utf-8")
    payload_closure_source = PLUGIN_PAYLOAD_CLOSURE_PATH.read_text(encoding="utf-8")
    foundry_kernel_files = _frozen_js_string_array(
        payload_closure_source,
        "FOUNDRY_KERNEL_FILES",
    )
    copied_plugin_files = _frozen_js_string_array(payload_closure_source, "COPIED")
    assert "capabilities/local-installed-service-profile.mjs" in foundry_kernel_files
    assert "installed-service-authority.mjs" in copied_plugin_files

    closure_import = re.search(
        r'import\s*\{(?P<names>.*?)\}\s*from\s*"\./payload-closure\.mjs";',
        build_source,
        re.DOTALL,
    )
    assert closure_import is not None, "build must import the shared payload closure"
    imported_names = set(re.findall(r"\b[A-Z][A-Z0-9_]*\b", closure_import["names"]))
    for inventory_name in ("FOUNDRY_KERNEL_FILES", "COPIED"):
        assert inventory_name in imported_names
        assert re.search(
            rf"\b{inventory_name}\b",
            build_source[closure_import.end() :],
        ), f"build imports but does not consume {inventory_name}"

    for composition_path in INSTALLED_COMPOSITION_PATHS:
        source = composition_path.read_text(encoding="utf-8")
        runtime_options = _object_argument_for_call(
            source,
            "createInstalledMcpRuntime",
        )
        assert re.search(r"(?m)^\s*callerAuthorityPort\s*,", runtime_options)
        assert re.search(r"(?m)^\s*pluginRoot\s*[:,]", runtime_options)
        assert re.search(r"(?m)^\s*pluginData\s*[:,]", runtime_options)
        assert re.search(r"(?m)^\s*workspaceRoot\s*[:,]", runtime_options)
        assert re.search(r"\bworkspaceSelector\s*:", runtime_options) is None


def test_installed_authority_source_keeps_fail_closed_qualification_guards() -> None:
    """Only exact installed main entrypoints can mint the built-in authority."""

    authority_source = INSTALLED_AUTHORITY_PATH.read_text(encoding="utf-8")
    context_guards = (
        r"normalized\s*===\s*null\s*\|\|\s*!catalogQualified\(\)",
        r'observePluginPayload\(\{\s*root:\s*normalized\.pluginRoot\s*\}\)'
        r'\.status\s*!==\s*"READY"',
    )
    for guard in context_guards:
        match = re.search(guard, authority_source, re.DOTALL)
        assert match is not None, f"missing installed-authority guard: {guard}"
        guarded_tail = authority_source[match.end() : match.end() + 80]
        assert re.search(r"\)\s*return null;|\{\s*return null;\s*\}", guarded_tail)

    assert "export function createInstalledLocalServiceContext" in authority_source
    assert "createInstalledLocalServiceAuthorityPort" not in authority_source
    assert "installedLocalServiceAuthorityPort" not in authority_source
    for recheck in (
        "pinRootIdentities(resolution)",
        "for (const boundary of PINNED_BOUNDARIES)",
        "rootIdentitiesEqual(",
        "workspaceDenied();",
    ):
        assert recheck in authority_source

    for composition_path in INSTALLED_COMPOSITION_PATHS:
        source = composition_path.read_text(encoding="utf-8")
        entrypoint_name = composition_path.name
        assert "realpathSync.native(fileURLToPath(import.meta.url))" in source
        assert f'"dist", "{entrypoint_name}"' in source
        if entrypoint_name == "cli.mjs":
            assert 'typeof process.argv[1] === "string"' in source
            assert 'join(PLUGIN_ROOT, "bin", "efoundry.mjs")' in source
        else:
            assert "if (import.meta.main !== true) return false;" in source
        assert "createLocalInstalledServiceAuthorityPort" not in source
        assert "LOCAL_INSTALLED_SERVICE_CAPABILITIES" in source
        assert "LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID" in source
        assert "LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE" in source
        assert "const profileAuthority = Object.freeze" in source
        assert "context.qualifyAuthentication(profileAuthority.authenticate())" in source
        assert re.search(
            r"const\s+installedLocalServiceAuthorityPort\s*=\s*"
            r"createEntrypointCallerAuthorityPort\(\)",
            source,
        )

    assert re.search(
        r"catch\s*\{\s*return null;\s*\}\s*\}",
        authority_source,
    )


def test_evolution_profile_does_not_change_existing_mutation_policy_identity() -> None:
    """Evolution leases must not invalidate persisted mutation leases."""

    source = INSTALLED_FORGE_RUNTIME_PATH.read_text(encoding="utf-8")
    assert (
        'const MUTATION_POLICY_HASH_PREFIX =\n'
        '  "PLUGIN_ALPHA_LOCAL_SESSION_POLICY_V1\\0";'
    ) in source
    assert (
        'const EVOLUTION_POLICY_HASH_PREFIX =\n'
        '  "PLUGIN_ALPHA_LOCAL_EVOLUTION_POLICY_V1\\0";'
    ) in source
    assert re.search(
        r"runtimeProfile\s*===\s*EVOLUTION_RUNTIME_PROFILE\s*\?\s*"
        r"`\$\{EVOLUTION_POLICY_HASH_PREFIX\}\$\{workspaceId\}\\0"
        r"\$\{targetRef\}\\0\$\{evolutionResourceScope\}`\s*:\s*"
        r"`\$\{MUTATION_POLICY_HASH_PREFIX\}\$\{workspaceId\}\\0"
        r"\$\{targetRef\}`",
        source,
    )
