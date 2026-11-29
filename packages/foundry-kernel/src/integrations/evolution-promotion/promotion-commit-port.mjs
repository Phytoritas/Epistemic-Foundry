import { createHash } from "node:crypto";

import {
  canonicalCapabilityJson,
} from "../../capabilities/capability-authority.mjs";
import {
  sealEffectReceipt,
} from "../../effects/effect-coordinator.mjs";
import {
  NOETIC_LEDGER_RECORD_TYPES,
} from "../../ledger/noetic-ledger.mjs";

const OBJECT_FREEZE = Object.freeze;
const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const PROMOTION_CAPABILITY = "promotion:commit";
const PROMOTION_OPERATION = "commit_promotion";
const CONTRACT = "E05_PROMOTION_COMMIT_PORT_V1";
const DEFAULT_LEASE_DURATION_MS = 5 * 60 * 1000;

const ACQUIRE_KEYS = OBJECT_FREEZE([
  "action_intent_id",
  "action_intent_hash",
  "run_id",
  "node_id",
  "capability",
  "idempotency_key",
]);
const INVOCATION_KEYS = OBJECT_FREEZE([
  "operation_id",
  "operation",
  "run_id",
  "node_id",
  "attempt",
  "action_intent_id",
  "action_intent_hash",
  "attempt_id",
  "capability_lease_id",
  "capability_lease_hash",
  "fencing_token",
  "principal_id",
  "capability",
  "resource_scopes",
  "promotion_pack_artifact_set_id",
  "promotion_pack_hash",
  "candidate_id",
  "expected_candidate_revision",
  "passport_id",
  "expected_passport_revision",
  "idempotency_key",
  "port_binding_id",
  "port_binding_hash",
  "request_hash",
]);
const DISPATCH_KEYS = OBJECT_FREEZE([
  ...INVOCATION_KEYS,
  "authorized_promotion_decision",
  "authorization_dispatch_hash",
]);
const RECONCILE_KEYS = OBJECT_FREEZE([
  ...INVOCATION_KEYS,
  "authorization_dispatch_hash",
]);

export const PROMOTION_COMMIT_RECORD_TYPES = OBJECT_FREEZE({
  CANDIDATE_HEAD: "evolution-promotion.candidate-head.v1",
  PASSPORT_HEAD: "evolution-promotion.passport-head.v1",
});

export const PROMOTION_COMMIT_PORT_BINDING_ID =
  "PB-E05-FOUNDRY-KERNEL-PROMOTION-COMMIT-V1";

const canonicalBytes = (value) =>
  Buffer.from(canonicalCapabilityJson(value), "utf8");

const sha256Bytes = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const sha256Json = (value) => sha256Bytes(canonicalBytes(value));

const withoutKey = (value, omitted) => Object.fromEntries(
  Object.entries(value).filter(([key]) => key !== omitted),
);

export const PROMOTION_COMMIT_PORT_BINDING_HASH = sha256Json({
  contract: CONTRACT,
  operation: PROMOTION_OPERATION,
  capability: PROMOTION_CAPABILITY,
  candidate_head_record_type: PROMOTION_COMMIT_RECORD_TYPES.CANDIDATE_HEAD,
  passport_head_record_type: PROMOTION_COMMIT_RECORD_TYPES.PASSPORT_HEAD,
});

export class PromotionCommitPortError extends Error {
  constructor(code, message = code, details = undefined, options = undefined) {
    super(message, options);
    this.name = "PromotionCommitPortError";
    this.code = code;
    if (details !== undefined) this.details = OBJECT_FREEZE({ ...details });
  }
}

const fail = (code, message, details = undefined, options = undefined) => {
  throw new PromotionCommitPortError(code, message, details, options);
};

const canonicalClone = (value) => JSON.parse(canonicalCapabilityJson(value));

const requireExactRecord = (candidate, keys, label) => {
  let value;
  try {
    value = canonicalClone(candidate);
  } catch (error) {
    fail(
      "PROMOTION_COMMIT_INPUT_INVALID",
      `${label} must be canonical JSON data`,
      undefined,
      { cause: error },
    );
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("PROMOTION_COMMIT_INPUT_INVALID", `${label} must be an object`);
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (canonicalCapabilityJson(actual) !== canonicalCapabilityJson(expected)) {
    fail(
      "PROMOTION_COMMIT_INPUT_INVALID",
      `${label} has an invalid closed shape`,
      { actual, expected },
    );
  }
  return value;
};

const requireString = (value, label) => {
  if (typeof value !== "string" || value.length === 0) {
    fail("PROMOTION_COMMIT_INPUT_INVALID", `${label} must be a non-empty string`);
  }
  return value;
};

const requireHash = (value, label) => {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    fail("PROMOTION_COMMIT_INPUT_INVALID", `${label} must be a canonical SHA-256 digest`);
  }
  return value;
};

const requireRevision = (value, label) => {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail("PROMOTION_COMMIT_INPUT_INVALID", `${label} must be a non-negative safe integer`);
  }
  return value;
};

const requirePositiveInteger = (value, label) => {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail("PROMOTION_COMMIT_INPUT_INVALID", `${label} must be a positive safe integer`);
  }
  return value;
};

const requireStringArray = (value, label, { minItems = 0 } = {}) => {
  if (
    !Array.isArray(value) ||
    value.length < minItems ||
    value.some((entry) => typeof entry !== "string" || entry.length === 0) ||
    new Set(value).size !== value.length
  ) {
    fail(
      "PROMOTION_COMMIT_INPUT_INVALID",
      `${label} must be a unique non-empty string array`,
    );
  }
  return value;
};

const sameCanonical = (left, right) =>
  canonicalCapabilityJson(left) === canonicalCapabilityJson(right);

const identityToken = (...parts) => createHash("sha256")
  .update(parts.join("\0"), "utf8")
  .digest("hex")
  .slice(0, 40);

export const promotionCommitAttemptId = (actionIntentId) =>
  `ATT-PROMOTION-${identityToken(requireString(actionIntentId, "actionIntentId"))}`;

export const promotionCommitLeaseId = (actionIntentId) =>
  `CL-PROMOTION-${identityToken(requireString(actionIntentId, "actionIntentId"))}`;

export const promotionCommitResourceScope = (candidateId) =>
  `db.promotion_decisions/${requireString(candidateId, "candidateId")}`;

export const promotionPassportRevisionArtifactId = (passportId, revision) =>
  `${requireString(passportId, "passportId")}:${requireRevision(revision, "revision")}`;

const normalizeAcquireRequest = (candidate) => {
  const request = requireExactRecord(candidate, ACQUIRE_KEYS, "promotion lease request");
  for (const field of [
    "action_intent_id",
    "run_id",
    "node_id",
    "idempotency_key",
  ]) requireString(request[field], `promotion lease request.${field}`);
  requireHash(request.action_intent_hash, "promotion lease request.action_intent_hash");
  if (request.capability !== PROMOTION_CAPABILITY) {
    fail(
      "PROMOTION_COMMIT_INPUT_INVALID",
      `promotion lease request.capability must be ${PROMOTION_CAPABILITY}`,
    );
  }
  return request;
};

const invocationProjection = (candidate) => Object.fromEntries(
  INVOCATION_KEYS.map((key) => [key, candidate[key]]),
);

const normalizeInvocation = (candidate, { dispatch }) => {
  const value = requireExactRecord(
    candidate,
    dispatch ? DISPATCH_KEYS : RECONCILE_KEYS,
    dispatch ? "promotion dispatch" : "promotion reconciliation identity",
  );
  for (const field of [
    "operation_id",
    "run_id",
    "node_id",
    "action_intent_id",
    "attempt_id",
    "capability_lease_id",
    "principal_id",
    "promotion_pack_artifact_set_id",
    "candidate_id",
    "passport_id",
    "idempotency_key",
    "port_binding_id",
  ]) requireString(value[field], `${field}`);
  for (const field of [
    "action_intent_hash",
    "capability_lease_hash",
    "promotion_pack_hash",
    "port_binding_hash",
    "request_hash",
    "authorization_dispatch_hash",
  ]) requireHash(value[field], field);
  requirePositiveInteger(value.attempt, "attempt");
  requirePositiveInteger(value.fencing_token, "fencing_token");
  requireRevision(value.expected_candidate_revision, "expected_candidate_revision");
  requireRevision(value.expected_passport_revision, "expected_passport_revision");
  requireStringArray(value.resource_scopes, "resource_scopes", { minItems: 1 });
  if (value.operation !== PROMOTION_OPERATION || value.capability !== PROMOTION_CAPABILITY) {
    fail("PROMOTION_COMMIT_INPUT_INVALID", "the dispatch is not a promotion commit operation");
  }
  if (
    value.port_binding_id !== PROMOTION_COMMIT_PORT_BINDING_ID ||
    value.port_binding_hash !== PROMOTION_COMMIT_PORT_BINDING_HASH
  ) {
    fail("PROMOTION_COMMIT_PORT_UNBOUND", "the dispatch names another promotion commit port");
  }
  const invocation = invocationProjection(value);
  if (value.request_hash !== sha256Json(withoutKey(invocation, "request_hash"))) {
    fail("PROMOTION_COMMIT_REQUEST_HASH_MISMATCH", "request_hash does not seal the invocation");
  }
  if (dispatch) {
    const decision = normalizeAuthorizedDecision(value.authorized_promotion_decision, invocation);
    const expectedAuthorizationHash = sha256Json({
      ...invocation,
      authorized_promotion_decision: decision,
    });
    if (value.authorization_dispatch_hash !== expectedAuthorizationHash) {
      fail(
        "PROMOTION_COMMIT_AUTHORIZATION_HASH_MISMATCH",
        "authorization_dispatch_hash does not seal the authorized decision",
      );
    }
    value.authorized_promotion_decision = decision;
  }
  return value;
};

const normalizeAuthorizedDecision = (candidate, invocation) => {
  const decision = canonicalClone(candidate);
  if (decision === null || typeof decision !== "object" || Array.isArray(decision)) {
    fail("PROMOTION_DECISION_INVALID", "authorized_promotion_decision must be an object");
  }
  for (const field of [
    "decision_id",
    "candidate_id",
    "promotion_pack_hash",
    "commit_action_intent_id",
    "commit_action_intent_hash",
    "effect_receipt_id",
    "idempotency_key",
    "decision_hash",
  ]) requireString(decision[field], `authorized_promotion_decision.${field}`);
  requireHash(decision.decision_hash, "authorized_promotion_decision.decision_hash");
  requireRevision(decision.candidate_revision, "authorized_promotion_decision.candidate_revision");
  const receiptIds = requireStringArray(
    decision.artifact_receipt_ids,
    "authorized_promotion_decision.artifact_receipt_ids",
    { minItems: 2 },
  );
  if (receiptIds.length !== 2) {
    fail(
      "PROMOTION_DECISION_INVALID",
      "a promotion transaction reserves exactly two ArtifactReceipts",
    );
  }
  if (
    !["PROMOTE", "CONDITIONAL"].includes(decision.decision) ||
    typeof decision.granted_level !== "string" ||
    decision.granted_level.length === 0 ||
    typeof decision.attestation_id !== "string" ||
    decision.attestation_id.length === 0
  ) {
    fail(
      "PROMOTION_DECISION_INVALID",
      "only an attested PROMOTE or CONDITIONAL decision can create a Passport revision",
    );
  }
  for (const [field, expected] of [
    ["candidate_id", invocation.candidate_id],
    ["candidate_revision", invocation.expected_candidate_revision],
    ["promotion_pack_hash", invocation.promotion_pack_hash],
    ["commit_action_intent_id", invocation.action_intent_id],
    ["commit_action_intent_hash", invocation.action_intent_hash],
    ["idempotency_key", invocation.idempotency_key],
  ]) {
    if (decision[field] !== expected) {
      fail("PROMOTION_DECISION_INVALID", `${field} is not bound to the invocation`);
    }
  }
  if (decision.decision_hash !== sha256Json(withoutKey(decision, "decision_hash"))) {
    fail("PROMOTION_DECISION_INVALID", "decision_hash does not seal the authorized decision");
  }
  return decision;
};

const parseArtifactJson = (artifactStore, artifactId, label) => {
  let bytes;
  try {
    bytes = artifactStore.readArtifact(artifactId);
  } catch (error) {
    fail(
      "PROMOTION_COMMIT_ARTIFACT_MISSING",
      `${label} is not available through D03`,
      { artifactId },
      { cause: error },
    );
  }
  try {
    return canonicalClone(JSON.parse(Buffer.from(bytes).toString("utf8")));
  } catch (error) {
    fail(
      "PROMOTION_COMMIT_ARTIFACT_INVALID",
      `${label} is not canonical JSON`,
      { artifactId },
      { cause: error },
    );
  }
};

const artifactMetadata = ({
  artifactId,
  artifactType,
  actionIntentId,
  createdAt,
  inputArtifactIds,
  receiptId,
  runtime,
  schemaRef,
  validationCheck,
}) => ({
  artifact: {
    artifactId,
    artifactType,
    confidentiality: "internal",
    createdAt,
    createdBy: runtime.workerPrincipalId,
    encryption: {
      atRest: true,
      inTransit: true,
      keyRef: runtime.encryptionKeyRef,
    },
    inputArtifactIds: [...new Set(inputArtifactIds)],
    license: null,
    lineageEventIds: [],
    mediaType: "application/json",
    provenanceManifestId: runtime.provenanceManifestId,
    retentionClass: "project",
  },
  receipt: {
    actionIntentId,
    createdAt,
    createdBy: {
      actorId: runtime.workerPrincipalId,
      actorType: "agent",
    },
    receiptId,
    schemaRef,
    validationResults: [
      {
        check: validationCheck,
        status: "PASS",
        details: CONTRACT,
      },
    ],
  },
});

const receiptBinding = (receipt) => OBJECT_FREEZE({
  receipt_id: receipt.receipt_id,
  receipt_hash: receipt.receipt_hash,
  artifact_id: receipt.artifact_id,
  content_hash: receipt.content_hash,
});

const normalizeHead = (record, type, id, label) => {
  if (record === null) return null;
  if (record.recordType !== type || record.recordId !== id) {
    fail("PROMOTION_COMMIT_STATE_INTEGRITY_FAILED", `${label} identity changed`);
  }
  const value = canonicalClone(record.value);
  if (
    value.contract !== CONTRACT ||
    value.aggregate_id !== id ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0
  ) {
    fail("PROMOTION_COMMIT_STATE_INTEGRITY_FAILED", `${label} is malformed`);
  }
  return { record, value };
};

const advanceHead = ({ store, recordType, recordId, expectedRevision, value, label }) => {
  const current = normalizeHead(
    store.readRevisionedRecord(recordType, recordId),
    recordType,
    recordId,
    label,
  );
  if (current === null) {
    store.createRevisionedRecord({ recordType, recordId, value });
    return;
  }
  if (current.value.revision !== expectedRevision) {
    fail(
      "PROMOTION_COMMIT_STALE_REVISION",
      `${label} revision is stale`,
      { actual: current.value.revision, expected: expectedRevision },
    );
  }
  const update = store.compareAndSwapRevision({
    recordType,
    recordId,
    expectedRevision: current.record.revision,
    value,
  });
  if (!update.ok) {
    fail("PROMOTION_COMMIT_STALE_REVISION", `${label} CAS did not commit`);
  }
};

const sealResult = (value) => OBJECT_FREEZE({
  ...value,
  result_hash: sha256Json(value),
});

const unknownResult = (identity) => sealResult({
  disposition: "OUTCOME_UNKNOWN",
  operation_id: identity.operation_id,
  request_hash: identity.request_hash,
  port_binding_id: identity.port_binding_id,
  port_binding_hash: identity.port_binding_hash,
  authorization_dispatch_hash: identity.authorization_dispatch_hash,
  capability_lease_id: identity.capability_lease_id,
  fencing_token: identity.fencing_token,
  lease_use_id: null,
  lease_use_hash: null,
  promotion_decision_id: null,
  promotion_decision_hash: null,
  passport_revision_id: null,
  passport_revision_hash: null,
  event_record_id: null,
  event_record_hash: null,
  effect_receipt_id: null,
  effect_receipt_hash: null,
  artifact_receipt_bindings: null,
  observed_candidate_revision: null,
  committed_candidate_revision: null,
  observed_passport_revision: null,
  committed_passport_revision: null,
});

const dependencyMethod = (value, method, label) => {
  if (value === null || typeof value !== "object" || typeof value[method] !== "function") {
    fail("PROMOTION_COMMIT_DEPENDENCY_INVALID", `${label} must expose ${method}()`);
  }
};

const normalizeRuntime = (candidate) => {
  const runtime = canonicalClone({
    authorityPrincipalId: candidate?.authorityPrincipalId,
    workerPrincipalId: candidate?.workerPrincipalId,
    encryptionKeyRef: candidate?.encryptionKeyRef,
    provenanceManifestId: candidate?.provenanceManifestId,
    leaseDurationMs: candidate?.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS,
  });
  for (const field of [
    "authorityPrincipalId",
    "workerPrincipalId",
    "encryptionKeyRef",
    "provenanceManifestId",
  ]) requireString(runtime[field], `runtime.${field}`);
  if (!Number.isSafeInteger(runtime.leaseDurationMs) || runtime.leaseDurationMs < 1) {
    fail("PROMOTION_COMMIT_DEPENDENCY_INVALID", "runtime.leaseDurationMs must be positive");
  }
  return OBJECT_FREEZE({
    ...runtime,
    resolveActionIntent:
      typeof candidate?.resolveActionIntent === "function"
        ? candidate.resolveActionIntent
        : null,
    attemptIdFactory:
      typeof candidate?.attemptIdFactory === "function"
        ? candidate.attemptIdFactory
        : ({ intent }) => promotionCommitAttemptId(intent.intent_id),
    leaseIdFactory:
      typeof candidate?.leaseIdFactory === "function"
        ? candidate.leaseIdFactory
        : ({ intent }) => promotionCommitLeaseId(intent.intent_id),
    passportRevisionArtifactIdFactory:
      typeof candidate?.passportRevisionArtifactIdFactory === "function"
        ? candidate.passportRevisionArtifactIdFactory
        : ({ passportId, revision }) =>
            promotionPassportRevisionArtifactId(passportId, revision),
  });
};

const validateDependencies = (dependencies) => {
  for (const method of [
    "putArtifact",
    "readArtifact",
    "readReceipt",
  ]) dependencyMethod(dependencies.artifactStore, method, "artifactStore");
  for (const method of [
    "readRevisionedRecord",
  ]) dependencyMethod(dependencies.stateStore, method, "stateStore");
  for (const method of [
    "readLease",
    "issueLease",
    "commitWithLeaseDeferredEvent",
    "inspectLeaseUse",
    "reconcileLeaseUseEvent",
  ]) dependencyMethod(dependencies.authority, method, "authority");
  for (const method of [
    "registerIntent",
    "beginAttempt",
    "recordReceipt",
    "inspect",
  ]) dependencyMethod(dependencies.effectCoordinator, method, "effectCoordinator");
  for (const method of [
    "appendWithinTransaction",
    "readVerifiedEvents",
  ]) dependencyMethod(dependencies.ledger, method, "ledger");
  if (typeof dependencies.clock !== "function") {
    fail("PROMOTION_COMMIT_DEPENDENCY_INVALID", "clock must be a function");
  }
};

const readActionIntent = (dependencies, runtime, request) => {
  let candidate;
  if (runtime.resolveActionIntent === null) {
    candidate = parseArtifactJson(
      dependencies.artifactStore,
      request.action_intent_id,
      "commit ActionIntent",
    );
  } else {
    try {
      candidate = runtime.resolveActionIntent(OBJECT_FREEZE({ ...request }));
    } catch (error) {
      fail(
        "PROMOTION_COMMIT_ACTION_INTENT_UNAVAILABLE",
        "the runtime could not resolve the commit ActionIntent",
        undefined,
        { cause: error },
      );
    }
  }
  const registered = dependencies.effectCoordinator.registerIntent(candidate).intent;
  for (const [field, expected] of [
    ["intent_id", request.action_intent_id],
    ["intent_hash", request.action_intent_hash],
    ["run_id", request.run_id],
    ["node_id", request.node_id],
    ["idempotency_key", request.idempotency_key],
    ["action_type", PROMOTION_OPERATION],
  ]) {
    if (registered[field] !== expected) {
      fail("PROMOTION_COMMIT_ACTION_INTENT_UNBOUND", `${field} does not match the lease request`);
    }
  }
  if (!registered.required_capabilities.includes(PROMOTION_CAPABILITY)) {
    fail(
      "PROMOTION_COMMIT_ACTION_INTENT_UNBOUND",
      `the ActionIntent does not require ${PROMOTION_CAPABILITY}`,
    );
  }
  return registered;
};

const ensureAttempt = (dependencies, runtime, intent) => {
  const attemptId = requireString(
    runtime.attemptIdFactory(OBJECT_FREEZE({ intent })),
    "runtime attempt ID",
  );
  const started = dependencies.effectCoordinator.beginAttempt({
    attempt_id: attemptId,
    intent_id: intent.intent_id,
    started_at: intent.created_at,
  });
  if (started.attempt?.attempt_id !== attemptId) {
    fail("PROMOTION_COMMIT_ATTEMPT_UNBOUND", "E02 returned another Attempt");
  }
  return started.attempt;
};

const issueCommitLease = (dependencies, runtime, intent) => {
  const leaseId = requireString(
    runtime.leaseIdFactory(OBJECT_FREEZE({ intent })),
    "runtime lease ID",
  );
  const resourceScopes = [promotionCommitResourceScope(intent.target_ref)];
  try {
    const existing = dependencies.authority.readLease(leaseId);
    if (
      existing.principal_id !== runtime.workerPrincipalId ||
      !sameCanonical(existing.capabilities, [PROMOTION_CAPABILITY]) ||
      !sameCanonical(existing.resource_scopes, resourceScopes) ||
      !sameCanonical(existing.approval_ids, intent.approval_record_ids)
    ) {
      fail(
        "PROMOTION_COMMIT_LEASE_UNBOUND",
        "the deterministic lease ID is already bound to another request",
      );
    }
    return existing;
  } catch (error) {
    if (error?.code !== "LEASE_NOT_FOUND") throw error;
  }
  const requestedAt = dependencies.clock();
  if (typeof requestedAt !== "string" || !Number.isFinite(Date.parse(requestedAt))) {
    fail("PROMOTION_COMMIT_DEPENDENCY_INVALID", "clock returned an invalid timestamp");
  }
  const expiresAt = new Date(
    Date.parse(requestedAt) + runtime.leaseDurationMs,
  ).toISOString();
  const command = {
    lease_id: leaseId,
    run_id: intent.run_id,
    principal_id: runtime.workerPrincipalId,
    capabilities: [PROMOTION_CAPABILITY],
    resource_scopes: resourceScopes,
    expires_at: expiresAt,
    approval_ids: intent.approval_record_ids,
  };
  let lease;
  try {
    lease = dependencies.authority.issueLease(runtime.authorityPrincipalId, command);
  } catch (error) {
    if (error?.code !== "CAPABILITY_EVENT_RECONCILIATION_REQUIRED") throw error;
    lease = dependencies.authority.issueLease(runtime.authorityPrincipalId, command);
  }
  return lease;
};

const resolvePriorPassport = (dependencies, runtime, invocation) => {
  if (invocation.expected_passport_revision < 1) {
    fail(
      "PROMOTION_COMMIT_PASSPORT_MISSING",
      "promotion requires a pre-existing attested Passport draft revision",
    );
  }
  const artifactId = requireString(
    runtime.passportRevisionArtifactIdFactory(OBJECT_FREEZE({
      passportId: invocation.passport_id,
      revision: invocation.expected_passport_revision,
    })),
    "prior Passport artifact ID",
  );
  const passport = parseArtifactJson(
    dependencies.artifactStore,
    artifactId,
    "prior HypothesisPassport revision",
  );
  if (
    passport.hypothesis_id !== invocation.passport_id ||
    passport.revision !== invocation.expected_passport_revision
  ) {
    fail(
      "PROMOTION_COMMIT_PASSPORT_UNBOUND",
      "the prior Passport artifact does not match the expected revision",
    );
  }
  return { artifactId, passport };
};

const stagePromotionArtifacts = (dependencies, runtime, invocation, lease) => {
  const decision = invocation.authorized_promotion_decision;
  const prior = resolvePriorPassport(dependencies, runtime, invocation);
  const committedPassportRevision = invocation.expected_passport_revision + 1;
  const passportRevisionId = requireString(
    runtime.passportRevisionArtifactIdFactory(OBJECT_FREEZE({
      passportId: invocation.passport_id,
      revision: committedPassportRevision,
    })),
    "committed Passport artifact ID",
  );
  const passport = {
    ...prior.passport,
    hypothesis_id: invocation.passport_id,
    revision: committedPassportRevision,
    promotion_level: decision.granted_level,
    run_id: invocation.run_id,
    attestation_id: decision.attestation_id,
  };
  const decisionBytes = canonicalBytes(decision);
  const passportBytes = canonicalBytes(passport);
  const decisionContentHash = sha256Bytes(decisionBytes);
  const passportHash = sha256Bytes(passportBytes);
  const createdAt = lease.issued_at;
  const decisionPut = dependencies.artifactStore.putArtifact(
    decisionBytes,
    artifactMetadata({
      artifactId: decision.decision_id,
      artifactType: "promotion_decision",
      actionIntentId: invocation.action_intent_id,
      createdAt,
      inputArtifactIds: [
        invocation.promotion_pack_artifact_set_id,
        ...decision.gate_decision_ids,
      ],
      receiptId: decision.artifact_receipt_ids[0],
      runtime,
      schemaRef: "schemas/promotion-decision.schema.json",
      validationCheck: "a05_g00_g13_authorization",
    }),
  );
  const passportPut = dependencies.artifactStore.putArtifact(
    passportBytes,
    artifactMetadata({
      artifactId: passportRevisionId,
      artifactType: "hypothesis_passport",
      actionIntentId: invocation.action_intent_id,
      createdAt,
      inputArtifactIds: [prior.artifactId, decision.decision_id],
      receiptId: decision.artifact_receipt_ids[1],
      runtime,
      schemaRef: "schemas/hypothesis-passport.schema.json",
      validationCheck: "promotion_successor_projection",
    }),
  );
  const artifactReceiptBindings = [
    receiptBinding(decisionPut.receipt),
    receiptBinding(passportPut.receipt),
  ];
  if (
    decisionPut.receipt.content_hash !== decisionContentHash ||
    passportPut.receipt.content_hash !== passportHash
  ) {
    fail(
      "PROMOTION_COMMIT_ARTIFACT_INTEGRITY_FAILED",
      "D03 receipt hashes do not resolve the staged bytes",
    );
  }
  const effectReceipt = sealEffectReceipt({
    receipt_id: decision.effect_receipt_id,
    intent_id: invocation.action_intent_id,
    run_id: invocation.run_id,
    external_operation_id: invocation.operation_id,
    status: "SUCCEEDED",
    result_artifact_ids: [decision.decision_id, passportRevisionId],
    error_artifact_ids: [],
    observed_state_hash: passportHash,
    idempotency_key: invocation.idempotency_key,
    started_at: dependencies.effectCoordinator.inspect(invocation.action_intent_id)
      .attempt.started_at,
    finished_at: createdAt,
    reconciliation_required: false,
  });
  return OBJECT_FREEZE({
    artifactReceiptBindings,
    decision,
    decisionContentHash,
    effectReceipt,
    passport,
    passportHash,
    passportRevisionId,
    priorPassportArtifactId: prior.artifactId,
  });
};

const commitPromotionTransaction = (
  dependencies,
  invocation,
  lease,
  staged,
) => dependencies.authority.commitWithLeaseDeferredEvent(
  {
    operation_id: invocation.operation_id,
    run_id: invocation.run_id,
    lease,
    principal_id: invocation.principal_id,
    capability: PROMOTION_CAPABILITY,
    resource_scopes: invocation.resource_scopes,
  },
  (store) => {
    const committedCandidateRevision = invocation.expected_candidate_revision + 1;
    const committedPassportRevision = invocation.expected_passport_revision + 1;
    const eventId = `EV-PROMOTION-${identityToken(
      invocation.operation_id,
      invocation.authorization_dispatch_hash,
    )}`;
    const candidateHead = {
      contract: CONTRACT,
      aggregate_id: invocation.candidate_id,
      revision: committedCandidateRevision,
      operation_id: invocation.operation_id,
      promotion_decision_id: staged.decision.decision_id,
      promotion_decision_hash: staged.decision.decision_hash,
      promotion_decision_content_hash: staged.decisionContentHash,
      promotion_level: staged.decision.granted_level,
      passport_revision_id: staged.passportRevisionId,
      passport_revision_hash: staged.passportHash,
    };
    const passportHead = {
      contract: CONTRACT,
      aggregate_id: invocation.passport_id,
      revision: committedPassportRevision,
      operation_id: invocation.operation_id,
      artifact_id: staged.passportRevisionId,
      content_hash: staged.passportHash,
      promotion_decision_id: staged.decision.decision_id,
    };
    advanceHead({
      store,
      recordType: PROMOTION_COMMIT_RECORD_TYPES.CANDIDATE_HEAD,
      recordId: invocation.candidate_id,
      expectedRevision: invocation.expected_candidate_revision,
      value: candidateHead,
      label: "candidate head",
    });
    advanceHead({
      store,
      recordType: PROMOTION_COMMIT_RECORD_TYPES.PASSPORT_HEAD,
      recordId: invocation.passport_id,
      expectedRevision: invocation.expected_passport_revision,
      value: passportHead,
      label: "Passport head",
    });
    const eventResult = dependencies.ledger.appendWithinTransaction(store, {
      event_id: eventId,
      run_id: invocation.run_id,
      event_type: "promotion.committed",
      aggregate_type: "hypothesis_candidate",
      aggregate_id: invocation.candidate_id,
      actor_id: invocation.principal_id,
      payload_artifact_id: staged.decision.decision_id,
      occurred_at: lease.issued_at,
      schema_version: "4.0.0",
    });
    return {
      contract: CONTRACT,
      operation_id: invocation.operation_id,
      request_hash: invocation.request_hash,
      port_binding_id: invocation.port_binding_id,
      port_binding_hash: invocation.port_binding_hash,
      authorization_dispatch_hash: invocation.authorization_dispatch_hash,
      capability_lease_id: lease.lease_id,
      fencing_token: lease.fencing_token,
      promotion_decision_id: staged.decision.decision_id,
      promotion_decision_hash: staged.decision.decision_hash,
      passport_revision_id: staged.passportRevisionId,
      passport_revision_hash: staged.passportHash,
      event_record: eventResult.event,
      effect_receipt: staged.effectReceipt,
      artifact_receipt_bindings: staged.artifactReceiptBindings,
      observed_candidate_revision: invocation.expected_candidate_revision,
      committed_candidate_revision: committedCandidateRevision,
      observed_passport_revision: invocation.expected_passport_revision,
      committed_passport_revision: committedPassportRevision,
    };
  },
  [
    PROMOTION_COMMIT_RECORD_TYPES.CANDIDATE_HEAD,
    PROMOTION_COMMIT_RECORD_TYPES.PASSPORT_HEAD,
    NOETIC_LEDGER_RECORD_TYPES.EVENT,
    NOETIC_LEDGER_RECORD_TYPES.RUN_STREAM,
  ],
);

const verifyStoredCommit = (leaseUse, identity) => {
  const stored = canonicalClone(leaseUse.result);
  if (stored.contract !== CONTRACT) {
    fail("PROMOTION_COMMIT_STATE_INTEGRITY_FAILED", "lease-use result has another contract");
  }
  for (const [field, expected] of [
    ["operation_id", identity.operation_id],
    ["request_hash", identity.request_hash],
    ["port_binding_id", identity.port_binding_id],
    ["port_binding_hash", identity.port_binding_hash],
    ["authorization_dispatch_hash", identity.authorization_dispatch_hash],
    ["capability_lease_id", identity.capability_lease_id],
    ["fencing_token", identity.fencing_token],
  ]) {
    if (stored[field] !== expected) {
      fail("PROMOTION_COMMIT_STATE_INTEGRITY_FAILED", `${field} changed in the lease-use result`);
    }
  }
  return stored;
};

const completeCommittedResult = (dependencies, identity, leaseUse, disposition) => {
  const stored = verifyStoredCommit(leaseUse, identity);
  dependencies.authority.reconcileLeaseUseEvent(identity.operation_id);
  for (const binding of stored.artifact_receipt_bindings) {
    const receipt = dependencies.artifactStore.readReceipt(binding.receipt_id);
    if (!sameCanonical(receiptBinding(receipt), binding)) {
      fail(
        "PROMOTION_COMMIT_ARTIFACT_INTEGRITY_FAILED",
        "D03 ArtifactReceipt differs from the lease-use result",
      );
    }
  }
  const event = dependencies.ledger.readVerifiedEvents(identity.run_id)
    .find((entry) => entry.event_id === stored.event_record.event_id);
  if (event === undefined || !sameCanonical(event, stored.event_record)) {
    fail(
      "PROMOTION_COMMIT_LEDGER_INTEGRITY_FAILED",
      "the promotion event does not resolve the lease-protected transaction",
    );
  }
  const receiptWrite = dependencies.effectCoordinator.recordReceipt({
    attempt_id: identity.attempt_id,
    receipt: stored.effect_receipt,
  });
  const outcome = receiptWrite.outcome ?? dependencies.effectCoordinator.inspect(
    identity.action_intent_id,
  );
  if (
    outcome.status !== "SUCCEEDED" ||
    outcome.receipt?.receipt_hash !== stored.effect_receipt.receipt_hash
  ) {
    fail(
      "PROMOTION_COMMIT_EFFECT_INTEGRITY_FAILED",
      "E02 did not resolve the committed promotion EffectReceipt",
    );
  }
  return sealResult({
    disposition,
    operation_id: identity.operation_id,
    request_hash: identity.request_hash,
    port_binding_id: identity.port_binding_id,
    port_binding_hash: identity.port_binding_hash,
    authorization_dispatch_hash: identity.authorization_dispatch_hash,
    capability_lease_id: stored.capability_lease_id,
    fencing_token: stored.fencing_token,
    lease_use_id: leaseUse.lease_use_id,
    lease_use_hash: leaseUse.lease_use_hash,
    promotion_decision_id: stored.promotion_decision_id,
    promotion_decision_hash: stored.promotion_decision_hash,
    passport_revision_id: stored.passport_revision_id,
    passport_revision_hash: stored.passport_revision_hash,
    event_record_id: stored.event_record.event_id,
    event_record_hash: stored.event_record.event_hash,
    effect_receipt_id: stored.effect_receipt.receipt_id,
    effect_receipt_hash: stored.effect_receipt.receipt_hash,
    artifact_receipt_bindings: stored.artifact_receipt_bindings,
    observed_candidate_revision: stored.observed_candidate_revision,
    committed_candidate_revision: stored.committed_candidate_revision,
    observed_passport_revision: stored.observed_passport_revision,
    committed_passport_revision: stored.committed_passport_revision,
  });
};

export const createPromotionCommitPort = (dependencies) => {
  validateDependencies(dependencies);
  const runtime = normalizeRuntime(dependencies.runtime);

  const acquireCommitLease = (candidate) => {
    const request = normalizeAcquireRequest(candidate);
    const intent = readActionIntent(dependencies, runtime, request);
    ensureAttempt(dependencies, runtime, intent);
    return issueCommitLease(dependencies, runtime, intent);
  };

  const commitPromotion = (candidate) => {
    const invocation = normalizeInvocation(candidate, { dispatch: true });
    const effectState = dependencies.effectCoordinator.inspect(invocation.action_intent_id);
    if (
      effectState.intent.intent_hash !== invocation.action_intent_hash ||
      effectState.attempt?.attempt_id !== invocation.attempt_id
    ) {
      fail(
        "PROMOTION_COMMIT_EFFECT_UNBOUND",
        "the dispatch does not resolve the registered ActionIntent and Attempt",
      );
    }
    const lease = dependencies.authority.readLease(invocation.capability_lease_id);
    if (
      lease.lease_hash !== invocation.capability_lease_hash ||
      lease.fencing_token !== invocation.fencing_token ||
      lease.principal_id !== invocation.principal_id ||
      !sameCanonical(lease.resource_scopes, invocation.resource_scopes) ||
      !lease.capabilities.includes(PROMOTION_CAPABILITY)
    ) {
      fail("PROMOTION_COMMIT_LEASE_UNBOUND", "the dispatch does not resolve the E03 lease");
    }
    const staged = stagePromotionArtifacts(dependencies, runtime, invocation, lease);
    let committed;
    try {
      committed = commitPromotionTransaction(dependencies, invocation, lease, staged);
    } catch (error) {
      let existing;
      try {
        existing = dependencies.authority.inspectLeaseUse(invocation.operation_id);
      } catch {
        return unknownResult(invocation);
      }
      if (existing === null) throw error;
      try {
        return completeCommittedResult(
          dependencies,
          invocation,
          existing,
          "EXISTING",
        );
      } catch {
        return unknownResult(invocation);
      }
    }
    try {
      return completeCommittedResult(
        dependencies,
        invocation,
        committed,
        committed.status,
      );
    } catch {
      return unknownResult(invocation);
    }
  };

  const reconcilePromotion = (candidate) => {
    const identity = normalizeInvocation(candidate, { dispatch: false });
    let leaseUse;
    try {
      leaseUse = dependencies.authority.inspectLeaseUse(identity.operation_id);
    } catch {
      return unknownResult(identity);
    }
    if (leaseUse === null) return unknownResult(identity);
    try {
      return completeCommittedResult(dependencies, identity, leaseUse, "EXISTING");
    } catch {
      return unknownResult(identity);
    }
  };

  return OBJECT_FREEZE({
    bindingId: PROMOTION_COMMIT_PORT_BINDING_ID,
    bindingHash: PROMOTION_COMMIT_PORT_BINDING_HASH,
    acquireCommitLease,
    commitPromotion,
    reconcilePromotion,
  });
};
