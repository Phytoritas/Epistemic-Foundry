---
name: foundry-reason
description: "Apply typed inductive, deductive, abductive, contradiction, and causal reasoning without converting plausibility into proof."
metadata:
  architecture-version: "4.0.0"
  status: "ACTIVE"
---

# Reason from source evidence

Use reported observations to compare competing predictions. Record each
prediction before testing it. Keep the species, compartment, intervention,
measurement and time scale explicit. Use the same comparison to examine
whether a revision addresses the earlier objection.

## Literature research

Run the plugin's bundled literature workflow with Python 3.12+ and the
project's Python dependencies. Prepare exact source excerpts and select
both model routes before starting. [Input and model routes](references/literature-input.md)

```text
python <plugin-root>/scripts/literature-research.py --input <packet.json> --source-root <source-directory> --output <new-result.json> --generations 3
```

Resume a partial run with its saved inputs and model routes. When the question
or evidence changes, select an existing candidate and start a new output.
[Resume, branch and adaptive research](references/literature-continuation.md)

Use the source readers to retrieve exact paragraphs from cited papers or
continue a candidate using its peer's requests. [Rereading sources](references/literature-rereading.md)

## Research monitor

```text
python <plugin-root>/scripts/research-monitor.py --runs-root <research-output-directory> --port 8765
```

Open the loopback URL printed by the monitor. Select a node to read its source
excerpts, hypothesis, peer review or execution state. The monitor reads saved
documents. Its copy button prepares an editable instruction for the user.
Use Codex to submit that instruction.

The result is a model assessment of the supplied evidence, with citations and
unresolved questions. Use typed ArgumentGraph and Passport operations when
the task calls for canonical artifacts.
