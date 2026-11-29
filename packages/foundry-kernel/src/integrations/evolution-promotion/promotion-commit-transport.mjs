import { createHash } from "node:crypto";
import { resolve } from "node:path";

import {
  openContentAddressedArtifactStore,
} from "../../artifacts/content-addressed-artifact-store.mjs";
import {
  canonicalCapabilityJson,
  createCapabilityAuthority,
  sealCapabilityPolicy,
} from "../../capabilities/capability-authority.mjs";
import {
  createEffectCoordinator,
} from "../../effects/effect-coordinator.mjs";
import {
  createNoeticLedger,
} from "../../ledger/noetic-ledger.mjs";
import {
  openSQLiteStateStore,
} from "../../state/sqlite/sqlite-state-store.mjs";
import {
  PROMOTION_COMMIT_PORT_BINDING_HASH,
  PROMOTION_COMMIT_PORT_BINDING_ID,
  createPromotionCommitPort,
  promotionCommitResourceScope,
} from "./promotion-commit-port.mjs";

const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const AUTHORITY_PRINCIPAL_ID = "SVC-E05-INSTALLED-PROMOTION-AUTHORITY";
const WORKER_PRINCIPAL_ID = "AG-E05-INSTALLED-PROMOTION-WORKER";
const OPERATIONS = new Set([
  "describe",
  "acquire_commit_lease",
  "commit_promotion",
  "reconcile_promotion",
]);

const sha256Json = (value) =>
  `sha256:${createHash("sha256")
    .update(canonicalCapabilityJson(value), "utf8")
    .digest("hex")}`;

const exactArguments = () => {
  const args = process.argv.slice(2);
  if (
    args.length !== 4 ||
    args[0] !== "--database-path" ||
    args[2] !== "--artifact-root" ||
    typeof args[1] !== "string" ||
    args[1].length === 0 ||
    typeof args[3] !== "string" ||
    args[3].length === 0
  ) {
    const error = new Error("closed promotion transport arguments are invalid");
    error.code = "PROMOTION_TRANSPORT_ARGUMENTS_INVALID";
    throw error;
  }
  return Object.freeze({
    databasePath: resolve(args[1]),
    artifactRoot: resolve(args[3]),
  });
};

const readRequest = async () => {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) {
      const error = new Error("promotion transport input exceeds its bound");
      error.code = "PROMOTION_TRANSPORT_INPUT_TOO_LARGE";
      throw error;
    }
    chunks.push(Buffer.from(chunk));
  }
  let request;
  try {
    request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    canonicalCapabilityJson(request);
  } catch (error) {
    const invalid = new Error("promotion transport input is not canonical JSON data");
    invalid.code = "PROMOTION_TRANSPORT_INPUT_INVALID";
    invalid.cause = error;
    throw invalid;
  }
  if (
    request === null ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    Object.keys(request).sort().join("\0") !== "operation\0payload" ||
    !OPERATIONS.has(request.operation)
  ) {
    const error = new Error("promotion transport request has an invalid closed shape");
    error.code = "PROMOTION_TRANSPORT_INPUT_INVALID";
    throw error;
  }
  return request;
};

const parseActionIntentCandidate = (artifactStore, payload) => {
  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    typeof payload.action_intent_id !== "string" ||
    payload.action_intent_id.length === 0
  ) {
    const error = new Error("lease request does not identify an ActionIntent");
    error.code = "PROMOTION_TRANSPORT_INPUT_INVALID";
    throw error;
  }
  let intent;
  try {
    intent = JSON.parse(
      artifactStore.readArtifact(payload.action_intent_id).toString("utf8"),
    );
  } catch (cause) {
    const error = new Error("commit ActionIntent is unavailable");
    error.code = "PROMOTION_COMMIT_ACTION_INTENT_UNAVAILABLE";
    error.cause = cause;
    throw error;
  }
  if (typeof intent.target_ref !== "string" || intent.target_ref.length === 0) {
    const error = new Error("commit ActionIntent has no candidate target");
    error.code = "PROMOTION_COMMIT_ACTION_INTENT_UNBOUND";
    throw error;
  }
  return intent.target_ref;
};

const candidateIdFor = (artifactStore, request) => {
  if (request.operation === "acquire_commit_lease") {
    return parseActionIntentCandidate(artifactStore, request.payload);
  }
  const candidateId = request.payload?.candidate_id;
  if (typeof candidateId !== "string" || candidateId.length === 0) {
    const error = new Error("promotion request has no candidate identity");
    error.code = "PROMOTION_TRANSPORT_INPUT_INVALID";
    throw error;
  }
  return candidateId;
};

const capabilityPolicy = (candidateId) => sealCapabilityPolicy({
  policy_hash: sha256Json({
    contract: "E05_INSTALLED_PROMOTION_AUTHORITY_POLICY_V1",
    candidate_id: candidateId,
  }),
  principals: [
    {
      principal_id: AUTHORITY_PRINCIPAL_ID,
      principal_type: "service",
      identity_class: "service",
      capabilities: ["capability:issue"],
      resource_scopes: [],
      authority_role: null,
      approval_types: [],
    },
    {
      principal_id: WORKER_PRINCIPAL_ID,
      principal_type: "agent",
      identity_class: "agent",
      capabilities: ["promotion:commit"],
      resource_scopes: [promotionCommitResourceScope(candidateId)],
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

const describe = () => Object.freeze({
  binding_id: PROMOTION_COMMIT_PORT_BINDING_ID,
  binding_hash: PROMOTION_COMMIT_PORT_BINDING_HASH,
  authority_principal_id: AUTHORITY_PRINCIPAL_ID,
  worker_principal_id: WORKER_PRINCIPAL_ID,
  contract: "E05_PROMOTION_COMMIT_TRANSPORT_V1",
});

const execute = (paths, request) => {
  if (request.operation === "describe") {
    if (request.payload !== null) {
      const error = new Error("describe accepts a null payload only");
      error.code = "PROMOTION_TRANSPORT_INPUT_INVALID";
      throw error;
    }
    return describe();
  }
  const stateStore = openSQLiteStateStore(paths.databasePath);
  let artifactStore = null;
  try {
    artifactStore = openContentAddressedArtifactStore(paths.artifactRoot);
    const candidateId = candidateIdFor(artifactStore, request);
    const ledger = createNoeticLedger({ stateStore, artifactStore });
    const authority = createCapabilityAuthority({
      stateStore,
      artifactStore,
      ledger,
      policy: capabilityPolicy(candidateId),
      clock: () => new Date().toISOString(),
    });
    const effectCoordinator = createEffectCoordinator({
      stateStore,
      artifactStore,
      ledger,
    });
    const port = createPromotionCommitPort({
      stateStore,
      artifactStore,
      ledger,
      authority,
      effectCoordinator,
      clock: () => new Date().toISOString(),
      runtime: {
        authorityPrincipalId: AUTHORITY_PRINCIPAL_ID,
        workerPrincipalId: WORKER_PRINCIPAL_ID,
        encryptionKeyRef: "local://epistemic-foundry/plugin-data",
        provenanceManifestId: "PROV-E05-INSTALLED-PROMOTION",
      },
    });
    if (request.operation === "acquire_commit_lease") {
      return port.acquireCommitLease(request.payload);
    }
    if (request.operation === "commit_promotion") {
      return port.commitPromotion(request.payload);
    }
    return port.reconcilePromotion(request.payload);
  } finally {
    artifactStore?.close();
    stateStore.close();
  }
};

const writeResponse = (response) => {
  process.stdout.write(`${canonicalCapabilityJson(response)}\n`);
};

const main = async () => {
  try {
    const paths = exactArguments();
    const request = await readRequest();
    writeResponse({ ok: true, result: execute(paths, request) });
  } catch (error) {
    const code =
      typeof error?.code === "string" && /^[A-Z][A-Z0-9_]*$/u.test(error.code)
        ? error.code
        : "PROMOTION_TRANSPORT_FAILED";
    writeResponse({ ok: false, error: { code } });
    process.exitCode = 1;
  }
};

await main();
