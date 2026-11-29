import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openInstalledForgeDomainMutationRuntime } from "../../packages/foundry-kernel/src/forge/session/installed-forge-runtime.mjs";

const metadata = (artifactId) => ({
  artifact: {
    artifactId,
    artifactType: "installed-domain-batch-port-test",
    confidentiality: "internal",
    createdAt: "2026-09-01T00:00:00.000Z",
    createdBy: "SVC-INSTALLED-DOMAIN-BATCH-TEST",
    encryption: {
      atRest: true,
      inTransit: true,
      keyRef: "local://installed-domain-batch-test",
    },
    inputArtifactIds: [],
    license: null,
    lineageEventIds: [],
    mediaType: "application/json",
    provenanceManifestId: `PROV-${artifactId}`,
    retentionClass: "project",
  },
  receipt: {
    actionIntentId: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    createdBy: {
      actorId: "SVC-INSTALLED-DOMAIN-BATCH-TEST",
      actorType: "service",
    },
    receiptId: `AR-${artifactId}`,
    schemaRef: "https://epistemic-foundry.local/schemas/installed-domain-batch-port-test.schema.json",
    validationResults: [{
      check: "installed_domain_batch_port",
      status: "PASS",
      details: "fixture",
    }],
  },
});

test("installed domain artifact port exposes one D03 batch publication", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ef-installed-domain-batch-"));
  const runtime = openInstalledForgeDomainMutationRuntime({
    artifactRoot: join(root, "artifacts"),
    clock: () => "2026-09-01T00:00:00.000Z",
    databasePath: join(root, "state.sqlite3"),
  });
  t.after(() => {
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  });
  const entries = [
    { artifactId: "BATCH-PORT-A", value: { value: "a" } },
    { artifactId: "BATCH-PORT-B", value: { value: "b" } },
  ].map(({ artifactId, value }) => ({
    bytes: Buffer.from(JSON.stringify(value), "utf8"),
    metadata: metadata(artifactId),
  }));

  assert.equal(typeof runtime.artifactStore.putArtifacts, "function");
  const results = runtime.artifactStore.putArtifacts(entries);

  assert.deepEqual(
    results.map((entry) => entry.manifest.artifact_id),
    ["BATCH-PORT-A", "BATCH-PORT-B"],
  );
  assert.deepEqual(
    runtime.artifactStore.readArtifact("BATCH-PORT-A"),
    entries[0].bytes,
  );
  assert.deepEqual(
    runtime.artifactStore.readArtifact("BATCH-PORT-B"),
    entries[1].bytes,
  );
});
