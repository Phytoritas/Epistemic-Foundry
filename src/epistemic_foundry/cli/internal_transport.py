"""Private Node-to-Python transport dispatch for the installed plugin.

These operations are deliberately absent from the public ``efoundry`` parser.
The plugin bootstrap selects this module only after consuming a fresh internal
dispatch token; generation execution additionally requires the supervised
Node checkpoint/dispatch handshake before this function is reached.
"""

from __future__ import annotations

import argparse
from collections.abc import Callable, Sequence

from ..domain.status import ExitStatus
from .main import (
    EXIT_CODES,
    cmd_execute_qualified_evolution_run_stdin,
    cmd_prepare_research_snapshot_stdin,
    cmd_qualify_evolution_run_spec_stdin,
    cmd_validate_json_batch_stdin,
    cmd_validate_json_stdin,
)

QUALIFY_EVOLUTION_RUN = "_qualify-evolution-run-spec-stdin"
PREPARE_RESEARCH_SNAPSHOT = "_prepare-research-snapshot-stdin"
EXECUTE_QUALIFIED_EVOLUTION_RUN = "_execute-qualified-evolution-run-stdin"
VALIDATE_JSON = "_validate-json-stdin"
VALIDATE_JSON_BATCH = "_validate-json-batch-stdin"

_HANDLERS: dict[str, Callable[[argparse.Namespace], ExitStatus]] = {
    QUALIFY_EVOLUTION_RUN: cmd_qualify_evolution_run_spec_stdin,
    PREPARE_RESEARCH_SNAPSHOT: cmd_prepare_research_snapshot_stdin,
    EXECUTE_QUALIFIED_EVOLUTION_RUN: cmd_execute_qualified_evolution_run_stdin,
    VALIDATE_JSON: cmd_validate_json_stdin,
    VALIDATE_JSON_BATCH: cmd_validate_json_batch_stdin,
}


def main(operation: str, operation_args: Sequence[str] = ()) -> int:
    """Execute one exact private transport operation without a public parser."""
    handler = _HANDLERS.get(operation)
    if handler is None:
        raise ValueError("private transport operation is unavailable")
    if operation == VALIDATE_JSON:
        if (
            type(operation_args) not in {list, tuple}
            or len(operation_args) != 2
            or operation_args[0] != "--"
            or type(operation_args[1]) is not str
            or not operation_args[1]
        ):
            raise ValueError("private validation transport arguments are invalid")
        namespace = argparse.Namespace(schema=operation_args[1])
    else:
        if tuple(operation_args):
            raise ValueError("private transport does not accept arguments")
        namespace = argparse.Namespace()
    return EXIT_CODES[handler(namespace)]


__all__ = [
    "EXECUTE_QUALIFIED_EVOLUTION_RUN",
    "PREPARE_RESEARCH_SNAPSHOT",
    "QUALIFY_EVOLUTION_RUN",
    "VALIDATE_JSON",
    "VALIDATE_JSON_BATCH",
    "main",
]
