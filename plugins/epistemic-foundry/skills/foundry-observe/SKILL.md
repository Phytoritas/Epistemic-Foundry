---
name: foundry-observe
description: "Acquire relation-aware evidence with receipts across support, counter, null, boundary, method, temporal, and novelty lanes."
metadata:
  architecture-version: "4.0.0"
  status: "ACTIVE"
---

# Observe

Compile search lanes from the framed claim. Register source versions and exact spans. Distinguish UNSEARCHED, SEARCHED_NONE, SEARCHED_WITH_RESULTS, and FAILED. Build a dependency-adjusted Evidence Pack and SearchCompletenessCertificate.

## Executable slice

The installed MCP server reads the server-pinned Windows research workspace regardless of the launching project. Omit `workspace_id`.

First call `foundry.search.plan` with a complete canonical `QueryPlan` as the `request`. Preserve its plan identity and receipt. Then call `foundry.search.execute` with that `query_plan_id`, the current public corpus snapshot hash, stable idempotency data, and matching `target_ref`.

The server builds or refreshes only its plugin-local lexical index and never writes into `paper-curation`. The whole build-and-query operation is bounded by the preregistered query, document, and time budgets.

The MCP executor currently performs the selected lexical lane. Required lanes that were not executed remain visible as `UNSEARCHED`/blocked in the `RetrievalRun` and `CoverageSnapshot`; never reinterpret them as searched-none.

Accept only stored candidate, lane-receipt, run, and coverage artifacts. These outputs are retrieval evidence, not a completed EvidencePack or scientific proof.
