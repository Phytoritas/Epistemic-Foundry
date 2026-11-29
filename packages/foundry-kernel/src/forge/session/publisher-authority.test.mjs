// What the two FORGE publishers must refuse.
//
// The lifecycle test (tests/node/forge-session-real-transition.test.mjs) proves
// a session can now walk IDLE -> F -> O -> E. That is the happy path, and on
// its own it would let the publishers become a way to manufacture admission:
// every check below was a real defect found by review and reproduced against
// this store before it was closed.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openContentAddressedArtifactStore } from "../../artifacts/content-addressed-artifact-store.mjs";
import { publishGateDecision } from "./gate-decision-publisher.mjs";
import { publishPhaseArtifactSet } from "./phase-artifact-set-publisher.mjs";

const ACTOR = Object.freeze({
  actor_id: "SVC-PUBLISHER-TEST",
  actor_type: "service",
  role: "operator",
});
const AT = "2026-08-30T00:00:00.000Z";
const POLICY_HASH = `sha256:${"1".repeat(64)}`;

// The publisher now requires a canonical schema validator, because an entry's
// `status` is a verdict about a document. The real one is the bundled Python
// registry, which costs a process per call; these unit tests use a stand-in
// with the same contract and the same two-way discrimination.
//
// `tests/node/forge-session-real-transition.test.mjs` is where the REAL
// validator is bound, so this stand-in cannot be the only thing the publisher
// is ever measured against.
const VALIDATION_FAILED = "DOMAIN_ARTIFACT_VALIDATION_FAILED";
const refuse = (code) => {
  const error = new Error("stand-in validator refused the document");
  error.code = code;
  throw error;
};
// A document is refused when it carries `schema_invalid`. That keeps the
// stand-in a two-way check -- it accepts and it refuses -- without every other
// test in this file having to seal a schema-complete document, which would make
// them tests of this fixture rather than of the publisher.
const standInValidator = (schemaRef, bytes) => {
  if (typeof schemaRef !== "string" || schemaRef.length === 0) refuse(VALIDATION_FAILED);
  const document = JSON.parse(Buffer.from(bytes).toString("utf8"));
  if (document?.schema_invalid === true) refuse(VALIDATION_FAILED);
  return document;
};
const ports = Object.freeze({ validateDomainArtifact: standInValidator });
const publishSet = (store, candidate, dependencies = ports) =>
  publishPhaseArtifactSet(store, candidate, dependencies);

const openStore = (t) => {
  const root = mkdtempSync(join(tmpdir(), "ef-publisher-"));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // The fixture directory is disposable.
    }
  });
  return openContentAddressedArtifactStore(root);
};

const seal = (store, artifactId, receiptId, schemaRef, body) =>
  store.putArtifact(Buffer.from(`${JSON.stringify(body)}\n`, "utf8"), {
    artifact: {
      artifactId,
      artifactType: "phase_evidence",
      confidentiality: "internal",
      createdAt: AT,
      createdBy: ACTOR.actor_id,
      encryption: { atRest: true, inTransit: true, keyRef: "local://publisher-test" },
      inputArtifactIds: [],
      license: null,
      lineageEventIds: [],
      mediaType: "application/json",
      provenanceManifestId: "PROV-publisher-test",
      retentionClass: "project",
    },
    receipt: {
      actionIntentId: null,
      createdAt: AT,
      createdBy: { actorId: ACTOR.actor_id, actorType: "service" },
      receiptId,
      schemaRef,
      validationResults: [],
    },
  });

const gateInput = (overrides) => ({
  name: "export_readiness",
  gate_version: "4.0.0",
  run_id: "RUN-PUBLISHER-TEST",
  status: "PASS",
  input_artifact_ids: ["ART-EVIDENCE"],
  policy_bundle_hash: POLICY_HASH,
  policy_version: "4.0.0",
  non_waivable: false,
  evaluator_type: "deterministic",
  actor: ACTOR,
  evaluated_at: AT,
  ...overrides,
});

// The gate only checks that `input_hash` is a well-formed digest
// (transition-admission-gate.mjs:1098). A caller-supplied one would therefore
// let a decision claim it evaluated inputs it never read.
test("publisher_authority_test: a caller cannot dictate a GateDecision input_hash", (t) => {
  const store = openStore(t);
  seal(store, "ART-EVIDENCE", "AR-ART-EVIDENCE", "schemas/insight-card.schema.json", { a: 1 });

  assert.throws(
    () => publishGateDecision(store, gateInput({ input_hash: `sha256:${"0".repeat(64)}` })),
    (error) => error.code === "GATE_DECISION_PUBLISH_INVALID",
  );

  // The computed hash must track the sealed CONTENT, not merely the artifact
  // ids. Two artifacts with the same id set but different bytes have to hash
  // differently, or the field is an identifier list wearing a digest's name
  // and a decision could be replayed against changed evidence.
  const contentHashFor = (bytesBody) => {
    const scratch = openStore(t);
    seal(scratch, "ART-EVIDENCE", "AR-ART-EVIDENCE", "schemas/insight-card.schema.json", bytesBody);
    return publishGateDecision(scratch, gateInput({})).decision.input_hash;
  };
  assert.notEqual(contentHashFor({ a: 1 }), contentHashFor({ a: 2 }));

  // It also binds WHICH artifacts were read, not only their bytes: two
  // artifacts holding identical content are still a different input set,
  // because the decision is about those artifacts' provenance.
  seal(store, "ART-COPY", "AR-ART-COPY", "schemas/insight-card.schema.json", { a: 1 });
  const original = publishGateDecision(store, gateInput({ name: "gate_original" }));
  const copy = publishGateDecision(
    store,
    gateInput({ name: "gate_copy", input_artifact_ids: ["ART-COPY"] }),
  );
  assert.notEqual(original.decision.input_hash, copy.decision.input_hash);
});

// Refusing to seal FAIL/BLOCK would delete the negative result. Admission
// rejects them on its own (transition-admission-gate.mjs:1218-1223) and
// Parliament reads them as blocking evidence.
test("publisher_authority_test: a failing gate result is recorded, not discarded", (t) => {
  const store = openStore(t);
  seal(store, "ART-EVIDENCE", "AR-ART-EVIDENCE", "schemas/insight-card.schema.json", { a: 1 });

  for (const status of ["FAIL", "BLOCK"]) {
    const published = publishGateDecision(
      store,
      gateInput({ status, name: `gate_${status.toLowerCase()}` }),
    );
    assert.equal(published.decision.status, status);
    assert.equal(published.decision.decision, status);
  }
});

// `non_waivable` is an authority fact about the gate. Defaulting it to false
// would silently make every unstated gate waivable.
test("publisher_authority_test: gate waivability must be declared", (t) => {
  const store = openStore(t);
  seal(store, "ART-EVIDENCE", "AR-ART-EVIDENCE", "schemas/insight-card.schema.json", { a: 1 });

  const { non_waivable: _omitted, ...withoutWaivability } = gateInput({});
  assert.throws(
    () => publishGateDecision(store, withoutWaivability),
    (error) => error.code === "GATE_DECISION_PUBLISH_INVALID",
  );

  assert.throws(
    () =>
      publishGateDecision(
        store,
        gateInput({
          status: "WAIVE",
          non_waivable: true,
          waiver_authority: "AUTH",
          waiver_reason: "because",
        }),
      ),
    (error) => error.code === "NON_WAIVABLE_GATE_OVERRIDE",
  );
});

// The canonical policy-evidenced conclusion, which the gate admits only at
// status PASS (transition-admission-gate.mjs:1085-1090).
test("publisher_authority_test: NOT_REQUIRED is expressible and bound to PASS", (t) => {
  const store = openStore(t);
  seal(store, "ART-EVIDENCE", "AR-ART-EVIDENCE", "schemas/insight-card.schema.json", { a: 1 });

  const published = publishGateDecision(store, gateInput({ decision: "NOT_REQUIRED" }));
  assert.equal(published.decision.decision, "NOT_REQUIRED");
  assert.equal(published.decision.status, "PASS");

  assert.throws(
    () => publishGateDecision(store, gateInput({ status: "FAIL", decision: "NOT_REQUIRED" })),
    (error) => error.code === "GATE_DECISION_PUBLISH_INVALID",
  );
  assert.throws(
    () => publishGateDecision(store, gateInput({ status: "PASS", decision: "FAIL" })),
    (error) => error.code === "GATE_DECISION_PUBLISH_INVALID",
  );
});

// D03 permits a null schema_ref (artifact-receipt.schema.json:66-70) while the
// gate requires a string (transition-admission-gate.mjs:793-798). Copying the
// null through would seal a set that no transition could ever admit.
test("publisher_authority_test: a phase artifact needs a declared schema", (t) => {
  const store = openStore(t);
  seal(store, "ART-NO-SCHEMA", "AR-ART-NO-SCHEMA", null, { a: 1 });

  assert.throws(
    () =>
      publishSet(store, {
        session_id: "SESSION-PUBLISHER-TEST",
        phase: "F",
        required_artifacts: [{ artifact_id: "ART-NO-SCHEMA", kind: "InsightCard" }],
        complete: true,
        actor: ACTOR,
        validated_at: AT,
      }),
    (error) => error.code === "PHASE_ARTIFACT_SCHEMA_UNDECLARED",
  );
});

// D03 legitimately carries independent receipts for one artifact
// (content-addressed-artifact-store.mjs:2203-2211). Picking one silently would
// decide which validation the phase rests on.
test("publisher_authority_test: an ambiguous receipt must be named, not guessed", (t) => {
  const store = openStore(t);
  const body = { a: 1 };
  seal(store, "ART-EVIDENCE", "AR-FIRST", "schemas/insight-card.schema.json", body);
  seal(store, "ART-EVIDENCE", "AR-SECOND", "schemas/insight-card.schema.json", body);

  assert.throws(
    () =>
      publishSet(store, {
        session_id: "SESSION-PUBLISHER-TEST",
        phase: "F",
        required_artifacts: [{ artifact_id: "ART-EVIDENCE", kind: "InsightCard" }],
        complete: true,
        actor: ACTOR,
        validated_at: AT,
      }),
    (error) => error.code === "PHASE_ARTIFACT_RECEIPT_AMBIGUOUS",
  );

  const named = publishSet(store, {
    session_id: "SESSION-PUBLISHER-TEST",
    phase: "F",
    required_artifacts: [
      { artifact_id: "ART-EVIDENCE", kind: "InsightCard", receipt_id: "AR-SECOND" },
    ],
    complete: true,
    actor: ACTOR,
    validated_at: AT,
  });
  assert.equal(named.phaseSet.required_artifacts[0].receipt_id, "AR-SECOND");

  assert.throws(
    () =>
      publishSet(store, {
        session_id: "SESSION-PUBLISHER-TEST",
        phase: "F",
        required_artifacts: [
          { artifact_id: "ART-EVIDENCE", kind: "InsightCard", receipt_id: "AR-NOT-REAL" },
        ],
        complete: true,
        actor: ACTOR,
        validated_at: AT,
      }),
    (error) => error.code === "PHASE_ARTIFACT_RECEIPT_UNRESOLVED",
  );
});

// The gate supports VALID optional artifacts and resolves their receipts
// (transition-admission-gate.mjs:819-835, 898-900). Discarding them would drop
// evidence the phase actually produced.
test("publisher_authority_test: optional phase artifacts survive into the set", (t) => {
  const store = openStore(t);
  seal(store, "ART-REQUIRED", "AR-ART-REQUIRED", "schemas/insight-card.schema.json", { a: 1 });
  seal(store, "ART-OPTIONAL", "AR-ART-OPTIONAL", "schemas/insight-card.schema.json", { a: 2 });

  const published = publishSet(store, {
    session_id: "SESSION-PUBLISHER-TEST",
    phase: "F",
    required_artifacts: [{ artifact_id: "ART-REQUIRED", kind: "InsightCard" }],
    optional_artifacts: [{ artifact_id: "ART-OPTIONAL", kind: "InsightCard" }],
    complete: true,
    actor: ACTOR,
    validated_at: AT,
  });

  assert.equal(published.phaseSet.optional_artifacts.length, 1);
  assert.equal(published.phaseSet.optional_artifacts[0].artifact_id, "ART-OPTIONAL");
  // The closure must cover the optional receipt too, or admission rejects it as
  // an unresolved entry.
  assert.deepEqual(published.transitionReceiptIds, [
    published.receiptId,
    "AR-ART-REQUIRED",
    "AR-ART-OPTIONAL",
  ]);
});

// `kind` is authoritative for phase E: the promotion authority checks actual
// kinds against the promotion-pack vocabulary (evolution_authority/nodes.py:
// 401-417) while the JS transition gate ignores it entirely. A free caller
// string therefore let one artifact masquerade as whichever evidence a phase
// was missing.
test("publisher_authority_test: a phase artifact kind cannot contradict its schema", async (t) => {
  const store = openStore(t);
  seal(store, "ART-CLASSIFICATION", "AR-ART-CLASSIFICATION", "schemas/epistemic-work-classification.schema.json", {
    a: 1,
  });

  assert.throws(
    () =>
      publishSet(store, {
        session_id: "SESSION-PUBLISHER-TEST",
        phase: "F",
        // The artifact is a classification; calling it an InsightCard is the
        // exact re-label that used to seal cleanly.
        required_artifacts: [{ artifact_id: "ART-CLASSIFICATION", kind: "InsightCard" }],
        complete: true,
        actor: ACTOR,
        validated_at: AT,
      }),
    (error) => error.code === "PHASE_ARTIFACT_KIND_MISMATCH",
  );

  // The truthful kind is accepted, so the check discriminates rather than
  // blocking every set.
  const published = publishSet(store, {
    session_id: "SESSION-PUBLISHER-TEST",
    phase: "F",
    required_artifacts: [
      { artifact_id: "ART-CLASSIFICATION", kind: "EpistemicWorkClassification" },
    ],
    complete: true,
    actor: ACTOR,
    validated_at: AT,
  });
  assert.equal(published.phaseSet.required_artifacts[0].kind, "EpistemicWorkClassification");

  // The projection this check relies on -- schema file name to contract title --
  // is measured against the sealed registry rather than assumed, because a
  // divergence would silently turn the check into a rubber stamp or a wall.
  const { contractByTitle } = await import("@epistemic-foundry/contracts");
  const derive = (schemaFile) =>
    schemaFile
      .slice(schemaFile.lastIndexOf("/") + 1)
      .replace(/\.schema\.json$/u, "")
      .split("-")
      .map((segment) => (segment.length === 0 ? segment : segment[0].toUpperCase() + segment.slice(1)))
      .join("");
  const disagreements = [...contractByTitle.entries()].filter(
    ([title, contract]) => derive(contract.schema_file) !== title,
  );
  assert.deepEqual(disagreements, []);
});

// Completeness is a claim about the phase, and the kernel cannot check it: the
// required-kind vocabulary lives in the schema annotation the promotion
// authority reads (evolution_authority/nodes.py:386-417). Hardcoding
// `complete: true` manufactured a verdict nobody had reached.
test("publisher_authority_test: phase completeness must be declared, not assumed", (t) => {
  const store = openStore(t);
  seal(store, "ART-EVIDENCE", "AR-ART-EVIDENCE", "schemas/insight-card.schema.json", { a: 1 });

  const base = {
    session_id: "SESSION-PUBLISHER-TEST",
    phase: "F",
    required_artifacts: [{ artifact_id: "ART-EVIDENCE", kind: "InsightCard" }],
    actor: ACTOR,
    validated_at: AT,
  };

  assert.throws(
    () => publishSet(store, base),
    (error) => error.code === "PHASE_ARTIFACT_SET_PUBLISH_INVALID",
  );

  // An incomplete phase is publishable and must name what is missing, because
  // the gate's refusal carries those kinds and that is the only record of why
  // the phase did not close.
  const incomplete = publishSet(store, {
    ...base,
    complete: false,
    missing_kinds: ["ScopeVector"],
  });
  assert.equal(incomplete.phaseSet.complete, false);
  assert.deepEqual(incomplete.phaseSet.missing_kinds, ["ScopeVector"]);

  // The two contradictory shapes are refused.
  assert.throws(
    () =>
      publishSet(store, {
        ...base,
        complete: true,
        missing_kinds: ["ScopeVector"],
      }),
    (error) => error.code === "PHASE_ARTIFACT_SET_PUBLISH_INVALID",
  );
  assert.throws(
    () => publishSet(store, { ...base, complete: false }),
    (error) => error.code === "PHASE_ARTIFACT_SET_PUBLISH_INVALID",
  );

  // A complete set still seals, so the check discriminates.
  const complete = publishSet(store, { ...base, complete: true });
  assert.equal(complete.phaseSet.complete, true);
  assert.deepEqual(complete.phaseSet.missing_kinds, []);
  // And the two are distinct artifacts: an incomplete phase must not collide
  // with the complete one it later becomes.
  assert.notEqual(complete.setId, incomplete.setId);
});

// `status` used to be the constant "VALID", which restated "a receipt
// resolves" while reading as "this document is valid". The gate trusts the word
// without rechecking the body (transition-admission-gate.mjs:888-895), so a
// schema-invalid document could carry a phase. Reproduced before the fix: a
// body of `{"nonsense":true}` under schemas/insight-card.schema.json -- 18
// required fields -- sealed as VALID.
test("publisher_authority_test: a phase artifact status is a verdict, not a constant", (t) => {
  const store = openStore(t);
  seal(store, "ART-GOOD", "AR-ART-GOOD", "schemas/insight-card.schema.json", { a: 1 });
  seal(store, "ART-BAD", "AR-ART-BAD", "schemas/insight-card.schema.json", {
    schema_invalid: true,
  });

  const base = {
    session_id: "SESSION-PUBLISHER-TEST",
    phase: "F",
    complete: true,
    actor: ACTOR,
    validated_at: AT,
  };

  // A document the validator accepts is VALID, so the check is not a wall.
  const good = publishSet(store, {
    ...base,
    required_artifacts: [{ artifact_id: "ART-GOOD", kind: "InsightCard" }],
  });
  assert.equal(good.phaseSet.required_artifacts[0].status, "VALID");

  // A document the validator refuses must not be called VALID. The gate then
  // rejects the set itself (PHASE_ARTIFACT_NOT_VALID), which is the point: the
  // record says which artifact failed instead of admitting the phase.
  const bad = publishSet(store, {
    ...base,
    required_artifacts: [{ artifact_id: "ART-BAD", kind: "InsightCard" }],
  });
  assert.equal(bad.phaseSet.required_artifacts[0].status, "INVALID");

  // The two sets are distinct artifacts, so an invalid entry cannot be
  // laundered by republishing under the identity of a valid one.
  assert.notEqual(good.setId, bad.setId);
});

// "The validator could not run" and "the document is invalid" are different
// facts. Recording an unavailable validator as INVALID would seal a verdict
// nobody reached; publishing anyway as VALID would be worse.
test("publisher_authority_test: an unavailable validator yields no verdict at all", (t) => {
  const store = openStore(t);
  seal(store, "ART-EVIDENCE", "AR-ART-EVIDENCE", "schemas/insight-card.schema.json", { a: 1 });

  const candidate = {
    session_id: "SESSION-PUBLISHER-TEST",
    phase: "F",
    required_artifacts: [{ artifact_id: "ART-EVIDENCE", kind: "InsightCard" }],
    complete: true,
    actor: ACTOR,
    validated_at: AT,
  };

  assert.throws(
    () =>
      publishSet(store, candidate, {
        validateDomainArtifact: () => {
          const error = new Error("the bundled domain artifact validator is unavailable");
          error.code = "DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE";
          throw error;
        },
      }),
    (error) => error.code === "PHASE_ARTIFACT_VALIDATION_UNAVAILABLE",
  );

  // Nor may the validator simply be omitted: a default no-op would restore the
  // constant VALID this parameter exists to remove.
  assert.throws(
    () => publishPhaseArtifactSet(store, candidate),
    (error) => error.code === "PHASE_ARTIFACT_SET_PUBLISH_INVALID",
  );
  assert.throws(
    () => publishSet(store, candidate, { validateDomainArtifact: null }),
    (error) => error.code === "PHASE_ARTIFACT_SET_PUBLISH_INVALID",
  );
});

// Phase E is the promotion-pack phase, and `complete: true` there is a claim
// about 25 named core kinds. The kernel could not see that vocabulary, so the
// claim went unchecked: a phase-E set declaring one InsightCard sealed as
// complete with `missing_kinds: []`, and only Python's promotion authority
// refused it later (evolution_authority/nodes.py:401-417).
//
// The real vocabulary is read from the shipped hash-pinned schema. This fixture
// supplies a small stand-in with the same shape; the reader itself is measured
// against the real payload in tests/node/phase-e-required-kinds.test.mjs.
const PHASE_E_KINDS = Object.freeze({
  core: Object.freeze(["EvolutionRunSpec", "InsightCard", "EffectReceipt"]),
  conditional: Object.freeze(["IndependentAttestation"]),
});

test("publisher_authority_test: a complete phase-E pack must carry every core kind", (t) => {
  const store = openStore(t);
  seal(store, "ART-INSIGHT", "AR-ART-INSIGHT", "schemas/insight-card.schema.json", { a: 1 });

  const base = {
    session_id: "SESSION-PUBLISHER-TEST",
    phase: "E",
    required_artifacts: [{ artifact_id: "ART-INSIGHT", kind: "InsightCard" }],
    actor: ACTOR,
    validated_at: AT,
  };
  const withVocabulary = {
    ...ports,
    readPhaseERequiredKinds: () => PHASE_E_KINDS,
  };

  // One of three core kinds, claiming completeness, is exactly the shape that
  // used to seal.
  assert.throws(
    () => publishSet(store, { ...base, complete: true }, withVocabulary),
    (error) => error.code === "PHASE_E_PROMOTION_PACK_INCOMPLETE",
  );

  // An INCOMPLETE phase-E set is still publishable: the record of which kinds
  // are missing is the only account of why the phase did not close.
  const incomplete = publishSet(
    store,
    { ...base, complete: false, missing_kinds: ["EvolutionRunSpec", "EffectReceipt"] },
    withVocabulary,
  );
  assert.equal(incomplete.phaseSet.complete, false);

  // A pack carrying every core kind seals, so the check discriminates rather
  // than blocking phase E outright.
  seal(store, "ART-RUNSPEC", "AR-ART-RUNSPEC", "schemas/evolution-run-spec.schema.json", { a: 2 });
  seal(store, "ART-RECEIPT", "AR-ART-RECEIPT", "schemas/effect-receipt.schema.json", { a: 3 });
  const complete = publishSet(
    store,
    {
      ...base,
      complete: true,
      required_artifacts: [
        { artifact_id: "ART-INSIGHT", kind: "InsightCard" },
        { artifact_id: "ART-RUNSPEC", kind: "EvolutionRunSpec" },
        { artifact_id: "ART-RECEIPT", kind: "EffectReceipt" },
      ],
    },
    withVocabulary,
  );
  assert.equal(complete.phaseSet.complete, true);
  assert.equal(complete.phaseSet.required_artifacts.length, 3);
});

// Which entries can carry a core kind is part of the promotion authority's
// rule, not an implementation detail of this publisher. That authority reads
// `required_artifacts` only (evolution_authority/nodes.py:401-403) and
// separately demands every required entry be VALID (lines 418-427).
//
// The kernel counted `required + optional` and ignored `status`, so it sealed
// packs that authority refuses. Measured on the same bytes: a phase-E set whose
// 25th core kind was carried only by an INVALID optional entry sealed as
// `complete: true` with `missing_kinds: []` and was refused downstream as
// "missing core kinds: ['EffectReceipt']". The transition gate does not close
// that gap either -- it checks only `complete` and `missing_kinds`
// (transition-admission-gate.mjs:859-864) and never inspects optional status --
// so the set carried a transition before anything caught it.
test("publisher_authority_test: only a VALID required entry carries a core kind", (t) => {
  const store = openStore(t);
  seal(store, "ART-INSIGHT", "AR-ART-INSIGHT", "schemas/insight-card.schema.json", { a: 1 });
  seal(store, "ART-RUNSPEC", "AR-ART-RUNSPEC", "schemas/evolution-run-spec.schema.json", { a: 2 });
  // A document the stand-in validator refuses, so its entry seals INVALID.
  seal(store, "ART-BAD-RECEIPT", "AR-ART-BAD-RECEIPT", "schemas/effect-receipt.schema.json", {
    schema_invalid: true,
  });

  const withVocabulary = { ...ports, readPhaseERequiredKinds: () => PHASE_E_KINDS };
  const base = {
    session_id: "SESSION-PUBLISHER-TEST",
    phase: "E",
    complete: true,
    actor: ACTOR,
    validated_at: AT,
  };
  const insight = { artifact_id: "ART-INSIGHT", kind: "InsightCard" };
  const runSpec = { artifact_id: "ART-RUNSPEC", kind: "EvolutionRunSpec" };

  // An optional entry is evidence the phase may cite, not evidence the
  // promotion authority counts.
  assert.throws(
    () =>
      publishSet(
        store,
        {
          ...base,
          required_artifacts: [insight, runSpec],
          optional_artifacts: [{ artifact_id: "ART-BAD-RECEIPT", kind: "EffectReceipt" }],
        },
        withVocabulary,
      ),
    (error) =>
      error.code === "PHASE_E_PROMOTION_PACK_INCOMPLETE" &&
      error.details.missingKinds.length === 1 &&
      error.details.missingKinds[0] === "EffectReceipt",
    "a core kind carried only by an optional entry is not carried",
  );

  // A required entry whose own document failed its schema is not evidence of
  // that kind either.
  assert.throws(
    () =>
      publishSet(
        store,
        {
          ...base,
          required_artifacts: [
            insight,
            runSpec,
            { artifact_id: "ART-BAD-RECEIPT", kind: "EffectReceipt" },
          ],
        },
        withVocabulary,
      ),
    (error) =>
      error.code === "PHASE_E_PROMOTION_PACK_INCOMPLETE" &&
      error.details.missingKinds[0] === "EffectReceipt",
    "an INVALID required entry does not carry its kind",
  );

  // Sealing a VALID document of the same kind as a required entry closes the
  // pack, so the rule discriminates rather than blocking phase E.
  seal(store, "ART-RECEIPT", "AR-ART-RECEIPT", "schemas/effect-receipt.schema.json", { a: 3 });
  const published = publishSet(
    store,
    {
      ...base,
      required_artifacts: [
        insight,
        runSpec,
        { artifact_id: "ART-RECEIPT", kind: "EffectReceipt" },
      ],
      // An INVALID optional entry stays publishable: refusing to seal it would
      // delete the record that the phase cited a document that failed.
      optional_artifacts: [{ artifact_id: "ART-BAD-RECEIPT", kind: "EffectReceipt" }],
    },
    withVocabulary,
  );
  assert.equal(published.phaseSet.complete, true);
  assert.equal(published.phaseSet.optional_artifacts[0].status, "INVALID");
});

// The check must not weaken the phases that were already working, and an
// unreadable vocabulary is not permission to skip it.
test("publisher_authority_test: phase-E kinds are required only of phase E", (t) => {
  const store = openStore(t);
  seal(store, "ART-INSIGHT", "AR-ART-INSIGHT", "schemas/insight-card.schema.json", { a: 1 });

  const base = {
    session_id: "SESSION-PUBLISHER-TEST",
    required_artifacts: [{ artifact_id: "ART-INSIGHT", kind: "InsightCard" }],
    complete: true,
    actor: ACTOR,
    validated_at: AT,
  };

  // F and O carry no promotion-pack vocabulary, so one artifact is a complete
  // phase there and the reader must not even be consulted.
  for (const phase of ["F", "O"]) {
    const published = publishSet(
      store,
      { ...base, phase },
      {
        ...ports,
        readPhaseERequiredKinds: () => {
          throw new Error(`the vocabulary must not be read for phase ${phase}`);
        },
      },
    );
    assert.equal(published.phaseSet.complete, true);
  }

  // A vocabulary that cannot be read yields no verdict, never a free pass.
  assert.throws(
    () =>
      publishSet(
        store,
        { ...base, phase: "E" },
        { ...ports, readPhaseERequiredKinds: () => null },
      ),
    (error) => error.code === "PHASE_E_REQUIRED_KINDS_UNAVAILABLE",
  );

  // A misconfigured port is a wiring mistake, not a silent skip.
  assert.throws(
    () =>
      publishSet(
        store,
        { ...base, phase: "E" },
        { ...ports, readPhaseERequiredKinds: "not a function" },
      ),
    (error) => error.code === "PHASE_ARTIFACT_SET_PUBLISH_INVALID",
  );
});

// The set may not name evidence D03 does not hold.
test("publisher_authority_test: a set cannot attest to unsealed evidence", (t) => {
  const store = openStore(t);

  assert.throws(
    () =>
      publishSet(store, {
        session_id: "SESSION-PUBLISHER-TEST",
        phase: "F",
        required_artifacts: [{ artifact_id: "ART-GHOST", kind: "InsightCard" }],
        complete: true,
        actor: ACTOR,
        validated_at: AT,
      }),
    (error) => error.code === "PHASE_ARTIFACT_NOT_SEALED",
  );

  // IDLE has no current phase, so a set for it could never be admitted
  // (transition-admission-gate.mjs:908-916).
  seal(store, "ART-EVIDENCE", "AR-ART-EVIDENCE", "schemas/insight-card.schema.json", { a: 1 });
  assert.throws(
    () =>
      publishSet(store, {
        session_id: "SESSION-PUBLISHER-TEST",
        phase: "IDLE",
        required_artifacts: [{ artifact_id: "ART-EVIDENCE", kind: "InsightCard" }],
        complete: true,
        actor: ACTOR,
        validated_at: AT,
      }),
    (error) => error.code === "PHASE_ARTIFACT_SET_PUBLISH_INVALID",
  );
});

// Admission retains an optional receipt only when its entry is VALID
// (transition-admission-gate.mjs:1404-1406), then refuses any supplied receipt
// outside that used closure as UNUSED_TRANSITION_RECEIPT (lines 1418-1423).
test("publisher_authority_test: the transition receipt closure excludes INVALID optional entries", (t) => {
  const store = openStore(t);
  seal(store, "ART-REQUIRED", "AR-ART-REQUIRED", "schemas/insight-card.schema.json", { a: 1 });
  seal(store, "ART-OPT-GOOD", "AR-ART-OPT-GOOD", "schemas/insight-card.schema.json", { a: 2 });
  seal(store, "ART-OPT-BAD", "AR-ART-OPT-BAD", "schemas/insight-card.schema.json", {
    schema_invalid: true,
  });

  const published = publishSet(store, {
    session_id: "SESSION-PUBLISHER-TEST",
    phase: "F",
    required_artifacts: [{ artifact_id: "ART-REQUIRED", kind: "InsightCard" }],
    optional_artifacts: [
      { artifact_id: "ART-OPT-GOOD", kind: "InsightCard" },
      { artifact_id: "ART-OPT-BAD", kind: "InsightCard" },
    ],
    complete: true,
    actor: ACTOR,
    validated_at: AT,
  });

  assert.equal(published.phaseSet.optional_artifacts[0].status, "VALID");
  assert.equal(published.phaseSet.optional_artifacts[1].status, "INVALID");
  assert.equal(published.transitionReceiptIds.length, 3);
  assert.equal(published.transitionReceiptIds.includes(published.receiptId), true);
  assert.equal(published.transitionReceiptIds.includes("AR-ART-REQUIRED"), true);
  assert.equal(published.transitionReceiptIds.includes("AR-ART-OPT-GOOD"), true);
  assert.equal(published.transitionReceiptIds.includes("AR-ART-OPT-BAD"), false);
});

// Phase E uses a promotion-pack SLOT vocabulary. Some slots are aggregates or
// role-qualified collections, so their names intentionally do not equal the
// concrete schema carried by any one receipt. Read that vocabulary from the
// canonical schema so these tests cannot drift from the promotion authority.
const { readFileSync: readPublisherFixtureFileSync } = await import("node:fs");
const phaseArtifactSetSchema = JSON.parse(
  readPublisherFixtureFileSync(
    new URL("../../../../../schemas/phase-artifact-set.schema.json", import.meta.url),
    "utf8",
  ),
);
const phaseEPromotionPack = phaseArtifactSetSchema["x-phase-e-promotion-pack"];
const PHASE_E_SCHEMA_KINDS = Object.freeze({
  core: Object.freeze([...phaseEPromotionPack.core_required_kinds]),
  conditional: Object.freeze(
    Object.values(phaseEPromotionPack.conditional_required_kinds).flat(),
  ),
});
const phaseESchemaPorts = Object.freeze({
  ...ports,
  readPhaseERequiredKinds: () => PHASE_E_SCHEMA_KINDS,
});

test("publisher_authority_test: phase E admits an aggregate promotion-pack slot carried by a concrete schema", (t) => {
  const store = openStore(t);
  seal(store, "ART-EVIDENCE", "AR-ART-EVIDENCE", "schemas/insight-card.schema.json", { a: 1 });
  const gate = publishGateDecision(store, gateInput({ name: "phase_e_aggregate_slot" }));

  const published = publishSet(
    store,
    {
      session_id: "SESSION-PUBLISHER-TEST",
      phase: "E",
      required_artifacts: [
        { artifact_id: gate.gateId, kind: "GateDecisionsG00ThroughG10" },
      ],
      complete: false,
      missing_kinds: PHASE_E_SCHEMA_KINDS.core.filter(
        (kind) => kind !== "GateDecisionsG00ThroughG10",
      ),
      actor: ACTOR,
      validated_at: AT,
    },
    phaseESchemaPorts,
  );

  const gateReceipt = store
    .enumerateReceipts()
    .find((receipt) => receipt.receipt_id === gate.receiptId);
  assert.equal(gateReceipt.schema_ref, "schemas/gate-decision.schema.json");
  assert.equal(published.phaseSet.required_artifacts[0].kind, "GateDecisionsG00ThroughG10");
  assert.equal(published.phaseSet.required_artifacts[0].receipt_id, gate.receiptId);
});

test("publisher_authority_test: a complete 25-kind phase-E pack seals with full receipt closure", (t) => {
  const store = openStore(t);
  assert.equal(PHASE_E_SCHEMA_KINDS.core.length, 25);

  const receiptIds = PHASE_E_SCHEMA_KINDS.core.map((kind, index) => {
    const artifactId = `ART-PHASE-E-${index}`;
    const receiptId = `AR-PHASE-E-${index}`;
    seal(store, artifactId, receiptId, "schemas/gate-decision.schema.json", { kind });
    return receiptId;
  });
  const requiredArtifacts = PHASE_E_SCHEMA_KINDS.core.map((kind, index) => ({
    artifact_id: `ART-PHASE-E-${index}`,
    kind,
  }));

  const published = publishSet(
    store,
    {
      session_id: "SESSION-PUBLISHER-TEST",
      phase: "E",
      required_artifacts: requiredArtifacts,
      complete: true,
      missing_kinds: [],
      actor: ACTOR,
      validated_at: AT,
    },
    phaseESchemaPorts,
  );

  assert.equal(published.phaseSet.complete, true);
  assert.equal(published.phaseSet.required_artifacts.length, 25);
  assert.equal(published.transitionReceiptIds.length, 26);
  assert.deepEqual(published.transitionReceiptIds, [published.receiptId, ...receiptIds]);
});

test("publisher_authority_test: phase E refuses an invented promotion-pack kind", (t) => {
  const store = openStore(t);
  seal(store, "ART-INVENTED", "AR-ART-INVENTED", "schemas/gate-decision.schema.json", { a: 1 });

  assert.throws(
    () =>
      publishSet(
        store,
        {
          session_id: "SESSION-PUBLISHER-TEST",
          phase: "E",
          required_artifacts: [{ artifact_id: "ART-INVENTED", kind: "TotallyMadeUpKind" }],
          complete: false,
          missing_kinds: [...PHASE_E_SCHEMA_KINDS.core],
          actor: ACTOR,
          validated_at: AT,
        },
        phaseESchemaPorts,
      ),
    (error) => error.code === "PHASE_ARTIFACT_KIND_UNDECLARED",
  );
});

test("publisher_authority_test: phase F retains schema-derived kind validation", (t) => {
  const store = openStore(t);
  seal(store, "ART-F-GATE", "AR-ART-F-GATE", "schemas/gate-decision.schema.json", { a: 1 });

  assert.throws(
    () =>
      publishSet(store, {
        session_id: "SESSION-PUBLISHER-TEST",
        phase: "F",
        required_artifacts: [
          { artifact_id: "ART-F-GATE", kind: "GateDecisionsG00ThroughG10" },
        ],
        complete: true,
        actor: ACTOR,
        validated_at: AT,
      }),
    (error) => error.code === "PHASE_ARTIFACT_KIND_MISMATCH",
  );
});

test("publisher_authority_test: phase E refuses publication when its vocabulary is unreadable", (t) => {
  const store = openStore(t);
  seal(store, "ART-E-GATE", "AR-ART-E-GATE", "schemas/gate-decision.schema.json", { a: 1 });

  assert.throws(
    () =>
      publishSet(
        store,
        {
          session_id: "SESSION-PUBLISHER-TEST",
          phase: "E",
          required_artifacts: [{ artifact_id: "ART-E-GATE", kind: "GateDecision" }],
          complete: false,
          missing_kinds: ["EffectReceipt"],
          actor: ACTOR,
          validated_at: AT,
        },
        { ...ports, readPhaseERequiredKinds: () => null },
      ),
    (error) => error.code === "PHASE_E_REQUIRED_KINDS_UNAVAILABLE",
  );
});
