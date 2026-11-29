import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openInstalledForgeDomainMutationRuntime } from "../../packages/foundry-kernel/src/forge/session/installed-forge-runtime.mjs";
import { createStoreDomainMutationRuntime } from "../../plugins/epistemic-foundry/src/store-domain-mutation-runtime.mjs";

const SPEC = Object.freeze({
  annotations: Object.freeze({ capability: "mcp.write.search" }),
  inputSchema: Object.freeze({
    $id: "https://epistemic-foundry.local/contracts/mcp/t02/schemas/tools/search-execute.input.schema.json",
  }),
});

const context = (idempotencyKey, generatedAt) => ({
  auth: {
    principal_id: "SVC-PREPARING-CLEANUP-TEST",
    principal_type: "service",
    workspace_id: "paper-curation",
    capabilities: [],
  },
  generatedAt,
  requestId: `REQ-${idempotencyKey}`,
  validatedArguments: {
    workspace_id: "paper-curation",
    dry_run: true,
    expected_revision: null,
    idempotency_key: idempotencyKey,
    approval_record_ids: [],
    target_ref: "QPLAN-PREPARING-CLEANUP-TEST",
    arguments: {
      corpus_snapshot_hash: `sha256:${"a".repeat(64)}`,
      query_plan_id: "QPLAN-PREPARING-CLEANUP-TEST",
    },
  },
});

test("pre-PENDING failure releases the matching target fence", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ef-domain-preparing-cleanup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = join(root, "state.sqlite3");
  const artifactRoot = join(root, "artifacts");
  let batchAttempts = 0;
  const runtime = createStoreDomainMutationRuntime({
    executeOperation: async () => {
      throw new Error("dry-run must not execute the domain operation");
    },
    openDomainStore() {
      const opened = openInstalledForgeDomainMutationRuntime({
        artifactRoot,
        clock: () => "2026-09-01T00:00:00.000Z",
        databasePath,
      });
      return { runtime: opened, close: opened.close };
    },
    validateDomainArtifact(_schemaRef, bytes) {
      return JSON.parse(bytes.toString("utf8"));
    },
    validateDomainArtifacts(entries) {
      batchAttempts += 1;
      if (batchAttempts === 1) throw new Error("injected pre-PENDING failure");
      return entries.length;
    },
  });

  await assert.rejects(
    runtime.execute(
      "foundry.search.execute",
      context("preparing-cleanup-first", "2026-09-01T00:00:00.000Z"),
      SPEC,
    ),
    /injected pre-PENDING failure/u,
  );

  const retry = await runtime.execute(
    "foundry.search.execute",
    context("preparing-cleanup-second", "2026-09-01T00:00:01.000Z"),
    SPEC,
  );
  assert.equal(retry.mutation.effect_status, "NOT_EXECUTED");
  assert.equal(retry.mutation.reconciliation_required, false);
  assert.equal(batchAttempts, 2);
});
