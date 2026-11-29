// Drive a FORGE session through the SHIPPED bundle, not the source tree.
//
// `forge-session-real-transition.test.mjs` proves the lifecycle works when the
// modules are imported from `packages/`. That turned out to prove less than it
// looked: the two publishers were absent from `payload-closure.mjs`, so the
// installed plugin did not contain them and a session driven through the
// installed runtime still stopped at F. Source-tree green, shipped-bundle
// broken.
//
// This stages the payload the way `runtime-execution-probe.test.mjs` does --
// from `dist/payload-manifest.json`, so only declared members exist -- and
// imports every module from that staged copy. A module missing from the bundle
// fails here as a module-resolution error, which is the honest symptom.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..", "..");
const PLUGIN_ROOT = join(ROOT, "plugins", "epistemic-foundry");
const WORKSPACE_ID = "WS-SHIPPED-LIFECYCLE";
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
const OUTER_PHASE = Object.freeze({ F: "FRAME", O: "OBSERVE", E: "EXPORT" });
const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const now = () => new Date().toISOString();

// Only the members `payload-manifest.json` declares get staged, so an omitted
// module cannot be picked up from the development tree by accident.
function stageShippedDist(t) {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "ef-shipped-lifecycle-"));
  t.after(() => {
    try {
      rmSync(fixtureRoot, { recursive: true, force: true });
    } catch {
      // The fixture directory is disposable.
    }
  });
  // The runtime derives its plugin root from its own module location, so the
  // staged tree has to mirror the installed layout: <pluginRoot>/dist/...
  const pluginRoot = join(fixtureRoot, "plugin");
  const distRoot = join(pluginRoot, "dist");
  mkdirSync(distRoot, { recursive: true });
  const manifest = JSON.parse(
    readFileSync(join(PLUGIN_ROOT, "dist", "payload-manifest.json"), "utf8"),
  );
  for (const member of Object.keys(manifest.files)) {
    const target = join(distRoot, ...member.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(PLUGIN_ROOT, "dist", ...member.split("/")), target);
  }
  // The payload manifest does not list itself, and the runtime integrity check
  // reads it to confirm the payload and the Python runtime were built together
  // (python-runtime.mjs:490-537). Without it every validation returned
  // RUNTIME_INTEGRITY_FAILED.
  cpSync(
    join(PLUGIN_ROOT, "dist", "payload-manifest.json"),
    join(distRoot, "payload-manifest.json"),
  );
  // Plugin identity, which the path resolution reads by name.
  for (const member of [
    [".codex-plugin", "plugin.json"],
    ["skills", "skill-inventory.json"],
  ]) {
    const target = join(pluginRoot, ...member);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(PLUGIN_ROOT, ...member), target);
  }
  // The bundled Python runtime, staged from its OWN manifest for the same
  // reason: the publishers reach a real verdict about each phase artifact
  // through the canonical registry, and that registry lives in
  // `<pluginRoot>/runtime`, a sibling of `dist` rather than a member of the
  // payload manifest. Omitting it made the lifecycle fail with
  // PHASE_ARTIFACT_VALIDATION_UNAVAILABLE -- correctly, since no verdict was
  // reachable. Integrity is checked against the manifest, so an undeclared or
  // stale file here would be a failure rather than a silent pass.
  const runtimeManifest = JSON.parse(
    readFileSync(join(PLUGIN_ROOT, "runtime", "runtime-manifest.json"), "utf8"),
  );
  const runtimeRoot = join(pluginRoot, "runtime");
  mkdirSync(runtimeRoot, { recursive: true });
  cpSync(
    join(PLUGIN_ROOT, "runtime", "runtime-manifest.json"),
    join(runtimeRoot, "runtime-manifest.json"),
  );
  for (const entry of runtimeManifest.files) {
    const target = join(runtimeRoot, ...entry.path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(PLUGIN_ROOT, "runtime", ...entry.path.split("/")), target);
  }
  const pluginData = join(fixtureRoot, "plugin-data");
  const workspaceRoot = join(fixtureRoot, "workspace");
  mkdirSync(pluginData);
  mkdirSync(workspaceRoot);
  return {
    distRoot,
    pluginRoot,
    env: Object.freeze({
      PLUGIN_DATA: pluginData,
      EFOUNDRY_WORKSPACE_ROOT: workspaceRoot,
      EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
    }),
  };
}

const loadFrom = (distRoot, relative) =>
  import(pathToFileURL(join(distRoot, ...relative.split("/"))).href);

test("shipped_forge_lifecycle: the bundled runtime walks IDLE to F to O to E", async (t) => {
  const staged = stageShippedDist(t);
  const { distRoot, env } = staged;

  const { createWorkClassificationRuntimeRequest } = await loadFrom(
    distRoot,
    "foundry-kernel/forge/classifier/work-classification-worker.mjs",
  );
  const { createSessionOpenRuntimeRequest } = await loadFrom(
    distRoot,
    "foundry-kernel/forge/session/session-open-worker.mjs",
  );
  const { createSessionTransitionRuntimeRequest, publishSessionTransitionRequest } =
    await loadFrom(distRoot, "foundry-kernel/forge/session/session-transition-worker.mjs");
  // These two are the modules the bundle used to omit.
  const { publishPhaseArtifactSet } = await loadFrom(
    distRoot,
    "foundry-kernel/forge/session/phase-artifact-set-publisher.mjs",
  );
  const { publishGateDecision } = await loadFrom(
    distRoot,
    "foundry-kernel/forge/session/gate-decision-publisher.mjs",
  );
  const { openPluginForgeDomainMutationRuntime, openPluginForgeRuntime } = await loadFrom(
    distRoot,
    "installed-forge-runtime.mjs",
  );
  // The canonical validator, loaded from the STAGED bundle: the publishers now
  // require it to decide each entry's status, so if the shipped payload could
  // not supply one the lifecycle would be broken in the installed plugin even
  // though `packages/` was green -- the same failure mode that hid the two
  // missing publisher modules.
  const { readBundledPhaseERequiredKinds, validateBundledDomainArtifact } =
    await loadFrom(distRoot, "python-runtime.mjs");

  const suffix = "shipped";
  const requestId = `REQ-SHIPPED-${suffix}`;
  const sessionId = `SESSION-SHIPPED-${suffix}`;
  const requestText = `Shipped-bundle lifecycle ${suffix}.`;

  let classificationId;
  let classificationReceiptId;
  let corpusSnapshotHash;
  {
    const opened = openPluginForgeRuntime({ env, targetRef: requestId });
    try {
      const outcome = opened.runtime.classificationWorker.execute(
        createWorkClassificationRuntimeRequest({
          auth,
          validatedArguments: {
            workspace_id: WORKSPACE_ID,
            dry_run: false,
            expected_revision: null,
            idempotency_key: `shipped-classify-${suffix}`,
            approval_record_ids: [],
            target_ref: requestId,
            arguments: {
              run_id: `RUN-SHIPPED-${suffix}`,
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
          requestId: `shipped-classify-${suffix}`,
          generatedAt: now(),
        }),
      );
      assert.equal(outcome.mutation.effect_status, "SUCCEEDED");
      classificationId = outcome.mutation.new_revision;
      const receipts = opened.runtime.artifactStore
        .enumerateReceipts()
        .filter((entry) => entry.artifact_id === classificationId);
      assert.equal(receipts.length, 1);
      classificationReceiptId = receipts[0].receipt_id;
      corpusSnapshotHash =
        opened.runtime.artifactStore.readManifest(classificationId).content_hash;
    } finally {
      opened.close();
    }
  }

  {
    const opened = openPluginForgeRuntime({ env, targetRef: sessionId });
    try {
      const outcome = opened.runtime.openWorker.execute(
        createSessionOpenRuntimeRequest({
          auth,
          validatedArguments: {
            workspace_id: WORKSPACE_ID,
            dry_run: false,
            expected_revision: null,
            idempotency_key: `shipped-open-${suffix}`,
            approval_record_ids: [],
            target_ref: sessionId,
            arguments: {
              session_id: sessionId,
              classification_id: classificationId,
              corpus_snapshot_hash: corpusSnapshotHash,
              actor: ACTOR,
              requested_at: now(),
            },
          },
          requestId: `shipped-open-${suffix}`,
          generatedAt: now(),
        }),
      );
      assert.equal(outcome.mutation.effect_status, "SUCCEEDED");
    } finally {
      opened.close();
    }
  }

  const move = ({ from, to, revision, receiptIds, gateIds = [], tag }) => {
    const request = {
      request_id: `REQ-SHIPPED-${tag}`,
      session_id: sessionId,
      expected_revision: revision,
      from_phase: from,
      to_phase: to,
      actor: ACTOR,
      artifact_receipt_ids: receiptIds,
      gate_result_ids: gateIds,
      human_decision_id: null,
      reason: `advance ${from} to ${to}`,
      idempotency_key: `shipped-${tag}`,
      requested_at: now(),
    };
    const writer = openPluginForgeDomainMutationRuntime({ env });
    let artifactId;
    try {
      artifactId = publishSessionTransitionRequest(writer.runtime.artifactStore, request)
        .artifactId;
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
          requestId: `shipped-${tag}`,
          generatedAt: now(),
        }),
      );
      return {
        status: outcome.mutation.effect_status,
        session: opened.runtime.sessionPort.readSession(sessionId),
      };
    } finally {
      opened.close();
    }
  };

  const sealSet = (phase) => {
    const writer = openPluginForgeDomainMutationRuntime({ env });
    try {
      return publishPhaseArtifactSet(
        writer.runtime.artifactStore,
        {
          session_id: sessionId,
          phase,
          required_artifacts: [
            { artifact_id: classificationId, kind: "EpistemicWorkClassification" },
          ],
          complete: true,
          actor: ACTOR,
          validated_at: now(),
        },
        {
          validateDomainArtifact: validateBundledDomainArtifact,
          // Read from the STAGED payload, so a bundle that could not answer
          // what phase E requires fails here rather than in production.
          readPhaseERequiredKinds: () =>
            readBundledPhaseERequiredKinds(staged.pluginRoot),
        },
      ).transitionReceiptIds;
    } finally {
      writer.close();
    }
  };

  const idleToFrame = move({
    from: "IDLE",
    to: "F",
    revision: 0,
    receiptIds: [classificationReceiptId],
    tag: "idle-f",
  });
  assert.equal(idleToFrame.status, "SUCCEEDED");
  assert.equal(idleToFrame.session.state.phase, "F");

  const frameToObserve = move({
    from: "F",
    to: "O",
    revision: 1,
    receiptIds: sealSet("F"),
    tag: "f-o",
  });
  assert.equal(frameToObserve.status, "SUCCEEDED");
  assert.equal(frameToObserve.session.state.phase, "O");
  assert.equal(frameToObserve.session.state.revision, 2);

  const observeReceipts = sealSet("O");
  const state = frameToObserve.session.state;
  const writer = openPluginForgeDomainMutationRuntime({ env });
  let gate;
  try {
    gate = publishGateDecision(writer.runtime.artifactStore, {
      name: "export_readiness",
      gate_version: "4.0.0",
      run_id: state.run_spec_id,
      status: "PASS",
      reasons: ["phase evidence is complete"],
      input_artifact_ids: [classificationId],
      input_receipt_ids: [classificationReceiptId],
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

  const observeToExport = move({
    from: "O",
    to: "E",
    revision: 2,
    receiptIds: [...new Set([...observeReceipts, ...gate.transitionReceiptIds])],
    gateIds: [gate.gateId],
    tag: "o-e",
  });
  assert.equal(observeToExport.status, "SUCCEEDED");
  assert.equal(observeToExport.session.state.phase, "E");
  assert.equal(observeToExport.session.state.revision, 3);
});
