"""Rewrite one JSON document with LF line endings, preserving its content.

A Windows-default text write can convert a BOM-less LF document to CRLF, which
makes every line look changed even when only one field moved.  This helper
re-reads the document, verifies it still parses, and writes the identical text
back with LF separators.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path)
    arguments = parser.parse_args()

    raw = arguments.path.read_bytes().decode("utf-8")
    json.loads(raw)
    normalized = raw.replace("\r\n", "\n")
    if normalized != raw:
        arguments.path.write_bytes(normalized.encode("utf-8"))
    print(json.dumps({"path": str(arguments.path), "rewritten": normalized != raw}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
