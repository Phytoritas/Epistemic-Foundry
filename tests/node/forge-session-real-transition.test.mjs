// A session opened by the real runtime could never leave phase IDLE.
//
// The F03 admission gate demanded that the F01 classification receipt carry a
// `canonical_schema_validation` row. No production code writes one: the
// committer writes `epistemic_work_classification_contract`
// (classification-committer.mjs:383) and the artifact store prepends only the
// two digest rows (content-addressed-artifact-store.mjs:666). The row existed
// solely in the F03 and F04 fixtures, so every gate test passed while every
// real transition failed.
//
// The failure was invisible from the outside: the gate error was wrapped by the
// lease commit and absorbed into an UNKNOWN EffectReceipt, so the caller saw
// "unresolved" rather than "structurally impossible", and the session silently
// stayed at revision 0 / phase IDLE.
//
// This test drives classification -> OPEN -> TRANSITION through the installed
// runtime, so a fixture can never again satisfy a gate that production cannot.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  createWorkClassificationRuntimeRequest,
} from "../../packages/foundry-kernel/src/forge/classifier/work-classification-worker.mjs";
import {
  createSessionOpenRuntimeRequest,
} from "../../packages/foundry-kernel/src/forge/session/session-open-worker.mjs";
import {
  createSessionTransitionRuntimeRequest,
  publishSessionTransitionRequest,
} from "../../packages/foundry-kernel/src/forge/session/session-transition-worker.mjs";
import {
  DURABLE_FORGE_SESSION_RECORD_TYPES,
  createDurableForgeSessionReadPort,
} from "../../packages/foundry-kernel/src/forge/session/durable-forge-session.mjs";
import {
  openSQLiteStateStore,
} from "../../packages/foundry-kernel/src/state/sqlite/sqlite-state-store.mjs";
import {
  makeSessionRecord,
} from "../../packages/foundry-kernel/src/forge/session/session-records.mjs";
import {
  publishPhaseArtifactSet,
} from "../../packages/foundry-kernel/src/forge/session/phase-artifact-set-publisher.mjs";
import {
  publishGateDecision,
} from "../../packages/foundry-kernel/src/forge/session/gate-decision-publisher.mjs";
import {
  openPluginForgeDomainMutationRuntime,
  openPluginForgeRuntime,
  openPluginForgeStoreReadRuntime,
} from "../../plugins/epistemic-foundry/src/installed-forge-runtime.mjs";
import {
  readBundledPhaseERequiredKinds,
  validateBundledDomainArtifact,
} from "../../plugins/epistemic-foundry/src/python-runtime.mjs";
import { createStoreReadModel } from "../../plugins/epistemic-foundry/src/store-read-model.mjs";

const WORKSPACE_ID = "WS-FORGE-REAL-TRANSITION";
const PRINCIPAL_ID = "SVC-PLUGIN-ALPHA-LOCAL-STDIO";
const ACTOR = Object.freeze({
  actor_id: PRINCIPAL_ID,
  actor_type: "service",
  role: "operator",
});
const auth = Object.freeze({
  principal_id: PRINCIPAL_ID,
  principal_type: "service",
  workspace_id: WORKSPACE_ID,
});

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const now = () => new Date().toISOString();
const PLUGIN_ROOT = resolve(import.meta.dirname, "..", "..", "plugins", "epistemic-foundry");

function createFixture() {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "ef-real-transition-"));
  const pluginData = join(fixtureRoot, "plugin-data");
  const workspaceRoot = join(fixtureRoot, "workspace");
  mkdirSync(pluginData);
  mkdirSync(workspaceRoot);
  return {
    fixtureRoot,
    databasePath: join(pluginData, "forge", "state.sqlite3"),
    env: Object.freeze({
      PLUGIN_DATA: pluginData,
      EFOUNDRY_WORKSPACE_ROOT: workspaceRoot,
      EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
    }),
  };
}

function sealClassification(env, suffix) {
  const runId = `RUN-REAL-TRANSITION-${suffix}`;
  const requestId = `REQ-REAL-TRANSITION-${suffix}`;
  const requestText = `Seal one classification for the real transition test ${suffix}.`;
  const opened = openPluginForgeRuntime({ env, targetRef: requestId });
  try {
    const outcome = opened.runtime.classificationWorker.execute(
      createWorkClassificationRuntimeRequest({
        auth,
        validatedArguments: {
          workspace_id: WORKSPACE_ID,
          dry_run: false,
          expected_revision: null,
          idempotency_key: `real-transition-classify-${suffix}`,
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
        requestId: `real-transition-classify-${suffix}`,
        generatedAt: now(),
      }),
    );
    assert.equal(outcome.mutation.effect_status, "SUCCEEDED");
    const classificationId = outcome.mutation.new_revision;
    const receipts = opened.runtime.artifactStore
      .enumerateReceipts()
      .filter((entry) => entry.artifact_id === classificationId);
    assert.equal(receipts.length, 1);
    return {
      classificationId,
      classificationReceiptId: receipts[0].receipt_id,
      corpusSnapshotHash:
        opened.runtime.artifactStore.readManifest(classificationId).content_hash,
    };
  } finally {
    opened.close();
  }
}

function openSession(env, suffix, classification) {
  const sessionId = `SESSION-REAL-TRANSITION-${suffix}`;
  const opened = openPluginForgeRuntime({ env, targetRef: sessionId });
  try {
    const outcome = opened.runtime.openWorker.execute(
      createSessionOpenRuntimeRequest({
        auth,
        validatedArguments: {
          workspace_id: WORKSPACE_ID,
          dry_run: false,
          expected_revision: null,
          idempotency_key: `real-transition-open-${suffix}`,
          approval_record_ids: [],
          target_ref: sessionId,
          arguments: {
            session_id: sessionId,
            classification_id: classification.classificationId,
            corpus_snapshot_hash: classification.corpusSnapshotHash,
            actor: ACTOR,
            requested_at: now(),
          },
        },
        requestId: `real-transition-open-${suffix}`,
        generatedAt: now(),
      }),
    );
    assert.equal(outcome.mutation.effect_status, "SUCCEEDED");
    return { sessionId, session: opened.runtime.sessionPort.readSession(sessionId) };
  } finally {
    opened.close();
  }
}

test("a session opened by the real runtime can actually leave IDLE", () => {
  const fixture = createFixture();
  try {
    const suffix = "t1";
    const classification = sealClassification(fixture.env, suffix);
    const { sessionId, session } = openSession(fixture.env, suffix, classification);

    assert.equal(session.state.phase, "IDLE");
    assert.equal(session.state.revision, 0);

    const transitionRequest = {
      request_id: `REQ-TRANSITION-${suffix}`,
      session_id: sessionId,
      expected_revision: session.state.revision,
      from_phase: session.state.phase,
      to_phase: "F",
      actor: ACTOR,
      // The F01 receipt sealed above, unchanged. Whether the gate accepts it is
      // exactly the question this test exists to answer.
      artifact_receipt_ids: [classification.classificationReceiptId],
      gate_result_ids: [],
      human_decision_id: null,
      reason: "enter Frame",
      idempotency_key: `real-transition-move-${suffix}`,
      requested_at: now(),
    };

    const writer = openPluginForgeDomainMutationRuntime({ env: fixture.env });
    let transitionArtifactId;
    try {
      transitionArtifactId = publishSessionTransitionRequest(
        writer.runtime.artifactStore,
        transitionRequest,
      ).artifactId;
    } finally {
      writer.close();
    }

    const opened = openPluginForgeRuntime({ env: fixture.env, targetRef: sessionId });
    try {
      const outcome = opened.runtime.transitionWorker.execute(
        createSessionTransitionRuntimeRequest({
          auth,
          validatedArguments: {
            workspace_id: WORKSPACE_ID,
            dry_run: false,
            expected_revision: String(session.state.revision),
            idempotency_key: transitionRequest.idempotency_key,
            approval_record_ids: [],
            target_ref: sessionId,
            arguments: {
              session_id: sessionId,
              to_phase: "FRAME",
              transition_request_artifact_id: transitionArtifactId,
            },
          },
          requestId: `real-transition-move-${suffix}`,
          generatedAt: now(),
        }),
      );

      // An UNKNOWN here is the regression: the gate rejected a receipt only a
      // fixture could have produced, and the orchestrator hid the reason.
      assert.equal(outcome.mutation.effect_status, "SUCCEEDED");
      assert.equal(outcome.mutation.committed, true);
      assert.equal(outcome.mutation.reconciliation_required, false);
      assert.equal(outcome.mutation.new_revision, "1");

      const after = opened.runtime.sessionPort.readSession(sessionId);
      assert.equal(after.state.phase, "F");
      assert.equal(after.state.revision, 1);
    } finally {
      opened.close();
    }
  } finally {
    rmSync(fixture.fixtureRoot, { recursive: true, force: true });
  }
});

// The state a failed TRANSITION leaves behind: the previous published
// projection is deliberately retained while the pending pointer marks the
// unfinished operation (durable-forge-session.mjs:1592-1599). Classifying on
// the projection alone called this PUBLISHED, so an unresolved effect read back
// as a clean session at a stale revision.
//
// This writes that exact record shape into the real store rather than mocking
// the port, so the classification is measured against durable bytes.
test("a published session with a pending operation classifies as unfinished", () => {
  const fixture = createFixture();
  try {
    const suffix = "t3";
    const classification = sealClassification(fixture.env, suffix);
    const { sessionId } = openSession(fixture.env, suffix, classification);

    const store = openSQLiteStateStore(fixture.databasePath);
    try {
      const record = store.readRevisionedRecord(
        DURABLE_FORGE_SESSION_RECORD_TYPES.SESSION,
        sessionId,
      );
      assert.equal(record.value.pending, null);
      assert.notEqual(record.value.published, null);

      const update = store.compareAndSwapRevision({
        recordType: DURABLE_FORGE_SESSION_RECORD_TYPES.SESSION,
        recordId: sessionId,
        expectedRevision: record.revision,
        // Sealed through the production record factory so the durable bytes
        // carry a valid `record_hash`; a hand-built object would only prove
        // that the integrity check fires.
        value: makeSessionRecord(sessionId, record.value.published, {
          operation_id: `FOP-F04-${suffix}`,
          outbox_id: `OUTBOX-F04-${suffix}`,
          candidate_state_hash: `sha256:${"0".repeat(64)}`,
        }),
      });
      assert.equal(update.ok, true);

      const readPort = createDurableForgeSessionReadPort({ stateStore: store });
      const state = readPort.readSessionPublicationState(sessionId);
      assert.equal(state.status, "PENDING_PUBLICATION");
      assert.notEqual(state.published, null);
      assert.notEqual(state.pending, null);

      // And `readSession` keeps its published-or-null contract, because the
      // transition worker needs a projection to transition from.
      assert.notEqual(readPort.readSession(sessionId), null);

      const model = createStoreReadModel({
        workspaceId: WORKSPACE_ID,
        artifactStore: null,
        sessionPort: readPort,
        validateDomainArtifact: () => ({}),
      });
      const result = model.fetch("read_session", WORKSPACE_ID, { session_id: sessionId });
      assert.equal(result.state, "DEGRADED");
      assert.equal(result.data, null);
      assert.match(result.reason, /did not complete/u);
    } finally {
      store.close();
    }
  } finally {
    rmSync(fixture.fixtureRoot, { recursive: true, force: true });
  }
});

// The same runtime, observed through the durable publication state rather than
// the projection alone. A freshly published session must classify as PUBLISHED
// with no pending pointer; anything else means the classification is reading
// the wrong field.
test("a finished session classifies as published with no operation in flight", () => {
  const fixture = createFixture();
  try {
    const suffix = "t2";
    const classification = sealClassification(fixture.env, suffix);
    const { sessionId } = openSession(fixture.env, suffix, classification);

    const opened = openPluginForgeStoreReadRuntime({ env: fixture.env });
    try {
      const state = opened.runtime.sessionPort.readSessionPublicationState(sessionId);
      assert.equal(state.status, "PUBLISHED");
      assert.equal(state.pending, null);
      assert.equal(state.published?.state?.session_id, sessionId);

      const model = createStoreReadModel({
        workspaceId: WORKSPACE_ID,
        artifactStore: opened.runtime.artifactStore,
        sessionPort: opened.runtime.sessionPort,
        validateDomainArtifact: () => ({}),
      });
      const result = model.fetch("read_session", WORKSPACE_ID, { session_id: sessionId });
      assert.equal(result.state, "READY");
      assert.equal(result.data.phase, "IDLE");
      assert.equal(result.data.revision, 0);
    } finally {
      opened.close();
    }
  } finally {
    rmSync(fixture.fixtureRoot, { recursive: true, force: true });
  }
});

// Reaching F was only the first hop. Every non-IDLE transition additionally
// requires exactly one current-phase PhaseArtifactSet
// (transition-admission-gate.mjs:928-944), and entering E requires at least
// one resolving GateDecision (:1184-1186).
//
// Neither had a production publisher. `sealPhaseArtifactSet` computed a hash
// and returned it (forge-fsm.mjs:1108-1112); Python's `gate_decision()`
// returned a dict (gates.py:90-152). Only the F03/F04 fixtures ever wrote
// either into D03, so a real session stopped dead at F with an UNKNOWN
// EffectReceipt whose absorbed cause was PHASE_ARTIFACT_SET_REQUIRED.
//
// This drives the full E1 plan -- F, O, E -- through the installed runtime.
function sealPhaseSet(env, sessionId, phase, artifactId, kind) {
  const writer = openPluginForgeDomainMutationRuntime({ env });
  try {
    return publishPhaseArtifactSet(
      writer.runtime.artifactStore,
      {
        session_id: sessionId,
        phase,
        required_artifacts: [{ artifact_id: artifactId, kind }],
        complete: true,
        actor: ACTOR,
        validated_at: now(),
      },
      // The REAL canonical validator, not a stand-in: an entry's `status` is a
      // verdict about the document, and the publisher's unit tests can only
      // measure that against a fixture. Measured here: the classification the
      // production committer seals does pass its own canonical schema, so this
      // binding proves the check discriminates rather than blocking the
      // lifecycle.
      //
      // The phase-E vocabulary reader is bound for the same reason. It is read
      // from the shipped hash-pinned schema, and phases F and O declare no
      // promotion-pack kinds, so binding it here proves it does not block the
      // phases that were already working.
      {
        validateDomainArtifact: validateBundledDomainArtifact,
        readPhaseERequiredKinds: () => readBundledPhaseERequiredKinds(PLUGIN_ROOT),
      },
    );
  } finally {
    writer.close();
  }
}

function transition(env, sessionId, { from, to, revision, receiptIds, gateIds = [], tag }) {
  const request = {
    request_id: `REQ-LIFECYCLE-${tag}`,
    session_id: sessionId,
    expected_revision: revision,
    from_phase: from,
    to_phase: to,
    actor: ACTOR,
    artifact_receipt_ids: receiptIds,
    gate_result_ids: gateIds,
    human_decision_id: null,
    reason: `advance ${from} to ${to}`,
    idempotency_key: `lifecycle-${tag}`,
    requested_at: now(),
  };
  const writer = openPluginForgeDomainMutationRuntime({ env });
  let artifactId;
  try {
    artifactId = publishSessionTransitionRequest(writer.runtime.artifactStore, request).artifactId;
  } finally {
    writer.close();
  }

  const opened = openPluginForgeRuntime({ env, targetRef: sessionId });
  try {
    const outcome = opened.runtime.transitionWorker.execute(
      createSessionTransitionRuntimeRequest({
        auth,
        validatedArguments: {
          workspace_id: WORKSPACE_ID,
          dry_run: false,
          expected_revision: String(revision),
          idempotency_key: request.idempotency_key,
          approval_record_ids: [],
          target_ref: sessionId,
          arguments: {
            session_id: sessionId,
            to_phase: OUTER_PHASE[to],
            transition_request_artifact_id: artifactId,
          },
        },
        requestId: `lifecycle-${tag}`,
        generatedAt: now(),
      }),
    );
    return {
      effectStatus: outcome.mutation.effect_status,
      session: opened.runtime.sessionPort.readSession(sessionId),
    };
  } finally {
    opened.close();
  }
}

const OUTER_PHASE = Object.freeze({ F: "FRAME", O: "OBSERVE", R: "REASON", G: "GATE", E: "EXPORT" });

test("a real session walks its whole E1 plan: IDLE to F to O to E", () => {
  const fixture = createFixture();
  try {
    const suffix = "t4";
    const classification = sealClassification(fixture.env, suffix);
    const { sessionId } = openSession(fixture.env, suffix, classification);

    const idleToFrame = transition(fixture.env, sessionId, {
      from: "IDLE",
      to: "F",
      revision: 0,
      receiptIds: [classification.classificationReceiptId],
      tag: `${suffix}-idle-f`,
    });
    assert.equal(idleToFrame.effectStatus, "SUCCEEDED");
    assert.equal(idleToFrame.session.state.phase, "F");

    // Without a PhaseArtifactSet the gate refuses, and the refusal is absorbed
    // into UNKNOWN. Asserting it here pins that the set is what unblocks the
    // hop, not some unrelated change in the request.
    const blocked = transition(fixture.env, sessionId, {
      from: "F",
      to: "O",
      revision: 1,
      receiptIds: [classification.classificationReceiptId],
      tag: `${suffix}-f-o-blocked`,
    });
    assert.equal(blocked.effectStatus, "UNKNOWN");
    assert.equal(blocked.session.state.phase, "F");

    const frameSet = sealPhaseSet(
      fixture.env,
      sessionId,
      "F",
      classification.classificationId,
      // The kind must be the artifact this actually is. The publisher now
      // cross-checks it against the schema the sealed receipt names, so a
      // convenient re-label no longer passes.
      "EpistemicWorkClassification",
    );
    const frameToObserve = transition(fixture.env, sessionId, {
      from: "F",
      to: "O",
      revision: 1,
      receiptIds: frameSet.transitionReceiptIds,
      tag: `${suffix}-f-o`,
    });
    assert.equal(frameToObserve.effectStatus, "SUCCEEDED");
    assert.equal(frameToObserve.session.state.phase, "O");
    assert.equal(frameToObserve.session.state.revision, 2);

    const observeSet = sealPhaseSet(
      fixture.env,
      sessionId,
      "O",
      classification.classificationId,
      "EpistemicWorkClassification",
    );

    // Entering E without a gate decision must still fail, or the gate that
    // guards promotion is not guarding anything.
    const ungated = transition(fixture.env, sessionId, {
      from: "O",
      to: "E",
      revision: 2,
      receiptIds: observeSet.transitionReceiptIds,
      tag: `${suffix}-o-e-ungated`,
    });
    assert.equal(ungated.effectStatus, "UNKNOWN");
    assert.equal(ungated.session.state.phase, "O");

    // The decision binds the session's own run and policy, read from live
    // state rather than assumed.
    const state = frameToObserve.session.state;
    const writer = openPluginForgeDomainMutationRuntime({ env: fixture.env });
    let gate;
    try {
      gate = publishGateDecision(writer.runtime.artifactStore, {
        name: "export_readiness",
        gate_version: "4.0.0",
        run_id: state.run_spec_id,
        status: "PASS",
        reasons: ["phase evidence is complete"],
        input_artifact_ids: [classification.classificationId],
        input_receipt_ids: [classification.classificationReceiptId],
        policy_bundle_hash: state.policy_hash,
        policy_version: "4.0.0",
        non_waivable: false,
        evaluator_type: "deterministic",
        actor: ACTOR,
        evaluated_at: now(),
      });
    } finally {
      writer.close();
    }

    const observeToExport = transition(fixture.env, sessionId, {
      from: "O",
      to: "E",
      revision: 2,
      receiptIds: [
        ...new Set([...observeSet.transitionReceiptIds, ...gate.transitionReceiptIds]),
      ],
      gateIds: [gate.gateId],
      tag: `${suffix}-o-e`,
    });
    assert.equal(observeToExport.effectStatus, "SUCCEEDED");
    assert.equal(observeToExport.session.state.phase, "E");
    assert.equal(observeToExport.session.state.revision, 3);
  } finally {
    rmSync(fixture.fixtureRoot, { recursive: true, force: true });
  }
});
