# Resume or branch a literature run

For autonomous next-step selection, add `--adaptive`. A configured planner
chooses an existing parent and `REVISE`, `REREAD` or `STOP` from the current
evidence, attributed criticism and unfinished reading. It can return to an
older parent; selection is not scientific promotion. `--planner-lane
codex|claude` chooses the configured planning route (default `codex`).
`--reading-batches 1..6` bounds each source-reading action, with the same
`--corpus-index` and `--acquisition-dir` options in [Rereading sources](literature-rereading.md). A successful
read with no new cards still informs the planned revision through its summary
and limits; a failed call remains partial. Keep the fixed mode without
`--adaptive` for comparisons that require unchanged evidence across generations.

An adaptive branch can reuse the saved evidence directly:
`scripts/literature-research.py --from-run <result.json> --parent-candidate
<candidate_id> --source-root <corpus-root> --output <new-result.json>
--adaptive --generations 3`. Omit `--input` when the question and evidence are
unchanged; provide it when making an explicit input update. Decisions, source
reading history and council results remain in that one working document.
The monitor shows each decision's parent, reason and actual reading state.
`STOPPED` retains a reason and unresolved questions; the generation cap is
`GENERATION_BUDGET`. Neither establishes scientific completeness.

Resume a saved research run with `--output <result.json> --source-root
<original-root> --resume`; models, budget and adaptive settings are reused.
An optional input packet must equal the initial input or saved expanded evidence.
Saved successful planning and reading responses are reused before proceeding.

For new evidence or a revised question, add `--from-run <previous-result.json>`
and `--parent-candidate <candidate_id>` to the same command with a new output.
Select the exact candidate from a completed source round; the source JSON's
`population` contains its brief and ID. Record the reason with `--branch-reason`.
For a multiline memo, use `--branch-reason-file <memo.md>` instead. It freezes
the UTF-8 text in the existing reason field; no separate annotation store exists.
Put newly read source observations in current claim cards and source-grounded
comments about prior model errors in this memo. Include exact prior field paths,
short accurate quotations, current evidence IDs and the limitations that remain.
Treat the memo as a re-examination proposal, not a command to accept a verdict.
The source run stays unchanged. The branch stores the chosen parent and its
historical feedback, then performs the requested number of new council rounds
under the current evidence. Prior evaluations are not current evidence.
Corrected or excluded claim IDs are recorded; explain exclusions and retain
counter/null evidence. Changes to study identity need a new claim ID.
To resume this branch, omit `--from-run` and `--parent-candidate` and use
`--resume` with unchanged input and budget. Omit both reason options on resume;
saved context is reused even when the original memo file has changed. Select a parent from a completed council. Output locks reject concurrent
writers before model calls and release when the owning process exits.
