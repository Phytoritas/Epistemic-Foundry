import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  FAILURE,
  LIMITS,
  PRIVATE_ROOT_GUARANTEE,
  STATUS,
  boundedJson,
  canonicalJson,
  exactFields,
  fail,
  hashJson,
  isPlainObject,
} from "./core.mjs";
import {
  copyExactTree,
  durableFsyncDirectory,
  durablePublishDirectory,
  inspectTree,
  removeOwnedTree,
} from "./tree.mjs";
import {
  SNAPSHOT_METADATA_CLASSES,
  validateSnapshotMetadataCoverage,
} from "./contracts.mjs";

export const PRODUCTION_SNAPSHOT_METADATA_CLASSES = SNAPSHOT_METADATA_CLASSES;

const PRIVATE_ROOT_CAPABILITY = "codex.lifecycle.private-root.local.v1";
const SNAPSHOT_CAPABILITY = "codex.lifecycle.snapshot.local.v1";
const TRUST_CAPABILITY = "foundry.lifecycle.explicit-human-trust.v1";
const VERIFICATION_CAPABILITY = "foundry.lifecycle.external-installed-verification.v1";
const EFFECT_ID = /^eff_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u;
const EXTERNAL_SNAPSHOT_ID = /^snapshot_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u;
const RESTORE_ARTIFACT = /^\.ef-lifecycle-restore-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})-(stage|backup)$/u;

function pathKey(value) {
  const resolved = path.resolve(value).normalize("NFC");
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

function overlaps(left, right) {
  const a = pathKey(left);
  const b = pathKey(right);
  return a === b || a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`);
}

function canonicalAbsolute(value, label) {
  if (
    typeof value !== "string" ||
    value.includes("\0") ||
    !path.isAbsolute(value) ||
    path.resolve(value) !== path.normalize(value)
  ) fail(FAILURE.UNSAFE_PATH, `${label} must be one canonical absolute path`);
  if (
    process.platform === "win32" &&
    (/^(?:\\\\|\/\/)/u.test(value) || path.parse(value).root.startsWith("\\\\"))
  ) fail(FAILURE.UNSAFE_PATH, `${label} cannot be a UNC or network path`);
  return path.resolve(value);
}

function ordinaryDirectory(value, label) {
  const resolved = canonicalAbsolute(value, label);
  const stat = fs.lstatSync(resolved, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fail(FAILURE.UNSAFE_PATH, `${label} is not an ordinary directory`);
  }
  const real = fs.realpathSync.native(resolved);
  if (pathKey(real) !== pathKey(resolved)) fail(FAILURE.UNSAFE_PATH, `${label} resolves through an alias`);
  return { path: real, stat };
}

function canonicalDirectoryOrMissingLeaf(value, label) {
  const resolved = canonicalAbsolute(value, label);
  if (fs.existsSync(resolved)) return ordinaryDirectory(resolved, label).path;
  const parentPath = path.dirname(resolved);
  const parent = ordinaryDirectory(parentPath, `${label} parent`);
  if (pathKey(parent.path) !== pathKey(parentPath)) {
    fail(FAILURE.UNSAFE_PATH, `${label} parent identity changed`);
  }
  return resolved;
}

function requireCapabilityId(value, label) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value !== value.normalize("NFC") ||
    value.trim() !== value ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    Buffer.byteLength(value, "utf8") > 512
  ) fail(FAILURE.INVALID_INPUT, `${label} capability_id is invalid`);
  return value;
}

function invokeSync(callback, input, label) {
  if (typeof callback !== "function") {
    fail(FAILURE.HOST_UNSUPPORTED, `${label} provider is unavailable`, STATUS.UNSUPPORTED);
  }
  const value = callback(Object.freeze(boundedJson(input, `${label} input`)));
  if (value?.then !== undefined) {
    fail(FAILURE.HOST_UNSUPPORTED, `${label} provider is asynchronous`, STATUS.UNSUPPORTED);
  }
  return boundedJson(value, `${label} output`);
}

function authorizePrivateDirectory(
  root,
  purpose,
  authority,
  { exclusiveDescendantIntegrity = false } = {},
) {
  const resolved = canonicalAbsolute(root, `${purpose} root`);
  if (authority !== null) {
    const requiredGuarantee = exclusiveDescendantIntegrity
      ? PRIVATE_ROOT_GUARANTEE
      : "OWNER_ONLY_LOCAL_PRIVATE_STORAGE";
    const proof = invokeSync(
      authority,
      {
        path: resolved,
        purpose,
        required_guarantee: requiredGuarantee,
        create_if_missing: true,
      },
      `${purpose} directory authority`,
    );
    const expectedProofFields = exclusiveDescendantIntegrity
      ? ["path", "purpose", "owner_only", "exclusive_descendant_integrity"]
      : ["path", "purpose", "owner_only"];
    try {
      exactFields(proof, expectedProofFields, `${purpose} directory authority proof`);
    } catch {
      fail(
        FAILURE.HOST_UNSUPPORTED,
        `${purpose} directory authority did not prove the required private-storage guarantee`,
        STATUS.UNSUPPORTED,
      );
    }
    if (
      proof.path !== resolved ||
      proof.purpose !== purpose ||
      proof.owner_only !== true ||
      (exclusiveDescendantIntegrity &&
        proof.exclusive_descendant_integrity !== true)
    ) {
      fail(
        FAILURE.HOST_UNSUPPORTED,
        `${purpose} directory does not satisfy its required private-storage guarantee`,
        STATUS.UNSUPPORTED,
      );
    }
  } else {
    if (exclusiveDescendantIntegrity) {
      fail(
        FAILURE.HOST_UNSUPPORTED,
        `${purpose} requires an exclusive descendant-integrity authority`,
        STATUS.UNSUPPORTED,
      );
    }
    if (process.platform === "win32") {
      fail(
        FAILURE.HOST_UNSUPPORTED,
        `${purpose} requires a Windows owner-only directory authority`,
        STATUS.UNSUPPORTED,
      );
    }
    if (!fs.existsSync(resolved)) {
      const parent = ordinaryDirectory(path.dirname(resolved), `${purpose} parent`);
      if (pathKey(parent.path) !== pathKey(path.dirname(resolved))) {
        fail(FAILURE.UNSAFE_PATH, `${purpose} parent identity changed`);
      }
      fs.mkdirSync(resolved, { recursive: false, mode: 0o700 });
    }
  }
  const directory = ordinaryDirectory(resolved, `${purpose} root`);
  if (process.platform !== "win32") {
    const effectiveUid = typeof process.geteuid === "function" ? BigInt(process.geteuid()) : null;
    if (
      (effectiveUid !== null && directory.stat.uid !== effectiveUid) ||
      (directory.stat.mode & 0o077n) !== 0n
    ) fail(FAILURE.HOST_UNSUPPORTED, `${purpose} root is not owner-only`, STATUS.UNSUPPORTED);
  }
  return directory.path;
}

function closedCoverage(coverage) {
  return {
    metadata_scope: coverage.metadata_scope,
    applicable_metadata_classes: [...coverage.applicable_metadata_classes],
    captured_metadata_classes: [...coverage.captured_metadata_classes],
    unrepresented_metadata_classes: [...coverage.unrepresented_metadata_classes],
  };
}

function coverageMatches(value, expectedCoverage) {
  const expected = closedCoverage(expectedCoverage);
  return value.metadata_scope === expected.metadata_scope &&
    canonicalJson(value.applicable_metadata_classes) === canonicalJson(expected.applicable_metadata_classes) &&
    canonicalJson(value.captured_metadata_classes) === canonicalJson(expected.captured_metadata_classes) &&
    canonicalJson(value.unrepresented_metadata_classes) === canonicalJson(expected.unrepresented_metadata_classes);
}

function observeSnapshotMetadataCoverage({
  snapshotMetadataProbe,
  pluginDataRoot,
  snapshotRoot,
}) {
  const observed = invokeSync(
    snapshotMetadataProbe,
    {
      metadata_scope: "PACKAGE_AND_PLUGIN_DATA_ROOTS",
      plugin_data_root: pluginDataRoot,
      snapshot_root: snapshotRoot,
      represented_metadata_classes: [...PRODUCTION_SNAPSHOT_METADATA_CLASSES],
    },
    "snapshot metadata probe",
  );
  exactFields(
    observed,
    ["metadata_scope", "applicable_metadata_classes"],
    "snapshot metadata probe result",
  );
  const represented = new Set(PRODUCTION_SNAPSHOT_METADATA_CLASSES);
  const applicable = observed.applicable_metadata_classes;
  const coverage = {
    metadata_scope: observed.metadata_scope,
    applicable_metadata_classes: applicable,
    captured_metadata_classes: Array.isArray(applicable)
      ? applicable.filter((item) => represented.has(item))
      : applicable,
    unrepresented_metadata_classes: Array.isArray(applicable)
      ? applicable.filter((item) => !represented.has(item))
      : applicable,
  };
  validateSnapshotMetadataCoverage(coverage, "production snapshot metadata coverage");
  return closedCoverage(coverage);
}

function requireLease(input, pluginDataRoot) {
  if (
    !isPlainObject(input.lease) ||
    input.lease.state !== "QUIESCED" ||
    input.lease.operation_id !== input.operation_id ||
    input.lease.owner_epoch !== input.owner_epoch ||
    input.lease.plugin_data_root !== pluginDataRoot ||
    typeof input.lease.lease_id !== "string" ||
    input.lease.lease_id.length === 0 ||
    typeof input.lease.ownership_token !== "string" ||
    input.lease.ownership_token.length === 0 ||
    !Number.isFinite(Date.parse(input.lease.expires_at)) ||
    Date.parse(input.lease.expires_at) <= Date.now()
  ) fail(FAILURE.QUIESCENCE_REQUIRED, "snapshot effect lacks current quiescence ownership", STATUS.BLOCKED);
  return input.lease;
}

function effectUuid(effectId) {
  const match = typeof effectId === "string" ? EFFECT_ID.exec(effectId) : null;
  if (match === null) fail(FAILURE.INVALID_INPUT, "snapshot effect_id is invalid");
  return match[1];
}

function externalSnapshotId(effectId) {
  return `snapshot_${effectUuid(effectId)}`;
}

function requireExternalSnapshotId(value) {
  if (typeof value !== "string" || EXTERNAL_SNAPSHOT_ID.exec(value) === null) {
    fail(FAILURE.INVALID_INPUT, "external snapshot identity is invalid");
  }
  return value;
}

function ensureSnapshotRootClosed(snapshotRoot) {
  const entries = fs.readdirSync(snapshotRoot, { withFileTypes: true });
  if (entries.length > LIMITS.maxRetainedObjects) {
    fail(FAILURE.RESOURCE_LIMIT, "snapshot provider object bound exceeded");
  }
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      !/^(?:snapshot_|stage_snapshot_|dispose_snapshot_)[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(entry.name)
    ) fail(FAILURE.STATE_CORRUPT, "snapshot provider root contains an unknown entry");
  }
}

function rootMode(root) {
  const stat = ordinaryDirectory(root, "snapshot tree root").stat;
  return Number(stat.mode & 0o777n);
}

function snapshotIdentity(root) {
  const tree = inspectTree(root);
  const root_mode = tree.root_mode;
  return {
    ...tree,
    root_mode,
    snapshot_hash: hashJson("PLUGIN_LIFECYCLE_V3_FULL_TREE_SNAPSHOT", {
      tree_hash: tree.tree_hash,
      root_mode,
    }),
  };
}

function copyTreeWithRootMode(sourceRoot, destinationRoot, identity) {
  const copied = copyExactTree(sourceRoot, destinationRoot, identity);
  fs.chmodSync(destinationRoot, identity.root_mode);
  if (rootMode(destinationRoot) !== identity.root_mode) {
    fail(FAILURE.HOST_UNSUPPORTED, "snapshot provider cannot preserve root mode", STATUS.UNSUPPORTED);
  }
  return {
    ...copied,
    root_mode: identity.root_mode,
    snapshot_hash: hashJson("PLUGIN_LIFECYCLE_V3_FULL_TREE_SNAPSHOT", {
      tree_hash: copied.tree_hash,
      root_mode: identity.root_mode,
    }),
  };
}

function captureReceipt(capabilityId, input, snapshot, coverage, status = "CAPTURED") {
  const applied = status === "CAPTURED";
  const preimage = {
    status,
    operation_id: input.operation_id,
    owner_epoch: input.owner_epoch,
    effect_id: input.effect_id,
    phase: "CAPTURE",
    snapshot_hash: applied ? snapshot.snapshot_hash : null,
    capability_id: capabilityId,
    external_snapshot_id: applied ? externalSnapshotId(input.effect_id) : null,
    lease_id: input.lease.lease_id,
    current_token: applied ? snapshot.snapshot_hash : null,
    entry_count: applied ? snapshot.entry_count : 0,
    file_count: applied ? snapshot.file_count : 0,
    byte_size: applied ? snapshot.byte_size : 0,
    ...closedCoverage(coverage),
  };
  return {
    ...preimage,
    receipt_hash: hashJson("PLUGIN_LIFECYCLE_V3_DATA_SNAPSHOT_CAPTURE_RECEIPT", preimage),
  };
}

function comparisonReceipt(capabilityId, input, status, currentToken) {
  const preimage = {
    status,
    operation_id: input.operation_id,
    owner_epoch: input.owner_epoch,
    effect_id: input.effect_id,
    snapshot_hash: input.snapshot_hash,
    capability_id: capabilityId,
    external_snapshot_id: input.external_snapshot_id,
    current_token: currentToken,
  };
  return {
    ...preimage,
    receipt_hash: hashJson("PLUGIN_LIFECYCLE_V3_DATA_COMPARE_RECEIPT", preimage),
  };
}

function mutationReceipt(capabilityId, input, phase, status) {
  const currentToken = phase === "RESTORE" ? input.expected_current_token : null;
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
    current_token: currentToken,
  };
  return {
    ...preimage,
    receipt_hash: hashJson("PLUGIN_LIFECYCLE_V3_DATA_SNAPSHOT_RECEIPT", preimage),
  };
}

export function createProductionPrivateRootPort({ lifecycleRoot, directoryAuthority = null }) {
  const expectedRoot = canonicalAbsolute(lifecycleRoot, "lifecycleRoot");
  const capability_id = `${PRIVATE_ROOT_CAPABILITY}:${hashJson(
    "PLUGIN_LIFECYCLE_V3_PRIVATE_ROOT_CAPABILITY",
    {
      lifecycle_root: expectedRoot,
      required_guarantee: PRIVATE_ROOT_GUARANTEE,
    },
  )}`;
  const qualify = (input) => {
    if (
      input.lifecycle_root !== expectedRoot ||
      input.required_guarantee !== PRIVATE_ROOT_GUARANTEE ||
      typeof input.roots_hash !== "string"
    ) fail(FAILURE.HOST_UNSUPPORTED, "private root qualification is not bound", STATUS.UNSUPPORTED);
    const root = authorizePrivateDirectory(
      expectedRoot,
      "lifecycle",
      directoryAuthority,
      { exclusiveDescendantIntegrity: true },
    );
    const preimage = {
      status: "PROTECTED_LOCAL",
      lifecycle_root: root,
      roots_hash: input.roots_hash,
      capability_id,
    };
    return {
      ...preimage,
      receipt_hash: hashJson("PLUGIN_LIFECYCLE_V3_PRIVATE_ROOT_RECEIPT", preimage),
    };
  };
  const revalidate = (input) => {
    if (
      input.lifecycle_root !== expectedRoot ||
      input.capability_id !== capability_id ||
      typeof input.roots_hash !== "string" ||
      typeof input.owner_epoch !== "string" ||
      input.owner_epoch.length === 0
    ) fail(FAILURE.HOST_UNSUPPORTED, "private root revalidation is not bound", STATUS.UNSUPPORTED);
    const root = authorizePrivateDirectory(
      expectedRoot,
      "lifecycle",
      directoryAuthority,
      { exclusiveDescendantIntegrity: true },
    );
    const preimage = {
      status: "PROTECTED_LOCAL",
      lifecycle_root: root,
      roots_hash: input.roots_hash,
      capability_id,
      owner_epoch: input.owner_epoch,
    };
    return {
      ...preimage,
      receipt_hash: hashJson("PLUGIN_LIFECYCLE_V3_PRIVATE_ROOT_REVALIDATION", preimage),
    };
  };
  return Object.freeze({ capability_id, qualify, revalidate });
}

export function createProductionDataSnapshotPort({
  pluginDataRoot,
  snapshotRoot,
  controlledRoots = [],
  directoryAuthority = null,
  snapshotMetadataProbe = null,
}) {
  const expectedPluginDataRoot = canonicalDirectoryOrMissingLeaf(
    pluginDataRoot,
    "pluginDataRoot",
  );
  const expectedPluginDataParentRecord = ordinaryDirectory(
    path.dirname(expectedPluginDataRoot),
    "pluginDataRoot parent",
  );
  const expectedPluginDataParent = expectedPluginDataParentRecord.path;
  const expectedPluginDataParentIdentity = [
    expectedPluginDataParentRecord.stat.dev,
    expectedPluginDataParentRecord.stat.ino,
  ].join(":");
  const expectedSnapshotRoot = canonicalAbsolute(snapshotRoot, "snapshotRoot");
  const metadataCoverage = observeSnapshotMetadataCoverage({
    snapshotMetadataProbe,
    pluginDataRoot: expectedPluginDataRoot,
    snapshotRoot: expectedSnapshotRoot,
  });
  for (const controlled of [expectedPluginDataRoot, ...controlledRoots]) {
    if (overlaps(expectedSnapshotRoot, controlled)) {
      fail(FAILURE.UNSAFE_PATH, "snapshotRoot overlaps a controlled lifecycle root");
    }
  }
  const capability_id = `${SNAPSHOT_CAPABILITY}:${hashJson(
    "PLUGIN_LIFECYCLE_V3_DATA_SNAPSHOT_CAPABILITY",
    {
      plugin_data_root: expectedPluginDataRoot,
      plugin_data_parent: expectedPluginDataParent,
      plugin_data_parent_filesystem_id: expectedPluginDataParentIdentity,
      snapshot_root: expectedSnapshotRoot,
      metadata_coverage: metadataCoverage,
      required_guarantee: PRIVATE_ROOT_GUARANTEE,
    },
  )}`;

  const restorePaths = (effectId) => {
    const uuid = effectUuid(effectId);
    return {
      parent: expectedPluginDataParent,
      stage: path.join(expectedPluginDataParent, `.ef-lifecycle-restore-${uuid}-stage`),
      backup: path.join(expectedPluginDataParent, `.ef-lifecycle-restore-${uuid}-backup`),
    };
  };

  const interruptedRestoreGroups = () => {
    const groups = new Map();
    for (const entry of fs.readdirSync(expectedPluginDataParent, { withFileTypes: true })) {
      const match = RESTORE_ARTIFACT.exec(entry.name);
      if (match === null) continue;
      if (!entry.isDirectory()) {
        fail(FAILURE.STATE_CORRUPT, "owned restore artifact is not a directory");
      }
      const group = groups.get(match[1]) ?? {};
      if (group[match[2]] !== undefined) {
        fail(FAILURE.STATE_CORRUPT, "owned restore artifact is duplicated");
      }
      group[match[2]] = path.join(expectedPluginDataParent, entry.name);
      groups.set(match[1], group);
    }
    return groups;
  };

  const requireInterruptedRestore = (effectId = null) => {
    const groups = interruptedRestoreGroups();
    const uuid = effectId === null ? null : effectUuid(effectId);
    const candidate = uuid === null
      ? [...groups.values()].find((group) => group.backup !== undefined)
      : groups.get(uuid);
    if (groups.size !== 1 || candidate === undefined || candidate.backup === undefined) {
      fail(
        effectId === null ? FAILURE.HOST_UNSUPPORTED : FAILURE.PLUGIN_DATA_CHANGED,
        effectId === null
          ? "missing PLUGIN_DATA is not one owned interrupted restore"
          : "interrupted restore backup is missing or belongs to another operation",
        effectId === null ? STATUS.UNSUPPORTED : STATUS.BLOCKED,
      );
    }
    inspectTree(candidate.backup);
    if (candidate.stage !== undefined && fs.existsSync(candidate.stage)) {
      inspectTree(candidate.stage);
    }
  };

  const revalidateProviderRoots = ({ interruptedRestoreEffectId = undefined } = {}) => {
    const pluginDataParent = authorizePrivateDirectory(
      expectedPluginDataParent,
      "plugin-data-parent",
      directoryAuthority,
      { exclusiveDescendantIntegrity: true },
    );
    const pluginDataParentRecord = ordinaryDirectory(
      pluginDataParent,
      "pluginDataRoot parent",
    );
    if (
      pathKey(pluginDataParent) !== pathKey(expectedPluginDataParent) ||
      [
        pluginDataParentRecord.stat.dev,
        pluginDataParentRecord.stat.ino,
      ].join(":") !==
        expectedPluginDataParentIdentity
    ) {
      fail(FAILURE.UNSAFE_PATH, "pluginDataRoot parent identity changed");
    }
    let pluginData = expectedPluginDataRoot;
    if (fs.existsSync(expectedPluginDataRoot)) {
      pluginData = ordinaryDirectory(expectedPluginDataRoot, "pluginDataRoot").path;
    } else if (interruptedRestoreEffectId !== undefined) {
      requireInterruptedRestore(interruptedRestoreEffectId);
    } else {
      fail(
        FAILURE.HOST_UNSUPPORTED,
        "pluginDataRoot is unavailable outside an owned restore",
        STATUS.UNSUPPORTED,
      );
    }
    const snapshots = authorizePrivateDirectory(
      expectedSnapshotRoot,
      "snapshot",
      directoryAuthority,
      { exclusiveDescendantIntegrity: true },
    );
    const observedCoverage = observeSnapshotMetadataCoverage({
      snapshotMetadataProbe,
      pluginDataRoot: expectedPluginDataRoot,
      snapshotRoot: expectedSnapshotRoot,
    });
    if (
      pathKey(pluginData) !== pathKey(expectedPluginDataRoot) ||
      pathKey(snapshots) !== pathKey(expectedSnapshotRoot) ||
      canonicalJson(observedCoverage) !== canonicalJson(metadataCoverage)
    ) {
      fail(FAILURE.HOST_UNSUPPORTED, "snapshot provider identity or metadata coverage changed", STATUS.UNSUPPORTED);
    }
    ensureSnapshotRootClosed(snapshots);
  };
  const snapshotPath = (externalId) => path.join(expectedSnapshotRoot, requireExternalSnapshotId(externalId));
  const stagePath = (externalId) => path.join(expectedSnapshotRoot, `stage_${requireExternalSnapshotId(externalId)}`);
  const disposalPath = (externalId) => path.join(expectedSnapshotRoot, `dispose_${requireExternalSnapshotId(externalId)}`);

  const requireCommon = (
    input,
    { allowOmittedPluginDataRoot = false, allowInterruptedRestore = false } = {},
  ) => {
    if (
      (
        (!allowOmittedPluginDataRoot || input.plugin_data_root !== undefined) &&
        input.plugin_data_root !== expectedPluginDataRoot
      ) ||
      input.capability_id !== capability_id ||
      typeof input.operation_id !== "string" ||
      typeof input.owner_epoch !== "string" ||
      typeof input.effect_id !== "string"
    ) fail(FAILURE.HOST_UNSUPPORTED, "snapshot effect is not capability-bound", STATUS.UNSUPPORTED);
    effectUuid(input.effect_id);
    requireLease(input, expectedPluginDataRoot);
    revalidateProviderRoots({
      interruptedRestoreEffectId: allowInterruptedRestore ? input.effect_id : undefined,
    });
  };

  const qualify = (input) => {
    if (
      input.plugin_data_root !== expectedPluginDataRoot ||
      input.required_guarantee !== "FULL_PACKAGE_AND_PLUGIN_DATA_FILESYSTEM_BYTE_METADATA_SNAPSHOT" ||
      input.max_entries !== LIMITS.maxEntries ||
      input.max_total_bytes !== LIMITS.maxTreeBytes ||
      input.max_file_bytes !== LIMITS.maxFileBytes
    ) fail(FAILURE.HOST_UNSUPPORTED, "snapshot qualification is outside the supported bounds", STATUS.UNSUPPORTED);
    revalidateProviderRoots({ interruptedRestoreEffectId: null });
    const preimage = {
      status: "FULL_FILESYSTEM_SNAPSHOT",
      plugin_data_root: expectedPluginDataRoot,
      capability_id,
      max_entries: LIMITS.maxEntries,
      max_total_bytes: LIMITS.maxTreeBytes,
      max_file_bytes: LIMITS.maxFileBytes,
      ...closedCoverage(metadataCoverage),
    };
    return {
      ...preimage,
      receipt_hash: hashJson("PLUGIN_LIFECYCLE_V3_DATA_CAPABILITY_RECEIPT", preimage),
    };
  };

  const capture = (input) => {
    requireCommon(input);
    if (
      input.max_entries !== LIMITS.maxEntries ||
      input.max_total_bytes !== LIMITS.maxTreeBytes ||
      input.max_file_bytes !== LIMITS.maxFileBytes ||
      !coverageMatches(input, metadataCoverage)
    ) fail(FAILURE.HOST_UNSUPPORTED, "snapshot capture coverage changed", STATUS.UNSUPPORTED);
    const externalId = externalSnapshotId(input.effect_id);
    const finalRoot = snapshotPath(externalId);
    const stageRoot = stagePath(externalId);
    if (fs.existsSync(finalRoot)) {
      if (fs.existsSync(stageRoot)) fail(FAILURE.STATE_CORRUPT, "snapshot capture has both staged and published state");
      return captureReceipt(capability_id, input, snapshotIdentity(finalRoot), metadataCoverage);
    }
    if (fs.existsSync(stageRoot)) {
      const staged = snapshotIdentity(stageRoot);
      const source = snapshotIdentity(expectedPluginDataRoot);
      if (staged.snapshot_hash !== source.snapshot_hash) {
        removeOwnedTree(stageRoot, expectedSnapshotRoot);
        durableFsyncDirectory(expectedSnapshotRoot);
        return capture(input);
      }
      const sourceAfter = snapshotIdentity(expectedPluginDataRoot);
      if (sourceAfter.snapshot_hash !== source.snapshot_hash) {
        fail(FAILURE.PLUGIN_DATA_CHANGED, "PLUGIN_DATA changed while its staged snapshot was reconciled");
      }
      durablePublishDirectory(stageRoot, finalRoot);
      return captureReceipt(capability_id, input, snapshotIdentity(finalRoot), metadataCoverage);
    }
    const identity = snapshotIdentity(expectedPluginDataRoot);
    copyTreeWithRootMode(expectedPluginDataRoot, stageRoot, identity);
    const sourceAfter = snapshotIdentity(expectedPluginDataRoot);
    if (sourceAfter.snapshot_hash !== identity.snapshot_hash) {
      fail(FAILURE.PLUGIN_DATA_CHANGED, "PLUGIN_DATA changed while its snapshot was captured");
    }
    durablePublishDirectory(stageRoot, finalRoot);
    const published = snapshotIdentity(finalRoot);
    if (published.snapshot_hash !== identity.snapshot_hash) {
      fail(FAILURE.STATE_CORRUPT, "published snapshot identity differs");
    }
    return captureReceipt(capability_id, input, published, metadataCoverage);
  };

  const compare = (input) => {
    requireCommon(input);
    const snapshot = snapshotIdentity(snapshotPath(input.external_snapshot_id));
    if (snapshot.snapshot_hash !== input.snapshot_hash) fail(FAILURE.STATE_CORRUPT, "snapshot identity differs");
    const current = snapshotIdentity(expectedPluginDataRoot);
    return comparisonReceipt(
      capability_id,
      input,
      current.snapshot_hash === snapshot.snapshot_hash ? "MATCH" : "DIFF",
      current.snapshot_hash,
    );
  };

  const finishRestoration = (input) => {
    requireCommon(input, { allowInterruptedRestore: true });
    const snapshot = snapshotIdentity(snapshotPath(input.external_snapshot_id));
    if (snapshot.snapshot_hash !== input.snapshot_hash) fail(FAILURE.STATE_CORRUPT, "restoration snapshot identity differs");
    if (typeof input.expected_current_token !== "string" || input.expected_current_token.length === 0) {
      fail(FAILURE.PLUGIN_DATA_CHANGED, "restoration lacks an expected current token");
    }
    const paths = restorePaths(input.effect_id);
    const currentExists = fs.existsSync(expectedPluginDataRoot);
    const stageExists = fs.existsSync(paths.stage);
    const backupExists = fs.existsSync(paths.backup);
    if (currentExists) {
      const current = snapshotIdentity(expectedPluginDataRoot);
      if (current.snapshot_hash === snapshot.snapshot_hash) {
        if (stageExists) {
          inspectTree(paths.stage);
          removeOwnedTree(paths.stage, paths.parent);
        }
        if (backupExists) {
          const backup = snapshotIdentity(paths.backup);
          if (backup.snapshot_hash !== input.expected_current_token) {
            fail(FAILURE.PLUGIN_DATA_CHANGED, "restore backup does not match the expected current token");
          }
          removeOwnedTree(paths.backup, paths.parent);
        }
        durableFsyncDirectory(paths.parent);
        return mutationReceipt(capability_id, input, "RESTORE", "RESTORED");
      }
      if (backupExists) fail(FAILURE.PLUGIN_DATA_CHANGED, "PLUGIN_DATA changed during interrupted restoration");
      if (current.snapshot_hash !== input.expected_current_token) {
        fail(FAILURE.PLUGIN_DATA_CHANGED, "PLUGIN_DATA changed before restoration");
      }
    } else if (!backupExists) {
      fail(FAILURE.PLUGIN_DATA_CHANGED, "PLUGIN_DATA disappeared before restoration");
    }
    if (backupExists) {
      const backup = snapshotIdentity(paths.backup);
      if (backup.snapshot_hash !== input.expected_current_token) {
        fail(FAILURE.PLUGIN_DATA_CHANGED, "restore backup does not match the expected current token");
      }
    }

    if (stageExists) {
      const staged = snapshotIdentity(paths.stage);
      if (staged.snapshot_hash !== snapshot.snapshot_hash) {
        removeOwnedTree(paths.stage, paths.parent);
        durableFsyncDirectory(paths.parent);
        copyTreeWithRootMode(snapshot.root, paths.stage, snapshot);
      }
    } else {
      copyTreeWithRootMode(snapshot.root, paths.stage, snapshot);
    }
    durableFsyncDirectory(paths.parent);
    if (fs.existsSync(expectedPluginDataRoot)) {
      fs.renameSync(expectedPluginDataRoot, paths.backup);
      durableFsyncDirectory(paths.parent);
    }
    fs.renameSync(paths.stage, expectedPluginDataRoot);
    durableFsyncDirectory(paths.parent);
    const restored = snapshotIdentity(expectedPluginDataRoot);
    if (restored.snapshot_hash !== snapshot.snapshot_hash) fail(FAILURE.ROLLBACK_FAILED, "restored PLUGIN_DATA differs");
    if (fs.existsSync(paths.backup)) {
      inspectTree(paths.backup);
      removeOwnedTree(paths.backup, paths.parent);
      durableFsyncDirectory(paths.parent);
    }
    return mutationReceipt(capability_id, input, "RESTORE", "RESTORED");
  };

  const dispose = (input) => {
    requireCommon(input, { allowOmittedPluginDataRoot: true });
    const finalRoot = snapshotPath(input.external_snapshot_id);
    const quarantine = disposalPath(input.external_snapshot_id);
    if (fs.existsSync(finalRoot) && fs.existsSync(quarantine)) {
      fail(FAILURE.STATE_CORRUPT, "snapshot disposal has duplicate live state");
    }
    if (fs.existsSync(finalRoot)) {
      const identity = snapshotIdentity(finalRoot);
      if (identity.snapshot_hash !== input.snapshot_hash) fail(FAILURE.STATE_CORRUPT, "disposed snapshot identity differs");
      fs.renameSync(finalRoot, quarantine);
      durableFsyncDirectory(expectedSnapshotRoot);
    }
    if (fs.existsSync(quarantine)) {
      const identity = snapshotIdentity(quarantine);
      if (identity.snapshot_hash !== input.snapshot_hash) fail(FAILURE.STATE_CORRUPT, "snapshot quarantine identity differs");
      removeOwnedTree(quarantine, expectedSnapshotRoot);
      durableFsyncDirectory(expectedSnapshotRoot);
    }
    return mutationReceipt(capability_id, input, "DISPOSE", "DISPOSED");
  };

  const reconcile = (input) => {
    requireCommon(input, { allowInterruptedRestore: input.phase === "RESTORE" });
    if (input.phase === "CAPTURE") {
      if (!coverageMatches(input, metadataCoverage)) fail(FAILURE.HOST_UNSUPPORTED, "snapshot reconciliation coverage changed", STATUS.UNSUPPORTED);
      const finalRoot = snapshotPath(externalSnapshotId(input.effect_id));
      const stageRoot = stagePath(externalSnapshotId(input.effect_id));
      if (fs.existsSync(finalRoot) && fs.existsSync(stageRoot)) {
        fail(FAILURE.STATE_CORRUPT, "snapshot reconciliation has both staged and published state");
      }
      if (!fs.existsSync(finalRoot)) {
        return captureReceipt(capability_id, input, null, metadataCoverage, "NOT_APPLIED");
      }
      return captureReceipt(capability_id, input, snapshotIdentity(finalRoot), metadataCoverage);
    }
    if (input.phase === "RESTORE") {
      const snapshot = snapshotIdentity(snapshotPath(input.external_snapshot_id));
      if (snapshot.snapshot_hash !== input.snapshot_hash) fail(FAILURE.STATE_CORRUPT, "restoration snapshot identity differs");
      if (
        fs.existsSync(expectedPluginDataRoot) &&
        snapshotIdentity(expectedPluginDataRoot).snapshot_hash === snapshot.snapshot_hash
      ) {
        return finishRestoration(input);
      }
      const paths = restorePaths(input.effect_id);
      if (fs.existsSync(paths.stage) || fs.existsSync(paths.backup)) return finishRestoration(input);
      return mutationReceipt(capability_id, input, "RESTORE", "NOT_APPLIED");
    }
    if (input.phase === "DISPOSE") {
      const finalRoot = snapshotPath(input.external_snapshot_id);
      const quarantine = disposalPath(input.external_snapshot_id);
      if (fs.existsSync(quarantine)) return dispose(input);
      return mutationReceipt(
        capability_id,
        input,
        "DISPOSE",
        fs.existsSync(finalRoot) ? "NOT_APPLIED" : "DISPOSED",
      );
    }
    fail(FAILURE.INVALID_INPUT, "snapshot reconciliation phase is invalid");
  };

  return Object.freeze({ capability_id, qualify, capture, compare, restore: finishRestoration, dispose, reconcile });
}

export function createExplicitHumanTrustPort({ requestApproval, capabilityId = TRUST_CAPABILITY }) {
  const capability_id = requireCapabilityId(capabilityId, "human trust");
  const request = (input) => {
    if (input.capability_id !== capability_id) {
      fail(FAILURE.TRUST_UNAVAILABLE, "human trust request is not capability-bound", STATUS.UNSUPPORTED);
    }
    const decision = invokeSync(
      requestApproval,
      {
        operation_id: input.operation_id,
        prepared_id: input.prepared_id,
        selector: input.selector,
        previous_package_hash: input.previous_subject_hash,
        proposed_package_hash: input.subject_hash,
        trust_nonce: input.trust_nonce,
        decision_required: "EXPLICIT_HUMAN_TRUST",
      },
      "explicit human trust",
    );
    exactFields(
      decision,
      ["decision", "explicit_human", "previous_package_hash", "proposed_package_hash", "trust_nonce"],
      "explicit human trust decision",
    );
    if (
      !["TRUSTED", "DECLINED"].includes(decision.decision) ||
      decision.explicit_human !== true ||
      decision.previous_package_hash !== input.previous_subject_hash ||
      decision.proposed_package_hash !== input.subject_hash ||
      decision.trust_nonce !== input.trust_nonce
    ) fail(FAILURE.TRUST_UNAVAILABLE, "human trust decision is not hash-bound", STATUS.UNSUPPORTED);
    const preimage = {
      status: decision.decision,
      operation_id: input.operation_id,
      prepared_id: input.prepared_id,
      selector: input.selector,
      subject_hash: input.subject_hash,
      previous_subject_hash: input.previous_subject_hash,
      trust_nonce: input.trust_nonce,
    };
    return {
      ...preimage,
      receipt_hash: hashJson("PLUGIN_LIFECYCLE_V3_TRUST_RECEIPT", preimage),
    };
  };
  return Object.freeze({ capability_id, request });
}

function executableFileIdentity(value) {
  const resolved = canonicalAbsolute(value, "management launcher");
  const stat = fs.lstatSync(resolved, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(LIMITS.maxFileBytes)) {
    fail(FAILURE.UNSAFE_PATH, "management launcher is not one bounded ordinary file");
  }
  const real = fs.realpathSync.native(resolved);
  if (pathKey(real) !== pathKey(resolved)) fail(FAILURE.UNSAFE_PATH, "management launcher resolves through an alias");
  const bytes = fs.readFileSync(real);
  const contentHash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  return {
    path: real,
    content_hash: contentHash,
    signature: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"),
  };
}

export function createExternalInstalledVerificationPort({
  launcherPath,
  run,
  controlledRoots = [],
  capabilityId = null,
}) {
  const launcher = executableFileIdentity(launcherPath);
  for (const root of controlledRoots) {
    if (overlaps(launcher.path, root)) {
      fail(FAILURE.UNSAFE_PATH, "management launcher is inside a replaceable or controlled tree");
    }
  }
  const capability_id = requireCapabilityId(
    capabilityId ?? `${VERIFICATION_CAPABILITY}:${launcher.content_hash}`,
    "installed verification",
  );
  const verify = (check, input) => {
    if (
      input.capability_id !== capability_id ||
      typeof input.installed_root !== "string" ||
      overlaps(launcher.path, input.installed_root)
    ) fail(FAILURE.HOST_UNSUPPORTED, "verification launcher is not outside the installed package", STATUS.UNSUPPORTED);
    const before = executableFileIdentity(launcher.path);
    if (canonicalJson(before) !== canonicalJson(launcher)) {
      fail(FAILURE.HOST_UNSUPPORTED, "management launcher identity changed", STATUS.UNSUPPORTED);
    }
    const proof = invokeSync(
      run,
      {
        launcher_path: launcher.path,
        launcher_hash: launcher.content_hash,
        operation_id: input.operation_id,
        prepared_id: input.prepared_id,
        installed_root: input.installed_root,
        selector: input.selector,
        package_hash: input.package_hash,
        check,
      },
      `installed ${check} verification`,
    );
    exactFields(
      proof,
      [
        "executed",
        "ok",
        "launcher_path",
        "launcher_hash",
        "operation_id",
        "prepared_id",
        "installed_root",
        "selector",
        "package_hash",
        "check",
      ],
      "installed verification execution proof",
    );
    if (
      proof.executed !== true ||
      typeof proof.ok !== "boolean" ||
      proof.launcher_path !== launcher.path ||
      proof.launcher_hash !== launcher.content_hash ||
      proof.operation_id !== input.operation_id ||
      proof.prepared_id !== input.prepared_id ||
      proof.installed_root !== input.installed_root ||
      proof.selector !== input.selector ||
      proof.package_hash !== input.package_hash ||
      proof.check !== check
    ) fail(FAILURE.HOST_UNSUPPORTED, "installed verification did not execute the bound version", STATUS.UNSUPPORTED);
    const after = executableFileIdentity(launcher.path);
    if (canonicalJson(after) !== canonicalJson(launcher)) {
      fail(FAILURE.HOST_UNSUPPORTED, "management launcher changed during verification", STATUS.UNSUPPORTED);
    }
    const preimage = {
      ok: proof.ok,
      operation_id: input.operation_id,
      prepared_id: input.prepared_id,
      selector: input.selector,
      package_hash: input.package_hash,
      check,
    };
    return {
      ...preimage,
      result_hash: hashJson("PLUGIN_LIFECYCLE_V3_VERIFICATION_RECEIPT", preimage),
    };
  };
  return Object.freeze({
    capability_id,
    health: (input) => verify("health", input),
    replay: (input) => verify("replay", input),
    integrity: (input) => verify("integrity", input),
  });
}

function requireExactPort(port, methods, label) {
  if (!isPlainObject(port)) fail(FAILURE.HOST_UNSUPPORTED, `${label} provider is unavailable`, STATUS.UNSUPPORTED);
  requireCapabilityId(port.capability_id, label);
  if (methods.some((method) => typeof port[method] !== "function")) {
    fail(FAILURE.HOST_UNSUPPORTED, `${label} provider is incomplete`, STATUS.UNSUPPORTED);
  }
  return port;
}

export function composeProductionLifecycleOptions(options) {
  if (!isPlainObject(options)) fail(FAILURE.INVALID_INPUT, "production lifecycle options must be an object");
  const { production, ...runtimeOptions } = options;
  if (!isPlainObject(production)) {
    fail(FAILURE.HOST_UNSUPPORTED, "production lifecycle providers are unavailable", STATUS.UNSUPPORTED);
  }
  const allowedProductionFields = new Set([
    "privateRootPort",
    "dataSnapshotPort",
    "snapshotRoot",
    "directoryAuthority",
    "snapshotMetadataProbe",
    "quiescencePort",
    "trustPort",
    "requestHumanTrust",
    "trustCapabilityId",
    "verificationPort",
    "verificationLauncher",
    "verificationCapabilityId",
    "migrationPort",
  ]);
  if (Object.keys(production).some((key) => !allowedProductionFields.has(key))) {
    fail(FAILURE.INVALID_INPUT, "production lifecycle providers contain unsupported fields");
  }
  for (const field of [
    "privateRootPort",
    "dataSnapshotPort",
    "quiescencePort",
    "trustPort",
    "verificationPort",
    "migrationPort",
  ]) {
    if (runtimeOptions[field] !== undefined && runtimeOptions[field] !== null) {
      fail(FAILURE.INVALID_INPUT, `${field} must be supplied by the production composition`);
    }
  }
  const lifecycleRoot = canonicalAbsolute(runtimeOptions.lifecycleRoot, "lifecycleRoot");
  const pluginDataRoot = canonicalDirectoryOrMissingLeaf(
    runtimeOptions.pluginDataRoot,
    "pluginDataRoot",
  );
  const controlledRoots = [
    lifecycleRoot,
    pluginDataRoot,
    runtimeOptions.codexExecutable,
    runtimeOptions.cwd,
    runtimeOptions.env?.CODEX_HOME,
  ].filter((value) => typeof value === "string");
  const privateRootPort = production.privateRootPort ?? createProductionPrivateRootPort({
    lifecycleRoot,
    directoryAuthority: production.directoryAuthority ?? null,
  });
  const dataSnapshotPort = production.dataSnapshotPort ?? (
    production.snapshotRoot === undefined
      ? null
      : createProductionDataSnapshotPort({
          pluginDataRoot,
          snapshotRoot: production.snapshotRoot,
          controlledRoots,
          directoryAuthority: production.directoryAuthority ?? null,
          snapshotMetadataProbe: production.snapshotMetadataProbe ?? null,
        })
  );
  const trustPort = production.trustPort ?? (
    production.requestHumanTrust === undefined
      ? null
      : createExplicitHumanTrustPort({
          requestApproval: production.requestHumanTrust,
          capabilityId: production.trustCapabilityId ?? TRUST_CAPABILITY,
        })
  );
  const verificationPort = production.verificationPort ?? (
    production.verificationLauncher === undefined
      ? null
      : createExternalInstalledVerificationPort({
          ...production.verificationLauncher,
          controlledRoots,
          capabilityId: production.verificationCapabilityId ?? null,
        })
  );
  return {
    ...runtimeOptions,
    privateRootPort: requireExactPort(privateRootPort, ["qualify", "revalidate"], "private root"),
    dataSnapshotPort: dataSnapshotPort === null
      ? null
      : requireExactPort(dataSnapshotPort, ["qualify", "capture", "compare", "restore", "reconcile", "dispose"], "data snapshot"),
    quiescencePort: production.quiescencePort === undefined || production.quiescencePort === null
      ? null
      : requireExactPort(
          production.quiescencePort,
          ["acquire", "revalidate", "renew", "recover", "release", "reconcile"],
          "quiescence",
        ),
    trustPort: trustPort === null ? null : requireExactPort(trustPort, ["request"], "human trust"),
    verificationPort: requireExactPort(
      verificationPort,
      ["health", "replay", "integrity"],
      "installed verification",
    ),
    migrationPort: production.migrationPort === undefined || production.migrationPort === null
      ? null
      : requireExactPort(
          production.migrationPort,
          ["apply", "rollback", "reconcile", "verifyCompatible"],
          "migration",
        ),
  };
}
