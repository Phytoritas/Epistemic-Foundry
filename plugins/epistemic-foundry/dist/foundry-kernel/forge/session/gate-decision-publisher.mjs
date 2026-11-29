// Publish a GateDecision into D03 so a session can enter phase E.
//
// Entering E requires at least one resolving GateDecision
// (transition-admission-gate.mjs:1184-1186). A schema-valid document builder
// existed in Python (src/epistemic_foundry/foundry_kernel/gates.py:90-152) but
// it returns a dict and never registers anything, and the JS side registered
// decisions only from test support (gate-test-support.mjs:216-274). So a
// session that reached O or G could not reach E through the installed runtime.
//
// The field set and hash rule are the gate's, not a new contract
// (transition-admission-gate.mjs:143-167, 1057-1143):
//
//   - `gate_id` must equal the artifact id it is stored under (1119-1124).
//   - `run_id` must equal the session's `run_spec_id` (1125-1131).
//   - `policy_bundle_hash` must equal the session's `policy_hash` (1132-1142).
//   - `input_artifact_ids` must be non-empty and unique, and both it and
//     `evidence_ids` must resolve through the transition's receipts
//     (1071-1075, 1187-1217).
//   - `decision_hash` covers every field except itself (1111-1118).
//
// The run and policy bindings come from the caller's observed session state
// rather than being invented here: a decision that names the wrong run or a
// stale policy is a decision about a different question.
import {
  OBJECT_FREEZE,
  canonicalJson,
  detached,
  hashBytes,
  hashJson,
  readDataProperty,
  requireDenseArray,
  requireHash,
  requirePlainRecord,
  requireString,
  requireTimestamp,
} from "./canonical-json.mjs";

const GATE_DECISION_SCHEMA_REF = "schemas/gate-decision.schema.json";
const GATE_DECISION_PROVENANCE_ID = "PROV-F03-gate-decision";
const GATE_DECISION_ENCRYPTION_KEY_REF = "local://f03-gate-decision";
const CODE = "GATE_DECISION_PUBLISH_INVALID";
const GATE_STATUSES = OBJECT_FREEZE(new Set(["PASS", "FAIL", "BLOCK", "WAIVE"]));
// `decision` is the stable conclusion. It may repeat the status, or be the
// policy-evidenced NOT_REQUIRED, which the gate admits only with status PASS
// (transition-admission-gate.mjs:1085-1090, gate-decision.schema.json:53-61).
const DECISION_VALUES = OBJECT_FREEZE(new Set([...GATE_STATUSES, "NOT_REQUIRED"]));
const EVALUATOR_TYPES = OBJECT_FREEZE(
  new Set(["deterministic", "human", "model_assisted", "formal_verifier"]),
);
const ACTOR_TYPES = OBJECT_FREEZE(new Set(["human", "agent", "service"]));
const INPUT_KEYS = OBJECT_FREEZE([
  "name",
  "gate_version",
  "run_id",
  "status",
  "decision",
  "reasons",
  "evidence_ids",
  "input_artifact_ids",
  "input_receipt_ids",
  "policy_bundle_hash",
  "policy_version",
  "non_waivable",
  "evaluator_type",
  "blocker_ids",
  "waiver_authority",
  "waiver_reason",
  "actor",
  "evaluated_at",
]);

export class GateDecisionPublishError extends Error {
  constructor(code, message, details = undefined, options = undefined) {
    super(message, options);
    this.name = "GateDecisionPublishError";
    this.code = code;
    if (details !== undefined) this.details = detached(details);
  }
}

const fail = (code, message, details, options) => {
  throw new GateDecisionPublishError(code, message, details, options);
};

const dependencyMethod = (dependency, method, label) => {
  if (typeof dependency?.[method] !== "function") {
    fail(CODE, `${label} must expose ${method}()`);
  }
};

const requireStringArray = (value, label, { min = 0, unique = false } = {}) => {
  const entries = requireDenseArray(value, label, CODE);
  if (entries.length < min) fail(CODE, `${label} requires at least ${min} entry`);
  const seen = new Set();
  return entries.map((entry, index) => {
    const text = requireString(entry, `${label}[${index}]`, { min: 1, code: CODE });
    if (unique && seen.has(text)) fail(CODE, `${label} entries must be unique`, { entry: text });
    seen.add(text);
    return text;
  });
};

// `readDataProperty` refuses an absent key, which is right for a required
// field and wrong for an optional one. Optional fields are read through this
// so a caller can omit them without the read itself being the failure.
const optional = (record, key, fallback) =>
  Object.hasOwn(record, key) ? readDataProperty(record, key) : fallback;

// The decision's `input_hash` must describe the evidence that was actually
// available, so it is derived from the sealed content hashes D03 reports for
// each named artifact. Re-running the same gate over the same bytes reproduces
// it; re-running it after the evidence changed does not.
const computeInputHash = (artifactStore, inputArtifactIds, evidenceIds) => {
  const digestOf = (artifactId) => {
    let manifest;
    try {
      manifest = artifactStore.readManifest(artifactId);
    } catch (error) {
      fail(
        "GATE_DECISION_INPUT_NOT_SEALED",
        "a GateDecision input or evidence artifact does not exist in D03",
        { artifactId, causeCode: error?.code ?? error?.name ?? "unknown" },
        { cause: error },
      );
    }
    return { artifact_id: artifactId, content_hash: manifest.content_hash };
  };
  return hashJson({
    input_artifacts: inputArtifactIds.map(digestOf),
    evidence_artifacts: evidenceIds.map(digestOf),
  });
};

/**
 * Seal and register one GateDecision.
 *
 * Returns the decision, its artifact and receipt ids, and the receipt id a
 * transition request must carry alongside `gate_result_ids`.
 */
export const publishGateDecision = (artifactStore, candidate) => {
  dependencyMethod(artifactStore, "putArtifact", "artifactStore");
  dependencyMethod(artifactStore, "readManifest", "artifactStore");

  const input = requirePlainRecord(candidate, "gate decision", {
    allowedKeys: INPUT_KEYS,
    requiredKeys: [
      "name",
      "gate_version",
      "run_id",
      "status",
      "input_artifact_ids",
      "policy_bundle_hash",
      "policy_version",
      "evaluator_type",
      "actor",
      "evaluated_at",
    ],
    code: CODE,
  });

  const status = requireString(readDataProperty(input, "status"), "status", { code: CODE });
  if (!GATE_STATUSES.has(status)) fail(CODE, "status is not canonical", { status });
  // FAIL and BLOCK are published, not refused. Admission rejects them
  // (transition-admission-gate.mjs:1218-1223) and Parliament reads them as
  // blocking evidence (installed-domain-operations.mjs:1028-1036), so refusing
  // to seal one would delete the negative result instead of recording it.

  // `decision` defaults to the status. A caller may instead declare the
  // policy-evidenced NOT_REQUIRED conclusion, which the gate admits only at
  // status PASS (transition-admission-gate.mjs:1078-1090).
  const decisionValue = optional(input, "decision", status) ?? status;
  requireString(decisionValue, "decision", { min: 1, code: CODE });
  if (!DECISION_VALUES.has(decisionValue)) {
    fail(CODE, "decision is not a canonical gate conclusion", { decision: decisionValue });
  }
  if (GATE_STATUSES.has(decisionValue) && decisionValue !== status) {
    fail(CODE, "a status-valued decision must equal its status", {
      decision: decisionValue,
      status,
    });
  }
  if (decisionValue === "NOT_REQUIRED" && status !== "PASS") {
    fail(CODE, "a policy-evidenced NOT_REQUIRED decision must have status PASS", { status });
  }

  const evaluatorType = requireString(
    readDataProperty(input, "evaluator_type"),
    "evaluator_type",
    { code: CODE },
  );
  if (!EVALUATOR_TYPES.has(evaluatorType)) {
    fail(CODE, "evaluator_type is not canonical", { evaluatorType });
  }

  const nonWaivable = optional(input, "non_waivable", false) ?? false;
  if (typeof nonWaivable !== "boolean") fail(CODE, "non_waivable must be boolean");
  if (!Object.hasOwn(input, "non_waivable")) {
    // Waivability is an authority fact about the gate, not a convenience
    // default. Guessing `false` here would silently make every unstated gate
    // waivable, so it must be declared.
    fail(CODE, "non_waivable must be declared; it is a gate authority fact");
  }

  const waiverAuthority = optional(input, "waiver_authority", null) ?? null;
  const waiverReason = optional(input, "waiver_reason", null) ?? null;
  if (status === "WAIVE") {
    if (nonWaivable === true) {
      fail("NON_WAIVABLE_GATE_OVERRIDE", "a non-waivable gate cannot be WAIVE");
    }
    // A waiver without an accountable party and a stated reason leaves nothing
    // in the audit trail, which is the one thing a waiver must not do.
    requireString(waiverAuthority, "waiver_authority", { min: 1, code: CODE });
    requireString(waiverReason, "waiver_reason", { min: 1, code: CODE });
  } else if (waiverAuthority !== null || waiverReason !== null) {
    fail(CODE, "a non-WAIVE GateDecision cannot carry waiver authority or reason");
  }

  const inputArtifactIds = requireStringArray(
    readDataProperty(input, "input_artifact_ids"),
    "input_artifact_ids",
    { min: 1, unique: true, code: CODE },
  );
  const evidenceIds = requireStringArray(
    optional(input, "evidence_ids", []) ?? [],
    "evidence_ids",
    { code: CODE },
  );
  // Both lists must resolve through the transition's receipts
  // (transition-admission-gate.mjs:1187-1217), so the caller names the exact
  // receipt for each. Choosing one here would decide which evidence the
  // decision rests on, and existence alone would not give the caller the
  // closure the transition request has to carry.
  const inputReceiptIds = requireStringArray(
    optional(input, "input_receipt_ids", []) ?? [],
    "input_receipt_ids",
    { unique: true, code: CODE },
  );
  const referenced = [...new Set([...inputArtifactIds, ...evidenceIds])];
  const receiptByArtifact = new Map();
  for (const receiptId of inputReceiptIds) {
    let resolved;
    try {
      resolved = artifactStore.resolveReceipt(receiptId);
    } catch (error) {
      fail(
        "GATE_DECISION_RECEIPT_UNRESOLVED",
        "a GateDecision input receipt could not be resolved through D03",
        { receiptId, causeCode: error?.code ?? error?.name ?? "unknown" },
        { cause: error },
      );
    }
    const artifactId = resolved?.manifest?.artifact_id;
    if (!referenced.includes(artifactId)) {
      fail(
        "GATE_DECISION_RECEIPT_UNREFERENCED",
        "an input receipt does not resolve one of the decision's own artifacts",
        { receiptId, artifactId: artifactId ?? null },
      );
    }
    receiptByArtifact.set(artifactId, receiptId);
  }
  const unreceipted = referenced.filter((artifactId) => !receiptByArtifact.has(artifactId));
  if (inputReceiptIds.length !== 0 && unreceipted.length !== 0) {
    fail(
      "GATE_DECISION_RECEIPT_INCOMPLETE",
      "every input and evidence artifact needs a named receipt once any is named",
      { unreceipted },
    );
  }
  for (const artifactId of referenced) {
    if (receiptByArtifact.has(artifactId)) continue;
    try {
      artifactStore.readManifest(artifactId);
    } catch (error) {
      const causeCode = error?.code ?? error?.name ?? "unknown";
      fail(
        "GATE_DECISION_INPUT_NOT_SEALED",
        "a GateDecision input or evidence artifact does not exist in D03",
        { artifactId, causeCode },
        { cause: error },
      );
    }
  }

  const actor = requirePlainRecord(readDataProperty(input, "actor"), "actor", {
    allowedKeys: ["actor_id", "actor_type", "role"],
    requiredKeys: ["actor_id", "actor_type"],
    code: CODE,
  });
  const actorId = requireString(readDataProperty(actor, "actor_id"), "actor.actor_id", {
    min: 3,
    max: 128,
    code: CODE,
  });
  const actorType = requireString(readDataProperty(actor, "actor_type"), "actor.actor_type", {
    code: CODE,
  });
  if (!ACTOR_TYPES.has(actorType)) fail(CODE, "actor.actor_type is not canonical", { actorType });

  const evaluatedAt = requireTimestamp(
    readDataProperty(input, "evaluated_at"),
    "evaluated_at",
    CODE,
  );
  const reasons = requireStringArray(optional(input, "reasons", []) ?? [], "reasons", {
    code: CODE,
  });
  const blockerIds = requireStringArray(
    optional(input, "blocker_ids", []) ?? [],
    "blocker_ids",
    { unique: true, code: CODE },
  );

  const body = {
    gate_version: requireString(readDataProperty(input, "gate_version"), "gate_version", {
      min: 1,
      code: CODE,
    }),
    run_id: requireString(readDataProperty(input, "run_id"), "run_id", { min: 1, code: CODE }),
    name: requireString(readDataProperty(input, "name"), "name", { min: 1, code: CODE }),
    status,
    reasons,
    evidence_ids: evidenceIds,
    input_artifact_ids: inputArtifactIds,
    policy_bundle_hash: requireHash(
      readDataProperty(input, "policy_bundle_hash"),
      "policy_bundle_hash",
      CODE,
    ),
    decision: decisionValue,
    blocker_ids: blockerIds,
    waiver_authority: waiverAuthority,
    waiver_reason: waiverReason,
    evaluated_at: evaluatedAt,
    created_at: evaluatedAt,
    policy_version: requireString(readDataProperty(input, "policy_version"), "policy_version", {
      min: 1,
      code: CODE,
    }),
    non_waivable: nonWaivable,
    evaluator_type: evaluatorType,
    input_hash:
      // Always computed here from what D03 actually holds, never accepted from
      // the caller. An input_hash the caller chooses is a claim about which
      // evidence was evaluated, and the gate only checks its shape
      // (transition-admission-gate.mjs:1098), so a supplied one would let a
      // decision assert it examined inputs it never saw.
      computeInputHash(artifactStore, inputArtifactIds, evidenceIds),
  };

  // Content-derived identity, so re-evaluating the same gate over the same
  // inputs is idempotent instead of producing a second competing decision that
  // admission would then have to choose between.
  const identity = hashJson(body);
  const gateId = `GD-F03-${identity.slice("sha256:".length, "sha256:".length + 32)}`;
  const semantic = { gate_id: gateId, ...body };
  const decision = { ...semantic, decision_hash: hashJson(semantic) };

  const bytes = Buffer.from(canonicalJson(decision), "utf8");
  const contentHash = hashBytes(bytes);
  const receiptId = `AR-${gateId}`;

  artifactStore.putArtifact(bytes, {
    artifact: {
      artifactId: gateId,
      artifactType: "gate_decision",
      confidentiality: "internal",
      createdAt: evaluatedAt,
      createdBy: actorId,
      encryption: {
        atRest: true,
        inTransit: true,
        keyRef: GATE_DECISION_ENCRYPTION_KEY_REF,
      },
      // Provenance covers everything the decision rested on, not only the
      // inputs: evidence the gate weighed is part of how this artifact came to
      // exist.
      inputArtifactIds: [...new Set([...inputArtifactIds, ...evidenceIds])],
      license: null,
      lineageEventIds: [],
      mediaType: "application/json",
      provenanceManifestId: GATE_DECISION_PROVENANCE_ID,
      retentionClass: "project",
    },
    receipt: {
      actionIntentId: null,
      createdAt: evaluatedAt,
      createdBy: { actorId, actorType },
      receiptId,
      schemaRef: GATE_DECISION_SCHEMA_REF,
      validationResults: [],
    },
  });

  return detached({
    gateId,
    receiptId,
    contentHash,
    decision,
    // The full closure a transition request must carry for this decision: its
    // own receipt plus one per named input or evidence artifact, because the
    // gate resolves all of them through the transition's receipts
    // (transition-admission-gate.mjs:1187-1217).
    transitionReceiptIds: [receiptId, ...inputReceiptIds],
  });
};
