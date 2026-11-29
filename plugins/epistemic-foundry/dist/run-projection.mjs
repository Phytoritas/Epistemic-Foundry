import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import {
  basename,
  isAbsolute,
  join,
  relative,
  sep,
} from "node:path";

export const EVOLUTION_RUN_PROJECTION_ERROR_CODE =
  "EVOLUTION_RUN_PROJECTION_FAILED";
export const EVOLUTION_RUN_PROJECTION_FORMAT =
  "epistemic-foundry.evolution-run-projection/v1";

const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const PORTABLE_RUN_DIRECTORY_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/u;
const WINDOWS_RESERVED_BASENAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);
const TERMINAL_STATUSES = new Set(["COMPLETED", "BLOCKED"]);
const PROJECTABLE_STATUSES = new Set([
  "PARTIAL",
  ...TERMINAL_STATUSES,
]);
const FORBIDDEN_PUBLIC_KEYS = new Set([
  "adversarial_partition_handles",
  "checkpoint_state",
  "concealed_handles",
  "evaluator_secret",
  "evaluator_bundle",
  "evaluator_program",
  "execution_qualification",
  "execution_telemetry",
  "external_backend_state",
  "hidden_evaluation",
  "hidden_evaluation_descriptor",
  "hidden_evaluations",
  "hidden_partition_handles",
  "hidden_result",
  "hidden_result_hash",
  "holdout_manifest",
  "holdout_manifest_id",
  "implementation_binding",
  "ood_partition_handles",
  "provider_credentials",
  "replication_result",
  "replication_results",
  "resolved_refs",
  "source_text",
]);
const SENSITIVE_KEY_SEGMENTS = new Set([
  "access_token",
  "api_key",
  "credential",
  "credentials",
  "refresh_token",
  "secret",
]);
const MAX_JSON_DEPTH = 128;
const MAX_JSON_NODES = 500_000;
const EVIDENCE_GRAPH_KEYS = new Set([
  "edges",
  "graph_hash",
  "graph_version",
  "nodes",
  "unsearched_lane_node_ids",
]);
const EVIDENCE_GRAPH_NODE_KEYS = new Set([
  "canonical_claim_id",
  "char_end",
  "char_start",
  "claim_card_hash",
  "claim_id",
  "dependency_cluster_id",
  "evidence_v2_content_hash",
  "lane",
  "node_id",
  "node_type",
  "paper_slug",
  "paper_version_id",
  "search_state",
  "semantic_status",
  "source_anchor_id",
  "source_claim_id",
  "source_content_hash",
  "source_span_ids",
  "span_id",
  "text_hash",
]);
const EVIDENCE_GRAPH_EDGE_KEYS = new Set([
  "edge_id",
  "evidence_role",
  "relation",
  "source_node_id",
  "target_node_id",
]);
const PUBLIC_CANDIDATE_KEYS = [
  "candidate_id",
  "artifact_id",
  "generation",
  "lane",
  "parent_ids",
  "lineage",
  "operator",
  "brief",
  "evidence_links",
  "genome",
  "source_artifact_id",
  "component_artifacts",
  "component_closure",
  "admission",
  "novelty_status",
  "model_routing_receipt",
];
const PUBLIC_COUNCIL_LANE_KEYS = [
  "brief",
  "council_brief_artifact",
  "model_routing_receipt",
  "prompt_hash",
  "cross_examination",
  "cross_examination_artifacts",
  "cross_examination_routing_receipt",
];

export class EvolutionRunProjectionError extends Error {
  constructor(message = "public evolution run projection failed", options) {
    super(message, options);
    this.name = "EvolutionRunProjectionError";
    this.code = EVOLUTION_RUN_PROJECTION_ERROR_CODE;
  }
}

const fail = (message, cause = undefined) => {
  throw new EvolutionRunProjectionError(
    message,
    cause === undefined ? undefined : { cause },
  );
};

const sha256 = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const plainRecord = (value) => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const requireRecord = (value, label) => {
  if (!plainRecord(value)) fail(`${label} must be a plain object`);
  return value;
};

const recordOrEmpty = (value, label) =>
  value === undefined || value === null
    ? Object.create(null)
    : requireRecord(value, label);

const ownValue = (record, key, fallback = undefined) => {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) return fallback;
  if (!Object.hasOwn(descriptor, "value")) {
    fail(`public projection input ${key} must be a data property`);
  }
  return descriptor.value;
};

const keyContainsSensitiveSegment = (key) => {
  const normalized = key.toLowerCase();
  if (FORBIDDEN_PUBLIC_KEYS.has(normalized)) return true;
  for (const segment of SENSITIVE_KEY_SEGMENTS) {
    if (
      normalized === segment ||
      normalized.startsWith(`${segment}_`) ||
      normalized.endsWith(`_${segment}`) ||
      normalized.includes(`_${segment}_`)
    ) {
      return true;
    }
  }
  return false;
};

const publicJsonValue = (value, path = "$", state = { nodes: 0 }, depth = 0) => {
  state.nodes += 1;
  if (state.nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) {
    fail("public projection value exceeds the bounded JSON shape");
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(`${path} contains a non-finite number`);
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      publicJsonValue(entry, `${path}[${index}]`, state, depth + 1));
  }
  if (!plainRecord(value)) fail(`${path} is not JSON data`);
  const result = Object.create(null);
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string")) {
    fail(`${path} contains a symbol key`);
  }
  for (const key of keys.sort()) {
    if (keyContainsSensitiveSegment(key)) {
      fail(`${path}.${key} is not permitted in a public projection`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !Object.hasOwn(descriptor, "value") ||
      descriptor.value === undefined
    ) {
      fail(`${path}.${key} is not canonical JSON data`);
    }
    result[key] = publicJsonValue(
      descriptor.value,
      `${path}.${key}`,
      state,
      depth + 1,
    );
  }
  return result;
};

const prettyJsonBytes = (value) =>
  Buffer.from(`${JSON.stringify(publicJsonValue(value), null, 2)}\n`, "utf8");

const safeRunDirectoryName = (runId) => {
  const digest = createHash("sha256").update(runId, "utf8").digest("hex");
  const basenamePart = runId.split(".", 1)[0].toUpperCase();
  if (
    PORTABLE_RUN_DIRECTORY_PATTERN.test(runId) &&
    !runId.endsWith(".") &&
    !WINDOWS_RESERVED_BASENAMES.has(basenamePart)
  ) {
    // The digest suffix also distinguishes identifiers that collide on a
    // case-insensitive Windows filesystem.
    return `${runId}--${digest.slice(0, 16)}`;
  }
  return `run-${digest}`;
};

const pathIsWithin = (root, candidate) => {
  const displacement = relative(root, candidate);
  return (
    displacement === "" ||
    (!isAbsolute(displacement) &&
      displacement !== ".." &&
      !displacement.startsWith(`..${sep}`))
  );
};

const requireOrdinaryDirectory = (candidate, root = null) => {
  let stats;
  let canonical;
  try {
    stats = lstatSync(candidate);
    canonical = realpathSync.native(candidate);
  } catch (error) {
    fail("public projection directory is unavailable", error);
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    fail("public projection directory must be an ordinary directory");
  }
  if (root !== null && !pathIsWithin(root, canonical)) {
    fail("public projection directory escaped its PLUGIN_DATA root");
  }
  return canonical;
};

const ensureChildDirectory = (root, parent, segment) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(segment)) {
    fail("public projection directory segment is not portable");
  }
  const candidate = join(parent, segment);
  if (!pathIsWithin(root, candidate)) {
    fail("public projection directory escaped its PLUGIN_DATA root");
  }
  try {
    mkdirSync(candidate, { mode: 0o700, recursive: false });
  } catch (error) {
    if (error?.code !== "EEXIST") {
      fail("public projection directory could not be created", error);
    }
  }
  return requireOrdinaryDirectory(candidate, root);
};

const requireOrdinaryFile = (candidate) => {
  let stats;
  try {
    stats = lstatSync(candidate);
  } catch (error) {
    fail("public projection file is unavailable", error);
  }
  if (!stats.isFile() || stats.isSymbolicLink()) {
    fail("public projection path must be an ordinary file");
  }
};

const exactFileAlreadyExists = (candidate, bytes) => {
  try {
    requireOrdinaryFile(candidate);
    return readFileSync(candidate).equals(bytes);
  } catch (error) {
    if (error instanceof EvolutionRunProjectionError) throw error;
    if (error?.code === "ENOENT") return false;
    fail("public projection file could not be inspected", error);
  }
};

const writeAll = (descriptor, bytes) => {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = writeSync(
      descriptor,
      bytes,
      offset,
      bytes.byteLength - offset,
    );
    if (!Number.isSafeInteger(written) || written < 1) {
      fail("public projection file write did not make progress");
    }
    offset += written;
  }
};

const writeImmutableFile = (root, targetRoot, relativePath, bytes) => {
  const segments = relativePath.split("/");
  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(segment),
    )
  ) {
    fail("public projection file path is not portable");
  }
  let parent = targetRoot;
  for (const segment of segments.slice(0, -1)) {
    parent = ensureChildDirectory(root, parent, segment);
  }
  const target = join(parent, segments.at(-1));
  if (!pathIsWithin(root, target)) {
    fail("public projection file escaped its PLUGIN_DATA root");
  }
  try {
    const stats = lstatSync(target);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      fail("public projection target is not an ordinary file");
    }
    if (!readFileSync(target).equals(bytes)) {
      fail("public projection target already exists with different bytes");
    }
    return;
  } catch (error) {
    if (error instanceof EvolutionRunProjectionError) throw error;
    if (error?.code !== "ENOENT") {
      fail("public projection target could not be inspected", error);
    }
  }

  const temporary = join(
    parent,
    `.${basename(target)}.tmp-${process.pid}-${randomUUID()}`,
  );
  if (!pathIsWithin(root, temporary)) {
    fail("public projection temporary file escaped its PLUGIN_DATA root");
  }
  let descriptor = null;
  try {
    descriptor = openSync(
      temporary,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    writeAll(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    requireOrdinaryFile(temporary);
    try {
      linkSync(temporary, target);
    } catch (error) {
      if (error?.code !== "EEXIST" || !exactFileAlreadyExists(target, bytes)) {
        fail("public projection file could not be published atomically", error);
      }
    }
    requireOrdinaryFile(target);
    if (!readFileSync(target).equals(bytes)) {
      fail("published public projection bytes changed unexpectedly");
    }
  } catch (error) {
    if (error instanceof EvolutionRunProjectionError) throw error;
    fail("public projection file could not be written", error);
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // The projection remains incomplete and manifest.json is not written.
      }
    }
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        // A complete target is still immutable. A retry may safely reuse it.
      }
    }
  }
};

const exactProjectionFileExists = (
  root,
  targetRoot,
  relativePath,
  bytes,
) => {
  const segments = relativePath.split("/");
  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(segment),
    )
  ) {
    fail("public projection file path is not portable");
  }
  let parent = targetRoot;
  for (const segment of segments.slice(0, -1)) {
    const candidate = join(parent, segment);
    if (!pathIsWithin(root, candidate)) {
      fail("public projection file escaped its PLUGIN_DATA root");
    }
    try {
      const stats = lstatSync(candidate);
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        fail("public projection directory must be an ordinary directory");
      }
    } catch (error) {
      if (error instanceof EvolutionRunProjectionError) throw error;
      if (error?.code === "ENOENT") return false;
      fail("public projection directory could not be inspected", error);
    }
    parent = requireOrdinaryDirectory(candidate, root);
  }
  const target = join(parent, segments.at(-1));
  if (!pathIsWithin(root, target)) {
    fail("public projection file escaped its PLUGIN_DATA root");
  }
  try {
    const stats = lstatSync(target);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      fail("public projection path must be an ordinary file");
    }
    if (!readFileSync(target).equals(bytes)) {
      fail("public projection target already exists with different bytes");
    }
    return true;
  } catch (error) {
    if (error instanceof EvolutionRunProjectionError) throw error;
    if (error?.code === "ENOENT") return false;
    fail("public projection file could not be inspected", error);
  }
};

const projectionFilesAreComplete = (root, targetRoot, files) => {
  for (const [relativePath, bytes] of files) {
    if (!exactProjectionFileExists(root, targetRoot, relativePath, bytes)) {
      return false;
    }
  }
  return true;
};

const pick = (record, keys) => {
  const selected = Object.create(null);
  for (const key of keys) {
    const value = ownValue(record, key);
    if (value !== undefined) selected[key] = value;
  }
  return selected;
};

const requireOnlyKeys = (record, allowed, label) => {
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      fail(`${label} contains a field that is not public in projection v1`);
    }
  }
};

const requirePublicEvidenceGraph = (candidate) => {
  const graph = requireRecord(candidate, "research snapshot evidence_graph");
  requireOnlyKeys(graph, EVIDENCE_GRAPH_KEYS, "evidence_graph");
  const nodes = ownValue(graph, "nodes");
  const edges = ownValue(graph, "edges");
  const unsearchedLaneNodeIds = ownValue(
    graph,
    "unsearched_lane_node_ids",
  );
  if (
    !Array.isArray(nodes) ||
    !Array.isArray(edges) ||
    !Array.isArray(unsearchedLaneNodeIds)
  ) {
    fail("evidence_graph nodes, edges, and unsearched lanes must be arrays");
  }
  for (const [index, node] of nodes.entries()) {
    const record = requireRecord(node, `evidence_graph.nodes[${index}]`);
    requireOnlyKeys(
      record,
      EVIDENCE_GRAPH_NODE_KEYS,
      `evidence_graph.nodes[${index}]`,
    );
  }
  for (const [index, edge] of edges.entries()) {
    const record = requireRecord(edge, `evidence_graph.edges[${index}]`);
    requireOnlyKeys(
      record,
      EVIDENCE_GRAPH_EDGE_KEYS,
      `evidence_graph.edges[${index}]`,
    );
  }
  return graph;
};

const publicEvidenceSummary = (snapshot) => {
  const papers = ownValue(snapshot, "papers", []);
  const evidencePack = requireRecord(
    ownValue(snapshot, "evidence_pack"),
    "research snapshot evidence_pack",
  );
  if (!Array.isArray(papers)) {
    fail("research snapshot papers must be an array");
  }
  const documentIds = papers.map((paper, index) => {
    const value = ownValue(
      requireRecord(paper, `research snapshot papers[${index}]`),
      "paper_slug",
    );
    if (typeof value !== "string" || value.length === 0) {
      fail("research snapshot paper_slug must be non-empty");
    }
    return value;
  }).sort();
  return {
    artifact_type: ownValue(snapshot, "artifact_type", null),
    schema_version: ownValue(snapshot, "schema_version", null),
    brief_id: ownValue(snapshot, "brief_id", null),
    research_question: ownValue(snapshot, "research_question", null),
    snapshot_hash: ownValue(snapshot, "snapshot_hash", null),
    paper_count: documentIds.length,
    document_ids: documentIds,
    claim_candidate_count: ownValue(snapshot, "claim_candidate_count", null),
    claim_card_count: ownValue(snapshot, "claim_card_count", null),
    unresolved_claim_count: ownValue(snapshot, "unresolved_claim_count", null),
    evidence_pack: pick(evidencePack, [
      "pack_id",
      "insight_id",
      "corpus_snapshot_hash",
      "supporting_ids",
      "counter_ids",
      "null_ids",
      "boundary_ids",
      "method_ids",
      "alternative_ids",
      "dependency_clusters",
      "unsearched_scopes",
      "completeness",
      "effective_independent_count",
      "stale",
    ]),
  };
};

const publicLiteratureRows = (record) => {
  const selected = pick(record, [
    "candidate_id", "assessment_kind", "assessment_status", "reviewer_lane",
    "outcome_counts", "distinct_claim_count", "distinct_document_count",
    "known_dependency_cluster_count", "independent_replication_count",
    "new_empirical_data", "novelty_assessed", "scientific_promotion",
  ]);
  for (const [field, keys] of [
    ["literature_tests", ["prediction_index", "target_prediction", "test_scope",
      "focal_expectation", "competing_expectation", "alternative_index",
      "alternative_origin", "target_alternative", "evidence_links", "comparability",
      "outcome", "competing_outcome", "discriminates", "reasoning", "limitation"]],
    ["insights", ["connection", "what_changes", "evidence_links", "status", "limitation"]],
  ]) {
    const rows = ownValue(record, field);
    if (rows !== undefined) {
      if (!Array.isArray(rows)) fail(`literature comparison ${field} must be an array`);
      selected[field] = rows.map((row) => pick(requireRecord(row, field), keys));
    }
  }
  return selected;
};

const publicCrossExamination = (record) => ({
  ...pick(requireRecord(record, "cross examination"), ["objections", "unresolved_contradictions"]),
  ...publicLiteratureRows(record),
});

const publicCouncilFiles = (council) => {
  const files = new Map();
  const crossExamination = Object.create(null);
  for (const lane of ["codex", "claude"]) {
    const laneValue = ownValue(council, lane);
    if (laneValue === undefined || laneValue === null) continue;
    const laneRecord = requireRecord(laneValue, `council.${lane}`);
    const publicLane = pick(laneRecord, PUBLIC_COUNCIL_LANE_KEYS);
    if (publicLane.cross_examination !== undefined) {
      publicLane.cross_examination = publicCrossExamination(publicLane.cross_examination);
    }
    files.set(`council/${lane}.json`, prettyJsonBytes(publicLane));
    const laneCross = pick(laneRecord, [
      "cross_examination",
      "cross_examination_artifacts",
      "cross_examination_routing_receipt",
    ]);
    if (laneCross.cross_examination !== undefined) {
      laneCross.cross_examination = publicCrossExamination(laneCross.cross_examination);
    }
    if (Reflect.ownKeys(laneCross).length > 0) {
      crossExamination[lane] = laneCross;
    }
  }
  if (Reflect.ownKeys(crossExamination).length > 0) {
    files.set(
      "council/cross-examination.json",
      prettyJsonBytes(crossExamination),
    );
  }
  return files;
};

const publicCandidateDossiers = (value) => {
  if (!Array.isArray(value)) {
    fail("evolution result candidate_dossiers must be an array");
  }
  return value.map((candidate, index) => {
    const dossier = requireRecord(
      candidate,
      `evolution candidate_dossiers[${index}]`,
    );
    const candidateId = ownValue(dossier, "candidate_id");
    if (typeof candidateId !== "string" || candidateId.length === 0) {
      fail("evolution candidate dossier has no candidate_id");
    }
    // admission_record is deliberately not projected: executable admissions
    // retain raw EVOLVE-BLOCK source bytes and run-scoped scheduler bindings.
    return pick(dossier, PUBLIC_CANDIDATE_KEYS);
  });
};

const publicAporia = (value) => {
  const aporia = requireRecord(value, "evolution result aporia");
  const rounds = ownValue(aporia, "rounds");
  if (rounds !== undefined && !Array.isArray(rounds)) {
    fail("evolution aporia rounds must be an array");
  }
  const result = pick(aporia, [
    "artifact_type",
    "consensus_forced",
    "unresolved_contradictions",
  ]);
  if (rounds !== undefined) {
    result.rounds = rounds.map((value, index) => {
      const round = requireRecord(value, `aporia.rounds[${index}]`);
      return pick(round, [
        "generation",
        "assertions",
        "unresolved_contradictions",
      ]);
    });
  }
  return result;
};

const publicPartialCouncilStatus = (value) => {
  const partial = requireRecord(value, "partial council status");
  const summarize = (field) => {
    const attemptsByLane = requireRecord(
      ownValue(partial, field),
      `partial council ${field}`,
    );
    requireOnlyKeys(
      attemptsByLane,
      new Set(["codex", "claude"]),
      `partial council ${field}`,
    );
    return Object.fromEntries(
      ["codex", "claude"].map((lane) => {
        const attempts = ownValue(attemptsByLane, lane, []);
        if (!Array.isArray(attempts)) {
          fail(`partial council ${field}.${lane} must be an array`);
        }
        return [
          lane,
          attempts.map((attempt, index) => {
            const attemptRecord = requireRecord(
              attempt,
              `partial council ${field}.${lane}[${index}]`,
            );
            const selected = pick(attemptRecord, [
              "attempt_index",
              "prompt_hash",
              "model_routing_receipt",
              "status",
              "failure_class",
            ]);
            const status = ownValue(attemptRecord, "status");
            if (status === "SUCCEEDED" && field === "proposal_attempts") {
              selected.brief = requireRecord(
                ownValue(attemptRecord, "brief"),
                `partial council ${field}.${lane}[${index}].brief`,
              );
              selected.council_brief_artifact = requireRecord(
                ownValue(attemptRecord, "council_brief_artifact"),
                `partial council ${field}.${lane}[${index}].council_brief_artifact`,
              );
            } else if (
              status === "SUCCEEDED" &&
              field === "cross_exam_attempts"
            ) {
              selected.cross_examination = publicCrossExamination(
                ownValue(attemptRecord, "cross_examination"),
              );
              const artifacts = ownValue(
                attemptRecord,
                "cross_examination_artifacts",
              );
              if (!Array.isArray(artifacts)) {
                fail(
                  `partial council ${field}.${lane}[${index}].cross_examination_artifacts must be an array`,
                );
              }
              selected.cross_examination_artifacts = artifacts.map(
                (artifact, artifactIndex) => requireRecord(
                  artifact,
                  `partial council ${field}.${lane}[${index}].cross_examination_artifacts[${artifactIndex}]`,
                ),
              );
            }
            return selected;
          }),
        ];
      }),
    );
  };
  return {
    record_version: ownValue(partial, "record_version"),
    evolution_run_id: ownValue(partial, "evolution_run_id"),
    generation: ownValue(partial, "generation"),
    phase: ownValue(partial, "phase"),
    proposal_attempts: summarize("proposal_attempts"),
    cross_exam_attempts: summarize("cross_exam_attempts"),
    round_hash: ownValue(partial, "round_hash"),
  };
};

const partialCouncilLaneFiles = (partial) => {
  const files = new Map();
  const proposalAttempts = requireRecord(
    ownValue(partial, "proposal_attempts"),
    "partial council proposal attempts",
  );
  const crossAttempts = requireRecord(
    ownValue(partial, "cross_exam_attempts"),
    "partial council cross-examination attempts",
  );
  for (const lane of ["codex", "claude"]) {
    const laneOutput = Object.create(null);
    const latestSuccess = (attemptsByLane, label) => {
      const attempts = ownValue(attemptsByLane, lane, []);
      if (!Array.isArray(attempts)) {
        fail(`${label}.${lane} must be an array`);
      }
      return [...attempts]
        .reverse()
        .find((attempt) =>
          ownValue(requireRecord(attempt, `${label}.${lane} attempt`), "status") ===
            "SUCCEEDED");
    };
    const proposal = latestSuccess(
      proposalAttempts,
      "partial council proposal attempts",
    );
    if (proposal !== undefined) {
      Object.assign(laneOutput, pick(proposal, [
        "attempt_index",
        "prompt_hash",
        "model_routing_receipt",
        "brief",
        "council_brief_artifact",
      ]));
    }
    const cross = latestSuccess(
      crossAttempts,
      "partial council cross-examination attempts",
    );
    if (cross !== undefined) {
      laneOutput.cross_examination_attempt_index = ownValue(
        cross,
        "attempt_index",
      );
      Object.assign(laneOutput, pick(cross, [
        "cross_examination",
        "cross_examination_artifacts",
      ]));
      laneOutput.cross_examination_prompt_hash = ownValue(cross, "prompt_hash");
      laneOutput.cross_examination_routing_receipt = ownValue(
        cross,
        "model_routing_receipt",
      );
    }
    if (Reflect.ownKeys(laneOutput).length > 0) {
      laneOutput.evolution_run_id = ownValue(partial, "evolution_run_id");
      laneOutput.generation = ownValue(partial, "generation");
      laneOutput.phase = ownValue(partial, "phase");
      laneOutput.partial = true;
      files.set(
        `council/partial-${lane}.json`,
        prettyJsonBytes(laneOutput),
      );
    }
  }
  return files;
};

const publicArtifactReference = (value, label) => {
  const artifact = requireRecord(value, label);
  return pick(artifact, [
    "artifact_id",
    "artifact_type",
    "content_hash",
  ]);
};

const publicEvaluationRecord = (value, label) => pick(
  requireRecord(value, label),
  [
    "candidate_artifact_id",
    "candidate_id",
    "candidate_output_hash",
    "evaluation_request_hash",
    "evaluation_type",
    "evaluator_binding",
    "evaluator_material_bundle_hash",
    "evaluator_result_hash",
    "public_evaluation_hash",
  ],
);

const publicSearchScalar = (value, label) => {
  const scalar = requireRecord(value, label);
  requireOnlyKeys(
    scalar,
    new Set(["value", "metric", "direction"]),
    label,
  );
  const scalarValue = ownValue(scalar, "value");
  const metric = ownValue(scalar, "metric");
  const direction = ownValue(scalar, "direction");
  if (
    typeof scalarValue !== "number" ||
    !Number.isFinite(scalarValue) ||
    typeof metric !== "string" ||
    metric.length === 0 ||
    !["maximize", "minimize"].includes(direction)
  ) {
    fail(`${label} is invalid`);
  }
  return {
    value: scalarValue,
    metric,
    direction,
  };
};

const publicEvaluations = (candidate) => {
  const evaluations = requireRecord(candidate, "evolution result evaluations");
  const selected = Object.create(null);
  for (const candidateId of Object.keys(evaluations).sort()) {
    const evaluation = requireRecord(
      ownValue(evaluations, candidateId),
      `evolution evaluation ${candidateId}`,
    );
    const publicEvaluation = pick(evaluation, [
      "status",
      "reason",
      "execution_kind",
    ]);
    const literature = ownValue(evaluation, "literature_comparison");
    if (literature !== undefined) {
      const diagnostic = requireRecord(literature, "literature comparison");
      if (ownValue(diagnostic, "candidate_id") !== candidateId) fail("literature comparison candidate mismatch");
      publicEvaluation.literature_comparison = publicLiteratureRows(diagnostic);
    }
    const searchScalar = ownValue(evaluation, "search_scalar");
    if (searchScalar !== undefined) {
      publicEvaluation.search_scalar = publicSearchScalar(
        searchScalar,
        `evolution evaluation ${candidateId} search_scalar`,
      );
    }
    const candidateOutputArtifact = ownValue(
      evaluation,
      "candidate_output_artifact",
    );
    if (candidateOutputArtifact !== undefined && candidateOutputArtifact !== null) {
      publicEvaluation.candidate_output_artifact = publicArtifactReference(
        candidateOutputArtifact,
        `candidate output artifact ${candidateId}`,
      );
    }
    const evaluationRecord = ownValue(evaluation, "public_evaluation");
    if (evaluationRecord !== undefined && evaluationRecord !== null) {
      publicEvaluation.public_evaluation = publicEvaluationRecord(
        evaluationRecord,
        `public evaluation record ${candidateId}`,
      );
    }
    const evaluationArtifact = ownValue(
      evaluation,
      "public_evaluation_artifact",
    );
    if (evaluationArtifact !== undefined && evaluationArtifact !== null) {
      publicEvaluation.public_evaluation_artifact = publicArtifactReference(
        evaluationArtifact,
        `public evaluation artifact ${candidateId}`,
      );
    }
    selected[candidateId] = publicEvaluation;
  }
  return selected;
};

const markdownInline = (value, fallback = "not available") => {
  if (typeof value !== "string" || value.length === 0) return fallback;
  const normalized = value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
  if (normalized.length <= 2_000) return normalized;
  return `${normalized.slice(0, 1_997)}...`;
};

const promotionSummary = (ceilings) => {
  const counts = Object.create(null);
  const v1Ceilings = new Set([
    "INBOX",
    "LITERATURE_GROUNDED",
    "VALIDATION_SCREENED",
  ]);
  for (const value of Object.values(ceilings)) {
    if (typeof value !== "string" || !v1Ceilings.has(value)) {
      fail("promotion ceiling exceeds the v1 scientific limit");
    }
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
};

const briefingBytes = ({
  result,
  evidenceSummary,
  checkpointHash,
  publicCandidates,
}) => {
  const candidates = publicCandidates;
  const paretoIds = ownValue(result, "pareto_candidate_ids", []);
  const ceilings = ownValue(result, "promotion_ceilings", {});
  const council = recordOrEmpty(
    ownValue(result, "council"),
    "evolution result council",
  );
  const partialCouncilStatus = ownValue(result, "partial_council_status");
  const stop = ownValue(result, "stop_certificate", null);
  if (
    !Array.isArray(candidates) ||
    !Array.isArray(paretoIds) ||
    !plainRecord(ceilings) ||
    (stop !== null && !plainRecord(stop))
  ) {
    fail("evolution result cannot be summarized safely");
  }
  const evidencePack = requireRecord(
    evidenceSummary.evidence_pack,
    "evidence summary pack",
  );
  const unsearchedDeclared = Object.hasOwn(evidencePack, "unsearched_scopes");
  const unsearched = ownValue(
    evidencePack,
    "unsearched_scopes",
    [],
  );
  if (!Array.isArray(unsearched)) {
    fail("evidence unsearched_scopes must be an array");
  }
  const lanes = ["codex", "claude"].map((lane) => {
    if (plainRecord(partialCouncilStatus)) {
      const proposalAttempts = ownValue(
        requireRecord(
          ownValue(partialCouncilStatus, "proposal_attempts"),
          "partial council proposal attempts",
        ),
        lane,
        [],
      );
      const crossAttempts = ownValue(
        requireRecord(
          ownValue(partialCouncilStatus, "cross_exam_attempts"),
          "partial council cross-examination attempts",
        ),
        lane,
        [],
      );
      const latestProposal = Array.isArray(proposalAttempts)
        ? proposalAttempts.at(-1)
        : null;
      const latestCross = Array.isArray(crossAttempts)
        ? crossAttempts.at(-1)
        : null;
      return `${lane}: current proposal ${markdownInline(
        ownValue(recordOrEmpty(latestProposal, "latest proposal attempt"), "status"),
        "not attempted",
      )}, current cross-examination ${markdownInline(
        ownValue(recordOrEmpty(latestCross, "latest cross-examination attempt"), "status"),
        "not attempted",
      )}${plainRecord(ownValue(council, lane))
        ? "; prior completed council retained"
        : ""}`;
    }
    if (plainRecord(ownValue(council, lane))) {
      return `${lane}: available`;
    }
    return `${lane}: unavailable`;
  });
  const ceilingCounts = promotionSummary(ceilings);
  const ceilingText = Object.keys(ceilingCounts).length === 0
    ? "not available"
    : Object.keys(ceilingCounts)
      .sort()
      .map((name) => `${name}=${ceilingCounts[name]}`)
      .join(", ");
  const unsearchedText = !unsearchedDeclared
    ? "not recorded"
    : unsearched.length === 0
      ? "none"
      : unsearched.map((value) => markdownInline(value)).join(", ");
  const lines = [
    "# Epistemic Foundry evolution run briefing",
    "",
    `- Run: ${markdownInline(ownValue(result, "evolution_run_id"))}`,
    `- Status: ${markdownInline(ownValue(result, "status"))}`,
    `- Spec hash: ${markdownInline(ownValue(result, "spec_hash"))}`,
    `- Checkpoint hash: ${checkpointHash}`,
    `- Backend mode: ${markdownInline(ownValue(result, "backend_mode"))}`,
    "",
    "## Research scope",
    "",
    markdownInline(evidenceSummary.research_question),
    "",
    `- Papers represented by hash/anchor graph: ${evidenceSummary.paper_count}`,
    `- Claim candidates: ${evidenceSummary.claim_candidate_count ?? "not available"}`,
    `- Canonical ClaimCards: ${evidenceSummary.claim_card_count ?? "not available"}`,
    `- Unresolved claims: ${evidenceSummary.unresolved_claim_count ?? "not available"}`,
    `- Unsearched scopes: ${unsearchedText}`,
    "",
    "## Independent council and evolution",
    "",
    `- Council lanes: ${lanes.join(", ")}`,
    `- Candidate dossiers: ${candidates.length}`,
    `- Pareto candidates: ${paretoIds.length}`,
    `- Promotion ceilings: ${ceilingText}`,
  ];
  if (stop !== null) {
    lines.push(
      `- Stop reason: ${markdownInline(ownValue(stop, "stop_reason"))}`,
    );
  }
  lines.push(
    "",
    "## Literature virtual experiments",
    "",
    "Literature comparisons in council/cross-examination.json and evaluations.json " +
      "contrast frozen predictions with reported paper evidence. They are model-assessed " +
      "retrospective interpretations. A completed comparison does not change canonical " +
      "admission, create observations, or establish independent replication or novelty.",
    "",
    "## Scientific status",
    "",
    "This run does not create a Passport or a Parliament decision. In v1, " +
      "literature-only support cannot exceed LITERATURE_GROUNDED and a " +
      "successful simulation screen cannot exceed VALIDATION_SCREENED. " +
      "Independent replication remains NOT_RUN unless separately performed.",
    "",
    "This directory is a noncanonical human-readable projection. Canonical " +
      "state remains in Foundry D01/D03 under PLUGIN_DATA. Hidden/holdout " +
      "materials, verifier diagnostics, raw source text, evaluator material, " +
      "and checkpoint_state are intentionally excluded.",
    "",
  );
  return Buffer.from(lines.join("\n"), "utf8");
};

const buildProjectionFiles = (result, snapshot) => {
  const evidenceGraph = requirePublicEvidenceGraph(
    ownValue(snapshot, "evidence_graph"),
  );
  const evidenceSummary = publicEvidenceSummary(snapshot);
  const checkpoint = requireRecord(
    ownValue(result, "checkpoint"),
    "evolution result checkpoint",
  );
  const checkpointHash = ownValue(checkpoint, "checkpoint_hash");
  if (typeof checkpointHash !== "string" || !SHA256_PATTERN.test(checkpointHash)) {
    fail("evolution checkpoint_hash must be a canonical sha256 value");
  }
  const evaluations = publicEvaluations(
    ownValue(result, "evaluations", {}),
  );
  const candidates = publicCandidateDossiers(
    ownValue(result, "candidate_dossiers", []),
  );
  const promotionCeilings = requireRecord(
    ownValue(result, "promotion_ceilings", {}),
    "evolution result promotion ceilings",
  );
  promotionSummary(promotionCeilings);
  const files = new Map([
    ["evidence-graph.json", prettyJsonBytes(evidenceGraph)],
    ["evidence-summary.json", prettyJsonBytes(evidenceSummary)],
    [
      "evolution/candidates.json",
      prettyJsonBytes(candidates),
    ],
    [
      "evolution/evaluations.json",
      prettyJsonBytes(evaluations),
    ],
    ["evolution/checkpoint.json", prettyJsonBytes(checkpoint)],
  ]);
  const council = recordOrEmpty(
    ownValue(result, "council"),
    "evolution result council",
  );
  for (const [relativePath, bytes] of publicCouncilFiles(council)) {
    files.set(relativePath, bytes);
  }
  const aporia = ownValue(result, "aporia");
  if (aporia !== undefined && aporia !== null) {
    files.set("council/aporia.json", prettyJsonBytes(publicAporia(aporia)));
  }
  const partialCouncilStatus = ownValue(result, "partial_council_status");
  if (partialCouncilStatus !== undefined && partialCouncilStatus !== null) {
    const publicPartialStatus = publicPartialCouncilStatus(partialCouncilStatus);
    files.set(
      "council/partial-status.json",
      prettyJsonBytes(publicPartialStatus),
    );
    for (const [relativePath, bytes] of partialCouncilLaneFiles(
      publicPartialStatus,
    )) {
      files.set(relativePath, bytes);
    }
  }
  const fitnessVectors = ownValue(result, "fitness_vectors");
  if (fitnessVectors !== undefined) {
    files.set(
      "evolution/fitness-vectors.json",
      prettyJsonBytes(fitnessVectors),
    );
  }
  const pareto = {
    candidate_ids: ownValue(result, "pareto_candidate_ids", []),
    front_snapshot: ownValue(result, "pareto_front_snapshot", {}),
  };
  files.set("evolution/pareto.json", prettyJsonBytes(pareto));
  const stopCertificate = ownValue(result, "stop_certificate");
  if (stopCertificate !== undefined && stopCertificate !== null) {
    files.set(
      "evolution/stop-certificate.json",
      prettyJsonBytes(stopCertificate),
    );
  }
  const validationSummary = {
    public_evaluations: evaluations,
    promotion_ceilings: promotionCeilings,
    replication_stage: ownValue(result, "replication_stage", null),
    replication_stages: ownValue(result, "replication_stages", {}),
    concealed_evaluation_details_exported: false,
    arbitrary_raw_evaluator_output_exported: false,
    independent_replication_claimed: false,
    passport_created: false,
    parliament_decision_id: null,
    v1_scientific_ceiling: "VALIDATION_SCREENED",
  };
  files.set(
    "validation/summary.json",
    prettyJsonBytes(validationSummary),
  );
  files.set(
    "briefing.md",
    briefingBytes({
      result,
      evidenceSummary,
      checkpointHash,
      publicCandidates: candidates,
    }),
  );
  return { checkpointHash, files };
};

const parseResearchSnapshot = (bytes) => {
  if (!Buffer.isBuffer(bytes) || bytes.byteLength === 0) {
    fail("research snapshot bytes are required for public projection");
  }
  try {
    return requireRecord(
      JSON.parse(bytes.toString("utf8")),
      "research snapshot",
    );
  } catch (error) {
    if (error instanceof EvolutionRunProjectionError) throw error;
    fail("research snapshot is not valid JSON", error);
  }
};

export const writeEvolutionRunProjection = ({
  outputRoot,
  researchSnapshotBytes,
  result: candidateResult,
}) => {
  try {
    if (typeof outputRoot !== "string" || !isAbsolute(outputRoot)) {
      fail("public projection outputRoot must be absolute");
    }
    const result = requireRecord(candidateResult, "evolution result");
    const runId = ownValue(result, "evolution_run_id");
    const specHash = ownValue(result, "spec_hash");
    const status = ownValue(result, "status");
    if (
      typeof runId !== "string" ||
      runId.length === 0 ||
      typeof specHash !== "string" ||
      !SHA256_PATTERN.test(specHash) ||
      !PROJECTABLE_STATUSES.has(status) ||
      ownValue(result, "passport_created", false) !== false ||
      ownValue(result, "parliament_decision_id", null) !== null
    ) {
      fail("evolution result is not eligible for a v1 public projection");
    }
    const snapshot = parseResearchSnapshot(researchSnapshotBytes);
    const { checkpointHash, files } = buildProjectionFiles(result, snapshot);
    if (
      TERMINAL_STATUSES.has(status) &&
      !files.has("evolution/stop-certificate.json")
    ) {
      fail("terminal public projection requires a stop certificate");
    }

    const canonicalRoot = requireOrdinaryDirectory(outputRoot);
    const runDirectoryName = safeRunDirectoryName(runId);
    const runDirectory = ensureChildDirectory(
      canonicalRoot,
      canonicalRoot,
      runDirectoryName,
    );
    const checkpointDirectoryName = checkpointHash.slice("sha256:".length);
    const checkpointDirectory = ensureChildDirectory(
      canonicalRoot,
      runDirectory,
      checkpointDirectoryName,
    );

    const fileEntries = [...files.entries()]
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([relativePath, bytes]) => ({
        path: relativePath,
        sha256: sha256(bytes),
        bytes: bytes.byteLength,
      }));
    const manifestCore = {
      projection_format: EVOLUTION_RUN_PROJECTION_FORMAT,
      canonical: false,
      evolution_run_id: runId,
      run_directory_name: runDirectoryName,
      spec_hash: specHash,
      checkpoint_hash: checkpointHash,
      status,
      files: fileEntries,
      excluded_material: [
        "canonical D01/D03 database and artifact-store state",
        "checkpoint_state and external backend state bytes",
        "evaluator bundle and executable evaluator material",
        "hidden, OOD, adversarial, and holdout material or diagnostics",
        "raw paper/source text and verbatim source passages",
        "Passport and Parliament artifacts not yet created by their owners",
      ],
      raw_source_text_exported: false,
      concealed_material_exported: false,
      arbitrary_raw_evaluator_output_exported: false,
      passport_created: false,
      parliament_decision_id: null,
    };
    const projectionHash = sha256(prettyJsonBytes(manifestCore));
    const manifest = {
      ...manifestCore,
      projection_hash: projectionHash,
    };
    const manifestBytes = prettyJsonBytes(manifest);
    const expectedFiles = new Map(files);
    expectedFiles.set("manifest.json", manifestBytes);
    const reusedExistingProjection = projectionFilesAreComplete(
      canonicalRoot,
      checkpointDirectory,
      expectedFiles,
    );
    for (const { path } of fileEntries) {
      writeImmutableFile(
        canonicalRoot,
        checkpointDirectory,
        path,
        files.get(path),
      );
    }
    writeImmutableFile(
      canonicalRoot,
      checkpointDirectory,
      "manifest.json",
      manifestBytes,
    );

    return Object.freeze({
      projection_format: EVOLUTION_RUN_PROJECTION_FORMAT,
      canonical: false,
      directory: checkpointDirectory,
      manifest_path: join(checkpointDirectory, "manifest.json"),
      checkpoint_hash: checkpointHash,
      projection_hash: projectionHash,
      file_count: fileEntries.length,
      reused_existing_projection: reusedExistingProjection,
      raw_source_text_exported: false,
      concealed_material_exported: false,
      arbitrary_raw_evaluator_output_exported: false,
    });
  } catch (error) {
    if (error instanceof EvolutionRunProjectionError) throw error;
    fail("public evolution run projection failed", error);
  }
};
