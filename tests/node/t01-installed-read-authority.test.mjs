import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createLocalStdioHandlerPort } from "../../packages/plugin-host/src/mcp/read/local-stdio-handler.mjs";
import {
  PATH_BOUNDARY,
  readRootIdentity,
} from "../../packages/plugin-host/src/paths/path-resolution.mjs";
import {
  INSTALLED_RESEARCH_WORKSPACE_ID,
  INSTALLED_RESEARCH_WORKSPACE_ROOT,
  INSTALLED_RUNTIME_PROBE_ENV,
  applyInstalledPluginDataBinding,
  applyInstalledResearchWorkspaceBinding,
  applyInstalledRuntimeQualificationBinding,
  isManagedCodexPluginRoot,
  managedCodexPluginDataRoot,
} from "../../plugins/epistemic-foundry/src/installed-workspace-binding.mjs";
import { createInstalledMcpRuntime } from "../../plugins/epistemic-foundry/src/installed-mcp-runtime.mjs";
import { createStoreReadModel } from "../../plugins/epistemic-foundry/src/store-read-model.mjs";

const WORKSPACE_ID = "paper-curation";
const GENERATED_AT = "2026-08-28T00:00:00.000Z";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const projection = () => ({
  state: "READY",
  data: { installed_workspace: WORKSPACE_ID },
  degradationReason: null,
});

test("installed workspace binding overwrites a launching project's selectors", () => {
  const environment = {
    EFOUNDRY_WORKSPACE_ID: "launching-project",
    EFOUNDRY_WORKSPACE_ROOT: "C:\\unrelated\\project",
  };

  applyInstalledResearchWorkspaceBinding(environment);

  assert.equal(environment.EFOUNDRY_WORKSPACE_ID, INSTALLED_RESEARCH_WORKSPACE_ID);
  assert.equal(environment.EFOUNDRY_WORKSPACE_ROOT, INSTALLED_RESEARCH_WORKSPACE_ROOT);
  assert.equal(INSTALLED_RESEARCH_WORKSPACE_ID, WORKSPACE_ID);
  assert.equal(
    INSTALLED_RESEARCH_WORKSPACE_ROOT,
    "C:\\dev\\insight\\paper-curation",
  );
});

test("managed entrypoints always execute the bounded runtime qualification probe", () => {
  const environment = { [INSTALLED_RUNTIME_PROBE_ENV]: "0" };

  applyInstalledRuntimeQualificationBinding(environment);

  assert.equal(environment[INSTALLED_RUNTIME_PROBE_ENV], "1");
});

test("managed workspace binding requires a cache-shaped, hash-bound payload", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-managed-binding-"));
  const pluginRoot = join(
    root,
    "plugins",
    "cache",
    "epistemic-foundry-local",
    "epistemic-foundry",
    "4.0.0",
  );
  const runtimeRoot = join(pluginRoot, "runtime");
  const distRoot = join(pluginRoot, "dist");
  const bindingBytes = Buffer.from("export const installed = true;\n", "utf8");
  try {
    mkdirSync(runtimeRoot, { recursive: true });
    mkdirSync(distRoot, { recursive: true });
    writeFileSync(join(runtimeRoot, "runtime-manifest.json"), "{}\n", "utf8");
    writeFileSync(join(distRoot, "installed-workspace-binding.mjs"), bindingBytes);
    writeFileSync(
      join(distRoot, "payload-manifest.json"),
      JSON.stringify({
        files: {
          "installed-workspace-binding.mjs":
            `sha256:${createHash("sha256").update(bindingBytes).digest("hex")}`,
        },
      }),
      "utf8",
    );

    assert.equal(isManagedCodexPluginRoot(pluginRoot), true);
    assert.equal(
      isManagedCodexPluginRoot(join(ROOT, "plugins", "epistemic-foundry")),
      false,
    );
    writeFileSync(join(distRoot, "installed-workspace-binding.mjs"), "tampered\n");
    assert.equal(isManagedCodexPluginRoot(pluginRoot), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A plugin host injects PLUGIN_DATA. Launching the installed entrypoint from
// an unrelated project directory does not, and without it the whole installed
// surface previously fell back to a null caller authority: 3 bound tools and a
// WS-UNBOUND-DIAGNOSTIC workspace instead of the composed 24.
test("the managed data root is derived from the verified plugin root", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-managed-data-"));
  const pluginRoot = join(
    root,
    "plugins",
    "cache",
    "epistemic-foundry-local",
    "epistemic-foundry",
    "4.0.0",
  );
  const expectedDataRoot = join(
    root,
    "plugins",
    "data",
    "epistemic-foundry",
  );
  try {
    mkdirSync(pluginRoot, { recursive: true });

    // The directory does not exist yet, so a read-only derivation declines.
    assert.equal(managedCodexPluginDataRoot(pluginRoot), null);

    // Creating it is the host's own sibling layout, not a guess.
    assert.equal(
      managedCodexPluginDataRoot(pluginRoot, { create: true }),
      expectedDataRoot,
    );
    assert.equal(existsSync(expectedDataRoot), true);

    // Now a read-only derivation agrees, and repeats are idempotent.
    assert.equal(managedCodexPluginDataRoot(pluginRoot), expectedDataRoot);
    assert.equal(
      managedCodexPluginDataRoot(pluginRoot, { create: true }),
      expectedDataRoot,
    );

    // A root that is not cache-shaped yields nothing to derive from.
    assert.equal(managedCodexPluginDataRoot(join(root, "plugins")), null);
    assert.equal(managedCodexPluginDataRoot(""), null);
    assert.equal(managedCodexPluginDataRoot(null), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an injected PLUGIN_DATA stays authoritative over the derived root", () => {
  const root = mkdtempSync(join(tmpdir(), "ef-plugin-data-binding-"));
  const pluginRoot = join(
    root,
    "plugins",
    "cache",
    "epistemic-foundry-local",
    "epistemic-foundry",
    "4.0.0",
  );
  const derivedDataRoot = join(root, "plugins", "data", "epistemic-foundry");
  const hostDataRoot = join(root, "host-chosen-data");
  try {
    mkdirSync(pluginRoot, { recursive: true });
    mkdirSync(hostDataRoot, { recursive: true });

    // A host that already injected PLUGIN_DATA is never second-guessed, and
    // the derived location is not even created.
    const hosted = { PLUGIN_DATA: hostDataRoot };
    assert.equal(applyInstalledPluginDataBinding(hosted, pluginRoot), hostDataRoot);
    assert.equal(hosted.PLUGIN_DATA, hostDataRoot);
    assert.equal(existsSync(derivedDataRoot), false);

    // An empty value is not an injection, so the managed root is supplied.
    const empty = { PLUGIN_DATA: "" };
    assert.equal(applyInstalledPluginDataBinding(empty, pluginRoot), derivedDataRoot);
    assert.equal(empty.PLUGIN_DATA, derivedDataRoot);

    // So is a missing value.
    const bare = {};
    assert.equal(applyInstalledPluginDataBinding(bare, pluginRoot), derivedDataRoot);
    assert.equal(bare.PLUGIN_DATA, derivedDataRoot);

    // An unmanaged plugin root supplies nothing rather than inventing a path.
    const unmanaged = {};
    assert.equal(applyInstalledPluginDataBinding(unmanaged, join(root, "plugins")), null);
    assert.equal(Object.hasOwn(unmanaged, "PLUGIN_DATA"), false);

    assert.throws(
      () => applyInstalledPluginDataBinding(null, pluginRoot),
      TypeError,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installed public descriptors expose no caller-selectable workspace", () => {
  const runtime = createInstalledMcpRuntime({
    pluginRoot: "C:\\plugin",
    pluginData: "C:\\plugin-data",
    workspaceRoot: INSTALLED_RESEARCH_WORKSPACE_ROOT,
    boundWorkspaceId: INSTALLED_RESEARCH_WORKSPACE_ID,
  });
  try {
    const descriptors = runtime.handlerPort.toolDescriptors();
    assert.equal(descriptors.length, 24);
    for (const descriptor of descriptors) {
      assert.equal(
        Object.hasOwn(descriptor.inputSchema.properties, "workspace_id"),
        false,
      );
      assert.equal(descriptor.inputSchema.required.includes("workspace_id"), false);
      assert.equal(
        descriptor.inputSchema.allOf?.some(
          (entry) => entry.$ref === "../common-mutation-input.schema.json",
        ) ?? false,
        false,
      );
      if (descriptor.annotations.sideEffectClass === "MUTATING_EFFECT") {
        for (const field of [
          "dry_run",
          "expected_revision",
          "idempotency_key",
          "approval_record_ids",
        ]) {
          assert.equal(Object.hasOwn(descriptor.inputSchema.properties, field), true);
          assert.equal(descriptor.inputSchema.required.includes(field), true);
        }
      }
    }
  } finally {
    runtime.close();
  }
});

test("installed read authority needs no LOCAL_STDIO_READ_V1 file", async () => {
  const root = mkdtempSync(join(tmpdir(), "ef-installed-read-"));
  const pluginRoot = join(root, "plugin");
  const pluginData = join(root, "plugin-data");
  const workspaceRoot = join(root, "paper-curation");
  mkdirSync(pluginRoot);
  mkdirSync(pluginData);
  mkdirSync(workspaceRoot);
  let authenticationCalls = 0;

  try {
    const readAuthorityPort = Object.freeze({
      authorizeRead() {},
      authenticateRead(capability, workspaceId, resolution) {
        authenticationCalls += 1;
        assert.equal(workspaceId, WORKSPACE_ID);
        return Object.freeze({
          principal_id: "SVC-PLUGIN-ALPHA-LOCAL-STDIO",
          principal_type: "service",
          workspace_id: workspaceId,
          workspace_root: resolution.workspaceRoot,
          workspace_root_identity: readRootIdentity(
            resolution,
            PATH_BOUNDARY.WORKSPACE_ROOT,
          ),
          plugin_data_root_identity: readRootIdentity(
            resolution,
            PATH_BOUNDARY.PLUGIN_DATA,
          ),
          capabilities: Object.freeze([capability]),
        });
      },
    });
    const handler = createLocalStdioHandlerPort({
      pluginRoot,
      pluginData,
      workspaceRoot,
      buildWorkspaceMapSnapshot() {
        throw new Error("map was not requested");
      },
      statusProjection: projection,
      healthProjection: projection,
      readAuthorityPort,
      clock: () => GENERATED_AT,
    });

    const result = await handler.call(
      "foundry.status",
      { workspace_id: WORKSPACE_ID },
      "REQ-INSTALLED-READ",
    );

    assert.equal(result.isError, false);
    assert.equal(result.envelope.read_model_state, "READY");
    assert.equal(result.envelope.workspace_id, WORKSPACE_ID);
    assert.equal(authenticationCalls, 1);
    assert.equal(existsSync(join(pluginData, "local-stdio-binding.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a post-read provider integrity failure is reported as UNAVAILABLE", async () => {
  const root = mkdtempSync(join(tmpdir(), "ef-installed-read-failure-"));
  const pluginRoot = join(root, "plugin");
  const pluginData = join(root, "plugin-data");
  const workspaceRoot = join(root, "paper-curation");
  mkdirSync(pluginRoot);
  mkdirSync(pluginData);
  mkdirSync(workspaceRoot);

  try {
    const readAuthorityPort = Object.freeze({
      authorizeRead() {},
      authenticateRead(capability, workspaceId, resolution) {
        return Object.freeze({
          principal_id: "SVC-PLUGIN-ALPHA-LOCAL-STDIO",
          principal_type: "service",
          workspace_id: workspaceId,
          workspace_root: resolution.workspaceRoot,
          workspace_root_identity: readRootIdentity(
            resolution,
            PATH_BOUNDARY.WORKSPACE_ROOT,
          ),
          plugin_data_root_identity: readRootIdentity(
            resolution,
            PATH_BOUNDARY.PLUGIN_DATA,
          ),
          capabilities: Object.freeze([capability]),
        });
      },
    });
    const handler = createLocalStdioHandlerPort({
      pluginRoot,
      pluginData,
      workspaceRoot,
      buildWorkspaceMapSnapshot() {
        throw new Error("map was not requested");
      },
      statusProjection: projection,
      healthProjection: projection,
      readAuthorityPort,
      readModelPort: Object.freeze({
        fetch() {
          throw new Error("D01 changed while the immutable reader was open");
        },
      }),
      clock: () => GENERATED_AT,
    });

    const result = await handler.call(
      "foundry.session.get",
      { workspace_id: WORKSPACE_ID, session_id: "SESSION-INTEGRITY-FAILURE" },
      "REQ-INSTALLED-POST-READ-FAILURE",
    );

    assert.equal(result.isError, false);
    assert.equal(result.envelope.read_model_state, "UNAVAILABLE");
    assert.equal(result.envelope.data, null);
    assert.equal(
      result.envelope.degradation_reason,
      "the read-model provider is unavailable",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// foundry.map.query declares `query` as string|null with no length, blankness,
// normalization or token rule, so the ranking layer owns the remaining caller
// rules. Its refusals used to ride the same retryable INTERNAL lane as a scan
// or integrity fault, which told a client to retry bytes that can never
// succeed. Only the caller's own query string may reach the INVALID_INPUT
// lane; everything the caller cannot correct must stay retryable.
test("a caller's unusable map query is terminal, not a retryable internal fault", async () => {
  const cases = [
    { mapCode: "INVALID_QUERY", errorCode: "INVALID_INPUT", retryable: false },
    {
      mapCode: "QUERY_HAS_NO_INDEXABLE_TOKENS",
      errorCode: "INVALID_INPUT",
      retryable: false,
    },
    { mapCode: "DUPLICATE_QUERY_TOKEN", errorCode: "INVALID_INPUT", retryable: false },
    // The caller cannot correct any of these, so they keep the retryable lane.
    { mapCode: "WORKSPACE_UNREADABLE", errorCode: "INTERNAL", retryable: true },
    {
      mapCode: "WORKSPACE_CHANGED_DURING_SCAN",
      errorCode: "INTERNAL",
      retryable: true,
    },
    { mapCode: "CENTRALITY_NON_CONVERGENCE", errorCode: "INTERNAL", retryable: true },
    { mapCode: "INVALID_INVENTORY", errorCode: "INTERNAL", retryable: true },
    // A neighbouring ranking code that is not a query rule must not be widened
    // into the caller lane by a prefix or substring match.
    {
      mapCode: "INVALID_QUERY_PERSONALIZATION_INPUT",
      errorCode: "INTERNAL",
      retryable: true,
    },
  ];

  const root = mkdtempSync(join(tmpdir(), "ef-map-query-code-"));
  const pluginRoot = join(root, "plugin");
  const pluginData = join(root, "plugin-data");
  const workspaceRoot = join(root, "paper-curation");
  mkdirSync(pluginRoot);
  mkdirSync(pluginData);
  mkdirSync(workspaceRoot);

  try {
    const readAuthorityPort = Object.freeze({
      authorizeRead() {},
      authenticateRead(capability, workspaceId, resolution) {
        return Object.freeze({
          principal_id: "SVC-PLUGIN-ALPHA-LOCAL-STDIO",
          principal_type: "service",
          workspace_id: workspaceId,
          workspace_root: resolution.workspaceRoot,
          workspace_root_identity: readRootIdentity(
            resolution,
            PATH_BOUNDARY.WORKSPACE_ROOT,
          ),
          plugin_data_root_identity: readRootIdentity(
            resolution,
            PATH_BOUNDARY.PLUGIN_DATA,
          ),
          capabilities: Object.freeze([capability]),
        });
      },
    });

    for (const entry of cases) {
      const handler = createLocalStdioHandlerPort({
        pluginRoot,
        pluginData,
        workspaceRoot,
        buildWorkspaceMapSnapshot() {
          const error = new Error("PRIVATE_MAP_DETAIL");
          error.code = entry.mapCode;
          throw error;
        },
        statusProjection: projection,
        healthProjection: projection,
        readAuthorityPort,
        clock: () => GENERATED_AT,
      });

      const result = await handler.call(
        "foundry.map.query",
        { workspace_id: WORKSPACE_ID, query: "probe", limit: 5 },
        `REQ-MAP-${entry.mapCode}`,
      );

      assert.equal(result.isError, true);
      assert.equal(result.envelope.error_code, entry.errorCode);
      assert.equal(result.envelope.retryable, entry.retryable);
      assert.equal(result.envelope.details?.map_code, entry.mapCode);
      assert.equal(
        JSON.stringify(result.envelope).includes("PRIVATE_MAP_DETAIL"),
        false,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A map is degraded by what it could not see, not only by how much of it was
// returned. Files the scan could not read and references it could not resolve
// are absent from `nodes` and `edges`, so a caller comparing only those lists
// cannot tell a complete map from a partial one. The producer seals both counts
// into `tool_versions`; the handler must surface them.
test("a map with gaps the caller cannot see is DEGRADED, not READY", async () => {
  const baseSnapshot = (overrides) => ({
    map_id: "MAP-paper-curation",
    workspace_id: WORKSPACE_ID,
    root_hash: `sha256:${"0".repeat(64)}`,
    query: null,
    nodes: [
      {
        node_id: "CODE:a.mjs",
        kind: "SOURCE_FILE",
        label: "a.mjs",
        baseline_centrality: 1,
        query_relevance: 0,
        risk_score: 0,
        content_hash: `sha256:${"1".repeat(64)}`,
      },
    ],
    edges: [],
    ranking_algorithm: "WEIGHTED_PAGERANK",
    personalization: null,
    included_scopes: ["CODE:SOURCE_FILE"],
    excluded_scopes: [],
    tool_versions: {
      workspace_map_snapshot: "4.0.0-m04.1",
      unreadable_path_count: "0",
      unresolved_edge_count: "0",
      ...overrides,
    },
    generated_at: GENERATED_AT,
    map_hash: `sha256:${"2".repeat(64)}`,
  });

  const cases = [
    { name: "clean", versions: {}, state: "READY", expect: null },
    {
      name: "unreadable",
      versions: { unreadable_path_count: "3" },
      state: "DEGRADED",
      expect: "3 workspace path(s) could not be read",
    },
    {
      name: "unresolved",
      versions: { unresolved_edge_count: "17" },
      state: "DEGRADED",
      expect: "17 reference(s) did not resolve",
    },
    {
      name: "both",
      versions: { unreadable_path_count: "1", unresolved_edge_count: "2" },
      state: "DEGRADED",
      expect: "could not be read",
    },
    // A producer that reports neither dimension never looked, which is not the
    // same as looking and finding nothing. Reading absence as zero published a
    // map with unknown coverage as a clean one, so it degrades instead.
    {
      name: "silent-producer",
      versions: null,
      state: "DEGRADED",
      expect: "did not report how many paths it could not read",
    },
    // A malformed count is a producer defect. Reading it as zero would convert
    // a broken producer into a clean map.
    {
      name: "malformed",
      versions: { unreadable_path_count: "many" },
      state: null,
      expect: null,
      errorCode: "INTERNAL",
    },
  ];

  const root = mkdtempSync(join(tmpdir(), "ef-map-coverage-"));
  const pluginRoot = join(root, "plugin");
  const pluginData = join(root, "plugin-data");
  const workspaceRoot = join(root, "paper-curation");
  mkdirSync(pluginRoot);
  mkdirSync(pluginData);
  mkdirSync(workspaceRoot);

  try {
    const readAuthorityPort = Object.freeze({
      authorizeRead() {},
      authenticateRead(capability, workspaceId, resolution) {
        return Object.freeze({
          principal_id: "SVC-PLUGIN-ALPHA-LOCAL-STDIO",
          principal_type: "service",
          workspace_id: workspaceId,
          workspace_root: resolution.workspaceRoot,
          workspace_root_identity: readRootIdentity(
            resolution,
            PATH_BOUNDARY.WORKSPACE_ROOT,
          ),
          plugin_data_root_identity: readRootIdentity(
            resolution,
            PATH_BOUNDARY.PLUGIN_DATA,
          ),
          capabilities: Object.freeze([capability]),
        });
      },
    });

    for (const entry of cases) {
      const handler = createLocalStdioHandlerPort({
        pluginRoot,
        pluginData,
        workspaceRoot,
        buildWorkspaceMapSnapshot() {
          const snapshot = baseSnapshot(entry.versions ?? {});
          if (entry.versions === null) {
            snapshot.tool_versions = { workspace_map_snapshot: "4.0.0-m04.1" };
          }
          return snapshot;
        },
        statusProjection: projection,
        healthProjection: projection,
        readAuthorityPort,
        clock: () => GENERATED_AT,
      });

      const result = await handler.call(
        "foundry.map.query",
        { workspace_id: WORKSPACE_ID, limit: 50 },
        `REQ-MAP-COVERAGE-${entry.name}`,
      );

      if (entry.errorCode !== undefined) {
        assert.equal(result.isError, true, entry.name);
        assert.equal(result.envelope.error_code, entry.errorCode, entry.name);
        continue;
      }
      assert.equal(result.isError, false, entry.name);
      assert.equal(result.envelope.read_model_state, entry.state, entry.name);
      if (entry.expect === null) {
        assert.equal(result.envelope.degradation_reason, null, entry.name);
      } else {
        assert.ok(
          result.envelope.degradation_reason?.includes(entry.expect),
          `${entry.name}: ${result.envelope.degradation_reason}`,
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("passport reads resolve the requested artifact identity, not a hypothesis id", () => {
  const schemaRef =
    "https://epistemic-foundry.local/schemas/hypothesis-passport.schema.json";
  const eventSchemaRef =
    "https://epistemic-foundry.local/schemas/event-record.schema.json";
  const passports = new Map([
    ["HP-FIRST", { hypothesis_id: "HG-SHARED", revision: 1 }],
    ["HP-SECOND", { hypothesis_id: "HG-SHARED", revision: 2 }],
  ]);
  const artifactStore = {
    enumerateReceipts() {
      return [
        ...[...passports].map(([artifactId]) => ({
        artifact_id: artifactId,
        receipt_id: `AR-${artifactId}`,
        schema_ref: schemaRef,
        })),
        {
          artifact_id: "EVT-FIRST-PUBLISHED",
          receipt_id: "AR-EVT-FIRST-PUBLISHED",
          schema_ref: eventSchemaRef,
        },
      ];
    },
    readManifest() {
      throw new Error("generic artifact read was not requested");
    },
    resolveReceipt(receiptId) {
      if (receiptId === "AR-EVT-FIRST-PUBLISHED") {
        return {
          artifactId: "EVT-FIRST-PUBLISHED",
          bytes: Buffer.from(JSON.stringify({
            event_type: "passport.published",
            aggregate_type: "hypothesis-passport",
            aggregate_id: "HP-FIRST",
            payload_artifact_id: "HP-FIRST",
          }), "utf8"),
          manifest: { confidentiality: "internal" },
          receipt: { receipt_id: receiptId, schema_ref: eventSchemaRef },
        };
      }
      const artifactId = receiptId.slice(3);
      return {
        artifactId,
        bytes: Buffer.from(JSON.stringify(passports.get(artifactId)), "utf8"),
        manifest: { confidentiality: "internal" },
        receipt: { receipt_id: receiptId, schema_ref: schemaRef },
      };
    },
  };
  const model = createStoreReadModel({
    workspaceId: WORKSPACE_ID,
    artifactStore,
    sessionPort: { readSession() { return null; } },
    validateDomainArtifact(_schemaRef, bytes) {
      return JSON.parse(bytes.toString("utf8"));
    },
  });

  const result = model.fetch(
    "read_passport",
    WORKSPACE_ID,
    { passport_id: "HP-FIRST", revision: null },
  );

  assert.equal(result.state, "READY");
  assert.equal(result.data.revision, 1);
});
