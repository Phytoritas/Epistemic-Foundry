import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";

import {
  ARTIFACT_STORE_MODE,
  ArtifactStoreError,
  openContentAddressedArtifactStore,
} from "./content-addressed-artifact-store.mjs";

const digestHex = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Rewrite a file's bytes in place and put every timestamp back exactly as it
// was, so the file keeps the identity the read cache keys on: same inode, same
// length, same link count, same nanosecond mtime and ctime.
//
// This has to go through `SetFileInformationByHandle(FileBasicInfo)`. Node's
// `futimesSync` truncates to milliseconds and cannot restore `ctime` at all,
// so a test written with it corrupts the timestamps along with the bytes, the
// cache misses for the wrong reason, and the test passes whether or not the
// store actually rereads anything. Forging the identity is what makes the
// assertion mean what it says. No elevation is required, which is also the
// reason the store cannot treat a matching identity as proof of matching
// bytes when the question being asked is whether the bytes are intact.
const forgeContentInPlace = (target) => {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
[StructLayout(LayoutKind.Sequential)]
public struct EfBasicInfo {
  public long CreationTime;
  public long LastAccessTime;
  public long LastWriteTime;
  public long ChangeTime;
  public uint FileAttributes;
}
public static class EfForge {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetFileInformationByHandleEx(
    SafeFileHandle h, int cls, out EfBasicInfo info, int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetFileInformationByHandle(
    SafeFileHandle h, int cls, ref EfBasicInfo info, int size);
}
"@
$path = ${JSON.stringify(target)}
$fs = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::ReadWrite)
try {
  $handle = $fs.SafeFileHandle
  $info = New-Object EfBasicInfo
  $size = [Runtime.InteropServices.Marshal]::SizeOf([type]'EfBasicInfo')
  if (-not [EfForge]::GetFileInformationByHandleEx($handle, 0, [ref]$info, $size)) {
    throw "GetFileInformationByHandleEx failed"
  }
  $length = $fs.Length
  $payload = New-Object byte[] $length
  for ($i = 0; $i -lt $length; $i++) { $payload[$i] = 0x5A }
  $fs.Position = 0
  $fs.Write($payload, 0, $payload.Length)
  $fs.Flush($true)
  if (-not [EfForge]::SetFileInformationByHandle($handle, 0, [ref]$info, $size)) {
    throw "SetFileInformationByHandle failed"
  }
} finally {
  $fs.Dispose()
}
`;
  const before = statSync(target, { bigint: true });
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
  });
  const after = statSync(target, { bigint: true });
  // If the platform refused any part of the forgery the test below would be
  // asserting against a cache that misses for an unrelated reason, so state
  // the precondition here instead of silently weakening the assertion.
  assert.equal(after.ino, before.ino, "forged inode");
  assert.equal(after.size, before.size, "forged size");
  assert.equal(after.nlink, before.nlink, "forged link count");
  assert.equal(after.mtimeNs, before.mtimeNs, "forged mtime");
  assert.equal(after.ctimeNs, before.ctimeNs, "forged ctime");
  assert.notEqual(readFileSync(target).toString("hex"), "", "forged bytes are readable");
};

// The same in-place rewrite, but with chosen replacement bytes instead of a
// fill. Used to install a well-formed forged document, which is the case a
// zero-fill cannot reach: a fill is rejected by shape validation no matter
// where the value came from, so it cannot tell a store that reread the file
// apart from one that answered from a warm cache.
const forgeFileInPlace = (target, replacement) => {
  const before = statSync(target, { bigint: true });
  assert.equal(
    BigInt(replacement.length),
    before.size,
    "replacement must keep the file length",
  );
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
[StructLayout(LayoutKind.Sequential)]
public struct EfBasicInfo {
  public long CreationTime;
  public long LastAccessTime;
  public long LastWriteTime;
  public long ChangeTime;
  public uint FileAttributes;
}
public static class EfForge {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetFileInformationByHandleEx(
    SafeFileHandle h, int cls, out EfBasicInfo info, int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetFileInformationByHandle(
    SafeFileHandle h, int cls, ref EfBasicInfo info, int size);
}
"@
$path = ${JSON.stringify(target)}
$payload = [Convert]::FromBase64String(${JSON.stringify(replacement.toString("base64"))})
$fs = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::ReadWrite)
try {
  $handle = $fs.SafeFileHandle
  $info = New-Object EfBasicInfo
  $size = [Runtime.InteropServices.Marshal]::SizeOf([type]'EfBasicInfo')
  if (-not [EfForge]::GetFileInformationByHandleEx($handle, 0, [ref]$info, $size)) {
    throw "GetFileInformationByHandleEx failed"
  }
  if ($payload.Length -ne $fs.Length) { throw "length mismatch" }
  $fs.Position = 0
  $fs.Write($payload, 0, $payload.Length)
  $fs.Flush($true)
  if (-not [EfForge]::SetFileInformationByHandle($handle, 0, [ref]$info, $size)) {
    throw "SetFileInformationByHandle failed"
  }
} finally {
  $fs.Dispose()
}
`;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
  });
  const after = statSync(target, { bigint: true });
  assert.equal(after.ino, before.ino, "forged inode");
  assert.equal(after.size, before.size, "forged size");
  assert.equal(after.nlink, before.nlink, "forged link count");
  assert.equal(after.mtimeNs, before.mtimeNs, "forged mtime");
  assert.equal(after.ctimeNs, before.ctimeNs, "forged ctime");
  assert.equal(readFileSync(target).equals(replacement), true, "forged bytes landed");
};
const indexKey = (kind, id) =>
  createHash("sha256").update(`${kind}-id\u0000${id}`, "utf8").digest("hex");

const metadata = ({
  artifact = {},
  artifactId = "ART-D03-receipt-fixture",
  receipt = {},
  receiptId = "AR-D03-receipt-fixture",
} = {}) => ({
  artifact: {
    artifactId,
    artifactType: "receipt_fixture",
    confidentiality: "restricted",
    createdAt: "2026-07-28T01:00:00Z",
    createdBy: "ACT-D03-artifact-author",
    encryption: { atRest: true, inTransit: true, keyRef: "local://receipt-key" },
    inputArtifactIds: ["ART-input-0001"],
    license: "fixture-only",
    lineageEventIds: ["EVT-D03-receipt"],
    mediaType: "application/json",
    provenanceManifestId: "PROV-D03-receipt",
    retentionClass: "regulated",
    ...artifact,
  },
  receipt: {
    actionIntentId: "INT-D03-test",
    createdAt: "2026-07-28T01:00:01Z",
    createdBy: { actorId: "ACT-D03-receipt", actorType: "service" },
    receiptId,
    schemaRef: "receipt-fixture.schema.json",
    validationResults: [
      { check: "json_schema", status: "PASS", details: "fixture schema pass" },
    ],
    ...receipt,
  },
});

const temporaryRoot = (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ef-d03-orphan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

const recordPath = (root, bytes) => {
  const hex = digestHex(bytes);
  return path.join(root, "sha256", hex.slice(0, 2), hex.slice(2));
};

const registrationPath = (root, bytes, artifactId) =>
  path.join(recordPath(root, bytes), "artifacts", indexKey("artifact", artifactId));

const manifestPath = (root, bytes, artifactId) =>
  path.join(registrationPath(root, bytes, artifactId), "artifact-manifest.json");

const receiptsPath = (root, bytes, artifactId) =>
  path.join(registrationPath(root, bytes, artifactId), "receipts");

const receiptPath = (root, bytes, artifactId, receiptId) =>
  path.join(receiptsPath(root, bytes, artifactId), `${indexKey("receipt", receiptId)}.json`);

const expectCode = (code) => (error) =>
  error instanceof ArtifactStoreError && error.code === code;

const prepareArtifact = (t, bytes = Buffer.from("orphan target", "utf8"), ids = {}) => {
  const root = temporaryRoot(t);
  const store = openContentAddressedArtifactStore(root);
  assert.equal(store.mode, ARTIFACT_STORE_MODE.ACTIVE);
  const artifactId = ids.artifactId ?? "ART-D03-receipt-fixture";
  const receiptId = ids.receiptId ?? "AR-D03-receipt-fixture";
  const result = store.putArtifact(bytes, metadata({ artifactId, receiptId }));
  return {
    artifactId,
    bytes,
    receiptId,
    result,
    root,
    store,
    record: recordPath(root, bytes),
    registration: registrationPath(root, bytes, artifactId),
  };
};

test("orphan_receipt_test: registrations without content fail closed", (t) => {
  const fixture = prepareArtifact(t);
  unlinkSync(path.join(fixture.record, "content.bin"));
  assert.throws(
    () => fixture.store.resolveReceipt(fixture.receiptId),
    expectCode("ARTIFACT_ORPHAN_RECEIPT"),
  );
  assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
});

test("orphan_receipt_test: receipts without manifest fail closed", (t) => {
  const fixture = prepareArtifact(t);
  unlinkSync(path.join(fixture.registration, "artifact-manifest.json"));
  const integrity = fixture.store.checkIntegrity();
  assert.equal(integrity.ok, false);
  assert.equal(integrity.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
  assert.equal(fixture.store.safeModeReason.code, "ARTIFACT_ORPHAN_RECEIPT");
});

test("orphan_receipt_test: bytes and manifest without receipt are incomplete", (t) => {
  const fixture = prepareArtifact(t);
  unlinkSync(receiptPath(fixture.root, fixture.bytes, fixture.artifactId, fixture.receiptId));
  assert.throws(
    () => fixture.store.readArtifact(fixture.artifactId),
    expectCode("ARTIFACT_RECORD_INCOMPLETE"),
  );
  assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
});

test("orphan_receipt_test: receipt pointing at another artifact cannot resolve", (t) => {
  const root = temporaryRoot(t);
  const store = openContentAddressedArtifactStore(root);
  const leftBytes = Buffer.from("left receipt bytes");
  const rightBytes = Buffer.from("right receipt bytes");
  const leftIds = { artifactId: "ART-left-receipt", receiptId: "AR-left-receipt" };
  const rightIds = { artifactId: "ART-right-receipt", receiptId: "AR-right-receipt" };
  store.putArtifact(leftBytes, metadata(leftIds));
  store.putArtifact(rightBytes, metadata(rightIds));
  writeFileSync(
    receiptPath(root, leftBytes, leftIds.artifactId, leftIds.receiptId),
    readFileSync(receiptPath(root, rightBytes, rightIds.artifactId, rightIds.receiptId)),
  );

  assert.throws(
    () => store.resolveReceipt(leftIds.receiptId),
    expectCode("ARTIFACT_RECEIPT_KEY_MISMATCH"),
  );
  assert.equal(store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
});

test("orphan_receipt_test: copied manifest cannot relabel addressed bytes", (t) => {
  const root = temporaryRoot(t);
  const store = openContentAddressedArtifactStore(root);
  const leftBytes = Buffer.from("left manifest bytes");
  const rightBytes = Buffer.from("right manifest bytes");
  const leftIds = { artifactId: "ART-left-manifest", receiptId: "AR-left-manifest" };
  const rightIds = { artifactId: "ART-right-manifest", receiptId: "AR-right-manifest" };
  store.putArtifact(leftBytes, metadata(leftIds));
  store.putArtifact(rightBytes, metadata(rightIds));
  writeFileSync(
    manifestPath(root, leftBytes, leftIds.artifactId),
    readFileSync(manifestPath(root, rightBytes, rightIds.artifactId)),
  );

  assert.throws(
    () => store.readManifest(leftIds.artifactId),
    expectCode("ARTIFACT_MANIFEST_KEY_MISMATCH"),
  );
  assert.equal(store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
});

test("orphan_receipt_test: uncommitted staging material is never canonical", (t) => {
  const root = temporaryRoot(t);
  const store = openContentAddressedArtifactStore(root);
  const stage = path.join(root, ".staging", ".stage-12345678-1234-4123-8123-123456789abc");
  mkdirSync(stage);
  writeFileSync(path.join(stage, "content.bin"), Buffer.from("uncommitted"));
  assert.deepEqual(store.enumerateArtifacts(), []);
  assert.deepEqual(store.checkIntegrity(), {
    artifactCount: 0,
    details: null,
    objectCount: 0,
    mode: ARTIFACT_STORE_MODE.ACTIVE,
    ok: true,
    receiptCount: 0,
  });
  assert.throws(
    () => store.readObject(`sha256:${"a".repeat(64)}`),
    expectCode("ARTIFACT_NOT_FOUND"),
  );
  assert.equal(store.mode, ARTIFACT_STORE_MODE.ACTIVE);
});

test("orphan_receipt_test: malformed or linked staging entry blocks open", (t) => {
  const firstRoot = temporaryRoot(t);
  let store = openContentAddressedArtifactStore(firstRoot);
  assert.equal(store.mode, ARTIFACT_STORE_MODE.ACTIVE);
  store.close();
  writeFileSync(path.join(firstRoot, ".staging", "unexpected"), "x", "utf8");
  store = openContentAddressedArtifactStore(firstRoot);
  assert.equal(store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
  assert.equal(store.safeModeReason.code, "ARTIFACT_STORE_STRUCTURE_INVALID");

  const secondRoot = temporaryRoot(t);
  store = openContentAddressedArtifactStore(secondRoot);
  store.close();
  const external = path.join(secondRoot, "external-stage");
  mkdirSync(external);
  const link = path.join(
    secondRoot,
    ".staging",
    ".stage-12345678-1234-4123-8123-123456789abc",
  );
  try {
    symlinkSync(external, link, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (error instanceof Error && ["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) {
      return;
    }
    throw error;
  }
  store = openContentAddressedArtifactStore(secondRoot);
  assert.equal(store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
  assert.equal(store.safeModeReason.code, "ARTIFACT_STORE_STRUCTURE_INVALID");
});

test("orphan_receipt_test: mutation scans unrelated corruption before publishing", (t) => {
  const fixture = prepareArtifact(t, Buffer.from("existing artifact"));
  unlinkSync(path.join(fixture.record, "content.bin"));
  assert.throws(
    () =>
      fixture.store.putArtifact(
        Buffer.from("new artifact"),
        metadata({ artifactId: "ART-new-after-orphan", receiptId: "AR-new-after-orphan" }),
      ),
    expectCode("ARTIFACT_ORPHAN_RECEIPT"),
  );
  assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
});

test("orphan_receipt_test: reopening a corrupt tree fails closed before read", (t) => {
  const fixture = prepareArtifact(t, Buffer.from("reopen orphan"));
  fixture.store.close();
  unlinkSync(path.join(fixture.record, "content.bin"));
  const reopened = openContentAddressedArtifactStore(fixture.root);
  assert.equal(reopened.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
  assert.equal(reopened.safeModeReason.code, "ARTIFACT_ORPHAN_RECEIPT");
  assert.throws(() => reopened.resolveReceipt(fixture.receiptId), expectCode("STORE_SAFE_MODE"));
});

test("orphan_receipt_test: unknown files at every canonical layer are rejected", (t) => {
  const objectFixture = prepareArtifact(t, Buffer.from("extra object entry"));
  writeFileSync(path.join(objectFixture.record, "shadow.bin"), "x", "utf8");
  assert.throws(
    () => objectFixture.store.readReceipt(objectFixture.receiptId),
    expectCode("ARTIFACT_RECORD_INCOMPLETE"),
  );

  const registrationFixture = prepareArtifact(t, Buffer.from("extra registration entry"));
  writeFileSync(path.join(registrationFixture.registration, "shadow.json"), "{}\n", "utf8");
  assert.throws(
    () => registrationFixture.store.readReceipt(registrationFixture.receiptId),
    expectCode("ARTIFACT_RECORD_INCOMPLETE"),
  );

  const receiptFixture = prepareArtifact(t, Buffer.from("extra receipt entry"));
  writeFileSync(
    path.join(receiptsPath(receiptFixture.root, receiptFixture.bytes, receiptFixture.artifactId), "shadow.json"),
    "{}\n",
    "utf8",
  );
  assert.throws(
    () => receiptFixture.store.readReceipt(receiptFixture.receiptId),
    expectCode("ARTIFACT_REGISTRATION_STRUCTURE_INVALID"),
  );
});

test("orphan_receipt_test: moved record cannot remain addressable under old digest", (t) => {
  const fixture = prepareArtifact(t, Buffer.from("moved record"));
  const destination = path.join(path.dirname(fixture.record), `${"f".repeat(62)}`);
  renameSync(fixture.record, destination);
  assert.throws(
    () => fixture.store.resolveReceipt(fixture.receiptId),
    expectCode("ARTIFACT_HASH_MISMATCH"),
  );
  assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
});

const runWorker = ({ bytes, metadataValue, moduleUrl, root }) =>
  new Promise((resolve, reject) => {
    const workerSource = `
      import { parentPort, workerData } from "node:worker_threads";
      import { openContentAddressedArtifactStore } from ${JSON.stringify(moduleUrl)};
      const store = openContentAddressedArtifactStore(workerData.root);
      try {
        const result = store.putArtifact(Buffer.from(workerData.bytes, "base64"), workerData.metadataValue);
        parentPort.postMessage({
          ok: true,
          status: result.status,
          objectStatus: result.objectStatus,
          artifactStatus: result.artifactStatus,
          receiptStatus: result.receiptStatus,
          artifactId: result.manifest.artifact_id,
          receiptId: result.receipt.receipt_id,
        });
      } catch (error) {
        parentPort.postMessage({ ok: false, code: error?.code, message: error?.message });
      }
    `;
    const worker = new Worker(workerSource, {
      eval: true,
      type: "module",
      workerData: {
        bytes: bytes.toString("base64"),
        metadataValue,
        root,
      },
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`worker exited ${code}`));
    });
  });

test("orphan_receipt_test: concurrent identical publishers converge", async (t) => {
  const root = temporaryRoot(t);
  const bytes = Buffer.from("concurrent identical artifact", "utf8");
  const moduleUrl = new URL("./content-addressed-artifact-store.mjs", import.meta.url).href;
  const fixture = metadata({ artifactId: "ART-concurrent", receiptId: "AR-concurrent" });
  const results = await Promise.all([
    runWorker({ bytes, metadataValue: fixture, moduleUrl, root }),
    runWorker({ bytes, metadataValue: fixture, moduleUrl, root }),
  ]);
  assert.equal(results.every((result) => result.ok), true, JSON.stringify(results));
  assert.deepEqual(
    results.map((result) => result.status).sort(),
    ["CREATED", "EXISTING"],
  );
  assert.equal(new Set(results.map((result) => result.artifactId)).size, 1);
  assert.equal(new Set(results.map((result) => result.receiptId)).size, 1);

  const store = openContentAddressedArtifactStore(root);
  assert.equal(store.mode, ARTIFACT_STORE_MODE.ACTIVE);
  assert.deepEqual(store.readArtifact("ART-concurrent"), bytes);
  assert.equal(store.checkIntegrity().artifactCount, 1);
  assert.equal(store.checkIntegrity().receiptCount, 1);
});

test("orphan_receipt_test: concurrent distinct registrations share one object", async (t) => {
  const root = temporaryRoot(t);
  const bytes = Buffer.from("concurrent shared content", "utf8");
  const moduleUrl = new URL("./content-addressed-artifact-store.mjs", import.meta.url).href;
  const results = await Promise.all([
    runWorker({
      bytes,
      metadataValue: metadata({ artifactId: "ART-concurrent-A", receiptId: "AR-concurrent-A" }),
      moduleUrl,
      root,
    }),
    runWorker({
      bytes,
      metadataValue: metadata({
        artifact: { createdBy: "ACT-concurrent-B", provenanceManifestId: "PROV-concurrent-B" },
        artifactId: "ART-concurrent-B",
        receiptId: "AR-concurrent-B",
      }),
      moduleUrl,
      root,
    }),
  ]);
  assert.equal(results.every((result) => result.ok), true, JSON.stringify(results));
  assert.equal(results.filter((result) => result.objectStatus === "CREATED").length, 1);
  assert.equal(results.filter((result) => result.objectStatus === "EXISTING").length, 1);
  assert.equal(results.every((result) => result.artifactStatus === "CREATED"), true);

  const store = openContentAddressedArtifactStore(root);
  assert.deepEqual(store.checkIntegrity(), {
    artifactCount: 2,
    details: null,
    objectCount: 1,
    mode: ARTIFACT_STORE_MODE.ACTIVE,
    ok: true,
    receiptCount: 2,
  });
});

test("orphan_receipt_test: concurrent readers tolerate transient staging and lock handoff", async (t) => {
  const root = temporaryRoot(t);
  const bytes = Buffer.from("reader writer overlap", "utf8");
  const moduleUrl = new URL("./content-addressed-artifact-store.mjs", import.meta.url).href;
  const initialStore = openContentAddressedArtifactStore(root);
  initialStore.putArtifact(
    bytes,
    metadata({ artifactId: "ART-reader-anchor", receiptId: "AR-reader-anchor" }),
  );
  initialStore.close();

  const writerSource = `
    import { parentPort, workerData } from "node:worker_threads";
    import { openContentAddressedArtifactStore } from ${JSON.stringify(moduleUrl)};
    const store = openContentAddressedArtifactStore(workerData.root);
    try {
      for (let index = 0; index < 20; index += 1) {
        const value = structuredClone(workerData.metadataValue);
        value.artifact.artifactId = \`ART-overlap-\${String(index).padStart(2, "0")}\`;
        value.artifact.provenanceManifestId = \`PROV-overlap-\${index}\`;
        value.receipt.receiptId = \`AR-overlap-\${String(index).padStart(2, "0")}\`;
        store.putArtifact(Buffer.from(workerData.bytes, "base64"), value);
      }
      parentPort.postMessage({ ok: true });
    } catch (error) {
      parentPort.postMessage({ ok: false, code: error?.code, message: error?.message });
    }
  `;
  const readerSource = `
    import { parentPort, workerData } from "node:worker_threads";
    import { openContentAddressedArtifactStore } from ${JSON.stringify(moduleUrl)};
    const store = openContentAddressedArtifactStore(workerData.root);
    try {
      for (let index = 0; index < 200; index += 1) {
        const integrity = store.checkIntegrity();
        if (!integrity.ok) throw new Error(\`integrity failed: \${JSON.stringify(integrity)}\`);
        const bytes = store.readArtifact("ART-reader-anchor");
        if (bytes.toString("base64") !== workerData.bytes) throw new Error("anchor bytes changed");
      }
      parentPort.postMessage({ ok: true });
    } catch (error) {
      parentPort.postMessage({
        ok: false,
        code: error?.code,
        message: error?.message,
        reason: store.safeModeReason,
      });
    }
  `;
  const run = (source, workerData) =>
    new Promise((resolve, reject) => {
      const worker = new Worker(source, { eval: true, type: "module", workerData });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`worker exited ${code}`));
      });
    });
  const encoded = bytes.toString("base64");
  const results = await Promise.all([
    run(writerSource, { bytes: encoded, metadataValue: metadata(), root }),
    run(readerSource, { bytes: encoded, root }),
  ]);
  assert.equal(results.every((result) => result.ok), true, JSON.stringify(results));

  const reopened = openContentAddressedArtifactStore(root);
  assert.equal(reopened.mode, ARTIFACT_STORE_MODE.ACTIVE);
  assert.deepEqual(reopened.checkIntegrity(), {
    artifactCount: 21,
    details: null,
    objectCount: 1,
    mode: ARTIFACT_STORE_MODE.ACTIVE,
    ok: true,
    receiptCount: 21,
  });
});

test(
  "orphan_receipt_test: disappearing Windows mutation lock EPERM is a bounded handoff",
  { skip: process.platform !== "win32" },
  async (t) => {
    const root = temporaryRoot(t);
    const store = openContentAddressedArtifactStore(root);
    store.close();
    mkdirSync(path.join(root, ".staging", ".mutation-lock"));
    const moduleUrl = new URL("./content-addressed-artifact-store.mjs", import.meta.url).href;
    const workerSource = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import path from "node:path";
      import { parentPort, workerData } from "node:worker_threads";
      const original = fs.readdirSync;
      let injected = 0;
      fs.readdirSync = (candidate, ...args) => {
        if (path.basename(String(candidate)) === ".mutation-lock" && injected === 0) {
          injected += 1;
          fs.rmdirSync(candidate);
          const error = new Error("injected Windows handoff");
          error.code = "EPERM";
          throw error;
        }
        return original(candidate, ...args);
      };
      syncBuiltinESMExports();
      const { openContentAddressedArtifactStore } = await import(workerData.moduleUrl);
      const opened = openContentAddressedArtifactStore(workerData.root);
      parentPort.postMessage({ injected, mode: opened.mode, reason: opened.safeModeReason });
    `;
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(workerSource, {
        eval: true,
        type: "module",
        workerData: { moduleUrl, root },
      });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`worker exited ${code}`));
      });
    });
    assert.deepEqual(result, { injected: 1, mode: ARTIFACT_STORE_MODE.ACTIVE, reason: null });
  },
);

test(
  "orphan_receipt_test: persistent Windows mutation lock EPERM fails closed",
  { skip: process.platform !== "win32" },
  async (t) => {
    const root = temporaryRoot(t);
    const store = openContentAddressedArtifactStore(root);
    store.close();
    mkdirSync(path.join(root, ".staging", ".mutation-lock"));
    const moduleUrl = new URL("./content-addressed-artifact-store.mjs", import.meta.url).href;
    const workerSource = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import path from "node:path";
      import { parentPort, workerData } from "node:worker_threads";
      const original = fs.readdirSync;
      let injected = 0;
      fs.readdirSync = (candidate, ...args) => {
        if (path.basename(String(candidate)) === ".mutation-lock") {
          injected += 1;
          const error = new Error("injected persistent Windows denial");
          error.code = "EPERM";
          throw error;
        }
        return original(candidate, ...args);
      };
      syncBuiltinESMExports();
      const { openContentAddressedArtifactStore } = await import(workerData.moduleUrl);
      const opened = openContentAddressedArtifactStore(workerData.root);
      parentPort.postMessage({ injected, mode: opened.mode, reason: opened.safeModeReason });
    `;
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(workerSource, {
        eval: true,
        type: "module",
        workerData: { moduleUrl, root },
      });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`worker exited ${code}`));
      });
    });
    assert.equal(result.injected, 9);
    assert.equal(result.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
    assert.deepEqual(result.reason, {
      code: "ARTIFACT_STORE_STRUCTURE_INVALID",
      details: { cause: "EPERM" },
    });
  },
);

test("orphan_receipt_test: complete record copied under wrong address is rejected", (t) => {
  const fixture = prepareArtifact(t, Buffer.from("copy target"));
  const wrongHex = `00${"b".repeat(62)}`;
  const wrong = path.join(fixture.root, "sha256", wrongHex.slice(0, 2), wrongHex.slice(2));
  mkdirSync(path.dirname(wrong), { recursive: true });
  cpSync(fixture.record, wrong, { recursive: true });
  const integrity = fixture.store.checkIntegrity();
  assert.equal(integrity.ok, false);
  assert.equal(integrity.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
  assert.equal(fixture.store.safeModeReason.code, "ARTIFACT_HASH_MISMATCH");
});

test("orphan_receipt_test: hard-linked manifest and receipt are rejected", (t) => {
  const manifestFixture = prepareArtifact(t, Buffer.from("manifest hardlink"));
  const manifest = manifestPath(
    manifestFixture.root,
    manifestFixture.bytes,
    manifestFixture.artifactId,
  );
  const externalManifest = `${manifestFixture.root}-external-manifest.json`;
  t.after(() => rmSync(externalManifest, { force: true }));
  renameSync(manifest, externalManifest);
  linkSync(externalManifest, manifest);
  assert.throws(
    () => manifestFixture.store.readManifest(manifestFixture.artifactId),
    expectCode("ARTIFACT_FILE_IDENTITY_INVALID"),
  );

  const receiptFixture = prepareArtifact(t, Buffer.from("receipt hardlink"));
  const receipt = receiptPath(
    receiptFixture.root,
    receiptFixture.bytes,
    receiptFixture.artifactId,
    receiptFixture.receiptId,
  );
  const externalReceipt = `${receiptFixture.root}-external-receipt.json`;
  t.after(() => rmSync(externalReceipt, { force: true }));
  renameSync(receipt, externalReceipt);
  linkSync(externalReceipt, receipt);
  assert.throws(
    () => receiptFixture.store.readReceipt(receiptFixture.receiptId),
    expectCode("ARTIFACT_FILE_IDENTITY_INVALID"),
  );
});

test("orphan_receipt_test: same artifact may retain multiple resolving receipts", (t) => {
  const fixture = prepareArtifact(t, Buffer.from("multiple receipt persistence"), {
    artifactId: "ART-multi-receipt",
    receiptId: "AR-multi-receipt-1",
  });
  const firstManifest = fixture.result.manifest;
  const second = fixture.store.putArtifact(
    fixture.bytes,
    metadata({
      artifact: {
        artifactId: firstManifest.artifact_id,
        artifactType: firstManifest.artifact_type,
        confidentiality: firstManifest.confidentiality,
        createdAt: firstManifest.created_at,
        createdBy: firstManifest.created_by,
        encryption: {
          atRest: firstManifest.encryption.at_rest,
          inTransit: firstManifest.encryption.in_transit,
          keyRef: firstManifest.encryption.key_ref,
        },
        inputArtifactIds: firstManifest.input_artifact_ids,
        license: firstManifest.license,
        lineageEventIds: firstManifest.lineage_event_ids,
        mediaType: firstManifest.media_type,
        provenanceManifestId: firstManifest.provenance_manifest_id,
        retentionClass: firstManifest.retention_class,
      },
      artifactId: "ART-multi-receipt",
      receipt: {
        createdAt: "2026-07-28T02:00:00Z",
        createdBy: { actorId: "ACT-independent-receipt", actorType: "agent" },
      },
      receiptId: "AR-multi-receipt-2",
    }),
  );
  assert.equal(second.artifactStatus, "EXISTING");
  assert.equal(second.receiptStatus, "CREATED");
  fixture.store.close();

  const reopened = openContentAddressedArtifactStore(fixture.root);
  assert.equal(reopened.mode, ARTIFACT_STORE_MODE.ACTIVE);
  assert.deepEqual(
    reopened.enumerateReceipts().map((entry) => entry.receipt_id),
    ["AR-multi-receipt-1", "AR-multi-receipt-2"],
  );
  assert.deepEqual(reopened.resolveReceipt("AR-multi-receipt-1").bytes, fixture.bytes);
  assert.deepEqual(reopened.resolveReceipt("AR-multi-receipt-2").bytes, fixture.bytes);
});

// The store reuses a decoded manifest or receipt when the file underneath still
// has the same identity, which is what makes repeated validation affordable.
// These tests pin the boundary of that reuse: a second read must never inherit
// a document once the file it came from stopped being the same lone regular
// file, no matter how many times the store already decoded it.
test("orphan_receipt_test: a manifest tampered after a successful read is still rejected", (t) => {
  const fixture = prepareArtifact(t, Buffer.from("cache manifest tamper", "utf8"));
  // Read first, so the document is decoded and available for reuse.
  assert.deepEqual(fixture.store.readArtifact(fixture.artifactId), fixture.bytes);
  assert.equal(fixture.store.readManifest(fixture.artifactId).artifact_id, fixture.artifactId);

  const manifest = manifestPath(fixture.root, fixture.bytes, fixture.artifactId);
  const original = readFileSync(manifest);
  writeFileSync(manifest, Buffer.concat([original, Buffer.from(" ", "utf8")]));
  assert.throws(
    () => fixture.store.readManifest(fixture.artifactId),
    expectCode("ARTIFACT_MANIFEST_NON_CANONICAL"),
  );
  assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
});

test("orphan_receipt_test: a receipt tampered after a successful read is still rejected", (t) => {
  const fixture = prepareArtifact(t, Buffer.from("cache receipt tamper", "utf8"));
  assert.equal(fixture.store.readReceipt(fixture.receiptId).receipt_id, fixture.receiptId);

  const receipt = receiptPath(fixture.root, fixture.bytes, fixture.artifactId, fixture.receiptId);
  const document = JSON.parse(readFileSync(receipt, "utf8"));
  document.byte_size += 1;
  writeFileSync(receipt, JSON.stringify(document));
  assert.throws(
    () => fixture.store.readReceipt(fixture.receiptId),
    expectCode("ARTIFACT_RECEIPT_NON_CANONICAL"),
  );
  assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
});

test("orphan_receipt_test: hard-linking a manifest after a successful read is still rejected", (t) => {
  const fixture = prepareArtifact(t, Buffer.from("cache manifest hardlink", "utf8"));
  assert.equal(fixture.store.readManifest(fixture.artifactId).artifact_id, fixture.artifactId);

  // Renaming the file away and hard-linking it back preserves its device,
  // inode, size, and modification time. Only the link count and change time
  // move, so this is the exact case a coarser identity signal would miss.
  const manifest = manifestPath(fixture.root, fixture.bytes, fixture.artifactId);
  const external = `${fixture.root}-external-cached-manifest.json`;
  t.after(() => rmSync(external, { force: true }));
  renameSync(manifest, external);
  linkSync(external, manifest);
  assert.throws(
    () => fixture.store.readManifest(fixture.artifactId),
    expectCode("ARTIFACT_FILE_IDENTITY_INVALID"),
  );
});

test("orphan_receipt_test: a replaced manifest is not served from an earlier read", (t) => {
  const first = prepareArtifact(t, Buffer.from("cache manifest swap first", "utf8"), {
    artifactId: "ART-cache-swap-first",
    receiptId: "AR-cache-swap-first",
  });
  assert.equal(first.store.readManifest("ART-cache-swap-first").artifact_id, "ART-cache-swap-first");

  // A different artifact's manifest, written over this one, keeps the path but
  // is a new file describing bytes it does not address.
  const second = prepareArtifact(t, Buffer.from("cache manifest swap second", "utf8"), {
    artifactId: "ART-cache-swap-second",
    receiptId: "AR-cache-swap-second",
  });
  const foreign = readFileSync(
    manifestPath(second.root, second.bytes, "ART-cache-swap-second"),
  );
  writeFileSync(manifestPath(first.root, first.bytes, "ART-cache-swap-first"), foreign);
  assert.throws(
    () => first.store.readManifest("ART-cache-swap-first"),
    expectCode("ARTIFACT_MANIFEST_KEY_MISMATCH"),
  );
  assert.equal(first.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
});

// Windows reports a sharing violation as EPERM, EACCES or EBUSY depending on
// which layer refuses, and the store does not choose which one arrives. The
// staging scans once accepted only the first two, so an EBUSY handoff became a
// hard structure error and pushed a healthy store into SAFE_MODE.
test(
  "orphan_receipt_test: a transient Windows EBUSY during a staging scan is a handoff, not corruption",
  { skip: process.platform !== "win32" },
  async (t) => {
    const root = temporaryRoot(t);
    const store = openContentAddressedArtifactStore(root);
    store.close();
    mkdirSync(path.join(root, ".staging", ".mutation-lock"));
    const moduleUrl = new URL("./content-addressed-artifact-store.mjs", import.meta.url).href;
    const workerSource = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import path from "node:path";
      import { parentPort, workerData } from "node:worker_threads";
      const original = fs.readdirSync;
      let injected = 0;
      fs.readdirSync = (candidate, ...args) => {
        if (path.basename(String(candidate)) === ".mutation-lock" && injected === 0) {
          injected += 1;
          fs.rmdirSync(candidate);
          const error = new Error("injected Windows sharing violation");
          error.code = "EBUSY";
          throw error;
        }
        return original(candidate, ...args);
      };
      syncBuiltinESMExports();
      const { openContentAddressedArtifactStore } = await import(workerData.moduleUrl);
      const opened = openContentAddressedArtifactStore(workerData.root);
      parentPort.postMessage({ injected, mode: opened.mode, reason: opened.safeModeReason });
    `;
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(workerSource, {
        eval: true,
        type: "module",
        workerData: { moduleUrl, root },
      });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`worker exited ${code}`));
      });
    });
    assert.equal(result.injected, 1);
    assert.equal(result.mode, ARTIFACT_STORE_MODE.ACTIVE);
    assert.equal(result.reason, null);
  },
);

// Releasing the mutation lock is a directory removal, and a removal is exactly
// what an external handle opened without FILE_SHARE_DELETE refuses. A writer
// waits seconds to acquire the lock, so giving up on releasing it after a few
// transient refusals discarded a completed operation's result and dropped the
// store into SAFE_MODE over contention that resolves on its own.
test(
  "orphan_receipt_test: releasing the mutation lock outlasts a transient Windows EBUSY",
  { skip: process.platform !== "win32" },
  async (t) => {
    const root = temporaryRoot(t);
    const moduleUrl = new URL("./content-addressed-artifact-store.mjs", import.meta.url).href;
    // Refuse the release the way a scanner does: several times in a row, then
    // let it through. A store that only tolerates one refusal still fails here.
    const workerSource = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import path from "node:path";
      import { parentPort, workerData } from "node:worker_threads";
      const original = fs.rmdirSync;
      let refused = 0;
      fs.rmdirSync = (candidate, ...args) => {
        if (path.basename(String(candidate)) === ".mutation-lock" && refused < 12) {
          refused += 1;
          const error = new Error("injected Windows sharing violation");
          error.code = "EBUSY";
          throw error;
        }
        return original(candidate, ...args);
      };
      syncBuiltinESMExports();
      const { openContentAddressedArtifactStore } = await import(workerData.moduleUrl);
      const store = openContentAddressedArtifactStore(workerData.root);
      try {
        const written = store.putArtifact(
          Buffer.from(workerData.bytes, "base64"),
          workerData.metadataValue,
        );
        parentPort.postMessage({
          ok: true,
          artifactId: written.manifest.artifact_id,
          mode: store.mode,
          refused,
        });
      } catch (error) {
        parentPort.postMessage({
          ok: false,
          code: error?.code,
          mode: store.mode,
          refused,
        });
      }
    `;
    const bytes = Buffer.from("mutation lock release under contention", "utf8");
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(workerSource, {
        eval: true,
        type: "module",
        workerData: {
          bytes: bytes.toString("base64"),
          metadataValue: metadata({
            artifactId: "ART-lock-release-ebusy",
            receiptId: "AR-lock-release-ebusy",
          }),
          moduleUrl,
          root,
        },
      });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`worker exited ${code}`));
      });
    });
    assert.deepEqual(result, {
      artifactId: "ART-lock-release-ebusy",
      mode: ARTIFACT_STORE_MODE.ACTIVE,
      ok: true,
      refused: 12,
    });

    // The publish really landed and the lock is gone, so the next writer is not
    // left queueing behind a lock that was never released.
    const reopened = openContentAddressedArtifactStore(root);
    t.after(() => reopened.close());
    assert.equal(reopened.mode, ARTIFACT_STORE_MODE.ACTIVE);
    assert.deepEqual(reopened.readArtifact("ART-lock-release-ebusy"), bytes);
    assert.equal(existsSync(path.join(root, ".staging", ".mutation-lock")), false);
  },
);

// Whole-tree validation may reuse a digest it already derived from a file that
// still has the same identity, which is what makes repeated reads affordable.
// The three questions below are the ones that premise does not answer, because
// each exists to catch the case where the identity is intact and only the
// bytes are wrong: an in-place overwrite of the same length, storage-level bit
// rot, a careless restore. Each therefore goes back to the bytes.
//
// The corruption is applied with a forged identity so a store that consults
// the cache is guaranteed to hit it. Without the forgery the timestamps move,
// the cache misses for an unrelated reason, and these tests would pass against
// a store that never rereads anything.
test(
  "orphan_receipt_test: checkIntegrity rereads bytes behind an intact file identity",
  { skip: process.platform !== "win32" },
  (t) => {
    const bytes = Buffer.from("integrity rereads the bytes", "utf8");
    const fixture = prepareArtifact(t, bytes, {
      artifactId: "ART-integrity-reread",
      receiptId: "AR-integrity-reread",
    });

    // Warm every cache the store keeps, including the derived content facts.
    assert.equal(fixture.store.checkIntegrity().ok, true);
    assert.equal(
      fixture.store.readManifest("ART-integrity-reread").artifact_id,
      "ART-integrity-reread",
    );

    forgeContentInPlace(path.join(fixture.record, "content.bin"));

    const integrity = fixture.store.checkIntegrity();
    assert.equal(integrity.ok, false);
    assert.equal(integrity.details.expected, `sha256:${digestHex(bytes)}`);
    assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
  },
);

test(
  "orphan_receipt_test: opening a store rereads bytes behind an intact file identity",
  { skip: process.platform !== "win32" },
  (t) => {
    const bytes = Buffer.from("opening rereads the bytes", "utf8");
    const fixture = prepareArtifact(t, bytes, {
      artifactId: "ART-open-reread",
      receiptId: "AR-open-reread",
    });
    // Warm the cache, then corrupt the bytes. The cache lives on the store
    // object, but a store that seeded a fresh open from anything other than
    // the bytes on disk would still be answering from an unverified premise.
    assert.equal(fixture.store.checkIntegrity().ok, true);
    fixture.store.close();

    forgeContentInPlace(path.join(fixture.record, "content.bin"));

    const reopened = openContentAddressedArtifactStore(fixture.root);
    t.after(() => {
      try {
        reopened.close();
      } catch {
        // A safe-mode store is already closed.
      }
    });
    assert.equal(reopened.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
    assert.equal(reopened.safeModeReason.code, "ARTIFACT_HASH_MISMATCH");
  },
);

// Admitting a mutation decides whether an ID is already bound to different
// bytes, so it is a statement about what is really committed. Laying a new
// record on top of a tree whose integrity was assumed rather than checked
// would let a corrupt store keep accepting writes and reporting success.
test(
  "orphan_receipt_test: publishing refuses a tree whose committed bytes no longer hash",
  { skip: process.platform !== "win32" },
  (t) => {
    const bytes = Buffer.from("admission rereads the bytes", "utf8");
    const fixture = prepareArtifact(t, bytes, {
      artifactId: "ART-admission-reread",
      receiptId: "AR-admission-reread",
    });
    // Warm the derived content facts through an ordinary read. `checkIntegrity`
    // cannot do it: it validates from bytes and so populates nothing, which
    // would leave this test unable to tell a publish that consults the cache
    // apart from one that does not.
    assert.equal(fixture.store.checkIntegrity().ok, true);
    assert.equal(fixture.store.enumerateArtifacts().length, 1);
    assert.equal(fixture.store.readManifest("ART-admission-reread").byte_size, bytes.length);

    forgeContentInPlace(path.join(fixture.record, "content.bin"));

    assert.throws(
      () =>
        fixture.store.putArtifact(
          Buffer.from("a second artifact published onto a corrupt tree", "utf8"),
          metadata({
            artifactId: "ART-admission-second",
            receiptId: "AR-admission-second",
          }),
        ),
      expectCode("ARTIFACT_HASH_MISMATCH"),
    );
    assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
  },
);

// Returning the payload is the one read that cannot answer the digest question
// from a cache, because the digest has to be derived from the very bytes about
// to be handed back. The store keeps two branches for this — cached facts when
// the payload is not wanted, a hash of the read buffer when it is — and the
// ternary reads like redundancy that could be collapsed into one
// `verifiedContentFacts` call. Collapsing it makes `readArtifact` hand back
// bytes whose digest was never checked against them, and the three tests above
// keep passing because none of them asks for the payload.
test(
  "orphan_receipt_test: reading bytes hashes the buffer it returns, not cached facts",
  { skip: process.platform !== "win32" },
  (t) => {
    const bytes = Buffer.from("the payload read must hash itself", "utf8");
    const fixture = prepareArtifact(t, bytes, {
      artifactId: "ART-payload-reread",
      receiptId: "AR-payload-reread",
    });

    // Warm the content facts through a successful payload read, so a store
    // that reuses them has something to reuse.
    assert.deepEqual(fixture.store.readArtifact("ART-payload-reread"), bytes);

    forgeContentInPlace(path.join(fixture.record, "content.bin"));

    assert.throws(
      () => fixture.store.readArtifact("ART-payload-reread"),
      expectCode("ARTIFACT_HASH_MISMATCH"),
    );
    assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);

    // `resolveReceipt` returns the payload too, so it carries the same
    // obligation and must not be reachable on a store that just failed it.
    assert.throws(
      () => fixture.store.resolveReceipt("AR-payload-reread"),
      expectCode("STORE_SAFE_MODE"),
    );
  },
);

// A document forgery is the case an identity-keyed cache cannot survive on
// seal checks alone. A receipt seals its manifest by hash and seals itself by
// `receipt_hash`, but both sides of those comparisons are recomputed from the
// decoded document. Rewrite a manifest and its receipt as a mutually
// consistent pair and a store serving both from a warm cache compares a cached
// decode against a cached decode, so the seals hold while the disk says
// something else. `checkIntegrity` therefore withholds the document cache too,
// not only the derived content facts.
const forgeDocumentPair = (fixture) => {
  const manifestFile = manifestPath(fixture.root, fixture.bytes, fixture.artifactId);
  const receiptFile = receiptPath(
    fixture.root,
    fixture.bytes,
    fixture.artifactId,
    fixture.receiptId,
  );
  const manifestText = readFileSync(manifestFile, "utf8");
  const receiptText = readFileSync(receiptFile, "utf8");

  // `created_by` is a free string on the manifest, so an equal-length swap
  // stays schema-valid. A value the shape validator would reject would be
  // caught whether or not the file was reread, which would credit the cache
  // boundary for a rejection it did not produce.
  const forgedManifestText = manifestText.replace(
    '"ACT-D03-artifact-author"',
    '"ACT-D03-artifact-forged"',
  );
  assert.notEqual(forgedManifestText, manifestText, "manifest marker present");
  assert.equal(
    Buffer.byteLength(forgedManifestText),
    Buffer.byteLength(manifestText),
    "forged manifest keeps its length",
  );

  // Documents are rendered as `canonicalJson(document) + "\n"`, so the sealed
  // manifest hash is the hash of the file without its trailing newline.
  const sealOf = (text) =>
    createHash("sha256")
      .update(text.endsWith("\n") ? text.slice(0, -1) : text, "utf8")
      .digest("hex");
  const forgedReceiptText = receiptText.replace(sealOf(manifestText), sealOf(forgedManifestText));
  assert.notEqual(forgedReceiptText, receiptText, "receipt carries the manifest seal");

  forgeFileInPlace(manifestFile, Buffer.from(forgedManifestText, "utf8"));
  forgeFileInPlace(receiptFile, Buffer.from(forgedReceiptText, "utf8"));
};

test(
  "orphan_receipt_test: checkIntegrity rereads documents behind an intact file identity",
  { skip: process.platform !== "win32" },
  (t) => {
    const bytes = Buffer.from("integrity rereads the documents", "utf8");
    const fixture = prepareArtifact(t, bytes, {
      artifactId: "ART-document-reread",
      receiptId: "AR-document-reread",
    });

    // Warm the document cache for both files.
    assert.equal(
      fixture.store.readManifest("ART-document-reread").created_by,
      "ACT-D03-artifact-author",
    );
    assert.equal(fixture.store.readReceipt("AR-document-reread").receipt_id, "AR-document-reread");

    forgeDocumentPair(fixture);

    const integrity = fixture.store.checkIntegrity();
    assert.equal(integrity.ok, false);
    assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
    // The forged pair is internally consistent, so what catches it is the
    // receipt's own self-hash, recomputed from the bytes on disk.
    assert.equal(fixture.store.safeModeReason.code, "ARTIFACT_RECEIPT_HASH_MISMATCH");
  },
);

test(
  "orphan_receipt_test: opening a store rereads documents behind an intact file identity",
  { skip: process.platform !== "win32" },
  (t) => {
    const bytes = Buffer.from("opening rereads the documents", "utf8");
    const fixture = prepareArtifact(t, bytes, {
      artifactId: "ART-document-open-reread",
      receiptId: "AR-document-open-reread",
    });
    assert.equal(
      fixture.store.readManifest("ART-document-open-reread").created_by,
      "ACT-D03-artifact-author",
    );
    fixture.store.close();

    forgeDocumentPair(fixture);

    const reopened = openContentAddressedArtifactStore(fixture.root);
    t.after(() => {
      try {
        reopened.close();
      } catch {
        // A safe-mode store is already closed.
      }
    });
    assert.equal(reopened.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
    assert.equal(reopened.safeModeReason.code, "ARTIFACT_RECEIPT_HASH_MISMATCH");
  },
);

// The exact reach of the content-facts cache, stated as an executable fact
// rather than left to be rediscovered.
//
// A metadata-only read reuses a digest derived earlier under the premise that
// the file still looks like the one it read. Windows lets that premise be
// false, so after a warm read a same-length in-place overwrite of the payload
// is invisible to `readManifest` and the store stays ACTIVE. What the cache
// cannot hide is anything that touches the bytes: the same call on a cold
// cache rejects, and every byte-returning read rejects warm or cold.
//
// This is the boundary the design accepts in exchange for the read cost, and
// it is only defensible because the values a metadata read returns are
// re-derived from the bytes by any caller that goes on to use them. Pinning it
// here means a later change that widens the cache — or that starts letting a
// consumer treat `content_hash` from a metadata read as an integrity verdict —
// has to come past this test.
test(
  "orphan_receipt_test: a metadata-only read reuses content facts, a payload read never does",
  { skip: process.platform !== "win32" },
  (t) => {
    const bytes = Buffer.from("the reach of the content facts cache", "utf8");
    const fixture = prepareArtifact(t, bytes, {
      artifactId: "ART-facts-reach",
      receiptId: "AR-facts-reach",
    });
    const contentFile = path.join(fixture.record, "content.bin");

    // Warm the content facts through a metadata-only read.
    assert.equal(fixture.store.readManifest("ART-facts-reach").byte_size, bytes.length);

    forgeContentInPlace(contentFile);

    // Warm and metadata-only: the forgery is not seen, and the store says so
    // by staying ACTIVE rather than by claiming it checked.
    assert.equal(fixture.store.readManifest("ART-facts-reach").byte_size, bytes.length);
    assert.equal(fixture.store.enumerateArtifacts().length, 1);
    assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.ACTIVE);

    // Warm and byte-returning: rejected, because the digest is derived from the
    // buffer being returned.
    assert.throws(
      () => fixture.store.readArtifact("ART-facts-reach"),
      expectCode("ARTIFACT_HASH_MISMATCH"),
    );
    assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
  },
);

test(
  "orphan_receipt_test: a cold metadata read still rejects forged payload bytes",
  { skip: process.platform !== "win32" },
  (t) => {
    const bytes = Buffer.from("cold facts go to the bytes", "utf8");
    const fixture = prepareArtifact(t, bytes, {
      artifactId: "ART-facts-cold",
      receiptId: "AR-facts-cold",
    });

    // No ordinary read yet, so nothing populated the content facts: `open` and
    // `putArtifact` both validate from bytes and store nothing. This is the
    // negative control for the test above — same forgery, same call, opposite
    // outcome — which is what shows the cache is the cause there rather than
    // some unrelated weakness in the check.
    forgeContentInPlace(path.join(fixture.record, "content.bin"));

    assert.throws(
      () => fixture.store.readManifest("ART-facts-cold"),
      expectCode("ARTIFACT_HASH_MISMATCH"),
    );
    assert.equal(fixture.store.mode, ARTIFACT_STORE_MODE.SAFE_MODE);
  },
);
