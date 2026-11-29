import { fileURLToPath } from "node:url";
import { FAILURE, STATUS } from "./plugin-lifecycle/core.mjs";
import { buildLifecyclePort } from "./plugin-lifecycle/runtime.mjs";
import { unsupportedCompositionPort } from "./plugin-lifecycle/contracts.mjs";
import { composeProductionLifecycleOptions } from "./plugin-lifecycle/production.mjs";

export {
  PRODUCTION_SNAPSHOT_METADATA_CLASSES,
  createExplicitHumanTrustPort,
  createExternalInstalledVerificationPort,
  createProductionDataSnapshotPort,
  createProductionPrivateRootPort,
} from "./plugin-lifecycle/production.mjs";

export const PLUGIN_LIFECYCLE_STATUS = STATUS;
export const PLUGIN_LIFECYCLE_FAILURE = FAILURE;

function lifecycleContractPath() {
  return fileURLToPath(new URL("./lifecycle-state.contract.json", import.meta.url));
}

/**
 * Create the synchronous private X01 Codex lifecycle port.
 *
 * Codex cache and configuration are never written directly. Mutating lifecycle
 * methods fail closed unless their exact-selector, quiescence, trust, migration,
 * and verification prerequisites are available.
 */
export function createCodexPluginLifecyclePort(options) {
  if (options !== null && typeof options === "object" && Object.hasOwn(options, "production")) {
    return createProductionCodexPluginLifecyclePort(options);
  }
  return buildLifecyclePort(options, lifecycleContractPath());
}

/**
 * Create the concrete X01 composition without accepting lifecycle providers
 * through the general-purpose option surface.
 */
export function createProductionCodexPluginLifecyclePort(options) {
  try {
    return buildLifecyclePort(
      composeProductionLifecycleOptions(options),
      lifecycleContractPath(),
    );
  } catch (cause) {
    return unsupportedCompositionPort(cause);
  }
}
