// Regression coverage for the boundary between the sealed T02 input schemas and
// the mutation workers that consume them.
//
// A caller can only correct an argument the schema describes. When a worker
// enforces a stricter rule than its own input schema, the extra rejection is
// still a caller error, but it used to reach the MCP surface through the
// terminal fallback in local-stdio-handler.mjs and was reported as
// `INTERNAL` with `retryable: true`. Retrying identical bytes can never
// succeed, so a compliant client would retry until its budget ran out.
//
// Two defects produced that shape and both are pinned here:
//   1. the handler had no mapping for the worker input codes, and
//   2. `foundry.work.classify` sealed records that violate the canonical
//      EpistemicWorkClassification schema, which `foundry.session.open` then
//      refused to read back.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  classify_epistemic_work,
} from "../../packages/foundry-kernel/src/forge/classifier/classification-committer.mjs";
import {
  createSessionOpenRuntimeRequest,
} from "../../packages/foundry-kernel/src/forge/session/session-open-worker.mjs";
import {
  createSessionTransitionRuntimeRequest,
} from "../../packages/foundry-kernel/src/forge/session/session-transition-worker.mjs";
import { createLocalStdioWriteHandlerPort } from "../../packages/plugin-host/src/mcp/write/local-stdio-handler.mjs";
import { mutatingToolDescriptors } from "../../packages/plugin-host/src/mcp/write/catalog-set.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

const readJson = (...segments) =>
  JSON.parse(readFileSync(join(ROOT, ...segments), "utf8"));

const classificationArguments = (overrides = {}) => {
  const requestText = overrides.request_text ?? "contract symmetry probe";
  return {
    run_id: overrides.run_id ?? "RUN-CONTRACT-SYMMETRY",
    request_id: overrides.request_id ?? "REQ-CONTRACT-SYMMETRY",
    request_text: requestText,
    request_input_hash: `sha256:${sha256Hex(requestText)}`,
    classifier_version: "4.0.1-f01.1",
    policy_bundle_hash: `sha256:${sha256Hex("policy-contract-symmetry")}`,
    policy_bundle_signals: ["LOOKUP"],
    typed_request_metadata: { signals: ["LOOKUP"] },
    deterministic_detector_signals: ["LOOKUP"],
    llm_signal_proposals: [],
    missing_contract_flags: [],
  };
};

// The classifier seals the record that later readers must accept. When it
// allowed a two-character request_id, `foundry.work.classify` succeeded and
// `foundry.session.open` then rejected the very record the same surface had
// just sealed, with no argument the caller could fix.
test("the classifier refuses records its own canonical schema would reject", () => {
  const schema = readJson("schemas", "epistemic-work-classification.schema.json");
  const bound = schema.properties.request_id;
  assert.equal(bound.minLength, 3);
  assert.equal(bound.maxLength, 128);

  const tooShort = "R".repeat(bound.minLength - 1);
  assert.throws(
    () => classify_epistemic_work(classificationArguments({ request_id: tooShort })),
    (error) => error.code === "INVALID_INPUT" && /request_id/u.test(error.message),
  );

  const tooLong = "R".repeat(bound.maxLength + 1);
  assert.throws(
    () => classify_epistemic_work(classificationArguments({ request_id: tooLong })),
    (error) => error.code === "INVALID_INPUT" && /request_id/u.test(error.message),
  );

  const accepted = classify_epistemic_work(
    classificationArguments({ request_id: "R".repeat(bound.minLength) }),
  );
  assert.equal(accepted.request_id.length, bound.minLength);
});

// run_id is not a free-form ledger label on this route. MASTER_SPEC.md requires
// the session OPEN worker to derive run_spec_id from the sealed classification's
// ledger run_id without caller relabelling, and forge-session-state.schema.json
// bounds run_spec_id to 3..128. A classification sealed under a shorter run_id
// is therefore permanently unopenable, so the classify boundary must refuse it
// rather than create an immutable record with no reachable successor.
test("run_id honours the run_spec_id bound it is derived into", () => {
  const toolSchema = readJson(
    "contracts",
    "mcp",
    "t02",
    "schemas",
    "tools",
    "work-classify.input.schema.json",
  );
  const sessionSchema = readJson("schemas", "forge-session-state.schema.json");
  const runSpecBound = sessionSchema.properties.run_spec_id;

  assert.equal(
    toolSchema.properties.arguments.properties.run_id.minLength,
    runSpecBound.minLength,
  );
  assert.equal(
    toolSchema.properties.arguments.properties.run_id.maxLength,
    runSpecBound.maxLength,
  );

  for (const rejected of ["R", "R2", "R".repeat(runSpecBound.maxLength + 1)]) {
    assert.throws(
      () => classify_epistemic_work(classificationArguments({ run_id: rejected })),
      (error) => error.code === "INVALID_INPUT" && /run_id/u.test(error.message),
      `run_id of length ${rejected.length} must not seal a classification`,
    );
  }

  const accepted = classify_epistemic_work(
    classificationArguments({ run_id: "R".repeat(runSpecBound.minLength) }),
  );
  assert.equal(accepted.run_id.length, runSpecBound.minLength);
});

// Timestamps remain a genuine asymmetry: the transport schema accepts any
// RFC 3339 date-time, including leap seconds and lowercase designators, while
// the durable record requires the canonical millisecond UTC form. That is a
// caller error, so it must be reported as one.
test("schema-valid timestamps the worker rejects raise the caller input code", () => {
  const openRequest = (requestedAt) =>
    createSessionOpenRuntimeRequest({
      auth: {
        principal_id: "SVC-PLUGIN-ALPHA-LOCAL-STDIO",
        principal_type: "service",
        workspace_id: "WS-CONTRACT-SYMMETRY",
      },
      requestId: "REQ-CONTRACT-SYMMETRY-OPEN",
      generatedAt: "2026-08-29T00:00:00.000Z",
      validatedArguments: {
        workspace_id: "WS-CONTRACT-SYMMETRY",
        dry_run: true,
        expected_revision: null,
        idempotency_key: "contract-symmetry-open",
        approval_record_ids: [],
        target_ref: "SESSION-CONTRACT-SYMMETRY",
        arguments: {
          session_id: "SESSION-CONTRACT-SYMMETRY",
          classification_id: `EWC-${"0".repeat(64)}`,
          corpus_snapshot_hash: `sha256:${"0".repeat(64)}`,
          actor: {
            actor_id: "SVC-PLUGIN-ALPHA-LOCAL-STDIO",
            actor_type: "service",
            role: "operator",
          },
          requested_at: requestedAt,
        },
      },
    });

  assert.doesNotThrow(() => openRequest("2026-08-29T00:00:00.000Z"));

  for (const requestedAt of [
    "2026-08-29t00:00:00.000z",
    "2026-06-30T23:59:60Z",
    "0000-01-01T00:00:00+14:00",
  ]) {
    assert.throws(
      () => openRequest(requestedAt),
      (error) => error.code === "SESSION_OPEN_INPUT_INVALID",
      `${requestedAt} must raise the caller input code`,
    );
  }
});

// The handler is the last place these codes can be classified. Every worker
// input code must be mapped, otherwise a caller error reaches the client as a
// retryable internal fault.
test("every worker input code is mapped away from the retryable fallback", () => {
  const handler = readFileSync(
    join(
      ROOT,
      "packages",
      "plugin-host",
      "src",
      "mcp",
      "write",
      "local-stdio-handler.mjs",
    ),
    "utf8",
  );
  const inputSet = handler.slice(
    handler.indexOf("const DISPATCH_INPUT_INVALID_CODES = new Set(["),
  );
  const inputBody = inputSet.slice(0, inputSet.indexOf("]);"));
  for (const code of [
    "SESSION_OPEN_INPUT_INVALID",
    "SESSION_TRANSITION_INPUT_INVALID",
    "WORK_CLASSIFICATION_INPUT_INVALID",
  ]) {
    assert.ok(inputBody.includes(code), `${code} must map to INVALID_INPUT`);
  }
  // A sealed artifact of another type is a caller mistake, not corruption.
  assert.ok(inputBody.includes("SESSION_TRANSITION_ARTIFACT_NOT_A_REQUEST"));

  const notFoundSet = handler.slice(handler.indexOf("const NOT_FOUND_CODES = new Set(["));
  const notFoundBody = notFoundSet.slice(0, notFoundSet.indexOf("]);"));
  for (const code of [
    "SESSION_OPEN_CLASSIFICATION_NOT_FOUND",
    "SESSION_TRANSITION_ARTIFACT_NOT_FOUND",
    "SESSION_TRANSITION_SESSION_NOT_FOUND",
  ]) {
    assert.ok(notFoundBody.includes(code), `${code} must map to NOT_FOUND`);
  }

  // Infrastructure codes must stay out of the caller lanes.
  for (const code of [
    "SESSION_OPEN_CLASSIFICATION_UNAVAILABLE",
    "SESSION_TRANSITION_ARTIFACT_UNAVAILABLE",
  ]) {
    assert.equal(inputBody.includes(code), false, `${code} is not a caller error`);
    assert.equal(notFoundBody.includes(code), false, `${code} is not an absence`);
  }
});

// The transition worker must keep a missing artifact distinguishable from an
// unreadable one, mirroring the session OPEN classification split.
test("a missing transition artifact is distinguishable from an unreadable one", () => {
  const source = readFileSync(
    join(
      ROOT,
      "packages",
      "foundry-kernel",
      "src",
      "forge",
      "session",
      "session-transition-worker.mjs",
    ),
    "utf8",
  );
  const resolver = source.slice(
    source.indexOf("const resolveTransitionRequestArtifact = ("),
  );
  const body = resolver.slice(0, resolver.indexOf("\n};\n"));
  assert.ok(body.includes("ARTIFACT_NOT_FOUND"));
  assert.ok(body.includes("SESSION_TRANSITION_ARTIFACT_NOT_FOUND"));
  assert.ok(body.includes("SESSION_TRANSITION_ARTIFACT_UNAVAILABLE"));
  // Pointing at a real artifact of the wrong type is a third, distinct case:
  // it must not be reported as storage corruption.
  assert.ok(body.includes("SESSION_TRANSITION_ARTIFACT_NOT_A_REQUEST"));
  // The corruption code stays reachable for bindings the store itself broke.
  assert.ok(body.includes("SESSION_TRANSITION_ARTIFACT_INVALID"));
});

// D03 is the authority on artifact identity: readArtifact and readManifest both
// run requireBoundedId, which refuses anything outside 3..128 characters. The
// transport schema and the worker used to accept a single character, so the
// store's own INVALID_INPUT surfaced through SESSION_TRANSITION_ARTIFACT_
// UNAVAILABLE and reached the client as a retryable INTERNAL, even though no
// artifact of that length can ever exist. Both boundaries must now refuse it.
test("transition artifact references honour the D03 identity bound", () => {
  const toolSchema = readJson(
    "contracts",
    "mcp",
    "t02",
    "schemas",
    "tools",
    "session-transition.input.schema.json",
  );
  const artifactRef =
    toolSchema.properties.arguments.properties.transition_request_artifact_id;
  assert.equal(artifactRef.minLength, 3);
  assert.equal(artifactRef.maxLength, 128);

  const transitionRequest = (artifactId) =>
    createSessionTransitionRuntimeRequest({
      auth: {
        principal_id: "SVC-PLUGIN-ALPHA-LOCAL-STDIO",
        principal_type: "service",
        workspace_id: "WS-CONTRACT-SYMMETRY",
      },
      requestId: "REQ-CONTRACT-SYMMETRY-TRANSITION",
      generatedAt: "2026-08-29T00:00:00.000Z",
      validatedArguments: {
        workspace_id: "WS-CONTRACT-SYMMETRY",
        dry_run: true,
        expected_revision: "0",
        idempotency_key: "contract-symmetry-transition",
        approval_record_ids: [],
        target_ref: "SESSION-CONTRACT-SYMMETRY",
        arguments: {
          session_id: "SESSION-CONTRACT-SYMMETRY",
          to_phase: "FRAME",
          transition_request_artifact_id: artifactId,
        },
      },
    });

  assert.doesNotThrow(() => transitionRequest("FTR-CONTRACT-SYMMETRY"));

  for (const rejected of ["A", "AB", "A".repeat(artifactRef.maxLength + 1)]) {
    assert.throws(
      () => transitionRequest(rejected),
      (error) => error.code === "SESSION_TRANSITION_INPUT_INVALID",
      `an artifact reference of length ${rejected.length} must be a caller error`,
    );
  }
});

// The approvals are verified before a lease is ever issued, so a lease whose
// scope, capability, approval binding or validity window no longer holds is a
// lease fault. The canonical Python service raises LEASE_INVALID for exactly
// that condition; reporting it as APPROVAL_DENIED told the caller to repair an
// approval record that was never at fault.
test("a broken capability lease reports the lease subcode, not an approval one", () => {
  const runtime = readFileSync(
    join(
      ROOT,
      "plugins",
      "epistemic-foundry",
      "src",
      "store-domain-mutation-runtime.mjs",
    ),
    "utf8",
  );
  const guard = runtime.slice(runtime.indexOf("const requireUsableLease = ("));
  const body = guard.slice(0, guard.indexOf("\n};\n"));
  assert.ok(
    body.includes('"LEASE_INVALID"'),
    "an unusable lease must raise the lease subcode",
  );
  assert.equal(
    body.includes('"APPROVAL_DENIED"'),
    false,
    "a lease fault must not be reported as an approval refusal",
  );

  // The closed subcode enum and the Python projection must both carry it.
  const details = readJson(
    "contracts",
    "mcp",
    "t02",
    "schemas",
    "mutation-error-details.schema.json",
  );
  assert.ok(details.properties.mutation_error_code.enum.includes("LEASE_INVALID"));
});

// The Node and Python mutating surfaces answer the same closed subcodes, so a
// client must not receive a different top-level code depending on which one it
// reached. Python encodes the projection as a literal table; this drives the
// installed Node handler for real and compares the observed envelopes against
// it, because a source-shape assertion cannot catch a divergent projection.
test("both mutating surfaces project the closed subcodes onto the same code", async () => {
  const service = readFileSync(
    join(
      ROOT,
      "src",
      "epistemic_foundry",
      "application",
      "mcp_mutating",
      "service.py",
    ),
    "utf8",
  );
  const table = service.slice(service.indexOf("MUTATION_ERROR_MAPPING: Final = {"));
  const expected = new Map(
    [...table.slice(0, table.indexOf("}")).matchAll(/"([A-Z_]+)":\s*"([A-Z_]+)"/gu)].map(
      (match) => [match[1], match[2]],
    ),
  );
  assert.equal(expected.size, 9, "the Python mapping must stay a closed table");

  // The two unresolved-effect subcodes are produced by the Node handler from a
  // different worker vocabulary, so only the directly named subcodes are driven.
  const driven = [...expected.keys()].filter(
    (code) => code !== "EFFECT_RECONCILING" && code !== "RECONCILIATION_FAILED",
  );
  const descriptor = mutatingToolDescriptors()[0];
  const argumentsObject = {
    workspace_id: "paper-curation",
    dry_run: false,
    expected_revision: "1",
    idempotency_key: "contract-symmetry-key",
    approval_record_ids: [],
    target_ref: "SESSION-CONTRACT-SYMMETRY",
    arguments: {
      session_id: "SESSION-CONTRACT-SYMMETRY",
      to_phase: "FRAME",
      transition_request_artifact_id: "ART-CONTRACT-SYMMETRY",
    },
  };

  for (const subcode of driven) {
    // REVISION_CONFLICT is the one subcode the workers name differently.
    const workerCode =
      subcode === "REVISION_CONFLICT" ? "SESSION_TRANSITION_REVISION_CONFLICT" : subcode;
    const handler = createLocalStdioWriteHandlerPort({
      callerAuthorityPort: Object.freeze({
        authenticate: (admission) => ({
          principal_id: "AG-CONTRACT-SYMMETRY",
          principal_type: "agent",
          workspace_id: admission.workspace_id,
          capabilities: [admission.required_capability],
        }),
      }),
      dispatchPort: Object.freeze({
        execute() {
          const error = new Error("worker detail");
          error.code = workerCode;
          throw error;
        },
      }),
      clock: () => "2026-08-29T00:00:00.000Z",
    });

    const result = await handler.call(
      descriptor.name,
      argumentsObject,
      `REQ-SYMMETRY-${subcode}`,
    );

    assert.equal(result.isError, true, subcode);
    assert.equal(result.envelope.error_code, expected.get(subcode), subcode);
    assert.equal(result.envelope.details.mutation_error_code, subcode, subcode);
    // Only INTERNAL is retryable, and no subcode in this set maps to it.
    assert.equal(result.envelope.retryable, false, subcode);
  }
});
