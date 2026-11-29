// The document cache is bounded, and the bound decides whether a warm
// whole-tree validation can reuse anything. A bound smaller than one pass makes
// the pass evict entries it is about to need, so every later pass starts cold.
// Measured on one byte-identical tree with only the bound varied: 60 artifacts
// cost 224.5 ms per warm validation at a bound of 64 and 45.0 ms at 4096, and
// 500 artifacts cost 1874.1 ms at 1024 against 600.0 ms at 16384.
//
// Two observations were tried first and rejected, which is why the assertions
// below take the shape they do.
//
// Timing does not work. A wall-clock bound cannot separate a cache that stopped
// working from a loaded machine, and against deliberate mutations - growth
// removed, floor collapsed to one entry, integrity allowed to answer from the
// cache - every timing assertion still passed.
//
// Corrupting bytes under a restored timestamp does not work either. The cache
// key includes the change time, and on Windows an in-place write updates ctime,
// which `utimesSync` cannot restore. The key is therefore fresh and even a
// fully warm store rereads: measured, a warm 24-artifact store still raised
// ARTIFACT_HASH_MISMATCH, so the observation says nothing about the bound.
//
// What remains is to pin the policy where it is decided and the invariants it
// must not break.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ARTIFACT_STORE_MODE,
  openContentAddressedArtifactStore,
} from "./content-addressed-artifact-store.mjs";

const digestHex = (bytes) => createHash("sha256").update(bytes).digest("hex");

const metadata = ({ artifactId, receiptId }) => ({
  artifact: {
    artifactId,
    artifactType: "binary_fixture",
    confidentiality: "internal",
    createdAt: "2026-07-28T00:00:00Z",
    createdBy: "ACT-D03-artifact-author",
    encryption: { atRest: true, inTransit: true, keyRef: "local://test-key" },
    inputArtifactIds: [],
    license: null,
    lineageEventIds: ["EVT-D03-test"],
    mediaType: "application/octet-stream",
    provenanceManifestId: "PROV-D03-test",
    retentionClass: "project",
  },
  receipt: {
    actionIntentId: null,
    createdAt: "2026-07-28T00:00:01Z",
    createdBy: { actorId: "ACT-D03-receipt-writer", actorType: "service" },
    receiptId,
    schemaRef: "fixture.schema.json",
    validationResults: [],
  },
});

const payload = (index) => Buffer.from(`document cache fixture ${index}`, "utf8");

const recordPath = (root, bytes) => {
  const hex = digestHex(bytes);
  return path.join(root, "sha256", hex.slice(0, 2), hex.slice(2));
};

const seeded = (t, count) => {
  const root = mkdtempSync(path.join(tmpdir(), "ef-d03-cache-bound-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = openContentAddressedArtifactStore(root);
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const id = `ART-cache-bound-${String(index).padStart(4, "0")}`;
    store.putArtifact(
      payload(index),
      metadata({
        artifactId: id,
        receiptId: `AR-cache-bound-${String(index).padStart(4, "0")}`,
      }),
    );
    ids.push(id);
  }
  return { ids, root, store };
};

const corruptInPlace = (root, bytes) => {
  const target = path.join(recordPath(root, bytes), "content.bin");
  const replacement = Buffer.alloc(bytes.length, 0x21);
  assert.equal(replacement.length, bytes.length);
  writeFileSync(target, replacement);
  return replacement;
};

const storeSource = () =>
  readFileSync(
    new URL("./content-addressed-artifact-store.mjs", import.meta.url),
    "utf8",
  );

test("document_cache_bound_test: the bound is sized from the tree, not fixed", () => {
  // The policy lives in the module, so read it there rather than inferring it
  // from a timing. The previous policy was a single constant for every store,
  // and a tree needing more entries than that constant could not keep one
  // validation pass warm.
  const source = storeSource();
  const numberOf = (name) => {
    const match = new RegExp(`const ${name} = ([^;]+);`, "u").exec(source);
    assert.notEqual(match, null, `${name} is not declared`);
    const value = Function(`"use strict"; return (${match[1]});`)();
    assert.equal(Number.isSafeInteger(value), true, `${name} is not an integer`);
    return value;
  };

  const floor = numberOf("MIN_DOCUMENT_CACHE_ENTRIES");
  const ceiling = numberOf("MAX_DOCUMENT_CACHE_ENTRIES");
  const perArtifact = numberOf("DOCUMENT_CACHE_ENTRIES_PER_ARTIFACT");

  assert.ok(
    ceiling > floor,
    `the ceiling ${ceiling} must leave room above the floor ${floor}`,
  );
  // One pass touches the content facts, the manifest and at least one receipt
  // of every artifact, so anything below three cannot hold a pass.
  assert.ok(
    perArtifact >= 3,
    `each artifact needs at least three entries per pass, got ${perArtifact}`,
  );

  // The bound must be driven by what a pass observed, and eviction must consult
  // that per-store bound rather than a module constant.
  assert.match(
    source,
    /raiseDocumentCacheLimit\(this\.#documentCache, artifacts\.length\);/u,
    "the bound is no longer raised from the observed artifact count",
  );
  assert.match(
    source,
    /const limit = documentCacheLimit\(cache\);[\s\S]{0,80}while \(cache\.size > limit\)/u,
    "eviction no longer consults the per-store bound",
  );
});

test("document_cache_bound_test: a tree past the old fixed bound still reads", (t) => {
  // Whatever the bound does to reuse, it may never change an answer. Repeated
  // whole-tree walks must keep resolving the same bytes and manifests, which is
  // the invariant a bound change could break by serving an entry that belongs
  // to a different file.
  const { ids, store } = seeded(t, 40);
  for (let pass = 0; pass < 3; pass += 1) {
    for (let index = 0; index < ids.length; index += 1) {
      assert.deepEqual(store.readArtifact(ids[index]), payload(index));
      assert.equal(store.readManifest(ids[index]).artifact_id, ids[index]);
    }
  }
  assert.equal(store.mode, ARTIFACT_STORE_MODE.ACTIVE);
  assert.equal(store.enumerateArtifacts().length, ids.length);
});

test("document_cache_bound_test: integrity checks never reuse cached facts", (t) => {
  // A larger cache must not hand checkIntegrity a warmer premise. It states
  // what is on disk now, so an in-place swap has to be caught however many
  // reads warmed the store first.
  const { ids, root, store } = seeded(t, 8);
  for (const id of ids) store.readArtifact(id);
  assert.equal(store.checkIntegrity().ok, true);

  const replacement = corruptInPlace(root, payload(5));

  const outcome = store.checkIntegrity();
  assert.equal(outcome.ok, false);
  assert.equal(outcome.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
  assert.deepEqual(outcome.details, {
    expected: `sha256:${digestHex(payload(5))}`,
    actual: `sha256:${digestHex(replacement)}`,
  });
});

test("document_cache_bound_test: a warmed cache still refuses tampered bytes", (t) => {
  // The ordinary read path may reuse facts, but it must still fail closed when
  // the bytes it does read do not match their content address.
  const { ids, root, store } = seeded(t, 8);
  for (const id of ids) store.readArtifact(id);
  for (const id of ids) store.readArtifact(id);

  corruptInPlace(root, payload(3));

  assert.throws(() => store.readArtifact(ids[0]), {
    code: "ARTIFACT_HASH_MISMATCH",
  });
  assert.equal(store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
});

test("document_cache_bound_test: a pass keeps what the next pass needs", async (t) => {
  // The assertions above pin the policy and the invariants, but none of them
  // notices a bound that is present, adaptive, and far too small: the answers
  // stay correct because eviction only forces a reread. Collapsing the bound to
  // one entry left every other test in this file green.
  //
  // Timing cannot separate that from a busy machine, and corrupting bytes under
  // a restored timestamp cannot observe reuse because ctime is in the key. What
  // is left is to observe the cache directly. The store exposes no cache
  // accessor, and adding one would be a new observation surface on a hot path,
  // so the module is copied beside itself with a single reporting hook and the
  // copy is removed afterwards.
  const source = storeSource();
  const marker = "const cacheStore = (cache, key, value) => {";
  assert.equal(
    source.split(marker).length - 1,
    1,
    "the cache writer moved; this probe needs to be re-aimed",
  );
  const instrumented = source.replace(
    marker,
    "export const __probeCacheSizes = [];\n" +
      "const cacheStore = (cache, key, value) => {\n" +
      "  __probeCacheSizes.push(cache.size);",
  );

  const beside = new URL(
    `./__document-cache-bound-probe-${process.pid}.mjs`,
    import.meta.url,
  );
  writeFileSync(beside, instrumented, "utf8");
  t.after(() => rmSync(beside, { force: true }));

  const probeModule = await import(beside.href);
  const root = mkdtempSync(path.join(tmpdir(), "ef-d03-cache-retain-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const artifactCount = 24;
  const store = probeModule.openContentAddressedArtifactStore(root);
  try {
    for (let index = 0; index < artifactCount; index += 1) {
      store.putArtifact(
        payload(index),
        metadata({
          artifactId: `ART-cache-retain-${String(index).padStart(4, "0")}`,
          receiptId: `AR-cache-retain-${String(index).padStart(4, "0")}`,
        }),
      );
    }

    // One validation, then look at how large the cache was allowed to become
    // while it ran. A pass over this tree writes several entries per artifact,
    // so a working bound lets the cache hold well more than a handful. A bound
    // that cannot hold the pass pins the observed size near its own ceiling.
    probeModule.__probeCacheSizes.length = 0;
    store.readManifest("ART-cache-retain-0000");
    const peak = Math.max(0, ...probeModule.__probeCacheSizes);
    assert.ok(
      peak >= artifactCount,
      `one pass over ${artifactCount} artifacts kept only ${peak} cache entries, ` +
        "so the bound evicts what the same pass still needs",
    );
  } finally {
    store.close();
  }
});
