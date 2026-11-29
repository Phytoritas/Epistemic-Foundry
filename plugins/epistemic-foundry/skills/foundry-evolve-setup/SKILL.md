---
name: foundry-evolve-setup
description: "Create a typed EvolutionRunSpec, seed genomes, evaluator and holdout manifests, diversity axes, budgets, and stop rules."
metadata:
  architecture-version: "4.0.0"
  status: "ACTIVE"
---

# Evolution setup

Produce no running code until the user objective has a canonical claim family, scope, predictions, falsifiers, evidence boundary, allowed population types, evaluation cascade, hidden holdout policy, statistical family, budget, and stop conditions. Missing evaluator validity or holdout authority returns SPEC_GAP/BLOCKED.

## Installed executable slice

Resolve the installed plugin root from this skill and run its `bin/efoundry.mjs`. The runtime rechecks the server-pinned Windows research workspace regardless of the launching repository. Omit `workspace_id`.

Prepare a complete EvolutionRunSpec on stdin and call:

```text
node <plugin-root>/bin/efoundry.mjs --json evolve setup \
  --evaluator-bundle-file <workspace-relative-path> \
  --holdout-manifest-file <workspace-relative-path> \
  --research-brief-file <workspace-relative-path> \
  --idempotency-key <stable-key> --expected-revision null
```

The research brief must name exact workspace-relative `evidence_v2`, original source, resolved-reference, and seed-genome files. Existing `evidence_v2` and source documents remain read-only. Hidden material is represented only by sealed dependency-cluster or simulation-case identifiers and must not enter the public snapshot, model context, or public evaluator. Setup persists the research snapshot, every resolved reference, and every seed before it qualifies the immutable run; retain the returned run ID for `foundry-evolve-run`.

By default, canonical state and generated run projections belong under the plugin-managed data root, never in the launching repository or the research corpus. A user-supplied data root is an explicit run-scoping choice and must be reused for setup, run, and inspection.
