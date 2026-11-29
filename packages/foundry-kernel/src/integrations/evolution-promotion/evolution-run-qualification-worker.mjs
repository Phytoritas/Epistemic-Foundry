import { createEffectCoordinator } from "../../effects/effect-coordinator.mjs";
import {
  createDurableMutationOrchestrator,
} from "../../effects/durable-mutation-orchestrator.mjs";
import {
  getCapabilityAuthorityDependencyIdentity,
} from "../../capabilities/capability-authority.mjs";
import {
  IS_PROXY,
  OBJECT_FREEZE,
  detached,
  exactKeys,
  hashBytes,
  hashJson,
  readDataProperty,
  requireDenseArray,
  requireHash,
  requirePlainRecord,
  requireString,
  requireTimestamp,
  sameCanonical,
  sealRecord,
  withoutKey,
} from "../../forge/session/canonical-json.mjs";

const NODE_ID = "qualify_evolution_run";
const ACTION_TYPE = "qualify_evolution_run_completed";
const ACTION_RISK_CLASS = "controlled_effect";
const REQUIRED_CAPABILITIES = OBJECT_FREEZE([
  "artifact_read",
  "artifact_write",
]);
const COMMIT_CAPABILITY = "artifact_write";
const RUN_RESOURCE_SCOPE = "db.evolution_runs";
const DRY_RUN_RESOURCE_SCOPE = "db.evolution_runs.dry_run";
const RUN_SPEC_SCHEMA_REF =
  "https://epistemic-foundry.local/schemas/evolution-run-spec.schema.json";
const RUN_SPEC_ARTIFACT_TYPE = "evolution_run_spec";
const RUN_SPEC_PROVENANCE_ID = "PROV-EVOLUTION-RUN-SPEC-QUALIFICATION";
const RUN_SPEC_ENCRYPTION_KEY_REF = "local://evolution-run-spec";
const EVALUATOR_BUNDLE_SCHEMA_REF =
  "https://epistemic-foundry.local/schemas/evaluator-bundle.schema.json";
const EVALUATOR_BUNDLE_ARTIFACT_TYPE = "evaluator_bundle";
const EVALUATOR_BUNDLE_PROVENANCE_ID =
  "PROV-EVOLUTION-EVALUATOR-BUNDLE-QUALIFICATION";
const EVALUATOR_BUNDLE_ENCRYPTION_KEY_REF =
  "local://evolution-evaluator-bundle";
const HOLDOUT_MANIFEST_SCHEMA_REF =
  "https://epistemic-foundry.local/schemas/holdout-manifest.schema.json";
const HOLDOUT_MANIFEST_ARTIFACT_TYPE = "holdout_manifest";
const HOLDOUT_MANIFEST_PROVENANCE_ID =
  "PROV-EVOLUTION-HOLDOUT-MANIFEST-QUALIFICATION";
const HOLDOUT_MANIFEST_ENCRYPTION_KEY_REF =
  "local://evolution-holdout-manifest";
const RESEARCH_SNAPSHOT_ARTIFACT_TYPE = "paper_curation_research_snapshot";
const RESEARCH_SNAPSHOT_PROVENANCE_ID =
  "PROV-PAPER-CURATION-RESEARCH-SNAPSHOT";
const RESEARCH_SNAPSHOT_ENCRYPTION_KEY_REF =
  "local://paper-curation-research-snapshot";
const RESOLVED_REFERENCE_ARTIFACT_TYPE = "evolution_resolved_reference";
const RESOLVED_REFERENCE_PROVENANCE_ID =
  "PROV-EVOLUTION-RUN-RESOLVED-REFERENCE";
const RESOLVED_REFERENCE_ENCRYPTION_KEY_REF =
  "local://evolution-run-resolved-reference";
const IDENTITY_CONTRACT = "EVOLUTION_RUN_QUALIFICATION_WORKER_V1";
const DRY_RUN_OPERATION_ID = "urn:epistemic-foundry:non-effect:dry-run";
const MAX_QUALIFICATION_MATERIAL_BYTES = 8 * 1024 * 1024;
const SEED_SCHEMA_IDENTITIES = OBJECT_FREEZE([
  OBJECT_FREEZE({ identityField: "genome_id", schemaName: "hypothesis-genome" }),
  OBJECT_FREEZE({
    identityField: "challenge_genome_id",
    schemaName: "challenge-genome",
  }),
  OBJECT_FREEZE({
    identityField: "experiment_genome_id",
    schemaName: "experiment-genome",
  }),
]);

export const EVOLUTION_RUN_RECORD_TYPES = OBJECT_FREEZE({
  QUALIFICATION_BINDING: "foundry.evolution.run-qualification-binding.v1",
});

const INVOCATION_KEYS = OBJECT_FREEZE([
  "approvalRecordIds",
  "dryRun",
  "evaluatorBundleBytes",
  "holdoutManifestBytes",
  "idempotencyKey",
  "requestedAt",
  "runSpecBytes",
  "workspaceId",
]);
const INVOCATION_KEYS_WITH_RESEARCH = OBJECT_FREEZE([
  ...INVOCATION_KEYS,
  "researchSnapshotBytes",
  "researchSeedArtifacts",
  "researchSupportingArtifacts",
]);
const INVOCATION_KEYS_WITH_RESOLVED_REFERENCES = OBJECT_FREEZE([
  ...INVOCATION_KEYS,
  "resolvedRefArtifacts",
]);
const INVOCATION_KEYS_WITH_RESEARCH_AND_RESOLVED_REFERENCES = OBJECT_FREEZE([
  ...INVOCATION_KEYS_WITH_RESEARCH,
  "resolvedRefArtifacts",
]);
const QUALIFICATION_RESULT_KEYS = OBJECT_FREEZE([
  "canonicalBytes",
  "evaluatorBundleHash",
  "holdoutManifestHash",
  "identity",
]);
const QUALIFICATION_IDENTITY_KEYS = OBJECT_FREEZE([
  "evolution_run_id",
  "evaluator_bundle_content_hash",
  "evaluator_bundle_id",
  "holdout_manifest_content_hash",
  "holdout_manifest_id",
  "spec_hash",
]);
const BINDING_KEYS = OBJECT_FREEZE([
  "binding_contract",
  "evolution_run_id",
  "spec_hash",
  "run_spec_content_hash",
  "run_spec_artifact_id",
  "run_spec_artifact_receipt_id",
  "run_spec_artifact_created_at",
  "evaluator_bundle_content_hash",
  "evaluator_bundle_id",
  "holdout_manifest_content_hash",
  "holdout_manifest_id",
  "workspace_id",
  "qualified_at",
  "qualified_by",
  "record_hash",
]);
const PREPARATION_KEYS = OBJECT_FREEZE([
  "status",
  "record_id",
  "record_revision",
  "binding",
]);

export class EvolutionRunQualificationWorkerError extends Error {
  constructor(code, message, details = undefined, options = undefined) {
    super(message, options);
    this.name = "EvolutionRunQualificationWorkerError";
    this.code = code;
    if (details !== undefined) this.details = detached(details);
  }
}

const fail = (code, message, details = undefined, options = undefined) => {
  throw new EvolutionRunQualificationWorkerError(
    code,
    message,
    details,
    options,
  );
};

const dependencyCauseCode = (error) =>
  error !== null && typeof error === "object" && typeof error.code === "string"
    ? error.code
    : error instanceof Error
      ? error.name
      : "unknown";

const dependencyRequestIndex = (error, length) => {
  if (
    error === null ||
    !["object", "function"].includes(typeof error) ||
    IS_PROXY(error)
  ) {
    return 0;
  }
  const detailsDescriptor = Object.getOwnPropertyDescriptor(error, "details");
  if (
    detailsDescriptor === undefined ||
    !Object.hasOwn(detailsDescriptor, "value") ||
    detailsDescriptor.value === null ||
    typeof detailsDescriptor.value !== "object" ||
    IS_PROXY(detailsDescriptor.value)
  ) {
    return 0;
  }
  const indexDescriptor = Object.getOwnPropertyDescriptor(
    detailsDescriptor.value,
    "requestIndex",
  );
  if (indexDescriptor === undefined || !Object.hasOwn(indexDescriptor, "value")) return 0;
  const index = indexDescriptor.value;
  return Number.isInteger(index) && index >= 0 && index < length ? index : 0;
};

const QUALIFICATION_REFUSAL_CAUSE =
  "EVOLUTION_RUN_SPEC_QUALIFICATION_FAILED";
const QUALIFICATION_UNAVAILABLE_CODE =
  "EVOLUTION_RUN_SPEC_QUALIFICATION_UNAVAILABLE";

const dependencyMethod = (dependency, method, label) => {
  if (
    dependency === null ||
    !["object", "function"].includes(typeof dependency) ||
    IS_PROXY(dependency)
  ) {
    fail(
      "EVOLUTION_RUN_INVALID_DEPENDENCY",
      label + "." + method + " is required",
    );
  }
  let owner = dependency;
  while (owner !== null) {
    if (IS_PROXY(owner)) {
      fail(
        "EVOLUTION_RUN_INVALID_DEPENDENCY",
        label + "." + method + " must not resolve through a Proxy",
      );
    }
    const descriptor = Object.getOwnPropertyDescriptor(owner, method);
    if (descriptor !== undefined) {
      if (
        !Object.hasOwn(descriptor, "value") ||
        typeof descriptor.value !== "function" ||
        IS_PROXY(descriptor.value)
      ) {
        fail(
          "EVOLUTION_RUN_INVALID_DEPENDENCY",
          label + "." + method + " must be a trusted data method",
        );
      }
      return;
    }
    owner = Object.getPrototypeOf(owner);
  }
  fail(
    "EVOLUTION_RUN_INVALID_DEPENDENCY",
    label + "." + method + " is required",
  );
};

const canonicalTimestamp = (candidate, label, code) => {
  requireTimestamp(candidate, label, code);
  const canonical = new Date(candidate).toISOString();
  if (
    canonical !== candidate ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(canonical)
  ) {
    fail(code, label + " must be a canonical UTC timestamp");
  }
  return canonical;
};

const timestampFromClock = (clock) => {
  let value;
  try {
    value = clock();
  } catch (error) {
    fail(
      "EVOLUTION_RUN_CLOCK_FAILED",
      "evolution run qualification clock failed",
      undefined,
      { cause: error },
    );
  }
  return canonicalTimestamp(
    value,
    "clock result",
    "EVOLUTION_RUN_CLOCK_INVALID",
  );
};

const latestTimestamp = (...values) =>
  values.reduce((latest, candidate) =>
    Date.parse(candidate) > Date.parse(latest) ? candidate : latest);

const requireUniqueStrings = (candidate, label, code) => {
  const values = requireDenseArray(candidate, label, code);
  const result = values.map((value, index) =>
    requireString(value, label + "[" + index + "]", { code }));
  if (new Set(result).size !== result.length) {
    fail(code, label + " must not contain duplicates");
  }
  return result;
};

const dataProperty = (value, key, label, code) =>
  readDataProperty(value, key, label, code);

// D03 is the authority on artifact identity and refuses anything outside
// 3..128 characters (content-addressed-artifact-store.mjs requireBoundedId).
// Every identity this worker stages is also used to derive a receipt named
// "AR-" + id, and that receipt is bounded by the same rule, so the usable
// ceiling for a caller-supplied identity is three characters lower. Measured
// against a real store: length 2 refuses the artifact, length 126 refuses the
// derived receipt, and length 3..125 is addressable.
//
// These identities arrive from the RunSpec, so a value outside the range is a
// caller mistake that is knowable before any store work begins. Accepting it
// here only deferred the same refusal to D03, where it surfaced as
// EVOLUTION_RUN_ARTIFACT_UNAVAILABLE — an infrastructure verdict for an
// identity no infrastructure could ever address.
const D03_IDENTITY_MIN = 3;
const D03_RECEIPT_PREFIX = "AR-";
const D03_IDENTITY_MAX = 128 - D03_RECEIPT_PREFIX.length;

const requireStorableIdentity = (value, label) =>
  requireString(value, label, {
    min: D03_IDENTITY_MIN,
    max: D03_IDENTITY_MAX,
    code: "EVOLUTION_RUN_INPUT_INVALID",
  });

// The same list, bounded to what D03 can actually address. Used where the
// values become artifact identities rather than free-form labels.
const requireUniqueStorableIdentities = (candidate, label, code) => {
  const values = requireUniqueStrings(candidate, label, code);
  for (const [index, value] of values.entries()) {
    requireStorableIdentity(value, label + "[" + index + "]");
  }
  return values;
};

const normalizeQualificationIdentity = (candidate) => {
  const identity = exactKeys(
    candidate,
    QUALIFICATION_IDENTITY_KEYS,
    "qualified EvolutionRunSpec identity",
    QUALIFICATION_UNAVAILABLE_CODE,
  );
  const runId = requireString(
    dataProperty(
      identity,
      "evolution_run_id",
      "qualified identity",
      QUALIFICATION_UNAVAILABLE_CODE,
    ),
    "evolution_run_id",
    { code: QUALIFICATION_UNAVAILABLE_CODE },
  );
  const evaluatorBundleId = requireString(
    dataProperty(
      identity,
      "evaluator_bundle_id",
      "qualified identity",
      QUALIFICATION_UNAVAILABLE_CODE,
    ),
    "evaluator_bundle_id",
    { code: QUALIFICATION_UNAVAILABLE_CODE },
  );
  const evaluatorBundleContentHash = requireHash(
    dataProperty(
      identity,
      "evaluator_bundle_content_hash",
      "qualified identity",
      QUALIFICATION_UNAVAILABLE_CODE,
    ),
    "evaluator_bundle_content_hash",
    QUALIFICATION_UNAVAILABLE_CODE,
  );
  const holdoutManifestId = requireString(
    dataProperty(
      identity,
      "holdout_manifest_id",
      "qualified identity",
      QUALIFICATION_UNAVAILABLE_CODE,
    ),
    "holdout_manifest_id",
    { code: QUALIFICATION_UNAVAILABLE_CODE },
  );
  const holdoutManifestContentHash = requireHash(
    dataProperty(
      identity,
      "holdout_manifest_content_hash",
      "qualified identity",
      QUALIFICATION_UNAVAILABLE_CODE,
    ),
    "holdout_manifest_content_hash",
    QUALIFICATION_UNAVAILABLE_CODE,
  );
  const specHash = requireHash(
    dataProperty(
      identity,
      "spec_hash",
      "qualified identity",
      QUALIFICATION_UNAVAILABLE_CODE,
    ),
    "spec_hash",
    QUALIFICATION_UNAVAILABLE_CODE,
  );
  return OBJECT_FREEZE({
    evaluatorBundleContentHash,
    evaluatorBundleId,
    holdoutManifestContentHash,
    holdoutManifestId,
    runId,
    specHash,
  });
};

const qualifyRunMaterials = (
  dependencies,
  runSpecBytes,
  evaluatorBundleBytes,
  holdoutManifestBytes,
) => {
  let result;
  try {
    result = dependencies.runtime.qualifyRunMaterials(
      Buffer.from(runSpecBytes),
      Buffer.from(evaluatorBundleBytes),
      Buffer.from(holdoutManifestBytes),
    );
  } catch (error) {
    const causeCode = dependencyCauseCode(error);
    const refused = causeCode === QUALIFICATION_REFUSAL_CAUSE;
    fail(
      refused
        ? "EVOLUTION_RUN_SPEC_QUALIFICATION_REFUSED"
        : QUALIFICATION_UNAVAILABLE_CODE,
      refused
        ? "evolution run material qualification was refused"
        : "evolution run material qualification runtime is unavailable",
      { causeCode },
      { cause: error },
    );
  }
  const qualified = exactKeys(
    result,
    QUALIFICATION_RESULT_KEYS,
    "evolution run material qualification result",
    QUALIFICATION_UNAVAILABLE_CODE,
  );
  const rebuiltBytes = dataProperty(
    qualified,
    "canonicalBytes",
    "qualification result",
    QUALIFICATION_UNAVAILABLE_CODE,
  );
  if (!Buffer.isBuffer(rebuiltBytes) && !(rebuiltBytes instanceof Uint8Array)) {
    fail(
      QUALIFICATION_UNAVAILABLE_CODE,
      "canonical EvolutionRunSpec rebuild returned no canonical bytes",
    );
  }
  const canonicalBytes = Buffer.from(rebuiltBytes);
  if (
    canonicalBytes.byteLength === 0 ||
    canonicalBytes.byteLength > MAX_QUALIFICATION_MATERIAL_BYTES
  ) {
    fail(
      QUALIFICATION_UNAVAILABLE_CODE,
      "canonical EvolutionRunSpec bytes are outside the bounded input",
    );
  }
  const identity = normalizeQualificationIdentity(
    dataProperty(
      qualified,
      "identity",
      "qualification result",
      QUALIFICATION_UNAVAILABLE_CODE,
    ),
  );
  const evaluatorBundleHash = requireHash(
    dataProperty(
      qualified,
      "evaluatorBundleHash",
      "qualification result",
      QUALIFICATION_UNAVAILABLE_CODE,
    ),
    "evaluatorBundleHash",
    QUALIFICATION_UNAVAILABLE_CODE,
  );
  const holdoutManifestHash = requireHash(
    dataProperty(
      qualified,
      "holdoutManifestHash",
      "qualification result",
      QUALIFICATION_UNAVAILABLE_CODE,
    ),
    "holdoutManifestHash",
    QUALIFICATION_UNAVAILABLE_CODE,
  );
  if (
    hashBytes(evaluatorBundleBytes) !== identity.evaluatorBundleContentHash ||
    hashBytes(holdoutManifestBytes) !== identity.holdoutManifestContentHash
  ) {
    fail(
      QUALIFICATION_UNAVAILABLE_CODE,
      "qualified material hashes do not match the exact supplied bytes",
    );
  }
  return OBJECT_FREEZE({
    ...identity,
    canonicalBytes,
    evaluatorBundleHash,
    holdoutManifestHash,
  });
};

const boundedMaterialBuffer = (candidate, label) => {
  if (
    !Buffer.isBuffer(candidate) ||
    candidate.byteLength === 0 ||
    candidate.byteLength > MAX_QUALIFICATION_MATERIAL_BYTES
  ) {
    fail(
      "EVOLUTION_RUN_INPUT_INVALID",
      label + " must be a non-empty Buffer of at most 8 MiB",
    );
  }
  return Buffer.from(candidate);
};

const requireSeedGenomeIdentity = ({ bytes, code, label, seedId }) => {
  let document;
  try {
    document = requirePlainRecord(JSON.parse(bytes.toString("utf8")));
  } catch (error) {
    fail(
      code,
      label + " must be a canonical JSON genome object",
      { causeCode: dependencyCauseCode(error), seedId },
      { cause: error },
    );
  }
  const matches = SEED_SCHEMA_IDENTITIES.filter(
    ({ identityField }) => Reflect.ownKeys(document).includes(identityField),
  );
  if (
    matches.length !== 1 ||
    readDataProperty(document, matches[0].identityField) !== seedId
  ) {
    fail(
      code,
      label + " does not bind exactly one canonical seed identity",
      { seedId },
    );
  }
  return matches[0].schemaName;
};

const stagePrequalificationMaterial = ({
  artifactId,
  dependencies,
  bytes,
  kind,
  metadata,
}) => {
  const contentHash = hashBytes(bytes);
  try {
    const existing = dependencies.artifactStore.readArtifact(artifactId);
    const manifest = dependencies.artifactStore.readManifest(artifactId);
    if (
      hashBytes(existing) !== contentHash ||
      manifest?.artifact_id !== artifactId ||
      manifest?.content_hash !== contentHash ||
      manifest?.byte_size !== bytes.byteLength
    ) {
      fail(
        "EVOLUTION_RUN_ARTIFACT_INVALID",
        "prequalification material differs from its declared D03 artifact",
      );
    }
    return;
  } catch (error) {
    if (error instanceof EvolutionRunQualificationWorkerError) throw error;
    if (dependencyCauseCode(error) !== "ARTIFACT_NOT_FOUND") {
      fail(
        "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE",
        "prequalification material could not be inspected in D03",
        { causeCode: dependencyCauseCode(error) },
        { cause: error },
      );
    }
  }
  putQualificationArtifact({
    artifactId,
    artifactStore: dependencies.artifactStore,
    bytes,
    label: "prequalification " + kind,
    metadata,
  });
  let reopenedById;
  let reopenedByHash;
  try {
    reopenedById = dependencies.artifactStore.readArtifact(artifactId);
    reopenedByHash = dependencies.artifactStore.readObject(contentHash);
  } catch (error) {
    fail(
      "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE",
      "prequalification material could not be reopened by id and content hash",
      { causeCode: dependencyCauseCode(error) },
      { cause: error },
    );
  }
  if (
    hashBytes(reopenedById) !== contentHash ||
    hashBytes(reopenedByHash) !== contentHash
  ) {
    fail(
      "EVOLUTION_RUN_ARTIFACT_INVALID",
      "prequalification material changed during D03 reopen",
    );
  }
};

const stagePrerequisitesBeforeQualification = ({
  dependencies,
  evaluatorBundleBytes,
  hasResearch,
  holdoutManifestBytes,
  sourceBytes,
  value,
}) => {
  let rawRunSpec;
  let rawResolvedRefs;
  try {
    rawRunSpec = requirePlainRecord(JSON.parse(sourceBytes.toString("utf8")));
    rawResolvedRefs = requirePlainRecord(
      readDataProperty(rawRunSpec, "resolved_refs"),
    );
  } catch {
    fail(
      "EVOLUTION_RUN_INPUT_INVALID",
      "EvolutionRunSpec must expose resolved_refs before qualification",
    );
  }
  const rawDocumentSpecHash = requireHash(
    readDataProperty(rawRunSpec, "spec_hash"),
    "EvolutionRunSpec.spec_hash",
    "EVOLUTION_RUN_INPUT_INVALID",
  );
  const createdAt = canonicalTimestamp(
    dataProperty(
      value,
      "requestedAt",
      "invocation",
      "EVOLUTION_RUN_INPUT_INVALID",
    ),
    "requestedAt",
    "EVOLUTION_RUN_INPUT_INVALID",
  );
  const suppliedByName = new Map([
    ["evaluator_bundle", evaluatorBundleBytes],
    ["holdout_manifest", holdoutManifestBytes],
  ]);
  if (Reflect.ownKeys(value).includes("resolvedRefArtifacts")) {
    const supplied = readDataProperty(value, "resolvedRefArtifacts");
    if (!Array.isArray(supplied)) {
      fail("EVOLUTION_RUN_INPUT_INVALID", "resolvedRefArtifacts must be a list");
    }
    for (const rawArtifact of supplied) {
      const artifact = exactKeys(
        rawArtifact,
        ["bytes", "referenceName"],
        "resolved reference artifact",
        "EVOLUTION_RUN_INPUT_INVALID",
      );
      const name = requireString(
        readDataProperty(artifact, "referenceName"),
        "resolved reference artifact.referenceName",
        { max: 128, code: "EVOLUTION_RUN_INPUT_INVALID" },
      );
      if (suppliedByName.has(name)) {
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "resolved reference artifact name is reserved or repeated",
        );
      }
      suppliedByName.set(
        name,
        boundedMaterialBuffer(
          readDataProperty(artifact, "bytes"),
          "resolved reference artifact bytes",
        ),
      );
    }
  }
  if (hasResearch) {
    suppliedByName.set(
      "corpus_evidence_snapshot",
      boundedMaterialBuffer(
        readDataProperty(value, "researchSnapshotBytes"),
        "researchSnapshotBytes",
      ),
    );
  }
  for (const referenceName of Reflect.ownKeys(rawResolvedRefs)) {
    let reference;
    try {
      reference = requirePlainRecord(
        readDataProperty(rawResolvedRefs, referenceName),
      );
    } catch {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "EvolutionRunSpec resolved reference is malformed",
      );
    }
    const expectedContentHash = requireHash(
      readDataProperty(reference, "content_hash"),
      "EvolutionRunSpec.resolved_refs." + referenceName + ".content_hash",
      "EVOLUTION_RUN_INPUT_INVALID",
    );
    const referenceId = requireStorableIdentity(
      readDataProperty(reference, "logical_id"),
      "EvolutionRunSpec.resolved_refs." + referenceName + ".logical_id",
    );
    let bytes = suppliedByName.get(referenceName);
    if (bytes === undefined) {
      try {
        bytes = boundedMaterialBuffer(
          dependencies.artifactStore.readArtifact(referenceId),
          "pre-stored resolved reference " + referenceName,
        );
      } catch (error) {
        if (error instanceof EvolutionRunQualificationWorkerError) throw error;
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "EvolutionRunSpec resolved reference was not stored in D03 before qualification",
          {
            causeCode: dependencyCauseCode(error),
            referenceName,
          },
          { cause: error },
        );
      }
    }
    if (expectedContentHash !== hashBytes(bytes)) {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "prequalification resolved reference differs from EvolutionRunSpec",
      );
    }
    stagePrequalificationMaterial({
      artifactId: referenceId,
      dependencies,
      bytes,
      kind: "resolved-reference",
      metadata: qualificationArtifactMetadata({
        dependencies,
        artifactId: referenceId,
        artifactType:
          referenceName === "corpus_evidence_snapshot" && hasResearch
            ? RESEARCH_SNAPSHOT_ARTIFACT_TYPE
            : referenceName === "evaluator_bundle" ||
                referenceName === "holdout_manifest"
              ? "evolution_prequalification_resolved_reference"
              : RESOLVED_REFERENCE_ARTIFACT_TYPE,
        createdAt,
        encryptionKeyRef:
          referenceName === "corpus_evidence_snapshot" && hasResearch
            ? RESEARCH_SNAPSHOT_ENCRYPTION_KEY_REF
            : referenceName === "evaluator_bundle" ||
                referenceName === "holdout_manifest"
              ? "local://evolution-prequalification-material"
              : RESOLVED_REFERENCE_ENCRYPTION_KEY_REF,
        provenanceManifestId:
          referenceName === "corpus_evidence_snapshot" && hasResearch
            ? RESEARCH_SNAPSHOT_PROVENANCE_ID
            : referenceName === "evaluator_bundle" ||
                referenceName === "holdout_manifest"
              ? "PROV-EVOLUTION-PREQUALIFICATION-MATERIAL"
              : RESOLVED_REFERENCE_PROVENANCE_ID,
        receiptId: "AR-" + referenceId,
        schemaRef: null,
        validationResults: [{
          check:
            referenceName === "corpus_evidence_snapshot" && hasResearch
              ? "paper_curation_evidence_v2_projection"
              : referenceName === "evaluator_bundle" ||
                  referenceName === "holdout_manifest"
                ? "prequalification_exact_bytes"
                : "evolution_run_resolved_reference_hash",
          status: "PASS",
          details: expectedContentHash,
        }],
      }),
    });
  }
  // Seed identities are staged into D03 directly, so they carry the store's
  // own addressability rule rather than the looser list rule.
  const expectedSeedIds = requireUniqueStorableIdentities(
    readDataProperty(rawRunSpec, "seed_genome_ids"),
    "EvolutionRunSpec.seed_genome_ids",
    "EVOLUTION_RUN_INPUT_INVALID",
  );
  if (hasResearch) {
    const expectedSeedIdSet = new Set(expectedSeedIds);
    const rawSeeds = readDataProperty(value, "researchSeedArtifacts");
    if (
      !Array.isArray(rawSeeds) ||
      rawSeeds.length !== expectedSeedIdSet.size
    ) {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "research seeds do not close over EvolutionRunSpec before qualification",
      );
    }
    const seen = new Set();
    const allowedSeedSchemas = new Map([
      ["hypothesis-genome", "genome_id"],
      ["challenge-genome", "challenge_genome_id"],
      ["experiment-genome", "experiment_genome_id"],
    ]);
    for (const rawSeed of rawSeeds) {
      const seed = requirePlainRecord(rawSeed);
      const seedId = readDataProperty(seed, "artifactId");
      const bytes = boundedMaterialBuffer(
        readDataProperty(seed, "bytes"),
        "research seed artifact bytes",
      );
      const schemaName = readDataProperty(seed, "schemaName");
      const identityField = allowedSeedSchemas.get(schemaName);
      let document;
      try {
        document = requirePlainRecord(JSON.parse(bytes.toString("utf8")));
      } catch {
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "research seed genome is not JSON before qualification",
        );
      }
      if (
        typeof seedId !== "string" ||
        !expectedSeedIdSet.has(seedId) ||
        seen.has(seedId) ||
        readDataProperty(seed, "contentHash") !== hashBytes(bytes) ||
        identityField === undefined ||
        readDataProperty(document, identityField) !== seedId
      ) {
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "research seed differs from EvolutionRunSpec before qualification",
        );
      }
      if (
        requireSeedGenomeIdentity({
          bytes,
          code: "EVOLUTION_RUN_INPUT_INVALID",
          label: "research seed genome",
          seedId,
        }) !== schemaName
      ) {
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "research seed schema name differs from its canonical identity",
        );
      }
      seen.add(seedId);
      stagePrequalificationMaterial({
        artifactId: seedId,
        dependencies,
        bytes,
        kind: "seed",
        metadata: qualificationArtifactMetadata({
          dependencies,
          artifactId: seedId,
          artifactType: schemaName.replaceAll("-", "_"),
          createdAt,
          encryptionKeyRef: "local://evolution-seed-genome",
          provenanceManifestId: "PROV-EVOLUTION-SEED-GENOME",
          receiptId: "AR-" + seedId,
          schemaRef:
            "https://epistemic-foundry.local/schemas/" +
            schemaName +
            ".schema.json",
          validationResults: [{
            check: "canonical_seed_genome_schema",
            status: "PASS",
            details: hashBytes(bytes),
          }],
        }),
      });
    }
    const rawSupporting = readDataProperty(
      value,
      "researchSupportingArtifacts",
    );
    if (!Array.isArray(rawSupporting) || rawSupporting.length === 0) {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "paper-curation EvidencePack supporting artifacts are missing",
      );
    }
    const supportingIds = new Set();
    for (const rawArtifact of rawSupporting) {
      const artifact = exactKeys(
        rawArtifact,
        ["artifactId", "artifactType", "bytes", "contentHash", "schemaName"],
        "research supporting artifact",
        "EVOLUTION_RUN_INPUT_INVALID",
      );
      const artifactId = requireString(
        readDataProperty(artifact, "artifactId"),
        "research supporting artifact.artifactId",
        { max: 512, code: "EVOLUTION_RUN_INPUT_INVALID" },
      );
      const artifactType = requireString(
        readDataProperty(artifact, "artifactType"),
        "research supporting artifact.artifactType",
        { max: 128, code: "EVOLUTION_RUN_INPUT_INVALID" },
      );
      const bytes = boundedMaterialBuffer(
        readDataProperty(artifact, "bytes"),
        "research supporting artifact bytes",
      );
      const contentHash = requireHash(
        readDataProperty(artifact, "contentHash"),
        "research supporting artifact.contentHash",
        "EVOLUTION_RUN_INPUT_INVALID",
      );
      const schemaName = readDataProperty(artifact, "schemaName");
      if (
        supportingIds.has(artifactId) ||
        contentHash !== hashBytes(bytes) ||
        (schemaName !== null &&
          (typeof schemaName !== "string" || schemaName.length === 0))
      ) {
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "research supporting artifact does not re-derive",
        );
      }
      try {
        requirePlainRecord(JSON.parse(bytes.toString("utf8")));
      } catch {
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "research supporting artifact is not a JSON object",
        );
      }
      supportingIds.add(artifactId);
      stagePrequalificationMaterial({
        artifactId,
        dependencies,
        bytes,
        kind: "paper-curation-supporting-artifact:" + artifactType,
        metadata: qualificationArtifactMetadata({
          dependencies,
          artifactId,
          artifactType,
          createdAt,
          encryptionKeyRef: "local://paper-curation-supporting-artifact",
          provenanceManifestId:
            "PROV-PAPER-CURATION-SUPPORTING-ARTIFACT",
          receiptId: "AR-" + artifactId,
          schemaRef: schemaName === null
            ? null
            : "https://epistemic-foundry.local/schemas/" +
              schemaName +
              ".schema.json",
          validationResults: [{
            check: "paper_curation_supporting_artifact_binding",
            status: "PASS",
            details: contentHash,
          }],
        }),
      });
    }
  } else {
    for (const seedId of expectedSeedIds) {
      let bytes;
      let manifest;
      try {
        bytes = boundedMaterialBuffer(
          dependencies.artifactStore.readArtifact(seedId),
          "pre-stored seed genome " + seedId,
        );
        manifest = dependencies.artifactStore.readManifest(seedId);
      } catch (error) {
        if (error instanceof EvolutionRunQualificationWorkerError) throw error;
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "EvolutionRunSpec seed genome was not stored in D03 before qualification",
          {
            causeCode: dependencyCauseCode(error),
            seedId,
          },
          { cause: error },
        );
      }
      const seedContentHash = hashBytes(bytes);
      if (
        manifest?.artifact_id !== seedId ||
        manifest?.content_hash !== seedContentHash ||
        manifest?.byte_size !== bytes.byteLength
      ) {
        fail(
          "EVOLUTION_RUN_ARTIFACT_INVALID",
          "pre-stored seed genome manifest differs from its D03 artifact",
          { seedId },
        );
      }
      requireSeedGenomeIdentity({
        bytes,
        code: "EVOLUTION_RUN_INPUT_INVALID",
        label: "pre-stored seed genome",
        seedId,
      });
    }
  }
  return OBJECT_FREEZE({ rawDocumentSpecHash });
};

const requireQualificationIdentityMatchesRunSpec = ({
  parsedRunSpec,
  qualified,
  resolvedRefs,
}) => {
  let evaluatorReference;
  let holdoutReference;
  let identity;
  try {
    evaluatorReference = requirePlainRecord(
      readDataProperty(resolvedRefs, "evaluator_bundle"),
    );
    holdoutReference = requirePlainRecord(
      readDataProperty(resolvedRefs, "holdout_manifest"),
    );
    identity = {
      evaluatorBundleContentHash: requireHash(
        readDataProperty(evaluatorReference, "content_hash"),
        "EvolutionRunSpec.resolved_refs.evaluator_bundle.content_hash",
        "EVOLUTION_RUN_INPUT_INVALID",
      ),
      evaluatorBundleId: requireString(
        readDataProperty(parsedRunSpec, "evaluator_bundle_id"),
        "EvolutionRunSpec.evaluator_bundle_id",
        { code: "EVOLUTION_RUN_INPUT_INVALID" },
      ),
      evaluatorReferenceId: requireString(
        readDataProperty(evaluatorReference, "logical_id"),
        "EvolutionRunSpec.resolved_refs.evaluator_bundle.logical_id",
        { code: "EVOLUTION_RUN_INPUT_INVALID" },
      ),
      holdoutManifestContentHash: requireHash(
        readDataProperty(holdoutReference, "content_hash"),
        "EvolutionRunSpec.resolved_refs.holdout_manifest.content_hash",
        "EVOLUTION_RUN_INPUT_INVALID",
      ),
      holdoutManifestId: requireString(
        readDataProperty(parsedRunSpec, "holdout_manifest_id"),
        "EvolutionRunSpec.holdout_manifest_id",
        { code: "EVOLUTION_RUN_INPUT_INVALID" },
      ),
      holdoutReferenceId: requireString(
        readDataProperty(holdoutReference, "logical_id"),
        "EvolutionRunSpec.resolved_refs.holdout_manifest.logical_id",
        { code: "EVOLUTION_RUN_INPUT_INVALID" },
      ),
      runId: requireString(
        readDataProperty(parsedRunSpec, "evolution_run_id"),
        "EvolutionRunSpec.evolution_run_id",
        { code: "EVOLUTION_RUN_INPUT_INVALID" },
      ),
      specHash: requireHash(
        readDataProperty(parsedRunSpec, "spec_hash"),
        "EvolutionRunSpec.spec_hash",
        "EVOLUTION_RUN_INPUT_INVALID",
      ),
    };
  } catch (error) {
    if (error instanceof EvolutionRunQualificationWorkerError) throw error;
    fail(
      "EVOLUTION_RUN_INPUT_INVALID",
      "canonical EvolutionRunSpec does not expose its qualified identity",
      { causeCode: dependencyCauseCode(error) },
      { cause: error },
    );
  }
  if (
    identity.evaluatorBundleContentHash !==
      qualified.evaluatorBundleContentHash ||
    identity.evaluatorBundleId !== qualified.evaluatorBundleId ||
    identity.evaluatorReferenceId !== qualified.evaluatorBundleId ||
    identity.holdoutManifestContentHash !==
      qualified.holdoutManifestContentHash ||
    identity.holdoutManifestId !== qualified.holdoutManifestId ||
    identity.holdoutReferenceId !== qualified.holdoutManifestId ||
    identity.runId !== qualified.runId ||
    identity.specHash !== qualified.specHash
  ) {
    fail(
      "EVOLUTION_RUN_INPUT_INVALID",
      "qualification identity differs from the canonical EvolutionRunSpec",
    );
  }
};

const normalizeInvocation = (candidate, dependencies) => {
  const candidateKeys =
    candidate !== null && typeof candidate === "object"
      ? Reflect.ownKeys(candidate)
      : [];
  const hasResearch = candidateKeys.includes("researchSnapshotBytes");
  const hasResolvedRefArtifacts = candidateKeys.includes("resolvedRefArtifacts");
  const expectedInvocationKeys = hasResearch
    ? hasResolvedRefArtifacts
      ? INVOCATION_KEYS_WITH_RESEARCH_AND_RESOLVED_REFERENCES
      : INVOCATION_KEYS_WITH_RESEARCH
    : hasResolvedRefArtifacts
      ? INVOCATION_KEYS_WITH_RESOLVED_REFERENCES
      : INVOCATION_KEYS;
  const value = exactKeys(
    candidate,
    expectedInvocationKeys,
    "evolution run qualification invocation",
    "EVOLUTION_RUN_INPUT_INVALID",
  );
  const sourceBytes = boundedMaterialBuffer(
    dataProperty(
      value,
      "runSpecBytes",
      "invocation",
      "EVOLUTION_RUN_INPUT_INVALID",
    ),
    "runSpecBytes",
  );
  const evaluatorBundleBytes = boundedMaterialBuffer(
    dataProperty(
      value,
      "evaluatorBundleBytes",
      "invocation",
      "EVOLUTION_RUN_INPUT_INVALID",
    ),
    "evaluatorBundleBytes",
  );
  const holdoutManifestBytes = boundedMaterialBuffer(
    dataProperty(
      value,
      "holdoutManifestBytes",
      "invocation",
      "EVOLUTION_RUN_INPUT_INVALID",
    ),
    "holdoutManifestBytes",
  );
  const stagedPrerequisites = stagePrerequisitesBeforeQualification({
    dependencies,
    evaluatorBundleBytes,
    hasResearch,
    holdoutManifestBytes,
    sourceBytes,
    value,
  });
  const qualified = qualifyRunMaterials(
    dependencies,
    sourceBytes,
    evaluatorBundleBytes,
    holdoutManifestBytes,
  );
  const runSpecBytes = Buffer.from(qualified.canonicalBytes);
  if (runSpecBytes.byteLength > MAX_QUALIFICATION_MATERIAL_BYTES) {
    fail(
      "EVOLUTION_RUN_INPUT_INVALID",
      "canonical EvolutionRunSpec exceeds 8 MiB",
    );
  }
  const dryRun = dataProperty(
    value,
    "dryRun",
    "invocation",
    "EVOLUTION_RUN_INPUT_INVALID",
  );
  if (typeof dryRun !== "boolean") {
    fail("EVOLUTION_RUN_INPUT_INVALID", "dryRun must be a boolean");
  }
  let parsedRunSpec;
  let resolvedRefs;
  try {
    parsedRunSpec = requirePlainRecord(JSON.parse(runSpecBytes.toString("utf8")));
    resolvedRefs = requirePlainRecord(readDataProperty(parsedRunSpec, "resolved_refs"));
  } catch {
    fail(
      "EVOLUTION_RUN_INPUT_INVALID",
      "canonical EvolutionRunSpec resolved_refs cannot be reopened",
    );
  }
  if (qualified.specHash !== stagedPrerequisites.rawDocumentSpecHash) {
    fail(
      "EVOLUTION_RUN_INPUT_INVALID",
      "qualification changed the pre-staged EvolutionRunSpec dependency binding",
    );
  }
  requireQualificationIdentityMatchesRunSpec({
    parsedRunSpec,
    qualified,
    resolvedRefs,
  });
  let resolvedRefArtifacts = OBJECT_FREEZE([]);
  if (hasResolvedRefArtifacts) {
    const supplied = readDataProperty(
      value,
      "resolvedRefArtifacts",
      "invocation",
      "EVOLUTION_RUN_INPUT_INVALID",
    );
    if (!Array.isArray(supplied)) {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "resolvedRefArtifacts must be a list",
      );
    }
    const reservedReferenceNames = new Set([
      "corpus_evidence_snapshot",
      "evaluator_bundle",
      "holdout_manifest",
    ]);
    const seenReferenceNames = new Set();
    resolvedRefArtifacts = OBJECT_FREEZE(supplied.map((candidate) => {
      const artifact = exactKeys(
        candidate,
        ["bytes", "referenceName"],
        "resolved reference artifact",
        "EVOLUTION_RUN_INPUT_INVALID",
      );
      const referenceName = requireString(
        dataProperty(
          artifact,
          "referenceName",
          "resolved reference artifact",
          "EVOLUTION_RUN_INPUT_INVALID",
        ),
        "resolved reference artifact.referenceName",
        { max: 128, code: "EVOLUTION_RUN_INPUT_INVALID" },
      );
      if (
        reservedReferenceNames.has(referenceName) ||
        seenReferenceNames.has(referenceName)
      ) {
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "resolved reference artifact name is reserved or repeated",
        );
      }
      seenReferenceNames.add(referenceName);
      let reference;
      try {
        reference = requirePlainRecord(readDataProperty(resolvedRefs, referenceName));
      } catch {
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "resolved reference artifact is not declared by EvolutionRunSpec",
        );
      }
      const bytes = boundedMaterialBuffer(
        dataProperty(
          artifact,
          "bytes",
          "resolved reference artifact",
          "EVOLUTION_RUN_INPUT_INVALID",
        ),
        "resolved reference artifact bytes",
      );
      const contentHash = hashBytes(bytes);
      if (readDataProperty(reference, "content_hash") !== contentHash) {
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "resolved reference artifact differs from EvolutionRunSpec",
        );
      }
      const artifactId = requireString(
        readDataProperty(reference, "logical_id"),
        "EvolutionRunSpec.resolved_refs." + referenceName + ".logical_id",
        { max: 512, code: "EVOLUTION_RUN_INPUT_INVALID" },
      );
      return OBJECT_FREEZE({
        artifactId,
        bytes,
        contentHash,
        referenceName,
      });
    }));
    const expectedReferenceNames = Reflect.ownKeys(resolvedRefs)
      .filter((referenceName) => !reservedReferenceNames.has(referenceName))
      .sort();
    const suppliedReferenceNames = [...seenReferenceNames].sort();
    if (
      expectedReferenceNames.length !== suppliedReferenceNames.length ||
      expectedReferenceNames.some(
        (referenceName, index) =>
          referenceName !== suppliedReferenceNames[index],
      )
    ) {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "resolved reference artifacts do not exactly match EvolutionRunSpec.resolved_refs",
      );
    }
  }
  let researchSnapshot = null;
  let researchSeedArtifacts = OBJECT_FREEZE([]);
  let researchSupportingArtifacts = OBJECT_FREEZE([]);
  if (hasResearch) {
    const bytes = boundedMaterialBuffer(
      dataProperty(
        value,
        "researchSnapshotBytes",
        "invocation",
        "EVOLUTION_RUN_INPUT_INVALID",
      ),
      "researchSnapshotBytes",
    );
    let reference;
    try {
      reference = requirePlainRecord(
        readDataProperty(
          resolvedRefs,
          "corpus_evidence_snapshot",
        ),
      );
    } catch {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "canonical EvolutionRunSpec has no corpus evidence snapshot binding",
      );
    }
    const contentHash = hashBytes(bytes);
    const expectedHash = readDataProperty(reference, "content_hash");
    const artifactId = readDataProperty(reference, "logical_id");
    if (
      contentHash !== expectedHash ||
      typeof artifactId !== "string" ||
      artifactId.length === 0
    ) {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "research snapshot bytes differ from EvolutionRunSpec",
      );
    }
    let snapshotDocument;
    try {
      snapshotDocument = requirePlainRecord(JSON.parse(bytes.toString("utf8")));
    } catch {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "paper-curation research snapshot is not a JSON object",
      );
    }
    researchSnapshot = OBJECT_FREEZE({ artifactId, bytes, contentHash });
    const suppliedSeeds = readDataProperty(
      value,
      "researchSeedArtifacts",
      "invocation",
      "EVOLUTION_RUN_INPUT_INVALID",
    );
    if (!Array.isArray(suppliedSeeds) || suppliedSeeds.length === 0) {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "paper-curation setup requires canonical seed genomes",
      );
    }
    const expectedSeedIds = new Set(
      readDataProperty(parsedRunSpec, "seed_genome_ids"),
    );
    const allowedSeedSchemas = new Map([
      ["hypothesis-genome", "genome_id"],
      ["challenge-genome", "challenge_genome_id"],
      ["experiment-genome", "experiment_genome_id"],
    ]);
    researchSeedArtifacts = OBJECT_FREEZE(suppliedSeeds.map((candidate) => {
      const seed = requirePlainRecord(candidate);
      const seedKeys = Reflect.ownKeys(seed);
      const expectedKeys = ["artifactId", "bytes", "contentHash", "schemaName"];
      if (
        seedKeys.length !== expectedKeys.length ||
        seedKeys.some((key) => !expectedKeys.includes(key))
      ) {
        fail("EVOLUTION_RUN_INPUT_INVALID", "research seed artifact has an invalid shape");
      }
      const seedBytes = boundedMaterialBuffer(
        readDataProperty(seed, "bytes"),
        "research seed artifact bytes",
      );
      const seedId = readDataProperty(seed, "artifactId");
      const contentHash = readDataProperty(seed, "contentHash");
      const schemaName = readDataProperty(seed, "schemaName");
      let document;
      try {
        document = requirePlainRecord(JSON.parse(seedBytes.toString("utf8")));
      } catch {
        fail("EVOLUTION_RUN_INPUT_INVALID", "research seed genome is not JSON");
      }
      const identityField = allowedSeedSchemas.get(schemaName);
      if (
        typeof seedId !== "string" ||
        !expectedSeedIds.has(seedId) ||
        hashBytes(seedBytes) !== contentHash ||
        identityField === undefined ||
        readDataProperty(document, identityField) !== seedId
      ) {
        fail("EVOLUTION_RUN_INPUT_INVALID", "research seed differs from EvolutionRunSpec");
      }
      return OBJECT_FREEZE({
        artifactId: seedId,
        bytes: seedBytes,
        contentHash,
        schemaName,
      });
    }));
    if (
      researchSeedArtifacts.length !== expectedSeedIds.size ||
      researchSeedArtifacts.some(
        (seed, index) =>
          researchSeedArtifacts.findIndex(
            (candidate) => candidate.artifactId === seed.artifactId,
          ) !== index,
      )
    ) {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "research seeds do not exactly match EvolutionRunSpec.seed_genome_ids",
      );
    }
    const rawSupporting = readDataProperty(
      value,
      "researchSupportingArtifacts",
      "invocation",
      "EVOLUTION_RUN_INPUT_INVALID",
    );
    const snapshotSupporting = readDataProperty(
      snapshotDocument,
      "supporting_artifacts",
    );
    if (
      !Array.isArray(rawSupporting) ||
      !Array.isArray(snapshotSupporting) ||
      rawSupporting.length === 0 ||
      rawSupporting.length !== snapshotSupporting.length
    ) {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "EvidencePack supporting artifacts do not close over the snapshot",
      );
    }
    const identityByType = new Map([
      ["paper_curation_import_manifest", ["manifest_id", null]],
      ["paper_curation_import_search_plan", ["query_plan_id", null]],
      ["search_lane_receipt", ["receipt_id", "search-lane-receipt"]],
      [
        "search_completeness_certificate",
        ["certificate_id", "search-completeness-certificate"],
      ],
      ["bias_risk_register", ["register_id", "bias-risk-register"]],
      ["paper_curation_import_run", ["retrieval_run_id", null]],
    ]);
    const expectedById = new Map();
    for (const rawDescriptor of snapshotSupporting) {
      const descriptor = exactKeys(
        rawDescriptor,
        [
          "artifact_id",
          "artifact_type",
          "schema_name",
          "content_hash",
          "document",
        ],
        "snapshot supporting artifact",
        "EVOLUTION_RUN_INPUT_INVALID",
      );
      const descriptorId = requireString(
        readDataProperty(descriptor, "artifact_id"),
        "snapshot supporting artifact.artifact_id",
        { max: 512, code: "EVOLUTION_RUN_INPUT_INVALID" },
      );
      const descriptorType = requireString(
        readDataProperty(descriptor, "artifact_type"),
        "snapshot supporting artifact.artifact_type",
        { max: 128, code: "EVOLUTION_RUN_INPUT_INVALID" },
      );
      const descriptorHash = requireHash(
        readDataProperty(descriptor, "content_hash"),
        "snapshot supporting artifact.content_hash",
        "EVOLUTION_RUN_INPUT_INVALID",
      );
      const descriptorSchema = readDataProperty(descriptor, "schema_name");
      const document = requirePlainRecord(
        readDataProperty(descriptor, "document"),
      );
      const identity = identityByType.get(descriptorType);
      if (
        identity === undefined ||
        expectedById.has(descriptorId) ||
        descriptorSchema !== identity[1] ||
        readDataProperty(document, identity[0]) !== descriptorId ||
        hashJson(document) !== descriptorHash
      ) {
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "snapshot supporting artifact identity does not re-derive",
        );
      }
      expectedById.set(descriptorId, {
        artifactType: descriptorType,
        contentHash: descriptorHash,
        document,
        schemaName: descriptorSchema,
      });
    }
    const seenSupporting = new Set();
    researchSupportingArtifacts = OBJECT_FREEZE(rawSupporting.map((candidate) => {
      const artifact = exactKeys(
        candidate,
        ["artifactId", "artifactType", "bytes", "contentHash", "schemaName"],
        "research supporting artifact",
        "EVOLUTION_RUN_INPUT_INVALID",
      );
      const supportingBytes = boundedMaterialBuffer(
        readDataProperty(artifact, "bytes"),
        "research supporting artifact bytes",
      );
      const supportingId = readDataProperty(artifact, "artifactId");
      const supportingType = readDataProperty(artifact, "artifactType");
      const supportingHash = readDataProperty(artifact, "contentHash");
      const supportingSchema = readDataProperty(artifact, "schemaName");
      const expected = expectedById.get(supportingId);
      let document;
      try {
        document = requirePlainRecord(JSON.parse(supportingBytes.toString("utf8")));
      } catch {
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "research supporting artifact is not a JSON object",
        );
      }
      if (
        expected === undefined ||
        seenSupporting.has(supportingId) ||
        supportingType !== expected.artifactType ||
        supportingHash !== expected.contentHash ||
        supportingSchema !== expected.schemaName ||
        hashBytes(supportingBytes) !== supportingHash ||
        !sameCanonical(document, expected.document)
      ) {
        fail(
          "EVOLUTION_RUN_INPUT_INVALID",
          "research supporting artifact differs from the EvidencePack snapshot",
        );
      }
      seenSupporting.add(supportingId);
      return OBJECT_FREEZE({
        artifactId: supportingId,
        artifactType: supportingType,
        bytes: supportingBytes,
        contentHash: supportingHash,
        schemaName: supportingSchema,
      });
    }));
    if (seenSupporting.size !== expectedById.size) {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "research supporting artifact set is incomplete",
      );
    }
    const evidencePack = requirePlainRecord(
      readDataProperty(snapshotDocument, "evidence_pack"),
    );
    const laneReceiptIds = readDataProperty(
      evidencePack,
      "search_lane_receipt_ids",
    );
    if (!Array.isArray(laneReceiptIds) || laneReceiptIds.length === 0) {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "EvidencePack has no search-lane receipt bindings",
      );
    }
    const directIds = [
      readDataProperty(evidencePack, "retrieval_manifest_id"),
      readDataProperty(evidencePack, "retrieval_run_id"),
      readDataProperty(evidencePack, "bias_risk_register_id"),
      ...laneReceiptIds,
    ];
    const certificateHash = readDataProperty(
      evidencePack,
      "completeness_certificate_hash",
    );
    const certificateMatches = [...expectedById.values()].filter(
      (expected) =>
        expected.artifactType === "search_completeness_certificate" &&
        expected.document.certificate_hash === certificateHash,
    );
    const directTypesMatch =
      expectedById.get(directIds[0])?.artifactType ===
        "paper_curation_import_manifest" &&
      expectedById.get(directIds[1])?.artifactType ===
        "paper_curation_import_run" &&
      expectedById.get(directIds[2])?.artifactType === "bias_risk_register" &&
      laneReceiptIds.every(
        (receiptId) =>
          expectedById.get(receiptId)?.artifactType === "search_lane_receipt",
      );
    if (
      new Set(laneReceiptIds).size !== laneReceiptIds.length ||
      directIds.some(
        (directId) =>
          typeof directId !== "string" || !expectedById.has(directId),
      ) ||
      !directTypesMatch ||
      certificateMatches.length !== 1
    ) {
      fail(
        "EVOLUTION_RUN_INPUT_INVALID",
        "EvidencePack carries an unresolved supporting artifact reference",
      );
    }
  }
  return OBJECT_FREEZE({
    approvalRecordIds: requireUniqueStrings(
      dataProperty(
        value,
        "approvalRecordIds",
        "invocation",
        "EVOLUTION_RUN_INPUT_INVALID",
      ),
      "approvalRecordIds",
      "EVOLUTION_RUN_INPUT_INVALID",
    ),
    dryRun,
    evaluatorBundleBytes,
    holdoutManifestBytes,
    idempotencyKey: requireString(
      dataProperty(
        value,
        "idempotencyKey",
        "invocation",
        "EVOLUTION_RUN_INPUT_INVALID",
      ),
      "idempotencyKey",
      { max: 200, code: "EVOLUTION_RUN_INPUT_INVALID" },
    ),
    qualified,
    requestedAt: canonicalTimestamp(
      dataProperty(
        value,
        "requestedAt",
        "invocation",
        "EVOLUTION_RUN_INPUT_INVALID",
      ),
      "requestedAt",
      "EVOLUTION_RUN_INPUT_INVALID",
    ),
    runSpecBytes,
    resolvedRefArtifacts,
    researchSnapshot,
    researchSeedArtifacts,
    researchSupportingArtifacts,
    workspaceId: requireString(
      dataProperty(
        value,
        "workspaceId",
        "invocation",
        "EVOLUTION_RUN_INPUT_INVALID",
      ),
      "workspaceId",
      { max: 512, code: "EVOLUTION_RUN_INPUT_INVALID" },
    ),
  });
};

const qualificationRecordId = (runId, workspaceId) => {
  const recordDigest = hashJson({
    contract: IDENTITY_CONTRACT,
    evolution_run_id: runId,
    workspace_id: workspaceId,
  }).slice("sha256:".length);
  return "ERB-" + recordDigest;
};

export const evolutionRunQualificationResourceScope = (
  workspaceId,
  evolutionRunId,
  dryRun,
) => {
  const normalizedWorkspaceId = requireString(
    workspaceId,
    "workspaceId",
    { code: "EVOLUTION_RUN_INPUT_INVALID" },
  );
  const normalizedRunId = requireString(
    evolutionRunId,
    "evolutionRunId",
    { code: "EVOLUTION_RUN_INPUT_INVALID" },
  );
  if (typeof dryRun !== "boolean") {
    fail("EVOLUTION_RUN_INPUT_INVALID", "dryRun must be boolean");
  }
  return (
    (dryRun ? DRY_RUN_RESOURCE_SCOPE : RUN_RESOURCE_SCOPE) +
    ":" +
    qualificationRecordId(normalizedRunId, normalizedWorkspaceId)
  );
};

const identitiesFor = (invocation, contentHash) => {
  const recordId = qualificationRecordId(
    invocation.qualified.runId,
    invocation.workspaceId,
  );
  const effectDigest = hashJson({
    action_type: ACTION_TYPE,
    content_hash: contentHash,
    contract: IDENTITY_CONTRACT,
    dry_run: invocation.dryRun,
    idempotency_key: invocation.idempotencyKey,
    node_id: NODE_ID,
    record_id: recordId,
    spec_hash: invocation.qualified.specHash,
  }).slice("sha256:".length);
  const contentDigest = contentHash.slice("sha256:".length);
  return OBJECT_FREEZE({
    argumentsArtifactId: "ERS-" + contentDigest,
    argumentsReceiptId: "AR-ERS-" + contentDigest,
    attemptId: "EA-ERQ-" + effectDigest,
    dryReceiptId: "ER-ERQ-DRY-" + effectDigest,
    failureReceiptId: "ER-ERQ-FAILED-" + effectDigest,
    intentId: "AI-ERQ-" + effectDigest,
    leaseId: "CL-ERQ-" + effectDigest,
    leaseUseOperationId: "LU-ERQ-" + effectDigest,
    recordId,
    successReceiptId: "ER-ERQ-OK-" + effectDigest,
    unknownReceiptId: "ER-ERQ-UNKNOWN-" + effectDigest,
  });
};

const referencedMaterialIds = (kind, contentHash) => {
  const digest = contentHash.slice("sha256:".length);
  const prefix = kind === "evaluator" ? "EEB-" : "EHM-";
  return OBJECT_FREEZE({
    artifactId: prefix + digest,
    receiptId: "AR-" + prefix + digest,
  });
};

const validateStoredQualificationArtifact = ({
  artifactStore,
  artifactId,
  artifactType,
  contentHash,
  createdAt,
  encryptionKeyRef,
  expectedBytes,
  innerHash,
  innerHashCheck,
  logicalId,
  logicalIdCheck,
  provenanceManifestId,
  qualifiedBy,
  receiptId,
  schemaCheck,
  schemaRef,
  validationRows,
  resolved = undefined,
}) => {
  let resolution = resolved;
  if (resolution === undefined) {
    try {
      resolution = artifactStore.resolveReceipt(receiptId);
    } catch (error) {
      fail(
        "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE",
        "qualified evolution run material cannot be reopened through D03",
        { causeCode: dependencyCauseCode(error) },
        { cause: error },
      );
    }
  }
  const reopenedResolution = requirePlainRecord(
    resolution,
    "D03 qualified material resolution",
    {
      requiredKeys: ["bytes", "manifest", "receipt"],
      code: "EVOLUTION_RUN_ARTIFACT_INVALID",
    },
  );
  const bytes = readDataProperty(reopenedResolution, "bytes");
  const manifest = requirePlainRecord(
    readDataProperty(reopenedResolution, "manifest"),
    "D03 qualified material manifest",
    { code: "EVOLUTION_RUN_ARTIFACT_INVALID" },
  );
  const receipt = requirePlainRecord(
    readDataProperty(reopenedResolution, "receipt"),
    "D03 qualified material receipt",
    { code: "EVOLUTION_RUN_ARTIFACT_INVALID" },
  );
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    fail(
      "EVOLUTION_RUN_ARTIFACT_INVALID",
      "D03 did not return qualified material bytes",
    );
  }
  const reopened = Buffer.from(bytes);
  const stableCreatedAt = canonicalTimestamp(
    manifest?.created_at,
    artifactType + " manifest.created_at",
    "EVOLUTION_RUN_ARTIFACT_INVALID",
  );
  const storageUri =
    "artifact://sha256/" +
    contentHash.slice("sha256:".length);
  const expectedManifest = {
    artifact_id: artifactId,
    artifact_type: artifactType,
    byte_size: reopened.byteLength,
    confidentiality: "internal",
    content_hash: contentHash,
    created_at: stableCreatedAt,
    created_by: qualifiedBy,
    encryption: {
      at_rest: true,
      in_transit: true,
      key_ref: encryptionKeyRef,
    },
    input_artifact_ids: [],
    integrity_status: "verified",
    license: null,
    lineage_event_ids: [],
    media_type: "application/json",
    provenance_manifest_id: provenanceManifestId,
    retention_class: "project",
    storage_uri: storageUri,
  };
  let verifiedInnerHash = innerHash;
  if (innerHashCheck !== null && verifiedInnerHash === null) {
    const row = Array.isArray(receipt?.validation_results)
      ? receipt.validation_results.find(
          (candidate) => candidate?.check === innerHashCheck,
        )
      : undefined;
    verifiedInnerHash = requireHash(
      row?.details,
      innerHashCheck,
      "EVOLUTION_RUN_ARTIFACT_INVALID",
    );
  }
  const materialValidationRows = [
    ...validationRows,
    ...(schemaCheck === null
      ? []
      : [{ check: schemaCheck, status: "PASS", details: schemaRef }]),
    ...(innerHashCheck === null
      ? []
      : [{
          check: innerHashCheck,
          status: "PASS",
          details: verifiedInnerHash,
        }]),
    ...(logicalIdCheck === null
      ? []
      : [{ check: logicalIdCheck, status: "PASS", details: logicalId }]),
  ];
  const expectedValidationResults = [
    { check: "content_sha256", status: "PASS", details: contentHash },
    {
      check: "artifact_manifest_sha256",
      status: "PASS",
      details: hashJson(manifest),
    },
    ...materialValidationRows,
  ];
  const receiptMatches =
    receipt?.action_intent_id === null &&
    receipt?.artifact_id === artifactId &&
    receipt?.byte_size === reopened.byteLength &&
    receipt?.content_hash === contentHash &&
    receipt?.created_at === stableCreatedAt &&
    receipt?.created_by?.actor_id === qualifiedBy &&
    receipt?.created_by?.actor_type === "agent" &&
    receipt?.locator === storageUri &&
    receipt?.media_type === "application/json" &&
    receipt?.receipt_id === receiptId &&
    receipt?.schema_ref === schemaRef &&
    receipt?.receipt_hash === hashJson(withoutKey(receipt, "receipt_hash")) &&
    sameCanonical(receipt?.validation_results, expectedValidationResults);
  if (
    (expectedBytes !== null && !reopened.equals(expectedBytes)) ||
    hashBytes(reopened) !== contentHash ||
    (createdAt !== null && stableCreatedAt !== createdAt) ||
    !sameCanonical(manifest, expectedManifest) ||
    !receiptMatches
  ) {
    fail(
      "EVOLUTION_RUN_ARTIFACT_INVALID",
      "D03 qualified material binding changed",
    );
  }
  return OBJECT_FREEZE({ bytes: reopened });
};

const resolveQualificationMaterials = ({ artifactStore, materials }) => {
  const receiptIds = OBJECT_FREEZE(materials.map((material) => material.receiptId));
  let resolved;
  try {
    resolved = artifactStore.resolveReceipts(receiptIds);
  } catch (error) {
    const requestIndex = dependencyRequestIndex(error, materials.length);
    const material = materials[requestIndex];
    fail(
      "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE",
      "qualified evolution run material batch cannot be reopened through D03",
      {
        artifactId: material.artifactId,
        causeCode: dependencyCauseCode(error),
        receiptId: material.receiptId,
        requestIndex,
      },
      { cause: error },
    );
  }
  requireDenseArray(
    resolved,
    "D03 qualified material resolution batch",
    "EVOLUTION_RUN_ARTIFACT_INVALID",
  );
  if (resolved.length !== materials.length) {
    fail(
      "EVOLUTION_RUN_ARTIFACT_INVALID",
      "D03 returned the wrong qualified material resolution count",
    );
  }
  return resolved;
};

const dependencyDescriptorDetails = (descriptor) =>
  descriptor.kind === "reference"
    ? { referenceName: descriptor.referenceName }
    : { seedId: descriptor.seedId };

const validateRunSpecDependencyClosure = ({ artifactStore, runSpecBytes }) => {
  let parsedRunSpec;
  let resolvedRefs;
  let seedGenomeIds;
  try {
    parsedRunSpec = requirePlainRecord(
      JSON.parse(Buffer.from(runSpecBytes).toString("utf8")),
    );
    resolvedRefs = requirePlainRecord(
      readDataProperty(parsedRunSpec, "resolved_refs"),
    );
    seedGenomeIds = requireUniqueStrings(
      readDataProperty(parsedRunSpec, "seed_genome_ids"),
      "EvolutionRunSpec.seed_genome_ids",
      "EVOLUTION_RUN_ARTIFACT_INVALID",
    );
  } catch (error) {
    if (error instanceof EvolutionRunQualificationWorkerError) throw error;
    fail(
      "EVOLUTION_RUN_ARTIFACT_INVALID",
      "stored EvolutionRunSpec dependency closure is malformed",
      { causeCode: dependencyCauseCode(error) },
      { cause: error },
    );
  }

  const descriptors = [];
  const referenceNames = Reflect.ownKeys(resolvedRefs);
  for (const referenceName of referenceNames) {
    try {
      const reference = requirePlainRecord(
        readDataProperty(resolvedRefs, referenceName),
      );
      descriptors.push({
        artifactId: requireString(
          readDataProperty(reference, "logical_id"),
          "EvolutionRunSpec.resolved_refs." + referenceName + ".logical_id",
          { max: 512, code: "EVOLUTION_RUN_ARTIFACT_INVALID" },
        ),
        expectedContentHash: requireHash(
          readDataProperty(reference, "content_hash"),
          "EvolutionRunSpec.resolved_refs." + referenceName + ".content_hash",
          "EVOLUTION_RUN_ARTIFACT_INVALID",
        ),
        kind: "reference",
        referenceName,
      });
    } catch (error) {
      if (error instanceof EvolutionRunQualificationWorkerError) throw error;
      fail(
        "EVOLUTION_RUN_ARTIFACT_INVALID",
        "stored EvolutionRunSpec resolved reference is malformed",
        { causeCode: dependencyCauseCode(error), referenceName },
        { cause: error },
      );
    }
  }
  for (const seedId of seedGenomeIds) {
    descriptors.push({ artifactId: seedId, kind: "seed", seedId });
  }
  if (descriptors.length === 0) return;

  const artifactIds = OBJECT_FREEZE(
    descriptors.map((descriptor) => descriptor.artifactId),
  );
  let entries;
  try {
    entries = artifactStore.readArtifactEntries(artifactIds);
  } catch (error) {
    // Tree-wide failures carry no requestIndex. The former sequential reader
    // surfaced that same failure while reopening the first descriptor.
    const requestIndex = dependencyRequestIndex(error, descriptors.length);
    const descriptor = descriptors[requestIndex];
    fail(
      "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE",
      descriptor.kind === "reference"
        ? "stored EvolutionRunSpec resolved reference cannot be reopened"
        : "stored EvolutionRunSpec seed genome cannot be reopened",
      {
        causeCode: dependencyCauseCode(error),
        ...dependencyDescriptorDetails(descriptor),
      },
      { cause: error },
    );
  }
  requireDenseArray(
    entries,
    "D03 EvolutionRunSpec dependency entry batch",
    "EVOLUTION_RUN_ARTIFACT_INVALID",
  );
  if (entries.length !== descriptors.length) {
    fail(
      "EVOLUTION_RUN_ARTIFACT_INVALID",
      "D03 returned the wrong EvolutionRunSpec dependency count",
    );
  }

  for (let index = 0; index < descriptors.length; index += 1) {
    const descriptor = descriptors[index];
    let bytes;
    let manifest;
    try {
      const entry = requirePlainRecord(
        readDataProperty(entries, String(index)),
        "D03 EvolutionRunSpec dependency entry",
        {
          allowedKeys: ["bytes", "manifest"],
          requiredKeys: ["bytes", "manifest"],
          code: "EVOLUTION_RUN_ARTIFACT_INVALID",
        },
      );
      bytes = readDataProperty(entry, "bytes");
      manifest = requirePlainRecord(
        readDataProperty(entry, "manifest"),
        "D03 EvolutionRunSpec dependency manifest",
        { code: "EVOLUTION_RUN_ARTIFACT_INVALID" },
      );
    } catch (error) {
      fail(
        "EVOLUTION_RUN_ARTIFACT_INVALID",
        "D03 returned an invalid EvolutionRunSpec dependency entry",
        {
          causeCode: dependencyCauseCode(error),
          ...dependencyDescriptorDetails(descriptor),
        },
        { cause: error },
      );
    }
    if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
      fail(
        "EVOLUTION_RUN_ARTIFACT_INVALID",
        "D03 did not return EvolutionRunSpec dependency bytes",
        dependencyDescriptorDetails(descriptor),
      );
    }
    const reopened = Buffer.from(bytes);
    if (descriptor.kind === "reference") {
      if (
        hashBytes(reopened) !== descriptor.expectedContentHash ||
        manifest.artifact_id !== descriptor.artifactId ||
        manifest.content_hash !== descriptor.expectedContentHash ||
        manifest.byte_size !== reopened.byteLength
      ) {
        fail(
          "EVOLUTION_RUN_ARTIFACT_INVALID",
          "stored EvolutionRunSpec resolved reference changed",
          { referenceName: descriptor.referenceName },
        );
      }
      continue;
    }
    if (
      reopened.byteLength === 0 ||
      manifest.artifact_id !== descriptor.artifactId ||
      manifest.content_hash !== hashBytes(reopened)
    ) {
      fail(
        "EVOLUTION_RUN_ARTIFACT_INVALID",
        "stored EvolutionRunSpec seed genome changed",
        { seedId: descriptor.seedId },
      );
    }
    requireSeedGenomeIdentity({
      bytes: reopened,
      code: "EVOLUTION_RUN_ARTIFACT_INVALID",
      label: "stored EvolutionRunSpec seed genome",
      seedId: descriptor.seedId,
    });
  }
};

const validateStoredQualificationArtifacts = ({
  artifactStore,
  binding,
  evaluatorBundleHash = null,
  expectedEvaluatorBundleBytes = null,
  expectedHoldoutManifestBytes = null,
  expectedRunSpecBytes = null,
  holdoutManifestHash = null,
}) => {
  const evaluatorIds = referencedMaterialIds(
    "evaluator",
    binding.evaluator_bundle_content_hash,
  );
  const holdoutIds = referencedMaterialIds(
    "holdout",
    binding.holdout_manifest_content_hash,
  );
  const materials = [{
    artifactStore,
    artifactId: binding.run_spec_artifact_id,
    artifactType: RUN_SPEC_ARTIFACT_TYPE,
    contentHash: binding.run_spec_content_hash,
    createdAt: binding.run_spec_artifact_created_at,
    encryptionKeyRef: RUN_SPEC_ENCRYPTION_KEY_REF,
    expectedBytes: expectedRunSpecBytes,
    innerHash: null,
    innerHashCheck: null,
    logicalId: null,
    logicalIdCheck: null,
    provenanceManifestId: RUN_SPEC_PROVENANCE_ID,
    qualifiedBy: binding.qualified_by,
    receiptId: binding.run_spec_artifact_receipt_id,
    schemaCheck: null,
    schemaRef: RUN_SPEC_SCHEMA_REF,
    validationRows: [{
      check: "evolution_run_spec_rebuilt",
      status: "PASS",
      details: binding.spec_hash,
    }],
  }, {
    artifactStore,
    artifactId: evaluatorIds.artifactId,
    artifactType: EVALUATOR_BUNDLE_ARTIFACT_TYPE,
    contentHash: binding.evaluator_bundle_content_hash,
    createdAt: null,
    encryptionKeyRef: EVALUATOR_BUNDLE_ENCRYPTION_KEY_REF,
    expectedBytes: expectedEvaluatorBundleBytes,
    innerHash: evaluatorBundleHash,
    innerHashCheck: "evaluator_bundle_hash_verified",
    logicalId: binding.evaluator_bundle_id,
    logicalIdCheck: "evaluator_bundle_id_verified",
    provenanceManifestId: EVALUATOR_BUNDLE_PROVENANCE_ID,
    qualifiedBy: binding.qualified_by,
    receiptId: evaluatorIds.receiptId,
    schemaCheck: "evaluator_bundle_schema_verified",
    schemaRef: EVALUATOR_BUNDLE_SCHEMA_REF,
    validationRows: [],
  }, {
    artifactStore,
    artifactId: holdoutIds.artifactId,
    artifactType: HOLDOUT_MANIFEST_ARTIFACT_TYPE,
    contentHash: binding.holdout_manifest_content_hash,
    createdAt: null,
    encryptionKeyRef: HOLDOUT_MANIFEST_ENCRYPTION_KEY_REF,
    expectedBytes: expectedHoldoutManifestBytes,
    innerHash: holdoutManifestHash,
    innerHashCheck: "holdout_manifest_hash_verified",
    logicalId: binding.holdout_manifest_id,
    logicalIdCheck: "holdout_manifest_id_verified",
    provenanceManifestId: HOLDOUT_MANIFEST_PROVENANCE_ID,
    qualifiedBy: binding.qualified_by,
    receiptId: holdoutIds.receiptId,
    schemaCheck: "holdout_manifest_schema_verified",
    schemaRef: HOLDOUT_MANIFEST_SCHEMA_REF,
    validationRows: [],
  }];
  const resolutions = resolveQualificationMaterials({ artifactStore, materials });
  const runSpecMaterial = validateStoredQualificationArtifact({
    ...materials[0],
    resolved: readDataProperty(resolutions, "0"),
  });
  validateStoredQualificationArtifact({
    ...materials[1],
    resolved: readDataProperty(resolutions, "1"),
  });
  validateStoredQualificationArtifact({
    ...materials[2],
    resolved: readDataProperty(resolutions, "2"),
  });
  validateRunSpecDependencyClosure({
    artifactStore,
    runSpecBytes: runSpecMaterial.bytes,
  });
};

const validateStoredInvocationDependencyArtifacts = ({
  artifactStore,
  binding,
  invocation,
}) => {
  if (invocation.researchSnapshot === null) return;
  const snapshot = invocation.researchSnapshot;
  validateStoredQualificationArtifact({
    artifactStore,
    artifactId: snapshot.artifactId,
    artifactType: RESEARCH_SNAPSHOT_ARTIFACT_TYPE,
    contentHash: snapshot.contentHash,
    createdAt: null,
    encryptionKeyRef: RESEARCH_SNAPSHOT_ENCRYPTION_KEY_REF,
    expectedBytes: snapshot.bytes,
    innerHash: null,
    innerHashCheck: null,
    logicalId: null,
    logicalIdCheck: null,
    provenanceManifestId: RESEARCH_SNAPSHOT_PROVENANCE_ID,
    qualifiedBy: binding.qualified_by,
    receiptId: "AR-" + snapshot.artifactId,
    schemaCheck: null,
    schemaRef: null,
    validationRows: [{
      check: "paper_curation_evidence_v2_projection",
      status: "PASS",
      details: snapshot.contentHash,
    }],
  });
  for (const seed of invocation.researchSeedArtifacts) {
    const schemaRef =
      "https://epistemic-foundry.local/schemas/" +
      seed.schemaName +
      ".schema.json";
    validateStoredQualificationArtifact({
      artifactStore,
      artifactId: seed.artifactId,
      artifactType: seed.schemaName.replaceAll("-", "_"),
      contentHash: seed.contentHash,
      createdAt: null,
      encryptionKeyRef: "local://evolution-seed-genome",
      expectedBytes: seed.bytes,
      innerHash: null,
      innerHashCheck: null,
      logicalId: null,
      logicalIdCheck: null,
      provenanceManifestId: "PROV-EVOLUTION-SEED-GENOME",
      qualifiedBy: binding.qualified_by,
      receiptId: "AR-" + seed.artifactId,
      schemaCheck: null,
      schemaRef,
      validationRows: [{
        check: "canonical_seed_genome_schema",
        status: "PASS",
        details: seed.contentHash,
      }],
    });
  }
  for (const artifact of invocation.researchSupportingArtifacts) {
    const schemaRef = artifact.schemaName === null
      ? null
      : "https://epistemic-foundry.local/schemas/" +
        artifact.schemaName +
        ".schema.json";
    validateStoredQualificationArtifact({
      artifactStore,
      artifactId: artifact.artifactId,
      artifactType: artifact.artifactType,
      contentHash: artifact.contentHash,
      createdAt: null,
      encryptionKeyRef: "local://paper-curation-supporting-artifact",
      expectedBytes: artifact.bytes,
      innerHash: null,
      innerHashCheck: null,
      logicalId: null,
      logicalIdCheck: null,
      provenanceManifestId: "PROV-PAPER-CURATION-SUPPORTING-ARTIFACT",
      qualifiedBy: binding.qualified_by,
      receiptId: "AR-" + artifact.artifactId,
      schemaCheck: null,
      schemaRef,
      validationRows: [{
        check: "paper_curation_supporting_artifact_binding",
        status: "PASS",
        details: artifact.contentHash,
      }],
    });
  }
};

const sealQualificationBinding = ({
  dependencies,
  identities,
  invocation,
  contentHash,
  qualifiedAt,
  runSpecArtifactCreatedAt,
}) =>
  sealRecord({
    binding_contract: IDENTITY_CONTRACT,
    evolution_run_id: invocation.qualified.runId,
    spec_hash: invocation.qualified.specHash,
    run_spec_content_hash: contentHash,
    run_spec_artifact_id: identities.argumentsArtifactId,
    run_spec_artifact_receipt_id: identities.argumentsReceiptId,
    run_spec_artifact_created_at: runSpecArtifactCreatedAt,
    evaluator_bundle_content_hash:
      invocation.qualified.evaluatorBundleContentHash,
    evaluator_bundle_id: invocation.qualified.evaluatorBundleId,
    holdout_manifest_content_hash:
      invocation.qualified.holdoutManifestContentHash,
    holdout_manifest_id: invocation.qualified.holdoutManifestId,
    workspace_id: invocation.workspaceId,
    qualified_at: qualifiedAt,
    qualified_by: dependencies.runtime.workerPrincipalId,
  });

const qualificationArtifactMetadata = ({
  dependencies,
  artifactId,
  artifactType,
  createdAt,
  encryptionKeyRef,
  provenanceManifestId,
  receiptId,
  schemaRef,
  validationResults,
}) => ({
    artifact: {
      artifactId,
      artifactType,
      confidentiality: "internal",
      createdAt,
      createdBy: dependencies.runtime.workerPrincipalId,
      encryption: {
        atRest: true,
        inTransit: true,
        keyRef: encryptionKeyRef,
      },
      inputArtifactIds: [],
      license: null,
      lineageEventIds: [],
      mediaType: "application/json",
      provenanceManifestId,
      retentionClass: "project",
    },
    receipt: {
      actionIntentId: null,
      createdAt,
      createdBy: {
        actorId: dependencies.runtime.workerPrincipalId,
        actorType: "agent",
      },
      receiptId,
      schemaRef,
      validationResults,
    },
  });

const putQualificationArtifact = ({
  artifactId,
  artifactStore,
  bytes,
  label,
  metadata,
}) => {
  let writeError = null;
  try {
    artifactStore.putArtifact(bytes, metadata);
  } catch (error) {
    writeError = error;
  }
  let registeredBytes;
  let registeredManifest;
  let registeredReceipt;
  try {
    const resolved = artifactStore.resolveReceipt(metadata.receipt.receiptId);
    registeredBytes = resolved.bytes;
    registeredManifest = resolved.manifest;
    registeredReceipt = resolved.receipt;
  } catch (error) {
    const cause = writeError ?? error;
    fail(
      "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE",
      label + " could not be materialized through D03",
      { causeCode: dependencyCauseCode(cause) },
      { cause },
    );
  }
  const expectedContentHash = hashBytes(bytes);
  if (
    !Buffer.isBuffer(registeredBytes) ||
    !registeredBytes.equals(bytes) ||
    registeredManifest?.artifact_id !== artifactId ||
    registeredManifest?.content_hash !== expectedContentHash ||
    registeredManifest?.byte_size !== bytes.byteLength ||
    registeredReceipt?.receipt_id !== metadata.receipt.receiptId ||
    registeredReceipt?.artifact_id !== artifactId ||
    registeredReceipt?.content_hash !== expectedContentHash ||
    registeredReceipt?.byte_size !== bytes.byteLength
  ) {
    fail(
      "EVOLUTION_RUN_ARTIFACT_INVALID",
      label + " did not reopen as the exact bytes registered through D03",
    );
  }
  return registeredManifest;
};

const materializeQualificationArtifacts = ({
  dependencies,
  identities,
  invocation,
  contentHash,
  createdAt,
}) => {
  const proposedBinding = sealQualificationBinding({
    dependencies,
    identities,
    invocation,
    contentHash,
    qualifiedAt: createdAt,
    runSpecArtifactCreatedAt: createdAt,
  });
  const runSpecManifest = putQualificationArtifact({
    artifactId: proposedBinding.run_spec_artifact_id,
    artifactStore: dependencies.artifactStore,
    bytes: invocation.runSpecBytes,
    label: "EvolutionRunSpec",
    metadata: qualificationArtifactMetadata({
      dependencies,
      artifactId: proposedBinding.run_spec_artifact_id,
      artifactType: RUN_SPEC_ARTIFACT_TYPE,
      createdAt,
      encryptionKeyRef: RUN_SPEC_ENCRYPTION_KEY_REF,
      provenanceManifestId: RUN_SPEC_PROVENANCE_ID,
      receiptId: proposedBinding.run_spec_artifact_receipt_id,
      schemaRef: RUN_SPEC_SCHEMA_REF,
      validationResults: [{
        check: "evolution_run_spec_rebuilt",
        status: "PASS",
        details: proposedBinding.spec_hash,
      }],
    }),
  });
  const evaluatorIds = referencedMaterialIds(
    "evaluator",
    proposedBinding.evaluator_bundle_content_hash,
  );
  putQualificationArtifact({
    artifactId: evaluatorIds.artifactId,
    artifactStore: dependencies.artifactStore,
    bytes: invocation.evaluatorBundleBytes,
    label: "EvaluatorBundle",
    metadata: qualificationArtifactMetadata({
      dependencies,
      artifactId: evaluatorIds.artifactId,
      artifactType: EVALUATOR_BUNDLE_ARTIFACT_TYPE,
      createdAt,
      encryptionKeyRef: EVALUATOR_BUNDLE_ENCRYPTION_KEY_REF,
      provenanceManifestId: EVALUATOR_BUNDLE_PROVENANCE_ID,
      receiptId: evaluatorIds.receiptId,
      schemaRef: EVALUATOR_BUNDLE_SCHEMA_REF,
      validationResults: [
        {
          check: "evaluator_bundle_schema_verified",
          status: "PASS",
          details: EVALUATOR_BUNDLE_SCHEMA_REF,
        },
        {
          check: "evaluator_bundle_hash_verified",
          status: "PASS",
          details: invocation.qualified.evaluatorBundleHash,
        },
        {
          check: "evaluator_bundle_id_verified",
          status: "PASS",
          details: proposedBinding.evaluator_bundle_id,
        },
      ],
    }),
  });
  if (invocation.researchSnapshot !== null) {
    const snapshot = invocation.researchSnapshot;
    putQualificationArtifact({
      artifactId: snapshot.artifactId,
      artifactStore: dependencies.artifactStore,
      bytes: snapshot.bytes,
      label: "paper-curation research snapshot",
      metadata: qualificationArtifactMetadata({
        dependencies,
        artifactId: snapshot.artifactId,
        artifactType: RESEARCH_SNAPSHOT_ARTIFACT_TYPE,
        createdAt,
        encryptionKeyRef: RESEARCH_SNAPSHOT_ENCRYPTION_KEY_REF,
        provenanceManifestId: RESEARCH_SNAPSHOT_PROVENANCE_ID,
        receiptId: "AR-" + snapshot.artifactId,
        schemaRef: null,
        validationResults: [
          {
            check: "paper_curation_evidence_v2_projection",
            status: "PASS",
            details: snapshot.contentHash,
          },
        ],
      }),
    });
    for (const seed of invocation.researchSeedArtifacts) {
      putQualificationArtifact({
        artifactId: seed.artifactId,
        artifactStore: dependencies.artifactStore,
        bytes: seed.bytes,
        label: "research seed genome",
        metadata: qualificationArtifactMetadata({
          dependencies,
          artifactId: seed.artifactId,
          artifactType: seed.schemaName.replaceAll("-", "_"),
          createdAt,
          encryptionKeyRef: "local://evolution-seed-genome",
          provenanceManifestId: "PROV-EVOLUTION-SEED-GENOME",
          receiptId: "AR-" + seed.artifactId,
          schemaRef:
            "https://epistemic-foundry.local/schemas/" +
            seed.schemaName +
            ".schema.json",
          validationResults: [
            {
              check: "canonical_seed_genome_schema",
              status: "PASS",
              details: seed.contentHash,
            },
          ],
        }),
      });
    }
    for (const artifact of invocation.researchSupportingArtifacts) {
      putQualificationArtifact({
        artifactId: artifact.artifactId,
        artifactStore: dependencies.artifactStore,
        bytes: artifact.bytes,
        label: "paper-curation supporting artifact",
        metadata: qualificationArtifactMetadata({
          dependencies,
          artifactId: artifact.artifactId,
          artifactType: artifact.artifactType,
          createdAt,
          encryptionKeyRef: "local://paper-curation-supporting-artifact",
          provenanceManifestId:
            "PROV-PAPER-CURATION-SUPPORTING-ARTIFACT",
          receiptId: "AR-" + artifact.artifactId,
          schemaRef: artifact.schemaName === null
            ? null
            : "https://epistemic-foundry.local/schemas/" +
              artifact.schemaName +
              ".schema.json",
          validationResults: [
            {
              check: "paper_curation_supporting_artifact_binding",
              status: "PASS",
              details: artifact.contentHash,
            },
          ],
        }),
      });
    }
  }
  const holdoutIds = referencedMaterialIds(
    "holdout",
    proposedBinding.holdout_manifest_content_hash,
  );
  putQualificationArtifact({
    artifactId: holdoutIds.artifactId,
    artifactStore: dependencies.artifactStore,
    bytes: invocation.holdoutManifestBytes,
    label: "HoldoutManifest",
    metadata: qualificationArtifactMetadata({
      dependencies,
      artifactId: holdoutIds.artifactId,
      artifactType: HOLDOUT_MANIFEST_ARTIFACT_TYPE,
      createdAt,
      encryptionKeyRef: HOLDOUT_MANIFEST_ENCRYPTION_KEY_REF,
      provenanceManifestId: HOLDOUT_MANIFEST_PROVENANCE_ID,
      receiptId: holdoutIds.receiptId,
      schemaRef: HOLDOUT_MANIFEST_SCHEMA_REF,
      validationResults: [
        {
          check: "holdout_manifest_schema_verified",
          status: "PASS",
          details: HOLDOUT_MANIFEST_SCHEMA_REF,
        },
        {
          check: "holdout_manifest_hash_verified",
          status: "PASS",
          details: invocation.qualified.holdoutManifestHash,
        },
        {
          check: "holdout_manifest_id_verified",
          status: "PASS",
          details: proposedBinding.holdout_manifest_id,
        },
      ],
    }),
  });
  let parsedRunSpec;
  try {
    parsedRunSpec = requirePlainRecord(
      JSON.parse(invocation.runSpecBytes.toString("utf8")),
    );
    const refs = requirePlainRecord(readDataProperty(parsedRunSpec, "resolved_refs"));
    for (const referenceName of Reflect.ownKeys(refs)) {
      const reference = requirePlainRecord(readDataProperty(refs, referenceName));
      const expectedHash = readDataProperty(reference, "content_hash");
      const artifactId = readDataProperty(reference, "logical_id");
      const reopened = dependencies.artifactStore.readArtifact(artifactId);
      const manifest = dependencies.artifactStore.readManifest(artifactId);
      if (
        hashBytes(reopened) !== expectedHash ||
        manifest?.artifact_id !== artifactId ||
        manifest?.content_hash !== expectedHash ||
        manifest?.byte_size !== reopened.byteLength
      ) {
        fail(
          "EVOLUTION_RUN_ARTIFACT_INVALID",
          "resolved reference differs from its declared D03 registration",
        );
      }
    }
    for (const seedId of readDataProperty(parsedRunSpec, "seed_genome_ids")) {
      dependencies.artifactStore.readArtifact(seedId);
    }
  } catch (error) {
    if (error instanceof EvolutionRunQualificationWorkerError) throw error;
    const causeCode = dependencyCauseCode(error);
    fail(
      causeCode === "ARTIFACT_NOT_FOUND"
        ? "EVOLUTION_RUN_INPUT_INVALID"
        : "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE",
      "EvolutionRunSpec references are not all materialized in D03",
      { causeCode },
      { cause: error },
    );
  }
  const stableCreatedAt = canonicalTimestamp(
    runSpecManifest?.created_at,
    "EvolutionRunSpec manifest.created_at",
    "EVOLUTION_RUN_ARTIFACT_INVALID",
  );
  const binding = sealQualificationBinding({
    dependencies,
    identities,
    invocation,
    contentHash,
    qualifiedAt: createdAt,
    runSpecArtifactCreatedAt: stableCreatedAt,
  });
  validateStoredQualificationArtifacts({
    artifactStore: dependencies.artifactStore,
    binding,
    evaluatorBundleHash: invocation.qualified.evaluatorBundleHash,
    expectedEvaluatorBundleBytes: invocation.evaluatorBundleBytes,
    expectedHoldoutManifestBytes: invocation.holdoutManifestBytes,
    expectedRunSpecBytes: invocation.runSpecBytes,
    holdoutManifestHash: invocation.qualified.holdoutManifestHash,
  });
  validateStoredInvocationDependencyArtifacts({
    artifactStore: dependencies.artifactStore,
    binding,
    invocation,
  });
  return binding;
};

const normalizeBinding = (candidate, expected = undefined) => {
  const binding = detached(exactKeys(
    candidate,
    BINDING_KEYS,
    "evolution run qualification binding",
    "EVOLUTION_RUN_BINDING_INVALID",
  ));
  requireString(binding.evolution_run_id, "binding.evolution_run_id", {
    code: "EVOLUTION_RUN_BINDING_INVALID",
  });
  requireHash(
    binding.spec_hash,
    "binding.spec_hash",
    "EVOLUTION_RUN_BINDING_INVALID",
  );
  requireHash(
    binding.run_spec_content_hash,
    "binding.run_spec_content_hash",
    "EVOLUTION_RUN_BINDING_INVALID",
  );
  requireHash(
    binding.evaluator_bundle_content_hash,
    "binding.evaluator_bundle_content_hash",
    "EVOLUTION_RUN_BINDING_INVALID",
  );
  requireHash(
    binding.holdout_manifest_content_hash,
    "binding.holdout_manifest_content_hash",
    "EVOLUTION_RUN_BINDING_INVALID",
  );
  for (const key of [
    "run_spec_artifact_id",
    "run_spec_artifact_receipt_id",
    "qualified_by",
  ]) {
    requireString(binding[key], "binding." + key, {
      min: 3,
      max: 128,
      code: "EVOLUTION_RUN_BINDING_INVALID",
    });
  }
  for (const key of ["evaluator_bundle_id", "holdout_manifest_id"]) {
    requireString(binding[key], "binding." + key, {
      code: "EVOLUTION_RUN_BINDING_INVALID",
    });
  }
  for (const key of ["workspace_id"]) {
    requireString(binding[key], "binding." + key, {
      max: 512,
      code: "EVOLUTION_RUN_BINDING_INVALID",
    });
  }
  canonicalTimestamp(
    binding.qualified_at,
    "binding.qualified_at",
    "EVOLUTION_RUN_BINDING_INVALID",
  );
  canonicalTimestamp(
    binding.run_spec_artifact_created_at,
    "binding.run_spec_artifact_created_at",
    "EVOLUTION_RUN_BINDING_INVALID",
  );
  if (
    binding.binding_contract !== IDENTITY_CONTRACT ||
    binding.record_hash !== hashJson(withoutKey(binding, "record_hash")) ||
    (expected !== undefined && !sameCanonical(binding, expected))
  ) {
    fail(
      "EVOLUTION_RUN_BINDING_INVALID",
      "D01 evolution run qualification binding is invalid",
    );
  }
  return binding;
};

const bindingIdentity = (binding) => ({
  binding_contract: binding.binding_contract,
  evolution_run_id: binding.evolution_run_id,
  spec_hash: binding.spec_hash,
  run_spec_content_hash: binding.run_spec_content_hash,
  run_spec_artifact_id: binding.run_spec_artifact_id,
  run_spec_artifact_receipt_id: binding.run_spec_artifact_receipt_id,
  evaluator_bundle_content_hash: binding.evaluator_bundle_content_hash,
  evaluator_bundle_id: binding.evaluator_bundle_id,
  holdout_manifest_content_hash: binding.holdout_manifest_content_hash,
  holdout_manifest_id: binding.holdout_manifest_id,
  workspace_id: binding.workspace_id,
  qualified_by: binding.qualified_by,
});

export const createEvolutionRunQualificationReadPort = ({
  stateStore,
  artifactStore,
}) => {
  dependencyMethod(stateStore, "readRevisionedRecord", "stateStore");
  for (const method of [
    "readArtifactEntries",
    "resolveReceipts",
  ]) {
    dependencyMethod(artifactStore, method, "artifactStore");
  }
  return OBJECT_FREEZE({
    inspect(candidate) {
      const input = exactKeys(
        candidate,
        ["evolutionRunId", "workspaceId"],
        "evolution run qualification inspection",
        "EVOLUTION_RUN_INSPECTION_INVALID",
      );
      const evolutionRunId = requireString(
        readDataProperty(input, "evolutionRunId"),
        "evolutionRunId",
        { code: "EVOLUTION_RUN_INSPECTION_INVALID" },
      );
      const workspaceId = requireString(
        readDataProperty(input, "workspaceId"),
        "workspaceId",
        { max: 512, code: "EVOLUTION_RUN_INSPECTION_INVALID" },
      );
      const recordId = qualificationRecordId(evolutionRunId, workspaceId);
      const record = stateStore.readRevisionedRecord(
        EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
        recordId,
      );
      if (record === null) {
        fail(
          "EVOLUTION_RUN_BINDING_MISSING",
          "D01 has no immutable qualification binding for this run",
        );
      }
      if (
        record.recordType !==
          EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING ||
        record.recordId !== recordId ||
        record.revision !== 0
      ) {
        fail(
          "EVOLUTION_RUN_BINDING_INVALID",
          "D01 evolution run qualification storage identity is invalid",
        );
      }
      const binding = normalizeBinding(record.value);
      if (
        binding.evolution_run_id !== evolutionRunId ||
        binding.workspace_id !== workspaceId
      ) {
        fail(
          "EVOLUTION_RUN_BINDING_INVALID",
          "D01 evolution run qualification resolves another identity",
        );
      }
      validateStoredQualificationArtifacts({
        artifactStore,
        binding,
      });
      return detached(binding);
    },
  });
};

const expectedBindingIdentity = ({
  dependencies,
  identities,
  invocation,
  contentHash,
}) => ({
  binding_contract: IDENTITY_CONTRACT,
  evolution_run_id: invocation.qualified.runId,
  spec_hash: invocation.qualified.specHash,
  run_spec_content_hash: contentHash,
  run_spec_artifact_id: identities.argumentsArtifactId,
  run_spec_artifact_receipt_id: identities.argumentsReceiptId,
  evaluator_bundle_content_hash:
    invocation.qualified.evaluatorBundleContentHash,
  evaluator_bundle_id: invocation.qualified.evaluatorBundleId,
  holdout_manifest_content_hash:
    invocation.qualified.holdoutManifestContentHash,
  holdout_manifest_id: invocation.qualified.holdoutManifestId,
  workspace_id: invocation.workspaceId,
  qualified_by: dependencies.runtime.workerPrincipalId,
});

const resolveExistingQualificationBinding = ({
  dependencies,
  identities,
  invocation,
  contentHash,
  allowConflict = false,
}) => {
  const record = dependencies.stateStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    identities.recordId,
  );
  if (record === null) return null;
  if (
    record.recordType !==
      EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING ||
    record.recordId !== identities.recordId ||
    record.revision !== 0
  ) {
    fail(
      "EVOLUTION_RUN_BINDING_INVALID",
      "D01 returned an invalid qualification record identity",
    );
  }
  const binding = normalizeBinding(record.value);
  if (
    !sameCanonical(
      bindingIdentity(binding),
      expectedBindingIdentity({
        dependencies,
        identities,
        invocation,
        contentHash,
      }),
    )
  ) {
    validateStoredQualificationArtifacts({
      artifactStore: dependencies.artifactStore,
      binding,
    });
    if (allowConflict) {
      return null;
    }
    fail(
      "EVOLUTION_RUN_ALREADY_QUALIFIED",
      "evolution_run_id is already bound to another immutable qualification",
    );
  }
  validateStoredQualificationArtifacts({
    artifactStore: dependencies.artifactStore,
    binding,
    evaluatorBundleHash: invocation.qualified.evaluatorBundleHash,
    expectedEvaluatorBundleBytes: invocation.evaluatorBundleBytes,
    expectedHoldoutManifestBytes: invocation.holdoutManifestBytes,
    expectedRunSpecBytes: invocation.runSpecBytes,
    holdoutManifestHash: invocation.qualified.holdoutManifestHash,
  });
  validateStoredInvocationDependencyArtifacts({
    artifactStore: dependencies.artifactStore,
    binding,
    invocation,
  });
  return binding;
};

const preparationFromExistingRecord = (existing, recordId, binding) => {
  if (
    existing.recordType !==
      EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING ||
    existing.recordId !== recordId ||
    existing.revision !== 0
  ) {
    fail(
      "EVOLUTION_RUN_BINDING_INVALID",
      "D01 returned an invalid qualification record identity",
    );
  }
  const existingBinding = normalizeBinding(existing.value);
  if (
    !sameCanonical(
      bindingIdentity(existingBinding),
      bindingIdentity(binding),
    )
  ) {
    return detached({
      status: "CONFLICT",
      record_id: recordId,
      record_revision: existing.revision,
      binding: existingBinding,
    });
  }
  return detached({
    status: "EXISTING",
    record_id: recordId,
    record_revision: existing.revision,
    binding: existingBinding,
  });
};

const prepareQualificationBinding = (
  transactionStore,
  recordId,
  binding,
) => {
  const existing = transactionStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    recordId,
  );
  if (existing !== null) {
    return preparationFromExistingRecord(existing, recordId, binding);
  }
  const record = transactionStore.createRevisionedRecord({
    recordType: EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    recordId,
    value: binding,
  });
  return detached({
    status: "CREATED",
    record_id: recordId,
    record_revision: record.revision,
    binding,
  });
};

const normalizePreparation = (candidate, expected) => {
  const value = exactKeys(
    candidate,
    PREPARATION_KEYS,
    "evolution run qualification preparation",
    "EVOLUTION_RUN_PREPARATION_INVALID",
  );
  if (!["CREATED", "EXISTING", "CONFLICT"].includes(value.status)) {
    fail(
      "EVOLUTION_RUN_PREPARATION_INVALID",
      "qualification preparation status is invalid",
    );
  }
  if (
    value.record_id !== expected.identities.recordId ||
    value.record_revision !== 0
  ) {
    fail(
      "EVOLUTION_RUN_PREPARATION_INVALID",
      "qualification preparation changed its D01 identity",
    );
  }
  const binding = normalizeBinding(
    value.binding,
    value.status === "CREATED" ? expected.binding : undefined,
  );
  const sameIdentity = sameCanonical(
    bindingIdentity(binding),
    bindingIdentity(expected.binding),
  );
  if (value.status === "EXISTING" && !sameIdentity) {
    fail(
      "EVOLUTION_RUN_PREPARATION_INVALID",
      "existing qualification does not preserve immutable binding identity",
    );
  }
  if (
    value.status === "CONFLICT" &&
    sameIdentity
  ) {
    fail(
      "EVOLUTION_RUN_PREPARATION_INVALID",
      "qualification conflict does not identify a different binding",
    );
  }
  return detached({
    status: value.status,
    record_id: value.record_id,
    record_revision: value.record_revision,
    binding,
  });
};

const inspectCurrentQualificationPreparation = (dependencies, context) => {
  const existing = dependencies.stateStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    context.identities.recordId,
  );
  if (existing === null) return null;
  const preparation = normalizePreparation(
    preparationFromExistingRecord(
      existing,
      context.identities.recordId,
      context.binding,
    ),
    context,
  );
  validateStoredQualificationArtifacts({
    artifactStore: dependencies.artifactStore,
    binding: preparation.binding,
    evaluatorBundleHash:
      preparation.status === "EXISTING"
        ? context.invocation.qualified.evaluatorBundleHash
        : null,
    expectedEvaluatorBundleBytes:
      preparation.status === "EXISTING"
        ? context.invocation.evaluatorBundleBytes
        : null,
    expectedHoldoutManifestBytes:
      preparation.status === "EXISTING"
        ? context.invocation.holdoutManifestBytes
        : null,
    expectedRunSpecBytes:
      preparation.status === "EXISTING"
        ? context.invocation.runSpecBytes
        : null,
    holdoutManifestHash:
      preparation.status === "EXISTING"
        ? context.invocation.qualified.holdoutManifestHash
        : null,
  });
  if (preparation.status === "EXISTING") {
    validateStoredInvocationDependencyArtifacts({
      artifactStore: dependencies.artifactStore,
      binding: preparation.binding,
      invocation: context.invocation,
    });
  }
  return preparation;
};

const inspectQualifiedRun = (dependencies, expected) => {
  const record = dependencies.stateStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    expected.identities.recordId,
  );
  if (
    record === null ||
    record.recordType !==
      EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING ||
    record.recordId !== expected.identities.recordId ||
    record.revision !== 0
  ) {
    fail(
      "EVOLUTION_RUN_BINDING_MISSING",
      "D01 has no immutable qualification binding for this run",
    );
  }
  const binding = normalizeBinding(record.value);
  if (
    !sameCanonical(
      bindingIdentity(binding),
      bindingIdentity(expected.binding),
    )
  ) {
    fail(
      "EVOLUTION_RUN_BINDING_INVALID",
      "D01 qualification binding changed immutable identity",
    );
  }
  validateStoredQualificationArtifacts({
    artifactStore: dependencies.artifactStore,
    binding,
    evaluatorBundleHash: expected.invocation.qualified.evaluatorBundleHash,
    expectedEvaluatorBundleBytes: expected.invocation.evaluatorBundleBytes,
    expectedHoldoutManifestBytes: expected.invocation.holdoutManifestBytes,
    expectedRunSpecBytes: expected.invocation.runSpecBytes,
    holdoutManifestHash: expected.invocation.qualified.holdoutManifestHash,
  });
  validateStoredInvocationDependencyArtifacts({
    artifactStore: dependencies.artifactStore,
    binding,
    invocation: expected.invocation,
  });
  return OBJECT_FREEZE({
    binding,
    recordId: record.recordId,
    recordRevision: record.revision,
  });
};

const normalizeLeaseCommand = (candidate, expected) => {
  const value = exactKeys(
    candidate,
    [
      "lease_id",
      "run_id",
      "principal_id",
      "capabilities",
      "resource_scopes",
      "expires_at",
      "approval_ids",
    ],
    "evolution run lease command",
    "EVOLUTION_RUN_LEASE_COMMAND_INVALID",
  );
  const command = detached({
    lease_id: requireString(value.lease_id, "lease_id", {
      min: 3,
      max: 128,
      code: "EVOLUTION_RUN_LEASE_COMMAND_INVALID",
    }),
    run_id: requireString(value.run_id, "run_id", {
      code: "EVOLUTION_RUN_LEASE_COMMAND_INVALID",
    }),
    principal_id: requireString(value.principal_id, "principal_id", {
      min: 3,
      max: 128,
      code: "EVOLUTION_RUN_LEASE_COMMAND_INVALID",
    }),
    capabilities: requireUniqueStrings(
      value.capabilities,
      "capabilities",
      "EVOLUTION_RUN_LEASE_COMMAND_INVALID",
    ),
    resource_scopes: requireUniqueStrings(
      value.resource_scopes,
      "resource_scopes",
      "EVOLUTION_RUN_LEASE_COMMAND_INVALID",
    ),
    expires_at: canonicalTimestamp(
      value.expires_at,
      "expires_at",
      "EVOLUTION_RUN_LEASE_COMMAND_INVALID",
    ),
    approval_ids: requireUniqueStrings(
      value.approval_ids,
      "approval_ids",
      "EVOLUTION_RUN_LEASE_COMMAND_INVALID",
    ),
  });
  if (
    command.lease_id !== expected.leaseId ||
    command.run_id !== expected.runId ||
    command.principal_id !== expected.workerPrincipalId ||
    !sameCanonical(command.capabilities, REQUIRED_CAPABILITIES) ||
    !sameCanonical(command.resource_scopes, [
      evolutionRunQualificationResourceScope(
        expected.workspaceId,
        expected.runId,
        expected.dryRun,
      ),
    ]) ||
    !sameCanonical(command.approval_ids, expected.approvalRecordIds)
  ) {
    fail(
      "EVOLUTION_RUN_LEASE_COMMAND_INVALID",
      "lease command escaped the workflow-bound qualification request",
    );
  }
  return command;
};

const issueLease = (dependencies, context) => {
  let candidate;
  try {
    candidate = dependencies.runtime.leaseCommandFactory(detached(context));
  } catch (error) {
    fail(
      "EVOLUTION_RUN_LEASE_COMMAND_FAILED",
      "evolution run lease command factory failed",
      undefined,
      { cause: error },
    );
  }
  const command = normalizeLeaseCommand(candidate, context);
  let lease;
  try {
    lease = dependencies.authority.issueLease(
      dependencies.runtime.authorityPrincipalId,
      command,
    );
  } catch (error) {
    if (error?.code !== "CAPABILITY_EVENT_RECONCILIATION_REQUIRED") throw error;
    lease = dependencies.authority.issueLease(
      dependencies.runtime.authorityPrincipalId,
      command,
    );
  }
  if (
    lease?.lease_id !== command.lease_id ||
    lease?.principal_id !== command.principal_id ||
    lease?.revoked !== false ||
    !sameCanonical(lease?.capabilities, command.capabilities) ||
    !sameCanonical(lease?.resource_scopes, command.resource_scopes) ||
    !sameCanonical(lease?.approval_ids, command.approval_ids)
  ) {
    fail(
      "EVOLUTION_RUN_LEASE_INVALID",
      "E03 returned a lease outside the qualification request",
    );
  }
  requireHash(
    lease.lease_hash,
    "lease.lease_hash",
    "EVOLUTION_RUN_LEASE_INVALID",
  );
  return lease;
};

const ledgerContainsExactEvent = (ledger, expected) => {
  let events;
  try {
    events = ledger.readVerifiedEvents(expected.run_id);
  } catch (error) {
    fail(
      "EVOLUTION_RUN_LEDGER_INVALID",
      "E01 could not read qualification events",
      undefined,
      { cause: error },
    );
  }
  if (!Array.isArray(events)) {
    fail(
      "EVOLUTION_RUN_LEDGER_INVALID",
      "E01 readVerifiedEvents did not return an array",
    );
  }
  const event = events.find((entry) => entry.event_id === expected.event_id);
  if (event === undefined || expected.event_hash === null) return false;
  for (const key of [
    "event_id",
    "run_id",
    "event_type",
    "aggregate_type",
    "aggregate_id",
    "actor_id",
    "payload_artifact_id",
    "occurred_at",
    "schema_version",
    "event_hash",
  ]) {
    if (event[key] !== expected[key]) return false;
  }
  return true;
};

const normalizeLeaseUse = ({
  candidate,
  context,
  lease,
}) => {
  if (candidate === null) return null;
  const value = exactKeys(
    candidate,
    [
      "status",
      "operation_id",
      "request_hash",
      "lease_id",
      "fencing_token",
      "result",
      "lease_use_id",
      "lease_use_hash",
      "event_outbox_id",
      "event_publication_status",
      "event",
    ],
    "E03 lease-use inspection",
    "EVOLUTION_RUN_RECOVERY_INVALID",
  );
  const event = exactKeys(
    value.event,
    [
      "event_id",
      "run_id",
      "event_type",
      "aggregate_type",
      "aggregate_id",
      "actor_id",
      "payload_artifact_id",
      "occurred_at",
      "schema_version",
      "event_hash",
    ],
    "E03 lease-use event binding",
    "EVOLUTION_RUN_RECOVERY_INVALID",
  );
  if (
    value.status !== "COMMITTED" ||
    value.operation_id !== context.identities.leaseUseOperationId ||
    value.lease_id !== lease.lease_id ||
    value.fencing_token !== lease.fencing_token ||
    event.run_id !== context.intent.run_id ||
    event.event_type !== "capability.lease-use.committed" ||
    event.aggregate_type !== "capability_lease" ||
    event.aggregate_id !== lease.lease_id ||
    event.actor_id !== context.workerPrincipalId ||
    event.schema_version !== "4.0.0"
  ) {
    fail(
      "EVOLUTION_RUN_RECOVERY_INVALID",
      "E03 lease use identity changed",
    );
  }
  for (const key of ["request_hash", "lease_use_hash"]) {
    requireHash(
      value[key],
      "lease use." + key,
      "EVOLUTION_RUN_RECOVERY_INVALID",
    );
  }
  for (const key of ["lease_use_id", "event_outbox_id"]) {
    requireString(value[key], "lease use." + key, {
      code: "EVOLUTION_RUN_RECOVERY_INVALID",
    });
  }
  if (
    !new Set(["PUBLISHED", "PENDING_EVENT_RECONCILIATION"]).has(
      value.event_publication_status,
    ) ||
    (value.event_publication_status === "PUBLISHED") !==
      (event.event_hash !== null)
  ) {
    fail(
      "EVOLUTION_RUN_RECOVERY_INVALID",
      "E03 event publication state is invalid",
    );
  }
  requireString(event.event_id, "lease use event.event_id", {
    code: "EVOLUTION_RUN_RECOVERY_INVALID",
  });
  requireString(
    event.payload_artifact_id,
    "lease use event.payload_artifact_id",
    { code: "EVOLUTION_RUN_RECOVERY_INVALID" },
  );
  canonicalTimestamp(
    event.occurred_at,
    "lease use event.occurred_at",
    "EVOLUTION_RUN_RECOVERY_INVALID",
  );
  if (event.event_hash !== null) {
    requireHash(
      event.event_hash,
      "lease use event.event_hash",
      "EVOLUTION_RUN_RECOVERY_INVALID",
    );
  }
  const preparation = normalizePreparation(value.result, context);
  return OBJECT_FREEZE({ inspection: detached(value), preparation });
};

const ensurePublishedLeaseUse = ({
  dependencies,
  context,
  lease,
}) => {
  let normalized = normalizeLeaseUse({
    candidate: dependencies.authority.inspectLeaseUse(
      context.identities.leaseUseOperationId,
    ),
    context,
    lease,
  });
  if (normalized === null) return null;
  if (
    normalized.inspection.event_publication_status !== "PUBLISHED"
  ) {
    normalized = normalizeLeaseUse({
      candidate: dependencies.authority.reconcileLeaseUseEvent(
        context.identities.leaseUseOperationId,
      ),
      context,
      lease,
    });
  }
  if (
    normalized?.inspection.event_publication_status !== "PUBLISHED" ||
    !ledgerContainsExactEvent(
      dependencies.ledger,
      normalized.inspection.event,
    )
  ) {
    return null;
  }
  return normalized;
};

const effectResultFromPreparation = ({
  dependencies,
  context,
  preparation,
}) => {
  if (preparation.status === "CONFLICT") {
    validateStoredQualificationArtifacts({
      artifactStore: dependencies.artifactStore,
      binding: preparation.binding,
    });
    return OBJECT_FREEZE({
      conflict: true,
      binding: preparation.binding,
    });
  }
  return OBJECT_FREEZE({
    conflict: false,
    qualification: inspectQualifiedRun(dependencies, context),
  });
};

const executeQualificationEffect = ({
  dependencies,
  context,
  lease,
  setPrepared,
}) => {
  let committed;
  try {
    committed = dependencies.authority.commitWithLeaseDeferredEvent(
      {
        operation_id: context.identities.leaseUseOperationId,
        run_id: context.invocation.qualified.runId,
        lease,
        principal_id: context.workerPrincipalId,
        capability: COMMIT_CAPABILITY,
        resource_scopes: lease.resource_scopes,
      },
      (transactionStore) =>
        prepareQualificationBinding(
          transactionStore,
          context.identities.recordId,
          context.binding,
        ),
      [EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING],
    );
  } catch (error) {
    if (dependencyCauseCode(error) !== "STALE_FENCING_TOKEN") throw error;
    const preparation = inspectCurrentQualificationPreparation(
      dependencies,
      context,
    );
    if (preparation === null) throw error;
    setPrepared(detached({ ...preparation, operation_id: null }));
    return effectResultFromPreparation({
      dependencies,
      context,
      preparation,
    });
  }
  const preparation = normalizePreparation(committed.result, context);
  setPrepared(
    detached({
      ...preparation,
      operation_id: committed.operation_id,
    }),
  );
  const published = ensurePublishedLeaseUse({
    dependencies,
    context,
    lease,
  });
  if (published === null) {
    fail(
      "EVOLUTION_RUN_RESULT_INVALID",
      "E03 lease-use event is not durably present in E01",
    );
  }
  return effectResultFromPreparation({
    dependencies,
    context,
    preparation: published.preparation,
  });
};

const recoverQualificationEffect = ({
  dependencies,
  context,
  lease,
  outcome,
}) => {
  const published = ensurePublishedLeaseUse({
    dependencies,
    context,
    lease,
  });
  const preparation =
    published?.preparation ??
    inspectCurrentQualificationPreparation(dependencies, context);
  if (preparation === null) return null;
  const prepared = detached({
    ...preparation,
    operation_id: published?.inspection.operation_id ?? null,
  });
  if (
    outcome.receipt?.external_operation_id !== null &&
    outcome.receipt?.external_operation_id !== undefined &&
    outcome.receipt.external_operation_id !== prepared.operation_id
  ) {
    fail(
      "EVOLUTION_RUN_RECOVERY_INVALID",
      "UNKNOWN receipt belongs to another qualification operation",
    );
  }
  const effectResult = effectResultFromPreparation({
    dependencies,
    context,
    preparation,
  });
  return OBJECT_FREEZE({ prepared, effectResult });
};

const dryRunReceiptInput = ({ dependencies, context, outcome }) => ({
  receipt_id: context.identities.dryReceiptId,
  intent_id: context.intent.intent_id,
  run_id: context.intent.run_id,
  external_operation_id: DRY_RUN_OPERATION_ID,
  status: "NOT_EXECUTED",
  result_artifact_ids: [],
  error_artifact_ids: [],
  observed_state_hash: context.binding.record_hash,
  idempotency_key: context.invocation.idempotencyKey,
  started_at: context.attempt.started_at,
  finished_at: latestTimestamp(
    context.attempt.started_at,
    outcome.receipt?.finished_at ?? context.attempt.started_at,
    timestampFromClock(dependencies.clock),
  ),
  reconciliation_required: false,
});

const unknownReceiptInput = ({ dependencies, context, prepared }) => ({
  receipt_id: context.identities.unknownReceiptId,
  intent_id: context.intent.intent_id,
  run_id: context.intent.run_id,
  external_operation_id: prepared?.operation_id ?? null,
  status: "UNKNOWN",
  result_artifact_ids: [],
  error_artifact_ids: [],
  observed_state_hash:
    prepared?.binding?.record_hash ?? context.binding.record_hash,
  idempotency_key: context.invocation.idempotencyKey,
  started_at: context.attempt.started_at,
  finished_at: latestTimestamp(
    context.attempt.started_at,
    timestampFromClock(dependencies.clock),
  ),
  reconciliation_required: true,
});

const successReceiptInput = ({
  dependencies,
  context,
  outcome,
  prepared,
  effectResult,
}) => {
  const binding = effectResult.conflict
    ? effectResult.binding
    : effectResult.qualification.binding;
  return {
    receipt_id: effectResult.conflict
      ? context.identities.failureReceiptId
      : context.identities.successReceiptId,
    intent_id: context.intent.intent_id,
    run_id: context.intent.run_id,
    external_operation_id: prepared.operation_id,
    status: effectResult.conflict ? "FAILED" : "SUCCEEDED",
    result_artifact_ids: effectResult.conflict
      ? []
      : [binding.run_spec_artifact_id],
    error_artifact_ids: [],
    observed_state_hash: binding.record_hash,
    idempotency_key: context.invocation.idempotencyKey,
    started_at: context.attempt.started_at,
    finished_at: latestTimestamp(
      context.attempt.started_at,
      binding.qualified_at,
      outcome.receipt?.finished_at ?? context.attempt.started_at,
      timestampFromClock(dependencies.clock),
    ),
    reconciliation_required: false,
  };
};

const projectResult = ({ lease, operation, outcome }) => {
  const receipt = outcome.receipt;
  if (receipt === null || receipt === undefined) {
    fail(
      "EVOLUTION_RUN_RECEIPT_MISSING",
      "E02 outcome has no EffectReceipt",
    );
  }
  const status = receipt.status;
  return detached({
    evolution_run_id: operation.invocation.qualified.runId,
    spec_hash: operation.invocation.qualified.specHash,
    evaluator_bundle_content_hash:
      operation.invocation.qualified.evaluatorBundleContentHash,
    evaluator_bundle_id: operation.invocation.qualified.evaluatorBundleId,
    holdout_manifest_content_hash:
      operation.invocation.qualified.holdoutManifestContentHash,
    holdout_manifest_id: operation.invocation.qualified.holdoutManifestId,
    run_spec_artifact_id: operation.identities.argumentsArtifactId,
    run_spec_artifact_receipt_id: operation.identities.argumentsReceiptId,
    action_intent_id: outcome.intent.intent_id,
    capability_lease_id:
      lease === null ? operation.identities.leaseId : lease.lease_id,
    effect_receipt_id: receipt.receipt_id,
    dry_run: operation.invocation.dryRun,
    effect_status: status,
    committed: status === "UNKNOWN" ? null : status === "SUCCEEDED",
    reconciliation_required: status === "UNKNOWN",
  });
};

const normalizeDependencies = (options) => {
  const dependencyKeys = [
    "stateStore",
    "artifactStore",
    "ledger",
    "authority",
    "clock",
    "runtime",
  ];
  const value = exactKeys(
    options,
    dependencyKeys,
    "evolution run qualification worker options",
    "EVOLUTION_RUN_INVALID_DEPENDENCY",
  );
  const dependencies = Object.fromEntries(
    dependencyKeys.map((key) => [key, readDataProperty(value, key)]),
  );
  for (const method of [
    "transaction",
    "readRevisionedRecord",
    "createRevisionedRecord",
    "compareAndSwapRevision",
  ]) {
    dependencyMethod(dependencies.stateStore, method, "stateStore");
  }
  for (const method of [
    "putArtifact",
    "readObject",
    "readArtifact",
    "readArtifactEntries",
    "readManifest",
    "resolveReceipt",
    "resolveReceipts",
  ]) {
    dependencyMethod(dependencies.artifactStore, method, "artifactStore");
  }
  for (const method of ["append", "readVerifiedEvents"]) {
    dependencyMethod(dependencies.ledger, method, "ledger");
  }
  for (const method of [
    "issueLease",
    "commitWithLeaseDeferredEvent",
    "inspectLeaseUse",
    "reconcileLeaseUseEvent",
  ]) {
    dependencyMethod(dependencies.authority, method, "authority");
  }
  if (typeof dependencies.clock !== "function" || IS_PROXY(dependencies.clock)) {
    fail(
      "EVOLUTION_RUN_INVALID_DEPENDENCY",
      "clock must be a trusted synchronous function",
    );
  }
  let authorityIdentity;
  try {
    authorityIdentity = getCapabilityAuthorityDependencyIdentity(
      dependencies.authority,
    );
  } catch (error) {
    fail(
      "EVOLUTION_RUN_INVALID_DEPENDENCY",
      "authority must be a canonical Kernel port",
      { causeCode: dependencyCauseCode(error) },
      { cause: error },
    );
  }
  for (const key of ["stateStore", "artifactStore", "ledger", "clock"]) {
    if (authorityIdentity[key] !== dependencies[key]) {
      fail(
        "EVOLUTION_RUN_DEPENDENCY_IDENTITY_MISMATCH",
        "authority does not share the worker " + key,
      );
    }
  }
  const runtime = exactKeys(
    dependencies.runtime,
    [
      "authorityPrincipalId",
      "workerPrincipalId",
      "leaseCommandFactory",
      "qualifyRunMaterials",
    ],
    "evolution run qualification runtime config",
    "EVOLUTION_RUN_INVALID_DEPENDENCY",
  );
  const leaseCommandFactory = runtime.leaseCommandFactory;
  const qualifyRunMaterialsFunction = runtime.qualifyRunMaterials;
  if (
    typeof leaseCommandFactory !== "function" ||
    IS_PROXY(leaseCommandFactory) ||
    typeof qualifyRunMaterialsFunction !== "function" ||
    IS_PROXY(qualifyRunMaterialsFunction)
  ) {
    fail(
      "EVOLUTION_RUN_INVALID_DEPENDENCY",
      "runtime factories must be trusted synchronous functions",
    );
  }
  return OBJECT_FREEZE({
    ...dependencies,
    effects: createEffectCoordinator({
      stateStore: dependencies.stateStore,
      artifactStore: dependencies.artifactStore,
      ledger: dependencies.ledger,
    }),
    runtime: OBJECT_FREEZE({
      authorityPrincipalId: requireString(
        runtime.authorityPrincipalId,
        "runtime.authorityPrincipalId",
        { min: 3, max: 128, code: "EVOLUTION_RUN_INVALID_DEPENDENCY" },
      ),
      workerPrincipalId: requireString(
        runtime.workerPrincipalId,
        "runtime.workerPrincipalId",
        { min: 3, max: 128, code: "EVOLUTION_RUN_INVALID_DEPENDENCY" },
      ),
      leaseCommandFactory,
      qualifyRunMaterials: qualifyRunMaterialsFunction,
    }),
  });
};

const RECOVERY_EVIDENCE_FAILURE_CODES = new Set([
  "EVOLUTION_RUN_ARTIFACT_INVALID",
  "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE",
  "EVOLUTION_RUN_BINDING_INVALID",
  "EVOLUTION_RUN_BINDING_MISSING",
  "EVOLUTION_RUN_LEDGER_INVALID",
  "EVOLUTION_RUN_PREPARATION_INVALID",
  "EVOLUTION_RUN_RECOVERY_INVALID",
  "CAPABILITY_EVENT_RECONCILIATION_REQUIRED",
  "CAPABILITY_STATE_INTEGRITY_FAILED",
  "CAPABILITY_STATE_MISSING",
]);

const makeWorker = (dependencies) => {
  const orchestrator = createDurableMutationOrchestrator({
    behavior: OBJECT_FREEZE({
      existingDryRunAttemptInspectFallback: true,
      existingDryRunAttemptRequiresDefined: true,
      existingDryRunAttemptRequiresBoolean: true,
    }),
    effects: dependencies.effects,
    errors: OBJECT_FREEZE({
      effectInvalid: (message) =>
        fail("EVOLUTION_RUN_EFFECT_INVALID", message),
      recoveryInvalid: (message) =>
        fail("EVOLUTION_RUN_RECOVERY_INVALID", message),
      reconciliationRequired: (
        message,
        details = undefined,
        options = undefined,
      ) =>
        fail(
          "EVOLUTION_RUN_RECONCILIATION_REQUIRED",
          message,
          details,
          options,
        ),
    }),
    hooks: OBJECT_FREEZE({
      bindOperation: ({ preparedCandidate, priorEffect }) => {
        const { contentHash, identities, invocation } = preparedCandidate;
        const startedAt =
          priorEffect?.intent?.created_at ?? invocation.requestedAt;
        const existingBinding = resolveExistingQualificationBinding({
          dependencies,
          identities,
          invocation,
          contentHash,
          allowConflict: priorEffect !== null,
        });
        // E02 verifies every ActionIntent's arguments_artifact_id before it
        // records even a dry-run. D03 therefore owns the immutable qualified
        // input bytes; dry-run still stops before the D01 run binding/effect.
        const binding = existingBinding ?? materializeQualificationArtifacts({
          dependencies,
          identities,
          invocation,
          contentHash,
          createdAt: startedAt,
        });
        return OBJECT_FREEZE({
          attemptId: identities.attemptId,
          binding,
          dryRun: invocation.dryRun,
          identities,
          intentInput: {
            intent_id: identities.intentId,
            run_id: invocation.qualified.runId,
            node_id: NODE_ID,
            action_type: ACTION_TYPE,
            target_ref: invocation.qualified.runId,
            arguments_artifact_id: identities.argumentsArtifactId,
            arguments_hash: contentHash,
            idempotency_key: invocation.idempotencyKey,
            required_capabilities: REQUIRED_CAPABILITIES,
            approval_record_ids: invocation.approvalRecordIds,
            risk_class: ACTION_RISK_CLASS,
            created_at: startedAt,
          },
          invocation,
          startedAt,
        });
      },
      createContext: ({ attempt, intent, operation }) =>
        OBJECT_FREEZE({
          attempt,
          binding: operation.binding,
          identities: operation.identities,
          intent,
          invocation: operation.invocation,
          workerPrincipalId: dependencies.runtime.workerPrincipalId,
        }),
      dryRunReceiptInput: ({ context, outcome }) =>
        dryRunReceiptInput({ dependencies, context, outcome }),
      errorCode: dependencyCauseCode,
      executeEffect: ({ context, lease, setPrepared }) =>
        executeQualificationEffect({
          dependencies,
          context,
          lease,
          setPrepared,
        }),
      existingAttemptReconciliationError: () =>
        new EvolutionRunQualificationWorkerError(
          "EVOLUTION_RUN_EFFECT_RECONCILING",
          "an existing Attempt cannot qualify the run a second time",
        ),
      isRecoveryEvidenceFailure: (error) =>
        error !== null &&
        typeof error === "object" &&
        RECOVERY_EVIDENCE_FAILURE_CODES.has(error.code),
      issueLease: ({ operation }) =>
        issueLease(dependencies, {
          approvalRecordIds: operation.invocation.approvalRecordIds,
          dryRun: operation.invocation.dryRun,
          leaseId: operation.identities.leaseId,
          requestedAt: operation.startedAt,
          runId: operation.invocation.qualified.runId,
          runSpecArtifactId: operation.identities.argumentsArtifactId,
          workerPrincipalId: dependencies.runtime.workerPrincipalId,
          workspaceId: operation.invocation.workspaceId,
        }),
      prepareCandidate: (candidate) => {
        const invocation = normalizeInvocation(candidate, dependencies);
        const contentHash = hashBytes(invocation.runSpecBytes);
        const identities = identitiesFor(invocation, contentHash);
        return OBJECT_FREEZE({
          contentHash,
          identities,
          intentId: identities.intentId,
          invocation,
        });
      },
      projectResult,
      recoverEffect: ({ context, lease, outcome }) =>
        recoverQualificationEffect({
          dependencies,
          context,
          lease,
          outcome,
        }),
      sameRecord: sameCanonical,
      successReceiptInput: ({
        context,
        effectResult,
        outcome,
        prepared,
      }) =>
        successReceiptInput({
          dependencies,
          context,
          effectResult,
          outcome,
          prepared,
        }),
      unknownReceiptInput: ({ context, prepared }) =>
        unknownReceiptInput({ dependencies, context, prepared }),
    }),
    messages: OBJECT_FREEZE({
      dryRunReconciliationRequired:
        "dry-run EffectReceipt event publication remains unresolved",
      existingDryRunAttemptPermitsExecution:
        "existing dry-run Attempt unexpectedly permits execution",
      omittedExecutePermitted: "E02 omitted execute_permitted",
      recoveryIdentityChanged: "E02 recovery identity changed",
      recoveredReconciliationRequired:
        "recovered EffectReceipt event publication remains unresolved",
      storedDryRunAttemptChanged: "stored dry-run Attempt binding changed",
      storedIntentChanged:
        "stored E02 ActionIntent differs from this semantic replay",
      successfulReconciliationRequired:
        "successful EffectReceipt event publication remains unresolved",
      terminalReconciliationRequired:
        "terminal E02 records still require event reconciliation",
      unknownIntentStatus: "E02 returned an unknown intent status",
      unknownReceiptPersistenceFailed:
        "post-Attempt failure could not be bound to an UNKNOWN EffectReceipt",
    }),
  });
  return orchestrator;
};

export const createEvolutionRunQualificationWorker = (options) =>
  makeWorker(normalizeDependencies(options));
