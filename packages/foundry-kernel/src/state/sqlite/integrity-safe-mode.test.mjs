import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  SQLITE_STORE_MODE,
  SQLiteStateStoreError,
  openSQLiteStateStore,
} from "./sqlite-state-store.mjs";

const expectCode = (code) => (error) =>
  error instanceof SQLiteStateStoreError && error.code === code;

const withDatabasePath = (prefix, callback) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const databasePath = path.join(directory, "foundry.db");
  try {
    return callback(databasePath);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
};

const createRawDatabase = (databasePath, revisionedRecordsSql) => {
  const database = new DatabaseSync(databasePath);
  try {
    database.exec("PRAGMA journal_mode = WAL");
    database.exec(`
      CREATE TABLE ef_store_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
      ${revisionedRecordsSql};
      INSERT INTO ef_store_metadata (key, value) VALUES ('schema_version', '1');
    `);
  } finally {
    database.close();
  }
};

const canonicalRevisionedRecordsSql = `
  CREATE TABLE revisioned_records (
    record_type TEXT NOT NULL,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0 AND revision <= 9007199254740991),
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    PRIMARY KEY (record_type, record_id)
  ) STRICT
`;

test("integrity failure enters SAFE_MODE and denies every mutation path", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-d01-integrity-"));
  const databasePath = path.join(directory, "foundry.db");
  let store;

  try {
    store = openSQLiteStateStore(databasePath);
    store.createRevisionedRecord({
      recordType: "session",
      recordId: "before-corruption",
      value: { state: "READY" },
    });
    store.close();
    store = undefined;

    const descriptor = fs.openSync(databasePath, "r+");
    try {
      fs.writeSync(descriptor, Buffer.from("CORRUPT!"), 0, 8, 0);
    } finally {
      fs.closeSync(descriptor);
    }

    store = openSQLiteStateStore(databasePath);
    assert.equal(store.mode, SQLITE_STORE_MODE.SAFE_MODE);
    assert.equal(store.health().mode, SQLITE_STORE_MODE.SAFE_MODE);
    assert.equal(store.safeModeReason.code, "SQLITE_INTEGRITY_FAILED");

    assert.throws(
      () =>
        store.createRevisionedRecord({
          recordType: "session",
          recordId: "denied",
          value: { state: "MUST_NOT_WRITE" },
        }),
      expectCode("STORE_SAFE_MODE"),
    );
    assert.throws(
      () =>
        store.compareAndSwapRevision({
          recordType: "session",
          recordId: "before-corruption",
          expectedRevision: 0,
          value: { state: "MUST_NOT_WRITE" },
        }),
      expectCode("STORE_SAFE_MODE"),
    );
    assert.throws(
      () => store.transaction(() => undefined),
      expectCode("STORE_SAFE_MODE"),
    );
  } finally {
    if (store !== undefined) {
      store.close();
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const malformedSchemas = [
  {
    name: "missing composite primary key with duplicate rows",
    sql: `CREATE TABLE revisioned_records (
      record_type TEXT NOT NULL,
      record_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 0),
      value_json TEXT NOT NULL CHECK (json_valid(value_json))
    ) STRICT`,
    seed: `INSERT INTO revisioned_records VALUES
      ('candidate', 'duplicate', 0, '{}'),
      ('candidate', 'duplicate', 0, '{}')`,
  },
  {
    name: "non-STRICT table",
    sql: canonicalRevisionedRecordsSql.replace(/\) STRICT\s*$/, ")"),
  },
  {
    name: "wrong revision type",
    sql: canonicalRevisionedRecordsSql.replace("revision INTEGER", "revision TEXT"),
  },
  {
    name: "nullable record identifier",
    sql: canonicalRevisionedRecordsSql.replace("record_id TEXT NOT NULL", "record_id TEXT"),
  },
  {
    name: "reversed primary-key order",
    sql: canonicalRevisionedRecordsSql.replace(
      "PRIMARY KEY (record_type, record_id)",
      "PRIMARY KEY (record_id, record_type)",
    ),
  },
  {
    name: "missing non-negative revision check",
    sql: canonicalRevisionedRecordsSql.replace(
      " CHECK (revision >= 0 AND revision <= 9007199254740991)",
      "",
    ),
  },
  {
    name: "missing safe-integer revision ceiling",
    sql: canonicalRevisionedRecordsSql.replace(
      "revision >= 0 AND revision <= 9007199254740991",
      "revision >= 0",
    ),
  },
  {
    name: "missing JSON validity check",
    sql: canonicalRevisionedRecordsSql.replace(" CHECK (json_valid(value_json))", ""),
  },
];

for (const malformed of malformedSchemas) {
  test(`schema drift enters SAFE_MODE: ${malformed.name}`, () =>
    withDatabasePath("foundry-d01-schema-", (databasePath) => {
      createRawDatabase(databasePath, malformed.sql);
      if (malformed.seed !== undefined) {
        const database = new DatabaseSync(databasePath);
        try {
          database.exec(malformed.seed);
          const integrityRows = database.prepare("PRAGMA integrity_check").all();
          assert.equal(integrityRows.length, 1);
          assert.equal(integrityRows[0].integrity_check, "ok");
        } finally {
          database.close();
        }
      }

      const store = openSQLiteStateStore(databasePath);
      try {
        assert.equal(store.mode, SQLITE_STORE_MODE.SAFE_MODE);
        assert.equal(store.safeModeReason.code, "SQLITE_SCHEMA_FINGERPRINT_MISMATCH");
        assert.throws(
          () =>
            store.compareAndSwapRevision({
              recordType: "candidate",
              recordId: "duplicate",
              expectedRevision: 0,
              value: { state: "MUST_NOT_WRITE" },
            }),
          expectCode("STORE_SAFE_MODE"),
        );
      } finally {
        store.close();
      }
    }));
}

test("invalid persisted JSON enters SAFE_MODE during reopen", () =>
  withDatabasePath("foundry-d01-json-reopen-", (databasePath) => {
    let store = openSQLiteStateStore(databasePath);
    store.createRevisionedRecord({
      recordType: "candidate",
      recordId: "invalid-on-reopen",
      value: { valid: true },
    });
    store.close();

    const database = new DatabaseSync(databasePath);
    try {
      const update = database
        .prepare(
          `UPDATE revisioned_records
              SET value_json = '1e400'
            WHERE record_type = 'candidate' AND record_id = 'invalid-on-reopen'`,
        )
        .run();
      assert.equal(Number(update.changes), 1);
      assert.equal(
        Number(
          database
            .prepare(
              `SELECT json_valid(value_json) AS valid
                 FROM revisioned_records
                WHERE record_type = 'candidate' AND record_id = 'invalid-on-reopen'`,
            )
            .get().valid,
        ),
        1,
      );
    } finally {
      database.close();
    }

    store = openSQLiteStateStore(databasePath);
    try {
      assert.equal(store.mode, SQLITE_STORE_MODE.SAFE_MODE);
      assert.equal(store.safeModeReason.code, "SQLITE_PERSISTED_JSON_INVALID");
      assert.throws(
        () =>
          store.createRevisionedRecord({
            recordType: "candidate",
            recordId: "denied",
            value: { state: "MUST_NOT_WRITE" },
          }),
        expectCode("STORE_SAFE_MODE"),
      );
    } finally {
      store.close();
    }
  }));

test("checkIntegrity detects runtime JSON corruption and enters SAFE_MODE", () =>
  withDatabasePath("foundry-d01-json-check-", (databasePath) => {
    const store = openSQLiteStateStore(databasePath);
    try {
      store.createRevisionedRecord({
        recordType: "candidate",
        recordId: "invalid-at-check",
        value: { valid: true },
      });

      const corrupter = new DatabaseSync(databasePath);
      try {
        corrupter.exec("PRAGMA ignore_check_constraints = ON");
        const update = corrupter
          .prepare(
            `UPDATE revisioned_records
                SET value_json = '{'
              WHERE record_type = 'candidate' AND record_id = 'invalid-at-check'`,
          )
          .run();
        assert.equal(Number(update.changes), 1);
      } finally {
        corrupter.close();
      }

      const integrity = store.checkIntegrity();
      assert.equal(integrity.ok, false);
      assert.equal(integrity.mode, SQLITE_STORE_MODE.SAFE_MODE);
      assert.equal(store.safeModeReason.code, "SQLITE_PERSISTED_JSON_INVALID");
      assert.throws(
        () => store.readRevisionedRecord("candidate", "invalid-at-check"),
        expectCode("STORE_SAFE_MODE"),
      );
    } finally {
      store.close();
    }
  }));

test("runtime JSON corruption fails the read and immediately enters SAFE_MODE", () =>
  withDatabasePath("foundry-d01-json-runtime-", (databasePath) => {
    const store = openSQLiteStateStore(databasePath);
    try {
      store.createRevisionedRecord({
        recordType: "candidate",
        recordId: "invalid-at-runtime",
        value: { valid: true },
      });

      const corrupter = new DatabaseSync(databasePath);
      try {
        corrupter.exec("PRAGMA ignore_check_constraints = ON");
        corrupter
          .prepare(
            `UPDATE revisioned_records
                SET value_json = '{'
              WHERE record_type = 'candidate' AND record_id = 'invalid-at-runtime'`,
          )
          .run();
      } finally {
        corrupter.close();
      }

      assert.throws(
        () => store.readRevisionedRecord("candidate", "invalid-at-runtime"),
        expectCode("SQLITE_PERSISTED_JSON_INVALID"),
      );
      assert.equal(store.mode, SQLITE_STORE_MODE.SAFE_MODE);
      assert.equal(store.safeModeReason.code, "SQLITE_PERSISTED_JSON_INVALID");
      assert.throws(
        () =>
          store.compareAndSwapRevision({
            recordType: "candidate",
            recordId: "invalid-at-runtime",
            expectedRevision: 0,
            value: { valid: false },
          }),
        expectCode("STORE_SAFE_MODE"),
      );
    } finally {
      store.close();
    }
  }));

test("read transaction rolls back before preserving the selected-row corruption code", () =>
  withDatabasePath("foundry-d01-json-read-transaction-", (databasePath) => {
    const store = openSQLiteStateStore(databasePath);
    try {
      store.createRevisionedRecord({
        recordType: "candidate",
        recordId: "invalid-in-read-transaction",
        value: { valid: true },
      });

      const corrupter = new DatabaseSync(databasePath);
      try {
        corrupter.exec("PRAGMA ignore_check_constraints = ON");
        corrupter
          .prepare(
            `UPDATE revisioned_records
                SET value_json = '{'
              WHERE record_type = 'candidate'
                AND record_id = 'invalid-in-read-transaction'`,
          )
          .run();
      } finally {
        corrupter.close();
      }

      assert.throws(
        () =>
          store.readTransaction((view) =>
            view.readRevisionedRecord("candidate", "invalid-in-read-transaction"),
          ),
        expectCode("SQLITE_PERSISTED_JSON_INVALID"),
      );
      assert.equal(store.mode, SQLITE_STORE_MODE.SAFE_MODE);
      assert.equal(store.safeModeReason.code, "SQLITE_PERSISTED_JSON_INVALID");
    } finally {
      store.close();
    }
  }));

test("read transaction cannot commit after a callback mutates and swallows selected-row corruption", () =>
  withDatabasePath("foundry-d01-json-read-transaction-swallow-", (databasePath) => {
    const store = openSQLiteStateStore(databasePath);
    try {
      store.createRevisionedRecord({
        recordType: "candidate",
        recordId: "invalid-swallowed-in-read-transaction",
        value: { valid: true },
      });

      const corrupter = new DatabaseSync(databasePath);
      try {
        corrupter.exec("PRAGMA ignore_check_constraints = ON");
        corrupter
          .prepare(
            `UPDATE revisioned_records
                SET value_json = '{'
              WHERE record_type = 'candidate'
                AND record_id = 'invalid-swallowed-in-read-transaction'`,
          )
          .run();
      } finally {
        corrupter.close();
      }

      assert.throws(
        () =>
          store.readTransaction((view) => {
            try {
              view.readRevisionedRecord("candidate", "invalid-swallowed-in-read-transaction");
            } catch (error) {
              assert.equal(error.code, "SQLITE_PERSISTED_JSON_INVALID");
              error.code = "CALLBACK_REPLACED_ERROR_CODE";
              Object.setPrototypeOf(error, null);
            }
            return { swallowed: true };
          }),
        expectCode("SQLITE_PERSISTED_JSON_INVALID"),
      );
      assert.equal(store.mode, SQLITE_STORE_MODE.SAFE_MODE);
      assert.equal(store.safeModeReason.code, "SQLITE_PERSISTED_JSON_INVALID");
    } finally {
      store.close();
    }
  }));

test("runtime revision corruption is detected on read and enters SAFE_MODE", () =>
  withDatabasePath("foundry-d01-revision-runtime-", (databasePath) => {
    const store = openSQLiteStateStore(databasePath);
    try {
      store.createRevisionedRecord({
        recordType: "candidate",
        recordId: "invalid-revision",
        value: { valid: true },
      });

      const corrupter = new DatabaseSync(databasePath);
      try {
        corrupter.exec("PRAGMA ignore_check_constraints = ON");
        const update = corrupter
          .prepare(
            `UPDATE revisioned_records
                SET revision = 9007199254740992
              WHERE record_type = 'candidate' AND record_id = 'invalid-revision'`,
          )
          .run();
        assert.equal(Number(update.changes), 1);
      } finally {
        corrupter.close();
      }

      assert.throws(
        () => store.readRevisionedRecord("candidate", "invalid-revision"),
        expectCode("SQLITE_PERSISTED_REVISION_INVALID"),
      );
      assert.equal(store.mode, SQLITE_STORE_MODE.SAFE_MODE);
      assert.equal(store.safeModeReason.code, "SQLITE_PERSISTED_REVISION_INVALID");
    } finally {
      store.close();
    }
  }));

const runtimeSchemaVersionDriftCases = [
  {
    name: "read",
    invoke: (store) => store.readRevisionedRecord("candidate", "version-drift"),
    assertInitialResult: (operation) =>
      assert.throws(operation, expectCode("SQLITE_SCHEMA_VERSION_MISMATCH")),
  },
  {
    name: "read transaction",
    invoke: (store) => store.readTransaction(() => null),
    assertInitialResult: (operation) =>
      assert.throws(operation, expectCode("SQLITE_SCHEMA_VERSION_MISMATCH")),
  },
  {
    name: "integrity check",
    invoke: (store) => store.checkIntegrity(),
    assertInitialResult(operation) {
      const result = operation();
      assert.equal(result.ok, false);
      assert.equal(result.mode, SQLITE_STORE_MODE.SAFE_MODE);
    },
  },
  {
    name: "mutation",
    invoke: (store) =>
      store.createRevisionedRecord({
        recordType: "candidate",
        recordId: "must-not-write-after-version-drift",
        value: { valid: false },
      }),
    assertInitialResult: (operation) =>
      assert.throws(operation, expectCode("SQLITE_SCHEMA_VERSION_MISMATCH")),
  },
];

for (const driftCase of runtimeSchemaVersionDriftCases) {
  test(`runtime schema-version drift enters SAFE_MODE before ${driftCase.name}`, () =>
    withDatabasePath("foundry-d01-version-runtime-", (databasePath) => {
      const store = openSQLiteStateStore(databasePath);
      try {
        store.createRevisionedRecord({
          recordType: "candidate",
          recordId: "version-drift",
          value: { valid: true },
        });

        const corrupter = new DatabaseSync(databasePath);
        try {
          const update = corrupter
            .prepare(
              `UPDATE ef_store_metadata
                  SET value = '999'
                WHERE key = 'schema_version'`,
            )
            .run();
          assert.equal(Number(update.changes), 1);
        } finally {
          corrupter.close();
        }

        driftCase.assertInitialResult(() => driftCase.invoke(store));
        assert.equal(store.mode, SQLITE_STORE_MODE.SAFE_MODE);
        assert.equal(store.safeModeReason.code, "SQLITE_SCHEMA_VERSION_MISMATCH");
        assert.deepEqual(store.safeModeReason.details, { expected: "1", actual: "999" });
        assert.throws(
          () =>
            store.createRevisionedRecord({
              recordType: "candidate",
              recordId: "denied-after-version-drift",
              value: { valid: false },
            }),
          expectCode("STORE_SAFE_MODE"),
        );
      } finally {
        store.close();
      }
    }));
}

test("another connection's corruption is caught before the next unrelated mutation", () =>
  withDatabasePath("foundry-d01-external-corruption-before-mutation-", (databasePath) => {
    const store = openSQLiteStateStore(databasePath);
    try {
      store.createRevisionedRecord({
        recordType: "candidate",
        recordId: "written-before-corruption",
        value: { valid: true },
      });

      const corrupter = new DatabaseSync(databasePath);
      try {
        corrupter.exec("PRAGMA ignore_check_constraints = ON");
        const update = corrupter
          .prepare(
            `UPDATE revisioned_records
                SET value_json = '{'
              WHERE record_type = 'candidate' AND record_id = 'written-before-corruption'`,
          )
          .run();
        assert.equal(Number(update.changes), 1);
      } finally {
        corrupter.close();
      }

      assert.throws(
        () =>
          store.createRevisionedRecord({
            recordType: "candidate",
            recordId: "unrelated-record",
            value: { valid: true },
          }),
        expectCode("SQLITE_PERSISTED_JSON_INVALID"),
      );
      assert.equal(store.mode, SQLITE_STORE_MODE.SAFE_MODE);
      assert.equal(store.safeModeReason.code, "SQLITE_PERSISTED_JSON_INVALID");
    } finally {
      store.close();
    }
  }));

test("another connection's revision corruption is caught before the next unrelated mutation", () =>
  withDatabasePath("foundry-d01-external-revision-before-mutation-", (databasePath) => {
    const store = openSQLiteStateStore(databasePath);
    try {
      store.createRevisionedRecord({
        recordType: "candidate",
        recordId: "revision-corrupted-elsewhere",
        value: { valid: true },
      });

      const corrupter = new DatabaseSync(databasePath);
      try {
        corrupter.exec("PRAGMA ignore_check_constraints = ON");
        const update = corrupter
          .prepare(
            `UPDATE revisioned_records
                SET revision = 9007199254740992
              WHERE record_type = 'candidate' AND record_id = 'revision-corrupted-elsewhere'`,
          )
          .run();
        assert.equal(Number(update.changes), 1);
      } finally {
        corrupter.close();
      }

      assert.throws(
        () =>
          store.createRevisionedRecord({
            recordType: "candidate",
            recordId: "unrelated-after-revision-corruption",
            value: { valid: true },
          }),
        expectCode("SQLITE_PERSISTED_REVISION_INVALID"),
      );
      assert.equal(store.mode, SQLITE_STORE_MODE.SAFE_MODE);
      assert.equal(store.safeModeReason.code, "SQLITE_PERSISTED_REVISION_INVALID");
    } finally {
      store.close();
    }
  }));

test("a healthy sequence of mutations does not rescan every persisted row", () =>
  withDatabasePath("foundry-d01-mutation-scan-budget-", (databasePath) => {
    const store = openSQLiteStateStore(databasePath);
    try {
      for (let index = 0; index < 40; index += 1) {
        store.createRevisionedRecord({
          recordType: "candidate",
          recordId: `preexisting-${index}`,
          value: { index, payload: "x".repeat(64) },
        });
      }

      // A full rescan re-decodes every row, so its cost grows with the population
      // while an admission check that trusts the unchanged `data_version` does
      // not. Comparing the first mutations against the last ones keeps this a
      // relative check rather than a wall-clock threshold.
      const timeOneMutation = (recordId) => {
        const start = process.hrtime.bigint();
        store.createRevisionedRecord({
          recordType: "candidate",
          recordId,
          value: { recordId, payload: "y".repeat(64) },
        });
        return Number(process.hrtime.bigint() - start) / 1e6;
      };

      const early = [];
      for (let index = 0; index < 20; index += 1) early.push(timeOneMutation(`early-${index}`));
      for (let index = 0; index < 400; index += 1) {
        store.createRevisionedRecord({
          recordType: "candidate",
          recordId: `filler-${index}`,
          value: { index, payload: "z".repeat(64) },
        });
      }
      const late = [];
      for (let index = 0; index < 20; index += 1) late.push(timeOneMutation(`late-${index}`));

      const median = (values) => {
        const sorted = [...values].sort((left, right) => left - right);
        const middle = Math.floor(sorted.length / 2);
        return sorted.length % 2 === 0
          ? (sorted[middle - 1] + sorted[middle]) / 2
          : sorted[middle];
      };
      const earlyMedian = median(early);
      const lateMedian = median(late);

      assert.ok(
        lateMedian < earlyMedian * 4 + 1,
        `mutation cost grew with the record population: ${earlyMedian}ms then ${lateMedian}ms`,
      );
      assert.equal(store.mode, SQLITE_STORE_MODE.ACTIVE);
      assert.equal(
        store.readRevisionedRecord("candidate", "late-19").value.recordId,
        "late-19",
      );
    } finally {
      store.close();
    }
  }));
