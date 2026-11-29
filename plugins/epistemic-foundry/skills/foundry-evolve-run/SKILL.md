---
name: foundry-evolve-run
description: "Run or resume governed evolution with bounded workers, immutable evaluators, receipts, checkpoints, and explicit stop conditions."
metadata:
  architecture-version: "4.0.0"
  status: "ACTIVE"
---

# Evolution run

Verify dependencies, expected state revision, evaluator hash, holdout ACL, budget and sequential-testing ledger. Reconcile proposed/evaluated/persisted/failed counts. Run multi-objective quality-diversity selection, Red Queen challenges, hidden validation and checkpointing. Stop on any hard integrity, leakage, safety or authority failure.

## Installed executable slice

Run or resume only a setup-qualified persisted identifier:

```text
node <plugin-root>/bin/efoundry.mjs --json evolve run <run-id>
```

The installed runtime uses the fixed `paper-curation` binding regardless of the launching project and writes public projections beneath `<PLUGIN_DATA>/forge/exports/runs`. Reuse the same plugin data root chosen during setup. Reissuing the same command resumes the last complete checkpoint; a completed run is returned without starting another generation.

Both exact-model Codex and Claude lanes must complete independently, and their contradictions remain Aporia. A provider failure is not permission to copy or substitute the other lane. Shinka may optimize only eligible executable EVOLVE-BLOCK code. Pre-start Shinka unavailability may choose the sealed native fallback; a mid-batch failure is quiesced and checkpointed, and native recovery begins only on the next invocation.

Report public and hidden-stage status without hidden content. Literature-only work is capped at `LITERATURE_GROUNDED`; successful simulation screening is capped at `VALIDATION_SCREENED`; replication remains `NOT_RUN` unless a real independent empirical replication was executed. A completed evolution run creates no Passport and makes no promotion claim.
