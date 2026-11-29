// The shipped bundle must contain the modules the runtime needs.
//
// `payload-closure.mjs` names the kernel files that get copied into
// `dist/foundry-kernel`. It is a hand-maintained list, and the two FORGE
// publishers were written, tested, mutation-checked and committed without ever
// being added to it. Every measurement had run against `packages/`, so the
// installed plugin did not contain them at all -- a session driven through the
// installed runtime could not have advanced past F no matter what the source
// said.
//
// The existing payload tests could not catch that: they stage a fixture using
// the same `FOUNDRY_KERNEL_FILES` list the build uses, so a module missing from
// the list is missing from both sides and the comparison still agrees. This
// checks the property that list exists to guarantee instead: every kernel
// module the shipped closure imports is itself in the shipped closure.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import test from "node:test";

import {
  FOUNDRY_KERNEL_FILES,
  FOUNDRY_KERNEL_SOURCE,
} from "../../plugins/epistemic-foundry/scripts/payload-closure.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");
const KERNEL_ROOT = join(ROOT, ...FOUNDRY_KERNEL_SOURCE.split("/"));

// Static import specifiers only. A dynamic import would need the graph to be
// executed, and the point here is to read what the bundle declares.
const IMPORT_PATTERN = /(?:^|\n)\s*(?:import|export)[^;\n]*?from\s*["']([^"']+)["']/gu;

const relativeImports = (absolutePath) => {
  const source = readFileSync(absolutePath, "utf8");
  const specifiers = [];
  for (const match of source.matchAll(IMPORT_PATTERN)) {
    const specifier = match[1];
    if (specifier.startsWith(".")) specifiers.push(specifier);
  }
  return specifiers;
};

test("shipped_payload_closure: every kernel module the bundle imports is bundled", () => {
  const declared = new Set(FOUNDRY_KERNEL_FILES);
  const missing = [];

  for (const relativePath of FOUNDRY_KERNEL_FILES) {
    const absolutePath = join(KERNEL_ROOT, ...relativePath.split("/"));
    assert.equal(
      existsSync(absolutePath),
      true,
      `${relativePath} is declared in the payload closure but absent from the source tree`,
    );

    for (const specifier of relativeImports(absolutePath)) {
      const resolved = resolve(dirname(absolutePath), specifier);
      // An import that leaves the kernel is a different closure's problem.
      const fromKernel = relative(KERNEL_ROOT, resolved);
      if (fromKernel.startsWith("..")) continue;
      const normalized = fromKernel.split("\\").join(posix.sep);
      if (declared.has(normalized)) continue;
      missing.push(`${relativePath} imports ${normalized}, which the bundle omits`);
    }
  }

  assert.deepEqual(
    missing.sort(),
    [],
    "the shipped payload closure would ship a module whose dependency is absent",
  );
});

// The list is only useful if it also reaches the modules the runtime is
// supposed to expose. A module can satisfy the import check above by being
// unreachable from anything, which is exactly how the publishers slipped
// through: nothing in the bundle imported them.
test("shipped_payload_closure: the FORGE publishers are reachable from the bundle", () => {
  const declared = new Set(FOUNDRY_KERNEL_FILES);
  for (const relativePath of [
    "forge/session/phase-artifact-set-publisher.mjs",
    "forge/session/gate-decision-publisher.mjs",
  ]) {
    assert.equal(
      declared.has(relativePath),
      true,
      `${relativePath} is not shipped, so the installed runtime cannot advance a session`,
    );
  }

  // Reachable, not merely present: the session barrel must re-export them, or
  // an installed caller has no supported way in.
  const barrel = readFileSync(join(KERNEL_ROOT, "forge", "session", "index.mjs"), "utf8");
  assert.match(barrel, /phase-artifact-set-publisher\.mjs/u);
  assert.match(barrel, /gate-decision-publisher\.mjs/u);
});
