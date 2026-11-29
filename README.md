# Epistemic Foundry

Epistemic Foundry turns exact passages from the papers you already hold into competing, testable hypotheses that two independent AI models propose, cross-examine and revise over several rounds. It runs as a Codex plugin and a Python command-line toolkit, and every evidence claim you supply stays tied to the characters it was quoted from, while the models' proposals cite those claims by ID.

## Example

Each evidence claim you supply enters a review as a quote plus its character span in a local file. The synthetic note `examples/literature-demo/corpus/spacing-note.md` contains one sentence.

> Under matched total study time, spaced retrieval practice produced higher 14-day delayed-recall scores than rereading.

| What you do | What Epistemic Foundry returns |
| --- | --- |
| Search the demo notes for `delayed AND recall` | `spacing-note` ranks first, with `delayed` at characters 92–99 |
| Cite that sentence as claim `C1` at characters 11–129 | The passage check accepts the input, and the saved report lists `C1: spacing-note.md characters 11–129` |
| Change `higher` to `much higher` in the quote | The run stops before any model call with `ValueError: C1: excerpt does not match the named source span` |

## How it works

```mermaid
flowchart LR
    P["Quoted passages<br/>with character spans"] --> K{"Passage<br/>check"}
    K --> C["Codex lane<br/>proposal"]
    K --> L["Claude lane<br/>proposal"]
    C --> X["Cross-examination"]
    L --> X
    X --> R["Next round<br/>revises a candidate"]
    R --> C
    R --> L
    X --> S["JSON and Markdown<br/>saved after each step"]
```

1. Each lane proposes a mechanism with predictions, falsifiers, rival explanations and the measurements that would test it.
2. Each lane reviews the other lane's proposal against the cited passages. It records objections, literature comparisons that weigh the proposal's expectation against a competing one, insights labelled `SUPPORTED_CONNECTION`, `HYPOTHESIS` or `UNRESOLVED`, and requests to reread a source.
3. The next round revises a chosen candidate. With `--adaptive`, a planner decides whether to revise, reread the sources or stop.
4. The JSON working document is saved after every step with a Markdown report beside it. `--resume` continues after a failed model call, and a local browser monitor draws the run as a graph.

The Codex lane runs `codex exec` in a read-only sandbox with its shell tool disabled. The Claude lane runs `claude -p` with no tools.

## Install

Epistemic Foundry needs Python 3.12 or newer.

```bash
git clone https://github.com/Phytoritas/Epistemic-Foundry.git
cd Epistemic-Foundry
python3 -m venv .venv
source .venv/bin/activate
pip install -e .
```

```powershell
git clone https://github.com/Phytoritas/Epistemic-Foundry.git
cd Epistemic-Foundry
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -e .
```

A literature review also needs the `codex` and `claude` CLIs, installed and signed in. To use the plugin inside Codex, run these two commands from the cloned folder.

```bash
codex plugin marketplace add .
codex plugin add epistemic-foundry@epistemic-foundry-local
```

## Walkthrough

<details>
<summary><b>Run the demo step by step</b></summary>

### 1. Search the demo notes

This step makes no model calls. Matches are ranked by BM25 and carry their character positions in the source file (output trimmed).

```console
$ efoundry retrieve build examples/literature-demo/corpus demo-runs/index.sqlite
outcome: PASS
db_path: demo-runs/index.sqlite
index_kind: sqlite-fts5
...
document_count: 2
...

$ efoundry retrieve query demo-runs/index.sqlite --expression "delayed AND recall"
outcome: PASS
...
result_count: 2
results:
  - {'document_id': 'spacing-note', ..., 'snippets': [{'term': 'delayed', 'char_start': 92, 'char_end': 99, 'text': 'delayed', ...}, ...], 'rank': 1}
  - {'document_id': 'rereading-note', ..., 'snippets': [{'term': 'delayed', 'char_start': 95, 'char_end': 102, 'text': 'Delayed', ...}, ...], 'rank': 2}
```

`examples/` also holds sample artifacts for the JSON Schemas in `schemas/`. `efoundry validate claim-card examples/sample_claim.json` checks one of them and prints `outcome: PASS`. Each `efoundry` command exits with a code that matches its outcome, for example 0 for `PASS` and 20 for `FAIL`.

### 2. Set the models in the packet

`examples/literature-demo/packet.json` holds the research question, the two model lanes and two claims with their source spans. Replace `<codex-model-id>` and `<claude-model-id>` with models your CLIs can use. The two lanes need different model IDs.

```json
{
  "claim_id": "C1",
  "statement": "Spaced retrieval practice gave higher 14-day delayed recall than rereading.",
  "source": {
    "path": "spacing-note.md",
    "char_start": 11,
    "char_end": 129,
    "quote": "Under matched total study time, spaced retrieval practice produced higher 14-day delayed-recall scores than rereading."
  }
}
```

Source paths are relative to `--source-root`, and character positions count from the start of the file. A packet holds 1 to 128 claims.

### 3. Run the review

```bash
export EFOUNDRY_CODEX_TRANSPORT=direct
python plugins/epistemic-foundry/scripts/literature-research.py --input examples/literature-demo/packet.json --source-root examples/literature-demo/corpus --output demo-runs/spacing-demo.json --generations 3
```

```powershell
$env:EFOUNDRY_CODEX_TRANSPORT = "direct"
python plugins/epistemic-foundry/scripts/literature-research.py --input examples/literature-demo/packet.json --source-root examples/literature-demo/corpus --output demo-runs/spacing-demo.json --generations 3
```

`EFOUNDRY_CODEX_TRANSPORT=direct` sends the Codex lane through your own Codex sign-in. The command writes `demo-runs/spacing-demo.json` and `demo-runs/spacing-demo.md` and prints one JSON line with the status, the number of model calls and the output path. It exits with 0 when the run completes or the planner stops it, and with 10 when it saves an unfinished run, for example after a failed model call. An edited quote instead stops the command with a Python error and exit code 1 before anything is saved. Rerunning the same command with `--resume` continues an unfinished run from the saved state. A new run defaults to 3 rounds and accepts up to 20.

### 4. Continue, branch and watch

Run each script below as `python plugins/epistemic-foundry/scripts/<script> ...`.

| Task | Command |
| --- | --- |
| Let a planner choose the next step | Add `--adaptive` to the review command |
| Branch from a saved candidate | `literature-research.py --from-run demo-runs/spacing-demo.json --parent-candidate <candidate_id> --branch-reason "<why>" --source-root examples/literature-demo/corpus --output demo-runs/branch.json` |
| Reread sources for a saved candidate | `literature-reread.py --from-run demo-runs/spacing-demo.json --parent-candidate <candidate_id> --source-root examples/literature-demo/corpus --output demo-runs/reread.json` |
| Read the full paragraphs around a claim | `literature-source-context.py --from-run demo-runs/spacing-demo.json --source-root examples/literature-demo/corpus --claim-id C1 --query "<phrase>"` |
| Watch the runs in a browser | `research-monitor.py --runs-root demo-runs --port 8765` |

When a claim's `source_document` names a DOI, rereading can download the open-access full text from PubMed Central into the source folder. The monitor prints its local address, such as `http://127.0.0.1:8765`, and shows source passages, parallel hypotheses, cross-examinations, round history, active calls and failures. It only reads saved documents.

</details>

## Limitations

- A review calls both model CLIs in every round, so it needs working `codex` and `claude` sign-ins and uses their model quota.
- The models reason only over passages from your source files and any open-access text that rereading downloads. Each saved document labels its content as retrospective, model-assessed literature reasoning, so its insights are hypotheses for further testing.
- The Codex lane defaults to a local OCX proxy route. Set `EFOUNDRY_CODEX_TRANSPORT=direct` to use a standard Codex sign-in.
- The local search index serves lexical, citation and entity-variable search. Other declared search lanes return `UNSEARCHED`.
- Open-access download covers PubMed Central only.
- The research monitor's interface is in Korean.

## Repository layout

- `src/epistemic_foundry/` holds the Python package and the `efoundry` CLI. The literature review engine is in `adapters/v4_t05/`.
- `plugins/epistemic-foundry/` holds the Codex plugin with 29 skills, an MCP server that runs on Node.js, the review scripts, a bundled Python runtime and the monitor UI.
- `schemas/` holds JSON Schemas for research artifacts. `examples/` holds sample artifacts and the literature demo.
- `tests/` holds the test suite.
