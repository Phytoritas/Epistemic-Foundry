// D03 receipts name a schema in either of two canonical forms, and the domain
// validator only understood one of them.
//
// `publishGateDecision` writes `schemas/gate-decision.schema.json`
// (gate-decision-publisher.mjs:390) and `publishPhaseArtifactSet` writes
// `schemas/phase-artifact-set.schema.json` (phase-artifact-set-publisher.mjs:41),
// while the classifier writes the absolute `$id`
// (epistemic-work-classifier.mjs:17). `validateBundledDomainArtifact` accepted
// only the absolute form, so the exact `schema_ref` those two production
// publishers record was refused.
//
// The phase-artifact publisher derives an entry's `status` from that verdict,
// so the refusal did not surface as a validator error. It sealed
// `status: "INVALID"` for a schema-valid GateDecision, and the transition gate
// reads that word without rechecking it
// (transition-admission-gate.mjs:888-895). Measured before the fix, through
// the real publisher and the real bundled validator: a GateDecision the
// validator accepts under its absolute `$id` was sealed INVALID under the
// relative ref its own publisher had written -- which is every phase-E
// promotion pack, since `GateDecisionsG00ThroughG10` is a core required kind.
//
// These tests pin the equivalence and, just as importantly, that widening it
// did not widen what a ref may name: the relative form is a single
// `schemas/<kebab-name>.schema.json` segment, never a traversal, a nested
// path, or a different case.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { openContentAddressedArtifactStore } from "../../packages/foundry-kernel/src/artifacts/content-addressed-artifact-store.mjs";
import { publishGateDecision } from "../../packages/foundry-kernel/src/forge/session/gate-decision-publisher.mjs";
import { publishPhaseArtifactSet } from "../../packages/foundry-kernel/src/forge/session/phase-artifact-set-publisher.mjs";
import {
  validateBundledDomainArtifact,
  validateBundledDomainArtifacts,
} from "../../plugins/epistemic-foundry/src/python-runtime.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");
const ACTOR = Object.freeze({
  actor_id: "SVC-SCHEMA-REF-FORM",
  actor_type: "service",
  role: "operator",
});
const AT = "2026-08-30T00:00:00.000Z";
const REFUSED = "DOMAIN_ARTIFACT_VALIDATION_FAILED";

const openStore = (t) => {
  const root = mkdtempSync(join(tmpdir(), "ef-schema-ref-form-"));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // The fixture directory is disposable.
    }
  });
  return openContentAddressedArtifactStore(root);
};

const verdict = (schemaRef, bytes) => {
  try {
    validateBundledDomainArtifact(schemaRef, bytes);
    return "VALID";
  } catch (error) {
    return error?.code ?? error?.name ?? "unknown";
  }
};

// The two forms are the same reference, so a document's verdict cannot depend
// on which one a receipt happens to carry. This is measured on a real canonical
// document rather than a stub, because the point is that the schema registry
// resolves both names to the same schema.
test("schema_ref_form_test: both canonical forms of one ref reach the same verdict", () => {
  const valid = readFileSync(join(ROOT, "examples", "sample_insight.json"));
  const nonsense = Buffer.from('{"nonsense":true}\n', "utf8");

  assert.equal(verdict("schemas/insight-card.schema.json", valid), "VALID");
  assert.equal(
    verdict("https://epistemic-foundry.local/schemas/insight-card.schema.json", valid),
    "VALID",
  );

  // Accepting the relative form must not stop it from judging content: if it
  // did, the widening would have replaced a wrong verdict with no verdict.
  assert.equal(verdict("schemas/insight-card.schema.json", nonsense), REFUSED);
  assert.equal(
    verdict("https://epistemic-foundry.local/schemas/insight-card.schema.json", nonsense),
    REFUSED,
  );
});

test("schema_ref_form_test: batch validation preserves per-artifact schema verdicts", () => {
  const valid = readFileSync(join(ROOT, "examples", "sample_insight.json"));
  const entries = [
    { bytes: valid, schemaRef: "schemas/insight-card.schema.json" },
    {
      bytes: valid,
      schemaRef: "https://epistemic-foundry.local/schemas/insight-card.schema.json",
    },
  ];

  assert.equal(validateBundledDomainArtifacts(entries), 2);
  assert.throws(
    () => validateBundledDomainArtifacts([
      ...entries,
      {
        bytes: Buffer.from('{"nonsense":true}\n', "utf8"),
        schemaRef: "schemas/insight-card.schema.json",
      },
    ]),
    (error) => error?.code === REFUSED,
  );
});

// A ref is a name the bundled registry looks up, and the pattern is the only
// thing standing between a caller-supplied string and that lookup. Every one of
// these would have been refused before the relative form was accepted, so they
// are exactly what a too-permissive widening would let through.
//
// Measured: Python does not open a path here. `document()` reads a
// pre-verified in-memory map keyed by `schemas/<name>.schema.json`
// (registry.py:472-481), so `../etc/passwd` cannot reach a file -- it comes
// back as SCHEMA_NOT_FOUND, exactly like `does-not-exist`. The cost of letting
// it through is therefore misclassification rather than disclosure: a nonsense
// ref maps to ARTIFACT_SCHEMA_UNAVAILABLE (python-runtime.mjs:191), which this
// surface reports as DOMAIN_ARTIFACT_VALIDATOR_UNAVAILABLE -- "the validator
// could not run". The phase publisher treats that as no verdict at all and
// refuses to seal (phase-artifact-set-publisher.mjs:239-246), so a caller
// typo would be reported as a broken install. Refusing the name here keeps it
// a statement about the ref.
test("schema_ref_form_test: the relative form names one schema and nothing else", () => {
  const valid = readFileSync(join(ROOT, "examples", "sample_insight.json"));
  for (const ref of [
    // Traversal, in both forms.
    "schemas/../etc/passwd.schema.json",
    "https://epistemic-foundry.local/schemas/../etc/passwd.schema.json",
    // A nested path: the relative form is one segment under schemas/.
    "schemas/nested/insight-card.schema.json",
    // Absolute filesystem and UNC paths.
    "schemas/C:/Windows/win.ini.schema.json",
    "//server/share/insight-card.schema.json",
    // Wrong case, and a missing prefix.
    "Schemas/insight-card.schema.json",
    "schemas/Insight-Card.schema.json",
    "insight-card.schema.json",
    // A name that is not kebab-case, and an empty stem.
    "schemas/insight_card.schema.json",
    "schemas/.schema.json",
    // A trailing NUL, which a path API might truncate.
    "schemas/insight-card.schema.json\u0000",
  ]) {
    assert.equal(
      verdict(ref, valid),
      REFUSED,
      `${JSON.stringify(ref)} must not resolve to a schema`,
    );
  }

  // A non-string ref is not a name at all.
  for (const ref of [null, undefined, 42, {}, ["schemas/insight-card.schema.json"]]) {
    assert.equal(verdict(ref, valid), REFUSED);
  }
});

// The production path, end to end: the publisher writes the relative ref, and
// the phase-artifact publisher must reach VALID about it. Driving the real
// GateDecision publisher rather than sealing a hand-made receipt is the point,
// because the defect was that production's own choice of form was the refused
// one.
test("schema_ref_form_test: a published GateDecision seals as VALID, not INVALID", (t) => {
  const store = openStore(t);
  store.putArtifact(Buffer.from('{"evidence":true}\n', "utf8"), {
    artifact: {
      artifactId: "ART-SCHEMA-REF-EVIDENCE",
      artifactType: "phase_evidence",
      confidentiality: "internal",
      createdAt: AT,
      createdBy: ACTOR.actor_id,
      encryption: { atRest: true, inTransit: true, keyRef: "local://schema-ref-form" },
      inputArtifactIds: [],
      license: null,
      lineageEventIds: [],
      mediaType: "application/json",
      provenanceManifestId: "PROV-schema-ref-form",
      retentionClass: "project",
    },
    receipt: {
      actionIntentId: null,
      createdAt: AT,
      createdBy: { actorId: ACTOR.actor_id, actorType: "service" },
      receiptId: "AR-ART-SCHEMA-REF-EVIDENCE",
      schemaRef: null,
      validationResults: [],
    },
  });

  const published = publishGateDecision(store, {
    name: "export_readiness",
    gate_version: "4.0.0",
    run_id: "RUN-SCHEMA-REF-FORM",
    status: "PASS",
    input_artifact_ids: ["ART-SCHEMA-REF-EVIDENCE"],
    policy_bundle_hash: `sha256:${"1".repeat(64)}`,
    policy_version: "4.0.0",
    non_waivable: false,
    evaluator_type: "deterministic",
    actor: ACTOR,
    evaluated_at: AT,
  });

  // Production's own form, asserted rather than assumed: if the publisher ever
  // switches to the absolute `$id`, this test would otherwise keep passing
  // while no longer covering the case it was written for.
  const receipt = store.readReceipt(published.receiptId);
  assert.equal(receipt.schema_ref, "schemas/gate-decision.schema.json");

  const set = publishPhaseArtifactSet(
    store,
    {
      session_id: "SESSION-SCHEMA-REF-FORM",
      phase: "G",
      required_artifacts: [{ artifact_id: published.gateId, kind: "GateDecision" }],
      complete: true,
      actor: ACTOR,
      validated_at: AT,
    },
    { validateDomainArtifact: validateBundledDomainArtifact },
  );

  const entry = set.phaseSet.required_artifacts[0];
  assert.equal(entry.schema_ref, "schemas/gate-decision.schema.json");
  assert.equal(
    entry.status,
    "VALID",
    "a GateDecision sealed by its own publisher must not be sealed INVALID",
  );
});
