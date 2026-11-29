// T02 composed MCP write surface: catalog composition and mutating framing.
//
// Authorized by HD-EF4-T02-SCOPE-20260801-002.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  LOCAL_INSTALLED_SERVICE_CAPABILITIES,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
} from "../../packages/foundry-kernel/src/capabilities/local-installed-service-profile.mjs";
import {
  CATALOG_SET_ID,
  GLOBAL_EXACT_COUNT,
  catalogSetMetadata,
  isMutatingTool,
  mergedToolDescriptors,
  mutatingToolDescriptors,
} from "../../packages/plugin-host/src/mcp/write/catalog-set.mjs";
import {
  composedHandlerPort,
  composedToolCount,
  handleHttpPost,
  handleJsonrpc,
  isSuccessfulMutation,
  serveStdio,
} from "../../packages/plugin-host/src/mcp/write/adapter.mjs";
import { INITIALIZE_PROTOCOL_VERSIONS } from "../../packages/plugin-host/src/mcp/read/mcp-server.mjs";
import {
  MutationInputError,
  snapshotCanonicalJson,
  validateArguments,
} from "../../packages/plugin-host/src/mcp/write/schema-validation.mjs";
import { MutationAdmissionError } from "../../packages/plugin-host/src/mcp/write/admission.mjs";
import { createLocalStdioWriteHandlerPort } from "../../packages/plugin-host/src/mcp/write/local-stdio-handler.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SEALED_PROJECTION = JSON.parse(
  readFileSync(join(ROOT, "packages/plugin-host/src/mcp/generated/tool-descriptors.json"), "utf8"),
);

const createExplicitTestCallerAuthorityPort = ({ workspaceId }) =>
  Object.freeze({
    authenticate: Object.freeze(() =>
      Object.freeze({
        principal_id: LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
        principal_type: LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
        workspace_id: workspaceId,
        capabilities: Object.freeze([...LOCAL_INSTALLED_SERVICE_CAPABILITIES]),
      })),
  });

function successPort(mutation) {
  return {
    calls: [],
    async call(toolName, args, requestId) {
      this.calls.push({ toolName, args, requestId });
      return {
        envelope: { tool: toolName, data: mutation === null ? null : { mutation } },
        isError: false,
      };
    },
  };
}

test("the composed surface exposes exactly 13 + 11 unique tools", () => {
  const merged = mergedToolDescriptors();
  const names = merged.map((tool) => tool.name);

  assert.equal(merged.length, 24);
  assert.equal(merged.length, GLOBAL_EXACT_COUNT);
  assert.equal(merged.length, composedToolCount());
  assert.equal(new Set(names).size, 24);
});

test("merge order places the sealed projection first and unchanged", () => {
  const merged = mergedToolDescriptors();
  const sealedNames = SEALED_PROJECTION.tools.map((tool) => tool.name);

  assert.deepEqual(
    merged.slice(0, sealedNames.length).map((tool) => tool.name),
    sealedNames,
  );
  assert.deepEqual(merged.slice(0, sealedNames.length), SEALED_PROJECTION.tools);
});

test("the mutating half is exactly the eleven T02 tools", () => {
  const mutating = mutatingToolDescriptors();

  assert.equal(mutating.length, 11);
  for (const tool of mutating) {
    assert.equal(tool.annotations.sideEffectClass, "MUTATING_EFFECT");
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(isMutatingTool(tool.name), true);
  }
  for (const tool of SEALED_PROJECTION.tools) {
    assert.equal(isMutatingTool(tool.name), false);
  }
});

test("catalog set metadata carries counts and order but no tool name", () => {
  const metadata = catalogSetMetadata();
  const text = JSON.stringify(metadata);

  assert.equal(metadata.set_id, CATALOG_SET_ID);
  assert.deepEqual(
    metadata.merge_order,
    metadata.catalogs.map((entry) => entry.catalog_id),
  );
  assert.equal(
    metadata.catalogs.reduce((total, entry) => total + entry.exact_count, 0),
    GLOBAL_EXACT_COUNT,
  );
  for (const tool of mergedToolDescriptors()) {
    assert.equal(text.includes(tool.name), false, tool.name);
  }
});

test("tools/list returns the composed table", async () => {
  const response = await handleJsonrpc(
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    successPort({ effect_status: "SUCCEEDED", dry_run: false }),
  );

  assert.equal(response.result.tools.length, 24);
  assert.deepEqual(response.result.tools, mergedToolDescriptors());
});

test("tools/list honors a complete server-owned workspace projection", async () => {
  const projected = mergedToolDescriptors().map((descriptor) => {
    const inputSchema = structuredClone(descriptor.inputSchema);
    delete inputSchema.properties.workspace_id;
    inputSchema.required = inputSchema.required.filter(
      (field) => field !== "workspace_id",
    );
    return { ...descriptor, inputSchema };
  });
  const port = successPort(null);
  port.toolDescriptors = () => projected;

  const response = await handleJsonrpc(
    { jsonrpc: "2.0", id: 101, method: "tools/list" },
    port,
  );

  assert.equal(response.result.tools.length, 24);
  for (const descriptor of response.result.tools) {
    assert.equal(Object.hasOwn(descriptor.inputSchema.properties, "workspace_id"), false);
    assert.equal(descriptor.inputSchema.required.includes("workspace_id"), false);
  }
});

test("tools/list maps an invalid installed projection to an internal error", async () => {
  const port = successPort(null);
  port.toolDescriptors = () => [];

  const response = await handleJsonrpc(
    { jsonrpc: "2.0", id: 102, method: "tools/list" },
    port,
  );

  assert.equal(response.result, undefined);
  assert.deepEqual(response.error, {
    code: -32603,
    message: "installed MCP descriptor projection is unavailable",
  });
});

test("initialize describes the composed surface", async () => {
  const response = await handleJsonrpc(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {
        protocolVersion: INITIALIZE_PROTOCOL_VERSIONS[0],
        capabilities: {},
        clientInfo: { name: "t02-test", version: "1" },
      },
    },
    successPort(null),
  );

  assert.match(response.result.instructions, /MUTATING_EFFECT/);
  assert.match(response.result.instructions, /reconciliation_required/);
  assert.equal(response.result.capabilities.tools.listChanged, false);
});

test("a committed mutation is framed as a successful call", async () => {
  const tool = mutatingToolDescriptors()[0].name;
  const response = await handleJsonrpc(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: tool, arguments: {} } },
    successPort({ effect_status: "SUCCEEDED", dry_run: false }),
  );

  assert.equal(response.result.isError, false);
});

test("an intentional dry run is framed as a successful call", async () => {
  const tool = mutatingToolDescriptors()[0].name;
  const response = await handleJsonrpc(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: tool, arguments: {} } },
    successPort({ effect_status: "NOT_EXECUTED", dry_run: true }),
  );

  assert.equal(response.result.isError, false);
});

test("an unresolved or failed effect is never framed as success", async () => {
  const tool = mutatingToolDescriptors()[0].name;

  for (const status of ["UNKNOWN", "FAILED", "ROLLED_BACK"]) {
    const response = await handleJsonrpc(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: tool, arguments: {} } },
      successPort({ effect_status: status, dry_run: false }),
    );

    assert.equal(response.result.isError, true, status);
    assert.equal(response.result.structuredContent.data.mutation.effect_status, status);
  }
});

test("a non-dry-run NOT_EXECUTED is never framed as success", () => {
  assert.equal(
    isSuccessfulMutation({ data: { mutation: { effect_status: "NOT_EXECUTED", dry_run: false } } }),
    false,
  );
  assert.equal(isSuccessfulMutation({ data: null }), false);
  assert.equal(isSuccessfulMutation({}), false);
});

test("a sealed read tool keeps the port's own isError verdict", async () => {
  const tool = SEALED_PROJECTION.tools[0].name;
  const port = successPort({ effect_status: "UNKNOWN", dry_run: false });

  const response = await handleJsonrpc(
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: tool, arguments: {} } },
    port,
  );

  assert.equal(response.result.isError, false);
});

test("an error envelope stays an error through the wrapper", async () => {
  const port = {
    async call() {
      return { envelope: { error_code: "UNAUTHORIZED" }, isError: true };
    },
  };
  const wrapped = composedHandlerPort(port);

  const outcome = await wrapped.call(mutatingToolDescriptors()[0].name, {}, "req");

  assert.equal(outcome.isError, true);
});

test("HTTP POST /mcp round-trips the composed table", async () => {
  const result = await handleHttpPost({
    path: "/mcp",
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
    headers: { "content-type": "application/json" },
    handlerPort: successPort(null),
  });

  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.body).result.tools.length, 24);
});

test("HTTP transport keeps the sealed framing rules", async () => {
  const port = successPort(null);

  assert.equal((await handleHttpPost({ path: "/other", body: "{}", headers: {}, handlerPort: port })).status, 404);
  assert.equal(
    (await handleHttpPost({ path: "/mcp", body: "{}", headers: { "content-type": "text/plain" }, handlerPort: port })).status,
    415,
  );
  assert.equal(
    (await handleHttpPost({ path: "/mcp", body: "{", headers: { "content-type": "application/json" }, handlerPort: port })).status,
    400,
  );
  const notification = await handleHttpPost({
    path: "/mcp",
    body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list" }),
    headers: { "content-type": "application/json" },
    handlerPort: port,
  });
  assert.equal(notification.status, 202);
});

test("STDIO serves the composed table line by line", async () => {
  const written = [];
  const lines = [
    JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list" }),
    "",
    JSON.stringify({ jsonrpc: "2.0", method: "tools/list" }),
  ];

  const handled = await serveStdio(lines, (line) => written.push(line), successPort(null));

  assert.equal(handled, 1);
  assert.equal(JSON.parse(written[0]).result.tools.length, 24);
});

test("an unknown method is rejected by the sealed framing", async () => {
  const response = await handleJsonrpc(
    { jsonrpc: "2.0", id: 9, method: "tools/teleport" },
    successPort(null),
  );

  assert.equal(response.error.code, -32601);
  assert.equal(response.result, undefined);
});

const GENERATED_AT = "2026-08-21T00:00:00.000Z";
const SHA256 = `sha256:${"a".repeat(64)}`;
const T02_DESCRIPTORS = mutatingToolDescriptors();
const APPENDED_TARGET_FIELDS = Object.freeze(["request_id", "session_id"]);
const TARGET_FIELD_BY_TOOL = new Map(
  T02_DESCRIPTORS.slice(-APPENDED_TARGET_FIELDS.length).map(
    (descriptor, index) => [descriptor.name, APPENDED_TARGET_FIELDS[index]],
  ),
);

const clone = (value) => structuredClone(value);

function sampleString(schema) {
  if (schema.format === "date-time") return GENERATED_AT;
  if (typeof schema.pattern === "string" && schema.pattern.startsWith("^sha256:")) {
    return SHA256;
  }
  if (schema.pattern === "^(?:0|[1-9][0-9]*)(?![\\s\\S])") return "0";
  const length = Math.max(schema.minLength ?? 0, 1);
  return "x".repeat(Math.min(length, schema.maxLength ?? length));
}

function sampleForSchema(schema) {
  if (Object.hasOwn(schema, "const")) return clone(schema.const);
  if (Array.isArray(schema.enum)) return clone(schema.enum[0]);
  const declared = Array.isArray(schema.type) ? schema.type : [schema.type];
  const type = declared[0];
  if (type === "object") {
    const value = {};
    for (const key of schema.required ?? []) {
      value[key] = sampleForSchema(schema.properties[key]);
    }
    return value;
  }
  if (type === "array") return [];
  if (type === "boolean") return false;
  if (type === "integer") return Math.max(schema.minimum ?? 0, 0);
  if (type === "number") return schema.minimum ?? 0.25;
  if (type === "string") return sampleString(schema);
  if (type === "null") return null;
  return null;
}

function validArguments(descriptor = T02_DESCRIPTORS[0]) {
  const argumentsObject = sampleForSchema(descriptor.inputSchema);
  const targetField = TARGET_FIELD_BY_TOOL.get(descriptor.name);
  if (targetField !== undefined) {
    argumentsObject.target_ref = argumentsObject.arguments[targetField];
  }
  return argumentsObject;
}

function successPayload(argumentsObject) {
  return {
    mutation: {
      action_intent_id: "AI-TEST",
      capability_lease_id: "CL-TEST",
      effect_receipt_id: "ER-TEST",
      dry_run: argumentsObject.dry_run,
      effect_status: "SUCCEEDED",
      committed: true,
      expected_revision: argumentsObject.expected_revision,
      observed_revision: argumentsObject.expected_revision,
      new_revision: "1",
      reconciliation_required: false,
    },
    preview: null,
  };
}

function grantingAuthority(calls = []) {
  return Object.freeze({
    authenticate(admission) {
      calls.push(admission);
      return {
        principal_id: "AG-TEST",
        principal_type: "agent",
        workspace_id: admission.workspace_id,
        capabilities: [admission.required_capability],
      };
    },
  });
}

function successfulDispatch(calls = []) {
  return Object.freeze({
    execute(toolName, context) {
      calls.push({ toolName, context });
      return successPayload(context.validatedArguments);
    },
  });
}

// A dispatch that fails before any write, exactly as the installed runtime
// does: the payload reports FAILED, and the specific cause is offered beside
// it because the closed mutation schemas have nowhere to put it and the T02
// boundary rejects a symbol payload field (schema-validation.mjs:135-138).
function failedDispatch({ reason = null, calls = [] } = {}) {
  let pending = reason;
  return Object.freeze({
    execute(toolName, context) {
      calls.push({ toolName, context });
      pending = reason;
      const payload = successPayload(context.validatedArguments);
      return {
        mutation: {
          ...payload.mutation,
          effect_status: "FAILED",
          committed: false,
          new_revision: null,
          reconciliation_required: false,
        },
        preview: null,
      };
    },
    takeFailureReason() {
      const taken = pending;
      pending = null;
      return taken;
    },
  });
}

function expectError(outcome, code) {
  assert.equal(outcome.isError, true);
  assert.equal(outcome.envelope.error_code, code);
  assert.equal(typeof outcome.envelope.message, "string");
  assert.notEqual(outcome.envelope.message.length, 0);
}

function assertDeepFrozen(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) assertDeepFrozen(child, seen);
}

test("every canonical T02 descriptor schema admits a detached request before dispatch", async () => {
  assert.equal(
    new Set(T02_DESCRIPTORS.map(({ name }) => name)).size,
    T02_DESCRIPTORS.length,
  );

  for (const [index, descriptor] of T02_DESCRIPTORS.entries()) {
    const authorityCalls = [];
    const dispatchCalls = [];
    const argumentsObject = validArguments(descriptor);
    const handler = createLocalStdioWriteHandlerPort({
      callerAuthorityPort: grantingAuthority(authorityCalls),
      dispatchPort: successfulDispatch(dispatchCalls),
      clock: () => GENERATED_AT,
    });

    const result = await handler.call(
      descriptor.name,
      argumentsObject,
      `REQ-${index}`,
    );

    assert.equal(result.isError, false, descriptor.name);
    assert.equal(result.envelope.tool, descriptor.name);
    assert.equal(result.envelope.read_model_state, "READY");
    assert.equal(authorityCalls.length, 1);
    assert.deepEqual(Reflect.ownKeys(authorityCalls[0]), [
      "tool_name",
      "request_id",
      "workspace_id",
      "target_ref",
      "required_capability",
    ]);
    assert.equal(Object.isFrozen(authorityCalls[0]), true);
    assert.equal(authorityCalls[0].tool_name, descriptor.name);
    assert.equal(
      authorityCalls[0].required_capability,
      descriptor.annotations.capability,
    );
    assert.equal(dispatchCalls.length, 1);
    assert.deepEqual(Reflect.ownKeys(dispatchCalls[0].context), [
      "auth",
      "validatedArguments",
      "requestId",
      "generatedAt",
    ]);
    assert.deepEqual(dispatchCalls[0].context.auth, {
      principal_id: "AG-TEST",
      principal_type: "agent",
      workspace_id: argumentsObject.workspace_id,
    });
    assert.equal(Object.hasOwn(dispatchCalls[0].context.auth, "capabilities"), false);
    assert.notEqual(dispatchCalls[0].context.validatedArguments, argumentsObject);
    assert.deepEqual(dispatchCalls[0].context.validatedArguments, argumentsObject);
    assertDeepFrozen(dispatchCalls[0].context.validatedArguments);
  }
});

test("appended classify and OPEN target bindings fail before authentication", async () => {
  const appended = T02_DESCRIPTORS.slice(-APPENDED_TARGET_FIELDS.length);

  for (const [index, descriptor] of appended.entries()) {
    const argumentsObject = validArguments(descriptor);
    const targetField = APPENDED_TARGET_FIELDS[index];
    argumentsObject.target_ref = `${argumentsObject.arguments[targetField]}-OTHER`;
    let authenticationCalls = 0;
    const handler = createLocalStdioWriteHandlerPort({
      callerAuthorityPort: Object.freeze({
        authenticate() {
          authenticationCalls += 1;
          throw new Error("must not authenticate an invalid target binding");
        },
      }),
      clock: () => GENERATED_AT,
    });

    const result = await handler.call(
      descriptor.name,
      argumentsObject,
      `REQ-TARGET-BINDING-${index}`,
    );

    expectError(result, "INVALID_INPUT");
    assert.equal(authenticationCalls, 0);
  }
});

test("malformed transition revisions fail schema admission before authentication", async () => {
  const descriptor = T02_DESCRIPTORS.find(
    ({ name }) => name === "foundry.session.transition",
  );
  const argumentsObject = validArguments(descriptor);
  argumentsObject.expected_revision = "not-a-revision";
  let authenticationCalls = 0;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: Object.freeze({
      authenticate() {
        authenticationCalls += 1;
        throw new Error("must not authenticate invalid revision syntax");
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    argumentsObject,
    "REQ-INVALID-REVISION",
  );

  expectError(result, "INVALID_INPUT");
  assert.equal(authenticationCalls, 0);
});

test("the shared validator preserves finite fractional numbers and fails closed on keywords", () => {
  const fractionalSpec = {
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { value: { type: "number", minimum: 0, maximum: 1 } },
      required: ["value"],
    },
  };
  const validated = validateArguments(
    fractionalSpec,
    snapshotCanonicalJson({ value: 0.125 }, "INVALID_INPUT"),
  );
  assert.equal(validated.value, 0.125);
  const negativeZero = validateArguments(
    fractionalSpec,
    snapshotCanonicalJson({ value: -0 }, "INVALID_INPUT"),
  );
  assert.equal(Object.is(negativeZero.value, -0), true);

  assert.throws(
    () =>
      validateArguments(
        { inputSchema: { type: "object", oneOf: [] } },
        snapshotCanonicalJson({}, "INVALID_INPUT"),
      ),
    (error) => {
      assert.equal(error instanceof MutationInputError, true);
      assert.equal(error.errorCode, "INTERNAL");
      return true;
    },
  );
});

test("unknown lookup precedes argument, authority, clock, and dispatch inspection", async () => {
  let argumentsTouched = false;
  let authorityTouched = false;
  let dispatchTouched = false;
  let clockTouched = false;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: new Proxy({}, {
      getPrototypeOf() {
        authorityTouched = true;
        return Object.prototype;
      },
    }),
    dispatchPort: new Proxy({}, {
      getPrototypeOf() {
        dispatchTouched = true;
        return Object.prototype;
      },
    }),
    clock() {
      clockTouched = true;
      return GENERATED_AT;
    },
  });
  const argumentsProxy = new Proxy({}, {
    getPrototypeOf() {
      argumentsTouched = true;
      return Object.prototype;
    },
  });

  const result = await handler.call(
    "foundry.not_in_the_canonical_catalog",
    argumentsProxy,
    "REQ-UNKNOWN",
  );

  expectError(result, "UNKNOWN_TOOL");
  assert.equal(argumentsTouched, false);
  assert.equal(authorityTouched, false);
  assert.equal(dispatchTouched, false);
  assert.equal(clockTouched, false);
});

test("invalid request correlation is rejected before arguments and authority", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  let argumentsTouched = false;
  let authorityTouched = false;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: new Proxy({}, {
      getPrototypeOf() {
        authorityTouched = true;
        return Object.prototype;
      },
    }),
  });
  const argumentsProxy = new Proxy({}, {
    getPrototypeOf() {
      argumentsTouched = true;
      return Object.prototype;
    },
  });

  const result = await handler.call(descriptor.name, argumentsProxy, "");

  expectError(result, "INTERNAL");
  assert.equal(argumentsTouched, false);
  assert.equal(authorityTouched, false);
});

test("canonical snapshot and deep schema validation precede authentication", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  let authenticationCalls = 0;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: Object.freeze({
      authenticate() {
        authenticationCalls += 1;
        throw new Error("must not run");
      },
    }),
    clock: () => GENERATED_AT,
  });

  const invalidCandidates = [];
  invalidCandidates.push(new Proxy(validArguments(descriptor), {}));

  const accessor = validArguments(descriptor);
  Object.defineProperty(accessor, "workspace_id", {
    enumerable: true,
    get() {
      throw new Error("must not execute");
    },
  });
  invalidCandidates.push(accessor);

  const customPrototype = Object.assign(
    Object.create({ inherited: true }),
    validArguments(descriptor),
  );
  invalidCandidates.push(customPrototype);

  const cycle = validArguments(descriptor);
  cycle.arguments.cycle = cycle.arguments;
  invalidCandidates.push(cycle);

  const hole = validArguments(descriptor);
  hole.approval_record_ids = new Array(1);
  invalidCandidates.push(hole);

  const nonfinite = validArguments(descriptor);
  nonfinite.dry_run = Number.POSITIVE_INFINITY;
  invalidCandidates.push(nonfinite);

  const negativeZero = validArguments(descriptor);
  negativeZero.dry_run = -0;
  invalidCandidates.push(negativeZero);

  const nestedExtra = validArguments(descriptor);
  nestedExtra.arguments.unexpected = true;
  invalidCandidates.push(nestedExtra);

  const duplicate = validArguments(descriptor);
  duplicate.approval_record_ids = ["AR-1", "AR-1"];
  invalidCandidates.push(duplicate);

  for (const [index, candidate] of invalidCandidates.entries()) {
    const result = await handler.call(descriptor.name, candidate, `REQ-BAD-${index}`);
    expectError(result, "INVALID_INPUT");
  }
  assert.equal(authenticationCalls, 0);
});

test("format date-time rejects impossible calendar values before authentication", async () => {
  const descriptor = T02_DESCRIPTORS.find(
    ({ inputSchema }) =>
      inputSchema.properties.arguments?.properties?.requested_at?.format ===
      "date-time",
  );
  assert.notEqual(descriptor, undefined);
  const args = validArguments(descriptor);
  args.arguments.requested_at = "2026-02-30T00:00:00Z";
  let authenticationCalls = 0;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: Object.freeze({
      authenticate() {
        authenticationCalls += 1;
        return null;
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(descriptor.name, args, "REQ-DATE");

  expectError(result, "INVALID_INPUT");
  assert.equal(authenticationCalls, 0);
});

test("an impossible clock is redacted after authentication and before dispatch", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  let authenticationCalls = 0;
  let dispatchCalls = 0;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: Object.freeze({
      authenticate(admission) {
        authenticationCalls += 1;
        return {
          principal_id: "AG-TEST",
          principal_type: "agent",
          workspace_id: admission.workspace_id,
          capabilities: [admission.required_capability],
        };
      },
    }),
    dispatchPort: Object.freeze({
      execute() {
        dispatchCalls += 1;
        return null;
      },
    }),
    clock: () => "2026-02-30T00:00:00Z",
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-BAD-CLOCK",
  );

  expectError(result, "INTERNAL");
  assert.equal(authenticationCalls, 1);
  assert.equal(dispatchCalls, 0);
});

test("missing caller authority is UNAUTHENTICATED before clock or dispatch inspection", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  let dispatchTouched = false;
  let clockTouched = false;
  const handler = createLocalStdioWriteHandlerPort({
    dispatchPort: new Proxy({}, {
      getPrototypeOf() {
        dispatchTouched = true;
        return Object.prototype;
      },
    }),
    clock() {
      clockTouched = true;
      throw new Error("must not run");
    },
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-NO-AUTH",
  );

  expectError(result, "UNAUTHENTICATED");
  assert.equal(dispatchTouched, false);
  assert.equal(clockTouched, false);
});

test("an explicitly null installed authority remains UNAUTHENTICATED", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  let dispatchCalls = 0;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: null,
    dispatchPort: Object.freeze({
      execute() {
        dispatchCalls += 1;
        return null;
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-NULL-INSTALLED-AUTHORITY",
  );

  expectError(result, "UNAUTHENTICATED");
  assert.equal(dispatchCalls, 0);
});

test("an unavailable caller authority is redacted as UNAUTHENTICATED", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  let dispatchTouched = false;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: Object.freeze({
      authenticate() {
        throw new Error("private provider outage");
      },
    }),
    dispatchPort: new Proxy({}, {
      getPrototypeOf() {
        dispatchTouched = true;
        return Object.prototype;
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-AUTH-UNAVAILABLE",
  );

  expectError(result, "UNAUTHENTICATED");
  assert.equal(result.envelope.message.includes("private"), false);
  assert.equal(dispatchTouched, false);
});

test("a trusted workspace denial preserves only its stable code and message", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: Object.freeze({
      authenticate() {
        throw new MutationAdmissionError(
          "WORKSPACE_DENIED",
          "PRIVATE_WORKSPACE_SENTINEL",
        );
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-WORKSPACE-DENIED",
  );

  expectError(result, "WORKSPACE_DENIED");
  assert.equal(
    JSON.stringify(result.envelope).includes("PRIVATE_WORKSPACE_SENTINEL"),
    false,
  );
});

test("a dispatch-side workspace denial preserves the canonical code and redacts its cause", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(),
    dispatchPort: Object.freeze({
      execute() {
        throw new MutationAdmissionError(
          "WORKSPACE_DENIED",
          "PRIVATE_DISPATCH_WORKSPACE_SENTINEL",
        );
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-DISPATCH-WORKSPACE-DENIED",
  );

  expectError(result, "WORKSPACE_DENIED");
  assert.equal(
    result.envelope.message,
    "the requested workspace does not match the authenticated caller",
  );
  assert.equal(
    JSON.stringify(result.envelope).includes(
      "PRIVATE_DISPATCH_WORKSPACE_SENTINEL",
    ),
    false,
  );
});

test("authentication results are exact, sorted, unique closed-capability data", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const anotherCapability = T02_DESCRIPTORS.find(
    ({ annotations }) =>
      annotations.capability !== descriptor.annotations.capability,
  ).annotations.capability;
  const sortedPair = [descriptor.annotations.capability, anotherCapability].sort();
  const authenticationCases = [
    { authentication: null, expectedErrorCode: "UNAUTHENTICATED" },
    {
      authentication: {
        principal_id: "AG-TEST",
        workspace_id: validArguments(descriptor).workspace_id,
        capabilities: [descriptor.annotations.capability],
      },
      expectedErrorCode: "UNAUTHENTICATED",
    },
    {
      authentication: {
        principal_id: "AG-TEST",
        principal_type: "operator",
        workspace_id: validArguments(descriptor).workspace_id,
        capabilities: [descriptor.annotations.capability],
      },
      expectedErrorCode: "UNAUTHENTICATED",
    },
    {
      authentication: {
        principal_id: "AG-TEST",
        principal_type: "agent",
        workspace_id: validArguments(descriptor).workspace_id,
        capabilities: [descriptor.annotations.capability],
        credential: "must-not-pass",
      },
      expectedErrorCode: "UNAUTHENTICATED",
    },
    {
      authentication: {
        principal_id: "AG-TEST",
        principal_type: "agent",
        workspace_id: validArguments(descriptor).workspace_id,
        capabilities: [],
      },
      expectedErrorCode: "UNAUTHORIZED",
    },
    {
      authentication: {
        principal_id: "AG-TEST",
        principal_type: "agent",
        workspace_id: validArguments(descriptor).workspace_id,
        capabilities: [...sortedPair].reverse(),
      },
      expectedErrorCode: "UNAUTHENTICATED",
    },
    {
      authentication: {
        principal_id: "AG-TEST",
        principal_type: "agent",
        workspace_id: validArguments(descriptor).workspace_id,
        capabilities: [
          descriptor.annotations.capability,
          descriptor.annotations.capability,
        ],
      },
      expectedErrorCode: "UNAUTHENTICATED",
    },
    {
      authentication: {
        principal_id: "AG-TEST",
        principal_type: "agent",
        workspace_id: validArguments(descriptor).workspace_id,
        capabilities: ["mcp.read.session"],
      },
      expectedErrorCode: "UNAUTHORIZED",
    },
    {
      authentication: {
        principal_id: "AG-TEST",
        principal_type: "agent",
        workspace_id: validArguments(descriptor).workspace_id,
        capabilities: ["mcp.read.undeclared"],
      },
      expectedErrorCode: "UNAUTHENTICATED",
    },
    {
      authentication: {
        principal_id: "AG-TEST",
        principal_type: "agent",
        workspace_id: validArguments(descriptor).workspace_id,
        capabilities: ["evolution.run.other"],
      },
      expectedErrorCode: "UNAUTHENTICATED",
    },
  ];

  for (const [
    index,
    { authentication, expectedErrorCode },
  ] of authenticationCases.entries()) {
    let dispatchCalls = 0;
    const handler = createLocalStdioWriteHandlerPort({
      callerAuthorityPort: Object.freeze({
        authenticate() {
          return authentication;
        },
      }),
      dispatchPort: Object.freeze({
        execute() {
          dispatchCalls += 1;
          return null;
        },
      }),
      clock: () => GENERATED_AT,
    });
    const result = await handler.call(
      descriptor.name,
      validArguments(descriptor),
      `REQ-AUTH-SHAPE-${index}`,
    );

    expectError(result, expectedErrorCode);
    assert.equal(dispatchCalls, 0);
  }
});

test("workspace equality precedes capability and runtime decisions", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  let dispatchTouched = false;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: Object.freeze({
      authenticate(admission) {
        return {
          principal_id: "AG-TEST",
          principal_type: "agent",
          workspace_id: `${admission.workspace_id}-OTHER`,
          capabilities: [admission.required_capability],
        };
      },
    }),
    dispatchPort: new Proxy({}, {
      getPrototypeOf() {
        dispatchTouched = true;
        return Object.prototype;
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-WORKSPACE",
  );

  expectError(result, "WORKSPACE_DENIED");
  assert.equal(dispatchTouched, false);
});

test("catalog-derived capability membership precedes runtime decisions", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const other = T02_DESCRIPTORS.find(
    ({ annotations }) =>
      annotations.capability !== descriptor.annotations.capability,
  );
  let dispatchTouched = false;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: Object.freeze({
      authenticate(admission) {
        return {
          principal_id: "AG-TEST",
          principal_type: "agent",
          workspace_id: admission.workspace_id,
          capabilities: [other.annotations.capability],
        };
      },
    }),
    dispatchPort: new Proxy({}, {
      getPrototypeOf() {
        dispatchTouched = true;
        return Object.prototype;
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-CAPABILITY",
  );

  expectError(result, "UNAUTHORIZED");
  assert.equal(dispatchTouched, false);
});

test("the built-in profile admits all eleven backed capability routes", async () => {
  const backedDescriptors = T02_DESCRIPTORS.filter(({ annotations }) =>
    LOCAL_INSTALLED_SERVICE_CAPABILITIES.includes(annotations.capability),
  );
  assert.equal(backedDescriptors.length, 11);

  for (const [index, descriptor] of backedDescriptors.entries()) {
    const argumentsObject = validArguments(descriptor);
    argumentsObject.workspace_id = "WS-BUILTIN";
    const dispatchCalls = [];
    const handler = createLocalStdioWriteHandlerPort({
      callerAuthorityPort: createExplicitTestCallerAuthorityPort({
        workspaceId: argumentsObject.workspace_id,
      }),
      dispatchPort: successfulDispatch(dispatchCalls),
      clock: () => GENERATED_AT,
    });

    const result = await handler.call(
      descriptor.name,
      argumentsObject,
      `REQ-BUILTIN-BACKED-${index}`,
    );

    assert.equal(result.isError, false);
    assert.equal(dispatchCalls.length, 1);
    assert.equal(dispatchCalls[0].toolName, descriptor.name);
  }
});

test("every canonical T02 capability is present in the built-in profile", () => {
  const unrelatedDescriptors = T02_DESCRIPTORS.filter(
    ({ annotations }) =>
      !LOCAL_INSTALLED_SERVICE_CAPABILITIES.includes(
        annotations.capability,
      ),
  );
  assert.equal(unrelatedDescriptors.length, 0);
});

test("an admitted tool remains UNAVAILABLE when its dispatch dependency is absent", async () => {
  const descriptor = T02_DESCRIPTORS.at(-1);
  assert.notEqual(descriptor, undefined);
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-STRONGER-AUTHORITY-UNAVAILABLE",
  );

  assert.equal(result.isError, false);
  assert.equal(result.envelope.read_model_state, "UNAVAILABLE");
  assert.equal(result.envelope.data, null);
  assert.equal(typeof result.envelope.degradation_reason, "string");
  assert.notEqual(result.envelope.degradation_reason.length, 0);
});

test("an absent dispatch maps to a fixed UNAVAILABLE result after admission", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const authorityCalls = [];
  const rawHandler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(authorityCalls),
    clock: () => GENERATED_AT,
  });
  const args = validArguments(descriptor);

  const raw = await rawHandler.call(descriptor.name, args, "REQ-UNBOUND");
  const framed = await composedHandlerPort(rawHandler).call(
    descriptor.name,
    args,
    "REQ-UNBOUND-FRAMED",
  );

  assert.equal(authorityCalls.length, 2);
  assert.equal(raw.isError, false);
  assert.equal(raw.envelope.read_model_state, "UNAVAILABLE");
  assert.equal(raw.envelope.data, null);
  assert.equal(typeof raw.envelope.degradation_reason, "string");
  assert.notEqual(raw.envelope.degradation_reason.length, 0);
  assert.equal(framed.isError, true);
});

// `degradation_reason` used to be `effect status FAILED`, which restated a field
// the caller can already read in the payload. Measured against the installed
// server: registering a paper-curation document answered FAILED with no way to
// tell bad input from a missing dependency, while the runtime knew exactly why.
test("a failed mutation reports why it failed, not just that it failed", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const reason =
    "INSTALLED_FORGE_MUTATION_INPUT_INVALID: corpus registration requires a canonical DocumentRegistration";
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(),
    dispatchPort: failedDispatch({ reason }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-FAILURE-REASON",
  );

  assert.equal(result.envelope.read_model_state, "DEGRADED");
  assert.equal(result.envelope.data.mutation.effect_status, "FAILED");
  assert.equal(result.envelope.degradation_reason, reason);
  // The reason must not have become a payload field: the mutation schema is
  // closed and the payload is persisted and hashed.
  assert.deepEqual(Object.keys(result.envelope.data).sort(), ["mutation", "preview"]);
});

// A dispatch that cannot say why -- an UNKNOWN effect has no honest cause --
// must still produce a reason rather than an empty or invented one.
test("a failed mutation with no reported cause falls back to the status", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(),
    dispatchPort: failedDispatch({ reason: null }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-FAILURE-NO-REASON",
  );

  assert.equal(result.envelope.read_model_state, "DEGRADED");
  assert.equal(result.envelope.degradation_reason, "effect status FAILED");
});

// A successful mutation has nothing to explain, and the reason reader must not
// be consulted for one.
test("a successful mutation reports no degradation reason", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  let reads = 0;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(),
    dispatchPort: Object.freeze({
      execute(toolName, context) {
        return successPayload(context.validatedArguments);
      },
      takeFailureReason() {
        reads += 1;
        return "a reason that must never be reported for a success";
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-FAILURE-SUCCESS",
  );

  assert.equal(result.envelope.read_model_state, "READY");
  assert.equal(result.envelope.degradation_reason, null);
  assert.equal(reads, 0);
});

// An unusable reader is a missing diagnostic, never a failed mutation.
test("an unusable failure-reason reader does not change the outcome", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(),
    dispatchPort: Object.freeze({
      execute(toolName, context) {
        const payload = successPayload(context.validatedArguments);
        return {
          mutation: {
            ...payload.mutation,
            effect_status: "FAILED",
            committed: false,
            new_revision: null,
            reconciliation_required: false,
          },
          preview: null,
        };
      },
      takeFailureReason() {
        throw new Error("reader exploded");
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-FAILURE-READER-THROWS",
  );

  assert.equal(result.envelope.read_model_state, "DEGRADED");
  assert.equal(result.envelope.data.mutation.effect_status, "FAILED");
  assert.equal(result.envelope.degradation_reason, "effect status FAILED");
});

// One request's diagnostic must never be reported for another's. The reason is
// held on the dispatch port between the runtime writing it and the handler
// reading it, so a reason that is not cleared would attach to the next failure
// that has no cause of its own.
test("a failure reason is consumed once and never reused", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const reason = "INSTALLED_FORGE_MUTATION_REVISION_CONFLICT: stale expected revision";
  let offer = reason;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(),
    dispatchPort: Object.freeze({
      execute(toolName, context) {
        const payload = successPayload(context.validatedArguments);
        return {
          mutation: {
            ...payload.mutation,
            effect_status: "FAILED",
            committed: false,
            new_revision: null,
            reconciliation_required: false,
          },
          preview: null,
        };
      },
      takeFailureReason() {
        const taken = offer;
        offer = null;
        return taken;
      },
    }),
    clock: () => GENERATED_AT,
  });

  const first = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-FAILURE-ONCE-A",
  );
  const second = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-FAILURE-ONCE-B",
  );

  assert.equal(first.envelope.degradation_reason, reason);
  // The second failure has no cause of its own and must say so rather than
  // inheriting the first one's.
  assert.equal(second.envelope.degradation_reason, "effect status FAILED");
});

test("the installed dispatch unavailable code maps to the same result envelope", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const runtimeError = new Error("private runtime detail");
  runtimeError.code = "INSTALLED_FORGE_MUTATION_UNAVAILABLE";
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(),
    dispatchPort: Object.freeze({
      execute() {
        throw runtimeError;
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-RUNTIME-UNAVAILABLE",
  );

  assert.equal(result.isError, false);
  assert.equal(result.envelope.read_model_state, "UNAVAILABLE");
  assert.equal(result.envelope.data, null);
  assert.equal(result.envelope.degradation_reason.includes("private"), false);
});

test("worker input errors remain canonical INVALID_INPUT results", async () => {
  const descriptor = T02_DESCRIPTORS.find(
    ({ name }) => name === "foundry.session.transition",
  );
  const runtimeError = new Error("private worker detail");
  runtimeError.code = "SESSION_TRANSITION_INPUT_INVALID";
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(),
    dispatchPort: Object.freeze({
      execute() {
        throw runtimeError;
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-WORKER-INPUT-INVALID",
  );

  expectError(result, "INVALID_INPUT");
  assert.equal(JSON.stringify(result.envelope).includes("private"), false);
});

test("runtime mutation results are closed and preserve status coupling", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const argumentsObject = validArguments(descriptor);
  const invalidPayloads = [];

  const unknownStatus = successPayload(argumentsObject);
  unknownStatus.mutation.effect_status = "APPROVED";
  invalidPayloads.push(unknownStatus);

  const inconsistentUnknown = successPayload(argumentsObject);
  inconsistentUnknown.mutation.effect_status = "UNKNOWN";
  inconsistentUnknown.mutation.committed = false;
  inconsistentUnknown.mutation.new_revision = null;
  inconsistentUnknown.mutation.reconciliation_required = true;
  invalidPayloads.push(inconsistentUnknown);

  const rolledBackWithRevision = successPayload(argumentsObject);
  rolledBackWithRevision.mutation.effect_status = "ROLLED_BACK";
  rolledBackWithRevision.mutation.committed = false;
  rolledBackWithRevision.mutation.new_revision = "1";
  rolledBackWithRevision.mutation.reconciliation_required = false;
  invalidPayloads.push(rolledBackWithRevision);

  const extraMutationField = successPayload(argumentsObject);
  extraMutationField.mutation.private_detail = "must-not-cross";
  invalidPayloads.push(extraMutationField);

  const revisionMismatch = successPayload(argumentsObject);
  revisionMismatch.mutation.expected_revision = "DIFFERENT-REVISION";
  invalidPayloads.push(revisionMismatch);

  const dryRunExecuted = successPayload(argumentsObject);
  dryRunExecuted.mutation.dry_run = true;
  invalidPayloads.push(dryRunExecuted);

  for (const [index, payload] of invalidPayloads.entries()) {
    const handler = createLocalStdioWriteHandlerPort({
      callerAuthorityPort: grantingAuthority(),
      dispatchPort: Object.freeze({
        execute() {
          return payload;
        },
      }),
      clock: () => GENERATED_AT,
    });

    const result = await handler.call(
      descriptor.name,
      argumentsObject,
      `REQ-BAD-RUNTIME-${index}`,
    );

    expectError(result, "INTERNAL");
    assert.equal(JSON.stringify(result.envelope).includes("private_detail"), false);
  }

  const dryRunArguments = clone(argumentsObject);
  dryRunArguments.dry_run = true;
  const executedDryRun = successPayload(dryRunArguments);
  const dryRunHandler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(),
    dispatchPort: Object.freeze({
      execute() {
        return executedDryRun;
      },
    }),
    clock: () => GENERATED_AT,
  });
  const dryRunResult = await dryRunHandler.call(
    descriptor.name,
    dryRunArguments,
    "REQ-EXECUTED-DRY-RUN",
  );
  expectError(dryRunResult, "INTERNAL");
});

test("the canonical mutation-result schema matches the runtime ROLLED_BACK revision contract", () => {
  const schema = JSON.parse(
    readFileSync(
      join(
        ROOT,
        "contracts",
        "mcp",
        "t02",
        "schemas",
        "mutation-result.schema.json",
      ),
      "utf8",
    ),
  );
  const rolledBackRule = schema.properties.mutation.allOf.find(
    (rule) =>
      rule?.if?.properties?.effect_status?.const === "ROLLED_BACK",
  );

  assert.notEqual(rolledBackRule, undefined);
  assert.deepEqual(rolledBackRule.then.properties.new_revision, {
    type: "null",
  });
});

test("only redacted caller identity and the validated dispatch context cross the boundary", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const credential = Object.freeze({ secret: "OPAQUE-CREDENTIAL" });
  let observedAdmission;
  let observedContext;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: Object.freeze({
      authenticate(admission) {
        assert.equal(credential.secret, "OPAQUE-CREDENTIAL");
        observedAdmission = admission;
        return {
          principal_id: "AG-TEST",
          principal_type: "agent",
          workspace_id: admission.workspace_id,
          capabilities: [admission.required_capability],
        };
      },
    }),
    dispatchPort: Object.freeze({
      execute(_toolName, context) {
        observedContext = context;
        return successPayload(context.validatedArguments);
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-REDACTED",
  );

  assert.equal(result.isError, false);
  assert.equal(JSON.stringify(observedAdmission).includes(credential.secret), false);
  assert.equal(JSON.stringify(observedContext).includes(credential.secret), false);
  assert.equal(JSON.stringify(result.envelope).includes(credential.secret), false);
  assert.deepEqual(Reflect.ownKeys(observedContext.auth), [
    "principal_id",
    "principal_type",
    "workspace_id",
  ]);
  assert.equal(Object.isFrozen(observedContext), true);
  assert.equal(Object.isFrozen(observedContext.auth), true);
});

test("all authority and dispatch failures are converted into redacted envelopes", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const authorityHandler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: Object.freeze({
      authenticate() {
        throw "PRIVATE_AUTH_SENTINEL";
      },
    }),
    clock: () => GENERATED_AT,
  });
  const authorityResult = await authorityHandler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-NON-ERROR-AUTH",
  );
  expectError(authorityResult, "UNAUTHENTICATED");
  assert.equal(
    JSON.stringify(authorityResult.envelope).includes("PRIVATE_AUTH_SENTINEL"),
    false,
  );

  const dispatchHandler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(),
    dispatchPort: Object.freeze({
      execute() {
        throw { private_detail: "PRIVATE_DISPATCH_SENTINEL" };
      },
    }),
    clock: () => GENERATED_AT,
  });
  const dispatchResult = await dispatchHandler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-NON-ERROR-DISPATCH",
  );
  expectError(dispatchResult, "INTERNAL");
  assert.equal(
    JSON.stringify(dispatchResult.envelope).includes(
      "PRIVATE_DISPATCH_SENTINEL",
    ),
    false,
  );
});

test("installed runtime payload integrity failures latch through the dispatch owner", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  let integrityReports = 0;
  const handler = createLocalStdioWriteHandlerPort({
    callerAuthorityPort: grantingAuthority(),
    dispatchPort: Object.freeze({
      execute() {
        return Object.freeze({ noncanonical: true });
      },
      reportRuntimeIntegrityFailure() {
        integrityReports += 1;
      },
    }),
    clock: () => GENERATED_AT,
  });

  const result = await handler.call(
    descriptor.name,
    validArguments(descriptor),
    "REQ-RUNTIME-PAYLOAD-INTEGRITY",
  );

  assert.equal(integrityReports, 1);
  assert.equal(result.isError, false);
  assert.equal(result.envelope.read_model_state, "UNAVAILABLE");
  assert.equal(result.envelope.data, null);
});

test("canonical worker failures retain the existing T02 mutation error vocabulary", async () => {
  const descriptor = T02_DESCRIPTORS[0];
  const cases = [
    {
      workerCode: "MUTATION_RUNTIME_UNAVAILABLE",
      topLevelCode: null,
      state: "UNAVAILABLE",
      mutationCode: null,
    },
    {
      workerCode: "FORGE_IDEMPOTENCY_CONFLICT",
      topLevelCode: "IDEMPOTENCY_CONFLICT",
      state: null,
      mutationCode: null,
    },
    {
      workerCode: "SESSION_TRANSITION_REVISION_CONFLICT",
      topLevelCode: "INVALID_REQUEST",
      state: null,
      mutationCode: "REVISION_CONFLICT",
    },
    {
      workerCode: "SESSION_TRANSITION_EFFECT_RECONCILING",
      topLevelCode: "INTERNAL",
      state: null,
      mutationCode: "EFFECT_RECONCILING",
    },
    {
      workerCode: "SESSION_OPEN_RECONCILIATION_REQUIRED",
      topLevelCode: "INTERNAL",
      state: null,
      mutationCode: "RECONCILIATION_FAILED",
    },
    // A classification that was never sealed is a caller-correctable missing
    // prerequisite and must stop the client, not invite a retry.
    {
      workerCode: "SESSION_OPEN_CLASSIFICATION_NOT_FOUND",
      topLevelCode: "NOT_FOUND",
      state: null,
      mutationCode: null,
    },
    // Storage, integrity and reconciliation failures behind the same lookup
    // keep the retryable internal lane; they are not caller mistakes.
    {
      workerCode: "SESSION_OPEN_CLASSIFICATION_UNAVAILABLE",
      topLevelCode: "INTERNAL",
      state: null,
      mutationCode: null,
    },
    // Caller arguments can satisfy the sealed T02 input schema and still be
    // rejected by the worker's stricter canonical form. Retrying identical
    // bytes can never succeed, so these are non-retryable caller errors.
    {
      workerCode: "SESSION_OPEN_INPUT_INVALID",
      topLevelCode: "INVALID_INPUT",
      state: null,
      mutationCode: null,
    },
    {
      workerCode: "WORK_CLASSIFICATION_INPUT_INVALID",
      topLevelCode: "INVALID_INPUT",
      state: null,
      mutationCode: null,
    },
    // A transition artifact or session that was never sealed is a missing
    // prerequisite, not an infrastructure fault.
    {
      workerCode: "SESSION_TRANSITION_ARTIFACT_NOT_FOUND",
      topLevelCode: "NOT_FOUND",
      state: null,
      mutationCode: null,
    },
    {
      workerCode: "SESSION_TRANSITION_SESSION_NOT_FOUND",
      topLevelCode: "NOT_FOUND",
      state: null,
      mutationCode: null,
    },
    // Unreadable or corrupt artifact bytes keep the retryable internal lane.
    {
      workerCode: "SESSION_TRANSITION_ARTIFACT_UNAVAILABLE",
      topLevelCode: "INTERNAL",
      state: null,
      mutationCode: null,
    },
    // Pointing at a real artifact of the wrong type is caller-correctable.
    {
      workerCode: "SESSION_TRANSITION_ARTIFACT_NOT_A_REQUEST",
      topLevelCode: "INVALID_INPUT",
      state: null,
      mutationCode: null,
    },
    {
      workerCode: "SESSION_TRANSITION_ARTIFACT_INVALID",
      topLevelCode: "INTERNAL",
      state: null,
      mutationCode: null,
    },
    // A missing, unusable or refused approval leaves the request itself well
    // formed: approval_record_ids accepts an empty array, so what is absent is
    // authority rather than shape. docs/t02_mutating_tool_architecture.md and
    // the Python MUTATION_ERROR_MAPPING both project this family onto
    // UNAUTHORIZED, and the closed subcode keeps the three cases distinct.
    {
      workerCode: "APPROVAL_REQUIRED",
      topLevelCode: "UNAUTHORIZED",
      state: null,
      mutationCode: "APPROVAL_REQUIRED",
    },
    {
      workerCode: "APPROVAL_DENIED",
      topLevelCode: "UNAUTHORIZED",
      state: null,
      mutationCode: "APPROVAL_DENIED",
    },
    {
      workerCode: "APPROVAL_INVALID",
      topLevelCode: "UNAUTHORIZED",
      state: null,
      mutationCode: "APPROVAL_INVALID",
    },
    {
      workerCode: "SELF_APPROVAL_FORBIDDEN",
      topLevelCode: "UNAUTHORIZED",
      state: null,
      mutationCode: "SELF_APPROVAL_FORBIDDEN",
    },
    {
      workerCode: "LEASE_DENIED",
      topLevelCode: "UNAUTHORIZED",
      state: null,
      mutationCode: "LEASE_DENIED",
    },
    {
      workerCode: "LEASE_INVALID",
      topLevelCode: "UNAUTHORIZED",
      state: null,
      mutationCode: "LEASE_INVALID",
    },
    // A prefixed lease code reports internal lease-construction integrity, not a
    // caller's missing authorization, so it keeps the retryable internal lane.
    {
      workerCode: "SESSION_OPEN_LEASE_INVALID",
      topLevelCode: "INTERNAL",
      state: null,
      mutationCode: null,
    },
    // The domain target fence rejects a stale expected_revision before any
    // durable record exists, exactly like the session transition route.
    {
      workerCode: "INSTALLED_FORGE_MUTATION_REVISION_CONFLICT",
      topLevelCode: "INVALID_REQUEST",
      state: null,
      mutationCode: "REVISION_CONFLICT",
    },
    // A classification sealed under a run identifier shorter than the canonical
    // run_spec_id bound can never be opened. The stored record is intact and the
    // OPEN arguments are well formed, so this is not an infrastructure fault and
    // retrying the same bytes can never succeed.
    {
      workerCode: "SESSION_OPEN_CLASSIFICATION_UNOPENABLE",
      topLevelCode: "INVALID_INPUT",
      state: null,
      mutationCode: null,
    },
  ];

  for (const entry of cases) {
    const handler = createLocalStdioWriteHandlerPort({
      callerAuthorityPort: grantingAuthority(),
      dispatchPort: Object.freeze({
        execute() {
          const error = new Error("PRIVATE_WORKER_DETAIL");
          error.code = entry.workerCode;
          throw error;
        },
      }),
      clock: () => GENERATED_AT,
    });
    const result = await handler.call(
      descriptor.name,
      validArguments(descriptor),
      `REQ-${entry.workerCode}`,
    );

    assert.equal(JSON.stringify(result.envelope).includes("PRIVATE_WORKER_DETAIL"), false);
    if (entry.state !== null) {
      assert.equal(result.envelope.read_model_state, entry.state);
      assert.equal(result.envelope.data, null);
      continue;
    }
    expectError(result, entry.topLevelCode);
    assert.equal(
      result.envelope.retryable,
      entry.topLevelCode === "INTERNAL",
    );
    assert.equal(
      result.envelope.details?.mutation_error_code ?? null,
      entry.mutationCode,
    );
    if (entry.mutationCode !== null) {
      // Reconciliation is required only for the two unresolved-effect subcodes.
      // Approval and revision refusals are decided before any durable effect
      // exists, so they carry no reconciliation obligation.
      assert.equal(
        result.envelope.details.reconciliation_required,
        entry.mutationCode === "EFFECT_RECONCILING" ||
          entry.mutationCode === "RECONCILIATION_FAILED",
      );
    }
  }
});
