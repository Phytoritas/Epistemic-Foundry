"""Generation-owned host subprocess lifetime management.

Provider CLIs, verifier processes, and the optional Shinka bridge may create
their own descendants.  A direct-PID timeout is therefore not a quiescence
boundary.  This module gives those runtime subprocesses one shared registry and
an owned process group on POSIX.  On Windows the supervised bootstrap's Job
Object is the kernel-level descendant boundary; ``taskkill /T`` handles normal
per-process cancellation before the bootstrap performs its final Job check.
"""

from __future__ import annotations

import math
import os
import signal
import subprocess
import threading
import time
from collections.abc import Sequence
from typing import Any

__all__ = [
    "OwnedProcessError",
    "abort_generation_owned_processes",
    "owned_popen",
    "quiesce_owned_process",
    "require_generation_owned_processes_quiescent",
]

_REGISTRY_LOCK = threading.RLock()
_ACTIVE_PROCESSES: dict[int, subprocess.Popen[Any]] = {}
_PROCESS_LOCKS: dict[int, threading.RLock] = {}
_ABORTING = False
_POLL_SECONDS = 0.02
_DEFAULT_GRACE_SECONDS = 1.0
_DEFAULT_KILL_SECONDS = 5.0


class OwnedProcessError(RuntimeError):
    """A generation-owned host process tree could not be closed."""


def owned_popen(
    arguments: Sequence[str],
    /,
    **kwargs: Any,
) -> subprocess.Popen[Any]:
    """Start and register one subprocess root owned by this generation."""
    global _ABORTING
    with _REGISTRY_LOCK:
        if _ABORTING:
            raise OwnedProcessError("generation host-process abort is active")
        if any(
            key in kwargs
            for key in ("start_new_session", "process_group", "preexec_fn")
        ):
            raise OwnedProcessError("owned process launch policy is ambiguous")
        launch = dict(kwargs)
        if os.name == "posix":
            launch["start_new_session"] = True
        elif os.name == "nt":
            flags = launch.pop("creationflags", 0)
            if type(flags) is not int or flags < 0:
                raise OwnedProcessError(
                    "owned process creation flags are invalid"
                )
            launch["creationflags"] = (
                flags | subprocess.CREATE_NEW_PROCESS_GROUP
            )
        try:
            process = subprocess.Popen(list(arguments), **launch)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            raise OwnedProcessError("owned host process could not start") from error
        if (
            not isinstance(process.pid, int)
            or process.pid <= 0
            or process.pid in _ACTIVE_PROCESSES
        ):
            try:
                process.kill()
            except OSError:
                pass
            raise OwnedProcessError("owned host process identity is invalid")
        _ACTIVE_PROCESSES[process.pid] = process
        _PROCESS_LOCKS[process.pid] = threading.RLock()
        return process


def _posix_group_exists(group_id: int) -> bool:
    try:
        os.killpg(group_id, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError as error:
        raise OwnedProcessError(
            "owned POSIX process group could not be inspected"
        ) from error


def _wait_for_posix_group_absence(
    process: subprocess.Popen[Any], group_id: int, deadline: float
) -> bool:
    while _posix_group_exists(group_id):
        # Reap the owned group leader promptly; otherwise its zombie alone can
        # make a fully stopped group appear live until this process exits.
        process.poll()
        if not _posix_group_exists(group_id):
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(_POLL_SECONDS)
    return True


def _quiesce_posix_tree(
    process: subprocess.Popen[Any],
    *,
    grace_seconds: float,
    kill_seconds: float,
) -> None:
    group_id = process.pid
    if _posix_group_exists(group_id):
        try:
            os.killpg(group_id, signal.SIGTERM)
        except ProcessLookupError:
            pass
        grace_deadline = time.monotonic() + grace_seconds
        if not _wait_for_posix_group_absence(
            process, group_id, grace_deadline
        ):
            try:
                os.killpg(group_id, signal.SIGKILL)
            except ProcessLookupError:
                pass
            kill_deadline = time.monotonic() + kill_seconds
            if not _wait_for_posix_group_absence(
                process, group_id, kill_deadline
            ):
                raise OwnedProcessError(
                    "owned POSIX process group did not quiesce"
                )
    try:
        process.wait(timeout=kill_seconds)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise OwnedProcessError(
            "owned POSIX process root could not be reaped"
        ) from error


def _quiesce_windows_tree(
    process: subprocess.Popen[Any],
    *,
    kill_seconds: float,
) -> None:
    if process.poll() is None:
        environment = {
            key: value
            for key, value in os.environ.items()
            if key.upper() in {"SYSTEMROOT", "WINDIR"}
        }
        try:
            completed = subprocess.run(
                [
                    "taskkill.exe",
                    "/PID",
                    str(process.pid),
                    "/T",
                    "/F",
                ],
                check=False,
                env=environment,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=kill_seconds,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except (OSError, subprocess.SubprocessError) as error:
            raise OwnedProcessError(
                "owned Windows process tree could not be terminated"
            ) from error
        if completed.returncode != 0:
            raise OwnedProcessError(
                "owned Windows process tree termination was not confirmed"
            )
    try:
        process.wait(timeout=kill_seconds)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise OwnedProcessError(
            "owned Windows process root could not be reaped"
        ) from error


def quiesce_owned_process(
    process: subprocess.Popen[Any],
    *,
    grace_seconds: float = _DEFAULT_GRACE_SECONDS,
    kill_seconds: float = _DEFAULT_KILL_SECONDS,
) -> None:
    """Stop, reap, and unregister one complete owned subprocess tree."""
    if (
        not isinstance(process, subprocess.Popen)
        or type(grace_seconds) not in {int, float}
        or type(kill_seconds) not in {int, float}
        or not math.isfinite(float(grace_seconds))
        or not math.isfinite(float(kill_seconds))
        or grace_seconds < 0
        or kill_seconds <= 0
    ):
        raise OwnedProcessError("owned process quiescence request is invalid")
    with _REGISTRY_LOCK:
        process_lock = _PROCESS_LOCKS.get(process.pid)
        if process_lock is None:
            if process.poll() is None:
                raise OwnedProcessError(
                    "live process is absent from the owned registry"
                )
            process.wait()
            return
    with process_lock:
        try:
            if os.name == "posix":
                _quiesce_posix_tree(
                    process,
                    grace_seconds=float(grace_seconds),
                    kill_seconds=float(kill_seconds),
                )
            elif os.name == "nt":
                _quiesce_windows_tree(
                    process, kill_seconds=float(kill_seconds)
                )
            else:
                raise OwnedProcessError("owned process platform is unsupported")
        finally:
            if process.poll() is not None:
                with _REGISTRY_LOCK:
                    if _ACTIVE_PROCESSES.get(process.pid) is process:
                        del _ACTIVE_PROCESSES[process.pid]
                        _PROCESS_LOCKS.pop(process.pid, None)


def abort_generation_owned_processes() -> None:
    """Permanently fence new launches and close every registered process tree."""
    global _ABORTING
    with _REGISTRY_LOCK:
        _ABORTING = True
        processes = tuple(_ACTIVE_PROCESSES.values())
    failures: list[BaseException] = []
    for process in processes:
        try:
            quiesce_owned_process(process)
        except BaseException as error:
            failures.append(error)
    if failures:
        raise OwnedProcessError(
            "generation owned host processes did not quiesce"
        ) from failures[0]
    require_generation_owned_processes_quiescent()


def require_generation_owned_processes_quiescent() -> None:
    """Refuse READY, RESULT, or FINISH while a registered root remains."""
    with _REGISTRY_LOCK:
        if _ACTIVE_PROCESSES:
            raise OwnedProcessError(
                "generation owned host processes are not quiescent"
            )
