import { createHash } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { types as utilTypes } from "node:util";

const SOURCE_TREE_MODULE = new URL(".", import.meta.url).pathname.endsWith("/src/");
const dependencySpecifier = (bundled, source) => SOURCE_TREE_MODULE ? source : bundled;
const [
  forgeSessionModule,
  serviceProfileModule,
  evolutionPromotionModule,
  effectCoordinatorModule,
  localStdioBindingModule,
  mutationAdmissionModule,
  pathResolutionModule,
] = await Promise.all([
  import(dependencySpecifier(
    "./foundry-kernel/forge/session/index.mjs",
    "../../../packages/foundry-kernel/src/forge/session/index.mjs",
  )),
  import(dependencySpecifier(
    "./foundry-kernel/capabilities/local-installed-service-profile.mjs",
    "../../../packages/foundry-kernel/src/capabilities/local-installed-service-profile.mjs",
  )),
  import(dependencySpecifier(
    "./foundry-kernel/integrations/evolution-promotion/index.mjs",
    "../../../packages/foundry-kernel/src/integrations/evolution-promotion/index.mjs",
  )),
  import(dependencySpecifier(
    "./foundry-kernel/effects/effect-coordinator.mjs",
    "../../../packages/foundry-kernel/src/effects/effect-coordinator.mjs",
  )),
  import(dependencySpecifier(
    "./plugin-host/mcp/read/local-stdio-binding.mjs",
    "../../../packages/plugin-host/src/mcp/read/local-stdio-binding.mjs",
  )),
  import(dependencySpecifier(
    "./plugin-host/mcp/write/admission.mjs",
    "../../../packages/plugin-host/src/mcp/write/admission.mjs",
  )),
  import(dependencySpecifier(
    "./plugin-host/paths/path-resolution.mjs",
    "../../../packages/plugin-host/src/paths/path-resolution.mjs",
  )),
]);
const {
  openInstalledForgeDomainMutationRuntime,
  openInstalledForgeEvolutionExecutionRuntime,
  openInstalledForgeRuntime,
  openInstalledForgeSessionReadRuntime,
  openInstalledForgeStoreReadRuntime,
} = forgeSessionModule;
const {
  LOCAL_INSTALLED_SERVICE_CAPABILITIES,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
} = serviceProfileModule;
const {
  evolutionRunQualificationResourceScope,
  validateEvolutionStageEvaluationResult,
} = evolutionPromotionModule;
const {
  EffectCoordinatorError,
  sealActionIntent,
  sealEffectReceipt,
} = effectCoordinatorModule;
const {
  LocalStdioBindingError,
  loadLocalStdioBinding,
} = localStdioBindingModule;
const { MutationAdmissionError } = mutationAdmissionModule;
const {
  PATH_BOUNDARY,
  PATH_TARGET_MODE,
  PluginPathResolutionError,
  readRootIdentity,
  resolveBoundaryPath,
  resolvePluginPaths,
} = pathResolutionModule;
import * as bundledPythonRuntime from "./python-runtime.mjs";
import {
  EvolutionRunProjectionError,
  writeEvolutionRunProjection,
} from "./run-projection.mjs";

const executeBundledQualifiedEvolutionRunAsync =
  bundledPythonRuntime.executeBundledQualifiedEvolutionRunAsync;
const qualifyBundledEvolutionRunSpec =
  bundledPythonRuntime.qualifyBundledEvolutionRunSpec;
const quiesceBundledEvolutionGenerationAsync =
  bundledPythonRuntime.quiesceBundledEvolutionGenerationAsync;

const AUTHORITY_PRINCIPAL_ID =
  "SVC-PLUGIN-ALPHA-LOCAL-SESSION-AUTHORITY";
const WORKER_PRINCIPAL_ID = "AG-PLUGIN-ALPHA-LOCAL-SESSION-WORKER";
const EVOLUTION_WORKER_PRINCIPAL_ID =
  "AG-PLUGIN-ALPHA-LOCAL-EVOLUTION-WORKER";
const CLASSIFICATION_CAPABILITY = "mcp.write.classification";
const SESSION_CAPABILITY = "mcp.write.session";
const EVOLUTION_CAPABILITIES = Object.freeze([
  "artifact_read",
  "artifact_write",
]);
const EVOLUTION_RESOURCE_SCOPE = "db.evolution_runs";
const EVOLUTION_EXECUTION_CAPABILITY = "evolution.run.execute";
const EVOLUTION_EXECUTION_NODE_ID = "T05-evolution-generation-execution";
const EVOLUTION_EXECUTION_ACTION_TYPE = "evolution.run.generation";
const MAX_EVOLUTION_RUN_SPEC_BYTES = 8 * 1024 * 1024;
const MUTATION_RUNTIME_PROFILE = "mutation";
const EVOLUTION_RUNTIME_PROFILE = "evolution";
const RUNTIME_PROFILES = new Set([
  MUTATION_RUNTIME_PROFILE,
  EVOLUTION_RUNTIME_PROFILE,
]);
const LEASE_DURATION_MILLISECONDS = 300_000;
const MUTATION_POLICY_HASH_PREFIX =
  "PLUGIN_ALPHA_LOCAL_SESSION_POLICY_V1\0";
const EVOLUTION_POLICY_HASH_PREFIX =
  "PLUGIN_ALPHA_LOCAL_EVOLUTION_POLICY_V1\0";
const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WORKSPACE_DENIED_MESSAGE =
  "the installed Forge workspace binding is denied";
const OPEN_OPTION_KEYS = new Set([
  "env",
  "clock",
  "authorizeResolution",
  "evolutionDryRun",
  "evolutionEvaluatorBundleBytes",
  "evolutionHoldoutManifestBytes",
  "evolutionRunSpecBytes",
  "runtimeProfile",
  "targetRef",
]);
const ROOT_WORKSPACE_AUTHORIZATION_OPTION_KEYS = new Set(["clock"]);
const EVOLUTION_EXECUTION_REQUEST_KEYS = new Set([
  "authenticatedExecutionContext",
  "persistedRunId",
]);
const EVOLUTION_EXECUTION_AUTHENTICATION_KEYS = new Set([
  "capability",
  "principal_id",
  "principal_type",
  "workspace_id",
]);
const REQUIRED_ENVIRONMENT_KEYS = Object.freeze([
  "PLUGIN_DATA",
  "EFOUNDRY_WORKSPACE_ROOT",
  "EFOUNDRY_WORKSPACE_ID",
]);
const WRITE_ROOT_BOUNDARIES = Object.freeze([
  PATH_BOUNDARY.PLUGIN_ROOT,
  PATH_BOUNDARY.PLUGIN_DATA,
  PATH_BOUNDARY.WORKSPACE_ROOT,
]);
const COMMON_LEASE_CONTEXT_KEYS = Object.freeze([
  "leaseId",
  "runId",
  "workerPrincipalId",
  "approvalRecordIds",
  "workspaceId",
  "targetRef",
  "semanticFingerprint",
  "idempotencyKey",
  "requestedAt",
]);
const CLASSIFICATION_LEASE_CONTEXT_KEYS = new Set([
  ...COMMON_LEASE_CONTEXT_KEYS,
  "authPrincipalId",
  "argumentsArtifactId",
]);
const OPEN_LEASE_CONTEXT_KEYS = new Set([
  ...COMMON_LEASE_CONTEXT_KEYS,
  "openRequestArtifactId",
]);
const TRANSITION_LEASE_CONTEXT_KEYS = new Set([
  ...COMMON_LEASE_CONTEXT_KEYS,
  "transitionRequestArtifactId",
]);
const EVOLUTION_LEASE_CONTEXT_KEYS = new Set([
  "approvalRecordIds",
  "dryRun",
  "leaseId",
  "requestedAt",
  "runId",
  "runSpecArtifactId",
  "workerPrincipalId",
  "workspaceId",
]);
const ERROR_MESSAGES = Object.freeze({
  INVALID_INPUT: "plugin Forge runtime input is invalid",
  UNAVAILABLE: "installed Forge runtime is unavailable",
});
const RFC3339_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|[+-](\d{2}):(\d{2}))$/u;
const CANONICAL_UTC_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

export class PluginForgeRuntimeError extends Error {
  constructor(code) {
    const stableCode =
      typeof code === "string" && Object.hasOwn(ERROR_MESSAGES, code)
        ? code
        : "UNAVAILABLE";
    super(ERROR_MESSAGES[stableCode]);
    this.name = "PluginForgeRuntimeError";
    this.code = stableCode;
  }
}

export class InstalledEvolutionRunSpecQualificationError extends Error {
  constructor(code) {
    super("the bundled EvolutionRunSpec authority refused the submitted document");
    this.name = "InstalledEvolutionRunSpecQualificationError";
    this.code =
      typeof code === "string" && code.length > 0
        ? code
        : "BUNDLED_VALIDATION_FAILED";
  }
}

const invalidInput = () => {
  throw new PluginForgeRuntimeError("INVALID_INPUT");
};

const unavailable = () => {
  throw new PluginForgeRuntimeError("UNAVAILABLE");
};

const workspaceDenied = () => {
  throw new MutationAdmissionError(
    "WORKSPACE_DENIED",
    WORKSPACE_DENIED_MESSAGE,
  );
};

// D03 revalidates its entire tree on every read, so a replay that resolves
// the same artifacts repeatedly pays that cost once per read. When the
// runtime exposes a bounded snapshot, run the pure-read section inside it so
// the store is validated once and that verdict is reused. A runtime without
// the capability keeps the previous per-read behaviour.
const readWithArtifactSnapshot = (runtime, read) => {
  const snapshot = runtime.readArtifactSnapshot;
  if (typeof snapshot !== "function" || utilTypes.isProxy(snapshot)) {
    return read();
  }
  return snapshot(read);
};

const requirePlainRecord = (candidate, { allowProcessEnvironment = false } = {}) => {
  if (
    candidate === null ||
    typeof candidate !== "object" ||
    Array.isArray(candidate) ||
    utilTypes.isProxy(candidate)
  ) {
    invalidInput();
  }
  const prototype = Object.getPrototypeOf(candidate);
  if (
    prototype !== Object.prototype &&
    prototype !== null &&
    !(allowProcessEnvironment && candidate === process.env)
  ) {
    invalidInput();
  }
  return candidate;
};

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

const readDataProperty = (record, key, { required = true } = {}) => {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) {
    if (required) invalidInput();
    return undefined;
  }
  if (!("value" in descriptor)) invalidInput();
  return descriptor.value;
};

const rejectUnexpectedKeys = (record, allowedKeys) => {
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== "string" || !allowedKeys.has(key)) invalidInput();
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !("value" in descriptor)) invalidInput();
  }
};

const hasOnlyUnicodeScalars = (value) => {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
};

const readEnvironment = (candidate) => {
  const env = requirePlainRecord(candidate, { allowProcessEnvironment: true });
  for (const key of Reflect.ownKeys(env)) {
    if (typeof key !== "string") invalidInput();
    const descriptor = Object.getOwnPropertyDescriptor(env, key);
    if (
      descriptor === undefined ||
      !("value" in descriptor) ||
      typeof descriptor.value !== "string"
    ) {
      invalidInput();
    }
  }

  const values = Object.fromEntries(
    REQUIRED_ENVIRONMENT_KEYS.map((key) => [key, readDataProperty(env, key)]),
  );
  if (
    values.PLUGIN_DATA.length === 0 ||
    values.EFOUNDRY_WORKSPACE_ROOT.length === 0 ||
    values.EFOUNDRY_WORKSPACE_ID.length < 3 ||
    values.EFOUNDRY_WORKSPACE_ID.length > 128 ||
    !hasOnlyUnicodeScalars(values.EFOUNDRY_WORKSPACE_ID)
  ) {
    invalidInput();
  }
  return Object.freeze({
    pluginData: values.PLUGIN_DATA,
    workspaceRoot: values.EFOUNDRY_WORKSPACE_ROOT,
    workspaceId: values.EFOUNDRY_WORKSPACE_ID,
  });
};

const defaultClock = Object.freeze(() => new Date().toISOString());

const normalizeOptions = (candidate) => {
  const options = candidate === undefined ? {} : requirePlainRecord(candidate);
  rejectUnexpectedKeys(options, OPEN_OPTION_KEYS);

  const configuredEnvironment = readDataProperty(options, "env", { required: false });
  const configuredClock = readDataProperty(options, "clock", { required: false });
  const configuredResolutionAuthority = readDataProperty(
    options,
    "authorizeResolution",
    { required: false },
  );
  const configuredTargetRef = readDataProperty(options, "targetRef", {
    required: false,
  });
  const configuredRuntimeProfile = readDataProperty(options, "runtimeProfile", {
    required: false,
  });
  const configuredEvolutionDryRun = readDataProperty(
    options,
    "evolutionDryRun",
    { required: false },
  );
  const configuredEvolutionEvaluatorBundleBytes = readDataProperty(
    options,
    "evolutionEvaluatorBundleBytes",
    { required: false },
  );
  const configuredEvolutionHoldoutManifestBytes = readDataProperty(
    options,
    "evolutionHoldoutManifestBytes",
    { required: false },
  );
  const configuredEvolutionRunSpecBytes = readDataProperty(
    options,
    "evolutionRunSpecBytes",
    { required: false },
  );
  const runtimeProfile = configuredRuntimeProfile ?? MUTATION_RUNTIME_PROFILE;
  const clock = configuredClock === undefined ? defaultClock : configuredClock;
  if (typeof clock !== "function" || utilTypes.isProxy(clock)) invalidInput();
  if (!RUNTIME_PROFILES.has(runtimeProfile)) invalidInput();
  const evolutionOnly = runtimeProfile === EVOLUTION_RUNTIME_PROFILE;
  const configuredEvolutionMaterials = [
    configuredEvolutionRunSpecBytes,
    configuredEvolutionEvaluatorBundleBytes,
    configuredEvolutionHoldoutManifestBytes,
  ];
  if (
    evolutionOnly !== (typeof configuredEvolutionDryRun === "boolean") ||
    configuredEvolutionMaterials.some(
      (bytes) => evolutionOnly !== Buffer.isBuffer(bytes),
    )
  ) {
    invalidInput();
  }
  if (
    evolutionOnly &&
    configuredEvolutionMaterials.some(
      (bytes) =>
        utilTypes.isProxy(bytes) ||
        Object.getPrototypeOf(bytes) !== Buffer.prototype ||
        bytes.byteLength === 0 ||
        bytes.byteLength > MAX_EVOLUTION_RUN_SPEC_BYTES,
    )
  ) {
    invalidInput();
  }
  if (
    configuredResolutionAuthority !== undefined &&
    (typeof configuredResolutionAuthority !== "function" ||
      utilTypes.isProxy(configuredResolutionAuthority))
  ) {
    invalidInput();
  }

  return Object.freeze({
    environment: readEnvironment(
      configuredEnvironment === undefined ? process.env : configuredEnvironment,
    ),
    clock,
    authorizeResolution:
      configuredResolutionAuthority === undefined
        ? null
        : configuredResolutionAuthority,
    runtimeProfile,
    targetRef: configuredTargetRef ?? null,
    evolutionDryRun: configuredEvolutionDryRun ?? null,
    evolutionEvaluatorBundleBytes: evolutionOnly
      ? Buffer.from(configuredEvolutionEvaluatorBundleBytes)
      : null,
    evolutionHoldoutManifestBytes: evolutionOnly
      ? Buffer.from(configuredEvolutionHoldoutManifestBytes)
      : null,
    evolutionRunSpecBytes: evolutionOnly
      ? Buffer.from(configuredEvolutionRunSpecBytes)
      : null,
  });
};

const dependencyCodeIs = (error, expected) => {
  if (
    error === null ||
    !["object", "function"].includes(typeof error) ||
    utilTypes.isProxy(error)
  ) {
    return false;
  }
  const descriptor = Object.getOwnPropertyDescriptor(error, "code");
  return descriptor !== undefined && "value" in descriptor && descriptor.value === expected;
};

const denyDetectedRootChange = (error) => {
  if (
    !utilTypes.isProxy(error) &&
    error instanceof PluginPathResolutionError &&
    dependencyCodeIs(error, "BOUNDARY_ROOT_CHANGED")
  ) {
    workspaceDenied();
  }
};

const boundaryPath = (resolution, relativePath, targetMode) =>
  resolveBoundaryPath(resolution, {
    boundary: PATH_BOUNDARY.PLUGIN_DATA,
    relativePath,
    targetMode,
  });

const requireOrdinaryDirectory = (candidate) => {
  let stats;
  try {
    stats = lstatSync(candidate);
  } catch {
    unavailable();
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) unavailable();
};

const requireOrdinaryFile = (candidate) => {
  let stats;
  try {
    stats = lstatSync(candidate);
  } catch {
    unavailable();
  }
  if (!stats.isFile() || stats.isSymbolicLink()) unavailable();
};

const ensureFinalDirectory = (resolution, relativePath) => {
  let createTarget = null;
  try {
    createTarget = boundaryPath(resolution, relativePath, PATH_TARGET_MODE.CREATE);
  } catch (error) {
    denyDetectedRootChange(error);
    if (!dependencyCodeIs(error, "PATH_TARGET_EXISTS")) unavailable();
  }

  if (createTarget !== null) {
    try {
      mkdirSync(createTarget.canonicalPath, { recursive: false, mode: 0o700 });
    } catch (error) {
      if (!dependencyCodeIs(error, "EEXIST")) unavailable();
    }
  }

  let existing;
  try {
    existing = boundaryPath(resolution, relativePath, PATH_TARGET_MODE.EXISTING);
  } catch (error) {
    denyDetectedRootChange(error);
    unavailable();
  }
  requireOrdinaryDirectory(existing.canonicalPath);
  return existing;
};

const resolveRoots = (environment) => {
  try {
    return resolvePluginPaths({
      pluginRoot: PLUGIN_ROOT,
      pluginData: environment.pluginData,
      workspaceRoot: environment.workspaceRoot,
    });
  } catch {
    unavailable();
  }
};

const resolveWriteRoots = (environment, resolutionAuthorityConfigured) => {
  try {
    return resolvePluginPaths({
      pluginRoot: PLUGIN_ROOT,
      pluginData: environment.pluginData,
      workspaceRoot: environment.workspaceRoot,
    });
  } catch {
    if (resolutionAuthorityConfigured) workspaceDenied();
    unavailable();
  }
};

const assertWriteResolutionCurrent = (resolution) => {
  try {
    for (const boundary of WRITE_ROOT_BOUNDARIES) {
      readRootIdentity(resolution, boundary);
    }
  } catch (error) {
    denyDetectedRootChange(error);
    unavailable();
  }
};

/**
 * Revalidate the installed root/workspace binding immediately before a write.
 * LOCAL_STDIO_READ_V1 remains read-only and never authenticates a write caller.
 */
export const createLocalStdioRootWorkspaceAuthorizationPort = (
  options = undefined,
) => {
  const candidate = options === undefined ? {} : requirePlainRecord(options);
  rejectUnexpectedKeys(candidate, ROOT_WORKSPACE_AUTHORIZATION_OPTION_KEYS);
  const configuredClock = readDataProperty(candidate, "clock", {
    required: false,
  });
  const clock = configuredClock === undefined ? defaultClock : configuredClock;
  if (typeof clock !== "function" || utilTypes.isProxy(clock)) invalidInput();

  return Object.freeze({
    authorizeResolution(resolution, workspaceId) {
      if (typeof workspaceId !== "string" || workspaceId.length === 0) {
        invalidInput();
      }
      let binding;
      try {
        binding = loadLocalStdioBinding({ resolution, now: clock() });
      } catch (error) {
        if (
          !utilTypes.isProxy(error) &&
          (error instanceof LocalStdioBindingError ||
            error instanceof PluginPathResolutionError)
        ) {
          workspaceDenied();
        }
        unavailable();
      }
      if (binding.workspace_id !== workspaceId) {
        workspaceDenied();
      }
    },
  });
};

const resolveExistingStatePaths = (resolution) => {
  let database;
  let artifacts;
  try {
    artifacts = boundaryPath(
      resolution,
      "forge/artifacts",
      PATH_TARGET_MODE.EXISTING,
    );
    database = boundaryPath(
      resolution,
      "forge/state.sqlite3",
      PATH_TARGET_MODE.EXISTING,
    );
  } catch {
    unavailable();
  }
  requireOrdinaryDirectory(artifacts.canonicalPath);
  requireOrdinaryFile(database.canonicalPath);
  return Object.freeze({
    artifactRoot: artifacts.canonicalPath,
    databasePath: database.canonicalPath,
  });
};

const resolveExistingDatabasePath = (resolution) => {
  let database;
  try {
    database = boundaryPath(
      resolution,
      "forge/state.sqlite3",
      PATH_TARGET_MODE.EXISTING,
    );
  } catch {
    unavailable();
  }
  requireOrdinaryFile(database.canonicalPath);
  return database.canonicalPath;
};

const D01_HASH_BUFFER_SIZE = 1024 * 1024;

const ordinaryPathIdentity = (candidate, expectedKind) => {
  let stats;
  try {
    stats = lstatSync(candidate, { bigint: true });
  } catch {
    unavailable();
  }
  const validKind = expectedKind === "directory"
    ? stats.isDirectory()
    : stats.isFile();
  if (!validKind || stats.isSymbolicLink()) unavailable();
  return Object.freeze({
    device: stats.dev.toString(),
    inode: stats.ino.toString(),
    size: stats.size.toString(),
    modified: stats.mtimeNs.toString(),
    changed: stats.ctimeNs.toString(),
  });
};

const samePathIdentity = (left, right) =>
  left.device === right.device &&
  left.inode === right.inode &&
  left.size === right.size &&
  left.modified === right.modified &&
  left.changed === right.changed;

// Absent, or present and empty. Only a sidecar that can physically hold a
// frame is evidence of content the main file does not have.
const sidecarHoldsNoFrames = (candidate) => {
  let stats;
  try {
    stats = lstatSync(candidate);
  } catch (error) {
    if (dependencyCodeIs(error, "ENOENT")) return true;
    unavailable();
  }
  if (!stats.isFile() || stats.isSymbolicLink()) unavailable();
  return stats.size === 0n || stats.size === 0;
};

// D01 is read through `immutable=1`, which tells SQLite to ignore the WAL
// entirely. That is safe only while the main file already holds every
// committed row, so this gate has to establish exactly that.
//
// It cannot be replaced by the surrounding double hash. A WAL commit does not
// touch the main file, so its dev/ino/size/mtimeNs/ctimeNs and its sha256 are
// unchanged across commits. Measured: 200 committed rows sitting in an
// 824032-byte -wal left the main file byte-identical, and the immutable read
// returned 15 of 215 rows with no error. The hash is structurally blind here.
//
// The discriminator is the -wal's size, not the mere existence of sidecars:
//   - absent, or 0 bytes -> no frame fits; a WAL header alone is 32 bytes and
//     a frame header another 24, so there is nothing the main file is missing
//   - larger than 0 -> frames may be present and unreplayed, and an immutable
//     read would silently return a stale snapshot, so refuse
//
// `-shm` is deliberately not a discriminator. It is the WAL index in shared
// memory and carries no committed rows; SQLite rebuilds it from the -wal.
// Rejecting on its presence refused a fully checkpointed database and left
// every installed store read permanently UNAVAILABLE after any process exited
// without dropping the last connection. `-journal` stays rejected because a
// rollback journal on a WAL database is not a state this runtime writes.
const requireCheckpointedD01 = (databasePath) => {
  if (
    !sidecarHoldsNoFrames(`${databasePath}-wal`) ||
    !sidecarHoldsNoFrames(`${databasePath}-journal`)
  ) {
    unavailable();
  }
};

const hashOrdinaryFile = (candidate) => {
  const descriptor = openSync(candidate, "r");
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(D01_HASH_BUFFER_SIZE);
  let failure = null;
  try {
    while (true) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      digest.update(buffer.subarray(0, bytesRead));
    }
  } catch (error) {
    failure = error;
  }
  try {
    closeSync(descriptor);
  } catch (error) {
    if (failure === null) failure = error;
  }
  if (failure !== null) unavailable();
  return `sha256:${digest.digest("hex")}`;
};

const observeStableD01 = (resolution, databasePath) => {
  requireCheckpointedD01(databasePath);
  const identityBefore = ordinaryPathIdentity(databasePath, "file");
  const contentHash = hashOrdinaryFile(databasePath);
  const identityAfter = ordinaryPathIdentity(databasePath, "file");
  requireCheckpointedD01(databasePath);
  assertWriteResolutionCurrent(resolution);
  if (!samePathIdentity(identityBefore, identityAfter)) unavailable();
  return Object.freeze({
    contentHash,
    identity: identityAfter,
  });
};

const createD01ImmutableReadGuard = (resolution, databasePath) => {
  const source = observeStableD01(resolution, databasePath);
  let verified = false;
  return Object.freeze({
    databasePath,
    verify() {
      if (verified) return;
      const current = observeStableD01(resolution, databasePath);
      if (
        !samePathIdentity(source.identity, current.identity) ||
        source.contentHash !== current.contentHash
      ) {
        unavailable();
      }
      verified = true;
    },
  });
};

const bindD01ImmutableReadGuard = (runtime, guard) => {
  let attempted = false;
  let closeError = null;
  return Object.freeze({
    ...runtime,
    close() {
      if (attempted) {
        if (closeError !== null) throw closeError;
        return;
      }
      attempted = true;
      try {
        runtime.close();
      } catch (error) {
        closeError = error;
      }
      try {
        guard.verify();
      } catch (error) {
        if (closeError === null) closeError = error;
      }
      if (closeError !== null) throw closeError;
    },
  });
};

const resolveWritableStatePaths = (resolution) => {
  ensureFinalDirectory(resolution, "forge");
  const artifacts = ensureFinalDirectory(resolution, "forge/artifacts");

  let database;
  try {
    database = boundaryPath(
      resolution,
      "forge/state.sqlite3",
      PATH_TARGET_MODE.CREATE,
    );
  } catch (error) {
    denyDetectedRootChange(error);
    if (!dependencyCodeIs(error, "PATH_TARGET_EXISTS")) unavailable();
    try {
      database = boundaryPath(
        resolution,
        "forge/state.sqlite3",
        PATH_TARGET_MODE.EXISTING,
      );
    } catch (existingError) {
      denyDetectedRootChange(existingError);
      unavailable();
    }
    requireOrdinaryFile(database.canonicalPath);
  }

  return Object.freeze({
    artifactRoot: artifacts.canonicalPath,
    databasePath: database.canonicalPath,
  });
};

const exactResourceScope = (workspaceId, targetRef) =>
  `${workspaceId}:${targetRef}`;

const policyHash = (
  workspaceId,
  targetRef,
  runtimeProfile,
  evolutionResourceScope,
) =>
  `sha256:${createHash("sha256")
    .update(
      runtimeProfile === EVOLUTION_RUNTIME_PROFILE
        ? `${EVOLUTION_POLICY_HASH_PREFIX}${workspaceId}\0${targetRef}\0${evolutionResourceScope}`
        : `${MUTATION_POLICY_HASH_PREFIX}${workspaceId}\0${targetRef}`,
      "utf8",
    )
    .digest("hex")}`;

const capabilityPolicy = (
  workspaceId,
  targetRef,
  runtimeProfile,
  evolutionResourceScope,
) => {
  const empty = () => Object.freeze([]);
  const authorityCapabilities = Object.freeze(["capability:issue"]);
  const workerCapabilities = Object.freeze([
    CLASSIFICATION_CAPABILITY,
    SESSION_CAPABILITY,
  ]);
  const workerScopes = Object.freeze([
    exactResourceScope(workspaceId, targetRef),
  ]);
  const evolutionOnly = runtimeProfile === EVOLUTION_RUNTIME_PROFILE;
  if (
    evolutionOnly !==
    (typeof evolutionResourceScope === "string" &&
      evolutionResourceScope.length > 0)
  ) {
    invalidInput();
  }
  const evolutionScopes = evolutionOnly
    ? Object.freeze([evolutionResourceScope])
    : empty();
  const authorityPrincipal = Object.freeze({
    principal_id: AUTHORITY_PRINCIPAL_ID,
    principal_type: "service",
    identity_class: "service",
    capabilities: authorityCapabilities,
    resource_scopes: empty(),
    authority_role: null,
    approval_types: empty(),
  });
  const mutationPrincipal = Object.freeze({
    principal_id: WORKER_PRINCIPAL_ID,
    principal_type: "agent",
    identity_class: "agent",
    capabilities: workerCapabilities,
    resource_scopes: workerScopes,
    authority_role: null,
    approval_types: empty(),
  });
  const evolutionPrincipal = Object.freeze({
    principal_id: EVOLUTION_WORKER_PRINCIPAL_ID,
    principal_type: "agent",
    identity_class: "agent",
    capabilities: EVOLUTION_CAPABILITIES,
    resource_scopes: evolutionScopes,
    authority_role: null,
    approval_types: empty(),
  });
  const capabilityRules = evolutionOnly
    ? [
        Object.freeze({
          capability: "capability:issue",
          required_approval_type: null,
        }),
        Object.freeze({
          capability: EVOLUTION_CAPABILITIES[0],
          required_approval_type: null,
        }),
        Object.freeze({
          capability: EVOLUTION_CAPABILITIES[1],
          required_approval_type: null,
        }),
      ]
    : [
        Object.freeze({
          capability: "capability:issue",
          required_approval_type: null,
        }),
        Object.freeze({
          capability: CLASSIFICATION_CAPABILITY,
          required_approval_type: null,
        }),
        Object.freeze({
          capability: SESSION_CAPABILITY,
          required_approval_type: null,
        }),
      ];
  return Object.freeze({
    policy_hash: policyHash(
      workspaceId,
      targetRef,
      runtimeProfile,
      evolutionResourceScope,
    ),
    principals: Object.freeze([
      authorityPrincipal,
      evolutionOnly ? evolutionPrincipal : mutationPrincipal,
    ]),
    subjects: empty(),
    approval_rules: empty(),
    capability_rules: Object.freeze(capabilityRules),
  });
};

const requireExactLeaseContext = (
  candidate,
  workspaceId,
  targetRef,
  allowedKeys,
) => {
  const context = requirePlainRecord(candidate);
  rejectUnexpectedKeys(context, allowedKeys);
  if (Reflect.ownKeys(context).length !== allowedKeys.size) invalidInput();

  const leaseId = readDataProperty(context, "leaseId");
  const runId = readDataProperty(context, "runId");
  const workerPrincipalId = readDataProperty(context, "workerPrincipalId");
  const contextWorkspaceId = readDataProperty(context, "workspaceId");
  const contextTargetRef = readDataProperty(context, "targetRef");
  const requestedAt = readDataProperty(context, "requestedAt");
  const approvalRecordIds = readDataProperty(context, "approvalRecordIds");
  if (
    typeof leaseId !== "string" ||
    leaseId.length < 3 ||
    leaseId.length > 128 ||
    typeof runId !== "string" ||
    runId.length === 0 ||
    workerPrincipalId !== WORKER_PRINCIPAL_ID ||
    contextWorkspaceId !== workspaceId ||
    contextTargetRef !== targetRef ||
    typeof requestedAt !== "string" ||
    !Array.isArray(approvalRecordIds) ||
    utilTypes.isProxy(approvalRecordIds) ||
    Object.getPrototypeOf(approvalRecordIds) !== Array.prototype ||
    approvalRecordIds.length !== 0 ||
    Reflect.ownKeys(approvalRecordIds).some((key) => key !== "length")
  ) {
    invalidInput();
  }

  return Object.freeze({
    leaseId,
    requestedAt,
    runId,
    workerPrincipalId,
  });
};

const requireExactEvolutionLeaseContext = (
  candidate,
  workspaceId,
  binding,
) => {
  const context = requirePlainRecord(candidate);
  rejectUnexpectedKeys(context, EVOLUTION_LEASE_CONTEXT_KEYS);
  if (Reflect.ownKeys(context).length !== EVOLUTION_LEASE_CONTEXT_KEYS.size) {
    invalidInput();
  }
  const leaseId = readDataProperty(context, "leaseId");
  const dryRun = readDataProperty(context, "dryRun");
  const runId = readDataProperty(context, "runId");
  const runSpecArtifactId = readDataProperty(context, "runSpecArtifactId");
  const workerPrincipalId = readDataProperty(context, "workerPrincipalId");
  const contextWorkspaceId = readDataProperty(context, "workspaceId");
  const requestedAt = readDataProperty(context, "requestedAt");
  const approvalRecordIds = readDataProperty(context, "approvalRecordIds");
  if (
    typeof leaseId !== "string" ||
    leaseId.length < 3 ||
    leaseId.length > 128 ||
    dryRun !== binding.dryRun ||
    runId !== binding.identity.evolution_run_id ||
    typeof runSpecArtifactId !== "string" ||
    runSpecArtifactId.length < 3 ||
    runSpecArtifactId.length > 128 ||
    workerPrincipalId !== EVOLUTION_WORKER_PRINCIPAL_ID ||
    contextWorkspaceId !== workspaceId ||
    typeof requestedAt !== "string" ||
    !Array.isArray(approvalRecordIds) ||
    utilTypes.isProxy(approvalRecordIds) ||
    Object.getPrototypeOf(approvalRecordIds) !== Array.prototype ||
    approvalRecordIds.length !== 0 ||
    Reflect.ownKeys(approvalRecordIds).some((key) => key !== "length")
  ) {
    invalidInput();
  }
  return Object.freeze({
    dryRun,
    leaseId,
    requestedAt,
    runId,
    workerPrincipalId,
  });
};

const leaseExpiry = (requestedAt) => {
  const match = RFC3339_PATTERN.exec(requestedAt);
  if (match === null) invalidInput();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  const offsetHour = match[8] === undefined ? 0 : Number(match[8]);
  const offsetMinute = match[9] === undefined ? 0 : Number(match[9]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthLengths = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > monthLengths[month - 1] ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59 ||
    (fraction.length > 3 && /[^0]/u.test(fraction.slice(3)))
  ) {
    invalidInput();
  }

  const requestedMilliseconds = Date.parse(requestedAt);
  if (!Number.isFinite(requestedMilliseconds)) invalidInput();
  const expiresMilliseconds = requestedMilliseconds + LEASE_DURATION_MILLISECONDS;
  let expiresAt;
  try {
    expiresAt = new Date(expiresMilliseconds).toISOString();
  } catch {
    invalidInput();
  }
  if (
    !CANONICAL_UTC_PATTERN.test(expiresAt) ||
    Number(expiresAt.slice(0, 4)) < 1 ||
    Date.parse(expiresAt) - requestedMilliseconds !== LEASE_DURATION_MILLISECONDS
  ) {
    invalidInput();
  }
  return expiresAt;
};

const mutationRuntime = (
  workspaceId,
  targetRef,
  capability,
  leaseContextKeys,
) => {
  const leaseCommandFactory = (candidate) => {
    const context = requireExactLeaseContext(
      candidate,
      workspaceId,
      targetRef,
      leaseContextKeys,
    );
    return Object.freeze({
      lease_id: context.leaseId,
      run_id: context.runId,
      principal_id: context.workerPrincipalId,
      capabilities: Object.freeze([capability]),
      resource_scopes: Object.freeze([
        exactResourceScope(workspaceId, targetRef),
      ]),
      expires_at: leaseExpiry(context.requestedAt),
      approval_ids: Object.freeze([]),
    });
  };
  Object.freeze(leaseCommandFactory);
  return Object.freeze({
    authorityPrincipalId: AUTHORITY_PRINCIPAL_ID,
    workerPrincipalId: WORKER_PRINCIPAL_ID,
    leaseCommandFactory,
  });
};

const classificationRuntime = (workspaceId, targetRef) =>
  mutationRuntime(
    workspaceId,
    targetRef,
    CLASSIFICATION_CAPABILITY,
    CLASSIFICATION_LEASE_CONTEXT_KEYS,
  );

const openRuntime = (workspaceId, targetRef) =>
  mutationRuntime(
    workspaceId,
    targetRef,
    SESSION_CAPABILITY,
    OPEN_LEASE_CONTEXT_KEYS,
  );

const transitionRuntime = (workspaceId, targetRef) =>
  mutationRuntime(
    workspaceId,
    targetRef,
    SESSION_CAPABILITY,
    TRANSITION_LEASE_CONTEXT_KEYS,
  );

const qualifyInstalledEvolutionRunMaterials = Object.freeze((
  runSpecBytes,
  evaluatorBundleBytes,
  holdoutManifestBytes,
) => {
  const result = qualifyBundledEvolutionRunSpec(
    runSpecBytes,
    evaluatorBundleBytes,
    holdoutManifestBytes,
    { root: PLUGIN_ROOT },
  );
  if (
    result.ok === true &&
    Buffer.isBuffer(result.canonicalBytes) &&
    typeof result.evaluatorBundleHash === "string" &&
    typeof result.holdoutManifestHash === "string" &&
    result.identity !== null &&
    typeof result.identity === "object"
  ) {
    return Object.freeze({
      canonicalBytes: Buffer.from(result.canonicalBytes),
      evaluatorBundleHash: result.evaluatorBundleHash,
      holdoutManifestHash: result.holdoutManifestHash,
      identity: result.identity,
    });
  }
  throw new InstalledEvolutionRunSpecQualificationError(result.error_code);
});

const prepareEvolutionRuntimeBinding = (
  workspaceId,
  runSpecBytes,
  evaluatorBundleBytes,
  holdoutManifestBytes,
  dryRun,
) => {
  const qualification = qualifyInstalledEvolutionRunMaterials(
    runSpecBytes,
    evaluatorBundleBytes,
    holdoutManifestBytes,
  );
  const resourceScope = evolutionRunQualificationResourceScope(
    workspaceId,
    qualification.identity.evolution_run_id,
    dryRun,
  );
  return Object.freeze({
    canonicalBytes: Buffer.from(qualification.canonicalBytes),
    dryRun,
    evaluatorBundleHash: qualification.evaluatorBundleHash,
    holdoutManifestHash: qualification.holdoutManifestHash,
    identity: qualification.identity,
    resourceScope,
    sourceEvaluatorBundleBytes: Buffer.from(evaluatorBundleBytes),
    sourceHoldoutManifestBytes: Buffer.from(holdoutManifestBytes),
    sourceRunSpecBytes: Buffer.from(runSpecBytes),
  });
};

const evolutionRuntime = (workspaceId, binding) => {
  const leaseCommandFactory = (candidate) => {
    const context = requireExactEvolutionLeaseContext(
      candidate,
      workspaceId,
      binding,
    );
    return Object.freeze({
      lease_id: context.leaseId,
      run_id: context.runId,
      principal_id: context.workerPrincipalId,
      capabilities: EVOLUTION_CAPABILITIES,
      resource_scopes: Object.freeze([binding.resourceScope]),
      expires_at: leaseExpiry(context.requestedAt),
      approval_ids: Object.freeze([]),
    });
  };
  Object.freeze(leaseCommandFactory);
  const qualifyRunMaterials = Object.freeze((
    runSpecBytes,
    evaluatorBundleBytes,
    holdoutManifestBytes,
  ) => {
    const supplied = [
      [runSpecBytes, binding.sourceRunSpecBytes],
      [evaluatorBundleBytes, binding.sourceEvaluatorBundleBytes],
      [holdoutManifestBytes, binding.sourceHoldoutManifestBytes],
    ];
    if (supplied.some(([bytes, expected]) =>
      !Buffer.isBuffer(bytes) ||
      utilTypes.isProxy(bytes) ||
      Object.getPrototypeOf(bytes) !== Buffer.prototype ||
      !bytes.equals(expected))) {
      throw new InstalledEvolutionRunSpecQualificationError(
        "RUNTIME_INTEGRITY_FAILED",
      );
    }
    return Object.freeze({
      canonicalBytes: Buffer.from(binding.canonicalBytes),
      evaluatorBundleHash: binding.evaluatorBundleHash,
      holdoutManifestHash: binding.holdoutManifestHash,
      identity: binding.identity,
    });
  });
  return Object.freeze({
    authorityPrincipalId: AUTHORITY_PRINCIPAL_ID,
    workerPrincipalId: EVOLUTION_WORKER_PRINCIPAL_ID,
    leaseCommandFactory,
    qualifyRunMaterials,
  });
};

const closeOnce = (runtime) => {
  let attempted = false;
  let closeError = null;
  const close = () => {
    if (attempted) {
      if (closeError !== null) throw closeError;
      return;
    }
    attempted = true;
    try {
      runtime.close();
    } catch {
      closeError = new PluginForgeRuntimeError("UNAVAILABLE");
      throw closeError;
    }
  };
  return Object.freeze(close);
};

const readRuntimeView = (runtime) =>
  Object.freeze({
    artifactStore: Object.freeze({
      enumerateReceipts: runtime.artifactStore.enumerateReceipts,
      readManifest: runtime.artifactStore.readManifest,
      resolveReceipt: runtime.artifactStore.resolveReceipt,
    }),
    sessionPort: runtime.sessionPort,
  });

const sessionReadRuntimeView = (runtime) =>
  Object.freeze({ sessionPort: runtime.sessionPort });

const requireEvolutionExecutionRequest = (candidate, workspaceId) => {
  const request = requirePlainRecord(candidate);
  rejectUnexpectedKeys(request, EVOLUTION_EXECUTION_REQUEST_KEYS);
  if (Reflect.ownKeys(request).length !== EVOLUTION_EXECUTION_REQUEST_KEYS.size) {
    invalidInput();
  }
  const persistedRunId = readDataProperty(request, "persistedRunId");
  const authentication = requirePlainRecord(
    readDataProperty(request, "authenticatedExecutionContext"),
  );
  rejectUnexpectedKeys(
    authentication,
    EVOLUTION_EXECUTION_AUTHENTICATION_KEYS,
  );
  if (
    Reflect.ownKeys(authentication).length !==
      EVOLUTION_EXECUTION_AUTHENTICATION_KEYS.size ||
    typeof persistedRunId !== "string" ||
    persistedRunId.length === 0 ||
    !hasOnlyUnicodeScalars(persistedRunId) ||
    readDataProperty(authentication, "capability") !==
      EVOLUTION_EXECUTION_CAPABILITY ||
    readDataProperty(authentication, "principal_id") !==
      LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID ||
    readDataProperty(authentication, "principal_type") !==
      LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE ||
    readDataProperty(authentication, "workspace_id") !== workspaceId ||
    !LOCAL_INSTALLED_SERVICE_CAPABILITIES.includes(
      EVOLUTION_EXECUTION_CAPABILITY,
    )
  ) {
    invalidInput();
  }
  return Object.freeze({ authentication, persistedRunId });
};

const resolveEvolutionExecutionMaterials = (
  runtime,
  runSpecBytes,
) => {
  let runSpec;
  let refs;
  let seedGenomeIds;
  let maxGenerations;
  try {
    runSpec = requirePlainRecord(JSON.parse(runSpecBytes.toString("utf8")));
    refs = requirePlainRecord(readDataProperty(runSpec, "resolved_refs"));
    seedGenomeIds = readDataProperty(runSpec, "seed_genome_ids");
    maxGenerations = readDataProperty(runSpec, "max_generations");
  } catch {
    unavailable();
  }
  if (
    !Number.isSafeInteger(maxGenerations) ||
    maxGenerations < 1 ||
    !Array.isArray(seedGenomeIds) ||
    seedGenomeIds.some(
      (artifactId) =>
        typeof artifactId !== "string" || artifactId.length === 0,
    )
  ) {
    unavailable();
  }

  const resolvedMaterials = [];
  for (const referenceName of Reflect.ownKeys(refs).sort()) {
    if (
      typeof referenceName !== "string" ||
      referenceName === "evaluator_bundle" ||
      referenceName === "holdout_manifest"
    ) {
      continue;
    }
    let reference;
    let contentHash;
    try {
      reference = requirePlainRecord(readDataProperty(refs, referenceName));
      contentHash = readDataProperty(reference, "content_hash");
    } catch {
      unavailable();
    }
    if (typeof contentHash !== "string" || contentHash.length === 0) {
      unavailable();
    }
    resolvedMaterials.push(Object.freeze({
      bytes: runtime.artifactStore.readObject(contentHash),
      content_hash: contentHash,
      reference_name: referenceName,
    }));
  }

  const seedArtifacts = seedGenomeIds.map((artifactId) => {
    const bytes = runtime.artifactStore.readArtifact(artifactId);
    const manifest = runtime.artifactStore.readManifest(artifactId);
    return Object.freeze({
      artifact_id: artifactId,
      bytes,
      content_hash: manifest.content_hash,
      manifest,
    });
  });
  return Object.freeze({
    maxGenerations,
    resolvedMaterials: Object.freeze(resolvedMaterials),
    seedArtifacts: Object.freeze(seedArtifacts),
  });
};

const qualifiedExecutionEvaluatorBundleHash = ({
  binding,
  evaluatorBundleBytes,
  holdoutManifestBytes,
  persistedRunId,
  runSpecBytes,
}) => {
  let qualification;
  let identity;
  try {
    qualification = qualifyInstalledEvolutionRunMaterials(
      runSpecBytes,
      evaluatorBundleBytes,
      holdoutManifestBytes,
    );
    identity = requirePlainRecord(qualification.identity);
  } catch {
    unavailable();
  }
  const evaluatorBundleHash = qualification.evaluatorBundleHash;
  if (
    !Buffer.isBuffer(qualification.canonicalBytes) ||
    !qualification.canonicalBytes.equals(runSpecBytes) ||
    typeof evaluatorBundleHash !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(evaluatorBundleHash) ||
    readDataProperty(identity, "evolution_run_id") !== persistedRunId ||
    readDataProperty(identity, "spec_hash") !== binding.spec_hash ||
    readDataProperty(identity, "evaluator_bundle_content_hash") !==
      binding.evaluator_bundle_content_hash ||
    readDataProperty(identity, "evaluator_bundle_id") !==
      binding.evaluator_bundle_id ||
    readDataProperty(identity, "holdout_manifest_content_hash") !==
      binding.holdout_manifest_content_hash ||
    readDataProperty(identity, "holdout_manifest_id") !==
      binding.holdout_manifest_id
  ) {
    unavailable();
  }
  return evaluatorBundleHash;
};

const researchSnapshotBytesFromRunSpec = (
  runtime,
  runSpecBytes,
) => {
  let runSpec;
  let refs;
  let snapshotReference;
  let contentHash;
  try {
    runSpec = requirePlainRecord(JSON.parse(runSpecBytes.toString("utf8")));
    refs = requirePlainRecord(readDataProperty(runSpec, "resolved_refs"));
    snapshotReference = requirePlainRecord(
      readDataProperty(refs, "corpus_evidence_snapshot"),
    );
    contentHash = readDataProperty(snapshotReference, "content_hash");
  } catch {
    unavailable();
  }
  if (
    typeof contentHash !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(contentHash)
  ) {
    unavailable();
  }
  const bytes = runtime.artifactStore.readObject(contentHash);
  if (
    !Buffer.isBuffer(bytes) ||
    `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== contentHash
  ) {
    unavailable();
  }
  return bytes;
};

const researchSnapshotBytesFromMaterials = (materials) => {
  const matches = materials.resolvedMaterials.filter(
    (material) => material.reference_name === "corpus_evidence_snapshot",
  );
  if (matches.length !== 1) unavailable();
  const [snapshot] = matches;
  if (
    !Buffer.isBuffer(snapshot.bytes) ||
    typeof snapshot.content_hash !== "string" ||
    `sha256:${createHash("sha256").update(snapshot.bytes).digest("hex")}` !==
      snapshot.content_hash
  ) {
    unavailable();
  }
  return snapshot.bytes;
};

const resolveEvolutionProjectionRoot = (resolution) => {
  ensureFinalDirectory(resolution, "forge/exports");
  return ensureFinalDirectory(
    resolution,
    "forge/exports/runs",
  ).canonicalPath;
};

const attachEvolutionRunProjection = ({
  execution,
  researchSnapshotBytes,
  resolution,
}) => {
  try {
    if (
      execution?.ok !== true ||
      !["PARTIAL", "COMPLETED", "BLOCKED"].includes(
        execution.data?.status,
      )
    ) {
      unavailable();
    }
    assertWriteResolutionCurrent(resolution);
    const projection = writeEvolutionRunProjection({
      outputRoot: resolveEvolutionProjectionRoot(resolution),
      researchSnapshotBytes,
      result: execution.data,
    });
    assertWriteResolutionCurrent(resolution);
    return Object.freeze({
      ...execution,
      data: Object.freeze({
        ...execution.data,
        projection,
      }),
    });
  } catch (error) {
    if (error instanceof EvolutionRunProjectionError) throw error;
    throw new EvolutionRunProjectionError(
      "canonical evolution state was preserved, but its public projection failed",
      { cause: error },
    );
  }
};

const checkpointStateFromExecution = (execution) => {
  const result = requirePlainRecord(execution.data);
  const fields = ["checkpoint_state", "checkpointState"]
    .filter((key) => Object.hasOwn(result, key));
  if (fields.length > 1) unavailable();
  if (fields.length === 0) return null;
  return requirePlainRecord(readDataProperty(result, fields[0]));
};

const completedCandidateHasCanonicalScientificContract = (candidate) => {
  if (!isPlainRecord(candidate)) return false;
  const genome = readDataProperty(candidate, "genome", { required: false });
  const closure = readDataProperty(candidate, "component_closure", {
    required: false,
  });
  const componentArtifacts = readDataProperty(candidate, "component_artifacts", {
    required: false,
  });
  if (!isPlainRecord(genome) || !isPlainRecord(closure)) return false;
  return (
    typeof readDataProperty(genome, "experiment_genome_id", {
      required: false,
    }) === "string" &&
    Array.isArray(readDataProperty(closure, "unresolved_logical_ids", {
      required: false,
    })) &&
    readDataProperty(closure, "unresolved_logical_ids").length === 0 &&
    Array.isArray(readDataProperty(closure, "references", { required: false })) &&
    readDataProperty(closure, "references").length === 0 &&
    Array.isArray(componentArtifacts) &&
    componentArtifacts.length === 0
  );
};

const completedHardGatePassed = (candidateId, vector) =>
  isPlainRecord(vector) &&
  readDataProperty(vector, "candidate_id", { required: false }) === candidateId &&
  readDataProperty(vector, "hard_gate_status", { required: false }) === "PASS" &&
  Array.isArray(readDataProperty(vector, "hard_gate_failures", {
    required: false,
  })) &&
  readDataProperty(vector, "hard_gate_failures").length === 0;

export const completedCandidateIsLiteratureGrounded = (
  candidateId,
  candidate,
  vector,
) => {
  if (!completedHardGatePassed(candidateId, vector)) return false;
  const evidenceLinks = readDataProperty(candidate, "evidence_links", {
    required: false,
  });
  return (
    ((Array.isArray(evidenceLinks) && evidenceLinks.length > 0) ||
      (Array.isArray(readDataProperty(vector, "evidence_receipt_ids", {
        required: false,
      })) &&
        readDataProperty(vector, "evidence_receipt_ids").length > 0)) &&
    completedCandidateHasCanonicalScientificContract(candidate)
  );
};

const completedPublicSimulationPassed = (candidateId, evaluation, vector) =>
  completedHardGatePassed(candidateId, vector) &&
  isPlainRecord(evaluation) &&
  readDataProperty(evaluation, "status", { required: false }) === "PASS" &&
  readDataProperty(evaluation, "execution_kind", { required: false }) ===
    "simulation";

const validateCompletedStageEvaluationResult = (value) => {
  try {
    return validateEvolutionStageEvaluationResult(value);
  } catch {
    unavailable();
  }
};

const partialCouncilStatusFromState = ({
  partialCouncilRound,
  persistedRunId,
  generation,
}) => {
  const partial = requirePlainRecord(partialCouncilRound);
  const summarizeAttempts = (field) => {
    const lanes = requirePlainRecord(readDataProperty(partial, field));
    if (
      Object.keys(lanes).sort().join("\0") !==
        ["claude", "codex"].join("\0")
    ) {
      unavailable();
    }
    return Object.fromEntries(
      ["codex", "claude"].map((lane) => {
        const attempts = readDataProperty(lanes, lane);
        if (!Array.isArray(attempts)) unavailable();
        return [
          lane,
          attempts.map((value) => {
            const attempt = requirePlainRecord(value);
            const attemptIndex = readDataProperty(attempt, "attempt_index");
            const promptHash = readDataProperty(attempt, "prompt_hash");
            const routing = requirePlainRecord(
              readDataProperty(attempt, "model_routing_receipt"),
            );
            const status = readDataProperty(attempt, "status");
            const failureClass = readDataProperty(attempt, "failure_class", {
              required: false,
            });
            if (
              !Number.isSafeInteger(attemptIndex) ||
              attemptIndex < 1 ||
              typeof promptHash !== "string" ||
              !/^sha256:[0-9a-f]{64}$/u.test(promptHash) ||
              !["SUCCEEDED", "FAILED"].includes(status) ||
              (status === "FAILED" &&
                (typeof failureClass !== "string" ||
                  failureClass.length === 0)) ||
              (status === "SUCCEEDED" && failureClass !== undefined)
            ) {
              unavailable();
            }
            let successfulOutput = {};
            if (status === "SUCCEEDED" && field === "proposal_attempts") {
              successfulOutput = {
                brief: requirePlainRecord(readDataProperty(attempt, "brief")),
                council_brief_artifact: requirePlainRecord(
                  readDataProperty(attempt, "council_brief_artifact"),
                ),
              };
            } else if (
              status === "SUCCEEDED" &&
              field === "cross_exam_attempts"
            ) {
              const artifacts = readDataProperty(
                attempt,
                "cross_examination_artifacts",
              );
              if (!Array.isArray(artifacts)) unavailable();
              successfulOutput = {
                cross_examination: requirePlainRecord(
                  readDataProperty(attempt, "cross_examination"),
                ),
                cross_examination_artifacts: artifacts.map((artifact) =>
                  requirePlainRecord(artifact)),
              };
            }
            return Object.freeze({
              attempt_index: attemptIndex,
              prompt_hash: promptHash,
              model_routing_receipt: routing,
              status,
              ...successfulOutput,
              ...(failureClass === undefined
                ? {}
                : { failure_class: failureClass }),
            });
          }),
        ];
      }),
    );
  };
  const phase = readDataProperty(partial, "phase");
  const roundHash = readDataProperty(partial, "round_hash");
  if (
    readDataProperty(partial, "record_version") !== "council-partial-v1" ||
    readDataProperty(partial, "evolution_run_id") !== persistedRunId ||
    readDataProperty(partial, "generation") !== generation ||
    !["PROPOSALS", "CROSS_EXAMINATION"].includes(phase) ||
    typeof roundHash !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(roundHash)
  ) {
    unavailable();
  }
  return Object.freeze({
    record_version: "council-partial-v1",
    evolution_run_id: persistedRunId,
    generation,
    phase,
    proposal_attempts: summarizeAttempts("proposal_attempts"),
    cross_exam_attempts: summarizeAttempts("cross_exam_attempts"),
    round_hash: roundHash,
  });
};

const partialExecutionFromState = ({
  binding,
  persistedRunId,
  checkpointState,
  resumedFromPartialCheckpoint,
}) => {
  const state = requirePlainRecord(checkpointState);
  const checkpoint = requirePlainRecord(readDataProperty(state, "checkpoint"));
  const generation = readDataProperty(state, "generation");
  const phase = readDataProperty(state, "generation_phase");
  const stateHash = readDataProperty(state, "state_hash");
  const shinkaPartial =
    phase === "PARTIAL_SHINKA" &&
    readDataProperty(state, "backend_mode") === "shinka_failed_quiesced" &&
    readDataProperty(state, "fallback_native_next_invocation", {
      required: false,
    }) === true &&
    !Object.hasOwn(state, "stop_certificate");
  const councilPartial =
    phase === "PARTIAL_COUNCIL" &&
    readDataProperty(state, "retry_council_next_invocation", {
      required: false,
    }) === true &&
    isPlainRecord(readDataProperty(state, "partial_council_round", {
      required: false,
    })) &&
    !Object.hasOwn(state, "stop_certificate");
  const population = readDataProperty(state, "population");
  const evaluations = requirePlainRecord(readDataProperty(state, "evaluations"));
  const fitnessVectors = requirePlainRecord(
    readDataProperty(state, "fitness_vectors"),
  );
  const paretoFrontValue = readDataProperty(state, "pareto_front_snapshot");
  const paretoFront = paretoFrontValue === null
    ? null
    : requirePlainRecord(paretoFrontValue);
  const paretoIds = readDataProperty(state, "pareto_candidate_ids");
  const councilValue = readDataProperty(state, "council", { required: false });
  const aporiaValue = readDataProperty(state, "aporia", { required: false });
  const council = councilValue === null || councilValue === undefined
    ? null
    : requirePlainRecord(councilValue);
  const aporia = aporiaValue === null || aporiaValue === undefined
    ? null
    : requirePlainRecord(aporiaValue);
  if (
    (!shinkaPartial && !councilPartial) ||
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    !Array.isArray(population) ||
    !Array.isArray(paretoIds) ||
    (paretoFront === null) !== (paretoIds.length === 0) ||
    typeof stateHash !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(stateHash) ||
    checkpoint.evolution_run_id !== persistedRunId ||
    checkpoint.generation !== generation
  ) {
    unavailable();
  }
  const partialCouncilStatus = councilPartial
    ? partialCouncilStatusFromState({
      partialCouncilRound: readDataProperty(state, "partial_council_round"),
      persistedRunId,
      generation,
    })
    : null;
  return Object.freeze({
    data: {
      evolution_run_id: persistedRunId,
      spec_hash: binding.spec_hash,
      status: "PARTIAL",
      backend_mode: readDataProperty(state, "backend_mode"),
      council,
      aporia,
      candidate_dossiers: population,
      evaluations,
      fitness_vectors: fitnessVectors,
      pareto_front_snapshot: paretoFront,
      pareto_candidate_ids: paretoIds,
      checkpoint,
      promotion_ceilings: {},
      replication_stage: null,
      replication_stages: {},
      passport_created: false,
      parliament_decision_id: null,
      fallback_native_next_invocation: shinkaPartial,
      retry_council_next_invocation: councilPartial,
      ...(partialCouncilStatus === null
        ? {}
        : { partial_council_status: partialCouncilStatus }),
      resumed_from_partial_checkpoint: resumedFromPartialCheckpoint === true,
    },
    ok: true,
    status: 0,
  });
};

const completedExecutionFromState = ({
  binding,
  persistedRunId,
  checkpointState,
  resumedFromCompletedCheckpoint = true,
}) => {
  const state = requirePlainRecord(checkpointState);
  const checkpoint = requirePlainRecord(readDataProperty(state, "checkpoint"));
  const stopCertificate = requirePlainRecord(
    readDataProperty(state, "stop_certificate"),
  );
  const storedStatus = readDataProperty(state, "post_search_status", {
    required: false,
  });
  const status = ["COMPLETED", "BLOCKED"].includes(storedStatus)
    ? storedStatus
    : state.adverse_stop === true
      ? "BLOCKED"
      : "COMPLETED";
  const backendMode = readDataProperty(state, "backend_mode");
  const council = requirePlainRecord(readDataProperty(state, "council"));
  const aporia = requirePlainRecord(readDataProperty(state, "aporia"));
  const population = readDataProperty(state, "population");
  const evaluations = requirePlainRecord(readDataProperty(state, "evaluations"));
  const fitnessVectors = requirePlainRecord(
    readDataProperty(state, "fitness_vectors"),
  );
  // A terminal generation may legitimately qualify no candidate for the
  // front. ParetoFrontSnapshot requires a non-empty candidate_ids, so the
  // canonical producer represents that outcome as an absent snapshot rather
  // than a schema-invalid empty one. Accept null only for an empty front.
  const paretoFrontValue = readDataProperty(state, "pareto_front_snapshot");
  const paretoFront = paretoFrontValue === null
    ? null
    : requirePlainRecord(paretoFrontValue);
  const paretoIds = readDataProperty(state, "pareto_candidate_ids");
  const promotionCeilings = requirePlainRecord(
    readDataProperty(state, "promotion_ceilings"),
  );
  const hiddenEvaluations = readDataProperty(state, "hidden_evaluations", {
    required: false,
  }) ?? [];
  const replicationStage = validateCompletedStageEvaluationResult(
    readDataProperty(state, "replication_stage"),
  );
  const replicationStages = requirePlainRecord(
    readDataProperty(state, "replication_stages"),
  );
  const candidateIds = [];
  const candidateById = new Map();
  if (Array.isArray(population)) {
    for (const value of population) {
      const dossier = requirePlainRecord(value);
      const candidateId = readDataProperty(dossier, "candidate_id");
      if (typeof candidateId !== "string" || candidateId.length === 0) {
        unavailable();
      }
      candidateIds.push(candidateId);
      candidateById.set(candidateId, dossier);
    }
  }
  const candidateSet = new Set(candidateIds);
  const ceilingIds = Object.keys(promotionCeilings);
  const ceilingByCandidate = new Map(
    ceilingIds.map((candidateId) => [
      candidateId,
      readDataProperty(promotionCeilings, candidateId),
    ]),
  );
  const hiddenByCandidate = new Map();
  if (Array.isArray(hiddenEvaluations)) {
    for (const value of hiddenEvaluations) {
      const hidden = requirePlainRecord(value);
      const candidateId = readDataProperty(hidden, "candidate_id");
      const hiddenPassed = readDataProperty(
        hidden,
        "hidden_verifier_passed",
      );
      const publicSimulationPassed = readDataProperty(
        hidden,
        "public_simulation_fitness_passed",
      );
      const hiddenStatus = readDataProperty(hidden, "status");
      const stage = validateCompletedStageEvaluationResult(
        readDataProperty(hidden, "stage_result"),
      );
      const stageStatus = readDataProperty(stage, "status");
      const stageId = readDataProperty(stage, "stage_id");
      const hasResultHash = Object.hasOwn(hidden, "hidden_result_hash");
      const hasErrorCode = Object.hasOwn(hidden, "error_code");
      if (
        typeof candidateId !== "string" ||
        !candidateSet.has(candidateId) ||
        hiddenByCandidate.has(candidateId) ||
        typeof hiddenPassed !== "boolean" ||
        typeof publicSimulationPassed !== "boolean" ||
        Object.hasOwn(hidden, "hidden_result") ||
        readDataProperty(stage, "candidate_id") !== candidateId ||
        typeof stageId !== "string" ||
        !stageId.startsWith("hidden_") ||
        !["PASS", "FAIL", "BLOCKED", "ERROR"].includes(stageStatus) ||
        hiddenPassed !== (stageStatus === "PASS") ||
        hiddenStatus !==
          (["PASS", "FAIL"].includes(stageStatus) ? "COMPLETED" : "BLOCKED") ||
        hasResultHash === hasErrorCode ||
        (hasResultHash &&
          !/^sha256:[0-9a-f]{64}$/u.test(
            readDataProperty(hidden, "hidden_result_hash"),
          )) ||
        (hasErrorCode &&
          (typeof readDataProperty(hidden, "error_code") !== "string" ||
            readDataProperty(hidden, "error_code").length === 0 ||
            stageStatus !== "BLOCKED"))
      ) {
        unavailable();
      }
      hiddenByCandidate.set(candidateId, Object.freeze({
        hiddenPassed,
        publicSimulationPassed,
      }));
    }
  }
  const replicationIds = Object.keys(replicationStages);
  const replicationByCandidate = new Map();
  for (const candidateId of replicationIds) {
    const stage = validateCompletedStageEvaluationResult(
      readDataProperty(replicationStages, candidateId),
    );
    if (
      !candidateSet.has(candidateId) ||
      readDataProperty(stage, "candidate_id") !== candidateId ||
      readDataProperty(stage, "stage_id") !== "replication" ||
      readDataProperty(stage, "status") !== "NOT_RUN" ||
      Object.keys(requirePlainRecord(readDataProperty(stage, "metric_values")))
        .length !== 0 ||
      !Array.isArray(readDataProperty(stage, "artifact_ids")) ||
      readDataProperty(stage, "artifact_ids").length !== 0 ||
      !Array.isArray(readDataProperty(stage, "effect_receipt_ids")) ||
      readDataProperty(stage, "effect_receipt_ids").length !== 0
    ) {
      unavailable();
    }
    replicationByCandidate.set(candidateId, stage);
  }
  let ceilingDerivationInvalid = false;
  const expectedCeilingByCandidate = new Map();
  for (const candidateId of candidateIds) {
    const candidate = candidateById.get(candidateId);
    const vector = Object.hasOwn(fitnessVectors, candidateId)
      ? readDataProperty(fitnessVectors, candidateId)
      : undefined;
    const evaluation = Object.hasOwn(evaluations, candidateId)
      ? readDataProperty(evaluations, candidateId)
      : undefined;
    const literatureGrounded = completedCandidateIsLiteratureGrounded(
      candidateId,
      candidate,
      vector,
    );
    const publicSimulationPassed = completedPublicSimulationPassed(
      candidateId,
      evaluation,
      vector,
    );
    const hidden = hiddenByCandidate.get(candidateId);
    if (
      hidden !== undefined &&
      hidden.publicSimulationPassed !== publicSimulationPassed
    ) {
      ceilingDerivationInvalid = true;
    }
    expectedCeilingByCandidate.set(
      candidateId,
      literatureGrounded && publicSimulationPassed && hidden?.hiddenPassed === true
        ? "VALIDATION_SCREENED"
        : literatureGrounded
          ? "LITERATURE_GROUNDED"
          : "INBOX",
    );
  }
  const primaryReplication = replicationByCandidate.get(candidateIds[0]);
  if (
    !["COMPLETED", "BLOCKED"].includes(status) ||
    typeof backendMode !== "string" ||
    backendMode.length === 0 ||
    !Array.isArray(population) ||
    !Array.isArray(paretoIds) ||
    (paretoFront === null) !== (paretoIds.length === 0) ||
    !Array.isArray(hiddenEvaluations) ||
    candidateSet.size !== population.length ||
    ceilingIds.length !== candidateSet.size ||
    replicationIds.length !== candidateSet.size ||
    primaryReplication === undefined ||
    readDataProperty(replicationStage, "stage_result_id") !==
      readDataProperty(primaryReplication, "stage_result_id") ||
    readDataProperty(replicationStage, "result_hash") !==
      readDataProperty(primaryReplication, "result_hash") ||
    Object.hasOwn(state, "replication_result") ||
    Object.hasOwn(state, "replication_results") ||
    ceilingDerivationInvalid ||
    ceilingIds.some(
      (candidateId) =>
        !candidateSet.has(candidateId) ||
        !["INBOX", "LITERATURE_GROUNDED", "VALIDATION_SCREENED"].includes(
          ceilingByCandidate.get(candidateId),
        ) ||
        ceilingByCandidate.get(candidateId) !==
          expectedCeilingByCandidate.get(candidateId),
    ) ||
    checkpoint.evolution_run_id !== persistedRunId
  ) {
    unavailable();
  }
  return Object.freeze({
    data: {
      evolution_run_id: persistedRunId,
      spec_hash: binding.spec_hash,
      status,
      backend_mode: backendMode,
      council,
      aporia,
      candidate_dossiers: population,
      evaluations,
      fitness_vectors: fitnessVectors,
      pareto_front_snapshot: paretoFront,
      pareto_candidate_ids: paretoIds,
      checkpoint,
      stop_certificate: stopCertificate,
      promotion_ceilings: promotionCeilings,
      replication_stage: replicationStage,
      replication_stages: replicationStages,
      passport_created: false,
      parliament_decision_id: null,
      future_run_proposals: [],
      resumed_from_completed_checkpoint: resumedFromCompletedCheckpoint,
    },
    ok: true,
    status: 0,
  });
};

const completedExecutionFromCheckpoint = ({
  binding,
  effect,
  persistedRunId,
  prior,
}) => {
  if (
    effect.existingResult !== true ||
    prior === null ||
    prior.state?.state_hash !== effect.observedStateHash
  ) {
    unavailable();
  }
  return completedExecutionFromState({
    binding,
    checkpointState: prior.state,
    persistedRunId,
  });
};

const failedExecutionObservationHash = (execution) =>
  `sha256:${createHash("sha256")
    .update(
      JSON.stringify([
        execution.error_code ?? null,
        execution.message ?? null,
        execution.exit_status ?? null,
      ]),
      "utf8",
    )
    .digest("hex")}`;

const repairEvolutionEffectPublication = (
  coordinator,
  intentId,
  observedCurrent = undefined,
) => {
  let current =
    observedCurrent === undefined ? coordinator.inspect(intentId) : observedCurrent;
  if (current?.intent?.intent_id !== intentId) unavailable();
  if (
    current.event_reconciliation_required !== true &&
    current.publication_confirmation_required !== true
  ) {
    return current;
  }
  const attempts = coordinator.readAttempts(intentId);
  const attempt = attempts.at(-1);
  if (attempt !== undefined) {
    coordinator.beginAttempt({
      attempt_id: attempt.attempt_id,
      intent_id: intentId,
      started_at: attempt.started_at,
    });
  }
  const receipts = coordinator.readReceipts(intentId);
  const receipt = receipts.at(-1);
  if (receipt !== undefined && attempt !== undefined) {
    const request = {
      attempt_id: attempt.attempt_id,
      receipt,
    };
    if (receipt.status === "UNKNOWN") {
      coordinator.recordReceipt(request);
    } else {
      coordinator.reconcile(request);
    }
  }
  current = coordinator.inspect(intentId);
  if (
    current.event_reconciliation_required === true ||
    current.publication_confirmation_required === true
  ) {
    unavailable();
  }
  return current;
};

const reconcileUndispatchedEvolutionAttempt = ({
  clock,
  coordinator,
  current,
  persistedRunId,
  prior,
}) => {
  if (
    current.status !== "RECONCILING" ||
    current.attempt === null ||
    current.receipt !== null
  ) {
    return current;
  }
  const attempt = current.attempt;
  const intent = current.intent;
  if (
    attempt.intent_id !== intent.intent_id ||
    intent.run_id !== persistedRunId
  ) {
    unavailable();
  }
  // The READY callback records the UNKNOWN receipt synchronously before it
  // sends GO. With no receipt, the supervised Python child cannot have started
  // scientific work, so this narrow crash window is exactly recoverable.
  const baseStateHash = prior?.state?.state_hash ?? "INITIAL";
  const observationHash = `sha256:${createHash("sha256")
    .update(
      [attempt.attempt_id, baseStateHash, "NOT_EXECUTED"].join("\0"),
      "utf8",
    )
    .digest("hex")}`;
  let finishedAt = clock();
  if (
    typeof finishedAt !== "string" ||
    !Number.isFinite(Date.parse(finishedAt)) ||
    Date.parse(finishedAt) < Date.parse(attempt.started_at)
  ) {
    finishedAt = attempt.started_at;
  }
  const recoveryDigest = createHash("sha256")
    .update([attempt.attempt_id, observationHash].join("\0"), "utf8")
    .digest("hex");
  coordinator.reconcile({
    attempt_id: attempt.attempt_id,
    receipt: sealEffectReceipt({
      receipt_id: `ER-EVOLVE-NOT-EXECUTED-${recoveryDigest}`,
      intent_id: intent.intent_id,
      run_id: intent.run_id,
      external_operation_id: null,
      status: "NOT_EXECUTED",
      result_artifact_ids: [],
      error_artifact_ids: [],
      observed_state_hash: observationHash,
      idempotency_key: intent.idempotency_key,
      started_at: attempt.started_at,
      finished_at: finishedAt,
      reconciliation_required: false,
    }),
  });
  return coordinator.inspect(intent.intent_id);
};

const resolveEvolutionEffectRecovery = ({
  clock,
  coordinator,
  current,
  observedStateHash,
  operationId,
  resolvedStatus,
}) => {
  const attempt = current.attempt;
  const pending = current.receipt;
  let finishedAt = clock();
  if (
    typeof finishedAt !== "string" ||
    !Number.isFinite(Date.parse(finishedAt)) ||
    Date.parse(finishedAt) < Date.parse(pending.finished_at)
  ) {
    finishedAt = pending.finished_at;
  }
  const recoveryDigest = createHash("sha256")
    .update(
      [attempt.attempt_id, observedStateHash, resolvedStatus].join("\0"),
      "utf8",
    )
    .digest("hex");
  coordinator.reconcile({
    attempt_id: attempt.attempt_id,
    receipt: sealEffectReceipt({
      receipt_id: `ER-EVOLVE-RECOVERED-${recoveryDigest}`,
      intent_id: pending.intent_id,
      run_id: pending.run_id,
      external_operation_id: operationId,
      status: resolvedStatus,
      result_artifact_ids: [],
      error_artifact_ids: [],
      observed_state_hash: observedStateHash,
      idempotency_key: pending.idempotency_key,
      started_at: pending.started_at,
      finished_at: finishedAt,
      reconciliation_required: false,
    }),
  });
  return coordinator.inspect(current.intent.intent_id);
};

const reconcileQuiescedEvolutionEffect = ({
  clock,
  coordinator,
  current,
  persistedRunId,
  prior,
  quiescenceProven = false,
  targetGeneration,
}) => {
  if (
    current.status !== "RECONCILING" ||
    current.effect_status !== "UNKNOWN" ||
    current.attempt === null ||
    current.receipt === null
  ) {
    return current;
  }
  const attempt = current.attempt;
  const pending = current.receipt;
  const operationPrefix =
    `evolution.run:${persistedRunId}:generation:${targetGeneration}:`;
  const operationSuffix = `:${attempt.attempt_id}`;
  const operationId = pending.external_operation_id;
  if (
    typeof operationId !== "string" ||
    !operationId.startsWith(operationPrefix) ||
    !operationId.endsWith(operationSuffix) ||
    pending.idempotency_key !== current.intent.idempotency_key ||
    pending.started_at !== attempt.started_at
  ) {
    unavailable();
  }
  const baseStateHash = operationId.slice(
    operationPrefix.length,
    operationId.length - operationSuffix.length,
  );
  if (
    baseStateHash !== "INITIAL" &&
    !/^sha256:[0-9a-f]{64}$/u.test(baseStateHash)
  ) {
    unavailable();
  }
  if (prior === null) {
    if (baseStateHash !== "INITIAL" || quiescenceProven !== true) {
      return current;
    }
    const observationHash = `sha256:${createHash("sha256")
      .update(
        [attempt.attempt_id, "INITIAL", "QUIESCED_WITHOUT_CHECKPOINT"].join(
          "\0",
        ),
        "utf8",
      )
      .digest("hex")}`;
    return resolveEvolutionEffectRecovery({
      clock,
      coordinator,
      current,
      observedStateHash: observationHash,
      operationId,
      resolvedStatus: "FAILED",
    });
  }
  const state = requirePlainRecord(prior.state);
  const checkpoint = requirePlainRecord(readDataProperty(state, "checkpoint"));
  const stateHash = readDataProperty(state, "state_hash");
  if (
    typeof stateHash !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(stateHash) ||
    !Number.isSafeInteger(checkpoint.generation) ||
    checkpoint.evolution_run_id !== persistedRunId
  ) {
    unavailable();
  }
  if (stateHash === baseStateHash) {
    if (quiescenceProven !== true) return current;
    return resolveEvolutionEffectRecovery({
      clock,
      coordinator,
      current,
      observedStateHash: stateHash,
      operationId,
      resolvedStatus: "FAILED",
    });
  }
  if (checkpoint.generation !== targetGeneration) {
    unavailable();
  }

  const terminalStatus = readDataProperty(state, "post_search_status", {
    required: false,
  });
  const isTerminal =
    ["COMPLETED", "BLOCKED"].includes(terminalStatus) &&
    !["PARTIAL_SHINKA", "PARTIAL_COUNCIL"].includes(
      state.generation_phase,
    ) &&
    isPlainRecord(state.stop_certificate) &&
    state.stop_certificate.evolution_run_id === persistedRunId &&
    state.stop_certificate.checkpoint_id === checkpoint.checkpoint_id;
  const isQuiescedShinkaPartial =
    state.generation_phase === "PARTIAL_SHINKA" &&
    state.backend_mode === "shinka_failed_quiesced" &&
    state.fallback_native_next_invocation === true &&
    !Object.hasOwn(state, "stop_certificate");
  const isQuiescedCouncilPartial =
    state.generation_phase === "PARTIAL_COUNCIL" &&
    state.retry_council_next_invocation === true &&
    isPlainRecord(state.partial_council_round) &&
    !Object.hasOwn(state, "stop_certificate");
  const isQuiescedPartial =
    isQuiescedShinkaPartial || isQuiescedCouncilPartial;
  const isCommittedGeneration =
    state.generation_phase === "COMPLETE" &&
    !Object.hasOwn(state, "stop_certificate");
  if (!isTerminal && !isQuiescedPartial && !isCommittedGeneration) {
    return current;
  }

  const resolvedStatus = isQuiescedPartial ? "FAILED" : "SUCCEEDED";
  return resolveEvolutionEffectRecovery({
    clock,
    coordinator,
    current,
    observedStateHash: stateHash,
    operationId,
    resolvedStatus,
  });
};

const evolutionGenerationEffectIdentity = ({
  binding,
  persistedRunId,
  targetGeneration,
  workspaceId,
}) => {
  if (!Number.isSafeInteger(targetGeneration) || targetGeneration < 0) {
    unavailable();
  }
  const identityDigest = createHash("sha256")
    .update(
      [
        workspaceId,
        persistedRunId,
        binding.spec_hash,
        String(targetGeneration),
      ].join("\0"),
      "utf8",
    )
    .digest("hex");
  return Object.freeze({
    idempotencyKey:
      `evolution.run:${workspaceId}:${persistedRunId}:${binding.spec_hash}:generation:${targetGeneration}`,
    identityDigest,
    intentId: `AI-EVOLVE-${identityDigest}`,
  });
};

const inspectExistingEvolutionEffect = (coordinator, intentId) => {
  try {
    return coordinator.inspect(intentId);
  } catch (error) {
    if (
      !utilTypes.isProxy(error) &&
      error instanceof EffectCoordinatorError &&
      error.code === "EFFECT_RECORD_MISSING" &&
      error.details?.type === "foundry.effects.action-intent.v1"
    ) {
      return null;
    }
    throw error;
  }
};

const recoverCommittedEvolutionGeneration = ({
  binding,
  clock,
  coordinator,
  persistedRunId,
  prior,
  quiescenceProven,
  workspaceId,
}) => {
  if (prior === null) return null;
  const state = requirePlainRecord(prior.state);
  const targetGeneration = readDataProperty(state, "generation");
  if (!Number.isSafeInteger(targetGeneration) || targetGeneration < 0) {
    unavailable();
  }
  const identity = evolutionGenerationEffectIdentity({
    binding,
    persistedRunId,
    targetGeneration,
    workspaceId,
  });
  let current = inspectExistingEvolutionEffect(coordinator, identity.intentId);
  // An earlier run-level Effect does not share this generation lock or prove
  // its worker tree quiescent.  Do not reinterpret such a checkpoint as a
  // generation-scoped completion; it requires an explicit migration/new run.
  if (current === null) unavailable();
  current = repairEvolutionEffectPublication(coordinator, identity.intentId, current);
  current = reconcileUndispatchedEvolutionAttempt({
    clock,
    coordinator,
    current,
    persistedRunId,
    prior,
  });
  current = reconcileQuiescedEvolutionEffect({
    clock,
    coordinator,
    current,
    persistedRunId,
    prior,
    quiescenceProven,
    targetGeneration,
  });
  if (current.status === "RECONCILING") unavailable();
  const phase = state.generation_phase;
  const terminal = ["COMPLETED", "BLOCKED"].includes(
    state.post_search_status,
  );
  if (
    (phase === "COMPLETE" || terminal) &&
    current.effect_status !== "SUCCEEDED"
  ) {
    unavailable();
  }
  return current;
};

const beginEvolutionExecutionEffect = ({
  binding,
  clock,
  coordinator,
  persistedRunId,
  prior,
  quiescenceProven,
  targetGeneration,
  workspaceId,
}) => {
  const baseStateHash = prior?.state?.state_hash ?? "INITIAL";
  const identity = evolutionGenerationEffectIdentity({
    binding,
    persistedRunId,
    targetGeneration,
    workspaceId,
  });
  const { idempotencyKey, identityDigest, intentId } = identity;
  const createdAt = binding.run_spec_artifact_created_at;
  if (
    typeof createdAt !== "string" ||
    typeof binding.run_spec_artifact_id !== "string" ||
    typeof binding.run_spec_content_hash !== "string"
  ) {
    unavailable();
  }
  const intent = sealActionIntent({
    intent_id: intentId,
    run_id: persistedRunId,
    node_id: EVOLUTION_EXECUTION_NODE_ID,
    action_type: EVOLUTION_EXECUTION_ACTION_TYPE,
    target_ref: persistedRunId,
    arguments_artifact_id: binding.run_spec_artifact_id,
    arguments_hash: binding.run_spec_content_hash,
    idempotency_key: idempotencyKey,
    required_capabilities: [EVOLUTION_EXECUTION_CAPABILITY],
    approval_record_ids: [],
    risk_class: "bounded_compute",
    created_at: createdAt,
  });
  coordinator.registerIntent(intent);
  let current = repairEvolutionEffectPublication(coordinator, intentId);
  current = reconcileUndispatchedEvolutionAttempt({
    clock,
    coordinator,
    current,
    persistedRunId,
    prior,
  });
  current = reconcileQuiescedEvolutionEffect({
    clock,
    coordinator,
    current,
    persistedRunId,
    prior,
    quiescenceProven,
    targetGeneration,
  });
  const attemptNumber = current.attempt_count + 1;
  const attemptDigest = createHash("sha256")
    .update(
      [identityDigest, String(attemptNumber), baseStateHash].join("\0"),
      "utf8",
    )
    .digest("hex");
  const priorReceipts = coordinator.readReceipts(intentId);
  const chronologyFloor = priorReceipts.at(-1)?.finished_at ?? createdAt;
  let startedAt = clock();
  if (
    typeof startedAt !== "string" ||
    !Number.isFinite(Date.parse(startedAt)) ||
    Date.parse(startedAt) < Date.parse(chronologyFloor)
  ) {
    startedAt = chronologyFloor;
  }
  const attemptId = `EA-EVOLVE-${attemptDigest}`;
  const begun = coordinator.beginAttempt({
    attempt_id: attemptId,
    intent_id: intentId,
    started_at: startedAt,
  });
  if (begun.execute_permitted !== true || begun.status !== "STARTED") {
    if (
      begun.status === "EXISTING_RESULT" &&
      begun.outcome?.completion_proven === true &&
      begun.outcome?.effect_status === "SUCCEEDED" &&
      typeof begun.outcome?.receipt?.observed_state_hash === "string"
    ) {
      return Object.freeze({
        existingResult: true,
        observedStateHash: begun.outcome.receipt.observed_state_hash,
      });
    }
    unavailable();
  }
  const effect = Object.freeze({
    attempt: begun.attempt,
    baseStateHash,
    externalOperationId:
      `evolution.run:${persistedRunId}:generation:${targetGeneration}:${baseStateHash}:${begun.attempt.attempt_id}`,
    idempotencyKey,
    identityDigest,
    intent,
    targetGeneration,
  });
  return effect;
};

const recordEvolutionExecutionDispatch = ({ coordinator, effect }) => {
  coordinator.recordReceipt({
    attempt_id: effect.attempt.attempt_id,
    receipt: sealEffectReceipt({
      receipt_id:
        `ER-EVOLVE-${effect.identityDigest}-${effect.attempt.attempt_number}-pending`,
      intent_id: effect.intent.intent_id,
      run_id: effect.intent.run_id,
      external_operation_id: effect.externalOperationId,
      status: "UNKNOWN",
      result_artifact_ids: [],
      error_artifact_ids: [],
      observed_state_hash: null,
      idempotency_key: effect.idempotencyKey,
      started_at: effect.attempt.started_at,
      finished_at: effect.attempt.started_at,
      reconciliation_required: true,
    }),
  });
};

const finishEvolutionExecutionEffect = ({
  clock,
  coordinator,
  effect,
  observedStateHash,
  status,
}) => {
  const current = coordinator.inspect(effect.intent.intent_id);
  if (current.status !== "RECONCILING") {
    if (
      current.completion_proven === true &&
      current.effect_status === status &&
      current.receipt?.observed_state_hash === observedStateHash
    ) {
      return;
    }
    unavailable();
  }
  let finishedAt = clock();
  const startedAt = effect.attempt.started_at;
  if (
    typeof finishedAt !== "string" ||
    !Number.isFinite(Date.parse(finishedAt)) ||
    Date.parse(finishedAt) < Date.parse(startedAt)
  ) {
    finishedAt = startedAt;
  }
  coordinator.reconcile({
    attempt_id: effect.attempt.attempt_id,
    receipt: sealEffectReceipt({
      receipt_id:
        `ER-EVOLVE-${effect.identityDigest}-${effect.attempt.attempt_number}-resolved`,
      intent_id: effect.intent.intent_id,
      run_id: effect.intent.run_id,
      external_operation_id:
        status === "NOT_EXECUTED" ? null : effect.externalOperationId,
      status,
      result_artifact_ids: [],
      error_artifact_ids: [],
      observed_state_hash: observedStateHash,
      idempotency_key: effect.idempotencyKey,
      started_at: startedAt,
      finished_at: finishedAt,
      reconciliation_required: status === "UNKNOWN",
    }),
  });
};

const createEvolutionExecutionPort = (
  normalized,
  resolution,
  runtime,
) =>
  Object.freeze({
    async execute(candidate) {
      const request = requireEvolutionExecutionRequest(
        candidate,
        normalized.environment.workspaceId,
      );
      authorizeWorkspaceResolution(
        normalized,
        resolution,
        normalized.environment.workspaceId,
      );
      assertWriteResolutionCurrent(resolution);
      // Qualification resolves many D03 artifacts and each individual read
      // otherwise revalidates the whole store, so it runs inside one scope.
      // The checkpoint inspection is deliberately left outside: it owns its
      // own scope for the artifacts it resolves, and snapshots cannot nest.
      // Wrapping both here would turn every replay of a stored checkpoint
      // into an ARTIFACT_READ_SNAPSHOT_NESTED refusal.
      const binding = readWithArtifactSnapshot(runtime, () =>
        runtime.evolutionQualificationPort.inspect({
          evolutionRunId: request.persistedRunId,
          workspaceId: normalized.environment.workspaceId,
        }),
      );
      let prior = runtime.evolutionCheckpointPort.inspect({
        evolutionRunId: request.persistedRunId,
        workspaceId: normalized.environment.workspaceId,
      });
      if (prior !== null) {
        if (typeof quiesceBundledEvolutionGenerationAsync !== "function") {
          unavailable();
        }
        const committedGeneration = prior.state?.generation;
        if (!Number.isSafeInteger(committedGeneration) || committedGeneration < 0) {
          unavailable();
        }
        const committedIdentity = evolutionGenerationEffectIdentity({
          binding,
          persistedRunId: request.persistedRunId,
          targetGeneration: committedGeneration,
          workspaceId: normalized.environment.workspaceId,
        });
        const quiescence = await quiesceBundledEvolutionGenerationAsync(
          committedIdentity.identityDigest,
          () => {
            // A committed checkpoint alone does not prove that the worker
            // which produced it has released its generation lock.  Reconcile
            // and permit terminal return or succession only while holding the
            // exact same lock, then wait for this probe to release it.
            assertWriteResolutionCurrent(resolution);
            const lockedObserved = runtime.evolutionCheckpointPort.inspect({
              evolutionRunId: request.persistedRunId,
              workspaceId: normalized.environment.workspaceId,
            });
            if (
              lockedObserved === null ||
              lockedObserved.revision !== prior.revision ||
              lockedObserved.state.state_hash !== prior.state.state_hash
            ) {
              unavailable();
            }
            recoverCommittedEvolutionGeneration({
              binding,
              clock: normalized.clock,
              coordinator: runtime.evolutionEffectCoordinator,
              persistedRunId: request.persistedRunId,
              prior,
              quiescenceProven: true,
              workspaceId: normalized.environment.workspaceId,
            });
          },
        );
        if (quiescence.ok !== true) return quiescence;
      }
      if (
        prior !== null &&
        ["COMPLETED", "BLOCKED"].includes(prior.state?.post_search_status) &&
        isPlainRecord(prior.state?.stop_certificate)
      ) {
        const terminalExecution = completedExecutionFromCheckpoint({
          binding,
          effect: {
            existingResult: true,
            observedStateHash: prior.state.state_hash,
          },
          persistedRunId: request.persistedRunId,
          prior,
        });
        // Replay never reopens the evaluator or holdout. The only auxiliary
        // read is the immutable public research snapshot needed to reconstruct
        // the same noncanonical human-readable projection.
        // Both reads here are content-addressed readObject calls. Those verify
        // the one object directory they name and never consult the whole-tree
        // view, so a snapshot scope would group nothing and only add one more
        // whole-store validation to every replay.
        const researchSnapshotBytes = researchSnapshotBytesFromRunSpec(
          runtime,
          runtime.artifactStore.readObject(binding.run_spec_content_hash),
        );
        return attachEvolutionRunProjection({
          execution: terminalExecution,
          researchSnapshotBytes,
          resolution,
        });
      }
      if (
        prior !== null &&
        ["PARTIAL_SHINKA", "PARTIAL_COUNCIL"].includes(
          prior.state?.generation_phase,
        )
      ) {
        // A committed partial checkpoint must acquire its exact public
        // projection before any evaluator, holdout, provider, or backend is
        // reopened.  The first invocation repairs/publishes and returns; only
        // a later invocation that observes the complete immutable manifest may
        // resume scientific work.
        const partialExecution = partialExecutionFromState({
          binding,
          checkpointState: prior.state,
          persistedRunId: request.persistedRunId,
          resumedFromPartialCheckpoint: true,
        });
        // Content-addressed reads only; see the terminal branch above.
        const partialSnapshotBytes = researchSnapshotBytesFromRunSpec(
          runtime,
          runtime.artifactStore.readObject(binding.run_spec_content_hash),
        );
        const projectedPartial = attachEvolutionRunProjection({
          execution: partialExecution,
          researchSnapshotBytes: partialSnapshotBytes,
          resolution,
        });
        if (
          projectedPartial.data.projection.reused_existing_projection !== true
        ) {
          return projectedPartial;
        }
      }
      // Only a new scientific execution may reopen the public evaluator or
      // holdout manifest. Terminal replay above reads neither one.
      // Resolving the run spec, every declared material, and each seed genome
      // is one pure-read section; without a shared view each seed alone costs
      // two whole-store validations.
      const resolved = readWithArtifactSnapshot(runtime, () => {
        const specBytes = runtime.artifactStore.readObject(
          binding.run_spec_content_hash,
        );
        return {
          evaluatorBundleBytes: runtime.artifactStore.readObject(
            binding.evaluator_bundle_content_hash,
          ),
          holdoutManifestBytes: runtime.artifactStore.readObject(
            binding.holdout_manifest_content_hash,
          ),
          materials: resolveEvolutionExecutionMaterials(runtime, specBytes),
          runSpecBytes: specBytes,
        };
      });
      const runSpecBytes = resolved.runSpecBytes;
      const materials = resolved.materials;
      const researchSnapshotBytes =
        researchSnapshotBytesFromMaterials(materials);
      const evaluatorBundleBytes = resolved.evaluatorBundleBytes;
      const holdoutManifestBytes = resolved.holdoutManifestBytes;
      // The D01 qualification binding owns the exact material content hashes;
      // EvolutionCheckpoint owns the evaluator's validated inner bundle hash.
      // Re-qualify only for a fresh execution and bind that inner hash before
      // any child checkpoint can become durable. Replay never reopens either
      // the evaluator or the holdout.
      const expectedEvaluatorBundleHash =
        qualifiedExecutionEvaluatorBundleHash({
          binding,
          evaluatorBundleBytes,
          holdoutManifestBytes,
          persistedRunId: request.persistedRunId,
          runSpecBytes,
        });
      try {
        while (true) {
          const priorGeneration = prior?.state?.generation;
          const priorPhase = prior?.state?.generation_phase;
          if (
            prior !== null &&
            (!Number.isSafeInteger(priorGeneration) ||
              ![
                "COMPLETE",
                "PARTIAL_SHINKA",
                "PARTIAL_COUNCIL",
              ].includes(priorPhase))
          ) {
            unavailable();
          }
          const targetGeneration = prior === null
            ? 0
            : ["PARTIAL_SHINKA", "PARTIAL_COUNCIL"].includes(priorPhase)
              ? priorGeneration
              : priorGeneration + 1;
          const executionIdentity = evolutionGenerationEffectIdentity({
            binding,
            persistedRunId: request.persistedRunId,
            targetGeneration,
            workspaceId: normalized.environment.workspaceId,
          });
          assertWriteResolutionCurrent(resolution);
          const observed = runtime.evolutionCheckpointPort.inspect({
            evolutionRunId: request.persistedRunId,
            workspaceId: normalized.environment.workspaceId,
          });
          if (
            (prior === null) !== (observed === null) ||
            (prior !== null &&
              (observed.revision !== prior.revision ||
                observed.state.state_hash !== prior.state.state_hash))
          ) {
            unavailable();
          }
          let abortEvolutionExecution = null;
          let releaseEvolutionLock = null;
          try {
            if (typeof executeBundledQualifiedEvolutionRunAsync !== "function") {
              unavailable();
            }
            let executionEffect = null;
            let dispatchRecorded = false;
            const supervisedExecution =
              await executeBundledQualifiedEvolutionRunAsync(
                {
                  authenticatedExecutionContext: request.authentication,
                  binding,
                  evaluatorBundleBytes,
                  generationLimit: 1,
                  holdoutManifestBytes,
                  persistedRunId: request.persistedRunId,
                  resolvedMaterials: materials.resolvedMaterials,
                  runSpecBytes,
                  seedArtifacts: materials.seedArtifacts,
                  resumeState: prior?.state ?? null,
                },
                {
                  dispatchPermit: () => {
                    // READY means this child already owns the exact generation
                    // lock. Only now is it safe to reconcile an earlier UNKNOWN,
                    // create the next Attempt, and authorize scientific work.
                    assertWriteResolutionCurrent(resolution);
                    const lockedObserved =
                      runtime.evolutionCheckpointPort.inspect({
                        evolutionRunId: request.persistedRunId,
                        workspaceId: normalized.environment.workspaceId,
                      });
                    if (
                      (prior === null) !== (lockedObserved === null) ||
                      (prior !== null &&
                        (lockedObserved.revision !== prior.revision ||
                          lockedObserved.state.state_hash !==
                            prior.state.state_hash))
                    ) {
                      unavailable();
                    }
                    executionEffect = beginEvolutionExecutionEffect({
                      binding,
                      clock: normalized.clock,
                      coordinator: runtime.evolutionEffectCoordinator,
                      persistedRunId: request.persistedRunId,
                      prior,
                      quiescenceProven: true,
                      targetGeneration,
                      workspaceId: normalized.environment.workspaceId,
                    });
                    if (executionEffect.existingResult === true) unavailable();
                    recordEvolutionExecutionDispatch({
                      coordinator: runtime.evolutionEffectCoordinator,
                      effect: executionEffect,
                    });
                    dispatchRecorded = true;
                  },
                  evolutionLockKey: executionIdentity.identityDigest,
                },
              );
            const {
              abortEvolutionExecution: observedAbort,
              releaseEvolutionLock: observedRelease,
              ...execution
            } = supervisedExecution;
            if (observedRelease !== undefined || observedAbort !== undefined) {
              if (
                typeof observedRelease !== "function" ||
                utilTypes.isProxy(observedRelease) ||
                typeof observedAbort !== "function" ||
                utilTypes.isProxy(observedAbort)
              ) {
                if (
                  typeof observedAbort === "function" &&
                  !utilTypes.isProxy(observedAbort)
                ) {
                  await observedAbort();
                }
                unavailable();
              }
              abortEvolutionExecution = observedAbort;
              releaseEvolutionLock = observedRelease;
            }
            const releaseObservedGeneration = async () => {
              if (releaseEvolutionLock === null) return;
              const release = releaseEvolutionLock;
              const abort = abortEvolutionExecution;
              releaseEvolutionLock = null;
              abortEvolutionExecution = null;
              try {
                await release();
              } catch (error) {
                try {
                  if (abort !== null) await abort();
                } catch {
                  // The returned state below remains deliberately unproven;
                  // the next invocation must reacquire the same named Job and
                  // generation lock before it can reconcile or proceed.
                }
                throw error;
              }
            };
            const abortObservedGeneration = async () => {
              if (abortEvolutionExecution === null) return;
              await abortEvolutionExecution();
              abortEvolutionExecution = null;
              releaseEvolutionLock = null;
            };
            if (!execution.ok) {
              await abortObservedGeneration();
              assertWriteResolutionCurrent(resolution);
              if (
                executionEffect !== null &&
                dispatchRecorded !== true
              ) {
                finishEvolutionExecutionEffect({
                  clock: normalized.clock,
                  coordinator: runtime.evolutionEffectCoordinator,
                  effect: executionEffect,
                  observedStateHash: failedExecutionObservationHash(execution),
                  status: "NOT_EXECUTED",
                });
              }
              // Every dispatched child failure remains UNKNOWN even when its
              // bootstrap root closes.  The next invocation must reacquire
              // the same named Job and generation lock before reconciliation;
              // root-PID close is not itself a tree-quiescence proof.
              return execution;
            }
            if (
              executionEffect === null ||
              dispatchRecorded !== true ||
              abortEvolutionExecution === null ||
              releaseEvolutionLock === null
            ) {
              unavailable();
            }
            const status = execution.data?.status;
            if (
              !["CONTINUE", "COMPLETED", "BLOCKED", "PARTIAL"].includes(status)
            ) {
              unavailable();
            }
            const checkpointState = checkpointStateFromExecution(execution);
            if (
              checkpointState === null ||
              checkpointState.checkpoint?.generation !== targetGeneration ||
              checkpointState.generation !== targetGeneration ||
              checkpointState.checkpoint?.evaluator_bundle_hash !==
                expectedEvaluatorBundleHash
            ) {
              unavailable();
            }
            if (
              Object.hasOwn(execution.data, "checkpoint") &&
              requirePlainRecord(readDataProperty(execution.data, "checkpoint"))
                .checkpoint_hash !== checkpointState.checkpoint?.checkpoint_hash
            ) {
              unavailable();
            }
            const validShinkaPartial =
              checkpointState.generation_phase === "PARTIAL_SHINKA" &&
              checkpointState.backend_mode === "shinka_failed_quiesced" &&
              checkpointState.fallback_native_next_invocation === true &&
              !Object.hasOwn(checkpointState, "stop_certificate");
            const validCouncilPartial =
              checkpointState.generation_phase === "PARTIAL_COUNCIL" &&
              checkpointState.retry_council_next_invocation === true &&
              isPlainRecord(checkpointState.partial_council_round) &&
              !Object.hasOwn(checkpointState, "stop_certificate");
            if (
              status === "PARTIAL" &&
              !validShinkaPartial &&
              !validCouncilPartial
            ) {
              unavailable();
            }
            if (["COMPLETED", "BLOCKED"].includes(status)) {
              const validatedTerminal = completedExecutionFromState({
                binding,
                checkpointState,
                persistedRunId: request.persistedRunId,
              });
              if (validatedTerminal.data.status !== status) unavailable();
            }
            const repeatsCommittedState =
              prior !== null &&
              prior.state.state_hash === checkpointState.state_hash;
            if (repeatsCommittedState) {
              if (
                !["COMPLETED", "BLOCKED"].includes(status) ||
                !isPlainRecord(checkpointState.stop_certificate) ||
                !isPlainRecord(execution.data?.stop_certificate) ||
                prior.state.checkpoint?.checkpoint_hash !==
                  checkpointState.checkpoint?.checkpoint_hash
              ) {
                unavailable();
              }
            } else {
              assertWriteResolutionCurrent(resolution);
              prior = runtime.evolutionCheckpointPort.commit({
                evolutionRunId: request.persistedRunId,
                expectedRevision: prior?.revision ?? null,
                state: checkpointState,
                workspaceId: normalized.environment.workspaceId,
              });
              assertWriteResolutionCurrent(resolution);
              if (prior.state.state_hash !== checkpointState.state_hash) {
                unavailable();
              }
            }
            assertWriteResolutionCurrent(resolution);
            if (prior === null || typeof prior.state?.state_hash !== "string") {
              unavailable();
            }
            // The checkpoint and Effect become durable before FINISH. A
            // concurrent or restarted caller must still acquire this exact
            // generation lock before it may return or create a successor.
            finishEvolutionExecutionEffect({
              clock: normalized.clock,
              coordinator: runtime.evolutionEffectCoordinator,
              effect: executionEffect,
              observedStateHash: prior.state.state_hash,
              status: status === "PARTIAL" ? "FAILED" : "SUCCEEDED",
            });
            try {
              await releaseObservedGeneration();
            } catch {
              return {
                error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
                message:
                  "generation checkpoint committed but lock release is unproven; retry the same run identifier",
                ok: false,
              };
            }
            if (status !== "CONTINUE") {
              const canonicalExecution = status === "PARTIAL"
                ? partialExecutionFromState({
                  binding,
                  checkpointState: prior.state,
                  persistedRunId: request.persistedRunId,
                  resumedFromPartialCheckpoint: false,
                })
                : completedExecutionFromState({
                  binding,
                  checkpointState: prior.state,
                  persistedRunId: request.persistedRunId,
                  resumedFromCompletedCheckpoint: false,
                });
              return attachEvolutionRunProjection({
                execution: canonicalExecution,
                researchSnapshotBytes,
                resolution,
              });
            }
            if (prior.state.generation + 1 >= materials.maxGenerations) {
              unavailable();
            }
          } finally {
            if (abortEvolutionExecution !== null) {
              await abortEvolutionExecution();
            }
          }
        }
      } catch (error) {
        // An unresolved receipt remains fenced until the generation lock proves
        // child-tree quiescence or a committed generation proves the outcome.
        throw error;
      }
    },
  });

const opened = (
  workspaceId,
  runtime,
  publicRuntime = runtime,
  evolutionExecutionPort = null,
) =>
  Object.freeze({
    workspaceId,
    runtime: publicRuntime,
    evolutionExecutionPort,
    close: closeOnce(runtime),
  });

const authorizeWorkspaceResolution = (normalized, resolution, workspaceId) => {
  if (normalized.authorizeResolution === null) return;
  let authorizationResult;
  try {
    authorizationResult = normalized.authorizeResolution(
      resolution,
      workspaceId,
    );
  } catch (error) {
    if (
      !utilTypes.isProxy(error) &&
      error instanceof MutationAdmissionError &&
      error.errorCode === "WORKSPACE_DENIED"
    ) {
      throw error;
    }
    unavailable();
  }
  if (authorizationResult !== undefined) unavailable();
};

export const openPluginForgeReadRuntime = (options = undefined) => {
  const normalized = normalizeOptions(options);
  const resolution = normalized.authorizeResolution === null
    ? resolveRoots(normalized.environment)
    : resolveWriteRoots(normalized.environment, true);
  authorizeWorkspaceResolution(
    normalized,
    resolution,
    normalized.environment.workspaceId,
  );
  assertWriteResolutionCurrent(resolution);
  const paths = resolveExistingStatePaths(resolution);
  assertWriteResolutionCurrent(resolution);
  let runtime;
  try {
    runtime = openInstalledForgeEvolutionExecutionRuntime({
      databasePath: paths.databasePath,
      artifactRoot: paths.artifactRoot,
      clock: normalized.clock,
    });
  } catch {
    unavailable();
  }
  return opened(
    normalized.environment.workspaceId,
    runtime,
    readRuntimeView(runtime),
    createEvolutionExecutionPort(normalized, resolution, runtime),
  );
};

export const openPluginForgeSessionReadRuntime = (options = undefined) => {
  const normalized = normalizeOptions(options);
  const resolution = normalized.authorizeResolution === null
    ? resolveRoots(normalized.environment)
    : resolveWriteRoots(normalized.environment, true);
  authorizeWorkspaceResolution(
    normalized,
    resolution,
    normalized.environment.workspaceId,
  );
  assertWriteResolutionCurrent(resolution);
  const databasePath = resolveExistingDatabasePath(resolution);
  assertWriteResolutionCurrent(resolution);
  const guard = createD01ImmutableReadGuard(resolution, databasePath);
  let runtime;
  try {
    runtime = openInstalledForgeSessionReadRuntime({
      databasePath: guard.databasePath,
    });
  } catch {
    unavailable();
  }
  runtime = bindD01ImmutableReadGuard(runtime, guard);
  return opened(
    normalized.environment.workspaceId,
    runtime,
    sessionReadRuntimeView(runtime),
  );
};

export const openPluginForgeStoreReadRuntime = (options = undefined) => {
  const normalized = normalizeOptions(options);
  const resolution = normalized.authorizeResolution === null
    ? resolveRoots(normalized.environment)
    : resolveWriteRoots(normalized.environment, true);
  authorizeWorkspaceResolution(
    normalized,
    resolution,
    normalized.environment.workspaceId,
  );
  assertWriteResolutionCurrent(resolution);
  const paths = resolveExistingStatePaths(resolution);
  assertWriteResolutionCurrent(resolution);
  const guard = createD01ImmutableReadGuard(resolution, paths.databasePath);
  let runtime;
  try {
    runtime = openInstalledForgeStoreReadRuntime({
      databasePath: guard.databasePath,
      artifactRoot: paths.artifactRoot,
    });
  } catch {
    unavailable();
  }
  runtime = bindD01ImmutableReadGuard(runtime, guard);
  return opened(
    normalized.environment.workspaceId,
    runtime,
    readRuntimeView(runtime),
  );
};

export const openPluginForgePlanStoreRuntime = (options = undefined) => {
  const normalized = normalizeOptions(options);
  const resolution = resolveWriteRoots(
    normalized.environment,
    normalized.authorizeResolution !== null,
  );
  authorizeWorkspaceResolution(
    normalized,
    resolution,
    normalized.environment.workspaceId,
  );
  assertWriteResolutionCurrent(resolution);
  const paths = resolveWritableStatePaths(resolution);
  assertWriteResolutionCurrent(resolution);
  let runtime;
  try {
    runtime = openInstalledForgeDomainMutationRuntime({
      databasePath: paths.databasePath,
      artifactRoot: paths.artifactRoot,
      clock: normalized.clock,
    });
  } catch {
    unavailable();
  }
  return opened(normalized.environment.workspaceId, runtime);
};

export const openPluginForgeDomainMutationRuntime = (options = undefined) => {
  const normalized = normalizeOptions(options);
  const resolution = resolveWriteRoots(
    normalized.environment,
    normalized.authorizeResolution !== null,
  );
  authorizeWorkspaceResolution(
    normalized,
    resolution,
    normalized.environment.workspaceId,
  );
  assertWriteResolutionCurrent(resolution);
  const paths = resolveWritableStatePaths(resolution);
  assertWriteResolutionCurrent(resolution);
  let runtime;
  try {
    runtime = openInstalledForgeDomainMutationRuntime({
      databasePath: paths.databasePath,
      artifactRoot: paths.artifactRoot,
      clock: normalized.clock,
    });
  } catch {
    unavailable();
  }
  return opened(normalized.environment.workspaceId, runtime);
};

export const openPluginForgeRuntime = (options = undefined) => {
  const normalized = normalizeOptions(options);
  const resolution = resolveWriteRoots(
    normalized.environment,
    normalized.authorizeResolution !== null,
  );
  const workspaceId = normalized.environment.workspaceId;
  const targetRef = normalized.targetRef;
  if (
    typeof targetRef !== "string" ||
    targetRef.length === 0 ||
    !hasOnlyUnicodeScalars(targetRef)
  ) {
    invalidInput();
  }
  if (
    normalized.runtimeProfile === EVOLUTION_RUNTIME_PROFILE &&
    targetRef !== EVOLUTION_RESOURCE_SCOPE
  ) {
    invalidInput();
  }
  authorizeWorkspaceResolution(normalized, resolution, workspaceId);
  assertWriteResolutionCurrent(resolution);
  const evolutionBinding =
    normalized.runtimeProfile === EVOLUTION_RUNTIME_PROFILE
      ? prepareEvolutionRuntimeBinding(
          workspaceId,
          normalized.evolutionRunSpecBytes,
          normalized.evolutionEvaluatorBundleBytes,
          normalized.evolutionHoldoutManifestBytes,
          normalized.evolutionDryRun,
        )
      : null;
  assertWriteResolutionCurrent(resolution);
  const paths = resolveWritableStatePaths(resolution);
  let runtime;
  try {
    runtime = openInstalledForgeRuntime({
      databasePath: paths.databasePath,
      artifactRoot: paths.artifactRoot,
      capabilityPolicy: capabilityPolicy(
        workspaceId,
        targetRef,
        normalized.runtimeProfile,
        evolutionBinding?.resourceScope ?? null,
      ),
      clock: normalized.clock,
      classificationRuntime:
        normalized.runtimeProfile === EVOLUTION_RUNTIME_PROFILE
          ? null
          : classificationRuntime(workspaceId, targetRef),
      evolutionRuntime:
        normalized.runtimeProfile === EVOLUTION_RUNTIME_PROFILE
          ? evolutionRuntime(workspaceId, evolutionBinding)
          : null,
      openRuntime:
        normalized.runtimeProfile === EVOLUTION_RUNTIME_PROFILE
          ? null
          : openRuntime(workspaceId, targetRef),
      transitionRuntime:
        normalized.runtimeProfile === EVOLUTION_RUNTIME_PROFILE
          ? null
          : transitionRuntime(workspaceId, targetRef),
    });
  } catch {
    unavailable();
  }
  return opened(workspaceId, runtime);
};
