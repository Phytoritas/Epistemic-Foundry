import { types as utilTypes } from "node:util";

import {
  MutationInputError,
  failure,
  normalizeClockValue,
  outcome,
  resultEnvelope,
  snapshotCanonicalJson,
  validateArguments,
} from "./schema-validation.mjs";
import {
  MutationAdmissionError,
  assertAuthenticatedCapability,
  assertAuthenticatedWorkspace,
  authenticateMutationCaller,
  createAdmissionProjection,
  requireCatalogWriteCapability,
} from "./admission.mjs";
import { mutatingToolDescriptors } from "./catalog-set.mjs";
import {
  installedForgeMutationProfile,
  installedForgeRouteNames,
} from "./installed-forge-routes.mjs";

const FACTORY_FIELDS = new Set(["callerAuthorityPort", "dispatchPort", "clock"]);
const TOOL_DESCRIPTORS = mutatingToolDescriptors();
const TOOL_SPECS = new Map(
  TOOL_DESCRIPTORS.map((descriptor) => [descriptor.name, descriptor]),
);
// Mirror the canonical Python admission boundary without declaring either tool
// name a second time. Resolve the two route identities by their canonical T02
// capability/schema projection instead of relying on generated array position.
const TARGET_REF_ARGUMENT_FIELDS = (() => {
  if (installedForgeMutationProfile().state !== "READY") return new Map();
  const routeNames = installedForgeRouteNames();
  return new Map([
    [routeNames.classificationToolName, "request_id"],
    [routeNames.openToolName, "session_id"],
    // The transition worker requires target_ref to equal arguments.session_id
    // exactly as the other two routes do. Omitting it here pushed a plain
    // caller mismatch past schema validation and into the worker, where it
    // surfaced through the terminal fallback instead of the caller lane.
    [routeNames.transitionToolName, "session_id"],
  ]);
})();
const DISPATCH_UNAVAILABLE_CODE = "INSTALLED_FORGE_MUTATION_UNAVAILABLE";
const DISPATCH_INPUT_INVALID_CODE = "INSTALLED_FORGE_MUTATION_INPUT_INVALID";
// Caller-supplied arguments can satisfy the sealed T02 input schema and still
// be rejected by a mutation worker, because the worker enforces the stricter
// canonical form the durable record must carry. Retrying the same bytes can
// never succeed, so every worker input code resolves to the non-retryable
// INVALID_INPUT envelope instead of the terminal INTERNAL default. Dependency,
// clock and integrity codes are deliberately excluded: those are runtime
// faults, not caller errors.
const DISPATCH_INPUT_INVALID_CODES = new Set([
  DISPATCH_INPUT_INVALID_CODE,
  // The caller chooses target_ref, workspace, actor and idempotency key; a
  // disagreement among them, or with the sealed OPEN request, is a caller
  // mistake rather than a runtime fault.
  "SESSION_OPEN_BINDING_MISMATCH",
  "SESSION_OPEN_INPUT_INVALID",
  // A referenced artifact that exists but is not a ForgeTransitionRequest is a
  // caller mistake. Corrupt or unreadable storage keeps the retryable lane.
  "SESSION_TRANSITION_ARTIFACT_NOT_A_REQUEST",
  // The caller chooses target_ref, session_id, workspace, actor, idempotency
  // key and phase; when those disagree with the sealed request or the stored
  // session, the caller supplied the wrong combination.
  "SESSION_TRANSITION_BINDING_MISMATCH",
  "SESSION_TRANSITION_INPUT_INVALID",
  // The referenced artifact parsed but does not satisfy the
  // ForgeTransitionRequest contract, so the caller referenced the wrong record.
  "SESSION_TRANSITION_REQUEST_INVALID",
  // Same caller-owned binding family as the two session routes.
  "WORK_CLASSIFICATION_BINDING_MISMATCH",
  "WORK_CLASSIFICATION_INPUT_INVALID",
  // The referenced classification was sealed with a run identifier shorter than
  // the canonical run_spec_id bound, so no session can ever adopt it. The record
  // is intact and the OPEN arguments are well formed; only reclassifying under a
  // canonical run identifier can succeed, so retrying these bytes cannot.
  "SESSION_OPEN_CLASSIFICATION_UNOPENABLE",
]);
const RUNTIME_UNAVAILABLE_CODE = "MUTATION_RUNTIME_UNAVAILABLE";
// The bundled artifact validator can fail to run at all: the interpreter is
// missing or unusable, the bundled runtime did not load or failed integrity,
// or the schema registry could not answer. That is a broken install, not a
// judgement about the caller's mutation. It used to reach the default branch
// below and answer INTERNAL, and because `retryable` is derived from
// INTERNAL in schema-validation.mjs, the client was told to keep retrying a
// fault no retry can clear. It belongs with the other unavailability codes.
const VALIDATOR_UNAVAILABLE_CODE = "DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE";
const IDEMPOTENCY_CONFLICT_CODES = new Set([
  "FORGE_IDEMPOTENCY_CONFLICT",
  "IDEMPOTENCY_KEY_REUSED",
]);
// A referenced record that was never sealed is a caller-correctable missing
// prerequisite, not an infrastructure fault. It resolves to the sealed
// NOT_FOUND envelope so a client stops instead of retrying a permanently
// unsatisfiable request. Storage, integrity and reconciliation failures keep
// their own retryable lanes below.
const NOT_FOUND_CODES = new Set([
  "SESSION_OPEN_CLASSIFICATION_NOT_FOUND",
  "SESSION_TRANSITION_ARTIFACT_NOT_FOUND",
  "SESSION_TRANSITION_SESSION_NOT_FOUND",
]);
// Authorization evidence, not request shape. `approval_record_ids` is a
// required field whose empty array is schema-valid, so a missing, unusable or
// refused approval leaves the request itself well formed: what is absent is the
// authority to perform the effect. docs/t02_mutating_tool_architecture.md and
// the Python MUTATION_ERROR_MAPPING both project this whole family onto the
// sealed UNAUTHORIZED code, and the generic capability refusal already answers
// UNAUTHORIZED, so the installed surface must not answer INVALID_REQUEST here.
// The three cases stay distinguishable through the closed mutation subcode.
// Only the exact unprefixed subcodes belong here; prefixed worker codes such as
// SESSION_OPEN_LEASE_INVALID report internal lease-construction integrity
// failures rather than a caller's missing authorization.
const APPROVAL_CODES = new Set([
  "APPROVAL_REQUIRED",
  "APPROVAL_DENIED",
  "APPROVAL_INVALID",
  "SELF_APPROVAL_FORBIDDEN",
  "LEASE_DENIED",
  "LEASE_INVALID",
]);
// A stale expected_revision is a caller-owned precondition failure detected
// before any durable record exists. The two routes name it differently but mean
// the same thing, so both resolve to the sealed REVISION_CONFLICT subcode.
const REVISION_CONFLICT_CODES = new Set([
  "INSTALLED_FORGE_MUTATION_REVISION_CONFLICT",
  "SESSION_TRANSITION_REVISION_CONFLICT",
]);
const EFFECT_RECONCILING_CODES = new Set([
  "DOMAIN_EFFECT_RECONCILING",
  "SESSION_OPEN_EFFECT_RECONCILING",
  "SESSION_TRANSITION_EFFECT_RECONCILING",
  "WORK_CLASSIFICATION_EFFECT_RECONCILING",
]);
const RECONCILIATION_FAILED_CODES = new Set([
  "CAPABILITY_EVENT_RECONCILIATION_REQUIRED",
  "EFFECT_EVENT_RECONCILIATION_FAILED",
  "EFFECT_EVENT_RECONCILIATION_REQUIRED",
  "EFFECT_RECONCILIATION_REQUIRED",
  "SESSION_OPEN_RECONCILIATION_REQUIRED",
  "SESSION_TRANSITION_RECONCILIATION_REQUIRED",
  "WORK_CLASSIFICATION_RECONCILIATION_REQUIRED",
]);
const UNAVAILABLE_REASON = "the installed Forge mutation runtime is unavailable";
const WORKSPACE_DENIED_MESSAGE =
  "the requested workspace does not match the authenticated caller";
const MUTATION_RESULT_FIELDS = new Set(["mutation", "preview"]);
const MUTATION_FIELDS = new Set([
  "action_intent_id",
  "capability_lease_id",
  "effect_receipt_id",
  "dry_run",
  "effect_status",
  "committed",
  "expected_revision",
  "observed_revision",
  "new_revision",
  "reconciliation_required",
]);
const EFFECT_STATUSES = new Set([
  "SUCCEEDED",
  "FAILED",
  "UNKNOWN",
  "ROLLED_BACK",
  "NOT_EXECUTED",
]);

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

const factoryData = (options, key) => {
  const descriptor = Object.getOwnPropertyDescriptor(options, key);
  if (descriptor === undefined || !("value" in descriptor)) {
    throw new TypeError(`${key} must be an own data property`);
  }
  return descriptor.value;
};

const ownData = (record, key) => {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && "value" in descriptor
    ? descriptor.value
    : undefined;
};

const descriptorCapability = (spec) => {
  const annotations = ownData(spec, "annotations");
  if (!isPlainRecord(annotations)) {
    throw new MutationAdmissionError(
      "INTERNAL",
      "the canonical T02 descriptor has invalid annotations",
    );
  }
  return requireCatalogWriteCapability(ownData(annotations, "capability"));
};

const resolveDispatch = (dispatchPort) => {
  if (dispatchPort === null || dispatchPort === undefined) return null;
  if (!isPlainRecord(dispatchPort)) {
    throw new TypeError("dispatchPort must be a trusted plain object");
  }
  const descriptor = Object.getOwnPropertyDescriptor(dispatchPort, "execute");
  if (
    descriptor === undefined ||
    !("value" in descriptor) ||
    typeof descriptor.value !== "function"
  ) {
    throw new TypeError("dispatchPort.execute must be an own data function");
  }
  return descriptor.value;
};

const resolveRuntimeIntegrityReporter = (dispatchPort) => {
  if (dispatchPort === null || dispatchPort === undefined) return null;
  const descriptor = Object.getOwnPropertyDescriptor(
    dispatchPort,
    "reportRuntimeIntegrityFailure",
  );
  if (descriptor === undefined) return null;
  if (
    !("value" in descriptor) ||
    typeof descriptor.value !== "function" ||
    utilTypes.isProxy(descriptor.value)
  ) {
    throw new TypeError(
      "dispatchPort.reportRuntimeIntegrityFailure must be an own data function",
    );
  }
  return descriptor.value;
};

// Optional, and resolved exactly like `reportRuntimeIntegrityFailure`: the
// reason for a pre-write failure is known only inside the plugin's mutation
// runtime, and it cannot travel on the payload -- the T02 boundary rejects a
// symbol field (schema-validation.mjs:135-138) and the closed mutation schemas
// reject a new one.
const resolveFailureReasonReader = (dispatchPort) => {
  if (dispatchPort === null || dispatchPort === undefined) return null;
  const descriptor = Object.getOwnPropertyDescriptor(
    dispatchPort,
    "takeFailureReason",
  );
  if (descriptor === undefined) return null;
  if (
    !("value" in descriptor) ||
    typeof descriptor.value !== "function" ||
    utilTypes.isProxy(descriptor.value)
  ) {
    throw new TypeError(
      "dispatchPort.takeFailureReason must be an own data function",
    );
  }
  return descriptor.value;
};

const safeErrorCode = (error) => {
  if (
    error === null ||
    (typeof error !== "object" && typeof error !== "function") ||
    utilTypes.isProxy(error)
  ) {
    return null;
  }
  const descriptor = Object.getOwnPropertyDescriptor(error, "code");
  return descriptor !== undefined &&
    "value" in descriptor &&
    typeof descriptor.value === "string"
    ? descriptor.value
    : null;
};

const unavailable = (spec, requestId, workspaceId, generatedAt) =>
  outcome(
    resultEnvelope({
      spec,
      requestId,
      workspaceId,
      state: "UNAVAILABLE",
      data: null,
      degradationReason: UNAVAILABLE_REASON,
      generatedAt,
    }),
  );

const mutationErrorDetails = (mutationErrorCode, reconciliationRequired) => ({
  mutation_error_code: mutationErrorCode,
  intent_candidate_id: null,
  action_intent_id: null,
  effect_receipt_id: null,
  reconciliation_required: reconciliationRequired,
});

const hasExactFields = (record, expected) => {
  const observed = Reflect.ownKeys(record);
  return (
    observed.length === expected.size &&
    observed.every((key) => typeof key === "string" && expected.has(key))
  );
};

const isNonemptyString = (value) =>
  typeof value === "string" && value.length > 0;

const isNullableString = (value) => value === null || typeof value === "string";

const normalizeRuntimePayload = (candidate, validatedArguments) => {
  const payload = snapshotCanonicalJson(candidate, "INTERNAL");
  if (!isPlainRecord(payload) || !hasExactFields(payload, MUTATION_RESULT_FIELDS)) {
    throw new MutationInputError(
      "INTERNAL",
      "mutation runtime returned a noncanonical payload",
    );
  }
  const mutation = ownData(payload, "mutation");
  const preview = ownData(payload, "preview");
  if (
    !isPlainRecord(mutation) ||
    !hasExactFields(mutation, MUTATION_FIELDS) ||
    (preview !== null && !isPlainRecord(preview))
  ) {
    throw new MutationInputError(
      "INTERNAL",
      "mutation runtime returned an invalid mutation payload",
    );
  }
  const actionIntentId = ownData(mutation, "action_intent_id");
  const capabilityLeaseId = ownData(mutation, "capability_lease_id");
  const effectReceiptId = ownData(mutation, "effect_receipt_id");
  const dryRun = ownData(mutation, "dry_run");
  const effectStatus = ownData(mutation, "effect_status");
  const committed = ownData(mutation, "committed");
  const expectedRevision = ownData(mutation, "expected_revision");
  const observedRevision = ownData(mutation, "observed_revision");
  const newRevision = ownData(mutation, "new_revision");
  const reconciliationRequired = ownData(
    mutation,
    "reconciliation_required",
  );
  if (
    !isNonemptyString(actionIntentId) ||
    !isNonemptyString(capabilityLeaseId) ||
    !isNonemptyString(effectReceiptId) ||
    typeof dryRun !== "boolean" ||
    !EFFECT_STATUSES.has(effectStatus) ||
    (committed !== null && typeof committed !== "boolean") ||
    !isNullableString(expectedRevision) ||
    !isNullableString(observedRevision) ||
    !isNullableString(newRevision) ||
    typeof reconciliationRequired !== "boolean"
  ) {
    throw new MutationInputError(
      "INTERNAL",
      "mutation runtime returned an invalid mutation payload",
    );
  }
  const statusBindingValid =
    (effectStatus === "SUCCEEDED" &&
      committed === true &&
      isNonemptyString(newRevision) &&
      reconciliationRequired === false) ||
    (effectStatus === "NOT_EXECUTED" &&
      committed === false &&
      newRevision === null &&
      reconciliationRequired === false) ||
    (effectStatus === "UNKNOWN" &&
      committed === null &&
      newRevision === null &&
      reconciliationRequired === true) ||
    (effectStatus === "FAILED" &&
      committed === false &&
      newRevision === null &&
      reconciliationRequired === false) ||
    (effectStatus === "ROLLED_BACK" &&
      committed === false &&
      newRevision === null &&
      reconciliationRequired === false);
  if (!statusBindingValid) {
    throw new MutationInputError(
      "INTERNAL",
      "mutation runtime returned an inconsistent effect outcome",
    );
  }
  if (
    dryRun !== validatedArguments.dry_run ||
    expectedRevision !== validatedArguments.expected_revision ||
    (validatedArguments.dry_run === true && effectStatus !== "NOT_EXECUTED")
  ) {
    throw new MutationInputError(
      "INTERNAL",
      "mutation runtime result is not bound to the admitted request",
    );
  }
  return {
    payload,
    effectStatus,
  };
};

/**
 * Create the provider-neutral installed T02 admission and dispatch boundary.
 *
 * Opaque caller credentials remain inside callerAuthorityPort. Neither the
 * read-side LocalStdioBinding nor worker CapabilityLeases participate here.
 */
export function createLocalStdioWriteHandlerPort(options = {}) {
  if (!isPlainRecord(options)) {
    throw new TypeError("local stdio write handler options must be a plain object");
  }
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== "string" || !FACTORY_FIELDS.has(key)) {
      throw new TypeError(
        "local stdio write handler options contain an unexpected field",
      );
    }
  }

  const callerAuthorityPort = Object.hasOwn(options, "callerAuthorityPort")
    ? factoryData(options, "callerAuthorityPort")
    : null;
  const dispatchPort = Object.hasOwn(options, "dispatchPort")
    ? factoryData(options, "dispatchPort")
    : null;
  const clock = Object.hasOwn(options, "clock")
    ? factoryData(options, "clock")
    : () => new Date().toISOString();
  if (typeof clock !== "function") {
    throw new TypeError("local stdio write clock must be a function");
  }

  return Object.freeze({
    async call(toolName, args, requestId) {
      const spec = typeof toolName === "string" ? TOOL_SPECS.get(toolName) : undefined;
      if (spec === undefined) {
        return failure(
          null,
          requestId,
          "UNKNOWN_TOOL",
          "the canonical T02 catalog contains no such tool",
        );
      }
      if (typeof requestId !== "string" || requestId.length === 0) {
        return failure(
          spec,
          requestId,
          "INTERNAL",
          "local stdio request correlation is invalid",
        );
      }

      let validatedArguments;
      try {
        validatedArguments = validateArguments(spec, args);
      } catch (error) {
        if (
          error instanceof MutationInputError &&
          error.errorCode === "INTERNAL"
        ) {
          return failure(
            spec,
            requestId,
            "INTERNAL",
            "the canonical T02 input schema is unsupported",
          );
        }
        return failure(
          spec,
          requestId,
          "INVALID_INPUT",
          "tool arguments are invalid",
        );
      }

      const targetField = TARGET_REF_ARGUMENT_FIELDS.get(spec.name);
      if (
        targetField !== undefined &&
        validatedArguments.target_ref !==
          validatedArguments.arguments[targetField]
      ) {
        return failure(
          spec,
          requestId,
          "INVALID_INPUT",
          "target_ref does not match the canonical tool target",
        );
      }

      let requiredCapability;
      let authentication;
      try {
        requiredCapability = descriptorCapability(spec);
        const frozenAdmission = createAdmissionProjection({
          toolName: spec.name,
          requestId,
          workspaceId: validatedArguments.workspace_id,
          targetRef: validatedArguments.target_ref,
          requiredCapability,
        });
        authentication = await authenticateMutationCaller(
          callerAuthorityPort,
          frozenAdmission,
        );
        assertAuthenticatedWorkspace(
          authentication,
          validatedArguments.workspace_id,
        );
        assertAuthenticatedCapability(authentication, requiredCapability);
      } catch (error) {
        if (error instanceof MutationAdmissionError) {
          return failure(spec, requestId, error.errorCode, error.message);
        }
        return failure(
          spec,
          requestId,
          "INTERNAL",
          "caller admission failed internally",
        );
      }

      let generatedAt;
      try {
        generatedAt = normalizeClockValue(clock());
      } catch {
        return failure(spec, requestId, "INTERNAL", "local stdio clock failed");
      }

      let dispatchExecute;
      let reportRuntimeIntegrityFailure;
      let takeFailureReason;
      try {
        dispatchExecute = resolveDispatch(dispatchPort);
        reportRuntimeIntegrityFailure =
          resolveRuntimeIntegrityReporter(dispatchPort);
        takeFailureReason = resolveFailureReasonReader(dispatchPort);
      } catch {
        return failure(
          spec,
          requestId,
          "INTERNAL",
          "installed Forge mutation dispatch is invalid",
        );
      }
      if (dispatchExecute === null) {
        return unavailable(
          spec,
          requestId,
          validatedArguments.workspace_id,
          generatedAt,
        );
      }

      const dispatchAuthentication = Object.freeze({
        principal_id: authentication.principal_id,
        principal_type: authentication.principal_type,
        workspace_id: authentication.workspace_id,
      });
      const dispatchContext = Object.freeze({
        auth: dispatchAuthentication,
        validatedArguments,
        requestId,
        generatedAt,
      });

      let runtimeCandidate;
      try {
        runtimeCandidate = await dispatchExecute.call(
          dispatchPort,
          spec.name,
          dispatchContext,
        );
      } catch (error) {
        if (
          !utilTypes.isProxy(error) &&
          error instanceof MutationAdmissionError &&
          error.errorCode === "WORKSPACE_DENIED"
        ) {
          return failure(
            spec,
            requestId,
            "WORKSPACE_DENIED",
            WORKSPACE_DENIED_MESSAGE,
          );
        }
        const dispatchCode = safeErrorCode(error);
        if (
          dispatchCode === DISPATCH_UNAVAILABLE_CODE ||
          dispatchCode === RUNTIME_UNAVAILABLE_CODE ||
          dispatchCode === VALIDATOR_UNAVAILABLE_CODE
        ) {
          return unavailable(
            spec,
            requestId,
            validatedArguments.workspace_id,
            generatedAt,
          );
        }
        if (DISPATCH_INPUT_INVALID_CODES.has(dispatchCode)) {
          return failure(
            spec,
            requestId,
            "INVALID_INPUT",
            "mutation input does not match the installed operator boundary",
          );
        }
        if (IDEMPOTENCY_CONFLICT_CODES.has(dispatchCode)) {
          return failure(
            spec,
            requestId,
            "IDEMPOTENCY_CONFLICT",
            "the idempotency key is already bound to another mutation",
          );
        }
        if (NOT_FOUND_CODES.has(dispatchCode)) {
          return failure(
            spec,
            requestId,
            "NOT_FOUND",
            "a referenced sealed record does not exist",
          );
        }
        if (APPROVAL_CODES.has(dispatchCode)) {
          return failure(
            spec,
            requestId,
            "UNAUTHORIZED",
            "the mutation requires a resolving approval or consent record",
            mutationErrorDetails(dispatchCode, false),
          );
        }
        if (REVISION_CONFLICT_CODES.has(dispatchCode)) {
          return failure(
            spec,
            requestId,
            "INVALID_REQUEST",
            "the expected revision does not match current session state",
            mutationErrorDetails("REVISION_CONFLICT", false),
          );
        }
        if (EFFECT_RECONCILING_CODES.has(dispatchCode)) {
          return failure(
            spec,
            requestId,
            "INTERNAL",
            "the mutation effect is still reconciling",
            mutationErrorDetails("EFFECT_RECONCILING", true),
          );
        }
        if (RECONCILIATION_FAILED_CODES.has(dispatchCode)) {
          return failure(
            spec,
            requestId,
            "INTERNAL",
            "mutation reconciliation did not resolve",
            mutationErrorDetails("RECONCILIATION_FAILED", true),
          );
        }
        return failure(
          spec,
          requestId,
          "INTERNAL",
          "installed Forge mutation dispatch failed",
        );
      }

      let normalized;
      try {
        normalized = normalizeRuntimePayload(
          runtimeCandidate,
          validatedArguments,
        );
      } catch {
        if (reportRuntimeIntegrityFailure !== null) {
          try {
            const reportResult = reportRuntimeIntegrityFailure.call(
              dispatchPort,
            );
            if (reportResult !== undefined) {
              throw new TypeError(
                "runtime integrity reporter must not return a value",
              );
            }
          } catch {
            return failure(
              spec,
              requestId,
              "INTERNAL",
              "installed Forge mutation runtime integrity could not be latched",
            );
          }
          return unavailable(
            spec,
            requestId,
            validatedArguments.workspace_id,
            generatedAt,
          );
        }
        return failure(
          spec,
          requestId,
          "INTERNAL",
          "installed Forge mutation dispatch returned an invalid payload",
        );
      }
      const succeeded = normalized.effectStatus === "SUCCEEDED";
      // `effect status FAILED` restated a field the caller can already read in
      // the payload, so a caller saw that something failed and never why. Ask
      // the dispatch port for the exact pre-write cause; when it has none -- an
      // UNKNOWN effect has no honest cause -- fall back to the status rather
      // than inventing one.
      let failureReason = null;
      if (!succeeded && takeFailureReason !== null) {
        try {
          const reported = takeFailureReason.call(dispatchPort);
          if (typeof reported === "string" && reported.length > 0) {
            failureReason = reported;
          }
        } catch {
          // A diagnostic that cannot be read is simply absent.
        }
      }
      return outcome(
        resultEnvelope({
          spec,
          requestId,
          workspaceId: validatedArguments.workspace_id,
          state: succeeded ? "READY" : "DEGRADED",
          data: normalized.payload,
          degradationReason: succeeded
            ? null
            : failureReason ?? `effect status ${normalized.effectStatus}`,
          generatedAt,
        }),
      );
    },
  });
}
