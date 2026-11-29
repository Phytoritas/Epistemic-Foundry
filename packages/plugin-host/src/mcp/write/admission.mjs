import { types as utilTypes } from "node:util";

import {
  MutationInputError,
  snapshotCanonicalJson,
} from "./schema-validation.mjs";

const AUTH_FIELDS = new Set([
  "principal_id",
  "principal_type",
  "workspace_id",
  "capabilities",
]);
const PRINCIPAL_TYPES = new Set(["human", "agent", "service", "tool"]);
const WRITE_CAPABILITY_PATTERN =
  /^mcp\.write\.[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/u;
const PLAN_CAPABILITY_PATTERN =
  /^mcp\.plan\.[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/u;
const INSTALLED_READ_CAPABILITIES = new Set([
  "mcp.read.artifact",
  "mcp.read.atlas",
  "mcp.read.claim",
  "mcp.read.health",
  "mcp.read.map",
  "mcp.read.passport",
  "mcp.read.replay",
  "mcp.read.session",
  "mcp.read.status",
]);
const INSTALLED_EVOLUTION_CAPABILITIES = new Set([
  "evolution.run.execute",
  "evolution.run.qualify",
]);
const AUTHENTICATION_MESSAGE = "caller authentication is unavailable or failed";
const WORKSPACE_MESSAGE =
  "the requested workspace does not match the authenticated caller";
const CAPABILITY_MESSAGE =
  "the authenticated caller lacks the required capability";

export class MutationAdmissionError extends Error {
  constructor(errorCode, message) {
    super(message);
    this.name = "MutationAdmissionError";
    this.errorCode = errorCode;
  }
}

const fail = (errorCode, message) => {
  throw new MutationAdmissionError(errorCode, message);
};

const isPlainRecord = (value) => {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    utilTypes.isProxy(value)
  ) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const ownData = (record, key) => {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined || !("value" in descriptor)) {
    fail("UNAUTHENTICATED", AUTHENTICATION_MESSAGE);
  }
  return descriptor.value;
};

export const requireCatalogWriteCapability = (candidate) => {
  if (typeof candidate !== "string" || !WRITE_CAPABILITY_PATTERN.test(candidate)) {
    fail("INTERNAL", "the canonical T02 descriptor has an invalid capability");
  }
  return candidate;
};

export const requireCatalogPlanCapability = (candidate) => {
  if (typeof candidate !== "string" || !PLAN_CAPABILITY_PATTERN.test(candidate)) {
    fail("INTERNAL", "the canonical T01 descriptor has an invalid plan capability");
  }
  return candidate;
};

const requireAdmissionText = (candidate, label) => {
  if (typeof candidate !== "string" || candidate.length === 0) {
    fail("INTERNAL", `${label} is not a canonical non-empty string`);
  }
  return candidate;
};

/** The only caller-visible projection presented to an authentication provider. */
export const createAdmissionProjection = ({
  toolName,
  requestId,
  workspaceId,
  targetRef,
  requiredCapability,
}) =>
  Object.freeze({
    tool_name: requireAdmissionText(toolName, "tool_name"),
    request_id: requireAdmissionText(requestId, "request_id"),
    workspace_id: requireAdmissionText(workspaceId, "workspace_id"),
    target_ref: requireAdmissionText(targetRef, "target_ref"),
    required_capability:
      typeof requiredCapability === "string" &&
      PLAN_CAPABILITY_PATTERN.test(requiredCapability)
        ? requireCatalogPlanCapability(requiredCapability)
        : requireCatalogWriteCapability(requiredCapability),
  });

const normalizeAuthentication = (candidate) => {
  let snapshot;
  try {
    snapshot = snapshotCanonicalJson(candidate, "UNAUTHENTICATED");
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error instanceof MutationInputError) {
      fail("UNAUTHENTICATED", AUTHENTICATION_MESSAGE);
    }
    throw error;
  }
  if (!isPlainRecord(snapshot)) {
    fail("UNAUTHENTICATED", AUTHENTICATION_MESSAGE);
  }
  const observed = Reflect.ownKeys(snapshot);
  if (
    observed.length !== AUTH_FIELDS.size ||
    observed.some((key) => typeof key !== "string" || !AUTH_FIELDS.has(key))
  ) {
    fail("UNAUTHENTICATED", AUTHENTICATION_MESSAGE);
  }

  const principalId = ownData(snapshot, "principal_id");
  const principalType = ownData(snapshot, "principal_type");
  const workspaceId = ownData(snapshot, "workspace_id");
  const capabilities = ownData(snapshot, "capabilities");
  if (
    typeof principalId !== "string" ||
    principalId.length === 0 ||
    typeof principalType !== "string" ||
    !PRINCIPAL_TYPES.has(principalType) ||
    typeof workspaceId !== "string" ||
    workspaceId.length === 0 ||
    !Array.isArray(capabilities)
  ) {
    fail("UNAUTHENTICATED", AUTHENTICATION_MESSAGE);
  }
  for (const capability of capabilities) {
    if (
      typeof capability !== "string" ||
      (
        !WRITE_CAPABILITY_PATTERN.test(capability) &&
        !PLAN_CAPABILITY_PATTERN.test(capability) &&
        !INSTALLED_READ_CAPABILITIES.has(capability) &&
        !INSTALLED_EVOLUTION_CAPABILITIES.has(capability)
      )
    ) {
      fail("UNAUTHENTICATED", AUTHENTICATION_MESSAGE);
    }
  }
  const sorted = [...capabilities].sort();
  if (
    new Set(capabilities).size !== capabilities.length ||
    capabilities.some((capability, index) => capability !== sorted[index])
  ) {
    fail("UNAUTHENTICATED", AUTHENTICATION_MESSAGE);
  }

  return Object.freeze({
    principal_id: principalId,
    principal_type: principalType,
    workspace_id: workspaceId,
    capabilities: Object.freeze([...capabilities]),
  });
};

/** Invoke the opaque-credential authority port and normalize only plain data. */
export const authenticateMutationCaller = async (
  callerAuthorityPort,
  frozenAdmission,
) => {
  if (!isPlainRecord(callerAuthorityPort)) {
    fail("UNAUTHENTICATED", AUTHENTICATION_MESSAGE);
  }
  const descriptor = Object.getOwnPropertyDescriptor(
    callerAuthorityPort,
    "authenticate",
  );
  if (
    descriptor === undefined ||
    !("value" in descriptor) ||
    typeof descriptor.value !== "function"
  ) {
    fail("UNAUTHENTICATED", AUTHENTICATION_MESSAGE);
  }

  let candidate;
  try {
    candidate = await descriptor.value.call(callerAuthorityPort, frozenAdmission);
  } catch (error) {
    if (
      error instanceof MutationAdmissionError &&
      error.errorCode === "WORKSPACE_DENIED"
    ) {
      fail("WORKSPACE_DENIED", WORKSPACE_MESSAGE);
    }
    fail("UNAUTHENTICATED", AUTHENTICATION_MESSAGE);
  }
  try {
    return normalizeAuthentication(candidate);
  } catch (error) {
    if (error instanceof MutationAdmissionError) throw error;
    fail("UNAUTHENTICATED", AUTHENTICATION_MESSAGE);
  }
};

export const assertAuthenticatedWorkspace = (authentication, workspaceId) => {
  if (authentication.workspace_id !== workspaceId) {
    fail("WORKSPACE_DENIED", WORKSPACE_MESSAGE);
  }
};

export const assertAuthenticatedCapability = (
  authentication,
  requiredCapability,
) => {
  if (!authentication.capabilities.includes(requiredCapability)) {
    fail("UNAUTHORIZED", CAPABILITY_MESSAGE);
  }
};
