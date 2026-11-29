// Regression coverage for the session OPEN commit path.
//
// `inspectOpen` and `inspectTransition` validate the stored outbox record and
// then hand the validated wrapper to the preparation projection. The projection
// used to re-validate its argument, and `validateOutboxRecord` rejects its own
// output because the wrapper has no `recordId`. Every real OPEN therefore threw
// FORGE_OUTBOX_INTEGRITY_FAILED after the F04 event was already published, and
// the durable mutation orchestrator absorbed the throw into an UNKNOWN receipt.
// The session existed while the caller was told the effect was unresolved.
//
// This test drives the real SQLite-backed runtime end to end and requires the
// committed receipt, so the silent-UNKNOWN regression cannot return.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  createWorkClassificationRuntimeRequest,
} from "../../packages/foundry-kernel/src/forge/classifier/work-classification-worker.mjs";
import {
  createSessionOpenRuntimeRequest,
} from "../../packages/foundry-kernel/src/forge/session/session-open-worker.mjs";
import {
  openPluginForgeRuntime,
} from "../../plugins/epistemic-foundry/src/installed-forge-runtime.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKSPACE_ID = "WS-FORGE-OPEN-COMMIT-TEST";
const PRINCIPAL_ID = "SVC-PLUGIN-ALPHA-LOCAL-STDIO";
// The capability authority issues leases against the runtime clock, so a fixed
// historical timestamp would expire the lease before the effect runs. The
// assertions below never depend on the literal value.
const REQUESTED_AT = new Date().toISOString();

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

function createFixture() {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "ef-forge-open-commit-"));
  const pluginData = join(fixtureRoot, "plugin-data");
  const workspaceRoot = join(fixtureRoot, "workspace");
  mkdirSync(pluginData);
  mkdirSync(workspaceRoot);
  return Object.freeze({
    fixtureRoot,
    env: Object.freeze({
      PLUGIN_DATA: pluginData,
      EFOUNDRY_WORKSPACE_ROOT: workspaceRoot,
      EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
    }),
  });
}

const auth = Object.freeze({
  principal_id: PRINCIPAL_ID,
  principal_type: "service",
  workspace_id: WORKSPACE_ID,
});

function sealClassification(env, suffix) {
  const runId = `RUN-OPEN-COMMIT-${suffix}`;
  const requestId = `REQ-OPEN-COMMIT-${suffix}`;
  const requestText = `Seal one classification for the OPEN commit regression ${suffix}.`;
  const opened = openPluginForgeRuntime({ env, targetRef: requestId });
  try {
    const outcome = opened.runtime.classificationWorker.execute(
      createWorkClassificationRuntimeRequest({
        auth,
        validatedArguments: {
          workspace_id: WORKSPACE_ID,
          dry_run: false,
          expected_revision: null,
          idempotency_key: `open-commit-classify-${suffix}`,
          approval_record_ids: [],
          target_ref: requestId,
          arguments: {
            run_id: runId,
            request_id: requestId,
            request_text: requestText,
            request_input_hash: `sha256:${sha256Hex(requestText)}`,
            classifier_version: "4.0.1-f01.1",
            policy_bundle_hash: `sha256:${sha256Hex(`policy-${suffix}`)}`,
            policy_bundle_signals: ["LOOKUP"],
            typed_request_metadata: { signals: ["LOOKUP"] },
            deterministic_detector_signals: ["LOOKUP"],
            llm_signal_proposals: [],
            missing_contract_flags: [],
          },
        },
        requestId: `open-commit-classify-${suffix}`,
        generatedAt: REQUESTED_AT,
      }),
    );
    assert.equal(outcome.mutation.effect_status, "SUCCEEDED");
    const classificationId = outcome.mutation.new_revision;
    assert.equal(typeof classificationId, "string");
    const manifest = opened.runtime.artifactStore.readManifest(classificationId);
    assert.equal(typeof manifest?.content_hash, "string");
    const receipts = opened.runtime.artifactStore
      .enumerateReceipts()
      .filter((entry) => entry.artifact_id === classificationId);
    assert.equal(receipts.length, 1);
    return {
      classificationId,
      classificationReceiptId: receipts[0].receipt_id,
      corpusSnapshotHash: manifest.content_hash,
    };
  } finally {
    opened.close();
  }
}

function openSession(env, suffix, classification) {
  const sessionId = `SESSION-OPEN-COMMIT-${suffix}`;
  const opened = openPluginForgeRuntime({ env, targetRef: sessionId });
  try {
    const outcome = opened.runtime.openWorker.execute(
      createSessionOpenRuntimeRequest({
        auth,
        validatedArguments: {
          workspace_id: WORKSPACE_ID,
          dry_run: false,
          expected_revision: null,
          idempotency_key: `open-commit-open-${suffix}`,
          approval_record_ids: [],
          target_ref: sessionId,
          arguments: {
            session_id: sessionId,
            classification_id: classification.classificationId,
            corpus_snapshot_hash: classification.corpusSnapshotHash,
            actor: {
              actor_id: PRINCIPAL_ID,
              actor_type: "service",
              role: "operator",
            },
            requested_at: REQUESTED_AT,
          },
        },
        requestId: `open-commit-open-${suffix}`,
        generatedAt: REQUESTED_AT,
      }),
    );
    const session = opened.runtime.sessionPort.readSession(sessionId);
    return { outcome, session, sessionId };
  } finally {
    opened.close();
  }
}

test("a published session OPEN reports SUCCEEDED rather than UNKNOWN", () => {
  const fixture = createFixture();
  try {
    const classification = sealClassification(fixture.env, "a1");
    const { outcome, session, sessionId } = openSession(
      fixture.env,
      "a1",
      classification,
    );

    // The durable session must not be silently created behind an unresolved
    // receipt: state and receipt have to agree.
    assert.equal(session?.state?.session_id, sessionId);
    assert.equal(outcome.mutation.effect_status, "SUCCEEDED");
    assert.equal(outcome.mutation.committed, true);
    assert.equal(outcome.mutation.reconciliation_required, false);
    assert.equal(outcome.mutation.new_revision, "0");
    assert.equal(outcome.mutation.dry_run, false);
  } finally {
    rmSync(fixture.fixtureRoot, { recursive: true, force: true });
  }
});

test("replaying the same session OPEN stays committed and idempotent", () => {
  const fixture = createFixture();
  try {
    const classification = sealClassification(fixture.env, "b1");
    const first = openSession(fixture.env, "b1", classification);
    const second = openSession(fixture.env, "b1", classification);

    assert.equal(first.outcome.mutation.effect_status, "SUCCEEDED");
    assert.equal(second.outcome.mutation.effect_status, "SUCCEEDED");
    assert.equal(second.outcome.mutation.committed, true);
    assert.equal(second.outcome.mutation.reconciliation_required, false);
    assert.equal(
      second.outcome.mutation.effect_receipt_id,
      first.outcome.mutation.effect_receipt_id,
    );
    assert.equal(second.outcome.mutation.new_revision, "0");
  } finally {
    rmSync(fixture.fixtureRoot, { recursive: true, force: true });
  }
});

// `inspectTransition` shares the defective double-validation shape that broke
// OPEN. Building a fully admissible phase transition needs the F03 gate
// evidence chain, which belongs to the gate suite, so this test pins the
// structural invariant instead: neither inspect path may hand an
// already-validated outbox wrapper back into `validateOutboxRecord`.
test("no inspect path re-validates an already-validated outbox wrapper", () => {
  const source = readFileSync(
    join(
      ROOT,
      "packages",
      "foundry-kernel",
      "src",
      "forge",
      "session",
      "durable-forge-session.mjs",
    ),
    "utf8",
  );

  for (const projection of [
    "openPreparationResult",
    "transitionPreparationResult",
  ]) {
    const definition = source.slice(source.indexOf(`const ${projection} = (`));
    const body = definition.slice(0, definition.indexOf("\n};\n"));
    assert.equal(
      body.includes("validateOutboxRecord("),
      false,
      `${projection} must consume an already-validated outbox wrapper`,
    );
  }

  // Every call site must therefore validate before projecting.
  const callSites = [...source.matchAll(
    /(open|transition)PreparationResult\(\s*(?<argument>[^,]*)/gu,
  )].filter((match) => !match[0].includes(" = ("));
  assert.ok(callSites.length >= 6);
  for (const site of callSites) {
    const argument = site.groups.argument.trim();
    assert.ok(
      argument === "record" || argument.startsWith("validateOutboxRecord("),
      `preparation projection received an unvalidated argument: ${argument}`,
    );
  }
});

// A classification that was never sealed is a caller mistake. A classification
// whose stored state is corrupt, torn, or still reconciling is an
// infrastructure condition. Collapsing both into one worker code would let the
// MCP layer report a storage-integrity incident as invalid caller input, so
// the worker must keep them distinguishable.
test("a missing classification is distinguishable from an unreadable one", () => {
  const fixture = createFixture();
  try {
    const openRequestFor = (sessionId, classificationId) =>
      createSessionOpenRuntimeRequest({
        auth,
        validatedArguments: {
          workspace_id: WORKSPACE_ID,
          dry_run: true,
          expected_revision: null,
          idempotency_key: `classification-lookup-${sessionId}`,
          approval_record_ids: [],
          target_ref: sessionId,
          arguments: {
            session_id: sessionId,
            classification_id: classificationId,
            corpus_snapshot_hash: `sha256:${"0".repeat(64)}`,
            actor: {
              actor_id: PRINCIPAL_ID,
              actor_type: "service",
              role: "operator",
            },
            requested_at: REQUESTED_AT,
          },
        },
        requestId: `classification-lookup-${sessionId}`,
        generatedAt: REQUESTED_AT,
      });

    const sessionId = "SESSION-CLASSIFICATION-LOOKUP-d1";
    const opened = openPluginForgeRuntime({ env: fixture.env, targetRef: sessionId });
    let notFound = null;
    try {
      opened.runtime.openWorker.execute(
        openRequestFor(sessionId, "EWC-does-not-exist-0001"),
      );
    } catch (error) {
      notFound = error;
    } finally {
      opened.close();
    }

    assert.equal(notFound?.code, "SESSION_OPEN_CLASSIFICATION_NOT_FOUND");
    assert.equal(notFound?.name, "SessionOpenWorkerError");

    // The generic unavailable code must remain reachable for non-not-found
    // failures, otherwise the split above would have silently swallowed them.
    const source = readFileSync(
      join(
        ROOT,
        "packages",
        "foundry-kernel",
        "src",
        "forge",
        "session",
        "session-open-worker.mjs",
      ),
      "utf8",
    );
    const resolver = source.slice(
      source.indexOf("const resolveClassificationProjection = ("),
    );
    const body = resolver.slice(0, resolver.indexOf("\n};\n"));
    assert.ok(body.includes("CLASSIFICATION_NOT_FOUND"));
    assert.ok(body.includes("SESSION_OPEN_CLASSIFICATION_UNAVAILABLE"));
    assert.equal(
      body.includes("} catch {"),
      false,
      "the classification lookup must not swallow the typed cause",
    );
  } finally {
    rmSync(fixture.fixtureRoot, { recursive: true, force: true });
  }
});
