import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pluginPrefix = "plugins/epistemic-foundry/";

function gitOutput(repositoryRoot, args) {
  const executable = process.env.EFOUNDRY_GIT_EXECUTABLE ?? "git";
  if (process.env.EFOUNDRY_GIT_EXECUTABLE !== undefined) {
    assert.equal(path.isAbsolute(executable), true, "EFOUNDRY_GIT_EXECUTABLE must be absolute");
  }
  const result = spawnSync(executable, args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, `git ${args.join(" ")} failed: ${result.error}`);
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

function archivePaths(root) {
  const paths = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolutePath);
      } else {
        assert.equal(entry.isFile(), true, `unsupported plugin entry: ${absolutePath}`);
        paths.push(path.relative(root, absolutePath).split(path.sep).join("/"));
      }
    }
  }
  visit(root);
  return paths;
}

export function pluginSource(repositoryRoot) {
  const canonicalRepositoryRoot = fs.realpathSync.native(repositoryRoot);
  const root = path.join(canonicalRepositoryRoot, pluginPrefix.slice(0, -1));
  const isCheckout = fs.existsSync(path.join(canonicalRepositoryRoot, ".git"));
  const paths = isCheckout
    ? gitOutput(canonicalRepositoryRoot, ["ls-files", "-z", "--cached", "--", pluginPrefix])
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        assert.equal(entry.startsWith(pluginPrefix), true, `unexpected plugin path: ${entry}`);
        return entry.slice(pluginPrefix.length);
      })
    : archivePaths(root);
  assert.ok(paths.length > 0, "source plugin package is empty");
  assert.equal(new Set(paths).size, paths.length, "source plugin has unmerged entries");
  return { root, paths, isCheckout };
}

export function checkoutCommit(repositoryRoot) {
  const commit = gitOutput(repositoryRoot, ["rev-parse", "HEAD"]).trim();
  assert.match(commit, /^[0-9a-f]{40,64}$/u, "HEAD did not resolve to a commit hash");
  return commit;
}

export function stagePluginSource(source, destination) {
  let totalBytes = 0;
  for (const relativePath of source.paths) {
    const destinationPath = path.join(destination, relativePath);
    const relativeDestination = path.relative(destination, destinationPath).split(path.sep).join("/");
    assert.equal(relativeDestination, relativePath, `invalid plugin path: ${relativePath}`);
    assert.equal(relativeDestination.startsWith("../"), false, `plugin path escapes staging: ${relativePath}`);
    const sourcePath = path.join(source.root, relativePath);
    const sourceStat = fs.lstatSync(sourcePath);
    assert.equal(sourceStat.isFile(), true, `unsupported plugin entry: ${sourcePath}`);
    assert.equal(
      path.relative(sourcePath, fs.realpathSync.native(sourcePath)),
      "",
      `plugin path resolves through a link: ${relativePath}`,
    );
    const bytes = fs.readFileSync(sourcePath);
    totalBytes += bytes.length;
    assert.ok(totalBytes <= 512 * 1024 * 1024, "current plugin payload exceeds 512 MiB");
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.writeFileSync(destinationPath, bytes, { flag: "wx" });
    if (process.platform !== "win32") fs.chmodSync(destinationPath, sourceStat.mode & 0o777);
  }
}
