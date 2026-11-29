// A map that cannot say what it failed to see is worse than a small honest one.
//
// Three separate layers used to lose that information. The scan recorded an
// unreadable file as a bare string while the inventory contract requires a
// {path, error_code} record, so a single unreadable file turned the whole map
// into a hard failure. The snapshot then published the personalization
// algorithm name unconditionally, claiming a ranking pass that never ran when
// no query was supplied. And unresolved import edges were dropped without a
// count, so a graph missing most of its edges looked complete.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildWorkspaceInventory, extractWorkspaceEdges } from "../inventory/index.mjs";
import { scanRepositoryWorkspace } from "./repository-scan.mjs";
import {
  assembleWorkspaceMapSnapshot,
  buildRepositoryWorkspaceMapSnapshot,
} from "./workspace-map-snapshot.mjs";

const workspaceFixture = (files) => {
  const root = mkdtempSync(join(tmpdir(), "ef-map-coverage-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(workspace, name), contents);
  }
  return { root, workspace };
};

test("map_coverage_test: an unreadable file reaches the inventory as a typed record", async (t) => {
  const { root, workspace } = workspaceFixture({
    "a.mjs": "export const a = 1;\n",
    "z.mjs": "export const z = 2;\n",
  });
  const denied = join(workspace, "z.mjs");
  const account = userInfo().username;
  let aclApplied = false;
  try {
    execFileSync("icacls.exe", [denied, "/inheritance:r", "/grant:r", `${account}:(W)`], {
      stdio: "pipe",
    });
    aclApplied = true;
  } catch {
    // Without a real read denial this case cannot be measured; the assertions
    // below are skipped rather than passing on an unexercised path.
  }

  try {
    if (!aclApplied) {
      // A bare `return` here would report an unexercised path as a pass.
      t.skip("the ACL denial this case measures could not be applied");
      return;
    }
    const scan = await scanRepositoryWorkspace({
      workspaceRoot: workspace,
      workspaceId: "WS-MAP-COVERAGE",
      owner: "M04",
    });

    // The scan must speak the inventory's vocabulary, not a bare path.
    assert.deepEqual(scan.inventoryInput.unreadable_paths, [
      { path: "z.mjs", error_code: "ACCESS_DENIED" },
    ]);

    // And the inventory must accept it rather than rejecting the whole scan.
    const inventory = buildWorkspaceInventory(scan.inventoryInput);
    assert.deepEqual(inventory.unreadable_paths, [
      { error_code: "ACCESS_DENIED", path: "z.mjs" },
    ]);

    const snapshot = await buildRepositoryWorkspaceMapSnapshot({
      workspaceRoot: workspace,
      workspaceId: "WS-MAP-COVERAGE",
      query: null,
      generatedAt: "2026-08-30T00:00:00.000Z",
      mapId: "MAP-WS-MAP-COVERAGE",
    });
    assert.equal(snapshot.tool_versions.unreadable_path_count, "1");
  } finally {
    try {
      execFileSync("icacls.exe", [denied, "/grant", `${account}:(F)`], { stdio: "pipe" });
    } catch {
      // The fixture directory is disposable either way.
    }
    rmSync(root, { recursive: true, force: true });
  }
});

// The mid-assembly recheck compares root_hash between two scans. That hash was
// built from the readable entities alone, so a file that appeared AND was
// unreadable in the same window never touched it: both scans hashed the same
// readable set, the recheck passed, and the snapshot published
// unreadable_path_count = 0 over a workspace that had one blind spot.
//
// Measured directly rather than argued: the two scans see an identical
// readable set and differ only in unreadable_paths.
test("map_coverage_test: a blind spot that appears mid-assembly changes root_hash", async (t) => {
  const { root, workspace } = workspaceFixture({
    "a.mjs": "export const a = 1;\n",
  });
  const account = userInfo().username;
  const appeared = join(workspace, "appeared.mjs");
  let aclApplied = false;
  try {
    const first = await scanRepositoryWorkspace({
      workspaceRoot: workspace,
      workspaceId: "WS-MAP-COVERAGE",
      owner: "M04",
    });

    writeFileSync(appeared, "export const appeared = 3;\n");
    try {
      execFileSync("icacls.exe", [appeared, "/inheritance:r", "/grant:r", `${account}:(W)`], {
        stdio: "pipe",
      });
      aclApplied = true;
    } catch {
      // Without a real read denial the case cannot be measured.
    }
    if (!aclApplied) {
      t.skip("the ACL denial this case measures could not be applied");
      return;
    }

    const second = await scanRepositoryWorkspace({
      workspaceRoot: workspace,
      workspaceId: "WS-MAP-COVERAGE",
      owner: "M04",
    });

    // The precondition that makes this a real test: the readable set is
    // unchanged, so only the blind spot can account for a hash difference.
    assert.deepEqual(
      second.inventoryInput.entities.map((entity) => entity.path),
      first.inventoryInput.entities.map((entity) => entity.path),
    );
    assert.deepEqual(first.inventoryInput.unreadable_paths, []);
    assert.deepEqual(second.inventoryInput.unreadable_paths, [
      { path: "appeared.mjs", error_code: "ACCESS_DENIED" },
    ]);

    assert.notEqual(
      second.inventoryInput.root_hash,
      first.inventoryInput.root_hash,
      "a new unreadable path must change root_hash or the recheck cannot see it",
    );
  } finally {
    try {
      execFileSync("icacls.exe", [appeared, "/grant", `${account}:(F)`], { stdio: "pipe" });
    } catch {
      // The fixture directory is disposable either way.
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("map_coverage_test: a snapshot without a query claims no personalization", async () => {
  const { root, workspace } = workspaceFixture({
    "a.mjs": "export const a = 1;\n",
    "b.mjs": "import { a } from './a.mjs';\nimport { x } from './gone.mjs';\nexport const b = a;\n",
  });
  try {
    const withoutQuery = await buildRepositoryWorkspaceMapSnapshot({
      workspaceRoot: workspace,
      workspaceId: "WS-MAP-COVERAGE",
      query: null,
      generatedAt: "2026-08-30T00:00:00.000Z",
      mapId: "MAP-WS-MAP-COVERAGE",
    });
    assert.equal(withoutQuery.query, null);
    assert.equal(withoutQuery.personalization, null);

    const withQuery = await buildRepositoryWorkspaceMapSnapshot({
      workspaceRoot: workspace,
      workspaceId: "WS-MAP-COVERAGE",
      query: "zzzz_no_such_token_5a1c",
      generatedAt: "2026-08-30T00:00:00.000Z",
      mapId: "MAP-WS-MAP-COVERAGE",
    });
    // A query that matched nothing still ran the ranking pass, so the two
    // cases must not collapse into one another.
    assert.equal(withQuery.query, "zzzz_no_such_token_5a1c");
    assert.equal(
      withQuery.personalization,
      "DETERMINISTIC_FIELD_WEIGHTED_TOKEN_OVERLAP",
    );
    assert.equal(withQuery.nodes.every((node) => node.query_relevance === 0), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("map_coverage_test: dropped edges stay countable in the snapshot", async () => {
  const { root, workspace } = workspaceFixture({
    "a.mjs": "export const a = 1;\n",
    "b.mjs": "import { a } from './a.mjs';\nimport { x } from './gone.mjs';\nexport const b = a;\n",
  });
  try {
    const scan = await scanRepositoryWorkspace({
      workspaceRoot: workspace,
      workspaceId: "WS-MAP-COVERAGE",
      owner: "M04",
    });
    const inventory = buildWorkspaceInventory(scan.inventoryInput);
    const extraction = extractWorkspaceEdges({ inventory, references: scan.references });
    assert.equal(extraction.unresolved_edges.length, 1);

    const snapshot = await buildRepositoryWorkspaceMapSnapshot({
      workspaceRoot: workspace,
      workspaceId: "WS-MAP-COVERAGE",
      query: null,
      generatedAt: "2026-08-30T00:00:00.000Z",
      mapId: "MAP-WS-MAP-COVERAGE",
    });

    // The unresolved edge is correctly absent from `edges`, but its absence
    // must remain visible rather than looking like a complete graph.
    assert.equal(snapshot.edges.length, 1);
    assert.equal(snapshot.tool_versions.unresolved_edge_count, "1");
    assert.equal(snapshot.tool_versions.unreadable_path_count, "0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("map_coverage_test: a personalization state that contradicts the query fails closed", () => {
  const inventory = buildWorkspaceInventory({
    workspace_id: "WS-MAP-COVERAGE",
    root_hash: `sha256:${"a".repeat(64)}`,
    entities: [
      {
        entity_id: "CODE:a.mjs",
        kind: "SOURCE_FILE",
        label: "a.mjs",
        path: "a.mjs",
        locator: null,
        content_hash: `sha256:${"b".repeat(64)}`,
        owner: "M04",
        source_class: "SOURCE",
        aliases: [],
      },
    ],
    unreadable_paths: [],
  });
  const extraction = extractWorkspaceEdges({ inventory, references: [] });
  const scores = [{ node_id: "CODE:a.mjs", query_relevance: 0 }];
  // `computeQueryPersonalization` returns the query it ranked for alongside the
  // algorithm name, so the fixture carries both: the snapshot cross-checks them.
  const assemble = (query, personalization, rankedQuery = query) =>
    assembleWorkspaceMapSnapshot({
      inventory,
      extraction,
      baseline: { results: [{ node_id: "CODE:a.mjs", baseline_centrality: 1 }] },
      personalization: { personalization, query: rankedQuery, results: scores },
      risk: { risk_results: [{ node_id: "CODE:a.mjs", risk_score: 0 }] },
      query,
      includedScopes: ["CODE:SOURCE_FILE"],
      excludedScopes: [],
      toolVersions: {},
      generatedAt: "2026-08-30T00:00:00.000Z",
      mapId: "MAP-WS-MAP-COVERAGE",
    });

  // Claiming a ranking pass for a snapshot that had no query, or denying one
  // for a snapshot that did, are both misreports rather than harmless labels.
  assert.throws(
    () => assemble(null, "DETERMINISTIC_FIELD_WEIGHTED_TOKEN_OVERLAP"),
    /personalization state does not match/u,
  );
  assert.throws(() => assemble("probe", null), /personalization state does not match/u);

  // An arbitrary string used to pass because only nullness was compared, and a
  // ranking computed for another query used to be published as this query's.
  assert.throws(
    () => assemble("probe", "SOMETHING_ELSE"),
    /names an algorithm the ranking module did not run/u,
  );
  assert.throws(
    () =>
      assemble("probe", "DETERMINISTIC_FIELD_WEIGHTED_TOKEN_OVERLAP", "a different query"),
    /computed for a different query/u,
  );

  assert.equal(assemble(null, null).personalization, null);
  assert.equal(
    assemble("probe", "DETERMINISTIC_FIELD_WEIGHTED_TOKEN_OVERLAP").personalization,
    "DETERMINISTIC_FIELD_WEIGHTED_TOKEN_OVERLAP",
  );
});

// A caller-supplied `tool_versions` used to be spread last, so it could
// overwrite the measured coverage counts with zeros — and map_hash then sealed
// the false zero as if it had been observed.
test("map_coverage_test: a caller cannot overwrite the measured coverage counts", () => {
  const inventory = buildWorkspaceInventory({
    workspace_id: "WS-MAP-COVERAGE",
    root_hash: `sha256:${"a".repeat(64)}`,
    entities: [
      {
        entity_id: "CODE:a.mjs",
        kind: "SOURCE_FILE",
        label: "a.mjs",
        path: "a.mjs",
        locator: null,
        content_hash: `sha256:${"b".repeat(64)}`,
        owner: "M04",
        source_class: "SOURCE",
        aliases: [],
      },
    ],
    unreadable_paths: [{ path: "z.mjs", error_code: "ACCESS_DENIED" }],
  });
  const extraction = extractWorkspaceEdges({
    inventory,
    references: [
      {
        source_entity_id: "CODE:a.mjs",
        kind: "IMPORTS",
        // The identity is typed but names a file the inventory never saw, which
        // is exactly what a scan produces for a broken import.
        target_identity: { namespace: "PATH", value: "missing.mjs" },
        target_hint: "./missing.mjs",
        source_locator: "a.mjs:1",
        owner: "M04",
      },
    ],
  });
  assert.equal(extraction.unresolved_edges.length, 1);

  const snapshot = assembleWorkspaceMapSnapshot({
    inventory,
    extraction,
    baseline: { results: [{ node_id: "CODE:a.mjs", baseline_centrality: 1 }] },
    personalization: {
      personalization: null,
      query: null,
      results: [{ node_id: "CODE:a.mjs", query_relevance: 0 }],
    },
    risk: { risk_results: [{ node_id: "CODE:a.mjs", risk_score: 0 }] },
    query: null,
    includedScopes: ["CODE:SOURCE_FILE"],
    excludedScopes: [],
    toolVersions: { unreadable_path_count: "0", unresolved_edge_count: "0" },
    generatedAt: "2026-08-30T00:00:00.000Z",
    mapId: "MAP-WS-MAP-COVERAGE",
  });

  assert.equal(snapshot.tool_versions.unreadable_path_count, "1");
  assert.equal(snapshot.tool_versions.unresolved_edge_count, "1");
});
