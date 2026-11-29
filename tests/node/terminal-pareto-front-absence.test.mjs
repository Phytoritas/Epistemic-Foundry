import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import {
  hashJson,
  withoutKey,
} from "../../packages/foundry-kernel/src/forge/session/canonical-json.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUNTIME_SOURCE = join(
  ROOT,
  "plugins",
  "epistemic-foundry",
  "src",
  "installed-forge-runtime.mjs",
);
const PARETO_SCHEMA = JSON.parse(
  readFileSync(join(ROOT, "schemas", "pareto-front-snapshot.schema.json"), "utf8"),
);

// A terminal generation can legitimately qualify no candidate for the Pareto
// front. ParetoFrontSnapshot requires a non-empty candidate_ids, so an empty
// front has no schema-valid snapshot representation and the canonical Python
// producer emits null. These tests pin the JS consumer to that same contract
// in both directions: null is admissible only together with an empty front,
// and a non-empty front still requires a real snapshot record.

const RUNTIME_SOURCE_TEXT = readFileSync(RUNTIME_SOURCE, "utf8");

const sliceFunction = (name) => {
  const marker = `const ${name} = ({`;
  const start = RUNTIME_SOURCE_TEXT.indexOf(marker);
  assert.notEqual(start, -1, `${name} must exist in the installed runtime`);
  const terminator = RUNTIME_SOURCE_TEXT.indexOf("\n};\n", start);
  assert.notEqual(terminator, -1, `${name} must terminate`);
  return RUNTIME_SOURCE_TEXT.slice(start, terminator + 4);
};

test("the canonical Pareto snapshot schema cannot express an empty front", () => {
  assert.equal(PARETO_SCHEMA.properties.candidate_ids.minItems, 1);
  assert.equal(PARETO_SCHEMA.required.includes("candidate_ids"), true);
  assert.equal(PARETO_SCHEMA.required.includes("snapshot_hash"), true);
});

test("both replay paths admit an absent front snapshot", () => {
  for (const name of [
    "partialExecutionFromState",
    "completedExecutionFromState",
  ]) {
    const body = sliceFunction(name);
    assert.equal(
      /pareto_front_snapshot"\)[\s\S]{0,160}?===\s*null/u.test(body) ||
        /paretoFrontValue === null/u.test(body),
      true,
      `${name} must accept a null pareto_front_snapshot`,
    );
    assert.equal(
      body.includes(
        "(paretoFront === null) !== (paretoIds.length === 0)",
      ),
      true,
      `${name} must bind snapshot absence to an empty front`,
    );
  }
});

test("neither replay path unconditionally requires a snapshot record", () => {
  for (const name of [
    "partialExecutionFromState",
    "completedExecutionFromState",
  ]) {
    const body = sliceFunction(name);
    assert.equal(
      /const paretoFront = requirePlainRecord\(\s*readDataProperty\(state, "pareto_front_snapshot"\)/u
        .test(body),
      false,
      `${name} must not reject a legitimately absent front snapshot`,
    );
  }
});

test("the terminal projection still carries the front snapshot field", () => {
  const body = sliceFunction("completedExecutionFromState");
  assert.equal(body.includes("pareto_front_snapshot: paretoFront,"), true);
  assert.equal(body.includes("pareto_candidate_ids: paretoIds,"), true);
});

test("the runtime source pins one snapshot-absence rationale", () => {
  const occurrences = RUNTIME_SOURCE_TEXT.split(
    "(paretoFront === null) !== (paretoIds.length === 0)",
  ).length - 1;
  assert.equal(occurrences, 2);
  assert.equal(
    RUNTIME_SOURCE_TEXT.includes(
      "ParetoFrontSnapshot requires a non-empty candidate_ids",
    ),
    true,
  );
});

test("the installed payload carries the same admission rule", () => {
  const distPath = join(
    ROOT,
    "plugins",
    "epistemic-foundry",
    "dist",
    "installed-forge-runtime.mjs",
  );
  let dist;
  try {
    dist = readFileSync(distPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  const digest = (text) =>
    createHash("sha256").update(text, "utf8").digest("hex");
  assert.equal(
    digest(dist),
    digest(RUNTIME_SOURCE_TEXT),
    "the built payload must match the runtime source",
  );
});

// The static pins above cannot show that the admitted state actually replays.
// This harness loads the real runtime source, exposes the two replay
// functions through an appended export, and calls them on canonical terminal
// states so the behaviour itself is observed rather than inferred.
// The probe module must sit beside the real source so its relative imports
// resolve exactly as they do in the installed payload.
const loadReplayFunctions = async (t) => {
  const modulePath = join(
    dirname(RUNTIME_SOURCE),
    `installed-forge-runtime.__pareto-absence-probe-${process.pid}.mjs`,
  );
  t.after(() => rmSync(modulePath, { force: true }));
  writeFileSync(
    modulePath,
    `${RUNTIME_SOURCE_TEXT}\nexport const __replay = { completedExecutionFromState, partialExecutionFromState };\n`,
    "utf8",
  );
  const imported = await import(pathToFileURL(modulePath).href);
  return imported.__replay;
};

const STATE_HASH = `sha256:${"a".repeat(64)}`;
const RUN_ID = "ER-PARETO-ABSENCE";

const stageResult = (candidateId) => {
  const body = {
    artifact_ids: [],
    candidate_id: candidateId,
    cascade_plan_id: "VCP-PARETO-ABSENCE",
    completed_at: "2026-08-29T00:00:00Z",
    effect_receipt_ids: [],
    metric_values: {},
    result_hash: "",
    stage_id: "replication",
    started_at: "2026-08-29T00:00:00Z",
    status: "NOT_RUN",
    stage_result_id: `SER-${candidateId}`,
    uncertainty_summary: "replication is not run in v1",
  };
  return { ...body, result_hash: hashJson(withoutKey(body, "result_hash")) };
};

const blockedTerminalState = () => ({
  aporia: { consensus_forced: false },
  backend_mode: "native",
  checkpoint: { checkpoint_hash: STATE_HASH, evolution_run_id: RUN_ID, generation: 1 },
  council: { codex: {}, claude: {} },
  evaluations: { "CANDIDATE-1": { status: "UNASSESSED" } },
  fitness_vectors: {},
  pareto_candidate_ids: [],
  pareto_front_snapshot: null,
  population: [{ candidate_id: "CANDIDATE-1" }],
  post_search_status: "BLOCKED",
  promotion_ceilings: { "CANDIDATE-1": "INBOX" },
  replication_stage: stageResult("CANDIDATE-1"),
  replication_stages: { "CANDIDATE-1": stageResult("CANDIDATE-1") },
  stop_certificate: { stop_reason: "unresolved_candidates" },
});

test("a BLOCKED terminal state with no qualified front replays", async (t) => {
  const { completedExecutionFromState } = await loadReplayFunctions(t);
  const execution = completedExecutionFromState({
    binding: { spec_hash: STATE_HASH },
    checkpointState: blockedTerminalState(),
    persistedRunId: RUN_ID,
  });
  assert.equal(execution.ok, true);
  assert.equal(execution.data.status, "BLOCKED");
  assert.equal(execution.data.pareto_front_snapshot, null);
  assert.deepEqual(execution.data.pareto_candidate_ids, []);
});

test("an absent snapshot beside a non-empty front still refuses", async (t) => {
  const { completedExecutionFromState } = await loadReplayFunctions(t);
  const state = blockedTerminalState();
  state.pareto_candidate_ids = ["CANDIDATE-1"];
  assert.throws(
    () =>
      completedExecutionFromState({
        binding: { spec_hash: STATE_HASH },
        checkpointState: state,
        persistedRunId: RUN_ID,
      }),
    (error) => error?.code === "UNAVAILABLE",
  );
});

test("a present snapshot beside an empty front still refuses", async (t) => {
  const { completedExecutionFromState } = await loadReplayFunctions(t);
  const state = blockedTerminalState();
  state.pareto_front_snapshot = { candidate_ids: ["CANDIDATE-1"], generation: 1 };
  assert.throws(
    () =>
      completedExecutionFromState({
        binding: { spec_hash: STATE_HASH },
        checkpointState: state,
        persistedRunId: RUN_ID,
      }),
    (error) => error?.code === "UNAVAILABLE",
  );
});

test("a non-record snapshot is still rejected as invalid input", async (t) => {
  const { completedExecutionFromState } = await loadReplayFunctions(t);
  const state = blockedTerminalState();
  state.pareto_front_snapshot = ["CANDIDATE-1"];
  state.pareto_candidate_ids = ["CANDIDATE-1"];
  assert.throws(
    () =>
      completedExecutionFromState({
        binding: { spec_hash: STATE_HASH },
        checkpointState: state,
        persistedRunId: RUN_ID,
      }),
    (error) => error?.code === "INVALID_INPUT",
  );
});
