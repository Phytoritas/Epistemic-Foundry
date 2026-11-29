import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  openContentAddressedArtifactStore,
} from "../../packages/foundry-kernel/src/artifacts/content-addressed-artifact-store.mjs";
import {
  createEvolutionExecutionCheckpointPort,
} from "../../packages/foundry-kernel/src/integrations/evolution-promotion/evolution-execution-checkpoint-port.mjs";
import {
  openSQLiteStateStore,
} from "../../packages/foundry-kernel/src/state/sqlite/sqlite-state-store.mjs";

// One checkpoint inspection is one logical read that resolves the state
// artifact and every component artifact the state names. D03 revalidates its
// whole tree per read API, so the inspection groups its artifact reads into a
// single snapshot scope. Two properties must hold together:
//
//   1. grouping actually collapses the repeated validation, and
//   2. it does not break a caller that already holds a scope on the same
//      store, because the replay path inspects inside its own scope.
//
// The second is the dangerous one: the store refuses nested snapshots
// fail-closed, so a naive inner scope would turn a working replay into an
// ARTIFACT_READ_SNAPSHOT_NESTED refusal.

const CREATED_AT = "2026-08-29T00:00:00.000Z";

const openFixture = (t) => {
  const root = mkdtempSync(join(tmpdir(), "ef-inspect-scope-"));
  const stateStore = openSQLiteStateStore(join(root, "state.sqlite"));
  const artifactStore = openContentAddressedArtifactStore(join(root, "artifacts"));
  t.after(() => {
    try {
      stateStore.close();
    } catch {
      // the assertion failure stays authoritative
    }
    try {
      artifactStore.close();
    } catch {
      // the assertion failure stays authoritative
    }
    rmSync(root, { force: true, recursive: true });
  });
  return { artifactStore, stateStore };
};

test("a nested snapshot on one store is refused fail-closed", (t) => {
  const { artifactStore } = openFixture(t);
  assert.throws(
    () =>
      artifactStore.readSnapshot(() => {
        artifactStore.readSnapshot(() => {});
      }),
    (error) => error?.code === "ARTIFACT_READ_SNAPSHOT_NESTED",
  );
});

test("inspect inside a caller snapshot does not nest", (t) => {
  const { artifactStore, stateStore } = openFixture(t);
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore,
    clock: () => CREATED_AT,
  });
  // An absent checkpoint returns before any artifact read, so this only pins
  // that the wrapper itself does not open a scope eagerly.
  const observed = artifactStore.readSnapshot(() =>
    port.inspect({ evolutionRunId: "ER-SCOPE", workspaceId: "WS-SCOPE" }),
  );
  assert.equal(observed, null);
});

test("inspect still resolves when the store exposes no snapshot capability", (t) => {
  const { artifactStore, stateStore } = openFixture(t);
  // The port must keep working against a store port that predates the
  // snapshot capability, which is exactly what the narrower read ports expose.
  const withoutSnapshot = {
    putArtifact: artifactStore.putArtifact.bind(artifactStore),
    readArtifact: artifactStore.readArtifact.bind(artifactStore),
    readArtifacts: artifactStore.readArtifacts.bind(artifactStore),
  };
  const port = createEvolutionExecutionCheckpointPort({
    stateStore,
    artifactStore: withoutSnapshot,
    clock: () => CREATED_AT,
  });
  assert.equal(
    port.inspect({ evolutionRunId: "ER-SCOPE", workspaceId: "WS-SCOPE" }),
    null,
  );
});

// The checks above cannot reach the artifact path, because an absent
// checkpoint returns early. The committed-checkpoint behaviour is pinned in
// evolution-execution-checkpoint-port.test.mjs, which owns the canonical
// checkpoint fixture; duplicating that fixture here would create a second
// definition of the same contract.
