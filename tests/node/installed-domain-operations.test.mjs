import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createInstalledDomainOperationExecutor } from "../../plugins/epistemic-foundry/src/installed-domain-operations.mjs";
import { validateBundledDomainArtifact } from "../../plugins/epistemic-foundry/src/python-runtime.mjs";

const VALIDATION_PLAN_SCHEMA =
  "https://epistemic-foundry.local/schemas/validation-plan.schema.json";
const VALIDATION_TARGET_SCHEMA =
  "https://epistemic-foundry.local/schemas/validation-target-manifest.schema.json";
const TARGET_HASH = `sha256:${"a".repeat(64)}`;

const createArtifactStore = (plan) => {
  const stored = [];
  return {
    enumerateArtifacts() {
      return [];
    },
    enumerateReceipts() {
      return [
        {
          artifact_id: plan.plan_id,
          receipt_id: `AR-${plan.plan_id}`,
          schema_ref: VALIDATION_PLAN_SCHEMA,
        },
        {
          artifact_id: plan.target_id,
          receipt_id: `AR-${plan.target_id}`,
          schema_ref: VALIDATION_TARGET_SCHEMA,
        },
      ];
    },
    putArtifact(bytes, metadata) {
      stored.push(JSON.parse(bytes.toString("utf8")));
      return { manifest: { artifact_id: metadata.artifact.artifactId } };
    },
    readManifest(artifactId) {
      assert.equal(artifactId, plan.target_id);
      return { artifact_id: artifactId, confidentiality: "internal", content_hash: TARGET_HASH };
    },
    resolveReceipt(receiptId) {
      if (receiptId === `AR-${plan.target_id}`) {
        return {
          artifactId: plan.target_id,
          bytes: Buffer.from(JSON.stringify({
            target_id: plan.target_id,
            version: plan.target_version,
          }), "utf8"),
          manifest: {
            artifact_id: plan.target_id,
            confidentiality: "internal",
            content_hash: TARGET_HASH,
          },
          receipt: { receipt_id: receiptId, schema_ref: VALIDATION_TARGET_SCHEMA },
        };
      }
      assert.equal(receiptId, `AR-${plan.plan_id}`);
      return {
        artifactId: plan.plan_id,
        bytes: Buffer.from(JSON.stringify(plan), "utf8"),
        manifest: { confidentiality: "internal" },
        receipt: { receipt_id: receiptId, schema_ref: VALIDATION_PLAN_SCHEMA },
      };
    },
    stored,
  };
};

const requestFor = (artifactStore, plan, expectedRevision) => ({
  artifactStore,
  context: {
    auth: { principal_id: "SVC-TEST", principal_type: "service" },
    generatedAt: "2026-08-28T00:00:00.000Z",
    requestId: "REQ-VALIDATION-TEST",
    validatedArguments: {
      expected_revision: expectedRevision,
      arguments: {
        target_id: plan.target_id,
        validation_plan_id: plan.plan_id,
      },
    },
  },
  toolName: "foundry.validation.execute",
  validateDomainArtifact(_schemaRef, bytes) {
    return JSON.parse(bytes.toString("utf8"));
  },
});

test("validation execution is fenced by the sealed target_version", async () => {
  const plan = {
    plan_id: "VPLAN-TEST",
    target_id: "TARGET-TEST",
    target_version: "revision-seven",
    environment_digest: "ENV-TEST",
    actions: [{
      action: "validate_content_hash",
      arguments: { expected_sha256: TARGET_HASH },
    }],
  };
  const artifactStore = createArtifactStore(plan);
  const execute = createInstalledDomainOperationExecutor({
    pluginData: "C:\\plugin-data",
    pluginRoot: "C:\\plugin",
    workspaceRoot: "C:\\dev\\insight\\paper-curation",
  });

  const result = await execute(
    requestFor(artifactStore, plan, plan.target_version),
  );

  assert.equal(result.observedRevision, plan.target_version);
  assert.match(result.newRevision, /^EXP-/u);
  assert.deepEqual(result.resultArtifactIds, [result.newRevision]);
  assert.equal(artifactStore.stored[0].status, "COMPLETED");
  assert.equal(artifactStore.stored[0].evidence_class, "methodological");
});

test("validation execution rejects a stale target version before result storage", async () => {
  const plan = {
    plan_id: "VPLAN-STALE",
    target_id: "TARGET-STALE",
    target_version: "revision-eight",
    environment_digest: "ENV-TEST",
    actions: [{
      action: "validate_content_hash",
      arguments: { expected_sha256: TARGET_HASH },
    }],
  };
  const artifactStore = createArtifactStore(plan);
  const execute = createInstalledDomainOperationExecutor({
    pluginData: "C:\\plugin-data",
    pluginRoot: "C:\\plugin",
    workspaceRoot: "C:\\dev\\insight\\paper-curation",
  });

  await assert.rejects(
    execute(requestFor(artifactStore, plan, "revision-seven")),
    (error) => error?.code === "INSTALLED_FORGE_MUTATION_REVISION_CONFLICT",
  );
  assert.equal(artifactStore.stored.length, 0);
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openContentAddressedArtifactStore } from "../../packages/foundry-kernel/src/artifacts/content-addressed-artifact-store.mjs";
import { publishGateDecision } from "../../packages/foundry-kernel/src/forge/session/gate-decision-publisher.mjs";

const GATE_DECISION_SCHEMA =
  "https://epistemic-foundry.local/schemas/gate-decision.schema.json";
const RELATIVE_GATE_DECISION_SCHEMA = "schemas/gate-decision.schema.json";
const PARLIAMENT_AT = "2026-08-31T00:00:00.000Z";
const PARLIAMENT_ACTOR = Object.freeze({
  actor_id: "SVC-INSTALLED-DOMAIN-TEST",
  actor_type: "service",
  role: "operator",
});

const PARLIAMENT_SCHEMAS = Object.freeze({
  brief: "https://epistemic-foundry.local/schemas/council-brief.schema.json",
  genome: "https://epistemic-foundry.local/schemas/hypothesis-genome.schema.json",
  rolePlan: "https://epistemic-foundry.local/schemas/role-dispatch-plan.schema.json",
  routing: "https://epistemic-foundry.local/schemas/model-routing-receipt.schema.json",
  runSpec: "https://epistemic-foundry.local/schemas/evolution-run-spec.schema.json",
});

const openParliamentStore = (t) => {
  const root = mkdtempSync(join(tmpdir(), "ef-installed-domain-"));
  const store = openContentAddressedArtifactStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return store;
};

const sealParliamentArtifact = (
  store,
  { artifactId, inputArtifactIds = [], schemaRef, value },
) => store.putArtifact(Buffer.from(JSON.stringify(value), "utf8"), {
  artifact: {
    artifactId,
    artifactType: "parliament_test_fixture",
    confidentiality: "internal",
    createdAt: PARLIAMENT_AT,
    createdBy: PARLIAMENT_ACTOR.actor_id,
    encryption: {
      atRest: true,
      inTransit: true,
      keyRef: "local://installed-domain-test",
    },
    inputArtifactIds,
    license: null,
    lineageEventIds: [],
    mediaType: "application/json",
    provenanceManifestId: "PROV-installed-domain-test",
    retentionClass: "project",
  },
  receipt: {
    actionIntentId: null,
    createdAt: PARLIAMENT_AT,
    createdBy: {
      actorId: PARLIAMENT_ACTOR.actor_id,
      actorType: PARLIAMENT_ACTOR.actor_type,
    },
    receiptId: `AR-${artifactId}`,
    schemaRef,
    validationResults: [],
  },
});

const createParliamentFixture = (t, gateSchemaRef) => {
  const store = openParliamentStore(t);
  const runId = "RUN-INSTALLED-DOMAIN-TEST";
  const subjectId = "GENOME-INSTALLED-DOMAIN-TEST";
  const planId = "RDP-INSTALLED-DOMAIN-TEST";
  const routes = [
    {
      artifactId: "ROUTE-CODEX-INSTALLED-DOMAIN-TEST",
      lane: "codex",
      provider: "openai_codex_cli",
      model: "gpt-installed-domain-test",
      effort: "high",
      role: "support_reviewer",
      contextId: "CTX-CODEX-INSTALLED-DOMAIN-TEST",
      briefId: "BRIEF-CODEX-INSTALLED-DOMAIN-TEST",
    },
    {
      artifactId: "ROUTE-CLAUDE-INSTALLED-DOMAIN-TEST",
      lane: "claude",
      provider: "anthropic_claude_cli",
      model: "claude-installed-domain-test",
      effort: "max",
      role: "method_reviewer",
      contextId: "CTX-CLAUDE-INSTALLED-DOMAIN-TEST",
      briefId: "BRIEF-CLAUDE-INSTALLED-DOMAIN-TEST",
    },
  ];

  sealParliamentArtifact(store, {
    artifactId: subjectId,
    schemaRef: PARLIAMENT_SCHEMAS.genome,
    value: { genome_id: subjectId, revision: 1 },
  });
  sealParliamentArtifact(store, {
    artifactId: planId,
    inputArtifactIds: [subjectId],
    schemaRef: PARLIAMENT_SCHEMAS.rolePlan,
    value: {
      plan_id: planId,
      session_id: runId,
      expected_count: routes.length,
      roles: routes.map((route, index) => ({
        role_id: route.role,
        host_agent_type: index === 0 ? "Codex" : "Claude",
        independence_group: `LANE-${index + 1}`,
        evidence_acl: [route.contextId],
      })),
    },
  });
  for (const route of routes) {
    sealParliamentArtifact(store, {
      artifactId: route.artifactId,
      schemaRef: PARLIAMENT_SCHEMAS.routing,
      value: {
        lane: route.lane,
        provider: route.provider,
        task_class: "initial_scientific_council",
        selected_model_id: route.model,
        reasoning_effort: route.effort,
        eligible_model_ids: [route.model],
      },
    });
    sealParliamentArtifact(store, {
      artifactId: route.briefId,
      inputArtifactIds: [route.artifactId],
      schemaRef: PARLIAMENT_SCHEMAS.brief,
      value: {
        brief_id: route.briefId,
        run_id: runId,
        role: route.role,
        blind: true,
        context_manifest_id: route.contextId,
        verdict_candidate: "SUPPORTED",
        assertions: [],
      },
    });
  }
  sealParliamentArtifact(store, {
    artifactId: "EVRUNSPEC-INSTALLED-DOMAIN-TEST",
    schemaRef: PARLIAMENT_SCHEMAS.runSpec,
    value: {
      evolution_run_id: runId,
      resolved_refs: {
        provider_adapter_manifest: {
          remote_models: routes.map((route) => ({
            provider: route.provider,
            exact_exposed_model_identifier: route.model,
            decoding_parameters: { effort: route.effort },
          })),
        },
      },
    },
  });

  const publisherStore = gateSchemaRef === RELATIVE_GATE_DECISION_SCHEMA
    ? store
    : {
      readManifest: store.readManifest.bind(store),
      putArtifact(bytes, metadata) {
        return store.putArtifact(bytes, {
          ...metadata,
          receipt: { ...metadata.receipt, schemaRef: gateSchemaRef },
        });
      },
    };
  const published = publishGateDecision(publisherStore, {
    name: "installed_domain_schema_ref",
    gate_version: "4.0.0",
    run_id: runId,
    status: "PASS",
    input_artifact_ids: [subjectId],
    policy_bundle_hash: `sha256:${"1".repeat(64)}`,
    policy_version: "4.0.0",
    non_waivable: true,
    evaluator_type: "deterministic",
    actor: PARLIAMENT_ACTOR,
    evaluated_at: PARLIAMENT_AT,
  });
  assert.equal(store.readReceipt(published.receiptId).schema_ref, gateSchemaRef);

  const validatedSchemaRefs = [];
  const request = {
    artifactStore: store,
    context: {
      auth: { principal_id: "SVC-TEST", principal_type: "service" },
      generatedAt: PARLIAMENT_AT,
      requestId: `REQ-${gateSchemaRef}`,
      validatedArguments: {
        expected_revision: "1",
        arguments: {
          role_dispatch_plan_id: planId,
          subject_id: subjectId,
        },
      },
    },
    toolName: "foundry.parliament.execute",
    validateDomainArtifact(schemaRef, bytes) {
      validatedSchemaRefs.push(schemaRef);
      return JSON.parse(bytes.toString("utf8"));
    },
  };
  return { published, request, store, validatedSchemaRefs };
};

const executeParliamentFixture = async (fixture) => {
  const execute = createInstalledDomainOperationExecutor({
    pluginData: "C:\\plugin-data",
    pluginRoot: "C:\\plugin",
    workspaceRoot: "C:\\dev\\insight\\paper-curation",
  });
  const result = await execute(fixture.request);
  const receipt = fixture.store.enumerateReceipts().find(
    (entry) => entry.artifact_id === result.newRevision,
  );
  assert.ok(receipt, "the Parliament result must be sealed");
  const adjudication = JSON.parse(
    fixture.store.resolveReceipt(receipt.receipt_id).bytes.toString("utf8"),
  );
  assert.deepEqual(adjudication.gate_decision_ids, [fixture.published.gateId]);
  return result;
};

test("Parliament finds a GateDecision published with the relative schema ref", async (t) => {
  const fixture = createParliamentFixture(t, RELATIVE_GATE_DECISION_SCHEMA);

  const result = await executeParliamentFixture(fixture);

  assert.match(result.newRevision, /^ADJ-/u);
  assert.ok(
    fixture.validatedSchemaRefs.includes(RELATIVE_GATE_DECISION_SCHEMA),
    "the published receipt must be validated under the exact relative ref it sealed",
  );
});

test("Parliament still finds a GateDecision sealed with the absolute schema ref", async (t) => {
  const fixture = createParliamentFixture(t, GATE_DECISION_SCHEMA);

  const result = await executeParliamentFixture(fixture);

  assert.match(result.newRevision, /^ADJ-/u);
  assert.ok(fixture.validatedSchemaRefs.includes(GATE_DECISION_SCHEMA));
});

test("Parliament does not loosely match a different or near-miss GateDecision schema ref", async (t) => {
  for (const schemaRef of [
    "schemas/validation-plan.schema.json",
    "gate-decision.schema.json",
    "/schemas/gate-decision.schema.json",
    "schemas/gate-decision.schema.json/",
  ]) {
    await t.test(schemaRef, async (t) => {
      const fixture = createParliamentFixture(t, schemaRef);
      const execute = createInstalledDomainOperationExecutor({
        pluginData: "C:\\plugin-data",
        pluginRoot: "C:\\plugin",
        workspaceRoot: "C:\\dev\\insight\\paper-curation",
      });

      await assert.rejects(
        execute(fixture.request),
        (error) => {
          assert.equal(
            error?.message,
            "Parliament requires stored gate decisions bound to this run and subject",
          );
          return true;
        },
      );
    });
  }

  for (const resolvedSchemaRef of [
    "schemas/gate-decision.schema.json",
    "validation-plan.schema.json",
  ]) {
    await t.test(`resolved receipt: ${resolvedSchemaRef}`, async () => {
      const plan = {
        plan_id: `VPLAN-RESOLVED-${resolvedSchemaRef.length}`,
        target_id: `TARGET-RESOLVED-${resolvedSchemaRef.length}`,
        target_version: "revision-nine",
        environment_digest: "ENV-TEST",
        actions: [{
          action: "validate_content_hash",
          arguments: { expected_sha256: TARGET_HASH },
        }],
      };
      const baseStore = createArtifactStore(plan);
      const artifactStore = {
        ...baseStore,
        resolveReceipt(receiptId) {
          const resolved = baseStore.resolveReceipt(receiptId);
          if (receiptId !== `AR-${plan.plan_id}`) return resolved;
          return {
            ...resolved,
            receipt: { ...resolved.receipt, schema_ref: resolvedSchemaRef },
          };
        },
      };
      const execute = createInstalledDomainOperationExecutor({
        pluginData: "C:\\plugin-data",
        pluginRoot: "C:\\plugin",
        workspaceRoot: "C:\\dev\\insight\\paper-curation",
      });

      await assert.rejects(
        execute(requestFor(artifactStore, plan, plan.target_version)),
        (error) => error?.code === "INSTALLED_FORGE_MUTATION_RUNTIME_INVALID",
      );
    });
  }
});

test("search snapshot mismatch names the backend's current corpus hash", async () => {
  const { mkdirSync } = await import("node:fs");
  const { registerHooks } = await import("node:module");
  const backendSnapshotHash = `sha256:${"b".repeat(64)}`;
  const queryPlanSchema =
    "https://epistemic-foundry.local/schemas/query-plan.schema.json";
  const queryPlan = {
    query_plan_id: "QPLAN-SNAPSHOT-MESSAGE-TEST",
    plan_hash: `sha256:${"c".repeat(64)}`,
    policy_bundle_hash: `sha256:${"d".repeat(64)}`,
    lane_decisions: [{
      lane: "lexical",
      disposition: "SELECTED",
      evidence_ids: [],
    }],
    budget: { max_queries: 1, max_documents: 1, max_seconds: 1 },
    forward_queries: ["actionable snapshot mismatch"],
    reverse_queries: [],
    scope_partitions: [],
  };
  const receiptId = "AR-QPLAN-SNAPSHOT-MESSAGE-TEST";
  const artifactStore = {
    enumerateReceipts() {
      return [{
        artifact_id: queryPlan.query_plan_id,
        receipt_id: receiptId,
        schema_ref: queryPlanSchema,
      }];
    },
    resolveReceipt(receivedReceiptId) {
      assert.equal(receivedReceiptId, receiptId);
      return {
        artifactId: queryPlan.query_plan_id,
        bytes: Buffer.from(JSON.stringify(queryPlan), "utf8"),
        manifest: { confidentiality: "internal" },
        receipt: { receipt_id: receiptId, schema_ref: queryPlanSchema },
      };
    },
  };
  const roots = ["data", "plugin", "workspace"].map((label) =>
    mkdtempSync(join(tmpdir(), `ef-search-${label}-`))
  );
  const [pluginData, pluginRoot, workspaceRoot] = roots;
  mkdirSync(join(pluginData, "forge"));

  const mockRuntimeUrl = `data:text/javascript,${encodeURIComponent(`
    export const runBundledJsonAsync = async (args, options) => {
      const { writeFileSync } = await import("node:fs");
      if (args[1] !== "build" || !(options.timeoutMs > 1_000)) {
        throw new Error("index preparation must have a lease budget beyond max_seconds");
      }
      writeFileSync(args[3], "");
      return ${JSON.stringify({
        ok: true,
        status: 0,
        data: { corpus_snapshot_hash: backendSnapshotHash },
      })};
    };
  `)}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === "./python-runtime.mjs" &&
        context.parentURL?.includes(
          "installed-domain-operations.mjs?snapshot-message-test",
        )
      ) {
        return { shortCircuit: true, url: mockRuntimeUrl };
      }
      return nextResolve(specifier, context);
    },
  });

  try {
    const { createInstalledDomainOperationExecutor: createExecutor } =
      await import(
        "../../plugins/epistemic-foundry/src/installed-domain-operations.mjs?snapshot-message-test"
      );
    const execute = createExecutor({ pluginData, pluginRoot, workspaceRoot });

    await assert.rejects(
      execute({
        artifactStore,
        context: {
          auth: { principal_id: "SVC-TEST", principal_type: "service" },
          generatedAt: "2026-08-31T00:00:00.000Z",
          requestId: "REQ-SNAPSHOT-MESSAGE-TEST",
          validatedArguments: {
            arguments: {
              corpus_snapshot_hash: `sha256:${"a".repeat(64)}`,
              query_plan_id: queryPlan.query_plan_id,
            },
          },
        },
        lease: {
          lease_id: "CL-SNAPSHOT-MESSAGE-TEST",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
        toolName: "foundry.search.execute",
        validateDomainArtifact(_schemaRef, bytes) {
          return JSON.parse(bytes.toString("utf8"));
        },
      }),
      (error) => {
        assert.equal(error?.code, "INSTALLED_FORGE_MUTATION_INPUT_INVALID");
        assert.ok(
          error?.message.includes(backendSnapshotHash),
          `unexpected mismatch error: ${error?.message}`,
        );
        return true;
      },
    );
  } finally {
    hooks.deregister();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});

test("installed search reuses the pinned index and seals blocked selected lanes", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { registerHooks } = await import("node:module");
  const canonicalJson = (value) => {
    if (value === null) return "null";
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "string" || typeof value === "number") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    return `{${Object.keys(value).sort().map(
      (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`,
    ).join(",")}}`;
  };
  const hashJson = (value) =>
    `sha256:${createHash("sha256").update(canonicalJson(value), "utf8").digest("hex")}`;
  const lanes = [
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
  ];
  const selected = new Set(["lexical", "semantic", "citation", "temporal"]);
  const planBase = {
    query_plan_id: "QPLAN-INSTALLED-SEARCH-CLOSURE",
    request_id: "REQ-INSTALLED-SEARCH-CLOSURE",
    request_revision: 1,
    request_input_hash: hashJson({ request: "installed-search-closure" }),
    classification_id: "CLASS-INSTALLED-SEARCH-CLOSURE",
    classification_revision: 1,
    classification_hash: hashJson({ classification: "installed-search-closure" }),
    work_class: "E1",
    classifier_version: "installed-search-closure-test",
    policy_bundle_hash: hashJson({ policy: "installed-search-closure" }),
    insight_id: "INSIGHT-INSTALLED-SEARCH-CLOSURE",
    insight_revision: 1,
    canonical_relation: "stomatal optimization relation",
    forward_queries: ["stomatal optimization"],
    reverse_queries: [],
    null_queries: [],
    boundary_queries: [],
    method_queries: [],
    novelty_queries: [],
    scope_partitions: [],
    retrieval_requirement: "REQUIRED",
    required_lanes: ["lexical", "semantic", "citation", "temporal"],
    lane_decisions: lanes.map((lane) => ({
      lane,
      disposition: selected.has(lane) ? "SELECTED" : "NOT_REQUIRED_FOR_CLASS",
      decision_reason: selected.has(lane) ? "CLASS_FLOOR" : "NOT_REQUIRED_FOR_CLASS",
      evidence_ids: [`DECISION-${lane}`],
    })),
    budget: { max_queries: 1, max_documents: 4, max_seconds: 20 },
    stop_rules: ["bounded top-k lexical search"],
    planner_prompt_hash: hashJson({ prompt: "installed-search-closure" }),
    created_at: "2026-09-01T00:00:00.000Z",
  };
  const plan = { ...planBase, plan_hash: hashJson(planBase) };
  const corpusSnapshotHash = hashJson({ corpus: "installed-search-closure" });
  const queryPlanSchema =
    "https://epistemic-foundry.local/schemas/query-plan.schema.json";
  const stored = [];
  let putBatchCalls = 0;
  const artifactStore = {
    enumerateArtifacts() {
      return [];
    },
    enumerateReceipts() {
      return [{
        artifact_id: plan.query_plan_id,
        receipt_id: `AR-${plan.query_plan_id}`,
        schema_ref: queryPlanSchema,
      }];
    },
    putArtifact(bytes, metadata) {
      const value = JSON.parse(bytes.toString("utf8"));
      stored.push({ metadata, value });
      return { manifest: { artifact_id: metadata.artifact.artifactId } };
    },
    putArtifacts(entries) {
      putBatchCalls += 1;
      return entries.map(({ bytes, metadata }) => this.putArtifact(bytes, metadata));
    },
    resolveReceipt(receiptId) {
      assert.equal(receiptId, `AR-${plan.query_plan_id}`);
      return {
        artifactId: plan.query_plan_id,
        bytes: Buffer.from(canonicalJson(plan), "utf8"),
        manifest: { confidentiality: "internal" },
        receipt: { receipt_id: receiptId, schema_ref: queryPlanSchema },
      };
    },
  };
  const roots = ["data", "plugin", "workspace"].map((label) =>
    mkdtempSync(join(tmpdir(), `ef-search-closure-${label}-`))
  );
  const [pluginData, pluginRoot, workspaceRoot] = roots;
  mkdirSync(join(pluginData, "forge", "retrieval"), { recursive: true });
  writeFileSync(
    join(pluginData, "forge", "retrieval", "paper-curation.sqlite3"),
    "authenticated cached index",
  );
  mkdirSync(join(workspaceRoot, "docs", "papers"), { recursive: true });

  const mockRuntimeUrl = `data:text/javascript,${encodeURIComponent(`
    const canonicalJson = (value) => {
      if (value === null) return "null";
      if (typeof value === "boolean") return value ? "true" : "false";
      if (typeof value === "string" || typeof value === "number") return JSON.stringify(value);
      if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
      return "{" + Object.keys(value).sort().map(
        (key) => JSON.stringify(key) + ":" + canonicalJson(value[key]),
      ).join(",") + "}";
    };
    const hashJson = async (value) => {
      const { createHash } = await import("node:crypto");
      return "sha256:" + createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
    };
    const valueAfter = (args, flag) => args[args.indexOf(flag) + 1];
    export const validateBundledDomainArtifacts = (entries) => {
      for (const entry of entries) JSON.parse(entry.bytes.toString("utf8"));
      return entries.length;
    };
    export const runBundledJsonAsync = async (args) => {
      if (args.includes("--metadata-only")) {
        return { ok: true, status: 0, data: {
          corpus_snapshot_hash: ${JSON.stringify(corpusSnapshotHash)},
        }};
      }
      if (args[1] === "build") {
        throw new Error("a matching authenticated index must not be rebuilt");
      }
      const expression = valueAfter(args, "--expression");
      const queryText = canonicalJson({
        lane: "lexical",
        families: [{ family: "FORWARD", queries: [expression] }],
      });
      const base = {
        receipt_id: "SLR-INSTALLED-SEARCH-CLOSURE-LEXICAL",
        run_id: valueAfter(args, "--run-id"),
        query_plan_id: valueAfter(args, "--query-plan-id"),
        plan_hash: valueAfter(args, "--plan-hash"),
        lane: "lexical",
        receipt_kind: "EXECUTION",
        sentinel_reason: null,
        lane_decision_evidence_ids: [valueAfter(args, "--lane-decision-evidence-id")],
        query_text: queryText,
        query_hash: await hashJson(JSON.parse(queryText)),
        scope_filter: {
          domain: null, population: null, entity_type: null, entity_subtype: null,
          unit_of_analysis: null, setting: null, geography: null, jurisdiction: null,
          language: null, lifecycle_stage: null, spatial_scale: null,
          temporal_scale: null, time_period: null, measurement_time: null,
          intervention_or_exposure: null, comparator: null,
          inclusion_criteria: [], exclusion_criteria: [], conditions: {}, domain_extensions: {},
        },
        corpus_snapshot_hash: ${JSON.stringify(corpusSnapshotHash)},
        index_versions: { lexical: "installed-search-closure-test" },
        result_ids: [], result_count: 0, excluded_count: 0,
        stop_reason: "exhausted_query_plan", search_state: "SEARCHED_NONE",
        recall_proxy: null, errors: [],
        started_at: valueAfter(args, "--started-at"),
        finished_at: valueAfter(args, "--finished-at"),
      };
      return { ok: true, status: 0, data: {
        candidates: [], receipts: [{ ...base, receipt_hash: await hashJson(base) }],
      }};
    };
  `)}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === "./python-runtime.mjs" &&
        context.parentURL?.includes(
          "installed-domain-operations.mjs?search-closure-test",
        )
      ) {
        return { shortCircuit: true, url: mockRuntimeUrl };
      }
      return nextResolve(specifier, context);
    },
  });

  try {
    const { createInstalledDomainOperationExecutor: createExecutor } = await import(
      "../../plugins/epistemic-foundry/src/installed-domain-operations.mjs?search-closure-test"
    );
    const execute = createExecutor({ pluginData, pluginRoot, workspaceRoot });
    const result = await execute({
      artifactStore,
      context: {
        auth: { principal_id: "SVC-TEST", principal_type: "service" },
        generatedAt: "2026-09-01T00:00:00.000Z",
        requestId: "REQ-INSTALLED-SEARCH-CLOSURE-EXECUTE",
        validatedArguments: {
          arguments: {
            corpus_snapshot_hash: corpusSnapshotHash,
            query_plan_id: plan.query_plan_id,
          },
        },
      },
      identities: { receiptId: "RECEIPT-INSTALLED-SEARCH-CLOSURE" },
      lease: {
        lease_id: "CL-INSTALLED-SEARCH-CLOSURE",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
      toolName: "foundry.search.execute",
      validateDomainArtifact: validateBundledDomainArtifact,
    });

    const valuesBySchema = new Map();
    for (const entry of stored) {
      const schemaRef = entry.metadata.receipt.schemaRef;
      valuesBySchema.set(schemaRef, [
        ...(valuesBySchema.get(schemaRef) ?? []),
        entry.value,
      ]);
    }
    const receiptSchema =
      "https://epistemic-foundry.local/schemas/search-lane-receipt.schema.json";
    const certificateSchema =
      "https://epistemic-foundry.local/schemas/search-completeness-certificate.schema.json";
    const biasSchema =
      "https://epistemic-foundry.local/schemas/bias-risk-register.schema.json";
    const runSchema =
      "https://epistemic-foundry.local/schemas/retrieval-run.schema.json";
    const receipts = valuesBySchema.get(receiptSchema);
    assert.equal(receipts.length, 11);
    assert.deepEqual(
      receipts.filter((receipt) => selected.has(receipt.lane)).map(
        (receipt) => [receipt.lane, receipt.search_state],
      ),
      [
        ["lexical", "SEARCHED_NONE"],
        ["semantic", "BLOCKED"],
        ["citation", "BLOCKED"],
        ["temporal", "BLOCKED"],
      ],
    );
    assert.equal(
      receipts.some(
        (receipt) => selected.has(receipt.lane) && receipt.search_state === "UNSEARCHED",
      ),
      false,
    );
    const certificate = valuesBySchema.get(certificateSchema)[0];
    const bias = valuesBySchema.get(biasSchema)[0];
    const retrievalRun = valuesBySchema.get(runSchema)[0];
    assert.equal(certificate.completion_state, "BLOCKED");
    assert.deepEqual(certificate.blocked_lanes, ["semantic", "citation", "temporal"]);
    assert.equal(retrievalRun.bias_risk_register_id, bias.register_id);
    assert.equal(
      retrievalRun.completeness_certificate_hash,
      certificate.certificate_hash,
    );
    assert.ok(result.resultArtifactIds.includes(bias.register_id));
    assert.ok(result.resultArtifactIds.includes(certificate.certificate_id));
    assert.equal(putBatchCalls, 1);
  } finally {
    hooks.deregister();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});
