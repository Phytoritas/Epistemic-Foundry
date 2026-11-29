import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createStorePlanRuntime } from "../../plugins/epistemic-foundry/src/store-plan-runtime.mjs";

const SCHEMA_REF =
  "https://epistemic-foundry.local/schemas/query-plan.schema.json";
const GENERATED_AT = "2026-09-01T00:00:00.000Z";

const context = (idempotencyKey = "new-plan-fast-path") => ({
  authentication: {
    principal_id: "SVC-STORE-PLAN-FAST-PATH",
    principal_type: "service",
  },
  generatedAt: GENERATED_AT,
  spec: {
    name: "foundry.search.plan",
    annotations: { dataSchemaRefs: [SCHEMA_REF] },
  },
  validatedArguments: {
    workspace_id: "paper-curation",
    idempotency_key: idempotencyKey,
    insight_id: "INSIGHT-STORE-PLAN-FAST-PATH",
    request: {
      query_plan_id: "QPLAN-STORE-PLAN-FAST-PATH",
      insight_id: "INSIGHT-STORE-PLAN-FAST-PATH",
      created_at: GENERATED_AT,
      plan_hash: `sha256:${"0".repeat(64)}`,
    },
  },
});

const contentHash = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

test("new plan publication relies on D03 admission without a pre-read", () => {
  let readCalls = 0;
  let putCalls = 0;
  let closeCalls = 0;
  const artifactStore = {
    putArtifact(bytes, metadata) {
      putCalls += 1;
      return {
        manifest: {
          artifact_id: metadata.artifact.artifactId,
          content_hash: contentHash(bytes),
        },
        receipt: { receipt_id: metadata.receipt.receiptId },
      };
    },
    readManifest() {
      readCalls += 1;
      throw new Error("new plan must not pre-read its absent identity");
    },
    readReceipt() {
      readCalls += 1;
      throw new Error("new plan must not pre-read its absent receipt");
    },
  };
  const runtime = createStorePlanRuntime({
    openPlanStore: () => ({
      runtime: { artifactStore },
      close() { closeCalls += 1; },
    }),
    validateDomainArtifact: (_schemaRef, bytes) =>
      JSON.parse(bytes.toString("utf8")),
  });

  const result = runtime.compile(context());

  assert.equal(result.artifact.query_plan_id, "QPLAN-STORE-PLAN-FAST-PATH");
  assert.equal(putCalls, 1);
  assert.equal(readCalls, 0);
  assert.equal(closeCalls, 1);
});

test("existing idempotent plan reads binding only after write conflict", () => {
  const priorCreatedAt = "2026-08-31T23:59:00.000Z";
  let firstBytes;
  let firstMetadata;
  let putCalls = 0;
  let manifestReads = 0;
  let receiptReads = 0;
  const conflict = new Error("existing artifact identity");
  conflict.code = "ARTIFACT_ID_CONFLICT";
  const artifactStore = {
    putArtifact(bytes, metadata) {
      putCalls += 1;
      if (putCalls === 1) {
        firstBytes = Buffer.from(bytes);
        firstMetadata = metadata;
        throw conflict;
      }
      assert.equal(metadata.artifact.createdAt, priorCreatedAt);
      assert.equal(metadata.receipt.createdAt, priorCreatedAt);
      return {
        manifest: {
          artifact_id: metadata.artifact.artifactId,
          content_hash: contentHash(bytes),
        },
        receipt: { receipt_id: metadata.receipt.receiptId },
      };
    },
    readManifest(artifactId) {
      manifestReads += 1;
      return {
        artifact_id: artifactId,
        content_hash: contentHash(firstBytes),
        created_at: priorCreatedAt,
      };
    },
    readReceipt(receiptId) {
      receiptReads += 1;
      return {
        artifact_id: firstMetadata.artifact.artifactId,
        receipt_id: receiptId,
        schema_ref: SCHEMA_REF,
        created_at: priorCreatedAt,
      };
    },
  };
  const runtime = createStorePlanRuntime({
    openPlanStore: () => ({ runtime: { artifactStore }, close() {} }),
    validateDomainArtifact: (_schemaRef, bytes) =>
      JSON.parse(bytes.toString("utf8")),
  });

  const result = runtime.compile(context("existing-plan-fast-path"));

  assert.equal(result.artifact.query_plan_id, "QPLAN-STORE-PLAN-FAST-PATH");
  assert.equal(putCalls, 2);
  assert.equal(manifestReads, 1);
  assert.equal(receiptReads, 1);
});
