// codex_lifecycle_port_test / conformance tests for the private X01 lifecycle
// port. The fake host keeps saga outcomes deterministic; separate cases bind
// the production command port to the exact Codex lifecycle capability contract.

import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  PLUGIN_LIFECYCLE_FAILURE,
  PLUGIN_LIFECYCLE_STATUS,
  createCodexPluginLifecyclePort,
} from "./plugin-lifecycle.mjs";
import { qualifyComposition } from "./plugin-lifecycle/contracts.mjs";
import {
  LIMITS,
  PRIVATE_ROOT_GUARANTEE,
  hashJson,
} from "./plugin-lifecycle/core.mjs";
import { createCodexCliCommandPort } from "./plugin-lifecycle/host.mjs";
import {
  PRODUCTION_SNAPSHOT_METADATA_CLASSES,
  createProductionDataSnapshotPort,
  createProductionPrivateRootPort,
} from "./plugin-lifecycle/production.mjs";
import {
  copyExactTree,
  durableFsyncDirectory,
  inspectTree,
  removeOwnedTree,
} from "./plugin-lifecycle/tree.mjs";

const PLUGIN_NAME = "epistemic-foundry";
const ORIGINAL_SELECTOR = `${PLUGIN_NAME}@original`;
const ORIGINAL_DATA = "authoritative plugin data\n";

function withChangedDirectoryIdentity(stat) {
  return new Proxy(stat, {
    get(target, property) {
      if (property === "ino") return target.ino + 1n;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function capabilityProbeOutput(overrides = {}) {
  return `${JSON.stringify({
    schemaVersion: 1,
    conditionalMutationCapabilityId: "codex.plugin-lifecycle.conditional-mutation.v1",
    treeHashAlgorithm: "PLUGIN_LIFECYCLE_V3_TREE",
    ...overrides,
  }, null, 2)}\n`;
}

test("codex_lifecycle_port_test: Node and Codex share the exact tree-hash golden vector", (t) => {
  const fixture = JSON.parse(
    readFileSync(
      new URL(
        "./plugin-lifecycle/fixtures/plugin_lifecycle_v3_tree_golden.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal(fixture.schemaVersion, 1);
  assert.equal(fixture.treeHashAlgorithm, "PLUGIN_LIFECYCLE_V3_TREE");
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "ef-x01-tree-golden-")),
  );
  t.after(() => {
    for (const file of fixture.files) {
      const target = path.join(root, ...file.path.split("/"));
      if (existsSync(target)) chmodSync(target, 0o666);
    }
    rmSync(root, { recursive: true, force: true });
  });
  for (const directory of fixture.directories) {
    const target = path.join(root, ...directory.path.split("/"));
    mkdirSync(target, { recursive: true });
    chmodSync(
      target,
      process.platform === "win32"
        ? directory.windowsMode
        : directory.unixMode,
    );
  }
  for (const file of fixture.files) {
    const target = path.join(root, ...file.path.split("/"));
    writeFileSync(target, Buffer.from(file.bytes));
    chmodSync(target, file.mode);
  }
  const observed = inspectTree(root);
  assert.equal(
    observed.tree_hash,
    process.platform === "win32"
      ? fixture.expectedTreeHash.windows
      : fixture.expectedTreeHash.unix,
  );
});

test("codex_lifecycle_port_test: directory durability rejects path replacement after flush", (t) => {
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "ef-x01-directory-fsync-")),
  );
  const target = path.join(root, "published");
  mkdirSync(target);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const originalFsyncSync = fs.fsyncSync;
  const originalLstatSync = fs.lstatSync;
  let flushed = false;
  fs.fsyncSync = (descriptor) => {
    originalFsyncSync(descriptor);
    flushed = true;
  };
  fs.lstatSync = (candidate, options) => {
    const stat = originalLstatSync(candidate, options);
    return flushed && path.resolve(String(candidate)) === target
      ? withChangedDirectoryIdentity(stat)
      : stat;
  };
  try {
    assert.throws(
      () => durableFsyncDirectory(target),
      (error) => error?.code === PLUGIN_LIFECYCLE_FAILURE.PACKAGE_DRIFT,
    );
  } finally {
    fs.fsyncSync = originalFsyncSync;
    fs.lstatSync = originalLstatSync;
  }
});

test("codex_lifecycle_port_test: directory open failure preserves concurrent path drift", (t) => {
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "ef-x01-directory-open-")),
  );
  const target = path.join(root, "published");
  mkdirSync(target);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const originalLstatSync = fs.lstatSync;
  const originalOpenSync = fs.openSync;
  let openFailed = false;
  fs.openSync = (candidate, ...args) => {
    if (path.resolve(String(candidate)) === target) {
      openFailed = true;
      const error = new Error("synthetic directory open failure after path drift");
      error.code = "EPERM";
      throw error;
    }
    return originalOpenSync(candidate, ...args);
  };
  fs.lstatSync = (candidate, options) => {
    const stat = originalLstatSync(candidate, options);
    return openFailed && path.resolve(String(candidate)) === target
      ? withChangedDirectoryIdentity(stat)
      : stat;
  };
  try {
    assert.throws(
      () => durableFsyncDirectory(target),
      (error) => error?.code === PLUGIN_LIFECYCLE_FAILURE.PACKAGE_DRIFT,
    );
  } finally {
    fs.openSync = originalOpenSync;
    fs.lstatSync = originalLstatSync;
  }
});

test("codex_lifecycle_port_test: production cleanup requires exclusive descendant integrity", (t) => {
  const lifecycleRoot = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "ef-x01-private-root-")),
  );
  t.after(() => rmSync(lifecycleRoot, { recursive: true, force: true }));
  const authorityCalls = [];
  const port = createProductionPrivateRootPort({
    lifecycleRoot,
    directoryAuthority(input) {
      authorityCalls.push(input);
      return {
        path: input.path,
        purpose: input.purpose,
        owner_only: true,
        exclusive_descendant_integrity: true,
      };
    },
  });

  const qualified = port.qualify({
    lifecycle_root: lifecycleRoot,
    roots_hash: "sha256:fixture-private-roots",
    required_guarantee: PRIVATE_ROOT_GUARANTEE,
  });

  assert.equal(qualified.status, "PROTECTED_LOCAL");
  assert.equal(authorityCalls.length, 1);
  assert.equal(authorityCalls[0].required_guarantee, PRIVATE_ROOT_GUARANTEE);
  assert.throws(
    () => createProductionPrivateRootPort({
      lifecycleRoot,
      directoryAuthority(input) {
        return {
          path: input.path,
          purpose: input.purpose,
          owner_only: true,
        };
      },
    }).qualify({
      lifecycle_root: lifecycleRoot,
      roots_hash: "sha256:fixture-private-roots",
      required_guarantee: PRIVATE_ROOT_GUARANTEE,
    }),
    (error) => error.code === PLUGIN_LIFECYCLE_FAILURE.HOST_UNSUPPORTED,
  );
});

test("codex_lifecycle_port_test: production snapshot restore and disposal remove read-only copies", (t) => {
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "ef-x01-production-snapshot-")),
  );
  t.after(() => {
    if (existsSync(root)) removeOwnedTree(root, path.dirname(root));
  });
  const pluginDataRoot = path.join(root, "plugin-data");
  const snapshotRoot = path.join(root, "snapshots");
  mkdirSync(pluginDataRoot, { mode: 0o700 });
  mkdirSync(snapshotRoot, { mode: 0o700 });
  chmodSync(pluginDataRoot, 0o700);
  chmodSync(snapshotRoot, 0o700);
  const stateFile = path.join(pluginDataRoot, "readonly-state.bin");
  writeFileSync(stateFile, Buffer.from([0, 1, 255]));
  chmodSync(stateFile, 0o444);

  const port = createProductionDataSnapshotPort({
    pluginDataRoot,
    snapshotRoot,
    directoryAuthority(input) {
      return {
        path: input.path,
        purpose: input.purpose,
        owner_only: true,
        exclusive_descendant_integrity: true,
      };
    },
    snapshotMetadataProbe(input) {
      return {
        metadata_scope: input.metadata_scope,
        applicable_metadata_classes: [...PRODUCTION_SNAPSHOT_METADATA_CLASSES],
      };
    },
  });
  const qualification = port.qualify({
    plugin_data_root: pluginDataRoot,
    required_guarantee: "FULL_PACKAGE_AND_PLUGIN_DATA_FILESYSTEM_BYTE_METADATA_SNAPSHOT",
    max_entries: LIMITS.maxEntries,
    max_total_bytes: LIMITS.maxTreeBytes,
    max_file_bytes: LIMITS.maxFileBytes,
  });
  const operationId = "OP-X01-readonly-snapshot";
  const ownerEpoch = "epoch-X01-readonly-snapshot";
  const effectId = "eff_00000000-0000-4000-8000-000000000001";
  const lease = {
    state: "QUIESCED",
    operation_id: operationId,
    owner_epoch: ownerEpoch,
    plugin_data_root: pluginDataRoot,
    lease_id: "lease-X01-readonly-snapshot",
    ownership_token: "owner-X01-readonly-snapshot",
    expires_at: "2099-01-01T00:00:00Z",
  };
  const common = {
    plugin_data_root: pluginDataRoot,
    capability_id: port.capability_id,
    operation_id: operationId,
    owner_epoch: ownerEpoch,
    effect_id: effectId,
    lease,
  };
  const captured = port.capture({
    ...common,
    max_entries: qualification.max_entries,
    max_total_bytes: qualification.max_total_bytes,
    max_file_bytes: qualification.max_file_bytes,
    metadata_scope: qualification.metadata_scope,
    applicable_metadata_classes: qualification.applicable_metadata_classes,
    captured_metadata_classes: qualification.captured_metadata_classes,
    unrepresented_metadata_classes: qualification.unrepresented_metadata_classes,
  });
  assert.equal(captured.status, "CAPTURED");

  chmodSync(stateFile, 0o666);
  writeFileSync(stateFile, Buffer.from([9, 8, 7]));
  chmodSync(stateFile, 0o444);
  const compared = port.compare({
    ...common,
    external_snapshot_id: captured.external_snapshot_id,
    snapshot_hash: captured.snapshot_hash,
  });
  assert.equal(compared.status, "DIFF");
  const restored = port.restore({
    ...common,
    external_snapshot_id: captured.external_snapshot_id,
    snapshot_hash: captured.snapshot_hash,
    expected_current_token: compared.current_token,
  });
  assert.equal(restored.status, "RESTORED");
  assert.deepEqual(readFileSync(stateFile), Buffer.from([0, 1, 255]));

  const disposed = port.dispose({
    ...common,
    external_snapshot_id: captured.external_snapshot_id,
    snapshot_hash: captured.snapshot_hash,
  });
  assert.equal(disposed.status, "DISPOSED");
  assert.equal(existsSync(path.join(snapshotRoot, captured.external_snapshot_id)), false);
});

test("codex_lifecycle_port_test: production command port negotiates and binds paired guards", () => {
  const calls = [];
  const spawn = (executable, args, options) => {
    calls.push({ executable, args: [...args], options });
    if (calls.length === 1) {
      return { status: 0, signal: null, stdout: capabilityProbeOutput(), stderr: "" };
    }
    return { status: 0, signal: null, stdout: "{}\n", stderr: "" };
  };
  const input = {
    executable: "/opt/codex/bin/codex",
    cwd: "/tmp/empty",
    env: Object.freeze({ CODEX_HOME: "/tmp/codex-home", PLUGIN_DATA: "/tmp/plugin-data" }),
    timeoutMs: 1_000,
    maxOutputBytes: 64 * 1024,
  };
  const port = createCodexCliCommandPort(input, spawn);
  assert.equal(calls.length, 0);
  assert.equal(
    port.conditional_mutation_capability_id,
    "codex.plugin-lifecycle.conditional-mutation.v1",
  );
  assert.equal(calls.length, 1);
  assert.equal(
    port.conditional_mutation_capability_id,
    "codex.plugin-lifecycle.conditional-mutation.v1",
  );
  assert.equal(calls.length, 1);
  port({
    ...input,
    args: ["plugin", "remove", ORIGINAL_SELECTOR, "--json"],
    conditionalMutation: {
      capability_id: "codex.plugin-lifecycle.conditional-mutation.v1",
      kind: "PLUGIN_REMOVE",
      identity: ORIGINAL_SELECTOR,
      expected_root: "/tmp/codex-home/plugins/cache/original/epistemic-foundry/1.0.0",
      expected_tree_hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
  });
  assert.deepEqual(calls.map(({ args }) => args), [
    ["plugin", "lifecycle-capabilities", "--json"],
    [
      "plugin",
      "remove",
      ORIGINAL_SELECTOR,
      "--expected-root",
      "/tmp/codex-home/plugins/cache/original/epistemic-foundry/1.0.0",
      "--expected-tree-hash",
      "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "--json",
    ],
  ]);
});

test("codex_lifecycle_port_test: production command port pins its probed process binding", () => {
  const calls = [];
  const spawn = (executable, args, options) => {
    calls.push({ executable, args: [...args], options });
    return { status: 0, signal: null, stdout: "codex-cli 0.149.0\n", stderr: "" };
  };
  const input = {
    executable: "/opt/codex/bin/codex",
    cwd: "/tmp/empty",
    env: Object.freeze({ CODEX_HOME: "/tmp/codex-home", PLUGIN_DATA: "/tmp/plugin-data" }),
    timeoutMs: 1_000,
    maxOutputBytes: 64 * 1024,
  };
  const port = createCodexCliCommandPort(input, spawn);

  assert.throws(
    () => port({ ...input, executable: "/tmp/untrusted-codex", args: ["--version"] }),
    (error) => error?.code === PLUGIN_LIFECYCLE_FAILURE.HOST_UNSUPPORTED,
  );
  assert.equal(calls.length, 0);
});

test("codex_lifecycle_port_test: production command port refuses every guardless removal form", () => {
  const calls = [];
  const spawn = (executable, args, options) => {
    calls.push({ executable, args: [...args], options });
    return { status: 0, signal: null, stdout: capabilityProbeOutput(), stderr: "" };
  };
  const input = {
    executable: "/opt/codex/bin/codex",
    cwd: "/tmp/empty",
    env: Object.freeze({ CODEX_HOME: "/tmp/codex-home", PLUGIN_DATA: "/tmp/plugin-data" }),
    timeoutMs: 1_000,
    maxOutputBytes: 64 * 1024,
  };
  const port = createCodexCliCommandPort(input, spawn);
  const guardedRoot = "/tmp/codex-home/plugins/cache/original/epistemic-foundry/1.0.0";
  const guardedHash = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  for (const args of [
    ["plugin", "remove", ORIGINAL_SELECTOR, "--json"],
    ["plugin", "remove", ORIGINAL_SELECTOR],
    ["-c", "x=1", "plugin", "remove", ORIGINAL_SELECTOR, "--json"],
    [
      "plugin",
      "remove",
      ORIGINAL_SELECTOR,
      "--expected-root",
      guardedRoot,
      "--expected-tree-hash",
      guardedHash,
      "--json",
    ],
    ["plugin", "marketplace", "remove", "original", "--json"],
    ["plugin", "marketplace", "remove", "original"],
    [
      "--strict-config",
      "plugin",
      "marketplace",
      "remove",
      "original",
      "--json",
    ],
    [
      "plugin",
      "marketplace",
      "remove",
      "original",
      "--expected-root",
      guardedRoot,
      "--expected-tree-hash",
      guardedHash,
      "--json",
    ],
  ]) {
    assert.throws(
      () => port({ ...input, args }),
      (error) => error?.code === PLUGIN_LIFECYCLE_FAILURE.HOST_UNSUPPORTED,
    );
  }
  assert.equal(calls.length, 0);
});

test("codex_lifecycle_port_test: incomplete snapshot composition fails before command capability inspection", () => {
  let capabilityReads = 0;
  const lifecycleRoot = path.resolve("test-lifecycle-root");
  const pluginDataRoot = path.resolve("test-plugin-data");
  const codexHome = path.resolve("test-codex-home");
  const cwd = path.resolve("test-cwd");
  const privateRootPort = {
    capability_id: "x01-test-private-root-v1",
    qualify(input) {
      return withReceipt("PLUGIN_LIFECYCLE_V3_PRIVATE_ROOT_RECEIPT", {
        status: "PROTECTED_LOCAL",
        lifecycle_root: input.lifecycle_root,
        roots_hash: input.roots_hash,
        capability_id: this.capability_id,
      });
    },
    revalidate() {},
  };
  const dataSnapshotPort = {
    capability_id: "x01-test-incomplete-snapshot-v1",
    qualify(input) {
      return withReceipt("PLUGIN_LIFECYCLE_V3_DATA_CAPABILITY_RECEIPT", {
        status: "FULL_FILESYSTEM_SNAPSHOT",
        plugin_data_root: input.plugin_data_root,
        capability_id: this.capability_id,
        max_entries: input.max_entries,
        max_total_bytes: input.max_total_bytes,
        max_file_bytes: input.max_file_bytes,
        metadata_scope: "PACKAGE_AND_PLUGIN_DATA_ROOTS",
        applicable_metadata_classes: ["entry_type", "mode", "path"],
        captured_metadata_classes: ["entry_type", "mode", "path"],
        unrepresented_metadata_classes: [],
      });
    },
    compare() {},
    restore() {},
    reconcile() {},
    dispose() {},
  };
  const quiescencePort = {
    capability_id: "x01-test-quiescence-v1",
    acquire() {},
    revalidate() {},
    renew() {},
    recover() {},
    release() {},
    reconcile() {},
  };
  const commandPort = () => {
    throw new Error("the incomplete local composition must not invoke the command port");
  };
  Object.defineProperty(commandPort, "conditional_mutation_capability_id", {
    get() {
      capabilityReads += 1;
      return "codex.plugin-lifecycle.conditional-mutation.v1";
    },
  });

  assert.throws(
    () => qualifyComposition({
      executable: {
        path: path.resolve("codex"),
        content_hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        signature: "test-codex-signature",
      },
      lifecycleRoot,
      pluginDataRoot,
      cwd,
      cwdIdentity: "test-cwd-identity",
      env: { CODEX_HOME: codexHome, PLUGIN_DATA: pluginDataRoot },
      envRoots: {},
      codexHome,
      codexHomeIdentity: "test-codex-home-identity",
      commandPort,
      commandPortInjected: false,
      quiescencePort,
      migrationPort: null,
      trustPort: null,
      verificationPort: null,
      privateRootPort,
      dataSnapshotPort,
    }),
    (error) => error?.code === PLUGIN_LIFECYCLE_FAILURE.HOST_UNSUPPORTED,
  );
  assert.equal(capabilityReads, 0);
});

test("codex_lifecycle_port_test: irrelevant guard fails before command capability inspection", () => {
  const calls = [];
  const spawn = (executable, args, options) => {
    calls.push({ executable, args: [...args], options });
    return { status: 0, signal: null, stdout: capabilityProbeOutput(), stderr: "" };
  };
  const input = {
    executable: "/opt/codex/bin/codex",
    cwd: "/tmp/empty",
    env: Object.freeze({ CODEX_HOME: "/tmp/codex-home", PLUGIN_DATA: "/tmp/plugin-data" }),
    timeoutMs: 1_000,
    maxOutputBytes: 64 * 1024,
  };
  const port = createCodexCliCommandPort(input, spawn);

  assert.throws(
    () => port({
      ...input,
      args: ["plugin", "list", "--json"],
      conditionalMutation: {
        capability_id: "codex.plugin-lifecycle.conditional-mutation.v1",
        kind: "PLUGIN_REMOVE",
        identity: ORIGINAL_SELECTOR,
        expected_root: "/tmp/codex-home/plugins/cache/original/epistemic-foundry/1.0.0",
        expected_tree_hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
    }),
    (error) => error?.code === PLUGIN_LIFECYCLE_FAILURE.INVALID_INPUT,
  );
  assert.equal(calls.length, 0);
});

test("codex_lifecycle_port_test: malformed capability output cannot authorize a destructive call", () => {
  const calls = [];
  const spawn = (executable, args, options) => {
    calls.push({ executable, args: [...args], options });
    return {
      status: 0,
      signal: null,
      stdout: capabilityProbeOutput({ treeHashAlgorithm: "UNKNOWN_TREE" }),
      stderr: "",
    };
  };
  const input = {
    executable: "/opt/codex/bin/codex",
    cwd: "/tmp/empty",
    env: Object.freeze({ CODEX_HOME: "/tmp/codex-home", PLUGIN_DATA: "/tmp/plugin-data" }),
    timeoutMs: 1_000,
    maxOutputBytes: 64 * 1024,
  };
  const port = createCodexCliCommandPort(input, spawn);
  assert.equal(port.conditional_mutation_capability_id, null);
  assert.throws(
    () => port({
      ...input,
      args: ["plugin", "remove", ORIGINAL_SELECTOR, "--json"],
      conditionalMutation: {
        capability_id: "codex.plugin-lifecycle.conditional-mutation.v1",
        kind: "PLUGIN_REMOVE",
        identity: ORIGINAL_SELECTOR,
        expected_root: "/tmp/codex-home/plugins/cache/original/epistemic-foundry/1.0.0",
        expected_tree_hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
    }),
    (error) => error?.code === PLUGIN_LIFECYCLE_FAILURE.HOST_UNSUPPORTED,
  );
  assert.equal(calls.length, 1);
});

test("codex_lifecycle_port_test: duplicate capability keys cannot authorize a destructive call", () => {
  const calls = [];
  const spawn = (executable, args, options) => {
    calls.push({ executable, args: [...args], options });
    return {
      status: 0,
      signal: null,
      stdout:
        '{"schemaVersion":0,"schemaVersion":1,' +
        '"conditionalMutationCapabilityId":' +
        '"codex.plugin-lifecycle.conditional-mutation.v1",' +
        '"treeHashAlgorithm":"PLUGIN_LIFECYCLE_V3_TREE"}\n',
      stderr: "",
    };
  };
  const input = {
    executable: "/opt/codex/bin/codex",
    cwd: "/tmp/empty",
    env: Object.freeze({ CODEX_HOME: "/tmp/codex-home", PLUGIN_DATA: "/tmp/plugin-data" }),
    timeoutMs: 1_000,
    maxOutputBytes: 64 * 1024,
  };
  const port = createCodexCliCommandPort(input, spawn);
  assert.equal(port.conditional_mutation_capability_id, null);
  assert.throws(
    () => port({
      ...input,
      args: ["plugin", "remove", ORIGINAL_SELECTOR, "--json"],
      conditionalMutation: {
        capability_id: "codex.plugin-lifecycle.conditional-mutation.v1",
        kind: "PLUGIN_REMOVE",
        identity: ORIGINAL_SELECTOR,
        expected_root: "/tmp/codex-home/plugins/cache/original/epistemic-foundry/1.0.0",
        expected_tree_hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
    }),
    (error) => error?.code === PLUGIN_LIFECYCLE_FAILURE.HOST_UNSUPPORTED,
  );
  assert.equal(calls.length, 1);
});

function withReceipt(domain, preimage) {
  return { ...preimage, receipt_hash: hashJson(domain, preimage) };
}

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function createPackage(root, version, payload) {
  mkdirSync(path.join(root, ".codex-plugin"), { recursive: true });
  writeJson(path.join(root, ".codex-plugin", "plugin.json"), {
    name: PLUGIN_NAME,
    version,
  });
  writeFileSync(path.join(root, "payload.txt"), `${payload}\n`, "utf8");
}

function createOriginalMarketplace(root) {
  const packageRoot = path.join(root, "plugins", PLUGIN_NAME);
  createPackage(packageRoot, "1.0.0", "previous package");
  writeJson(path.join(root, ".agents", "plugins", "marketplace.json"), {
    name: "original",
    plugins: [
      {
        name: PLUGIN_NAME,
        source: { source: "local", path: `./plugins/${PLUGIN_NAME}` },
      },
    ],
  });
  return packageRoot;
}

function createPrivateRootPort() {
  const capabilityId = "x01-test-private-root-v1";
  return {
    capability_id: capabilityId,
    qualify(input) {
      mkdirSync(input.lifecycle_root, { recursive: true, mode: 0o700 });
      const preimage = {
        status: "PROTECTED_LOCAL",
        lifecycle_root: input.lifecycle_root,
        roots_hash: input.roots_hash,
        capability_id: capabilityId,
      };
      return withReceipt("PLUGIN_LIFECYCLE_V3_PRIVATE_ROOT_RECEIPT", preimage);
    },
    revalidate(input) {
      assert.equal(existsSync(input.lifecycle_root), true);
      const preimage = {
        status: "PROTECTED_LOCAL",
        lifecycle_root: input.lifecycle_root,
        roots_hash: input.roots_hash,
        capability_id: capabilityId,
        owner_epoch: input.owner_epoch,
      };
      return withReceipt("PLUGIN_LIFECYCLE_V3_PRIVATE_ROOT_REVALIDATION", preimage);
    },
  };
}

function createDataSnapshotPort(pluginDataRoot, providerRoot) {
  const capabilityId = "x01-test-data-snapshot-v1";
  const snapshots = new Map();
  const effects = new Map();
  const observations = { compareStatuses: [], restoreCount: 0 };

  const currentIdentity = () => inspectTree(pluginDataRoot);
  const captureReceipt = (input, record, status = "CAPTURED") => {
    const applied = status === "CAPTURED";
    const preimage = {
      status,
      operation_id: input.operation_id,
      owner_epoch: input.owner_epoch,
      effect_id: input.effect_id,
      phase: "CAPTURE",
      snapshot_hash: applied ? record.identity.tree_hash : null,
      capability_id: capabilityId,
      external_snapshot_id: applied ? record.externalId : null,
      lease_id: input.lease.lease_id,
      current_token: applied ? record.identity.tree_hash : null,
      entry_count: applied ? record.identity.entry_count : 0,
      file_count: applied ? record.identity.file_count : 0,
      byte_size: applied ? record.identity.byte_size : 0,
      metadata_scope: "PACKAGE_AND_PLUGIN_DATA_ROOTS",
      applicable_metadata_classes: ["entry_type", "mode", "path"],
      captured_metadata_classes: ["entry_type", "mode", "path"],
      unrepresented_metadata_classes: [],
    };
    return withReceipt("PLUGIN_LIFECYCLE_V3_DATA_SNAPSHOT_CAPTURE_RECEIPT", preimage);
  };
  const mutationReceipt = (input, phase, status) => {
    const preimage = {
      status,
      operation_id: input.operation_id,
      owner_epoch: input.owner_epoch,
      effect_id: input.effect_id,
      phase,
      snapshot_hash: input.snapshot_hash,
      capability_id: capabilityId,
      external_snapshot_id: input.external_snapshot_id,
      lease_id: input.lease.lease_id,
      current_token: phase === "RESTORE" ? input.expected_current_token : null,
    };
    return withReceipt("PLUGIN_LIFECYCLE_V3_DATA_SNAPSHOT_RECEIPT", preimage);
  };

  return {
    capability_id: capabilityId,
    qualify(input) {
      const preimage = {
        status: "FULL_FILESYSTEM_SNAPSHOT",
        plugin_data_root: input.plugin_data_root,
        capability_id: capabilityId,
        max_entries: input.max_entries,
        max_total_bytes: input.max_total_bytes,
        max_file_bytes: input.max_file_bytes,
        metadata_scope: "PACKAGE_AND_PLUGIN_DATA_ROOTS",
        applicable_metadata_classes: ["entry_type", "mode", "path"],
        captured_metadata_classes: ["entry_type", "mode", "path"],
        unrepresented_metadata_classes: [],
      };
      return withReceipt("PLUGIN_LIFECYCLE_V3_DATA_CAPABILITY_RECEIPT", preimage);
    },
    capture(input) {
      const externalId = `snapshot-${input.effect_id}`;
      let record = snapshots.get(externalId);
      if (record === undefined) {
        const identity = currentIdentity();
        const root = path.join(providerRoot, input.effect_id);
        copyExactTree(pluginDataRoot, root, identity);
        record = { externalId, identity, root };
        snapshots.set(externalId, record);
      }
      const receipt = captureReceipt(input, record);
      effects.set(input.effect_id, { phase: "CAPTURE", record });
      return receipt;
    },
    compare(input) {
      const record = snapshots.get(input.external_snapshot_id);
      assert.ok(record, "the provider snapshot must exist");
      const current = currentIdentity();
      const preimage = {
        status: current.tree_hash === record.identity.tree_hash ? "MATCH" : "DIFF",
        operation_id: input.operation_id,
        owner_epoch: input.owner_epoch,
        effect_id: input.effect_id,
        snapshot_hash: record.identity.tree_hash,
        capability_id: capabilityId,
        external_snapshot_id: record.externalId,
        current_token: current.tree_hash,
      };
      observations.compareStatuses.push(preimage.status);
      return withReceipt("PLUGIN_LIFECYCLE_V3_DATA_COMPARE_RECEIPT", preimage);
    },
    restore(input) {
      const record = snapshots.get(input.external_snapshot_id);
      assert.ok(record, "the restored provider snapshot must exist");
      assert.equal(currentIdentity().tree_hash, input.expected_current_token);
      rmSync(pluginDataRoot, { recursive: true, force: false });
      copyExactTree(record.root, pluginDataRoot, record.identity);
      observations.restoreCount += 1;
      const receipt = mutationReceipt(input, "RESTORE", "RESTORED");
      effects.set(input.effect_id, { phase: "RESTORE", record });
      return receipt;
    },
    dispose(input) {
      const record = snapshots.get(input.external_snapshot_id);
      assert.ok(record, "the disposed provider snapshot must exist");
      rmSync(record.root, { recursive: true, force: false });
      const receipt = mutationReceipt(input, "DISPOSE", "DISPOSED");
      effects.set(input.effect_id, { phase: "DISPOSE", record });
      return receipt;
    },
    reconcile(input) {
      const applied = effects.get(input.effect_id);
      if (input.phase === "CAPTURE") {
        return applied?.phase === "CAPTURE"
          ? captureReceipt(input, applied.record)
          : captureReceipt(input, null, "NOT_APPLIED");
      }
      const phase = input.phase;
      assert.ok(["RESTORE", "DISPOSE"].includes(phase));
      return mutationReceipt(
        input,
        phase,
        applied?.phase === phase
          ? phase === "RESTORE" ? "RESTORED" : "DISPOSED"
          : "NOT_APPLIED",
      );
    },
    observations,
  };
}

function createQuiescencePort() {
  const capabilityId = "x01-test-quiescence-v1";
  const leases = new Map();
  const released = new Map();
  const expiresAfter = (requiredUntil = null) => new Date(Math.max(
    Date.now() + 60 * 60 * 1000,
    requiredUntil === null ? 0 : Date.parse(requiredUntil) + 60 * 1000,
  )).toISOString();
  const leaseFor = (input, prior = null) => ({
    state: "QUIESCED",
    operation_id: input.operation_id,
    owner_epoch: input.owner_epoch,
    lease_id: prior?.lease_id ?? `lease-${input.operation_id}`,
    plugin_data_root: input.plugin_data_root ?? prior?.plugin_data_root,
    ownership_token: prior?.ownership_token ?? `owner-${input.operation_id}`,
    expires_at: expiresAfter(input.required_until),
  });

  return {
    capability_id: capabilityId,
    acquire(input) {
      const lease = leaseFor(input, leases.get(input.operation_id));
      leases.set(input.operation_id, lease);
      return lease;
    },
    revalidate(input) {
      const lease = { ...input, expires_at: expiresAfter() };
      leases.set(input.operation_id, lease);
      return lease;
    },
    renew(input) {
      const lease = leaseFor(input, input);
      leases.set(input.operation_id, lease);
      return lease;
    },
    recover(input) {
      const lease = leaseFor(input, input.lease);
      leases.set(input.operation_id, lease);
      return lease;
    },
    release(input) {
      const result = {
        state: "RELEASED",
        operation_id: input.operation_id,
        owner_epoch: input.owner_epoch,
        effect_id: input.effect_id,
        lease_id: input.lease_id,
      };
      released.set(input.effect_id, result);
      return result;
    },
    reconcile(input) {
      const release = released.get(input.effect_id);
      if (release !== undefined) return { ...release, owner_epoch: input.owner_epoch };
      const prior = leases.get(input.operation_id);
      assert.ok(prior, "the reconciled quiescence lease must exist");
      return { ...leaseFor(input, prior), effect_id: input.effect_id };
    },
  };
}

function createTrustPort() {
  return {
    capability_id: "x01-test-trust-v1",
    request(input) {
      const preimage = {
        status: "TRUSTED",
        operation_id: input.operation_id,
        prepared_id: input.prepared_id,
        selector: input.selector,
        subject_hash: input.subject_hash,
        previous_subject_hash: input.previous_subject_hash,
        trust_nonce: input.trust_nonce,
      };
      return withReceipt("PLUGIN_LIFECYCLE_V3_TRUST_RECEIPT", preimage);
    },
  };
}

function createVerificationPort(pluginDataFile, candidateHash) {
  let candidateDataChanged = false;
  const observations = [];
  const verify = (name, input) => {
    observations.push({
      check: name,
      package_hash: input.package_hash,
      selector: input.selector,
    });
    const failCandidateHealth = name === "health" && input.package_hash === candidateHash;
    if (failCandidateHealth && !candidateDataChanged) {
      writeFileSync(pluginDataFile, "uncommitted candidate data\n", "utf8");
      candidateDataChanged = true;
    }
    const preimage = {
      ok: !failCandidateHealth,
      operation_id: input.operation_id,
      prepared_id: input.prepared_id,
      selector: input.selector,
      package_hash: input.package_hash,
      check: name,
    };
    return {
      ...preimage,
      result_hash: hashJson("PLUGIN_LIFECYCLE_V3_VERIFICATION_RECEIPT", preimage),
    };
  };
  return {
    capability_id: "x01-test-verification-v1",
    health: (input) => verify("health", input),
    replay: (input) => verify("replay", input),
    integrity: (input) => verify("integrity", input),
    observations,
  };
}

function createCommandPort({ originalMarketplaceRoot, originalPackageRoot, conditionalMutation }) {
  const plugins = new Map([[ORIGINAL_SELECTOR, originalPackageRoot]]);
  const marketplaces = new Map([["original", originalMarketplaceRoot]]);
  const guards = [];
  let crashAfter = null;

  const listPlugins = () => ({
    plugins: [...plugins].map(([selector, installed_path]) => ({ selector, enabled: true, installed_path })),
  });
  const listMarketplaces = () => ({
    marketplaces: [...marketplaces].map(([name, root]) => ({ name, root })),
  });
  const requireGuard = (guard, kind, identity, root, treeHash) => {
    assert.ok(guard, `${kind} requires an atomic conditional mutation guard`);
    assert.equal(guard.capability_id, "x01-test-conditional-mutation-v1");
    assert.equal(guard.kind, kind);
    assert.equal(guard.identity, identity);
    assert.equal(path.resolve(guard.expected_root), path.resolve(root));
    assert.equal(guard.expected_tree_hash, treeHash);
    guards.push({ ...guard });
  };
  const maybeCrash = (kind) => {
    if (crashAfter !== kind) return;
    crashAfter = null;
    const error = new Error(`simulated interruption after ${kind}`);
    error.code = "SIMULATED_PROCESS_EXIT";
    throw error;
  };

  const command = ({ args, conditionalMutation: guard = null }) => {
    if (args.length === 1 && args[0] === "--version") {
      return { status: 0, signal: null, stdout: "codex-cli 0.149.0\n", stderr: "" };
    }
    if (args.join("\0") === ["plugin", "list", "--json"].join("\0")) {
      return { status: 0, signal: null, stdout: JSON.stringify(listPlugins()), stderr: "" };
    }
    if (args.join("\0") === ["plugin", "marketplace", "list", "--json"].join("\0")) {
      return { status: 0, signal: null, stdout: JSON.stringify(listMarketplaces()), stderr: "" };
    }
    if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add") {
      const root = args[3];
      const descriptor = JSON.parse(readFileSync(path.join(root, ".agents", "plugins", "marketplace.json"), "utf8"));
      marketplaces.set(descriptor.name, root);
      maybeCrash("MARKETPLACE_ADD");
      return { status: 0, signal: null, stdout: "{}", stderr: "" };
    }
    if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "remove") {
      const name = args[3];
      const root = marketplaces.get(name);
      assert.ok(root, "the removed marketplace must exist");
      requireGuard(guard, "MARKETPLACE_REMOVE", name, root, inspectTree(root).tree_hash);
      marketplaces.delete(name);
      maybeCrash("MARKETPLACE_REMOVE");
      return { status: 0, signal: null, stdout: "{}", stderr: "" };
    }
    if (args[0] === "plugin" && args[1] === "add") {
      const selector = args[2];
      const split = selector.lastIndexOf("@");
      const pluginName = selector.slice(0, split);
      const marketplaceName = selector.slice(split + 1);
      const marketplaceRoot = marketplaces.get(marketplaceName);
      assert.ok(marketplaceRoot, "the plugin marketplace must be registered before add");
      plugins.set(selector, path.join(marketplaceRoot, "plugins", pluginName));
      maybeCrash("PLUGIN_ADD");
      return { status: 0, signal: null, stdout: "{}", stderr: "" };
    }
    if (args[0] === "plugin" && args[1] === "remove") {
      const selector = args[2];
      const root = plugins.get(selector);
      assert.ok(root, "the removed plugin must exist");
      const pluginName = selector.slice(0, selector.lastIndexOf("@"));
      requireGuard(guard, "PLUGIN_REMOVE", selector, root, inspectTree(root, { pluginName }).tree_hash);
      plugins.delete(selector);
      maybeCrash("PLUGIN_REMOVE");
      return { status: 0, signal: null, stdout: "{}", stderr: "" };
    }
    throw new Error(`unexpected Codex command: ${JSON.stringify(args)}`);
  };
  command.capability_id = "x01-test-command-v1";
  if (conditionalMutation) {
    command.conditional_mutation_capability_id = "x01-test-conditional-mutation-v1";
  }
  return {
    command,
    guards,
    marketplaces,
    plugins,
    crashAfter(kind) {
      crashAfter = kind;
    },
  };
}

function createFixture(t, { conditionalMutation = true } = {}) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ef-x01-lifecycle-")));
  const lifecycleRoot = path.join(root, "lifecycle-private");
  const pluginDataRoot = path.join(root, "plugin-data");
  const pluginDataFile = path.join(pluginDataRoot, "state.txt");
  const cwd = path.join(root, "cwd");
  const codexHome = path.join(root, "codex-home");
  const providerRoot = path.join(root, "provider-snapshots");
  const originalMarketplaceRoot = path.join(root, "original-marketplace");
  const candidateRoot = path.join(root, "candidate-package");
  const executable = path.join(root, process.platform === "win32" ? "codex.exe" : "codex");
  for (const directory of [pluginDataRoot, cwd, codexHome, providerRoot, originalMarketplaceRoot]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(pluginDataFile, ORIGINAL_DATA, "utf8");
  writeFileSync(executable, "test executable identity\n", "utf8");
  if (process.platform !== "win32") chmodSync(executable, 0o755);
  const originalPackageRoot = createOriginalMarketplace(originalMarketplaceRoot);
  createPackage(candidateRoot, "2.0.0", "candidate package");
  const candidateHash = inspectTree(candidateRoot, { pluginName: PLUGIN_NAME }).tree_hash;
  const command = createCommandPort({
    originalMarketplaceRoot,
    originalPackageRoot,
    conditionalMutation,
  });
  const privateRootPort = createPrivateRootPort();
  const dataSnapshotPort = createDataSnapshotPort(pluginDataRoot, providerRoot);
  const quiescencePort = createQuiescencePort();
  const trustPort = createTrustPort();
  const verificationPort = createVerificationPort(pluginDataFile, candidateHash);
  const ports = [];

  const createPort = () => {
    const port = createCodexPluginLifecyclePort({
      codexExecutable: executable,
      lifecycleRoot,
      pluginDataRoot,
      cwd,
      env: { CODEX_HOME: codexHome, PLUGIN_DATA: pluginDataRoot },
      commandPort: command.command,
      privateRootPort,
      dataSnapshotPort,
      quiescencePort,
      trustPort,
      verificationPort,
      timeoutMs: 1_000,
      maxOutputBytes: 64 * 1024,
      maxOperationMs: 10_000,
    });
    ports.push(port);
    return port;
  };
  t.after(() => {
    for (const port of ports.reverse()) port.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    candidateHash,
    candidateRoot,
    command,
    createPort,
    dataSnapshotObservations: dataSnapshotPort.observations,
    pluginData: () => readFileSync(pluginDataFile, "utf8"),
    verificationObservations: verificationPort.observations,
  };
}

function prepareCandidate(port, fixture) {
  const prepared = port.prepare({
    selector: ORIGINAL_SELECTOR,
    candidate_root: fixture.candidateRoot,
    expected_hash: fixture.candidateHash,
  });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.status, PLUGIN_LIFECYCLE_STATUS.PREPARED);
  assert.match(prepared.prepared_id, /^prep_/u);
  return prepared;
}

test("codex_lifecycle_port_test: destructive transitions are typed UNSUPPORTED without conditional mutation", (t) => {
  const fixture = createFixture(t, { conditionalMutation: false });
  const port = fixture.createPort();
  const probe = port.probeHost();

  assert.equal(probe.ok, true);
  assert.equal(probe.data.capabilities.conditional_destructive_lifecycle.state, "UNSUPPORTED");
  const prepared = prepareCandidate(port, fixture);
  const activation = port.activate(prepared.prepared_id);

  assert.equal(activation.ok, false);
  assert.equal(activation.status, PLUGIN_LIFECYCLE_STATUS.UNSUPPORTED);
  assert.equal(activation.failure, PLUGIN_LIFECYCLE_FAILURE.HOST_UNSUPPORTED);
  assert.equal(fixture.command.guards.length, 0);
  assert.equal(fixture.pluginData(), ORIGINAL_DATA);
  const afterUnsupported = port.probeHost();
  assert.equal(afterUnsupported.ok, true, JSON.stringify(afterUnsupported));
  assert.equal(afterUnsupported.operation, "probeHost");
});

test("codex_lifecycle_port_test: forced verification failure rolls back and uninstall preserves PLUGIN_DATA", (t) => {
  const fixture = createFixture(t);
  const port = fixture.createPort();
  const probe = port.probeHost();

  assert.equal(probe.ok, true);
  assert.equal(probe.data.capabilities.conditional_destructive_lifecycle.state, "SUPPORTED");
  const captured = port.capture(ORIGINAL_SELECTOR);
  assert.equal(
    captured.status,
    PLUGIN_LIFECYCLE_STATUS.CAPTURED,
    JSON.stringify(captured),
  );
  const prepared = prepareCandidate(port, fixture);
  const activated = port.activate(prepared.prepared_id);

  assert.equal(activated.ok, true);
  assert.equal(activated.status, PLUGIN_LIFECYCLE_STATUS.ACTIVE);
  const verified = port.verify(prepared.prepared_id);
  assert.equal(verified.ok, false);
  assert.equal(verified.failure, PLUGIN_LIFECYCLE_FAILURE.CHECK_FAILED);
  assert.equal(verified.rolled_back, true);
  assert.deepEqual(verified.data.checks, {
    health: { ok: false, state: "FAIL" },
    replay: { ok: true, state: "PASS" },
    integrity: { ok: true, state: "PASS" },
  });
  assert.deepEqual(
    fixture.dataSnapshotObservations.compareStatuses,
    ["MATCH", "DIFF", "DIFF", "MATCH", "MATCH"],
  );
  assert.equal(fixture.dataSnapshotObservations.restoreCount, 1);
  assert.equal(fixture.pluginData(), ORIGINAL_DATA);
  assert.equal(fixture.command.plugins.has(prepared.data.rollback_selector), true);
  assert.deepEqual(
    fixture.verificationObservations.map(({ check }) => check),
    ["health", "replay", "integrity", "health", "replay", "integrity"],
  );
  assert.deepEqual(
    fixture.verificationObservations.slice(3).map(({ selector }) => selector),
    Array(3).fill(prepared.data.rollback_selector),
  );
  assert.equal(
    fixture.verificationObservations.slice(3).every(
      ({ package_hash }) => package_hash !== fixture.candidateHash,
    ),
    true,
  );

  const uninstalled = port.uninstall(prepared.prepared_id);
  assert.equal(uninstalled.ok, true);
  assert.equal(uninstalled.status, PLUGIN_LIFECYCLE_STATUS.UNINSTALLED);
  assert.equal(fixture.command.plugins.size, 0);
  assert.equal(fixture.pluginData(), ORIGINAL_DATA);
  assert.ok(fixture.command.guards.length >= 4);
});

test("codex_lifecycle_port_test: a fenced host interruption reconciles on restart", (t) => {
  const fixture = createFixture(t);
  const firstPort = fixture.createPort();
  const prepared = prepareCandidate(firstPort, fixture);
  fixture.command.crashAfter("PLUGIN_REMOVE");

  const interrupted = firstPort.activate(prepared.prepared_id);
  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.status, PLUGIN_LIFECYCLE_STATUS.BLOCKED);
  assert.equal(interrupted.failure, PLUGIN_LIFECYCLE_FAILURE.RECONCILIATION_REQUIRED);
  assert.equal(fixture.command.plugins.has(ORIGINAL_SELECTOR), false);

  const restartedPort = fixture.createPort();
  const reconciled = restartedPort.probeHost();
  assert.equal(reconciled.operation, "activate");
  assert.equal(reconciled.status, PLUGIN_LIFECYCLE_STATUS.ROLLED_BACK);
  assert.equal(reconciled.failure, PLUGIN_LIFECYCLE_FAILURE.RECONCILIATION_REQUIRED);
  assert.equal(reconciled.rolled_back, true);
  assert.equal(fixture.command.plugins.has(prepared.data.rollback_selector), true);
  assert.equal(fixture.pluginData(), ORIGINAL_DATA);

  const uninstalled = restartedPort.uninstall(prepared.prepared_id);
  assert.equal(uninstalled.ok, true);
  assert.equal(uninstalled.status, PLUGIN_LIFECYCLE_STATUS.UNINSTALLED);
  assert.equal(fixture.command.plugins.size, 0);
  assert.equal(fixture.pluginData(), ORIGINAL_DATA);
});

test("codex_lifecycle_port_test: close preserves a failed reconciliation after closing the store", (t) => {
  const fixture = createFixture(t);
  const port = fixture.createPort();
  const prepared = prepareCandidate(port, fixture);
  fixture.command.crashAfter("PLUGIN_REMOVE");
  const interrupted = port.activate(prepared.prepared_id);
  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.status, PLUGIN_LIFECYCLE_STATUS.BLOCKED);
  assert.equal(interrupted.failure, PLUGIN_LIFECYCLE_FAILURE.RECONCILIATION_REQUIRED);

  const reconciled = port.close();
  assert.equal(reconciled.ok, false);
  assert.equal(reconciled.operation, "activate");
  assert.equal(reconciled.status, PLUGIN_LIFECYCLE_STATUS.ROLLED_BACK);
  assert.equal(reconciled.failure, PLUGIN_LIFECYCLE_FAILURE.RECONCILIATION_REQUIRED);
  assert.equal(reconciled.rolled_back, true);
  assert.equal(fixture.command.plugins.has(prepared.data.rollback_selector), true);
  assert.equal(fixture.pluginData(), ORIGINAL_DATA);

  const closedAgain = port.close();
  assert.equal(closedAgain.ok, true);
  assert.equal(closedAgain.operation, "close");
  assert.equal(closedAgain.status, PLUGIN_LIFECYCLE_STATUS.IDLE);
});
