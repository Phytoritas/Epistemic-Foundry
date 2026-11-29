// A session record is written before its payload and event are published. When
// that publication fails, the caller is correctly told the effect is UNKNOWN
// and reconciliation is required — but every read surface then reported the
// session as NOT_FOUND, which is the one answer an unresolved effect must never
// receive. "It exists and did not finish" was indistinguishable from "it was
// never created".
//
// The measurement that found this drove the real SQLite runtime with D03 writes
// failing for the session payload only. This test pins the resulting contract
// at the two layers that own it.
//
// A second measurement, on a real published TRANSITION whose D03 write failed,
// found the mirror-image defect: the session kept its previous published
// projection alongside the unfinished pending pointer, so it read back as a
// clean READY session at its stale revision. "Published" is a property of an
// operation, not of a session, and the pending pointer is what decides whether
// the last one finished.
import assert from "node:assert/strict";
import test from "node:test";

import { createStoreReadModel } from "../../plugins/epistemic-foundry/src/store-read-model.mjs";

const WORKSPACE_ID = "paper-curation";
const SESSION_ID = "SESSION-PENDING-PUBLICATION";

const publishedProjection = {
  state: { session_id: SESSION_ID, workspace_id: WORKSPACE_ID, phase: "INTAKE" },
};

const modelFor = (sessionPort) =>
  createStoreReadModel({
    workspaceId: WORKSPACE_ID,
    artifactStore: null,
    sessionPort,
    validateDomainArtifact: () => ({}),
  });

test("a session whose publication did not finish is not reported as absent", () => {
  const model = modelFor({
    readSession() {
      return null;
    },
    readSessionPublicationState() {
      return {
        status: "PENDING_PUBLICATION",
        published: null,
        pending: { operation_id: "FOP-F04-probe", outbox_id: "OUTBOX-F04-probe" },
      };
    },
  });

  const result = model.fetch("read_session", WORKSPACE_ID, { session_id: SESSION_ID });

  assert.equal(result.state, "DEGRADED");
  assert.equal(result.found, false);
  assert.equal(result.data, null);
  assert.match(result.reason, /did not complete/u);
  // The handler converts EMPTY_CONFIRMED into NOT_FOUND, so the state itself is
  // what keeps an unresolved effect from being reported as a confirmed absence.
  assert.notEqual(result.state, "EMPTY_CONFIRMED");
});

test("a genuinely absent session stays an absence, not a degraded read", () => {
  const model = modelFor({
    readSession() {
      return null;
    },
    readSessionPublicationState() {
      return { status: "ABSENT", published: null, pending: null };
    },
  });

  const result = model.fetch("read_session", WORKSPACE_ID, { session_id: SESSION_ID });

  assert.equal(result.state, "EMPTY_CONFIRMED");
  assert.equal(result.found, false);
  assert.equal(result.reason, null);
});

test("a published session still reads READY", () => {
  const model = modelFor({
    readSession() {
      return publishedProjection;
    },
    readSessionPublicationState() {
      return { status: "PUBLISHED", published: publishedProjection, pending: null };
    },
  });

  const result = model.fetch("read_session", WORKSPACE_ID, { session_id: SESSION_ID });

  assert.equal(result.state, "READY");
  assert.equal(result.data.session_id, SESSION_ID);
});

// The measured shape of a transition whose publication did not finish: an
// older published projection AND a pending pointer. Reading the projection
// alone reported a stale revision as current, with no sign that an effect was
// still unresolved.
test("a published session with an unfinished operation is not reported as clean", () => {
  const model = modelFor({
    readSession() {
      return publishedProjection;
    },
    readSessionPublicationState() {
      return {
        status: "PENDING_PUBLICATION",
        published: publishedProjection,
        pending: {
          operation_id: "FOP-F04-transition",
          outbox_id: "OUTBOX-F04-transition",
        },
      };
    },
  });

  const result = model.fetch("read_session", WORKSPACE_ID, { session_id: SESSION_ID });

  assert.equal(result.state, "DEGRADED");
  assert.equal(result.data, null);
  assert.match(result.reason, /did not complete/u);
});

// `attachTerminal` clears the pending pointer for a CONFLICTED outcome too, so
// a record with neither field is a session whose only operation ended without
// publishing. That is not the same as a session still in flight, and it is not
// an absence either.
test("a session whose only operation ended unpublished is neither pending nor absent", () => {
  const model = modelFor({
    readSession() {
      return null;
    },
    readSessionPublicationState() {
      return { status: "UNPUBLISHED_TERMINAL", published: null, pending: null };
    },
  });

  const result = model.fetch("read_session", WORKSPACE_ID, { session_id: SESSION_ID });

  assert.equal(result.state, "DEGRADED");
  assert.match(result.reason, /was ever published/u);
  assert.notEqual(result.state, "EMPTY_CONFIRMED");
});

// A status this read model does not recognise means the runtime contract moved.
// Rounding it to "absent" is how the original defect was introduced. `fetch`
// converts an integrity failure into UNAVAILABLE, which is the honest answer:
// the read could not be resolved, as opposed to resolving to "nothing here".
test("an unrecognised publication status is a contract failure, not an absence", () => {
  const model = modelFor({
    readSession() {
      return null;
    },
    readSessionPublicationState() {
      return { status: "SOMETHING_NEW", published: null, pending: null };
    },
  });

  const result = model.fetch("read_session", WORKSPACE_ID, { session_id: SESSION_ID });

  assert.equal(result.state, "UNAVAILABLE");
  assert.notEqual(result.state, "EMPTY_CONFIRMED");
});

// A port that cannot answer the question must not have its silence read as
// "absent". It falls back to the previous behaviour rather than inventing a
// pending state it never observed.
test("a session port without publication state keeps the prior contract", () => {
  const model = modelFor({
    readSession() {
      return null;
    },
  });

  const result = model.fetch("read_session", WORKSPACE_ID, { session_id: SESSION_ID });

  assert.equal(result.state, "EMPTY_CONFIRMED");
});
