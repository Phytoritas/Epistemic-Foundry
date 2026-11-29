import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ARTIFACT_STORE_MODE,
  ArtifactStoreError,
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

const temporaryRoot = (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ef-d03-snapshot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

const recordPath = (root, bytes) => {
  const hex = digestHex(bytes);
  return path.join(root, "sha256", hex.slice(0, 2), hex.slice(2));
};

const expectCode = (code) => (error) =>
  error instanceof ArtifactStoreError && error.code === code;

const seeded = (t, count) => {
  const root = temporaryRoot(t);
  const store = openContentAddressedArtifactStore(root);
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const id = `ART-snapshot-${String(index).padStart(3, "0")}`;
    store.putArtifact(
      Buffer.from(`snapshot fixture ${index}`, "utf8"),
      metadata({
        artifactId: id,
        receiptId: `AR-snapshot-${String(index).padStart(3, "0")}`,
      }),
    );
    ids.push(id);
  }
  return { ids, root, store };
};

test("read_snapshot_test: a snapshot returns the same bytes as unscoped reads", (t) => {
  const { ids, store } = seeded(t, 4);
  const direct = ids.map((id) => store.readArtifact(id));
  const scoped = store.readSnapshot(() => ids.map((id) => store.readArtifact(id)));
  assert.deepEqual(scoped, direct);
  assert.equal(store.mode, ARTIFACT_STORE_MODE.ACTIVE);
});

test("read_snapshot_test: content tamper before the scope still fails closed", (t) => {
  const { ids, root, store } = seeded(t, 3);
  const tampered = Buffer.from("snapshot fixture 1", "utf8");
  writeFileSync(
    path.join(recordPath(root, tampered), "content.bin"),
    Buffer.from("tampered bytes", "utf8"),
  );

  assert.throws(
    () => store.readSnapshot(() => store.readArtifact(ids[0])),
    expectCode("ARTIFACT_HASH_MISMATCH"),
  );
  assert.equal(store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
});

test("read_snapshot_test: mutations are denied inside a scope", (t) => {
  const { store } = seeded(t, 2);
  assert.throws(
    () =>
      store.readSnapshot(() =>
        store.putArtifact(
          Buffer.from("written inside a snapshot", "utf8"),
          metadata({
            artifactId: "ART-snapshot-write",
            receiptId: "AR-snapshot-write",
          }),
        ),
      ),
    expectCode("ARTIFACT_READ_SNAPSHOT_MUTATION_DENIED"),
  );
  // The refusal is a scope rule, not corruption, so the store stays usable.
  assert.equal(store.mode, ARTIFACT_STORE_MODE.ACTIVE);
  assert.equal(store.readSnapshot(() => store.enumerateArtifacts().length), 2);
});

test("read_snapshot_test: the scope refuses nesting, async callbacks, and close", (t) => {
  const { store } = seeded(t, 1);
  assert.throws(
    () => store.readSnapshot(() => store.readSnapshot(() => null)),
    expectCode("ARTIFACT_READ_SNAPSHOT_NESTED"),
  );
  assert.throws(
    () => store.readSnapshot(() => Promise.resolve(null)),
    expectCode("ARTIFACT_READ_SNAPSHOT_ASYNC_DENIED"),
  );
  assert.throws(
    () => store.readSnapshot(() => store.close()),
    expectCode("ARTIFACT_READ_SNAPSHOT_MUTATION_DENIED"),
  );
  assert.equal(store.mode, ARTIFACT_STORE_MODE.ACTIVE);
  assert.equal(store.isClosed, false);
});

test("read_snapshot_test: a scope validates the tree once, not once per read", (t) => {
  // The saving the scope provides grows with the number of objects, because an
  // unscoped read validates the whole tree once per read while the scope
  // validates it once in total. Six objects put the expected ratio near the
  // asserted bound, which makes the check sensitive to unrelated machine noise
  // rather than to the behaviour under test. Measured ratios on this contract
  // are about 3.6x at six objects, 6.3x at twelve, and 12.6x at twenty-four, so
  // twenty-four keeps the same assertion while putting real distance between a
  // healthy store and the bound.
  const { ids, store } = seeded(t, 24);
  const scopedStart = process.hrtime.bigint();
  store.readSnapshot(() => {
    for (const id of ids) store.readArtifact(id);
  });
  const scopedNs = Number(process.hrtime.bigint() - scopedStart);

  const unscopedStart = process.hrtime.bigint();
  for (const id of ids) store.readArtifact(id);
  const unscopedNs = Number(process.hrtime.bigint() - unscopedStart);

  // Each unscoped read costs a whole-tree validation; the scope costs one for
  // all of them. The bound stays loose so the assertion survives a loaded
  // machine while still failing if the reuse silently regresses.
  assert.ok(
    scopedNs * 2 < unscopedNs,
    `expected the scoped read to be far cheaper, got scoped=${scopedNs}ns unscoped=${unscopedNs}ns`,
  );
});

test("read_snapshot_test: a thrown callback still releases the scope", (t) => {
  const { ids, store } = seeded(t, 2);
  assert.throws(
    () =>
      store.readSnapshot(() => {
        throw new Error("callback failure");
      }),
    /callback failure/u,
  );
  // A leaked scope would deny the next mutation and pin a stale tree.
  assert.equal(store.mode, ARTIFACT_STORE_MODE.ACTIVE);
  store.putArtifact(
    Buffer.from("written after a failed scope", "utf8"),
    metadata({
      artifactId: "ART-snapshot-after",
      receiptId: "AR-snapshot-after",
    }),
  );
  assert.equal(store.readArtifact(ids[0]).toString("utf8"), "snapshot fixture 0");
});
