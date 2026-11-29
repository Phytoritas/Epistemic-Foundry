# Reread the sources for a saved candidate

If a saved comparison says a known paper's methods or results are missing from
the cards, reread that paper with the installed command:
`scripts/literature-source-context.py --from-run <result.json>
--source-root <corpus-root> --claim-id <current_claim_id> --query "source phrase"`.
It returns complete matching paragraphs/captions and exact source locators.
Read all relevant matches, including figure captions; `omitted_matches` records
the limit. Vary the phrase when the source uses different terminology. No match
does not establish absence from the study. Interpret the passage, preserve its
actual conditions and original study identity, then add warranted observations
to a new input and branch. Keep source interpretation separate from critique
of the earlier model in the reason memo. This helper does not run models or
rewrite the selected research. The monitor remains the observation surface.
If the stored path is only a short excerpt, retrieve the original paper through
the available corpus or publisher access before reporting broader absence.

When the completed parent's peer review contains structured
`source_context_requests`, use `scripts/literature-reread.py --from-run
<result.json> --parent-candidate <candidate_id> --source-root <corpus-root>
--output <new-reread-branch.json> --generations 1` to read requested context
and continue that parent. The peer's claim IDs and queries, together with the
previous reader's unfinished requests, select passages;
the parent's configured model interprets them by default. New branches allow
three reading batches, with query reformulation after inspecting results.
`--reading-batches 1..6` freezes that limit. Term ranking retrieves paragraphs;
it does not assess scientific support. Use
`--reader-lane codex|claude` only for a deliberate choice of the other configured
reader. Code assigns new IDs, copies exact source spans and checks the combined
input. The model's source interpretation and criticism remain advisory.

The reading phase retains requests, documents, passages, omissions and each
reader response in the same research JSON. All batches share the 24,000-character
and six-new-card limits. Explicit DOI metadata can resolve a local paper through
`--corpus-index` or public PMC text/PDF acquisition; new source copies stay under
`OUTPUT-STEM.sources` inside the source root. Supply `--acquisition-dir`
to choose a different directory within that root. Failure retains the original
locator and its actual scope. Acquiring text does not inspect figure pixels or
separate supplements. If reading produces no additional coverage, the branch
ends as `NO_NEW_EVIDENCE` with a reason and no new council. A missing file or bad
model response remains partial. Neither outcome establishes paper-wide absence
or completes the larger research question. Resume with `--source-root
<corpus-root> --output <new-reread-branch.json> --resume`, omitting parent inputs;
the frozen reader responses and subsequent council successes are reused.
Evidence additions and the next reading batch are saved together. Saved older
single-batch documents retain their frozen behavior on resume.
Older reviews without requests are left unchanged and report `NO_REQUESTS`.
Select another reading question or obtain the full paper when appropriate;
do not treat repeated excerpts as independent corroboration.
