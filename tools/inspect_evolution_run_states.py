"""Read-only listing of persisted evolution run states in one Forge store.

Opens the SQLite state store in immutable mode so the inspection cannot alter
committed research state.  Each committed checkpoint record keeps only the
content hash of its state document, so the state itself is read from the
content-addressed artifact tree.  Prints one line per checkpoint with its
committed generation, generation phase, terminal status, and whether a public
projection already exists on disk.
"""

from __future__ import annotations

import argparse
import json
import sqlite3
from pathlib import Path


def _get(document: object, key: str) -> object:
    return document.get(key) if isinstance(document, dict) else None


def _read_state_document(artifacts: Path, content_hash: object) -> object:
    """Load one content-addressed state document by its ``sha256:...`` hash."""
    if not isinstance(content_hash, str) or not content_hash.startswith("sha256:"):
        return None
    digest = content_hash.removeprefix("sha256:")
    if len(digest) != 64:
        return None
    path = artifacts / digest[:2] / digest[2:] / "content.bin"
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plugin_data", type=Path)
    arguments = parser.parse_args()

    database = arguments.plugin_data / "forge" / "state.sqlite3"
    exports = arguments.plugin_data / "forge" / "exports" / "runs"
    artifacts = arguments.plugin_data / "forge" / "artifacts" / "sha256"
    connection = sqlite3.connect(f"file:{database}?immutable=1", uri=True)
    try:
        rows = connection.execute(
            "SELECT record_type, record_id, value_json FROM revisioned_records "
            "WHERE record_type = 'foundry.evolution.execution-checkpoint.v1'"
        ).fetchall()
    finally:
        connection.close()

    observed: list[dict[str, object]] = []
    for record_type, record_id, value in rows:
        try:
            record = json.loads(value)
        except (TypeError, ValueError):
            continue
        if not isinstance(record, dict):
            continue
        document = _read_state_document(artifacts, record.get("state_content_hash"))
        checkpoint = document.get("checkpoint") if isinstance(document, dict) else None
        run_id = record.get("evolution_run_id")
        if not isinstance(run_id, str):
            continue
        projection_present = False
        if exports.is_dir():
            projection_present = any(
                entry.name.startswith(f"{run_id}--") for entry in exports.iterdir()
            )
        observed.append(
            {
                "record_type": record_type,
                "record_id": record_id,
                "run_id": run_id,
                "generation": record.get("generation"),
                "state_readable": isinstance(document, dict),
                "generation_phase": _get(document, "generation_phase"),
                "post_search_status": _get(document, "post_search_status"),
                "backend_mode": _get(document, "backend_mode"),
                "has_stop_certificate": isinstance(
                    _get(document, "stop_certificate"), dict
                ),
                "checkpoint_id": (
                    checkpoint.get("checkpoint_id")
                    if isinstance(checkpoint, dict)
                    else None
                ),
                "projection_present": projection_present,
            }
        )

    observed.sort(key=lambda entry: (str(entry["run_id"]), str(entry["record_id"])))
    for entry in observed:
        print(json.dumps(entry, ensure_ascii=False))
    print(json.dumps({"record_count": len(observed)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
