---
name: foundry-evolve
description: "Route a falsifiable research problem into governed EVOLVE search; not for a single lookup."
metadata:
  architecture-version: "4.0.0"
  status: "ACTIVE"
---

# Evolution Chamber router

Classify whether open-ended search is justified. Freeze an EvolutionRunSpec and evaluator bundle before candidate generation. Load only the minimum child skills. Evolution may propose, mutate, challenge and rank; it cannot promote, alter current evaluators, read hidden holdouts, or erase negative memory.

## Installed A-to-Z route

When the user selects Foundry evolution and asks to execute it, use the research workflow below. This installed route requires the server-pinned Windows research workspace. Omit `workspace_id`.

Use `foundry-intake` to frame the claim and `foundry-observe` for a bounded corpus search before evolution when the supplied EvidencePack is not already closed. An index-wide lexical search is not the same as semantically reviewing every paper: preserve unexecuted lanes as `UNSEARCHED`, and do not convert retrieval hits into evidence support until their source spans and claims are checked.

Then use `foundry-evolve-setup` and `foundry-evolve-run` against the same persisted run. If required `evidence_v2`, evaluator, holdout, execution target, or exact provider model binding is absent, continue all safe evidence work and report the precise missing scientific input; never manufacture it or silently substitute a model. Evolution ends with dossiers, evaluations, checkpoints, and a stop certificate. Parliament and Passport remain separate later stages.
