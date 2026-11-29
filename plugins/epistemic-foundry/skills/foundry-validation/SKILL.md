---
name: foundry-validation
description: "Preregister and execute validation under capability leases and receipts without relabeling computation as empirical evidence."
metadata:
  architecture-version: "4.0.0"
  status: "ACTIVE"
---

# Validation Bay

Check target eligibility and identifiability. Freeze baseline, perturbation, metrics, seeds, environment, falsification rules, and evidence class before execution. Reconcile actual effects and failures. Return MODEL_COMPATIBLE, FORMALLY_DERIVED, BENCHMARKED, or EMPIRICALLY_OBSERVED as distinct types.

For the installed MCP path, omit `workspace_id`. Submit a complete canonical `ValidationPlan` to `foundry.validation.plan`, then call `foundry.validation.execute` with the stored plan ID, matching target, stable idempotency data, and a real human approval record. The current executor can perform sealed content-hash and schema checks. Any other action is recorded as a `BLOCKED` methodological `ExperimentResult`, not simulated or empirical success. A completed computation never by itself raises the v1 ceiling above `VALIDATION_SCREENED`.
