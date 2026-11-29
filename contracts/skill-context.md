# Progressive skill context

The context loader accepts a valid routing decision that identifies one skill. It resolves that skill and its declared local references into a deterministic `ResolvedSkillContext`. The routing decision and policy retain authority over invocation.

## Inventory

The [bundled inventory](../plugins/epistemic-foundry/skills/skill-inventory.json) defines one parent skill, 28 child skills and 17 local Markdown references. Each skill binds its ID, description, invocation disposition, child and reference edges, and the path, SHA-256 digest, byte count and token count of its file. Each reference also binds its selection mode, dependencies and authority-source path and digest pairs. The inventory hash covers the canonical JSON object with the `inventory_hash` field excluded.

| Invocation disposition | Requirement |
| --- | --- |
| `PARENT_ROUTER` | The host may invoke the parent skill implicitly. |
| `IMPLICIT_SAFE` | The host may invoke an eligible skill implicitly. |
| `PARENT_ROUTED` | The parent routes the request using a valid routing decision and the applicable policy. |
| `EXPLICIT_ONLY` | The skill requires an exact invocation, action approval or policy authorization. |

The inventory and each host-facing `agents/openai.yaml` projection must agree.

## Initial metadata

The projection writes each skill name, description and relative path as three tab-separated fields on one line. It uses NFC-normalized UTF-8 with LF line endings and no byte-order mark. The parent appears first and its children follow in UTF-8 byte order by name. Names and paths are ASCII. Descriptions have no tabs or line breaks and consecutive ASCII whitespace collapses to one space.

| Limit | Maximum |
| --- | ---: |
| Total UTF-8 bytes | 6,400 |
| Total `o200k_base` tokens | 1,600 |
| Skill name in ASCII bytes | 64 |
| Description in UTF-8 bytes | 140 |
| Relative path in ASCII bytes | 128 |

If the host sets a smaller budget, the smaller limit applies. The projection must fit all 29 entries. When it exceeds the host budget, implicit discovery is disabled. A reachable parent invoked explicitly can still enter `EXPLICIT_PARENT_ONLY` mode. Token accounting uses the pinned `tiktoken==0.13.0` package and its `o200k_base` encoding with `disallowed_special=()`.

## Reference selection

The loader validates the routing decision, the inventory hash and the skill's invocation disposition. It selects required and matching conditional references, accepts explicitly authorized references by exact ID, and expands dependencies. The inventory defines the direct and conditional mappings for every skill. Reference modes are `REQUIRED`, `CONDITIONAL`, `EXPLICIT_ONLY` and `DISABLED`.

Conditions use `work_class`, `forge_phase`, `request_signal`, `artifact_kind`, `capability`, `backend_id`, `candidate_origin`, `operation` or `status` with `EQUALS`, `IN`, `ANY_OF` or `ALL_OF`. Model proposals can suggest exact IDs. Only the routing decision and authorized input determine the selected references.

All 17 references must be reachable. Each canonical ID appears once in the resulting topological order. Within each layer, the order is constitution, transitive prerequisite, direct required, matching conditional, then explicitly authorized. Ties use the UTF-8 byte order of the canonical IDs. A missing file, dependency, cycle, path alias or depth violation stops resolution.

| Limit | UTF-8 bytes | `o200k_base` tokens | Additional limits |
| --- | ---: | ---: | --- |
| Selected skill file | 4,096 | 1,024 | Frontmatter and body |
| Each reference file | 4,096 | 1,024 | One Markdown file |
| Reference closure | 24,576 | 6,144 | 12 files and depth 5 |
| Skill and reference closure | 28,672 | 7,168 | Both limits apply |

An over-budget selection fails with `REFERENCE_CONTEXT_BUDGET_EXCEEDED`. A successful selection loads each file in full.

## Files and freshness

Reference paths stay under `plugins/epistemic-foundry/skills/foundry/references/` after lexical and real-path resolution. References use canonical repository-relative paths and regular files. The loader denies traversal, symbolic links, junctions and hard-linked files. It checks each selected file against the digest and byte count in the inventory. The token counter verifies the recorded token counts. The loader checks the digests of this contract and [the product specification](../MASTER_SPEC.md) for each selected reference.

The result binds the inventory ID and hash, routing decision ID, selected skill file, ordered reference paths and hashes, selection reasons, dependency depth, byte and token totals, invocation disposition and any warnings. Its context hash covers this result.
