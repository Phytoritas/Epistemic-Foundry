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
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import {
  openContentAddressedArtifactStore,
} from "../../packages/foundry-kernel/src/artifacts/content-addressed-artifact-store.mjs";
import {
  canonicalJson,
  hashJson,
  withoutKey,
} from "../../packages/foundry-kernel/src/forge/session/canonical-json.mjs";
import {
  EVOLUTION_RUN_RECORD_TYPES,
} from "../../packages/foundry-kernel/src/integrations/evolution-promotion/index.mjs";
import {
  openSQLiteStateStore,
} from "../../packages/foundry-kernel/src/state/sqlite/sqlite-state-store.mjs";
import {
  deriveLocalStdioBindingGrantHash,
  LOCAL_STDIO_BINDING_FILENAME,
  LOCAL_STDIO_BINDING_VERSION,
} from "../../packages/plugin-host/src/mcp/read/local-stdio-binding.mjs";
import {
  PATH_BOUNDARY,
  readRootIdentity,
  resolvePluginPaths,
} from "../../packages/plugin-host/src/paths/path-resolution.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLUGIN_SOURCE_ROOT = join(ROOT, "plugins", "epistemic-foundry");
const PLUGIN_SOURCE = join(PLUGIN_SOURCE_ROOT, "src");
const BASE_SAMPLE_SPEC_BYTES = readFileSync(
  join(ROOT, "examples", "sample_evolution-run-spec.json"),
);
const BASE_SAMPLE_SPEC = JSON.parse(BASE_SAMPLE_SPEC_BYTES.toString("utf8"));
const WORKSPACE_ID = "WS-INSTALLED-EVOLUTION-SETUP";
const EVALUATOR_BUNDLE_RELATIVE_PATH = "inputs/evaluator-bundle.json";
const HOLDOUT_MANIFEST_RELATIVE_PATH = "inputs/holdout-manifest.json";
const RESEARCH_BRIEF_RELATIVE_PATH = "inputs/research-brief.json";
const RESEARCH_EVIDENCE_RELATIVE_PATH = "inputs/evidence-v2.json";
const RESEARCH_SEED_RELATIVE_PATH = "inputs/seed-genome.json";
const RESEARCH_SOURCE_RELATIVE_PATH = "inputs/source.txt";
const QUALIFICATION_RECORD_CONTRACT =
  "EVOLUTION_RUN_QUALIFICATION_WORKER_V1";
const PACKAGED_SOURCES = Object.freeze([
  Object.freeze({
    source: join(ROOT, "packages", "foundry-kernel", "src"),
    target: "foundry-kernel",
  }),
  Object.freeze({
    source: join(ROOT, "packages", "plugin-host", "src"),
    target: "plugin-host",
  }),
  Object.freeze({
    source: join(ROOT, "packages", "workspace-map", "src"),
    target: "workspace-map",
  }),
]);

const sha256 = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const SAMPLE_HOLDOUT_WITHOUT_HASH = Object.freeze({
  evaluator_id: BASE_SAMPLE_SPEC.evaluator_bundle_id,
  fixture: "installed holdout qualification material",
  hidden_partition_handles: ["SIM-CASE-FIXTURE-0001"],
  holdout_id: BASE_SAMPLE_SPEC.holdout_manifest_id,
});
const SAMPLE_HOLDOUT = Object.freeze({
  ...SAMPLE_HOLDOUT_WITHOUT_HASH,
  manifest_hash: hashJson(SAMPLE_HOLDOUT_WITHOUT_HASH),
});
const SAMPLE_HOLDOUT_BYTES = Buffer.from(
  `${JSON.stringify(SAMPLE_HOLDOUT, null, 2)}\n`,
  "utf8",
);
const SAMPLE_EVALUATOR_WITHOUT_HASH = Object.freeze({
  evaluator_id: BASE_SAMPLE_SPEC.evaluator_bundle_id,
  fixture: "installed evaluator qualification material",
  holdout_manifest_id: BASE_SAMPLE_SPEC.holdout_manifest_id,
});
const SAMPLE_EVALUATOR = Object.freeze({
  ...SAMPLE_EVALUATOR_WITHOUT_HASH,
  bundle_hash: hashJson(SAMPLE_EVALUATOR_WITHOUT_HASH),
});
const SAMPLE_EVALUATOR_BYTES = Buffer.from(
  `${JSON.stringify(SAMPLE_EVALUATOR, null, 2)}\n`,
  "utf8",
);
const MOCK_CERTIFICATE_HASH = hashJson({ fixture: "import completeness" });
const MOCK_SUPPORTING_DOCUMENTS = Object.freeze([
  Object.freeze({
    artifactId: "PCRIM-INSTALLED-TEST",
    artifactType: "paper_curation_import_manifest",
    document: Object.freeze({ manifest_id: "PCRIM-INSTALLED-TEST" }),
    schemaName: null,
  }),
  Object.freeze({
    artifactId: "QPI-INSTALLED-TEST",
    artifactType: "paper_curation_import_search_plan",
    document: Object.freeze({ query_plan_id: "QPI-INSTALLED-TEST" }),
    schemaName: null,
  }),
  Object.freeze({
    artifactId: "SLR-INSTALLED-TEST",
    artifactType: "search_lane_receipt",
    document: Object.freeze({ receipt_id: "SLR-INSTALLED-TEST" }),
    schemaName: "search-lane-receipt",
  }),
  Object.freeze({
    artifactId: "SCC-INSTALLED-TEST",
    artifactType: "search_completeness_certificate",
    document: Object.freeze({
      certificate_hash: MOCK_CERTIFICATE_HASH,
      certificate_id: "SCC-INSTALLED-TEST",
    }),
    schemaName: "search-completeness-certificate",
  }),
  Object.freeze({
    artifactId: "BRR-INSTALLED-TEST",
    artifactType: "bias_risk_register",
    document: Object.freeze({ register_id: "BRR-INSTALLED-TEST" }),
    schemaName: "bias-risk-register",
  }),
  Object.freeze({
    artifactId: "PCRR-INSTALLED-TEST",
    artifactType: "paper_curation_import_run",
    document: Object.freeze({ retrieval_run_id: "PCRR-INSTALLED-TEST" }),
    schemaName: null,
  }),
]);
const MOCK_RESEARCH_SNAPSHOT = Object.freeze({
  artifact_type: "paper_curation_research_snapshot",
  evidence_pack: Object.freeze({
    bias_risk_register_id: "BRR-INSTALLED-TEST",
    completeness_certificate_hash: MOCK_CERTIFICATE_HASH,
    retrieval_manifest_id: "PCRIM-INSTALLED-TEST",
    retrieval_run_id: "PCRR-INSTALLED-TEST",
    search_lane_receipt_ids: Object.freeze(["SLR-INSTALLED-TEST"]),
  }),
  supporting_artifacts: Object.freeze(MOCK_SUPPORTING_DOCUMENTS.map((artifact) =>
    Object.freeze({
      artifact_id: artifact.artifactId,
      artifact_type: artifact.artifactType,
      content_hash: hashJson(artifact.document),
      document: artifact.document,
      schema_name: artifact.schemaName,
    }))),
});
const MOCK_RESEARCH_SNAPSHOT_BYTES = Buffer.from(
  canonicalJson(MOCK_RESEARCH_SNAPSHOT),
  "utf8",
);
const SAMPLE_RESOLVED_REF_BYTES = Object.freeze(Object.fromEntries(
  Object.keys(BASE_SAMPLE_SPEC.resolved_refs)
    .filter((name) => !["evaluator_bundle", "holdout_manifest"].includes(name))
    .map((name) => [
      name,
      name === "corpus_evidence_snapshot"
        ? MOCK_RESEARCH_SNAPSHOT_BYTES
        : Buffer.from(canonicalJson({ fixture_resolved_reference: name }), "utf8"),
    ]),
));
const SAMPLE_SEED_BYTES = Buffer.from(canonicalJson({
  genome_id: BASE_SAMPLE_SPEC.seed_genome_ids[0],
}), "utf8");
const SAMPLE_SPEC_WITHOUT_HASH = withoutKey({
  ...BASE_SAMPLE_SPEC,
  resolved_refs: Object.fromEntries(
    Object.entries(BASE_SAMPLE_SPEC.resolved_refs).map(([name, reference]) => [
      name,
      {
        ...reference,
        content_hash: name === "evaluator_bundle"
          ? sha256(SAMPLE_EVALUATOR_BYTES)
          : name === "holdout_manifest"
            ? sha256(SAMPLE_HOLDOUT_BYTES)
            : sha256(SAMPLE_RESOLVED_REF_BYTES[name]),
        logical_id: name === "evaluator_bundle"
          ? BASE_SAMPLE_SPEC.evaluator_bundle_id
          : name === "holdout_manifest"
            ? BASE_SAMPLE_SPEC.holdout_manifest_id
            : reference.logical_id,
      },
    ]),
  ),
}, "spec_hash");
const SAMPLE_SPEC = Object.freeze({
  ...SAMPLE_SPEC_WITHOUT_HASH,
  spec_hash: hashJson(SAMPLE_SPEC_WITHOUT_HASH),
});
const SAMPLE_SPEC_BYTES = Buffer.from(canonicalJson(SAMPLE_SPEC), "utf8");

const recordIdFor = (runId, workspaceId = WORKSPACE_ID) =>
  `ERB-${hashJson({
    contract: QUALIFICATION_RECORD_CONTRACT,
    evolution_run_id: runId,
    workspace_id: workspaceId,
  }).slice("sha256:".length)}`;

const materialArtifactId = (kind, contentHash) =>
  `${kind === "evaluator" ? "EEB-" : "EHM-"}${contentHash.slice(
    "sha256:".length,
  )}`;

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

// This fixture replaces only the child-process transport. The canonical C03
// builder is covered directly in tests/test_cli.py; this file owns the installed
// Node/bin, authority, durable Kernel, SQLite, and artifact-store composition.
const TEST_PYTHON_RUNTIME = `import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const RUNTIME_ERRORS = Object.freeze({
  BUNDLED_IMPORT_FAILED: "BUNDLED_IMPORT_FAILED",
  DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE:
    "DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE",
  EVOLUTION_RUN_EXECUTION_FAILED: "EVOLUTION_RUN_EXECUTION_FAILED",
  PYTHON_INTERPRETER_NOT_FOUND: "PYTHON_INTERPRETER_NOT_FOUND",
  PYTHON_VERSION_UNSUPPORTED: "PYTHON_VERSION_UNSUPPORTED",
  RUNTIME_INTEGRITY_FAILED: "RUNTIME_INTEGRITY_FAILED",
});

export function pluginRoot(fromUrl = import.meta.url) {
  return dirname(dirname(fileURLToPath(fromUrl)));
}

export function inspectInterpreterConfiguration() {
  return {
    configured: false,
    error_code: RUNTIME_ERRORS.PYTHON_INTERPRETER_NOT_FOUND,
    message: "test layout has no auxiliary Python payload",
    ok: false,
  };
}

export function resolveInterpreter() {
  return inspectInterpreterConfiguration();
}

export function readRuntimeManifest() {
  return {
    error_code: RUNTIME_ERRORS.RUNTIME_INTEGRITY_FAILED,
    message: "test layout has no auxiliary Python payload",
    ok: false,
  };
}

export function runBundledCli() {
  return {
    error_code: RUNTIME_ERRORS.PYTHON_INTERPRETER_NOT_FOUND,
    message: "test layout admits no generic Python command",
    ok: false,
  };
}

export async function runBundledJsonAsync() {
  return runBundledCli();
}

// This layout stages no Python payload, so the closed-tree check has nothing
// to verify. Reporting failure keeps the stub consistent with
// readRuntimeManifest above rather than inventing an integrity result.
export function verifyRuntimeIntegrity() {
  return {
    error_code: RUNTIME_ERRORS.RUNTIME_INTEGRITY_FAILED,
    message: "test layout has no auxiliary Python payload",
    ok: false,
  };
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return \`[\${value.map((entry) => canonicalJson(entry)).join(",")}]\`;
  }
  return \`{\${Object.keys(value)
    .sort()
    .map((key) => \`\${JSON.stringify(key)}:\${canonicalJson(value[key])}\`)
    .join(",")}}\`;
}

const sha256 = (bytes) =>
  \`sha256:\${createHash("sha256").update(bytes).digest("hex")}\`;

export function executeBundledQualifiedEvolutionRun() {
  return {
    error_code: "RUN_EXECUTOR_UNAVAILABLE",
    message: "test layout has no evolution driver",
    ok: false,
  };
}

export async function executeBundledQualifiedEvolutionRunAsync() {
  return executeBundledQualifiedEvolutionRun();
}

export async function quiesceBundledEvolutionGenerationAsync() {
  return {
    error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
    message: "test layout has no auxiliary Python payload",
    ok: false,
  };
}

// The real bridge returns null when the Phase-E vocabulary cannot be read.
// This fixture has no auxiliary payload, so an empty vocabulary would be a
// false claim that no artifact kinds are required.
export function readBundledPhaseERequiredKinds() {
  return null;
}

export function validateBundledDomainArtifact() {
  const error = new Error("the bundled domain artifact validator is unavailable");
  error.name = "BundledDomainArtifactValidatorUnavailableError";
  error.code = RUNTIME_ERRORS.DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE;
  error.stack = \`\${error.name}: \${error.message}\`;
  throw error;
}

export function prepareBundledResearchSnapshot(
  briefBytes,
  evidenceFiles,
  sourceFiles,
  seedGenomeFiles,
) {
  try {
    const brief = JSON.parse(briefBytes.toString("utf8"));
    if (
      !Array.isArray(evidenceFiles) || evidenceFiles.length !== 1 ||
      !Array.isArray(sourceFiles) || sourceFiles.length !== 1 ||
      !Array.isArray(seedGenomeFiles) || seedGenomeFiles.length !== 1 ||
      brief.brief_id !== "BRIEF-INSTALLED-EVOLUTION-FIXTURE"
    ) {
      throw new TypeError("closed research fixture required");
    }
    const snapshotBytes = Buffer.from(
      "${MOCK_RESEARCH_SNAPSHOT_BYTES.toString("base64")}",
      "base64",
    );
    const snapshot = JSON.parse(snapshotBytes.toString("utf8"));
    const seedBytes = Buffer.from(seedGenomeFiles[0].bytes);
    const seed = JSON.parse(seedBytes.toString("utf8"));
    return {
      artifactId: "CORPUS-FIXTURE-0001",
      bytes: snapshotBytes,
      contentHash: sha256(snapshotBytes),
      ok: true,
      seedArtifacts: [{
        artifactId: seed.genome_id,
        bytes: seedBytes,
        contentHash: sha256(seedBytes),
        schemaName: "hypothesis-genome",
      }],
      supportingArtifacts: snapshot.supporting_artifacts.map((artifact) => ({
        artifactId: artifact.artifact_id,
        artifactType: artifact.artifact_type,
        bytes: Buffer.from(canonicalJson(artifact.document), "utf8"),
        contentHash: artifact.content_hash,
        schemaName: artifact.schema_name,
      })),
    };
  } catch {
    return {
      error_code: "BUNDLED_VALIDATION_FAILED",
      message: "test research snapshot preparation failed",
      ok: false,
    };
  }
}

export function qualifyBundledEvolutionRunSpec(
  runSpecBytes,
  evaluatorBundleBytes,
  holdoutManifestBytes,
) {
  try {
    if (![runSpecBytes, evaluatorBundleBytes, holdoutManifestBytes]
      .every((bytes) => Buffer.isBuffer(bytes) && bytes.byteLength > 0)) {
      throw new TypeError("three material buffers are required");
    }
    const data = JSON.parse(runSpecBytes.toString("utf8"));
    const evaluator = JSON.parse(evaluatorBundleBytes.toString("utf8"));
    const holdout = JSON.parse(holdoutManifestBytes.toString("utf8"));
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      throw new TypeError("object required");
    }
    if (
      data.resolved_refs.evaluator_bundle.content_hash !==
        sha256(evaluatorBundleBytes) ||
      data.resolved_refs.holdout_manifest.content_hash !==
        sha256(holdoutManifestBytes) ||
      evaluator.evaluator_id !== data.evaluator_bundle_id ||
      evaluator.holdout_manifest_id !== data.holdout_manifest_id ||
      holdout.holdout_id !== data.holdout_manifest_id ||
      holdout.evaluator_id !== data.evaluator_bundle_id
    ) {
      throw new TypeError("materials are not one closed set");
    }
    return {
      canonicalBytes: Buffer.from(canonicalJson(data), "utf8"),
      evaluatorBundleHash: evaluator.bundle_hash,
      holdoutManifestHash: holdout.manifest_hash,
      identity: Object.freeze({
        evaluator_bundle_content_hash:
          data.resolved_refs.evaluator_bundle.content_hash,
        evaluator_bundle_id: data.evaluator_bundle_id,
        evolution_run_id: data.evolution_run_id,
        holdout_manifest_content_hash:
          data.resolved_refs.holdout_manifest.content_hash,
        holdout_manifest_id: data.holdout_manifest_id,
        spec_hash: data.spec_hash,
      }),
      ok: true,
    };
  } catch {
    return { error_code: "BUNDLED_VALIDATION_FAILED", ok: false };
  }
}

`;

function writeReadBinding(layout, overrides = {}) {
  const resolution = resolvePluginPaths({
    pluginRoot: layout.pluginRoot,
    pluginData: layout.pluginData,
    workspaceRoot: layout.workspaceRoot,
  });
  const binding = {
    binding_version: LOCAL_STDIO_BINDING_VERSION,
    protocol_version: "2026-07-28",
    principal_id: "SVC-INSTALLED-EVOLUTION-READ-BINDING",
    principal_type: "service",
    workspace_id: WORKSPACE_ID,
    workspace_root: resolution.workspaceRoot,
    workspace_root_identity: readRootIdentity(
      resolution,
      PATH_BOUNDARY.WORKSPACE_ROOT,
    ),
    plugin_data_root_identity: readRootIdentity(
      resolution,
      PATH_BOUNDARY.PLUGIN_DATA,
    ),
    capabilities: ["mcp.read.session"],
    issued_at: "2026-01-01T00:00:00Z",
    expires_at: "2099-01-01T00:00:00Z",
    ...overrides,
  };
  binding.grant_hash = deriveLocalStdioBindingGrantHash(binding);
  writeFileSync(
    join(layout.pluginData, LOCAL_STDIO_BINDING_FILENAME),
    `${JSON.stringify(binding)}\n`,
    "utf8",
  );
}

// The staged tree is a throwaway copy of the Kernel, so the fault is injected
// there rather than through a production seam the runtime would have to carry.
// One `readEventsFrom` failure is what an interrupted host looks like from
// inside the orchestrator: the lease was issued and the attempt was opened, so
// the post-attempt inspect cannot observe whether the effect happened.
function injectFirstLedgerReadFailure(distRoot) {
  const ledgerPath = join(
    distRoot,
    "foundry-kernel",
    "ledger",
    "noetic-ledger.mjs",
  );
  const source = readFileSync(ledgerPath, "utf8");
  const anchor = "export const createNoeticLedger = (options) =>\n" +
    "  new NoeticLedger(CONSTRUCTOR_TOKEN, validateDependencies(options));";
  assert.equal(source.includes(anchor), true, "ledger factory anchor moved");
  const patched = source.replace(
    anchor,
    `let interruptFirstLedgerRead =
  process.env.EFOUNDRY_TEST_INTERRUPT_FIRST_LEDGER_READ === "1";
export const createNoeticLedger = (options) => {
  const ledger = new NoeticLedger(
    CONSTRUCTOR_TOKEN,
    validateDependencies(options),
  );
  const durableReadEventsFrom = ledger.readEventsFrom.bind(ledger);
  ledger.readEventsFrom = (...args) => {
    if (interruptFirstLedgerRead) {
      interruptFirstLedgerRead = false;
      const error = new Error("synthetic host interruption");
      error.code = "SYNTHETIC_HOST_INTERRUPTION";
      throw error;
    }
    return durableReadEventsFrom(...args);
  };
  return ledger;
};`,
  );
  writeFileSync(ledgerPath, patched, "utf8");
}

// The runtime rebuilds its public evolution result from the committed
// checkpoint, and both rebuild paths hardcode envelope status 0. Reaching a
// real PARTIAL generation end-to-end would need a full council run, so the
// staged copy answers the envelope the runtime itself produces and the
// assertions below cover what the CLI derives from it.
const FORCED_PARTIAL_EXECUTION = [
  '    async execute(candidate) {',
  '      if (process.env.EFOUNDRY_TEST_FORCE_TERMINAL_STATUS !== undefined) {',
  '        return Object.freeze({',
  '          data: {',
  '            evolution_run_id: candidate.persistedRunId,',
  '            spec_hash: "sha256:staged",',
  '            status: process.env.EFOUNDRY_TEST_FORCE_TERMINAL_STATUS,',
  '            backend_mode: "NATIVE",',
  '            checkpoint: { generation: 1 },',
  '            projection: { directory: "staged" },',
  '          },',
  '          ok: true,',
  '          status: 0,',
  '        });',
  '      }',
].join("\n");

function injectForcedTerminalStatus(distRoot) {
  const runtimePath = join(distRoot, "installed-forge-runtime.mjs");
  const source = readFileSync(runtimePath, "utf8");
  const anchor = "    async execute(candidate) {";
  assert.equal(source.includes(anchor), true, "execution port anchor moved");
  writeFileSync(
    runtimePath,
    source.replace(anchor, FORCED_PARTIAL_EXECUTION),
    "utf8",
  );
}

function createInstalledLayout(
  t,
  {
    forceTerminalStatus = false,
    interruptFirstEffectInspect = false,
    useActualPythonRuntime = false,
    withReadBinding = true,
  } = {},
) {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "ef-installed-evolution-"));
  const pluginRoot = join(fixtureRoot, "plugin");
  const distRoot = join(pluginRoot, "dist");
  const pluginData = join(fixtureRoot, "plugin-data");
  const workspaceRoot = join(fixtureRoot, "workspace");

  mkdirSync(pluginRoot);
  cpSync(PLUGIN_SOURCE, distRoot, { recursive: true });
  mkdirSync(join(pluginRoot, "bin"));
  cpSync(
    join(PLUGIN_SOURCE_ROOT, "bin", "efoundry.mjs"),
    join(pluginRoot, "bin", "efoundry.mjs"),
  );
  for (const { source, target } of PACKAGED_SOURCES) {
    cpSync(source, join(distRoot, target), { recursive: true });
  }
  if (interruptFirstEffectInspect) {
    injectFirstLedgerReadFailure(distRoot);
  }
  if (forceTerminalStatus) {
    injectForcedTerminalStatus(distRoot);
  }
  cpSync(
    join(ROOT, "contracts", "mcp", "t01", "foundry-mcp-tool-error.schema.json"),
    join(distRoot, "plugin-host", "cli", "foundry-mcp-tool-error.schema.json"),
  );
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
  mkdirSync(join(workspaceRoot, "inputs"));
  writeFileSync(
    join(workspaceRoot, ...EVALUATOR_BUNDLE_RELATIVE_PATH.split("/")),
    SAMPLE_EVALUATOR_BYTES,
  );
  writeFileSync(
    join(workspaceRoot, ...HOLDOUT_MANIFEST_RELATIVE_PATH.split("/")),
    SAMPLE_HOLDOUT_BYTES,
  );
  mkdirSync(join(workspaceRoot, "inputs", "resolved"));
  const resolvedRefFiles = {};
  for (const [name, bytes] of Object.entries(SAMPLE_RESOLVED_REF_BYTES)) {
    if (name === "corpus_evidence_snapshot") continue;
    const relativePath = `inputs/resolved/${name}.json`;
    resolvedRefFiles[name] = relativePath;
    writeFileSync(join(workspaceRoot, ...relativePath.split("/")), bytes);
  }
  writeFileSync(
    join(workspaceRoot, ...RESEARCH_EVIDENCE_RELATIVE_PATH.split("/")),
    Buffer.from('{"fixture":"evidence_v2"}', "utf8"),
  );
  writeFileSync(
    join(workspaceRoot, ...RESEARCH_SOURCE_RELATIVE_PATH.split("/")),
    Buffer.from("fixture source bytes", "utf8"),
  );
  writeFileSync(
    join(workspaceRoot, ...RESEARCH_SEED_RELATIVE_PATH.split("/")),
    SAMPLE_SEED_BYTES,
  );
  writeFileSync(
    join(workspaceRoot, ...RESEARCH_BRIEF_RELATIVE_PATH.split("/")),
    Buffer.from(JSON.stringify({
      brief_id: "BRIEF-INSTALLED-EVOLUTION-FIXTURE",
      evidence_sources: [{
        evidence_v2_file: RESEARCH_EVIDENCE_RELATIVE_PATH,
        source_file: RESEARCH_SOURCE_RELATIVE_PATH,
      }],
      hidden_evaluation: {
        kind: "simulation_validation",
        simulation_case_ids: ["SIM-CASE-FIXTURE-0001"],
      },
      research_question: "Can setup close every declared material reference?",
      resolved_ref_files: resolvedRefFiles,
      seed_genome_files: [RESEARCH_SEED_RELATIVE_PATH],
    }), "utf8"),
  );
  if (!useActualPythonRuntime) {
    writeFileSync(
      join(distRoot, "python-runtime.mjs"),
      TEST_PYTHON_RUNTIME,
      "utf8",
    );
  }
  writePayloadManifest(distRoot);

  const layout = Object.freeze({
    fixtureRoot,
    pluginRoot,
    distRoot,
    pluginData,
    workspaceRoot,
    evaluatorBundleRelativePath: EVALUATOR_BUNDLE_RELATIVE_PATH,
    holdoutManifestRelativePath: HOLDOUT_MANIFEST_RELATIVE_PATH,
    researchBriefRelativePath: RESEARCH_BRIEF_RELATIVE_PATH,
  });
  if (withReadBinding) writeReadBinding(layout);
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  return layout;
}

const CLI_STDERR_DIAGNOSTIC_LIMIT = 4_000;

function cliExitDiagnostic(result, expectedStatus) {
  const stderr = typeof result.stderr === "string"
    ? result.stderr.trim()
    : String(result.stderr ?? "").trim();
  const truncated = stderr.length > CLI_STDERR_DIAGNOSTIC_LIMIT
    ? `${stderr.slice(0, CLI_STDERR_DIAGNOSTIC_LIMIT)}\n...[stderr truncated]`
    : stderr;
  const spawnError = result.error instanceof Error
    ? `\nspawn error: ${result.error.message}`
    : "";
  return `installed CLI exit status mismatch: expected ${expectedStatus}, ` +
    `received ${String(result.status)}${spawnError}\nstderr:\n` +
    (truncated || "<empty>");
}

function assertCliExitStatus(result, expectedStatus) {
  const diagnostic = cliExitDiagnostic(result, expectedStatus);
  assert.equal(result.error, undefined, diagnostic);
  assert.equal(result.status, expectedStatus, diagnostic);
}

function spawnEvolutionSetup(
  layout,
  extraArgs = [],
  input = SAMPLE_SPEC_BYTES,
  envOverrides = {},
  materialArgs = [
    "--evaluator-bundle-file",
    layout.evaluatorBundleRelativePath,
    "--holdout-manifest-file",
    layout.holdoutManifestRelativePath,
    "--research-brief-file",
    layout.researchBriefRelativePath,
  ],
) {
  return spawnSync(
    process.execPath,
    [
      join(layout.pluginRoot, "bin", "efoundry.mjs"),
      "--json",
      "evolve",
      "setup",
      ...materialArgs,
      "--idempotency-key",
      "installed-evolution-setup-1",
      "--expected-revision",
      "null",
      ...extraArgs,
    ],
    {
      cwd: layout.workspaceRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
        EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
        PLUGIN_DATA: layout.pluginData,
        ...envOverrides,
      },
      input,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    },
  );
}

function spawnEvolutionRun(
  layout,
  runId = SAMPLE_SPEC.evolution_run_id,
  envOverrides = {},
) {
  return spawnSync(
    process.execPath,
    [
      join(layout.pluginRoot, "bin", "efoundry.mjs"),
      "--json",
      "evolve",
      "run",
      runId,
    ],
    {
      cwd: layout.workspaceRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
        EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
        PLUGIN_DATA: layout.pluginData,
        ...envOverrides,
      },
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    },
  );
}

test("the installed bin qualifies one immutable run identity and replays it", (t) => {
  const layout = createInstalledLayout(t);
  const first = spawnEvolutionSetup(layout);
  assertCliExitStatus(first, 0);
  const firstPayload = JSON.parse(first.stdout);
  assert.equal(firstPayload.command, "evolve setup");
  assert.equal(firstPayload.status, "QUALIFIED");
  assert.equal(firstPayload.runtime_close_status, "CLOSED");
  assert.equal(firstPayload.result.committed, true);
  assert.equal(firstPayload.result.effect_status, "SUCCEEDED");
  assert.equal(firstPayload.result.evolution_run_id, SAMPLE_SPEC.evolution_run_id);
  assert.equal(firstPayload.result.spec_hash, SAMPLE_SPEC.spec_hash);
  assert.equal(
    firstPayload.result.evaluator_bundle_content_hash,
    SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
  );
  assert.equal(
    firstPayload.result.holdout_manifest_content_hash,
    SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
  );
  assert.equal(Object.hasOwn(firstPayload, "candidate_generation_status"), false);
  assert.equal(Object.hasOwn(firstPayload, "holdout_execution_status"), false);
  assert.equal(Object.hasOwn(firstPayload, "promotion_status"), false);

  const replay = spawnEvolutionSetup(layout);
  assertCliExitStatus(replay, 0);
  assert.deepEqual(JSON.parse(replay.stdout), firstPayload);

  const databasePath = join(layout.pluginData, "forge", "state.sqlite3");
  const stateStore = openSQLiteStateStore(databasePath);
  try {
    const record = stateStore.readRevisionedRecord(
      EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
      recordIdFor(SAMPLE_SPEC.evolution_run_id),
    );
    assert.equal(record.revision, 0);
    assert.equal(record.value.evolution_run_id, SAMPLE_SPEC.evolution_run_id);
    assert.equal(record.value.spec_hash, SAMPLE_SPEC.spec_hash);
    assert.equal(
      record.value.evaluator_bundle_content_hash,
      SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
    );
    assert.notEqual(
      record.value.evaluator_bundle_content_hash,
      SAMPLE_EVALUATOR.bundle_hash,
    );
    assert.equal(Object.hasOwn(record.value, "evaluator_bundle_hash"), false);
    assert.equal(
      record.value.holdout_manifest_content_hash,
      SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
    );
    assert.equal(record.value.workspace_id, WORKSPACE_ID);
  } finally {
    stateStore.close();
  }

  const artifactStore = openContentAddressedArtifactStore(
    join(layout.pluginData, "forge", "artifacts"),
  );
  try {
    assert.equal(
      artifactStore
        .readArtifact(firstPayload.result.run_spec_artifact_id)
        .toString("utf8"),
      canonicalJson(SAMPLE_SPEC),
    );
    assert.deepEqual(
      artifactStore.readArtifact(materialArtifactId(
        "evaluator",
        SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
      )),
      SAMPLE_EVALUATOR_BYTES,
    );
    assert.deepEqual(
      artifactStore.readArtifact(materialArtifactId(
        "holdout",
        SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
      )),
      SAMPLE_HOLDOUT_BYTES,
    );
    assert.notEqual(
      SAMPLE_EVALUATOR.bundle_hash,
      SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
    );
    assert.notEqual(
      SAMPLE_HOLDOUT.manifest_hash,
      SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
    );
  } finally {
    artifactStore.close();
  }
});

test("installed dry-run materializes all three inputs without a D01 binding", (t) => {
  const layout = createInstalledLayout(t);
  const run = spawnEvolutionSetup(layout, ["--dry-run"]);

  assertCliExitStatus(run, 0);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.status, "DRY_RUN");
  assert.equal(payload.result.effect_status, "NOT_EXECUTED");
  assert.equal(payload.result.committed, false);

  const stateStore = openSQLiteStateStore(
    join(layout.pluginData, "forge", "state.sqlite3"),
  );
  try {
    assert.equal(
      stateStore.readRevisionedRecord(
        EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
        recordIdFor(SAMPLE_SPEC.evolution_run_id),
      ),
      null,
    );
  } finally {
    stateStore.close();
  }
  const artifactStore = openContentAddressedArtifactStore(
    join(layout.pluginData, "forge", "artifacts"),
  );
  try {
    assert.deepEqual(
      artifactStore.readArtifact(payload.result.run_spec_artifact_id),
      SAMPLE_SPEC_BYTES,
    );
    assert.deepEqual(
      artifactStore.readArtifact(materialArtifactId(
        "evaluator",
        SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
      )),
      SAMPLE_EVALUATOR_BYTES,
    );
    assert.deepEqual(
      artifactStore.readArtifact(materialArtifactId(
        "holdout",
        SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
      )),
      SAMPLE_HOLDOUT_BYTES,
    );
  } finally {
    artifactStore.close();
  }
});

test("installed paper-curation setup closes references, seeds, and EvidencePack support", (t) => {
  const layout = createInstalledLayout(t);
  const run = spawnEvolutionSetup(layout);

  assertCliExitStatus(run, 0);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.status, "QUALIFIED");

  const artifactStore = openContentAddressedArtifactStore(
    join(layout.pluginData, "forge", "artifacts"),
  );
  try {
    const manifests = artifactStore.enumerateArtifacts();
    const receipts = artifactStore.enumerateReceipts();
    for (const [name, bytes] of Object.entries(SAMPLE_RESOLVED_REF_BYTES)) {
      const reference = SAMPLE_SPEC.resolved_refs[name];
      assert.deepEqual(
        artifactStore.readArtifact(reference.logical_id),
        bytes,
      );
      assert.equal(
        artifactStore.readManifest(reference.logical_id).artifact_id,
        reference.logical_id,
      );
      assert.deepEqual(
        manifests
          .filter((manifest) => manifest.content_hash === reference.content_hash)
          .map((manifest) => manifest.artifact_id),
        [reference.logical_id],
      );
      assert.deepEqual(
        receipts
          .filter((receipt) => receipt.content_hash === reference.content_hash)
          .map((receipt) => receipt.receipt_id),
        [`AR-${reference.logical_id}`],
      );
      assert.throws(
        () => artifactStore.readArtifact(
          `ERR-${reference.content_hash.slice("sha256:".length)}`,
        ),
        (error) => error?.code === "ARTIFACT_NOT_FOUND",
      );
    }
    assert.deepEqual(
      artifactStore.readArtifact(SAMPLE_SPEC.seed_genome_ids[0]),
      SAMPLE_SEED_BYTES,
    );
    for (const artifact of MOCK_SUPPORTING_DOCUMENTS) {
      assert.deepEqual(
        artifactStore.readArtifact(artifact.artifactId),
        Buffer.from(canonicalJson(artifact.document), "utf8"),
      );
    }
  } finally {
    artifactStore.close();
  }
});

test("installed setup classifies an incomplete D03 input closure as refusal", (t) => {
  const layout = createInstalledLayout(t);
  const run = spawnEvolutionSetup(layout, [], SAMPLE_SPEC_BYTES, {}, [
    "--evaluator-bundle-file",
    layout.evaluatorBundleRelativePath,
    "--holdout-manifest-file",
    layout.holdoutManifestRelativePath,
  ]);

  assertCliExitStatus(run, 72);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.error_code, "EVOLUTION_SETUP_INPUT_INVALID");
  assert.equal(payload.status, "FAIL");
});

test("public run projection is deterministic, PLUGIN_DATA-local, and excludes concealed material", async (t) => {
  const layout = createInstalledLayout(t);
  const { writeEvolutionRunProjection } = await import(
    pathToFileURL(join(layout.distRoot, "run-projection.mjs")).href
  );
  const forgeRoot = join(layout.pluginData, "forge");
  const exportsRoot = join(forgeRoot, "exports");
  const outputRoot = join(exportsRoot, "runs");
  mkdirSync(forgeRoot);
  mkdirSync(exportsRoot);
  mkdirSync(outputRoot);
  const workspaceBefore = Object.fromEntries(
    listFiles(layout.workspaceRoot).map((relativePath) => [
      relativePath,
      sha256(readFileSync(join(layout.workspaceRoot, ...relativePath.split("/")))),
    ]),
  );
  const concealedSentinel = "DO-NOT-EXPORT-HOLDOUT-SENTINEL";
  const rawSourceSentinel = "DO-NOT-EXPORT-RAW-PAPER-TEXT";
  const rawEvaluatorSentinel = "DO-NOT-EXPORT-RAW-EVALUATOR-OUTPUT";
  const checkpointHash = sha256(Buffer.from("projection-checkpoint", "utf8"));
  const runId = "CON";
  const researchSnapshotBytes = Buffer.from(JSON.stringify({
    artifact_type: "paper_curation_research_snapshot",
    schema_version: 1,
    brief_id: "BRIEF-PROJECTION-TEST",
    research_question: "Which mechanism best explains the bounded response?",
    papers: [{
      paper_slug: "paper-a",
      source_text: rawSourceSentinel,
    }],
    evidence_graph: {
      graph_version: 1,
      graph_hash: sha256(Buffer.from("graph", "utf8")),
      nodes: [{
        node_id: "lane:paper-a:counter",
        node_type: "EVIDENCE_LANE",
        lane: "counter",
        paper_slug: "paper-a",
        search_state: "UNSEARCHED",
      }],
      edges: [],
      unsearched_lane_node_ids: ["lane:paper-a:counter"],
    },
    evidence_pack: {
      pack_id: "EP-PROJECTION-TEST",
      insight_id: "RESEARCH-BRIEF-PROJECTION-TEST",
      corpus_snapshot_hash: sha256(Buffer.from("corpus", "utf8")),
      supporting_ids: ["CC-SUPPORT-1"],
      counter_ids: [],
      null_ids: [],
      boundary_ids: [],
      method_ids: [],
      alternative_ids: [],
      dependency_clusters: [["DC-1"]],
      unsearched_scopes: ["counter", "novelty"],
      completeness: {
        support_lane_complete: true,
        counter_lane_complete: false,
      },
      effective_independent_count: 1,
      stale: false,
    },
    hidden_evaluation_descriptor: {
      identifiers_hash: concealedSentinel,
    },
    claim_candidate_count: 3,
    claim_card_count: 2,
    unresolved_claim_count: 1,
    snapshot_hash: sha256(Buffer.from("snapshot", "utf8")),
  }), "utf8");
  const result = {
    evolution_run_id: runId,
    spec_hash: sha256(Buffer.from("projection-spec", "utf8")),
    status: "COMPLETED",
    backend_mode: "native",
    council: {
      codex: {
        brief: { mechanism: "mechanism-codex", predictions: ["P-CODEX"] },
        prompt_hash: sha256(Buffer.from("codex-prompt", "utf8")),
        cross_examination: {
          objections: ["codex-objection"],
          unresolved_contradictions: ["CONTRADICTION-1"],
        },
      },
      claude: {
        brief: { mechanism: "mechanism-claude", predictions: ["P-CLAUDE"] },
        prompt_hash: sha256(Buffer.from("claude-prompt", "utf8")),
        cross_examination: {
          objections: ["claude-objection"],
          unresolved_contradictions: ["CONTRADICTION-1"],
        },
      },
    },
    aporia: {
      consensus_forced: false,
      unresolved_contradictions: ["CONTRADICTION-1"],
    },
    candidate_dossiers: [{
      candidate_id: "CANDIDATE-1",
      genome: { mechanism: "bounded mechanism" },
      lineage: { parent_ids: [] },
      admission: "ADMITTED",
      admission_record: {
        source_text: rawSourceSentinel,
        execution_qualification: concealedSentinel,
      },
    }],
    evaluations: {
      "CANDIDATE-1": {
        execution_kind: "simulation",
        raw_metrics: { score: 0.75, evaluator_echo: rawEvaluatorSentinel },
        search_scalar: {
          value: 0.75,
          metric: "metrics.rmse",
          direction: "minimize",
        },
        status: "PASS",
        candidate_output_artifact: {
          artifact_id: "COUT-PROJECTION-TEST",
          artifact_type: "candidate_public_output",
          content_hash: sha256(Buffer.from("candidate-output", "utf8")),
          value: { output: { implementation: rawSourceSentinel } },
        },
        public_evaluation: {
          candidate_artifact_id: "HG-PROJECTION-TEST",
          candidate_id: "CANDIDATE-1",
          raw_evaluator_output: {
            score: 0.75,
            evaluator_echo: rawEvaluatorSentinel,
          },
          raw_candidate_output: rawSourceSentinel,
        },
        public_evaluation_artifact: {
          artifact_id: "PEVAL-PROJECTION-TEST",
          artifact_type: "public_evaluation",
          content_hash: sha256(Buffer.from("public-evaluation", "utf8")),
          value: { raw_candidate_output: rawSourceSentinel },
        },
        execution_qualification: { private_value: concealedSentinel },
        execution_telemetry: { stdout: concealedSentinel },
      },
    },
    fitness_vectors: {
      "CANDIDATE-1": {
        hard_gate_failures: [],
        hard_gate_status: "PASS",
      },
    },
    pareto_front_snapshot: {
      candidate_ids: ["CANDIDATE-1"],
      generation: 1,
    },
    pareto_candidate_ids: ["CANDIDATE-1"],
    checkpoint: {
      checkpoint_hash: checkpointHash,
      evolution_run_id: runId,
      generation: 1,
    },
    checkpoint_state: {
      concealed_handles: [concealedSentinel],
    },
    stop_certificate: {
      stop_reason: "max_generations",
      unresolved_candidates: [],
    },
    promotion_ceilings: {
      "CANDIDATE-1": "VALIDATION_SCREENED",
    },
    hidden_evaluations: [{
      hidden_result_hash: concealedSentinel,
    }],
    replication_stage: {
      candidate_id: "CANDIDATE-1",
      stage_id: "replication",
      status: "NOT_RUN",
    },
    replication_stages: {
      "CANDIDATE-1": {
        candidate_id: "CANDIDATE-1",
        stage_id: "replication",
        status: "NOT_RUN",
      },
    },
    passport_created: false,
    parliament_decision_id: null,
  };

  const literatureTest = {
    prediction_index: 0, target_prediction: "frozen prediction",
    outcome: "NOT_TESTED", competing_outcome: "NOT_TESTED",
    comparability: "UNKNOWN", discriminates: "UNASSESSED",
    evidence_links: ["CC-SUPPORT-1"], limitation: "missing observation",
    reported_evidence: [{ source_text: rawSourceSentinel }],
  };
  result.evaluations["CANDIDATE-1"].literature_comparison = {
    candidate_id: "CANDIDATE-1",
    assessment_kind: "RETROSPECTIVE_LITERATURE_COMPARISON",
    assessment_status: "MODEL_ASSESSED", independent_replication_count: null,
    scientific_promotion: false, literature_tests: [literatureTest], insights: [],
  };
  result.council.codex.cross_examination.literature_tests = [literatureTest];
  const first = writeEvolutionRunProjection({
    outputRoot,
    researchSnapshotBytes,
    result,
  });
  const second = writeEvolutionRunProjection({
    outputRoot,
    researchSnapshotBytes,
    result,
  });
  const expectedRunDirectory =
    `run-${createHash("sha256").update(runId, "utf8").digest("hex")}`;
  assert.equal(first.directory, second.directory);
  assert.equal(first.projection_hash, second.projection_hash);
  assert.equal(first.reused_existing_projection, false);
  assert.equal(second.reused_existing_projection, true);
  assert.equal(dirname(first.directory), join(outputRoot, expectedRunDirectory));
  assert.deepEqual(listFiles(first.directory), [
    "briefing.md",
    "council/aporia.json",
    "council/claude.json",
    "council/codex.json",
    "council/cross-examination.json",
    "evidence-graph.json",
    "evidence-summary.json",
    "evolution/candidates.json",
    "evolution/checkpoint.json",
    "evolution/evaluations.json",
    "evolution/fitness-vectors.json",
    "evolution/pareto.json",
    "evolution/stop-certificate.json",
    "manifest.json",
    "validation/summary.json",
  ]);

  const manifest = JSON.parse(
    readFileSync(join(first.directory, "manifest.json"), "utf8"),
  );
  assert.equal(manifest.canonical, false);
  assert.equal(manifest.projection_hash, first.projection_hash);
  assert.equal(manifest.files.length, first.file_count);
  for (const entry of manifest.files) {
    const bytes = readFileSync(
      join(first.directory, ...entry.path.split("/")),
    );
    assert.equal(entry.sha256, sha256(bytes));
    assert.equal(entry.bytes, bytes.byteLength);
  }
  const evidenceGraph = JSON.parse(
    readFileSync(join(first.directory, "evidence-graph.json"), "utf8"),
  );
  assert.equal(evidenceGraph.nodes[0].search_state, "UNSEARCHED");
  const projectedBytes = Buffer.concat(
    listFiles(first.directory).map((relativePath) =>
      readFileSync(join(first.directory, ...relativePath.split("/")))),
  ).toString("utf8");
  assert.equal(projectedBytes.includes(concealedSentinel), false);
  assert.equal(projectedBytes.includes(rawSourceSentinel), false);
  assert.equal(projectedBytes.includes(rawEvaluatorSentinel), false);
  assert.equal(projectedBytes.includes("RETROSPECTIVE_LITERATURE_COMPARISON"), true);
  assert.equal(projectedBytes.includes("frozen prediction"), true);
  assert.deepEqual(
    JSON.parse(
      readFileSync(
        join(first.directory, "evolution", "evaluations.json"),
        "utf8",
      ),
    )["CANDIDATE-1"].search_scalar,
    {
      direction: "minimize",
      metric: "metrics.rmse",
      value: 0.75,
    },
  );
  assert.equal(projectedBytes.includes("COUT-PROJECTION-TEST"), true);
  assert.equal(projectedBytes.includes("PEVAL-PROJECTION-TEST"), true);

  const forbiddenKeys = new Set([
    "checkpoint_state",
    "hidden_evaluations",
    "hidden_result_hash",
    "holdout_manifest",
    "admission_record",
    "source_text",
  ]);
  const assertNoForbiddenKey = (value) => {
    if (Array.isArray(value)) {
      for (const entry of value) assertNoForbiddenKey(entry);
      return;
    }
    if (value === null || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      assert.equal(forbiddenKeys.has(key), false, key);
      assertNoForbiddenKey(child);
    }
  };
  for (const relativePath of listFiles(first.directory).filter(
    (path) => path.endsWith(".json") && path !== "manifest.json",
  )) {
    assertNoForbiddenKey(JSON.parse(
      readFileSync(join(first.directory, ...relativePath.split("/")), "utf8"),
    ));
  }
  assert.deepEqual(
    Object.fromEntries(
      listFiles(layout.workspaceRoot).map((relativePath) => [
        relativePath,
        sha256(readFileSync(join(layout.workspaceRoot, ...relativePath.split("/")))),
      ]),
    ),
    workspaceBefore,
  );
  const {
    stop_certificate: _stopCertificate,
    promotion_ceilings: _promotionCeilings,
    replication_stage: _replicationStage,
    replication_stages: _replicationStages,
    ...partialBase
  } = result;
  const partialResult = {
    ...partialBase,
    evolution_run_id: "PARTIAL-RUN",
    status: "PARTIAL",
    council: null,
    aporia: null,
    partial_council_status: {
      record_version: "council-partial-v1",
      evolution_run_id: "PARTIAL-RUN",
      generation: 1,
      phase: "PROPOSALS",
      proposal_prompts: { codex: rawSourceSentinel },
      proposal_attempts: {
        codex: [{
          attempt_index: 1,
          prompt_hash: sha256(Buffer.from("partial-codex", "utf8")),
          model_routing_receipt: { provider: "codex" },
          status: "SUCCEEDED",
          brief: {
            mechanism: "Partial Codex mechanism retained for retry",
            prediction: "A bounded prediction survives a peer-lane failure",
          },
          council_brief_artifact: {
            brief_id: "CB-PARTIAL-CODEX",
            assertions: [{ assertion_id: "CA-PARTIAL-CODEX" }],
          },
          raw_model_output: concealedSentinel,
        }],
        claude: [{
          attempt_index: 1,
          prompt_hash: sha256(Buffer.from("partial-claude", "utf8")),
          model_routing_receipt: { provider: "claude" },
          status: "FAILED",
          failure_class: "PROVIDER_UNAVAILABLE",
        }],
      },
      cross_exam_attempts: { codex: [], claude: [] },
      round_hash: sha256(Buffer.from("partial-round", "utf8")),
    },
    checkpoint: {
      ...result.checkpoint,
      evolution_run_id: "PARTIAL-RUN",
      checkpoint_hash: sha256(Buffer.from("partial-checkpoint", "utf8")),
    },
  };
  const partial = writeEvolutionRunProjection({
    outputRoot,
    researchSnapshotBytes,
    result: partialResult,
  });
  const partialReplay = writeEvolutionRunProjection({
    outputRoot,
    researchSnapshotBytes,
    result: partialResult,
  });
  assert.equal(partial.reused_existing_projection, false);
  assert.equal(partialReplay.reused_existing_projection, true);
  assert.equal(
    existsSync(join(partial.directory, "evolution", "stop-certificate.json")),
    false,
  );
  assert.equal(
    JSON.parse(readFileSync(partial.manifest_path, "utf8")).status,
    "PARTIAL",
  );
  const partialStatusBytes = readFileSync(
    join(partial.directory, "council", "partial-status.json"),
    "utf8",
  );
  assert.equal(partialStatusBytes.includes("PROVIDER_UNAVAILABLE"), true);
  assert.equal(partialStatusBytes.includes(rawSourceSentinel), false);
  assert.equal(partialStatusBytes.includes(concealedSentinel), false);
  const partialCodexBytes = readFileSync(
    join(partial.directory, "council", "partial-codex.json"),
    "utf8",
  );
  assert.equal(
    partialCodexBytes.includes("Partial Codex mechanism retained for retry"),
    true,
  );
  assert.equal(partialCodexBytes.includes(concealedSentinel), false);
  assert.equal(
    existsSync(join(partial.directory, "council", "partial-claude.json")),
    false,
  );
  assert.throws(
    () => writeEvolutionRunProjection({
      outputRoot,
      researchSnapshotBytes,
      result: {
        ...result,
        evaluations: {
          "CANDIDATE-1": {
            ...result.evaluations["CANDIDATE-1"],
            search_scalar: {
              ...result.evaluations["CANDIDATE-1"].search_scalar,
              value: 0.5,
            },
          },
        },
      },
    }),
    (error) => error?.code === "EVOLUTION_RUN_PROJECTION_FAILED",
  );
});

test("the evolution runtime profile composes no classification or session worker", async (t) => {
  const layout = createInstalledLayout(t);
  const runtimeModule = await import(
    pathToFileURL(join(layout.distRoot, "installed-forge-runtime.mjs")).href
  );
  const rootAuthority =
    runtimeModule.createLocalStdioRootWorkspaceAuthorizationPort({
      clock: () => "2026-08-22T01:00:00.000Z",
    });
  const opened = runtimeModule.openPluginForgeRuntime({
    env: {
      PLUGIN_DATA: layout.pluginData,
      EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
      EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
    },
    clock: () => "2026-08-22T01:00:00.000Z",
    authorizeResolution: rootAuthority.authorizeResolution,
    evolutionDryRun: false,
    evolutionEvaluatorBundleBytes: SAMPLE_EVALUATOR_BYTES,
    evolutionHoldoutManifestBytes: SAMPLE_HOLDOUT_BYTES,
    evolutionRunSpecBytes: SAMPLE_SPEC_BYTES,
    runtimeProfile: "evolution",
    targetRef: "db.evolution_runs",
  });
  try {
    assert.notEqual(opened.runtime.evolutionWorker, null);
    assert.equal(opened.runtime.classificationWorker, null);
    assert.equal(opened.runtime.openWorker, null);
    assert.equal(opened.runtime.transitionWorker, null);
  } finally {
    opened.close();
  }
});

test("completed generation recovery reuses its first effect observation", () => {
  const source = readFileSync(
    join(PLUGIN_SOURCE, "installed-forge-runtime.mjs"),
    "utf8",
  );
  assert.equal(
    source.includes(
      "repairEvolutionEffectPublication(coordinator, identity.intentId, current)",
    ),
    true,
  );
  assert.equal(
    source.includes("if (current?.intent?.intent_id !== intentId) unavailable();"),
    true,
  );
});

for (const [label, materialArgs] of [
  [
    "a missing evaluator argument",
    ["--holdout-manifest-file", HOLDOUT_MANIFEST_RELATIVE_PATH],
  ],
  [
    "a duplicate evaluator argument",
    [
      "--evaluator-bundle-file",
      EVALUATOR_BUNDLE_RELATIVE_PATH,
      "--evaluator-bundle-file",
      EVALUATOR_BUNDLE_RELATIVE_PATH,
      "--holdout-manifest-file",
      HOLDOUT_MANIFEST_RELATIVE_PATH,
    ],
  ],
  [
    "a workspace escape",
    [
      "--evaluator-bundle-file",
      "../outside-evaluator.json",
      "--holdout-manifest-file",
      HOLDOUT_MANIFEST_RELATIVE_PATH,
    ],
  ],
  [
    "a non-file material",
    [
      "--evaluator-bundle-file",
      "inputs",
      "--holdout-manifest-file",
      HOLDOUT_MANIFEST_RELATIVE_PATH,
    ],
  ],
]) {
  test(`installed setup refuses ${label} before creating Forge state`, (t) => {
    const layout = createInstalledLayout(t);
    const result = spawnEvolutionSetup(
      layout,
      [],
      SAMPLE_SPEC_BYTES,
      {},
      materialArgs,
    );

    assertCliExitStatus(result, 72);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.command, "evolve setup");
    assert.equal(payload.error_code, "EVOLUTION_SETUP_INPUT_INVALID");
    assert.equal(payload.status, "FAIL");
    assert.equal(existsSync(join(layout.pluginData, "forge")), false);
  });
}

test("the installed bin refuses qualification without the pinned read binding", (t) => {
  const layout = createInstalledLayout(t, { withReadBinding: false });
  const result = spawnEvolutionSetup(layout);

  assertCliExitStatus(result, 72);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.command, "evolve setup");
  assert.equal(payload.error_code, "WORKSPACE_DENIED");
  assert.equal(payload.status, "FAIL");
  assert.equal(existsSync(join(layout.pluginData, "forge")), false);
});

for (const [label, invalidateBinding] of [
  [
    "missing",
    (layout) => rmSync(
      join(layout.pluginData, LOCAL_STDIO_BINDING_FILENAME),
    ),
  ],
  [
    "expired",
    (layout) => writeReadBinding(layout, {
      issued_at: "2020-01-01T00:00:00Z",
      expires_at: "2021-01-01T00:00:00Z",
    }),
  ],
  [
    "workspace-mismatched",
    (layout) => writeReadBinding(layout, {
      workspace_id: "WS-INSTALLED-EVOLUTION-OTHER",
    }),
  ],
]) {
  test(`evolve run refuses a ${label} local workspace binding`, (t) => {
    const layout = createInstalledLayout(t);
    const setup = spawnEvolutionSetup(layout);
    assertCliExitStatus(setup, 0);
    assert.equal(JSON.parse(setup.stdout).status, "QUALIFIED");

    invalidateBinding(layout);
    const run = spawnEvolutionRun(layout);

    assertCliExitStatus(run, 72);
    assert.deepEqual(JSON.parse(run.stdout), {
      command: "evolve run",
      error_code: "WORKSPACE_DENIED",
      message: "installed evolution run workspace binding was denied",
      status: "FAIL",
    });
  });
}

for (const terminalStatus of ["PARTIAL", "BLOCKED"]) {
  test(`a ${terminalStatus} run does not exit as a passing generation`, (t) => {
    const layout = createInstalledLayout(t, { forceTerminalStatus: true });
    const setup = spawnEvolutionSetup(layout);
    assertCliExitStatus(setup, 0);

    const run = spawnEvolutionRun(layout, SAMPLE_SPEC.evolution_run_id, {
      EFOUNDRY_TEST_FORCE_TERMINAL_STATUS: terminalStatus,
    });

    assertCliExitStatus(run, 30);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.status, terminalStatus);
    // src/epistemic_foundry/cli/main.py already fixed this meaning: only
    // COMPLETED is PASS/0 and every other terminal status is BLOCKED/30. A
    // PARTIAL run records its Effect as FAILED, so exit 0 told a scripted
    // caller the generation finished successfully.
    assert.notEqual(run.status, 0);
  });
}

test("a COMPLETED run still exits as a passing generation", (t) => {
  const layout = createInstalledLayout(t, { forceTerminalStatus: true });
  const setup = spawnEvolutionSetup(layout);
  assertCliExitStatus(setup, 0);

  const run = spawnEvolutionRun(layout, SAMPLE_SPEC.evolution_run_id, {
    EFOUNDRY_TEST_FORCE_TERMINAL_STATUS: "COMPLETED",
  });

  assertCliExitStatus(run, 0);
  assert.equal(JSON.parse(run.stdout).status, "COMPLETED");
});

test("an unresolved dry run is reconciliation, not a clean DRY_RUN", (t) => {
  const layout = createInstalledLayout(t, {
    interruptFirstEffectInspect: true,
  });
  const run = spawnEvolutionSetup(layout, ["--dry-run"], SAMPLE_SPEC_BYTES, {
    EFOUNDRY_TEST_INTERRUPT_FIRST_LEDGER_READ: "1",
  });

  assertCliExitStatus(run, 73);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.command, "evolve setup");
  // The worker already judged this effect unresolved. Reading dry_run first
  // republished it as a clean DRY_RUN with exit 0, which is the one answer an
  // unresolved effect must never be given: it reads as proof nothing happened.
  assert.equal(payload.result.effect_status, "UNKNOWN");
  assert.equal(payload.result.reconciliation_required, true);
  assert.equal(payload.result.committed, null);
  assert.notEqual(payload.status, "DRY_RUN");
  assert.equal(payload.status, "RECONCILIATION_REQUIRED");
  assert.notEqual(run.status, 0);
});

test("a refused durable binding is a refusal, not a runtime that could not start", (t) => {
  const layout = createInstalledLayout(t);
  const setup = spawnEvolutionSetup(layout);
  assertCliExitStatus(setup, 0);
  assert.equal(JSON.parse(setup.stdout).status, "QUALIFIED");

  // The qualification binding is immutable at revision 0. Moving it forward
  // leaves durable state the worker can read and refuse; the process still
  // starts, imports, and reaches a judgement.
  const recordId = recordIdFor(SAMPLE_SPEC.evolution_run_id);
  const stateStore = openSQLiteStateStore(
    join(layout.pluginData, "forge", "state.sqlite3"),
  );
  try {
    const record = stateStore.readRevisionedRecord(
      EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
      recordId,
    );
    assert.equal(record.revision, 0);
    const swapped = stateStore.compareAndSwapRevision({
      recordType: EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
      recordId,
      expectedRevision: 0,
      value: record.value,
    });
    assert.equal(swapped.ok, true);
    assert.equal(swapped.currentRevision, 1);
  } finally {
    stateStore.close();
  }

  const replay = spawnEvolutionSetup(layout);
  assertCliExitStatus(replay, 72);
  const payload = JSON.parse(replay.stdout);
  assert.equal(payload.command, "evolve setup");
  assert.equal(payload.status, "FAIL");
  // Reporting RUNTIME_UNAVAILABLE here would send the operator to the
  // interpreter and the payload instead of to the D01 record that blocked it.
  assert.notEqual(payload.error_code, "RUNTIME_UNAVAILABLE");
  assert.equal(
    ["EVOLUTION_RUN_BINDING_INVALID", "EVOLUTION_RUN_BINDING_MISSING"]
      .includes(payload.error_code),
    true,
    payload.error_code,
  );
  assert.notEqual(replay.status, 71);
});

test("the actual bundled bridge absence fails integrity before execution", (t) => {
  const layout = createInstalledLayout(t, { useActualPythonRuntime: true });
  const result = spawnEvolutionSetup(
    layout,
    [],
    SAMPLE_SPEC_BYTES,
    { EFOUNDRY_PYTHON: "" },
  );

  assertCliExitStatus(result, 71);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.command, "evolve setup");
  assert.equal(
    payload.error_code,
    "RUNTIME_INTEGRITY_FAILED",
  );
  assert.equal(payload.status, "FAIL");
});

test("the installed bin rejects any expected revision other than null", (t) => {
  const layout = createInstalledLayout(t);
  const result = spawnSync(
    process.execPath,
    [
      join(layout.pluginRoot, "bin", "efoundry.mjs"),
      "--json",
      "evolve",
      "setup",
      "--evaluator-bundle-file",
      layout.evaluatorBundleRelativePath,
      "--holdout-manifest-file",
      layout.holdoutManifestRelativePath,
      "--idempotency-key",
      "installed-evolution-setup-invalid",
      "--expected-revision",
      "0",
    ],
    {
      cwd: layout.workspaceRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
        EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
        PLUGIN_DATA: layout.pluginData,
      },
      input: SAMPLE_SPEC_BYTES,
      windowsHide: true,
    },
  );

  assertCliExitStatus(result, 72);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.command, "evolve setup");
  assert.equal(payload.error_code, "EVOLUTION_SETUP_INPUT_INVALID");
  assert.equal(existsSync(join(layout.pluginData, "forge")), false);
});

test("the installed bin does not expose other bundled EVOLVE commands", (t) => {
  const layout = createInstalledLayout(t);
  const result = spawnSync(
    process.execPath,
    [
      join(layout.pluginRoot, "bin", "efoundry.mjs"),
      "--json",
      "evolve",
      "alpha-check",
      "ignored-input.json",
    ],
    {
      cwd: layout.workspaceRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
        EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
        PLUGIN_DATA: layout.pluginData,
      },
      windowsHide: true,
    },
  );

  assertCliExitStatus(result, 71);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.command, "evolve");
  assert.equal(payload.error_code, "EVOLUTION_COMMAND_UNAVAILABLE");
  assert.equal(payload.status, "UNAVAILABLE");
  assert.equal(existsSync(join(layout.pluginData, "forge")), false);
});

test("the installed bin refuses private Python transport commands", (t) => {
  const layout = createInstalledLayout(t);
  const result = spawnSync(
    process.execPath,
    [
      join(layout.pluginRoot, "bin", "efoundry.mjs"),
      "--json",
      "_execute-qualified-evolution-run-stdin",
    ],
    {
      cwd: layout.workspaceRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        EFOUNDRY_INTERNAL_DISPATCH_TOKEN: "a".repeat(64),
        EFOUNDRY_INTERNAL_OPERATION:
          "_execute-qualified-evolution-run-stdin",
        EFOUNDRY_WORKSPACE_ID: WORKSPACE_ID,
        EFOUNDRY_WORKSPACE_ROOT: layout.workspaceRoot,
        PLUGIN_DATA: layout.pluginData,
      },
      input: Buffer.from("{}", "utf8"),
      windowsHide: true,
    },
  );

  assertCliExitStatus(result, 71);
  assert.doesNotThrow(() => JSON.parse(result.stdout));
  assert.equal(existsSync(join(layout.pluginData, "forge")), false);
});
