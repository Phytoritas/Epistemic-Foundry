#!/usr/bin/env python3
"""Validate the B03 cross-platform workflow without executing remote CI."""

from __future__ import annotations

import argparse
import ast
import json
import re
from pathlib import Path
from typing import Any

import yaml

WORKFLOW_PATH = Path(".github/workflows/ci.yml")
EXPECTED_RUNNERS = {"ubuntu-24.04", "macos-15", "windows-2025"}
ACTION_PINS = {
    "actions/checkout": "d23441a48e516b6c34aea4fa41551a30e30af803",
    "actions/setup-node": "249970729cb0ef3589644e2896645e5dc5ba9c38",
    "actions/setup-python": "ece7cb06caefa5fff74198d8649806c4678c61a1",
    "astral-sh/setup-uv": "37802adc94f370d6bfd71619e3f0bf239e1f3b78",
    "actions/cache": "caa296126883cff596d87d8935842f9db880ef25",
}
CROSS_PLATFORM_JOB_ID = "cross-platform"
DOCKER_JOB_ID = "linux-docker-integration"
EXPECTED_JOB_IDS = frozenset({CROSS_PLATFORM_JOB_ID, DOCKER_JOB_ID})
EXPECTED_JOB_KEYS = frozenset(
    {"name", "runs-on", "timeout-minutes", "strategy", "env", "defaults", "steps"}
)
EXPECTED_STRATEGY_KEYS = frozenset({"fail-fast", "matrix"})
EXPECTED_MATRIX_KEYS = frozenset({"os"})
#: Every run step uses bash, whose GitHub Actions invocation stops at the first
#: failing command.  The Windows default shell (pwsh) reports only the exit code
#: of the last command in a multi-line step.
EXPECTED_JOB_DEFAULTS = {"run": {"shell": "bash"}}
EXPECTED_JOB_ENV_KEYS = frozenset(
    {
        "SOURCE_DATE_EPOCH",
        "PYTHONHASHSEED",
        "NO_COLOR",
        "NPM_CONFIG_AUDIT",
        "NPM_CONFIG_FUND",
    }
)
#: Contexts GitHub Actions makes available at each workflow location.  A job
#: whose job-level keys reference another context (for example ``runner`` in
#: ``jobs.<job_id>.env``) is rejected before any job starts.
WORKFLOW_CONCURRENCY_CONTEXTS = frozenset({"github", "inputs", "vars"})
JOB_LEVEL_CONTEXTS = {
    "name": frozenset({"github", "needs", "strategy", "matrix", "vars", "inputs"}),
    "runs-on": frozenset({"github", "needs", "strategy", "matrix", "vars", "inputs"}),
    "timeout-minutes": frozenset({"github", "needs", "strategy", "matrix", "vars", "inputs"}),
    "strategy": frozenset({"github", "needs", "vars", "inputs"}),
    "env": frozenset({"github", "needs", "strategy", "matrix", "vars", "secrets", "inputs"}),
    "defaults": frozenset({"github", "needs", "strategy", "matrix", "env", "vars", "inputs"}),
}
STEP_CONTEXTS = frozenset(
    {
        "github",
        "needs",
        "strategy",
        "matrix",
        "job",
        "runner",
        "env",
        "vars",
        "secrets",
        "steps",
        "inputs",
    }
)
KNOWN_CONTEXTS = STEP_CONTEXTS | {"jobs"}
EXPRESSION_RE = re.compile(r"\$\{\{(.*?)\}\}", re.DOTALL)
STRING_LITERAL_RE = re.compile(r"'(?:[^']|'')*'")
CONTEXT_REFERENCE_RE = re.compile(r"(?<![\w.-])([A-Za-z_][\w-]*)\s*(?=[.\[])")
EXPECTED_STEP_NAMES = (
    "Check out source",
    "Set up Node.js",
    "Set up Python",
    "Set up uv",
    "Restore disposable dependency cache",
    "Configure dependency cache directories",
    "Install pinned npm",
    "Verify pinned toolchain and lockfiles",
    "Install locked dependencies",
    "Validate CI and cache policy",
    "Verify workspace boundaries",
    "Run Python regression suite",
    "Compare independent builds",
)
ACTION_STEP_NAMES = frozenset(
    {
        "Check out source",
        "Set up Node.js",
        "Set up Python",
        "Set up uv",
        "Restore disposable dependency cache",
    }
)
RUN_STEP_NAMES = frozenset(EXPECTED_STEP_NAMES) - ACTION_STEP_NAMES
ACTION_STEP_KEYS = frozenset({"name", "uses", "with"})
RUN_STEP_KEYS = frozenset({"name", "run"})
INSTALL_STEP_NAME = "Install locked dependencies"
PYTEST_STEP_NAME = "Run Python regression suite"
NPM_STEP_NAME = "Install pinned npm"
CACHE_DIRECTORY_COMMANDS = (
    'echo "NPM_CONFIG_CACHE=${{ runner.temp }}/efoundry-cache/npm" >> "$GITHUB_ENV"',
    'echo "UV_CACHE_DIR=${{ runner.temp }}/efoundry-cache/uv" >> "$GITHUB_ENV"',
)
INSTALL_COMMANDS = (
    "npm ci --ignore-scripts",
    "uv sync --locked --extra dev --group skill-context --no-python-downloads",
)
#: Tests that need a Linux Docker daemon.  Hosted macOS and Windows runners
#: cannot run Linux containers, so the cross-platform suite deselects exactly
#: these node IDs and the Linux Docker job runs every module that holds them.
LINUX_DOCKER_TEST_NODES = (
    "tests/recovery/state/test_postgres_backup_restore.py::"
    "test_backup_restore_test_postgres_staging_restore_preserves_corrupt_source",
)
LINUX_DOCKER_TEST_MODULES = tuple(
    sorted({node.split("::", 1)[0] for node in LINUX_DOCKER_TEST_NODES})
)
POSTGRES_IMAGE_SOURCE = "tests/recovery/state/test_postgres_backup_restore.py"
PYTEST_COMMAND = "uv run --locked --group skill-context pytest tests -p no:cacheprovider" + "".join(
    f" --deselect {node}" for node in LINUX_DOCKER_TEST_NODES
)
DOCKER_RUNNER = "ubuntu-24.04"
DOCKER_JOB_KEYS = frozenset({"name", "runs-on", "timeout-minutes", "env", "defaults", "steps"})
DOCKER_JOB_ENV_KEYS = frozenset({"SOURCE_DATE_EPOCH", "PYTHONHASHSEED", "NO_COLOR"})
DOCKER_ACTION_STEP_NAMES = ("Check out source", "Set up Python", "Set up uv")
DOCKER_STEP_NAMES = (
    *DOCKER_ACTION_STEP_NAMES,
    "Install locked dependencies",
    "Pull pinned PostgreSQL image",
    "Run Linux Docker integration tests",
)
DOCKER_PYTEST_COMMAND = (
    "uv run --locked --group skill-context pytest "
    + " ".join(LINUX_DOCKER_TEST_MODULES)
    + " -p no:cacheprovider"
)
PINNED_IMAGE_RE = re.compile(r"[a-z0-9./_-]+@sha256:[0-9a-f]{64}")
EXPECTED_RUN_COMMANDS = {
    "Configure dependency cache directories": CACHE_DIRECTORY_COMMANDS,
    "Verify pinned toolchain and lockfiles": ("python scripts/build/check_locks.py",),
    INSTALL_STEP_NAME: INSTALL_COMMANDS,
    "Validate CI and cache policy": (
        "uv run --locked python scripts/ci/ci_matrix_lint.py",
        "uv run --locked python scripts/ci/cache_key_audit.py",
        "uv run --locked python scripts/ci/test_ci_policy.py",
    ),
    "Verify workspace boundaries": (
        "npm run check:structure",
        "npm run check:boundaries",
    ),
    PYTEST_STEP_NAME: (PYTEST_COMMAND,),
    "Compare independent builds": ("uv run --locked python scripts/build/double_build.py",),
}
REQUIRED_COMMANDS = (
    *CACHE_DIRECTORY_COMMANDS,
    "python scripts/build/check_locks.py",
    *INSTALL_COMMANDS,
    "npm run check:structure",
    "npm run check:boundaries",
    "uv run --locked python scripts/ci/ci_matrix_lint.py",
    "uv run --locked python scripts/ci/cache_key_audit.py",
    "uv run --locked python scripts/ci/test_ci_policy.py",
    PYTEST_COMMAND,
    "uv run --locked python scripts/build/double_build.py",
)


def load_yaml(path: Path) -> dict[str, Any]:
    value = yaml.safe_load(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"{path} must contain a YAML object")
    return value


def scalar(value: Any) -> str:
    return "" if value is None else str(value)


def npm_install_command(toolchain: dict[str, Any]) -> str:
    """The command that replaces the npm bundled with Node by the pinned npm."""
    return f"npm install --global npm@{toolchain['tools']['npm']['version']}"


def expression_contexts(value: Any) -> set[str]:
    """Return the context names referenced by ``${{ }}`` expressions in a value."""
    if isinstance(value, dict):
        return set().union(*(expression_contexts(item) for item in value.values()))
    if isinstance(value, list):
        return set().union(*(expression_contexts(item) for item in value))
    contexts: set[str] = set()
    for expression in EXPRESSION_RE.findall(scalar(value)):
        without_strings = STRING_LITERAL_RE.sub("''", expression)
        contexts.update(
            name
            for name in CONTEXT_REFERENCE_RE.findall(without_strings)
            if name in KNOWN_CONTEXTS
        )
    return contexts


def unavailable_context_failures(
    location: str, value: Any, allowed: frozenset[str]
) -> list[str]:
    return [
        f"{location} references context {name!r}, which GitHub Actions does not provide there"
        for name in sorted(expression_contexts(value) - allowed)
    ]


def pinned_postgres_image(root: Path) -> str:
    """Read the image digest the Docker integration test itself requires."""
    tree = ast.parse((root / POSTGRES_IMAGE_SOURCE).read_text(encoding="utf-8"))
    for statement in tree.body:
        if isinstance(statement, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == "POSTGRES_IMAGE"
            for target in statement.targets
        ):
            return str(ast.literal_eval(statement.value))
    raise ValueError(f"{POSTGRES_IMAGE_SOURCE} does not define POSTGRES_IMAGE")


def missing_docker_test_nodes(root: Path) -> list[str]:
    """Deselected node IDs whose module no longer defines the named test."""
    missing: list[str] = []
    for node in LINUX_DOCKER_TEST_NODES:
        module, function = node.split("::", 1)
        path = root / module
        defined = path.is_file() and any(
            isinstance(statement, ast.FunctionDef) and statement.name == function
            for statement in ast.parse(path.read_text(encoding="utf-8")).body
        )
        if not defined:
            missing.append(node)
    return missing


def validate_docker_job(
    job: Any,
    root: Path,
    toolchain: dict[str, Any],
    expected_action_with: dict[str, dict[str, Any]],
) -> list[str]:
    """The Linux job must run exactly the tests the cross-platform suite deselects."""
    prefix = DOCKER_JOB_ID
    if not isinstance(job, dict):
        return [f"missing jobs.{prefix}"]
    failures: list[str] = []
    if set(job) != DOCKER_JOB_KEYS:
        failures.append(f"{prefix} job keys must match the reviewed allowlist exactly")
    if job.get("runs-on") != DOCKER_RUNNER:
        failures.append(f"{prefix} must run on {DOCKER_RUNNER}")
    timeout = job.get("timeout-minutes")
    if not isinstance(timeout, int) or not 1 <= timeout <= 30:
        failures.append(f"{prefix} timeout-minutes must be between 1 and 30")
    if job.get("defaults") != EXPECTED_JOB_DEFAULTS:
        failures.append(f"{prefix} job defaults must set every run step shell to bash")
    environment = job.get("env") if isinstance(job.get("env"), dict) else {}
    if set(environment) != DOCKER_JOB_ENV_KEYS:
        failures.append(f"{prefix} job env keys must match the reviewed allowlist exactly")
    if scalar(environment.get("SOURCE_DATE_EPOCH")) != str(toolchain.get("source_date_epoch")):
        failures.append(f"{prefix} SOURCE_DATE_EPOCH must match toolchain-lock.json")
    if scalar(environment.get("PYTHONHASHSEED")) != "0":
        failures.append(f"{prefix} PYTHONHASHSEED must be fixed to 0")
    for key, allowed_contexts in JOB_LEVEL_CONTEXTS.items():
        failures.extend(
            unavailable_context_failures(f"{prefix} {key}", job.get(key), allowed_contexts)
        )

    image = pinned_postgres_image(root)
    if not PINNED_IMAGE_RE.fullmatch(image):
        failures.append(f"{POSTGRES_IMAGE_SOURCE} POSTGRES_IMAGE must be pinned by digest")
    failures.extend(
        f"deselected Docker test no longer exists: {node}"
        for node in missing_docker_test_nodes(root)
    )
    expected_run_commands = {
        "Install locked dependencies": (INSTALL_COMMANDS[1],),
        "Pull pinned PostgreSQL image": (f"docker pull {image}",),
        "Run Linux Docker integration tests": (DOCKER_PYTEST_COMMAND,),
    }

    steps = job.get("steps") if isinstance(job.get("steps"), list) else []
    observed_names = tuple(step.get("name") if isinstance(step, dict) else None for step in steps)
    if observed_names != DOCKER_STEP_NAMES:
        failures.append(f"{prefix} step names must match the reviewed order exactly")
    for step in steps:
        if not isinstance(step, dict):
            failures.append(f"{prefix} every workflow step must be an object")
            continue
        name = step.get("name")
        failures.extend(
            unavailable_context_failures(f"{prefix} step {name!r}", step, STEP_CONTEXTS)
        )
        if name in DOCKER_ACTION_STEP_NAMES:
            if set(step) != ACTION_STEP_KEYS:
                failures.append(f"{prefix} {name} step keys must be exactly {sorted(ACTION_STEP_KEYS)}")
            action, _separator, revision = scalar(step.get("uses")).rpartition("@")
            if ACTION_PINS.get(action) != revision:
                failures.append(f"{prefix} {name} must use a reviewed action pinned to its commit")
            if step.get("with") != expected_action_with.get(name):
                failures.append(f"{prefix} {name} step with mapping must match the reviewed values exactly")
        elif name in expected_run_commands:
            if set(step) != RUN_STEP_KEYS:
                failures.append(f"{prefix} {name} step keys must be exactly {sorted(RUN_STEP_KEYS)}")
            run = step.get("run")
            observed_commands = tuple(run.splitlines()) if isinstance(run, str) else ()
            if observed_commands != expected_run_commands[name]:
                failures.append(f"{prefix} {name} step must contain exactly the reviewed command sequence")
    return failures


def validate(root: Path) -> dict[str, Any]:
    failures: list[str] = []
    workflow_path = root / WORKFLOW_PATH
    workflow_text = workflow_path.read_text(encoding="utf-8")
    workflow = load_yaml(workflow_path)
    toolchain = json.loads((root / "toolchains/toolchain-lock.json").read_text(encoding="utf-8"))
    npm_command = npm_install_command(toolchain)
    expected_run_commands = {**EXPECTED_RUN_COMMANDS, NPM_STEP_NAME: (npm_command,)}
    required_commands = (*REQUIRED_COMMANDS, npm_command)

    if "if" in workflow:
        failures.append("workflow may not define if")
    if "defaults" in workflow:
        failures.append("workflow may not define defaults")
    if "env" in workflow:
        failures.append("workflow may not define env")
    permissions = workflow.get("permissions")
    if permissions != {"contents": "read"}:
        failures.append("workflow permissions must be exactly contents: read")
    if re.search(r"(?m)^\s*pull_request_target\s*:", workflow_text):
        failures.append("pull_request_target is forbidden for dependency-building CI")
    for trigger in ("push", "pull_request", "workflow_dispatch"):
        if not re.search(rf"(?m)^  {re.escape(trigger)}\s*:\s*$", workflow_text):
            failures.append(f"workflow is missing required trigger {trigger}")
    failures.extend(
        unavailable_context_failures(
            "workflow concurrency",
            workflow.get("concurrency"),
            WORKFLOW_CONCURRENCY_CONTEXTS,
        )
    )

    jobs = workflow.get("jobs")
    if isinstance(jobs, dict) and set(jobs) != EXPECTED_JOB_IDS:
        failures.append(f"workflow jobs must be exactly {sorted(EXPECTED_JOB_IDS)}")
    job = jobs.get(CROSS_PLATFORM_JOB_ID) if isinstance(jobs, dict) else None
    if not isinstance(job, dict):
        failures.append("missing jobs.cross-platform")
        job = {}
    if "if" in job:
        failures.append("cross-platform job may not define if")
    if job.get("defaults") != EXPECTED_JOB_DEFAULTS:
        failures.append("cross-platform job defaults must set every run step shell to bash")
    if set(job) != EXPECTED_JOB_KEYS:
        failures.append("cross-platform job keys must match the reviewed allowlist exactly")
    for key, allowed_contexts in JOB_LEVEL_CONTEXTS.items():
        failures.extend(
            unavailable_context_failures(f"cross-platform {key}", job.get(key), allowed_contexts)
        )
    if job.get("runs-on") != "${{ matrix.os }}":
        failures.append("cross-platform job must run on matrix.os")
    if job.get("continue-on-error") is not None:
        failures.append("cross-platform job may not suppress failures")
    timeout = job.get("timeout-minutes")
    if not isinstance(timeout, int) or not 1 <= timeout <= 30:
        failures.append("cross-platform timeout-minutes must be between 1 and 30")

    strategy = job.get("strategy") if isinstance(job.get("strategy"), dict) else {}
    if set(strategy) != EXPECTED_STRATEGY_KEYS:
        failures.append("cross-platform strategy keys must match the reviewed allowlist exactly")
    if strategy.get("fail-fast") is not False:
        failures.append("matrix fail-fast must be false so every OS produces a result")
    matrix = strategy.get("matrix") if isinstance(strategy.get("matrix"), dict) else {}
    if set(matrix) != EXPECTED_MATRIX_KEYS:
        failures.append("cross-platform matrix keys must be exactly ['os']")
    runners = matrix.get("os") if isinstance(matrix.get("os"), list) else []
    if set(runners) != EXPECTED_RUNNERS or len(runners) != len(EXPECTED_RUNNERS):
        failures.append(f"matrix.os must contain exactly {sorted(EXPECTED_RUNNERS)}")
    for runner in runners:
        if not isinstance(runner, str) or runner.endswith("-latest"):
            failures.append(f"runner image must use a versioned label: {runner!r}")

    environment = job.get("env") if isinstance(job.get("env"), dict) else {}
    if set(environment) != EXPECTED_JOB_ENV_KEYS:
        failures.append("cross-platform job env keys must match the reviewed allowlist exactly")
    if scalar(environment.get("SOURCE_DATE_EPOCH")) != str(toolchain.get("source_date_epoch")):
        failures.append("SOURCE_DATE_EPOCH must match toolchain-lock.json")
    if scalar(environment.get("PYTHONHASHSEED")) != "0":
        failures.append("PYTHONHASHSEED must be fixed to 0")

    steps = job.get("steps") if isinstance(job.get("steps"), list) else []
    observed_step_names = tuple(
        step.get("name") if isinstance(step, dict) else None
        for step in steps
    )
    if observed_step_names != EXPECTED_STEP_NAMES:
        failures.append("cross-platform step names must match the reviewed order exactly")
    for step in steps:
        if not isinstance(step, dict):
            continue
        failures.extend(
            unavailable_context_failures(
                f"step {step.get('name')!r}", step, STEP_CONTEXTS
            )
        )
        name = step.get("name")
        if not isinstance(name, str):
            continue
        if name in ACTION_STEP_NAMES:
            expected_keys = ACTION_STEP_KEYS
        elif name in RUN_STEP_NAMES:
            expected_keys = RUN_STEP_KEYS
        else:
            continue
        if set(step) != expected_keys:
            failures.append(f"{name} step keys must be exactly {sorted(expected_keys)}")

    expected_action_with = {
        "Check out source": {"persist-credentials": False},
        "Set up Node.js": {"node-version": toolchain["tools"]["node"]["version"]},
        "Set up Python": {"python-version": toolchain["tools"]["python"]["version"]},
        "Set up uv": {
            "version": toolchain["tools"]["uv"]["version"],
            "enable-cache": False,
        },
        "Restore disposable dependency cache": {
            "path": (
                "${{ runner.temp }}/efoundry-cache/npm\n"
                "${{ runner.temp }}/efoundry-cache/uv\n"
            ),
            "key": (
                "efoundry-deps-v1-${{ matrix.os }}-${{ runner.arch }}-"
                "${{ hashFiles('package-lock.json', 'uv.lock', "
                "'toolchains/toolchain-lock.json', "
                "'toolchains/python-build-constraints.txt') }}"
            ),
            "enableCrossOsArchive": False,
            "fail-on-cache-miss": False,
        },
    }
    for name, expected_with in expected_action_with.items():
        named_steps = [
            step
            for step in steps
            if isinstance(step, dict) and step.get("name") == name
        ]
        if len(named_steps) != 1:
            failures.append(f"{name} action step must appear exactly once")
            continue
        values = named_steps[0].get("with")
        if not isinstance(values, dict) or values != expected_with:
            failures.append(f"{name} step with mapping must match the reviewed values exactly")

    failures.extend(
        validate_docker_job(
            jobs.get(DOCKER_JOB_ID) if isinstance(jobs, dict) else None,
            root,
            toolchain,
            expected_action_with,
        )
    )

    step_positions: dict[str, int] = {}
    for name, expected_commands in expected_run_commands.items():
        named_steps = [
            (index, step)
            for index, step in enumerate(steps)
            if isinstance(step, dict) and step.get("name") == name
        ]
        if len(named_steps) != 1:
            failures.append(f"{name} step must appear exactly once")
            continue
        index, step = named_steps[0]
        step_positions[name] = index
        if "if" in step:
            failures.append(f"{name} step may not define if")
        run = step.get("run")
        observed_commands = tuple(run.splitlines()) if isinstance(run, str) else ()
        if observed_commands != expected_commands:
            failures.append(f"{name} step must contain exactly the reviewed command sequence")

    if (
        INSTALL_STEP_NAME in step_positions
        and PYTEST_STEP_NAME in step_positions
        and step_positions[INSTALL_STEP_NAME] >= step_positions[PYTEST_STEP_NAME]
    ):
        failures.append(f"{INSTALL_STEP_NAME} step must precede {PYTEST_STEP_NAME} step")

    observed_actions: dict[str, str] = {}
    action_counts: dict[str, int] = {}
    command_lines: list[str] = []
    for step in steps:
        if not isinstance(step, dict):
            failures.append("every workflow step must be an object")
            continue
        command_lines.extend(
            line.strip()
            for line in scalar(step.get("run")).splitlines()
            if line.strip()
        )
        if step.get("continue-on-error") is not None:
            failures.append(f"step may not suppress failures: {step.get('name')!r}")
        uses = step.get("uses")
        if uses is None:
            continue
        if not isinstance(uses, str) or "@" not in uses:
            failures.append(f"invalid action reference: {uses!r}")
            continue
        action, revision = uses.rsplit("@", 1)
        observed_actions[action] = revision
        action_counts[action] = action_counts.get(action, 0) + 1
        if not re.fullmatch(r"[0-9a-f]{40}", revision):
            failures.append(f"action must be pinned to a full commit SHA: {uses}")

    if observed_actions != ACTION_PINS:
        failures.append("workflow action set or commit pins differ from the reviewed B03 allowlist")
    if action_counts != {action: 1 for action in ACTION_PINS}:
        failures.append("each reviewed action must appear exactly once")

    expected_versions = {
        "actions/setup-node": toolchain["tools"]["node"]["version"],
        "actions/setup-python": toolchain["tools"]["python"]["version"],
        "astral-sh/setup-uv": toolchain["tools"]["uv"]["version"],
    }
    version_fields = {
        "actions/setup-node": "node-version",
        "actions/setup-python": "python-version",
        "astral-sh/setup-uv": "version",
    }
    for action, expected in expected_versions.items():
        step = next((item for item in steps if isinstance(item, dict) and scalar(item.get("uses")).startswith(action + "@")), None)
        values = step.get("with", {}) if isinstance(step, dict) else {}
        field = version_fields[action]
        if not isinstance(values, dict) or scalar(values.get(field)) != expected:
            failures.append(f"{action} {field} must equal pinned version {expected}")

    checkout = next((item for item in steps if isinstance(item, dict) and scalar(item.get("uses")).startswith("actions/checkout@")), None)
    checkout_with = checkout.get("with", {}) if isinstance(checkout, dict) else {}
    if not isinstance(checkout_with, dict) or checkout_with.get("persist-credentials") is not False:
        failures.append("checkout must disable persisted credentials")

    for required in required_commands:
        observed_count = command_lines.count(required)
        if observed_count != 1:
            failures.append(
                "cross-platform job must contain required exact command exactly once: "
                f"{required} (observed {observed_count})"
            )

    return {
        "check": "ci_matrix_lint",
        "status": "FAIL" if failures else "PASS",
        "workflow": WORKFLOW_PATH.as_posix(),
        "runners": runners,
        "action_pins": observed_actions,
        "action_counts": action_counts,
        "required_commands": list(required_commands),
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    try:
        result = validate(args.root.resolve())
    except Exception as error:
        result = {"check": "ci_matrix_lint", "status": "FAIL", "error": str(error)}
    rendered = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(rendered, encoding="utf-8", newline="\n")
    print(rendered, end="")
    return 0 if result["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
