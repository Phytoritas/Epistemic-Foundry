import { createHash } from "node:crypto";

export class StorePlanRuntimeError extends Error {
  constructor(code) {
    super(code === "PLAN_IDEMPOTENCY_CONFLICT"
      ? "plan idempotency key conflicts with stored content"
      : "plan compilation was rejected");
    this.name = "StorePlanRuntimeError";
    this.code = code;
  }
}

const sha256 = (value) =>
  createHash("sha256").update(value).digest("hex");

const canonicalJson = (value) => {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new StorePlanRuntimeError("PLAN_COMPILATION_REJECTED");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value === undefined || typeof value !== "object") {
    throw new StorePlanRuntimeError("PLAN_COMPILATION_REJECTED");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new StorePlanRuntimeError("PLAN_COMPILATION_REJECTED");
  }
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
};

const targetBinding = (validatedArguments) => {
  for (const key of ["insight_id", "subject_id", "target_id"]) {
    if (typeof validatedArguments[key] === "string") {
      return { field: key, value: validatedArguments[key] };
    }
  }
  throw new StorePlanRuntimeError("PLAN_COMPILATION_REJECTED");
};

const proposedArtifact = (validatedArguments) =>
  validatedArguments.proposal ?? validatedArguments.request;

const PLAN_IDENTITY_FIELDS = Object.freeze({
  "foundry.frame.compile": "insight_id",
  "foundry.search.plan": "query_plan_id",
  "foundry.parliament.plan": "plan_id",
  "foundry.validation.plan": "plan_id",
});
const PLAN_TARGET_FIELDS = Object.freeze({
  "foundry.frame.compile": "insight_id",
  "foundry.parliament.plan": null,
  "foundry.search.plan": "insight_id",
  "foundry.validation.plan": "target_id",
});
const PLAN_HASH_FIELDS = Object.freeze({
  "foundry.frame.compile": "registration_hash",
  "foundry.search.plan": "plan_hash",
  "foundry.parliament.plan": "plan_hash",
  "foundry.validation.plan": "preregistration_hash",
});

const compileArtifact = (toolName, proposal) => {
  const artifact = JSON.parse(canonicalJson(proposal));
  const hashField = PLAN_HASH_FIELDS[toolName];
  if (typeof hashField !== "string") {
    throw new StorePlanRuntimeError("PLAN_COMPILATION_REJECTED");
  }
  delete artifact[hashField];
  artifact[hashField] = `sha256:${sha256(
    Buffer.from(canonicalJson(artifact), "utf8"),
  )}`;
  return artifact;
};

const artifactIdentity = (toolName, artifact) => {
  const field = PLAN_IDENTITY_FIELDS[toolName];
  const value = field === undefined ? undefined : artifact[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new StorePlanRuntimeError("PLAN_COMPILATION_REJECTED");
  }
  return value;
};

export function createStorePlanRuntime({
  openPlanStore,
  validateDomainArtifact,
}) {
  if (typeof openPlanStore !== "function" || typeof validateDomainArtifact !== "function") {
    throw new TypeError("store plan runtime dependencies are invalid");
  }

  return Object.freeze({
    compile(context) {
      const { authentication, generatedAt, spec, validatedArguments } = context;
      const schemaRef = spec.annotations.dataSchemaRefs[0];
      const target = targetBinding(validatedArguments);
      const proposal = proposedArtifact(validatedArguments);
      let artifact;
      try {
        const compiled = compileArtifact(spec.name, proposal);
        artifact = validateDomainArtifact(
          schemaRef,
          Buffer.from(canonicalJson(compiled), "utf8"),
        );
      } catch (error) {
        // A refused plan and a validator that never ran are different facts.
        // This catch reported both as PLAN_COMPILATION_REJECTED, so a broken
        // interpreter told the operator their proposal was bad while the
        // actual fault was the install. The handler already answers a
        // success-shaped UNAVAILABLE result for a compiler that cannot
        // complete, so let the unavailability code through to reach it.
        if (error?.code === "DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE") throw error;
        throw new StorePlanRuntimeError("PLAN_COMPILATION_REJECTED");
      }
      const artifactTargetField = PLAN_TARGET_FIELDS[spec.name];
      if (
        artifactTargetField === undefined ||
        (artifactTargetField !== null &&
          artifact[artifactTargetField] !== target.value)
      ) {
        throw new StorePlanRuntimeError("PLAN_COMPILATION_REJECTED");
      }

      const bytes = Buffer.from(canonicalJson(artifact), "utf8");
      const key = sha256(
        `${validatedArguments.workspace_id}\0${spec.name}\0${validatedArguments.idempotency_key}`,
      );
      // The canonical plan identity is also the D03 artifact identity.  The
      // corresponding execute tool receives query_plan_id/plan_id, so using a
      // private idempotency-derived artifact ID here would make a compiled
      // plan impossible to resolve at execution time.
      const artifactId = artifactIdentity(spec.name, artifact);
      const receiptId = `AR-MCPPLAN-${key.slice(0, 48)}`;
      let opened = null;
      try {
        opened = openPlanStore(validatedArguments.workspace_id);
        const schemaName = schemaRef.slice(schemaRef.lastIndexOf("/") + 1);
        const storePlan = (createdAt) =>
          opened.runtime.artifactStore.putArtifact(bytes, {
            artifact: {
              artifactId,
              artifactType: schemaName.replace(/\.schema\.json$/u, ""),
              confidentiality: "internal",
              createdAt,
              createdBy: authentication.principal_id,
              encryption: {
                atRest: true,
                inTransit: true,
                keyRef: "local://epistemic-foundry/plugin-data",
              },
              inputArtifactIds: [target.value],
              license: null,
              lineageEventIds: [],
              mediaType: "application/json",
              provenanceManifestId: `PROV-MCPPLAN-${key.slice(0, 48)}`,
              retentionClass: "project",
            },
            receipt: {
              actionIntentId: null,
              createdAt,
              createdBy: {
                actorId: authentication.principal_id,
                actorType: authentication.principal_type,
              },
              receiptId,
              schemaRef,
              validationResults: [
                {
                  check: "canonical_plan_schema",
                  status: "PASS",
                  details: schemaRef,
                },
              ],
            },
          });
        let stored;
        try {
          // New plans dominate normal traffic. D03's write admission already
          // proves whether either stable ID exists, so a separate whole-tree
          // read would only duplicate that scan.
          stored = storePlan(generatedAt);
        } catch (error) {
          if (
            typeof error?.code !== "string" ||
            !["ARTIFACT_ID_CONFLICT", "ARTIFACT_RECEIPT_ID_CONFLICT"].includes(error.code)
          ) {
            throw error;
          }
          let priorManifest;
          let priorReceipt;
          try {
            priorManifest = opened.runtime.artifactStore.readManifest(artifactId);
            priorReceipt = opened.runtime.artifactStore.readReceipt(receiptId);
          } catch {
            throw new StorePlanRuntimeError("PLAN_IDEMPOTENCY_CONFLICT");
          }
          if (
            priorManifest.artifact_id !== artifactId ||
            priorReceipt.artifact_id !== artifactId ||
            priorReceipt.receipt_id !== receiptId ||
            priorManifest.content_hash !== `sha256:${sha256(bytes)}` ||
            priorReceipt.schema_ref !== schemaRef ||
            priorManifest.created_at !== priorReceipt.created_at
          ) {
            throw new StorePlanRuntimeError("PLAN_IDEMPOTENCY_CONFLICT");
          }
          stored = storePlan(priorManifest.created_at);
        }
        return {
          artifact,
          receipt: {
            artifact_id: stored.manifest.artifact_id,
            receipt_id: stored.receipt.receipt_id,
            sha256: stored.manifest.content_hash,
          },
        };
      } catch (error) {
        if (
          typeof error?.code === "string" &&
          ["ARTIFACT_ID_CONFLICT", "ARTIFACT_RECEIPT_ID_CONFLICT"].includes(error.code)
        ) {
          throw new StorePlanRuntimeError("PLAN_IDEMPOTENCY_CONFLICT");
        }
        if (error instanceof StorePlanRuntimeError) throw error;
        throw error;
      } finally {
        if (opened !== null) opened.close();
      }
    },
  });
}
