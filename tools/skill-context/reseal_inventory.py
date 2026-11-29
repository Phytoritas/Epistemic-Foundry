"""Reseal updated skill context files using the canonical token counter.

    python tools/skill-context/reseal_inventory.py <skill-id> [<skill-id> ...]

Use --reference to name each edited reference by ID. Use --refresh-authorities
after reviewing changes to the declared authority documents. Then run
`count_tokens.py verify-inventory` and update the J02 fixtures.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def load_counter():
    spec = importlib.util.spec_from_file_location(
        "count_tokens", Path(__file__).with_name("count_tokens.py")
    )
    counter = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(counter)
    return counter


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("skill_ids", nargs="*", help="IDs of edited skills")
parser.add_argument("--reference", action="append", default=[], help="ID of an edited reference")
parser.add_argument(
    "--refresh-authorities", action="store_true", help="rehash declared authority documents"
)
arguments = parser.parse_args()
if not (arguments.skill_ids or arguments.reference or arguments.refresh_authorities):
    parser.error("name an edited skill or reference, or request an authority refresh")

counter = load_counter()

encoding = counter.require_tokenizer()
plugin_root = ROOT / "plugins/epistemic-foundry"
inventory_path = plugin_root / "skills/skill-inventory.json"
inventory = json.loads(inventory_path.read_text(encoding="utf-8"))


def reseal(entries, id_field, edited):
    by_id = {entry[id_field]: entry for entry in entries}
    unknown = sorted(set(edited) - by_id.keys())
    if unknown:
        parser.error(f"unknown {id_field}: {', '.join(unknown)}")
    for entry_id in sorted(set(edited)):
        entry = by_id[entry_id]
        data, text = counter.read_canonical_text(plugin_root / entry["path"])
        tokens, _ = counter.count_text(text, encoding)
        entry["sha256"] = counter.sha256_bytes(data)
        entry["byte_count"] = len(data)
        entry["token_count"] = tokens
        print(f"{entry_id}: bytes={len(data)} tokens={tokens}")


reseal(inventory["skills"], "skill_id", arguments.skill_ids)
reseal(inventory["references"], "reference_id", arguments.reference)

if arguments.refresh_authorities:
    authorities = {}
    for reference in inventory["references"]:
        for source in reference["authority_sources"]:
            source_path = source["path"]
            if source_path not in authorities:
                data, _ = counter.read_canonical_text(ROOT / source_path)
                authorities[source_path] = counter.sha256_bytes(data)
            source["sha256"] = authorities[source_path]

metadata = counter.serialize_metadata(inventory["skills"])
metadata_bytes = metadata.encode("utf-8")
metadata_tokens, _ = counter.count_text(metadata, encoding)
inventory["metadata_projection"] = {
    "sha256": counter.sha256_bytes(metadata_bytes),
    "byte_count": len(metadata_bytes),
    "token_count": metadata_tokens,
}

preimage = dict(inventory)
preimage.pop("inventory_hash", None)
inventory["inventory_hash"] = counter.sha256_bytes(
    counter.canonical_json(preimage).encode("utf-8")
)

inventory_path.write_text(
    json.dumps(inventory, ensure_ascii=False, indent=2) + "\n",
    encoding="utf-8",
    newline="\n",
)
print("inventory_hash=" + inventory["inventory_hash"])
print("metadata=" + json.dumps(inventory["metadata_projection"]))
