// A diagnostic that resolved no read authority must not report a bound one.
//
// The unbound path is reached only after the installed process authority and
// the PLUGIN_DATA binding fallback have both failed. The envelope already said
// DEGRADED there, but the nested `mcp_authorization.status` still answered
// with the BOUND constant, so a caller reading the payload — which is where an
// authority question is actually asked — saw the opposite of what happened.
//
// These tests drive the real handler, not the projection in isolation, because
// the defect lived in the wiring between them.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLUGIN_ROOT = join(ROOT, "plugins", "epistemic-foundry");

const handlerModule = await import(
  pathToFileURL(
    join(
      ROOT,
      "packages",
      "plugin-host",
      "src",
      "mcp",
      "read",
      "local-stdio-handler.mjs",
    ),
  ).href
);
const runtimeModule = await import(
  pathToFileURL(join(PLUGIN_ROOT, "src", "installed-mcp-runtime.mjs")).href
);
const observationModule = await import(
  pathToFileURL(join(PLUGIN_ROOT, "src", "runtime-observation.mjs")).href
);

const BOUND_STATUS = "INSTALLED_SERVICE_BOUND_WITH_EMBEDDING_FALLBACK";

/**
 * Read the canonical payload out of whichever envelope shape is returned.
 */
function payloadOf(outcome) {
  const envelope = outcome.envelope;
  if (envelope !== null && typeof envelope === "object") {
    if (typeof envelope.structuredContent === "object" && envelope.structuredContent !== null) {
      return envelope.structuredContent;
    }
    const text = envelope.content?.[0]?.text;
    if (typeof text === "string") return JSON.parse(text);
  }
  return envelope;
}

/**
 * Compose the installed runtime against a plugin data root that does not
 * exist, which is exactly what an unresolvable binding looks like.
 */
function unboundRuntime() {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "ef-unbound-authority-"));
  const runtime = runtimeModule.createInstalledMcpRuntime({
    pluginRoot: PLUGIN_ROOT,
    pluginData: join(fixtureRoot, "absent-plugin-data"),
    workspaceRoot: ROOT,
    boundWorkspaceId: null,
    callerAuthorityPort: null,
  });
  return { fixtureRoot, runtime };
}

/**
 * Run a body with a real, configured workspace visible to the observation.
 *
 * Without this the workspace is unconfigured for an unrelated reason, and an
 * unbound report and a workspace-less report become indistinguishable — which
 * is exactly how a broken unbound wiring escaped detection once already.
 */
async function withConfiguredWorkspace(body) {
  const previousRoot = process.env.EFOUNDRY_WORKSPACE_ROOT;
  const previousId = process.env.EFOUNDRY_WORKSPACE_ID;
  const workspaceRoot = mkdtempSync(join(tmpdir(), "ef-configured-workspace-"));
  process.env.EFOUNDRY_WORKSPACE_ROOT = workspaceRoot;
  process.env.EFOUNDRY_WORKSPACE_ID = "probe-workspace";
  try {
    return await body(workspaceRoot);
  } finally {
    if (previousRoot === undefined) delete process.env.EFOUNDRY_WORKSPACE_ROOT;
    else process.env.EFOUNDRY_WORKSPACE_ROOT = previousRoot;
    if (previousId === undefined) delete process.env.EFOUNDRY_WORKSPACE_ID;
    else process.env.EFOUNDRY_WORKSPACE_ID = previousId;
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
}

test("an unbound status diagnostic does not claim a resolved read authority", async () => {
  const { fixtureRoot, runtime } = unboundRuntime();
  try {
    const outcome = await runtime.handlerPort.call(
      "foundry.status",
      { workspace_id: "paper-curation" },
      "unbound-authority-1",
    );
    const payload = payloadOf(outcome);

    // Preconditions: this really is the unbound path, not an ordinary failure.
    assert.equal(payload.workspace_id, handlerModule.UNBOUND_DIAGNOSTIC_WORKSPACE_ID);
    assert.equal(payload.read_model_state, "DEGRADED");
    assert.equal(payload.degradation_reason, "local stdio binding is unavailable");

    // The claim under test: the payload must agree with its own envelope.
    const authorization = payload.data.mcp_authorization;
    assert.notEqual(
      authorization.status,
      BOUND_STATUS,
      "an unbound diagnostic reported a bound read authority",
    );
    assert.equal(authorization.status, "UNBOUND_NO_READ_AUTHORITY_RESOLVED");

    // The write-authority fields are a separate question and must not move.
    assert.equal(authorization.caller_write_authority_configured, false);
    assert.equal(authorization.caller_write_authority_injection_required, true);
  } finally {
    try {
      runtime.close();
    } catch {
      // The composed runtime never opened a durable carrier on this path.
    }
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("a bound status diagnostic still reports the installed authority", async () => {
  // The opposite direction. Without this, collapsing the status to the unbound
  // constant unconditionally would also pass the test above.
  const projection = observationModule.createStatusProjection({
    callerAuthorityConfigured: true,
  });
  assert.equal(projection.data.mcp_authorization.status, BOUND_STATUS);
  assert.equal(
    projection.data.mcp_authorization.caller_write_authority_configured,
    true,
  );

  const unbound = observationModule.createStatusProjection({
    callerAuthorityConfigured: true,
    readAuthorityResolved: false,
  });
  assert.equal(
    unbound.data.mcp_authorization.status,
    "UNBOUND_NO_READ_AUTHORITY_RESOLVED",
  );
});

test("an unbound health diagnostic does not report a configured map surface", async () => {
  // The status projection and the health projection are wired separately, so
  // the unbound signal has to be proven on both. Asserting only the projection
  // in isolation left the health wiring free to regress unnoticed.
  //
  // The workspace must be genuinely configured here. Otherwise the map surface
  // is UNAVAILABLE for a second, unrelated reason and the two conditions mask
  // each other, which is how a broken unbound wiring survived a mutation.
  await withConfiguredWorkspace(async () => {
    const { fixtureRoot, runtime } = unboundRuntime();
    try {
      const outcome = await runtime.handlerPort.call(
        "foundry.health",
        { workspace_id: "paper-curation" },
        "unbound-authority-health-1",
      );
      const payload = payloadOf(outcome);

      assert.equal(payload.workspace_id, handlerModule.UNBOUND_DIAGNOSTIC_WORKSPACE_ID);
      assert.equal(payload.read_model_state, "DEGRADED");

      const workspaceMap = payload.data.components.find(
        ({ component }) => component === "workspace_map",
      );
      assert.notEqual(
        workspaceMap.state,
        "CONFIGURED",
        "an unbound health report claimed a configured map surface",
      );
      assert.equal(workspaceMap.state, "UNAVAILABLE");
      assert.equal(payload.data.overall_state, "DEGRADED");
    } finally {
      try {
        runtime.close();
      } catch {
        // The composed runtime never opened a durable carrier on this path.
      }
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});

test("a configured workspace is what makes the unbound health check load-bearing", async () => {
  // Proves the precondition the test above depends on: with a real workspace
  // and a resolved authority the map surface does read CONFIGURED, so the
  // UNAVAILABLE above is attributable to the unbound authority alone.
  await withConfiguredWorkspace(() => {
    const health = observationModule.createHealthProjection({
      callerAuthorityConfigured: true,
    });
    const workspaceMap = health.data.components.find(
      ({ component }) => component === "workspace_map",
    );
    assert.equal(workspaceMap.state, "CONFIGURED");
  });
});

test("readAuthorityResolved refuses a non-boolean rather than guessing", () => {
  // The projection is a truth report. A caller that passes something it cannot
  // interpret must not be silently resolved to the reassuring branch.
  assert.throws(
    () =>
      observationModule.createStatusProjection({
        readAuthorityResolved: "yes",
      }),
    /readAuthorityResolved must be boolean/u,
  );
  assert.throws(
    () =>
      observationModule.createStatusProjection({
        readAuthorityResolved: null,
      }),
    /readAuthorityResolved must be boolean/u,
  );
});

// A synthetic observation in which every surface the projection consults is
// sound. Each test below breaks exactly one of them.
const SOUND_OBSERVATION = Object.freeze({
  interpreter: Object.freeze({
    configured: true,
    execution_probe: "SUCCEEDED",
    status: "READY",
  }),
  mcp_authorization: Object.freeze({
    authority: "INSTALLED_SERVICE_READ_V1_OR_LOCAL_STDIO_READ_V1",
    binding_location: "test",
    caller_write_authority_configured: false,
    caller_write_authority_injection_required: true,
    environment_grants_authority: false,
    status: BOUND_STATUS,
    tool_arguments_grant_authority: false,
  }),
  node_runtime: Object.freeze({
    executable: process.execPath,
    status: "READY",
    version: process.version,
  }),
  payload: Object.freeze({ plugin_version: "4.0.0", status: "READY" }),
  python_runtime: Object.freeze({ status: "READY", served_retrieval_lanes: [] }),
  workspace: Object.freeze({ requirement: "test", status: "CONFIGURED" }),
});

const operational = (patch, extra = {}) =>
  observationModule.createStatusProjection({
    observation: { ...SOUND_OBSERVATION, ...patch },
    callerAuthorityConfigured: true,
    sessionReadState: "READY",
    planRuntimeState: "READY",
    mutationRuntimeState: "READY",
    ...extra,
  });

test("a fully sound surface is still allowed to report READY", () => {
  // Guards the opposite direction: a readiness condition that can never be
  // satisfied is a different defect, not a fix.
  const projection = operational({});
  assert.equal(projection.data.overall_state, "READY");
  assert.equal(projection.data.runtime_status, "MCP_SURFACE_READY");
  assert.equal(projection.state, "READY");
  assert.equal(projection.degradationReason, null);
});

test("a broken payload is not reported as an operational MCP surface", () => {
  // The route counters latch at READY once each route has succeeded, so a
  // payload that becomes damaged afterwards used to leave the surface claiming
  // MCP_SURFACE_READY out of an install it could no longer serve.
  const projection = operational({
    payload: {
      plugin_version: "4.0.0",
      status: "UNAVAILABLE",
      message: "the installed payload differs from its manifest",
    },
  });
  assert.equal(projection.data.overall_state, "DEGRADED");
  assert.equal(projection.data.runtime_status, "MCP_SOURCE_IMPLEMENTED_UNVERIFIED");
  assert.match(projection.degradationReason, /payload is UNAVAILABLE/u);
});

test("an unconfigured workspace is not reported as an operational MCP surface", () => {
  const projection = operational({
    workspace: {
      requirement: "test",
      status: "UNCONFIGURED",
      message: "EFOUNDRY_WORKSPACE_ROOT is not configured",
    },
  });
  assert.equal(projection.data.overall_state, "DEGRADED");
  assert.match(projection.degradationReason, /workspace is UNCONFIGURED/u);
});

test("an unresolved read authority is not reported as an operational surface", () => {
  const projection = operational({}, { readAuthorityResolved: false });
  assert.equal(projection.data.overall_state, "DEGRADED");
  assert.match(projection.degradationReason, /no read authority resolved/u);
});

// `evolve setup` and `evolve run` resolve workspace-relative material and both
// refuse without a usable payload, so reporting them as merely unprobed while
// either is broken describes a command that cannot run at all.
test("a sound install still reports both evolution commands as unprobed", () => {
  const cli = operational({}).data.candidate_surfaces.cli;
  assert.equal(cli.evolution_setup.state, "CONFIGURED_UNVERIFIED");
  assert.equal(cli.evolution_run.state, "CONFIGURED_UNVERIFIED");
});

test("an unconfigured workspace makes both evolution commands unavailable", () => {
  const cli = operational({
    workspace: {
      requirement: "test",
      status: "UNCONFIGURED",
      message: "EFOUNDRY_WORKSPACE_ROOT is not configured",
    },
  }).data.candidate_surfaces.cli;
  assert.equal(cli.evolution_setup.state, "UNAVAILABLE");
  assert.equal(cli.evolution_run.state, "UNAVAILABLE");
  assert.match(cli.evolution_setup.reason, /workspace is not configured/u);
  assert.match(cli.evolution_run.reason, /workspace is not configured/u);
});

test("a broken payload makes both evolution commands unavailable", () => {
  const cli = operational({
    payload: {
      plugin_version: "4.0.0",
      status: "UNAVAILABLE",
      message: "the installed payload differs from its manifest",
    },
  }).data.candidate_surfaces.cli;
  assert.equal(cli.evolution_setup.state, "UNAVAILABLE");
  assert.equal(cli.evolution_run.state, "UNAVAILABLE");
  assert.match(cli.evolution_setup.reason, /payload is not READY/u);
  assert.match(cli.evolution_run.reason, /payload is not READY/u);
});

test("health reports the workspace map from the workspace it observed", () => {
  const health = (patch, extra = {}) =>
    observationModule
      .createHealthProjection({
        observation: { ...SOUND_OBSERVATION, ...patch },
        callerAuthorityConfigured: true,
        sessionReadState: "READY",
        planRuntimeState: "READY",
        mutationRuntimeState: "READY",
        ...extra,
      })
      .data.components.find(({ component }) => component === "workspace_map");

  assert.equal(health({}).state, "CONFIGURED");

  // Previously a constant, so a health report produced with no workspace at
  // all still told the operator the map surface was configured.
  const unconfigured = health({
    workspace: {
      requirement: "test",
      status: "UNCONFIGURED",
      message: "EFOUNDRY_WORKSPACE_ROOT is not configured",
    },
  });
  assert.equal(unconfigured.state, "UNAVAILABLE");
  assert.match(unconfigured.reason, /not configured/u);

  const unbound = health({}, { readAuthorityResolved: false });
  assert.equal(unbound.state, "UNAVAILABLE");
});

test("the workspace observation agrees with the resolver that gates path tools", async () => {
  // CONFIGURED has to mean what resolvePluginPaths means by it. A regular file
  // is the case that split them: realpathSync succeeds, the resolver refuses.
  const pathModule = await import(
    pathToFileURL(
      join(ROOT, "packages", "plugin-host", "src", "paths", "path-resolution.mjs"),
    ).href
  );
  const fixtureRoot = mkdtempSync(join(tmpdir(), "ef-workspace-shape-"));
  try {
    const realDirectory = join(fixtureRoot, "workspace");
    mkdirSync(realDirectory);
    const regularFile = join(fixtureRoot, "workspace-as-file");
    writeFileSync(regularFile, "not a directory\n", "utf8");
    // The resolver inspects every root it is given, so the plugin data root
    // must be real or the refusal would be about the wrong path.
    const pluginData = join(fixtureRoot, "plugin-data");
    mkdirSync(pluginData);

    const observedStatus = (workspaceRoot) =>
      observationModule.observeRuntime({
        env: {
          EFOUNDRY_WORKSPACE_ID: "probe-workspace",
          EFOUNDRY_WORKSPACE_ROOT: workspaceRoot,
        },
        root: PLUGIN_ROOT,
      }).workspace.status;

    // The refusal code identifies which root the resolver rejected, so assert
    // on it rather than on a bare boolean that any failure would satisfy.
    const resolverVerdict = (workspaceRoot) => {
      try {
        pathModule.resolvePluginPaths({
          pluginRoot: PLUGIN_ROOT,
          pluginData,
          workspaceRoot,
        });
        return "ACCEPTED";
      } catch (error) {
        return error?.code ?? "REJECTED_WITHOUT_CODE";
      }
    };

    assert.equal(observedStatus(realDirectory), "CONFIGURED");
    assert.equal(resolverVerdict(realDirectory), "ACCEPTED");

    // The case that used to split them.
    assert.equal(observedStatus(regularFile), "UNCONFIGURED");
    assert.equal(resolverVerdict(regularFile), "ROOT_UNSAFE");

    const absent = join(fixtureRoot, "absent");
    assert.equal(observedStatus(absent), "UNCONFIGURED");
    assert.equal(resolverVerdict(absent), "ROOT_UNAVAILABLE");
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
