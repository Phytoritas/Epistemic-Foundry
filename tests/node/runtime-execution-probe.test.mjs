// The optional Python surface reports READY only from execution evidence.
//
// `status`/`health` stay Node-local and cheap unless a caller opts in with
// EFOUNDRY_RUNTIME_PROBE=1. These tests pin both halves of that contract: the
// default path must not manufacture readiness, and the opt-in path must refuse
// to report READY when the closed runtime tree, the configured interpreter, or
// the auxiliary command is not actually sound.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLUGIN_ROOT = join(ROOT, "plugins", "epistemic-foundry");
const RUNTIME_SOURCE = join(PLUGIN_ROOT, "runtime");

const observationModule = await import(
  pathToFileURL(join(PLUGIN_ROOT, "src", "runtime-observation.mjs")).href
);
const pythonRuntimeModule = await import(
  pathToFileURL(join(PLUGIN_ROOT, "src", "python-runtime.mjs")).href
);

/**
 * Resolve the interpreter this machine can actually run.
 *
 * The probe is an execution claim, so a test that cannot execute must skip
 * rather than assert a weaker contract and call it a pass.
 */
function configuredInterpreter() {
  const configured = process.env.EFOUNDRY_PYTHON;
  return typeof configured === "string" && configured.length > 0
    ? configured
    : null;
}

/**
 * Stage a payload whose runtime tree contains exactly the manifest's files.
 *
 * A plain recursive copy of the development tree carries `__pycache__` and
 * other untracked entries, which the closed-tree check correctly rejects. That
 * would make every probe fail for a reason unrelated to what is under test.
 */
function stagePayload() {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "ef-runtime-probe-"));
  const payloadRoot = join(fixtureRoot, "payload");
  const runtimeRoot = join(payloadRoot, "runtime");
  const manifest = JSON.parse(
    readFileSync(join(RUNTIME_SOURCE, "runtime-manifest.json"), "utf8"),
  );
  for (const entry of manifest.files) {
    const target = join(runtimeRoot, ...entry.path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(RUNTIME_SOURCE, ...entry.path.split("/")), target);
  }
  cpSync(
    join(RUNTIME_SOURCE, "runtime-manifest.json"),
    join(runtimeRoot, "runtime-manifest.json"),
  );
  const distRoot = join(payloadRoot, "dist");
  mkdirSync(distRoot, { recursive: true });
  cpSync(
    join(PLUGIN_ROOT, "dist", "payload-manifest.json"),
    join(distRoot, "payload-manifest.json"),
  );
  // Stage the payload the manifest actually describes. Copying the manifest
  // alone left every member missing, which the payload observation correctly
  // calls UNAVAILABLE; that only looked harmless while the surface readiness
  // condition ignored the payload entirely.
  const payloadManifest = JSON.parse(
    readFileSync(join(PLUGIN_ROOT, "dist", "payload-manifest.json"), "utf8"),
  );
  for (const member of Object.keys(payloadManifest.files)) {
    const target = join(distRoot, ...member.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(PLUGIN_ROOT, "dist", ...member.split("/")), target);
  }
  // Plugin identity is the other half of a sound payload: the observation
  // reads the plugin manifest and the packaged skill inventory by name.
  for (const member of [
    [".codex-plugin", "plugin.json"],
    ["skills", "skill-inventory.json"],
  ]) {
    const target = join(payloadRoot, ...member);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(PLUGIN_ROOT, ...member), target);
  }
  // A real directory the workspace observer can accept, so a test about the
  // Python probe is not silently also a test about a missing workspace.
  const workspaceRoot = join(fixtureRoot, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  return { fixtureRoot, payloadRoot, runtimeRoot, workspaceRoot };
}

/**
 * Replace the bundled bootstrap with a stand-in and re-seal the payload.
 *
 * The exit-status guard and the answer-shape guard must be provable
 * independently. Feeding a wrong executable cannot do that, because a failure
 * there trips several guards at once and hides which one is load-bearing.
 * Re-sealing keeps the closed-tree check honest so the probe reaches execution.
 */
function replaceBootstrap(staged, bootstrapSource) {
  writeFileSync(join(staged.runtimeRoot, "bootstrap.py"), bootstrapSource, "utf8");
  const manifestPath = join(staged.runtimeRoot, "runtime-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const closure = createHash("sha256");
  for (const entry of manifest.files) {
    if (entry.path === "bootstrap.py") {
      entry.sha256 = createHash("sha256")
        .update(readFileSync(join(staged.runtimeRoot, "bootstrap.py")))
        .digest("hex");
    }
    closure.update(entry.path).update("\0").update(entry.sha256).update("\0");
  }
  manifest.closure_sha256 = closure.digest("hex");
  const serialized = `${JSON.stringify(manifest)}\n`;
  writeFileSync(manifestPath, serialized, "utf8");
  const payloadManifestPath = join(staged.payloadRoot, "dist", "payload-manifest.json");
  const payloadManifest = JSON.parse(readFileSync(payloadManifestPath, "utf8"));
  payloadManifest.runtime_manifest_sha256 = `sha256:${createHash("sha256")
    .update(readFileSync(manifestPath))
    .digest("hex")}`;
  writeFileSync(payloadManifestPath, `${JSON.stringify(payloadManifest)}\n`, "utf8");
}

/**
 * Observe with `process.env.EFOUNDRY_PYTHON` aligned to the observed value.
 *
 * resolveInterpreter reads process.env directly, so a probe that ran against a
 * different interpreter would be reporting on the wrong executable.
 */
function observeAligned(env, root) {
  const previous = process.env.EFOUNDRY_PYTHON;
  if (typeof env.EFOUNDRY_PYTHON === "string") {
    process.env.EFOUNDRY_PYTHON = env.EFOUNDRY_PYTHON;
  } else {
    delete process.env.EFOUNDRY_PYTHON;
  }
  try {
    return observationModule.observeRuntime({ env, root });
  } finally {
    if (previous === undefined) delete process.env.EFOUNDRY_PYTHON;
    else process.env.EFOUNDRY_PYTHON = previous;
  }
}

test("a sound payload reports READY only after the opt-in probe succeeds", (t) => {
  const interpreter = configuredInterpreter();
  if (interpreter === null) {
    t.skip("EFOUNDRY_PYTHON is not configured on this machine");
    return;
  }
  const staged = stagePayload();
  try {
    const withoutOptIn = observeAligned(
      { EFOUNDRY_PYTHON: interpreter },
      staged.payloadRoot,
    );
    assert.equal(withoutOptIn.interpreter.status, "CONFIGURED_UNVERIFIED");
    assert.equal(withoutOptIn.interpreter.execution_probe, "NOT_RUN");
    assert.equal(withoutOptIn.python_runtime.status, "CONFIGURED_UNVERIFIED");
    assert.equal(withoutOptIn.python_runtime.integrity.status, "NOT_RUN");

    // A sound payload is not by itself a sound surface. The surface also
    // serves a workspace, so the fixture has to configure a real one before
    // an end-to-end READY can honestly be expected.
    const withOptIn = observeAligned(
      {
        EFOUNDRY_PYTHON: interpreter,
        EFOUNDRY_RUNTIME_PROBE: "1",
        EFOUNDRY_WORKSPACE_ID: "probe-workspace",
        EFOUNDRY_WORKSPACE_ROOT: staged.workspaceRoot,
      },
      staged.payloadRoot,
    );
    assert.equal(withOptIn.interpreter.status, "READY");
    assert.equal(withOptIn.interpreter.execution_probe, "SUCCEEDED");
    assert.equal(withOptIn.interpreter.command, interpreter);
    assert.equal(withOptIn.python_runtime.status, "READY");
    assert.equal(withOptIn.python_runtime.integrity.status, "READY");
    assert.equal(withOptIn.workspace.status, "CONFIGURED");

    // The whole point of the change: READY is reachable end to end.
    const status = observationModule.createStatusProjection({
      observation: withOptIn,
      callerAuthorityConfigured: true,
      sessionReadState: "READY",
      planRuntimeState: "READY",
      mutationRuntimeState: "READY",
    });
    assert.equal(status.data.overall_state, "READY");
    assert.equal(status.data.runtime_status, "MCP_SURFACE_READY");
    assert.equal(status.degradationReason, null);
  } finally {
    rmSync(staged.fixtureRoot, { recursive: true, force: true });
  }
});

test("an unset override discovers and qualifies Python from the documented fallback", (t) => {
  const interpreter = configuredInterpreter();
  if (interpreter === null) {
    t.skip("no executable Python fixture is configured on this machine");
    return;
  }
  const staged = stagePayload();
  try {
    const environment = { ...process.env, PATH: dirname(interpreter) };
    delete environment.EFOUNDRY_PYTHON;
    delete environment.PYENV;
    delete environment.PYENV_HOME;
    delete environment.PYENV_ROOT;
    delete environment.PYENV_VERSION;
    const resolved = pythonRuntimeModule.resolveInterpreter(
      staged.payloadRoot,
      environment,
    );
    assert.equal(resolved.ok, true);
    assert.equal(resolved.discovered, true);
    assert.equal(dirname(resolved.command), dirname(interpreter));
    assert.ok(["python3", "python"].includes(resolved.source));
  } finally {
    rmSync(staged.fixtureRoot, { recursive: true, force: true });
  }
});

test("a tampered runtime byte fails the probe instead of reporting READY", (t) => {
  const interpreter = configuredInterpreter();
  if (interpreter === null) {
    t.skip("EFOUNDRY_PYTHON is not configured on this machine");
    return;
  }
  const staged = stagePayload();
  try {
    const victim = join(
      staged.runtimeRoot,
      "python",
      "epistemic_foundry",
      "__init__.py",
    );
    writeFileSync(victim, `${readFileSync(victim, "utf8")}\n# tamper\n`, "utf8");

    const observed = observeAligned(
      { EFOUNDRY_PYTHON: interpreter, EFOUNDRY_RUNTIME_PROBE: "1" },
      staged.payloadRoot,
    );
    assert.equal(observed.interpreter.status, "UNAVAILABLE");
    assert.equal(observed.interpreter.execution_probe, "FAILED");
    assert.equal(observed.python_runtime.status, "UNAVAILABLE");
    assert.equal(observed.python_runtime.integrity.status, "UNAVAILABLE");

    const status = observationModule.createStatusProjection({
      observation: observed,
      callerAuthorityConfigured: true,
      sessionReadState: "READY",
      planRuntimeState: "READY",
      mutationRuntimeState: "READY",
    });
    assert.equal(status.data.overall_state, "DEGRADED");
  } finally {
    rmSync(staged.fixtureRoot, { recursive: true, force: true });
  }
});

test("an executable that is not the bundled runtime fails the probe", (t) => {
  const staged = stagePayload();
  try {
    // node itself is a real, runnable executable that cannot answer as the
    // bundled Python runtime. A stat-only check would call this configured.
    const observed = observeAligned(
      { EFOUNDRY_PYTHON: process.execPath, EFOUNDRY_RUNTIME_PROBE: "1" },
      staged.payloadRoot,
    );
    assert.equal(observed.interpreter.status, "UNAVAILABLE");
    assert.equal(observed.interpreter.execution_probe, "FAILED");
    assert.equal(observed.python_runtime.status, "UNAVAILABLE");
    // The tree was intact, so this must not be misreported as tampering.
    assert.equal(observed.python_runtime.integrity.status, "READY");
  } finally {
    rmSync(staged.fixtureRoot, { recursive: true, force: true });
  }
});

test("the probe refuses to report on an interpreter this process would not run", (t) => {
  const interpreter = configuredInterpreter();
  if (interpreter === null) {
    t.skip("EFOUNDRY_PYTHON is not configured on this machine");
    return;
  }
  const staged = stagePayload();
  const previous = process.env.EFOUNDRY_PYTHON;
  try {
    // The observation is handed one interpreter while the process would spawn
    // another. Answering READY here would describe bytes nobody selected.
    process.env.EFOUNDRY_PYTHON = process.execPath;
    const observed = observationModule.observeRuntime({
      env: { EFOUNDRY_PYTHON: interpreter, EFOUNDRY_RUNTIME_PROBE: "1" },
      root: staged.payloadRoot,
    });
    assert.equal(observed.interpreter.status, "UNAVAILABLE");
    assert.equal(observed.interpreter.execution_probe, "FAILED");
    assert.match(observed.interpreter.message, /would execute/u);
    assert.equal(observed.python_runtime.integrity.status, "NOT_RUN");
  } finally {
    if (previous === undefined) delete process.env.EFOUNDRY_PYTHON;
    else process.env.EFOUNDRY_PYTHON = previous;
    rmSync(staged.fixtureRoot, { recursive: true, force: true });
  }
});

test("an unset interpreter stays UNAVAILABLE and never runs the probe", () => {
  const staged = stagePayload();
  try {
    const observed = observeAligned(
      { EFOUNDRY_RUNTIME_PROBE: "1" },
      staged.payloadRoot,
    );
    assert.equal(observed.interpreter.status, "UNAVAILABLE");
    assert.equal(observed.interpreter.execution_probe, "NOT_RUN");
    // No interpreter means no execution evidence, so the tree stays unverified
    // rather than being downgraded to a failure it did not exhibit.
    assert.equal(observed.python_runtime.status, "CONFIGURED_UNVERIFIED");
    assert.equal(observed.python_runtime.integrity.status, "NOT_RUN");
  } finally {
    rmSync(staged.fixtureRoot, { recursive: true, force: true });
  }
});

test("a correct answer with a non-zero exit status is not READY", (t) => {
  const interpreter = configuredInterpreter();
  if (interpreter === null) {
    t.skip("EFOUNDRY_PYTHON is not configured on this machine");
    return;
  }
  const staged = stagePayload();
  try {
    // Prints exactly what a healthy runtime prints, then fails. Only the exit
    // status distinguishes this from success.
    replaceBootstrap(
      staged,
      "import sys\nprint('efoundry 4.0.0')\nsys.exit(3)\n",
    );
    const observed = observeAligned(
      { EFOUNDRY_PYTHON: interpreter, EFOUNDRY_RUNTIME_PROBE: "1" },
      staged.payloadRoot,
    );
    assert.equal(observed.interpreter.execution_probe, "FAILED");
    assert.equal(observed.interpreter.status, "UNAVAILABLE");
    assert.match(observed.interpreter.message, /status 3/u);
    assert.equal(observed.python_runtime.status, "UNAVAILABLE");
    // The tree was re-sealed, so this must be attributed to the exit status.
    assert.equal(observed.python_runtime.integrity.status, "READY");
  } finally {
    rmSync(staged.fixtureRoot, { recursive: true, force: true });
  }
});

test("a clean exit that answers as something else is not READY", (t) => {
  const interpreter = configuredInterpreter();
  if (interpreter === null) {
    t.skip("EFOUNDRY_PYTHON is not configured on this machine");
    return;
  }
  const staged = stagePayload();
  try {
    // Exits 0 like a healthy runtime, but does not identify itself as this
    // runtime. Only the answer shape distinguishes this from success.
    replaceBootstrap(staged, "print('some other program 1.0')\n");
    const observed = observeAligned(
      { EFOUNDRY_PYTHON: interpreter, EFOUNDRY_RUNTIME_PROBE: "1" },
      staged.payloadRoot,
    );
    assert.equal(observed.interpreter.execution_probe, "FAILED");
    assert.equal(observed.interpreter.status, "UNAVAILABLE");
    assert.match(observed.interpreter.message, /recognised runtime version/u);
    assert.equal(observed.python_runtime.status, "UNAVAILABLE");
    assert.equal(observed.python_runtime.integrity.status, "READY");
  } finally {
    rmSync(staged.fixtureRoot, { recursive: true, force: true });
  }
});

test("health separates an unprobed optional runtime from a broken one", (t) => {
  const interpreter = configuredInterpreter();
  if (interpreter === null) {
    t.skip("EFOUNDRY_PYTHON is not configured on this machine");
    return;
  }
  const staged = stagePayload();
  const pythonComponent = (env) => {
    const observation = observeAligned(env, staged.payloadRoot);
    const health = observationModule.createHealthProjection({
      observation,
      callerAuthorityConfigured: true,
    });
    return health.data.components.find(
      ({ component }) => component === "python_runtime",
    );
  };
  try {
    // Default configuration: connected, deliberately not exercised. Reporting
    // this as UNAVAILABLE would call a healthy install broken.
    const unprobed = pythonComponent({ EFOUNDRY_PYTHON: interpreter });
    assert.equal(unprobed.state, "CONFIGURED_UNVERIFIED");
    assert.equal(unprobed.execution_probe, "NOT_RUN");

    const probed = pythonComponent({
      EFOUNDRY_PYTHON: interpreter,
      EFOUNDRY_RUNTIME_PROBE: "1",
    });
    assert.equal(probed.state, "READY");
    assert.equal(probed.execution_probe, "SUCCEEDED");

    // No interpreter is a real absence, so it must still read UNAVAILABLE.
    const absent = pythonComponent({});
    assert.equal(absent.state, "UNAVAILABLE");

    // A configured executable that fails the probe is also a real failure.
    const broken = pythonComponent({
      EFOUNDRY_PYTHON: process.execPath,
      EFOUNDRY_RUNTIME_PROBE: "1",
    });
    assert.equal(broken.state, "UNAVAILABLE");
    assert.equal(broken.execution_probe, "FAILED");
  } finally {
    rmSync(staged.fixtureRoot, { recursive: true, force: true });
  }
});
