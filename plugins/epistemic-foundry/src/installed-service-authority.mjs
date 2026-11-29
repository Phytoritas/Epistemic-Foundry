import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { types as utilTypes } from "node:util";

import {
  LOCAL_INSTALLED_SERVICE_CAPABILITIES,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
  LOCAL_INSTALLED_SERVICE_PROFILE_ID,
} from "./foundry-kernel/capabilities/local-installed-service-profile.mjs";
import { MutationAdmissionError } from "./plugin-host/mcp/write/admission.mjs";
import {
  CATALOG_SET_ID,
  GLOBAL_EXACT_COUNT,
  PROTOCOL_VERSION,
  catalogSetMetadata,
  mergedToolDescriptors,
  mutatingToolDescriptors,
} from "./plugin-host/mcp/write/catalog-set.mjs";
import {
  installedForgeMutationProfile,
  installedForgeRouteNames,
} from "./plugin-host/mcp/write/installed-forge-routes.mjs";
import {
  PATH_BOUNDARY,
  readRootIdentity,
  resolvePluginPaths,
  rootIdentitiesEqual,
} from "./plugin-host/paths/path-resolution.mjs";
import { loadLocalStdioBinding } from "./plugin-host/mcp/read/local-stdio-binding.mjs";
import {
  INSTALLED_RESEARCH_WORKSPACE_ID,
  INSTALLED_RESEARCH_WORKSPACE_ROOT,
} from "./installed-workspace-binding.mjs";
import { observePluginPayload } from "./runtime-observation.mjs";

const EXPECTED_PROFILE_ID = "LOCAL_INSTALLED_SERVICE_PROFILE_V1";
const EXPECTED_PRINCIPAL_ID = "SVC-PLUGIN-ALPHA-LOCAL-STDIO";
const EXPECTED_PRINCIPAL_TYPE = "service";
const EXPECTED_CAPABILITIES = Object.freeze([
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
]);
const EXPECTED_CATALOGS = Object.freeze([
  Object.freeze({ catalogId: "MCP-T01-CATALOG", exactCount: 13 }),
  Object.freeze({ catalogId: "MCP-T02-CATALOG", exactCount: 11 }),
]);
const EXPECTED_MERGE_ORDER = Object.freeze([
  "MCP-T01-CATALOG",
  "MCP-T02-CATALOG",
]);
const EXPECTED_TOOLS = Object.freeze([
  ["foundry.status", "PURE_READ", "mcp.read.status"],
  ["foundry.health", "PURE_READ", "mcp.read.health"],
  ["foundry.session.get", "PURE_READ", "mcp.read.session"],
  ["foundry.artifact.get", "PURE_READ", "mcp.read.artifact"],
  ["foundry.claim.get", "PURE_READ", "mcp.read.claim"],
  ["foundry.atlas.query", "PURE_READ", "mcp.read.atlas"],
  ["foundry.passport.get", "PURE_READ", "mcp.read.passport"],
  ["foundry.replay.diff", "PURE_READ", "mcp.read.replay"],
  ["foundry.map.query", "PURE_READ", "mcp.read.map"],
  ["foundry.frame.compile", "DURABLE_PLAN_ARTIFACT", "mcp.plan.frame"],
  ["foundry.search.plan", "DURABLE_PLAN_ARTIFACT", "mcp.plan.search"],
  ["foundry.parliament.plan", "DURABLE_PLAN_ARTIFACT", "mcp.plan.parliament"],
  ["foundry.validation.plan", "DURABLE_PLAN_ARTIFACT", "mcp.plan.validation"],
  ["foundry.session.transition", "MUTATING_EFFECT", "mcp.write.session"],
  ["foundry.corpus.register", "MUTATING_EFFECT", "mcp.write.corpus"],
  ["foundry.search.execute", "MUTATING_EFFECT", "mcp.write.search"],
  ["foundry.claim.promote", "MUTATING_EFFECT", "mcp.write.promotion"],
  ["foundry.parliament.execute", "MUTATING_EFFECT", "mcp.write.parliament"],
  ["foundry.validation.execute", "MUTATING_EFFECT", "mcp.write.validation"],
  ["foundry.passport.publish", "MUTATING_EFFECT", "mcp.write.passport"],
  ["foundry.memory.write", "MUTATING_EFFECT", "mcp.write.memory"],
  ["foundry.skill.activate", "MUTATING_EFFECT", "mcp.write.skill"],
  ["foundry.work.classify", "MUTATING_EFFECT", "mcp.write.classification"],
  ["foundry.session.open", "MUTATING_EFFECT", "mcp.write.session"],
]);
const EXPECTED_ROUTES = Object.freeze([
  Object.freeze({
    key: "classificationToolName",
    name: "foundry.work.classify",
    capability: "mcp.write.classification",
  }),
  Object.freeze({
    key: "openToolName",
    name: "foundry.session.open",
    capability: "mcp.write.session",
  }),
  Object.freeze({
    key: "transitionToolName",
    name: "foundry.session.transition",
    capability: "mcp.write.session",
  }),
]);
const EXPECTED_ROUTE_KEYS = new Set(
  EXPECTED_ROUTES.map(({ key }) => key),
);
const INSTALLED_READ_CAPABILITIES = new Set(
  EXPECTED_CAPABILITIES.filter((capability) => capability.startsWith("mcp.read.")),
);
const PROFILE_AUTH_FIELDS = new Set([
  "principal_id",
  "principal_type",
  "workspace_id",
  "capabilities",
]);
const PINNED_BOUNDARIES = Object.freeze([
  PATH_BOUNDARY.PLUGIN_ROOT,
  PATH_BOUNDARY.PLUGIN_DATA,
  PATH_BOUNDARY.WORKSPACE_ROOT,
]);
const WORKSPACE_DENIED_MESSAGE =
  "the installed service workspace binding is denied";
const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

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

const workspaceSelectorQualified = (value) =>
  typeof value === "string" &&
  value.length >= 3 &&
  value.length <= 128 &&
  !/\p{Cc}/u.test(value) &&
  hasOnlyUnicodeScalars(value);

const readInstalledEnvironment = () => {
  const values = {
    pluginRoot: PLUGIN_ROOT,
    pluginData: process.env.PLUGIN_DATA,
    workspaceRoot: process.env.EFOUNDRY_WORKSPACE_ROOT,
    workspaceSelector: process.env.EFOUNDRY_WORKSPACE_ID,
  };
  if (
    Object.values(values).some(
      (value) => typeof value !== "string" || value.length === 0,
    ) ||
    !workspaceSelectorQualified(values.workspaceSelector)
  ) {
    return null;
  }
  return Object.freeze(values);
};

const exactStringArray = (candidate, expected) => {
  if (
    !Array.isArray(candidate) ||
    utilTypes.isProxy(candidate) ||
    Object.getPrototypeOf(candidate) !== Array.prototype ||
    candidate.length !== expected.length ||
    Reflect.ownKeys(candidate).length !== expected.length + 1
  ) {
    return false;
  }
  return expected.every(
    (value, index) =>
      Object.hasOwn(candidate, index) && candidate[index] === value,
  );
};

const profileAuthenticationQualified = (candidate, workspaceSelector) => {
  if (!isPlainRecord(candidate)) return false;
  const keys = Reflect.ownKeys(candidate);
  if (
    keys.length !== PROFILE_AUTH_FIELDS.size ||
    keys.some(
      (key) => typeof key !== "string" || !PROFILE_AUTH_FIELDS.has(key),
    )
  ) {
    return false;
  }
  const values = {};
  for (const key of PROFILE_AUTH_FIELDS) {
    const descriptor = Object.getOwnPropertyDescriptor(candidate, key);
    if (descriptor === undefined || !("value" in descriptor)) return false;
    values[key] = descriptor.value;
  }
  return (
    values.principal_id === EXPECTED_PRINCIPAL_ID &&
    values.principal_type === EXPECTED_PRINCIPAL_TYPE &&
    values.workspace_id === workspaceSelector &&
    exactStringArray(values.capabilities, EXPECTED_CAPABILITIES)
  );
};

const catalogQualified = () => {
  if (
    LOCAL_INSTALLED_SERVICE_PROFILE_ID !== EXPECTED_PROFILE_ID ||
    LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID !== EXPECTED_PRINCIPAL_ID ||
    LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE !== EXPECTED_PRINCIPAL_TYPE ||
    !exactStringArray(
      LOCAL_INSTALLED_SERVICE_CAPABILITIES,
      EXPECTED_CAPABILITIES,
    ) ||
    CATALOG_SET_ID !== "MCP-CATALOG-SET" ||
    PROTOCOL_VERSION !== "2026-07-28" ||
    GLOBAL_EXACT_COUNT !== 24
  ) {
    return false;
  }

  const metadata = catalogSetMetadata();
  const merged = mergedToolDescriptors();
  const mutating = mutatingToolDescriptors();
  if (
    !isPlainRecord(metadata) ||
    metadata.set_id !== "MCP-CATALOG-SET" ||
    metadata.global_exact_count !== 24 ||
    !exactStringArray(metadata.merge_order, EXPECTED_MERGE_ORDER) ||
    !Array.isArray(metadata.catalogs) ||
    metadata.catalogs.length !== EXPECTED_CATALOGS.length ||
    !Array.isArray(merged) ||
    merged.length !== 24 ||
    !Array.isArray(mutating) ||
    mutating.length !== 11
  ) {
    return false;
  }
  for (let index = 0; index < EXPECTED_CATALOGS.length; index += 1) {
    const observed = metadata.catalogs[index];
    const expected = EXPECTED_CATALOGS[index];
    if (
      !isPlainRecord(observed) ||
      observed.catalog_id !== expected.catalogId ||
      observed.exact_count !== expected.exactCount
    ) {
      return false;
    }
  }

  const descriptorsByName = new Map();
  for (let index = 0; index < EXPECTED_TOOLS.length; index += 1) {
    const descriptor = merged[index];
    const [expectedName, expectedSideEffectClass, expectedCapability] =
      EXPECTED_TOOLS[index];
    if (
      !isPlainRecord(descriptor) ||
      descriptor.name !== expectedName ||
      descriptorsByName.has(descriptor.name) ||
      descriptor.annotations?.sideEffectClass !== expectedSideEffectClass ||
      descriptor.annotations?.capability !== expectedCapability
    ) {
      return false;
    }
    descriptorsByName.set(descriptor.name, descriptor);
  }

  const expectedMutationNames = EXPECTED_TOOLS
    .filter(([, sideEffectClass]) => sideEffectClass === "MUTATING_EFFECT")
    .map(([name]) => name);
  if (
    !exactStringArray(
      mutating.map((descriptor) => descriptor.name),
      expectedMutationNames,
    )
  ) {
    return false;
  }
  const mutationProfile = installedForgeMutationProfile();
  if (
    !isPlainRecord(mutationProfile) ||
    mutationProfile.state !== "READY" ||
    mutationProfile.reason !== null ||
    !exactStringArray(mutationProfile.boundToolNames, expectedMutationNames) ||
    !exactStringArray(mutationProfile.unboundToolNames, [])
  ) {
    return false;
  }

  const routeNames = installedForgeRouteNames();
  if (!isPlainRecord(routeNames)) return false;
  const observedRouteKeys = Reflect.ownKeys(routeNames);
  if (
    observedRouteKeys.length !== EXPECTED_ROUTE_KEYS.size ||
    observedRouteKeys.some(
      (key) => typeof key !== "string" || !EXPECTED_ROUTE_KEYS.has(key),
    )
  ) {
    return false;
  }
  for (const expected of EXPECTED_ROUTES) {
    const routeDescriptor = Object.getOwnPropertyDescriptor(
      routeNames,
      expected.key,
    );
    if (
      routeDescriptor === undefined ||
      !("value" in routeDescriptor) ||
      routeDescriptor.value !== expected.name
    ) {
      return false;
    }
    const descriptor = descriptorsByName.get(expected.name);
    if (descriptor?.annotations?.capability !== expected.capability) return false;
  }
  return true;
};

const pinRootIdentities = (resolution) =>
  Object.freeze(
    Object.fromEntries(
      PINNED_BOUNDARIES.map((boundary) => [
        boundary,
        readRootIdentity(resolution, boundary),
      ]),
    ),
  );

const workspaceDenied = () => {
  throw new MutationAdmissionError(
    "WORKSPACE_DENIED",
    WORKSPACE_DENIED_MESSAGE,
  );
};

/**
 * Adopt the workspace selector of an authenticated persisted store.
 *
 * Managed entrypoints first overwrite project-local selectors with the fixed
 * paper-curation binding.  A caller may nevertheless provide a store created
 * before that selector was canonicalized.  The store is compatible only when
 * its LOCAL_STDIO_READ_V1 document authenticates against the same fixed
 * workspace root and the exact injected PLUGIN_DATA root.  Invalid, expired,
 * tampered, or differently rooted bindings are ignored, leaving the canonical
 * selector in place so the normal authority checks still fail closed.
 */
export function adoptInstalledPersistedWorkspaceBinding(
  environment,
  { clock = () => new Date().toISOString() } = {},
) {
  if (
    environment === null ||
    typeof environment !== "object" ||
    Array.isArray(environment)
  ) {
    throw new TypeError("installed workspace environment must be an object");
  }
  if (
    environment.EFOUNDRY_WORKSPACE_ID !== INSTALLED_RESEARCH_WORKSPACE_ID ||
    environment.EFOUNDRY_WORKSPACE_ROOT !== INSTALLED_RESEARCH_WORKSPACE_ROOT ||
    typeof environment.PLUGIN_DATA !== "string" ||
    environment.PLUGIN_DATA.length === 0 ||
    typeof clock !== "function"
  ) {
    return null;
  }
  try {
    const resolution = resolvePluginPaths({
      pluginRoot: PLUGIN_ROOT,
      pluginData: environment.PLUGIN_DATA,
      workspaceRoot: environment.EFOUNDRY_WORKSPACE_ROOT,
    });
    const binding = loadLocalStdioBinding({ resolution, now: clock() });
    environment.EFOUNDRY_WORKSPACE_ID = binding.workspace_id;
    return binding.workspace_id;
  } catch {
    return null;
  }
}

/**
 * Verify installed bytes and pin roots without constructing caller authority.
 * Only a real CLI/MCP main module may bind this context to the Kernel profile.
 */
export function createInstalledLocalServiceContext() {
  try {
    const normalized = readInstalledEnvironment();
    if (normalized === null || !catalogQualified()) return null;

    const resolution = resolvePluginPaths({
      pluginRoot: normalized.pluginRoot,
      pluginData: normalized.pluginData,
      workspaceRoot: normalized.workspaceRoot,
    });
    const helperRealpath = realpathSync.native(fileURLToPath(import.meta.url));
    const expectedHelperRealpath = realpathSync.native(
      join(
        resolution.pluginRoot,
        "dist",
        "installed-service-authority.mjs",
      ),
    );
    if (helperRealpath !== expectedHelperRealpath) return null;

    if (observePluginPayload({ root: normalized.pluginRoot }).status !== "READY") {
      return null;
    }

    const pinnedIdentities = pinRootIdentities(resolution);
    const authorizeResolution = Object.freeze((freshResolution, workspaceId) => {
      try {
        if (workspaceId !== normalized.workspaceSelector) workspaceDenied();
        for (const boundary of PINNED_BOUNDARIES) {
          if (
            !rootIdentitiesEqual(
              readRootIdentity(freshResolution, boundary),
              pinnedIdentities[boundary],
            )
          ) {
            workspaceDenied();
          }
        }
      } catch {
        workspaceDenied();
      }
    });
    const authorizeCurrent = Object.freeze(() => {
      let currentResolution;
      try {
        currentResolution = resolvePluginPaths({
          pluginRoot: normalized.pluginRoot,
          pluginData: normalized.pluginData,
          workspaceRoot: normalized.workspaceRoot,
        });
      } catch {
        workspaceDenied();
      }
      authorizeResolution(currentResolution, normalized.workspaceSelector);
    });
    const authorizeRead = Object.freeze((capability, workspaceId) => {
      if (
        workspaceId !== normalized.workspaceSelector ||
        typeof capability !== "string" ||
        !INSTALLED_READ_CAPABILITIES.has(capability)
      ) {
        workspaceDenied();
      }
      authorizeCurrent();
    });
    const authenticateRead = Object.freeze(
      (capability, workspaceId, freshResolution) => {
        authorizeRead(capability, workspaceId);
        authorizeResolution(freshResolution, workspaceId);
        return Object.freeze({
          principal_id: EXPECTED_PRINCIPAL_ID,
          principal_type: EXPECTED_PRINCIPAL_TYPE,
          workspace_id: normalized.workspaceSelector,
          workspace_root: freshResolution.workspaceRoot,
          workspace_root_identity: readRootIdentity(
            freshResolution,
            PATH_BOUNDARY.WORKSPACE_ROOT,
          ),
          plugin_data_root_identity: readRootIdentity(
            freshResolution,
            PATH_BOUNDARY.PLUGIN_DATA,
          ),
          capabilities: Object.freeze([capability]),
        });
      },
    );
    const qualifyAuthentication = Object.freeze((candidate) =>
      profileAuthenticationQualified(candidate, normalized.workspaceSelector),
    );

    return Object.freeze({
      authorizeCurrent,
      authorizeRead,
      authenticateRead,
      authorizeResolution,
      qualifyAuthentication,
      workspaceId: normalized.workspaceSelector,
    });
  } catch {
    return null;
  }
}
