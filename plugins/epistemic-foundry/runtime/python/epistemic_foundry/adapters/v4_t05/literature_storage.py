"""Output-scoped locking and atomic writes for literature research documents."""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from contextlib import contextmanager
import errno
import json
import os
from pathlib import Path
import tempfile
import time
from typing import Any


def default_acquisition_dir(output: Path, source_root: Path) -> Path:
    """Keep newly acquired source copies under the supplied source root."""
    root = source_root.resolve()
    parent = output.parent if output.parent.is_relative_to(root) else root
    return parent / f"{output.stem}.sources"


@contextmanager
def exclusive_output(path: Path) -> Iterator[Path]:
    """Hold a nonblocking OS lock until context exit and yield the resolved output."""
    output = path.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    # Keep the file: unlinking a lockfile could let another writer lock a new inode.
    with output.with_name(output.name + ".lock").open("a+b") as lock:
        lock.seek(0)
        try:
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            busy_errors = {errno.EACCES, errno.EAGAIN}
            if os.name == "nt":
                busy_errors.add(errno.EDEADLK)
            if exc.errno not in busy_errors:
                raise
            raise RuntimeError("research output is already in use") from exc
        # Windows permits locking beyond EOF, so initialization can follow the lock.
        # A contender never reads or writes the locked byte.
        lock.seek(0, os.SEEK_END)
        if lock.tell() == 0:
            lock.write(b"\0")
            lock.flush()
        yield output
        # Closing the file releases the OS lock, including on exceptional exit.


def _atomic_write(path: Path, content: str) -> None:
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", newline="\n", dir=path.parent,
            prefix=f".{path.name}.", suffix=".tmp", delete=False,
        ) as stream:
            temporary = Path(stream.name)
            stream.write(content)
        for attempt in range(5):
            try:
                os.replace(temporary, path)
                break
            except OSError as exc:
                # Windows readers can briefly deny replacement of an open target.
                if (
                    os.name != "nt"
                    or getattr(exc, "winerror", None) not in {5, 32, 33}
                    or attempt == 4
                ):
                    raise
                time.sleep(0.025)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def write_research_output(path: Path, state: Mapping[str, Any], report: str) -> None:
    """Replace JSON, then its derived Markdown, each atomically under the caller's lock.

    The JSON is authoritative; failure between replacements can leave an older report.
    """
    serialized = json.dumps(dict(state), ensure_ascii=False, indent=2, allow_nan=False)
    output = path.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    _atomic_write(output, serialized)
    _atomic_write(output.with_suffix(".md"), report)
