// Locating and running the plugin-resident Python runtime.
//
// The plugin ships its own copy of the application package. Python-dependent
// commands prefer EFOUNDRY_PYTHON when it names an absolute executable. When
// it is absent, the installed payload discovers only Python launchers and
// executables (never a global `efoundry`) in the fixed order documented by the
// runtime binding: py -3, python3, then python. Every discovered candidate must
// actually run this payload's bootstrap before it may be selected. The exact
// executable and launcher arguments are then pinned for this process.
//
// Every failure is a named code plus a human sentence. Python version and
// dependency failures are bootstrap contracts. Automatic discovery performs a
// bounded bootstrap probe once and caches only a successful exact candidate;
// every requested operation still rechecks the closed runtime tree.

import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { types as utilTypes } from "node:util";

/** Where the payload lives, derived from this file rather than the cwd. */
export function pluginRoot(fromUrl = import.meta.url) {
  // <plugin-root>/{src,dist}/python-runtime.mjs -> <plugin-root>
  return dirname(dirname(fileURLToPath(fromUrl)));
}

/** Named failures a caller can branch on. */
export const RUNTIME_ERRORS = Object.freeze({
  ARTIFACT_INPUT_INVALID: "ARTIFACT_INPUT_INVALID",
  ARTIFACT_INPUT_TOO_LARGE: "ARTIFACT_INPUT_TOO_LARGE",
  ARTIFACT_SCHEMA_UNAVAILABLE: "ARTIFACT_SCHEMA_UNAVAILABLE",
  ARTIFACT_VALIDATION_FAILED: "ARTIFACT_VALIDATION_FAILED",
  BUNDLED_IMPORT_FAILED: "BUNDLED_IMPORT_FAILED",
  BUNDLED_VALIDATION_FAILED: "BUNDLED_VALIDATION_FAILED",
  DOMAIN_ARTIFACT_VALIDATION_FAILED: "DOMAIN_ARTIFACT_VALIDATION_FAILED",
  DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE:
    "DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE",
  EVOLUTION_RUN_SPEC_QUALIFICATION_FAILED:
    "EVOLUTION_RUN_SPEC_QUALIFICATION_FAILED",
  EVOLUTION_RUN_EXECUTION_FAILED: "EVOLUTION_RUN_EXECUTION_FAILED",
  PYTHON_INTERPRETER_NOT_FOUND: "PYTHON_INTERPRETER_NOT_FOUND",
  PYTHON_VERSION_UNSUPPORTED: "PYTHON_VERSION_UNSUPPORTED",
  RUNTIME_INTEGRITY_FAILED: "RUNTIME_INTEGRITY_FAILED",
});

const PYTHON_CONFIGURATION_REQUIREMENT =
  "Python-dependent commands require Python 3.12+ with jsonschema and PyYAML. " +
  "Set EFOUNDRY_PYTHON to an absolute executable to override deterministic " +
  "discovery through py -3, python3, and python.";

const RUNTIME_MANIFEST_SCHEMA = "epistemic-foundry/mvp-runtime-manifest/v1";
const RUNTIME_INTEGRITY_MESSAGE =
  "the bundled runtime failed integrity validation";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const QUALIFIED_SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;
const INTERNAL_OPERATION_ENV = "EFOUNDRY_INTERNAL_OPERATION";
const INTERNAL_DISPATCH_TOKEN_ENV = "EFOUNDRY_INTERNAL_DISPATCH_TOKEN";
const INTERNAL_OPERATIONS = new Set([
  "_execute-qualified-evolution-run-stdin",
  "_prepare-research-snapshot-stdin",
  "_qualify-evolution-run-spec-stdin",
  "_validate-json-batch-stdin",
  "_validate-json-stdin",
]);
const INTERNAL_EXECUTION_OPERATION =
  "_execute-qualified-evolution-run-stdin";
const INTERNAL_VALIDATION_OPERATION = "_validate-json-stdin";
const INTERNAL_VALIDATION_BATCH_OPERATION = "_validate-json-batch-stdin";

const matchesInternalArgv = (operation, args) => {
  if (operation === INTERNAL_VALIDATION_OPERATION) {
    return Array.isArray(args) &&
      args.length === 3 &&
      args[0] === operation &&
      args[1] === "--" &&
      typeof args[2] === "string" &&
      args[2].length > 0;
  }
  return [
    JSON.stringify([operation]),
    JSON.stringify(["--json", operation]),
  ].includes(JSON.stringify(args));
};
const EVOLUTION_RUN_QUALIFICATION_KEYS = Object.freeze([
  "canonical_run_spec_base64",
  "evaluator_bundle_content_hash",
  "evaluator_bundle_hash",
  "evaluator_bundle_id",
  "evolution_run_id",
  "holdout_manifest_content_hash",
  "holdout_manifest_hash",
  "holdout_manifest_id",
  "spec_hash",
]);
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u;
const PACKAGE_PATH_PREFIX = "python/epistemic_foundry/";
const HAS_OPEN_NOFOLLOW =
  process.platform !== "win32" &&
  typeof constants.O_NOFOLLOW === "number" &&
  constants.O_NOFOLLOW !== 0;
const OPEN_NOFOLLOW = HAS_OPEN_NOFOLLOW ? constants.O_NOFOLLOW : 0;
const MAX_VALIDATION_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_VALIDATION_BATCH_ITEMS = 256;
const MAX_VALIDATION_BASE64_CHARACTERS =
  4 * Math.ceil(MAX_VALIDATION_INPUT_BYTES / 3);
const MAX_VALIDATION_OUTPUT_BYTES = 8 * MAX_VALIDATION_INPUT_BYTES;
const MAX_VALIDATION_TIMEOUT_MS = 30_000;
const MAX_EVOLUTION_TIMEOUT_MS = 30 * 60_000;
const INTERPRETER_PROBE_TIMEOUT_MS = 20_000;
const INTERPRETER_PROBE_MAX_BUFFER_BYTES = 1024 * 1024;
const INTERPRETER_VERSION_PATTERN = /^efoundry \d+\.\d+\.\d+$/u;
const PYENV_VERSION_PATTERN = /^[A-Za-z0-9._-]+$/u;
const _INTERPRETER_CACHE = new Map();
const MAX_QUALIFIED_RUN_REQUEST_BYTES = 40 * 1024 * 1024;
const CANONICAL_SCHEMA_REF_PATTERN =
  /^https:\/\/epistemic-foundry\.local\/schemas\/([a-z0-9]+(?:-[a-z0-9]+)*)\.schema\.json$/u;
// D03 receipts record either canonical form of the same reference: the absolute
// `$id` or the repository-relative `schemas/<name>.schema.json` path. Every one
// of the 127 canonical contracts satisfies
// `schema_id == "https://epistemic-foundry.local/" + schema_file`, so the two
// forms name the same schema, and the transition gate already treats them as
// interchangeable (transition-admission-gate.mjs:196-214).
//
// Only the absolute form was accepted here, so a caller passing the exact
// `schema_ref` D03 recorded got a validation FAILURE for a document that is
// valid. Measured: the sample InsightCard validated under the absolute ref and
// was refused under the relative one, which made the phase-artifact publisher
// mark a schema-valid artifact INVALID.
const RELATIVE_SCHEMA_REF_PATTERN =
  /^schemas\/([a-z0-9]+(?:-[a-z0-9]+)*)\.schema\.json$/u;
const DOMAIN_ARTIFACT_VALIDATION_MESSAGE =
  "bundled domain artifact validation failed";
const DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE_MESSAGE =
  "the bundled domain artifact validator is unavailable";
// A verdict about an artifact and a verdict about the validator are different
// facts, and only one of them is worth acting on by editing the artifact.
// These are the wrapper codes that mean the validator never reached a
// judgement: the interpreter is missing or unusable, the bundled runtime did
// not load or failed integrity, the schema registry could not answer, or the
// child could not complete. Reporting them as a validation failure told an
// operator their data was bad while the actual fault was the install, and it
// left the mutation handler's default branch answering INTERNAL with
// retryable:true — an instruction to retry forever against a fault no retry
// can clear. ARTIFACT_VALIDATION_FAILED and the malformed-input codes stay
// out of this set: those really are statements about the bytes.
const VALIDATOR_UNAVAILABLE_CODES = new Set([
  RUNTIME_ERRORS.ARTIFACT_SCHEMA_UNAVAILABLE,
  RUNTIME_ERRORS.BUNDLED_IMPORT_FAILED,
  RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED,
  RUNTIME_ERRORS.PYTHON_INTERPRETER_NOT_FOUND,
  RUNTIME_ERRORS.PYTHON_VERSION_UNSUPPORTED,
  RUNTIME_ERRORS.RUNTIME_INTEGRITY_FAILED,
]);
const VALIDATION_FAILURE_MESSAGES = Object.freeze({
  [RUNTIME_ERRORS.ARTIFACT_INPUT_INVALID]:
    "artifact validation input is invalid",
  [RUNTIME_ERRORS.ARTIFACT_INPUT_TOO_LARGE]:
    "artifact validation input exceeds the 8 MiB limit",
  [RUNTIME_ERRORS.ARTIFACT_SCHEMA_UNAVAILABLE]:
    "the requested artifact schema is unavailable",
  [RUNTIME_ERRORS.ARTIFACT_VALIDATION_FAILED]:
    "the artifact does not satisfy the requested schema",
  [RUNTIME_ERRORS.BUNDLED_IMPORT_FAILED]:
    "the bundled Python runtime could not be loaded",
  [RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED]:
    "bundled artifact validation could not be completed",
  [RUNTIME_ERRORS.EVOLUTION_RUN_SPEC_QUALIFICATION_FAILED]:
    "EvolutionRunSpec did not match the canonical rebuilt document",
  [RUNTIME_ERRORS.PYTHON_INTERPRETER_NOT_FOUND]:
    "the configured Python runtime is unavailable",
  [RUNTIME_ERRORS.PYTHON_VERSION_UNSUPPORTED]:
    "the configured Python version is unsupported",
  [RUNTIME_ERRORS.RUNTIME_INTEGRITY_FAILED]: RUNTIME_INTEGRITY_MESSAGE,
});
const PYTHON_VALIDATION_FAILURE_CODES = Object.freeze({
  INPUT_TOO_LARGE: RUNTIME_ERRORS.ARTIFACT_INPUT_TOO_LARGE,
  // The research-snapshot and qualified-run transports raise their own
  // too-large code. It is the same caller-fixable fact as INPUT_TOO_LARGE:
  // the supplied material exceeded the bound. Without this entry it fell
  // through to the BUNDLED_VALIDATION_FAILED default and was reported as a
  // broken runtime, which no operator can act on.
  QUALIFIED_RUN_INPUT_TOO_LARGE: RUNTIME_ERRORS.ARTIFACT_INPUT_TOO_LARGE,
  INVALID_UTF8: RUNTIME_ERRORS.ARTIFACT_INPUT_INVALID,
  INVALID_JSON: RUNTIME_ERRORS.ARTIFACT_INPUT_INVALID,
  ROOT_NOT_OBJECT: RUNTIME_ERRORS.ARTIFACT_INPUT_INVALID,
  SCHEMA_NOT_FOUND: RUNTIME_ERRORS.ARTIFACT_SCHEMA_UNAVAILABLE,
  SCHEMA_VALIDATION_FAILED: RUNTIME_ERRORS.ARTIFACT_VALIDATION_FAILED,
  RUN_SPEC_QUALIFICATION_FAILED:
    RUNTIME_ERRORS.EVOLUTION_RUN_SPEC_QUALIFICATION_FAILED,
  VALIDATION_INTERNAL_ERROR: RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED,
});

function validationFailure(errorCode) {
  const selected = Object.hasOwn(VALIDATION_FAILURE_MESSAGES, errorCode)
    ? errorCode
    : RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED;
  return {
    ok: false,
    error_code: selected,
    message: VALIDATION_FAILURE_MESSAGES[selected],
  };
}

function domainArtifactValidationFailure() {
  const error = new Error(DOMAIN_ARTIFACT_VALIDATION_MESSAGE);
  error.name = "BundledDomainArtifactValidationError";
  error.code = RUNTIME_ERRORS.DOMAIN_ARTIFACT_VALIDATION_FAILED;
  error.stack = `${error.name}: ${error.message}`;
  return error;
}

function domainArtifactValidatorUnavailable() {
  const error = new Error(DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE_MESSAGE);
  error.name = "BundledDomainArtifactValidatorUnavailableError";
  error.code = RUNTIME_ERRORS.DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE;
  error.stack = `${error.name}: ${error.message}`;
  return error;
}

function runtimeIntegrityFailure() {
  return {
    error_code: RUNTIME_ERRORS.RUNTIME_INTEGRITY_FAILED,
    message: RUNTIME_INTEGRITY_MESSAGE,
    ok: false,
  };
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function isCanonicalRuntimePath(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.startsWith("/") ||
    isAbsolute(value) ||
    value.includes("\\") ||
    value.includes(":") ||
    CONTROL_CHARACTER_PATTERN.test(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  return !segments.some(
    (segment) => segment === "" || segment === "." || segment === "..",
  );
}

function isConfinedWithin(root, candidate) {
  const fromRoot = relative(root, candidate);
  return (
    fromRoot !== "" &&
    fromRoot !== ".." &&
    !fromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(fromRoot)
  );
}

function sameStringSet(left, right) {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function isRegularFileSnapshot(snapshot) {
  return !snapshot.isSymbolicLink() && snapshot.isFile();
}

function isDirectorySnapshot(snapshot) {
  return !snapshot.isSymbolicLink() && snapshot.isDirectory();
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

/**
 * Read one manifest-selected regular file through a descriptor.
 *
 * O_NOFOLLOW closes the final-component symlink race on platforms that expose
 * it. The lstat/fstat identity comparison prevents a final-component link from
 * silently selecting a different inode during this observation. This remains
 * a point-in-time installation-drift check, not a same-user immutability claim.
 */
function readStableRegularFile(path) {
  const pathBefore = lstatSync(path, { bigint: true });
  if (!isRegularFileSnapshot(pathBefore)) throw new Error("unsafe runtime file");

  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | OPEN_NOFOLLOW);
    const descriptorBefore = fstatSync(descriptor, { bigint: true });
    if (
      !isRegularFileSnapshot(descriptorBefore) ||
      !sameIdentity(pathBefore, descriptorBefore)
    ) {
      throw new Error("runtime file changed before reading");
    }

    const bytes = readFileSync(descriptor);
    if (descriptorBefore.size !== BigInt(bytes.byteLength)) {
      throw new Error("runtime file changed while reading");
    }
    return bytes;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function enumerateRuntimeTree(runtimeRoot) {
  const directories = new Set();
  const files = new Set();
  const pending = [{ absolute: runtimeRoot, relative: "" }];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!isDirectorySnapshot(lstatSync(current.absolute, { bigint: true }))) {
      return null;
    }
    for (const name of readdirSync(current.absolute)) {
      const childAbsolute = join(current.absolute, name);
      const childRelative =
        current.relative === "" ? name : `${current.relative}/${name}`;
      const childStat = lstatSync(childAbsolute, { bigint: true });
      if (childStat.isSymbolicLink()) return null;
      if (childStat.isDirectory()) {
        directories.add(childRelative);
        pending.push({ absolute: childAbsolute, relative: childRelative });
        continue;
      }
      if (isRegularFileSnapshot(childStat)) {
        files.add(childRelative);
        continue;
      }
      return null;
    }
  }
  return { directories, files };
}

function lstatManifestEntry(runtimeRoot, manifestPath) {
  const segments = manifestPath.split("/");
  let absolute = runtimeRoot;
  for (let index = 0; index < segments.length; index += 1) {
    absolute = join(absolute, segments[index]);
    const entryStat = lstatSync(absolute, { bigint: true });
    if (entryStat.isSymbolicLink()) return null;
    const isFile = index === segments.length - 1;
    if (
      isFile
        ? !isRegularFileSnapshot(entryStat)
        : !isDirectorySnapshot(entryStat)
    ) {
      return null;
    }
  }
  return absolute;
}

function inspectRuntimeManifest(manifest) {
  if (!isPlainObject(manifest)) return null;
  const files = manifest.files;
  if (
    manifest.schema !== RUNTIME_MANIFEST_SCHEMA ||
    manifest.python_requirement !== ">=3.12" ||
    !Array.isArray(files) ||
    !Number.isSafeInteger(manifest.file_count) ||
    manifest.file_count !== files.length ||
    typeof manifest.closure_sha256 !== "string" ||
    !SHA256_PATTERN.test(manifest.closure_sha256)
  ) {
    return null;
  }

  const expectedDirectories = new Set();
  const expectedFiles = new Set(["runtime-manifest.json"]);
  let bootstrapCount = 0;
  let previousPath = null;
  for (const entry of files) {
    if (
      !isPlainObject(entry) ||
      !isCanonicalRuntimePath(entry.path) ||
      typeof entry.sha256 !== "string" ||
      !SHA256_PATTERN.test(entry.sha256) ||
      expectedFiles.has(entry.path) ||
      (previousPath !== null && previousPath >= entry.path)
    ) {
      return null;
    }
    if (entry.path === "bootstrap.py") {
      bootstrapCount += 1;
    } else if (!entry.path.startsWith(PACKAGE_PATH_PREFIX)) {
      return null;
    }

    const segments = entry.path.split("/");
    let directory = "";
    for (const segment of segments.slice(0, -1)) {
      directory = directory === "" ? segment : `${directory}/${segment}`;
      expectedDirectories.add(directory);
    }
    expectedFiles.add(entry.path);
    previousPath = entry.path;
  }
  if (bootstrapCount !== 1) return null;
  return { expectedDirectories, expectedFiles, files };
}

/**
 * Verify the staged runtime against the hashes its manifest recorded.
 *
 * Recording hashes and never checking them proves nothing. This validates the
 * manifest contract, rejects unsafe filesystem entries, reconciles the complete
 * runtime tree, and hashes every recorded regular file through a stable open
 * descriptor. It is a point-in-time integrity observation, not a claim that a
 * later pathname-based Python import is bound to the same bytes.
 *
 * The manifest itself is not self-authenticating; it detects accident and
 * partial installation, not a determined attacker who rewrites both.
 */
export function verifyRuntimeIntegrity(root = pluginRoot()) {
  try {
    const { root: runtimeRoot } = runtimePaths(root);
    const runtimeStat = lstatSync(runtimeRoot, { bigint: true });
    if (!isDirectorySnapshot(runtimeStat)) {
      return runtimeIntegrityFailure();
    }
    const canonicalRuntimeRoot = realpathSync(runtimeRoot);

    const read = readRuntimeManifest(root);
    if (!read.ok) return read;
    const manifest = read.manifest;
    const inspection = inspectRuntimeManifest(manifest);
    if (inspection === null) return runtimeIntegrityFailure();
    const { expectedDirectories, expectedFiles, files } = inspection;

    const actualTree = enumerateRuntimeTree(runtimeRoot);
    if (
      actualTree === null ||
      !sameStringSet(actualTree.files, expectedFiles) ||
      !sameStringSet(actualTree.directories, expectedDirectories)
    ) {
      return runtimeIntegrityFailure();
    }

    const closure = createHash("sha256");
    for (const entry of files) {
      const absolute = lstatManifestEntry(runtimeRoot, entry.path);
      if (absolute === null) return runtimeIntegrityFailure();
      const canonicalEntry = realpathSync(absolute);
      if (!isConfinedWithin(canonicalRuntimeRoot, canonicalEntry)) {
        return runtimeIntegrityFailure();
      }
      const actualHash = createHash("sha256")
        .update(readStableRegularFile(absolute))
        .digest("hex");
      if (realpathSync(absolute) !== canonicalEntry) {
        return runtimeIntegrityFailure();
      }
      if (actualHash !== entry.sha256) return runtimeIntegrityFailure();
      closure.update(entry.path).update("\0").update(entry.sha256).update("\0");
    }
    if (closure.digest("hex") !== manifest.closure_sha256) {
      return runtimeIntegrityFailure();
    }

    return { file_count: files.length, ok: true };
  } catch {
    return runtimeIntegrityFailure();
  }
}

/** Paths that make up the bundled runtime. */
export function runtimePaths(root = pluginRoot()) {
  const runtime = join(root, "runtime");
  return Object.freeze({
    bootstrap: join(runtime, "bootstrap.py"),
    manifest: join(runtime, "runtime-manifest.json"),
    packageRoot: join(runtime, "python"),
    root: runtime,
  });
}

/**
 * Read the recorded manifest for this payload.
 *
 * A missing or unreadable manifest is reported rather than defaulted: the
 * manifest is how a user finds out which bytes the payload records.
 */
export function readRuntimeManifest(root = pluginRoot()) {
  const { manifest, root: runtimeRoot } = runtimePaths(root);
  const payloadRoot = join(root, "dist");
  const payloadManifest = join(payloadRoot, "payload-manifest.json");
  try {
    const runtimeStat = lstatSync(runtimeRoot, { bigint: true });
    const manifestStat = lstatSync(manifest, { bigint: true });
    const payloadRootStat = lstatSync(payloadRoot, { bigint: true });
    const payloadManifestStat = lstatSync(payloadManifest, { bigint: true });
    if (
      !isDirectorySnapshot(runtimeStat) ||
      !isRegularFileSnapshot(manifestStat) ||
      !isDirectorySnapshot(payloadRootStat) ||
      !isRegularFileSnapshot(payloadManifestStat)
    ) {
      return runtimeIntegrityFailure();
    }
    const canonicalRuntimeRoot = realpathSync(runtimeRoot);
    const canonicalManifest = realpathSync(manifest);
    const canonicalPayloadRoot = realpathSync(payloadRoot);
    const canonicalPayloadManifest = realpathSync(payloadManifest);
    if (
      !isConfinedWithin(canonicalRuntimeRoot, canonicalManifest) ||
      !isConfinedWithin(canonicalPayloadRoot, canonicalPayloadManifest)
    ) {
      return runtimeIntegrityFailure();
    }
    const runtimeManifestBytes = readStableRegularFile(manifest);
    const payloadManifestBytes = readStableRegularFile(payloadManifest);
    const parsed = JSON.parse(runtimeManifestBytes.toString("utf8"));
    const parsedPayload = JSON.parse(payloadManifestBytes.toString("utf8"));
    if (
      realpathSync(manifest) !== canonicalManifest ||
      realpathSync(payloadManifest) !== canonicalPayloadManifest
    ) {
      return runtimeIntegrityFailure();
    }
    const expectedRuntimeManifestSha256 = parsedPayload?.runtime_manifest_sha256;
    const actualRuntimeManifestSha256 = `sha256:${createHash("sha256")
      .update(runtimeManifestBytes)
      .digest("hex")}`;
    if (
      !isPlainObject(parsedPayload) ||
      typeof expectedRuntimeManifestSha256 !== "string" ||
      !QUALIFIED_SHA256_PATTERN.test(expectedRuntimeManifestSha256) ||
      expectedRuntimeManifestSha256 !== actualRuntimeManifestSha256 ||
      inspectRuntimeManifest(parsed) === null
    ) {
      return runtimeIntegrityFailure();
    }
    return { manifest: parsed, ok: true };
  } catch {
    return runtimeIntegrityFailure();
  }
}

const environmentValue = (environment, name) => {
  if (environment === null || typeof environment !== "object") return undefined;
  const exact = environment[name];
  if (typeof exact === "string") return exact;
  if (process.platform !== "win32") return undefined;
  const key = Object.keys(environment).find(
    (candidate) => candidate.toLowerCase() === name.toLowerCase(),
  );
  return key === undefined ? undefined : environment[key];
};

const regularFile = (candidate) => {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
};

const pathDirectories = (environment) => {
  const raw = environmentValue(environment, "PATH");
  if (typeof raw !== "string" || raw.length === 0) return [];
  return raw
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"|"$/gu, ""))
    .filter((entry) => entry.length > 0 && isAbsolute(entry));
};

const pathExecutables = (environment, basename) => {
  const filename = process.platform === "win32" ? `${basename}.exe` : basename;
  const discovered = [];
  for (const directory of pathDirectories(environment)) {
    const candidate = join(directory, filename);
    if (regularFile(candidate)) discovered.push(candidate);
  }
  return discovered;
};

const pyenvInterpreter = (environment) => {
  if (process.platform !== "win32") return null;
  const root = environmentValue(environment, "PYENV_ROOT");
  if (typeof root !== "string" || !isAbsolute(root)) return null;
  let version = environmentValue(environment, "PYENV_VERSION");
  try {
    if (typeof version !== "string" || version.trim().length === 0) {
      version = readFileSync(join(root, "version"), "utf8").split(/\r?\n/u)[0];
    }
  } catch {
    return null;
  }
  const normalized = version.trim();
  if (!PYENV_VERSION_PATTERN.test(normalized)) return null;
  const candidate = join(root, "versions", normalized, "python.exe");
  return regularFile(candidate) ? candidate : null;
};

const candidateIdentity = (candidate) =>
  JSON.stringify([candidate.command, ...candidate.args]);

const automaticCandidates = (environment) => {
  const candidates = [];
  const add = (command, args, source) => {
    const candidate = { args, command, source };
    if (!candidates.some((current) => candidateIdentity(current) === candidateIdentity(candidate))) {
      candidates.push(candidate);
    }
  };
  if (process.platform === "win32") {
    for (const command of pathExecutables(environment, "py")) {
      add(command, ["-3"], "py -3");
    }
  }
  const pyenv = pyenvInterpreter(environment);
  if (pyenv !== null) add(pyenv, [], "python3 (pyenv)");
  for (const command of pathExecutables(environment, "python3")) {
    add(command, [], "python3");
  }
  if (pyenv !== null) add(pyenv, [], "python (pyenv)");
  for (const command of pathExecutables(environment, "python")) {
    add(command, [], "python");
  }
  return candidates;
};

/** Inspect the exact interpreter candidates without executing any of them. */
export function inspectInterpreterConfiguration(environment = process.env) {
  const override = environmentValue(environment, "EFOUNDRY_PYTHON");
  if (typeof override === "string" && override.length > 0) {
    if (!isAbsolute(override) || !regularFile(override)) {
      return {
        configured: true,
        error_code: RUNTIME_ERRORS.PYTHON_INTERPRETER_NOT_FOUND,
        message:
          `EFOUNDRY_PYTHON does not identify an absolute regular file: ${override}. ` +
          PYTHON_CONFIGURATION_REQUIREMENT,
        ok: false,
      };
    }
    const candidates = [{ args: [], command: override, source: "EFOUNDRY_PYTHON" }];
    return {
      candidates,
      command: override,
      configured: true,
      identity: candidateIdentity(candidates[0]),
      ok: true,
      source: candidates[0].source,
    };
  }
  const candidates = automaticCandidates(environment);
  if (candidates.length === 0) {
    return {
      configured: false,
      error_code: RUNTIME_ERRORS.PYTHON_INTERPRETER_NOT_FOUND,
      message: `No Python launcher or executable was discovered. ${PYTHON_CONFIGURATION_REQUIREMENT}`,
      ok: false,
    };
  }
  return {
    candidates,
    command: candidates[0].command,
    configured: true,
    identity: JSON.stringify(candidates.map(candidateIdentity)),
    ok: true,
    source: "automatic",
  };
}

const bootstrapFailure = (run) => {
  try {
    const failure = JSON.parse(String(run.stderr ?? "").trim());
    if (
      isPlainObject(failure) &&
      failure.status === "BOOTSTRAP_FAILED" &&
      typeof failure.error_code === "string" &&
      typeof failure.message === "string"
    ) {
      return failure;
    }
  } catch {
    // The caller reports a stable discovery failure below.
  }
  return null;
};

const probeInterpreterCandidate = (candidate, root, environment) => {
  const { bootstrap } = runtimePaths(root);
  const run = spawnSync(
    candidate.command,
    [...candidate.args, "-I", "-B", bootstrap, "--version"],
    {
      encoding: "utf8",
      env: environment,
      maxBuffer: INTERPRETER_PROBE_MAX_BUFFER_BYTES,
      timeout: INTERPRETER_PROBE_TIMEOUT_MS,
      windowsHide: true,
    },
  );
  if (
    run.error === undefined &&
    run.status === 0 &&
    INTERPRETER_VERSION_PATTERN.test(String(run.stdout ?? "").trim())
  ) {
    return { ok: true };
  }
  const diagnostic = run.error !== undefined
    ? `the interpreter candidate could not start: ${run.error.message}`
    : run.status !== 0
      ? `the auxiliary probe exited with status ${run.status} rather than 0`
      : "the auxiliary probe did not report a recognised runtime version";
  return {
    diagnostic,
    failure: bootstrapFailure(run),
    ok: false,
    started: run.error === undefined,
  };
};

/**
 * Resolve and execution-qualify one interpreter for this payload.
 *
 * An explicit override is exclusive: a broken EFOUNDRY_PYTHON is never hidden
 * by fallback. With no override, candidates are tried in documented order and
 * only a clean bundled-bootstrap answer is cached. This prevents the Windows
 * Store alias or an older ambient Python from shadowing a usable Python 3.12.
 */
export function resolveInterpreter(root = pluginRoot(), environment = process.env) {
  // This is the final closed-tree check before the execution decision.
  const integrity = verifyRuntimeIntegrity(root);
  if (!integrity.ok) return integrity;

  const configuration = inspectInterpreterConfiguration(environment);
  if (!configuration.ok) return configuration;
  const cacheKey = `${realpathSync(root)}\0${configuration.identity}`;
  const cached = _INTERPRETER_CACHE.get(cacheKey);
  if (cached !== undefined) return { ...cached };

  let strongestFailure = null;
  let strongestDiagnostic = null;
  let anyStarted = false;
  for (const candidate of configuration.candidates) {
    const probe = probeInterpreterCandidate(candidate, root, environment);
    anyStarted ||= probe.started === true;
    if (probe.ok) {
      const resolved = {
        args: [...candidate.args],
        command: candidate.command,
        discovered: candidate.source !== "EFOUNDRY_PYTHON",
        ok: true,
        source: candidate.source,
      };
      _INTERPRETER_CACHE.set(cacheKey, resolved);
      return { ...resolved };
    }
    if (probe.failure !== null) {
      if (probe.failure.error_code === RUNTIME_ERRORS.RUNTIME_INTEGRITY_FAILED) {
        return {
          error_code: probe.failure.error_code,
          message: probe.failure.message,
          ok: false,
        };
      }
      strongestFailure = probe.failure;
    } else if (strongestDiagnostic === null) {
      strongestDiagnostic = probe.diagnostic;
    }
  }
  return {
    error_code:
      strongestFailure?.error_code ?? RUNTIME_ERRORS.PYTHON_INTERPRETER_NOT_FOUND,
    message:
      strongestFailure?.message ??
      strongestDiagnostic ??
      (anyStarted
        ? `Discovered Python candidates could not run the bundled runtime. ${PYTHON_CONFIGURATION_REQUIREMENT}`
        : `No discovered Python candidate could be started. ${PYTHON_CONFIGURATION_REQUIREMENT}`),
    ok: false,
  };
}

/**
 * Run one requested CLI operation through the plugin-resident bootstrap.
 *
 * Every invocation resolves the configured interpreter and rechecks the
 * staged runtime; callers cannot inject a pre-resolved interpreter object.
 * There is no separate readiness probe. `-I` isolates ambient Python paths,
 * while the bootstrap performs the version/import checks and operation in the
 * same child.
 */
export function runBundledCli(
  args,
  {
    cwd,
    input,
    internalOperation,
    maxBufferBytes = 64 * 1024 * 1024,
    root = pluginRoot(),
    timeoutMs = 30 * 60_000,
  } = {},
) {
  const { bootstrap } = runtimePaths(root);
  const resolved = resolveInterpreter(root);
  if (!resolved.ok) return resolved;
  if (
    internalOperation !== undefined &&
    (!INTERNAL_OPERATIONS.has(internalOperation) ||
      !matchesInternalArgv(internalOperation, args))
  ) {
    return {
      error_code: RUNTIME_ERRORS.RUNTIME_INTEGRITY_FAILED,
      message: "private runtime dispatch is invalid",
      ok: false,
    };
  }
  const childEnv = { ...process.env };
  delete childEnv[INTERNAL_OPERATION_ENV];
  delete childEnv[INTERNAL_DISPATCH_TOKEN_ENV];
  if (internalOperation !== undefined) {
    childEnv[INTERNAL_OPERATION_ENV] = internalOperation;
    childEnv[INTERNAL_DISPATCH_TOKEN_ENV] = randomBytes(32).toString("hex");
  }
  const spawnOptions = {
    cwd: cwd ?? process.cwd(),
    encoding: "utf8",
    env: childEnv,
    maxBuffer: maxBufferBytes,
    timeout: timeoutMs,
    windowsHide: true,
  };
  if (input !== undefined) spawnOptions.input = input;
  const result = spawnSync(
    resolved.command,
    [...resolved.args, "-I", "-B", bootstrap, ...args],
    spawnOptions,
  );
  if (result.error) {
    return {
      error_code: RUNTIME_ERRORS.PYTHON_INTERPRETER_NOT_FOUND,
      message: `the runtime could not be started: ${result.error.message}`,
      ok: false,
    };
  }
  return {
    ok: true,
    status: result.status ?? 1,
    stderr: String(result.stderr ?? ""),
    stdout: String(result.stdout ?? ""),
  };
}

/** Run a long-lived bundled operation without blocking the Node event loop. */
async function runBundledCliAsync(
  args,
  {
    cwd,
    dispatchPermit,
    evolutionLockKey,
    evolutionLockProbe = false,
    input,
    internalOperation,
    maxBufferBytes = 64 * 1024 * 1024,
    root = pluginRoot(),
    timeoutMs = MAX_EVOLUTION_TIMEOUT_MS,
  } = {},
) {
  const { bootstrap } = runtimePaths(root);
  const resolved = resolveInterpreter(root);
  if (!resolved.ok) return resolved;
  const supervised = evolutionLockKey !== undefined;
  if (
    typeof evolutionLockProbe !== "boolean" ||
    (evolutionLockProbe && !supervised) ||
    (supervised &&
      (typeof evolutionLockKey !== "string" ||
        !/^[0-9a-f]{64}$/u.test(evolutionLockKey) ||
        typeof dispatchPermit !== "function" ||
        utilTypes.isProxy(dispatchPermit))) ||
    (supervised &&
      !evolutionLockProbe &&
      internalOperation !== INTERNAL_EXECUTION_OPERATION) ||
    (internalOperation !== undefined &&
      (!INTERNAL_OPERATIONS.has(internalOperation) ||
        internalOperation !== INTERNAL_EXECUTION_OPERATION ||
        !supervised ||
        evolutionLockProbe ||
        JSON.stringify(args) !==
          JSON.stringify(["--json", INTERNAL_EXECUTION_OPERATION])))
  ) {
    return {
      error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
      message: "async evolution supervision is invalid",
      ok: false,
    };
  }
  return await new Promise((resolve) => {
    let child;
    try {
      const childEnv = { ...process.env };
      delete childEnv.EFOUNDRY_ASYNC_CONTROL_FD;
      delete childEnv.EFOUNDRY_ASYNC_READY_FD;
      delete childEnv.EFOUNDRY_EVOLUTION_CONTAINER_JOURNAL;
      delete childEnv.EFOUNDRY_EVOLUTION_LOCK_KEY;
      delete childEnv.EFOUNDRY_EVOLUTION_LOCK_PROBE;
      delete childEnv[INTERNAL_OPERATION_ENV];
      delete childEnv[INTERNAL_DISPATCH_TOKEN_ENV];
      if (internalOperation !== undefined) {
        childEnv[INTERNAL_OPERATION_ENV] = internalOperation;
        childEnv[INTERNAL_DISPATCH_TOKEN_ENV] = randomBytes(32).toString("hex");
      }
      if (supervised) {
        childEnv.EFOUNDRY_ASYNC_CONTROL_FD = "3";
        childEnv.EFOUNDRY_ASYNC_READY_FD = "4";
        childEnv.EFOUNDRY_EVOLUTION_LOCK_KEY = evolutionLockKey;
        if (evolutionLockProbe) {
          childEnv.EFOUNDRY_EVOLUTION_LOCK_PROBE = "1";
        }
      }
      child = spawn(
        resolved.command,
        [...resolved.args, "-I", "-B", bootstrap, ...args],
        {
          cwd: cwd ?? process.cwd(),
          detached: process.platform !== "win32",
          env: childEnv,
          windowsHide: true,
          stdio: supervised
            ? ["pipe", "pipe", "pipe", "pipe", "pipe"]
            : ["pipe", "pipe", "pipe"],
        },
      );
    } catch (error) {
      resolve({
        error_code: RUNTIME_ERRORS.PYTHON_INTERPRETER_NOT_FOUND,
        message: `the runtime could not be started: ${error.message}`,
        ok: false,
      });
      return;
    }
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let childClosed = false;
    let settled = false;
    let timer = null;
    let hardKillTimer = null;
    let failureAfterClose = null;
    let dispatchAuthorized = !supervised;
    let readyBytes = Buffer.alloc(0);
    let expectedStdoutBytes = null;
    let expectedStderrBytes = null;
    let reportedStatus = null;
    let releasePromise = null;
    let abortPromise = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (hardKillTimer !== null) clearTimeout(hardKillTimer);
      if (supervised) {
        child.stdio[3]?.destroy();
        child.stdio[4]?.destroy();
      }
      resolve(value);
    };
    const terminateTree = () => {
      if (!Number.isSafeInteger(child.pid) || child.pid <= 0) {
        child.kill();
        return;
      }
      if (process.platform === "win32") {
        let killer;
        try {
          killer = spawn(
            "taskkill.exe",
            ["/PID", String(child.pid), "/T", "/F"],
            { stdio: "ignore", windowsHide: true },
          );
        } catch {
          child.kill();
          return;
        }
        killer.on("error", () => child.kill());
        return;
      }
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    };
    const requestSupervisedAbort = () => {
      const control = supervised ? child.stdio[3] : null;
      if (
        supervised &&
        dispatchAuthorized &&
        control !== null &&
        control !== undefined &&
        control.destroyed !== true &&
        control.writable === true
      ) {
        try {
          control.write("A", (error) => {
            if (error && !childClosed) terminateTree();
          });
        } catch {
          control.destroy();
          terminateTree();
        }
        return;
      }
      terminateTree();
    };
    const releaseEvolutionLock = () => {
      if (releasePromise !== null) return releasePromise;
      releasePromise = new Promise((releaseResolve, releaseReject) => {
        if (childClosed) {
          releaseResolve();
          return;
        }
        let released = false;
        const releaseDone = () => {
          if (released) return;
          released = true;
          clearTimeout(releaseTimer);
          clearTimeout(releaseHardTimer);
          releaseResolve();
        };
        const releaseTimer = setTimeout(() => {
          requestSupervisedAbort();
        }, 5_000);
        const releaseHardTimer = setTimeout(() => {
          if (released) return;
          released = true;
          releaseReject(new Error("the evolution generation lock did not release"));
        }, 10_000);
        child.once("close", releaseDone);
        try {
          child.stdio[3].end("F");
        } catch {
          terminateTree();
        }
      });
      return releasePromise;
    };
    const abortEvolutionExecution = () => {
      if (abortPromise !== null) return abortPromise;
      abortPromise = new Promise((abortResolve, abortReject) => {
        if (childClosed) {
          abortResolve();
          return;
        }
        let closed = false;
        const abortDone = () => {
          if (closed) return;
          closed = true;
          clearTimeout(abortHardTimer);
          clearTimeout(abortProofTimer);
          abortResolve();
        };
        const abortHardTimer = setTimeout(() => {
          if (closed || childClosed) return;
          requestSupervisedAbort();
        }, 5_000);
        const abortProofTimer = setTimeout(() => {
          if (closed) return;
          closed = true;
          abortReject(new Error("the evolution process tree did not quiesce"));
        }, 10_000);
        child.once("close", abortDone);
        requestSupervisedAbort();
      });
      return abortPromise;
    };
    const terminateThenFinish = (failure) => {
      if (failureAfterClose !== null || settled) return;
      failureAfterClose = failure;
      if (timer !== null) clearTimeout(timer);
      requestSupervisedAbort();
      hardKillTimer = setTimeout(() => {
        if (settled || childClosed) return;
        requestSupervisedAbort();
      }, 5_000);
    };
    const deliverSupervisedResult = () => {
      if (
        !supervised ||
        settled ||
        reportedStatus === null ||
        expectedStdoutBytes === null ||
        expectedStderrBytes === null
      ) {
        return;
      }
      if (
        stdoutBytes > expectedStdoutBytes ||
        stderrBytes > expectedStderrBytes
      ) {
        terminateThenFinish({
          error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
          message: "the evolution child output framing is invalid",
          ok: false,
        });
        return;
      }
      if (
        stdoutBytes !== expectedStdoutBytes ||
        stderrBytes !== expectedStderrBytes
      ) {
        return;
      }
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (hardKillTimer !== null) clearTimeout(hardKillTimer);
      resolve({
        abortEvolutionExecution,
        ok: true,
        releaseEvolutionLock,
        status: reportedStatus,
        stderr: Buffer.concat(stderr).toString("utf8"),
        stdout: Buffer.concat(stdout).toString("utf8"),
      });
    };
    const overflow = () => {
      terminateThenFinish({
        error_code: RUNTIME_ERRORS.BUNDLED_IMPORT_FAILED,
        message: "the runtime output exceeded its bounded buffer",
        ok: false,
      });
    };
    child.stdout.on("data", (chunk) => {
      outputBytes += chunk.byteLength;
      stdoutBytes += chunk.byteLength;
      if (outputBytes > maxBufferBytes) return overflow();
      stdout.push(Buffer.from(chunk));
      deliverSupervisedResult();
    });
    child.stderr.on("data", (chunk) => {
      outputBytes += chunk.byteLength;
      stderrBytes += chunk.byteLength;
      if (outputBytes > maxBufferBytes) return overflow();
      stderr.push(Buffer.from(chunk));
      deliverSupervisedResult();
    });
    child.on("error", (error) => {
      const failure = {
        error_code: RUNTIME_ERRORS.PYTHON_INTERPRETER_NOT_FOUND,
        message: `the runtime could not be started: ${error.message}`,
        ok: false,
      };
      if (
        supervised &&
        Number.isSafeInteger(child.pid) &&
        child.pid > 0
      ) {
        terminateThenFinish(failure);
        return;
      }
      finish(failure);
    });
    child.on("close", (code) => {
      childClosed = true;
      if (failureAfterClose !== null) {
        finish(failureAfterClose);
        return;
      }
      if (supervised) {
        finish({
          error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
          message: "the evolution child closed without a complete result frame",
          ok: false,
        });
        return;
      }
      finish({
        ok: true,
        status: code ?? 1,
        stderr: Buffer.concat(stderr).toString("utf8"),
        stdout: Buffer.concat(stdout).toString("utf8"),
      });
    });
    child.stdin.on("error", (error) => {
      terminateThenFinish({
        error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
        message: `the runtime input channel failed: ${error.message}`,
        ok: false,
      });
    });
    if (supervised) {
      const control = child.stdio[3];
      const ready = child.stdio[4];
      const supervisionFailure = (message) => {
        terminateThenFinish({
          error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
          message,
          ok: false,
        });
      };
      control.on("error", () => {
        if (!settled) supervisionFailure("the evolution control channel failed");
      });
      ready.on("error", () => {
        if (!settled) supervisionFailure("the evolution readiness channel failed");
      });
      ready.on("data", (chunk) => {
        if (failureAfterClose !== null || settled) return;
        readyBytes = Buffer.concat([readyBytes, Buffer.from(chunk)]);
        if (readyBytes.byteLength > 160) {
          supervisionFailure("the evolution child readiness handshake is invalid");
          return;
        }
        while (true) {
          const newline = readyBytes.indexOf(0x0a);
          if (newline < 0) return;
          const line = readyBytes.subarray(0, newline).toString("ascii");
          readyBytes = readyBytes.subarray(newline + 1);
          if (!dispatchAuthorized) {
            if (line !== "READY") {
              supervisionFailure("the evolution child readiness handshake is invalid");
              return;
            }
            try {
              dispatchPermit();
              dispatchAuthorized = true;
              control.write("G", (error) => {
                if (error && !settled) {
                  supervisionFailure("the evolution dispatch handshake failed");
                }
              });
            } catch {
              supervisionFailure("the evolution dispatch receipt could not be recorded");
            }
            continue;
          }
          const match = /^RESULT ([0-9]{1,3}) ([0-9]+) ([0-9]+)$/u.exec(line);
          if (
            match === null ||
            reportedStatus !== null ||
            Number(match[1]) > 255 ||
            !Number.isSafeInteger(Number(match[2])) ||
            !Number.isSafeInteger(Number(match[3])) ||
            Number(match[2]) + Number(match[3]) > maxBufferBytes
          ) {
            supervisionFailure("the evolution child result handshake is invalid");
            return;
          }
          reportedStatus = Number(match[1]);
          expectedStdoutBytes = Number(match[2]);
          expectedStderrBytes = Number(match[3]);
          deliverSupervisedResult();
        }
      });
    }
    timer = setTimeout(() => {
      terminateThenFinish({
        error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
        message: "qualified evolution run exceeded its time budget",
        ok: false,
      });
    }, Math.min(timeoutMs, MAX_EVOLUTION_TIMEOUT_MS));
    if (input === undefined) child.stdin.end();
    else child.stdin.end(input);
  });
}

/**
 * Fence one previously committed generation before recovery or succession.
 *
 * The bootstrap acquires the same OS lock used by scientific execution, then
 * runs no application code.  The callback therefore observes exact process-
 * tree quiescence; FINISH is sent only after the callback has reconciled the
 * generation, and this function waits for lock release before returning.
 */
export async function quiesceBundledEvolutionGenerationAsync(
  evolutionLockKey,
  onLockAcquired,
  options = {},
) {
  if (
    typeof evolutionLockKey !== "string" ||
    !/^[0-9a-f]{64}$/u.test(evolutionLockKey) ||
    typeof onLockAcquired !== "function" ||
    utilTypes.isProxy(onLockAcquired) ||
    options === null ||
    typeof options !== "object" ||
    Array.isArray(options) ||
    utilTypes.isProxy(options)
  ) {
    return {
      error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
      message: "evolution generation quiescence request is invalid",
      ok: false,
    };
  }
  const run = await runBundledCliAsync([], {
    cwd: options.cwd,
    dispatchPermit: onLockAcquired,
    evolutionLockKey,
    evolutionLockProbe: true,
    maxBufferBytes: 1024,
    root: options.root,
    timeoutMs: boundEvolutionQuiescenceTimeout(options.timeoutMs),
  });
  if (!run.ok) return run;
  const release = run.releaseEvolutionLock;
  const abort = run.abortEvolutionExecution;
  const canRelease =
    typeof release === "function" && !utilTypes.isProxy(release);
  const canAbort = typeof abort === "function" && !utilTypes.isProxy(abort);
  let result = { ok: true };
  if (
    run.status !== 0 ||
    run.stdout !== "" ||
    run.stderr !== "" ||
    !canRelease ||
    !canAbort
  ) {
    result = {
      error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
      message: "evolution generation quiescence could not be proven",
      ok: false,
    };
  }
  if (result.ok !== true) {
    try {
      if (canAbort) await abort();
      else if (canRelease) await release();
    } catch {
      return {
        error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
        message: "evolution generation quiescence could not be proven",
        ok: false,
      };
    }
    return result;
  }
  try {
    await release();
  } catch {
    try {
      await abort();
    } catch {
      // The refusal remains fail-closed; no quiescence claim is made when
      // neither graceful release nor forced close is proven.
    }
    return {
      error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
      message: "evolution generation lock release could not be proven",
      ok: false,
    };
  }
  return result;
}

/**
 * Bound recovery validation by the evolution budget, not the 30-second
 * ordinary validation budget.  A quiescence callback verifies the committed
 * checkpoint and effect ledger while holding the exact generation lock; that
 * work scales with the durable run state and is part of evolution recovery.
 */
export function boundEvolutionQuiescenceTimeout(
  requestedTimeoutMs = MAX_EVOLUTION_TIMEOUT_MS,
) {
  if (
    !Number.isSafeInteger(requestedTimeoutMs) ||
    requestedTimeoutMs <= 0
  ) {
    return MAX_EVOLUTION_TIMEOUT_MS;
  }
  return Math.min(requestedTimeoutMs, MAX_EVOLUTION_TIMEOUT_MS);
}

export const runBundledJsonAsync = async (args, options = {}) => {
  const run = await runBundledCliAsync(["--json", ...args], options);
  if (!run.ok) return run;
  const withSupervision = (value) => {
    const supervised = { ...value };
    if (typeof run.releaseEvolutionLock === "function") {
      supervised.releaseEvolutionLock = run.releaseEvolutionLock;
    }
    if (typeof run.abortEvolutionExecution === "function") {
      supervised.abortEvolutionExecution = run.abortEvolutionExecution;
    }
    return supervised;
  };
  let data;
  try {
    data = JSON.parse(run.stdout);
  } catch {
    return withSupervision({
      exit_status: run.status,
      error_code: RUNTIME_ERRORS.BUNDLED_IMPORT_FAILED,
      message: run.stderr.trim() || "the runtime produced output that is not valid JSON",
      ok: false,
    });
  }
  return withSupervision({
    data,
    ok: true,
    status: run.status,
    stderr: run.stderr,
  });
};

/** Request bundled CLI JSON output, preserving any fail-closed runtime error. */
export function runBundledJson(args, options = {}) {
  const run = runBundledCli(["--json", ...args], options);
  if (!run.ok) return run;
  if (run.status === 71) {
    try {
      const failure = JSON.parse(run.stderr.trim());
      const allowedCodes = new Set([
        RUNTIME_ERRORS.BUNDLED_IMPORT_FAILED,
        RUNTIME_ERRORS.PYTHON_VERSION_UNSUPPORTED,
        RUNTIME_ERRORS.RUNTIME_INTEGRITY_FAILED,
      ]);
      if (
        isPlainObject(failure) &&
        failure.status === "BOOTSTRAP_FAILED" &&
        allowedCodes.has(failure.error_code) &&
        typeof failure.message === "string" &&
        failure.message.length > 0
      ) {
        return {
          error_code: failure.error_code,
          exit_status: run.status,
          message: failure.message,
          ok: false,
        };
      }
    } catch {
      // Fall through to the stable malformed-output error below.
    }
  }
  let data;
  try {
    data = JSON.parse(run.stdout);
  } catch {
    return {
      exit_status: run.status,
      error_code: RUNTIME_ERRORS.BUNDLED_IMPORT_FAILED,
      message:
        run.stderr.trim() ||
        "the runtime produced output that is not valid JSON",
      ok: false,
    };
  }
  return { data, ok: true, status: run.status, stderr: run.stderr };
}

const runBundledValidationCommand = (
  commandArgs,
  bytes,
  options,
  maximumInputBytes = MAX_VALIDATION_INPUT_BYTES,
) => {
  if (!Buffer.isBuffer(bytes) || !isPlainObject(options)) {
    return validationFailure(RUNTIME_ERRORS.ARTIFACT_INPUT_INVALID);
  }
  if (bytes.byteLength > maximumInputBytes) {
    return validationFailure(RUNTIME_ERRORS.ARTIFACT_INPUT_TOO_LARGE);
  }

  let cwd;
  let requestedTimeout;
  let root;
  try {
    cwd = options.cwd;
    requestedTimeout = options.timeoutMs ?? MAX_VALIDATION_TIMEOUT_MS;
    root = options.root;
  } catch {
    return validationFailure(RUNTIME_ERRORS.ARTIFACT_INPUT_INVALID);
  }
  if (
    (cwd !== undefined && (typeof cwd !== "string" || cwd.length === 0)) ||
    (root !== undefined && (typeof root !== "string" || root.length === 0))
  ) {
    return validationFailure(RUNTIME_ERRORS.ARTIFACT_INPUT_INVALID);
  }
  if (!Number.isSafeInteger(requestedTimeout) || requestedTimeout <= 0) {
    return validationFailure(RUNTIME_ERRORS.ARTIFACT_INPUT_INVALID);
  }
  const timeoutMs = Math.min(requestedTimeout, MAX_VALIDATION_TIMEOUT_MS);
  let run;
  try {
    run = runBundledCli(commandArgs, {
      cwd,
      input: Buffer.from(bytes),
      internalOperation: INTERNAL_OPERATIONS.has(commandArgs[0])
        ? commandArgs[0]
        : undefined,
      maxBufferBytes: MAX_VALIDATION_OUTPUT_BYTES,
      root: root ?? pluginRoot(),
      timeoutMs,
    });
  } catch {
    return validationFailure(RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED);
  }
  if (!run.ok) return validationFailure(run.error_code);

  if (run.status === 0) {
    try {
      const data = JSON.parse(run.stdout);
      if (isPlainObject(data)) {
        return { ok: true, data };
      }
    } catch {
      // Fall through to the fixed malformed-output failure below.
    }
    return validationFailure(RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED);
  }

  if (run.status === 71) {
    try {
      const bootstrapFailure = JSON.parse(run.stderr.trim());
      if (
        isPlainObject(bootstrapFailure) &&
        typeof bootstrapFailure.error_code === "string"
      ) {
        return validationFailure(bootstrapFailure.error_code);
      }
    } catch {
      // Fall through to the fixed redacted failure below.
    }
    return validationFailure(RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED);
  }

  try {
    const failure = JSON.parse(run.stdout);
    if (
      isPlainObject(failure) &&
      failure.ok === false &&
      typeof failure.error_code === "string" &&
      Object.hasOwn(PYTHON_VALIDATION_FAILURE_CODES, failure.error_code)
    ) {
      return validationFailure(
        PYTHON_VALIDATION_FAILURE_CODES[failure.error_code],
      );
    }
  } catch {
    // Fall through to the fixed redacted failure below.
  }
  return validationFailure(RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED);
};

/**
 * Validate one bounded artifact through the bundled canonical Python registry.
 *
 * The child command and stdin are fixed here: callers can choose only the
 * schema name, bytes, root/cwd, and a timeout no longer than 30 seconds. Schema
 * semantics remain exclusively in Python's canonical registry.
 */
export function validateBundledArtifact(schemaName, bytes, options = {}) {
  if (
    typeof schemaName !== "string" ||
    schemaName.length === 0 ||
    schemaName.includes("\0")
  ) {
    return validationFailure(RUNTIME_ERRORS.ARTIFACT_INPUT_INVALID);
  }
  return runBundledValidationCommand(
    ["_validate-json-stdin", "--", schemaName],
    bytes,
    options,
  );
}

/**
 * Qualify one EvolutionRunSpec and its two pinned materials through C03.
 *
 * This is deliberately not an alias for JSON-Schema validation. The exact
 * three buffers are carried in one private bounded transport. Python
 * rebuilds the RunSpec and validates both referenced documents before returning
 * the canonical RunSpec bytes, its six-field identity, and the two inner
 * self-hashes. Node retains the exact evaluator and holdout input buffers.
 */
export function qualifyBundledEvolutionRunSpec(
  runSpecBytes,
  evaluatorBundleBytes,
  holdoutManifestBytes,
  options = {},
) {
  const materials = [
    runSpecBytes,
    evaluatorBundleBytes,
    holdoutManifestBytes,
  ];
  if (
    materials.some(
      (bytes) => !Buffer.isBuffer(bytes) || bytes.byteLength === 0,
    ) ||
    !isPlainObject(options)
  ) {
    return validationFailure(RUNTIME_ERRORS.ARTIFACT_INPUT_INVALID);
  }
  if (
    materials.some((bytes) => bytes.byteLength > MAX_VALIDATION_INPUT_BYTES)
  ) {
    return validationFailure(RUNTIME_ERRORS.ARTIFACT_INPUT_TOO_LARGE);
  }
  const transport = Buffer.from(JSON.stringify({
    evaluator_bundle_base64: evaluatorBundleBytes.toString("base64"),
    holdout_manifest_base64: holdoutManifestBytes.toString("base64"),
    run_spec_base64: runSpecBytes.toString("base64"),
  }), "utf8");
  if (transport.byteLength > MAX_QUALIFIED_RUN_REQUEST_BYTES) {
    return validationFailure(RUNTIME_ERRORS.ARTIFACT_INPUT_TOO_LARGE);
  }
  const result = runBundledValidationCommand(
    ["_qualify-evolution-run-spec-stdin"],
    transport,
    options,
    MAX_QUALIFIED_RUN_REQUEST_BYTES,
  );
  if (!result.ok) return result;

  const envelope = result.data;
  const keys = Reflect.ownKeys(envelope);
  if (
    keys.length !== EVOLUTION_RUN_QUALIFICATION_KEYS.length ||
    keys.some(
      (key) =>
        typeof key !== "string" ||
        !EVOLUTION_RUN_QUALIFICATION_KEYS.includes(key),
    )
  ) {
    return validationFailure(RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED);
  }
  const encoded = envelope.canonical_run_spec_base64;
  if (
    typeof encoded !== "string" ||
    encoded.length === 0 ||
    encoded.length > MAX_VALIDATION_BASE64_CHARACTERS ||
    typeof envelope.evolution_run_id !== "string" ||
    envelope.evolution_run_id.length === 0 ||
    typeof envelope.evaluator_bundle_id !== "string" ||
    envelope.evaluator_bundle_id.length === 0 ||
    typeof envelope.evaluator_bundle_content_hash !== "string" ||
    !QUALIFIED_SHA256_PATTERN.test(
      envelope.evaluator_bundle_content_hash,
    ) ||
    typeof envelope.evaluator_bundle_hash !== "string" ||
    !QUALIFIED_SHA256_PATTERN.test(envelope.evaluator_bundle_hash) ||
    typeof envelope.holdout_manifest_id !== "string" ||
    envelope.holdout_manifest_id.length === 0 ||
    typeof envelope.holdout_manifest_content_hash !== "string" ||
    !QUALIFIED_SHA256_PATTERN.test(
      envelope.holdout_manifest_content_hash,
    ) ||
    typeof envelope.holdout_manifest_hash !== "string" ||
    !QUALIFIED_SHA256_PATTERN.test(envelope.holdout_manifest_hash) ||
    typeof envelope.spec_hash !== "string" ||
    !QUALIFIED_SHA256_PATTERN.test(envelope.spec_hash)
  ) {
    return validationFailure(RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED);
  }

  const canonicalBytes = Buffer.from(encoded, "base64");
  if (
    canonicalBytes.byteLength === 0 ||
    canonicalBytes.byteLength > MAX_VALIDATION_INPUT_BYTES ||
    canonicalBytes.toString("base64") !== encoded ||
    `sha256:${createHash("sha256").update(evaluatorBundleBytes).digest("hex")}` !==
      envelope.evaluator_bundle_content_hash ||
    `sha256:${createHash("sha256").update(holdoutManifestBytes).digest("hex")}` !==
      envelope.holdout_manifest_content_hash
  ) {
    return validationFailure(RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED);
  }
  return {
    ok: true,
    canonicalBytes,
    evaluatorBundleHash: envelope.evaluator_bundle_hash,
    holdoutManifestHash: envelope.holdout_manifest_hash,
    identity: Object.freeze({
      evaluator_bundle_content_hash:
        envelope.evaluator_bundle_content_hash,
      evaluator_bundle_id: envelope.evaluator_bundle_id,
      evolution_run_id: envelope.evolution_run_id,
      holdout_manifest_content_hash:
        envelope.holdout_manifest_content_hash,
      holdout_manifest_id: envelope.holdout_manifest_id,
      spec_hash: envelope.spec_hash,
    }),
  };
}

/** Project exact workspace-confined paper-curation files to public snapshot bytes. */
export function prepareBundledResearchSnapshot(
  briefBytes,
  evidenceFiles,
  sourceFiles,
  seedGenomeFiles,
  options = {},
) {
  try {
    if (
      !Buffer.isBuffer(briefBytes) ||
      briefBytes.byteLength === 0 ||
      briefBytes.byteLength > MAX_VALIDATION_INPUT_BYTES ||
      !Array.isArray(evidenceFiles) ||
      !Array.isArray(sourceFiles) ||
      !Array.isArray(seedGenomeFiles) ||
      !isPlainObject(options)
    ) {
      throw new TypeError("research snapshot input is invalid");
    }
    const normalizeFiles = (files) => files.map((entry) => {
      if (
        !isPlainObject(entry) ||
        Reflect.ownKeys(entry).length !== 2 ||
        typeof entry.path !== "string" ||
        entry.path.length === 0 ||
        !Buffer.isBuffer(entry.bytes) ||
        entry.bytes.byteLength === 0 ||
        entry.bytes.byteLength > MAX_VALIDATION_INPUT_BYTES
      ) {
        throw new TypeError("research snapshot file is invalid");
      }
      return {
        path: entry.path,
        bytes_base64: entry.bytes.toString("base64"),
      };
    });
    const input = Buffer.from(JSON.stringify({
      brief_base64: briefBytes.toString("base64"),
      evidence_files: normalizeFiles(evidenceFiles),
      source_files: normalizeFiles(sourceFiles),
      seed_genome_files: normalizeFiles(seedGenomeFiles),
    }));
    if (input.byteLength > MAX_QUALIFIED_RUN_REQUEST_BYTES) {
      throw new TypeError("research snapshot transport is too large");
    }
    const run = runBundledJson(
      ["_prepare-research-snapshot-stdin"],
      {
        cwd: options.cwd,
        input,
        internalOperation: "_prepare-research-snapshot-stdin",
        maxBufferBytes: MAX_VALIDATION_OUTPUT_BYTES,
        root: options.root,
        timeoutMs: Math.min(
          options.timeoutMs ?? MAX_VALIDATION_TIMEOUT_MS,
          MAX_VALIDATION_TIMEOUT_MS,
        ),
      },
    );
    // Preserve supervised bootstrap/runtime failures so the installed CLI can
    // distinguish unavailable infrastructure from invalid research input.
    if (!run.ok) return validationFailure(run.error_code);
    if (!isPlainObject(run.data) || run.data.ok !== true) {
      // The child distinguishes a refused snapshot from a transport that never
      // delivered one. RESEARCH_SNAPSHOT_INVALID is a verdict about the
      // research material; the private reader's codes mean stdin I/O failed or
      // the payload exceeded the transport bound, and neither says anything
      // about the material. Collapsing both into one thrown TypeError made the
      // installed CLI report unusable infrastructure as invalid research input.
      if (
        isPlainObject(run.data) &&
        Object.hasOwn(PYTHON_VALIDATION_FAILURE_CODES, run.data.error_code)
      ) {
        return validationFailure(
          PYTHON_VALIDATION_FAILURE_CODES[run.data.error_code],
        );
      }
      throw new TypeError("research snapshot preparation failed");
    }
    const keys = new Set([
      "ok",
      "snapshot_artifact_id",
      "snapshot_base64",
      "snapshot_content_hash",
      "seed_artifacts",
      "supporting_artifacts",
    ]);
    if (
      Reflect.ownKeys(run.data).length !== keys.size ||
      Reflect.ownKeys(run.data).some((key) => !keys.has(key)) ||
      typeof run.data.snapshot_artifact_id !== "string" ||
      !QUALIFIED_SHA256_PATTERN.test(run.data.snapshot_content_hash) ||
      typeof run.data.snapshot_base64 !== "string" ||
      !Array.isArray(run.data.seed_artifacts) ||
      !Array.isArray(run.data.supporting_artifacts)
    ) {
      throw new TypeError("research snapshot output is invalid");
    }
    const bytes = Buffer.from(run.data.snapshot_base64, "base64");
    if (
      bytes.byteLength === 0 ||
      bytes.byteLength > MAX_VALIDATION_INPUT_BYTES ||
      bytes.toString("base64") !== run.data.snapshot_base64 ||
      `sha256:${createHash("sha256").update(bytes).digest("hex")}` !==
        run.data.snapshot_content_hash
    ) {
      throw new TypeError("research snapshot bytes are invalid");
    }
    return {
      ok: true,
      artifactId: run.data.snapshot_artifact_id,
      bytes,
      contentHash: run.data.snapshot_content_hash,
      seedArtifacts: run.data.seed_artifacts.map((artifact) => {
        const expected = new Set([
          "artifact_id",
          "bytes_base64",
          "content_hash",
          "schema_name",
          "source_path",
        ]);
        if (
          !isPlainObject(artifact) ||
          Reflect.ownKeys(artifact).length !== expected.size ||
          Reflect.ownKeys(artifact).some((key) => !expected.has(key)) ||
          typeof artifact.artifact_id !== "string" ||
          typeof artifact.schema_name !== "string" ||
          typeof artifact.source_path !== "string" ||
          !QUALIFIED_SHA256_PATTERN.test(artifact.content_hash)
        ) {
          throw new TypeError("research seed artifact output is invalid");
        }
        const artifactBytes = Buffer.from(artifact.bytes_base64, "base64");
        if (
          artifactBytes.byteLength === 0 ||
          artifactBytes.toString("base64") !== artifact.bytes_base64 ||
          `sha256:${createHash("sha256").update(artifactBytes).digest("hex")}` !==
            artifact.content_hash
        ) {
          throw new TypeError("research seed artifact bytes are invalid");
        }
        return Object.freeze({
          artifactId: artifact.artifact_id,
          bytes: artifactBytes,
          contentHash: artifact.content_hash,
          schemaName: artifact.schema_name,
        });
      }),
      supportingArtifacts: run.data.supporting_artifacts.map((artifact) => {
        const expected = new Set([
          "artifact_id",
          "artifact_type",
          "bytes_base64",
          "content_hash",
          "schema_name",
        ]);
        if (
          !isPlainObject(artifact) ||
          Reflect.ownKeys(artifact).length !== expected.size ||
          Reflect.ownKeys(artifact).some((key) => !expected.has(key)) ||
          typeof artifact.artifact_id !== "string" ||
          artifact.artifact_id.length === 0 ||
          typeof artifact.artifact_type !== "string" ||
          artifact.artifact_type.length === 0 ||
          (artifact.schema_name !== null &&
            (typeof artifact.schema_name !== "string" ||
              artifact.schema_name.length === 0)) ||
          !QUALIFIED_SHA256_PATTERN.test(artifact.content_hash)
        ) {
          throw new TypeError("research supporting artifact output is invalid");
        }
        const artifactBytes = Buffer.from(artifact.bytes_base64, "base64");
        if (
          artifactBytes.byteLength === 0 ||
          artifactBytes.toString("base64") !== artifact.bytes_base64 ||
          `sha256:${createHash("sha256").update(artifactBytes).digest("hex")}` !==
            artifact.content_hash
        ) {
          throw new TypeError("research supporting artifact bytes are invalid");
        }
        return Object.freeze({
          artifactId: artifact.artifact_id,
          artifactType: artifact.artifact_type,
          bytes: artifactBytes,
          contentHash: artifact.content_hash,
          schemaName: artifact.schema_name,
        });
      }),
    };
  } catch {
    return {
      error_code: RUNTIME_ERRORS.BUNDLED_VALIDATION_FAILED,
      message: "paper-curation research snapshot preparation failed",
      ok: false,
    };
  }
}

/**
 * Reopen one persisted run through the bundled T05 boundary.
 *
 * The private Python operation validates persisted D01/D03 bindings and then
 * runs the provider-neutral coordinator. Execution is available only through
 * the supervised async export used by the installed ``evolve run`` path.
 */
function executeBundledQualifiedEvolutionRun(request, options = {}) {
  try {
    if (options._async !== true) {
      throw new TypeError(
        "qualified evolution execution requires supervised async dispatch",
      );
    }
    if (!isPlainObject(request) || !isPlainObject(options)) {
      throw new TypeError("qualified evolution-run request is invalid");
    }
    const expectedKeys = new Set([
      "authenticatedExecutionContext",
      "binding",
      "evaluatorBundleBytes",
      "generationLimit",
      "holdoutManifestBytes",
      "persistedRunId",
      "resolvedMaterials",
      "runSpecBytes",
      "seedArtifacts",
      "resumeState",
    ]);
    const keys = Reflect.ownKeys(request);
    if (
      keys.length !== expectedKeys.size ||
      keys.some((key) => typeof key !== "string" || !expectedKeys.has(key)) ||
      !isPlainObject(request.authenticatedExecutionContext) ||
      !isPlainObject(request.binding) ||
      typeof request.persistedRunId !== "string" ||
      request.persistedRunId.length === 0 ||
      request.generationLimit !== 1 ||
      !Array.isArray(request.resolvedMaterials) ||
      !Array.isArray(request.seedArtifacts)
      || !(
        request.resumeState === null || isPlainObject(request.resumeState)
      )
    ) {
      throw new TypeError("qualified evolution-run request is invalid");
    }
    for (const bytes of [
      request.runSpecBytes,
      request.evaluatorBundleBytes,
      request.holdoutManifestBytes,
    ]) {
      if (
        !Buffer.isBuffer(bytes) ||
        bytes.byteLength === 0 ||
        bytes.byteLength > MAX_VALIDATION_INPUT_BYTES
      ) {
        throw new TypeError("qualified evolution-run artifact is invalid");
      }
    }
    const resolvedMaterialKeys = new Set([
      "bytes",
      "content_hash",
      "reference_name",
    ]);
    for (const material of request.resolvedMaterials) {
      const materialKeys = isPlainObject(material)
        ? Reflect.ownKeys(material)
        : [];
      if (
        materialKeys.length !== resolvedMaterialKeys.size ||
        materialKeys.some(
          (key) =>
            typeof key !== "string" || !resolvedMaterialKeys.has(key),
        ) ||
        !Buffer.isBuffer(material.bytes) ||
        material.bytes.byteLength === 0 ||
        material.bytes.byteLength > MAX_VALIDATION_INPUT_BYTES ||
        typeof material.reference_name !== "string" ||
        material.reference_name.length === 0 ||
        typeof material.content_hash !== "string" ||
        !QUALIFIED_SHA256_PATTERN.test(material.content_hash)
      ) {
        throw new TypeError("qualified resolved material is invalid");
      }
    }
    const seedArtifactKeys = new Set([
      "artifact_id",
      "bytes",
      "content_hash",
      "manifest",
    ]);
    for (const artifact of request.seedArtifacts) {
      const artifactKeys = isPlainObject(artifact)
        ? Reflect.ownKeys(artifact)
        : [];
      if (
        artifactKeys.length !== seedArtifactKeys.size ||
        artifactKeys.some(
          (key) => typeof key !== "string" || !seedArtifactKeys.has(key),
        ) ||
        !Buffer.isBuffer(artifact.bytes) ||
        artifact.bytes.byteLength === 0 ||
        artifact.bytes.byteLength > MAX_VALIDATION_INPUT_BYTES ||
        typeof artifact.artifact_id !== "string" ||
        artifact.artifact_id.length === 0 ||
        typeof artifact.content_hash !== "string" ||
        !QUALIFIED_SHA256_PATTERN.test(artifact.content_hash) ||
        !isPlainObject(artifact.manifest)
      ) {
        throw new TypeError("qualified seed artifact is invalid");
      }
    }
    const input = Buffer.from(JSON.stringify({
      authenticated_execution_context: request.authenticatedExecutionContext,
      evaluator_bundle_base64: request.evaluatorBundleBytes.toString("base64"),
      generation_limit: request.generationLimit,
      holdout_manifest_base64: request.holdoutManifestBytes.toString("base64"),
      persisted_run_id: request.persistedRunId,
      qualified_binding: request.binding,
      resolved_materials: request.resolvedMaterials.map((material) => ({
        bytes_base64: material.bytes.toString("base64"),
        content_hash: material.content_hash,
        reference_name: material.reference_name,
      })),
      run_spec_base64: request.runSpecBytes.toString("base64"),
      resume_state: request.resumeState,
      seed_artifacts: request.seedArtifacts.map((artifact) => ({
        artifact_id: artifact.artifact_id,
        bytes_base64: artifact.bytes.toString("base64"),
        content_hash: artifact.content_hash,
        manifest: artifact.manifest,
      })),
    }));
    if (input.byteLength > MAX_QUALIFIED_RUN_REQUEST_BYTES) {
      throw new TypeError("qualified evolution-run request is too large");
    }
    const finish = (run) => {
      if (!run.ok) return run;
      const withSupervision = (value) => {
        const supervised = { ...value };
        if (typeof run.releaseEvolutionLock === "function") {
          supervised.releaseEvolutionLock = run.releaseEvolutionLock;
        }
        if (typeof run.abortEvolutionExecution === "function") {
          supervised.abortEvolutionExecution = run.abortEvolutionExecution;
        }
        return supervised;
      };
      if (!isPlainObject(run.data) || typeof run.data.ok !== "boolean") {
        throw new TypeError("qualified evolution-run output is invalid");
      }
      if (run.data.ok === false) {
        if (
          typeof run.data.error_code !== "string" ||
          run.data.error_code.length === 0 ||
          typeof run.data.message !== "string" ||
          run.data.message.length === 0
        ) {
          throw new TypeError("qualified evolution-run refusal is invalid");
        }
        return withSupervision({
          error_code: run.data.error_code,
          exit_status: run.status,
          message: run.data.message,
          ok: false,
        });
      }
      const result = run.data.result;
      if (
        !isPlainObject(result) ||
        result.evolution_run_id !== request.persistedRunId ||
        result.spec_hash !== request.binding.spec_hash ||
        !["CONTINUE", "COMPLETED", "BLOCKED", "PARTIAL"].includes(
          result.status,
        )
      ) {
        throw new TypeError("qualified evolution-run result is invalid");
      }
      const checkpointFields = ["checkpoint_state", "checkpointState"]
        .filter((key) => Object.hasOwn(result, key));
      if (
        checkpointFields.length > 1 ||
        checkpointFields.length !== 1 ||
        (checkpointFields.length === 1 &&
          !isPlainObject(result[checkpointFields[0]]))
      ) {
        throw new TypeError("qualified evolution-run checkpoint output is invalid");
      }
      return withSupervision({ data: result, ok: true, status: run.status });
    };
    const runOptions = {
      cwd: options.cwd,
      dispatchPermit: options.dispatchPermit,
      evolutionLockKey: options.evolutionLockKey,
      input,
      internalOperation: INTERNAL_EXECUTION_OPERATION,
      maxBufferBytes: MAX_VALIDATION_OUTPUT_BYTES,
      root: options.root,
      timeoutMs: options._async === true
        ? boundEvolutionQuiescenceTimeout(options.timeoutMs)
        : Math.min(
            options.timeoutMs ?? MAX_VALIDATION_TIMEOUT_MS,
            MAX_VALIDATION_TIMEOUT_MS,
          ),
    };
    if (options._async === true) {
      return (async () => {
        let run = null;
        try {
          run = await runBundledJsonAsync(
            ["_execute-qualified-evolution-run-stdin"],
            runOptions,
          );
          try {
            return finish(run);
          } catch {
            return typeof run.releaseEvolutionLock === "function" &&
              typeof run.abortEvolutionExecution === "function"
              ? {
                  abortEvolutionExecution: run.abortEvolutionExecution,
                  error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
                  message: "qualified evolution-run execution could not be completed",
                  ok: false,
                  releaseEvolutionLock: run.releaseEvolutionLock,
                }
              : {
                  error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
                  message: "qualified evolution-run execution could not be completed",
                  ok: false,
                };
          }
        } catch {
          if (typeof run?.abortEvolutionExecution === "function") {
            try {
              await run.abortEvolutionExecution();
            } catch {
              // The returned failure remains fail-closed; no quiescence claim
              // is made when the bounded abort cannot prove child termination.
            }
          }
          return {
            error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
            message: "qualified evolution-run execution could not be completed",
            ok: false,
          };
        }
      })();
    }
    throw new TypeError(
      "qualified evolution execution requires supervised async dispatch",
    );
  } catch {
    return {
      error_code: RUNTIME_ERRORS.EVOLUTION_RUN_EXECUTION_FAILED,
      message: "qualified evolution-run execution could not be completed",
      ok: false,
    };
  }
}

/** Evolution-only asynchronous process path; validation commands remain sync. */
export async function executeBundledQualifiedEvolutionRunAsync(
  request,
  options = {},
) {
  return await executeBundledQualifiedEvolutionRun(request, {
    ...options,
    _async: true,
  });
}

/**
 * Read the phase-E promotion-pack required-kind vocabulary from the payload.
 *
 * The 25 core kinds and the conditional rules live in
 * `x-phase-e-promotion-pack` inside the canonical phase-artifact-set schema.
 * The generated JS contract registry does not carry them: its codegen emits
 * only properties, enums, consts and refs (generate.py:217-232), so an `x-`
 * annotation is dropped, and the shipped bundle has no `node_modules` to reach
 * that registry from anyway.
 *
 * The schema itself IS shipped and hash-pinned in the runtime manifest, so the
 * vocabulary is read from there rather than restated in JavaScript. Restating
 * it would create a second copy that could disagree with the schema the Python
 * promotion authority actually enforces (evolution_authority/nodes.py:56-101).
 *
 * Returns null when the vocabulary cannot be read. A caller must treat that as
 * "no verdict reached", never as "no kinds required".
 */
export function readBundledPhaseERequiredKinds(root = pluginRoot()) {
  const integrity = verifyRuntimeIntegrity(root);
  if (integrity.ok !== true) return null;
  try {
    const { packageRoot } = runtimePaths(root);
    const bytes = readStableRegularFile(
      join(
        packageRoot,
        "epistemic_foundry",
        "_canonical",
        "schemas",
        "phase-artifact-set.schema.json",
      ),
    );
    const annotation = JSON.parse(bytes.toString("utf8"))?.[
      "x-phase-e-promotion-pack"
    ];
    if (!isPlainObject(annotation)) return null;
    const core = annotation.core_required_kinds;
    const conditional = annotation.conditional_required_kinds;
    if (
      !Array.isArray(core) ||
      core.length === 0 ||
      core.some((kind) => typeof kind !== "string" || kind.length === 0) ||
      new Set(core).size !== core.length ||
      !isPlainObject(conditional)
    ) {
      return null;
    }
    const conditionalKinds = [];
    for (const kinds of Object.values(conditional)) {
      if (
        !Array.isArray(kinds) ||
        kinds.length === 0 ||
        kinds.some((kind) => typeof kind !== "string" || kind.length === 0)
      ) {
        return null;
      }
      conditionalKinds.push(...kinds);
    }
    const declared = [...core, ...conditionalKinds];
    if (new Set(declared).size !== declared.length) return null;
    return Object.freeze({
      core: Object.freeze([...core]),
      conditional: Object.freeze([...conditionalKinds]),
    });
  } catch {
    return null;
  }
}

const domainSchemaMatch = (schemaRef) => {
  if (typeof schemaRef !== "string") return null;
  return (
    CANONICAL_SCHEMA_REF_PATTERN.exec(schemaRef) ??
    RELATIVE_SCHEMA_REF_PATTERN.exec(schemaRef)
  );
};

/**
 * Validate one store-read-model artifact identified by its canonical schema URL.
 *
 * This adapter intentionally exposes neither the wrapper result nor child/runtime
 * diagnostics. Its error surface is two stable local codes and redacted
 * messages: one says the artifact was judged and refused, the other says no
 * judgement was reached because the validator itself could not run. Callers
 * need that distinction, because only the first is fixed by changing bytes.
 */
export function validateBundledDomainArtifact(schemaRef, bytes, options = {}) {
  const match = domainSchemaMatch(schemaRef);
  if (match === null || match[0] !== schemaRef) {
    throw domainArtifactValidationFailure();
  }

  let result;
  try {
    result = validateBundledArtifact(match[1], bytes, options);
  } catch {
    // A throw from the wrapper is never a statement about the artifact.
    throw domainArtifactValidatorUnavailable();
  }
  if (result.ok === true) return result.data;
  if (VALIDATOR_UNAVAILABLE_CODES.has(result.error_code)) {
    throw domainArtifactValidatorUnavailable();
  }
  throw domainArtifactValidationFailure();
}

const runBundledDomainArtifactBatch = (items, options) => {
  const transport = Buffer.from(JSON.stringify({ items }), "utf8");
  if (transport.byteLength > MAX_VALIDATION_INPUT_BYTES) return null;
  const result = runBundledValidationCommand(
    [INTERNAL_VALIDATION_BATCH_OPERATION],
    transport,
    options,
  );
  if (
    result.ok === true &&
    result.data?.validated_count === items.length &&
    Reflect.ownKeys(result.data).length === 1
  ) {
    return true;
  }
  if (result.ok === true) throw domainArtifactValidatorUnavailable();
  if (VALIDATOR_UNAVAILABLE_CODES.has(result.error_code)) {
    throw domainArtifactValidatorUnavailable();
  }
  throw domainArtifactValidationFailure();
};

/**
 * Validate an ordered set of domain artifacts through as few canonical Python
 * registry processes as the 8 MiB transport bound permits.
 *
 * The bytes remain exact base64 members, so batching changes only process
 * amortization: duplicate-key, finite-number, schema, and runtime-integrity
 * checks are identical to `validateBundledDomainArtifact`.
 */
export function validateBundledDomainArtifacts(entries, options = {}) {
  let normalized;
  try {
    if (
      !Array.isArray(entries) ||
      utilTypes.isProxy(entries) ||
      Object.getPrototypeOf(entries) !== Array.prototype ||
      !isPlainObject(options)
    ) {
      throw new TypeError("invalid domain artifact batch");
    }
    normalized = entries.map((entry) => {
      if (
        !isPlainObject(entry) ||
        utilTypes.isProxy(entry) ||
        Reflect.ownKeys(entry).length !== 2 ||
        !Object.hasOwn(entry, "bytes") ||
        !Object.hasOwn(entry, "schemaRef") ||
        !Buffer.isBuffer(entry.bytes) ||
        entry.bytes.byteLength === 0 ||
        entry.bytes.byteLength > MAX_VALIDATION_INPUT_BYTES
      ) {
        throw new TypeError("invalid domain artifact batch member");
      }
      const match = domainSchemaMatch(entry.schemaRef);
      if (match === null || match[0] !== entry.schemaRef) {
        throw new TypeError("invalid domain artifact schema reference");
      }
      return {
        payload_base64: entry.bytes.toString("base64"),
        schema: match[1],
      };
    });
  } catch {
    throw domainArtifactValidationFailure();
  }
  if (normalized.length === 0) return 0;

  let batch = [];
  let validatedCount = 0;
  const flush = () => {
    if (batch.length === 0) return;
    if (runBundledDomainArtifactBatch(batch, options) === null) {
      if (batch.length !== 1) throw domainArtifactValidatorUnavailable();
      validateBundledDomainArtifact(
        entries[validatedCount].schemaRef,
        entries[validatedCount].bytes,
        options,
      );
    }
    validatedCount += batch.length;
    batch = [];
  };

  for (const item of normalized) {
    const candidate = [...batch, item];
    const fits =
      candidate.length <= MAX_VALIDATION_BATCH_ITEMS &&
      Buffer.byteLength(JSON.stringify({ items: candidate }), "utf8") <=
        MAX_VALIDATION_INPUT_BYTES;
    if (!fits) {
      flush();
      batch = [item];
    } else {
      batch = candidate;
    }
  }
  flush();
  return validatedCount;
}
