from __future__ import annotations

import hashlib
import os
import stat
from types import SimpleNamespace

from epistemic_foundry.security.container_executor import (
    _cross_api_file_identity,
    create_candidate_container_executor,
)


def _details(**overrides: int) -> SimpleNamespace:
    values = {
        "st_dev": 17,
        "st_ino": 23,
        "st_mode": stat.S_IFREG | 0o777,
        "st_size": 101,
        "st_mtime_ns": 1_729_315_200_905_058_500,
        "st_ctime_ns": 1_729_315_199_429_431_900,
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def test_cross_api_identity_ignores_only_windows_stat_representation_drift() -> None:
    path_details = _details()
    descriptor_details = _details(
        st_mode=stat.S_IFREG | 0o666,
        st_ctime_ns=1_729_315_200_905_058_500,
    )

    assert _cross_api_file_identity(path_details) == _cross_api_file_identity(
        descriptor_details
    )
    for field, changed in (
        ("st_dev", 18),
        ("st_ino", 24),
        ("st_mode", stat.S_IFDIR | 0o777),
        ("st_size", 102),
        ("st_mtime_ns", 1_729_315_200_905_058_501),
    ):
        assert _cross_api_file_identity(path_details) != _cross_api_file_identity(
            _details(**{field: changed})
        )


def test_executor_factory_accepts_an_unchanged_local_runtime(tmp_path) -> None:
    runtime_parent = tmp_path / "runtime"
    runtime_parent.mkdir()
    runtime = runtime_parent / "docker.exe"
    runtime_bytes = b"fixture executable bytes\n"
    runtime.write_bytes(runtime_bytes)
    runtime.chmod(0o755)
    trusted_cwd = tmp_path / "work"
    trusted_cwd.mkdir()

    execute = create_candidate_container_executor(
        runtime_executable=runtime,
        trusted_runtime_parent=runtime_parent,
        expected_runtime_sha256="sha256:" + hashlib.sha256(runtime_bytes).hexdigest(),
        trusted_host_cwd=trusted_cwd,
        resolve_candidate_artifact=lambda _artifact_id: {},
        resolve_execution_authority=lambda _authority_id: {},
        trusted_candidate_artifact_byte_cap=1024,
        trusted_stdin_byte_cap=1024,
        trusted_output_byte_cap=1024,
    )

    assert callable(execute)
    assert os.path.isfile(runtime)
