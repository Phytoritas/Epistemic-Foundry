// One closed development/release payload inventory shared by the builder and
// installed-layout tests.  Keep this module data-only: importing the closure
// must never build, mutate, or inspect a checkout.

export const FOUNDRY_KERNEL_SOURCE = "packages/foundry-kernel/src";
export const FOUNDRY_KERNEL_OUTPUT = "foundry-kernel";
export const PLUGIN_HOST_SOURCE = "packages/plugin-host/src";
export const PLUGIN_HOST_OUTPUT = "plugin-host";
export const CLI_ERROR_SCHEMA_SOURCE =
  "contracts/mcp/t01/foundry-mcp-tool-error.schema.json";
export const CLI_ERROR_SCHEMA_PAYLOAD =
  "cli/foundry-mcp-tool-error.schema.json";

export const FOUNDRY_KERNEL_FILES = Object.freeze([
  "artifacts/content-addressed-artifact-store.mjs",
  "capabilities/capability-authority.mjs",
  "capabilities/local-installed-service-profile.mjs",
  "effects/effect-coordinator.mjs",
  "effects/durable-mutation-orchestrator.mjs",
  "integrations/evolution-promotion/index.mjs",
  "integrations/evolution-promotion/evolution-run-qualification-worker.mjs",
  "integrations/evolution-promotion/evolution-execution-checkpoint-port.mjs",
  "integrations/evolution-promotion/promotion-commit-port.mjs",
  "integrations/evolution-promotion/promotion-commit-transport.mjs",
  "ledger/noetic-ledger.mjs",
  "memory/policy/index.mjs",
  "memory/policy/memory-policy.mjs",
  "state/sqlite/sqlite-state-store.mjs",
  "forge/classifier/index.mjs",
  "forge/classifier/epistemic-work-classifier.mjs",
  "forge/classifier/classification-committer.mjs",
  "forge/classifier/classification-worker-authority.mjs",
  "forge/classifier/work-classification-worker.mjs",
  "forge/fsm/index.mjs",
  "forge/fsm/forge-fsm.mjs",
  "forge/gates/index.mjs",
  "forge/gates/transition-admission-gate.mjs",
  "forge/session/index.mjs",
  "forge/session/installed-forge-runtime.mjs",
  "forge/session/installed-forge-mutation-dispatch.mjs",
  "forge/session/durable-forge-session.mjs",
  "forge/session/session-open-worker.mjs",
  "forge/session/session-transition-worker.mjs",
  "forge/session/phase-artifact-set-publisher.mjs",
  "forge/session/gate-decision-publisher.mjs",
  "forge/session/session-worker-authority.mjs",
  "forge/session/session-records.mjs",
  "forge/session/canonical-json.mjs",
]);

export const PLUGIN_HOST_FILES = Object.freeze([
  "mcp/read/mcp-server.mjs",
  "mcp/read/local-stdio-handler.mjs",
  "mcp/read/local-stdio-binding.mjs",
  "mcp/planning/local-stdio-handler.mjs",
  "mcp/generated/tool-descriptors.json",
  "mcp/write/adapter.mjs",
  "mcp/write/admission.mjs",
  "mcp/write/catalog-set.mjs",
  "mcp/write/generated/t02-tool-descriptors.json",
  "mcp/write/installed-forge-routes.mjs",
  "mcp/write/local-stdio-handler.mjs",
  "mcp/write/schema-validation.mjs",
  "cli/command-surface.mjs",
  "cli/envelope.mjs",
  "cli/error-codes.mjs",
  "cli/pathless.mjs",
  "paths/path-resolution.mjs",
]);

export const COPIED = Object.freeze([
  "cli.mjs",
  "python-runtime.mjs",
  "runtime-observation.mjs",
  "installed-forge-runtime.mjs",
  "run-projection.mjs",
  "installed-mcp-runtime.mjs",
  "installed-service-authority.mjs",
  "installed-workspace-binding.mjs",
  "installed-domain-operations.mjs",
  "store-read-model.mjs",
  "store-plan-runtime.mjs",
  "store-domain-mutation-runtime.mjs",
  "paper-curation-public-corpus-policy.json",
  "mcp-server.mjs",
]);

export const RELEASE_WORKSPACE_MAP_FILES = Object.freeze([
  "inventory/workspace-inventory.mjs",
  "inventory/index.mjs",
  "ranking/baseline/baseline-centrality.mjs",
  "ranking/baseline/index.mjs",
  "ranking/query/query-ranking-common.mjs",
  "ranking/query/query-personalization.mjs",
  "ranking/query/risk-change-impact.mjs",
  "ranking/query/index.mjs",
  "snapshot/repository-scan.mjs",
  "snapshot/workspace-map-snapshot.mjs",
  "snapshot/index.mjs",
]);
