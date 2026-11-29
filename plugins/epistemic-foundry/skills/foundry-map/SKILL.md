---
name: foundry-map
description: "Inspect workspace mapping contracts and report current map-tool availability. Use for dependency and blast-radius mapping."
metadata:
  architecture-version: "4.0.0"
  status: "ACTIVE"
---

# Workspace Cartographer

For an authorized mapping implementation, freeze the input snapshot, inventory typed entities, extract edges, and compute structural metrics, query personalization, and blast radius separately. Preserve algorithms, exclusions, and coverage in the result.

## Current availability

The installed `foundry.map.query` uses the server-pinned Windows research
workspace regardless of the project from which Codex was launched. Omit
`workspace_id`. The server supplies the workspace identity and rechecks the pinned root.

Use only the returned `WorkspaceMapSnapshot`, including its stated included,
excluded, and truncated scopes. Do not synthesize a snapshot by hand. If the
runtime returns `UNAVAILABLE`, report that observed result rather than treating
it as an empty map. The snapshot is a read model, not a registered artifact or
receipt.
