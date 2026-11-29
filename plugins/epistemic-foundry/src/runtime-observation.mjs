// Read-only observations shared by the payload CLI and MCP server.
//
// Status and health are a Node-owned PLUGIN_ALPHA critical surface. They read
// only installed payload bytes and the entrypoint-owned workspace binding; they
// never infer caller authority from cwd, PATH, tool arguments, or a repository
// checkout. Interpreter discovery may inspect the process environment and PATH,
// but execution occurs only for the explicit opt-in probe or a Python command.
//
// One exception is explicit and opt-in. `READY` for the optional Python surface
// is an execution claim, so nothing may assert it from a path stat alone. When
// EFOUNDRY_RUNTIME_PROBE=1 is set the observation performs the closed-tree hash
// check and runs one bounded auxiliary command, and only a clean exit promotes
// the interpreter and runtime to `READY`. Without that opt-in both stay
// `CONFIGURED_UNVERIFIED`, which is what the default lightweight path can
// honestly support.

import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import {
  pluginRoot,
  inspectInterpreterConfiguration,
  readRuntimeManifest,
  resolveInterpreter,
  runBundledCli,
  RUNTIME_ERRORS,
  verifyRuntimeIntegrity,
} from "./python-runtime.mjs";
const SOURCE_TREE_MODULE = new URL(".", import.meta.url).pathname.endsWith("/src/");
const { installedForgeMutationProfile } = await import(SOURCE_TREE_MODULE
  ? "../../../packages/plugin-host/src/mcp/write/installed-forge-routes.mjs"
  : "./plugin-host/mcp/write/installed-forge-routes.mjs");

const INSTALLED_READ_HANDLER_TOOL_NAMES = Object.freeze([
  "foundry.status",
  "foundry.health",
  "foundry.map.query",
]);
const INSTALLED_STORE_READ_TOOL_NAMES = Object.freeze([
  "foundry.session.get",
  "foundry.artifact.get",
  "foundry.claim.get",
  "foundry.atlas.query",
  "foundry.passport.get",
  "foundry.replay.diff",
]);
const INSTALLED_PLAN_TOOL_NAMES = Object.freeze([
  "foundry.frame.compile",
  "foundry.search.plan",
  "foundry.parliament.plan",
  "foundry.validation.plan",
]);
const INSTALLED_MUTATION_PROFILE = Object.freeze(
  installedForgeMutationProfile(),
);
const INSTALLED_MUTATION_TOOL_NAMES = Object.freeze([
  ...INSTALLED_MUTATION_PROFILE.boundToolNames,
  ...INSTALLED_MUTATION_PROFILE.unboundToolNames,
]);

// These are the fail-closed defaults. toolAvailability removes an entry only
// when the corresponding installed store/plan route is actually composed.
const ALWAYS_UNBOUND_REASON = Object.freeze({
  "foundry.session.get":
    "the D01/F04 read-only session carrier is unavailable for the selected workspace",
  "foundry.artifact.get":
    "no workspace-authorized artifact projection is bound; D03 bytes alone do not prove workspace or confidentiality authority",
  "foundry.atlas.query":
    "no workspace-authorized coverage atlas projection is bound",
  "foundry.claim.get":
    "no authoritative promoted-claim producer and workspace-authorized projection are bound",
  "foundry.frame.compile":
    "plan compilation requires the durable plan-artifact store, which is not bound in this package",
  "foundry.parliament.plan":
    "plan compilation requires the durable plan-artifact store, which is not bound in this package",
  "foundry.passport.get":
    "no authoritative passport producer and workspace-authorized projection are bound",
  "foundry.replay.diff":
    "qualified EvolutionRunSpec bindings can be stored, but no workspace-authorized replay-comparison projection is bound",
  "foundry.search.plan":
    "plan compilation requires the durable plan-artifact store, which is not bound in this package",
  "foundry.validation.plan":
    "plan compilation requires the durable plan-artifact store, which is not bound in this package",
});
const UNBOUND_MUTATION_REASON =
  "no installed runtime worker is bound; caller capability admission may deny before this availability result";
const CALLER_AUTHORITY_REQUIRED_REASON =
  "caller write authority is not injected; mutation admission fails closed";
const MUTATION_RUNTIME_UNAVAILABLE_REASON =
  INSTALLED_MUTATION_PROFILE.reason ??
  "the installed Forge mutation runtime is unavailable after a runtime integrity or close failure";
// `evolve setup` and `evolve run` both resolve workspace-relative material and
// both refuse without a usable payload, so a surface that reports them as
// merely unprobed while either is broken is describing a command that cannot
// run. mcpSurfaceOperational already refuses to call the whole surface READY
// for the same two conditions; these are the per-command halves of it.
const EVOLUTION_WORKSPACE_REQUIRED_REASON =
  "the research workspace is not configured, so no workspace-relative run material resolves";
const EVOLUTION_PAYLOAD_REQUIRED_REASON =
  "the installed payload is not READY, so the bundled evolution runtime cannot be trusted to start";

/**
 * Answer the blocking precondition both evolution commands share, or null.
 *
 * Reporting CONFIGURED_UNVERIFIED for a command whose workspace or payload is
 * broken tells the operator the command is merely unprobed. It is unavailable,
 * and the reason is the one they can act on.
 */
function evolutionPreconditionUnavailable(observation) {
  if (observation.payload.status !== "READY") {
    return Object.freeze({
      reason: EVOLUTION_PAYLOAD_REQUIRED_REASON,
      state: "UNAVAILABLE",
    });
  }
  if (observation.workspace.status !== "CONFIGURED") {
    return Object.freeze({
      reason: EVOLUTION_WORKSPACE_REQUIRED_REASON,
      state: "UNAVAILABLE",
    });
  }
  return null;
}
const UNBOUND_MUTATION_REASONS = Object.freeze(
  Object.fromEntries(
    INSTALLED_MUTATION_PROFILE.unboundToolNames.map((name) => [
      name,
      INSTALLED_MUTATION_PROFILE.state === "READY"
        ? UNBOUND_MUTATION_REASON
        : MUTATION_RUNTIME_UNAVAILABLE_REASON,
    ]),
  ),
);
const SESSION_RUNTIME_STATES = new Set([
  "CONFIGURED_UNVERIFIED",
  "READY",
  "UNAVAILABLE",
]);
const PLAN_RUNTIME_STATES = SESSION_RUNTIME_STATES;
const MUTATION_RUNTIME_STATES = new Set([
  "CONFIGURED_UNVERIFIED",
  "READY",
  "UNAVAILABLE",
]);
// CONFIGURED_UNVERIFIED remains available to source embeddings that supply a
// partial runtime. Managed entrypoints compose the closed route set as READY
// and latch a real dependency failure to UNAVAILABLE when it occurs.
const SESSION_UNPROBED_REASON =
  "the durable Forge read runtime was supplied without startup qualification";
const SESSION_UNAVAILABLE_REASON =
  "the D01/F04 session read carrier could not be opened";

export const SERVED_RETRIEVAL_LANES = Object.freeze([
  "lexical",
  "citation",
  "entity_variable",
]);

const QUALIFIED_STATUS = "SPEC_BUNDLE";
const IMPLEMENTATION_TARGET = "PLUGIN_ALPHA";
const IMPLEMENTATION_TARGET_STATUS = "SOURCE_IMPLEMENTED_UNVERIFIED";

// The opt-in execution probe. `status`/`health` stay Node-local and cheap by
// default; a caller that needs a truthful READY asks for it explicitly and pays
// the closed-tree hash plus one bounded auxiliary command.
const RUNTIME_PROBE_ENV = "EFOUNDRY_RUNTIME_PROBE";
const RUNTIME_PROBE_ARGS = Object.freeze(["--version"]);
const RUNTIME_PROBE_TIMEOUT_MS = 20_000;
const RUNTIME_PROBE_VERSION_PATTERN = /^efoundry \d+\.\d+\.\d+$/u;

const runtimeProbeRequested = (env) => env?.[RUNTIME_PROBE_ENV] === "1";
const WORKSPACE_CONFIGURATION_REQUIREMENT =
  "The installed Windows CLI and MCP entrypoints use the server-pinned paper-curation workspace regardless of where they launch. Source and library embeddings require an explicit workspace and caller authority.";
const LOCAL_STDIO_AUTHORITY = Object.freeze({
  authority: "INSTALLED_SERVICE_READ_V1_OR_LOCAL_STDIO_READ_V1",
  binding_location:
    "installed process authority; source embeddings use PLUGIN_DATA/local-stdio-binding.json",
  caller_write_authority_configured: false,
  caller_write_authority_injection_required: true,
  environment_grants_authority: false,
  status: "INSTALLED_SERVICE_BOUND_WITH_EMBEDDING_FALLBACK",
  tool_arguments_grant_authority: false,
});

// The status above names the authority scheme, not the outcome of resolving
// it. A caller that reached the unbound diagnostic path has already failed
// both the installed authority and the PLUGIN_DATA binding fallback, and
// reporting BOUND there was the one claim the process had not earned. The
// envelope said DEGRADED while this nested field still said BOUND.
const UNBOUND_STDIO_AUTHORITY_STATUS = "UNBOUND_NO_READ_AUTHORITY_RESOLVED";

const NODE_ONLY_CLI_COMMANDS = Object.freeze([
  "status",
  "health",
  "--runtime-info",
]);
const PYTHON_DEPENDENT_CLI_COMMANDS = Object.freeze([
  "schemas",
  "validate",
  "ledger verify",
  "retrieve build",
  "retrieve query",
]);

const sha256 = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const filesystemIdentity = (metadata) =>
  [
    metadata.dev,
    metadata.ino,
    metadata.mode,
    metadata.size,
    metadata.mtimeNs,
    metadata.ctimeNs,
    metadata.birthtimeNs,
  ]
    .map((value) => value.toString())
    .join(":");

const sameFilesystemIdentity = (left, right) =>
  filesystemIdentity(left) === filesystemIdentity(right);

function readStableRegularFile(path) {
  const before = lstatSync(path, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new Error("payload member is not a regular file");
  }

  let descriptor = null;
  try {
    descriptor = openSync(
      path,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const openedBefore = fstatSync(descriptor, { bigint: true });
    if (
      !openedBefore.isFile() ||
      !sameFilesystemIdentity(before, openedBefore)
    ) {
      throw new Error("payload member changed before it was opened");
    }
    const bytes = readFileSync(descriptor);
    const openedAfter = fstatSync(descriptor, { bigint: true });
    const pathAfter = lstatSync(path, { bigint: true });
    if (
      pathAfter.isSymbolicLink() ||
      !pathAfter.isFile() ||
      !sameFilesystemIdentity(openedBefore, openedAfter) ||
      !sameFilesystemIdentity(openedAfter, pathAfter)
    ) {
      throw new Error("payload member changed while it was read");
    }
    return bytes;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function readBytes(path) {
  try {
    return { bytes: readStableRegularFile(path), ok: true };
  } catch {
    return { message: "the requested payload file is missing or unreadable", ok: false };
  }
}

function readJson(path) {
  const read = readBytes(path);
  if (!read.ok) return { ...read, present: false };
  try {
    return {
      bytes: read.bytes,
      data: JSON.parse(read.bytes.toString("utf8")),
      ok: true,
      present: true,
    };
  } catch {
    return {
      bytes: read.bytes,
      message: "the JSON document is unreadable",
      ok: false,
      present: true,
    };
  }
}

const payloadEntryKind = (metadata) => {
  if (metadata.isSymbolicLink()) return "symlink or junction";
  if (metadata.isDirectory()) return "directory";
  if (metadata.isFile()) return "file";
  return "special entry";
};

function capturePayloadInventory(payloadRoot) {
  const rootBefore = lstatSync(payloadRoot, { bigint: true });
  if (rootBefore.isSymbolicLink() || !rootBefore.isDirectory()) {
    throw new Error("payload root is not an ordinary directory");
  }

  const inventory = new Map([
    ["", `directory:${filesystemIdentity(rootBefore)}`],
  ]);
  const visit = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolutePath = join(directory, entry.name);
      const metadata = lstatSync(absolutePath, { bigint: true });
      const kind = payloadEntryKind(metadata);
      inventory.set(relativePath, `${kind}:${filesystemIdentity(metadata)}`);
      if (kind === "directory") visit(absolutePath, relativePath);
    }
  };
  visit(payloadRoot, "");

  const rootAfter = lstatSync(payloadRoot, { bigint: true });
  if (
    rootAfter.isSymbolicLink() ||
    !rootAfter.isDirectory() ||
    !sameFilesystemIdentity(rootBefore, rootAfter)
  ) {
    throw new Error("payload root changed while it was enumerated");
  }
  return inventory;
}

const inventoriesEqual = (left, right) => {
  if (left.size !== right.size) return false;
  for (const [path, identity] of left) {
    if (right.get(path) !== identity) return false;
  }
  return true;
};

const canonicalPayloadRelativePath = (candidate) => {
  if (
    typeof candidate !== "string" ||
    candidate.length === 0 ||
    candidate.length > 4_096 ||
    candidate.startsWith("/") ||
    candidate.includes("\\") ||
    isAbsolute(candidate)
  ) {
    return null;
  }
  const parts = candidate.split("/");
  if (parts.some((part) => part.length === 0 || part === "." || part === "..")) {
    return null;
  }
  return parts.join("/") === candidate ? candidate : null;
};

const expectedPayloadDirectories = (filePaths) => {
  const directories = new Set();
  for (const filePath of filePaths) {
    const parts = filePath.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      directories.add(parts.slice(0, depth).join("/"));
    }
  }
  return directories;
};

const safePayloadMemberLabel = (candidate) =>
  JSON.stringify(String(candidate)).slice(1, -1);

export function observePluginIdentity(root) {
  const manifest = readJson(join(root, ".codex-plugin", "plugin.json"));
  const inventory = readBytes(join(root, "skills", "skill-inventory.json"));
  const pluginName = manifest.ok && typeof manifest.data?.name === "string"
    ? manifest.data.name
    : null;
  const pluginVersion = manifest.ok && typeof manifest.data?.version === "string"
    ? manifest.data.version
    : null;
  const ready =
    manifest.ok && pluginName !== null && pluginVersion !== null && inventory.ok;
  return {
    manifest_present: manifest.present,
    plugin_manifest_sha256: manifest.ok ? sha256(manifest.bytes) : null,
    plugin_name: pluginName,
    plugin_version: pluginVersion,
    skill_inventory_sha256: inventory.ok ? sha256(inventory.bytes) : null,
    status: ready ? "READY" : "UNAVAILABLE",
    ...(ready
      ? {}
      : {
          message:
            manifest.message ??
            (pluginName === null || pluginVersion === null
              ? "the plugin identity manifest does not contain a string name and version"
              : "the packaged skill inventory is missing or unreadable"),
        }),
  };
}

function observePayloadManifest(root) {
  const payloadRoot = join(root, "dist");
  const manifestPath = join(payloadRoot, "payload-manifest.json");
  const manifest = readJson(manifestPath);
  if (!manifest.ok) {
    return {
      manifest_present: manifest.present,
      manifest_sha256: manifest.present ? sha256(manifest.bytes) : null,
      status: "UNAVAILABLE",
      message: manifest.message,
    };
  }
  const files = manifest.data?.files;
  if (files === null || typeof files !== "object" || Array.isArray(files)) {
    return {
      manifest_present: true,
      manifest_sha256: sha256(manifest.bytes),
      status: "UNAVAILABLE",
      message: "the payload manifest does not contain a files object",
    };
  }
  if (Object.keys(files).length === 0) {
    return {
      manifest_present: true,
      manifest_sha256: sha256(manifest.bytes),
      status: "UNAVAILABLE",
      message: "the payload manifest records no files",
    };
  }

  const damaged = [];
  const expectedFiles = new Map([
    ["payload-manifest.json", null],
  ]);
  for (const [relativePath, expected] of Object.entries(files)) {
    const canonical = canonicalPayloadRelativePath(relativePath);
    const label = safePayloadMemberLabel(relativePath);
    if (canonical === null || canonical === "payload-manifest.json") {
      damaged.push(`${label}: path is not a canonical payload member`);
      continue;
    }
    if (typeof expected !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(expected)) {
      damaged.push(`${label}: malformed digest`);
      continue;
    }
    expectedFiles.set(canonical, expected);
  }
  const expectedDirectories = expectedPayloadDirectories(expectedFiles.keys());

  let inventoryBefore = null;
  try {
    inventoryBefore = capturePayloadInventory(payloadRoot);
  } catch {
    damaged.push("payload inventory could not be read safely");
  }
  if (inventoryBefore !== null) {
    for (const [relativePath, identity] of inventoryBefore) {
      if (relativePath === "") continue;
      const label = safePayloadMemberLabel(relativePath);
      const kind = identity.slice(0, identity.indexOf(":"));
      if (expectedFiles.has(relativePath)) {
        if (kind !== "file") {
          damaged.push(`${label}: expected regular file, found ${kind}`);
        }
      } else if (expectedDirectories.has(relativePath)) {
        if (kind !== "directory") {
          damaged.push(`${label}: expected directory, found ${kind}`);
        }
      } else {
        damaged.push(`${label}: unexpected ${kind}`);
      }
    }
    for (const relativePath of expectedFiles.keys()) {
      if (!inventoryBefore.has(relativePath)) {
        damaged.push(`${safePayloadMemberLabel(relativePath)}: missing`);
      }
    }
    for (const relativePath of expectedDirectories) {
      if (!inventoryBefore.has(relativePath)) {
        damaged.push(
          `${safePayloadMemberLabel(relativePath)}: required directory is missing`,
        );
      }
    }
  }

  let checkedFileCount = 0;
  for (const [relativePath, expected] of Object.entries(files)) {
    const canonical = canonicalPayloadRelativePath(relativePath);
    const label = safePayloadMemberLabel(relativePath);
    if (
      canonical === null ||
      canonical === "payload-manifest.json" ||
      typeof expected !== "string" ||
      !/^sha256:[0-9a-f]{64}$/u.test(expected)
    ) {
      continue;
    }
    const absolutePath = resolve(payloadRoot, canonical);
    const confinedPath = relative(payloadRoot, absolutePath);
    if (
      confinedPath === ".." ||
      confinedPath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
      isAbsolute(confinedPath)
    ) {
      damaged.push(`${label}: path escapes the payload root`);
      continue;
    }
    const file = readBytes(absolutePath);
    if (!file.ok) {
      damaged.push(`${label}: not a stable regular file`);
      continue;
    }
    checkedFileCount += 1;
    if (sha256(file.bytes) !== expected) {
      damaged.push(`${label}: content differs`);
    }
  }

  if (inventoryBefore !== null) {
    try {
      const inventoryAfter = capturePayloadInventory(payloadRoot);
      if (!inventoriesEqual(inventoryBefore, inventoryAfter)) {
        damaged.push("payload inventory changed while it was verified");
      }
    } catch {
      damaged.push("payload inventory changed while it was verified");
    }
  }
  const manifestAfter = readBytes(manifestPath);
  if (!manifestAfter.ok || !manifestAfter.bytes.equals(manifest.bytes)) {
    damaged.push("payload manifest changed while the inventory was verified");
  }

  const ready = damaged.length === 0;
  return {
    descriptor_source: manifest.data.descriptor_source ?? null,
    file_count: Object.keys(files).length,
    integrity: ready
      ? { checked_file_count: checkedFileCount, status: "READY" }
      : { checked_file_count: checkedFileCount, damaged, status: "UNAVAILABLE" },
    manifest_present: true,
    manifest_sha256: sha256(manifest.bytes),
    source: manifest.data.source ?? null,
    status: ready ? "READY" : "UNAVAILABLE",
    ...(ready
      ? {}
      : { message: `the installed payload differs from its manifest: ${damaged.join("; ")}` }),
  };
}

export function observePluginPayload({ root = pluginRoot(import.meta.url) } = {}) {
  const identity = observePluginIdentity(root);
  const payloadManifest = observePayloadManifest(root);
  const ready = identity.status === "READY" && payloadManifest.status === "READY";
  return {
    ...identity,
    payload_manifest: payloadManifest,
    status: ready ? "READY" : "UNAVAILABLE",
    ...(ready
      ? {}
      : {
          message:
            identity.message ?? payloadManifest.message ?? "the plugin payload is unavailable",
        }),
  };
}

/**
 * Run the bounded auxiliary probe once and classify its outcome.
 *
 * The probe proves three things a stat cannot: the closed runtime tree still
 * hashes to its manifest, the configured interpreter starts, and the bundled
 * bootstrap accepted the Python 3.12+ and dependency contracts before the
 * application answered. Anything short of a clean, recognised answer is
 * reported as a failed probe rather than downgraded into silence.
 */
function probeBundledRuntime(root, interpreterIdentity) {
  // runBundledCli resolves from process.env. If the observation was handed a
  // different override, pyenv selection, or PATH, probing would silently
  // measure another interpreter. Compare the complete ordered candidate
  // identity rather than only EFOUNDRY_PYTHON.
  const processConfiguration = inspectInterpreterConfiguration(process.env);
  if (
    !processConfiguration.ok ||
    processConfiguration.identity !== interpreterIdentity
  ) {
    return {
      integrity_ok: null,
      message:
        "the observed interpreter is not the one this process would execute, " +
        "so the probe cannot report on it",
      ok: false,
      probe: "FAILED",
    };
  }
  const integrity = verifyRuntimeIntegrity(root);
  if (!integrity.ok) {
    return {
      integrity_ok: false,
      message:
        integrity.message ?? "the bundled runtime failed integrity validation",
      ok: false,
      probe: "FAILED",
    };
  }
  const selected = resolveInterpreter(root);
  if (!selected.ok) {
    return {
      error_code: selected.error_code,
      integrity_ok: true,
      message: selected.message,
      ok: false,
      probe: "FAILED",
    };
  }
  let run;
  try {
    run = runBundledCli([...RUNTIME_PROBE_ARGS], {
      root,
      timeoutMs: RUNTIME_PROBE_TIMEOUT_MS,
    });
  } catch (error) {
    return {
      integrity_ok: true,
      message: `the auxiliary probe could not run: ${error?.message ?? "unknown error"}`,
      ok: false,
      probe: "FAILED",
    };
  }
  if (!run.ok) {
    return {
      error_code: run.error_code,
      integrity_ok: true,
      message: run.message ?? "the auxiliary probe could not run",
      ok: false,
      probe: "FAILED",
    };
  }
  if (run.status !== 0) {
    return {
      integrity_ok: true,
      message:
        `the auxiliary probe exited with status ${run.status} rather than 0`,
      ok: false,
      probe: "FAILED",
    };
  }
  if (!RUNTIME_PROBE_VERSION_PATTERN.test(String(run.stdout ?? "").trim())) {
    return {
      integrity_ok: true,
      message: "the auxiliary probe did not report a recognised runtime version",
      ok: false,
      probe: "FAILED",
    };
  }
  return {
    command: selected.command,
    file_count: integrity.file_count ?? null,
    integrity_ok: true,
    ok: true,
    probe: "SUCCEEDED",
    source: selected.source,
  };
}

function observePythonRuntime(root, probe = null) {
  const manifestPath = join(root, "runtime", "runtime-manifest.json");
  const manifestBytes = readBytes(manifestPath);
  const manifestRead = readRuntimeManifest(root);
  if (!manifestRead.ok) {
    return {
      error_code: manifestRead.error_code,
      integrity: {
        error_code: manifestRead.error_code,
        message: manifestRead.message,
        status: "UNAVAILABLE",
      },
      manifest_present: manifestBytes.ok,
      manifest_sha256: manifestBytes.ok ? sha256(manifestBytes.bytes) : null,
      message: manifestRead.message,
      status: "UNAVAILABLE",
    };
  }
  if (
    manifestRead.manifest === null ||
    typeof manifestRead.manifest !== "object" ||
    Array.isArray(manifestRead.manifest)
  ) {
    const message = "the runtime manifest root must be a JSON object";
    return {
      error_code: RUNTIME_ERRORS.RUNTIME_INTEGRITY_FAILED,
      integrity: {
        error_code: RUNTIME_ERRORS.RUNTIME_INTEGRITY_FAILED,
        message,
        status: "UNAVAILABLE",
      },
      manifest_present: true,
      manifest_sha256: manifestBytes.ok ? sha256(manifestBytes.bytes) : null,
      message,
      status: "UNAVAILABLE",
    };
  }

  // Status, health, and SessionStart stay lightweight and Node-local. The full
  // closed-tree hash is checked by resolveInterpreter immediately before an
  // auxiliary Python command, not on every diagnostic observation. When the
  // caller opted into the probe that same closed-tree check has already run, so
  // its measured outcome — not an assumption — decides the reported state.
  return {
    canonicality_claim: manifestRead.manifest.canonicality_claim ?? null,
    closure_sha256: manifestRead.manifest.closure_sha256 ?? null,
    file_count: manifestRead.manifest.file_count ?? null,
    integrity: probe === null
      ? {
          message:
            "the full runtime closure is verified immediately before auxiliary execution",
          status: "NOT_RUN",
        }
      : probe.integrity_ok === true
        ? {
            message: "the full runtime closure matched its recorded manifest",
            status: "READY",
          }
        : probe.integrity_ok === false
          ? {
              error_code: RUNTIME_ERRORS.RUNTIME_INTEGRITY_FAILED,
              message: probe.message,
              status: "UNAVAILABLE",
            }
          : { message: probe.message, status: "NOT_RUN" },
    manifest_present: true,
    manifest_sha256: manifestBytes.ok ? sha256(manifestBytes.bytes) : null,
    python_requirement: manifestRead.manifest.python_requirement ?? null,
    required_third_party: manifestRead.manifest.required_third_party ?? [],
    schema: manifestRead.manifest.schema ?? null,
    scope: manifestRead.manifest.scope ?? null,
    served_retrieval_lanes: manifestRead.manifest.served_retrieval_lanes ?? [],
    source_commit: manifestRead.manifest.source_commit ?? null,
    source_root: manifestRead.manifest.source_root ?? null,
    ...(probe !== null && !probe.ok ? { message: probe.message } : {}),
    status: probe === null
      ? "CONFIGURED_UNVERIFIED"
      : probe.ok
        ? "READY"
        : "UNAVAILABLE",
  };
}

function observeOptionalInterpreter(configuration, probe = null) {
  if (!configuration.ok) {
    return {
      configured: configuration.configured === true,
      error_code:
        configuration.error_code ?? RUNTIME_ERRORS.PYTHON_INTERPRETER_NOT_FOUND,
      execution_probe: "NOT_RUN",
      message: configuration.message,
      status: "UNAVAILABLE",
    };
  }
  return {
    command: probe?.command ?? configuration.command,
    configured: true,
    execution_probe: probe === null ? "NOT_RUN" : probe.probe,
    message: probe === null
      ? `${configuration.source} supplied an interpreter candidate; Python 3.12+ ` +
        "and dependency compatibility are checked when an auxiliary command runs"
      : probe.ok
        ? "the selected interpreter ran the bundled runtime and reported its " +
          "version, so Python 3.12+ and the required dependencies are satisfied"
        : probe.message,
    ...(probe !== null && !probe.ok && typeof probe.error_code === "string"
      ? { error_code: probe.error_code }
      : {}),
    status: probe === null
      ? "CONFIGURED_UNVERIFIED"
      : probe.ok
        ? "READY"
        : "UNAVAILABLE",
  };
}

export function observeWorkspaceRoot(env = process.env) {
  const workspaceId = env.EFOUNDRY_WORKSPACE_ID;
  const configuredRoot = env.EFOUNDRY_WORKSPACE_ROOT;
  if (
    typeof workspaceId !== "string" ||
    workspaceId.length < 3 ||
    workspaceId.length > 128
  ) {
    return {
      message:
        "EFOUNDRY_WORKSPACE_ID must be a string from 3 to 128 characters. " +
        WORKSPACE_CONFIGURATION_REQUIREMENT,
      ok: false,
      path_tools_available: false,
      requirement: WORKSPACE_CONFIGURATION_REQUIREMENT,
      status: "UNCONFIGURED",
      workspace_id: null,
    };
  }
  if (typeof configuredRoot !== "string" || configuredRoot.length === 0) {
    return {
      message:
        "EFOUNDRY_WORKSPACE_ROOT is not configured, so no path may be read or " +
        `written. ${WORKSPACE_CONFIGURATION_REQUIREMENT}`,
      ok: false,
      path_tools_available: false,
      requirement: WORKSPACE_CONFIGURATION_REQUIREMENT,
      status: "UNCONFIGURED",
      workspace_id: workspaceId,
    };
  }
  if (!isAbsolute(configuredRoot)) {
    return {
      message:
        "EFOUNDRY_WORKSPACE_ROOT must be an absolute path. " +
        WORKSPACE_CONFIGURATION_REQUIREMENT,
      ok: false,
      path_tools_available: false,
      requirement: WORKSPACE_CONFIGURATION_REQUIREMENT,
      status: "UNCONFIGURED",
      workspace_id: workspaceId,
    };
  }
  try {
    // CONFIGURED has to mean the same thing here as it does at the gate every
    // path tool passes through. `realpathSync` alone succeeds on a regular
    // file and on a junction, so the observation used to call a workspace
    // configured that resolvePluginPaths rejects as ROOT_UNSAFE, and the
    // operator was told to look somewhere other than the actual cause.
    const canonicalRoot = realpathSync.native(configuredRoot);
    const rootStats = lstatSync(configuredRoot);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
      return {
        message:
          "EFOUNDRY_WORKSPACE_ROOT must be a real directory. " +
          WORKSPACE_CONFIGURATION_REQUIREMENT,
        ok: false,
        path_tools_available: false,
        requirement: WORKSPACE_CONFIGURATION_REQUIREMENT,
        status: "UNCONFIGURED",
        workspace_id: workspaceId,
      };
    }
    if (resolve(configuredRoot) !== resolve(canonicalRoot)) {
      return {
        message:
          "EFOUNDRY_WORKSPACE_ROOT crosses a link, reparse point, or path alias. " +
          WORKSPACE_CONFIGURATION_REQUIREMENT,
        ok: false,
        path_tools_available: false,
        requirement: WORKSPACE_CONFIGURATION_REQUIREMENT,
        status: "UNCONFIGURED",
        workspace_id: workspaceId,
      };
    }
    return {
      ok: true,
      requirement: WORKSPACE_CONFIGURATION_REQUIREMENT,
      root: canonicalRoot,
      status: "CONFIGURED",
      workspace_id: workspaceId,
    };
  } catch {
    return {
      message:
        "the configured EFOUNDRY_WORKSPACE_ROOT is unavailable. " +
        WORKSPACE_CONFIGURATION_REQUIREMENT,
      ok: false,
      path_tools_available: false,
      requirement: WORKSPACE_CONFIGURATION_REQUIREMENT,
      status: "UNCONFIGURED",
      workspace_id: workspaceId,
    };
  }
}

function normalizeSessionReadState(value) {
  if (!SESSION_RUNTIME_STATES.has(value)) {
    throw new TypeError("sessionReadState is not a supported runtime state");
  }
  return value;
}

function normalizeCallerAuthorityConfigured(value) {
  if (typeof value !== "boolean") {
    throw new TypeError("callerAuthorityConfigured must be boolean");
  }
  return value;
}

function normalizeReadAuthorityResolved(value) {
  if (typeof value !== "boolean") {
    throw new TypeError("readAuthorityResolved must be boolean");
  }
  return value;
}

function publicMcpAuthorization(
  authorization,
  callerAuthorityConfigured,
  readAuthorityResolved,
) {
  return {
    ...authorization,
    caller_write_authority_configured: callerAuthorityConfigured,
    caller_write_authority_injection_required: !callerAuthorityConfigured,
    ...(readAuthorityResolved
      ? {}
      : { status: UNBOUND_STDIO_AUTHORITY_STATUS }),
  };
}

function normalizeMutationRuntimeState(value) {
  if (!MUTATION_RUNTIME_STATES.has(value)) {
    throw new TypeError("mutationRuntimeState is not a supported runtime state");
  }
  return value;
}

function normalizePlanRuntimeState(value) {
  if (!PLAN_RUNTIME_STATES.has(value)) {
    throw new TypeError("planRuntimeState is not a supported runtime state");
  }
  return value;
}

function toolAvailability(
  callerAuthorityConfigured,
  mutationRuntimeState,
  planRuntimeState,
  sessionReadState,
) {
  const runtimeConfigured =
    mutationRuntimeState !== "UNAVAILABLE" &&
    INSTALLED_MUTATION_PROFILE.state === "READY";
  const configuredUnverifiedMutations = callerAuthorityConfigured &&
      mutationRuntimeState === "CONFIGURED_UNVERIFIED" &&
      runtimeConfigured
    ? [...INSTALLED_MUTATION_PROFILE.boundToolNames]
    : [];
  const boundMutationTools = callerAuthorityConfigured && runtimeConfigured
    ? [...INSTALLED_MUTATION_PROFILE.boundToolNames]
    : [];
  const unavailableMutationTools = callerAuthorityConfigured && runtimeConfigured
    ? [...INSTALLED_MUTATION_PROFILE.unboundToolNames]
    : [...INSTALLED_MUTATION_TOOL_NAMES];
  const storeReadsConfigured = sessionReadState !== "UNAVAILABLE";
  const plansConfigured = callerAuthorityConfigured &&
    planRuntimeState !== "UNAVAILABLE";
  const configuredUnverified = [
    ...configuredUnverifiedMutations,
    ...(sessionReadState === "CONFIGURED_UNVERIFIED"
      ? INSTALLED_STORE_READ_TOOL_NAMES
      : []),
    ...(plansConfigured && planRuntimeState === "CONFIGURED_UNVERIFIED"
      ? INSTALLED_PLAN_TOOL_NAMES
      : []),
  ];
  const bound = [
    ...INSTALLED_READ_HANDLER_TOOL_NAMES,
    ...(storeReadsConfigured ? INSTALLED_STORE_READ_TOOL_NAMES : []),
    ...(plansConfigured ? INSTALLED_PLAN_TOOL_NAMES : []),
    ...boundMutationTools,
  ];
  const unbound = {
    ...ALWAYS_UNBOUND_REASON,
    ...(runtimeConfigured
      ? UNBOUND_MUTATION_REASONS
      : Object.fromEntries(
          INSTALLED_MUTATION_TOOL_NAMES.map((name) => [
            name,
            MUTATION_RUNTIME_UNAVAILABLE_REASON,
          ]),
        )),
    ...(runtimeConfigured && !callerAuthorityConfigured
      ? Object.fromEntries(
          INSTALLED_MUTATION_TOOL_NAMES.map((name) => [
            name,
            CALLER_AUTHORITY_REQUIRED_REASON,
          ]),
        )
      : {}),
  };
  if (storeReadsConfigured) {
    for (const name of INSTALLED_STORE_READ_TOOL_NAMES) delete unbound[name];
  }
  if (plansConfigured) {
    for (const name of INSTALLED_PLAN_TOOL_NAMES) delete unbound[name];
  }
  return Object.freeze({
    bound: Object.freeze(bound),
    configuredUnverified: Object.freeze(configuredUnverified),
    unbound: Object.freeze(unbound),
    unavailableMutationTools: Object.freeze(unavailableMutationTools),
  });
}

export function observeRuntime({
  env = process.env,
  root = pluginRoot(import.meta.url),
} = {}) {
  // The probe runs at most once per observation and only on explicit opt-in.
  // Both Python-facing observations then read the same measured outcome, so the
  // interpreter and the runtime tree can never disagree about one execution.
  const interpreterConfiguration = inspectInterpreterConfiguration(env);
  const probe =
    runtimeProbeRequested(env) && interpreterConfiguration.ok
      ? probeBundledRuntime(root, interpreterConfiguration.identity)
      : null;
  return {
    interpreter: observeOptionalInterpreter(interpreterConfiguration, probe),
    mcp_authorization: LOCAL_STDIO_AUTHORITY,
    node_runtime: {
      executable: process.execPath,
      status: "READY",
      version: process.version,
    },
    payload: observePluginPayload({ root }),
    python_runtime: observePythonRuntime(root, probe),
    workspace: observeWorkspaceRoot(env),
  };
}

function publicWorkspace(workspace) {
  return {
    requirement: workspace.requirement,
    status: workspace.status,
    ...(typeof workspace.path_tools_available === "boolean"
      ? { path_tools_available: workspace.path_tools_available }
      : {}),
    ...(typeof workspace.message === "string"
      ? { message: workspace.message }
      : {}),
  };
}

function publicInterpreter(interpreter) {
  return {
    configured: interpreter.configured,
    execution_probe: interpreter.execution_probe,
    status: interpreter.status,
    ...(typeof interpreter.error_code === "string"
      ? { error_code: interpreter.error_code }
      : {}),
    ...(typeof interpreter.message === "string"
      ? { message: interpreter.message }
      : {}),
  };
}

function publicNodeRuntime(nodeRuntime) {
  return {
    status: nodeRuntime.status,
    version: nodeRuntime.version,
  };
}

function optionalPythonReady(observation) {
  return (
    observation.interpreter.status === "READY" &&
    observation.python_runtime.status === "READY"
  );
}

/**
 * Decide whether this process may call its whole MCP surface operational.
 *
 * READY became reachable once the execution probe existed, and that exposed a
 * gap the old always-DEGRADED answer had hidden: the condition only consulted
 * the caller authority, the optional Python surface and the three route
 * counters. It never asked whether the payload it is serving is intact,
 * whether a workspace is configured at all, or whether this very request
 * resolved a read authority. Each of those can fail while the counters stay
 * latched at READY from earlier successful calls, so the surface could report
 * MCP_SURFACE_READY out of a broken install. A readiness claim has to rest on
 * everything the surface actually needs, not on the subset that happened to be
 * measured.
 */
function mcpSurfaceOperational({
  observation,
  availability,
  callerAuthorityConfigured,
  readAuthorityResolved,
  sessionReadState,
  planRuntimeState,
  mutationRuntimeState,
}) {
  return (
    callerAuthorityConfigured &&
    readAuthorityResolved &&
    observation.payload.status === "READY" &&
    observation.workspace.status === "CONFIGURED" &&
    optionalPythonReady(observation) &&
    sessionReadState === "READY" &&
    planRuntimeState === "READY" &&
    mutationRuntimeState === "READY" &&
    Object.keys(availability.unbound).length === 0
  );
}

function statusDegradationReason(
  availability,
  callerAuthorityConfigured,
  mutationRuntimeState,
) {
  return (
    `the installed MCP surface is not operational; exactly ${availability.bound.length} ` +
    `MCP handlers are composed (${availability.bound.join(", ")}); ` +
    mutationSurfaceReason(
      availability,
      callerAuthorityConfigured,
      mutationRuntimeState,
    )
  );
}

/**
 * Name the blocking condition when the surface is not operational.
 *
 * A degraded install that reports only the mutation-route arithmetic tells the
 * operator to go looking in the wrong place. A broken payload, a missing
 * workspace, or an unresolved read authority is the answer to "why", so it has
 * to be said first.
 */
function surfaceDegradationReason({
  observation,
  availability,
  callerAuthorityConfigured,
  readAuthorityResolved,
  mutationRuntimeState,
}) {
  if (observation.payload.status !== "READY") {
    return `the installed payload is ${observation.payload.status}: ${observation.payload.message}`;
  }
  if (observation.workspace.status !== "CONFIGURED") {
    return typeof observation.workspace.message === "string"
      ? `the research workspace is ${observation.workspace.status}: ${observation.workspace.message}`
      : `the research workspace is ${observation.workspace.status}`;
  }
  if (!readAuthorityResolved) {
    return "no read authority resolved for this request; the local stdio binding is unavailable";
  }
  return statusDegradationReason(
    availability,
    callerAuthorityConfigured,
    mutationRuntimeState,
  );
}

function mutationSurfaceReason(
  availability,
  callerAuthorityConfigured,
  mutationRuntimeState,
) {
  const mutationState = mutationRuntimeState === "UNAVAILABLE"
    ? `the installed mutation runtime is UNAVAILABLE, so all ${availability.unavailableMutationTools.length} mutation routes fail closed`
    : callerAuthorityConfigured
      ? mutationRuntimeState === "READY"
        ? `all ${INSTALLED_MUTATION_TOOL_NAMES.length} installed mutation routes are composed; fatal dispatch failures latch the runtime unavailable; ${availability.unavailableMutationTools.length} mutation routes remain unavailable`
        : `${availability.configuredUnverified.length} installed MCP routes are CONFIGURED_UNVERIFIED and ${availability.unavailableMutationTools.length} mutation routes remain unavailable`
      : `no caller write authority is injected, so all ${availability.unavailableMutationTools.length} mutation routes fail closed before dispatch`;
  return mutationState;
}

function evolutionSetupAvailability(
  observation,
  pythonState,
  callerAuthorityConfigured,
  mutationRuntimeState,
) {
  const blocked = evolutionPreconditionUnavailable(observation);
  if (blocked !== null) return blocked;
  if (!callerAuthorityConfigured) {
    return Object.freeze({
      reason: CALLER_AUTHORITY_REQUIRED_REASON,
      state: "UNAVAILABLE",
    });
  }
  if (mutationRuntimeState === "UNAVAILABLE") {
    return Object.freeze({
      reason: MUTATION_RUNTIME_UNAVAILABLE_REASON,
      state: "UNAVAILABLE",
    });
  }
  if (pythonState !== "READY") {
    return Object.freeze({
      reason: "the bundled C03 Python authority is not ready",
      state: pythonState,
    });
  }
  return Object.freeze({
    reason:
      "the installed qualification worker and bundled C03 authority accept one exact RunSpec/evaluator/holdout material set but remain unprobed",
    state: "CONFIGURED_UNVERIFIED",
  });
}

function evolutionRunAvailability(
  observation,
  pythonState,
  callerAuthorityConfigured,
) {
  const blocked = evolutionPreconditionUnavailable(observation);
  if (blocked !== null) return blocked;
  if (!callerAuthorityConfigured) {
    return Object.freeze({
      reason: CALLER_AUTHORITY_REQUIRED_REASON,
      state: "UNAVAILABLE",
    });
  }
  if (pythonState !== "READY") {
    return Object.freeze({
      reason: "the bundled T05 Python coordinator is not ready",
      state: pythonState,
    });
  }
  return Object.freeze({
    reason:
      "the installed T05 coordinator is bound; exact provider CLIs and optional Shinka backend remain run-qualified dependencies",
    state: "CONFIGURED_UNVERIFIED",
  });
}

function candidateSurfaces(
  observation,
  availability,
  callerAuthorityConfigured,
  mutationRuntimeState,
) {
  const pythonState = optionalPythonReady(observation)
    ? "READY"
    : observation.interpreter.status === "CONFIGURED_UNVERIFIED" &&
        observation.python_runtime.status === "CONFIGURED_UNVERIFIED"
      ? "CONFIGURED_UNVERIFIED"
      : "UNAVAILABLE";
  const unavailableTools = Object.keys(availability.unbound).sort();
  return {
    cli: {
      evolution_run: {
        command: "evolve run",
        ...evolutionRunAvailability(
          observation,
          pythonState,
          callerAuthorityConfigured,
        ),
      },
      evolution_setup: {
        command: "evolve setup",
        ...evolutionSetupAvailability(
          observation,
          pythonState,
          callerAuthorityConfigured,
          mutationRuntimeState,
        ),
      },
      node_bound: [...NODE_ONLY_CLI_COMMANDS],
      python_dependent: [...PYTHON_DEPENDENT_CLI_COMMANDS],
      python_dependent_state: pythonState,
    },
    mcp: {
      advertised_count:
        availability.bound.length + unavailableTools.length,
      bound: [...availability.bound],
      bound_count: availability.bound.length,
      configured_unverified: [...availability.configuredUnverified],
      configured_unverified_count:
        availability.configuredUnverified.length,
      unavailable: unavailableTools,
      unavailable_count: unavailableTools.length,
    },
  };
}

export function createStatusProjection({
  observation = observeRuntime(),
  sessionReadState = "UNAVAILABLE",
  planRuntimeState = "UNAVAILABLE",
  mutationRuntimeState = INSTALLED_MUTATION_PROFILE.state === "READY"
    ? "CONFIGURED_UNVERIFIED"
    : "UNAVAILABLE",
  callerAuthorityConfigured = false,
  readAuthorityResolved = true,
} = {}) {
  const normalizedSessionReadState = normalizeSessionReadState(sessionReadState);
  const normalizedPlanRuntimeState = normalizePlanRuntimeState(planRuntimeState);
  const normalizedMutationRuntimeState =
    normalizeMutationRuntimeState(mutationRuntimeState);
  const normalizedCallerAuthorityConfigured =
    normalizeCallerAuthorityConfigured(callerAuthorityConfigured);
  const normalizedReadAuthorityResolved = normalizeReadAuthorityResolved(
    readAuthorityResolved,
  );
  const availability = toolAvailability(
    normalizedCallerAuthorityConfigured,
    normalizedMutationRuntimeState,
    normalizedPlanRuntimeState,
    normalizedSessionReadState,
  );
  const surfaces = candidateSurfaces(
    observation,
    availability,
    normalizedCallerAuthorityConfigured,
    normalizedMutationRuntimeState,
  );
  const runtimeLanes = Array.isArray(observation.python_runtime.served_retrieval_lanes)
    ? observation.python_runtime.served_retrieval_lanes
    : [];
  const mcpOperational = mcpSurfaceOperational({
    observation,
    availability,
    callerAuthorityConfigured: normalizedCallerAuthorityConfigured,
    readAuthorityResolved: normalizedReadAuthorityResolved,
    sessionReadState: normalizedSessionReadState,
    planRuntimeState: normalizedPlanRuntimeState,
    mutationRuntimeState: normalizedMutationRuntimeState,
  });
  return {
    data: {
      bound_tool_count: availability.bound.length,
      bound_tools: [...availability.bound],
      candidate_surfaces: surfaces,
      current_qualified_status: QUALIFIED_STATUS,
      full_v4_operational: false,
      implementation_target: IMPLEMENTATION_TARGET,
      implementation_target_status: IMPLEMENTATION_TARGET_STATUS,
      interpreter: publicInterpreter(observation.interpreter),
      mcp_authorization: publicMcpAuthorization(
        observation.mcp_authorization,
        normalizedCallerAuthorityConfigured,
        normalizedReadAuthorityResolved,
      ),
      node_runtime: publicNodeRuntime(observation.node_runtime),
      overall_state: mcpOperational ? "READY" : "DEGRADED",
      payload: observation.payload,
      plugin_version: observation.payload.plugin_version,
      qualified_status: QUALIFIED_STATUS,
      release_level: QUALIFIED_STATUS,
      retrieval_lanes: {
        cli_served: optionalPythonReady(observation) ? runtimeLanes : [],
        manifest_declared: runtimeLanes,
        note:
          "the bundled CLI serves its manifest-declared lanes; installed foundry.search.execute currently runs the sealed lexical lane, " +
          "records a selected unserved lane as BLOCKED, and reserves UNSEARCHED for a lane the QueryPlan declined",
      },
      runtime: observation.python_runtime,
      runtime_status: mcpOperational
        ? "MCP_SURFACE_READY"
        : "MCP_SOURCE_IMPLEMENTED_UNVERIFIED",
      mutation_runtime_state: normalizedMutationRuntimeState,
      plan_runtime_state: normalizedPlanRuntimeState,
      session_read_runtime_state: normalizedSessionReadState,
      unavailable_tool_reasons: { ...availability.unbound },
      unbound_tool_count: Object.keys(availability.unbound).length,
      unbound_tools: Object.keys(availability.unbound).sort(),
      version: observation.payload.plugin_version,
      workspace: publicWorkspace(observation.workspace),
      workspace_configuration_requirement: WORKSPACE_CONFIGURATION_REQUIREMENT,
    },
    degradationReason: mcpOperational
      ? null
      : surfaceDegradationReason({
          observation,
          availability,
          callerAuthorityConfigured: normalizedCallerAuthorityConfigured,
          readAuthorityResolved: normalizedReadAuthorityResolved,
          mutationRuntimeState: normalizedMutationRuntimeState,
        }),
    state: mcpOperational ? "READY" : "DEGRADED",
  };
}

export function createHealthProjection({
  observation = observeRuntime(),
  sessionReadState = "UNAVAILABLE",
  planRuntimeState = "UNAVAILABLE",
  mutationRuntimeState = INSTALLED_MUTATION_PROFILE.state === "READY"
    ? "CONFIGURED_UNVERIFIED"
    : "UNAVAILABLE",
  callerAuthorityConfigured = false,
  readAuthorityResolved = true,
} = {}) {
  const normalizedSessionReadState = normalizeSessionReadState(sessionReadState);
  const normalizedPlanRuntimeState = normalizePlanRuntimeState(planRuntimeState);
  const normalizedMutationRuntimeState =
    normalizeMutationRuntimeState(mutationRuntimeState);
  const normalizedCallerAuthorityConfigured =
    normalizeCallerAuthorityConfigured(callerAuthorityConfigured);
  const normalizedReadAuthorityResolved = normalizeReadAuthorityResolved(
    readAuthorityResolved,
  );
  const availability = toolAvailability(
    normalizedCallerAuthorityConfigured,
    normalizedMutationRuntimeState,
    normalizedPlanRuntimeState,
    normalizedSessionReadState,
  );
  const pythonReady = optionalPythonReady(observation);
  const pythonReason =
    observation.interpreter.status !== "READY"
      ? observation.interpreter.message
      : observation.python_runtime.message;
  // An unprobed optional surface is not a broken one. Every other component
  // here distinguishes "connected but not exercised" from "failed", and
  // collapsing that distinction reported a healthy default configuration as
  // UNAVAILABLE, which is the one reading it had not earned.
  const pythonState = pythonReady
    ? "READY"
    : observation.interpreter.status === "UNAVAILABLE" ||
        observation.python_runtime.status === "UNAVAILABLE"
      ? "UNAVAILABLE"
      : "CONFIGURED_UNVERIFIED";
  const mcpOperational = mcpSurfaceOperational({
    observation,
    availability,
    callerAuthorityConfigured: normalizedCallerAuthorityConfigured,
    readAuthorityResolved: normalizedReadAuthorityResolved,
    sessionReadState: normalizedSessionReadState,
    planRuntimeState: normalizedPlanRuntimeState,
    mutationRuntimeState: normalizedMutationRuntimeState,
  });
  return {
    data: {
      components: [
        {
          component: "plugin_payload",
          plugin_version: observation.payload.plugin_version,
          state: observation.payload.status,
          ...(observation.payload.status === "READY"
            ? {}
            : { reason: observation.payload.message }),
        },
        {
          component: "node_runtime",
          state: "READY",
          version: observation.node_runtime.version,
        },
        {
          component: "python_runtime",
          execution_probe: observation.interpreter.execution_probe,
          interpreter_state: observation.interpreter.status,
          optional: true,
          runtime_manifest_state: observation.python_runtime.status,
          state: pythonState,
          ...(pythonReady ? {} : { reason: pythonReason }),
        },
        {
          component: "workspace_map",
          // This component used to be a constant, so a health report produced
          // with no workspace at all still said the map surface was
          // configured. The observation this same call already holds is the
          // answer.
          reason: !normalizedReadAuthorityResolved
            ? "no read authority resolved for this request, so no map request can be authenticated"
            : observation.workspace.status === "CONFIGURED"
              ? "the installed process authority authenticates and rechecks the fixed paper-curation roots for every map request; source embeddings retain LOCAL_STDIO_READ_V1"
              : typeof observation.workspace.message === "string"
                ? observation.workspace.message
                : observation.workspace.requirement,
          state: !normalizedReadAuthorityResolved
            ? "UNAVAILABLE"
            : observation.workspace.status === "CONFIGURED"
              ? "CONFIGURED"
              : "UNAVAILABLE",
        },
        {
          component: "forge_session_read",
          ...(normalizedSessionReadState === "READY"
            ? { state: "READY" }
            : normalizedSessionReadState === "UNAVAILABLE"
              ? { reason: SESSION_UNAVAILABLE_REASON, state: "UNAVAILABLE" }
              : {
                  reason: SESSION_UNPROBED_REASON,
                  state: "CONFIGURED_UNVERIFIED",
                }),
        },
        {
          component: "forge_plan_runtime",
          state: normalizedPlanRuntimeState,
          ...(normalizedPlanRuntimeState === "READY"
            ? {}
            : {
                reason: normalizedPlanRuntimeState === "UNAVAILABLE"
                  ? "the durable plan compiler is unavailable"
                  : `all ${INSTALLED_PLAN_TOOL_NAMES.length} plan compilers were supplied without startup qualification`,
              }),
        },
        {
          bound_tools: normalizedCallerAuthorityConfigured &&
              normalizedMutationRuntimeState !== "UNAVAILABLE"
            ? [...INSTALLED_MUTATION_PROFILE.boundToolNames]
            : [],
          component: "forge_mutation_runtime",
          reason: normalizedMutationRuntimeState === "UNAVAILABLE"
            ? MUTATION_RUNTIME_UNAVAILABLE_REASON
            : normalizedCallerAuthorityConfigured
              ? normalizedMutationRuntimeState === "READY"
                ? `all ${INSTALLED_MUTATION_TOOL_NAMES.length} mutation routes are composed; every real call still requires installed caller admission and current paper-curation root revalidation`
                : `all ${INSTALLED_MUTATION_TOOL_NAMES.length} MCP mutation routes were supplied without startup qualification`
              : CALLER_AUTHORITY_REQUIRED_REASON,
          state:
            normalizedMutationRuntimeState === "UNAVAILABLE" ||
            !normalizedCallerAuthorityConfigured
              ? "UNAVAILABLE"
              : normalizedMutationRuntimeState,
          unavailable_tool_count:
            availability.unavailableMutationTools.length,
        },
        {
          component: "workflow_execution",
          reason: normalizedMutationRuntimeState === "UNAVAILABLE"
            ? MUTATION_RUNTIME_UNAVAILABLE_REASON
            : !normalizedCallerAuthorityConfigured
              ? CALLER_AUTHORITY_REQUIRED_REASON
              : normalizedMutationRuntimeState === "READY"
                ? "search, validation, Parliament adjudication, promotion, Passport publication, and the remaining T02 effects are bound to canonical artifacts"
                : "workflow mutation routes were supplied without startup qualification",
          state: normalizedMutationRuntimeState === "UNAVAILABLE" ||
              !normalizedCallerAuthorityConfigured
            ? "UNAVAILABLE"
            : normalizedMutationRuntimeState,
        },
      ],
      current_qualified_status: QUALIFIED_STATUS,
      full_v4_operational: false,
      implementation_target: IMPLEMENTATION_TARGET,
      implementation_target_status: IMPLEMENTATION_TARGET_STATUS,
      overall_state: mcpOperational ? "READY" : "DEGRADED",
      qualified_status: QUALIFIED_STATUS,
    },
    degradationReason: mcpOperational
      ? null
      : surfaceDegradationReason({
          observation,
          availability,
          callerAuthorityConfigured: normalizedCallerAuthorityConfigured,
          readAuthorityResolved: normalizedReadAuthorityResolved,
          mutationRuntimeState: normalizedMutationRuntimeState,
        }),
    state: mcpOperational ? "READY" : "DEGRADED",
  };
}
