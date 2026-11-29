import { types as utilTypes } from "node:util";

import { toolDescriptors } from "../read/mcp-server.mjs";
import {
  MutationAdmissionError,
  assertAuthenticatedCapability,
  assertAuthenticatedWorkspace,
  authenticateMutationCaller,
  createAdmissionProjection,
  requireCatalogPlanCapability,
} from "../write/admission.mjs";
import {
  MutationInputError,
  failure,
  normalizeClockValue,
  outcome,
  resultEnvelope,
  snapshotCanonicalJson,
  validateArguments,
} from "../write/schema-validation.mjs";

const PLAN_SPECS = new Map(
  toolDescriptors()
    .filter(
      (descriptor) =>
        descriptor.annotations.sideEffectClass === "DURABLE_PLAN_ARTIFACT",
    )
    .map((descriptor) => [descriptor.name, descriptor]),
);
const CONTROL_FIELDS = new Set([
  "workspace_id",
  "idempotency_key",
  "proposal",
  "request",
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

const targetRef = (arguments_) => {
  const fields = Object.keys(arguments_).filter((key) => !CONTROL_FIELDS.has(key));
  if (fields.length !== 1 || typeof arguments_[fields[0]] !== "string") {
    throw new MutationInputError(
      "INTERNAL",
      "canonical plan input does not expose one target identity",
    );
  }
  return arguments_[fields[0]];
};

const runtimeMethod = (port) => {
  if (!isPlainRecord(port)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(port, "compile");
  return descriptor !== undefined &&
    "value" in descriptor &&
    typeof descriptor.value === "function" &&
    !utilTypes.isProxy(descriptor.value)
    ? descriptor.value
    : null;
};

export function createLocalStdioPlanHandlerPort({
  callerAuthorityPort,
  planRuntimePort,
  clock = () => new Date().toISOString(),
}) {
  if (typeof clock !== "function" || utilTypes.isProxy(clock)) {
    throw new TypeError("plan clock must be a trusted function");
  }
  const compile = runtimeMethod(planRuntimePort);

  return Object.freeze({
    async call(toolName, args, requestId) {
      const spec = PLAN_SPECS.get(toolName);
      if (spec === undefined) {
        return failure(null, requestId, "UNKNOWN_TOOL", "unknown planning tool");
      }
      let validated;
      try {
        validated = validateArguments(spec, args);
      } catch {
        return failure(spec, requestId, "INVALID_INPUT", "tool arguments are invalid");
      }
      if (typeof requestId !== "string" || requestId.length === 0) {
        return failure(spec, requestId, "INTERNAL", "request correlation is invalid");
      }

      let authentication;
      try {
        const capability = requireCatalogPlanCapability(
          spec.annotations.capability,
        );
        authentication = await authenticateMutationCaller(
          callerAuthorityPort,
          createAdmissionProjection({
            toolName,
            requestId,
            workspaceId: validated.workspace_id,
            targetRef: targetRef(validated),
            requiredCapability: capability,
          }),
        );
        assertAuthenticatedWorkspace(authentication, validated.workspace_id);
        assertAuthenticatedCapability(authentication, capability);
      } catch (error) {
        if (error instanceof MutationAdmissionError) {
          return failure(spec, requestId, error.errorCode, error.message);
        }
        return failure(spec, requestId, "INTERNAL", "plan admission failed");
      }

      if (compile === null) {
        return outcome(
          resultEnvelope({
            spec,
            requestId,
            workspaceId: validated.workspace_id,
            state: "UNAVAILABLE",
            data: null,
            degradationReason: "the installed plan compiler is unavailable",
            generatedAt: normalizeClockValue(clock()),
          }),
        );
      }

      let compiled;
      let generatedAt;
      try {
        generatedAt = normalizeClockValue(clock());
        compiled = await compile.call(planRuntimePort, {
          authentication,
          generatedAt,
          requestId,
          spec,
          validatedArguments: validated,
        });
        compiled = snapshotCanonicalJson(compiled, "INTERNAL");
      } catch (error) {
        const code = typeof error?.code === "string" ? error.code : null;
        // The workspace boundary can be re-checked while the compiler opens the
        // plan store, after this handler already authenticated the caller. That
        // denial arrives as a MutationAdmissionError, whose code lives on
        // `errorCode` rather than `code`, so it used to fall through into the
        // success-shaped UNAVAILABLE result and disappear. MASTER_SPEC forbids
        // collapsing a workspace denial into runtime unavailability, and the
        // mutating surface already answers WORKSPACE_DENIED here.
        if (
          !utilTypes.isProxy(error) &&
          error instanceof MutationAdmissionError &&
          error.errorCode === "WORKSPACE_DENIED"
        ) {
          return failure(
            spec,
            requestId,
            "WORKSPACE_DENIED",
            "the requested workspace does not match the authenticated caller",
          );
        }
        if (code === "PLAN_IDEMPOTENCY_CONFLICT") {
          return failure(
            spec,
            requestId,
            "IDEMPOTENCY_CONFLICT",
            "idempotency key is already bound to another plan",
          );
        }
        if (code === "PLAN_COMPILATION_REJECTED") {
          return failure(
            spec,
            requestId,
            // The sealed T01 enum carries a dedicated code for a plan the
            // compiler refused, and the canonical Python surface raises exactly
            // that code (application/mcp_planning/handlers.py). Collapsing it
            // into INVALID_REQUEST told the client its request was malformed
            // when the request was well formed and the plan was refused, and it
            // made the reserved CLI exit code 41 unreachable.
            "PLAN_COMPILATION_REJECTED",
            "plan compilation was rejected",
          );
        }
        return outcome(
          resultEnvelope({
            spec,
            requestId,
            workspaceId: validated.workspace_id,
            state: "UNAVAILABLE",
            data: null,
            degradationReason: "the installed plan compiler could not complete",
            generatedAt: generatedAt ?? normalizeClockValue(clock()),
          }),
        );
      }

      if (
        !isPlainRecord(compiled) ||
        !isPlainRecord(compiled.artifact) ||
        !isPlainRecord(compiled.receipt) ||
        typeof compiled.receipt.artifact_id !== "string" ||
        typeof compiled.receipt.receipt_id !== "string" ||
        typeof compiled.receipt.sha256 !== "string"
      ) {
        return failure(spec, requestId, "INTERNAL", "plan runtime returned invalid data");
      }
      return outcome(
        resultEnvelope({
          spec,
          requestId,
          workspaceId: validated.workspace_id,
          state: "READY",
          data: compiled.artifact,
          receipts: [compiled.receipt],
          degradationReason: null,
          generatedAt,
        }),
      );
    },
  });
}
