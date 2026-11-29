from __future__ import annotations

import io
import os
import tarfile

import pytest

import epistemic_foundry.security.container_executor as container_executor


VOLUME_NAME = "efv-" + "a" * 48
STAGING_NAME = "efs-" + "a" * 48
EXECUTION_NAME = "efc-" + "a" * 48
OWNERSHIP_TOKEN = "b" * 64
CONTAINER_ID = "c" * 64
IMAGE = "python@sha256:" + "d" * 64
QUOTAS = {
    "cpu_seconds": 2,
    "wall_clock_seconds": 4,
    "memory_bytes": 256 * 1024 * 1024,
    "disk_write_bytes": 8 * 1024 * 1024,
    "process_count": 32,
}


def _host_mount(read_only: bool) -> dict:
    return {
        "Type": "volume",
        "Source": VOLUME_NAME,
        "Target": "/candidate",
        "ReadOnly": read_only,
        "Consistency": "",
        "BindOptions": None,
        "VolumeOptions": {
            "NoCopy": True,
            "Labels": None,
            "Subpath": "",
            "DriverConfig": {},
        },
        "TmpfsOptions": None,
        "ImageOptions": None,
    }


def _container_record(*, read_only: bool) -> dict:
    cpu_period, cpu_quota = container_executor._cpu_controls(QUOTAS)
    tmp_bytes, shm_bytes = container_executor._writable_mount_budgets(QUOTAS)
    name = EXECUTION_NAME if read_only else STAGING_NAME
    return {
        "Id": CONTAINER_ID,
        "Name": f"/{name}",
        "RestartCount": 0,
        "Config": {
            "Image": IMAGE,
            "Labels": {
                container_executor._CONTAINER_OWNERSHIP_LABEL: OWNERSHIP_TOKEN
            },
            "Entrypoint": ["/usr/local/bin/python"],
            "Cmd": ["/candidate/implementation.py"],
            "User": "65532:65532",
            "WorkingDir": "/candidate",
            "OpenStdin": True,
            "Healthcheck": None,
            "Volumes": None,
        },
        "HostConfig": {
            "NetworkMode": "none",
            "ReadonlyRootfs": True,
            "Privileged": False,
            "PidsLimit": QUOTAS["process_count"],
            "Memory": QUOTAS["memory_bytes"],
            "MemorySwap": QUOTAS["memory_bytes"],
            "MemorySwappiness": 0,
            "CpuPeriod": cpu_period,
            "CpuQuota": cpu_quota,
            "ShmSize": shm_bytes,
            "AutoRemove": False,
            "PidMode": "",
            "IpcMode": "private",
            "CgroupnsMode": "private",
            "RestartPolicy": {"Name": "no", "MaximumRetryCount": 0},
            "CapDrop": ["ALL"],
            "CapAdd": None,
            "SecurityOpt": ["no-new-privileges:true"],
            "Devices": None,
            "DeviceRequests": None,
            "Binds": None,
            "VolumesFrom": None,
            "Mounts": [_host_mount(read_only)],
            "PublishAllPorts": False,
            "PortBindings": {},
            "LogConfig": {"Type": "none"},
            "Tmpfs": {
                "/tmp": (
                    "rw,noexec,nosuid,nodev,"
                    f"size={tmp_bytes},mode=1777"
                )
            },
            "Ulimits": [
                {
                    "Name": "cpu",
                    "Soft": QUOTAS["cpu_seconds"],
                    "Hard": QUOTAS["cpu_seconds"],
                }
            ],
        },
        "Mounts": [
            {
                "Type": "volume",
                "Name": VOLUME_NAME,
                "Driver": "local",
                "Destination": "/candidate",
                "RW": not read_only,
                "Mode": "ro" if read_only else "rw",
            }
        ],
        "State": {
            "Status": "created",
            "Running": False,
            "Restarting": False,
            "Dead": False,
            "Pid": 0,
            "StartedAt": "0001-01-01T00:00:00Z",
            "FinishedAt": "0001-01-01T00:00:00Z",
        },
    }


@pytest.mark.parametrize("read_only", [False, True])
def test_candidate_volume_is_the_only_admitted_non_tmpfs_mount(
    read_only: bool,
) -> None:
    name = EXECUTION_NAME if read_only else STAGING_NAME
    record = _container_record(read_only=read_only)

    assert container_executor._validate_created_container(
        record,
        container_id=CONTAINER_ID,
        container_name=name,
        ownership_token=OWNERSHIP_TOKEN,
        candidate_volume_name=VOLUME_NAME,
        candidate_volume_read_only=read_only,
        image_reference=IMAGE,
        entrypoint="/usr/local/bin/python",
        argv=("/candidate/implementation.py",),
        quotas=QUOTAS,
    )
    assert container_executor._validate_never_started_container(record)

    record["Mounts"] = []
    assert not container_executor._validate_created_container(
        record,
        container_id=CONTAINER_ID,
        container_name=name,
        ownership_token=OWNERSHIP_TOKEN,
        candidate_volume_name=VOLUME_NAME,
        candidate_volume_read_only=read_only,
        image_reference=IMAGE,
        entrypoint="/usr/local/bin/python",
        argv=("/candidate/implementation.py",),
        quotas=QUOTAS,
    )


def test_image_declared_volume_and_nonlocal_candidate_volume_are_refused() -> None:
    record = _container_record(read_only=True)
    record["Config"]["Volumes"] = {"/data": {}}
    assert not container_executor._validate_created_container(
        record,
        container_id=CONTAINER_ID,
        container_name=EXECUTION_NAME,
        ownership_token=OWNERSHIP_TOKEN,
        candidate_volume_name=VOLUME_NAME,
        candidate_volume_read_only=True,
        image_reference=IMAGE,
        entrypoint="/usr/local/bin/python",
        argv=("/candidate/implementation.py",),
        quotas=QUOTAS,
    )
    assert not container_executor._validate_owned_volume(
        {
            "Name": VOLUME_NAME,
            "Driver": "remote",
            "Scope": "local",
            "Labels": {
                container_executor._VOLUME_OWNERSHIP_LABEL: OWNERSHIP_TOKEN
            },
            "Options": None,
        },
        volume_name=VOLUME_NAME,
        ownership_token=OWNERSHIP_TOKEN,
    )


def test_candidate_volume_readback_requires_exact_regular_file_bytes() -> None:
    payload = io.BytesIO()
    content = b"print('candidate')\n"
    with tarfile.open(fileobj=payload, mode="w") as archive:
        root = tarfile.TarInfo(".")
        root.type = tarfile.DIRTYPE
        archive.addfile(root)
        member = tarfile.TarInfo("./implementation.py")
        member.size = len(content)
        archive.addfile(member, io.BytesIO(content))

    assert container_executor._candidate_files_from_copied_tar(
        payload.getvalue(), byte_cap=len(payload.getvalue())
    ) == {"implementation.py": content}

    unsafe = io.BytesIO()
    with tarfile.open(fileobj=unsafe, mode="w") as archive:
        member = tarfile.TarInfo("./implementation.py")
        member.type = tarfile.SYMTYPE
        member.linkname = "/etc/passwd"
        archive.addfile(member)
    with pytest.raises(
        container_executor.CandidateContainerRefused,
        match="unsafe tar member",
    ):
        container_executor._candidate_files_from_copied_tar(
            unsafe.getvalue(), byte_cap=len(unsafe.getvalue())
        )


def _pin(path: os.PathLike[str] | str, *, executable: bool) -> container_executor._PathPin:
    absolute = os.path.abspath(os.fspath(path))
    details = os.stat(absolute)
    return container_executor._PathPin(
        path=absolute,
        device=details.st_dev,
        inode=details.st_ino,
        executable=executable,
    )


@pytest.mark.parametrize(
    ("role", "name", "state", "container_id"),
    [
        ("STAGING", STAGING_NAME, "CLAIMED", None),
        ("STAGING", STAGING_NAME, "CREATED", CONTAINER_ID),
        ("STAGING", STAGING_NAME, "SEALED", CONTAINER_ID),
        ("EXECUTION", EXECUTION_NAME, "SEALED", CONTAINER_ID),
    ],
)
def test_generation_quiescence_removes_container_before_volume_at_crash_cuts(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
    role: str,
    name: str,
    state: str,
    container_id: str | None,
) -> None:
    runtime_parent_path = tmp_path / "runtime"
    runtime_parent_path.mkdir()
    runtime_path = runtime_parent_path / "docker.exe"
    runtime_path.write_bytes(b"runtime")
    runtime_path.chmod(0o755)
    cwd_path = tmp_path / "cwd"
    cwd_path.mkdir()
    journal_path = tmp_path / (("e" * 64) + ".containers.json")
    monkeypatch.setenv(
        container_executor._GENERATION_CONTAINER_JOURNAL_ENV,
        str(journal_path),
    )
    record = container_executor._journal_record(
        runtime=_pin(runtime_path, executable=True),
        runtime_parent=_pin(runtime_parent_path, executable=False),
        expected_runtime_digest="sha256:" + "f" * 64,
        trusted_cwd=_pin(cwd_path, executable=False),
        container_name=name,
        container_role=role,
        ownership_token=OWNERSHIP_TOKEN,
        container_id=container_id,
        volume_name=VOLUME_NAME,
        volume_state=state,
    )
    container_executor._write_generation_journal(journal_path, [record])
    events: list[str] = []

    monkeypatch.setattr(
        container_executor,
        "_force_remove_claimed_container",
        lambda **_kwargs: events.append("container") or True,
    )
    monkeypatch.setattr(
        container_executor,
        "_force_remove_claimed_volume",
        lambda **_kwargs: events.append("volume") or True,
    )

    container_executor.quiesce_generation_candidate_containers(
        str(journal_path)
    )

    assert events == ["container", "volume"]
    assert not journal_path.exists()
