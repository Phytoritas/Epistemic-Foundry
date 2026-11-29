// A verdict about an artifact and a verdict about the validator are different
// facts, and the surface used to answer both the same way.
//
// `validateBundledDomainArtifact` collapsed every underlying wrapper failure
// into one code. A missing interpreter, an unloadable bundled runtime, a
// failed integrity check and a schema registry that could not answer all
// arrived as `DOMAIN_ARTIFACT_VALIDATION_FAILED`, indistinguishable from an
// artifact that genuinely violates its schema. Three consumers then made that
// collapse visible to an operator:
//
//   1. the mutating handler had no mapping for the code, so it reached the
//      terminal default and answered `INTERNAL`. Because `retryable` is
//      derived from `INTERNAL` in schema-validation.mjs, a permanently broken
//      install told the client to retry forever.
//   2. the plan compiler reported it as `PLAN_COMPILATION_REJECTED`, telling
//      the operator their proposal was bad while the fault was the install.
//   3. the installed domain executor reported it as sealed-state corruption.
//
// These tests pin the split. They deliberately do not assert that a schema
// violation became unavailability: content verdicts must stay content
// verdicts, otherwise the fix would hide real bad data.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createLocalStdioWriteHandlerPort } from "../../packages/plugin-host/src/mcp/write/local-stdio-handler.mjs";
import { mutatingToolDescriptors } from "../../packages/plugin-host/src/mcp/write/catalog-set.mjs";
import { createStorePlanRuntime } from "../../plugins/epistemic-foundry/src/store-plan-runtime.mjs";
import { openContentAddressedArtifactStore } from "../../packages/foundry-kernel/src/artifacts/content-addressed-artifact-store.mjs";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const UNAVAILABLE_CODE = "DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE";

const readSource = (...segments) =>
  readFileSync(join(ROOT, ...segments), "utf8");

const codedError = (code) => {
  const error = new Error(code);
  error.code = code;
  return error;
};

// The wrapper is the only place that knows why validation did not produce a
// judgement, so the split has to start there. Anything that means "the
// validator never ran" belongs to the unavailability code; anything that means
// "these bytes are wrong" must not.
test("only a validator that never judged reports unavailability", () => {
  const runtime = readSource(
    "plugins",
    "epistemic-foundry",
    "src",
    "python-runtime.mjs",
  );
  const set = runtime.slice(runtime.indexOf("const VALIDATOR_UNAVAILABLE_CODES = new Set(["));
  const body = set.slice(0, set.indexOf("]);"));

  for (const code of [
    "PYTHON_INTERPRETER_NOT_FOUND",
    "PYTHON_VERSION_UNSUPPORTED",
    "RUNTIME_INTEGRITY_FAILED",
    "BUNDLED_IMPORT_FAILED",
    "BUNDLED_VALIDATION_FAILED",
    "ARTIFACT_SCHEMA_UNAVAILABLE",
  ]) {
    assert.ok(
      body.includes(code),
      `${code} means the validator could not run, not that the artifact is bad`,
    );
  }

  // A schema violation and malformed bytes are statements about the artifact.
  // If these ever join the set, a genuinely invalid artifact would be reported
  // as a broken install and the operator would never learn their data is wrong.
  for (const code of ["ARTIFACT_VALIDATION_FAILED", "ARTIFACT_INPUT_INVALID"]) {
    assert.equal(
      body.includes(code),
      false,
      `${code} is a verdict about the artifact and must stay one`,
    );
  }
});

// The handler is the last place the code can be classified. This drives the
// real handler rather than asserting on source shape, because a mapping that
// exists but is unreachable would still leave the client retrying.
test("a broken validator answers unavailability, never a retryable internal fault", async () => {
  const descriptor = mutatingToolDescriptors()[0];
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: Object.freeze({
      authenticate: (admission) => ({
        principal_id: "AG-VALIDATOR-AVAILABILITY",
        principal_type: "agent",
        workspace_id: admission.workspace_id,
        capabilities: [admission.required_capability],
      }),
    }),
    dispatchPort: Object.freeze({
      execute() {
        throw codedError(UNAVAILABLE_CODE);
      },
    }),
    clock: () => "2026-08-29T00:00:00.000Z",
  });

  const result = await handler.call(
    descriptor.name,
    {
      workspace_id: "paper-curation",
      dry_run: false,
      expected_revision: "1",
      idempotency_key: "validator-availability-key",
      approval_record_ids: [],
      target_ref: "SESSION-VALIDATOR-AVAILABILITY",
      arguments: {
        session_id: "SESSION-VALIDATOR-AVAILABILITY",
        to_phase: "FRAME",
        transition_request_artifact_id: "ART-VALIDATOR-AVAILABILITY",
      },
    },
    "REQ-VALIDATOR-AVAILABILITY",
  );

  // The unavailability answer is success-shaped and self-describing: it states
  // that the runtime could not serve the request, without claiming anything
  // about the caller's arguments.
  assert.equal(result.isError, false);
  assert.equal(result.envelope.read_model_state, "UNAVAILABLE");
  assert.equal(result.envelope.error_code, undefined);
  assert.ok(
    typeof result.envelope.degradation_reason === "string" &&
      result.envelope.degradation_reason.length > 0,
  );
});

// The plan compiler owns two outcomes and used to conflate them: a proposal it
// refuses, and a compiler that could not run at all. Only the first is fixed by
// editing the proposal.
test("the plan compiler separates a refused plan from an unusable validator", () => {
  const spec = Object.freeze({
    name: "foundry.search.plan",
    annotations: Object.freeze({
      dataSchemaRefs: Object.freeze([
        "https://epistemic-foundry.local/schemas/query-plan.schema.json",
      ]),
    }),
  });
  const context = Object.freeze({
    authentication: Object.freeze({ principal_id: "AG-VALIDATOR-AVAILABILITY" }),
    generatedAt: "2026-08-29T00:00:00.000Z",
    spec,
    validatedArguments: Object.freeze({
      workspace_id: "paper-curation",
      idempotency_key: "validator-availability-plan",
      insight_id: "INS-VALIDATOR-AVAILABILITY",
      proposal: Object.freeze({ query_plan_id: "QP-VALIDATOR-AVAILABILITY" }),
    }),
  });

  const openPlanStore = () => {
    throw new Error("the plan store must never be opened after validation fails");
  };

  // An unusable validator must travel intact so the handler can report the
  // install, not the proposal.
  const unavailable = createStorePlanRuntime({
    openPlanStore,
    validateDomainArtifact: () => {
      throw codedError(UNAVAILABLE_CODE);
    },
  });
  assert.throws(
    () => unavailable.compile(context),
    (error) => error.code === UNAVAILABLE_CODE,
    "a validator that could not run must not be reported as a refused plan",
  );

  // A genuine content refusal keeps its own sealed verdict.
  const rejected = createStorePlanRuntime({
    openPlanStore,
    validateDomainArtifact: () => {
      throw codedError("DOMAIN_ARTIFACT_VALIDATION_FAILED");
    },
  });
  assert.throws(
    () => rejected.compile(context),
    (error) => error.code === "PLAN_COMPILATION_REJECTED",
    "an artifact the validator judged and refused is still a refused plan",
  );
});

// The installed domain executor reads sealed artifacts back. Reporting an
// unusable validator as corruption accuses stored evidence of a fault it does
// not have, and sends the operator looking in the wrong place.
test("stored-artifact readback does not blame corruption for a broken validator", () => {
  const operations = readSource(
    "plugins",
    "epistemic-foundry",
    "src",
    "installed-domain-operations.mjs",
  );
  const parser = operations.slice(operations.indexOf("const parseArtifact = ("));
  const body = parser.slice(0, parser.indexOf("\n};\n"));
  assert.ok(
    body.includes(UNAVAILABLE_CODE),
    "an unusable validator must keep its own code instead of becoming corruption",
  );
  // The corruption verdict must stay reachable for artifacts that really were
  // judged and refused.
  assert.ok(body.includes("failIntegrity"));

  // A read that failed for a reason other than absence proves nothing about
  // whether a cited evidence artifact exists.
  const evidence = operations.slice(
    operations.indexOf("for (const evidenceId of briefEvidenceIds) {"),
  );
  const evidenceBody = evidence.slice(0, evidence.indexOf("\n  }\n"));
  assert.ok(
    evidenceBody.includes("ARTIFACT_NOT_FOUND"),
    "only a genuinely absent record supports the missing-evidence verdict",
  );
});

// An identity D03 can never address is a caller mistake that is knowable
// before any store work begins. The evolution qualification worker accepted
// resolved_refs[].logical_id up to 512 characters and seed genome IDs with no
// bound at all, then handed both to D03, where the refusal resurfaced as
// EVOLUTION_RUN_ARTIFACT_UNAVAILABLE — an infrastructure verdict for an input
// no infrastructure could ever satisfy.
//
// The usable range is narrower than D03's own 3..128, because every staged
// identity also derives a receipt named "AR-" + id which is bounded by the
// same rule. This measures the real store rather than trusting the constant.
test("the evolution identity bound is the one D03 actually enforces", () => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "ef-evolution-identity-")),
  );
  const store = openContentAddressedArtifactStore(root);
  const verdict = (id) => {
    try {
      store.readArtifact(id);
      return "resolved";
    } catch (error) {
      return error.code;
    }
  };
  const receiptVerdict = (id) => {
    try {
      store.readReceipt(`AR-${id}`);
      return "resolved";
    } catch (error) {
      return error.code;
    }
  };

  // Below the floor and above the ceiling, D03 refuses the identity itself.
  assert.equal(verdict("A".repeat(2)), "INVALID_INPUT");
  assert.equal(verdict("A".repeat(129)), "INVALID_INPUT");
  // Inside the range the identity is addressable; it is simply absent.
  assert.equal(verdict("A".repeat(3)), "ARTIFACT_NOT_FOUND");
  assert.equal(verdict("A".repeat(125)), "ARTIFACT_NOT_FOUND");
  // The derived receipt is what actually lowers the ceiling to 125.
  assert.equal(receiptVerdict("A".repeat(125)), "ARTIFACT_RECEIPT_NOT_FOUND");
  assert.equal(receiptVerdict("A".repeat(126)), "INVALID_INPUT");

  const worker = readSource(
    "packages",
    "foundry-kernel",
    "src",
    "integrations",
    "evolution-promotion",
    "evolution-run-qualification-worker.mjs",
  );
  assert.ok(worker.includes("const D03_IDENTITY_MIN = 3;"));
  assert.ok(
    worker.includes("const D03_IDENTITY_MAX = 128 - D03_RECEIPT_PREFIX.length;"),
    "the worker ceiling must be derived from the receipt prefix, not guessed",
  );
  // The two identities that reach D03 must use the bounded helper.
  assert.ok(
    worker.includes(
      "const referenceId = requireStorableIdentity(\n      readDataProperty(reference, \"logical_id\"),",
    ),
    "logical_id must be bounded before it becomes an artifact identity",
  );
  assert.ok(
    worker.includes(
      "const expectedSeedIds = requireUniqueStorableIdentities(",
    ),
    "seed genome IDs must be bounded before they become artifact identities",
  );
  // The looser list helper stays available for values that are labels, not
  // identities: narrowing those would refuse legitimate input.
  assert.ok(worker.includes("const requireUniqueStrings = ("));
});
