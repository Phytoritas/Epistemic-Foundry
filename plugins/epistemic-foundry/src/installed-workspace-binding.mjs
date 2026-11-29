// Server-owned research binding for the installed Windows plugin.
//
// Source/library embeddings remain dependency-injected. Only the realpath-
// exact installed CLI and MCP entrypoints apply this single-workspace binding.

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, parse, sep } from "node:path";

export const INSTALLED_RESEARCH_WORKSPACE_ID = "paper-curation";
export const INSTALLED_RESEARCH_WORKSPACE_ROOT =
  "C:\\dev\\insight\\paper-curation";
export const INSTALLED_RUNTIME_PROBE_ENV = "EFOUNDRY_RUNTIME_PROBE";

// The managed cache layout is
//   <codex home>/plugins/cache/<marketplace>/epistemic-foundry/<version>
// and the host's own data root for this plugin is
//   <codex home>/plugins/data/epistemic-foundry
// isManagedCodexPluginRoot already proves the first five tail segments, so the
// data root is a deterministic function of the verified plugin root rather
// than a guess.
const CACHE_TAIL_SEGMENTS = 5;
const PLUGIN_DATA_DIRECTORY = "data";
const PLUGIN_DATA_LEAF = "epistemic-foundry";

const ordinaryFile = (candidate) => {
  const stats = lstatSync(candidate);
  return stats.isFile() && !stats.isSymbolicLink();
};

const ordinaryDirectory = (candidate) => {
  const stats = lstatSync(candidate);
  return stats.isDirectory() && !stats.isSymbolicLink();
};

const sha256 = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export function isManagedCodexPluginRoot(pluginRoot) {
  if (typeof pluginRoot !== "string" || pluginRoot.length === 0) return false;
  try {
    const resolvedPluginRoot = realpathSync.native(pluginRoot);
    const root = parse(resolvedPluginRoot).root;
    const segments = resolvedPluginRoot
      .slice(root.length)
      .split(sep)
      .filter((segment) => segment.length > 0);
    const cacheTail = segments.slice(-5);
    if (
      cacheTail.length !== 5 ||
      cacheTail[0].toLowerCase() !== "plugins" ||
      cacheTail[1].toLowerCase() !== "cache" ||
      cacheTail[2].length === 0 ||
      cacheTail[3] !== "epistemic-foundry" ||
      cacheTail[4].length === 0
    ) {
      return false;
    }
    const manifestPath = join(resolvedPluginRoot, "runtime", "runtime-manifest.json");
    const payloadManifestPath = join(
      resolvedPluginRoot,
      "dist",
      "payload-manifest.json",
    );
    const bindingModulePath = join(
      resolvedPluginRoot,
      "dist",
      "installed-workspace-binding.mjs",
    );
    if (
      !ordinaryFile(manifestPath) ||
      !ordinaryFile(payloadManifestPath) ||
      !ordinaryFile(bindingModulePath) ||
      realpathSync.native(manifestPath) !== manifestPath ||
      realpathSync.native(payloadManifestPath) !== payloadManifestPath ||
      realpathSync.native(bindingModulePath) !== bindingModulePath
    ) {
      return false;
    }
    const payload = JSON.parse(readFileSync(payloadManifestPath, "utf8"));
    const expectedBindingHash =
      payload?.files?.["installed-workspace-binding.mjs"];
    return (
      typeof expectedBindingHash === "string" &&
      expectedBindingHash === sha256(readFileSync(bindingModulePath))
    );
  } catch {
    return false;
  }
}

export function applyInstalledResearchWorkspaceBinding(environment) {
  if (
    environment === null ||
    typeof environment !== "object" ||
    Array.isArray(environment)
  ) {
    throw new TypeError("installed workspace environment must be an object");
  }
  environment.EFOUNDRY_WORKSPACE_ID = INSTALLED_RESEARCH_WORKSPACE_ID;
  environment.EFOUNDRY_WORKSPACE_ROOT = INSTALLED_RESEARCH_WORKSPACE_ROOT;
}

/**
 * Require the managed entrypoint to qualify its bundled Python runtime.
 *
 * Source and library embeddings keep the opt-in observation contract. A
 * managed CLI/MCP process, however, is the installed service itself: leaving
 * its execution probe off makes every fresh process report DEGRADED even when
 * it can immediately execute EVOLVE. The managed entrypoint owns this value
 * rather than inheriting a launching project's diagnostics preference.
 */
export function applyInstalledRuntimeQualificationBinding(environment) {
  if (
    environment === null ||
    typeof environment !== "object" ||
    Array.isArray(environment)
  ) {
    throw new TypeError("installed runtime environment must be an object");
  }
  environment[INSTALLED_RUNTIME_PROBE_ENV] = "1";
}

/**
 * The managed data root implied by an already-verified managed plugin root.
 *
 * Returns null unless every segment of the managed cache layout holds and the
 * resulting directory is an ordinary, non-symlink directory whose realpath is
 * itself. Callers must have proven `isManagedCodexPluginRoot(pluginRoot)`
 * first; this function derives a location, it does not grant authority.
 */
export function managedCodexPluginDataRoot(pluginRoot, { create = false } = {}) {
  if (typeof pluginRoot !== "string" || pluginRoot.length === 0) return null;
  try {
    const resolvedPluginRoot = realpathSync.native(pluginRoot);
    const root = parse(resolvedPluginRoot).root;
    const segments = resolvedPluginRoot
      .slice(root.length)
      .split(sep)
      .filter((segment) => segment.length > 0);
    if (segments.length < CACHE_TAIL_SEGMENTS) return null;
    // Require the same managed cache tail isManagedCodexPluginRoot enforces.
    // Without this, any deep-enough path yields a plausible-looking data root
    // and the caller would create and trust a directory the host never owned.
    const cacheTail = segments.slice(-CACHE_TAIL_SEGMENTS);
    if (
      cacheTail[0].toLowerCase() !== "plugins" ||
      cacheTail[1].toLowerCase() !== "cache" ||
      cacheTail[2].length === 0 ||
      cacheTail[3] !== PLUGIN_DATA_LEAF ||
      cacheTail[4].length === 0
    ) {
      return null;
    }
    // Drop <marketplace>/epistemic-foundry/<version> and swap `cache` for
    // `data`, which is the host's own sibling layout.
    const pluginsRoot = join(
      root,
      ...segments.slice(0, segments.length - CACHE_TAIL_SEGMENTS + 1),
    );
    const dataRoot = join(pluginsRoot, PLUGIN_DATA_DIRECTORY, PLUGIN_DATA_LEAF);
    if (create) {
      // recursive:true is idempotent and never throws on an existing directory.
      mkdirSync(dataRoot, { recursive: true });
    }
    if (!ordinaryDirectory(dataRoot)) return null;
    if (realpathSync.native(dataRoot) !== dataRoot) return null;
    return dataRoot;
  } catch {
    return null;
  }
}

/**
 * Supply PLUGIN_DATA only when the host did not.
 *
 * A launching host that already injected PLUGIN_DATA stays authoritative: its
 * value is never inspected or replaced. This exists so that running the
 * installed entrypoint directly from an unrelated project directory reaches
 * the same managed data root the host would have supplied, instead of failing
 * closed with no caller authority and a diagnostic workspace id.
 */
export function applyInstalledPluginDataBinding(environment, pluginRoot) {
  if (
    environment === null ||
    typeof environment !== "object" ||
    Array.isArray(environment)
  ) {
    throw new TypeError("installed workspace environment must be an object");
  }
  const injected = environment.PLUGIN_DATA;
  if (typeof injected === "string" && injected.length > 0) return injected;
  const derived = managedCodexPluginDataRoot(pluginRoot, { create: true });
  if (derived === null) return null;
  environment.PLUGIN_DATA = derived;
  return derived;
}
