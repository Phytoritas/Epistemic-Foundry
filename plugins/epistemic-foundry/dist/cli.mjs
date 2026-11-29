#!/usr/bin/env node
// The payload CLI that `bin/efoundry.mjs` dispatches to.
//
// Status and health are read-only observations owned by this Node payload.
// Except for the closed installed EVOLVE namespace below, commands owned by
// the bundled Python runtime are handed to it unchanged, with stdout, stderr,
// and the exit status forwarded verbatim.

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  readSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  RUNTIME_ERRORS,
  prepareBundledResearchSnapshot,
  readBundledPhaseERequiredKinds,
  runBundledCli,
  validateBundledDomainArtifact,
} from "./python-runtime.mjs";
import {
  commandSurface,
  runCommand,
} from "./plugin-host/cli/command-surface.mjs";
import { emitJson } from "./plugin-host/cli/envelope.mjs";
import {
  CliContractError,
  exitCodeFor,
} from "./plugin-host/cli/error-codes.mjs";
import {
  LOCAL_INSTALLED_SERVICE_CAPABILITIES,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
} from "./foundry-kernel/capabilities/local-installed-service-profile.mjs";
import {
  EvolutionRunQualificationWorkerError,
} from "./foundry-kernel/integrations/evolution-promotion/index.mjs";
import {
  publishGateDecision,
  publishPhaseArtifactSet,
  publishSessionTransitionRequest,
} from "./foundry-kernel/forge/session/index.mjs";
import { composedHandlerPort } from "./plugin-host/mcp/write/adapter.mjs";
import {
  failure as canonicalFailure,
} from "./plugin-host/mcp/write/schema-validation.mjs";
import {
  UNBOUND_DIAGNOSTIC_WORKSPACE_ID,
} from "./plugin-host/mcp/read/local-stdio-handler.mjs";
import { MutationAdmissionError } from "./plugin-host/mcp/write/admission.mjs";
import {
  PATH_BOUNDARY,
  PATH_TARGET_MODE,
  resolveBoundaryPath,
  resolvePluginPaths,
} from "./plugin-host/paths/path-resolution.mjs";
import { createInstalledMcpRuntime } from "./installed-mcp-runtime.mjs";
import {
  adoptInstalledPersistedWorkspaceBinding,
  createInstalledLocalServiceContext,
} from "./installed-service-authority.mjs";
import {
  applyInstalledPluginDataBinding,
  applyInstalledResearchWorkspaceBinding,
  applyInstalledRuntimeQualificationBinding,
  isManagedCodexPluginRoot,
} from "./installed-workspace-binding.mjs";
import {
  InstalledEvolutionRunSpecQualificationError,
  createLocalStdioRootWorkspaceAuthorizationPort,
  openPluginForgeDomainMutationRuntime,
  openPluginForgeReadRuntime,
  openPluginForgeRuntime,
} from "./installed-forge-runtime.mjs";
import {
  createHealthProjection,
  createStatusProjection,
  observeRuntime,
} from "./runtime-observation.mjs";

// Exit status for "the runtime could not start", which is not a command
// outcome.  It must not collide with either existing table: the Python CLI
// uses 0/10/20/30/40/50/60/70/80 and the T01 CLI table reserves 10-12, 20-22,
// 30, 40, 41 and 70.  71 is free in both.
const RUNTIME_UNAVAILABLE = 71;
const EVOLUTION_SETUP_REFUSED = 72;
const EVOLUTION_SETUP_RECONCILIATION_REQUIRED = 73;
const SESSION_SEAL_REFUSED = 72;
// The Python CLI already fixed this meaning: only COMPLETED is PASS/0, and
// every other terminal evolution status is BLOCKED/30 (see
// src/epistemic_foundry/cli/main.py EXIT_CODES and cmd_evolve_run). The
// installed Node path rebuilt its public result from the checkpoint and
// hardcoded status 0 for both the PARTIAL and the COMPLETED/BLOCKED envelope,
// so a run whose Effect was recorded FAILED still exited 0. A caller that
// scripts `evolve run` reads that as a finished, successful generation.
const EVOLUTION_RUN_BLOCKED = 30;
const EVOLUTION_RUN_PASS_STATUS = "COMPLETED";
const CANONICAL_COMMANDS = Object.freeze(commandSurface());
const CLI_INPUT_ERROR_CODES = new Set(["ARGUMENTS_INVALID", "UNKNOWN_COMMAND"]);
const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EVOLUTION_SETUP_CAPABILITY = "evolution.run.qualify";
const EVOLUTION_RUN_CAPABILITY = "evolution.run.execute";
const EVOLUTION_RESOURCE_SCOPE = "db.evolution_runs";
const MAX_EVOLUTION_RUN_SPEC_BYTES = 8 * 1024 * 1024;
const MAX_EVOLUTION_MATERIAL_PATH_CHARACTERS = 4096;
const EVOLUTION_COMMAND_UNAVAILABLE = "EVOLUTION_COMMAND_UNAVAILABLE";
const EVOLUTION_COMMAND_UNAVAILABLE_MESSAGE =
  "only evolve setup and evolve run are available in the installed plugin runtime";
const EVOLUTION_SETUP_INPUT_ERROR = "EVOLUTION_SETUP_INPUT_INVALID";
const EVOLUTION_SETUP_INPUT_MESSAGE =
  "evolve setup requires a bounded EvolutionRunSpec on stdin, one " +
  "workspace-relative evaluator bundle file, one workspace-relative " +
  "holdout manifest file, one idempotency key, --expected-revision null, " +
  "and --research-brief-file with exact resolved_ref_files and " +
  "seed_genome_files for paper-curation evidence_v2";
const EVOLUTION_RUN_INPUT_ERROR = "EVOLUTION_RUN_INPUT_INVALID";
const EVOLUTION_RUN_INPUT_MESSAGE =
  "evolve run requires exactly one existing persisted run identifier";
const SESSION_SEAL_CAPABILITY = "mcp.write.session";
const SESSION_COMMAND_UNAVAILABLE = "SESSION_COMMAND_UNAVAILABLE";
const SESSION_COMMAND_UNAVAILABLE_MESSAGE =
  "only session seal-transition-request, session seal-phase-set, and " +
  "session seal-gate-decision are available outside the canonical MCP " +
  "session commands";
const SESSION_SEAL_INPUT_ERROR = "SESSION_SEAL_INPUT_INVALID";
const EVOLUTION_SETUP_BLOCKED_CODES = new Set([
  "EVOLUTION_RUN_EFFECT_RECONCILING",
  "EVOLUTION_RUN_RECONCILIATION_REQUIRED",
  "CAPABILITY_EVENT_RECONCILIATION_REQUIRED",
]);
const EVOLUTION_SETUP_FAIL_CODES = new Set([
  "EVOLUTION_RUN_ALREADY_QUALIFIED",
  "EVOLUTION_RUN_ARTIFACT_INVALID",
  "EVOLUTION_RUN_INPUT_INVALID",
  "EVOLUTION_RUN_SPEC_QUALIFICATION_REFUSED",
  // Durable state the worker inspected and refused. The runtime started, ran,
  // and reached a judgement about stored material; answering
  // RUNTIME_UNAVAILABLE for these told the operator the process could not
  // start and sent them to look at the interpreter and payload instead of at
  // the D01/E01/E03 state that actually blocked the run.
  "EVOLUTION_RUN_BINDING_INVALID",
  "EVOLUTION_RUN_BINDING_MISSING",
  "EVOLUTION_RUN_DEPENDENCY_IDENTITY_MISMATCH",
  "EVOLUTION_RUN_EFFECT_INVALID",
  "EVOLUTION_RUN_INSPECTION_INVALID",
  "EVOLUTION_RUN_LEASE_INVALID",
  "EVOLUTION_RUN_LEASE_COMMAND_INVALID",
  "EVOLUTION_RUN_PREPARATION_INVALID",
  "EVOLUTION_RUN_RECEIPT_MISSING",
  "EVOLUTION_RUN_RECOVERY_INVALID",
  "EVOLUTION_RUN_RESULT_INVALID",
  "CAPABILITY_STATE_INTEGRITY_FAILED",
  "CAPABILITY_STATE_MISSING",
]);
// `EVOLUTION_RUN_SPEC_INVALID` was carried here with no producer anywhere in
// the runtime; the real refusal codes are the two qualification ones above.
//
// Codes deliberately left to RUNTIME_UNAVAILABLE because they can genuinely
// mean a dependency did not answer: EVOLUTION_RUN_ARTIFACT_UNAVAILABLE,
// EVOLUTION_RUN_LEDGER_INVALID, EVOLUTION_RUN_LEASE_COMMAND_FAILED,
// EVOLUTION_RUN_CLOCK_FAILED, EVOLUTION_RUN_CLOCK_INVALID,
// EVOLUTION_RUN_INVALID_DEPENDENCY and
// EVOLUTION_RUN_SPEC_QUALIFICATION_UNAVAILABLE. Each folds an infrastructure
// outage together with a contract violation, so neither exit status would be
// true for every case; the unavailable reading is the safe one.
const EVOLUTION_SETUP_RUNTIME_ERROR_CODES = new Set([
  RUNTIME_ERRORS.BUNDLED_IMPORT_FAILED,
  RUNTIME_ERRORS.PYTHON_INTERPRETER_NOT_FOUND,
  RUNTIME_ERRORS.PYTHON_VERSION_UNSUPPORTED,
  RUNTIME_ERRORS.RUNTIME_INTEGRITY_FAILED,
  // The snapshot child can fail without ever judging the research material:
  // stdin I/O fails, the child is killed or times out, or it returns output
  // whose protocol shape or hash does not hold. python-runtime.mjs reports all
  // of those as BUNDLED_VALIDATION_FAILED, and leaving it out of this set made
  // the CLI answer EVOLUTION_SETUP_INPUT_INVALID with exit 72 — telling the
  // operator their brief, evidence or seeds were malformed when the material
  // was never read. The registry answering nothing is the same class of fault.
  RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED,
  RUNTIME_ERRORS.ARTIFACT_SCHEMA_UNAVAILABLE,
]);

const isExactInstalledEntrypoint = () => {
  try {
    if (
      realpathSync.native(fileURLToPath(import.meta.url)) !==
      realpathSync.native(join(PLUGIN_ROOT, "dist", "cli.mjs"))
    ) {
      return false;
    }
    if (import.meta.main === true) return true;
    const injectedCodeFlags = new Set([
      "-e",
      "--eval",
      "-p",
      "--print",
      "--input-type",
    ]);
    if (
      process.execArgv.some((argument) => {
        const [flag] = argument.split("=", 1);
        return injectedCodeFlags.has(flag);
      })
    ) {
      return false;
    }
    return typeof process.argv[1] === "string" &&
      realpathSync.native(process.argv[1]) ===
        realpathSync.native(join(PLUGIN_ROOT, "bin", "efoundry.mjs"));
  } catch {
    return false;
  }
};

if (
  isExactInstalledEntrypoint() &&
  process.platform === "win32" &&
  isManagedCodexPluginRoot(PLUGIN_ROOT)
) {
  // The installed research plugin is a single-workspace paper-curation
  // appliance. Source/library embeddings remain configurable, but an
  // installed invocation cannot inherit a different project selector.
  applyInstalledResearchWorkspaceBinding(process.env);
  // A plugin host injects PLUGIN_DATA; a direct shell invocation from another
  // project does not. Without it the caller authority port is null and the
  // whole surface reports itself unavailable, so derive the managed data root
  // the host would have supplied. An injected value is left untouched.
  applyInstalledPluginDataBinding(process.env, PLUGIN_ROOT);
  // A verified store may predate the canonical `paper-curation` selector.
  // Adopt only its authenticated selector; the workspace root remains fixed.
  adoptInstalledPersistedWorkspaceBinding(process.env);
  // A managed command must report the runtime it can actually execute, not
  // the source-embedding default where the bounded Python probe is optional.
  applyInstalledRuntimeQualificationBinding(process.env);
}

const createEntrypointCallerAuthorityPort = () => {
  if (!isExactInstalledEntrypoint()) return null;
  try {
    const context = createInstalledLocalServiceContext();
    if (context === null) return null;
    const profileAuthority = Object.freeze({
      authenticate: Object.freeze(() =>
        Object.freeze({
          principal_id: LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
          principal_type: LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
          workspace_id: context.workspaceId,
          capabilities: Object.freeze([
            ...LOCAL_INSTALLED_SERVICE_CAPABILITIES,
          ]),
        })),
    });
    if (!context.qualifyAuthentication(profileAuthority.authenticate())) {
      return null;
    }
    return Object.freeze({
      authenticate: Object.freeze((_admission) => {
        context.authorizeCurrent();
        return profileAuthority.authenticate();
      }),
      authenticateRead: context.authenticateRead,
      authorizeRead: context.authorizeRead,
      authorizeResolution: context.authorizeResolution,
    });
  } catch {
    return null;
  }
};

const installedLocalServiceAuthorityPort =
  createEntrypointCallerAuthorityPort();

const HELP = `epistemic-foundry plugin CLI

Usage: efoundry [--json] <command> [args...]

Human-readable Node-only diagnostics (without --json):
  status                  report version and honest maturity
  health                  report component readiness and degraded states

Commands provided by the optional bundled Python runtime:
  schemas                 list canonical schemas
  validate                validate an artifact against a canonical schema
  ledger verify           verify a Noetic Ledger hash chain
  retrieve build          build a lexical index from a corpus
  retrieve query          query the index or run a retrieval lane

Installed EVOLVE commands:
  evolve setup --evaluator-bundle-file <path> --holdout-manifest-file <path>
               --research-brief-file <workspace-relative-path>
               --idempotency-key <key> --expected-revision null [--dry-run]
                          qualify stdin EvolutionRunSpec plus the two exact
                          workspace-relative material files and persist them;
                          a research brief also names every remaining resolved
                          reference and seed as workspace-relative read-only files
                          requires the pinned Windows research workspace
                          dry-run records the immutable input and NOT_EXECUTED
                          effect evidence, but no run qualification binding
  evolve run <persisted-run-id>
                          run or resume the qualified D01/D03 state through the
                          installed T05 native/Shinka coordinator
                          and write a noncanonical public projection beneath
                          PLUGIN_DATA\\forge\\exports\\runs (never the research workspace)

Installed session sealing commands:
  session seal-transition-request --request-file <plugin-data-relative-path>
                          seal a ForgeTransitionRequest proposal in D03
  session seal-phase-set --set-file <plugin-data-relative-path>
                          seal a PhaseArtifactSet candidate in D03
  session seal-gate-decision --decision-file <plugin-data-relative-path>
                          seal a GateDecision candidate in D03
                          candidate files live beneath PLUGIN_DATA; the bound
                          research workspace remains read-only
                          append --json for a machine-readable envelope

Standalone literature tools (run from the plugin directory with Python 3.12+):
  python scripts/literature-research.py --help
                          compare hypotheses with excerpts from your sources
  python scripts/literature-source-context.py --help
                          find exact passages in local sources for a saved run
  python scripts/literature-reread.py --help
                          expand the source excerpts for a selected candidate
  python scripts/research-monitor.py --help
                          view saved research documents in a local browser

Plugin-local commands:
  --runtime-info          describe the bundled runtime and interpreter
  --help                  show this message

Canonical MCP commands:
  <command> --input <json> [--json]
                          installed calls omit workspace_id; the server uses
                          the pinned research workspace regardless of the launching project

Served retrieval lanes: lexical, citation, entity_variable.
The other eight canonical lanes are declared and return UNSEARCHED.
`;

function canonicalCommandFor(argv) {
  const commandPrefix = argv.filter((token) => token !== "--json");
  return CANONICAL_COMMANDS.find(
    (entry) =>
      commandPrefix.length >= entry.segments.length &&
      entry.segments.every(
        (segment, index) => segment === commandPrefix[index],
      ),
  ) ?? null;
}

function emitCanonicalFailure({
  wantsJson,
  tool,
  requestId,
  errorCode,
  message,
  details = null,
  exitCode = exitCodeFor(errorCode),
}) {
  if (wantsJson) {
    const spec = tool === null ? null : { name: tool };
    process.stdout.write(
      emitJson(
        canonicalFailure(
          spec,
          requestId,
          errorCode,
          message,
          details,
        ).envelope,
      ),
    );
  } else {
    process.stderr.write(`${errorCode}: ${message}\n`);
  }
  return exitCode;
}

function emitCanonicalCliFailure(wantsJson, tool, requestId) {
  return emitCanonicalFailure({
    wantsJson,
    tool,
    requestId,
    errorCode: "INVALID_REQUEST",
    message: "CLI arguments do not match the canonical command contract",
  });
}

async function runCanonicalCommand(argv, wantsJson) {
  const requestId = `CLI-${process.pid}`;
  const command = canonicalCommandFor(argv);
  const tool = command?.tool ?? null;
  const configuredWorkspaceId = process.env.EFOUNDRY_WORKSPACE_ID;
  const workspaceId =
    typeof configuredWorkspaceId === "string" &&
    configuredWorkspaceId.length > 0
      ? configuredWorkspaceId
      : UNBOUND_DIAGNOSTIC_WORKSPACE_ID;
  const commandArgv =
    ["foundry.status", "foundry.health"].includes(tool) &&
    !argv.includes("--input")
      ? [
          ...argv,
          "--input",
          JSON.stringify({ workspace_id: workspaceId }),
        ]
      : argv;
  let runtime;
  try {
    const callerAuthorityPort = installedLocalServiceAuthorityPort;
    runtime = createInstalledMcpRuntime({
      pluginRoot: PLUGIN_ROOT,
      pluginData: process.env.PLUGIN_DATA,
      workspaceRoot: process.env.EFOUNDRY_WORKSPACE_ROOT,
      boundWorkspaceId: workspaceId,
      callerAuthorityPort,
    });
  } catch {
    return emitRuntimeFailure(
      {
        error_code: "RUNTIME_UNAVAILABLE",
        message: "installed MCP runtime is unavailable",
      },
      wantsJson,
      tool,
      requestId,
    );
  }

  let exitCode;
  let bufferedStdout = "";
  let deferredFailure = null;
  try {
    const outcome = await runCommand(
      commandArgv,
      composedHandlerPort(runtime.handlerPort),
      {
        requestId,
      },
    );
    bufferedStdout = outcome.stdout;
    exitCode = outcome.exitCode;
  } catch (error) {
    deferredFailure = error instanceof CliContractError &&
        CLI_INPUT_ERROR_CODES.has(error.code)
      ? "CLI_INPUT"
      : "RUNTIME_UNAVAILABLE";
  }

  try {
    runtime.close();
  } catch {
    return emitRuntimeFailure(
      {
        error_code: "RUNTIME_UNAVAILABLE",
        message: "installed CLI runtime close failed",
      },
      wantsJson,
      tool,
      requestId,
    );
  }
  if (deferredFailure === "CLI_INPUT") {
    return emitCanonicalCliFailure(wantsJson, tool, requestId);
  }
  if (deferredFailure === "RUNTIME_UNAVAILABLE") {
    return emitRuntimeFailure(
      {
        error_code: "RUNTIME_UNAVAILABLE",
        message: "installed MCP runtime is unavailable",
      },
      wantsJson,
      tool,
      requestId,
    );
  }
  if (bufferedStdout.length > 0) process.stdout.write(bufferedStdout);
  return exitCode;
}

function emitRuntimeFailure(
  failure,
  wantsJson,
  tool = null,
  requestId = `CLI-${process.pid}`,
) {
  if (wantsJson) {
    return emitCanonicalFailure({
      wantsJson,
      tool,
      requestId,
      errorCode: "INTERNAL",
      message: "installed CLI runtime is unavailable",
      details: { runtime_status: "RUNTIME_UNAVAILABLE" },
      exitCode: RUNTIME_UNAVAILABLE,
    });
  }
  process.stderr.write(`${failure.error_code}: ${failure.message}\n`);
  return RUNTIME_UNAVAILABLE;
}

function emitStatus(projection, wantsJson) {
  const payload = projection.data;
  if (wantsJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(
      `Epistemic Foundry ${payload.plugin_version ?? "unknown"}\n` +
        `qualified status:      ${payload.current_qualified_status}\n` +
        `implementation target: ${payload.implementation_target} (${payload.implementation_target_status})\n` +
        `overall state:         ${projection.state}\n` +
        `full v4 operational:   ${payload.full_v4_operational}\n` +
        `plugin payload:        ${payload.payload.status}\n` +
        `Node runtime:          ${payload.node_runtime.status} (${payload.node_runtime.version})\n` +
        `optional Python:       ${payload.interpreter.status}\n` +
        `workspace mapping:     ${payload.workspace.status}\n` +
        `bound MCP tools:       ${payload.bound_tools.join(", ")}\n` +
        `unavailable MCP tools: ${payload.unbound_tools.join(", ")}\n`,
    );
  }
  return 0;
}

function emitHealth(projection, wantsJson) {
  const payload = projection.data;
  if (wantsJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(
      `overall state: ${projection.state}\n` +
        `qualified status: ${payload.current_qualified_status}\n` +
        `implementation target: ${payload.implementation_target} (${payload.implementation_target_status})\n`,
    );
    for (const component of payload.components) {
      process.stdout.write(
        `${component.component}: ${component.state}${component.reason ? ` — ${component.reason}` : ""}\n`,
      );
    }
  }
  return 0;
}

/**
 * Observe status/health through the canonical runtime and render the text form.
 *
 * Returns an exit code, or null when the runtime could not be observed at all,
 * which leaves the caller free to print the fail-closed projection instead of
 * claiming a readiness this process never established.
 */
async function renderObservedProjection(command) {
  const requestId = `CLI-${process.pid}`;
  const configuredWorkspaceId = process.env.EFOUNDRY_WORKSPACE_ID;
  const workspaceId =
    typeof configuredWorkspaceId === "string" &&
    configuredWorkspaceId.length > 0
      ? configuredWorkspaceId
      : UNBOUND_DIAGNOSTIC_WORKSPACE_ID;
  let runtime;
  try {
    runtime = createInstalledMcpRuntime({
      pluginRoot: PLUGIN_ROOT,
      pluginData: process.env.PLUGIN_DATA,
      workspaceRoot: process.env.EFOUNDRY_WORKSPACE_ROOT,
      boundWorkspaceId: workspaceId,
      callerAuthorityPort: installedLocalServiceAuthorityPort,
    });
  } catch {
    return null;
  }
  let observed = null;
  try {
    const outcome = await runCommand(
      [command, "--input", JSON.stringify({ workspace_id: workspaceId }), "--json"],
      composedHandlerPort(runtime.handlerPort),
      { requestId },
    );
    observed = JSON.parse(outcome.stdout);
  } catch {
    observed = null;
  }
  try {
    runtime.close();
  } catch {
    return null;
  }
  const data = observed?.data ?? null;
  const state = observed?.read_model_state ?? null;
  if (data === null || typeof state !== "string") return null;
  const projection = {
    data,
    state,
    degradationReason: observed?.degradation_reason ?? null,
  };
  return command === "status"
    ? emitStatus(projection, false)
    : emitHealth(projection, false);
}

function runtimeInfo(wantsJson) {
  const observation = observeRuntime();
  const interpreter = observation.interpreter;
  const payload = {
    interpreter,
    runtime: observation.python_runtime,
  };
  if (wantsJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(
      `runtime scope: ${payload.runtime.scope ?? "unknown"}\n` +
        `source commit: ${payload.runtime.source_commit ?? "unknown"}\n` +
        `bundled files: ${payload.runtime.file_count ?? "unknown"}\n` +
        `interpreter:   ${
          interpreter.command ?? interpreter.error_code ?? interpreter.status
        }\n`,
    );
  }
  const ready =
    interpreter.status === "READY" && payload.runtime.status === "READY";
  const configured =
    interpreter.status === "CONFIGURED_UNVERIFIED" &&
    payload.runtime.status === "CONFIGURED_UNVERIFIED";
  return ready || configured ? 0 : RUNTIME_UNAVAILABLE;
}

class EvolutionSetupInputError extends Error {
  constructor(wantsJson = false) {
    super(EVOLUTION_SETUP_INPUT_MESSAGE);
    this.name = "EvolutionSetupInputError";
    this.code = EVOLUTION_SETUP_INPUT_ERROR;
    this.wantsJson = wantsJson;
  }
}

class EvolutionRunInputError extends Error {
  constructor(wantsJson = false) {
    super(EVOLUTION_RUN_INPUT_MESSAGE);
    this.name = "EvolutionRunInputError";
    this.code = EVOLUTION_RUN_INPUT_ERROR;
    this.wantsJson = wantsJson;
  }
}

class EvolutionSetupRuntimeError extends Error {
  constructor(code) {
    super("paper-curation research snapshot runtime is unavailable");
    this.name = "EvolutionSetupRuntimeError";
    this.code = code;
  }
}

class SessionSealInputError extends Error {
  constructor(command, wantsJson = false) {
    super(
      `${command.command} requires exactly ${command.fileFlag} ` +
        "<plugin-data-relative-path> [--json]",
    );
    this.name = "SessionSealInputError";
    this.code = SESSION_SEAL_INPUT_ERROR;
    this.wantsJson = wantsJson;
  }
}

const PHASE_ARTIFACT_SET_PUBLISHER_PORTS = Object.freeze({
  validateDomainArtifact: validateBundledDomainArtifact,
  readPhaseERequiredKinds: Object.freeze(() =>
    readBundledPhaseERequiredKinds(PLUGIN_ROOT)),
});

const SESSION_TRANSITION_REQUEST_COMMAND = Object.freeze({
  command: "session seal-transition-request",
  subcommand: "seal-transition-request",
  fileFlag: "--request-file",
  publish: Object.freeze((artifactStore, candidate) =>
    publishSessionTransitionRequest(artifactStore, candidate)),
  projectResult: Object.freeze((result) => ({
    artifactId: result.artifactId,
    receiptId: result.receiptId,
  })),
});

const SESSION_PHASE_SET_COMMAND = Object.freeze({
  command: "session seal-phase-set",
  subcommand: "seal-phase-set",
  fileFlag: "--set-file",
  publish: Object.freeze((artifactStore, candidate) =>
    publishPhaseArtifactSet(
      artifactStore,
      candidate,
      PHASE_ARTIFACT_SET_PUBLISHER_PORTS,
    )),
  projectResult: Object.freeze((result) => ({
    setId: result.setId,
    artifactId: result.setId,
    transitionReceiptIds: [...result.transitionReceiptIds],
  })),
});

const SESSION_GATE_DECISION_COMMAND = Object.freeze({
  command: "session seal-gate-decision",
  subcommand: "seal-gate-decision",
  fileFlag: "--decision-file",
  publish: Object.freeze((artifactStore, candidate) =>
    publishGateDecision(artifactStore, candidate)),
  projectResult: Object.freeze((result) => ({
    gateId: result.gateId,
    receiptId: result.receiptId,
    transitionReceiptIds: [...result.transitionReceiptIds],
  })),
});

const evolutionSetupInputError = (wantsJson = false) => {
  throw new EvolutionSetupInputError(wantsJson);
};

const sessionSealInputError = (command, wantsJson = false) => {
  throw new SessionSealInputError(command, wantsJson);
};

function parseSessionSealArguments(argv, command) {
  const normalized = [];
  let jsonSeen = false;
  for (const token of argv) {
    if (token === "--json") {
      if (jsonSeen) sessionSealInputError(command, true);
      jsonSeen = true;
    } else {
      normalized.push(token);
    }
  }
  const relativePath = normalized[3];
  if (
    normalized.length !== 4 ||
    normalized[0] !== "session" ||
    normalized[1] !== command.subcommand ||
    normalized[2] !== command.fileFlag ||
    typeof relativePath !== "string" ||
    relativePath.length === 0 ||
    relativePath.length > MAX_EVOLUTION_MATERIAL_PATH_CHARACTERS ||
    /\p{Cc}/u.test(relativePath)
  ) {
    sessionSealInputError(command, jsonSeen);
  }
  return Object.freeze({ command, relativePath, wantsJson: jsonSeen });
}

function parseEvolutionSetupArguments(argv) {
  const normalized = [];
  let jsonSeen = false;
  for (const token of argv) {
    if (token === "--json") {
      if (jsonSeen) evolutionSetupInputError(true);
      jsonSeen = true;
    } else {
      normalized.push(token);
    }
  }
  if (normalized[0] !== "evolve" || normalized[1] !== "setup") {
    evolutionSetupInputError(jsonSeen);
  }
  let dryRun = false;
  let dryRunSeen = false;
  let evaluatorBundleFile = null;
  let expectedRevisionSeen = false;
  let holdoutManifestFile = null;
  let idempotencyKey = null;
  let researchBriefFile = null;
  for (let index = 2; index < normalized.length; index += 1) {
    const token = normalized[index];
    if (token === "--dry-run") {
      if (dryRunSeen) evolutionSetupInputError(jsonSeen);
      dryRunSeen = true;
      dryRun = true;
      continue;
    }
    if (token === "--idempotency-key") {
      if (
        idempotencyKey !== null ||
        typeof normalized[index + 1] !== "string"
      ) {
        evolutionSetupInputError(jsonSeen);
      }
      idempotencyKey = normalized[index + 1];
      index += 1;
      continue;
    }
    if (token === "--evaluator-bundle-file") {
      if (
        evaluatorBundleFile !== null ||
        typeof normalized[index + 1] !== "string"
      ) {
        evolutionSetupInputError(jsonSeen);
      }
      evaluatorBundleFile = normalized[index + 1];
      index += 1;
      continue;
    }
    if (token === "--holdout-manifest-file") {
      if (
        holdoutManifestFile !== null ||
        typeof normalized[index + 1] !== "string"
      ) {
        evolutionSetupInputError(jsonSeen);
      }
      holdoutManifestFile = normalized[index + 1];
      index += 1;
      continue;
    }
    if (token === "--research-brief-file") {
      if (
        researchBriefFile !== null ||
        typeof normalized[index + 1] !== "string"
      ) {
        evolutionSetupInputError(jsonSeen);
      }
      researchBriefFile = normalized[index + 1];
      index += 1;
      continue;
    }
    if (token === "--expected-revision") {
      if (expectedRevisionSeen || normalized[index + 1] !== "null") {
        evolutionSetupInputError(jsonSeen);
      }
      expectedRevisionSeen = true;
      index += 1;
      continue;
    }
    evolutionSetupInputError(jsonSeen);
  }
  if (
    typeof evaluatorBundleFile !== "string" ||
    evaluatorBundleFile.length === 0 ||
    evaluatorBundleFile.length > MAX_EVOLUTION_MATERIAL_PATH_CHARACTERS ||
    /\p{Cc}/u.test(evaluatorBundleFile) ||
    typeof holdoutManifestFile !== "string" ||
    holdoutManifestFile.length === 0 ||
    holdoutManifestFile.length > MAX_EVOLUTION_MATERIAL_PATH_CHARACTERS ||
    /\p{Cc}/u.test(holdoutManifestFile) ||
    typeof researchBriefFile !== "string" ||
    researchBriefFile.length === 0 ||
    researchBriefFile.length > MAX_EVOLUTION_MATERIAL_PATH_CHARACTERS ||
    /\p{Cc}/u.test(researchBriefFile) ||
    typeof idempotencyKey !== "string" ||
    idempotencyKey.length === 0 ||
    idempotencyKey.length > 200 ||
    !expectedRevisionSeen
  ) {
    evolutionSetupInputError(jsonSeen);
  }
  return Object.freeze({
    dryRun,
    evaluatorBundleFile,
    holdoutManifestFile,
    idempotencyKey,
    researchBriefFile,
    wantsJson: jsonSeen,
  });
}

function parseEvolutionRunArguments(argv) {
  const normalized = [];
  let jsonSeen = false;
  for (const token of argv) {
    if (token === "--json") {
      if (jsonSeen) throw new EvolutionRunInputError(true);
      jsonSeen = true;
    } else {
      normalized.push(token);
    }
  }
  const runId = normalized[2];
  if (
    normalized.length !== 3 ||
    normalized[0] !== "evolve" ||
    normalized[1] !== "run" ||
    typeof runId !== "string" ||
    runId.length === 0 ||
    runId.length > 512 ||
    /\p{Cc}/u.test(runId)
  ) {
    throw new EvolutionRunInputError(jsonSeen);
  }
  return Object.freeze({ runId, wantsJson: jsonSeen });
}

function readEvolutionRunSpecStdin(wantsJson) {
  const chunks = [];
  const retryState = new Int32Array(new SharedArrayBuffer(4));
  let total = 0;
  while (true) {
    const remaining = MAX_EVOLUTION_RUN_SPEC_BYTES + 1 - total;
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
    let count;
    try {
      count = readSync(0, chunk, 0, chunk.byteLength, null);
    } catch (error) {
      if (
        error?.code === "EAGAIN" ||
        error?.code === "EWOULDBLOCK" ||
        error?.code === "EINTR"
      ) {
        if (error.code !== "EINTR") Atomics.wait(retryState, 0, 0, 1);
        continue;
      }
      throw error;
    }
    if (count === 0) break;
    total += count;
    if (total > MAX_EVOLUTION_RUN_SPEC_BYTES) {
      evolutionSetupInputError(wantsJson);
    }
    chunks.push(chunk.subarray(0, count));
  }
  if (total === 0) evolutionSetupInputError(wantsJson);
  return Buffer.concat(chunks, total);
}

const STABLE_FILE_IDENTITY_FIELDS = Object.freeze([
  "dev",
  "ino",
  "mode",
  "size",
  "mtimeNs",
  "ctimeNs",
  "birthtimeNs",
]);

const sameStableFileIdentity = (left, right) =>
  STABLE_FILE_IDENTITY_FIELDS.every((field) => left[field] === right[field]);

const readBoundedDescriptor = (descriptor, invalidInput) => {
  const chunks = [];
  let total = 0;
  while (true) {
    const remaining = MAX_EVOLUTION_RUN_SPEC_BYTES + 1 - total;
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
    let count;
    try {
      count = readSync(descriptor, chunk, 0, chunk.byteLength, null);
    } catch (error) {
      if (error?.code === "EINTR") continue;
      invalidInput();
    }
    if (count === 0) break;
    total += count;
    if (total > MAX_EVOLUTION_RUN_SPEC_BYTES) {
      invalidInput();
    }
    chunks.push(chunk.subarray(0, count));
  }
  if (total === 0) invalidInput();
  return Buffer.concat(chunks, total);
};

function readBoundaryMaterialFile(
  resolution,
  relativePath,
  boundary,
  invalidInput,
) {
  let descriptor = null;
  try {
    const target = resolveBoundaryPath(resolution, {
      boundary,
      relativePath,
      targetMode: PATH_TARGET_MODE.EXISTING,
    });
    const pathBefore = lstatSync(target.canonicalPath, { bigint: true });
    if (
      pathBefore.isSymbolicLink() ||
      !pathBefore.isFile() ||
      pathBefore.size <= 0n ||
      pathBefore.size > BigInt(MAX_EVOLUTION_RUN_SPEC_BYTES)
    ) {
      invalidInput();
    }
    descriptor = openSync(
      target.canonicalPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const openedBefore = fstatSync(descriptor, { bigint: true });
    if (
      !openedBefore.isFile() ||
      !sameStableFileIdentity(pathBefore, openedBefore)
    ) {
      invalidInput();
    }
    const bytes = readBoundedDescriptor(descriptor, invalidInput);
    const openedAfter = fstatSync(descriptor, { bigint: true });
    const pathAfter = lstatSync(target.canonicalPath, { bigint: true });
    const rebound = resolveBoundaryPath(resolution, {
      boundary,
      relativePath,
      targetMode: PATH_TARGET_MODE.EXISTING,
    });
    if (
      pathAfter.isSymbolicLink() ||
      !pathAfter.isFile() ||
      target.canonicalPath !== rebound.canonicalPath ||
      bytes.byteLength !== Number(openedBefore.size) ||
      !sameStableFileIdentity(openedBefore, openedAfter) ||
      !sameStableFileIdentity(openedAfter, pathAfter)
    ) {
      invalidInput();
    }
    return bytes;
  } catch (error) {
    if (
      error instanceof EvolutionSetupInputError ||
      error instanceof SessionSealInputError
    ) {
      throw error;
    }
    invalidInput();
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // The already-detached bytes remain valid; runtime close is separate.
      }
    }
  }
}

function readEvolutionMaterialFile(resolution, relativePath, wantsJson) {
  return readBoundaryMaterialFile(
    resolution,
    relativePath,
    PATH_BOUNDARY.WORKSPACE_ROOT,
    () => evolutionSetupInputError(wantsJson),
  );
}

function readSessionCandidate(resolution, relativePath, command, wantsJson) {
  const bytes = readBoundaryMaterialFile(
    resolution,
    relativePath,
    PATH_BOUNDARY.PLUGIN_DATA,
    () => sessionSealInputError(command, wantsJson),
  );
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    sessionSealInputError(command, wantsJson);
  }
}

const ownErrorCode = (error) => {
  try {
    if (
      error === null ||
      !["object", "function"].includes(typeof error)
    ) {
      return null;
    }
    const descriptor = Object.getOwnPropertyDescriptor(error, "code");
    return descriptor !== undefined &&
      Object.hasOwn(descriptor, "value") &&
      typeof descriptor.value === "string"
      ? descriptor.value
      : null;
  } catch {
    return null;
  }
};

function emitEvolutionCommandUnavailable(wantsJson) {
  if (wantsJson) {
    process.stdout.write(
      emitJson({
        command: "evolve",
        error_code: EVOLUTION_COMMAND_UNAVAILABLE,
        message: EVOLUTION_COMMAND_UNAVAILABLE_MESSAGE,
        status: "UNAVAILABLE",
      }),
    );
  } else {
    process.stderr.write(
      `${EVOLUTION_COMMAND_UNAVAILABLE}: ${EVOLUTION_COMMAND_UNAVAILABLE_MESSAGE}\n`,
    );
  }
  return RUNTIME_UNAVAILABLE;
}

function emitSessionCommandUnavailable(wantsJson) {
  if (wantsJson) {
    process.stdout.write(
      emitJson({
        command: "session",
        error_code: SESSION_COMMAND_UNAVAILABLE,
        message: SESSION_COMMAND_UNAVAILABLE_MESSAGE,
        status: "UNAVAILABLE",
      }),
    );
  } else {
    process.stderr.write(
      `${SESSION_COMMAND_UNAVAILABLE}: ${SESSION_COMMAND_UNAVAILABLE_MESSAGE}\n`,
    );
  }
  return RUNTIME_UNAVAILABLE;
}

function emitSessionSealFailure(error, command, wantsJson) {
  const observedCode = ownErrorCode(error);
  let errorCode = "RUNTIME_UNAVAILABLE";
  let message = "installed session sealing runtime is unavailable";
  let exitCode = RUNTIME_UNAVAILABLE;
  let status = "FAIL";
  if (error instanceof SessionSealInputError) {
    errorCode = error.code;
    message = error.message;
    exitCode = SESSION_SEAL_REFUSED;
    status = "REFUSED";
  } else if (
    error instanceof MutationAdmissionError &&
    error.errorCode === "WORKSPACE_DENIED"
  ) {
    errorCode = "WORKSPACE_DENIED";
    message = "installed session sealing workspace binding was denied";
    exitCode = SESSION_SEAL_REFUSED;
    status = "REFUSED";
  } else if (
    observedCode !== null &&
    !new Set(["INVALID_INPUT", "UNAVAILABLE"]).has(observedCode)
  ) {
    errorCode = observedCode;
    message =
      typeof error.message === "string" && error.message.length > 0
        ? error.message
        : "the session artifact candidate was refused";
    exitCode = SESSION_SEAL_REFUSED;
    status = "REFUSED";
  }
  if (wantsJson) {
    process.stdout.write(
      emitJson({
        command: command.command,
        error_code: errorCode,
        message,
        status,
      }),
    );
  } else {
    process.stderr.write(`${errorCode}: ${message}\n`);
  }
  return exitCode;
}

function emitSessionSealResult(result, command, wantsJson, closeFailed) {
  const projected = command.projectResult(result);
  if (wantsJson) {
    process.stdout.write(
      emitJson({
        command: command.command,
        status: "SEALED",
        runtime_close_status: closeFailed ? "FAILED" : "CLOSED",
        result: projected,
      }),
    );
  } else {
    for (const [key, value] of Object.entries(projected)) {
      process.stdout.write(
        `${key}: ${Array.isArray(value) ? JSON.stringify(value) : value}\n`,
      );
    }
    if (closeFailed) {
      process.stderr.write("RUNTIME_UNAVAILABLE: installed runtime close failed\n");
    }
  }
  return closeFailed ? RUNTIME_UNAVAILABLE : 0;
}

function runSessionSeal(argv, command) {
  let parsed;
  try {
    parsed = parseSessionSealArguments(argv, command);
  } catch (error) {
    return emitSessionSealFailure(
      error,
      command,
      error?.wantsJson === true || argv.includes("--json"),
    );
  }

  let opened = null;
  let result = null;
  let executionError = null;
  let closeFailed = false;
  try {
    if (installedLocalServiceAuthorityPort === null) {
      throw new Error("installed service authority is unavailable");
    }
    const authentication = installedLocalServiceAuthorityPort.authenticate(
      Object.freeze({ capability: SESSION_SEAL_CAPABILITY }),
    );
    if (
      !authentication.capabilities.includes(SESSION_SEAL_CAPABILITY) ||
      typeof authentication.workspace_id !== "string"
    ) {
      throw new Error("installed service authority refused session sealing");
    }
    const clock = Object.freeze(() => new Date().toISOString());
    const rootAuthority = createLocalStdioRootWorkspaceAuthorizationPort({
      clock,
    });
    const authorizeResolution = Object.freeze((resolution, workspaceId) => {
      installedLocalServiceAuthorityPort.authorizeResolution(
        resolution,
        workspaceId,
      );
      rootAuthority.authorizeResolution(resolution, workspaceId);
    });
    const runtimeEnvironment = Object.freeze({
      PLUGIN_DATA: process.env.PLUGIN_DATA,
      EFOUNDRY_WORKSPACE_ROOT: process.env.EFOUNDRY_WORKSPACE_ROOT,
      EFOUNDRY_WORKSPACE_ID: authentication.workspace_id,
    });
    const materialResolution = resolvePluginPaths({
      pluginRoot: PLUGIN_ROOT,
      pluginData: runtimeEnvironment.PLUGIN_DATA,
      workspaceRoot: runtimeEnvironment.EFOUNDRY_WORKSPACE_ROOT,
    });
    authorizeResolution(materialResolution, authentication.workspace_id);
    const candidate = readSessionCandidate(
      materialResolution,
      parsed.relativePath,
      command,
      parsed.wantsJson,
    );
    opened = openPluginForgeDomainMutationRuntime({
      env: runtimeEnvironment,
      clock,
      authorizeResolution,
    });
    if (
      opened.workspaceId !== authentication.workspace_id ||
      opened.runtime?.artifactStore === null ||
      typeof opened.runtime?.artifactStore !== "object"
    ) {
      throw new Error("installed session artifact store is unavailable");
    }
    result = command.publish(opened.runtime.artifactStore, candidate);
  } catch (error) {
    executionError = error;
  } finally {
    if (opened !== null) {
      try {
        opened.close();
      } catch {
        closeFailed = true;
      }
    }
  }
  if (executionError !== null) {
    return emitSessionSealFailure(executionError, command, parsed.wantsJson);
  }
  return emitSessionSealResult(result, command, parsed.wantsJson, closeFailed);
}

function emitEvolutionSetupFailure(error, wantsJson) {
  let errorCode = "RUNTIME_UNAVAILABLE";
  let message = "installed evolution setup runtime is unavailable";
  let exitCode = RUNTIME_UNAVAILABLE;
  const observedCode = ownErrorCode(error);
  if (error instanceof EvolutionSetupInputError) {
    errorCode = error.code;
    message = error.message;
    exitCode = EVOLUTION_SETUP_REFUSED;
  } else if (
    error instanceof MutationAdmissionError &&
    error.errorCode === "WORKSPACE_DENIED"
  ) {
    errorCode = "WORKSPACE_DENIED";
    message = "installed evolution setup workspace binding was denied";
    exitCode = EVOLUTION_SETUP_REFUSED;
  } else if (error instanceof EvolutionSetupRuntimeError) {
    errorCode = error.code;
    message = error.message;
  } else if (
    error instanceof InstalledEvolutionRunSpecQualificationError
  ) {
    const refused =
      observedCode === "EVOLUTION_RUN_SPEC_QUALIFICATION_FAILED";
    errorCode = refused
      ? "EVOLUTION_RUN_SPEC_QUALIFICATION_REFUSED"
      : "EVOLUTION_RUN_SPEC_QUALIFICATION_UNAVAILABLE";
    message = refused
      ? "canonical EvolutionRunSpec rebuild was refused"
      : "canonical EvolutionRunSpec qualification runtime is unavailable";
    exitCode = refused ? EVOLUTION_SETUP_REFUSED : RUNTIME_UNAVAILABLE;
  } else if (error instanceof EvolutionRunQualificationWorkerError) {
    errorCode = observedCode ?? "RUNTIME_UNAVAILABLE";
    message = error.message;
    exitCode = EVOLUTION_SETUP_FAIL_CODES.has(errorCode)
      ? EVOLUTION_SETUP_REFUSED
      : EVOLUTION_SETUP_BLOCKED_CODES.has(errorCode)
        ? EVOLUTION_SETUP_RECONCILIATION_REQUIRED
        : RUNTIME_UNAVAILABLE;
  } else if (
    observedCode !== null &&
    EVOLUTION_SETUP_BLOCKED_CODES.has(observedCode)
  ) {
    errorCode = observedCode;
    message = "installed evolution setup requires effect reconciliation";
    exitCode = EVOLUTION_SETUP_RECONCILIATION_REQUIRED;
  }
  if (wantsJson) {
    process.stdout.write(
      emitJson({
        command: "evolve setup",
        error_code: errorCode,
        message,
        status:
          exitCode === EVOLUTION_SETUP_RECONCILIATION_REQUIRED
            ? "BLOCKED"
            : "FAIL",
      }),
    );
  } else {
    process.stderr.write(`${errorCode}: ${message}\n`);
  }
  return exitCode;
}

function emitEvolutionSetupResult(result, wantsJson, closeFailed) {
  // An unresolved effect stays unresolved whether or not the invocation asked
  // for a dry run. The worker publishes UNKNOWN with reconciliation_required
  // when its post-attempt inspect could not observe the outcome, and a dry run
  // reaches that state too: the lease was issued and the attempt was opened
  // before the inspect failed. Reading dry_run first answered DRY_RUN with exit
  // 0, which told the operator nothing happened — the one reading an
  // unresolved effect must never be given.
  const unresolved =
    result.effect_status === "UNKNOWN" || result.reconciliation_required === true;
  const status = unresolved
    ? "RECONCILIATION_REQUIRED"
    : result.dry_run
      ? "DRY_RUN"
      : result.effect_status === "FAILED"
        ? "REFUSED"
        : result.committed === true
          ? "QUALIFIED"
          : "RECONCILIATION_REQUIRED";
  const payload = {
    command: "evolve setup",
    status,
    runtime_close_status: closeFailed ? "FAILED" : "CLOSED",
    result,
  };
  if (wantsJson) {
    process.stdout.write(emitJson(payload));
  } else {
    process.stdout.write(
      `evolution run: ${result.evolution_run_id}\n` +
        `status: ${status}\n` +
        `spec hash: ${result.spec_hash}\n` +
        `effect receipt: ${result.effect_receipt_id}\n`,
    );
    if (closeFailed) {
      process.stderr.write("RUNTIME_UNAVAILABLE: installed runtime close failed\n");
    }
  }
  // A committed effect remains authoritative even when resource close reports
  // a separate runtime failure; the payload above must not erase that effect.
  if (closeFailed) return RUNTIME_UNAVAILABLE;
  if (status === "REFUSED") return EVOLUTION_SETUP_REFUSED;
  return status === "RECONCILIATION_REQUIRED"
    ? EVOLUTION_SETUP_RECONCILIATION_REQUIRED
    : 0;
}

function runEvolutionSetup(argv) {
  let parsed = null;
  let runSpecBytes;
  try {
    parsed = parseEvolutionSetupArguments(argv);
    runSpecBytes = readEvolutionRunSpecStdin(parsed.wantsJson);
  } catch (error) {
    return emitEvolutionSetupFailure(
      error,
      parsed?.wantsJson ?? (error?.wantsJson === true),
    );
  }

  let opened = null;
  let result = null;
  let executionError = null;
  let closeFailed = false;
  try {
    if (installedLocalServiceAuthorityPort === null) {
      throw new Error("installed service authority is unavailable");
    }
    const authentication = installedLocalServiceAuthorityPort.authenticate(
      Object.freeze({ capability: EVOLUTION_SETUP_CAPABILITY }),
    );
    if (
      !authentication.capabilities.includes(EVOLUTION_SETUP_CAPABILITY) ||
      typeof authentication.workspace_id !== "string"
    ) {
      throw new Error("installed service authority refused evolution setup");
    }
    const clock = Object.freeze(() => new Date().toISOString());
    const rootAuthority = createLocalStdioRootWorkspaceAuthorizationPort({
      clock,
    });
    const authorizeResolution = Object.freeze((resolution, workspaceId) => {
      installedLocalServiceAuthorityPort.authorizeResolution(
        resolution,
        workspaceId,
      );
      rootAuthority.authorizeResolution(resolution, workspaceId);
    });
    const runtimeEnvironment = Object.freeze({
      PLUGIN_DATA: process.env.PLUGIN_DATA,
      EFOUNDRY_WORKSPACE_ROOT: process.env.EFOUNDRY_WORKSPACE_ROOT,
      EFOUNDRY_WORKSPACE_ID: authentication.workspace_id,
    });
    const materialResolution = resolvePluginPaths({
      pluginRoot: PLUGIN_ROOT,
      pluginData: runtimeEnvironment.PLUGIN_DATA,
      workspaceRoot: runtimeEnvironment.EFOUNDRY_WORKSPACE_ROOT,
    });
    authorizeResolution(materialResolution, authentication.workspace_id);
    const evaluatorBundleBytes = readEvolutionMaterialFile(
      materialResolution,
      parsed.evaluatorBundleFile,
      parsed.wantsJson,
    );
    const holdoutManifestBytes = readEvolutionMaterialFile(
      materialResolution,
      parsed.holdoutManifestFile,
      parsed.wantsJson,
    );
    let researchSnapshotBytes = null;
    let researchSeedArtifacts = null;
    let researchSupportingArtifacts = null;
    let resolvedRefArtifacts = null;
    {
      const briefBytes = readEvolutionMaterialFile(
        materialResolution,
        parsed.researchBriefFile,
        parsed.wantsJson,
      );
      let brief;
      try {
        brief = JSON.parse(briefBytes.toString("utf8"));
      } catch {
        evolutionSetupInputError(parsed.wantsJson);
      }
      if (
        brief === null ||
        typeof brief !== "object" ||
        Array.isArray(brief) ||
        !Array.isArray(brief.evidence_sources) ||
        brief.evidence_sources.length === 0 ||
        !Array.isArray(brief.seed_genome_files) ||
        brief.seed_genome_files.length === 0 ||
        brief.resolved_ref_files === null ||
        typeof brief.resolved_ref_files !== "object" ||
        Array.isArray(brief.resolved_ref_files)
      ) {
        evolutionSetupInputError(parsed.wantsJson);
      }
      let runSpec;
      try {
        runSpec = JSON.parse(runSpecBytes.toString("utf8"));
      } catch {
        evolutionSetupInputError(parsed.wantsJson);
      }
      if (
        runSpec === null ||
        typeof runSpec !== "object" ||
        Array.isArray(runSpec) ||
        runSpec.resolved_refs === null ||
        typeof runSpec.resolved_refs !== "object" ||
        Array.isArray(runSpec.resolved_refs)
      ) {
        evolutionSetupInputError(parsed.wantsJson);
      }
      const separatelyMaterializedRefs = new Set([
        "corpus_evidence_snapshot",
        "evaluator_bundle",
        "holdout_manifest",
      ]);
      const expectedResolvedRefNames = Object.keys(runSpec.resolved_refs)
        .filter((name) => !separatelyMaterializedRefs.has(name))
        .sort();
      const suppliedResolvedRefNames = Object.keys(brief.resolved_ref_files).sort();
      if (
        expectedResolvedRefNames.some(
          (name) =>
            name.length === 0 ||
            name.length > 128 ||
            /\p{Cc}/u.test(name),
        ) ||
        JSON.stringify(expectedResolvedRefNames) !==
        JSON.stringify(suppliedResolvedRefNames)
      ) {
        evolutionSetupInputError(parsed.wantsJson);
      }
      let holdout;
      try {
        holdout = JSON.parse(holdoutManifestBytes.toString("utf8"));
      } catch {
        evolutionSetupInputError(parsed.wantsJson);
      }
      const hidden = brief.hidden_evaluation;
      const hiddenIds = hidden?.kind === "publication_cutoff"
        ? hidden.dependency_cluster_ids
        : hidden?.kind === "simulation_validation"
          ? hidden.simulation_case_ids
          : null;
      const holdoutHandleFields = [
        holdout?.hidden_partition_handles,
        holdout?.ood_partition_handles,
        holdout?.adversarial_partition_handles,
      ];
      const holdoutHandles = holdoutHandleFields.some(
        (handles) => handles !== undefined && !Array.isArray(handles),
      )
        ? null
        : holdoutHandleFields.flatMap((handles) => handles ?? []);
      if (
        !Array.isArray(hiddenIds) ||
        hiddenIds.length === 0 ||
        hiddenIds.some(
          (value) =>
            typeof value !== "string" ||
            value.length === 0 ||
            /(?:placeholder|dummy|todo|tbd)/iu.test(value),
        ) ||
        !Array.isArray(holdoutHandles) ||
        JSON.stringify([...new Set(hiddenIds)].sort()) !==
          JSON.stringify([...new Set(holdoutHandles)].sort())
      ) {
        evolutionSetupInputError(parsed.wantsJson);
      }
      const evidenceFiles = [];
      const sourceFiles = [];
      const seedGenomeFiles = [];
      const seenEvidencePaths = new Set();
      const seenSourcePaths = new Set();
      resolvedRefArtifacts = [];
      for (const source of brief.evidence_sources) {
        if (
          source === null ||
          typeof source !== "object" ||
          Array.isArray(source) ||
          typeof source.evidence_v2_file !== "string" ||
          typeof source.source_file !== "string"
        ) {
          evolutionSetupInputError(parsed.wantsJson);
        }
        if (
          seenEvidencePaths.has(source.evidence_v2_file) ||
          seenSourcePaths.has(source.source_file)
        ) {
          evolutionSetupInputError(parsed.wantsJson);
        }
        seenEvidencePaths.add(source.evidence_v2_file);
        seenSourcePaths.add(source.source_file);
        evidenceFiles.push({
          path: source.evidence_v2_file,
          bytes: readEvolutionMaterialFile(
            materialResolution,
            source.evidence_v2_file,
            parsed.wantsJson,
          ),
        });
        sourceFiles.push({
          path: source.source_file,
          bytes: readEvolutionMaterialFile(
            materialResolution,
            source.source_file,
            parsed.wantsJson,
          ),
        });
      }
      const seenSeedPaths = new Set();
      for (const seedPath of brief.seed_genome_files) {
        if (
          typeof seedPath !== "string" ||
          seenSeedPaths.has(seedPath)
        ) {
          evolutionSetupInputError(parsed.wantsJson);
        }
        seenSeedPaths.add(seedPath);
        seedGenomeFiles.push({
          path: seedPath,
          bytes: readEvolutionMaterialFile(
            materialResolution,
            seedPath,
            parsed.wantsJson,
          ),
        });
      }
      for (const referenceName of expectedResolvedRefNames) {
        const referencePath = brief.resolved_ref_files[referenceName];
        if (typeof referencePath !== "string" || referencePath.length === 0) {
          evolutionSetupInputError(parsed.wantsJson);
        }
        resolvedRefArtifacts.push({
          referenceName,
          bytes: readEvolutionMaterialFile(
            materialResolution,
            referencePath,
            parsed.wantsJson,
          ),
        });
      }
      const prepared = prepareBundledResearchSnapshot(
        briefBytes,
        evidenceFiles,
        sourceFiles,
        seedGenomeFiles,
        { root: PLUGIN_ROOT },
      );
      if (!prepared.ok) {
        if (EVOLUTION_SETUP_RUNTIME_ERROR_CODES.has(prepared.error_code)) {
          throw new EvolutionSetupRuntimeError(prepared.error_code);
        }
        evolutionSetupInputError(parsed.wantsJson);
      }
      researchSnapshotBytes = prepared.bytes;
      researchSeedArtifacts = prepared.seedArtifacts;
      researchSupportingArtifacts = prepared.supportingArtifacts;
    }
    opened = openPluginForgeRuntime({
      env: runtimeEnvironment,
      clock,
      authorizeResolution,
      evolutionDryRun: parsed.dryRun,
      evolutionEvaluatorBundleBytes: evaluatorBundleBytes,
      evolutionHoldoutManifestBytes: holdoutManifestBytes,
      evolutionRunSpecBytes: runSpecBytes,
      runtimeProfile: "evolution",
      targetRef: EVOLUTION_RESOURCE_SCOPE,
    });
    if (
      opened.workspaceId !== authentication.workspace_id ||
      opened.runtime.evolutionWorker === null
    ) {
      throw new Error("installed evolution worker is unavailable");
    }
    const workerInput = {
      approvalRecordIds: Object.freeze([]),
      dryRun: parsed.dryRun,
      evaluatorBundleBytes,
      holdoutManifestBytes,
      idempotencyKey: parsed.idempotencyKey,
      requestedAt: clock(),
      runSpecBytes,
      workspaceId: authentication.workspace_id,
    };
    workerInput.researchSnapshotBytes = researchSnapshotBytes;
    workerInput.researchSeedArtifacts = researchSeedArtifacts;
    workerInput.researchSupportingArtifacts = researchSupportingArtifacts;
    workerInput.resolvedRefArtifacts = resolvedRefArtifacts;
    result = opened.runtime.evolutionWorker.execute(workerInput);
  } catch (error) {
    executionError = error;
  } finally {
    if (opened !== null) {
      try {
        opened.close();
      } catch {
        closeFailed = true;
      }
    }
  }
  if (executionError !== null) {
    return emitEvolutionSetupFailure(executionError, parsed.wantsJson);
  }
  return emitEvolutionSetupResult(result, parsed.wantsJson, closeFailed);
}

const evolutionRunFailure = (code, message) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

function emitEvolutionRunFailure(error, wantsJson) {
  const observedCode = ownErrorCode(error);
  let errorCode = "RUNTIME_UNAVAILABLE";
  let message = "installed evolution run runtime is unavailable";
  let exitCode = RUNTIME_UNAVAILABLE;
  if (error instanceof EvolutionRunInputError) {
    errorCode = error.code;
    message = error.message;
    exitCode = EVOLUTION_SETUP_REFUSED;
  } else if (
    error instanceof MutationAdmissionError &&
    error.errorCode === "WORKSPACE_DENIED"
  ) {
    errorCode = "WORKSPACE_DENIED";
    message = "installed evolution run workspace binding was denied";
    exitCode = EVOLUTION_SETUP_REFUSED;
  } else if (
    new Set([
      "ARTIFACT_BYTES_UNBOUND",
      "EVOLUTION_RUN_BINDING_INVALID",
      "EVOLUTION_RUN_BINDING_MISSING",
      "RUN_BINDING_INVALID",
    ]).has(observedCode)
  ) {
    errorCode = observedCode;
    message = "the requested persisted evolution run was refused";
    exitCode = EVOLUTION_SETUP_REFUSED;
  } else if (observedCode === "EVOLUTION_RUN_PROJECTION_FAILED") {
    errorCode = observedCode;
    message =
      "canonical evolution state was preserved, but its public projection " +
      "could not be completed; retry evolve run with the same run identifier";
  } else if (observedCode !== null) {
    errorCode = observedCode;
  }
  if (wantsJson) {
    process.stdout.write(
      emitJson({
        command: "evolve run",
        error_code: errorCode,
        message,
        status: "FAIL",
      }),
    );
  } else {
    process.stderr.write(`${errorCode}: ${message}\n`);
  }
  return exitCode;
}

function emitEvolutionRunResult(result, wantsJson, closeFailed, exitCode) {
  // execution.data is an internal coordinator result and may contain the full
  // checkpoint_state plus concealed-verifier bookkeeping. The CLI publishes
  // only this closed summary; detailed public material lives in projection.
  const publicResult = {
    evolution_run_id: result.evolution_run_id,
    spec_hash: result.spec_hash,
    status: result.status,
    backend_mode: result.backend_mode,
    checkpoint: result.checkpoint,
    stop_certificate: result.stop_certificate ?? null,
    promotion_ceilings: result.promotion_ceilings ?? {},
    replication_stage: result.replication_stage ?? null,
    passport_created: false,
    parliament_decision_id: null,
    fallback_native_next_invocation:
      result.fallback_native_next_invocation ?? false,
    retry_council_next_invocation:
      result.retry_council_next_invocation ?? false,
    resumed_from_completed_checkpoint:
      result.resumed_from_completed_checkpoint ?? false,
    resumed_from_partial_checkpoint:
      result.resumed_from_partial_checkpoint ?? false,
    projection: result.projection,
  };
  const payload = {
    command: "evolve run",
    status: publicResult.status,
    runtime_close_status: closeFailed ? "FAILED" : "CLOSED",
    result: publicResult,
  };
  if (wantsJson) {
    process.stdout.write(emitJson(payload));
  } else {
    const projectionPath =
      typeof publicResult.projection?.directory === "string"
        ? publicResult.projection.directory
        : "not available";
    process.stdout.write(
      `evolution run: ${publicResult.evolution_run_id}\n` +
        `status: ${publicResult.status}\n` +
        `spec hash: ${publicResult.spec_hash}\n` +
        `public projection: ${projectionPath}\n` +
        `reason: ${result.error_code ?? "none"}\n`,
    );
    // The JSON payload carries runtime_close_status, but the text mode printed
    // the same clean summary whether or not the runtime closed. The exit status
    // changed to 71 with nothing on the terminal explaining why, which reads as
    // an unexplained failure of a run that otherwise reported success.
    if (closeFailed) {
      process.stderr.write(
        "RUNTIME_UNAVAILABLE: installed runtime close failed\n",
      );
    }
  }
  if (closeFailed) return RUNTIME_UNAVAILABLE;
  // A non-COMPLETED terminal status is not a passing run, whatever envelope
  // status the runtime rebuilt for it.
  return publicResult.status === EVOLUTION_RUN_PASS_STATUS
    ? exitCode
    : EVOLUTION_RUN_BLOCKED;
}

async function runEvolutionRun(argv) {
  let parsed;
  try {
    parsed = parseEvolutionRunArguments(argv);
  } catch (error) {
    return emitEvolutionRunFailure(
      error,
      error?.wantsJson === true || argv.includes("--json"),
    );
  }

  let opened = null;
  let result = null;
  let resultExitCode = RUNTIME_UNAVAILABLE;
  let executionError = null;
  let closeFailed = false;
  try {
    if (installedLocalServiceAuthorityPort === null) {
      throw new Error("installed service authority is unavailable");
    }
    const authentication = installedLocalServiceAuthorityPort.authenticate(
      Object.freeze({ capability: EVOLUTION_RUN_CAPABILITY }),
    );
    if (
      !authentication.capabilities.includes(EVOLUTION_RUN_CAPABILITY) ||
      typeof authentication.workspace_id !== "string"
    ) {
      throw new Error("installed service authority refused evolution run");
    }
    const clock = Object.freeze(() => new Date().toISOString());
    const rootAuthority = createLocalStdioRootWorkspaceAuthorizationPort({
      clock,
    });
    const authorizeResolution = Object.freeze((resolution, workspaceId) => {
      installedLocalServiceAuthorityPort.authorizeResolution(
        resolution,
        workspaceId,
      );
      rootAuthority.authorizeResolution(resolution, workspaceId);
    });
    opened = openPluginForgeReadRuntime({
      env: Object.freeze({
        PLUGIN_DATA: process.env.PLUGIN_DATA,
        EFOUNDRY_WORKSPACE_ROOT: process.env.EFOUNDRY_WORKSPACE_ROOT,
        EFOUNDRY_WORKSPACE_ID: authentication.workspace_id,
      }),
      clock,
      authorizeResolution,
    });
    if (
      opened.workspaceId !== authentication.workspace_id ||
      opened.evolutionExecutionPort === null
    ) {
      throw new Error("installed evolution execution port is unavailable");
    }
    const execution = await opened.evolutionExecutionPort.execute({
      authenticatedExecutionContext: {
        capability: EVOLUTION_RUN_CAPABILITY,
        principal_id: authentication.principal_id,
        principal_type: authentication.principal_type,
        workspace_id: authentication.workspace_id,
      },
      persistedRunId: parsed.runId,
    });
    if (!execution.ok) {
      throw evolutionRunFailure(execution.error_code, execution.message);
    }
    result = execution.data;
    resultExitCode = execution.status;
  } catch (error) {
    executionError = error;
  } finally {
    if (opened !== null) {
      try {
        opened.close();
      } catch {
        closeFailed = true;
      }
    }
  }
  if (executionError !== null) {
    return emitEvolutionRunFailure(executionError, parsed.wantsJson);
  }
  return emitEvolutionRunResult(
    result,
    parsed.wantsJson,
    closeFailed,
    resultExitCode,
  );
}

export async function main(argv) {
  const wantsJson = argv.includes("--json");
  const positional = argv.filter((entry) => entry !== "--json");

  if (positional.length === 0 || positional[0] === "--help" || positional[0] === "-h") {
    process.stdout.write(HELP);
    return 0;
  }
  if (positional[0] === "--runtime-info") {
    return runtimeInfo(wantsJson);
  }
  // The human-readable status/health text renders the same projection the
  // canonical --json path produces. Rendering a locally reconstructed
  // projection instead made the two disagree at one revision: --json reported
  // the composed store/plan/mutation routes while the text reported only the
  // three fail-closed defaults, because this path never opened the runtime
  // that observes them.
  if (
    (positional[0] === "status" || positional[0] === "health") &&
    positional.length === 1 &&
    !wantsJson
  ) {
    const rendered = await renderObservedProjection(positional[0]);
    if (rendered !== null) return rendered;
    // The runtime could not be observed. Fall back to the fail-closed
    // projection rather than inventing readiness.
    return positional[0] === "status"
      ? emitStatus(
          createStatusProjection({
            callerAuthorityConfigured:
              installedLocalServiceAuthorityPort !== null,
          }),
          wantsJson,
        )
      : emitHealth(
          createHealthProjection({
            callerAuthorityConfigured:
              installedLocalServiceAuthorityPort !== null,
          }),
          wantsJson,
        );
  }

  if (canonicalCommandFor(argv) !== null) {
    return runCanonicalCommand(argv, wantsJson);
  }

  if (positional[0] === "session") {
    if (positional[1] === "seal-transition-request") {
      return runSessionSeal(argv, SESSION_TRANSITION_REQUEST_COMMAND);
    }
    if (positional[1] === "seal-phase-set") {
      return runSessionSeal(argv, SESSION_PHASE_SET_COMMAND);
    }
    if (positional[1] === "seal-gate-decision") {
      return runSessionSeal(argv, SESSION_GATE_DECISION_COMMAND);
    }
    return emitSessionCommandUnavailable(wantsJson);
  }
  if (positional[0] === "evolve") {
    if (positional[1] === "setup") return runEvolutionSetup(argv);
    if (positional[1] === "run") return await runEvolutionRun(argv);
    return emitEvolutionCommandUnavailable(wantsJson);
  }
  if (positional[0].startsWith("_")) {
    return emitRuntimeFailure(
      {
        error_code: "INTERNAL_COMMAND_REFUSED",
        message: "private plugin transports are not public CLI commands",
      },
      wantsJson,
    );
  }
  const run = runBundledCli(argv);
  if (!run.ok) {
    return emitRuntimeFailure(run, wantsJson);
  }
  if (run.stdout) process.stdout.write(run.stdout);
  if (run.stderr) process.stderr.write(run.stderr);
  return run.status;
}

if (import.meta.main === true) {
  process.exitCode = await main(process.argv.slice(2));
}
