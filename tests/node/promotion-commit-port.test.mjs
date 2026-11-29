import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  openContentAddressedArtifactStore,
} from "../../packages/foundry-kernel/src/artifacts/content-addressed-artifact-store.mjs";
import {
  canonicalCapabilityJson,
  createCapabilityAuthority,
  sealCapabilityPolicy,
} from "../../packages/foundry-kernel/src/capabilities/capability-authority.mjs";
import {
  createEffectCoordinator,
  sealActionIntent,
} from "../../packages/foundry-kernel/src/effects/effect-coordinator.mjs";
import {
  PROMOTION_COMMIT_PORT_BINDING_HASH,
  PROMOTION_COMMIT_PORT_BINDING_ID,
  PROMOTION_COMMIT_RECORD_TYPES,
  createPromotionCommitPort,
  promotionCommitAttemptId,
  promotionCommitResourceScope,
} from "../../packages/foundry-kernel/src/integrations/evolution-promotion/index.mjs";
import {
  createNoeticLedger,
} from "../../packages/foundry-kernel/src/ledger/noetic-ledger.mjs";
import {
  openSQLiteStateStore,
} from "../../packages/foundry-kernel/src/state/sqlite/sqlite-state-store.mjs";

const TEST_NOW = Date.now();
const CREATED_AT = new Date(TEST_NOW - 1000).toISOString();
const LEASE_ISSUED_AT = new Date(TEST_NOW).toISOString();
const AUTHORITY_ID = "SVC-E05-INSTALLED-PROMOTION-AUTHORITY";
const WORKER_ID = "AG-E05-INSTALLED-PROMOTION-WORKER";
const RUN_ID = "RUN-E05-PROMOTION";
const CANDIDATE_ID = "CAND-1";
const PASSPORT_ID = "HP-1";
const INTENT_ID = "AI-COMMIT";
const OPERATION_ID = "OP-E05-COMMIT";
const GATE_IDS = Object.freeze([
  "G00_PIN_RESOLUTION",
  "G01_POLICY_AUTHORITY",
  "G02_EVALUATOR_HOLDOUT_FIREWALL",
  "G03_SCHEMA_LINEAGE_COUNT",
  "G04_SOURCE_PROVENANCE",
  "G05_SEARCH_COVERAGE",
  "G06_METHOD_SCOPE_DEPENDENCY",
  "G07_VALIDATION_LEAKAGE",
  "G08_ADAPTIVE_STATISTICS",
  "G09_RED_QUEEN",
  "G10_REPLICATION_CEILING",
  "G11_PARLIAMENT",
  "G12_INDEPENDENT_ATTESTATION",
  "G13_HUMAN_POLICY_APPROVAL",
]);

const bytesFor = (value) => Buffer.from(canonicalCapabilityJson(value), "utf8");
const hashBytes = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const hashJson = (value) => hashBytes(bytesFor(value));
const without = (value, key) => Object.fromEntries(
  Object.entries(value).filter(([name]) => name !== key),
);

const metadata = ({
  artifactId,
  artifactType,
  receiptId,
  schemaRef = null,
  actionIntentId = null,
}) => ({
  artifact: {
    artifactId,
    artifactType,
    confidentiality: "internal",
    createdAt: CREATED_AT,
    createdBy: WORKER_ID,
    encryption: {
      atRest: true,
      inTransit: true,
      keyRef: "local://e05-promotion-test",
    },
    inputArtifactIds: [],
    license: null,
    lineageEventIds: [],
    mediaType: "application/json",
    provenanceManifestId: "PROV-E05-PROMOTION-TEST",
    retentionClass: "project",
  },
  receipt: {
    actionIntentId,
    createdAt: CREATED_AT,
    createdBy: { actorId: WORKER_ID, actorType: "agent" },
    receiptId,
    schemaRef,
    validationResults: [
      { check: "promotion_commit_fixture", status: "PASS", details: "fixture" },
    ],
  },
});

const putJson = (artifactStore, value, options) => {
  const bytes = bytesFor(value);
  artifactStore.putArtifact(bytes, metadata(options));
  return bytes;
};

const policy = () => sealCapabilityPolicy({
  policy_hash: hashJson({
    contract: "E05_INSTALLED_PROMOTION_AUTHORITY_POLICY_V1",
    candidate_id: CANDIDATE_ID,
  }),
  principals: [
    {
      principal_id: AUTHORITY_ID,
      principal_type: "service",
      identity_class: "service",
      capabilities: ["capability:issue"],
      resource_scopes: [],
      authority_role: null,
      approval_types: [],
    },
    {
      principal_id: WORKER_ID,
      principal_type: "agent",
      identity_class: "agent",
      capabilities: ["promotion:commit"],
      resource_scopes: [promotionCommitResourceScope(CANDIDATE_ID)],
      authority_role: null,
      approval_types: [],
    },
  ],
  subjects: [],
  approval_rules: [],
  capability_rules: [
    { capability: "capability:issue", required_approval_type: null },
    { capability: "promotion:commit", required_approval_type: null },
  ],
});

const createFixture = (t) => {
  const root = mkdtempSync(join(tmpdir(), "ef-e05-promotion-"));
  const databasePath = join(root, "state.sqlite3");
  const artifactRoot = join(root, "artifacts");
  const stateStore = openSQLiteStateStore(databasePath);
  const artifactStore = openContentAddressedArtifactStore(artifactRoot);
  const ledger = createNoeticLedger({ stateStore, artifactStore });
  let interruptAtomicAppend = false;
  const durableAppendWithinTransaction = ledger.appendWithinTransaction.bind(ledger);
  Object.defineProperty(ledger, "appendWithinTransaction", {
    configurable: true,
    value(...args) {
      if (interruptAtomicAppend) {
        interruptAtomicAppend = false;
        const error = new Error("synthetic in-transaction promotion event interruption");
        error.code = "SYNTHETIC_PROMOTION_EVENT_INTERRUPTION";
        throw error;
      }
      return durableAppendWithinTransaction(...args);
    },
  });
  const coordinator = createEffectCoordinator({ stateStore, artifactStore, ledger });
  let interruptReceipt = false;
  const durableRecordReceipt = coordinator.recordReceipt.bind(coordinator);
  Object.defineProperty(coordinator, "recordReceipt", {
    configurable: true,
    value(...args) {
      if (interruptReceipt) {
        interruptReceipt = false;
        const error = new Error("synthetic post-commit receipt interruption");
        error.code = "SYNTHETIC_RECEIPT_INTERRUPTION";
        throw error;
      }
      return durableRecordReceipt(...args);
    },
  });
  const authority = createCapabilityAuthority({
    stateStore,
    artifactStore,
    ledger,
    policy: policy(),
    clock: () => LEASE_ISSUED_AT,
  });

  const argumentsValue = { operation: "commit_promotion", candidate_id: CANDIDATE_ID };
  const argumentsBytes = putJson(artifactStore, argumentsValue, {
    artifactId: "ARGS-AI-COMMIT",
    artifactType: "action_arguments",
    receiptId: "AR-ARGS-AI-COMMIT",
  });
  const intent = sealActionIntent({
    intent_id: INTENT_ID,
    run_id: RUN_ID,
    node_id: "commit_promotion_atomically",
    action_type: "commit_promotion",
    target_ref: CANDIDATE_ID,
    arguments_artifact_id: "ARGS-AI-COMMIT",
    arguments_hash: hashBytes(argumentsBytes),
    idempotency_key: "KEY-E05-PROMOTION",
    required_capabilities: ["promotion:commit"],
    approval_record_ids: [],
    risk_class: "controlled_effect",
    created_at: CREATED_AT,
  });
  putJson(artifactStore, intent, {
    artifactId: INTENT_ID,
    artifactType: "action_intent",
    receiptId: "AR-AI-COMMIT",
    schemaRef: "schemas/action-intent.schema.json",
  });
  const priorPassport = JSON.parse(
    readFileSync(
      new URL("../../examples/sample_passport.json", import.meta.url),
      "utf8",
    ),
  );
  Object.assign(priorPassport, {
    hypothesis_id: PASSPORT_ID,
    revision: 2,
    run_id: RUN_ID,
    attestation_id: "ATT-PRIOR",
    promotion_level: "LITERATURE_GROUNDED",
  });
  putJson(artifactStore, priorPassport, {
    artifactId: `${PASSPORT_ID}:2`,
    artifactType: "hypothesis_passport",
    receiptId: `AR-${PASSPORT_ID}-2`,
    schemaRef: "schemas/hypothesis-passport.schema.json",
  });

  const port = createPromotionCommitPort({
    stateStore,
    artifactStore,
    ledger,
    authority,
    effectCoordinator: coordinator,
    clock: () => LEASE_ISSUED_AT,
    runtime: {
      authorityPrincipalId: AUTHORITY_ID,
      workerPrincipalId: WORKER_ID,
      encryptionKeyRef: "local://e05-promotion-test",
      provenanceManifestId: "PROV-E05-PROMOTION-TEST",
    },
  });
  const lease = port.acquireCommitLease({
    action_intent_id: intent.intent_id,
    action_intent_hash: intent.intent_hash,
    run_id: intent.run_id,
    node_id: intent.node_id,
    capability: "promotion:commit",
    idempotency_key: intent.idempotency_key,
  });
  const decisionBase = {
    decision_id: "PD-E05-PROMOTION",
    candidate_id: CANDIDATE_ID,
    candidate_revision: 4,
    requested_level: "EMPIRICALLY_TESTED",
    granted_level: "VALIDATION_SCREENED",
    promotion_ceiling: "VALIDATION_SCREENED",
    hard_gate_status: "PASS",
    fitness_vector_id: "FV-E05",
    phase_e_artifact_set_id: "PAS-E05",
    promotion_pack_artifact_ids: ["ART-E05"],
    promotion_pack_hash: hashJson({ promotion_pack: "e05" }),
    gate_decision_ids: [...GATE_IDS],
    artifact_receipt_ids: ["AR-PD-E05-PROMOTION", "AR-HP-E05-PROMOTION"],
    effect_receipt_id: "ER-E05-PROMOTION",
    request_action_intent_id: "AI-REQUEST-E05",
    request_action_intent_hash: hashJson({ intent: "request" }),
    commit_action_intent_id: intent.intent_id,
    commit_action_intent_hash: intent.intent_hash,
    policy_bundle_hash: hashJson({ policy_bundle: "e05" }),
    idempotency_key: intent.idempotency_key,
    parliament_adjudication_id: "ADJ-E05",
    attestation_id: "ATT-E05",
    replication_status: "NOT_RUN",
    replication_result_ids: [],
    selective_inference_report_id: "SIR-E05",
    minority_report_ids: [],
    decision: "CONDITIONAL",
    rationale: "Independent replication was not run; simulation evidence supports screening only.",
    unresolved_limitations: ["Independent empirical replication is not available."],
    approval_record_ids: [],
  };
  const decision = {
    ...decisionBase,
    decision_hash: hashJson(decisionBase),
  };
  const invocationBase = {
    operation_id: OPERATION_ID,
    operation: "commit_promotion",
    run_id: RUN_ID,
    node_id: intent.node_id,
    attempt: 1,
    action_intent_id: intent.intent_id,
    action_intent_hash: intent.intent_hash,
    attempt_id: promotionCommitAttemptId(intent.intent_id),
    capability_lease_id: lease.lease_id,
    capability_lease_hash: lease.lease_hash,
    fencing_token: lease.fencing_token,
    principal_id: WORKER_ID,
    capability: "promotion:commit",
    resource_scopes: [...lease.resource_scopes],
    promotion_pack_artifact_set_id: decision.phase_e_artifact_set_id,
    promotion_pack_hash: decision.promotion_pack_hash,
    candidate_id: CANDIDATE_ID,
    expected_candidate_revision: 4,
    passport_id: PASSPORT_ID,
    expected_passport_revision: 2,
    idempotency_key: intent.idempotency_key,
    port_binding_id: PROMOTION_COMMIT_PORT_BINDING_ID,
    port_binding_hash: PROMOTION_COMMIT_PORT_BINDING_HASH,
  };
  const requestHash = hashJson(invocationBase);
  const invocation = { ...invocationBase, request_hash: requestHash };
  const dispatch = {
    ...invocation,
    authorized_promotion_decision: decision,
    authorization_dispatch_hash: hashJson({
      ...invocation,
      authorized_promotion_decision: decision,
    }),
  };
  const identity = without(dispatch, "authorized_promotion_decision");

  t.after(() => {
    artifactStore.close();
    stateStore.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    artifactStore,
    artifactRoot,
    coordinator,
    decision,
    databasePath,
    dispatch,
    identity,
    interruptAtomicAppend() {
      interruptAtomicAppend = true;
    },
    interruptReceipt() {
      interruptReceipt = true;
    },
    ledger,
    port,
    stateStore,
  };
};

test("E05 commits decision, Passport, heads, event, and receipts through one lease use", (t) => {
  const fixture = createFixture(t);

  const result = fixture.port.commitPromotion(fixture.dispatch);

  assert.equal(result.disposition, "COMMITTED");
  assert.equal(result.observed_candidate_revision, 4);
  assert.equal(result.committed_candidate_revision, 5);
  assert.equal(result.observed_passport_revision, 2);
  assert.equal(result.committed_passport_revision, 3);
  const candidateHead = fixture.stateStore.readRevisionedRecord(
    PROMOTION_COMMIT_RECORD_TYPES.CANDIDATE_HEAD,
    CANDIDATE_ID,
  );
  const passportHead = fixture.stateStore.readRevisionedRecord(
    PROMOTION_COMMIT_RECORD_TYPES.PASSPORT_HEAD,
    PASSPORT_ID,
  );
  assert.equal(candidateHead.value.revision, 5);
  assert.equal(passportHead.value.revision, 3);
  const decisionReceipt = fixture.artifactStore.readReceipt(
    fixture.decision.artifact_receipt_ids[0],
  );
  const event = fixture.ledger.readVerifiedEvents(RUN_ID)
    .find((entry) => entry.event_id === result.event_record_id);
  assert.equal(event.payload_hash, decisionReceipt.content_hash);
  assert.notEqual(event.payload_hash, fixture.decision.decision_hash);
  assert.equal(fixture.coordinator.inspect(INTENT_ID).status, "SUCCEEDED");

  assert.equal(fixture.port.commitPromotion(fixture.dispatch).disposition, "EXISTING");
  assert.equal(fixture.port.reconcilePromotion(fixture.identity).disposition, "EXISTING");
});

test("an in-transaction promotion event failure rolls back both revision heads", (t) => {
  const fixture = createFixture(t);
  fixture.interruptAtomicAppend();

  assert.throws(
    () => fixture.port.commitPromotion(fixture.dispatch),
    (error) => error?.code === "LEASE_COMMIT_CALLBACK_FAILED",
  );
  assert.equal(
    fixture.stateStore.readRevisionedRecord(
      PROMOTION_COMMIT_RECORD_TYPES.CANDIDATE_HEAD,
      CANDIDATE_ID,
    ),
    null,
  );
  assert.equal(
    fixture.stateStore.readRevisionedRecord(
      PROMOTION_COMMIT_RECORD_TYPES.PASSPORT_HEAD,
      PASSPORT_ID,
    ),
    null,
  );
  assert.equal(fixture.port.commitPromotion(fixture.dispatch).disposition, "COMMITTED");
});

test("a post-commit interruption stays UNKNOWN until the original operation reconciles", (t) => {
  const fixture = createFixture(t);
  fixture.interruptReceipt();

  const interrupted = fixture.port.commitPromotion(fixture.dispatch);

  assert.equal(interrupted.disposition, "OUTCOME_UNKNOWN");
  assert.equal(interrupted.lease_use_id, null);
  assert.equal(
    fixture.stateStore.readRevisionedRecord(
      PROMOTION_COMMIT_RECORD_TYPES.CANDIDATE_HEAD,
      CANDIDATE_ID,
    ).value.revision,
    5,
  );
  const reconciled = fixture.port.reconcilePromotion(fixture.identity);
  assert.equal(reconciled.disposition, "EXISTING");
  assert.equal(fixture.coordinator.inspect(INTENT_ID).status, "SUCCEEDED");
});

test("the closed Node transport executes the same production commit port", (t) => {
  const fixture = createFixture(t);
  const handlerPath = fileURLToPath(
    new URL(
      "../../packages/foundry-kernel/src/integrations/evolution-promotion/promotion-commit-transport.mjs",
      import.meta.url,
    ),
  );
  const completed = spawnSync(
    process.execPath,
    [
      handlerPath,
      "--database-path",
      fixture.databasePath,
      "--artifact-root",
      fixture.artifactRoot,
    ],
    {
      input: canonicalCapabilityJson({
        operation: "commit_promotion",
        payload: fixture.dispatch,
      }),
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
      windowsHide: true,
    },
  );

  assert.equal(completed.status, 0, completed.stderr);
  const response = JSON.parse(completed.stdout);
  assert.equal(response.ok, true);
  assert.equal(response.result.disposition, "COMMITTED");
  assert.equal(fixture.port.reconcilePromotion(fixture.identity).disposition, "EXISTING");
});
