import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import {
  LOCAL_INSTALLED_SERVICE_CAPABILITIES,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
  LOCAL_INSTALLED_SERVICE_PROFILE_ID,
} from "../../packages/foundry-kernel/src/capabilities/local-installed-service-profile.mjs";
import {
  CLI_ERROR_SCHEMA_PAYLOAD,
  CLI_ERROR_SCHEMA_SOURCE,
  COPIED,
  FOUNDRY_KERNEL_FILES,
  FOUNDRY_KERNEL_OUTPUT,
  FOUNDRY_KERNEL_SOURCE,
  PLUGIN_HOST_FILES,
  PLUGIN_HOST_OUTPUT,
  PLUGIN_HOST_SOURCE,
  RELEASE_WORKSPACE_MAP_FILES,
} from "../../plugins/epistemic-foundry/scripts/payload-closure.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLUGIN_SOURCE_ROOT = join(ROOT, "plugins", "epistemic-foundry");
const PLUGIN_SOURCE = join(PLUGIN_SOURCE_ROOT, "src");
const WORKSPACE_ID = "WS-INSTALLED-AUTHORITY-TEST";
const FIXED_RESEARCH_WORKSPACE_ID = "paper-curation";
const FIXED_RESEARCH_WORKSPACE_ROOT = "C:\\dev\\insight\\paper-curation";
const GENERATED_AT = "2026-08-21T00:00:00.000Z";
const EXPECTED_CAPABILITIES = [
  "evolution.run.execute",
  "evolution.run.qualify",
  "mcp.plan.frame",
  "mcp.plan.parliament",
  "mcp.plan.search",
  "mcp.plan.validation",
  "mcp.read.artifact",
  "mcp.read.atlas",
  "mcp.read.claim",
  "mcp.read.health",
  "mcp.read.map",
  "mcp.read.passport",
  "mcp.read.replay",
  "mcp.read.session",
  "mcp.read.status",
  "mcp.write.classification",
  "mcp.write.corpus",
  "mcp.write.memory",
  "mcp.write.parliament",
  "mcp.write.passport",
  "mcp.write.promotion",
  "mcp.write.search",
  "mcp.write.session",
  "mcp.write.skill",
  "mcp.write.validation",
];

const createExplicitTestCallerAuthorityPort = ({ workspaceId }) =>
  Object.freeze({
    authenticate: Object.freeze(() =>
      Object.freeze({
        principal_id: LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
        principal_type: LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
        workspace_id: workspaceId,
        capabilities: Object.freeze([...EXPECTED_CAPABILITIES]),
      })),
  });

const sha256 = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function copyClosedFiles(sourceRoot, targetRoot, relativePaths) {
  for (const relativePath of relativePaths) {
    const target = join(targetRoot, ...relativePath.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(sourceRoot, ...relativePath.split("/")), target);
  }
}

function writeComposedToolDescriptors(distRoot) {
  const readProjection = JSON.parse(
    readFileSync(
      join(distRoot, PLUGIN_HOST_OUTPUT, "mcp", "generated", "tool-descriptors.json"),
      "utf8",
    ),
  );
  const writeProjection = JSON.parse(
    readFileSync(
      join(
        distRoot,
        PLUGIN_HOST_OUTPUT,
        "mcp",
        "write",
        "generated",
        "t02-tool-descriptors.json",
      ),
      "utf8",
    ),
  );
  assert.equal(readProjection.protocol_version, writeProjection.protocol_version);
  const tools = [...readProjection.tools, ...writeProjection.tools];
  assert.equal(tools.length, writeProjection.catalog_set.global_exact_count);
  writeFileSync(
    join(distRoot, "tool-descriptors.json"),
    `${JSON.stringify({
      catalog_set: writeProjection.catalog_set,
      protocol_version: writeProjection.protocol_version,
      tools,
    }, null, 2)}\n`,
    "utf8",
  );
}

function writeWorkspaceMapBundle(distRoot) {
  const sourceRoot = join(ROOT, "packages", "workspace-map", "src");
  const targetRoot = join(distRoot, "workspace-map");
  copyClosedFiles(sourceRoot, targetRoot, RELEASE_WORKSPACE_MAP_FILES);
  const files = Object.fromEntries(
    RELEASE_WORKSPACE_MAP_FILES.map((relativePath) => [
      relativePath,
      sha256(readFileSync(join(sourceRoot, ...relativePath.split("/")))),
    ]),
  );
  writeFileSync(
    join(targetRoot, "bundle-manifest.json"),
    `${JSON.stringify({ source: "packages/workspace-map/src", files }, null, 2)}\n`,
    "utf8",
  );
}

function listFiles(root, current = root) {
  const files = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const absolute = join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(root, absolute));
    } else if (entry.isFile()) {
      files.push(relative(root, absolute).split(sep).join("/"));
    }
  }
  return files.sort();
}

function writePayloadManifest(distRoot) {
  const files = Object.fromEntries(
    listFiles(distRoot)
      .filter((relativePath) => relativePath !== "payload-manifest.json")
      .map((relativePath) => [
        relativePath,
        sha256(readFileSync(join(distRoot, ...relativePath.split("/")))),
      ]),
  );
  writeFileSync(
    join(distRoot, "payload-manifest.json"),
    `${JSON.stringify({ files })}\n`,
    "utf8",
  );
}

function createInstalledLayout() {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "ef-installed-authority-"));
  const pluginRoot = join(fixtureRoot, "plugin");
  const distRoot = join(pluginRoot, "dist");
  const pluginData = join(fixtureRoot, "plugin-data");
  const workspaceRoot = join(fixtureRoot, "workspace");
  const replacementWorkspaceRoot = join(fixtureRoot, "workspace-replacement");

  mkdirSync(pluginRoot);
  mkdirSync(distRoot);
  copyClosedFiles(PLUGIN_SOURCE, distRoot, COPIED);
  mkdirSync(join(pluginRoot, "bin"));
  cpSync(
    join(PLUGIN_SOURCE_ROOT, "bin", "efoundry.mjs"),
    join(pluginRoot, "bin", "efoundry.mjs"),
  );
  copyClosedFiles(
    join(ROOT, ...FOUNDRY_KERNEL_SOURCE.split("/")),
    join(distRoot, FOUNDRY_KERNEL_OUTPUT),
    FOUNDRY_KERNEL_FILES,
  );
  copyClosedFiles(
    join(ROOT, ...PLUGIN_HOST_SOURCE.split("/")),
    join(distRoot, PLUGIN_HOST_OUTPUT),
    PLUGIN_HOST_FILES,
  );
  cpSync(
    join(ROOT, ...CLI_ERROR_SCHEMA_SOURCE.split("/")),
    join(distRoot, PLUGIN_HOST_OUTPUT, ...CLI_ERROR_SCHEMA_PAYLOAD.split("/")),
  );
  writeComposedToolDescriptors(distRoot);
  writeWorkspaceMapBundle(distRoot);
  mkdirSync(join(pluginRoot, ".codex-plugin"));
  cpSync(
    join(PLUGIN_SOURCE_ROOT, ".codex-plugin", "plugin.json"),
    join(pluginRoot, ".codex-plugin", "plugin.json"),
  );
  mkdirSync(join(pluginRoot, "skills"));
  cpSync(
    join(PLUGIN_SOURCE_ROOT, "skills", "skill-inventory.json"),
    join(pluginRoot, "skills", "skill-inventory.json"),
  );
  mkdirSync(pluginData);
  mkdirSync(workspaceRoot);
  mkdirSync(replacementWorkspaceRoot);

  writePayloadManifest(distRoot);

  return Object.freeze({
    fixtureRoot,
    pluginRoot,
    distRoot,
    pluginData,
    workspaceRoot,
    replacementWorkspaceRoot,
  });
}

function replaceWorkspace(layout) {
  rmSync(layout.workspaceRoot, { recursive: true, force: true });
  renameSync(layout.replacementWorkspaceRoot, layout.workspaceRoot);
}

async function loadInstalledModules(layout) {
  const authorityModule = await import(
    pathToFileURL(join(layout.distRoot, "installed-service-authority.mjs")).href
  );
  const runtimeModule = await import(
    pathToFileURL(join(layout.distRoot, "installed-mcp-runtime.mjs")).href
  );
  const forgeModule = await import(
    pathToFileURL(join(layout.distRoot, "installed-forge-runtime.mjs")).href
  );
  const profileModule = await import(
    pathToFileURL(
      join(
        layout.distRoot,
        "foundry-kernel",
        "capabilities",
        "local-installed-service-profile.mjs",
      ),
    ).href
  );
  const catalogModule = await import(
    pathToFileURL(
      join(layout.distRoot, "plugin-host", "mcp", "write", "catalog-set.mjs"),
    ).href
  );
  const bindingModule = await import(
    pathToFileURL(
      join(
        layout.distRoot,
        "plugin-host",
        "mcp",
        "read",
        "local-stdio-binding.mjs",
      ),
    ).href
  );
  const pathModule = await import(
    pathToFileURL(
      join(layout.distRoot, "plugin-host", "paths", "path-resolution.mjs"),
    ).href
  );
  const runtimeObservationModule = await import(
    pathToFileURL(join(layout.distRoot, "runtime-observation.mjs")).href
  );
  const sqliteModule = await import(
    pathToFileURL(
      join(
        layout.distRoot,
        "foundry-kernel",
        "state",
        "sqlite",
        "sqlite-state-store.mjs",
      ),
    ).href
  );
  const sessionRecordModule = await import(
    pathToFileURL(
      join(
        layout.distRoot,
        "foundry-kernel",
        "forge",
        "session",
        "session-records.mjs",
      ),
    ).href
  );
  const forgeFsmModule = await import(
    pathToFileURL(
      join(layout.distRoot, "foundry-kernel", "forge", "fsm", "index.mjs"),
    ).href
  );
  const canonicalJsonModule = await import(
    pathToFileURL(
      join(
        layout.distRoot,
        "foundry-kernel",
        "forge",
        "session",
        "canonical-json.mjs",
      ),
    ).href
  );
  const artifactStoreModule = await import(
    pathToFileURL(
      join(
        layout.distRoot,
        "foundry-kernel",
        "artifacts",
        "content-addressed-artifact-store.mjs",
      ),
    ).href
  );
  return Object.freeze({
    authorityModule,
    forgeModule,
    profileModule,
    runtimeModule,
    catalogModule,
    bindingModule,
    pathModule,
    runtimeObservationModule,
    sqliteModule,
    sessionRecordModule,
    forgeFsmModule,
    canonicalJsonModule,
    artifactStoreModule,
  });
}

function writeSessionReadBinding(layout, { bindingModule, pathModule }) {
  const resolution = pathModule.resolvePluginPaths({
    pluginRoot: layout.pluginRoot,
    pluginData: layout.pluginData,
    workspaceRoot: layout.workspaceRoot,
  });
  const binding = {
    binding_version: bindingModule.LOCAL_STDIO_BINDING_VERSION,
    protocol_version: "2026-07-28",
    principal_id: "SVC-READ-BINDING",
    principal_type: "service",
    workspace_id: WORKSPACE_ID,
    workspace_root: resolution.workspaceRoot,
    workspace_root_identity: pathModule.readRootIdentity(
      resolution,
      pathModule.PATH_BOUNDARY.WORKSPACE_ROOT,
    ),
    plugin_data_root_identity: pathModule.readRootIdentity(
      resolution,
      pathModule.PATH_BOUNDARY.PLUGIN_DATA,
    ),
    capabilities: [
      "mcp.read.health",
      "mcp.read.session",
      "mcp.read.status",
    ],
    issued_at: "2026-08-20T00:00:00Z",
    expires_at: "2026-08-22T00:00:00Z",
  };
  binding.grant_hash = bindingModule.deriveLocalStdioBindingGrantHash(binding);
  writeFileSync(
    join(layout.pluginData, bindingModule.LOCAL_STDIO_BINDING_FILENAME),
    `${JSON.stringify(binding)}\n`,
    "utf8",
  );
  return Object.freeze({ binding, resolution });
}

test("installed authority adopts only an authenticated legacy store selector", async (t) => {
  const layout = createInstalledLayout();
  t.after(() => rmSync(layout.fixtureRoot, { recursive: true, force: true }));
  const { authorityModule, bindingModule, pathModule } =
    await loadInstalledModules(layout);
  const resolution = pathModule.resolvePluginPaths({
    pluginRoot: layout.pluginRoot,
    pluginData: layout.pluginData,
    workspaceRoot: FIXED_RESEARCH_WORKSPACE_ROOT,
  });
  const binding = {
    binding_version: bindingModule.LOCAL_STDIO_BINDING_VERSION,
    protocol_version: "2026-07-28",
    principal_id: "SVC-LEGACY-PAPER-CURATION-STORE",
    principal_type: "service",
    workspace_id: WORKSPACE_ID,
    workspace_root: resolution.workspaceRoot,
    workspace_root_identity: pathModule.readRootIdentity(
      resolution,
      pathModule.PATH_BOUNDARY.WORKSPACE_ROOT,
    ),
    plugin_data_root_identity: pathModule.readRootIdentity(
      resolution,
      pathModule.PATH_BOUNDARY.PLUGIN_DATA,
    ),
    capabilities: ["mcp.read.session"],
    issued_at: "2026-08-01T00:00:00Z",
    expires_at: "2099-01-01T00:00:00Z",
  };
  binding.grant_hash =
    bindingModule.deriveLocalStdioBindingGrantHash(binding);
  const environment = {
    PLUGIN_DATA: layout.pluginData,
    EFOUNDRY_WORKSPACE_ID: FIXED_RESEARCH_WORKSPACE_ID,
    EFOUNDRY_WORKSPACE_ROOT: FIXED_RESEARCH_WORKSPACE_ROOT,
  };

  writeFileSync(
    join(layout.pluginData, bindingModule.LOCAL_STDIO_BINDING_FILENAME),
    `${JSON.stringify(binding)}\n`,
    "utf8",
  );
  assert.equal(
    authorityModule.adoptInstalledPersistedWorkspaceBinding(environment, {
      clock: () => "2026-08-31T00:00:00Z",
    }),
    WORKSPACE_ID,
  );
  assert.equal(environment.EFOUNDRY_WORKSPACE_ID, WORKSPACE_ID);
  assert.equal(
    environment.EFOUNDRY_WORKSPACE_ROOT,
    FIXED_RESEARCH_WORKSPACE_ROOT,
  );

  // Changing a hashed field without recomputing the grant cannot redirect
  // the installed selector; the canonical value remains in force.
  binding.workspace_id = "WS-TAMPERED-PAPER-CURATION";
  writeFileSync(
    join(layout.pluginData, bindingModule.LOCAL_STDIO_BINDING_FILENAME),
    `${JSON.stringify(binding)}\n`,
    "utf8",
  );
  environment.EFOUNDRY_WORKSPACE_ID = FIXED_RESEARCH_WORKSPACE_ID;
  assert.equal(
    authorityModule.adoptInstalledPersistedWorkspaceBinding(environment, {
      clock: () => "2026-08-31T00:00:00Z",
    }),
    null,
  );
  assert.equal(
    environment.EFOUNDRY_WORKSPACE_ID,
    FIXED_RESEARCH_WORKSPACE_ID,
  );
});

function seedInstalledSession(
  layout,
  {
    sqliteModule,
    sessionRecordModule,
    forgeFsmModule,
    canonicalJsonModule,
    artifactStoreModule,
  },
) {
  const sessionId = "SESSION-INSTALLED-READ";
  const forgeRoot = join(layout.pluginData, "forge");
  const databasePath = join(forgeRoot, "state.sqlite3");
  const artifactRoot = join(forgeRoot, "artifacts");
  mkdirSync(artifactRoot, { recursive: true });
  const artifactStore =
    artifactStoreModule.openContentAddressedArtifactStore(artifactRoot);
  artifactStore.close();

  const state = forgeFsmModule.sealForgeSessionState({
    session_id: sessionId,
    workspace_id: WORKSPACE_ID,
    revision: 0,
    phase: "IDLE",
    work_class: "E1",
    status: "ACTIVE",
    run_spec_id: "RS-INSTALLED-READ",
    hypothesis_revision_ids: [],
    artifact_ids: [],
    open_blockers: [],
    phase_history: [],
    policy_hash: sha256("installed-read-policy"),
    corpus_snapshot_hash: sha256("installed-read-corpus"),
    updated_at: GENERATED_AT,
  });
  const projectionSemantic = {
    state,
    phase_artifact_sets: [],
    superseded_phase_artifact_sets: [],
    last_session_event_id: "EV-INSTALLED-READ",
    last_session_event_hash: sha256("installed-read-session-event"),
    classification_projection_id: "F01RP-INSTALLED-READ",
    classification_projection_hash: sha256(
      "installed-read-classification-projection",
    ),
  };
  const published = {
    ...projectionSemantic,
    projection_hash: canonicalJsonModule.hashJson(projectionSemantic),
  };
  const record = sessionRecordModule.makeSessionRecord(
    sessionId,
    published,
    null,
  );
  const stateStore = sqliteModule.openSQLiteStateStore(databasePath);
  try {
    stateStore.createRevisionedRecord({
      recordType: sessionRecordModule.SESSION_RECORD_VERSION,
      recordId: sessionId,
      value: record,
    });
  } finally {
    stateStore.close();
  }
  return Object.freeze({ databasePath, record, sessionId, state });
}

function sampleString(schema) {
  if (schema.format === "date-time") return GENERATED_AT;
  if (typeof schema.pattern === "string" && schema.pattern.startsWith("^sha256:")) {
    return `sha256:${"a".repeat(64)}`;
  }
  if (schema.pattern === "^(?:0|[1-9][0-9]*)(?![\\s\\S])") return "0";
  const length = Math.max(schema.minLength ?? 0, 1);
  return "x".repeat(Math.min(length, schema.maxLength ?? length));
}

function sampleForSchema(schema) {
  if (Object.hasOwn(schema, "const")) return structuredClone(schema.const);
  if (Array.isArray(schema.enum)) return structuredClone(schema.enum[0]);
  const declared = Array.isArray(schema.type) ? schema.type : [schema.type];
  const type = declared[0];
  if (type === "object") {
    const value = {};
    for (const key of schema.required ?? []) {
      value[key] = sampleForSchema(schema.properties[key]);
    }
    return value;
  }
  if (type === "array") return [];
  if (type === "boolean") return false;
  if (type === "integer") return Math.max(schema.minimum ?? 0, 0);
  if (type === "number") return schema.minimum ?? 0.25;
  if (type === "string") return sampleString(schema);
  if (type === "null") return null;
  return null;
}

function validMutationArguments(descriptor) {
  const argumentsObject = sampleForSchema(descriptor.inputSchema);
  if (descriptor.name === "foundry.work.classify") {
    argumentsObject.target_ref = argumentsObject.arguments.request_id;
  } else if (descriptor.name === "foundry.session.open") {
    argumentsObject.target_ref = argumentsObject.arguments.session_id;
  }
  return argumentsObject;
}

function assertWorkspaceDenied(error) {
  assert.equal(error?.name, "MutationAdmissionError");
  assert.equal(error?.errorCode, "WORKSPACE_DENIED");
  assert.equal(
    error?.message,
    "the installed service workspace binding is denied",
  );
}

test("the E03 local profile emits only fixed, fresh, deeply frozen authority data", () => {
  assert.equal(
    LOCAL_INSTALLED_SERVICE_PROFILE_ID,
    "LOCAL_INSTALLED_SERVICE_PROFILE_V1",
  );
  assert.equal(
    LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
    "SVC-PLUGIN-ALPHA-LOCAL-STDIO",
  );
  assert.equal(LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE, "service");
  assert.deepEqual(LOCAL_INSTALLED_SERVICE_CAPABILITIES, EXPECTED_CAPABILITIES);
  assert.deepEqual(
    LOCAL_INSTALLED_SERVICE_CAPABILITIES,
    [...LOCAL_INSTALLED_SERVICE_CAPABILITIES].sort(),
  );
  assert.equal(Object.isFrozen(LOCAL_INSTALLED_SERVICE_CAPABILITIES), true);

  const authority = createExplicitTestCallerAuthorityPort({
    workspaceId: WORKSPACE_ID,
  });
  const attemptedGrant = Object.freeze({
    required_capability: "mcp.write.policy",
    capabilities: Object.freeze(["mcp.write.policy"]),
    principal_id: "AG-FORGED",
  });
  const first = authority.authenticate(attemptedGrant);
  const second = authority.authenticate(
    Object.freeze({ required_capability: "mcp.write.claim" }),
  );

  const expected = {
    principal_id: "SVC-PLUGIN-ALPHA-LOCAL-STDIO",
    principal_type: "service",
    workspace_id: WORKSPACE_ID,
    capabilities: EXPECTED_CAPABILITIES,
  };
  assert.deepEqual(first, expected);
  assert.deepEqual(second, expected);
  assert.notEqual(first, second);
  assert.notEqual(first.capabilities, second.capabilities);
  assert.equal(Object.isFrozen(authority), true);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.capabilities), true);
  assert.equal(Object.isFrozen(second), true);
  assert.equal(Object.isFrozen(second.capabilities), true);
  assert.equal(first.capabilities.includes("mcp.write.policy"), false);
  assert.equal(first.capabilities.includes("mcp.write.claim"), false);
});

test("the E03 local profile exposes immutable data and no authority mint", async () => {
  const profileModule = await import(
    pathToFileURL(
      join(
        ROOT,
        "packages",
        "foundry-kernel",
        "src",
        "capabilities",
        "local-installed-service-profile.mjs",
      ),
    ).href
  );
  assert.deepEqual(Object.keys(profileModule).sort(), [
    "LOCAL_INSTALLED_SERVICE_CAPABILITIES",
    "LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID",
    "LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE",
    "LOCAL_INSTALLED_SERVICE_PROFILE_ID",
  ]);
  assert.equal(
    Object.hasOwn(profileModule, "createLocalInstalledServiceAuthorityPort"),
    false,
  );
});

test("the actual installed entrypoint mints one process-scoped authority and pins all G03 roots", () => {
  const layout = createInstalledLayout();
  try {
    writeFileSync(
      join(layout.distRoot, "cli.mjs"),
      `import { realpathSync, rmSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LOCAL_INSTALLED_SERVICE_CAPABILITIES,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
} from "./foundry-kernel/capabilities/local-installed-service-profile.mjs";
import { createInstalledLocalServiceContext } from "./installed-service-authority.mjs";

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const exactEntrypoint =
  import.meta.main === true &&
  realpathSync.native(fileURLToPath(import.meta.url)) ===
    realpathSync.native(join(pluginRoot, "dist", "cli.mjs"));
const context = exactEntrypoint ? createInstalledLocalServiceContext() : null;
const profileAuthority = context === null
  ? null
  : Object.freeze({
      authenticate: Object.freeze(() => Object.freeze({
        principal_id: LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
        principal_type: LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
        workspace_id: context.workspaceId,
        capabilities: Object.freeze([
          ...LOCAL_INSTALLED_SERVICE_CAPABILITIES,
        ]),
      })),
    });
const authority =
  context === null ||
  profileAuthority === null ||
  !context.qualifyAuthentication(profileAuthority.authenticate())
    ? null
    : Object.freeze({
        authenticate: Object.freeze(() => {
          context.authorizeCurrent();
          return profileAuthority.authenticate();
        }),
        authorizeResolution: context.authorizeResolution,
      });
const authenticated = authority?.authenticate({ required_capability: "forged" }) ?? null;
rmSync(process.env.EFOUNDRY_WORKSPACE_ROOT, { recursive: true, force: true });
renameSync(
  process.env.EFOUNDRY_REPLACEMENT_WORKSPACE_ROOT,
  process.env.EFOUNDRY_WORKSPACE_ROOT,
);
let denied = null;
try {
  authority?.authenticate();
} catch (error) {
  denied = { errorCode: error.errorCode, message: error.message, name: error.name };
}
process.stdout.write(JSON.stringify({
  authenticated,
  authorityFrozen: Object.isFrozen(authority),
  denied,
}));
`,
      "utf8",
    );
    writePayloadManifest(layout.distRoot);

    const result = spawnSync(process.execPath, [join(layout.distRoot, "cli.mjs")], {
      encoding: "utf8",
      env: {
        ...process.env,
        EFOUNDRY_REPLACEMENT_WORKSPACE_ROOT: layout.replacementWorkspaceRoot,
        EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
        EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
        PLUGIN_DATA: layout.pluginData,
      },
      shell: false,
      windowsHide: true,
    });

    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const observed = JSON.parse(result.stdout);
    assert.equal(observed.authorityFrozen, true);
    assert.deepEqual(observed.authenticated, {
      principal_id: LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
      principal_type: LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
      workspace_id: WORKSPACE_ID,
      capabilities: EXPECTED_CAPABILITIES,
    });
    assert.deepEqual(observed.denied, {
      errorCode: "WORKSPACE_DENIED",
      message: "the installed service workspace binding is denied",
      name: "MutationAdmissionError",
    });
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("installed status and health --json preserve canonical CLI envelopes", () => {
  const layout = createInstalledLayout();
  try {
    for (const command of ["status", "health"]) {
      const result = spawnSync(
        process.execPath,
        [join(layout.distRoot, "cli.mjs"), command, "--json"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
            EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
            PLUGIN_DATA: layout.pluginData,
          },
          shell: false,
          windowsHide: true,
        },
      );

      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      const envelope = JSON.parse(result.stdout);
      assert.equal(envelope.protocol_version, "2026-07-28");
      assert.equal(envelope.tool, `foundry.${command}`);
      assert.equal(envelope.request_id.startsWith("CLI-"), true);
      assert.equal(envelope.read_model_state, "DEGRADED");
      assert.equal(envelope.data !== null, true);
      assert.equal(Array.isArray(envelope.data_schema_refs), true);
      assert.equal(Array.isArray(envelope.receipts), true);
      // This fixture deliberately omits the managed Python payload, so the
      // whole surface remains DEGRADED. The concrete Node routes themselves
      // are startup-qualified by exact composition; they no longer require 21
      // state-changing calls in one process merely to become READY.
      if (command === "status") {
        assert.equal(envelope.data.session_read_runtime_state, "READY");
        assert.equal(envelope.data.plan_runtime_state, "READY");
        assert.equal(envelope.data.mutation_runtime_state, "READY");
      }
      if (command === "status") {
        assert.equal(
          envelope.data.mcp_authorization.caller_write_authority_configured,
          true,
        );
        assert.equal(
          envelope.data.mcp_authorization
            .caller_write_authority_injection_required,
          false,
        );
      }
    }
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

// The human-readable text and the canonical --json envelope are two renderings
// of one observation. They disagreed at a single revision: --json reported the
// composed store, plan and mutation routes while the text reported only the
// three fail-closed defaults, because the text path never opened the runtime.
test("installed status and health text agrees with the --json envelope", () => {
  const layout = createInstalledLayout();
  const childEnv = {
    ...process.env,
    EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
    EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
    PLUGIN_DATA: layout.pluginData,
  };
  const runInstalled = (args) => {
    const result = spawnSync(
      process.execPath,
      [join(layout.distRoot, "cli.mjs"), ...args],
      { encoding: "utf8", env: childEnv, shell: false, windowsHide: true },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return result.stdout;
  };
  try {
    const statusEnvelope = JSON.parse(runInstalled(["status", "--json"]));
    const statusText = runInstalled(["status"]);

    const boundLine = statusText
      .split("\n")
      .find((line) => line.startsWith("bound MCP tools:"));
    assert.notEqual(boundLine, undefined);
    const textBound = boundLine
      .slice("bound MCP tools:".length)
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    assert.deepEqual(textBound, statusEnvelope.data.bound_tools);
    assert.equal(textBound.length, statusEnvelope.data.bound_tool_count);

    const unavailableLine = statusText
      .split("\n")
      .find((line) => line.startsWith("unavailable MCP tools:"));
    assert.notEqual(unavailableLine, undefined);
    const textUnbound = unavailableLine
      .slice("unavailable MCP tools:".length)
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    assert.deepEqual(textUnbound, statusEnvelope.data.unbound_tools);

    assert.equal(
      statusText.includes(`overall state:         ${statusEnvelope.read_model_state}`),
      true,
      statusText,
    );

    const healthEnvelope = JSON.parse(runInstalled(["health", "--json"]));
    const healthText = runInstalled(["health"]);
    assert.equal(
      healthText.startsWith(`overall state: ${healthEnvelope.read_model_state}\n`),
      true,
      healthText,
    );
    for (const component of healthEnvelope.data.components) {
      assert.equal(
        healthText.includes(`${component.component}: ${component.state}`),
        true,
        `${component.component} missing from health text`,
      );
    }
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("the payload dispatcher reaches the exact installed CLI authority", () => {
  const layout = createInstalledLayout();
  try {
    const result = spawnSync(
      process.execPath,
      [join(layout.pluginRoot, "bin", "efoundry.mjs"), "status", "--json"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
          EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
          PLUGIN_DATA: layout.pluginData,
        },
        shell: false,
        windowsHide: true,
      },
    );

    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const envelope = JSON.parse(result.stdout);
    assert.equal(
      envelope.data.mcp_authorization.caller_write_authority_configured,
      true,
    );
    assert.equal(
      envelope.data.mcp_authorization
        .caller_write_authority_injection_required,
      false,
    );
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("spoofing argv during a library import cannot mint installed CLI authority", () => {
  const layout = createInstalledLayout();
  try {
    const cliPath = join(layout.distRoot, "cli.mjs");
    const binPath = join(layout.pluginRoot, "bin", "efoundry.mjs");
    const script = `
import { pathToFileURL } from "node:url";
process.argv[1] = ${JSON.stringify(binPath)};
const { main } = await import(pathToFileURL(${JSON.stringify(cliPath)}).href);
process.exitCode = await main(["status", "--json"]);
`;
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
          EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
          PLUGIN_DATA: layout.pluginData,
        },
        shell: false,
        windowsHide: true,
      },
    );

    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const envelope = JSON.parse(result.stdout);
    assert.equal(
      envelope.data.mcp_authorization.caller_write_authority_configured,
      false,
    );
    assert.equal(
      envelope.data.mcp_authorization
        .caller_write_authority_injection_required,
      true,
    );
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("installed canonical CLI argument failures preserve the shared error envelope", () => {
  const layout = createInstalledLayout();
  try {
    for (const command of ["status", "health"]) {
      const result = spawnSync(
        process.execPath,
        [join(layout.distRoot, "cli.mjs"), command, "--json", "--unexpected"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
            EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
            PLUGIN_DATA: layout.pluginData,
          },
          shell: false,
          windowsHide: true,
        },
      );

      assert.equal(result.error, undefined);
      assert.equal(result.status, 10);
      assert.equal(result.stderr, "");
      const envelope = JSON.parse(result.stdout);
      assert.deepEqual(Object.keys(envelope).sort(), [
        "details",
        "error_code",
        "message",
        "protocol_version",
        "request_id",
        "retryable",
        "tool",
      ]);
      assert.equal(envelope.protocol_version, "2026-07-28");
      assert.equal(envelope.tool, `foundry.${command}`);
      assert.equal(envelope.request_id.startsWith("CLI-"), true);
      assert.equal(envelope.error_code, "INVALID_REQUEST");
      assert.equal(envelope.retryable, false);
      assert.equal(envelope.details, null);
    }
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("installed canonical CLI buffers JSON until runtime close succeeds", () => {
  const layout = createInstalledLayout();
  try {
    const runtimePath = join(layout.distRoot, "installed-mcp-runtime.mjs");
    const runtimeSource = readFileSync(runtimePath, "utf8");
    const closeAnchor =
      "  const close = () => {\n" +
      "    if (closed) {";
    assert.equal(runtimeSource.includes(closeAnchor), true);
    writeFileSync(
      runtimePath,
      runtimeSource.replace(
        closeAnchor,
        "  const close = () => {\n" +
          "    throw new Error(\"injected close failure\");\n" +
          "    if (closed) {",
      ),
      "utf8",
    );
    writePayloadManifest(layout.distRoot);

    const result = spawnSync(
      process.execPath,
      [join(layout.distRoot, "cli.mjs"), "status", "--json"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
          EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
          PLUGIN_DATA: layout.pluginData,
        },
        shell: false,
        windowsHide: true,
      },
    );

    assert.equal(result.error, undefined);
    assert.equal(result.status, 71);
    assert.equal(result.stderr, "");
    const envelope = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(envelope).sort(), [
      "details",
      "error_code",
      "message",
      "protocol_version",
      "request_id",
      "retryable",
      "tool",
    ]);
    assert.equal(envelope.protocol_version, "2026-07-28");
    assert.equal(envelope.tool, "foundry.status");
    assert.equal(envelope.request_id.startsWith("CLI-"), true);
    assert.equal(envelope.error_code, "INTERNAL");
    assert.equal(envelope.retryable, true);
    assert.deepEqual(envelope.details, {
      runtime_status: "RUNTIME_UNAVAILABLE",
    });
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("a listed copy of the CLI is not the realpath-exact authority entrypoint", () => {
  const layout = createInstalledLayout();
  try {
    const copiedEntrypoint = join(layout.distRoot, "copied-cli.mjs");
    cpSync(join(layout.distRoot, "cli.mjs"), copiedEntrypoint);
    writePayloadManifest(layout.distRoot);
    const result = spawnSync(
      process.execPath,
      [copiedEntrypoint, "status", "--json"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
          EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
          PLUGIN_DATA: layout.pluginData,
        },
        shell: false,
        windowsHide: true,
      },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    const status = JSON.parse(result.stdout);
    assert.equal(
      status.data.mcp_authorization.caller_write_authority_configured,
      false,
    );
    assert.equal(
      status.data.mcp_authorization
        .caller_write_authority_injection_required,
      true,
    );
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("an absent LOCAL_STDIO_READ_V1 binding denies the write workspace", async () => {
  const layout = createInstalledLayout();
  try {
    const { runtimeModule, pathModule } = await loadInstalledModules(layout);
    const resolution = pathModule.resolvePluginPaths({
      pluginRoot: layout.pluginRoot,
      pluginData: layout.pluginData,
      workspaceRoot: layout.workspaceRoot,
    });
    const authorizationPort =
      runtimeModule.createLocalStdioRootWorkspaceAuthorizationPort({
        clock: () => GENERATED_AT,
      });

    let denied = null;
    try {
      authorizationPort.authorizeResolution(resolution, WORKSPACE_ID);
    } catch (error) {
      denied = error;
    }

    assert.equal(denied?.name, "MutationAdmissionError");
    assert.equal(denied?.errorCode, "WORKSPACE_DENIED");
    assert.equal(
      denied?.message,
      "the installed Forge workspace binding is denied",
    );
    assert.equal(existsSync(join(layout.pluginData, "forge")), false);
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("a root replacement after G03 resolution maps to WORKSPACE_DENIED", async () => {
  const layout = createInstalledLayout();
  try {
    const { runtimeModule, pathModule } = await loadInstalledModules(layout);
    const resolution = pathModule.resolvePluginPaths({
      pluginRoot: layout.pluginRoot,
      pluginData: layout.pluginData,
      workspaceRoot: layout.workspaceRoot,
    });
    const replacementPluginData = join(
      layout.fixtureRoot,
      "plugin-data-replacement",
    );
    mkdirSync(replacementPluginData);
    rmSync(layout.pluginData, { recursive: true, force: true });
    renameSync(replacementPluginData, layout.pluginData);

    const authorizationPort =
      runtimeModule.createLocalStdioRootWorkspaceAuthorizationPort({
        clock: () => GENERATED_AT,
      });
    let denied = null;
    try {
      authorizationPort.authorizeResolution(resolution, WORKSPACE_ID);
    } catch (error) {
      denied = error;
    }
    assert.equal(denied?.name, "MutationAdmissionError");
    assert.equal(denied?.errorCode, "WORKSPACE_DENIED");
    assert.equal(
      denied?.message,
      "the installed Forge workspace binding is denied",
    );
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("a root swap after authorization is rechecked before writable state exists", async () => {
  const layout = createInstalledLayout();
  let opened = null;
  try {
    const { forgeModule } = await loadInstalledModules(layout);
    let authorizationCalls = 0;
    let denied = null;
    try {
      opened = forgeModule.openPluginForgeRuntime({
        env: {
          PLUGIN_DATA: layout.pluginData,
          EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
          EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
        },
        clock: () => GENERATED_AT,
        authorizeResolution() {
          authorizationCalls += 1;
          replaceWorkspace(layout);
        },
        targetRef: "REQ-POST-AUTHORIZATION-ROOT-SWAP",
      });
    } catch (error) {
      denied = error;
    }

    assert.equal(opened, null);
    assert.equal(authorizationCalls, 1);
    assert.equal(denied?.name, "MutationAdmissionError");
    assert.equal(denied?.errorCode, "WORKSPACE_DENIED");
    assert.equal(
      denied?.message,
      "the installed Forge workspace binding is denied",
    );
    assert.equal(existsSync(join(layout.pluginData, "forge")), false);
  } finally {
    try {
      if (opened !== null) opened.close();
    } finally {
      rmSync(layout.fixtureRoot, { recursive: true, force: true });
    }
  }
});

test("the built-in service principal cannot relabel an OPEN actor as human", async () => {
  const layout = createInstalledLayout();
  let runtime = null;
  try {
    const { runtimeModule, catalogModule } = await loadInstalledModules(layout);
    const authority = createExplicitTestCallerAuthorityPort({
      workspaceId: WORKSPACE_ID,
    });
    runtime = runtimeModule.createInstalledMcpRuntime({
      pluginRoot: layout.pluginRoot,
      pluginData: layout.pluginData,
      workspaceRoot: layout.workspaceRoot,
      callerAuthorityPort: authority,
      clock: () => GENERATED_AT,
    });
    const descriptor = catalogModule
      .mutatingToolDescriptors()
      .find(({ name }) => name === "foundry.session.open");
    assert.notEqual(descriptor, undefined);
    const argumentsObject = validMutationArguments(descriptor);
    argumentsObject.workspace_id = WORKSPACE_ID;
    argumentsObject.arguments.actor.actor_id =
      LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID;
    argumentsObject.arguments.actor.actor_type = "human";

    const outcome = await runtime.handlerPort.call(
      descriptor.name,
      argumentsObject,
      "REQ-SERVICE-AS-HUMAN",
    );
    assert.equal(outcome.isError, true);
    assert.equal(outcome.envelope.error_code, "INVALID_INPUT");
    assert.equal(existsSync(join(layout.pluginData, "forge")), false);
  } finally {
    try {
      if (runtime !== null) runtime.close();
    } finally {
      rmSync(layout.fixtureRoot, { recursive: true, force: true });
    }
  }
});

test("a mutation runtime open failure latches installed status and health unavailable", async () => {
  const layout = createInstalledLayout();
  let runtime = null;
  try {
    const {
      runtimeModule,
      catalogModule,
      bindingModule,
      pathModule,
    } = await loadInstalledModules(layout);
    writeSessionReadBinding(layout, { bindingModule, pathModule });
    mkdirSync(join(layout.pluginData, "forge", "state.sqlite3"), {
      recursive: true,
    });
    runtime = runtimeModule.createInstalledMcpRuntime({
      pluginRoot: layout.pluginRoot,
      pluginData: layout.pluginData,
      workspaceRoot: layout.workspaceRoot,
      callerAuthorityPort: createExplicitTestCallerAuthorityPort({
        workspaceId: WORKSPACE_ID,
      }),
      clock: () => GENERATED_AT,
    });
    const descriptor = catalogModule
      .mutatingToolDescriptors()
      .find(({ name }) => name === "foundry.work.classify");
    assert.notEqual(descriptor, undefined);
    const argumentsObject = validMutationArguments(descriptor);
    argumentsObject.workspace_id = WORKSPACE_ID;

    const mutation = await runtime.handlerPort.call(
      descriptor.name,
      argumentsObject,
      "REQ-RUNTIME-OPEN-FAILURE",
    );
    assert.equal(mutation.isError, false);
    assert.equal(mutation.envelope.read_model_state, "UNAVAILABLE");
    assert.equal(mutation.envelope.data, null);

    const status = await runtime.handlerPort.call(
      "foundry.status",
      { workspace_id: WORKSPACE_ID },
      "REQ-STATUS-AFTER-OPEN-FAILURE",
    );
    assert.equal(status.isError, false);
    assert.equal(status.envelope.data.mutation_runtime_state, "UNAVAILABLE");

    const health = await runtime.handlerPort.call(
      "foundry.health",
      { workspace_id: WORKSPACE_ID },
      "REQ-HEALTH-AFTER-OPEN-FAILURE",
    );
    assert.equal(health.isError, false);
    const mutationHealth = health.envelope.data.components.find(
      ({ component }) => component === "forge_mutation_runtime",
    );
    assert.equal(mutationHealth.state, "UNAVAILABLE");
  } finally {
    try {
      if (runtime !== null) runtime.close();
    } finally {
      rmSync(layout.fixtureRoot, { recursive: true, force: true });
    }
  }
});

test("dispatch integrity failures latch installed status and health unavailable", async () => {
  for (const dispatchCode of [
    "INSTALLED_FORGE_MUTATION_BINDING_INVALID",
    "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
  ]) {
    const layout = createInstalledLayout();
    let runtime = null;
    try {
      const dispatchPath = join(
        layout.distRoot,
        "foundry-kernel",
        "forge",
        "session",
        "installed-forge-mutation-dispatch.mjs",
      );
      const dispatchSource = readFileSync(dispatchPath, "utf8");
      const dispatchAnchor =
        "    execute(toolName, contextCandidate) {\n" +
        "      if (typeof toolName !== \"string\") {";
      assert.equal(dispatchSource.includes(dispatchAnchor), true);
      writeFileSync(
        dispatchPath,
        dispatchSource.replace(
          dispatchAnchor,
          "    execute(toolName, contextCandidate) {\n" +
            "      if (toolName === \"foundry.work.classify\") {\n" +
            "        throw new InstalledForgeMutationDispatchError(\n" +
            `          \"${dispatchCode}\",\n` +
            "          \"injected dispatch integrity failure\",\n" +
            "        );\n" +
            "      }\n" +
            "      if (typeof toolName !== \"string\") {",
        ),
        "utf8",
      );
      writePayloadManifest(layout.distRoot);

      const modules = await loadInstalledModules(layout);
      writeSessionReadBinding(layout, modules);
      runtime = modules.runtimeModule.createInstalledMcpRuntime({
        pluginRoot: layout.pluginRoot,
        pluginData: layout.pluginData,
        workspaceRoot: layout.workspaceRoot,
        callerAuthorityPort: createExplicitTestCallerAuthorityPort({
          workspaceId: WORKSPACE_ID,
        }),
        clock: () => GENERATED_AT,
      });
      const descriptor = modules.catalogModule
        .mutatingToolDescriptors()
        .find(({ name }) => name === "foundry.work.classify");
      assert.notEqual(descriptor, undefined);
      const argumentsObject = validMutationArguments(descriptor);
      argumentsObject.workspace_id = WORKSPACE_ID;

      const mutation = await runtime.handlerPort.call(
        descriptor.name,
        argumentsObject,
        `REQ-${dispatchCode}`,
      );
      assert.equal(mutation.isError, false);
      assert.equal(mutation.envelope.read_model_state, "UNAVAILABLE");
      assert.equal(mutation.envelope.data, null);

      const status = await runtime.handlerPort.call(
        "foundry.status",
        { workspace_id: WORKSPACE_ID },
        `REQ-STATUS-${dispatchCode}`,
      );
      assert.equal(status.isError, false);
      assert.equal(status.envelope.data.mutation_runtime_state, "UNAVAILABLE");

      const health = await runtime.handlerPort.call(
        "foundry.health",
        { workspace_id: WORKSPACE_ID },
        `REQ-HEALTH-${dispatchCode}`,
      );
      assert.equal(health.isError, false);
      const mutationHealth = health.envelope.data.components.find(
        ({ component }) => component === "forge_mutation_runtime",
      );
      assert.equal(mutationHealth.state, "UNAVAILABLE");
    } finally {
      try {
        if (runtime !== null) runtime.close();
      } finally {
        rmSync(layout.fixtureRoot, { recursive: true, force: true });
      }
    }
  }
});

test("worker runtime and result-integrity failures latch later mutations unavailable", async () => {
  for (const workerCode of [
    "MUTATION_RUNTIME_UNAVAILABLE",
    "WORK_CLASSIFICATION_RESULT_INVALID",
  ]) {
    const layout = createInstalledLayout();
    let runtime = null;
    try {
      const dispatchPath = join(
        layout.distRoot,
        "foundry-kernel",
        "forge",
        "session",
        "installed-forge-mutation-dispatch.mjs",
      );
      const dispatchSource = readFileSync(dispatchPath, "utf8");
      const importAnchor =
        "import {\n" +
        "  createWorkClassificationRuntimeRequest,\n" +
        "} from \"../classifier/work-classification-worker.mjs\";";
      const executeAnchor =
        "    execute(toolName, contextCandidate) {\n" +
        "      if (typeof toolName !== \"string\") {";
      assert.equal(dispatchSource.includes(importAnchor), true);
      assert.equal(dispatchSource.includes(executeAnchor), true);
      const injectedSource = dispatchSource
        .replace(
          importAnchor,
          "import {\n" +
            "  WorkClassificationWorkerError,\n" +
            "  createWorkClassificationRuntimeRequest,\n" +
            "} from \"../classifier/work-classification-worker.mjs\";",
        )
        .replace(
          executeAnchor,
          "    execute(toolName, contextCandidate) {\n" +
            "      if (toolName === \"foundry.work.classify\") {\n" +
            "        throw new WorkClassificationWorkerError(\n" +
            `          \"${workerCode}\",\n` +
            "          \"injected worker integrity failure\",\n" +
            "        );\n" +
            "      }\n" +
            "      if (typeof toolName !== \"string\") {",
        );
      writeFileSync(dispatchPath, injectedSource, "utf8");
      writePayloadManifest(layout.distRoot);

      const modules = await loadInstalledModules(layout);
      writeSessionReadBinding(layout, modules);
      runtime = modules.runtimeModule.createInstalledMcpRuntime({
        pluginRoot: layout.pluginRoot,
        pluginData: layout.pluginData,
        workspaceRoot: layout.workspaceRoot,
        callerAuthorityPort: createExplicitTestCallerAuthorityPort({
          workspaceId: WORKSPACE_ID,
        }),
        clock: () => GENERATED_AT,
      });
      const descriptor = modules.catalogModule
        .mutatingToolDescriptors()
        .find(({ name }) => name === "foundry.work.classify");
      assert.notEqual(descriptor, undefined);
      const argumentsObject = validMutationArguments(descriptor);
      argumentsObject.workspace_id = WORKSPACE_ID;

      const first = await runtime.handlerPort.call(
        descriptor.name,
        argumentsObject,
        `REQ-FIRST-${workerCode}`,
      );
      assert.equal(first.isError, false);
      assert.equal(first.envelope.read_model_state, "UNAVAILABLE");
      assert.equal(first.envelope.data, null);

      const status = await runtime.handlerPort.call(
        "foundry.status",
        { workspace_id: WORKSPACE_ID },
        `REQ-STATUS-${workerCode}`,
      );
      assert.equal(status.isError, false);
      assert.equal(status.envelope.data.mutation_runtime_state, "UNAVAILABLE");

      const health = await runtime.handlerPort.call(
        "foundry.health",
        { workspace_id: WORKSPACE_ID },
        `REQ-HEALTH-${workerCode}`,
      );
      assert.equal(health.isError, false);
      const mutationHealth = health.envelope.data.components.find(
        ({ component }) => component === "forge_mutation_runtime",
      );
      assert.equal(mutationHealth.state, "UNAVAILABLE");

      const second = await runtime.handlerPort.call(
        descriptor.name,
        argumentsObject,
        `REQ-SECOND-${workerCode}`,
      );
      assert.equal(second.isError, false);
      assert.equal(second.envelope.read_model_state, "UNAVAILABLE");
      assert.equal(second.envelope.data, null);
    } finally {
      try {
        if (runtime !== null) runtime.close();
      } finally {
        rmSync(layout.fixtureRoot, { recursive: true, force: true });
      }
    }
  }
});

test("noncanonical worker results latch status, health, and later mutations unavailable", async () => {
  const layout = createInstalledLayout();
  let runtime = null;
  try {
    const dispatchPath = join(
      layout.distRoot,
      "foundry-kernel",
      "forge",
      "session",
      "installed-forge-mutation-dispatch.mjs",
    );
    const dispatchSource = readFileSync(dispatchPath, "utf8");
    const factoryAnchor =
      "export function createInstalledForgeMutationDispatch(\n";
    const executeAnchor =
      "    execute(toolName, contextCandidate) {\n" +
      "      if (typeof toolName !== \"string\") {";
    assert.equal(dispatchSource.includes(factoryAnchor), true);
    assert.equal(dispatchSource.includes(executeAnchor), true);
    const injectedSource = dispatchSource
      .replace(
        factoryAnchor,
        "let injectedInvalidPayloadReturned = false;\n\n" + factoryAnchor,
      )
      .replace(
        executeAnchor,
        "    execute(toolName, contextCandidate) {\n" +
          "      if (toolName === \"foundry.work.classify\") {\n" +
          "        if (!injectedInvalidPayloadReturned) {\n" +
          "          injectedInvalidPayloadReturned = true;\n" +
          "          return Object.freeze({ noncanonical: true });\n" +
          "        }\n" +
          "        throw new InstalledForgeMutationDispatchError(\n" +
          "          \"INSTALLED_FORGE_MUTATION_INPUT_INVALID\",\n" +
          "          \"dispatch was reached after integrity invalidation\",\n" +
          "        );\n" +
          "      }\n" +
          "      if (typeof toolName !== \"string\") {",
      );
    writeFileSync(dispatchPath, injectedSource, "utf8");
    writePayloadManifest(layout.distRoot);

    const modules = await loadInstalledModules(layout);
    writeSessionReadBinding(layout, modules);
    runtime = modules.runtimeModule.createInstalledMcpRuntime({
      pluginRoot: layout.pluginRoot,
      pluginData: layout.pluginData,
      workspaceRoot: layout.workspaceRoot,
      callerAuthorityPort: createExplicitTestCallerAuthorityPort({
        workspaceId: WORKSPACE_ID,
      }),
      clock: () => GENERATED_AT,
    });
    const descriptor = modules.catalogModule
      .mutatingToolDescriptors()
      .find(({ name }) => name === "foundry.work.classify");
    assert.notEqual(descriptor, undefined);
    const argumentsObject = validMutationArguments(descriptor);
    argumentsObject.workspace_id = WORKSPACE_ID;

    const first = await runtime.handlerPort.call(
      descriptor.name,
      argumentsObject,
      "REQ-NONCANONICAL-WORKER-RESULT",
    );
    assert.equal(first.isError, false);
    assert.equal(first.envelope.read_model_state, "UNAVAILABLE");
    assert.equal(first.envelope.data, null);

    const status = await runtime.handlerPort.call(
      "foundry.status",
      { workspace_id: WORKSPACE_ID },
      "REQ-STATUS-AFTER-NONCANONICAL-WORKER-RESULT",
    );
    assert.equal(status.isError, false);
    assert.equal(status.envelope.data.mutation_runtime_state, "UNAVAILABLE");

    const health = await runtime.handlerPort.call(
      "foundry.health",
      { workspace_id: WORKSPACE_ID },
      "REQ-HEALTH-AFTER-NONCANONICAL-WORKER-RESULT",
    );
    assert.equal(health.isError, false);
    const mutationHealth = health.envelope.data.components.find(
      ({ component }) => component === "forge_mutation_runtime",
    );
    assert.equal(mutationHealth.state, "UNAVAILABLE");

    const second = await runtime.handlerPort.call(
      descriptor.name,
      argumentsObject,
      "REQ-AFTER-NONCANONICAL-WORKER-RESULT",
    );
    assert.equal(second.isError, false);
    assert.equal(second.envelope.read_model_state, "UNAVAILABLE");
    assert.equal(second.envelope.data, null);
  } finally {
    try {
      if (runtime !== null) runtime.close();
    } finally {
      rmSync(layout.fixtureRoot, { recursive: true, force: true });
    }
  }
});

test("an authentication-to-dispatch root swap is denied before Forge state exists", async () => {
  const layout = createInstalledLayout();
  let runtime = null;
  try {
    const {
      runtimeModule,
      catalogModule,
      bindingModule,
      pathModule,
    } = await loadInstalledModules(layout);
    writeSessionReadBinding(layout, { bindingModule, pathModule });
    const installedAuthority = createExplicitTestCallerAuthorityPort({
      workspaceId: WORKSPACE_ID,
    });

    let swapped = false;
    const racingAuthority = Object.freeze({
      authenticate(admission) {
        const authenticated = installedAuthority.authenticate(admission);
        if (!swapped) {
          replaceWorkspace(layout);
          swapped = true;
        }
        return authenticated;
      },
    });
    runtime = runtimeModule.createInstalledMcpRuntime({
      pluginRoot: layout.pluginRoot,
      pluginData: layout.pluginData,
      workspaceRoot: layout.workspaceRoot,
      callerAuthorityPort: racingAuthority,
      clock: () => GENERATED_AT,
    });
    const descriptor = catalogModule
      .mutatingToolDescriptors()
      .find(({ name }) => name === "foundry.work.classify");
    assert.notEqual(descriptor, undefined);
    const argumentsObject = validMutationArguments(descriptor);
    argumentsObject.workspace_id = WORKSPACE_ID;

    const outcome = await runtime.handlerPort.call(
      descriptor.name,
      argumentsObject,
      "REQ-ROOT-SWAP",
    );
    assert.equal(outcome.isError, true);
    assert.equal(outcome.envelope.error_code, "WORKSPACE_DENIED");
    assert.equal(
      outcome.envelope.message,
      "the requested workspace does not match the authenticated caller",
    );
    assert.equal(swapped, true);
    assert.equal(JSON.stringify(outcome.envelope).includes(layout.workspaceRoot), false);
    assert.equal(existsSync(join(layout.pluginData, "forge")), false);
    assert.equal(statSync(layout.workspaceRoot).isDirectory(), true);
  } finally {
    try {
      if (runtime !== null) runtime.close();
    } finally {
      rmSync(layout.fixtureRoot, { recursive: true, force: true });
    }
  }
});

test("installed foundry.session.get reads existing F04 state without changing durable bytes", async () => {
  const layout = createInstalledLayout();
  let runtime = null;
  try {
    const modules = await loadInstalledModules(layout);
    const seeded = seedInstalledSession(layout, modules);
    const forgeRoot = join(layout.pluginData, "forge");
    const filesBefore = listFiles(forgeRoot);
    const hashesBefore = Object.fromEntries(
      filesBefore.map((relativePath) => [
        relativePath,
        sha256(readFileSync(join(forgeRoot, ...relativePath.split("/")))),
      ]),
    );
    writeSessionReadBinding(layout, modules);
    runtime = modules.runtimeModule.createInstalledMcpRuntime({
      pluginRoot: layout.pluginRoot,
      pluginData: layout.pluginData,
      workspaceRoot: layout.workspaceRoot,
      clock: () => GENERATED_AT,
    });

    const read = await runtime.handlerPort.call(
      "foundry.session.get",
      {
        workspace_id: WORKSPACE_ID,
        session_id: seeded.sessionId,
      },
      "REQ-INSTALLED-SESSION-UNBOUND",
    );
    assert.equal(read.isError, false);
    assert.equal(read.envelope.tool, "foundry.session.get");
    assert.equal(read.envelope.workspace_id, WORKSPACE_ID);
    assert.equal(read.envelope.read_model_state, "READY");
    assert.equal(read.envelope.data.session_id, seeded.sessionId);
    assert.equal(read.envelope.data.workspace_id, WORKSPACE_ID);
    assert.equal(read.envelope.degradation_reason, null);

    runtime.close();
    runtime = null;
    const filesAfter = listFiles(forgeRoot);
    assert.deepEqual(filesAfter, filesBefore);
    assert.deepEqual(
      Object.fromEntries(
        filesAfter.map((relativePath) => [
          relativePath,
          sha256(readFileSync(join(forgeRoot, ...relativePath.split("/")))),
        ]),
      ),
      hashesBefore,
    );
  } finally {
    try {
      if (runtime !== null) runtime.close();
    } finally {
      rmSync(layout.fixtureRoot, { recursive: true, force: true });
    }
  }
});

test("installed foundry.session.get reports UNAVAILABLE without creating absent Forge state", async () => {
  const layout = createInstalledLayout();
  let runtime = null;
  try {
    const modules = await loadInstalledModules(layout);
    writeSessionReadBinding(layout, modules);
    runtime = modules.runtimeModule.createInstalledMcpRuntime({
      pluginRoot: layout.pluginRoot,
      pluginData: layout.pluginData,
      workspaceRoot: layout.workspaceRoot,
      clock: () => GENERATED_AT,
    });

    const unavailable = await runtime.handlerPort.call(
      "foundry.session.get",
      {
        workspace_id: WORKSPACE_ID,
        session_id: "SESSION-INSTALLED-UNAVAILABLE",
      },
      "REQ-INSTALLED-SESSION-UNAVAILABLE",
    );
    assert.equal(unavailable.isError, false);
    assert.equal(unavailable.envelope.read_model_state, "UNAVAILABLE");
    assert.equal(unavailable.envelope.data, null);
    assert.equal(
      unavailable.envelope.degradation_reason,
      "the read-model provider is unavailable",
    );
    assert.equal(existsSync(join(layout.pluginData, "forge")), false);
  } finally {
    try {
      if (runtime !== null) runtime.close();
    } finally {
      rmSync(layout.fixtureRoot, { recursive: true, force: true });
    }
  }
});

test("a stale LOCAL_STDIO_READ_V1 root identity maps to WORKSPACE_DENIED", async () => {
  const layout = createInstalledLayout();
  try {
    const { runtimeModule, bindingModule, pathModule } =
      await loadInstalledModules(layout);
    writeSessionReadBinding(layout, { bindingModule, pathModule });

    replaceWorkspace(layout);
    const freshResolution = pathModule.resolvePluginPaths({
      pluginRoot: layout.pluginRoot,
      pluginData: layout.pluginData,
      workspaceRoot: layout.workspaceRoot,
    });
    const authorizationPort =
      runtimeModule.createLocalStdioRootWorkspaceAuthorizationPort({
        clock: () => GENERATED_AT,
      });
    let denied = null;
    try {
      authorizationPort.authorizeResolution(freshResolution, WORKSPACE_ID);
    } catch (error) {
      denied = error;
    }
    assert.equal(denied?.name, "MutationAdmissionError");
    assert.equal(denied?.errorCode, "WORKSPACE_DENIED");
    assert.equal(
      denied?.message,
      "the installed Forge workspace binding is denied",
    );
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("library embedding exposes no callable built-in authority mint", async () => {
  const layout = createInstalledLayout();
  try {
    const { authorityModule, profileModule } = await loadInstalledModules(layout);
    assert.equal(
      typeof authorityModule.createInstalledLocalServiceContext,
      "function",
    );
    assert.equal(
      Object.hasOwn(authorityModule, "installedLocalServiceAuthorityPort"),
      false,
    );
    assert.equal(
      Object.hasOwn(
        authorityModule,
        "createInstalledLocalServiceAuthorityPort",
      ),
      false,
    );
    assert.equal(
      Object.hasOwn(profileModule, "createLocalInstalledServiceAuthorityPort"),
      false,
    );
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("closed payload observation rejects an unlisted dist member", async () => {
  const layout = createInstalledLayout();
  try {
    writeFileSync(
      join(layout.distRoot, "unlisted-library-entry.mjs"),
      "export const unlisted = true;\n",
      "utf8",
    );
    const { runtimeObservationModule } = await loadInstalledModules(layout);
    const observation = runtimeObservationModule.observePluginPayload({
      root: layout.pluginRoot,
    });

    assert.equal(observation.status, "UNAVAILABLE");
    assert.match(
      observation.payload_manifest.message,
      /unlisted-library-entry\.mjs: unexpected file/u,
    );
    const result = spawnSync(
      process.execPath,
      [join(layout.distRoot, "cli.mjs"), "status", "--json"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
          EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
          PLUGIN_DATA: layout.pluginData,
        },
        shell: false,
        windowsHide: true,
      },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    const installedStatus = JSON.parse(result.stdout);
    assert.equal(
      installedStatus.data.mcp_authorization
        .caller_write_authority_configured,
      false,
    );
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("closed payload observation rejects symlinked dist content", async (t) => {
  const layout = createInstalledLayout();
  try {
    const outside = join(layout.fixtureRoot, "outside-library-entry.mjs");
    writeFileSync(outside, "export const outside = true;\n", "utf8");
    try {
      symlinkSync(outside, join(layout.distRoot, "linked-library-entry.mjs"));
    } catch (error) {
      if (error?.code === "EPERM" || error?.code === "EACCES") {
        t.skip("this platform does not permit creating a test symlink");
        return;
      }
      throw error;
    }

    const { runtimeObservationModule } = await loadInstalledModules(layout);
    const observation = runtimeObservationModule.observePluginPayload({
      root: layout.pluginRoot,
    });
    assert.equal(observation.status, "UNAVAILABLE");
    assert.match(
      observation.payload_manifest.message,
      /linked-library-entry\.mjs: unexpected symlink or junction/u,
    );
    assert.equal(observation.payload_manifest.message.includes(outside), false);
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});

test("an inconsistent installed route catalog leaves diagnostics importable and authority absent", async () => {
  const layout = createInstalledLayout();
  try {
    const descriptorPath = join(
      layout.distRoot,
      "plugin-host",
      "mcp",
      "write",
      "generated",
      "t02-tool-descriptors.json",
    );
    const document = JSON.parse(readFileSync(descriptorPath, "utf8"));
    const classification = document.tools.find(
      ({ name }) => name === "foundry.work.classify",
    );
    classification.annotations.capability = "mcp.write.session";
    writeFileSync(descriptorPath, `${JSON.stringify(document)}\n`, "utf8");
    writePayloadManifest(layout.distRoot);

    const { runtimeObservationModule } = await loadInstalledModules(layout);
    const observation = runtimeObservationModule.observeRuntime({
      env: {},
      root: layout.pluginRoot,
    });
    const status = runtimeObservationModule.createStatusProjection({
      observation,
      callerAuthorityConfigured: true,
    });
    const health = runtimeObservationModule.createHealthProjection({
      observation,
      callerAuthorityConfigured: true,
    });
    const mutationHealth = health.data.components.find(
      ({ component }) => component === "forge_mutation_runtime",
    );
    const result = spawnSync(
      process.execPath,
      [join(layout.distRoot, "cli.mjs"), "status", "--json"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
          EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
          PLUGIN_DATA: layout.pluginData,
        },
        shell: false,
        windowsHide: true,
      },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    const installedStatus = JSON.parse(result.stdout);

    assert.equal(
      installedStatus.data.mcp_authorization
        .caller_write_authority_configured,
      false,
    );
    assert.equal(
      installedStatus.data.mcp_authorization
        .caller_write_authority_injection_required,
      true,
    );

    assert.equal(status.data.mutation_runtime_state, "UNAVAILABLE");
    assert.equal(mutationHealth.state, "UNAVAILABLE");
    assert.match(mutationHealth.reason, /inconsistent/u);
  } finally {
    rmSync(layout.fixtureRoot, { recursive: true, force: true });
  }
});
