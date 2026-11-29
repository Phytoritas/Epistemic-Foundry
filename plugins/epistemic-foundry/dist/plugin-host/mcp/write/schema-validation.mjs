import { isDeepStrictEqual, types as utilTypes } from "node:util";

import { PROTOCOL_VERSION } from "./catalog-set.mjs";

const COMMON_MUTATION_SCHEMA_REF = "../common-mutation-input.schema.json";
const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$ref",
  "title",
  "description",
  "default",
  "type",
  "additionalProperties",
  "allOf",
  "properties",
  "required",
  "items",
  "uniqueItems",
  "enum",
  "const",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "pattern",
  "format",
]);
const JSON_SCHEMA_TYPES = new Set([
  "array",
  "boolean",
  "integer",
  "null",
  "number",
  "object",
  "string",
]);
const RFC3339_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/u;

export class MutationInputError extends Error {
  constructor(errorCode, message, details = null) {
    super(message);
    this.name = "MutationInputError";
    this.errorCode = errorCode;
    this.details = details;
  }
}

const fail = (errorCode, message, details = null) => {
  throw new MutationInputError(errorCode, message, details);
};

const isPlainObject = (value) => {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    utilTypes.isProxy(value)
  ) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const readDataProperty = (record, key, errorCode = "INVALID_INPUT") => {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined || !("value" in descriptor)) {
    fail(errorCode, `${key} must be an own data property`);
  }
  return descriptor.value;
};

const assertCanonicalJson = (value, errorCode = "INTERNAL") => {
  const ancestors = new WeakSet();
  const stack = [{ enter: true, value }];
  while (stack.length > 0) {
    const frame = stack.pop();
    const current = frame.value;
    if (!frame.enter) {
      ancestors.delete(current);
      continue;
    }
    if (
      current === null ||
      typeof current === "boolean" ||
      typeof current === "string"
    ) {
      continue;
    }
    if (typeof current === "number") {
      if (!Number.isFinite(current)) {
        fail(errorCode, "JSON value contains a non-finite number");
      }
      continue;
    }
    if (typeof current !== "object" || utilTypes.isProxy(current)) {
      fail(errorCode, "value is not canonical JSON");
    }
    if (ancestors.has(current)) {
      fail(errorCode, "JSON value contains a cycle");
    }
    ancestors.add(current);
    stack.push({ enter: false, value: current });

    const children = [];
    if (Array.isArray(current)) {
      if (Object.getPrototypeOf(current) !== Array.prototype) {
        fail(errorCode, "JSON array has a custom prototype");
      }
      const allowedKeys = new Set(["length"]);
      for (let index = 0; index < current.length; index += 1) {
        const key = String(index);
        allowedKeys.add(key);
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (
          descriptor === undefined ||
          !("value" in descriptor) ||
          descriptor.enumerable !== true
        ) {
          fail(errorCode, "JSON array contains an accessor or hole");
        }
        children.push(descriptor.value);
      }
      for (const key of Reflect.ownKeys(current)) {
        if (typeof key !== "string" || !allowedKeys.has(key)) {
          fail(errorCode, "JSON array contains an unexpected field");
        }
      }
    } else {
      if (!isPlainObject(current)) {
        fail(errorCode, "JSON object has a custom prototype");
      }
      for (const key of Reflect.ownKeys(current)) {
        if (typeof key !== "string") {
          fail(errorCode, "JSON object contains a symbol field");
        }
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (
          descriptor === undefined ||
          !("value" in descriptor) ||
          descriptor.enumerable !== true
        ) {
          fail(errorCode, "JSON object contains an accessor");
        }
        children.push(descriptor.value);
      }
    }
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push({ enter: true, value: children[index] });
    }
  }
};

/** Detach caller-owned JSON only after rejecting active or exotic values. */
export const snapshotCanonicalJson = (value, errorCode = "INTERNAL") => {
  assertCanonicalJson(value, errorCode);
  return structuredClone(value);
};

const freezeCanonicalJson = (value) => {
  const seen = new WeakSet();
  const stack = [value];
  const objects = [];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || typeof current !== "object" || seen.has(current)) {
      continue;
    }
    seen.add(current);
    objects.push(current);
    for (const child of Array.isArray(current)
      ? current
      : Object.values(current)) {
      stack.push(child);
    }
  }
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    Object.freeze(objects[index]);
  }
  return value;
};

const actualJsonType = (value) => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
};

const schemaFail = (message) => fail("INTERNAL", message);

const schemaDataProperty = (schema, key) => {
  const descriptor = Object.getOwnPropertyDescriptor(schema, key);
  if (descriptor === undefined || !("value" in descriptor)) {
    schemaFail("canonical tool schema contains an accessor");
  }
  return descriptor.value;
};

const assertSupportedSchema = (schema, commonRefAllowed = false) => {
  if (!isPlainObject(schema)) {
    schemaFail("canonical tool schema is not a plain object");
  }
  for (const key of Reflect.ownKeys(schema)) {
    if (typeof key !== "string" || !SUPPORTED_SCHEMA_KEYWORDS.has(key)) {
      schemaFail("canonical tool schema uses an unsupported keyword");
    }
    const descriptor = Object.getOwnPropertyDescriptor(schema, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      schemaFail("canonical tool schema contains an accessor");
    }
  }

  if (Object.hasOwn(schema, "$ref")) {
    if (
      !commonRefAllowed ||
      Reflect.ownKeys(schema).length !== 1 ||
      schemaDataProperty(schema, "$ref") !== COMMON_MUTATION_SCHEMA_REF
    ) {
      schemaFail("canonical tool schema uses an unsupported reference");
    }
  }
  if (Object.hasOwn(schema, "type")) {
    const declared = schemaDataProperty(schema, "type");
    const types = Array.isArray(declared) ? declared : [declared];
    if (
      types.length === 0 ||
      new Set(types).size !== types.length ||
      types.some((type) => typeof type !== "string" || !JSON_SCHEMA_TYPES.has(type))
    ) {
      schemaFail("canonical tool schema declares an unsupported type");
    }
  }
  if (
    Object.hasOwn(schema, "additionalProperties") &&
    schemaDataProperty(schema, "additionalProperties") !== false
  ) {
    schemaFail("canonical tool schema requires unsupported additional properties");
  }
  if (Object.hasOwn(schema, "properties")) {
    const properties = schemaDataProperty(schema, "properties");
    if (!isPlainObject(properties)) {
      schemaFail("canonical tool schema properties must be a plain object");
    }
    for (const key of Reflect.ownKeys(properties)) {
      if (typeof key !== "string") {
        schemaFail("canonical tool schema property names must be strings");
      }
      assertSupportedSchema(schemaDataProperty(properties, key));
    }
  }
  if (Object.hasOwn(schema, "required")) {
    const required = schemaDataProperty(schema, "required");
    if (
      !Array.isArray(required) ||
      new Set(required).size !== required.length ||
      required.some((key) => typeof key !== "string")
    ) {
      schemaFail("canonical tool schema required fields are invalid");
    }
  }
  if (Object.hasOwn(schema, "items")) {
    assertSupportedSchema(schemaDataProperty(schema, "items"));
  }
  if (Object.hasOwn(schema, "allOf")) {
    const allOf = schemaDataProperty(schema, "allOf");
    if (!Array.isArray(allOf) || allOf.length === 0) {
      schemaFail("canonical tool schema allOf must be non-empty");
    }
    for (const subschema of allOf) assertSupportedSchema(subschema, true);
  }
  if (
    Object.hasOwn(schema, "uniqueItems") &&
    typeof schemaDataProperty(schema, "uniqueItems") !== "boolean"
  ) {
    schemaFail("canonical tool schema uniqueItems must be boolean");
  }
  if (Object.hasOwn(schema, "enum")) {
    const values = schemaDataProperty(schema, "enum");
    if (!Array.isArray(values) || values.length === 0) {
      schemaFail("canonical tool schema enum must be non-empty");
    }
  }
  for (const keyword of ["minLength", "maxLength"]) {
    if (
      Object.hasOwn(schema, keyword) &&
      (!Number.isInteger(schemaDataProperty(schema, keyword)) ||
        schemaDataProperty(schema, keyword) < 0)
    ) {
      schemaFail(`canonical tool schema ${keyword} is invalid`);
    }
  }
  for (const keyword of ["minimum", "maximum"]) {
    if (
      Object.hasOwn(schema, keyword) &&
      (typeof schemaDataProperty(schema, keyword) !== "number" ||
        !Number.isFinite(schemaDataProperty(schema, keyword)))
    ) {
      schemaFail(`canonical tool schema ${keyword} is invalid`);
    }
  }
  if (Object.hasOwn(schema, "pattern")) {
    const pattern = schemaDataProperty(schema, "pattern");
    if (typeof pattern !== "string") {
      schemaFail("canonical tool schema pattern must be a string");
    }
    try {
      new RegExp(pattern, "u");
    } catch {
      schemaFail("canonical tool schema pattern is invalid");
    }
  }
  if (
    Object.hasOwn(schema, "format") &&
    schemaDataProperty(schema, "format") !== "date-time"
  ) {
    schemaFail("canonical tool schema uses an unsupported format");
  }
};

const canonicalEqualityKey = (value) => {
  if (value === null) return "n";
  if (typeof value === "boolean") return value ? "b1" : "b0";
  if (typeof value === "number") return `d${JSON.stringify(value)}`;
  if (typeof value === "string") return `s${JSON.stringify(value)}`;
  if (Array.isArray(value)) {
    return `a[${value.map(canonicalEqualityKey).join(",")}]`;
  }
  return `o{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalEqualityKey(value[key])}`)
    .join(",")}}`;
};

const isLeapYear = (year) =>
  year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

const daysInMonth = (year, month) => {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
};

const isExactRfc3339DateTime = (value) => {
  if (typeof value !== "string") return false;
  const match = RFC3339_PATTERN.exec(value);
  if (match === null || match[0].length !== value.length) return false;

  let year = Number(match[1]);
  const month = Number(match[2]);
  let day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[9] === undefined ? 0 : Number(match[9]);
  const offsetMinute = match[10] === undefined ? 0 : Number(match[10]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 60 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return false;
  }

  let utcMonth = month;
  let utcMinuteOfDay = hour * 60 + minute;
  if (match[8] === "+") {
    utcMinuteOfDay -= offsetHour * 60 + offsetMinute;
  } else if (match[8] === "-") {
    utcMinuteOfDay += offsetHour * 60 + offsetMinute;
  }
  if (utcMinuteOfDay < 0) {
    utcMinuteOfDay += 1_440;
    day -= 1;
    if (day === 0) {
      utcMonth -= 1;
      if (utcMonth === 0) {
        year -= 1;
        utcMonth = 12;
      }
      day = daysInMonth(year, utcMonth);
    }
  } else if (utcMinuteOfDay >= 1_440) {
    utcMinuteOfDay -= 1_440;
    day += 1;
    if (day > daysInMonth(year, utcMonth)) {
      day = 1;
      utcMonth += 1;
      if (utcMonth === 13) {
        year += 1;
        utcMonth = 1;
      }
    }
  }
  const utcMinute = utcMinuteOfDay % 60;
  const utcHour = (utcMinuteOfDay - utcMinute) / 60;
  return (
    second !== 60 ||
    (utcHour === 23 &&
      utcMinute === 59 &&
      day === daysInMonth(year, utcMonth))
  );
};

const validateSchemaValue = (schema, value, path) => {
  if (Object.hasOwn(schema, "allOf")) {
    for (const subschema of schema.allOf) validateSchemaValue(subschema, value, path);
  }
  // Generated T02 descriptors repeat the common mutation fields inline.
  if (Object.hasOwn(schema, "$ref")) return;

  if (Object.hasOwn(schema, "type")) {
    const accepted = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = actualJsonType(value);
    if (
      !accepted.includes(actual) &&
      !(actual === "integer" && accepted.includes("number"))
    ) {
      fail("INVALID_INPUT", `${path} has the wrong JSON type`);
    }
  }
  if (
    Object.hasOwn(schema, "enum") &&
    !schema.enum.some((candidate) => isDeepStrictEqual(candidate, value))
  ) {
    fail("INVALID_INPUT", `${path} is not a canonical enum value`);
  }
  if (Object.hasOwn(schema, "const") && !isDeepStrictEqual(schema.const, value)) {
    fail("INVALID_INPUT", `${path} is not the canonical constant`);
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) {
      fail("INVALID_INPUT", `${path} is shorter than the canonical minimum`);
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      fail("INVALID_INPUT", `${path} exceeds the canonical maximum`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) {
      fail("INVALID_INPUT", `${path} does not match the canonical pattern`);
    }
    if (schema.format === "date-time" && !isExactRfc3339DateTime(value)) {
      fail("INVALID_INPUT", `${path} is not an exact RFC 3339 date-time`);
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      fail("INVALID_INPUT", `${path} is below the canonical minimum`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      fail("INVALID_INPUT", `${path} exceeds the canonical maximum`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.items !== undefined) {
      for (let index = 0; index < value.length; index += 1) {
        validateSchemaValue(schema.items, value[index], `${path}[${index}]`);
      }
    }
    if (schema.uniqueItems === true) {
      const keys = new Set();
      for (const item of value) {
        const key = canonicalEqualityKey(item);
        if (keys.has(key)) {
          fail("INVALID_INPUT", `${path} contains duplicate items`);
        }
        keys.add(key);
      }
    }
  }
  if (isPlainObject(value)) {
    const properties = schema.properties ?? {};
    for (const required of schema.required ?? []) {
      if (!Object.hasOwn(value, required)) {
        fail("INVALID_INPUT", `${path} is missing a required property`);
      }
    }
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(properties, key)) {
        validateSchemaValue(properties[key], value[key], `${path}.${key}`);
      } else if (schema.additionalProperties === false) {
        fail("INVALID_INPUT", `${path} contains an unexpected property`);
      }
    }
  }
};

/** Snapshot, validate and deeply freeze one T02 request argument object. */
export const validateArguments = (spec, candidate) => {
  if (!isPlainObject(spec)) {
    schemaFail("canonical tool descriptor must be a plain object");
  }
  const schema = readDataProperty(spec, "inputSchema", "INTERNAL");
  assertCanonicalJson(schema, "INTERNAL");
  assertSupportedSchema(schema);
  const snapshot = snapshotCanonicalJson(candidate, "INVALID_INPUT");
  validateSchemaValue(schema, snapshot, "tool arguments");
  if (!isPlainObject(snapshot)) {
    fail("INVALID_INPUT", "tool arguments must be a plain object");
  }
  return freezeCanonicalJson(snapshot);
};

export const normalizeClockValue = (value) => {
  const candidate = value instanceof Date ? value.toISOString() : value;
  if (!isExactRfc3339DateTime(candidate)) {
    fail("INTERNAL", "local stdio clock returned an invalid timestamp");
  }
  return candidate;
};

export const resultEnvelope = ({
  spec,
  requestId,
  workspaceId,
  state,
  data,
  degradationReason,
  generatedAt,
  receipts = [],
}) => ({
  protocol_version: PROTOCOL_VERSION,
  tool: spec.name,
  request_id: requestId,
  workspace_id: workspaceId,
  read_model_state: state,
  data,
  data_schema_refs: [...(spec.annotations.dataSchemaRefs ?? [])],
  receipts: snapshotCanonicalJson(receipts, "INTERNAL"),
  degradation_reason: degradationReason,
  generated_at: generatedAt,
});

const errorEnvelope = (spec, requestId, errorCode, message, details = null) => ({
  protocol_version: PROTOCOL_VERSION,
  tool: spec?.name ?? null,
  request_id: typeof requestId === "string" ? requestId : null,
  error_code: errorCode,
  message,
  retryable: errorCode === "INTERNAL",
  details,
});

export const failure = (spec, requestId, errorCode, message, details = null) => ({
  envelope: errorEnvelope(spec, requestId, errorCode, message, details),
  isError: true,
});

export const outcome = (envelope) => ({ envelope, isError: false });
