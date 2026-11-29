// The D01 read gate decides whether an `immutable=1` read may proceed.
//
// `immutable=1` tells SQLite to ignore the WAL, so it returns the main file's
// contents and nothing else. These tests pin the SQLite behaviour the gate
// depends on, and then pin the gate's own discriminator, because the previous
// implementation rejected on the mere existence of `-wal`/`-shm` and left every
// installed store read permanently unavailable on a fully checkpointed store.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import test from "node:test";

const scratch = (t) => {
  const root = mkdtempSync(join(tmpdir(), "ef-d01-wal-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

const immutableRowCount = (databasePath) => {
  const uri = pathToFileURL(databasePath);
  uri.searchParams.set("immutable", "1");
  const reader = new DatabaseSync(uri.href, { readOnly: true });
  try {
    return reader.prepare("SELECT count(*) AS n FROM rows_under_test").get().n;
  } finally {
    reader.close();
  }
};

const seedDatabase = (databasePath, rowCount) => {
  const seed = new DatabaseSync(databasePath);
  seed.exec("PRAGMA journal_mode = WAL");
  seed.exec("CREATE TABLE rows_under_test (id INTEGER PRIMARY KEY)");
  for (let index = 1; index <= rowCount; index += 1) {
    seed.prepare("INSERT INTO rows_under_test (id) VALUES (?)").run(index);
  }
  seed.close();
};

test("an uncheckpointed WAL hides committed rows from an immutable read", (t) => {
  const root = scratch(t);
  const databasePath = join(root, "state.sqlite3");
  seedDatabase(databasePath, 10);
  assert.equal(immutableRowCount(databasePath), 10);

  const writer = new DatabaseSync(databasePath);
  t.after(() => {
    try {
      writer.close();
    } catch {
      // the test closes it on the success path
    }
  });
  writer.exec("PRAGMA journal_mode = WAL");
  writer.exec("PRAGMA wal_autocheckpoint = 0");
  for (let index = 11; index <= 15; index += 1) {
    writer.prepare("INSERT INTO rows_under_test (id) VALUES (?)").run(index);
  }
  assert.equal(
    writer.prepare("SELECT count(*) AS n FROM rows_under_test").get().n,
    15,
  );

  // This is the hazard the gate exists for: 15 rows are committed, the
  // immutable read sees 10, and nothing reports an error.
  assert.equal(statSync(`${databasePath}-wal`).size > 0, true);
  assert.equal(immutableRowCount(databasePath), 10);

  // After a checkpoint the main file holds everything and the -wal is empty.
  writer.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  assert.equal(statSync(`${databasePath}-wal`).size, 0);
  assert.equal(immutableRowCount(databasePath), 15);
  writer.close();
});

test("a WAL commit leaves the main file byte-identical", (t) => {
  const root = scratch(t);
  const databasePath = join(root, "state.sqlite3");
  seedDatabase(databasePath, 10);

  const identity = () => {
    const stats = statSync(databasePath, { bigint: true });
    return [
      stats.dev,
      stats.ino,
      stats.size,
      stats.mtimeNs,
      stats.ctimeNs,
    ].map(String).join("/");
  };

  const writer = new DatabaseSync(databasePath);
  t.after(() => {
    try {
      writer.close();
    } catch {
      // the test closes it on the success path
    }
  });
  writer.exec("PRAGMA journal_mode = WAL");
  writer.exec("PRAGMA wal_autocheckpoint = 0");
  const before = identity();
  for (let index = 100; index < 300; index += 1) {
    writer.prepare("INSERT INTO rows_under_test (id) VALUES (?)").run(index);
  }

  // The path-identity comparison in observeStableD01 cannot see this, which is
  // why the gate cannot be replaced by that comparison.
  assert.equal(identity(), before);
  assert.equal(statSync(`${databasePath}-wal`).size > 0, true);
  assert.equal(immutableRowCount(databasePath), 10);
  writer.close();
});

test("a -shm file carries no committed rows", (t) => {
  const root = scratch(t);
  const databasePath = join(root, "state.sqlite3");
  seedDatabase(databasePath, 10);

  const writer = new DatabaseSync(databasePath);
  writer.exec("PRAGMA journal_mode = WAL");
  writer.prepare("INSERT INTO rows_under_test (id) VALUES (?)").run(11);
  writer.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  writer.close();

  // A cleanly closed writer removes both sidecars, so recreate the state the
  // gate actually meets: an empty -wal beside a live -shm.
  writeFileSync(`${databasePath}-wal`, Buffer.alloc(0));
  writeFileSync(`${databasePath}-shm`, Buffer.alloc(32768));
  assert.equal(existsSync(`${databasePath}-shm`), true);
  assert.equal(statSync(`${databasePath}-wal`).size, 0);

  // Every committed row is already in the main file, so the read is correct
  // and refusing it would only deny a healthy database.
  assert.equal(immutableRowCount(databasePath), 11);
});
