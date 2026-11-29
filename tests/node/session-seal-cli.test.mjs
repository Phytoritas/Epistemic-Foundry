import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  openContentAddressedArtifactStore,
} from "../../packages/foundry-kernel/src/artifacts/content-addressed-artifact-store.mjs";
import {
  LOCAL_STDIO_BINDING_FILENAME,
  LOCAL_STDIO_BINDING_VERSION,
  deriveLocalStdioBindingGrantHash,
} from "../../packages/plugin-host/src/mcp/read/local-stdio-binding.mjs";
import {
  PATH_BOUNDARY,
  readRootIdentity,
  resolvePluginPaths,
} from "../../packages/plugin-host/src/paths/path-resolution.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLUGIN_ROOT = join(ROOT, "plugins", "epistemic-foundry");
const CLI = join(ROOT, "plugins", "epistemic-foundry", "dist", "cli.mjs");
const venvRoot = process.env.VIRTUAL_ENV || join(ROOT, ".venv");
const PYTHON = process.env.EFOUNDRY_PYTHON || (process.platform === "win32"
  ? join(venvRoot, "Scripts", "python.exe")
  : join(venvRoot, "bin", "python"));
const WORKSPACE_ID = "WS-SESSION-SEAL-CLI";
const AT = "2026-08-31T00:00:00.000Z";
const POLICY_HASH = `sha256:${"1".repeat(64)}`;
const ACTOR = Object.freeze({
  actor_id: "SVC-SESSION-SEAL-CLI",
  actor_type: "service",
  role: "operator",
});

function createFixture(t) {
  assert.equal(
    existsSync(PYTHON),
    true,
    `session seal-phase-set requires the configured Python interpreter: ${PYTHON}`,
  );
  const fixtureRoot = mkdtempSync(join(tmpdir(), "ef-session-seal-cli-"));
  const pluginData = join(fixtureRoot, "plugin-data");
  const workspaceRoot = join(fixtureRoot, "workspace");
  mkdirSync(pluginData);
  mkdirSync(workspaceRoot);
  const resolution = resolvePluginPaths({
    pluginRoot: PLUGIN_ROOT,
    pluginData,
    workspaceRoot,
  });
  const issuedAt = new Date(Date.now() - 60_000).toISOString();
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  const binding = {
    binding_version: LOCAL_STDIO_BINDING_VERSION,
    protocol_version: "2026-07-28",
    principal_id: "SVC-SESSION-SEAL-CLI",
    principal_type: "service",
    workspace_id: WORKSPACE_ID,
    workspace_root: resolution.workspaceRoot,
    workspace_root_identity: readRootIdentity(
      resolution,
      PATH_BOUNDARY.WORKSPACE_ROOT,
    ),
    plugin_data_root_identity: readRootIdentity(
      resolution,
      PATH_BOUNDARY.PLUGIN_DATA,
    ),
    capabilities: ["mcp.read.session"],
    issued_at: issuedAt,
    expires_at: expiresAt,
  };
  binding.grant_hash = deriveLocalStdioBindingGrantHash(binding);
  writeFileSync(
    join(pluginData, LOCAL_STDIO_BINDING_FILENAME),
    `${JSON.stringify(binding)}\n`,
    "utf8",
  );
  t.after(() => {
    try {
      rmSync(fixtureRoot, { recursive: true, force: true });
    } catch {
      // The fixture directory is disposable.
    }
  });
  return Object.freeze({
    fixtureRoot,
    pluginData,
    workspaceRoot,
    childEnv: Object.freeze({
      ...process.env,
      EFOUNDRY_PYTHON: PYTHON,
      EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
      EFOUNDRY_WORKSPACE_ROOT: workspaceRoot,
      PLUGIN_DATA: pluginData,
    }),
  });
}

function writeCandidate(fixture, name, candidate, { outside = false } = {}) {
  const target = join(outside ? fixture.fixtureRoot : fixture.pluginData, name);
  writeFileSync(target, `${JSON.stringify(candidate)}\n`, "utf8");
  return target;
}

function runCli(fixture, args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: fixture.childEnv,
    shell: false,
    windowsHide: true,
  });
  assert.equal(result.error, undefined);
  return result;
}

function jsonEnvelope(result) {
  assert.notEqual(result.stdout, "", result.stderr);
  return JSON.parse(result.stdout);
}

function transitionRequest(overrides = {}) {
  return {
    request_id: "REQ-SESSION-SEAL-CLI",
    session_id: "SESSION-SEAL-CLI",
    expected_revision: 0,
    from_phase: "IDLE",
    to_phase: "F",
    actor: ACTOR,
    artifact_receipt_ids: [],
    gate_result_ids: [],
    human_decision_id: null,
    reason: "enter Frame",
    idempotency_key: "session-seal-cli-request",
    requested_at: AT,
    ...overrides,
  };
}

function sealTransitionRequest(fixture, name = "transition-request.json") {
  writeCandidate(fixture, name, transitionRequest());
  const result = runCli(fixture, [
    "session",
    "seal-transition-request",
    "--request-file",
    name,
    "--json",
  ]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  const envelope = jsonEnvelope(result);
  assert.equal(envelope.command, "session seal-transition-request");
  assert.equal(envelope.status, "SEALED");
  return envelope.result;
}

function readManifest(fixture, artifactId) {
  const store = openContentAddressedArtifactStore(
    join(fixture.pluginData, "forge", "artifacts"),
  );
  try {
    return store.readManifest(artifactId);
  } finally {
    store.close();
  }
}

test("session seal-transition-request seals a plugin-data proposal in D03", (t) => {
  const fixture = createFixture(t);
  const sealed = sealTransitionRequest(fixture);

  assert.equal(typeof sealed.artifactId, "string");
  assert.equal(sealed.artifactId.startsWith("FTR-T02-"), true);
  assert.equal(sealed.receiptId, `AR-${sealed.artifactId}`);
  const manifest = readManifest(fixture, sealed.artifactId);
  assert.equal(manifest.artifact_id, sealed.artifactId);
  assert.equal(manifest.artifact_type, "forge_transition_request");
});

test("session seal-phase-set reports the exact transition receipt closure", (t) => {
  const fixture = createFixture(t);
  const transition = sealTransitionRequest(fixture);
  const name = "phase-set.json";
  writeCandidate(fixture, name, {
    session_id: "SESSION-SEAL-CLI",
    phase: "F",
    required_artifacts: [
      { artifact_id: transition.artifactId, kind: "ForgeTransitionRequest" },
    ],
    complete: true,
    actor: ACTOR,
    validated_at: AT,
  });

  const result = runCli(fixture, [
    "session",
    "seal-phase-set",
    "--set-file",
    name,
    "--json",
  ]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  const envelope = jsonEnvelope(result);
  assert.equal(envelope.command, "session seal-phase-set");
  assert.equal(envelope.status, "SEALED");
  assert.equal(envelope.result.artifactId, envelope.result.setId);
  assert.deepEqual(envelope.result.transitionReceiptIds, [
    `AR-${envelope.result.setId}`,
    transition.receiptId,
  ]);
  assert.equal(
    readManifest(fixture, envelope.result.setId).artifact_type,
    "phase_artifact_set",
  );
});

test("session seal-gate-decision seals a decision and reports its receipts", (t) => {
  const fixture = createFixture(t);
  const transition = sealTransitionRequest(fixture);
  const name = "gate-decision.json";
  writeCandidate(fixture, name, {
    name: "export_readiness",
    gate_version: "4.0.0",
    run_id: "RUN-SESSION-SEAL-CLI",
    status: "PASS",
    reasons: ["fixture evidence is present"],
    input_artifact_ids: [transition.artifactId],
    input_receipt_ids: [transition.receiptId],
    policy_bundle_hash: POLICY_HASH,
    policy_version: "4.0.0",
    non_waivable: false,
    evaluator_type: "deterministic",
    actor: ACTOR,
    evaluated_at: AT,
  });

  const result = runCli(fixture, [
    "session",
    "seal-gate-decision",
    "--decision-file",
    name,
    "--json",
  ]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  const envelope = jsonEnvelope(result);
  assert.equal(envelope.command, "session seal-gate-decision");
  assert.equal(envelope.status, "SEALED");
  assert.equal(envelope.result.receiptId, `AR-${envelope.result.gateId}`);
  assert.deepEqual(envelope.result.transitionReceiptIds, [
    envelope.result.receiptId,
    transition.receiptId,
  ]);
  assert.equal(
    readManifest(fixture, envelope.result.gateId).artifact_type,
    "gate_decision",
  );
});

test("session get remains on the canonical MCP command path", (t) => {
  const fixture = createFixture(t);
  const result = runCli(fixture, [
    "session",
    "get",
    "--input",
    JSON.stringify({
      workspace_id: WORKSPACE_ID,
      session_id: "SESSION-NOT-SEALED",
    }),
    "--json",
  ]);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  const envelope = jsonEnvelope(result);
  assert.equal(envelope.tool, "foundry.session.get");
  assert.equal(envelope.read_model_state, "UNAVAILABLE");
  assert.equal(envelope.data, null);
  assert.equal(Object.hasOwn(envelope, "error_code"), false);
});

test("an unknown session subcommand is unavailable", (t) => {
  const fixture = createFixture(t);
  const result = runCli(fixture, ["session", "bogus", "--json"]);

  assert.equal(result.status, 71, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  const envelope = jsonEnvelope(result);
  assert.equal(envelope.command, "session");
  assert.equal(envelope.status, "UNAVAILABLE");
  assert.equal(envelope.error_code, "SESSION_COMMAND_UNAVAILABLE");
});

test("session sealing refuses a candidate path outside plugin data", (t) => {
  const fixture = createFixture(t);
  writeCandidate(fixture, "outside-request.json", transitionRequest(), {
    outside: true,
  });
  const result = runCli(fixture, [
    "session",
    "seal-transition-request",
    "--request-file",
    "../outside-request.json",
    "--json",
  ]);

  assert.equal(result.status, 72, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  const envelope = jsonEnvelope(result);
  assert.equal(envelope.command, "session seal-transition-request");
  assert.equal(envelope.status, "REFUSED");
  assert.equal(envelope.error_code, "SESSION_SEAL_INPUT_INVALID");
});

test("session sealing refuses a candidate present only in the workspace root", (t) => {
  const fixture = createFixture(t);
  const name = "workspace-only-request.json";
  writeFileSync(
    join(fixture.workspaceRoot, name),
    `${JSON.stringify(transitionRequest())}\n`,
    "utf8",
  );
  assert.equal(existsSync(join(fixture.pluginData, name)), false);

  const result = runCli(fixture, [
    "session",
    "seal-transition-request",
    "--request-file",
    name,
    "--json",
  ]);

  assert.equal(result.status, 72, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  const envelope = jsonEnvelope(result);
  assert.equal(envelope.command, "session seal-transition-request");
  assert.equal(envelope.status, "REFUSED");
  assert.equal(envelope.error_code, "SESSION_SEAL_INPUT_INVALID");
});

// A phase-E `kind` names a promotion-pack slot, so the CLI has two distinct
// refusals to surface and this used to conflate them. `ForgeTransitionRequest`
// is not in `x-phase-e-promotion-pack`, so the honest answer about this
// candidate is that its kind is undeclared -- not that the pack is short a
// kind, which is a claim about a set whose entries are all admissible.
//
// Both are checked here, because a per-entry verdict has to reach the operator
// before a set-level one: reporting "incomplete" for an entry that could never
// belong sends them hunting for missing artifacts instead of fixing the
// declaration.
test("a refused phase-set candidate surfaces the publisher error code", (t) => {
  const fixture = createFixture(t);
  const transition = sealTransitionRequest(fixture);

  const undeclared = "undeclared-phase-e-kind.json";
  writeCandidate(fixture, undeclared, {
    session_id: "SESSION-SEAL-CLI",
    phase: "E",
    required_artifacts: [
      { artifact_id: transition.artifactId, kind: "ForgeTransitionRequest" },
    ],
    complete: true,
    actor: ACTOR,
    validated_at: AT,
  });

  const refusedKind = runCli(fixture, [
    "session",
    "seal-phase-set",
    "--set-file",
    undeclared,
    "--json",
  ]);
  assert.equal(refusedKind.status, 72, refusedKind.stderr || refusedKind.stdout);
  assert.equal(refusedKind.stderr, "");
  const kindEnvelope = jsonEnvelope(refusedKind);
  assert.equal(kindEnvelope.command, "session seal-phase-set");
  assert.equal(kindEnvelope.status, "REFUSED");
  assert.equal(kindEnvelope.error_code, "PHASE_ARTIFACT_KIND_UNDECLARED");

  // A declared slot kind gets past the entry check, and then the set-level
  // verdict is the one that applies.
  const incomplete = "incomplete-phase-e-set.json";
  writeCandidate(fixture, incomplete, {
    session_id: "SESSION-SEAL-CLI",
    phase: "E",
    required_artifacts: [
      { artifact_id: transition.artifactId, kind: "ArtifactReceipts" },
    ],
    complete: true,
    actor: ACTOR,
    validated_at: AT,
  });

  const refusedPack = runCli(fixture, [
    "session",
    "seal-phase-set",
    "--set-file",
    incomplete,
    "--json",
  ]);
  assert.equal(refusedPack.status, 72, refusedPack.stderr || refusedPack.stdout);
  assert.equal(refusedPack.stderr, "");
  const packEnvelope = jsonEnvelope(refusedPack);
  assert.equal(packEnvelope.command, "session seal-phase-set");
  assert.equal(packEnvelope.status, "REFUSED");
  assert.equal(packEnvelope.error_code, "PHASE_E_PROMOTION_PACK_INCOMPLETE");
});
