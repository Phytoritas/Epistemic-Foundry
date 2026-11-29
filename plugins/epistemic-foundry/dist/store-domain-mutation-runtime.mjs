import { createHash, randomUUID } from "node:crypto";

const SOURCE_TREE_MODULE = new URL(".", import.meta.url).pathname.endsWith("/src/");
const {
  sealActionIntent,
  sealEffectReceipt,
} = await import(SOURCE_TREE_MODULE
  ? "../../../packages/foundry-kernel/src/effects/effect-coordinator.mjs"
  : "./foundry-kernel/effects/effect-coordinator.mjs");
const { computeApprovalRecordHash } = await import(SOURCE_TREE_MODULE
  ? "../../../packages/foundry-kernel/src/capabilities/capability-authority.mjs"
  : "./foundry-kernel/capabilities/capability-authority.mjs");
const { validateConsentRecord } = await import(SOURCE_TREE_MODULE
  ? "../../../packages/foundry-kernel/src/memory/policy/index.mjs"
  : "./foundry-kernel/memory/policy/index.mjs");

const STATE_RECORD_TYPE = "plugin.mcp.domain-mutation.v1";
const TARGET_STATE_RECORD_TYPE = "plugin.mcp.domain-target.v1";
const APPROVAL_SCHEMA =
  "https://epistemic-foundry.local/schemas/approval-record.schema.json";
const CONSENT_SCHEMA =
  "https://epistemic-foundry.local/schemas/consent-record.schema.json";
const LEASE_SCHEMA =
  "https://epistemic-foundry.local/schemas/capability-lease.schema.json";
const INTENT_SCHEMA =
  "https://epistemic-foundry.local/schemas/action-intent.schema.json";
const RECEIPT_SCHEMA =
  "https://epistemic-foundry.local/schemas/effect-receipt.schema.json";
const HUMAN_APPROVAL_CLASSES = new Set(["HUMAN_REQUIRED", "CONSENT_REQUIRED"]);
const OWNER_HEARTBEAT_INTERVAL_MS = 30_000;
const OWNER_LEASE_MINUTES = 10;
const MAX_RECONCILE_GENERATION = 999_999;
const MEMORY_WRITE_PURPOSE = "foundry.memory.write";
const APPROVAL_TYPE_BY_TOOL = Object.freeze({
  "foundry.claim.promote": "release",
  "foundry.passport.publish": "release",
  "foundry.skill.activate": "capability",
  "foundry.validation.execute": "high_risk_validation",
});
const POLICY_BY_CAPABILITY = Object.freeze({
  "mcp.write.corpus": Object.freeze({ approvalClass: "POLICY_CONDITIONAL", riskClass: "medium" }),
  "mcp.write.memory": Object.freeze({ approvalClass: "CONSENT_REQUIRED", riskClass: "high" }),
  "mcp.write.parliament": Object.freeze({ approvalClass: "POLICY_CONDITIONAL", riskClass: "high" }),
  "mcp.write.passport": Object.freeze({ approvalClass: "HUMAN_REQUIRED", riskClass: "critical" }),
  "mcp.write.promotion": Object.freeze({ approvalClass: "HUMAN_REQUIRED", riskClass: "critical" }),
  "mcp.write.search": Object.freeze({ approvalClass: "POLICY_CONDITIONAL", riskClass: "medium" }),
  "mcp.write.skill": Object.freeze({ approvalClass: "HUMAN_REQUIRED", riskClass: "critical" }),
  "mcp.write.validation": Object.freeze({ approvalClass: "HUMAN_REQUIRED", riskClass: "critical" }),
});
const TARGET_ARGUMENT_BY_TOOL = Object.freeze({
  "foundry.claim.promote": "candidate_id",
  "foundry.parliament.execute": "subject_id",
  "foundry.passport.publish": "passport_id",
  "foundry.search.execute": "query_plan_id",
  "foundry.skill.activate": "skill_id",
  "foundry.validation.execute": "target_id",
});
const REVISION_ADVANCING_TOOLS = new Set([
  "foundry.claim.promote",
  "foundry.passport.publish",
]);
// These installed effects converge on deterministic D01/D03 identities (the
// search cache is rebuilt by atomic replacement). Only this closed set may be
// automatically re-executed to reconcile a prior UNKNOWN receipt.
const IDEMPOTENT_RECONCILIATION_TOOLS = new Set([
  "foundry.claim.promote",
  "foundry.corpus.register",
  "foundry.memory.write",
  "foundry.parliament.execute",
  "foundry.passport.publish",
  "foundry.search.execute",
  "foundry.skill.activate",
  "foundry.validation.execute",
]);

export class StoreDomainMutationRuntimeError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "StoreDomainMutationRuntimeError";
    this.code = code;
  }
}

const sha256 = (value) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;

// Longest diagnostic worth carrying. The executor's messages are authored
// constants, not user data, but a bound keeps an unexpected message from
// becoming an unbounded envelope field.
const MAX_FAILURE_REASON_LENGTH = 240;

/**
 * Render one pre-write failure as a caller-actionable reason.
 *
 * Only the typed code and the executor's own authored message are used. Stacks,
 * paths, causes and arbitrary error shapes are never included: the reason is
 * shown to a caller, and a filesystem path or an internal frame is neither
 * actionable nor safe to surface.
 */
const mutationFailureReason = (error) => {
  const code = typeof error?.code === "string" && error.code.length > 0 ? error.code : null;
  if (code === null) return null;
  const message = typeof error?.message === "string" ? error.message.trim() : "";
  // Several executor errors set `message` to the code itself, which would
  // render as "CODE: CODE".
  const detail = message.length === 0 || message === code ? null : message;
  const rendered = detail === null ? code : `${code}: ${detail}`;
  return rendered.length > MAX_FAILURE_REASON_LENGTH
    ? `${rendered.slice(0, MAX_FAILURE_REASON_LENGTH - 1)}…`
    : rendered;
};

/**
 * Report a pre-write failure reason without touching the mutation payload.
 *
 * The reason cannot ride on the payload at all. The T02 mutation schemas are
 * closed, the payload is persisted and hashed, and the T02 boundary's
 * `assertCanonicalJson` rejects a symbol field outright
 * (schema-validation.mjs:135-138) -- measured: attaching a non-enumerable
 * symbol made every mutation fail normalization, which the handler reports by
 * latching the whole runtime UNAVAILABLE.
 *
 * So it is delivered through the same callback channel the runtime already
 * uses for out-of-band reporting, and the payload is returned untouched.
 */
const reportFailureReason = (onFailureReason, reason) => {
  if (reason === null) return;
  try {
    onFailureReason(reason);
  } catch {
    // Diagnostic reporting must never change a truthful effect outcome.
  }
};

const canonicalJson = (value) => {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new StoreDomainMutationRuntimeError("INSTALLED_FORGE_MUTATION_INPUT_INVALID");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === undefined || typeof value !== "object") {
    throw new StoreDomainMutationRuntimeError("INSTALLED_FORGE_MUTATION_INPUT_INVALID");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new StoreDomainMutationRuntimeError("INSTALLED_FORGE_MUTATION_INPUT_INVALID");
  }
  return `{${Object.keys(value).sort().map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`,
  ).join(",")}}`;
};

const hashJson = (value) => sha256(Buffer.from(canonicalJson(value), "utf8"));

const identitySuffix = (qualifiedHash) => qualifiedHash.slice("sha256:".length);

const plusMinutes = (timestamp, minutes) =>
  new Date(Date.parse(timestamp) + minutes * 60_000).toISOString();

const leasePolicyHash = (capability) => sha256(
  Buffer.from(`PLUGIN_ALPHA_LOCAL_MCP_DOMAIN_V1\0${capability}`, "utf8"),
);

const artifactMetadata = ({
  artifactId,
  artifactType,
  createdAt,
  createdBy,
  inputArtifactIds = [],
  provenanceManifestId,
}) => ({
  artifactId,
  artifactType,
  confidentiality: "internal",
  createdAt,
  createdBy,
  encryption: {
    atRest: true,
    inTransit: true,
    keyRef: "local://epistemic-foundry/plugin-data",
  },
  inputArtifactIds,
  license: null,
  lineageEventIds: [],
  mediaType: "application/json",
  provenanceManifestId,
  retentionClass: "project",
});

const prepareJsonArtifact = (value, {
  artifactId,
  artifactType,
  createdAt,
  createdBy,
  createdByType,
  inputArtifactIds = [],
  receiptId,
  schemaRef,
  validate = true,
  validationCheck = "installed_domain_mutation_schema",
}) => {
  const bytes = Buffer.from(canonicalJson(value), "utf8");
  return Object.freeze({
    bytes,
    schemaRef,
    validate,
    metadata: {
      artifact: artifactMetadata({
        artifactId,
        artifactType,
        createdAt,
        createdBy,
        inputArtifactIds,
        provenanceManifestId: `PROV-${artifactId}`,
      }),
      receipt: {
        actionIntentId: null,
        createdAt,
        createdBy: { actorId: createdBy, actorType: createdByType },
        receiptId,
        schemaRef,
        validationResults: [{
          check: validationCheck,
          status: "PASS",
          details: schemaRef,
        }],
      },
    },
  });
};

const putPreparedJsonArtifacts = (
  store,
  prepared,
  validateDomainArtifact,
  validateDomainArtifacts,
) => {
  if (prepared.length === 0) return Object.freeze([]);
  const validationEntries = prepared.filter((entry) => entry.validate);
  if (validateDomainArtifacts !== null && validationEntries.length > 1) {
    const validated = validateDomainArtifacts(
      validationEntries.map(({ bytes, schemaRef }) => ({ bytes, schemaRef })),
    );
    if (validated !== validationEntries.length) {
      throw new StoreDomainMutationRuntimeError(
        "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
      );
    }
  } else if (validateDomainArtifact !== null) {
    for (const entry of validationEntries) {
      validateDomainArtifact(entry.schemaRef, entry.bytes);
    }
  }
  const requests = prepared.map(({ bytes, metadata }) => ({ bytes, metadata }));
  if (typeof store.putArtifacts === "function" && requests.length > 1) {
    return store.putArtifacts(requests);
  }
  return Object.freeze(
    requests.map(({ bytes, metadata }) => store.putArtifact(bytes, metadata)),
  );
};

const putJson = (store, value, {
  validateDomainArtifact = null,
  ...options
}) => putPreparedJsonArtifacts(
  store,
  [prepareJsonArtifact(value, options)],
  validateDomainArtifact,
  null,
)[0];

const readJsonArtifact = (store, artifactId, schemaRef, validateDomainArtifact) => {
  let manifest;
  try {
    manifest = store.readManifest(artifactId);
  } catch (error) {
    if (error?.code === "ARTIFACT_NOT_FOUND") return null;
    throw error;
  }
  const receipt = store.enumerateReceipts().find(
    (entry) => entry.artifact_id === artifactId && entry.schema_ref === schemaRef,
  );
  if (receipt === undefined) return null;
  const resolved = store.resolveReceipt(receipt.receipt_id);
  if (
    resolved.artifactId !== artifactId ||
    resolved.manifest.content_hash !== manifest.content_hash
  ) {
    throw new StoreDomainMutationRuntimeError("INSTALLED_FORGE_MUTATION_RUNTIME_INVALID");
  }
  return Object.freeze({
    receipt: resolved.receipt,
    value: validateDomainArtifact(schemaRef, resolved.bytes),
  });
};

const readCanonicalJsonArtifact = (store, artifactId, schemaRef) => {
  let manifest;
  try {
    manifest = store.readManifest(artifactId);
  } catch (error) {
    if (error?.code === "ARTIFACT_NOT_FOUND") return null;
    throw error;
  }
  const receipt = store.enumerateReceipts().find(
    (entry) => entry.artifact_id === artifactId && entry.schema_ref === schemaRef,
  );
  if (receipt === undefined) return null;
  const resolved = store.resolveReceipt(receipt.receipt_id);
  if (
    resolved.artifactId !== artifactId ||
    resolved.manifest.content_hash !== manifest.content_hash
  ) {
    throw new StoreDomainMutationRuntimeError(
      "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
    );
  }
  let value;
  try {
    value = JSON.parse(Buffer.from(resolved.bytes).toString("utf8"));
  } catch {
    throw new StoreDomainMutationRuntimeError(
      "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
    );
  }
  if (!Buffer.from(canonicalJson(value), "utf8").equals(resolved.bytes)) {
    throw new StoreDomainMutationRuntimeError(
      "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
    );
  }
  return Object.freeze({ receipt: resolved.receipt, value });
};

const approvalRecordHashMatches = (record) => {
  try {
    return record.record_hash === computeApprovalRecordHash(record);
  } catch {
    return false;
  }
};

const verifyApprovals = ({
  approvalClass,
  approvalIds,
  arguments: mutationArguments,
  capability,
  generatedAt,
  runId,
  store,
  targetRef,
  toolName,
  validateDomainArtifact,
  workspaceId,
}) => {
  if (!HUMAN_APPROVAL_CLASSES.has(approvalClass)) {
    return Object.freeze({ validUntil: null });
  }
  if (approvalIds.length === 0) {
    throw new StoreDomainMutationRuntimeError(
      "APPROVAL_REQUIRED",
      `${approvalClass} mutation requires a resolving approval record`,
    );
  }
  const evaluatedAt = Date.parse(generatedAt);
  if (!Number.isFinite(evaluatedAt)) {
    throw new StoreDomainMutationRuntimeError(
      "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
    );
  }
  const approvalType = APPROVAL_TYPE_BY_TOOL[toolName];
  if (approvalClass === "HUMAN_REQUIRED" && approvalType === undefined) {
    throw new StoreDomainMutationRuntimeError(
      "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
    );
  }
  let validUntil = null;
  const recordExpiry = (expiresAt) => {
    if (expiresAt === null) return;
    const parsed = Date.parse(expiresAt);
    if (!Number.isFinite(parsed) || parsed <= evaluatedAt) {
      throw new StoreDomainMutationRuntimeError("APPROVAL_DENIED");
    }
    validUntil = validUntil === null || parsed < validUntil ? parsed : validUntil;
  };
  for (const approvalId of approvalIds) {
    const schemaRef = approvalClass === "CONSENT_REQUIRED"
      ? CONSENT_SCHEMA
      : APPROVAL_SCHEMA;
    const binding = readJsonArtifact(
      store,
      approvalId,
      schemaRef,
      validateDomainArtifact,
    );
    if (binding === null) {
      throw new StoreDomainMutationRuntimeError("APPROVAL_INVALID");
    }
    let record = binding.value;
    if (approvalClass === "CONSENT_REQUIRED") {
      try {
        record = validateConsentRecord(record);
      } catch {
        throw new StoreDomainMutationRuntimeError("APPROVAL_INVALID");
      }
      if (
        binding.receipt.created_by.actor_type !== "human" ||
        binding.receipt.created_by.actor_id !== record.recorded_by ||
        record.consent_id !== approvalId ||
        record.subject_id !== targetRef ||
        record.workspace_id !== workspaceId ||
        record.decision !== "GRANTED" ||
        typeof record.granted_at !== "string" ||
        !record.purposes.includes(MEMORY_WRITE_PURPOSE) ||
        !record.data_classes.includes(mutationArguments.memory_class) ||
        !record.scopes.includes(mutationArguments.memory_class)
      ) {
        throw new StoreDomainMutationRuntimeError("APPROVAL_DENIED");
      }
      recordExpiry(record.expires_at);
      const baseTime = Date.parse(record.granted_at);
      const seen = new Set();
      for (const receipt of store.enumerateReceipts()) {
        if (
          receipt.schema_ref !== CONSENT_SCHEMA ||
          seen.has(receipt.artifact_id)
        ) {
          continue;
        }
        seen.add(receipt.artifact_id);
        const candidate = readJsonArtifact(
          store,
          receipt.artifact_id,
          CONSENT_SCHEMA,
          validateDomainArtifact,
        );
        if (candidate === null) continue;
        const current = candidate.value;
        const effectiveAt = Date.parse(
          current.revoked_at ?? current.granted_at ?? "",
        );
        if (
          current.subject_id === record.subject_id &&
          current.workspace_id === record.workspace_id &&
          current.recorded_by === record.recorded_by &&
          current.decision !== "GRANTED" &&
          Number.isFinite(effectiveAt) &&
          effectiveAt >= baseTime
        ) {
          throw new StoreDomainMutationRuntimeError("APPROVAL_DENIED");
        }
      }
    } else if (
      !approvalRecordHashMatches(record) ||
      binding.receipt.created_by.actor_type !== "human" ||
      binding.receipt.created_by.actor_id !== record.authority_id ||
      record.approval_id !== approvalId ||
      record.run_id !== runId ||
      record.subject_id !== targetRef ||
      record.approval_type !== approvalType ||
      record.decision !== "APPROVE" ||
      record.evidence_artifact_ids.length === 0 ||
      !record.conditions.includes(`tool:${toolName}`) ||
      !record.conditions.includes(`capability:${capability}`) ||
      !record.conditions.includes(`target:${targetRef}`)
    ) {
      throw new StoreDomainMutationRuntimeError("APPROVAL_DENIED");
    } else {
      recordExpiry(record.expires_at);
      const baseTime = Date.parse(record.issued_at);
      const seen = new Set();
      for (const receipt of store.enumerateReceipts()) {
        if (
          receipt.schema_ref !== APPROVAL_SCHEMA ||
          seen.has(receipt.artifact_id)
        ) {
          continue;
        }
        seen.add(receipt.artifact_id);
        const candidate = readJsonArtifact(
          store,
          receipt.artifact_id,
          APPROVAL_SCHEMA,
          validateDomainArtifact,
        );
        if (candidate === null) continue;
        const current = candidate.value;
        const effectiveAt = Date.parse(current.issued_at);
        if (
          current.subject_id === record.subject_id &&
          current.approval_type === record.approval_type &&
          current.authority_id === record.authority_id &&
          current.run_id === record.run_id &&
          current.decision !== "APPROVE" &&
          Number.isFinite(effectiveAt) &&
          effectiveAt >= baseTime
        ) {
          throw new StoreDomainMutationRuntimeError("APPROVAL_DENIED");
        }
      }
    }
  }
  return Object.freeze({ validUntil });
};

const leaseFor = ({
  approvalIds,
  approvalValidUntil,
  capability,
  fencingToken,
  generatedAt,
  leaseId,
  principal,
  targetRef,
  workspaceId,
}) => {
  const requestedExpiry = Date.parse(plusMinutes(generatedAt, 5));
  const expiresAt = new Date(
    approvalValidUntil === null
      ? requestedExpiry
      : Math.min(requestedExpiry, approvalValidUntil),
  ).toISOString();
  const value = {
    lease_id: leaseId,
    principal_id: principal.principal_id,
    principal_type: principal.principal_type,
    capabilities: [capability],
    resource_scopes: [`workspace:${workspaceId}:target:${targetRef}`],
    issued_at: generatedAt,
    expires_at: expiresAt,
    fencing_token: fencingToken,
    policy_hash: leasePolicyHash(capability),
    approval_ids: [...approvalIds],
    revoked: false,
    revocation_reason: null,
  };
  return { ...value, lease_hash: hashJson(value) };
};

const requireUsableLease = ({
  approvalIds,
  approvalValidUntil,
  capability,
  fencingToken,
  generatedAt,
  lease,
  leaseId,
  principal,
  targetRef,
  workspaceId,
}) => {
  const evaluatedAt = Date.parse(generatedAt);
  const issuedAt = Date.parse(lease?.issued_at ?? "");
  const expiresAt = Date.parse(lease?.expires_at ?? "");
  const leaseMaterial = lease !== null && typeof lease === "object"
    ? Object.fromEntries(
        Object.entries(lease).filter(([key]) => key !== "lease_hash"),
      )
    : null;
  if (
    lease?.lease_id !== leaseId ||
    lease?.principal_id !== principal.principal_id ||
    lease?.principal_type !== principal.principal_type ||
    lease?.revoked !== false ||
    lease?.fencing_token !== fencingToken ||
    !Array.isArray(lease?.capabilities) ||
    lease.capabilities.length !== 1 ||
    lease.capabilities[0] !== capability ||
    lease.policy_hash !== leasePolicyHash(capability) ||
    !Array.isArray(lease?.resource_scopes) ||
    lease.resource_scopes.length !== 1 ||
    lease.resource_scopes[0] !== `workspace:${workspaceId}:target:${targetRef}` ||
    !Array.isArray(lease?.approval_ids) ||
    canonicalJson(lease.approval_ids) !== canonicalJson(approvalIds) ||
    leaseMaterial === null ||
    lease.lease_hash !== hashJson(leaseMaterial) ||
    !Number.isFinite(evaluatedAt) ||
    !Number.isFinite(issuedAt) ||
    !Number.isFinite(expiresAt) ||
    issuedAt > evaluatedAt ||
    expiresAt <= issuedAt ||
    expiresAt <= evaluatedAt ||
    (approvalValidUntil !== null && expiresAt > approvalValidUntil)
  ) {
    throw new StoreDomainMutationRuntimeError(
      // The approvals already verified; what failed is the lease itself. The
      // canonical service raises LEASE_INVALID for a lease whose scope,
      // capability, approval binding or validity window no longer holds
      // (src/epistemic_foundry/application/mcp_mutating/service.py), and
      // docs/t02_mutating_tool_architecture.md projects both onto UNAUTHORIZED
      // while keeping them distinct through the closed subcode. Reporting a
      // lease fault as APPROVAL_DENIED told the caller to fix its approval
      // records when no approval record was at fault.
      "LEASE_INVALID",
      "the capability lease is expired, revoked, or no longer bound to this effect",
    );
  }
  return lease;
};

const payloadFor = ({
  dryRun,
  effectStatus,
  expectedRevision,
  identities,
  newRevision,
  observedRevision,
  preview,
}) => ({
  mutation: {
    action_intent_id: identities.intentId,
    capability_lease_id: identities.leaseId,
    effect_receipt_id: identities.receiptId,
    dry_run: dryRun,
    effect_status: effectStatus,
    committed: effectStatus === "SUCCEEDED"
      ? true
      : effectStatus === "UNKNOWN"
        ? null
        : false,
    expected_revision: expectedRevision,
    observed_revision: observedRevision,
    new_revision: effectStatus === "SUCCEEDED" ? newRevision : null,
    reconciliation_required: effectStatus === "UNKNOWN",
  },
  preview: preview ?? null,
});

const identitiesFor = (
  workspaceId,
  toolName,
  idempotencyKey,
  reconcileGeneration = 0,
) => {
  if (
    !Number.isSafeInteger(reconcileGeneration) ||
    reconcileGeneration < 0 ||
    reconcileGeneration > MAX_RECONCILE_GENERATION
  ) {
    throw new StoreDomainMutationRuntimeError(
      "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
    );
  }
  const digest = identitySuffix(sha256(
    Buffer.from(`${workspaceId}\0${toolName}\0${idempotencyKey}`, "utf8"),
  ));
  const suffix = reconcileGeneration === 0 ? "" : `-R${reconcileGeneration}`;
  return Object.freeze({
    argumentsId: `ARGS-MCP-${digest.slice(0, 40)}`,
    attemptId: `ATTEMPT-MCP-${digest.slice(0, 40)}`,
    intentId: `INTENT-MCP-${digest.slice(0, 40)}`,
    leaseId: `LEASE-MCP-${digest.slice(0, 40)}${suffix}`,
    receiptId: `RECEIPT-MCP-${digest.slice(0, 40)}${suffix}`,
    stateId: `MCPMUT-${digest}`,
  });
};

const targetStateIdFor = (workspaceId, toolName, targetRef) =>
  `MCPTARGET-${identitySuffix(sha256(Buffer.from(
    `${workspaceId}\0${toolName}\0${targetRef}`,
    "utf8",
  )))}`;

const targetStateValue = ({
  activeAttemptId,
  currentRevision,
  fencingToken,
  initialized,
  lastEffectReceiptId,
  lastResultArtifactIds,
  proposedRevision,
  targetRef,
  toolName,
  updatedAt,
}) => ({
  active_attempt_id: activeAttemptId,
  current_revision: currentRevision,
  fencing_token: fencingToken,
  initialized,
  last_effect_receipt_id: lastEffectReceiptId,
  last_result_artifact_ids: lastResultArtifactIds,
  proposed_revision: proposedRevision,
  target_ref: targetRef,
  tool_name: toolName,
  updated_at: updatedAt,
});

const requireTargetState = (record, toolName, targetRef) => {
  const value = record?.value;
  if (
    value === null ||
    typeof value !== "object" ||
    value.tool_name !== toolName ||
    value.target_ref !== targetRef ||
    typeof value.initialized !== "boolean" ||
    !Number.isSafeInteger(value.fencing_token) ||
    value.fencing_token < 0 ||
    (value.active_attempt_id !== null &&
      typeof value.active_attempt_id !== "string") ||
    (value.current_revision !== null &&
      typeof value.current_revision !== "string")
  ) {
    throw new StoreDomainMutationRuntimeError(
      "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
    );
  }
  return value;
};

const acquireTargetFence = ({
  args,
  generatedAt,
  identities,
  stateStore,
  toolName,
}) => {
  const recordId = targetStateIdFor(args.workspace_id, toolName, args.target_ref);
  let record = stateStore.readRevisionedRecord(TARGET_STATE_RECORD_TYPE, recordId);
  if (record === null) {
    record = stateStore.createRevisionedRecord({
      recordType: TARGET_STATE_RECORD_TYPE,
      recordId,
      value: targetStateValue({
        activeAttemptId: null,
        currentRevision: null,
        fencingToken: 0,
        initialized: false,
        lastEffectReceiptId: null,
        lastResultArtifactIds: [],
        proposedRevision: null,
        targetRef: args.target_ref,
        toolName,
        updatedAt: generatedAt,
      }),
    });
  }
  const value = requireTargetState(record, toolName, args.target_ref);
  if (
    value.active_attempt_id !== null &&
    value.active_attempt_id !== identities.attemptId
  ) {
    throw new StoreDomainMutationRuntimeError(
      "DOMAIN_EFFECT_RECONCILING",
      "another mutation still owns the target fence",
    );
  }
  if (value.initialized && value.current_revision !== args.expected_revision) {
    throw new StoreDomainMutationRuntimeError(
      "INSTALLED_FORGE_MUTATION_REVISION_CONFLICT",
    );
  }
  if (value.active_attempt_id === identities.attemptId) {
    return Object.freeze({
      currentRevision: record.revision,
      fencingToken: value.fencing_token,
      priorValue: value,
      recordId,
    });
  }
  if (value.fencing_token === Number.MAX_SAFE_INTEGER) {
    throw new StoreDomainMutationRuntimeError(
      "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
    );
  }
  const fencingToken = value.fencing_token + 1;
  const acquired = stateStore.compareAndSwapRevision({
    recordType: TARGET_STATE_RECORD_TYPE,
    recordId,
    expectedRevision: record.revision,
    value: targetStateValue({
      activeAttemptId: identities.attemptId,
      currentRevision: value.current_revision,
      fencingToken,
      initialized: value.initialized,
      lastEffectReceiptId: value.last_effect_receipt_id,
      lastResultArtifactIds: value.last_result_artifact_ids,
      proposedRevision: args.expected_revision,
      targetRef: args.target_ref,
      toolName,
      updatedAt: generatedAt,
    }),
  });
  if (!acquired.ok) {
    throw new StoreDomainMutationRuntimeError("DOMAIN_EFFECT_RECONCILING");
  }
  return Object.freeze({
    currentRevision: acquired.currentRevision,
    fencingToken,
    priorValue: value,
    recordId,
  });
};

const settleTargetFence = ({
  effectStatus,
  expectedRevision,
  execution,
  generatedAt,
  identities,
  stateStore,
  targetFence,
  targetRef,
  toolName,
}) => {
  if (effectStatus === "UNKNOWN") return;
  const succeeded = effectStatus === "SUCCEEDED";
  const effectRevision = execution.newRevision;
  if (
    succeeded &&
    (typeof effectRevision !== "string" || effectRevision.length === 0)
  ) {
    throw new StoreDomainMutationRuntimeError(
      "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
    );
  }
  const nextRevision = succeeded
    ? REVISION_ADVANCING_TOOLS.has(toolName)
      ? effectRevision
      : expectedRevision
    : targetFence.priorValue.current_revision;
  const settled = stateStore.compareAndSwapRevision({
    recordType: TARGET_STATE_RECORD_TYPE,
    recordId: targetFence.recordId,
    expectedRevision: targetFence.currentRevision,
    value: targetStateValue({
      activeAttemptId: null,
      currentRevision: nextRevision,
      fencingToken: targetFence.fencingToken,
      initialized: succeeded || targetFence.priorValue.initialized,
      lastEffectReceiptId: identities.receiptId,
      lastResultArtifactIds: execution.resultArtifactIds ?? [],
      proposedRevision: null,
      targetRef,
      toolName,
      updatedAt: generatedAt,
    }),
  });
  if (!settled.ok) {
    throw new StoreDomainMutationRuntimeError(
      "EFFECT_RECONCILIATION_REQUIRED",
    );
  }
};

const releasePreparingTargetFence = ({
  generatedAt,
  identities,
  stateStore,
  targetFence,
  targetRef,
  toolName,
}) => {
  if (targetFence === null) return;
  const current = stateStore.readRevisionedRecord(
    TARGET_STATE_RECORD_TYPE,
    targetFence.recordId,
  );
  if (current === null || current.revision !== targetFence.currentRevision) return;
  const value = requireTargetState(current, toolName, targetRef);
  if (
    value.active_attempt_id !== identities.attemptId ||
    value.fencing_token !== targetFence.fencingToken
  ) {
    return;
  }
  stateStore.compareAndSwapRevision({
    recordType: TARGET_STATE_RECORD_TYPE,
    recordId: targetFence.recordId,
    expectedRevision: current.revision,
    value: targetStateValue({
      activeAttemptId: null,
      currentRevision: targetFence.priorValue.current_revision,
      fencingToken: targetFence.fencingToken,
      initialized: targetFence.priorValue.initialized,
      lastEffectReceiptId: targetFence.priorValue.last_effect_receipt_id,
      lastResultArtifactIds: targetFence.priorValue.last_result_artifact_ids,
      proposedRevision: null,
      targetRef,
      toolName,
      updatedAt: generatedAt,
    }),
  });
};

const stateValue = ({
  fingerprint,
  ownerExpiresAt = null,
  ownerHeartbeatAt = null,
  ownerId = null,
  outcome = null,
  payload,
  reconcileGeneration = 0,
  requestId,
  startedAt,
  state,
  toolName,
  unknownReceiptIds = [],
}) => ({
  fingerprint,
  owner_expires_at: ownerExpiresAt,
  owner_heartbeat_at: ownerHeartbeatAt,
  owner_id: ownerId,
  outcome,
  payload,
  reconcile_generation: reconcileGeneration,
  request_id: requestId,
  started_at: startedAt,
  state,
  tool_name: toolName,
  unknown_receipt_ids: [...unknownReceiptIds],
});

const receiptForOutcome = ({ context, identities, outcome, startedAt }) => {
  const finishedAt = new Date().toISOString();
  return sealEffectReceipt({
    receipt_id: identities.receiptId,
    intent_id: identities.intentId,
    run_id: context.requestId,
    external_operation_id: context.validatedArguments.dry_run
      ? "urn:epistemic-foundry:non-effect:dry-run"
      : `urn:epistemic-foundry:mcp:${identities.attemptId}`,
    status: outcome.effectStatus,
    result_artifact_ids: outcome.resultArtifactIds,
    error_artifact_ids: outcome.errorArtifactIds,
    observed_state_hash: hashJson({
      result_artifact_ids: outcome.resultArtifactIds,
      status: outcome.effectStatus,
    }),
    idempotency_key: context.validatedArguments.idempotency_key,
    started_at: startedAt,
    finished_at: Date.parse(finishedAt) < Date.parse(startedAt)
      ? startedAt
      : finishedAt,
    reconciliation_required: outcome.effectStatus === "UNKNOWN",
  });
};

const ownerExpiry = (generatedAt) =>
  plusMinutes(generatedAt, OWNER_LEASE_MINUTES);

const ownerIsLive = (state, generatedAt) => {
  if (
    typeof state?.owner_id !== "string" ||
    state.owner_id.length === 0 ||
    typeof state.owner_expires_at !== "string"
  ) {
    return false;
  }
  const expiresAt = Date.parse(state.owner_expires_at);
  const evaluatedAt = Date.parse(generatedAt);
  return Number.isFinite(expiresAt) &&
    Number.isFinite(evaluatedAt) &&
    expiresAt > evaluatedAt;
};

const ownedStateValue = (state, ownerId, generatedAt) =>
  stateValue({
    fingerprint: state.fingerprint,
    ownerExpiresAt: ownerExpiry(generatedAt),
    ownerHeartbeatAt: generatedAt,
    ownerId,
    outcome: state.outcome ?? null,
    payload: state.payload ?? null,
    reconcileGeneration: state.reconcile_generation ?? 0,
    requestId: state.request_id,
    startedAt: state.started_at,
    state: state.state,
    toolName: state.tool_name,
    unknownReceiptIds: state.unknown_receipt_ids ?? [],
  });

export function createStoreDomainMutationRuntime({
  executeOperation,
  onCloseFailure = () => {},
  onFailureReason = () => {},
  onRuntimeFailure = () => {},
  openDomainStore,
  validateDomainArtifact,
  validateDomainArtifacts = null,
}) {
  if (
    typeof executeOperation !== "function" ||
    typeof onCloseFailure !== "function" ||
    typeof onFailureReason !== "function" ||
    typeof onRuntimeFailure !== "function" ||
    typeof openDomainStore !== "function" ||
    typeof validateDomainArtifact !== "function" ||
    (validateDomainArtifacts !== null && typeof validateDomainArtifacts !== "function")
  ) {
    throw new TypeError("domain mutation runtime dependencies are invalid");
  }

  const activeAttempts = new Set();
  const runtimeOwnerId = `MCPDOMAIN-${process.pid}-${randomUUID()}`;

  return Object.freeze({
    async execute(toolName, context, spec) {
      const args = context.validatedArguments;
      const capability = spec.annotations.capability;
      const policy = POLICY_BY_CAPABILITY[capability];
      if (policy === undefined) {
        throw new StoreDomainMutationRuntimeError("INSTALLED_FORGE_MUTATION_RUNTIME_INVALID");
      }
      const handlerOperation = `mutate_${toolName.split(".").slice(1).join("_")}`;
      if (
        args.approval_record_ids.some(
          (approvalId) => typeof approvalId !== "string" || approvalId.length < 3,
        )
      ) {
        throw new StoreDomainMutationRuntimeError(
          "INSTALLED_FORGE_MUTATION_INPUT_INVALID",
          "approval record identities must satisfy the stored artifact ID contract",
        );
      }
      const targetArgument = TARGET_ARGUMENT_BY_TOOL[toolName];
      if (
        targetArgument !== undefined &&
        args.arguments[targetArgument] !== args.target_ref
      ) {
        throw new StoreDomainMutationRuntimeError(
          "INSTALLED_FORGE_MUTATION_INPUT_INVALID",
          "target_ref does not match the operation target",
        );
      }
      const baseIdentities = identitiesFor(
        args.workspace_id,
        toolName,
        args.idempotency_key,
      );
      let identities = baseIdentities;
      let reconcileGeneration = 0;
      let unknownReceiptIds = [];
      const effectArguments = Object.fromEntries(
        Object.entries(args).filter(([key]) => key !== "approval_record_ids"),
      );
      const fingerprint = hashJson({
        principal: context.auth,
        tool_name: toolName,
        // Approval artifacts authorize an already-defined effect. They are not
        // part of its semantic identity, so a caller may retry the same key
        // with resolving approval after APPROVAL_REQUIRED.
        validated_arguments: effectArguments,
      });
      let opened = null;
      let ownsActiveAttempt = false;
      let ownerHeartbeatTimer = null;
      let targetFence = null;
      try {
        opened = openDomainStore(args.workspace_id);
        const { artifactStore, stateStore } = opened.runtime;
        let prior = stateStore.readRevisionedRecord(
          STATE_RECORD_TYPE,
          baseIdentities.stateId,
        );
        if (prior !== null) {
          if (prior.value.fingerprint !== fingerprint || prior.value.tool_name !== toolName) {
            throw new StoreDomainMutationRuntimeError("IDEMPOTENCY_KEY_REUSED");
          }
          if (prior.value.state === "COMPLETE" && prior.value.payload !== null) {
            return prior.value.payload;
          }
          if (!new Set(["PREPARING", "PENDING"]).has(prior.value.state)) {
            throw new StoreDomainMutationRuntimeError("INSTALLED_FORGE_MUTATION_RUNTIME_INVALID");
          }
        } else {
          prior = stateStore.createRevisionedRecord({
            recordType: STATE_RECORD_TYPE,
            recordId: identities.stateId,
            value: stateValue({
              fingerprint,
              ownerExpiresAt: ownerExpiry(context.generatedAt),
              ownerHeartbeatAt: context.generatedAt,
              ownerId: runtimeOwnerId,
              outcome: null,
              payload: null,
              requestId: context.requestId,
              reconcileGeneration: 0,
              startedAt: context.generatedAt,
              state: "PREPARING",
              toolName,
              unknownReceiptIds: [],
            }),
          });
        }

        if (activeAttempts.has(identities.stateId)) {
          throw new StoreDomainMutationRuntimeError(
            "DOMAIN_EFFECT_RECONCILING",
            "the same idempotent domain effect is still running",
          );
        }
        if (
          prior.value.owner_id !== runtimeOwnerId &&
          ownerIsLive(prior.value, context.generatedAt)
        ) {
          throw new StoreDomainMutationRuntimeError(
            "DOMAIN_EFFECT_RECONCILING",
            "another MCP process still owns this idempotent domain effect",
          );
        }
        if (prior.value.owner_id !== runtimeOwnerId) {
          const claimed = stateStore.compareAndSwapRevision({
            recordType: STATE_RECORD_TYPE,
            recordId: identities.stateId,
            expectedRevision: prior.revision,
            value: ownedStateValue(prior.value, runtimeOwnerId, context.generatedAt),
          });
          if (!claimed.ok) {
            throw new StoreDomainMutationRuntimeError(
              "DOMAIN_EFFECT_RECONCILING",
            );
          }
          prior = stateStore.readRevisionedRecord(
            STATE_RECORD_TYPE,
            identities.stateId,
          );
          if (
            prior === null ||
            prior.revision !== claimed.currentRevision ||
            prior.value.owner_id !== runtimeOwnerId
          ) {
            throw new StoreDomainMutationRuntimeError(
              "DOMAIN_EFFECT_RECONCILING",
            );
          }
        }

        reconcileGeneration = prior.value.reconcile_generation ?? 0;
        unknownReceiptIds = prior.value.unknown_receipt_ids ?? [];
        if (
          !Number.isSafeInteger(reconcileGeneration) ||
          reconcileGeneration < 0 ||
          reconcileGeneration > MAX_RECONCILE_GENERATION ||
          !Array.isArray(unknownReceiptIds) ||
          unknownReceiptIds.some(
            (receiptId) => typeof receiptId !== "string" || receiptId.length === 0,
          )
        ) {
          throw new StoreDomainMutationRuntimeError(
            "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
          );
        }
        unknownReceiptIds = [...new Set(unknownReceiptIds)];
        if (
          unknownReceiptIds.length > reconcileGeneration + 1 ||
          unknownReceiptIds.some(
            (receiptId, generation) => receiptId !== identitiesFor(
              args.workspace_id,
              toolName,
              args.idempotency_key,
              generation,
            ).receiptId,
          )
        ) {
          throw new StoreDomainMutationRuntimeError(
            "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
          );
        }
        identities = identitiesFor(
          args.workspace_id,
          toolName,
          args.idempotency_key,
          reconcileGeneration,
        );

        const startedAt = typeof prior.value.started_at === "string"
          ? prior.value.started_at
          : context.generatedAt;
        const stableRequestId = typeof prior.value.request_id === "string"
          ? prior.value.request_id
          : context.requestId;
        const operationContext = Object.freeze({
          ...context,
          generatedAt: startedAt,
          requestId: stableRequestId,
        });
        if (prior.value.state === "PENDING") {
          const storedReceipt = readJsonArtifact(
            artifactStore,
            identities.receiptId,
            RECEIPT_SCHEMA,
            validateDomainArtifact,
          );
          const storedPayload = prior.value.payload ?? null;
          const storedOutcome = prior.value.outcome ?? null;
          if (storedReceipt !== null) {
            if (
              storedPayload === null ||
              storedOutcome === null ||
              storedReceipt.value.status !== storedOutcome.effectStatus
            ) {
              throw new StoreDomainMutationRuntimeError(
                "EFFECT_RECONCILIATION_REQUIRED",
              );
            }
            if (storedOutcome.effectStatus !== "UNKNOWN") {
              const recovered = stateStore.compareAndSwapRevision({
                recordType: STATE_RECORD_TYPE,
                recordId: identities.stateId,
                expectedRevision: prior.revision,
                value: stateValue({
                  fingerprint,
                  outcome: storedOutcome,
                  payload: storedPayload,
                  reconcileGeneration,
                  requestId: operationContext.requestId,
                  startedAt: operationContext.generatedAt,
                  state: "COMPLETE",
                  toolName,
                  unknownReceiptIds,
                }),
              });
              if (!recovered.ok) {
                throw new StoreDomainMutationRuntimeError(
                  "DOMAIN_EFFECT_RECONCILING",
                );
              }
              return storedPayload;
            }
            if (!IDEMPOTENT_RECONCILIATION_TOOLS.has(toolName)) {
              throw new StoreDomainMutationRuntimeError(
                "EFFECT_RECONCILIATION_REQUIRED",
                "automatic reconciliation is not allowed for this effect",
              );
            }
            if (!unknownReceiptIds.includes(identities.receiptId)) {
              unknownReceiptIds.push(identities.receiptId);
            }
            if (reconcileGeneration === MAX_RECONCILE_GENERATION) {
              throw new StoreDomainMutationRuntimeError(
                "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
              );
            }
            reconcileGeneration += 1;
            const advanced = stateStore.compareAndSwapRevision({
              recordType: STATE_RECORD_TYPE,
              recordId: identities.stateId,
              expectedRevision: prior.revision,
              value: stateValue({
                fingerprint,
                ownerExpiresAt: ownerExpiry(context.generatedAt),
                ownerHeartbeatAt: context.generatedAt,
                ownerId: runtimeOwnerId,
                outcome: storedOutcome,
                payload: storedPayload,
                reconcileGeneration,
                requestId: operationContext.requestId,
                startedAt: operationContext.generatedAt,
                state: "PREPARING",
                toolName,
                unknownReceiptIds,
              }),
            });
            if (!advanced.ok) {
              throw new StoreDomainMutationRuntimeError(
                "DOMAIN_EFFECT_RECONCILING",
              );
            }
            prior = stateStore.readRevisionedRecord(
              STATE_RECORD_TYPE,
              identities.stateId,
            );
            if (
              prior === null ||
              prior.revision !== advanced.currentRevision ||
              prior.value.owner_id !== runtimeOwnerId ||
              prior.value.reconcile_generation !== reconcileGeneration
            ) {
              throw new StoreDomainMutationRuntimeError(
                "DOMAIN_EFFECT_RECONCILING",
              );
            }
            identities = identitiesFor(
              args.workspace_id,
              toolName,
              args.idempotency_key,
              reconcileGeneration,
            );
          } else {
            const priorUnknownReceiptIds = unknownReceiptIds.filter(
              (receiptId) => receiptId !== identities.receiptId,
            );
            const outcome = storedOutcome ?? {
              effectStatus: "UNKNOWN",
              resultArtifactIds: [],
              errorArtifactIds: [],
            };
            const payload = storedPayload ?? payloadFor({
              dryRun: args.dry_run,
              effectStatus: "UNKNOWN",
              expectedRevision: args.expected_revision,
              identities,
              newRevision: null,
              observedRevision: args.expected_revision,
              preview: null,
            });
            const recoveredUnknownReceiptIds = outcome.effectStatus === "UNKNOWN"
              ? [...new Set([...priorUnknownReceiptIds, identities.receiptId])]
              : priorUnknownReceiptIds;
            let stateRevision = prior.revision;
            if (storedPayload === null || storedOutcome === null) {
              const reconciled = stateStore.compareAndSwapRevision({
                recordType: STATE_RECORD_TYPE,
                recordId: identities.stateId,
                expectedRevision: prior.revision,
                value: stateValue({
                  fingerprint,
                  outcome,
                  payload,
                  reconcileGeneration,
                  requestId: operationContext.requestId,
                  startedAt: operationContext.generatedAt,
                  state: "PENDING",
                  toolName,
                  unknownReceiptIds: recoveredUnknownReceiptIds,
                }),
              });
              if (!reconciled.ok) {
                throw new StoreDomainMutationRuntimeError(
                  "DOMAIN_EFFECT_RECONCILING",
                );
              }
              stateRevision = reconciled.currentRevision;
            }
            putJson(artifactStore, receiptForOutcome({
              context: operationContext,
              identities,
              outcome,
              startedAt,
            }), {
              artifactId: identities.receiptId,
              artifactType: "effect-receipt",
              createdAt: startedAt,
              createdBy: operationContext.auth.principal_id,
              createdByType: operationContext.auth.principal_type,
              inputArtifactIds: [
                identities.intentId,
                identities.leaseId,
                ...priorUnknownReceiptIds,
                ...outcome.resultArtifactIds,
              ],
              receiptId: `AR-${identities.receiptId}`,
              schemaRef: RECEIPT_SCHEMA,
              validateDomainArtifact,
            });
            const recovered = stateStore.compareAndSwapRevision({
              recordType: STATE_RECORD_TYPE,
              recordId: identities.stateId,
              expectedRevision: stateRevision,
              value: stateValue({
                fingerprint,
                outcome,
                payload,
                reconcileGeneration,
                requestId: operationContext.requestId,
                startedAt: operationContext.generatedAt,
                state: outcome.effectStatus === "UNKNOWN" ? "PENDING" : "COMPLETE",
                toolName,
                unknownReceiptIds: recoveredUnknownReceiptIds,
              }),
            });
            if (!recovered.ok) {
              throw new StoreDomainMutationRuntimeError(
                "DOMAIN_EFFECT_RECONCILING",
              );
            }
            return payload;
          }
        }

        activeAttempts.add(identities.stateId);
        ownsActiveAttempt = true;
        ownerHeartbeatTimer = setInterval(() => {
          try {
            const current = stateStore.readRevisionedRecord(
              STATE_RECORD_TYPE,
              identities.stateId,
            );
            if (
              current === null ||
              current.value.owner_id !== runtimeOwnerId ||
              current.value.state === "COMPLETE"
            ) {
              clearInterval(ownerHeartbeatTimer);
              ownerHeartbeatTimer = null;
              return;
            }
            const heartbeatAt = new Date().toISOString();
            const refreshed = stateStore.compareAndSwapRevision({
              recordType: STATE_RECORD_TYPE,
              recordId: identities.stateId,
              expectedRevision: current.revision,
              value: ownedStateValue(current.value, runtimeOwnerId, heartbeatAt),
            });
            if (!refreshed.ok) {
              clearInterval(ownerHeartbeatTimer);
              ownerHeartbeatTimer = null;
            }
          } catch {
            if (ownerHeartbeatTimer !== null) clearInterval(ownerHeartbeatTimer);
            ownerHeartbeatTimer = null;
          }
        }, OWNER_HEARTBEAT_INTERVAL_MS);
        ownerHeartbeatTimer.unref?.();
        const approvalBinding = verifyApprovals({
          approvalClass: policy.approvalClass,
          approvalIds: args.approval_record_ids,
          arguments: args.arguments,
          capability,
          generatedAt: context.generatedAt,
          runId: operationContext.requestId,
          store: artifactStore,
          targetRef: args.target_ref,
          toolName,
          validateDomainArtifact,
          workspaceId: args.workspace_id,
        });
        let priorLease = readJsonArtifact(
          artifactStore,
          identities.leaseId,
          LEASE_SCHEMA,
          validateDomainArtifact,
        );
        if (
          priorLease !== null &&
          (
            Date.parse(priorLease.value.expires_at) <= Date.parse(context.generatedAt) ||
            canonicalJson(priorLease.value.approval_ids) !==
              canonicalJson(args.approval_record_ids)
          )
        ) {
          if (reconcileGeneration === MAX_RECONCILE_GENERATION) {
            throw new StoreDomainMutationRuntimeError(
              "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
            );
          }
          reconcileGeneration += 1;
          const rotated = stateStore.compareAndSwapRevision({
            recordType: STATE_RECORD_TYPE,
            recordId: identities.stateId,
            expectedRevision: prior.revision,
            value: stateValue({
              fingerprint,
              ownerExpiresAt: ownerExpiry(context.generatedAt),
              ownerHeartbeatAt: context.generatedAt,
              ownerId: runtimeOwnerId,
              outcome: prior.value.outcome ?? null,
              payload: prior.value.payload ?? null,
              reconcileGeneration,
              requestId: operationContext.requestId,
              startedAt: operationContext.generatedAt,
              state: "PREPARING",
              toolName,
              unknownReceiptIds,
            }),
          });
          if (!rotated.ok) {
            throw new StoreDomainMutationRuntimeError(
              "DOMAIN_EFFECT_RECONCILING",
            );
          }
          prior = stateStore.readRevisionedRecord(
            STATE_RECORD_TYPE,
            identities.stateId,
          );
          if (
            prior === null ||
            prior.revision !== rotated.currentRevision ||
            prior.value.owner_id !== runtimeOwnerId
          ) {
            throw new StoreDomainMutationRuntimeError(
              "DOMAIN_EFFECT_RECONCILING",
            );
          }
          identities = identitiesFor(
            args.workspace_id,
            toolName,
            args.idempotency_key,
            reconcileGeneration,
          );
          priorLease = readJsonArtifact(
            artifactStore,
            identities.leaseId,
            LEASE_SCHEMA,
            validateDomainArtifact,
          );
          if (priorLease !== null) {
            throw new StoreDomainMutationRuntimeError(
              "EFFECT_RECONCILIATION_REQUIRED",
            );
          }
        }
        targetFence = acquireTargetFence({
          args,
          generatedAt: context.generatedAt,
          identities,
          stateStore,
          toolName,
        });

        const argumentsHash = hashJson(args);
        const controlArtifacts = [];
        if (reconcileGeneration === 0) {
          controlArtifacts.push(prepareJsonArtifact(args, {
            artifactId: identities.argumentsId,
            artifactType: "mcp-mutation-arguments",
            createdAt: operationContext.generatedAt,
            createdBy: operationContext.auth.principal_id,
            createdByType: operationContext.auth.principal_type,
            receiptId: `AR-${identities.argumentsId}`,
            schemaRef: spec.inputSchema.$id,
            validate: false,
            validationCheck: "canonical_t02_input_schema",
          }));
        } else {
          const originalArguments = readCanonicalJsonArtifact(
            artifactStore,
            baseIdentities.argumentsId,
            spec.inputSchema.$id,
          );
          if (originalArguments === null) {
            throw new StoreDomainMutationRuntimeError(
              "EFFECT_RECONCILIATION_REQUIRED",
              "the original effect arguments are unavailable",
            );
          }
          const originalIntent = readJsonArtifact(
            artifactStore,
            baseIdentities.intentId,
            INTENT_SCHEMA,
            validateDomainArtifact,
          );
          if (originalIntent === null) {
            const original = originalArguments.value;
            const recoveredIntent = sealActionIntent({
              intent_id: baseIdentities.intentId,
              run_id: operationContext.requestId,
              node_id: `T02/${toolName}/${handlerOperation}`,
              action_type: handlerOperation,
              target_ref: original.target_ref,
              arguments_artifact_id: baseIdentities.argumentsId,
              arguments_hash: hashJson(original),
              idempotency_key: original.idempotency_key,
              required_capabilities: [capability],
              approval_record_ids: original.approval_record_ids,
              risk_class: policy.riskClass === "critical"
                ? "high_risk"
                : "controlled_effect",
              created_at: operationContext.generatedAt,
            });
            controlArtifacts.push(prepareJsonArtifact(recoveredIntent, {
              artifactId: baseIdentities.intentId,
              artifactType: "action-intent",
              createdAt: operationContext.generatedAt,
              createdBy: operationContext.auth.principal_id,
              createdByType: operationContext.auth.principal_type,
              inputArtifactIds: [
                baseIdentities.argumentsId,
                baseIdentities.leaseId,
              ],
              receiptId: `AR-${baseIdentities.intentId}`,
              schemaRef: INTENT_SCHEMA,
            }));
          }
        }
        const storedLease = priorLease;
        const lease = storedLease?.value ?? leaseFor({
          approvalIds: args.approval_record_ids,
          approvalValidUntil: approvalBinding.validUntil,
          capability,
          fencingToken: targetFence.fencingToken,
          generatedAt: context.generatedAt,
          leaseId: identities.leaseId,
          principal: operationContext.auth,
          targetRef: args.target_ref,
          workspaceId: args.workspace_id,
        });
        requireUsableLease({
          approvalIds: args.approval_record_ids,
          approvalValidUntil: approvalBinding.validUntil,
          capability,
          fencingToken: targetFence.fencingToken,
          generatedAt: context.generatedAt,
          lease,
          leaseId: identities.leaseId,
          principal: operationContext.auth,
          targetRef: args.target_ref,
          workspaceId: args.workspace_id,
        });
        if (storedLease === null) {
          controlArtifacts.push(prepareJsonArtifact(lease, {
            artifactId: identities.leaseId,
            artifactType: "capability-lease",
            createdAt: lease.issued_at,
            createdBy: operationContext.auth.principal_id,
            createdByType: operationContext.auth.principal_type,
            inputArtifactIds: args.approval_record_ids,
            receiptId: `AR-${identities.leaseId}`,
            schemaRef: LEASE_SCHEMA,
          }));
        }
        if (reconcileGeneration === 0) {
          const intent = sealActionIntent({
            intent_id: identities.intentId,
            run_id: operationContext.requestId,
            node_id: `T02/${toolName}/${handlerOperation}`,
            action_type: handlerOperation,
            target_ref: args.target_ref,
            arguments_artifact_id: identities.argumentsId,
            arguments_hash: argumentsHash,
            idempotency_key: args.idempotency_key,
            required_capabilities: [capability],
            approval_record_ids: args.approval_record_ids,
            risk_class: policy.riskClass === "critical"
              ? "high_risk"
              : "controlled_effect",
            created_at: operationContext.generatedAt,
          });
          controlArtifacts.push(prepareJsonArtifact(intent, {
            artifactId: identities.intentId,
            artifactType: "action-intent",
            createdAt: operationContext.generatedAt,
            createdBy: operationContext.auth.principal_id,
            createdByType: operationContext.auth.principal_type,
            inputArtifactIds: [identities.argumentsId, identities.leaseId],
            receiptId: `AR-${identities.intentId}`,
            schemaRef: INTENT_SCHEMA,
          }));
        }
        // D03 publishes this ordered set under one admission scan. A crash can
        // still leave a recoverably partial prefix, exactly as before; because
        // PREPARING has not advanced to PENDING, the same idempotency key
        // replays the stable identities and completes that prefix safely.
        putPreparedJsonArtifacts(
          artifactStore,
          controlArtifacts,
          validateDomainArtifact,
          validateDomainArtifacts,
        );
        const pendingUpdate = stateStore.compareAndSwapRevision({
          recordType: STATE_RECORD_TYPE,
          recordId: identities.stateId,
          expectedRevision: prior.revision,
          value: stateValue({
            fingerprint,
            ownerExpiresAt: ownerExpiry(context.generatedAt),
            ownerHeartbeatAt: context.generatedAt,
            ownerId: runtimeOwnerId,
            outcome: null,
            payload: null,
            reconcileGeneration,
            requestId: operationContext.requestId,
            startedAt: operationContext.generatedAt,
            state: "PENDING",
            toolName,
            unknownReceiptIds,
          }),
        });
        if (!pendingUpdate.ok) {
          throw new StoreDomainMutationRuntimeError("EFFECT_RECONCILIATION_REQUIRED");
        }

        let effectStatus = "NOT_EXECUTED";
        // Set only for the pre-write failures whose cause is known exactly.
        // Left null everywhere else, because an UNKNOWN effect has no cause
        // that can be honestly reported.
        let failureReason = null;
        let execution = {
          newRevision: null,
          observedRevision: args.expected_revision,
          preview: { target_ref: args.target_ref, tool_name: toolName },
          resultArtifactIds: [],
        };
        if (!args.dry_run) {
          try {
            requireUsableLease({
              approvalIds: args.approval_record_ids,
              approvalValidUntil: approvalBinding.validUntil,
              capability,
              fencingToken: targetFence.fencingToken,
              generatedAt: new Date().toISOString(),
              lease,
              leaseId: identities.leaseId,
              principal: operationContext.auth,
              targetRef: args.target_ref,
              workspaceId: args.workspace_id,
            });
            execution = await executeOperation({
              artifactStore,
              context: operationContext,
              identities,
              lease,
              spec,
              toolName,
              validateDomainArtifact,
            });
            effectStatus = execution.effectStatus ?? "SUCCEEDED";
          } catch (error) {
            if (
              error?.code === "INSTALLED_FORGE_MUTATION_INPUT_INVALID" ||
              error?.code === "INSTALLED_FORGE_MUTATION_DEPENDENCY_UNAVAILABLE" ||
              error?.code === "INSTALLED_FORGE_MUTATION_REVISION_CONFLICT"
            ) {
              // These pre-write failures occur before the first canonical
              // domain artifact is stored. The attempted mutation is known to
              // have failed rather than being uncertain.
              effectStatus = reconcileGeneration === 0 ? "FAILED" : "UNKNOWN";
              // The executor knows exactly why -- e.g. "corpus registration
              // requires a canonical DocumentRegistration; raw paper-curation
              // is never mutated implicitly" -- and that was discarded here, so
              // the caller received a bare FAILED and could not tell bad input
              // from a missing dependency or a revision conflict.
              //
              // The three sealed mutation schemas are closed, so the reason
              // cannot ride in the payload. It is carried out-of-band instead
              // and surfaces through the T01 envelope's existing free-text
              // `degradation_reason`, which was spending that slot restating the
              // effect status the caller can already read.
              failureReason = mutationFailureReason(error);
              execution = {
                newRevision: null,
                observedRevision: args.expected_revision,
                preview: null,
                resultArtifactIds: [],
                errorArtifactIds: [],
              };
              if (error.code === "INSTALLED_FORGE_MUTATION_DEPENDENCY_UNAVAILABLE") {
                try {
                  onRuntimeFailure();
                } catch {
                  // Failure reporting does not alter the truthful effect state.
                }
              }
            } else {
              try {
                onRuntimeFailure();
              } catch {
                // Failure reporting cannot change the truthful UNKNOWN effect.
              }
              // Once the durable PENDING record exists, a thrown executor
              // error cannot prove that no domain write happened. Preserve the
              // result as UNKNOWN and require reconciliation.
              effectStatus = "UNKNOWN";
              execution = {
                newRevision: null,
                observedRevision: args.expected_revision,
                preview: null,
                resultArtifactIds: [],
                errorArtifactIds: [],
              };
            }
          }
        }
        if (ownerHeartbeatTimer !== null) {
          clearInterval(ownerHeartbeatTimer);
          ownerHeartbeatTimer = null;
        }
        const ownedPending = stateStore.readRevisionedRecord(
          STATE_RECORD_TYPE,
          identities.stateId,
        );
        if (
          ownedPending === null ||
          ownedPending.value.state !== "PENDING" ||
          ownedPending.value.owner_id !== runtimeOwnerId
        ) {
          throw new StoreDomainMutationRuntimeError(
            "EFFECT_RECONCILIATION_REQUIRED",
            "the durable effect owner changed during execution",
          );
        }
        let nextUnknownReceiptIds;
        let outcomeState;
        let payload;
        let outcomeUpdate;
        const materializeOutcome = () => {
          nextUnknownReceiptIds = effectStatus === "UNKNOWN"
            ? [...new Set([...unknownReceiptIds, identities.receiptId])]
            : unknownReceiptIds;
          outcomeState = {
            effectStatus,
            errorArtifactIds: execution.errorArtifactIds ?? [],
            resultArtifactIds: execution.resultArtifactIds ?? [],
          };
          payload = payloadFor({
            dryRun: args.dry_run,
            effectStatus,
            expectedRevision: args.expected_revision,
            identities,
            newRevision: execution.newRevision,
            observedRevision: execution.observedRevision,
            preview: unknownReceiptIds.length === 0
              ? execution.preview
              : {
                  operation: execution.preview ?? null,
                  reconciled_from_receipt_ids: unknownReceiptIds,
                },
          });
        };
        const persistOutcome = () => {
          const outcomeOwnedAt = new Date().toISOString();
          return stateStore.compareAndSwapRevision({
            recordType: STATE_RECORD_TYPE,
            recordId: identities.stateId,
            expectedRevision: ownedPending.revision,
            value: stateValue({
              fingerprint,
              ownerExpiresAt: ownerExpiry(outcomeOwnedAt),
              ownerHeartbeatAt: outcomeOwnedAt,
              ownerId: runtimeOwnerId,
              outcome: outcomeState,
              payload,
              reconcileGeneration,
              requestId: operationContext.requestId,
              startedAt: operationContext.generatedAt,
              state: "PENDING",
              toolName,
              unknownReceiptIds: nextUnknownReceiptIds,
            }),
          });
        };
        materializeOutcome();
        if (effectStatus === "UNKNOWN") {
          outcomeUpdate = persistOutcome();
        } else {
          try {
            stateStore.transaction(() => {
              settleTargetFence({
                effectStatus,
                expectedRevision: args.expected_revision,
                execution,
                generatedAt: context.generatedAt,
                identities,
                stateStore,
                targetFence,
                targetRef: args.target_ref,
                toolName,
              });
              outcomeUpdate = persistOutcome();
              if (!outcomeUpdate.ok) {
                throw new StoreDomainMutationRuntimeError(
                  "EFFECT_RECONCILIATION_REQUIRED",
                );
              }
            });
          } catch {
            const uncertainResultArtifactIds = execution.resultArtifactIds ?? [];
            const uncertainErrorArtifactIds = execution.errorArtifactIds ?? [];
            effectStatus = "UNKNOWN";
            execution = {
              newRevision: null,
              observedRevision: args.expected_revision,
              preview: null,
              resultArtifactIds: uncertainResultArtifactIds,
              errorArtifactIds: uncertainErrorArtifactIds,
            };
            materializeOutcome();
            outcomeUpdate = persistOutcome();
            try {
              onRuntimeFailure();
            } catch {
              // A target-fence reconciliation failure remains UNKNOWN.
            }
          }
        }
        if (!outcomeUpdate.ok) {
          throw new StoreDomainMutationRuntimeError(
            "EFFECT_RECONCILIATION_REQUIRED",
          );
        }
        const receipt = receiptForOutcome({
          context: operationContext,
          identities,
          outcome: outcomeState,
          startedAt: operationContext.generatedAt,
        });
        putJson(artifactStore, receipt, {
          artifactId: identities.receiptId,
          artifactType: "effect-receipt",
          createdAt: operationContext.generatedAt,
          createdBy: operationContext.auth.principal_id,
          createdByType: operationContext.auth.principal_type,
          inputArtifactIds: [
            identities.intentId,
            identities.leaseId,
            ...unknownReceiptIds,
            ...(execution.resultArtifactIds ?? []),
          ],
          receiptId: `AR-${identities.receiptId}`,
          schemaRef: RECEIPT_SCHEMA,
          validateDomainArtifact,
        });
        if (effectStatus === "UNKNOWN") {
          const released = stateStore.compareAndSwapRevision({
            recordType: STATE_RECORD_TYPE,
            recordId: identities.stateId,
            expectedRevision: outcomeUpdate.currentRevision,
            value: stateValue({
              fingerprint,
              outcome: outcomeState,
              payload,
              reconcileGeneration,
              requestId: operationContext.requestId,
              startedAt: operationContext.generatedAt,
              state: "PENDING",
              toolName,
              unknownReceiptIds: nextUnknownReceiptIds,
            }),
          });
          if (!released.ok) {
            throw new StoreDomainMutationRuntimeError(
              "EFFECT_RECONCILIATION_REQUIRED",
            );
          }
          return payload;
        }
        const updated = stateStore.compareAndSwapRevision({
          recordType: STATE_RECORD_TYPE,
          recordId: identities.stateId,
          expectedRevision: outcomeUpdate.currentRevision,
          value: stateValue({
            fingerprint,
            outcome: outcomeState,
            payload,
            reconcileGeneration,
            requestId: operationContext.requestId,
            startedAt: operationContext.generatedAt,
            state: "COMPLETE",
            toolName,
            unknownReceiptIds: nextUnknownReceiptIds,
          }),
        });
        if (!updated.ok) {
          throw new StoreDomainMutationRuntimeError("EFFECT_RECONCILIATION_REQUIRED");
        }
        reportFailureReason(onFailureReason, failureReason);
        return payload;
      } finally {
        if (ownerHeartbeatTimer !== null) clearInterval(ownerHeartbeatTimer);
        if (ownsActiveAttempt && opened !== null) {
          // Approval, lease, or intent preparation can fail before the durable
          // PENDING boundary. Release this process' PREPARING ownership and its
          // matching target fence so either the same idempotency key or another
          // valid attempt can continue immediately. A PENDING effect is
          // deliberately left fenced for receipt-based reconciliation.
          try {
            const current = opened.runtime.stateStore.readRevisionedRecord(
              STATE_RECORD_TYPE,
              identities.stateId,
            );
            if (
              current !== null &&
              current.value.state === "PREPARING" &&
              current.value.owner_id === runtimeOwnerId
            ) {
              const releasedPreparing = opened.runtime.stateStore.compareAndSwapRevision({
                recordType: STATE_RECORD_TYPE,
                recordId: identities.stateId,
                expectedRevision: current.revision,
                value: stateValue({
                  fingerprint,
                  outcome: current.value.outcome ?? null,
                  payload: current.value.payload ?? null,
                  reconcileGeneration: current.value.reconcile_generation ?? 0,
                  requestId: current.value.request_id,
                  startedAt: current.value.started_at,
                  state: "PREPARING",
                  toolName,
                  unknownReceiptIds: current.value.unknown_receipt_ids ?? [],
                }),
              });
              if (releasedPreparing.ok) {
                releasePreparingTargetFence({
                  generatedAt: context.generatedAt,
                  identities,
                  stateStore: opened.runtime.stateStore,
                  targetFence,
                  targetRef: args.target_ref,
                  toolName,
                });
              }
            }
          } catch {
            // The original failure remains authoritative; a failed cleanup is
            // safely recoverable after the finite durable owner lease expires.
          }
        }
        if (ownsActiveAttempt) activeAttempts.delete(identities.stateId);
        if (opened !== null) {
          try {
            opened.close();
          } catch {
            try {
              onCloseFailure();
            } catch {
              // The completed/UNKNOWN result remains authoritative. A close
              // reporter is advisory and cannot rewrite the effect outcome.
            }
          }
        }
      }
    },
  });
}
