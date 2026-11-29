import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const SOURCE_TREE_MODULE = new URL(".", import.meta.url).pathname.endsWith("/src/");
const { requireMemoryAccess } = await import(SOURCE_TREE_MODULE
  ? "../../../packages/foundry-kernel/src/memory/policy/index.mjs"
  : "./foundry-kernel/memory/policy/index.mjs");
const {
  PATH_BOUNDARY,
  PATH_TARGET_MODE,
  resolveBoundaryPath,
  resolvePluginPaths,
} = await import(SOURCE_TREE_MODULE
  ? "../../../packages/plugin-host/src/paths/path-resolution.mjs"
  : "./plugin-host/paths/path-resolution.mjs");
import * as bundledPythonRuntime from "./python-runtime.mjs";

const SCHEMA = Object.freeze({
  adjudication: "https://epistemic-foundry.local/schemas/adjudication.schema.json",
  attestation: "https://epistemic-foundry.local/schemas/attestation.schema.json",
  biasRisk: "https://epistemic-foundry.local/schemas/bias-risk-register.schema.json",
  claim: "https://epistemic-foundry.local/schemas/claim-card.schema.json",
  claimDecision: "https://epistemic-foundry.local/schemas/promotion-decision.schema.json",
  claimLifecycle: "https://epistemic-foundry.local/schemas/claim-lifecycle-event.schema.json",
  councilBrief: "https://epistemic-foundry.local/schemas/council-brief.schema.json",
  coverage: "https://epistemic-foundry.local/schemas/coverage-snapshot.schema.json",
  crossExamination: "https://epistemic-foundry.local/schemas/cross-examination.schema.json",
  documentRegistration: "https://epistemic-foundry.local/schemas/document-registration.schema.json",
  event: "https://epistemic-foundry.local/schemas/event-record.schema.json",
  evolutionRunSpec: "https://epistemic-foundry.local/schemas/evolution-run-spec.schema.json",
  experimentResult: "https://epistemic-foundry.local/schemas/experiment-result.schema.json",
  gateDecision: "https://epistemic-foundry.local/schemas/gate-decision.schema.json",
  hypothesisGenome: "https://epistemic-foundry.local/schemas/hypothesis-genome.schema.json",
  minorityReport: "https://epistemic-foundry.local/schemas/minority-report.schema.json",
  memoryPolicy: "https://epistemic-foundry.local/schemas/memory-policy.schema.json",
  consent: "https://epistemic-foundry.local/schemas/consent-record.schema.json",
  modelRouting: "https://epistemic-foundry.local/schemas/model-routing-receipt.schema.json",
  passport: "https://epistemic-foundry.local/schemas/hypothesis-passport.schema.json",
  queryPlan: "https://epistemic-foundry.local/schemas/query-plan.schema.json",
  retrievalCandidate: "https://epistemic-foundry.local/schemas/retrieval-candidate.schema.json",
  retrievalRun: "https://epistemic-foundry.local/schemas/retrieval-run.schema.json",
  rolePlan: "https://epistemic-foundry.local/schemas/role-dispatch-plan.schema.json",
  searchCompleteness: "https://epistemic-foundry.local/schemas/search-completeness-certificate.schema.json",
  searchReceipt: "https://epistemic-foundry.local/schemas/search-lane-receipt.schema.json",
  skillLockfile: "https://epistemic-foundry.local/schemas/skill-lockfile.schema.json",
  validationPlan: "https://epistemic-foundry.local/schemas/validation-plan.schema.json",
  validationTarget: "https://epistemic-foundry.local/schemas/validation-target-manifest.schema.json",
});

export class InstalledDomainOperationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "InstalledDomainOperationError";
    this.code = code;
  }
}

const fail = (message) => {
  throw new InstalledDomainOperationError(
    "INSTALLED_FORGE_MUTATION_INPUT_INVALID",
    message,
  );
};

const failIntegrity = (message) => {
  throw new InstalledDomainOperationError(
    "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
    message,
  );
};

const failDependency = (message) => {
  throw new InstalledDomainOperationError(
    "INSTALLED_FORGE_MUTATION_DEPENDENCY_UNAVAILABLE",
    message,
  );
};

const runInstalledBundledJsonAsync = (...args) => {
  if (typeof bundledPythonRuntime.runBundledJsonAsync !== "function") {
    failDependency("the bundled asynchronous Python runtime is unavailable");
  }
  return bundledPythonRuntime.runBundledJsonAsync(...args);
};

const failRevision = (message) => {
  throw new InstalledDomainOperationError(
    "INSTALLED_FORGE_MUTATION_REVISION_CONFLICT",
    message,
  );
};

const sha256 = (value) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;

const canonicalJson = (value) => {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`,
  ).join(",")}}`;
};

const hashJson = (value) => sha256(Buffer.from(canonicalJson(value), "utf8"));

const RETRIEVAL_LANES = Object.freeze([
  "lexical",
  "semantic",
  "citation",
  "entity_variable",
  "mechanism",
  "counterevidence",
  "null",
  "boundary",
  "method",
  "temporal",
  "external_novelty",
]);
const RETRIEVAL_QUERY_FAMILIES = Object.freeze({
  lexical: Object.freeze([["FORWARD", "forward_queries"]]),
  semantic: Object.freeze([["FORWARD", "forward_queries"]]),
  citation: Object.freeze([["FORWARD", "forward_queries"]]),
  entity_variable: Object.freeze([["FORWARD", "forward_queries"]]),
  mechanism: Object.freeze([["FORWARD", "forward_queries"]]),
  counterevidence: Object.freeze([
    ["FORWARD", "forward_queries"],
    ["REVERSE", "reverse_queries"],
  ]),
  null: Object.freeze([["NULL", "null_queries"]]),
  boundary: Object.freeze([["BOUNDARY", "boundary_queries"]]),
  method: Object.freeze([["METHOD", "method_queries"]]),
  temporal: Object.freeze([["FORWARD", "forward_queries"]]),
  external_novelty: Object.freeze([["NOVELTY", "novelty_queries"]]),
});

const uniqueQueryText = (value, label) => {
  if (!Array.isArray(value)) fail(`${label} is not a query array`);
  const result = [];
  for (const candidate of value) {
    if (typeof candidate !== "string") fail(`${label} contains a non-string query`);
    const normalized = candidate.trim();
    if (normalized.length > 0 && !result.includes(normalized)) result.push(normalized);
  }
  if (result.length === 0) fail(`${label} has no executable query`);
  return result;
};

const queryBatchForLane = (plan, lane) => ({
  lane,
  families: RETRIEVAL_QUERY_FAMILIES[lane].map(([family, field]) => ({
    family,
    queries: uniqueQueryText(plan[field], `${lane}.${field}`),
  })),
});

const sealSearchReceipt = (value) => ({
  ...value,
  receipt_hash: hashJson(value),
});

const reconcileInstalledSearchReceipts = ({
  corpusSnapshotHash,
  executionRunId,
  finishedAt,
  lexicalReceipt,
  plan,
  startedAt,
}) => {
  if (
    lexicalReceipt === null || typeof lexicalReceipt !== "object" ||
    lexicalReceipt.lane !== "lexical" ||
    lexicalReceipt.receipt_kind !== "EXECUTION" ||
    !["SEARCHED_NONE", "SEARCHED_WITH_RESULTS", "PARTIAL", "BLOCKED", "FAILED"].includes(
      lexicalReceipt.search_state,
    ) ||
    lexicalReceipt.query_plan_id !== plan.query_plan_id ||
    lexicalReceipt.plan_hash !== plan.plan_hash ||
    lexicalReceipt.corpus_snapshot_hash !== corpusSnapshotHash
  ) {
    failIntegrity("the lexical backend returned a receipt outside the sealed QueryPlan");
  }

  const decisions = new Map(plan.lane_decisions.map((decision) => [decision.lane, decision]));
  if (
    decisions.size !== RETRIEVAL_LANES.length ||
    RETRIEVAL_LANES.some((lane) => !decisions.has(lane))
  ) {
    failIntegrity("the sealed QueryPlan does not reconcile all retrieval lanes");
  }

  return RETRIEVAL_LANES.map((lane) => {
    const decision = decisions.get(lane);
    if (decision.disposition === "SELECTED" && lane === "lexical") {
      if (
        canonicalJson(lexicalReceipt.lane_decision_evidence_ids) !==
        canonicalJson(decision.evidence_ids)
      ) {
        failIntegrity("the lexical receipt cites a different lane decision");
      }
      return lexicalReceipt;
    }

    const receiptId = `SLR-${identityHash(
      executionRunId,
      plan.query_plan_id,
      lane,
    ).slice(0, 48)}`;
    if (decision.disposition !== "SELECTED") {
      return sealSearchReceipt({
        receipt_id: receiptId,
        run_id: executionRunId,
        query_plan_id: plan.query_plan_id,
        plan_hash: plan.plan_hash,
        lane,
        receipt_kind: "SENTINEL",
        sentinel_reason: decision.disposition,
        lane_decision_evidence_ids: [...decision.evidence_ids],
        query_text: null,
        query_hash: null,
        scope_filter: null,
        corpus_snapshot_hash: null,
        index_versions: null,
        result_ids: null,
        result_count: null,
        excluded_count: null,
        stop_reason: null,
        search_state: "UNSEARCHED",
        recall_proxy: null,
        errors: [],
        started_at: null,
        finished_at: null,
      });
    }

    const queryBatch = queryBatchForLane(plan, lane);
    const queryText = canonicalJson(queryBatch);
    return sealSearchReceipt({
      receipt_id: receiptId,
      run_id: executionRunId,
      query_plan_id: plan.query_plan_id,
      plan_hash: plan.plan_hash,
      lane,
      receipt_kind: "EXECUTION",
      sentinel_reason: null,
      lane_decision_evidence_ids: [...decision.evidence_ids],
      query_text: queryText,
      query_hash: sha256(Buffer.from(queryText, "utf8")),
      scope_filter: lexicalReceipt.scope_filter,
      corpus_snapshot_hash: corpusSnapshotHash,
      index_versions: lexicalReceipt.index_versions,
      result_ids: null,
      result_count: null,
      excluded_count: null,
      stop_reason: "backend_unavailable",
      search_state: "BLOCKED",
      recall_proxy: null,
      errors: [
        `the installed search executor cannot serve selected ${lane} queries from the sealed QueryPlan`,
      ],
      started_at: startedAt,
      finished_at: finishedAt,
    });
  });
};

const buildSearchCompletenessCertificate = ({
  generatedAt,
  plan,
  receipts,
  runId,
}) => {
  const receiptByLane = new Map(receipts.map((receipt) => [receipt.lane, receipt]));
  const decisionByLane = new Map(plan.lane_decisions.map((decision) => [decision.lane, decision]));
  const scopeForLane = (lane) => `${receipts[0].query_plan_id}:${lane}`;
  const laneReconciliations = RETRIEVAL_LANES.map((lane) => {
    const receipt = receiptByLane.get(lane);
    const decision = decisionByLane.get(lane);
    const selected = decision.disposition === "SELECTED";
    const conclusive = ["SEARCHED_NONE", "SEARCHED_WITH_RESULTS"].includes(
      receipt.search_state,
    );
    return {
      lane,
      selected,
      plan_disposition: decision.disposition,
      receipt_ids: [receipt.receipt_id],
      receipt_states: [receipt.search_state],
      reconciled_state: receipt.search_state,
      executed_scope_ids: conclusive || receipt.search_state === "PARTIAL"
        ? [scopeForLane(lane)]
        : [],
      unsearched_scope_ids: conclusive ? [] : [scopeForLane(lane)],
    };
  });
  const lanesIn = (...states) => RETRIEVAL_LANES.filter(
    (lane) => states.includes(receiptByLane.get(lane).search_state),
  );
  const requiredStates = plan.required_lanes.map(
    (lane) => receiptByLane.get(lane).search_state,
  );
  const completionState = requiredStates.includes("FAILED")
    ? "FAIL"
    : requiredStates.includes("BLOCKED")
      ? "BLOCKED"
      : requiredStates.some((state) => ["PARTIAL", "UNSEARCHED"].includes(state))
        ? "PARTIAL"
        : "PASS";
  const searchedScope = laneReconciliations.flatMap((row) => row.executed_scope_ids);
  const unsearchedScope = laneReconciliations.flatMap((row) => row.unsearched_scope_ids);
  const externalCovered =
    ["SEARCHED_NONE", "SEARCHED_WITH_RESULTS"].includes(
      receiptByLane.get("external_novelty").search_state,
    ) && unsearchedScope.length === 0;
  const passed = completionState === "PASS";
  const body = {
    run_id: runId,
    subject_ref: plan.insight_id,
    query_plan_id: plan.query_plan_id,
    plan_hash: plan.plan_hash,
    work_class: plan.work_class,
    required_lanes: [...plan.required_lanes],
    lane_receipt_ids: receipts.map((receipt) => receipt.receipt_id),
    lane_reconciliations: laneReconciliations,
    completed_lanes: lanesIn("SEARCHED_NONE", "SEARCHED_WITH_RESULTS"),
    partial_lanes: lanesIn("PARTIAL"),
    blocked_lanes: lanesIn("BLOCKED"),
    failed_lanes: lanesIn("FAILED"),
    unsearched_lanes: lanesIn("UNSEARCHED"),
    searched_scope: [...new Set(searchedScope)],
    unsearched_scope: [...new Set(unsearchedScope)],
    completion_state: completionState,
    absence_claim_ceiling: !passed
      ? "NONE"
      : externalCovered
        ? "EXTERNAL_CONDITIONAL"
        : "CORPUS_CONDITIONAL",
    novelty_claim_ceiling: !passed
      ? "NOT_ASSESSED"
      : externalCovered
        ? "CORPUS_NOVEL_ONLY"
        : "SEARCH_CONDITIONAL",
    known_failures: RETRIEVAL_LANES.filter((lane) =>
      ["BLOCKED", "FAILED"].includes(receiptByLane.get(lane).search_state)
    ).map((lane) => `lane ${lane} reconciled to ${receiptByLane.get(lane).search_state}`),
    generated_at: generatedAt,
  };
  const certificate = {
    certificate_id: `SCC-${hashJson(body).slice("sha256:".length)}`,
    ...body,
  };
  certificate.certificate_hash = hashJson(certificate);
  return certificate;
};
const readableConfidentiality = (manifest) =>
  manifest?.confidentiality === "public" || manifest?.confidentiality === "internal";

// D03 receipts name a schema in either canonical form: the absolute `$id` this
// module's SCHEMA table uses, or the repository-relative `schemas/<name>.schema.json`
// path. All 127 canonical contracts satisfy
// `schema_id == "https://epistemic-foundry.local/" + schema_file`, so the two
// forms are the same schema, and the transition gate already treats them as
// interchangeable (transition-admission-gate.mjs:196-221).
//
// Every lookup here compared `receipt.schema_ref` to an absolute URL with strict
// inequality, so a document sealed under the relative form was invisible.
// Measured: `publishGateDecision` records `schemas/gate-decision.schema.json`
// (gate-decision-publisher.mjs:390), so a GateDecision an operator sealed --
// admissible to the session transition gate -- did not exist as far as
// Parliament was concerned, and `foundry.parliament.execute` reported
// "Parliament requires stored gate decisions bound to this run and subject".
const ABSOLUTE_SCHEMA_PREFIX = "https://epistemic-foundry.local/";
const schemaRefMatches = (recorded, schemaRef) => {
  if (typeof recorded !== "string" || recorded.length === 0) return false;
  if (recorded === schemaRef) return true;
  return (
    schemaRef.startsWith(ABSOLUTE_SCHEMA_PREFIX) &&
    recorded === schemaRef.slice(ABSOLUTE_SCHEMA_PREFIX.length)
  );
};

const parseArtifact = (resolved, schemaRef, validateDomainArtifact) => {
  if (!schemaRefMatches(resolved.receipt.schema_ref, schemaRef)) {
    failIntegrity("artifact schema binding changed");
  }
  try {
    // Validate under the exact ref the receipt sealed, so the verdict is about
    // the binding D03 holds rather than the form this caller happened to name.
    return validateDomainArtifact(resolved.receipt.schema_ref, resolved.bytes);
  } catch (error) {
    // "This stored artifact is corrupt" and "the validator could not run" are
    // different claims, and the bare catch made every one of them the first.
    // A missing interpreter or a failed schema registry says nothing about
    // these bytes, so it must keep its own code and travel to the handler's
    // unavailability branch instead of being reported as sealed-state
    // corruption that no operator can act on.
    if (error?.code === "DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE") throw error;
    failIntegrity("stored artifact no longer validates against its sealed schema");
  }
};

const schemaArtifacts = (store, schemaRef, validateDomainArtifact) => {
  const values = [];
  const seen = new Set();
  for (const receipt of store.enumerateReceipts()) {
    if (
      !schemaRefMatches(receipt.schema_ref, schemaRef) ||
      seen.has(receipt.artifact_id)
    ) {
      continue;
    }
    const resolved = store.resolveReceipt(receipt.receipt_id);
    if (
      resolved.artifactId !== receipt.artifact_id ||
      resolved.receipt.receipt_id !== receipt.receipt_id
    ) {
      failIntegrity("artifact receipt resolution changed identity");
    }
    if (!readableConfidentiality(resolved.manifest)) continue;
    values.push({
      artifactId: receipt.artifact_id,
      manifest: resolved.manifest,
      value: parseArtifact(resolved, schemaRef, validateDomainArtifact),
    });
    seen.add(receipt.artifact_id);
  }
  return values;
};

const artifactBindingById = (store, artifactId, schemaRef, validateDomainArtifact) => {
  const receipt = store.enumerateReceipts().find(
    (entry) =>
      entry.artifact_id === artifactId && schemaRefMatches(entry.schema_ref, schemaRef),
  );
  if (receipt === undefined) return null;
  const resolved = store.resolveReceipt(receipt.receipt_id);
  if (resolved.artifactId !== artifactId) {
    failIntegrity("artifact receipt resolution changed identity");
  }
  if (!readableConfidentiality(resolved.manifest)) return null;
  return Object.freeze({
    manifest: resolved.manifest,
    value: parseArtifact(resolved, schemaRef, validateDomainArtifact),
  });
};

const artifactById = (store, artifactId, schemaRef, validateDomainArtifact) =>
  artifactBindingById(store, artifactId, schemaRef, validateDomainArtifact)?.value ?? null;

const artifactByHash = (store, contentHash) => {
  const manifest = store.enumerateArtifacts().find(
    (entry) =>
      entry.content_hash === contentHash && readableConfidentiality(entry),
  );
  return manifest ?? null;
};

const prepareDomainArtifact = ({
  artifactId,
  artifactType,
  context,
  inputArtifactIds,
  schemaRef,
  value,
  validateDomainArtifact,
}) => {
  const bytes = Buffer.from(canonicalJson(value), "utf8");
  if (validateDomainArtifact !== null) {
    validateDomainArtifact(schemaRef, bytes);
  }
  return {
    artifactId,
    bytes,
    schemaRef,
    metadata: {
      artifact: {
        artifactId,
        artifactType,
        confidentiality: "internal",
        createdAt: context.generatedAt,
        createdBy: context.auth.principal_id,
        encryption: {
          atRest: true,
          inTransit: true,
          keyRef: "local://epistemic-foundry/plugin-data",
        },
        inputArtifactIds,
        license: null,
        lineageEventIds: [],
        mediaType: "application/json",
        provenanceManifestId: `PROV-${artifactId}`,
        retentionClass: "project",
      },
      receipt: {
        actionIntentId: null,
        createdAt: context.generatedAt,
        createdBy: {
          actorId: context.auth.principal_id,
          actorType: context.auth.principal_type,
        },
        receiptId: `AR-${artifactId}`,
        schemaRef,
        validationResults: [{
          check: "canonical_domain_schema",
          status: "PASS",
          details: schemaRef,
        }],
      },
    },
  };
};

const validatePreparedDomainArtifacts = (prepared) => {
  if (typeof bundledPythonRuntime.validateBundledDomainArtifacts !== "function") {
    failDependency("the bundled batch domain validator is unavailable");
  }
  const validated = bundledPythonRuntime.validateBundledDomainArtifacts(
    prepared.map(({ bytes, schemaRef }) => ({ bytes, schemaRef })),
  );
  if (validated !== prepared.length) {
    failIntegrity("the batch domain validator did not reconcile every artifact");
  }
};

const putPreparedDomainArtifacts = (artifactStore, prepared) => {
  const requests = prepared.map(({ bytes, metadata }) => ({ bytes, metadata }));
  const results = typeof artifactStore.putArtifacts === "function"
    ? artifactStore.putArtifacts(requests)
    : requests.map(({ bytes, metadata }) => artifactStore.putArtifact(bytes, metadata));
  if (
    results.length !== prepared.length ||
    results.some((result, index) =>
      result.manifest.artifact_id !== prepared[index].artifactId)
  ) {
    failIntegrity("the artifact store did not reconcile the prepared domain artifact set");
  }
  return prepared.map((entry) => entry.artifactId);
};

const putDomainArtifact = ({ artifactStore, ...request }) => {
  const prepared = prepareDomainArtifact(request);
  putPreparedDomainArtifacts(artifactStore, [prepared]);
  return prepared.artifactId;
};

const requireRevision = (value) => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || String(parsed) !== value) {
    fail("expected_revision is not a canonical revision");
  }
  return parsed;
};

const requireExactRevision = (observed, expected, label) => {
  if (typeof observed !== "string" || observed.length === 0) {
    failIntegrity(`${label} does not expose a canonical revision`);
  }
  if (observed !== expected) {
    failRevision(`${label} changed after the caller selected expected_revision`);
  }
  return observed;
};

const pathErrorCode = (error) =>
  error !== null && typeof error === "object" && typeof error.code === "string"
    ? error.code
    : null;

const requireOrdinaryDirectory = (path, label) => {
  try {
    const metadata = lstatSync(path);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      failDependency(`${label} is not an ordinary directory`);
    }
  } catch (error) {
    if (error instanceof InstalledDomainOperationError) throw error;
    failDependency(`${label} is unavailable`);
  }
};

const requireOrdinaryFile = (path, label) => {
  try {
    const metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      failDependency(`${label} is not an ordinary file`);
    }
  } catch (error) {
    if (error instanceof InstalledDomainOperationError) throw error;
    failDependency(`${label} is unavailable`);
  }
};

const resolveRetrievalIndexPath = ({
  indexMustExist,
  pluginData,
  pluginRoot,
  workspaceRoot,
}) => {
  let resolution;
  try {
    resolution = resolvePluginPaths({ pluginData, pluginRoot, workspaceRoot });
  } catch {
    failDependency("the installed output roots could not be authenticated");
  }

  const retrievalRelativePath = "forge/retrieval";
  let retrieval;
  try {
    retrieval = resolveBoundaryPath(resolution, {
      boundary: PATH_BOUNDARY.PLUGIN_DATA,
      relativePath: retrievalRelativePath,
      targetMode: PATH_TARGET_MODE.EXISTING,
    });
  } catch (error) {
    if (pathErrorCode(error) !== "PATH_TARGET_MISSING") {
      failDependency("the retrieval output directory crosses the PLUGIN_DATA boundary");
    }
    try {
      const createTarget = resolveBoundaryPath(resolution, {
        boundary: PATH_BOUNDARY.PLUGIN_DATA,
        relativePath: retrievalRelativePath,
        targetMode: PATH_TARGET_MODE.CREATE,
      });
      mkdirSync(createTarget.canonicalPath, { recursive: false, mode: 0o700 });
      retrieval = resolveBoundaryPath(resolution, {
        boundary: PATH_BOUNDARY.PLUGIN_DATA,
        relativePath: retrievalRelativePath,
        targetMode: PATH_TARGET_MODE.EXISTING,
      });
    } catch {
      failDependency("the retrieval output directory could not be created safely");
    }
  }
  requireOrdinaryDirectory(retrieval.canonicalPath, "the retrieval output directory");

  const indexRelativePath = `${retrievalRelativePath}/paper-curation.sqlite3`;
  let index;
  try {
    index = resolveBoundaryPath(resolution, {
      boundary: PATH_BOUNDARY.PLUGIN_DATA,
      relativePath: indexRelativePath,
      targetMode: indexMustExist
        ? PATH_TARGET_MODE.EXISTING
        : PATH_TARGET_MODE.CREATE,
    });
  } catch (error) {
    if (!indexMustExist && pathErrorCode(error) === "PATH_TARGET_EXISTS") {
      try {
        index = resolveBoundaryPath(resolution, {
          boundary: PATH_BOUNDARY.PLUGIN_DATA,
          relativePath: indexRelativePath,
          targetMode: PATH_TARGET_MODE.EXISTING,
        });
      } catch {
        failDependency("the retrieval index path could not be authenticated");
      }
    } else {
      failDependency("the retrieval index path crosses the PLUGIN_DATA boundary");
    }
  }
  if (index.targetExists) {
    requireOrdinaryFile(index.canonicalPath, "the retrieval index");
  }
  return index.canonicalPath;
};

const executeSearch = async ({
  artifactStore,
  context,
  identities,
  lease,
  validateDomainArtifact,
  pluginData,
  pluginRoot,
  workspaceRoot,
}) => {
  const prepareSearchArtifact = (request) => prepareDomainArtifact({
    ...request,
    validateDomainArtifact: null,
  });
  const args = context.validatedArguments.arguments;
  const plan = artifactById(
    artifactStore,
    args.query_plan_id,
    SCHEMA.queryPlan,
    validateDomainArtifact,
  );
  if (plan === null || plan.query_plan_id !== args.query_plan_id) {
    fail("the preregistered QueryPlan does not exist");
  }
  if (!Array.isArray(plan.scope_partitions) || plan.scope_partitions.length !== 0) {
    fail(
      "the installed lexical backend cannot enforce QueryPlan scope_partitions; " +
        "use an unpartitioned corpus search or a scope-aware backend",
    );
  }
  const lexicalDecision = plan.lane_decisions.find((entry) => entry.lane === "lexical");
  if (lexicalDecision === undefined) fail("QueryPlan has no lexical lane decision");
  if (lexicalDecision.disposition !== "SELECTED") {
    fail("the installed retrieval backend can execute only a QueryPlan with a selected lexical lane");
  }
  if (
    plan.budget.max_queries < 1 ||
    plan.budget.max_documents < 1 ||
    plan.budget.max_seconds < 1
  ) {
    fail("the preregistered search budget does not permit execution");
  }
  const queries = [...plan.forward_queries, ...plan.reverse_queries]
    .filter((value, index, values) => value.trim() !== "" && values.indexOf(value) === index);
  if (queries.length === 0) {
    fail("selected lexical lane has no executable query");
  }
  const expression = queries
    .slice(0, plan.budget.max_queries)
    .map((query) => `"${query.replaceAll('"', '""')}"`)
    .join(" OR ");
  const executionRunId = `MCPSEARCH-${identityHash(
    context.requestId,
    identities.receiptId,
  ).slice(0, 40)}`;
  const indexPath = resolveRetrievalIndexPath({
    indexMustExist: false,
    pluginData,
    pluginRoot,
    workspaceRoot,
  });
  const publicCorpusRoot = join(workspaceRoot, "docs", "papers");
  const publicCorpusPolicy = join(
    pluginRoot,
    "dist",
    "paper-curation-public-corpus-policy.json",
  );
  const leaseRemainingMilliseconds = () =>
    Math.floor(Date.parse(lease.expires_at) - Date.now());
  const requestedSearchMilliseconds = plan.budget.max_seconds * 1_000;
  if (
    !Number.isFinite(leaseRemainingMilliseconds()) ||
    leaseRemainingMilliseconds() <= 0 ||
    requestedSearchMilliseconds >= leaseRemainingMilliseconds()
  ) {
    fail("the preregistered search budget does not fit inside the current capability lease");
  }

  // QueryPlan pins a content-addressed corpus snapshot.  When the authenticated
  // cache already carries that snapshot, reading its immutable metadata is
  // sufficient: rescanning 125 MB of source text before every query both adds
  // no integrity and can consume the entire search budget before FTS starts.
  // A missing, corrupt, or different cache is rebuilt from the read-only public
  // corpus, while the preregistered max_seconds remains reserved for retrieval.
  let authenticatedIndexPath = null;
  if (existsSync(indexPath)) {
    const existingIndexPath = resolveRetrievalIndexPath({
      indexMustExist: true,
      pluginData,
      pluginRoot,
      workspaceRoot,
    });
    if (existingIndexPath !== indexPath) {
      failDependency("the retrieval index path changed before metadata inspection");
    }
    const inspectionBudget = Math.min(
      10_000,
      leaseRemainingMilliseconds() - requestedSearchMilliseconds - 1_000,
    );
    if (inspectionBudget > 0) {
      const inspection = await runInstalledBundledJsonAsync(
        ["retrieve", "query", existingIndexPath, "--metadata-only"],
        {
          cwd: pluginRoot,
          root: pluginRoot,
          timeoutMs: inspectionBudget,
        },
      );
      if (
        inspection.ok &&
        inspection.status === 0 &&
        inspection.data?.corpus_snapshot_hash === args.corpus_snapshot_hash
      ) {
        authenticatedIndexPath = existingIndexPath;
      }
    }
  }

  if (authenticatedIndexPath === null) {
    const buildBudget =
      leaseRemainingMilliseconds() - requestedSearchMilliseconds - 1_000;
    if (buildBudget < 1) {
      failDependency(
        "the capability lease has no time remaining to prepare the lexical index",
      );
    }
    const build = await runInstalledBundledJsonAsync(
      [
        "retrieve",
        "build",
        publicCorpusRoot,
        indexPath,
        "--public-corpus-policy",
        publicCorpusPolicy,
      ],
      {
        cwd: pluginRoot,
        root: pluginRoot,
        timeoutMs: buildBudget,
      },
    );
    if (!build.ok || build.status !== 0) {
      failDependency("paper-curation lexical index build failed");
    }
    authenticatedIndexPath = resolveRetrievalIndexPath({
      indexMustExist: true,
      pluginData,
      pluginRoot,
      workspaceRoot,
    });
    if (authenticatedIndexPath !== indexPath) {
      failDependency("the retrieval index path changed after the build");
    }
    if (build.data.corpus_snapshot_hash !== args.corpus_snapshot_hash) {
      // Name the snapshot the caller has to pin. The backend has just computed it
      // from `<workspace>/docs/papers` under the shipped public-corpus policy, and
      // withholding it left the caller with a refusal it could not act on: the
      // only other way to obtain the value is to run `retrieve build` against
      // exactly that root and policy, which is not discoverable from the message.
      //
      // This is a hash over public corpus text, derived from documents the caller
      // is already authorized to search, so it is not a disclosure. It is also
      // what makes the refusal recoverable: retry with this value and a fresh
      // idempotency key.
      fail(
        "corpus_snapshot_hash does not match the current read-only paper-curation snapshot; " +
          `the current snapshot is ${build.data.corpus_snapshot_hash}`,
      );
    }
  }

  if (requestedSearchMilliseconds >= leaseRemainingMilliseconds()) {
    failDependency("the capability lease expired while preparing the lexical index");
  }
  const deadline = performance.now() + requestedSearchMilliseconds;
  const remainingBudgetMilliseconds = () => {
    const remaining = Math.min(
      Math.floor(deadline - performance.now()),
      leaseRemainingMilliseconds() - 1,
    );
    if (remaining < 1) {
      failDependency("the preregistered search time budget was exhausted");
    }
    return remaining;
  };
  const finishedAt = new Date().toISOString();
  const command = [
    "retrieve", "query", authenticatedIndexPath,
    "--lane", "lexical",
    "--expression", expression,
    "--limit", String(plan.budget.max_documents),
    "--run-id", executionRunId,
    "--query-plan-id", plan.query_plan_id,
    "--plan-hash", plan.plan_hash,
    "--policy-bundle-hash", plan.policy_bundle_hash,
    "--capability-lease-id", lease.lease_id,
    "--cutoff-policy-id", "MCP-PAPER-CURATION-TOP-K",
    "--started-at", context.generatedAt,
    "--finished-at", Date.parse(finishedAt) < Date.parse(context.generatedAt)
      ? context.generatedAt
      : finishedAt,
  ];
  for (const evidenceId of lexicalDecision.evidence_ids) {
    command.push("--lane-decision-evidence-id", evidenceId);
  }
  const queryIndexPath = resolveRetrievalIndexPath({
    indexMustExist: true,
    pluginData,
    pluginRoot,
    workspaceRoot,
  });
  if (queryIndexPath !== authenticatedIndexPath) {
    failDependency("the retrieval index path changed before query execution");
  }
  command[2] = queryIndexPath;
  const query = await runInstalledBundledJsonAsync(command, {
    cwd: pluginRoot,
    root: pluginRoot,
    timeoutMs: remainingBudgetMilliseconds(),
  });
  if (!query.ok || query.status !== 0) {
    failDependency("paper-curation lexical lane execution failed");
  }
  if (
    !Array.isArray(query.data?.candidates) ||
    !Array.isArray(query.data?.receipts)
  ) {
    failIntegrity("paper-curation lexical lane returned an invalid result envelope");
  }
  const lexicalReceipts = query.data.receipts.filter(
    (receipt) => receipt?.lane === "lexical",
  );
  if (lexicalReceipts.length !== 1) {
    failIntegrity("paper-curation lexical lane did not return one lexical receipt");
  }
  const reconciledReceipts = reconcileInstalledSearchReceipts({
    corpusSnapshotHash: args.corpus_snapshot_hash,
    executionRunId,
    finishedAt,
    lexicalReceipt: lexicalReceipts[0],
    plan,
    startedAt: context.generatedAt,
  });
  const runId = `RRUN-${identityHash(
    executionRunId,
    plan.query_plan_id,
  ).slice(0, 32)}`;

  const preparedArtifacts = [];
  const resultArtifactIds = [];
  for (const candidate of query.data.candidates) {
    // RetrievalCandidate.candidate_id is the scientific/source identity and is
    // deliberately stable across runs.  The D03 artifact is an observation
    // from this reconciliation generation, so bind its storage identity to the
    // generation-scoped execution run without changing candidate_id itself.
    const candidateArtifactId = `RCA-${identityHash(
      executionRunId,
      candidate.candidate_id,
    ).slice(0, 40)}`;
    resultArtifactIds.push(candidateArtifactId);
    preparedArtifacts.push(prepareSearchArtifact({
      artifactId: candidateArtifactId,
      artifactType: "retrieval-candidate",
      context,
      inputArtifactIds: [plan.query_plan_id],
      schemaRef: SCHEMA.retrievalCandidate,
      value: candidate,
    }));
  }
  const laneReceiptIds = [];
  for (const receipt of reconciledReceipts) {
    laneReceiptIds.push(receipt.receipt_id);
    preparedArtifacts.push(prepareSearchArtifact({
      artifactId: receipt.receipt_id,
      artifactType: "search-lane-receipt",
      context,
      inputArtifactIds: [plan.query_plan_id],
      schemaRef: SCHEMA.searchReceipt,
      value: receipt,
    }));
  }
  const completedLanes = reconciledReceipts
    .filter((entry) => ["SEARCHED_NONE", "SEARCHED_WITH_RESULTS"].includes(entry.search_state))
    .map((entry) => entry.lane);
  const blockedLanes = reconciledReceipts
    .filter((entry) => entry.search_state === "BLOCKED")
    .map((entry) => entry.lane);
  const partialLanes = reconciledReceipts
    .filter((entry) => ["PARTIAL", "UNSEARCHED"].includes(entry.search_state))
    .map((entry) => entry.lane);
  const biasRegisterId = `BIAS-${identityHash(runId).slice(0, 32)}`;
  const biasBase = {
    register_id: biasRegisterId,
    subject_id: plan.insight_id,
    risks: [],
    overall_residual_risk: "unknown",
    created_at: context.generatedAt,
  };
  const biasRegister = {
    ...biasBase,
    register_hash: hashJson(biasBase),
  };
  resultArtifactIds.push(biasRegisterId);
  preparedArtifacts.push(prepareSearchArtifact({
    artifactId: biasRegisterId,
    artifactType: "bias-risk-register",
    context,
    inputArtifactIds: [plan.query_plan_id, ...laneReceiptIds],
    schemaRef: SCHEMA.biasRisk,
    value: biasRegister,
  }));
  const completenessCertificate = buildSearchCompletenessCertificate({
    generatedAt: context.generatedAt,
    plan,
    receipts: reconciledReceipts,
    runId,
  });
  resultArtifactIds.push(completenessCertificate.certificate_id);
  preparedArtifacts.push(prepareSearchArtifact({
    artifactId: completenessCertificate.certificate_id,
    artifactType: "search-completeness-certificate",
    context,
    inputArtifactIds: [plan.query_plan_id, ...laneReceiptIds],
    schemaRef: SCHEMA.searchCompleteness,
    value: completenessCertificate,
  }));
  const retrievalRun = {
    retrieval_run_id: runId,
    parent_run_id: context.requestId,
    insight_id: plan.insight_id,
    query_plan_id: plan.query_plan_id,
    lane_receipt_ids: laneReceiptIds,
    required_lanes: plan.required_lanes,
    completed_lanes: completedLanes,
    blocked_lanes: blockedLanes,
    coverage_state: blockedLanes.some((lane) => plan.required_lanes.includes(lane))
      ? "BLOCKED"
      : partialLanes.some((lane) => plan.required_lanes.includes(lane))
        ? "PARTIAL"
        : "COMPLETE_FOR_POLICY",
    effective_candidate_count: query.data.candidates.length,
    deduplication_policy_version: "retrieval-lanes-v1",
    ranking_policy_version: "fts5-bm25-v1",
    bias_risk_register_id: biasRegisterId,
    completeness_certificate_hash: completenessCertificate.certificate_hash,
    created_at: context.generatedAt,
  };
  resultArtifactIds.push(runId);
  preparedArtifacts.push(prepareSearchArtifact({
    artifactId: runId,
    artifactType: "retrieval-run",
    context,
    inputArtifactIds: [
      plan.query_plan_id,
      ...laneReceiptIds,
      biasRegisterId,
      completenessCertificate.certificate_id,
    ],
    schemaRef: SCHEMA.retrievalRun,
    value: retrievalRun,
  }));
  const coverageId = `COV-${identityHash(runId).slice(0, 32)}`;
  const coverageBase = {
    snapshot_id: coverageId,
    insight_id: plan.insight_id,
    insight_revision: plan.insight_revision,
    corpus_snapshot_hash: args.corpus_snapshot_hash,
    axes: [
      { axis_id: "lane", label: "Retrieval lane", buckets: plan.lane_decisions.map((entry) => entry.lane) },
      { axis_id: "state", label: "Search state", buckets: ["completed", "unsearched"] },
    ],
    cells: reconciledReceipts.map((receipt) => ({
      coordinate: { lane: receipt.lane, state: completedLanes.includes(receipt.lane) ? "completed" : "unsearched" },
      search_state: ["SEARCHED_NONE", "SEARCHED_WITH_RESULTS"].includes(receipt.search_state)
        ? receipt.search_state
        : "UNSEARCHED",
      support_count: 0,
      counter_count: 0,
      null_count: 0,
      boundary_count: 0,
      method_count: 0,
      independent_cluster_count: 0,
      evidence_ids: receipt.result_ids ?? [],
      gap_labels: completedLanes.includes(receipt.lane)
        ? []
        : [`${receipt.search_state}:${receipt.lane}`],
    })),
    lens_entropy: null,
    dominant_lens: null,
    unsearched_scopes: completenessCertificate.unsearched_scope,
    created_at: context.generatedAt,
    provenance_manifest_id: `PROV-${coverageId}`,
    search_lane_receipt_ids: laneReceiptIds,
    bias_risk_register_id: retrievalRun.bias_risk_register_id,
    effective_independent_evidence_count: 0,
    stale: false,
  };
  const coverage = {
    ...coverageBase,
    coverage_certificate_hash: hashJson(coverageBase),
  };
  resultArtifactIds.push(coverageId);
  preparedArtifacts.push(prepareSearchArtifact({
    artifactId: coverageId,
    artifactType: "coverage-snapshot",
    context,
    inputArtifactIds: [runId, ...laneReceiptIds],
    schemaRef: SCHEMA.coverage,
    value: coverage,
  }));
  validatePreparedDomainArtifacts(preparedArtifacts);
  putPreparedDomainArtifacts(artifactStore, preparedArtifacts);
  return {
    newRevision: runId,
    observedRevision: null,
    preview: null,
    resultArtifactIds,
  };
};

const identityHash = (...values) =>
  createHash("sha256").update(values.join("\0"), "utf8").digest("hex");

const withReceiptIdentity = (request, { reconciliationRequired }) => {
  const identityDescriptor = Object.getOwnPropertyDescriptor(request, "identities");
  if (identityDescriptor !== undefined) {
    if (!("value" in identityDescriptor)) {
      failIntegrity("operation identities must be an own data property");
    }
    const identities = identityDescriptor.value;
    const receiptDescriptor = identities !== null && typeof identities === "object"
      ? Object.getOwnPropertyDescriptor(identities, "receiptId")
      : undefined;
    if (
      receiptDescriptor === undefined ||
      !("value" in receiptDescriptor) ||
      typeof receiptDescriptor.value !== "string" ||
      receiptDescriptor.value.length === 0
    ) {
      failIntegrity("operation receipt identity is missing or invalid");
    }
    return request;
  }
  if (reconciliationRequired) {
    failIntegrity("reconcilable operations require a generation-scoped receipt identity");
  }
  const requestId = request?.context?.requestId;
  const toolName = request?.toolName;
  if (
    typeof requestId !== "string" || requestId.length === 0 ||
    typeof toolName !== "string" || toolName.length === 0
  ) {
    failIntegrity("direct operations require an explicit request and tool identity");
  }
  return Object.freeze({
    ...request,
    identities: Object.freeze({
      receiptId: `DIRECT-RECEIPT-${identityHash(toolName, requestId).slice(0, 40)}`,
    }),
  });
};

const createDomainEvent = ({
  aggregateId,
  aggregateType,
  artifactStore,
  context,
  eventType,
  inputArtifactIds,
  payloadArtifactId,
  validateDomainArtifact,
}) => {
  const eventId = `EVT-${identityHash(
    context.requestId,
    eventType,
    aggregateId,
  ).slice(0, 40)}`;
  const payloadManifest = artifactStore.readManifest(payloadArtifactId);
  if (!readableConfidentiality(payloadManifest)) {
    fail("domain event payload is outside the public/internal data boundary");
  }
  const existing = artifactBindingById(
    artifactStore,
    eventId,
    SCHEMA.event,
    validateDomainArtifact,
  );
  if (existing !== null) {
    const event = existing.value;
    const { event_hash: eventHash, ...eventMaterial } = event;
    if (
      event.event_id !== eventId ||
      event.run_id !== context.requestId ||
      event.event_type !== eventType ||
      event.aggregate_type !== aggregateType ||
      event.aggregate_id !== aggregateId ||
      event.actor_id !== context.auth.principal_id ||
      event.payload_artifact_id !== payloadArtifactId ||
      event.payload_hash !== payloadManifest.content_hash ||
      event.occurred_at !== context.generatedAt ||
      eventHash !== hashJson(eventMaterial) ||
      canonicalJson(existing.manifest.input_artifact_ids) !==
        canonicalJson(inputArtifactIds)
    ) {
      failIntegrity("the existing domain event conflicts with this idempotent effect");
    }
    return eventId;
  }
  const prior = schemaArtifacts(artifactStore, SCHEMA.event, validateDomainArtifact)
    .filter((entry) => entry.value.aggregate_id === aggregateId)
    .sort((left, right) => left.value.sequence - right.value.sequence);
  for (let index = 1; index < prior.length; index += 1) {
    if (prior[index - 1].value.sequence === prior[index].value.sequence) {
      failIntegrity("domain event stream contains a duplicate sequence");
    }
  }
  const previous = prior.at(-1)?.value ?? null;
  const sequence = (previous?.sequence ?? 0) + 1;
  const base = {
    event_id: eventId,
    run_id: context.requestId,
    sequence,
    event_type: eventType,
    aggregate_type: aggregateType,
    aggregate_id: aggregateId,
    actor_id: context.auth.principal_id,
    payload_artifact_id: payloadArtifactId,
    payload_hash: payloadManifest.content_hash,
    previous_event_hash: previous?.event_hash ?? null,
    occurred_at: context.generatedAt,
    schema_version: "4.0.0",
  };
  const event = { ...base, event_hash: hashJson(base) };
  putDomainArtifact({
    artifactStore,
    artifactId: eventId,
    artifactType: "event-record",
    context,
    inputArtifactIds,
    schemaRef: SCHEMA.event,
    value: event,
    validateDomainArtifact,
  });
  return eventId;
};

const executeValidation = ({
  artifactStore,
  context,
  identities,
  validateDomainArtifact,
}) => {
  const args = context.validatedArguments.arguments;
  const plan = artifactById(
    artifactStore,
    args.validation_plan_id,
    SCHEMA.validationPlan,
    validateDomainArtifact,
  );
  if (plan === null || plan.target_id !== args.target_id) {
    fail("the preregistered ValidationPlan is missing or targets another artifact");
  }
  const targetBinding = artifactBindingById(
    artifactStore,
    args.target_id,
    SCHEMA.validationTarget,
    validateDomainArtifact,
  );
  if (
    targetBinding === null ||
    targetBinding.value.target_id !== args.target_id
  ) {
    fail("the canonical ValidationTargetManifest does not exist");
  }
  const currentRevision = requireExactRevision(
    context.validatedArguments.expected_revision,
    targetBinding.value.version,
    "validation target",
  );
  requireExactRevision(
    plan.target_version,
    targetBinding.value.version,
    "ValidationPlan target",
  );
  const targetManifest = targetBinding.manifest;
  const limitations = [];
  let completedActions = 0;
  for (const action of plan.actions) {
    if (action.action === "validate_content_hash") {
      if (action.arguments.expected_sha256 !== targetManifest.content_hash) {
        limitations.push("target content hash differs from the preregistered expectation");
      } else {
        completedActions += 1;
      }
    } else if (action.action === "validate_schema") {
      const schemaRef = action.arguments.schema_ref;
      const receipt = artifactStore.enumerateReceipts().find(
        (entry) => entry.artifact_id === args.target_id && entry.schema_ref === schemaRef,
      );
      if (receipt === undefined) {
        limitations.push("target has no receipt for the preregistered schema");
      } else {
        parseArtifact(artifactStore.resolveReceipt(receipt.receipt_id), schemaRef, validateDomainArtifact);
        completedActions += 1;
      }
    } else {
      limitations.push(`unsupported validation action: ${action.action}`);
    }
  }
  const resultId = `EXP-${identityHash(
    plan.plan_id,
    targetManifest.content_hash,
    identities.receiptId,
  ).slice(0, 40)}`;
  const finishedAt = new Date().toISOString();
  const base = {
    result_id: resultId,
    ticket_id: plan.plan_id,
    run_id: context.requestId,
    result_type: "measurement_audit",
    status: limitations.length === 0 ? "COMPLETED" : "BLOCKED",
    input_artifact_ids: [plan.plan_id, args.target_id],
    output_artifact_ids: [],
    metric_results: {
      completed_action_count: completedActions,
      requested_action_count: plan.actions.length,
    },
    falsification_outcome: "INCONCLUSIVE",
    evidence_class: "methodological",
    limitations,
    environment_digest: sha256(Buffer.from(plan.environment_digest, "utf8")),
    started_at: context.generatedAt,
    finished_at: Date.parse(finishedAt) < Date.parse(context.generatedAt)
      ? context.generatedAt
      : finishedAt,
  };
  const result = { ...base, result_hash: hashJson(base) };
  putDomainArtifact({
    artifactStore,
    artifactId: resultId,
    artifactType: "experiment-result",
    context,
    inputArtifactIds: base.input_artifact_ids,
    schemaRef: SCHEMA.experimentResult,
    value: result,
    validateDomainArtifact,
  });
  return {
    newRevision: resultId,
    observedRevision: currentRevision,
    preview: null,
    resultArtifactIds: [resultId],
  };
};

const executeParliament = ({ artifactStore, context, validateDomainArtifact }) => {
  const args = context.validatedArguments.arguments;
  const planBinding = artifactBindingById(
    artifactStore,
    args.role_dispatch_plan_id,
    SCHEMA.rolePlan,
    validateDomainArtifact,
  );
  if (planBinding === null) fail("the sealed RoleDispatchPlan does not exist");
  const plan = planBinding.value;
  if (!planBinding.manifest.input_artifact_ids.includes(args.subject_id)) {
    fail("the RoleDispatchPlan is not bound to the requested Parliament subject");
  }
  const subject = artifactById(
    artifactStore,
    args.subject_id,
    SCHEMA.hypothesisGenome,
    validateDomainArtifact,
  );
  if (subject === null || subject.genome_id !== args.subject_id) {
    fail("the Parliament subject is not a stored canonical HypothesisGenome");
  }
  const currentRevision = requireExactRevision(
    context.validatedArguments.expected_revision,
    String(subject.revision),
    "Parliament subject",
  );
  const adjudicationId = `ADJ-${identityHash(
    plan.plan_id,
    args.subject_id,
  ).slice(0, 40)}`;
  const existingAdjudicationBinding = artifactBindingById(
    artifactStore,
    adjudicationId,
    SCHEMA.adjudication,
    validateDomainArtifact,
  );
  const briefs = schemaArtifacts(artifactStore, SCHEMA.councilBrief, validateDomainArtifact)
    .filter((entry) => entry.value.run_id === plan.session_id);
  if (briefs.length !== plan.expected_count) {
    fail("all independently dispatched CouncilBrief artifacts must exist before adjudication");
  }
  if (
    plan.roles.length !== plan.expected_count ||
    new Set(plan.roles.map((entry) => entry.independence_group)).size !== plan.roles.length ||
    briefs.some((entry) => entry.value.blind !== true)
  ) {
    fail("RoleDispatchPlan and CouncilBrief artifacts do not prove independent blind lanes");
  }
  const plannedHosts = plan.roles.map((entry) => entry.host_agent_type.toLowerCase());
  if (
    plan.expected_count !== 2 ||
    plannedHosts.length !== 2 ||
    new Set(plannedHosts).size !== 2 ||
    !plannedHosts.includes("codex") ||
    !plannedHosts.includes("claude")
  ) {
    fail("Parliament requires non-substitutable Codex and Claude lanes");
  }
  if (briefs.some((entry) => entry.artifactId !== entry.value.brief_id)) {
    fail("CouncilBrief canonical identities do not match their stored artifact identities");
  }
  const plannedRoles = new Set(plan.roles.map((entry) => entry.role_id));
  const roleSet = new Set(briefs.map((entry) => entry.value.role));
  if (
    plannedRoles.size !== plan.roles.length ||
    roleSet.size !== briefs.length ||
    plannedRoles.size !== roleSet.size ||
    [...plannedRoles].some((role) => !roleSet.has(role))
  ) {
    fail("Parliament briefs do not match the independently planned roles");
  }
  const rolePlans = new Map(plan.roles.map((entry) => [entry.role_id, entry]));
  if (
    briefs.some((entry) => {
      const rolePlan = rolePlans.get(entry.value.role);
      return rolePlan === undefined ||
        !rolePlan.evidence_acl.includes(entry.value.context_manifest_id);
    })
  ) {
    fail("a CouncilBrief context is outside its independently planned evidence ACL");
  }
  const routingReceipts = schemaArtifacts(
    artifactStore,
    SCHEMA.modelRouting,
    validateDomainArtifact,
  );
  const runSpecs = schemaArtifacts(
    artifactStore,
    SCHEMA.evolutionRunSpec,
    validateDomainArtifact,
  ).filter((entry) => entry.value.evolution_run_id === plan.session_id);
  if (runSpecs.length !== 1) {
    fail("Parliament requires exactly one sealed EvolutionRunSpec for its council run");
  }
  const remoteModels = runSpecs[0].value.resolved_refs
    .provider_adapter_manifest.remote_models;
  const pinnedRoutes = new Map(
    remoteModels.map((route) => [route.provider, route]),
  );
  if (
    pinnedRoutes.size !== 2 ||
    !pinnedRoutes.has("openai_codex_cli") ||
    !pinnedRoutes.has("anthropic_claude_cli")
  ) {
    fail("EvolutionRunSpec does not pin exactly one Codex and one Claude route");
  }
  const selectedModels = new Set();
  for (const brief of briefs) {
    const boundRouting = routingReceipts.filter((routing) =>
      brief.manifest.input_artifact_ids.includes(routing.artifactId));
    if (boundRouting.length !== 1) {
      fail("each CouncilBrief must bind exactly one ModelRoutingReceipt");
    }
    const route = boundRouting[0].value;
    const plannedRole = rolePlans.get(brief.value.role);
    const expectedLane = plannedRole.host_agent_type.toLowerCase();
    const expectedProvider = expectedLane === "codex"
      ? "openai_codex_cli"
      : "anthropic_claude_cli";
    const pinned = pinnedRoutes.get(expectedProvider);
    if (
      route.lane !== expectedLane ||
      route.provider !== expectedProvider ||
      (route.task_class !== "initial_scientific_council" &&
        route.task_class !== "scientific_provider_proposal") ||
      route.selected_model_id !== pinned.exact_exposed_model_identifier ||
      route.reasoning_effort !== pinned.decoding_parameters.effort ||
      !route.eligible_model_ids.includes(route.selected_model_id)
    ) {
      fail("CouncilBrief routing does not match its sealed lane, provider, model, and effort");
    }
    selectedModels.add(route.selected_model_id);
  }
  if (selectedModels.size < 2) {
    fail("Codex and Claude Parliament lanes cannot silently substitute one selected model");
  }
  const crosses = schemaArtifacts(artifactStore, SCHEMA.crossExamination, validateDomainArtifact)
    .filter((entry) =>
      entry.value.run_id === plan.session_id &&
      briefs.some((brief) => brief.value.brief_id === entry.value.target_brief_id));
  if (crosses.some((entry) => entry.artifactId !== entry.value.cross_exam_id)) {
    fail("CrossExamination canonical identities do not match their stored artifact identities");
  }
  for (const cross of crosses) {
    const targetBrief = briefs.find(
      (brief) => brief.value.brief_id === cross.value.target_brief_id,
    );
    if (
      targetBrief === undefined ||
      !roleSet.has(cross.value.attacker_role) ||
      cross.value.attacker_role === targetBrief.value.role ||
      !targetBrief.value.assertions.some(
        (assertion) => assertion.assertion_id === cross.value.target_assertion_id,
      )
    ) {
      fail("CrossExamination is not bound to another planned lane's assertion");
    }
  }
  const candidates = new Set(briefs.map((entry) => entry.value.verdict_candidate));
  if (
    candidates.size > 1 &&
    briefs.some(
      (brief) =>
        !crosses.some((cross) => cross.value.target_brief_id === brief.value.brief_id),
    )
  ) {
    fail("conflicting Parliament lanes require cross-examination of every brief");
  }
  const gateDecisions = schemaArtifacts(artifactStore, SCHEMA.gateDecision, validateDomainArtifact)
    .filter((entry) =>
      entry.value.run_id === plan.session_id &&
      entry.value.input_artifact_ids.includes(args.subject_id));
  if (gateDecisions.length === 0) {
    fail("Parliament requires stored gate decisions bound to this run and subject");
  }
  if (gateDecisions.some((entry) => entry.artifactId !== entry.value.gate_id)) {
    fail("GateDecision canonical identities do not match their stored artifact identities");
  }
  const briefEvidenceIds = new Set(
    briefs.flatMap((entry) => entry.value.assertions)
      .flatMap((entry) => entry.evidence_ids),
  );
  for (const evidenceId of briefEvidenceIds) {
    let evidenceManifest;
    try {
      evidenceManifest = artifactStore.readManifest(evidenceId);
    } catch (error) {
      // Only a genuinely absent record supports the claim that the brief
      // cites evidence that does not exist. A read that failed for any other
      // reason proves nothing about the citation, and reporting it as a
      // missing artifact sent the operator hunting for a record that is
      // present. Every neighbouring store reader selects ARTIFACT_NOT_FOUND
      // the same way and rethrows the rest.
      if (error?.code !== "ARTIFACT_NOT_FOUND") throw error;
      fail("a CouncilBrief assertion cites an evidence artifact that does not exist");
    }
    if (!readableConfidentiality(evidenceManifest)) {
      fail("a CouncilBrief assertion cites evidence outside the public/internal boundary");
    }
  }
  const minorityReports = schemaArtifacts(artifactStore, SCHEMA.minorityReport, validateDomainArtifact)
    .filter((entry) =>
      entry.value.run_id === plan.session_id &&
      roleSet.has(entry.value.author_role) &&
      entry.value.evidence_ids.some((evidenceId) => briefEvidenceIds.has(evidenceId)));
  if (candidates.size > 1 && minorityReports.length === 0) {
    fail("conflicting CouncilBrief artifacts require a preserved MinorityReport before adjudication");
  }
  if (minorityReports.some((entry) => entry.artifactId !== entry.value.minority_report_id)) {
    fail("MinorityReport canonical identities do not match their stored artifact identities");
  }
  const verdict = candidates.size === 1 ? [...candidates][0] : "MIXED";
  const blockingGate = gateDecisions.some(
    (entry) => entry.value.status === "FAIL" || entry.value.status === "BLOCK",
  );
  const supportEvidence = briefs
    .filter((entry) => ["ENTAILED", "SUPPORTED", "CONDITIONAL"].includes(entry.value.verdict_candidate))
    .flatMap((entry) => entry.value.assertions)
    .flatMap((entry) => entry.evidence_ids);
  const counterEvidence = briefs
    .filter((entry) => entry.value.verdict_candidate === "CONTRADICTED")
    .flatMap((entry) => entry.value.assertions)
    .flatMap((entry) => entry.evidence_ids);
  const base = {
    adjudication_id: adjudicationId,
    run_id: plan.session_id,
    hypothesis_id: args.subject_id,
    gate_decision_ids: gateDecisions.map((entry) => entry.value.gate_id).sort(),
    brief_ids: briefs.map((entry) => entry.value.brief_id).sort(),
    cross_examination_ids: crosses.map((entry) => entry.value.cross_exam_id).sort(),
    minority_report_ids: minorityReports
      .map((entry) => entry.value.minority_report_id)
      .sort(),
    verdict,
    scope_narrowing: [...new Set(
      briefs.flatMap((entry) => entry.value.assertions)
        .flatMap((entry) => entry.scope_limitations),
    )],
    strongest_support_id: supportEvidence[0] ?? null,
    strongest_counterevidence_id: counterEvidence[0] ?? null,
    unresolved_issue_ids: [...new Set([
      ...crosses
        .filter((entry) => entry.value.resolution_status !== "overruled")
        .map((entry) => entry.value.cross_exam_id),
      ...minorityReports.map((entry) => entry.value.minority_report_id),
    ])],
    promotion_recommendation: blockingGate ? "BLOCK" : "CANDIDATE",
    rationale: blockingGate
      ? "A stored FAIL or BLOCK gate constrains promotion regardless of the CouncilBrief verdicts."
      : candidates.size === 1
        ? "Independent blind CouncilBrief artifacts converged without overriding deterministic gates; a separate gate-complete PromotionDecision is still required for literature-grounded status."
        : "Independent blind CouncilBrief artifacts conflict; cross-examinations and minority reports preserve the unresolved disagreement as MIXED.",
    deterministic_gate_override_attempted: false,
    created_at: existingAdjudicationBinding?.value.created_at ?? context.generatedAt,
  };
  const adjudication = { ...base, adjudication_hash: hashJson(base) };
  const adjudicationInputArtifactIds = [
    plan.plan_id,
    ...base.gate_decision_ids,
    ...base.brief_ids,
    ...base.cross_examination_ids,
    ...base.minority_report_ids,
  ];
  if (existingAdjudicationBinding !== null) {
    if (
      canonicalJson(existingAdjudicationBinding.value) !== canonicalJson(adjudication) ||
      canonicalJson(existingAdjudicationBinding.manifest.input_artifact_ids) !==
        canonicalJson(adjudicationInputArtifactIds)
    ) {
      failIntegrity(
        "the existing Parliament adjudication is not bound to the current validated input set",
      );
    }
    return {
      newRevision: adjudicationId,
      observedRevision: currentRevision,
      preview: null,
      resultArtifactIds: [adjudicationId],
    };
  }
  putDomainArtifact({
    artifactStore,
    artifactId: adjudicationId,
    artifactType: "adjudication",
    context,
    inputArtifactIds: adjudicationInputArtifactIds,
    schemaRef: SCHEMA.adjudication,
    value: adjudication,
    validateDomainArtifact,
  });
  return {
    newRevision: adjudicationId,
    observedRevision: currentRevision,
    preview: null,
    resultArtifactIds: [adjudicationId],
  };
};

const executeExistingArtifactCommit = ({ artifactStore, context, validateDomainArtifact, toolName }) => {
  const args = context.validatedArguments.arguments;
  if (toolName === "foundry.claim.promote") {
    const currentRevision = requireRevision(context.validatedArguments.expected_revision);
    const match = schemaArtifacts(artifactStore, SCHEMA.claimDecision, validateDomainArtifact)
      .find((entry) =>
        entry.value.candidate_id === args.candidate_id &&
        entry.value.requested_level === args.requested_level &&
        entry.value.promotion_pack_hash === args.promotion_pack_hash);
    if (match === undefined) fail("no gate-complete PromotionDecision matches the request");
    if (match.value.candidate_revision !== currentRevision) {
      failRevision("the PromotionDecision targets another candidate revision");
    }
    if (
      match.value.decision !== "PROMOTE" ||
      match.value.hard_gate_status !== "PASS" ||
      match.value.granted_level !== args.requested_level
    ) {
      fail("PromotionDecision does not authorize the requested promotion");
    }
    if (["EMPIRICALLY_TESTED", "REPLICATED"].includes(match.value.granted_level)) {
      fail("v1 cannot publish an empirical or replicated level without independent replication");
    }
    const currentClaim = schemaArtifacts(
      artifactStore,
      SCHEMA.claim,
      validateDomainArtifact,
    ).find(
      (entry) =>
        entry.value.claim_id === args.candidate_id &&
        entry.value.version === currentRevision,
    );
    if (currentClaim === undefined || currentClaim.value.claim_status === "promoted") {
      fail("the exact unpromoted ClaimCard revision does not exist");
    }
    const nextRevision = currentRevision + 1;
    const lifecycleId = `CLE-${identityHash(
      match.artifactId,
      args.candidate_id,
      String(nextRevision),
    ).slice(0, 40)}`;
    const lifecycleBase = {
      event_id: lifecycleId,
      claim_id: args.candidate_id,
      claim_version: nextRevision,
      from_status: currentClaim.value.claim_status,
      to_status: "promoted",
      reason_code: "human_accepted",
      reason_text: `Gate-complete PromotionDecision ${match.artifactId} authorized ${args.requested_level}.`,
      superseding_claim_id: null,
      affected_evidence_ids: [...match.value.promotion_pack_artifact_ids],
      actor_id: context.auth.principal_id,
      occurred_at: context.generatedAt,
    };
    const lifecycle = {
      ...lifecycleBase,
      event_hash: hashJson(lifecycleBase),
    };
    putDomainArtifact({
      artifactStore,
      artifactId: lifecycleId,
      artifactType: "claim-lifecycle-event",
      context,
      inputArtifactIds: [currentClaim.artifactId, match.artifactId],
      schemaRef: SCHEMA.claimLifecycle,
      value: lifecycle,
      validateDomainArtifact,
    });
    const nextClaim = {
      ...currentClaim.value,
      version: nextRevision,
      claim_status: "promoted",
      lifecycle_event_ids: [
        ...currentClaim.value.lifecycle_event_ids,
        lifecycleId,
      ],
    };
    const nextClaimArtifactId = `CLAIM-${identityHash(
      args.candidate_id,
      String(nextRevision),
      match.artifactId,
    ).slice(0, 40)}`;
    putDomainArtifact({
      artifactStore,
      artifactId: nextClaimArtifactId,
      artifactType: "claim-card",
      context,
      inputArtifactIds: [currentClaim.artifactId, lifecycleId, match.artifactId],
      schemaRef: SCHEMA.claim,
      value: nextClaim,
      validateDomainArtifact,
    });
    return {
      newRevision: String(nextRevision),
      observedRevision: String(currentRevision),
      preview: null,
      resultArtifactIds: [match.artifactId, lifecycleId, nextClaimArtifactId],
    };
  }
  if (toolName === "foundry.passport.publish") {
    const currentRevision = requireRevision(context.validatedArguments.expected_revision);
    const passportBinding = artifactBindingById(
      artifactStore,
      args.passport_id,
      SCHEMA.passport,
      validateDomainArtifact,
    );
    const adjudicationBinding = artifactBindingById(
      artifactStore,
      args.adjudication_id,
      SCHEMA.adjudication,
      validateDomainArtifact,
    );
    const passport = passportBinding?.value ?? null;
    const adjudication = adjudicationBinding?.value ?? null;
    const attestationBinding = passport === null
      ? null
      : artifactBindingById(
          artifactStore,
          passport.attestation_id,
          SCHEMA.attestation,
          validateDomainArtifact,
        );
    const attestation = attestationBinding?.value ?? null;
    if (passport === null || adjudication === null || attestation === null) {
      fail("Passport, Parliament adjudication, or independent attestation is missing");
    }
    if (
      adjudication.adjudication_id !== args.adjudication_id ||
      attestation.attestation_id !== passport.attestation_id ||
      attestation.subject_artifact_id !== args.passport_id ||
      attestation.overall_status !== "PASS" ||
      passport.hypothesis_id !== adjudication.hypothesis_id ||
      passport.run_id !== adjudication.run_id ||
      passport.run_id !== attestation.run_id ||
      !attestation.input_artifact_ids.includes(args.adjudication_id) ||
      attestationBinding.manifest.created_by !== attestation.attestor_id ||
      attestation.attestor_id === passportBinding.manifest.created_by ||
      attestation.attestor_id === adjudicationBinding.manifest.created_by
    ) {
      fail("Passport is not bound to independent attestation and Parliament");
    }
    if (passport.revision !== currentRevision + 1) {
      failRevision("the Passport revision is not the successor of expected_revision");
    }
    if (["EMPIRICALLY_TESTED", "REPLICATED"].includes(passport.promotion_level)) {
      fail("v1 Passport exceeds the independent-replication ceiling");
    }
    const publicationEventId = createDomainEvent({
      aggregateId: args.passport_id,
      aggregateType: "hypothesis-passport",
      artifactStore,
      context,
      eventType: "passport.published",
      inputArtifactIds: [
        args.passport_id,
        args.adjudication_id,
        passport.attestation_id,
      ],
      payloadArtifactId: args.passport_id,
      validateDomainArtifact,
    });
    return {
      newRevision: String(passport.revision),
      observedRevision: String(currentRevision),
      preview: null,
      resultArtifactIds: [
        args.passport_id,
        args.adjudication_id,
        passport.attestation_id,
        publicationEventId,
      ],
    };
  }
  if (toolName === "foundry.memory.write") {
    const content = artifactByHash(artifactStore, args.content_hash);
    const consent = artifactById(
      artifactStore,
      args.consent_record_id,
      SCHEMA.consent,
      validateDomainArtifact,
    );
    if (content === null || consent === null ||
      !context.validatedArguments.approval_record_ids.includes(args.consent_record_id)) {
      fail("memory content or consent binding is missing");
    }
    const evaluatedAt = Date.parse(context.generatedAt);
    const eligiblePolicies = schemaArtifacts(
      artifactStore,
      SCHEMA.memoryPolicy,
      validateDomainArtifact,
    )
      .filter((entry) =>
        entry.value.workspace_id === context.validatedArguments.workspace_id &&
        Date.parse(entry.value.effective_at) <= evaluatedAt)
      .sort((left, right) =>
        Date.parse(right.value.effective_at) - Date.parse(left.value.effective_at));
    if (eligiblePolicies.length === 0) {
      fail("no effective MemoryPolicy exists for the installed workspace");
    }
    if (
      eligiblePolicies.length > 1 &&
      eligiblePolicies[0].value.effective_at === eligiblePolicies[1].value.effective_at &&
      eligiblePolicies[0].value.policy_hash !== eligiblePolicies[1].value.policy_hash
    ) {
      failIntegrity("multiple MemoryPolicy artifacts claim the latest effective time");
    }
    const policy = eligiblePolicies[0];
    try {
      requireMemoryAccess({
        policy: policy.value,
        request: {
          workspace_id: context.validatedArguments.workspace_id,
          target_workspace_id: context.validatedArguments.workspace_id,
          memory_class: args.memory_class,
          purpose: "foundry.memory.write",
          data_class: args.memory_class,
          scope: args.memory_class,
          memory_created_at: content.created_at,
          evaluated_at: context.generatedAt,
          cross_workspace_opt_in: false,
        },
        consent_record: consent,
      });
    } catch {
      fail("MemoryPolicy or ConsentRecord denies this memory write");
    }
    const eventId = createDomainEvent({
      aggregateId: context.validatedArguments.target_ref,
      aggregateType: "memory-entry",
      artifactStore,
      context,
      eventType: "memory.written",
      inputArtifactIds: [
        content.artifact_id,
        args.consent_record_id,
        policy.artifactId,
      ],
      payloadArtifactId: content.artifact_id,
      validateDomainArtifact,
    });
    return {
      newRevision: eventId,
      observedRevision: null,
      preview: null,
      resultArtifactIds: [
        content.artifact_id,
        args.consent_record_id,
        policy.artifactId,
        eventId,
      ],
    };
  }
  if (toolName === "foundry.skill.activate") {
    const lock = schemaArtifacts(artifactStore, SCHEMA.skillLockfile, validateDomainArtifact)
      .find((entry) => entry.manifest.content_hash === args.lockfile_hash);
    const skill = lock?.value.skills.find((entry) => entry.skill_id === args.skill_id);
    if (lock === undefined || skill?.review_status !== "APPROVED") {
      fail("the exact skill lockfile is absent or the skill is not APPROVED");
    }
    const eventId = createDomainEvent({
      aggregateId: args.skill_id,
      aggregateType: "skill-activation",
      artifactStore,
      context,
      eventType: "skill.activated",
      inputArtifactIds: [lock.artifactId],
      payloadArtifactId: lock.artifactId,
      validateDomainArtifact,
    });
    return {
      newRevision: eventId,
      observedRevision: null,
      preview: null,
      resultArtifactIds: [lock.artifactId, eventId],
    };
  }
  if (toolName === "foundry.corpus.register") {
    const match = schemaArtifacts(artifactStore, SCHEMA.documentRegistration, validateDomainArtifact)
      .find((entry) =>
        entry.value.source_content_hash === args.source_sha256 &&
        entry.value.workspace_id === context.validatedArguments.workspace_id &&
        entry.value.source_origin.original_uri === args.source_uri &&
        entry.value.access_policy_ref === args.license_id &&
        readableConfidentiality(entry.value));
    if (match === undefined) {
      fail("corpus registration requires a canonical DocumentRegistration; raw paper-curation is never mutated implicitly");
    }
    const eventId = createDomainEvent({
      aggregateId: match.value.registration_id,
      aggregateType: "corpus-registration",
      artifactStore,
      context,
      eventType: "corpus.registered",
      inputArtifactIds: [match.artifactId],
      payloadArtifactId: match.artifactId,
      validateDomainArtifact,
    });
    return {
      newRevision: eventId,
      observedRevision: null,
      preview: null,
      resultArtifactIds: [match.artifactId, eventId],
    };
  }
  fail("domain operation is not implemented");
};

const createOperationExecutor = ({
  pluginData,
  pluginRoot,
  workspaceRoot,
}, { reconciliationRequired }) => {
  return async (request) => {
    const identifiedRequest = withReceiptIdentity(request, { reconciliationRequired });
    if (identifiedRequest.toolName === "foundry.search.execute") {
      return executeSearch({
        ...identifiedRequest,
        pluginData,
        pluginRoot,
        workspaceRoot,
      });
    }
    if (identifiedRequest.toolName === "foundry.validation.execute") {
      return executeValidation(identifiedRequest);
    }
    if (identifiedRequest.toolName === "foundry.parliament.execute") {
      return executeParliament(identifiedRequest);
    }
    return executeExistingArtifactCommit(identifiedRequest);
  };
};

// The direct executor is intentionally non-reconciling. Installed MCP effects
// must use the generation-aware factory below so a missing receipt identity
// fails closed instead of collapsing retry generations.
export function createInstalledDomainOperationExecutor(options) {
  return createOperationExecutor(options, { reconciliationRequired: false });
}

export function createReconciledInstalledDomainOperationExecutor(options) {
  return createOperationExecutor(options, { reconciliationRequired: true });
}
