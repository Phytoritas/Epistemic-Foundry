---
name: foundry-intake
description: "Frame research ideas into scoped claims, predictions, mechanisms, alternatives, and falsifiers before evidence search."
metadata:
  architecture-version: "4.0.0"
  status: "ACTIVE"
---

# Intake and Frame

Resolve goal, scope, constructs, corpus authority, success, and falsification. For E5, conduct a bounded human Interview. Emit an InsightCard, ScopeVector, QueryPlan inputs, and explicit blockers. A claim without a falsifier remains in Inbox.

## Execution status

The installed `foundry.frame.compile` validates and stores a caller-proposed
canonical `InsightCard` in the server-owned paper-curation D03 store. Call it
without `workspace_id`, provide the same `insight_id` in the request and
proposal, and keep the idempotency key stable across retries. Treat completion
as real only when the tool returns `READY` with its artifact receipt; an
`UNAVAILABLE` result is not an empty or completed frame.

Do not invent a separate `ScopeVector`. Use the scope already validated inside
the `InsightCard`, and leave missing scientific values explicit rather than
filling them to satisfy the schema.
