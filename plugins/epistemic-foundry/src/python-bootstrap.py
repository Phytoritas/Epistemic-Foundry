"""Entry point for the plugin-resident Python runtime.

The installed plugin does not require an ``efoundry`` executable on PATH and
does not import the development checkout.  It carries its own copy of the
application package under ``runtime/python`` and runs it with an explicitly
constructed import path.

The launcher invokes this file as::

    <interpreter> -I <plugin-root>/runtime/bootstrap.py <cli args>

``-I`` isolates the interpreter: user site-packages, ``PYTHONPATH`` and
``PYTHONHOME`` are ignored.  That is deliberate.  A runtime that silently
resolved a different copy of ``epistemic_foundry`` would report facts about
bytes nobody chose.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import re
import signal
import sys
import tempfile
import threading
import time
from pathlib import Path

#: Exit status for a bootstrap failure that never reached the application.
#: It must differ from every application outcome code (0/10/20/30/40/50/60/70/80)
#: and from the T01 CLI error table, so a launcher can tell "the runtime could
#: not start" apart from "the command ran and failed".
BOOTSTRAP_FAILURE = 71

RUNTIME_ROOT = Path(__file__).resolve().parent
PACKAGE_ROOT = RUNTIME_ROOT / "python"
MANIFEST_PATH = RUNTIME_ROOT / "runtime-manifest.json"
_ASYNC_CONTROL_FD_ENV = "EFOUNDRY_ASYNC_CONTROL_FD"
_ASYNC_READY_FD_ENV = "EFOUNDRY_ASYNC_READY_FD"
_EVOLUTION_LOCK_KEY_ENV = "EFOUNDRY_EVOLUTION_LOCK_KEY"
_EVOLUTION_LOCK_PROBE_ENV = "EFOUNDRY_EVOLUTION_LOCK_PROBE"
_INTERNAL_OPERATION_ENV = "EFOUNDRY_INTERNAL_OPERATION"
_INTERNAL_DISPATCH_TOKEN_ENV = "EFOUNDRY_INTERNAL_DISPATCH_TOKEN"
_EVOLUTION_CONTAINER_JOURNAL_ENV = (
    "EFOUNDRY_EVOLUTION_CONTAINER_JOURNAL"
)
_LOCK_KEY_PATTERN = re.compile(r"^[0-9a-f]{64}$")
_INTERNAL_TOKEN_PATTERN = re.compile(r"^[0-9a-f]{64}$")
_INTERNAL_OPERATIONS = frozenset(
    {
        "_execute-qualified-evolution-run-stdin",
        "_prepare-research-snapshot-stdin",
        "_qualify-evolution-run-spec-stdin",
        "_validate-json-batch-stdin",
        "_validate-json-stdin",
    }
)
_INTERNAL_EXECUTION_OPERATION = "_execute-qualified-evolution-run-stdin"
_LOCK_DIRECTORY = Path(tempfile.gettempdir()) / "epistemic-foundry-evolution-locks"
_FINISH_RETRY_SECONDS = 5.0
_ABORT_RETRY_SECONDS = 5.0
_QUIESCENCE_RETRY_SECONDS = 0.1
_WINDOWS_JOB_NAME_PREFIX = "Local\\EpistemicFoundryEvolution-"


class _EvolutionRunLock:
    """One process-held advisory lock for a generation execution slice."""

    def __init__(self, key: str, *, wait_seconds: float = 5.0) -> None:
        if _LOCK_KEY_PATTERN.fullmatch(key) is None:
            raise ValueError("evolution lock key is invalid")
        _LOCK_DIRECTORY.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = _LOCK_DIRECTORY / f"{key}.lock"
        flags = os.O_CREAT | os.O_RDWR
        if hasattr(os, "O_CLOEXEC"):
            flags |= os.O_CLOEXEC
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        self._fd = os.open(path, flags, 0o600)
        if not Path(path).is_file():
            os.close(self._fd)
            raise ValueError("evolution lock target is not a regular file")
        deadline = time.monotonic() + wait_seconds
        while True:
            try:
                if os.name == "nt":
                    import msvcrt

                    if os.fstat(self._fd).st_size < 1:
                        os.write(self._fd, b"\0")
                    os.lseek(self._fd, 0, os.SEEK_SET)
                    msvcrt.locking(self._fd, msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(self._fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as exc:
                if time.monotonic() >= deadline:
                    os.close(self._fd)
                    raise BlockingIOError(
                        "evolution generation is already active"
                    ) from exc
                time.sleep(0.05)

    def close(self) -> None:
        fd = getattr(self, "_fd", -1)
        if fd < 0:
            return
        self._fd = -1
        try:
            if os.name == "nt":
                import msvcrt

                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


class _WindowsEvolutionJob:
    """Kernel-owned descendant boundary for one supervised generation.

    Windows process groups do not provide a waitable tree-lifetime contract.
    A Job Object with ``KILL_ON_JOB_CLOSE`` does: every process subsequently
    created by this bootstrap is inherited into the job, and an abrupt
    bootstrap close cannot orphan provider, verifier, or backend descendants.
    """

    def __init__(self, lock_key: str) -> None:
        self._handle: int | None = None
        self._kernel32 = None
        self._accounting_type = None
        if os.name != "nt":
            return
        if _LOCK_KEY_PATTERN.fullmatch(lock_key) is None:
            raise ValueError("generation Job Object key is invalid")

        import ctypes
        from ctypes import wintypes

        class _BasicLimitInformation(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_longlong),
                ("PerJobUserTimeLimit", ctypes.c_longlong),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class _IoCounters(ctypes.Structure):
            _fields_ = [
                ("ReadOperationCount", ctypes.c_ulonglong),
                ("WriteOperationCount", ctypes.c_ulonglong),
                ("OtherOperationCount", ctypes.c_ulonglong),
                ("ReadTransferCount", ctypes.c_ulonglong),
                ("WriteTransferCount", ctypes.c_ulonglong),
                ("OtherTransferCount", ctypes.c_ulonglong),
            ]

        class _ExtendedLimitInformation(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", _BasicLimitInformation),
                ("IoInfo", _IoCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        class _BasicAccountingInformation(ctypes.Structure):
            _fields_ = [
                ("TotalUserTime", ctypes.c_longlong),
                ("TotalKernelTime", ctypes.c_longlong),
                ("ThisPeriodTotalUserTime", ctypes.c_longlong),
                ("ThisPeriodTotalKernelTime", ctypes.c_longlong),
                ("TotalPageFaultCount", wintypes.DWORD),
                ("TotalProcesses", wintypes.DWORD),
                ("ActiveProcesses", wintypes.DWORD),
                ("TotalTerminatedProcesses", wintypes.DWORD),
            ]

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        kernel32.SetInformationJobObject.argtypes = [
            wintypes.HANDLE,
            ctypes.c_int,
            ctypes.c_void_p,
            wintypes.DWORD,
        ]
        kernel32.SetInformationJobObject.restype = wintypes.BOOL
        kernel32.AssignProcessToJobObject.argtypes = [
            wintypes.HANDLE,
            wintypes.HANDLE,
        ]
        kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
        kernel32.QueryInformationJobObject.argtypes = [
            wintypes.HANDLE,
            ctypes.c_int,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.c_void_p,
        ]
        kernel32.QueryInformationJobObject.restype = wintypes.BOOL
        kernel32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
        kernel32.TerminateJobObject.restype = wintypes.BOOL
        kernel32.GetCurrentProcess.argtypes = []
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        # The stable name lets a replacement bootstrap reopen the old Job
        # while terminated descendants still hold kernel references to it.
        # It therefore cannot report READY merely because the prior bootstrap
        # and its file-lock handle closed a few milliseconds earlier.
        handle = kernel32.CreateJobObjectW(
            None, f"{_WINDOWS_JOB_NAME_PREFIX}{lock_key}"
        )
        if not handle:
            raise OSError(
                ctypes.get_last_error(), "generation Job Object creation failed"
            )
        limits = _ExtendedLimitInformation()
        limits.BasicLimitInformation.LimitFlags = 0x00002000
        if not kernel32.SetInformationJobObject(
            handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)
        ):
            error = ctypes.get_last_error()
            kernel32.CloseHandle(handle)
            raise OSError(error, "generation Job Object policy failed")
        if not kernel32.AssignProcessToJobObject(
            handle, kernel32.GetCurrentProcess()
        ):
            error = ctypes.get_last_error()
            kernel32.CloseHandle(handle)
            raise OSError(error, "generation Job Object assignment failed")
        self._handle = int(handle)
        self._kernel32 = kernel32
        self._accounting_type = _BasicAccountingInformation

    def require_no_descendants(self) -> None:
        if self._handle is None:
            return
        import ctypes

        accounting = self._accounting_type()
        if not self._kernel32.QueryInformationJobObject(
            self._handle,
            1,
            ctypes.byref(accounting),
            ctypes.sizeof(accounting),
            None,
        ):
            raise OSError(
                ctypes.get_last_error(),
                "generation Job Object accounting failed",
            )
        if accounting.ActiveProcesses != 1:
            raise RuntimeError(
                "generation host subprocesses are not quiescent"
            )

    def terminate(self) -> None:
        if self._handle is None:
            return
        if not self._kernel32.TerminateJobObject(
            self._handle, BOOTSTRAP_FAILURE
        ):
            import ctypes

            raise OSError(
                ctypes.get_last_error(), "generation Job Object termination failed"
            )


def _terminate_async_process_tree(job: _WindowsEvolutionJob) -> None:
    """Stop an evolution child tree after its Node owner disappears."""
    if os.name == "nt":
        try:
            job.terminate()
        finally:
            os._exit(BOOTSTRAP_FAILURE)
    try:
        os.killpg(os.getpgrp(), signal.SIGKILL)
    finally:
        os._exit(BOOTSTRAP_FAILURE)


class _AsyncEvolutionGuard:
    """Keep the generation lock until the parent commits and resolves it."""

    def __init__(
        self,
        lock: _EvolutionRunLock,
        control_fd: int,
        ready_fd: int,
        journal_path: Path,
        process_job: _WindowsEvolutionJob,
    ) -> None:
        self._lock = lock
        self._control_fd = control_fd
        self._ready_fd = ready_fd
        self._journal_path = journal_path
        self._process_job = process_job
        self._finished = threading.Event()
        self.quiesce_external_workloads()
        os.write(ready_fd, b"READY\n")
        if os.read(control_fd, 1) != b"G":
            raise RuntimeError("async evolution dispatch was not authorized")
        threading.Thread(
            target=self._watch_parent,
            daemon=True,
            name="efoundry-parent-liveness",
        ).start()

    def _watch_parent(self) -> None:
        try:
            while True:
                command = os.read(self._control_fd, 1)
                if command == b"F":
                    deadline = time.monotonic() + _FINISH_RETRY_SECONDS
                    while True:
                        try:
                            self.quiesce_external_workloads()
                        except RuntimeError:
                            if time.monotonic() >= deadline:
                                _terminate_async_process_tree(
                                    self._process_job
                                )
                            time.sleep(_QUIESCENCE_RETRY_SECONDS)
                            continue
                        self._finished.set()
                        return
                if command == b"A":
                    self._abort_after_bounded_quiescence()
                if command == b"":
                    break
        except OSError:
            pass
        self._abort_after_bounded_quiescence()

    def _abort_after_bounded_quiescence(self) -> None:
        """Fence durable daemon work, then terminate the generation tree.

        A malformed journal or unavailable Docker daemon must not leave the
        bootstrap spinning forever with the generation lock.  The durable
        journal remains in place, so a replacement process fails before READY
        until cleanup can be proven.  On Windows the stable named Job is the
        kernel owner of descendant lifetime and is reopened by that replacement.
        """
        deadline = time.monotonic() + _ABORT_RETRY_SECONDS
        while True:
            try:
                self._quiesce_daemon_workloads()
                # POSIX owned subprocesses live in separate sessions and need
                # explicit group termination.  On Windows the stable named
                # Job owns every descendant and this process-local registry
                # disappears atomically with the bootstrap it belongs to.
                if os.name != "nt":
                    self._abort_owned_processes()
                break
            except RuntimeError:
                if time.monotonic() >= deadline:
                    break
                time.sleep(_QUIESCENCE_RETRY_SECONDS)
        _terminate_async_process_tree(self._process_job)

    def _quiesce_daemon_workloads(self) -> None:
        try:
            from epistemic_foundry.security.container_executor import (
                quiesce_generation_candidate_containers,
            )

            quiesce_generation_candidate_containers(
                str(self._journal_path)
            )
        except BaseException as exc:
            raise RuntimeError(
                "generation candidate containers are not quiescent"
            ) from exc

    def quiesce_external_workloads(self) -> None:
        self._quiesce_daemon_workloads()
        try:
            from epistemic_foundry.security.owned_process import (
                require_generation_owned_processes_quiescent,
            )

            require_generation_owned_processes_quiescent()
            self._process_job.require_no_descendants()
        except BaseException as exc:
            raise RuntimeError(
                "generation host subprocesses are not quiescent"
            ) from exc

    def _abort_owned_processes(self) -> None:
        try:
            from epistemic_foundry.security.owned_process import (
                abort_generation_owned_processes,
            )

            abort_generation_owned_processes()
        except BaseException as exc:
            raise RuntimeError(
                "generation host subprocesses could not be aborted"
            ) from exc

    def publish_result(
        self,
        exit_status: int,
        stdout_bytes: bytes,
        stderr_bytes: bytes,
    ) -> None:
        if (
            type(exit_status) is not int
            or type(stdout_bytes) is not bytes
            or type(stderr_bytes) is not bytes
        ):
            raise RuntimeError("async evolution exit status is invalid")
        sys.stdout.buffer.write(stdout_bytes)
        sys.stdout.buffer.flush()
        sys.stderr.buffer.write(stderr_bytes)
        sys.stderr.buffer.flush()
        frame = (
            f"RESULT {exit_status} {len(stdout_bytes)} {len(stderr_bytes)}\n"
        ).encode("ascii")
        os.write(self._ready_fd, frame)
        self._finished.wait()

    def close(self) -> None:
        for attribute in ("_ready_fd", "_control_fd"):
            fd = getattr(self, attribute, -1)
            if fd >= 0:
                setattr(self, attribute, -1)
                try:
                    os.close(fd)
                except OSError:
                    pass
        self._lock.close()


class _Utf8Capture(io.TextIOBase):
    """Capture both text writes and direct ``.buffer`` JSON writes exactly."""

    def __init__(self) -> None:
        super().__init__()
        self.buffer = io.BytesIO()

    @property
    def encoding(self) -> str:
        return "utf-8"

    @property
    def errors(self) -> str:
        return "backslashreplace"

    def write(self, value: str) -> int:
        if type(value) is not str:
            raise TypeError("capture accepts text writes only")
        self.buffer.write(value.encode(self.encoding, errors=self.errors))
        return len(value)

    def flush(self) -> None:
        return None

    def isatty(self) -> bool:
        return False

    def captured_bytes(self) -> bytes:
        return self.buffer.getvalue()


def _activate_async_evolution_guard() -> _AsyncEvolutionGuard | None:
    """Acquire the generation lock, await GO, and watch parent liveness."""
    lock_key = os.environ.pop(_EVOLUTION_LOCK_KEY_ENV, None)
    control_text = os.environ.pop(_ASYNC_CONTROL_FD_ENV, None)
    ready_text = os.environ.pop(_ASYNC_READY_FD_ENV, None)
    if lock_key is None and control_text is None and ready_text is None:
        return None
    if lock_key is None or control_text is None or ready_text is None:
        raise RuntimeError("async evolution supervision is incomplete")
    control_fd = int(control_text)
    ready_fd = int(ready_text)
    if control_fd < 3 or ready_fd < 3 or control_fd == ready_fd:
        raise RuntimeError("async evolution supervision descriptors are invalid")
    # The file lock serializes replacement bootstraps only; acquiring it is
    # not treated as descendant-quiescence evidence.  The stable named Job is
    # opened and assigned, its accounting and the durable container journal
    # are reconciled, and only then may _AsyncEvolutionGuard publish READY.
    lock = _EvolutionRunLock(lock_key)
    try:
        process_job = _WindowsEvolutionJob(lock_key)
        journal_path = _LOCK_DIRECTORY / f"{lock_key}.containers.json"
        os.environ[_EVOLUTION_CONTAINER_JOURNAL_ENV] = str(journal_path)
        return _AsyncEvolutionGuard(
            lock, control_fd, ready_fd, journal_path, process_job
        )
    except BaseException:
        for fd in (ready_fd, control_fd):
            try:
                os.close(fd)
            except OSError:
                pass
        lock.close()
        raise

def _force_utf8_streams() -> None:
    """Emit UTF-8 regardless of the host console code page.

    The CLI writes JSON containing non-ASCII text.  Under ``-I`` the
    interpreter ignores ``PYTHONUTF8`` and ``PYTHONIOENCODING``, so on a
    Windows console it would default to the legacy code page and raise
    ``UnicodeEncodeError`` on the first em dash.  Isolation is worth keeping,
    so the streams are reconfigured here instead.
    """
    for stream_name in ("stdout", "stderr"):
        stream = getattr(sys, stream_name, None)
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="backslashreplace")
            continue
        buffer = getattr(stream, "buffer", None)
        if buffer is not None:
            setattr(
                sys,
                stream_name,
                io.TextIOWrapper(
                    buffer, encoding="utf-8", errors="backslashreplace"
                ),
            )


def _fail(code: str, message: str) -> "int":
    """Report a bootstrap failure as one JSON object on stderr."""
    payload = {
        "error_code": code,
        "message": message,
        "runtime_root": str(RUNTIME_ROOT),
        "status": "BOOTSTRAP_FAILED",
    }
    print(json.dumps(payload, sort_keys=True), file=sys.stderr)
    return BOOTSTRAP_FAILURE


def _run_application(argv: list[str]) -> int:
    try:
        from epistemic_foundry.cli.main import main as cli_main
    except Exception as exc:  # noqa: BLE001 - reported verbatim to the caller
        return _fail(
            "BUNDLED_IMPORT_FAILED",
            f"the bundled epistemic_foundry package failed to import: {exc}",
        )

    resolved = Path(
        getattr(sys.modules["epistemic_foundry"], "__file__", "")
    ).resolve()
    try:
        resolved.relative_to(PACKAGE_ROOT)
    except ValueError:
        return _fail(
            "BUNDLED_IMPORT_FAILED",
            "epistemic_foundry resolved outside the bundled runtime: "
            f"{resolved}",
        )

    # `main` takes argv explicitly, so the arguments are passed rather than
    # written into `sys.argv`; `prog` is still set for help and error text.
    sys.argv[0] = "efoundry"
    return int(cli_main(argv))


def _consume_internal_dispatch(
    argv: list[str],
) -> tuple[str, tuple[str, ...]] | None:
    """Consume one Node-issued private dispatch token and bind its operation."""
    operation = os.environ.pop(_INTERNAL_OPERATION_ENV, None)
    token = os.environ.pop(_INTERNAL_DISPATCH_TOKEN_ENV, None)
    if operation is None and token is None:
        return None
    valid_argv = argv in ([operation], ["--json", operation])
    if operation == "_validate-json-stdin":
        valid_argv = (
            len(argv) == 3
            and argv[0] == operation
            and argv[1] == "--"
            and type(argv[2]) is str
            and bool(argv[2])
        )
    if (
        operation not in _INTERNAL_OPERATIONS
        or type(token) is not str
        or _INTERNAL_TOKEN_PATTERN.fullmatch(token) is None
        or not valid_argv
    ):
        raise ValueError("private runtime dispatch is invalid")
    operation_args = tuple(argv[1:]) if operation == "_validate-json-stdin" else ()
    return operation, operation_args


def _run_internal_application(
    operation: str, operation_args: tuple[str, ...] = ()
) -> int:
    try:
        from epistemic_foundry.cli.internal_transport import main as internal_main
    except Exception as exc:  # noqa: BLE001 - reported verbatim to the caller
        return _fail(
            "BUNDLED_IMPORT_FAILED",
            f"the bundled private transport failed to import: {exc}",
        )

    resolved = Path(
        getattr(sys.modules["epistemic_foundry"], "__file__", "")
    ).resolve()
    try:
        resolved.relative_to(PACKAGE_ROOT)
    except ValueError:
        return _fail(
            "BUNDLED_IMPORT_FAILED",
            "epistemic_foundry resolved outside the bundled runtime: "
            f"{resolved}",
        )
    return int(internal_main(operation, operation_args))


def main(argv: list[str]) -> int:
    _force_utf8_streams()
    os.environ.pop(_EVOLUTION_CONTAINER_JOURNAL_ENV, None)
    lock_probe = os.environ.pop(_EVOLUTION_LOCK_PROBE_ENV, None)
    if lock_probe not in (None, "1"):
        return _fail(
            "EVOLUTION_SUPERVISION_FAILED",
            "async evolution lock-probe mode is invalid",
        )
    # The runtime closure is immutable by inventory contract. Never create
    # __pycache__ entries inside the installed payload.
    sys.dont_write_bytecode = True
    if sys.version_info < (3, 12):
        return _fail(
            "PYTHON_VERSION_UNSUPPORTED",
            "the bundled runtime requires Python 3.12 or newer, "
            f"found {sys.version_info.major}.{sys.version_info.minor}",
        )
    if not PACKAGE_ROOT.is_dir():
        return _fail(
            "RUNTIME_INTEGRITY_FAILED",
            f"the bundled package root is missing at {PACKAGE_ROOT}",
        )
    if not MANIFEST_PATH.is_file():
        return _fail(
            "RUNTIME_INTEGRITY_FAILED",
            f"the runtime manifest is missing at {MANIFEST_PATH}",
        )

    # The bundled tree is the only place the application may come from, so it
    # goes at the front and nothing else is added.
    sys.path.insert(0, str(PACKAGE_ROOT))

    try:
        internal_dispatch = _consume_internal_dispatch(argv)
    except ValueError as exc:
        return _fail("RUNTIME_INTEGRITY_FAILED", str(exc))

    evolution_guard: _AsyncEvolutionGuard | None = None
    try:
        evolution_guard = _activate_async_evolution_guard()
    except (BlockingIOError, OSError, RuntimeError, ValueError) as exc:
        return _fail("EVOLUTION_SUPERVISION_FAILED", str(exc))
    if evolution_guard is None:
        if lock_probe is not None:
            return _fail(
                "EVOLUTION_SUPERVISION_FAILED",
                "async evolution lock-probe supervision is incomplete",
            )
        if (
            internal_dispatch is not None
            and internal_dispatch[0] == _INTERNAL_EXECUTION_OPERATION
        ):
            return _fail(
                "EVOLUTION_SUPERVISION_FAILED",
                "private evolution execution requires a supervised dispatch",
            )
        if internal_dispatch is not None:
            return _run_internal_application(*internal_dispatch)
        return _run_application(argv)

    stdout_capture = _Utf8Capture()
    stderr_capture = _Utf8Capture()
    try:
        if lock_probe == "1":
            if internal_dispatch is not None:
                return _fail(
                    "EVOLUTION_SUPERVISION_FAILED",
                    "lock-probe dispatch cannot carry an internal operation",
                )
            evolution_guard.publish_result(0, b"", b"")
            return 0
        if (
            internal_dispatch is None
            or internal_dispatch[0] != _INTERNAL_EXECUTION_OPERATION
        ):
            return _fail(
                "EVOLUTION_SUPERVISION_FAILED",
                "supervised dispatch is not bound to evolution execution",
            )
        with (
            contextlib.redirect_stdout(stdout_capture),
            contextlib.redirect_stderr(stderr_capture),
        ):
            exit_status = _run_internal_application(*internal_dispatch)
        evolution_guard.quiesce_external_workloads()
        evolution_guard.publish_result(
            exit_status,
            stdout_capture.captured_bytes(),
            stderr_capture.captured_bytes(),
        )
        return exit_status
    finally:
        evolution_guard.close()


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except SystemExit:
        raise
    except KeyboardInterrupt:
        raise SystemExit(BOOTSTRAP_FAILURE)
