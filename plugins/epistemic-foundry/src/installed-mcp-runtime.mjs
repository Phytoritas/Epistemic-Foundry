import { types as utilTypes } from "node:util";

const SOURCE_TREE_MODULE = new URL(".", import.meta.url).pathname.endsWith("/src/");
const dependencySpecifier = (bundled, source) => SOURCE_TREE_MODULE ? source : bundled;
const [
  workClassificationModule,
  forgeMutationDispatchModule,
  sessionOpenModule,
  sessionTransitionModule,
  readHandlerModule,
  planHandlerModule,
  mutationAdmissionModule,
  catalogSetModule,
  installedRoutesModule,
  writeHandlerModule,
  workspaceMapModule,
] = await Promise.all([
  import(dependencySpecifier(
    "./foundry-kernel/forge/classifier/work-classification-worker.mjs",
    "../../../packages/foundry-kernel/src/forge/classifier/work-classification-worker.mjs",
  )),
  import(dependencySpecifier(
    "./foundry-kernel/forge/session/installed-forge-mutation-dispatch.mjs",
    "../../../packages/foundry-kernel/src/forge/session/installed-forge-mutation-dispatch.mjs",
  )),
  import(dependencySpecifier(
    "./foundry-kernel/forge/session/session-open-worker.mjs",
    "../../../packages/foundry-kernel/src/forge/session/session-open-worker.mjs",
  )),
  import(dependencySpecifier(
    "./foundry-kernel/forge/session/session-transition-worker.mjs",
    "../../../packages/foundry-kernel/src/forge/session/session-transition-worker.mjs",
  )),
  import(dependencySpecifier(
    "./plugin-host/mcp/read/local-stdio-handler.mjs",
    "../../../packages/plugin-host/src/mcp/read/local-stdio-handler.mjs",
  )),
  import(dependencySpecifier(
    "./plugin-host/mcp/planning/local-stdio-handler.mjs",
    "../../../packages/plugin-host/src/mcp/planning/local-stdio-handler.mjs",
  )),
  import(dependencySpecifier(
    "./plugin-host/mcp/write/admission.mjs",
    "../../../packages/plugin-host/src/mcp/write/admission.mjs",
  )),
  import(dependencySpecifier(
    "./plugin-host/mcp/write/catalog-set.mjs",
    "../../../packages/plugin-host/src/mcp/write/catalog-set.mjs",
  )),
  import(dependencySpecifier(
    "./plugin-host/mcp/write/installed-forge-routes.mjs",
    "../../../packages/plugin-host/src/mcp/write/installed-forge-routes.mjs",
  )),
  import(dependencySpecifier(
    "./plugin-host/mcp/write/local-stdio-handler.mjs",
    "../../../packages/plugin-host/src/mcp/write/local-stdio-handler.mjs",
  )),
  import(dependencySpecifier(
    "./workspace-map/snapshot/index.mjs",
    "../../../packages/workspace-map/src/snapshot/index.mjs",
  )),
]);
const {
  WorkClassificationWorkerError,
} = workClassificationModule;
const {
  InstalledForgeMutationDispatchError,
  createInstalledForgeMutationDispatch,
} = forgeMutationDispatchModule;
const {
  SessionOpenWorkerError,
} = sessionOpenModule;
const {
  SessionTransitionWorkerError,
} = sessionTransitionModule;
const { createLocalStdioHandlerPort } = readHandlerModule;
const { createLocalStdioPlanHandlerPort } = planHandlerModule;
const { MutationAdmissionError } = mutationAdmissionModule;
const { isMutatingTool, mergedToolDescriptors } = catalogSetModule;
const {
  installedForgeMutationProfile,
  installedForgeRouteNames,
} = installedRoutesModule;
const { createLocalStdioWriteHandlerPort } = writeHandlerModule;
const { buildRepositoryWorkspaceMapSnapshot } = workspaceMapModule;
import { createStoreReadModel } from "./store-read-model.mjs";
import {
  StorePlanRuntimeError,
  createStorePlanRuntime,
} from "./store-plan-runtime.mjs";
import {
  StoreDomainMutationRuntimeError,
  createStoreDomainMutationRuntime,
} from "./store-domain-mutation-runtime.mjs";
import { createReconciledInstalledDomainOperationExecutor } from "./installed-domain-operations.mjs";
import * as bundledPythonRuntime from "./python-runtime.mjs";

import {
  PluginForgeRuntimeError,
  createLocalStdioRootWorkspaceAuthorizationPort,
  openPluginForgeRuntime,
  openPluginForgeSessionReadRuntime,
  openPluginForgePlanStoreRuntime,
  openPluginForgeDomainMutationRuntime,
  openPluginForgeStoreReadRuntime,
} from "./installed-forge-runtime.mjs";

export { createLocalStdioRootWorkspaceAuthorizationPort };
import {
  createHealthProjection,
  createStatusProjection,
} from "./runtime-observation.mjs";

const validateBundledDomainArtifact = (...args) => {
  if (typeof bundledPythonRuntime.validateBundledDomainArtifact !== "function") {
    throw new PluginForgeRuntimeError("UNAVAILABLE");
  }
  return bundledPythonRuntime.validateBundledDomainArtifact(...args);
};
const validateBundledDomainArtifacts = (...args) => {
  if (typeof bundledPythonRuntime.validateBundledDomainArtifacts !== "function") {
    throw new PluginForgeRuntimeError("UNAVAILABLE");
  }
  return bundledPythonRuntime.validateBundledDomainArtifacts(...args);
};

const FACTORY_FIELDS = new Set([
  "pluginRoot",
  "pluginData",
  "workspaceRoot",
  "clock",
  "callerAuthorityPort",
  "boundWorkspaceId",
]);
const routeProfile = installedForgeMutationProfile();
const routeNames = routeProfile.state === "READY"
  ? Object.freeze(installedForgeRouteNames())
  : null;
const installedMutationNames = new Set(routeProfile.boundToolNames);
const installedDomainMutationNames = new Set(routeProfile.domainToolNames);
const installedCoreMutationNames = new Set(
  routeNames === null ? [] : Object.values(routeNames),
);
const installedMutationSpecs = new Map(
  mergedToolDescriptors()
    .filter((descriptor) => descriptor.annotations.sideEffectClass === "MUTATING_EFFECT")
    .map((descriptor) => [descriptor.name, descriptor]),
);
const installedPlanNames = new Set(
  mergedToolDescriptors()
    .filter(
      (descriptor) =>
        descriptor.annotations.sideEffectClass === "DURABLE_PLAN_ARTIFACT",
    )
    .map((descriptor) => descriptor.name),
);
const WORKSPACE_DENIED_MESSAGE =
  "the installed service workspace binding is denied";
const REQUIRED_PUBLIC_MUTATION_FIELDS = Object.freeze([
  "dry_run",
  "expected_revision",
  "idempotency_key",
  "approval_record_ids",
]);

const isUnicodeScalarText = (value) => {
  if (typeof value !== "string" || value.length === 0) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) return false;
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
};

const installedToolDescriptors = () =>
  mergedToolDescriptors().map((descriptor) => {
    const inputSchema = structuredClone(descriptor.inputSchema);
    if (Array.isArray(inputSchema?.allOf)) {
      inputSchema.allOf = inputSchema.allOf.filter(
        (entry) => entry?.$ref !== "../common-mutation-input.schema.json",
      );
      if (inputSchema.allOf.length === 0) delete inputSchema.allOf;
    }
    if (inputSchema?.properties !== undefined) {
      delete inputSchema.properties.workspace_id;
    }
    if (Array.isArray(inputSchema?.required)) {
      inputSchema.required = inputSchema.required.filter(
        (field) => field !== "workspace_id",
      );
    }
    if (
      descriptor.annotations.sideEffectClass === "MUTATING_EFFECT" &&
      REQUIRED_PUBLIC_MUTATION_FIELDS.some(
        (field) =>
          !Object.hasOwn(inputSchema?.properties ?? {}, field) ||
          !inputSchema.required?.includes(field),
      )
    ) {
      throw new TypeError(
        "installed mutation descriptor lost a required public field",
      );
    }
    return { ...descriptor, inputSchema };
  });

const bindWorkspaceArguments = (candidate, workspaceId) => {
  if (!isPlainRecord(candidate)) return candidate;
  const snapshot = { workspace_id: workspaceId };
  for (const key of Reflect.ownKeys(candidate)) {
    if (typeof key !== "string") return candidate;
    const descriptor = Object.getOwnPropertyDescriptor(candidate, key);
    if (descriptor === undefined || !("value" in descriptor)) return candidate;
    if (key === "workspace_id") continue;
    snapshot[key] = descriptor.value;
  }
  return Object.freeze(snapshot);
};
const LATCHING_MUTATION_DISPATCH_CODES = new Set([
  "INSTALLED_FORGE_MUTATION_BINDING_INVALID",
  "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
]);
const LATCHING_MUTATION_WORKER_CODES = new Set([
  "MUTATION_RUNTIME_UNAVAILABLE",
  "WORK_CLASSIFICATION_RESULT_INVALID",
  "SESSION_OPEN_RESULT_INVALID",
  "SESSION_TRANSITION_RESULT_INVALID",
]);

const isInstalledMutationWorkerError = (error) =>
  error instanceof WorkClassificationWorkerError ||
  error instanceof SessionOpenWorkerError ||
  error instanceof SessionTransitionWorkerError;

const isPlainRecord = (candidate) => {
  if (
    candidate === null ||
    typeof candidate !== "object" ||
    Array.isArray(candidate) ||
    utilTypes.isProxy(candidate)
  ) {
    return false;
  }
  const prototype = Object.getPrototypeOf(candidate);
  return prototype === Object.prototype || prototype === null;
};

const ownData = (record, key, required = true) => {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) {
    if (required) throw new TypeError(`${key} is required`);
    return undefined;
  }
  if (!("value" in descriptor)) {
    throw new TypeError(`${key} must be an own data property`);
  }
  return descriptor.value;
};

const workspaceDenied = () => {
  throw new MutationAdmissionError(
    "WORKSPACE_DENIED",
    WORKSPACE_DENIED_MESSAGE,
  );
};

const resolveAuthorityResolutionGuard = (authorityPort) => {
  if (authorityPort === null || authorityPort === undefined) return null;
  if (!isPlainRecord(authorityPort)) workspaceDenied();
  const descriptor = Object.getOwnPropertyDescriptor(
    authorityPort,
    "authorizeResolution",
  );
  if (descriptor === undefined) return null;
  if (
    !("value" in descriptor) ||
    typeof descriptor.value !== "function" ||
    utilTypes.isProxy(descriptor.value)
  ) {
    workspaceDenied();
  }
  return descriptor.value;
};

const optionalReadAuthorityPort = (authorityPort) => {
  if (!isPlainRecord(authorityPort)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(
    authorityPort,
    "authorizeRead",
  );
  return descriptor !== undefined &&
    "value" in descriptor &&
    typeof descriptor.value === "function" &&
    !utilTypes.isProxy(descriptor.value)
    ? authorityPort
    : null;
};

/**
 * Compose the installed T01+T02 handler without creating state at startup.
 *
 * READY here means that the closed descriptor set and its concrete dispatch
 * dependencies were composed. It does not claim that every possible resource
 * exists. A fatal open, integrity, or close failure still latches the affected
 * runtime UNAVAILABLE on its first real call.
 */
export function createInstalledMcpRuntime(options) {
  if (!isPlainRecord(options)) {
    throw new TypeError("installed MCP runtime options must be a plain object");
  }
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== "string" || !FACTORY_FIELDS.has(key)) {
      throw new TypeError("installed MCP runtime options contain an unexpected field");
    }
  }

  const pluginRoot = ownData(options, "pluginRoot");
  const pluginData = ownData(options, "pluginData");
  const workspaceRoot = ownData(options, "workspaceRoot");
  const clock = ownData(options, "clock", false) ?? (() => new Date().toISOString());
  const callerAuthorityPort = Object.hasOwn(options, "callerAuthorityPort")
    ? ownData(options, "callerAuthorityPort")
    : null;
  const boundWorkspaceId = Object.hasOwn(options, "boundWorkspaceId")
    ? ownData(options, "boundWorkspaceId")
    : null;
  const callerAuthorityConfigured =
    callerAuthorityPort !== null && callerAuthorityPort !== undefined;
  if (typeof pluginRoot !== "string" || pluginRoot.length === 0) {
    throw new TypeError("pluginRoot must be a non-empty string");
  }
  if (typeof clock !== "function" || utilTypes.isProxy(clock)) {
    throw new TypeError("clock must be a trusted function");
  }
  if (boundWorkspaceId !== null && !isUnicodeScalarText(boundWorkspaceId)) {
    throw new TypeError("boundWorkspaceId must be a non-empty Unicode string or null");
  }

  let closed = false;
  let closeError = null;
  let runtimeCloseFailed = false;
  let storeReadState = "READY";
  let planRuntimeState = "READY";
  let mutationRuntimeState = routeProfile.state === "READY"
    ? "READY"
    : "UNAVAILABLE";
  const reportCloseFailure = () => {
    runtimeCloseFailed = true;
    planRuntimeState = "UNAVAILABLE";
    mutationRuntimeState = "UNAVAILABLE";
  };
  // The exact cause of a pre-write mutation failure, held for exactly one read
  // by the T02 handler. The T02 boundary rejects a symbol payload field
  // (schema-validation.mjs:135-138) and the mutation schemas are closed, so the
  // reason travels beside the payload rather than inside it.
  //
  // It is cleared on dispatch entry so one request's diagnostic can never be
  // reported for another's, and cleared again on read as a second guard. Only
  // the entry clear is load-bearing: removing the read clear alone changes
  // nothing observable, which was measured rather than assumed.
  let pendingFailureReason = null;
  const recordFailureReason = (reason) => {
    pendingFailureReason = typeof reason === "string" && reason.length > 0
      ? reason
      : null;
  };

  const rootWorkspaceAuthorizationPort =
    createLocalStdioRootWorkspaceAuthorizationPort({
      clock,
    });

  const installedResolutionAuthorizer = () => {
    const authorityResolutionGuard =
      resolveAuthorityResolutionGuard(callerAuthorityPort);
    return Object.freeze((resolution, authorizedWorkspaceId) => {
      if (authorityResolutionGuard !== null) {
        let guardResult;
        try {
          guardResult = authorityResolutionGuard.call(
            callerAuthorityPort,
            resolution,
            authorizedWorkspaceId,
          );
        } catch {
          workspaceDenied();
        }
        if (guardResult !== undefined) workspaceDenied();
        return;
      }
      return rootWorkspaceAuthorizationPort.authorizeResolution(
        resolution,
        authorizedWorkspaceId,
      );
    });
  };

  const storeReadPort = Object.freeze({
    fetch(operation, workspaceId, arguments_) {
      let opened = null;
      try {
        opened = (operation === "read_session"
          ? openPluginForgeSessionReadRuntime
          : openPluginForgeStoreReadRuntime)({
          env: runtimeEnvironment(workspaceId),
          clock,
          authorizeResolution: installedResolutionAuthorizer(),
        });
        if (opened.workspaceId !== workspaceId) {
          throw new PluginForgeRuntimeError("UNAVAILABLE");
        }
        const model = createStoreReadModel({
          workspaceId,
          artifactStore: operation === "read_session"
            ? null
            : opened.runtime.artifactStore,
          sessionPort: opened.runtime.sessionPort,
          validateDomainArtifact: validateBundledDomainArtifact,
        });
        const result = model.fetch(operation, workspaceId, arguments_);
        if (
          !isPlainRecord(result) ||
          !new Set(["READY", "EMPTY_CONFIRMED", "DEGRADED", "UNAVAILABLE"]).has(
            result.state,
          )
        ) {
          throw new PluginForgeRuntimeError("UNAVAILABLE");
        }
        return result;
      } catch (error) {
        storeReadState = "UNAVAILABLE";
        throw error;
      } finally {
        if (opened !== null) {
          try {
            opened.close();
          } catch (error) {
            storeReadState = "UNAVAILABLE";
            throw error;
          }
        }
      }
    },
  });

  const runtimeEnvironment = (workspaceId) =>
    Object.freeze({
      PLUGIN_DATA: pluginData,
      EFOUNDRY_WORKSPACE_ROOT: workspaceRoot,
      EFOUNDRY_WORKSPACE_ID: workspaceId,
    });

  const readHandler = createLocalStdioHandlerPort({
    pluginRoot,
    pluginData,
    workspaceRoot,
    buildWorkspaceMapSnapshot: buildRepositoryWorkspaceMapSnapshot,
    // The handler already knows whether it resolved a read authority; it
    // passes `unbound` with every diagnostic. Dropping that argument made the
    // projection report a bound authority inside an envelope the same call had
    // already marked DEGRADED for an unavailable binding.
    statusProjection: (context) =>
      createStatusProjection({
        sessionReadState: storeReadState,
        planRuntimeState,
        mutationRuntimeState,
        callerAuthorityConfigured,
        readAuthorityResolved: context?.unbound !== true,
      }),
    healthProjection: (context) =>
      createHealthProjection({
        sessionReadState: storeReadState,
        planRuntimeState,
        mutationRuntimeState,
        callerAuthorityConfigured,
        readAuthorityResolved: context?.unbound !== true,
      }),
    clock,
    readModelPort: storeReadPort,
    readAuthorityPort: optionalReadAuthorityPort(callerAuthorityPort),
  });

  const storePlanRuntime = createStorePlanRuntime({
    validateDomainArtifact: validateBundledDomainArtifact,
    openPlanStore(workspaceId) {
      return openPluginForgePlanStoreRuntime({
        env: runtimeEnvironment(workspaceId),
        clock,
        authorizeResolution: installedResolutionAuthorizer(),
      });
    },
  });
  const planRuntime = Object.freeze({
    compile(context) {
      try {
        const compiled = storePlanRuntime.compile(context);
        return compiled;
      } catch (error) {
        if (!(error instanceof StorePlanRuntimeError)) {
          planRuntimeState = "UNAVAILABLE";
        }
        throw error;
      }
    },
  });
  const planHandler = createLocalStdioPlanHandlerPort({
    callerAuthorityPort,
    planRuntimePort: planRuntime,
    clock,
  });

  const openDomainStore = (workspaceId) => {
    return openPluginForgeDomainMutationRuntime({
      env: runtimeEnvironment(workspaceId),
      clock,
      authorizeResolution: installedResolutionAuthorizer(),
    });
  };
  const domainMutationRuntime = createStoreDomainMutationRuntime({
    onCloseFailure: reportCloseFailure,
    onFailureReason: recordFailureReason,
    onRuntimeFailure: reportCloseFailure,
    openDomainStore,
    validateDomainArtifact: validateBundledDomainArtifact,
    validateDomainArtifacts: validateBundledDomainArtifacts,
    executeOperation: createReconciledInstalledDomainOperationExecutor({
      pluginData,
      pluginRoot,
      workspaceRoot,
    }),
  });

  const dispatchPort = Object.freeze({
    reportRuntimeIntegrityFailure() {
      mutationRuntimeState = "UNAVAILABLE";
    },
    takeFailureReason() {
      const reason = pendingFailureReason;
      pendingFailureReason = null;
      return reason;
    },
    async execute(toolName, context) {
      // Never let a previous request's diagnostic be reported for this one.
      pendingFailureReason = null;
      if (
        mutationRuntimeState === "UNAVAILABLE" ||
        routeNames === null ||
        runtimeCloseFailed ||
        closed
      ) {
        throw new InstalledForgeMutationDispatchError(
          "INSTALLED_FORGE_MUTATION_UNAVAILABLE",
          "the installed Forge runtime is unavailable",
        );
      }
      if (!installedMutationNames.has(toolName)) {
        throw new InstalledForgeMutationDispatchError(
          "INSTALLED_FORGE_MUTATION_UNAVAILABLE",
          "the installed Forge runtime does not back this mutation tool",
        );
      }
      if (installedDomainMutationNames.has(toolName)) {
        const spec = installedMutationSpecs.get(toolName);
        if (spec === undefined) {
          mutationRuntimeState = "UNAVAILABLE";
          throw new InstalledForgeMutationDispatchError(
            "INSTALLED_FORGE_MUTATION_UNAVAILABLE",
            "the installed domain mutation specification is unavailable",
          );
        }
        try {
          const result = await domainMutationRuntime.execute(toolName, context, spec);
          return result;
        } catch (error) {
          if (
            utilTypes.isProxy(error) ||
            error instanceof PluginForgeRuntimeError ||
            (error instanceof StoreDomainMutationRuntimeError &&
              error.code === "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID")
          ) {
            mutationRuntimeState = "UNAVAILABLE";
            throw new InstalledForgeMutationDispatchError(
              "INSTALLED_FORGE_MUTATION_UNAVAILABLE",
              "the installed domain mutation runtime is unavailable",
            );
          }
          throw error;
        }
      }
      if (!installedCoreMutationNames.has(toolName)) {
        throw new InstalledForgeMutationDispatchError(
          "INSTALLED_FORGE_MUTATION_UNAVAILABLE",
          "the installed Forge runtime does not back this mutation tool",
        );
      }
      if (toolName === routeNames.openToolName) {
        const actor = context.validatedArguments.arguments.actor;
        if (
          actor.actor_id !== context.auth.principal_id ||
          actor.actor_type !== context.auth.principal_type
        ) {
          throw new InstalledForgeMutationDispatchError(
            "INSTALLED_FORGE_MUTATION_INPUT_INVALID",
            "session OPEN actor does not match the authenticated caller",
          );
        }
      }
      if (context.validatedArguments.approval_record_ids.length !== 0) {
        throw new InstalledForgeMutationDispatchError(
          "INSTALLED_FORGE_MUTATION_INPUT_INVALID",
          "installed Forge mutation routes do not accept approval records",
        );
      }
      let opened = null;
      try {
        opened = openPluginForgeRuntime({
          env: runtimeEnvironment(context.auth.workspace_id),
          clock,
          authorizeResolution: installedResolutionAuthorizer(),
          targetRef: context.validatedArguments.target_ref,
        });
        if (opened.workspaceId !== context.auth.workspace_id) {
          mutationRuntimeState = "UNAVAILABLE";
          throw new InstalledForgeMutationDispatchError(
            "INSTALLED_FORGE_MUTATION_UNAVAILABLE",
            "the installed Forge runtime workspace changed",
          );
        }
        const result = await createInstalledForgeMutationDispatch(
          opened.runtime,
          routeNames,
        ).execute(toolName, context);
        return result;
      } catch (error) {
        if (utilTypes.isProxy(error)) {
          mutationRuntimeState = "UNAVAILABLE";
          throw new InstalledForgeMutationDispatchError(
            "INSTALLED_FORGE_MUTATION_UNAVAILABLE",
            "the installed Forge runtime is unavailable",
          );
        }
        if (error instanceof PluginForgeRuntimeError) {
          if (error.code !== "INVALID_INPUT") {
            mutationRuntimeState = "UNAVAILABLE";
          }
          throw new InstalledForgeMutationDispatchError(
            error.code === "INVALID_INPUT"
              ? "INSTALLED_FORGE_MUTATION_INPUT_INVALID"
              : "INSTALLED_FORGE_MUTATION_UNAVAILABLE",
            error.code === "INVALID_INPUT"
              ? "installed Forge mutation input is invalid"
              : "the installed Forge runtime is unavailable",
          );
        }
        if (
          error instanceof InstalledForgeMutationDispatchError &&
          LATCHING_MUTATION_DISPATCH_CODES.has(error.code)
        ) {
          mutationRuntimeState = "UNAVAILABLE";
          throw new InstalledForgeMutationDispatchError(
            "INSTALLED_FORGE_MUTATION_UNAVAILABLE",
            "the installed Forge runtime is unavailable",
          );
        }
        if (
          isInstalledMutationWorkerError(error) &&
          LATCHING_MUTATION_WORKER_CODES.has(error.code)
        ) {
          mutationRuntimeState = "UNAVAILABLE";
          throw new InstalledForgeMutationDispatchError(
            "INSTALLED_FORGE_MUTATION_UNAVAILABLE",
            "the installed Forge runtime is unavailable",
          );
        }
        throw error;
      } finally {
        if (opened !== null) {
          try {
            opened.close();
          } catch {
            reportCloseFailure();
          }
        }
      }
    },
  });

  const writeHandler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort,
    dispatchPort,
    clock,
  });
  const handlerPort = Object.freeze({
    toolDescriptors() {
      return boundWorkspaceId === null
        ? mergedToolDescriptors()
        : installedToolDescriptors();
    },
    call(toolName, args, requestId) {
      if (closed) {
        throw new Error("installed MCP runtime is closed");
      }
      const admittedArguments = boundWorkspaceId === null
        ? args
        : bindWorkspaceArguments(args, boundWorkspaceId);
      if (installedPlanNames.has(toolName)) {
        return planHandler.call(toolName, admittedArguments, requestId);
      }
      return isMutatingTool(toolName)
        ? writeHandler.call(toolName, admittedArguments, requestId)
        : readHandler.call(toolName, admittedArguments, requestId);
    },
  });

  const close = () => {
    if (closed) {
      if (closeError !== null) throw closeError;
      return;
    }
    closed = true;
    if (runtimeCloseFailed && closeError === null) {
      closeError = new Error("installed MCP runtime close failed");
    }
    if (closeError !== null) throw closeError;
  };

  return Object.freeze({ handlerPort, close });
}
