import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const baseKeys = [
  "APPDATA",
  "CODEX_HOME",
  "HOME",
  "LOCALAPPDATA",
  "PATH",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
];

export const isolatedCodexCliEnvironmentAllowlist = Object.freeze([
  ...baseKeys,
  ...(process.platform === "win32" ? ["HOMEDRIVE", "HOMEPATH"] : []),
].sort());

function pathKey(value) {
  const resolved = path.resolve(value).normalize("NFC");
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

function isWithin(root, candidate, { allowRoot = false } = {}) {
  const relative = path.relative(root, candidate);
  if (relative === "") return allowRoot;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function expectedEnvironment({
  appData,
  codexExecutable,
  codexHome,
  localAppData,
  temp,
  userHome,
}) {
  const executable = fs.realpathSync.native(codexExecutable);
  const executableDirectory = fs.realpathSync.native(path.dirname(executable));
  const environment = {
    APPDATA: appData,
    CODEX_HOME: codexHome,
    HOME: userHome,
    LOCALAPPDATA: localAppData,
    PATH: executableDirectory,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    USERPROFILE: userHome,
  };
  if (process.platform === "win32") {
    const homeRoot = path.parse(userHome).root;
    environment.HOMEDRIVE = homeRoot.slice(0, -1);
    environment.HOMEPATH = `${path.sep}${path.relative(homeRoot, userHome)}`;
  }
  return environment;
}

export function assertIsolatedCodexCliEnvironment(environment, options) {
  assert.equal(
    environment !== null && typeof environment === "object" && !Array.isArray(environment),
    true,
    "Codex CLI environment must be an object",
  );
  const expected = expectedEnvironment(options);
  assert.deepEqual(
    Object.keys(environment).sort(),
    [...isolatedCodexCliEnvironmentAllowlist],
    "Codex CLI environment must contain only the isolation allowlist",
  );
  assert.deepEqual(environment, expected, "Codex CLI environment does not select the isolated roots");

  const isolationRoot = path.resolve(options.isolationRoot);
  for (const [label, candidate] of [
    ["APPDATA", options.appData],
    ["CODEX_HOME", options.codexHome],
    ["HOME", options.userHome],
    ["LOCALAPPDATA", options.localAppData],
    ["TEMP", options.temp],
  ]) {
    assert.equal(path.isAbsolute(candidate), true, `${label} must be absolute`);
    assert.equal(
      isWithin(isolationRoot, path.resolve(candidate), { allowRoot: false }),
      true,
      `${label} escaped the owned isolation root`,
    );
  }
  assert.notEqual(pathKey(options.codexHome), pathKey(options.userHome));
  assert.equal(Object.hasOwn(environment, "PLUGIN_DATA"), false);
  assert.equal(Object.hasOwn(environment, "PLUGIN_ROOT"), false);
  assert.equal(Object.hasOwn(environment, "CLAUDE_PLUGIN_ROOT"), false);
  return environment;
}

export function buildIsolatedCodexCliEnvironment(options) {
  const environment = expectedEnvironment(options);
  assertIsolatedCodexCliEnvironment(environment, options);
  return Object.freeze(environment);
}
