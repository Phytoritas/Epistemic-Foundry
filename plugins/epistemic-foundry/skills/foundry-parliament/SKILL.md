---
name: foundry-parliament
description: "Run blind asymmetric evidence-gated deliberation with audits, cross-examination, minority report, judge, and attestation."
metadata:
  architecture-version: "4.0.0"
  status: "ACTIVE"
---

# Evidence Parliament

Compile RoleSpecs and distinct evidence ACLs. Validate expected agent count. Preserve vetoes, strongest counterevidence, unresolved objections, and Minority Report. Apply deterministic gates before the Judge; the Attestor sees structured evidence, not persuasive debate prose.

The installed MCP executor does not generate model briefs. Omit `workspace_id`, store a canonical `RoleDispatchPlan` with `foundry.parliament.plan`, and provide independently produced blind `CouncilBrief`, cross-examination, gate, and—when lanes conflict—MinorityReport artifacts before calling `foundry.parliament.execute`. Missing lanes are never substituted. Conflicts remain `MIXED`; stored `FAIL` or `BLOCK` gates constrain promotion.
