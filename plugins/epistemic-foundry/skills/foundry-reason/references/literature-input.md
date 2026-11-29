# Prepare a literature research packet

Prepare the packet from sources already read: `research_id`, `research_question`,
`searched_scope`, `claims`, and `lanes`. Each claim has a unique `claim_id`, a
source-faithful `statement`, and `source: {path, char_start, char_end, quote}`
relative to source-root. Copy exact source text and offsets; include available
`scope`, `evidence_layer`, `claim_type`, `author_stance`, `direction`, and
`quantitative` metadata without inventing missing values. Include counter/null
and method evidence. If known, retain `dependency_cluster_id`.

The source root is the directory containing the relative paths in the packet.
The command checks every quoted span against its named local source before
it calls either model. Select where to save the JSON document. Its Markdown
report is written alongside it.

`lanes` names `codex` and `claude`; each specifies `provider`, exact `model_id`
and `effort`. Provider values are `openai_codex_cli` or `anthropic_claude_cli`.
Use two explicitly available models. By default Codex uses the OCX loopback route
and model catalog while keeping its process isolated. The proxy manages OAuth;
never copy account tokens into a packet. A deliberate native-only installation
can set `EFOUNDRY_CODEX_TRANSPORT=direct`; never switch after a failed call without
recording the change.

Read the generated Markdown and JSON. Explain what a connection or boundary
changes, supported by the cited observations, and preserve unresolved links to
the original question. Tests are retrospective, model-assessed interpretations;
they create no biological observations, independent replication, or proof of
novelty. This working-document route does not require canonical promotion.
Use typed ArgumentGraph/Passport operations only when those artifacts are wanted.
