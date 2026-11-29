// Publish a PhaseArtifactSet into D03 so a real session can leave a phase.
//
// Every non-IDLE transition requires exactly one current-phase
// PhaseArtifactSet receipt (transition-admission-gate.mjs:928-944). The seal
// itself already existed as a pure function (forge-fsm.mjs:1108-1112), and the
// F03/F04 fixtures registered the result into D03 themselves
// (gate-test-support.mjs:156-162). Production had no such registration, so a
// session that reached F could not reach O: the gate raised
// PHASE_ARTIFACT_SET_REQUIRED, the lease commit wrapped it, and the caller saw
// only an UNKNOWN EffectReceipt.
//
// This is the missing production half, written against the gate's contract
// rather than the fixtures':
//
//   - `phase` must equal the transition's `from_phase`, and `session_id` the
//     session being transitioned (gate lines 848-858).
//   - `required_artifacts` must be non-empty, every entry VALID, and every
//     entry must resolve to a receipt whose artifact id, content hash, and
//     schema ref match (gate lines 819-821, 865-897).
//   - `complete` must be true with no `missing_kinds` (gate lines 859-864).
//   - `set_hash` covers every field except itself (gate lines 841-847).
//
// Each entry is resolved against the live store rather than trusted from the
// caller: a set that names a content hash D03 does not hold would seal a claim
// about evidence that does not exist, and the gate would reject it later with
// a mismatch the caller cannot diagnose. Resolving here fails at the point the
// mistake was made.
import {
  OBJECT_FREEZE,
  canonicalJson,
  detached,
  hashBytes,
  hashJson,
  readDataProperty,
  requireDenseArray,
  requirePlainRecord,
  requireString,
  requireTimestamp,
} from "./canonical-json.mjs";

const PHASE_ARTIFACT_SET_SCHEMA_REF = "schemas/phase-artifact-set.schema.json";
const PHASE_ARTIFACT_SET_PROVENANCE_ID = "PROV-F02-phase-artifact-set";
const PHASE_ARTIFACT_SET_ENCRYPTION_KEY_REF = "local://f02-phase-artifact-set";
const CODE = "PHASE_ARTIFACT_SET_PUBLISH_INVALID";
const FORGE_PHASES = OBJECT_FREEZE(new Set(["I", "F", "O", "R", "G", "E"]));
const ACTOR_TYPES = OBJECT_FREEZE(new Set(["human", "agent", "service"]));
const ENTRY_KEYS = OBJECT_FREEZE(["artifact_id", "kind", "receipt_id"]);
// The one error code that means the validator reached a verdict about the
// document. Anything else -- a missing interpreter, a registry that could not
// answer, a child that died -- is a statement about the validator, never about
// the artifact, so it must not be recorded as INVALID.
const DOCUMENT_REFUSED_CODE = "DOMAIN_ARTIFACT_VALIDATION_FAILED";
// The one entry status that means the document was judged and accepted. The
// promotion authority uses the same word, read from the schema's own enum
// (evolution_authority/nodes.py:115-137).
const VALID_STATUS = "VALID";

export class PhaseArtifactSetPublishError extends Error {
  constructor(code, message, details = undefined, options = undefined) {
    super(message, options);
    this.name = "PhaseArtifactSetPublishError";
    this.code = code;
    if (details !== undefined) this.details = detached(details);
  }
}

const fail = (code, message, details, options) => {
  throw new PhaseArtifactSetPublishError(code, message, details, options);
};

const dependencyMethod = (dependency, method, label) => {
  if (typeof dependency?.[method] !== "function") {
    fail(CODE, `${label} must expose ${method}()`);
  }
};

// An optional port: absent means the check does not run, present-but-not-a-
// function is a wiring mistake and says so rather than being ignored.
const optionalPort = (ports, key) => {
  if (!Object.hasOwn(ports, key)) return null;
  const port = readDataProperty(ports, key);
  if (port === null || port === undefined) return null;
  if (typeof port !== "function") {
    fail(CODE, `dependencies.${key} must be a function when supplied`);
  }
  return port;
};

// `kind` is authoritative for phase E: Python's `build_promotion_pack` checks
// the actual kinds against the promotion-pack vocabulary declared in
// schemas/phase-artifact-set.schema.json
// (evolution_authority/nodes.py:401-417). The JS transition gate does not
// check it at all (transition-admission-gate.mjs:786-800), so a caller string
// used to flow straight into a sealed set. Measured: a classification artifact
// re-labelled `TotallyMadeUpKind` sealed cleanly here and was only refused
// later, by the promotion authority, as an undeclared required kind.
//
// The vocabulary is not restated here. It is derived from the schema the
// receipt already declares, so the kind a set claims must be the artifact D03
// actually holds. `<name>.schema.json` -> `NameInPascalCase` is the same
// mapping the contract registry uses between `schema_file` and `title`.
//
// That derivation is the right check for phases I through G, where a `kind` is
// a name for the document itself. It is the wrong check for phase E, where the
// promotion-pack vocabulary names SLOTS rather than schemas: 14 of the 25 core
// kinds are aggregate or role-qualified names -- `GateDecisionsG00ThroughG10`,
// `ParliamentBlindBriefs`, `ArtifactReceipts`,
// `RequestPromotionActionIntent` -- that no `schemas/*.schema.json` projects
// to. Measured: a GateDecision sealed by `publishGateDecision` and declared
// under the vocabulary's own `GateDecisionsG00ThroughG10` was refused here with
// `schemaKind: GateDecision`, so the required kind could not be carried by the
// artifact that exists to carry it and no phase-E pack could ever be completed.
//
// So phase E is checked against the vocabulary the promotion authority actually
// enforces (evolution_authority/nodes.py:401-417): a required kind must be a
// declared core or conditional kind. That still refuses the invented string the
// derivation was introduced to catch, because an invented kind is not in the
// vocabulary either.
const kindFromSchemaRef = (schemaRef) => {
  const fileName = schemaRef.slice(schemaRef.lastIndexOf("/") + 1);
  if (!fileName.endsWith(".schema.json")) return null;
  const stem = fileName.slice(0, -".schema.json".length);
  if (stem.length === 0) return null;
  return stem
    .split("-")
    .map((segment) =>
      segment.length === 0 ? segment : segment[0].toUpperCase() + segment.slice(1),
    )
    .join("");
};

// The set claims a content hash and a schema ref for each entry. Both come
// from D03, never from the caller, so the set cannot describe evidence that
// was never sealed or misattribute a schema to it.
const resolveEntry = (
  artifactStore,
  validateDomainArtifact,
  candidate,
  label,
  promotionPackKinds,
) => {
  const entry = requirePlainRecord(candidate, label, {
    allowedKeys: ENTRY_KEYS,
    requiredKeys: ["artifact_id", "kind"],
    code: CODE,
  });
  const artifactId = requireString(
    readDataProperty(entry, "artifact_id"),
    `${label}.artifact_id`,
    { min: 3, max: 128, code: CODE },
  );
  const kind = requireString(readDataProperty(entry, "kind"), `${label}.kind`, {
    min: 1,
    code: CODE,
  });

  let manifest;
  try {
    manifest = artifactStore.readManifest(artifactId);
  } catch (error) {
    const causeCode = error?.code ?? error?.name ?? "unknown";
    if (causeCode === "ARTIFACT_NOT_FOUND") {
      fail(
        "PHASE_ARTIFACT_NOT_SEALED",
        "a phase artifact named by the set does not exist in D03",
        { artifactId },
      );
    }
    fail(
      "PHASE_ARTIFACT_UNAVAILABLE",
      "a phase artifact named by the set could not be resolved through D03",
      { artifactId, causeCode },
      { cause: error },
    );
  }

  // D03 legitimately carries more than one independent receipt per artifact
  // (content-addressed-artifact-store.mjs:2203-2211), so the caller names
  // which one this set attests to. Only when exactly one exists is it
  // unambiguous enough to select automatically; otherwise choosing here would
  // silently decide which validation the phase rests on.
  const receipts = artifactStore
    .enumerateReceipts()
    .filter((receipt) => receipt.artifact_id === artifactId);
  const namedReceiptId = Object.hasOwn(entry, "receipt_id")
    ? requireString(readDataProperty(entry, "receipt_id"), `${label}.receipt_id`, {
        min: 3,
        max: 128,
        code: CODE,
      })
    : null;
  let receipt;
  if (namedReceiptId === null) {
    if (receipts.length !== 1) {
      fail(
        "PHASE_ARTIFACT_RECEIPT_AMBIGUOUS",
        "name the receipt this phase artifact attests to; D03 holds more than one",
        { artifactId, receiptCount: receipts.length },
      );
    }
    receipt = receipts[0];
  } else {
    receipt = receipts.find((candidateReceipt) => candidateReceipt.receipt_id === namedReceiptId);
    if (receipt === undefined) {
      fail(
        "PHASE_ARTIFACT_RECEIPT_UNRESOLVED",
        "the named receipt does not resolve this phase artifact",
        { artifactId, receiptId: namedReceiptId },
      );
    }
  }

  // The gate requires a string schema_ref on every entry
  // (transition-admission-gate.mjs:793-798), while D03 permits a null one
  // (artifact-receipt.schema.json:66-70). Copying a null through would seal a
  // set that no transition could ever admit, and the caller would only find
  // out at admission.
  if (typeof receipt.schema_ref !== "string" || receipt.schema_ref.length === 0) {
    fail(
      "PHASE_ARTIFACT_SCHEMA_UNDECLARED",
      "a phase artifact needs a receipt that declares its schema",
      { artifactId, receiptId: receipt.receipt_id },
    );
  }

  if (promotionPackKinds === null) {
    // Phases I through G: a `kind` names the document, so the schema the
    // receipt sealed decides it. A schema whose file name does not project a
    // kind is left to the caller's declaration rather than guessed at.
    const derivedKind = kindFromSchemaRef(receipt.schema_ref);
    if (derivedKind !== null && derivedKind !== kind) {
      fail(
        "PHASE_ARTIFACT_KIND_MISMATCH",
        "the declared phase artifact kind contradicts the schema its receipt names",
        {
          artifactId,
          receiptId: receipt.receipt_id,
          declaredKind: kind,
          schemaKind: derivedKind,
        },
      );
    }
  } else if (!promotionPackKinds.has(kind)) {
    // Phase E: a `kind` names a promotion-pack slot, and the vocabulary is the
    // authority on which slots exist. This is the same set
    // `build_promotion_pack` rejects against as "undeclared required kinds"
    // (evolution_authority/nodes.py:408-417), so an invented kind is still
    // refused -- here, where it was declared, instead of far downstream.
    fail(
      "PHASE_ARTIFACT_KIND_UNDECLARED",
      "a phase-E artifact kind must be a declared promotion-pack kind",
      { artifactId, receiptId: receipt.receipt_id, declaredKind: kind },
    );
  }

  // `status` was previously the constant "VALID", which made it a restatement
  // of "a receipt resolves" rather than a claim about the document. Measured
  // against this store: a body of `{"nonsense":true}` sealed under
  // schemas/insight-card.schema.json -- a schema requiring 18 fields -- was
  // published as VALID, and the gate accepts that word without rechecking it
  // (transition-admission-gate.mjs:888-895), so an InsightCard-invalid document
  // could carry a phase.
  //
  // The verdict now comes from the canonical schema the sealed receipt itself
  // names, over the exact bytes D03 holds.
  const resolved = artifactStore.resolveReceipt(receipt.receipt_id);
  let status;
  try {
    validateDomainArtifact(receipt.schema_ref, Buffer.from(resolved.bytes));
    status = VALID_STATUS;
  } catch (error) {
    const causeCode = error?.code ?? error?.name ?? "unknown";
    // "The validator could not run" and "the document is invalid" are
    // different facts, and only the second is fixed by changing bytes.
    // Recording an unavailable validator as INVALID would seal a verdict
    // nobody reached.
    if (causeCode !== DOCUMENT_REFUSED_CODE) {
      fail(
        "PHASE_ARTIFACT_VALIDATION_UNAVAILABLE",
        "no verdict was reached about a phase artifact; the canonical validator could not run",
        { artifactId, schemaRef: receipt.schema_ref, causeCode },
        { cause: error },
      );
    }
    status = "INVALID";
  }

  return {
    artifact_id: artifactId,
    kind,
    schema_ref: receipt.schema_ref,
    content_hash: manifest.content_hash,
    receipt_id: receipt.receipt_id,
    status,
  };
};

/**
 * Seal and register the current-phase PhaseArtifactSet for one session.
 *
 * Returns the set, its artifact and receipt ids, and the receipt ids a
 * transition request must carry: the set's own receipt plus one per required
 * artifact, because the gate demands the full closure and rejects anything
 * outside it (transition-admission-gate.mjs:1400-1425).
 *
 * `validateDomainArtifact(schemaRef, bytes)` is required, not optional. Every
 * entry's `status` is a verdict about a document, and the kernel cannot reach
 * one on its own: the canonical Draft 2020-12 registry lives in the bundled
 * Python runtime. Defaulting it to a no-op would silently restore the constant
 * VALID this parameter exists to remove, so its absence is a refusal to
 * publish rather than a publish without checking.
 */
export const publishPhaseArtifactSet = (artifactStore, candidate, dependencies = undefined) => {
  dependencyMethod(artifactStore, "putArtifact", "artifactStore");
  dependencyMethod(artifactStore, "readManifest", "artifactStore");
  dependencyMethod(artifactStore, "enumerateReceipts", "artifactStore");
  dependencyMethod(artifactStore, "resolveReceipt", "artifactStore");

  const ports = requirePlainRecord(dependencies ?? {}, "dependencies", {
    allowedKeys: ["validateDomainArtifact", "readPhaseERequiredKinds"],
    requiredKeys: ["validateDomainArtifact"],
    code: CODE,
  });
  const validateDomainArtifact = readDataProperty(ports, "validateDomainArtifact");
  if (typeof validateDomainArtifact !== "function") {
    fail(
      CODE,
      "dependencies.validateDomainArtifact must be the canonical schema validator; a phase artifact status cannot be asserted without one",
    );
  }

  const input = requirePlainRecord(candidate, "phase artifact set", {
    allowedKeys: [
      "session_id",
      "phase",
      "required_artifacts",
      "optional_artifacts",
      "complete",
      "missing_kinds",
      "actor",
      "validated_at",
    ],
    requiredKeys: [
      "session_id",
      "phase",
      "required_artifacts",
      "complete",
      "actor",
      "validated_at",
    ],
    code: CODE,
  });

  const sessionId = requireString(readDataProperty(input, "session_id"), "session_id", {
    min: 3,
    max: 128,
    code: CODE,
  });
  const phase = requireString(readDataProperty(input, "phase"), "phase", { code: CODE });
  if (!FORGE_PHASES.has(phase)) {
    // IDLE is excluded deliberately: the gate refuses a PhaseArtifactSet on an
    // IDLE transition (transition-admission-gate.mjs:908-916), so publishing
    // one would only produce an artifact that can never be admitted.
    fail(CODE, "phase must be a canonical non-IDLE FORGE phase", { phase });
  }
  const validatedAt = requireTimestamp(
    readDataProperty(input, "validated_at"),
    "validated_at",
    CODE,
  );

  const actor = requirePlainRecord(readDataProperty(input, "actor"), "actor", {
    allowedKeys: ["actor_id", "actor_type", "role"],
    requiredKeys: ["actor_id", "actor_type"],
    code: CODE,
  });
  const actorId = requireString(readDataProperty(actor, "actor_id"), "actor.actor_id", {
    min: 3,
    max: 128,
    code: CODE,
  });
  const actorType = requireString(readDataProperty(actor, "actor_type"), "actor.actor_type", {
    code: CODE,
  });
  if (!ACTOR_TYPES.has(actorType)) fail(CODE, "actor.actor_type is not canonical", { actorType });

  const requested = requireDenseArray(
    readDataProperty(input, "required_artifacts"),
    "required_artifacts",
    CODE,
  );
  if (requested.length === 0) {
    fail(CODE, "required_artifacts must name at least one phase artifact");
  }

  const requestedOptional = Object.hasOwn(input, "optional_artifacts")
    ? requireDenseArray(readDataProperty(input, "optional_artifacts"), "optional_artifacts", CODE)
    : [];

  // Phase E entries are checked against the promotion-pack vocabulary, so it
  // has to be in hand before any entry is judged. When the port is absent the
  // publisher keeps its previous behaviour and falls back to the schema
  // derivation; when the port is present but cannot answer, that is "no verdict
  // reached" and not "any kind is allowed".
  let promotionPackKinds = null;
  let promotionPackCore = null;
  const readPhaseERequiredKinds = optionalPort(ports, "readPhaseERequiredKinds");
  if (phase === "E" && readPhaseERequiredKinds !== null) {
    const vocabulary = readPhaseERequiredKinds();
    if (vocabulary === null) {
      fail(
        "PHASE_E_REQUIRED_KINDS_UNAVAILABLE",
        "no verdict was reached about phase-E artifact kinds; the promotion-pack vocabulary could not be read",
      );
    }
    const core = requireDenseArray(vocabulary.core, "core required kinds", CODE);
    // `conditional` is optional in the port's shape, and a conditional kind is
    // a declared kind whether or not its rule applies to this pack.
    const conditional = Array.isArray(vocabulary.conditional) ? vocabulary.conditional : [];
    promotionPackCore = core;
    promotionPackKinds = new Set([...core, ...conditional]);
  }

  const required = requested.map((entry, index) =>
    resolveEntry(
      artifactStore,
      validateDomainArtifact,
      entry,
      `required_artifacts[${index}]`,
      promotionPackKinds,
    ),
  );
  const optionalArtifacts = requestedOptional.map((entry, index) =>
    resolveEntry(
      artifactStore,
      validateDomainArtifact,
      entry,
      `optional_artifacts[${index}]`,
      promotionPackKinds,
    ),
  );
  const seenArtifactIds = new Set();
  const seenReceiptIds = new Set();
  for (const entry of [...required, ...optionalArtifacts]) {
    if (seenArtifactIds.has(entry.artifact_id) || seenReceiptIds.has(entry.receipt_id)) {
      fail(CODE, "phase artifact and receipt IDs must be unique within the set", {
        artifactId: entry.artifact_id,
      });
    }
    seenArtifactIds.add(entry.artifact_id);
    seenReceiptIds.add(entry.receipt_id);
  }

  // Completeness is a claim about the phase, and this publisher cannot check
  // it: the required-kind vocabulary lives in
  // `x-phase-e-promotion-pack` (schemas/phase-artifact-set.schema.json:7-42)
  // and is read by the promotion authority
  // (evolution_authority/nodes.py:386-417), not by the kernel. Asserting
  // `complete: true` here therefore manufactured a verdict nobody had reached.
  //
  // So the caller declares it. An incomplete set is publishable, and names the
  // kinds it is missing: the gate refuses to admit one
  // (transition-admission-gate.mjs:859-864) with those kinds in the failure,
  // which is an actionable record of why a phase did not close. Refusing to
  // seal it would delete that record the way refusing FAIL/BLOCK deleted a
  // failing gate result.
  const complete = readDataProperty(input, "complete");
  if (typeof complete !== "boolean") {
    fail(CODE, "complete must be declared; this publisher cannot judge a phase for the caller");
  }
  const missingKinds = requireDenseArray(
    Object.hasOwn(input, "missing_kinds") ? readDataProperty(input, "missing_kinds") : [],
    "missing_kinds",
    CODE,
  ).map((entry, index) =>
    requireString(entry, `missing_kinds[${index}]`, { min: 1, code: CODE }),
  );
  if (new Set(missingKinds).size !== missingKinds.length) {
    fail(CODE, "missing_kinds entries must be unique");
  }
  if (complete === true && missingKinds.length !== 0) {
    fail(CODE, "a complete phase cannot also be missing kinds", { missingKinds });
  }
  if (complete === false && missingKinds.length === 0) {
    // "Incomplete, and I will not say what is missing" is the shape that makes
    // an unclosable phase undiagnosable.
    fail(CODE, "an incomplete phase must name the kinds it is missing");
  }

  // Phase E is the promotion-pack phase, and `complete: true` there is a claim
  // about 25 named core kinds plus conditional ones. The kernel could not see
  // that vocabulary, so the claim went unchecked. Measured: a phase-E set
  // declaring one InsightCard sealed as complete with `missing_kinds: []`, and
  // only the Python promotion authority refused it later
  // (evolution_authority/nodes.py:401-417) -- far from where the mistake was
  // made, and after the set had already carried a transition.
  //
  // The vocabulary is read from the shipped, hash-pinned canonical schema, not
  // restated here, so it cannot drift from what that authority enforces.
  //
  // Which entries count is part of that authority's rule, not a detail. It
  // reads `required_artifacts` only (evolution_authority/nodes.py:401-403) and
  // separately demands every required entry be VALID (lines 418-427). Counting
  // `required + optional` and ignoring `status` here therefore sealed packs it
  // refuses. Measured through this publisher and that authority on the same
  // bytes: a phase-E set whose 25th core kind (`EffectReceipt`) was carried
  // only by an INVALID optional entry sealed as `complete: true` with
  // `missing_kinds: []`, carried a transition -- the gate checks only
  // `complete` and `missing_kinds` (transition-admission-gate.mjs:859-864) and
  // never inspects optional status -- and was then refused downstream as
  // "missing core kinds: ['EffectReceipt']", far from where the mistake was
  // made.
  //
  // The vocabulary read above is reused rather than re-read: two reads could
  // disagree, and then the kinds admitted per entry would not be the kinds
  // completeness was measured against.
  if (phase === "E" && complete === true && promotionPackCore !== null) {
    // A kind is carried only by a required entry whose document was judged
    // VALID. An optional entry is evidence the phase may cite but not
    // evidence the promotion authority counts, and an INVALID entry is a
    // document that failed its own schema.
    const declared = new Set(
      required
        .filter((entry) => entry.status === VALID_STATUS)
        .map((entry) => entry.kind),
    );
    const absent = promotionPackCore.filter((kind) => !declared.has(kind));
    if (absent.length !== 0) {
      fail(
        "PHASE_E_PROMOTION_PACK_INCOMPLETE",
        "a complete phase-E promotion pack must carry every core required kind",
        { missingKinds: absent },
      );
    }
  }

  const body = {
    session_id: sessionId,
    phase,
    required_artifacts: required,
    optional_artifacts: optionalArtifacts,
    complete,
    missing_kinds: missingKinds,
    validated_at: validatedAt,
  };
  // The id is derived from the semantic content so republishing the same
  // evidence for the same phase is idempotent rather than accumulating
  // competing sets, which the gate would then refuse as ambiguous
  // (transition-admission-gate.mjs:933-939).
  const identity = hashJson(body);
  const setId = `PAS-F02-${identity.slice("sha256:".length, "sha256:".length + 32)}`;
  const semantic = { set_id: setId, ...body };
  const phaseSet = { ...semantic, set_hash: hashJson(semantic) };

  const bytes = Buffer.from(canonicalJson(phaseSet), "utf8");
  const contentHash = hashBytes(bytes);
  const receiptId = `AR-${setId}`;

  artifactStore.putArtifact(bytes, {
    artifact: {
      artifactId: setId,
      artifactType: "phase_artifact_set",
      confidentiality: "internal",
      createdAt: validatedAt,
      createdBy: actorId,
      encryption: {
        atRest: true,
        inTransit: true,
        keyRef: PHASE_ARTIFACT_SET_ENCRYPTION_KEY_REF,
      },
      inputArtifactIds: [...required, ...optionalArtifacts].map((entry) => entry.artifact_id),
      license: null,
      lineageEventIds: [],
      mediaType: "application/json",
      provenanceManifestId: PHASE_ARTIFACT_SET_PROVENANCE_ID,
      retentionClass: "project",
    },
    receipt: {
      actionIntentId: null,
      createdAt: validatedAt,
      createdBy: { actorId, actorType },
      receiptId,
      schemaRef: PHASE_ARTIFACT_SET_SCHEMA_REF,
      validationResults: [],
    },
  });

  return detached({
    setId,
    receiptId,
    contentHash,
    phaseSet,
    // Exactly the closure the gate requires, in a stable order: the set's own
    // receipt, every required entry, and every VALID optional entry, all of
    // which admission resolves (transition-admission-gate.mjs:1400-1407).
    //
    // The optional filter is load-bearing, not cosmetic. Admission retains an
    // optional receipt only at status VALID (gate lines 1404-1406) and then
    // refuses every supplied receipt outside that used closure as
    // UNUSED_TRANSITION_RECEIPT (lines 1418-1423). Returning an INVALID
    // optional receipt therefore handed the caller a closure the gate rejects.
    // Measured: a phase-F set with one INVALID optional entry produced a
    // three-receipt closure, and the F -> O transition that used it verbatim
    // ended UNKNOWN with reconciliation_required, leaving the session at F.
    transitionReceiptIds: [
      receiptId,
      ...required.map((entry) => entry.receipt_id),
      ...optionalArtifacts
        .filter((entry) => entry.status === VALID_STATUS)
        .map((entry) => entry.receipt_id),
    ],
  });
};
