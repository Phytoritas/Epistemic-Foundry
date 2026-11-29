// The phase-E promotion-pack vocabulary must be READ, not restated.
//
// `complete: true` on a phase-E PhaseArtifactSet is a claim about 25 named core
// kinds. The kernel could not see them: the generated JS contract registry
// drops `x-` annotations (its codegen emits only properties, enums, consts and
// refs -- generate.py:217-232), and the shipped bundle has no `node_modules` to
// reach that registry from. So a phase-E set declaring one artifact sealed as
// complete, and only Python's promotion authority refused it later.
//
// The vocabulary now comes from the canonical schema that IS shipped and
// hash-pinned in the runtime manifest. This checks that reader against the real
// payload, and that the two sides agree -- a restated copy in JavaScript could
// silently diverge from the schema the promotion authority enforces.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  readBundledPhaseERequiredKinds,
} from "../../plugins/epistemic-foundry/src/python-runtime.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");
const PLUGIN_ROOT = join(ROOT, "plugins", "epistemic-foundry");

test("phase_e_required_kinds: the vocabulary is read from the shipped schema", () => {
  const vocabulary = readBundledPhaseERequiredKinds(PLUGIN_ROOT);
  assert.notEqual(
    vocabulary,
    null,
    "the shipped payload must be able to answer what phase E requires",
  );

  // The authority is the shipped canonical schema, so compare against it
  // directly rather than against a number written here.
  const schema = JSON.parse(
    readFileSync(
      join(
        PLUGIN_ROOT,
        "runtime",
        "python",
        "epistemic_foundry",
        "_canonical",
        "schemas",
        "phase-artifact-set.schema.json",
      ),
      "utf8",
    ),
  );
  const annotation = schema["x-phase-e-promotion-pack"];
  assert.deepEqual([...vocabulary.core], [...annotation.core_required_kinds]);
  assert.deepEqual(
    [...vocabulary.conditional].sort(),
    Object.values(annotation.conditional_required_kinds).flat().sort(),
  );

  // A vocabulary that had collapsed to a handful of kinds would make the
  // completeness check nearly vacuous while still reading as enforced.
  assert.ok(
    vocabulary.core.length >= 25,
    `phase-E core kinds fell to ${vocabulary.core.length}`,
  );
  assert.equal(new Set(vocabulary.core).size, vocabulary.core.length);
});

// The schema shipped in the payload must be the same one the repository's
// Python promotion authority reads. If they diverge, the kernel would refuse
// packs the authority accepts, or seal packs it later rejects.
test("phase_e_required_kinds: the shipped schema matches the repository source", () => {
  const readAnnotation = (path) =>
    JSON.parse(readFileSync(path, "utf8"))["x-phase-e-promotion-pack"];

  const shipped = readAnnotation(
    join(
      PLUGIN_ROOT,
      "runtime",
      "python",
      "epistemic_foundry",
      "_canonical",
      "schemas",
      "phase-artifact-set.schema.json",
    ),
  );
  const source = readAnnotation(join(ROOT, "schemas", "phase-artifact-set.schema.json"));

  assert.deepEqual(shipped, source);
});

// The reader is bound to runtime integrity: a payload that fails its manifest
// cannot answer what phase E requires, because the answer would come from bytes
// nothing vouches for.
//
// An absent or non-payload directory is the weak version of this check -- it
// would also fail at the file read, so it cannot show the integrity binding
// matters. The decisive case is a payload whose schema READS FINE but no longer
// matches its manifest: without the binding, a rewritten vocabulary would be
// accepted as authoritative.
test("phase_e_required_kinds: an unverifiable payload yields no vocabulary", (t) => {
  assert.equal(readBundledPhaseERequiredKinds(join(ROOT, "does-not-exist")), null);
  assert.equal(readBundledPhaseERequiredKinds(ROOT), null);

  const fixtureRoot = mkdtempSync(join(tmpdir(), "ef-phase-e-tamper-"));
  t.after(() => {
    try {
      rmSync(fixtureRoot, { recursive: true, force: true });
    } catch {
      // The fixture directory is disposable.
    }
  });
  const stagedPluginRoot = join(fixtureRoot, "plugin");
  cpSync(join(PLUGIN_ROOT, "dist"), join(stagedPluginRoot, "dist"), { recursive: true });
  cpSync(join(PLUGIN_ROOT, "runtime"), join(stagedPluginRoot, "runtime"), {
    recursive: true,
  });

  // The copy is a faithful payload and answers normally.
  const before = readBundledPhaseERequiredKinds(stagedPluginRoot);
  assert.notEqual(before, null);

  // Rewrite the vocabulary to a single kind. The file stays valid JSON, so only
  // the manifest hash can tell that it is no longer the sealed schema.
  const schemaPath = join(
    stagedPluginRoot,
    "runtime",
    "python",
    "epistemic_foundry",
    "_canonical",
    "schemas",
    "phase-artifact-set.schema.json",
  );
  const tampered = JSON.parse(readFileSync(schemaPath, "utf8"));
  tampered["x-phase-e-promotion-pack"].core_required_kinds = ["InsightCard"];
  writeFileSync(schemaPath, JSON.stringify(tampered, null, 2), "utf8");

  // It must refuse rather than report the rewritten vocabulary, which would
  // have made a one-kind phase-E pack "complete".
  assert.equal(readBundledPhaseERequiredKinds(stagedPluginRoot), null);
});
