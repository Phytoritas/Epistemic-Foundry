import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, readFileSync, rmSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import {
  openContentAddressedArtifactStore,
} from "../../packages/foundry-kernel/src/artifacts/content-addressed-artifact-store.mjs";
import {
  createCapabilityAuthority,
  sealCapabilityPolicy,
} from "../../packages/foundry-kernel/src/capabilities/capability-authority.mjs";
import {
  EVOLUTION_RUN_RECORD_TYPES,
  EvolutionRunQualificationWorkerError,
  createEvolutionRunQualificationReadPort,
  createEvolutionRunQualificationWorker,
  evolutionRunQualificationResourceScope,
} from "../../packages/foundry-kernel/src/integrations/evolution-promotion/index.mjs";
import {
  EFFECT_RECORD_TYPES,
} from "../../packages/foundry-kernel/src/effects/effect-coordinator.mjs";
import { createNoeticLedger } from "../../packages/foundry-kernel/src/ledger/noetic-ledger.mjs";
import {
  openSQLiteStateStore,
} from "../../packages/foundry-kernel/src/state/sqlite/sqlite-state-store.mjs";
import {
  hashBytes,
  hashJson,
  withoutKey,
} from "../../packages/foundry-kernel/src/forge/session/canonical-json.mjs";

const STARTED_AT = "2026-08-22T01:00:00.000Z";
const EXPIRES_AT = "2026-08-22T01:05:00.000Z";
const AUTHORITY_ID = "SVC-EVOLUTION-QUALIFICATION-AUTHORITY";
const WORKER_ID = "AG-EVOLUTION-QUALIFICATION-WORKER";
const WORKSPACE_ID = "WS-EVOLUTION-QUALIFICATION";
const SECOND_WORKSPACE_ID = "WS-EVOLUTION-QUALIFICATION-SECOND";
const QUALIFICATION_RECORD_CONTRACT =
  "EVOLUTION_RUN_QUALIFICATION_WORKER_V1";
const BASE_SAMPLE_SPEC = JSON.parse(
  readFileSync(
    new URL("../../examples/sample_evolution-run-spec.json", import.meta.url),
    "utf8",
  ),
);

function c03CanonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => c03CanonicalJson(entry)).join(",")}]`;
  }
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${c03CanonicalJson(value[key])}`)
    .join(",")}}`;
}

function resealSpec(spec) {
  const reduced = withoutKey(spec, "spec_hash");
  return {
    ...reduced,
    spec_hash: `sha256:${createHash("sha256")
      .update(c03CanonicalJson(reduced), "utf8")
      .digest("hex")}`,
  };
}

const SAMPLE_HOLDOUT = {
  holdout_id: BASE_SAMPLE_SPEC.holdout_manifest_id,
  evaluator_id: BASE_SAMPLE_SPEC.evaluator_bundle_id,
  manifest_hash: hashJson({
    holdout_id: BASE_SAMPLE_SPEC.holdout_manifest_id,
    evaluator_id: BASE_SAMPLE_SPEC.evaluator_bundle_id,
    fixture: "holdout qualification material",
  }),
  fixture: "holdout qualification material",
};
const SAMPLE_HOLDOUT_BYTES = Buffer.from(
  `${JSON.stringify(SAMPLE_HOLDOUT, null, 2)}\n`,
  "utf8",
);
const SAMPLE_EVALUATOR = {
  evaluator_id: BASE_SAMPLE_SPEC.evaluator_bundle_id,
  holdout_manifest_id: BASE_SAMPLE_SPEC.holdout_manifest_id,
  bundle_hash: hashJson({
    evaluator_id: BASE_SAMPLE_SPEC.evaluator_bundle_id,
    holdout_manifest_id: BASE_SAMPLE_SPEC.holdout_manifest_id,
    fixture: "evaluator qualification material",
  }),
  fixture: "evaluator qualification material",
};
const SAMPLE_EVALUATOR_BYTES = Buffer.from(
  `${JSON.stringify(SAMPLE_EVALUATOR, null, 2)}\n`,
  "utf8",
);
const SAMPLE_RESOLVED_REF_BYTES = Object.freeze(Object.fromEntries(
  Object.keys(BASE_SAMPLE_SPEC.resolved_refs)
    .filter((name) => !["evaluator_bundle", "holdout_manifest"].includes(name))
    .map((name) => [
      name,
      Buffer.from(c03CanonicalJson({ fixture_resolved_reference: name }), "utf8"),
    ]),
));
const SAMPLE_SEED_BYTES = Buffer.from(c03CanonicalJson({
  genome_id: BASE_SAMPLE_SPEC.seed_genome_ids[0],
}), "utf8");
const SAMPLE_SPEC = resealSpec({
  ...BASE_SAMPLE_SPEC,
  resolved_refs: Object.fromEntries(
    Object.entries(BASE_SAMPLE_SPEC.resolved_refs).map(([name, reference]) => [
      name,
      {
        ...reference,
        content_hash: name === "evaluator_bundle"
          ? hashBytes(SAMPLE_EVALUATOR_BYTES)
          : name === "holdout_manifest"
            ? hashBytes(SAMPLE_HOLDOUT_BYTES)
            : hashBytes(SAMPLE_RESOLVED_REF_BYTES[name]),
        logical_id: name === "evaluator_bundle"
          ? BASE_SAMPLE_SPEC.evaluator_bundle_id
          : name === "holdout_manifest"
            ? BASE_SAMPLE_SPEC.holdout_manifest_id
            : reference.logical_id,
      },
    ]),
  ),
});
const PREQUALIFICATION_SUPPLIED_RECEIPT_COUNT = 2;

const preloadedArtifactMetadata = ({ artifactId, artifactType }) => ({
  artifact: {
    artifactId,
    artifactType,
    confidentiality: "internal",
    createdAt: STARTED_AT,
    createdBy: WORKER_ID,
    encryption: {
      atRest: true,
      inTransit: true,
      keyRef: "local://evolution-qualification-fixture",
    },
    inputArtifactIds: [],
    license: null,
    lineageEventIds: [],
    mediaType: "application/json",
    provenanceManifestId: "PROV-EVOLUTION-QUALIFICATION-FIXTURE",
    retentionClass: "project",
  },
  receipt: {
    actionIntentId: null,
    createdAt: STARTED_AT,
    createdBy: {
      actorId: WORKER_ID,
      actorType: "agent",
    },
    receiptId: `AR-${artifactId}`,
    schemaRef: null,
    validationResults: [],
  },
});

const preloadRunDependencies = (artifactStore) => {
  for (const [name, bytes] of Object.entries(SAMPLE_RESOLVED_REF_BYTES)) {
    artifactStore.putArtifact(bytes, preloadedArtifactMetadata({
      artifactId: SAMPLE_SPEC.resolved_refs[name].logical_id,
      artifactType: "fixture_evolution_resolved_reference",
    }));
  }
  artifactStore.putArtifact(
    SAMPLE_SEED_BYTES,
    preloadedArtifactMetadata({
      artifactId: SAMPLE_SPEC.seed_genome_ids[0],
      artifactType: "fixture_hypothesis_genome",
    }),
  );
  return artifactStore.enumerateReceipts().length;
};

let preloadedFixture = null;

const getPreloadedFixture = () => {
  if (preloadedFixture !== null) return preloadedFixture;
  const root = mkdtempSync(join(tmpdir(), "ef-evolution-qualification-base-"));
  const artifactRoot = join(root, "artifacts");
  let artifactStore = null;
  let preloadedReceiptCount;
  let preloadError = null;
  try {
    artifactStore = openContentAddressedArtifactStore(artifactRoot);
    preloadedReceiptCount = preloadRunDependencies(artifactStore);
  } catch (error) {
    preloadError = error;
  } finally {
    artifactStore?.close();
  }
  if (preloadError !== null) {
    rmSync(root, { recursive: true, force: true });
    throw preloadError;
  }
  preloadedFixture = Object.freeze({
    artifactRoot,
    preloadedReceiptCount,
    root,
  });
  return preloadedFixture;
};

after(() => {
  if (preloadedFixture !== null) {
    rmSync(preloadedFixture.root, { recursive: true, force: true });
    preloadedFixture = null;
  }
});

const defaultResourceScopes = () => [
  evolutionRunQualificationResourceScope(
    WORKSPACE_ID,
    SAMPLE_SPEC.evolution_run_id,
    false,
  ),
  evolutionRunQualificationResourceScope(
    WORKSPACE_ID,
    SAMPLE_SPEC.evolution_run_id,
    true,
  ),
  evolutionRunQualificationResourceScope(
    SECOND_WORKSPACE_ID,
    SAMPLE_SPEC.evolution_run_id,
    false,
  ),
];

const policyInput = (additionalResourceScopes = []) => ({
  policy_hash: hashJson({ policy: "evolution-run-qualification-test" }),
  principals: [
    {
      principal_id: AUTHORITY_ID,
      principal_type: "service",
      identity_class: "service",
      capabilities: ["capability:issue"],
      resource_scopes: [],
      authority_role: null,
      approval_types: [],
    },
    {
      principal_id: WORKER_ID,
      principal_type: "agent",
      identity_class: "agent",
      capabilities: ["artifact_read", "artifact_write"],
      resource_scopes: [
        ...defaultResourceScopes(),
        ...additionalResourceScopes,
      ].sort(),
      authority_role: null,
      approval_types: [],
    },
  ],
  subjects: [],
  approval_rules: [],
  capability_rules: [
    { capability: "capability:issue", required_approval_type: null },
    { capability: "artifact_read", required_approval_type: null },
    { capability: "artifact_write", required_approval_type: null },
  ],
});

const recordIdFor = (runId, workspaceId = WORKSPACE_ID) =>
  `ERB-${hashJson({
    contract: QUALIFICATION_RECORD_CONTRACT,
    evolution_run_id: runId,
    workspace_id: workspaceId,
  }).slice("sha256:".length)}`;

const referencedRegistrationIds = (kind, contentHash) => {
  const prefix = kind === "evaluator" ? "EEB-" : "EHM-";
  const digest = contentHash.slice("sha256:".length);
  return {
    artifactId: prefix + digest,
    receiptId: "AR-" + prefix + digest,
  };
};

const requestFor = (
  runSpec,
  {
    dryRun = false,
    idempotencyKey = "evolution-setup-test-1",
    requestedAt = STARTED_AT,
    workspaceId = WORKSPACE_ID,
    evaluatorBundleBytes = SAMPLE_EVALUATOR_BYTES,
    holdoutManifestBytes = SAMPLE_HOLDOUT_BYTES,
  } = {},
) => ({
  approvalRecordIds: Object.freeze([]),
  dryRun,
  evaluatorBundleBytes: Buffer.from(evaluatorBundleBytes),
  holdoutManifestBytes: Buffer.from(holdoutManifestBytes),
  idempotencyKey,
  requestedAt,
  runSpecBytes: Buffer.from(c03CanonicalJson(runSpec), "utf8"),
  workspaceId,
});

const qualificationFor = (
  runSpecBytes,
  evaluatorBundleBytes,
  holdoutManifestBytes,
) => {
  const canonicalBytes = Buffer.from(runSpecBytes);
  const spec = JSON.parse(canonicalBytes.toString("utf8"));
  const evaluator = JSON.parse(evaluatorBundleBytes.toString("utf8"));
  const holdout = JSON.parse(holdoutManifestBytes.toString("utf8"));
  return {
    canonicalBytes,
    evaluatorBundleHash: evaluator.bundle_hash,
    holdoutManifestHash: holdout.manifest_hash,
    identity: {
      evaluator_bundle_content_hash:
        spec.resolved_refs.evaluator_bundle.content_hash,
      evaluator_bundle_id: spec.evaluator_bundle_id,
      evolution_run_id: spec.evolution_run_id,
      holdout_manifest_content_hash:
        spec.resolved_refs.holdout_manifest.content_hash,
      holdout_manifest_id: spec.holdout_manifest_id,
      spec_hash: spec.spec_hash,
    },
  };
};

function createFixture(
  t,
  { additionalResourceScopes = [], qualifyRunMaterials } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "ef-evolution-qualification-"));
  const baseline = getPreloadedFixture();
  cpSync(baseline.artifactRoot, join(root, "artifacts"), { recursive: true });
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite3"));
  const artifactStore = openContentAddressedArtifactStore(
    join(root, "artifacts"),
  );
  const preloadedReceiptCount = baseline.preloadedReceiptCount;
  let beforeRunSpecPut = null;
  let failingArtifactType = null;
  const durablePutArtifact = artifactStore.putArtifact.bind(artifactStore);
  Object.defineProperty(artifactStore, "putArtifact", {
    value(bytes, metadata) {
      if (metadata?.artifact?.artifactType === failingArtifactType) {
        failingArtifactType = null;
        const error = new Error("synthetic qualification material write failure");
        error.code = "SYNTHETIC_MATERIAL_WRITE_FAILURE";
        throw error;
      }
      if (
        beforeRunSpecPut !== null &&
        metadata?.artifact?.artifactType === "evolution_run_spec"
      ) {
        const callback = beforeRunSpecPut;
        beforeRunSpecPut = null;
        callback({ bytes, metadata, putArtifact: durablePutArtifact });
      }
      return durablePutArtifact(bytes, metadata);
    },
  });
  const durableLedger = createNoeticLedger({ stateStore, artifactStore });
  let interruptLeaseUsePublication = false;
  const ledger = {
    append(input) {
      if (
        interruptLeaseUsePublication &&
        input.event_type === "capability.lease-use.committed"
      ) {
        interruptLeaseUsePublication = false;
        const error = new Error("synthetic lease-use publication interruption");
        error.code = "SYNTHETIC_LEASE_USE_PUBLICATION_INTERRUPTION";
        throw error;
      }
      return durableLedger.append(input);
    },
    readEvents: durableLedger.readEvents.bind(durableLedger),
    readEventsFrom: durableLedger.readEventsFrom.bind(durableLedger),
    readVerifiedEvents: durableLedger.readVerifiedEvents.bind(durableLedger),
    verifyEventPayloads: durableLedger.verifyEventPayloads.bind(durableLedger),
    verifyRun: durableLedger.verifyRun.bind(durableLedger),
  };
  let currentTime = STARTED_AT;
  let beforeLeaseCommand = null;
  const clock = () => currentTime;
  const authority = createCapabilityAuthority({
    stateStore,
    artifactStore,
    ledger,
    policy: sealCapabilityPolicy(policyInput(additionalResourceScopes)),
    clock,
  });
  let afterLeaseIssued = null;
  const durableIssueLease = authority.issueLease.bind(authority);
  Object.defineProperty(authority, "issueLease", {
    value(...args) {
      const lease = durableIssueLease(...args);
      const callback = afterLeaseIssued;
      afterLeaseIssued = null;
      if (callback !== null) callback();
      return lease;
    },
  });
  let qualificationCalls = 0;
  const qualifier = (
    runSpecBytes,
    evaluatorBundleBytes,
    holdoutManifestBytes,
  ) => {
    qualificationCalls += 1;
    if (qualifyRunMaterials !== undefined) {
      return qualifyRunMaterials(
        runSpecBytes,
        evaluatorBundleBytes,
        holdoutManifestBytes,
      );
    }
    return qualificationFor(
      runSpecBytes,
      evaluatorBundleBytes,
      holdoutManifestBytes,
    );
  };
  const worker = createEvolutionRunQualificationWorker({
    stateStore,
    artifactStore,
    ledger,
    authority,
    clock,
    runtime: {
      authorityPrincipalId: AUTHORITY_ID,
      workerPrincipalId: WORKER_ID,
      leaseCommandFactory: (context) => {
        const callback = beforeLeaseCommand;
        beforeLeaseCommand = null;
        if (callback !== null) callback();
        return {
          lease_id: context.leaseId,
          run_id: context.runId,
          principal_id: context.workerPrincipalId,
          capabilities: ["artifact_read", "artifact_write"],
          resource_scopes: [
            evolutionRunQualificationResourceScope(
              context.workspaceId,
              context.runId,
              context.dryRun,
            ),
          ],
          expires_at: EXPIRES_AT,
          approval_ids: [],
        };
      },
      qualifyRunMaterials: qualifier,
    },
  });

  t.after(() => {
    artifactStore.close();
    stateStore.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    artifactStore,
    afterNextLeaseIssued(callback) {
      afterLeaseIssued = callback;
    },
    ledger,
    beforeNextRunSpecPut(callback) {
      beforeRunSpecPut = callback;
    },
    beforeNextLeaseCommand(callback) {
      beforeLeaseCommand = callback;
    },
    failNextArtifactPut(artifactType) {
      failingArtifactType = artifactType;
    },
    interruptLeaseUsePublication() {
      interruptLeaseUsePublication = true;
    },
    qualificationCalls: () => qualificationCalls,
    preloadedReceiptCount,
    setTime(value) {
      currentTime = value;
    },
    stateStore,
    worker,
  };
}

function makeArtifactReadUnavailable(fixture, artifactId) {
  const durableReadArtifact =
    fixture.artifactStore.readArtifact.bind(fixture.artifactStore);
  const durableReadArtifactEntries =
    fixture.artifactStore.readArtifactEntries.bind(fixture.artifactStore);
  const durableResolveReceipt =
    fixture.artifactStore.resolveReceipt.bind(fixture.artifactStore);
  const durableResolveReceipts =
    fixture.artifactStore.resolveReceipts.bind(fixture.artifactStore);
  Object.defineProperty(fixture.artifactStore, "readArtifact", {
    configurable: true,
    value(candidateArtifactId) {
      if (candidateArtifactId === artifactId) {
        const error = new Error("synthetic missing qualified material");
        error.code = "ARTIFACT_NOT_FOUND";
        throw error;
      }
      return durableReadArtifact(candidateArtifactId);
    },
  });
  Object.defineProperty(fixture.artifactStore, "resolveReceipt", {
    configurable: true,
    value(receiptId) {
      const resolved = durableResolveReceipt(receiptId);
      if (resolved.manifest.artifact_id === artifactId) {
        const error = new Error("synthetic missing qualified material");
        error.code = "ARTIFACT_NOT_FOUND";
        throw error;
      }
      return resolved;
    },
  });
  Object.defineProperty(fixture.artifactStore, "readArtifactEntries", {
    configurable: true,
    value(artifactIds) {
      const requestIndex = artifactIds.indexOf(artifactId);
      if (requestIndex !== -1) {
        const error = new Error("synthetic missing qualified material");
        error.code = "ARTIFACT_NOT_FOUND";
        error.details = { requestIndex };
        throw error;
      }
      return durableReadArtifactEntries(artifactIds);
    },
  });
  Object.defineProperty(fixture.artifactStore, "resolveReceipts", {
    configurable: true,
    value(receiptIds) {
      const resolved = durableResolveReceipts(receiptIds);
      const requestIndex = resolved.findIndex(
        (entry) => entry.manifest.artifact_id === artifactId,
      );
      if (requestIndex !== -1) {
        const error = new Error("synthetic missing qualified material");
        error.code = "ARTIFACT_NOT_FOUND";
        error.details = { requestIndex };
        throw error;
      }
      return resolved;
    },
  });
}

test("qualification persists one immutable run binding through the durable Kernel ports", (t) => {
  const fixture = createFixture(t);
  const request = requestFor(SAMPLE_SPEC);

  const result = fixture.worker.execute(request);

  assert.deepEqual(Object.keys(result).sort(), [
    "action_intent_id",
    "capability_lease_id",
    "committed",
    "dry_run",
    "effect_receipt_id",
    "effect_status",
    "evaluator_bundle_content_hash",
    "evaluator_bundle_id",
    "evolution_run_id",
    "holdout_manifest_content_hash",
    "holdout_manifest_id",
    "reconciliation_required",
    "run_spec_artifact_id",
    "run_spec_artifact_receipt_id",
    "spec_hash",
  ]);
  assert.equal(result.evolution_run_id, SAMPLE_SPEC.evolution_run_id);
  assert.equal(result.spec_hash, SAMPLE_SPEC.spec_hash);
  assert.equal(result.evaluator_bundle_id, SAMPLE_SPEC.evaluator_bundle_id);
  assert.equal(
    result.evaluator_bundle_content_hash,
    SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
  );
  assert.equal(result.holdout_manifest_id, SAMPLE_SPEC.holdout_manifest_id);
  assert.equal(
    result.holdout_manifest_content_hash,
    SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
  );
  assert.equal(result.effect_status, "SUCCEEDED");
  assert.equal(result.committed, true);
  assert.equal(result.reconciliation_required, false);
  assert.equal(fixture.qualificationCalls(), 1);

  const record = fixture.stateStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    recordIdFor(SAMPLE_SPEC.evolution_run_id),
  );
  assert.equal(record.revision, 0);
  assert.equal(record.value.binding_contract, QUALIFICATION_RECORD_CONTRACT);
  assert.equal(record.value.workspace_id, WORKSPACE_ID);
  assert.equal(record.value.qualified_at, STARTED_AT);
  assert.equal(record.value.run_spec_artifact_created_at, STARTED_AT);
  assert.equal(
    record.value.evaluator_bundle_content_hash,
    SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
  );
  assert.equal(
    record.value.holdout_manifest_content_hash,
    SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
  );
  assert.equal(record.value.record_hash, hashJson(withoutKey(record.value, "record_hash")));
  assert.equal(
    fixture.artifactStore
      .readArtifact(result.run_spec_artifact_id)
      .toString("utf8"),
    c03CanonicalJson(SAMPLE_SPEC),
  );
  assert.deepEqual(
    fixture.artifactStore.readReceipt(
      result.run_spec_artifact_receipt_id,
    ).created_by,
    { actor_id: WORKER_ID, actor_type: "agent" },
  );
  const evaluatorRegistration = referencedRegistrationIds(
    "evaluator",
    SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
  );
  const holdoutRegistration = referencedRegistrationIds(
    "holdout",
    SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
  );
  assert.deepEqual(
    fixture.artifactStore.readArtifact(evaluatorRegistration.artifactId),
    SAMPLE_EVALUATOR_BYTES,
  );
  assert.deepEqual(
    fixture.artifactStore.readArtifact(holdoutRegistration.artifactId),
    SAMPLE_HOLDOUT_BYTES,
  );
  const evaluatorReceipt = fixture.artifactStore.readReceipt(
    evaluatorRegistration.receiptId,
  );
  const holdoutReceipt = fixture.artifactStore.readReceipt(
    holdoutRegistration.receiptId,
  );
  assert.equal(evaluatorReceipt.schema_ref.endsWith("evaluator-bundle.schema.json"), true);
  assert.equal(holdoutReceipt.schema_ref.endsWith("holdout-manifest.schema.json"), true);
  assert.notEqual(
    evaluatorReceipt.validation_results.find(
      (row) => row.check === "evaluator_bundle_hash_verified",
    ).details,
    SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
  );
  assert.notEqual(
    holdoutReceipt.validation_results.find(
      (row) => row.check === "holdout_manifest_hash_verified",
    ).details,
    SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
  );
});

test("qualification begins only after every declared reference and seed resolves by its D03 id", (t) => {
  let fixture;
  fixture = createFixture(t, {
    qualifyRunMaterials(
      runSpecBytes,
      evaluatorBundleBytes,
      holdoutManifestBytes,
    ) {
      for (const reference of Object.values(SAMPLE_SPEC.resolved_refs)) {
        const bytes = fixture.artifactStore.readArtifact(reference.logical_id);
        const manifest = fixture.artifactStore.readManifest(reference.logical_id);
        assert.equal(hashBytes(bytes), reference.content_hash);
        assert.equal(manifest.artifact_id, reference.logical_id);
        assert.equal(manifest.content_hash, reference.content_hash);
      }
      for (const seedId of SAMPLE_SPEC.seed_genome_ids) {
        const bytes = fixture.artifactStore.readArtifact(seedId);
        const manifest = fixture.artifactStore.readManifest(seedId);
        assert.equal(manifest.artifact_id, seedId);
        assert.equal(manifest.content_hash, hashBytes(bytes));
        assert.equal(manifest.byte_size, bytes.byteLength);
      }
      return qualificationFor(
        runSpecBytes,
        evaluatorBundleBytes,
        holdoutManifestBytes,
      );
    },
  });

  const result = fixture.worker.execute(requestFor(SAMPLE_SPEC));

  assert.equal(result.committed, true);
  assert.equal(fixture.qualificationCalls(), 1);
});

test("C03 canonical bytes preserve fractional parameters and schema-valid long IDs", (t) => {
  const changed = JSON.parse(JSON.stringify(SAMPLE_SPEC));
  changed.evolution_run_id = `ER-${"x".repeat(600)}`;
  changed.resolved_refs.provider_adapter_manifest.remote_models[0]
    .decoding_parameters.temperature = 0.2;
  const qualified = resealSpec(changed);
  const fixture = createFixture(t, {
    additionalResourceScopes: [
      evolutionRunQualificationResourceScope(
        WORKSPACE_ID,
        qualified.evolution_run_id,
        false,
      ),
    ],
  });

  const result = fixture.worker.execute(requestFor(qualified));

  assert.equal(result.committed, true);
  assert.equal(result.evolution_run_id, qualified.evolution_run_id);
  assert.equal(
    fixture.artifactStore
      .readArtifact(result.run_spec_artifact_id)
      .toString("utf8"),
    c03CanonicalJson(qualified),
  );
});

test("C03 canonical bytes remain authoritative for schema-valid big integers", (t) => {
  const marker = "__C03_BIG_INTEGER__";
  const literal = "9007199254740993";
  const reduced = withoutKey({
    ...SAMPLE_SPEC,
    max_generations: marker,
  }, "spec_hash");
  const reducedBytes = c03CanonicalJson(reduced).replace(
    JSON.stringify(marker),
    literal,
  );
  const specHash = `sha256:${createHash("sha256")
    .update(reducedBytes, "utf8")
    .digest("hex")}`;
  const canonicalText = c03CanonicalJson({
    ...reduced,
    spec_hash: specHash,
  }).replace(JSON.stringify(marker), literal);
  const request = {
    ...requestFor(SAMPLE_SPEC),
    runSpecBytes: Buffer.from(canonicalText, "utf8"),
  };
  const fixture = createFixture(t);

  const result = fixture.worker.execute(request);

  assert.equal(result.committed, true);
  assert.equal(result.spec_hash, specHash);
  assert.equal(
    fixture.artifactStore.readArtifact(result.run_spec_artifact_id).toString("utf8"),
    canonicalText,
  );
  assert.match(canonicalText, /"max_generations":9007199254740993/u);
});

test("a D03 registration race reopens the exact winning immutable metadata", (t) => {
  const fixture = createFixture(t);
  const winningArtifactTime = "2026-08-22T00:59:00.000Z";
  fixture.beforeNextRunSpecPut(({ bytes, metadata, putArtifact }) => {
    putArtifact(bytes, {
      artifact: {
        ...metadata.artifact,
        createdAt: winningArtifactTime,
        encryption: { ...metadata.artifact.encryption },
        inputArtifactIds: [...metadata.artifact.inputArtifactIds],
        lineageEventIds: [...metadata.artifact.lineageEventIds],
      },
      receipt: {
        ...metadata.receipt,
        createdAt: winningArtifactTime,
        createdBy: { ...metadata.receipt.createdBy },
        validationResults: metadata.receipt.validationResults.map((row) => ({
          ...row,
        })),
      },
    });
  });

  const result = fixture.worker.execute(requestFor(SAMPLE_SPEC));

  assert.equal(result.effect_status, "SUCCEEDED");
  assert.equal(result.committed, true);
  const binding = fixture.stateStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    recordIdFor(SAMPLE_SPEC.evolution_run_id),
  ).value;
  assert.equal(binding.qualified_at, STARTED_AT);
  assert.equal(binding.run_spec_artifact_created_at, winningArtifactTime);
  assert.equal(
    fixture.artifactStore.readManifest(result.run_spec_artifact_id).created_at,
    winningArtifactTime,
  );
});

test("semantic replay is idempotent and the same run ID cannot be rebound", (t) => {
  const fixture = createFixture(t);
  const request = requestFor(SAMPLE_SPEC);
  const first = fixture.worker.execute(request);
  const replay = fixture.worker.execute(request);
  assert.deepEqual(replay, first);

  const changed = resealSpec({
    ...SAMPLE_SPEC,
    objective: `${SAMPLE_SPEC.objective} changed`,
  });
  assert.throws(
    () =>
      fixture.worker.execute(
        requestFor(changed, { idempotencyKey: "evolution-setup-test-2" }),
      ),
    (error) => {
      assert.equal(error instanceof EvolutionRunQualificationWorkerError, true);
      assert.equal(error.code, "EVOLUTION_RUN_ALREADY_QUALIFIED");
      return true;
    },
  );
  const record = fixture.stateStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    recordIdFor(SAMPLE_SPEC.evolution_run_id),
  );
  assert.equal(record.revision, 0);
  assert.equal(record.value.spec_hash, SAMPLE_SPEC.spec_hash);
});

test("the same run ID cannot be rebound to another evaluator content pin", (t) => {
  const fixture = createFixture(t);
  fixture.worker.execute(requestFor(SAMPLE_SPEC));
  const changedEvaluatorWithoutHash = {
    evaluator_id: "EB-FIXTURE-0002",
    holdout_manifest_id: SAMPLE_SPEC.holdout_manifest_id,
    fixture: "different evaluator qualification material",
  };
  const changedEvaluatorBytes = Buffer.from(
    `${JSON.stringify({
      ...changedEvaluatorWithoutHash,
      bundle_hash: hashJson(changedEvaluatorWithoutHash),
    }, null, 2)}\n`,
    "utf8",
  );
  const changed = resealSpec({
    ...SAMPLE_SPEC,
    evaluator_bundle_id: "EB-FIXTURE-0002",
    resolved_refs: {
      ...SAMPLE_SPEC.resolved_refs,
      evaluator_bundle: {
        ...SAMPLE_SPEC.resolved_refs.evaluator_bundle,
        logical_id: "EB-FIXTURE-0002",
        content_hash: hashBytes(changedEvaluatorBytes),
      },
    },
  });

  assert.throws(
    () =>
      fixture.worker.execute(
        requestFor(changed, {
          evaluatorBundleBytes: changedEvaluatorBytes,
          idempotencyKey: "evolution-setup-evaluator-rebind",
        }),
      ),
    (error) => {
      assert.equal(error instanceof EvolutionRunQualificationWorkerError, true);
      assert.equal(error.code, "EVOLUTION_RUN_ALREADY_QUALIFIED");
      return true;
    },
  );
  const record = fixture.stateStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    recordIdFor(SAMPLE_SPEC.evolution_run_id),
  );
  assert.equal(
    record.value.evaluator_bundle_content_hash,
    SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
  );
});

for (const [material, artifactIdFor] of [
  ["run spec", (result) => result.run_spec_artifact_id],
  [
    "evaluator bundle",
    () => referencedRegistrationIds(
      "evaluator",
      SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
    ).artifactId,
  ],
  [
    "holdout manifest",
    () => referencedRegistrationIds(
      "holdout",
      SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
    ).artifactId,
  ],
]) {
  test(`a direct conflicting qualification requires the existing ${material}`, (t) => {
    const fixture = createFixture(t);
    const qualified = fixture.worker.execute(requestFor(SAMPLE_SPEC));
    makeArtifactReadUnavailable(fixture, artifactIdFor(qualified));
    const changed = resealSpec({
      ...SAMPLE_SPEC,
      objective: `${SAMPLE_SPEC.objective} conflicting missing ${material}`,
    });

    assert.throws(
      () => fixture.worker.execute(requestFor(changed, {
        idempotencyKey: `evolution-setup-missing-${material.replaceAll(" ", "-")}`,
      })),
      (error) => {
        assert.equal(error instanceof EvolutionRunQualificationWorkerError, true);
        assert.equal(error.code, "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE");
        return true;
      },
    );
  });
}

test("an interleaved competing spec resolves the losing effect as FAILED", (t) => {
  const fixture = createFixture(t);
  const losingRequest = requestFor(SAMPLE_SPEC, {
    idempotencyKey: "evolution-setup-race-loser",
  });
  const winningSpec = resealSpec({
    ...SAMPLE_SPEC,
    objective: `${SAMPLE_SPEC.objective} competing`,
  });
  let winningResult = null;
  fixture.beforeNextLeaseCommand(() => {
    winningResult = fixture.worker.execute(
      requestFor(winningSpec, {
        idempotencyKey: "evolution-setup-race-winner",
      }),
    );
  });

  const losingResult = fixture.worker.execute(losingRequest);

  assert.equal(winningResult.effect_status, "SUCCEEDED");
  assert.equal(losingResult.effect_status, "FAILED");
  assert.equal(losingResult.committed, false);
  assert.equal(losingResult.reconciliation_required, false);
  const losingReceipt = fixture.stateStore.readRevisionedRecord(
    EFFECT_RECORD_TYPES.EFFECT_RECEIPT,
    losingResult.effect_receipt_id,
  ).value;
  assert.equal(losingReceipt.status, "FAILED");
  assert.equal(losingReceipt.reconciliation_required, false);
  assert.deepEqual(fixture.worker.execute(losingRequest), losingResult);
  const binding = fixture.stateStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    recordIdFor(SAMPLE_SPEC.evolution_run_id),
  ).value;
  assert.equal(binding.spec_hash, winningSpec.spec_hash);
});

test("an interleaved conflict cannot project a result without the winning holdout", (t) => {
  const fixture = createFixture(t);
  const losingRequest = requestFor(SAMPLE_SPEC, {
    idempotencyKey: "evolution-setup-missing-conflict-loser",
  });
  const winningSpec = resealSpec({
    ...SAMPLE_SPEC,
    objective: `${SAMPLE_SPEC.objective} winning missing holdout`,
  });
  fixture.beforeNextLeaseCommand(() => {
    fixture.worker.execute(requestFor(winningSpec, {
      idempotencyKey: "evolution-setup-missing-conflict-winner",
    }));
    makeArtifactReadUnavailable(
      fixture,
      referencedRegistrationIds(
        "holdout",
        SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
      ).artifactId,
    );
  });

  const result = fixture.worker.execute(losingRequest);

  assert.equal(result.effect_status, "UNKNOWN");
  assert.equal(result.committed, null);
  assert.equal(result.reconciliation_required, true);
});

test("an interleaved identical spec reuses the winning immutable binding", (t) => {
  const fixture = createFixture(t);
  const losingTime = "2026-08-22T01:01:00.000Z";
  const winningTime = "2026-08-22T01:02:00.000Z";
  fixture.setTime(losingTime);
  const losingRequest = requestFor(SAMPLE_SPEC, {
    idempotencyKey: "evolution-setup-same-spec-race-loser",
    requestedAt: losingTime,
  });
  let winningResult = null;
  fixture.beforeNextLeaseCommand(() => {
    fixture.setTime(winningTime);
    winningResult = fixture.worker.execute(
      requestFor(SAMPLE_SPEC, {
        idempotencyKey: "evolution-setup-same-spec-race-winner",
        requestedAt: winningTime,
      }),
    );
  });

  const losingResult = fixture.worker.execute(losingRequest);

  assert.equal(winningResult.effect_status, "SUCCEEDED");
  assert.equal(losingResult.effect_status, "SUCCEEDED");
  assert.equal(losingResult.committed, true);
  assert.equal(losingResult.reconciliation_required, false);
  assert.deepEqual(fixture.worker.execute(losingRequest), losingResult);
  const binding = fixture.stateStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    recordIdFor(SAMPLE_SPEC.evolution_run_id),
  ).value;
  assert.equal(binding.qualified_at, winningTime);
  assert.equal(binding.run_spec_artifact_created_at, losingTime);
  assert.equal(binding.spec_hash, SAMPLE_SPEC.spec_hash);
});

test("a newer same-run lease converges through the winning immutable binding", (t) => {
  const fixture = createFixture(t);
  const losingRequest = requestFor(SAMPLE_SPEC, {
    idempotencyKey: "evolution-setup-fenced-same-spec-loser",
  });
  let winningResult = null;
  fixture.afterNextLeaseIssued(() => {
    winningResult = fixture.worker.execute(
      requestFor(SAMPLE_SPEC, {
        idempotencyKey: "evolution-setup-fenced-same-spec-winner",
      }),
    );
  });

  const losingResult = fixture.worker.execute(losingRequest);

  assert.equal(winningResult.effect_status, "SUCCEEDED");
  assert.equal(losingResult.effect_status, "SUCCEEDED");
  assert.equal(losingResult.committed, true);
  assert.equal(losingResult.reconciliation_required, false);
  const losingReceipt = fixture.stateStore.readRevisionedRecord(
    EFFECT_RECORD_TYPES.EFFECT_RECEIPT,
    losingResult.effect_receipt_id,
  ).value;
  assert.equal(losingReceipt.external_operation_id, null);
});

test("a dry-run lease cannot fence the real qualification for the same run", (t) => {
  const fixture = createFixture(t);
  let dryRunResult = null;
  fixture.afterNextLeaseIssued(() => {
    dryRunResult = fixture.worker.execute(
      requestFor(SAMPLE_SPEC, {
        dryRun: true,
        idempotencyKey: "evolution-setup-interleaved-dry-run",
      }),
    );
  });

  const committed = fixture.worker.execute(
    requestFor(SAMPLE_SPEC, {
      idempotencyKey: "evolution-setup-interleaved-real-run",
    }),
  );

  assert.equal(dryRunResult.effect_status, "NOT_EXECUTED");
  assert.equal(committed.effect_status, "SUCCEEDED");
  assert.equal(committed.committed, true);
});

test("qualification leases for different run records do not share a fencing head", (t) => {
  const otherSpec = resealSpec({
    ...SAMPLE_SPEC,
    evolution_run_id: "ER-EVOLUTION-QUALIFICATION-OTHER",
  });
  const fixture = createFixture(t, {
    additionalResourceScopes: [
      evolutionRunQualificationResourceScope(
        WORKSPACE_ID,
        otherSpec.evolution_run_id,
        false,
      ),
    ],
  });
  let otherResult = null;
  fixture.afterNextLeaseIssued(() => {
    otherResult = fixture.worker.execute(
      requestFor(otherSpec, {
        idempotencyKey: "evolution-setup-other-run",
      }),
    );
  });

  const firstResult = fixture.worker.execute(
    requestFor(SAMPLE_SPEC, {
      idempotencyKey: "evolution-setup-first-run",
    }),
  );

  assert.equal(otherResult.effect_status, "SUCCEEDED");
  assert.equal(firstResult.effect_status, "SUCCEEDED");
  assert.notEqual(
    recordIdFor(otherSpec.evolution_run_id),
    recordIdFor(SAMPLE_SPEC.evolution_run_id),
  );
});

test("shared content keeps artifact creation separate from workspace qualification time", (t) => {
  const fixture = createFixture(t);
  fixture.worker.execute(requestFor(SAMPLE_SPEC));
  const secondWorkspace = SECOND_WORKSPACE_ID;
  const secondTime = "2026-08-22T01:01:00.000Z";
  fixture.setTime(secondTime);

  const result = fixture.worker.execute(
    requestFor(SAMPLE_SPEC, {
      idempotencyKey: "evolution-setup-second-workspace",
      requestedAt: secondTime,
      workspaceId: secondWorkspace,
    }),
  );

  assert.equal(result.committed, true);
  const binding = fixture.stateStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    recordIdFor(SAMPLE_SPEC.evolution_run_id, secondWorkspace),
  ).value;
  assert.equal(binding.qualified_at, secondTime);
  assert.equal(binding.run_spec_artifact_created_at, STARTED_AT);
});

test("dry-run records no immutable qualification binding", (t) => {
  const fixture = createFixture(t);
  const result = fixture.worker.execute(
    requestFor(SAMPLE_SPEC, {
      dryRun: true,
      idempotencyKey: "evolution-setup-dry-run",
    }),
  );

  assert.equal(result.dry_run, true);
  assert.equal(result.effect_status, "NOT_EXECUTED");
  assert.equal(result.committed, false);
  assert.equal(
    fixture.stateStore.readRevisionedRecord(
      EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
      recordIdFor(SAMPLE_SPEC.evolution_run_id),
    ),
    null,
  );
  assert.deepEqual(
    fixture.artifactStore.readArtifact(
      referencedRegistrationIds(
        "evaluator",
        SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
      ).artifactId,
    ),
    SAMPLE_EVALUATOR_BYTES,
  );
  assert.deepEqual(
    fixture.artifactStore.readArtifact(
      referencedRegistrationIds(
        "holdout",
        SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
      ).artifactId,
    ),
    SAMPLE_HOLDOUT_BYTES,
  );
});

for (const [artifactType, finalMaterialReceiptCount] of [
  ["evaluator_bundle", 1],
  ["holdout_manifest", 2],
]) {
  test(`partial materialization before ${artifactType} is idempotently reusable`, (t) => {
    const fixture = createFixture(t);
    const request = requestFor(SAMPLE_SPEC, {
      idempotencyKey: `evolution-setup-partial-${artifactType}`,
    });
    fixture.failNextArtifactPut(artifactType);

    assert.throws(
      () => fixture.worker.execute(request),
      (error) => {
        assert.equal(error instanceof EvolutionRunQualificationWorkerError, true);
        assert.equal(error.code, "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE");
        return true;
      },
    );
    assert.equal(
      fixture.artifactStore.enumerateReceipts().length,
      fixture.preloadedReceiptCount +
        PREQUALIFICATION_SUPPLIED_RECEIPT_COUNT +
        finalMaterialReceiptCount,
    );
    assert.equal(
      fixture.stateStore.readRevisionedRecord(
        EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
        recordIdFor(SAMPLE_SPEC.evolution_run_id),
      ),
      null,
    );

    const recovered = fixture.worker.execute(request);
    assert.equal(recovered.effect_status, "SUCCEEDED");
    assert.equal(fixture.artifactStore.enumerateReceipts().length >= 3, true);
  });
}

test("qualification inspection refuses a missing evaluator or corrupt holdout registration", (t) => {
  const fixture = createFixture(t);
  fixture.worker.execute(requestFor(SAMPLE_SPEC));
  const evaluatorId = referencedRegistrationIds(
    "evaluator",
    SAMPLE_SPEC.resolved_refs.evaluator_bundle.content_hash,
  ).artifactId;
  const holdoutId = referencedRegistrationIds(
    "holdout",
    SAMPLE_SPEC.resolved_refs.holdout_manifest.content_hash,
  ).artifactId;
  const inspection = {
    evolutionRunId: SAMPLE_SPEC.evolution_run_id,
    workspaceId: WORKSPACE_ID,
  };
  const portWith = ({
    readArtifactEntries = fixture.artifactStore.readArtifactEntries.bind(
      fixture.artifactStore,
    ),
    resolveReceipts = fixture.artifactStore.resolveReceipts.bind(
      fixture.artifactStore,
    ),
  }) => createEvolutionRunQualificationReadPort({
    stateStore: fixture.stateStore,
    artifactStore: {
      readArtifactEntries,
      resolveReceipts,
    },
  });
  assert.throws(
    () => portWith({
      resolveReceipts(receiptIds) {
        const resolved = fixture.artifactStore.resolveReceipts(receiptIds);
        const requestIndex = resolved.findIndex(
          (entry) => entry.manifest.artifact_id === evaluatorId,
        );
        const error = new Error("synthetic missing evaluator registration");
        error.code = "ARTIFACT_NOT_FOUND";
        error.details = { requestIndex };
        throw error;
      },
    }).inspect(inspection),
    (error) => error.code === "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE",
  );
  assert.throws(
    () => portWith({
      resolveReceipts(receiptIds) {
        return fixture.artifactStore.resolveReceipts(receiptIds).map((entry) =>
          entry.manifest.artifact_id === holdoutId
            ? { ...entry, bytes: Buffer.concat([entry.bytes, Buffer.from(" ")]) }
            : entry
        );
      },
    }).inspect(inspection),
    (error) => error.code === "EVOLUTION_RUN_ARTIFACT_INVALID",
  );
});

test("qualification inspection uses one receipt batch and one dependency batch", (t) => {
  const fixture = createFixture(t);
  fixture.worker.execute(requestFor(SAMPLE_SPEC));
  const calls = { readArtifactEntries: 0, resolveReceipts: 0 };
  const artifactStore = {
    readArtifactEntries(artifactIds) {
      calls.readArtifactEntries += 1;
      return fixture.artifactStore.readArtifactEntries(artifactIds);
    },
    resolveReceipts(receiptIds) {
      calls.resolveReceipts += 1;
      return fixture.artifactStore.resolveReceipts(receiptIds);
    },
  };
  const port = createEvolutionRunQualificationReadPort({
    stateStore: fixture.stateStore,
    artifactStore,
  });

  const result = port.inspect({
    evolutionRunId: SAMPLE_SPEC.evolution_run_id,
    workspaceId: WORKSPACE_ID,
  });

  assert.equal(result.evolution_run_id, SAMPLE_SPEC.evolution_run_id);
  assert.deepEqual(calls, { readArtifactEntries: 1, resolveReceipts: 1 });
});

test("qualification inspection maps aggregate dependency failures to the original descriptor", (t) => {
  const fixture = createFixture(t);
  fixture.worker.execute(requestFor(SAMPLE_SPEC));
  // Stored C03 canonical JSON orders object keys by code point, so the
  // aggregate request descriptors follow that order rather than the source
  // fixture's insertion order.
  const referenceNames = Object.keys(SAMPLE_SPEC.resolved_refs).sort();
  const inspection = {
    evolutionRunId: SAMPLE_SPEC.evolution_run_id,
    workspaceId: WORKSPACE_ID,
  };
  const inspectWithFailure = (requestIndex) => {
    const port = createEvolutionRunQualificationReadPort({
      stateStore: fixture.stateStore,
      artifactStore: {
        readArtifactEntries() {
          const error = new Error("synthetic aggregate dependency failure");
          error.code = "ARTIFACT_NOT_FOUND";
          if (requestIndex !== null) error.details = { requestIndex };
          throw error;
        },
        resolveReceipts: fixture.artifactStore.resolveReceipts.bind(
          fixture.artifactStore,
        ),
      },
    });
    return () => port.inspect(inspection);
  };

  assert.throws(
    inspectWithFailure(1),
    (error) =>
      error.code === "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE" &&
      error.details?.referenceName === referenceNames[1],
  );
  assert.throws(
    inspectWithFailure(referenceNames.length),
    (error) =>
      error.code === "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE" &&
      error.details?.seedId === SAMPLE_SPEC.seed_genome_ids[0],
  );
  assert.throws(
    inspectWithFailure(null),
    (error) =>
      error.code === "EVOLUTION_RUN_ARTIFACT_UNAVAILABLE" &&
      error.details?.referenceName === referenceNames[0],
  );
});

test("qualification refusal happens before any D01 binding is created", (t) => {
  const fixture = createFixture(t, {
    qualifyRunMaterials() {
      const error = new Error("canonical builder refused the document");
      error.code = "EVOLUTION_RUN_SPEC_QUALIFICATION_FAILED";
      throw error;
    },
  });

  assert.throws(
    () => fixture.worker.execute(requestFor(SAMPLE_SPEC)),
    (error) => {
      assert.equal(error instanceof EvolutionRunQualificationWorkerError, true);
      assert.equal(error.code, "EVOLUTION_RUN_SPEC_QUALIFICATION_REFUSED");
      return true;
    },
  );
  assert.equal(
    fixture.stateStore.readRevisionedRecord(
      EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
      recordIdFor(SAMPLE_SPEC.evolution_run_id),
    ),
    null,
  );
  assert.equal(
    fixture.artifactStore.enumerateReceipts().length,
    fixture.preloadedReceiptCount + PREQUALIFICATION_SUPPLIED_RECEIPT_COUNT,
  );
});

test("qualification runtime failure is unavailable rather than a scientific refusal", (t) => {
  const fixture = createFixture(t, {
    qualifyRunMaterials() {
      const error = new Error("configured Python interpreter is absent");
      error.code = "PYTHON_INTERPRETER_NOT_FOUND";
      throw error;
    },
  });

  assert.throws(
    () => fixture.worker.execute(requestFor(SAMPLE_SPEC)),
    (error) => {
      assert.equal(error instanceof EvolutionRunQualificationWorkerError, true);
      assert.equal(
        error.code,
        "EVOLUTION_RUN_SPEC_QUALIFICATION_UNAVAILABLE",
      );
      assert.equal(error.details.causeCode, "PYTHON_INTERPRETER_NOT_FOUND");
      return true;
    },
  );
  assert.equal(
    fixture.stateStore.readRevisionedRecord(
      EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
      recordIdFor(SAMPLE_SPEC.evolution_run_id),
    ),
    null,
  );
  assert.equal(
    fixture.artifactStore.enumerateReceipts().length,
    fixture.preloadedReceiptCount + PREQUALIFICATION_SUPPLIED_RECEIPT_COUNT,
  );
});

test("a fenced commit recovers after ledger publication interruption", (t) => {
  const fixture = createFixture(t);
  const request = requestFor(SAMPLE_SPEC, {
    idempotencyKey: "evolution-setup-recovery",
  });
  fixture.interruptLeaseUsePublication();

  const interrupted = fixture.worker.execute(request);
  assert.equal(interrupted.effect_status, "UNKNOWN");
  assert.equal(interrupted.committed, null);
  assert.equal(interrupted.reconciliation_required, true);
  const committedRecord = fixture.stateStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    recordIdFor(SAMPLE_SPEC.evolution_run_id),
  );
  assert.equal(committedRecord.revision, 0);

  const recovered = fixture.worker.execute(request);
  assert.equal(recovered.effect_status, "SUCCEEDED");
  assert.equal(recovered.committed, true);
  assert.equal(recovered.reconciliation_required, false);
  const recoveredRecord = fixture.stateStore.readRevisionedRecord(
    EVOLUTION_RUN_RECORD_TYPES.QUALIFICATION_BINDING,
    recordIdFor(SAMPLE_SPEC.evolution_run_id),
  );
  assert.deepEqual(recoveredRecord, committedRecord);
});

// The UNKNOWN -> SUCCEEDED promotion above is only legitimate if the recovery
// re-established the durable authorization evidence the first attempt lost.
// Asserting the promotion alone would also pass if the recovery had simply
// declared success from the surviving D01 binding, which is exactly the
// false-assurance shape the constitution forbids. Pin the evidence itself.
test("recovery republishes the lease-use event it reports as committed", (t) => {
  const fixture = createFixture(t);
  const request = requestFor(SAMPLE_SPEC, {
    idempotencyKey: "evolution-setup-recovery-evidence",
  });
  const leaseUseEventCount = (runId) =>
    fixture.ledger
      .readVerifiedEvents(runId)
      .filter((event) => event.event_type === "capability.lease-use.committed")
      .length;

  fixture.interruptLeaseUsePublication();
  const interrupted = fixture.worker.execute(request);
  assert.equal(interrupted.effect_status, "UNKNOWN");
  assert.equal(interrupted.committed, null);
  // The authorization event really is absent while the effect reads UNKNOWN.
  assert.equal(leaseUseEventCount(interrupted.evolution_run_id), 0);

  const recovered = fixture.worker.execute(request);
  assert.equal(recovered.effect_status, "SUCCEEDED");
  assert.equal(recovered.committed, true);
  assert.equal(recovered.reconciliation_required, false);
  // The claim under test: SUCCEEDED is backed by a durable E01 event, not by
  // the D01 binding alone.
  assert.equal(
    leaseUseEventCount(recovered.evolution_run_id),
    1,
    "recovery reported SUCCEEDED without republishing the lease-use event",
  );
});
