"""Workflow node entrypoints binding evolution promotion to bounded helpers.

Every deterministic, policy, or human-gate node of the canonical
``evolution_promotion`` workflow resolves here, and every entrypoint delegates
to the bounded authority helpers in :mod:`epistemic_foundry.governance.promotion`
or validates a sealed artifact fail-closed.  No entrypoint mutates an
evaluator, holdout, policy, or prior revision, and none can be reached by a
candidate, model, prompt, or backend identity (EF4-I41).

The three commit-phase nodes live in :mod:`.promotion` and :mod:`.reconciliation`
because they orchestrate a Kernel lease-protected transaction through an
injected port.  They are re-exported here so ``resolve_node_executor`` still
resolves every canonical node from one table, with exactly one implementation
per node.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from datetime import datetime
from typing import Any, Final

from ...claim_forge.evidence import build_evidence_node
from ...claim_forge.grounding import (
    GroundingFailure,
    build_source_span,
    verify_span_text,
)
from ...contracts import ContractViolation
from ...contracts.registry import default_registry
from ...contracts.validation import validate_artifact
from ...domain.hashing import (
    canonical_json,
    hash_excluding,
    is_schema_digest,
    sha256_hex,
)
from ...domain.vocabularies import WireToken
from ...evolution_chamber.genome import GenomeIncomplete, require_evolvable
from ...evolution_chamber.reconciliation import (
    ReconciliationFailed,
    reconcile_candidates,
    require_reconciled,
)
from ...evidence_parliament.adjudication import recommendation_is_binding
from ...memory.v4_l05 import EvolutionMemoryError, LineageMemory
from ...reasoning.v4_r06 import CrossoverSafetyRefused, scope_scalar_fields
from ...red_queen_lab.challenges import (
    ADVERSE_OUTCOMES,
    ChallengeContractViolation,
    build_red_queen_round,
    partition_adverse_outcomes,
    refutation_stands,
    survived_challenges,
    unresolved_matches,
)
from ...release.integrity import SourceAccessDenied, build_source_integrity_report
from ...retrieval.search_state import (
    LaneCoverageFailure,
    missing_lanes,
    require_lane_coverage,
)
from ...retrieval.v4_o05 import (
    ADVERSARIAL_LANE_POSITIONS,
    EXTERNAL_LANE_POSITION,
    canonical_lane_order,
    coverage_state,
)
from ...retrieval.v4_o06 import (
    COMPLETION_PASS_POSITION,
    SearchIntegrityRefused,
    certificate_earns_novelty,
    completion_state_vocabulary,
    require_certificate_identity,
)
from ...validation.v4_v05 import cascade_pass_status
from ...validation_bay import (
    CascadeViolation,
    aggregate_cascade_status,
    build_cascade_plan,
)
from ...statistics.search_record import (
    SearchStatisticsIncomplete,
    build_search_statistics_record,
    search_permits_promotion,
)
from ...verifier_firewall.firewall import (
    CANDIDATE_GENERATING_ROLES,
    EvaluatorDrift,
    FirewallRefusal,
    VerifierFirewall,
)
from ..promotion import (
    CANONICAL_GATE_IDS,
)
from ..dependency import corrected_support
from .approval import verify_approval_independence
from .attestation import verify_attestor_independence
from .cas import require_receipt_resolution_port
from .promotion import (
    acquire_promotion_commit_lease,
    commit_promotion_atomically,
)
from .reconciliation import reconcile_commit_receipts
from .registry import (
    EvolutionAuthorityError,
    resolve_references,
    schema_enum_token,
)


#: The waiver status no promotion gate may carry.  It is read back from the
#: canonical GateDecision vocabulary rather than restated here (EF4-I22).
_WAIVED_GATE_STATUS: Final = schema_enum_token("gate-decision", "status", "WAIVE")
#: G02 accepts a positive claim only when both GateDecision fields say PASS.
_PASSING_GATE_STATUS: Final = schema_enum_token("gate-decision", "status", "PASS")
_PASSING_GATE_DECISION: Final = schema_enum_token("gate-decision", "decision", "PASS")
#: A sealed evaluator earns a positive G02 verdict only after qualification.
_QUALIFIED_EVALUATOR_STATUS: Final = schema_enum_token(
    "evaluator-qualification-report", "qualification_status", "QUALIFIED"
)
#: G12 accepts only the canonical passing attestation status.
_PASSING_ATTESTATION_STATUS: Final = schema_enum_token(
    "attestation", "overall_status", "PASS"
)
#: G13 accepts only the canonical positive approval decision.
_APPROVED_RECORD_DECISION: Final = schema_enum_token(
    "approval-record", "decision", "APPROVE"
)


def _phase_e_promotion_pack_contract() -> tuple[
    tuple[str, ...], frozenset[str], str, str
]:
    """Read core/conditional kind, phase, and status rules from the schema."""

    document = default_registry().document("phase-artifact-set")
    annotation = document.get("x-phase-e-promotion-pack")
    if not isinstance(annotation, Mapping):
        raise EvolutionAuthorityError(
            "PROMOTION_PACK_INVALID",
            "phase-artifact-set lacks x-phase-e-promotion-pack",
        )
    core = annotation.get("core_required_kinds")
    conditional = annotation.get("conditional_required_kinds")
    if (
        not isinstance(core, list)
        or not core
        or any(not isinstance(kind, str) or not kind for kind in core)
        or len(core) != len(set(core))
        or not isinstance(conditional, Mapping)
    ):
        raise EvolutionAuthorityError(
            "PROMOTION_PACK_INVALID",
            "phase-E promotion-pack kind annotation is malformed",
        )
    conditional_kinds: list[str] = []
    for rule_name, kinds in conditional.items():
        if (
            not isinstance(rule_name, str)
            or not rule_name
            or not isinstance(kinds, list)
            or not kinds
            or any(not isinstance(kind, str) or not kind for kind in kinds)
            or len(kinds) != len(set(kinds))
        ):
            raise EvolutionAuthorityError(
                "PROMOTION_PACK_INVALID",
                "phase-E conditional required-kind annotation is malformed",
            )
        conditional_kinds.extend(kinds)
    declared_kinds = (*core, *conditional_kinds)
    if len(declared_kinds) != len(set(declared_kinds)):
        raise EvolutionAuthorityError(
            "PROMOTION_PACK_INVALID",
            "phase-E required kinds are not unique across annotation rules",
        )

    properties = document.get("properties")
    required_artifacts = (
        properties.get("required_artifacts")
        if isinstance(properties, Mapping)
        else None
    )
    items = (
        required_artifacts.get("items")
        if isinstance(required_artifacts, Mapping)
        else None
    )
    item_properties = items.get("properties") if isinstance(items, Mapping) else None
    status = (
        item_properties.get("status")
        if isinstance(item_properties, Mapping)
        else None
    )
    statuses = status.get("enum") if isinstance(status, Mapping) else None
    phases = (
        properties.get("phase", {}).get("enum")
        if isinstance(properties, Mapping)
        and isinstance(properties.get("phase"), Mapping)
        else None
    )
    if (
        not isinstance(statuses, list)
        or "VALID" not in statuses
        or not isinstance(phases, list)
        or "E" not in phases
    ):
        raise EvolutionAuthorityError(
            "PROMOTION_PACK_INVALID",
            "phase-E promotion-pack phase/status vocabulary is malformed",
        )
    return tuple(core), frozenset(conditional_kinds), "E", "VALID"


def _payload(value: Mapping[str, Any], key: str) -> Any:
    if key not in value:
        raise EvolutionAuthorityError(
            "NODE_INPUT_INVALID", f"sealed node payload lacks {key}"
        )
    return value[key]


def _context_or_spec_gap(
    payload: Mapping[str, Any], key: str, *, gate_id: str
) -> Any:
    """Require security context only where no node payload contract ratifies it."""

    if key not in payload:
        raise EvolutionAuthorityError(
            "SPEC_GAP",
            f"{gate_id} cannot be accepted until the node input contract "
            f"ratifies {key}",
        )
    return payload[key]


def _require_gate_decision(gate_id: str, payload: Mapping[str, Any]) -> dict[str, Any]:
    """Validate and return the sealed GateDecision this node must emit."""

    decision = _payload(payload, "gate_decision")
    if not isinstance(decision, Mapping):
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", "gate_decision must be an object"
        )
    record = dict(decision)
    try:
        validate_artifact("gate-decision", record)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id}: {error}"
        ) from error
    if record.get("name") != gate_id:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID",
            f"node is bound to {gate_id}, not {record.get('name')!r}",
        )
    if record.get("decision_hash") != hash_excluding(record, "decision_hash"):
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} decision_hash mismatch"
        )
    for field in ("input_hash", "policy_version"):
        if not record.get(field):
            raise EvolutionAuthorityError(
                "GATE_DECISION_INVALID", f"{gate_id} lacks {field}"
            )
    if not record.get("evidence_ids"):
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} must cite resolving evidence IDs"
        )
    if record.get("status") == _WAIVED_GATE_STATUS:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} cannot be waived"
        )
    return record


def _stage_class_token(token: str) -> str:
    """Resolve one ValidationCascadePlan stage class from the canonical schema.

    ``schema_enum_token`` reads a top-level property enum, but this vocabulary is
    nested inside the ``stages`` array items, so the lookup walks to it here
    rather than restating the token or widening that helper's contract.  The
    lookup is by value, so a reordered or renamed vocabulary fails closed.
    """

    document = default_registry().document("validation-cascade-plan")
    stages = document.get("properties", {}).get("stages", {})
    items = stages.get("items") if isinstance(stages, Mapping) else None
    properties = items.get("properties") if isinstance(items, Mapping) else None
    stage_class = (
        properties.get("stage_class") if isinstance(properties, Mapping) else None
    )
    values = stage_class.get("enum") if isinstance(stage_class, Mapping) else None
    if not isinstance(values, list) or token not in values:
        raise EvolutionAuthorityError(
            "VOCABULARY_DRIFT",
            f"validation-cascade-plan stages.stage_class no longer declares "
            f"{token!r}",
        )
    return token


def gate_g01_policy_authority(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Verify policy authority against receipt-bound candidate authorship.

    PolicyBundle, RunSpec, and CapabilityLease each carry a semantic self-hash,
    so each proves its own integrity.

    The bundle's ``non_waivable_gate_ids`` is checked against the canonical gate
    set rather than accepted as declared.  A bundle that quietly omits a gate from
    that list is how a non-waivable gate becomes waivable, and the omission would
    otherwise be invisible until the gate it removed was the one that mattered.

    A lease is only authority while it is unrevoked and bound to this bundle's
    policy hash.  A revoked lease presenting a valid signature is the case worth
    refusing explicitly, since everything about it looks well-formed.

    Candidate authorship comes from the existing phase-E artifact contract, not
    a caller-authored identity list.  The CandidateGenome and CandidateLineage
    entries each name one exact ArtifactReceipt, whose sealed ``created_by``
    identity is checked through the canonical independence helper.
    """

    gate_id = CANONICAL_GATE_IDS[1]
    gate = _require_gate_decision(gate_id, payload)
    if gate.get("non_waivable") is not True:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} must be non-waivable"
        )

    def sealed_document(
        key: str, kind: str, hash_field: str, code: str
    ) -> dict[str, Any]:
        raw_document = payload.get(key)
        if not isinstance(raw_document, Mapping):
            raise EvolutionAuthorityError(
                "POLICY_AUTHORITY_INCOMPLETE", f"{key} must be a sealed object"
            )
        document = dict(raw_document)
        try:
            validate_artifact(kind, document)
        except ContractViolation as error:
            raise EvolutionAuthorityError(
                code, f"{key} does not satisfy the canonical {kind} schema"
            ) from error
        if document.get(hash_field) != hash_excluding(document, hash_field):
            raise EvolutionAuthorityError(
                code, f"{key} does not re-derive its own {hash_field}"
            )
        return document

    policy_bundle = sealed_document(
        "policy_bundle", "policy-bundle", "bundle_hash", "POLICY_BUNDLE_INVALID"
    )
    run_spec = sealed_document("run_spec", "run-spec", "run_hash", "RUN_SPEC_INVALID")
    capability_lease = sealed_document(
        "capability_lease",
        "capability-lease",
        "lease_hash",
        "CAPABILITY_LEASE_INVALID",
    )

    if str(gate["policy_bundle_hash"]) != str(policy_bundle["bundle_hash"]):
        raise EvolutionAuthorityError(
            "POLICY_BUNDLE_MISBOUND",
            "the GateDecision cites a different PolicyBundle than the one supplied",
        )
    if str(run_spec["policy_bundle_id"]) != str(policy_bundle["policy_bundle_id"]):
        raise EvolutionAuthorityError(
            "POLICY_BUNDLE_MISBOUND",
            "the RunSpec was sealed against a different PolicyBundle",
        )
    if str(gate["policy_version"]) != str(policy_bundle["version"]):
        raise EvolutionAuthorityError(
            "POLICY_BUNDLE_MISBOUND",
            "the GateDecision policy_version does not match the sealed "
            f"PolicyBundle version {policy_bundle['version']!r}",
        )
    if str(gate["run_id"]) != str(run_spec["run_id"]):
        raise EvolutionAuthorityError(
            "RUN_SPEC_MISBOUND",
            "the RunSpec records a different run than the GateDecision",
        )

    # A bundle that drops a gate from this list makes that gate waivable. The
    # canonical set is the authority; the bundle's declaration is a claim about it.
    declared_non_waivable = frozenset(
        str(value) for value in policy_bundle["non_waivable_gate_ids"]
    )
    unregistered = sorted(declared_non_waivable - frozenset(CANONICAL_GATE_IDS))
    if unregistered:
        raise EvolutionAuthorityError(
            "POLICY_BUNDLE_GATE_SET_INVALID",
            "the PolicyBundle names gates that are not canonical promotion "
            f"gates: {unregistered}",
        )
    missing_non_waivable = sorted(
        frozenset(CANONICAL_GATE_IDS) - declared_non_waivable
    )
    if missing_non_waivable:
        raise EvolutionAuthorityError(
            "POLICY_BUNDLE_GATE_SET_INCOMPLETE",
            "the PolicyBundle omits canonical promotion gates from its "
            f"non-waivable set, which would make them waivable: "
            f"{missing_non_waivable}",
        )

    if capability_lease["revoked"] is not False:
        raise EvolutionAuthorityError(
            "CAPABILITY_LEASE_REVOKED",
            "a revoked CapabilityLease is not authority, however well-formed; "
            f"revocation_reason={capability_lease['revocation_reason']!r}",
        )
    if str(capability_lease["policy_hash"]) != str(policy_bundle["bundle_hash"]):
        raise EvolutionAuthorityError(
            "CAPABILITY_LEASE_MISBOUND",
            "the CapabilityLease was issued against a different policy than the "
            "sealed PolicyBundle",
        )

    # A lease may not carry capabilities the run never declared. Widening at lease
    # issuance is how a run acquires authority its own spec does not grant.
    declared_capabilities = frozenset(
        str(value) for value in run_spec["allowed_capabilities"]
    )
    escalated = sorted(
        frozenset(str(value) for value in capability_lease["capabilities"])
        - declared_capabilities
    )
    if escalated:
        raise EvolutionAuthorityError(
            "CAPABILITY_LEASE_ESCALATED",
            "the CapabilityLease grants capabilities the RunSpec does not allow: "
            f"{escalated}",
        )

    core_kinds, _, phase_e, valid_status = _phase_e_promotion_pack_contract()
    authoring_kinds = tuple(
        kind
        for kind in core_kinds
        if kind in {"CandidateGenome", "CandidateLineage"}
    )
    if len(authoring_kinds) != 2:
        raise EvolutionAuthorityError(
            "VOCABULARY_DRIFT",
            "the phase-E contract no longer declares both candidate authorship "
            "artifacts",
        )

    phase_artifact_set = sealed_document(
        "phase_artifact_set",
        "phase-artifact-set",
        "set_hash",
        "PHASE_ARTIFACT_SET_INVALID",
    )
    if (
        phase_artifact_set["phase"] != phase_e
        or phase_artifact_set["complete"] is not True
        or phase_artifact_set["missing_kinds"]
    ):
        raise EvolutionAuthorityError(
            "PHASE_ARTIFACT_SET_INVALID",
            "policy authorship requires a complete phase-E artifact set",
        )
    if phase_artifact_set["set_id"] not in tuple(run_spec["input_artifact_ids"]):
        raise EvolutionAuthorityError(
            "POLICY_AUTHORSHIP_UNRESOLVED",
            "the RunSpec does not bind the phase-E set that carries candidate "
            "authorship",
        )

    authoring_entries: list[dict[str, Any]] = []
    for kind in authoring_kinds:
        matches = [
            dict(entry)
            for entry in phase_artifact_set["required_artifacts"]
            if entry["kind"] == kind
        ]
        if len(matches) != 1 or matches[0]["status"] != valid_status:
            raise EvolutionAuthorityError(
                "POLICY_AUTHORSHIP_UNRESOLVED",
                f"phase E must carry exactly one VALID {kind} entry",
            )
        authoring_entries.append(matches[0])

    raw_receipts = payload.get("artifact_receipts")
    if (
        not isinstance(raw_receipts, Sequence)
        or isinstance(raw_receipts, (str, bytes, bytearray))
        or not raw_receipts
    ):
        raise EvolutionAuthorityError(
            "POLICY_AUTHORITY_INCOMPLETE",
            "artifact_receipts must be a non-empty sequence of sealed objects",
        )
    artifact_receipts = [
        _validated_artifact_receipt(raw_receipt)
        for raw_receipt in raw_receipts
    ]
    receipt_ids = [str(receipt["receipt_id"]) for receipt in artifact_receipts]
    if len(set(receipt_ids)) != len(receipt_ids):
        raise EvolutionAuthorityError(
            "ARTIFACT_RECEIPT_INVALID",
            "artifact_receipts must carry unique receipt_id values",
        )
    receipts_by_id = {
        str(receipt["receipt_id"]): receipt for receipt in artifact_receipts
    }

    author_ids: set[str] = set()
    authoring_receipt_ids: list[str] = []
    for entry in authoring_entries:
        receipt_id = str(entry["receipt_id"])
        receipt = receipts_by_id.get(receipt_id)
        if receipt is None:
            raise EvolutionAuthorityError(
                "POLICY_AUTHORSHIP_UNRESOLVED",
                f"phase-E authoring receipt {receipt_id!r} is not supplied",
            )
        try:
            _require_exact_receipt_binding(receipt, entry)
        except EvolutionAuthorityError as error:
            raise EvolutionAuthorityError(
                "POLICY_AUTHORSHIP_UNRESOLVED",
                f"phase-E authoring receipt {receipt_id!r} is misbound",
            ) from error
        if receipt["schema_ref"] != entry["schema_ref"]:
            raise EvolutionAuthorityError(
                "POLICY_AUTHORSHIP_UNRESOLVED",
                f"phase-E authoring receipt {receipt_id!r} names a different schema",
            )
        author_ids.add(str(receipt["created_by"]["actor_id"]))
        authoring_receipt_ids.append(receipt_id)

    verify_approval_independence(
        str(policy_bundle["approved_by"]), tuple(sorted(author_ids))
    )

    cited_ids = frozenset(gate.get("evidence_ids", ()))
    required_citations = (
        str(policy_bundle["policy_bundle_id"]),
        str(capability_lease["lease_id"]),
        str(phase_artifact_set["set_id"]),
        *authoring_receipt_ids,
    )
    uncited = sorted(
        evidence_id
        for evidence_id in required_citations
        if evidence_id not in cited_ids
    )
    if uncited:
        raise EvolutionAuthorityError(
            "POLICY_AUTHORITY_EVIDENCE_UNCITED",
            "the G01 GateDecision must cite the validated PolicyBundle, "
            "CapabilityLease, phase-E set, and authoring receipts: "
            f"{uncited}",
        )

    if (
        gate["status"] == _PASSING_GATE_STATUS
        and gate["decision"] != _PASSING_GATE_DECISION
    ):
        raise EvolutionAuthorityError(
            "POLICY_AUTHORITY_PASS_UNSUPPORTED",
            "the G01 GateDecision claims PASS but its canonical decision does not",
        )

    return gate


def gate_g02_evaluator_holdout_firewall(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Accept G02 only when sealed evidence independently earns the verdict.

    The manifest carries no hidden partition body: it contains opaque handles,
    hashes, and access policy only.  Its ACL hash binds the effective principal
    allowlist to the firewall's exact candidate-generating-role denylist, so the
    role denial is checked for every allowlisted principal without introducing a
    parallel identity contract.
    """

    gate_id = CANONICAL_GATE_IDS[2]
    gate = _require_gate_decision(gate_id, payload)
    if gate.get("non_waivable") is not True:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} must be non-waivable"
        )

    def validated_evidence(
        key: str,
        kind: str,
        hash_field: str,
        *,
        invalid_code: str,
        hash_code: str,
    ) -> dict[str, Any]:
        raw_document = _context_or_spec_gap(payload, key, gate_id=gate_id)
        if not isinstance(raw_document, Mapping):
            raise EvolutionAuthorityError(invalid_code, f"{key} must be an object")
        document = dict(raw_document)
        try:
            validate_artifact(kind, document)
        except ContractViolation as error:
            # Contract errors can echo offending values.  Keep holdout handles
            # and any accidental hidden material out of the gate's error path.
            raise EvolutionAuthorityError(
                invalid_code,
                f"{key} does not satisfy the canonical {kind} schema",
            ) from error
        if document.get(hash_field) != hash_excluding(document, hash_field):
            raise EvolutionAuthorityError(hash_code, f"{hash_field} mismatch")
        return document

    evaluator_bundle = validated_evidence(
        "evaluator_bundle",
        "evaluator-bundle",
        "bundle_hash",
        invalid_code="EVALUATOR_BUNDLE_INVALID",
        hash_code="EVALUATOR_BUNDLE_HASH_MISMATCH",
    )
    holdout_manifest = validated_evidence(
        "holdout_manifest",
        "holdout-manifest",
        "manifest_hash",
        invalid_code="HOLDOUT_MANIFEST_INVALID",
        hash_code="HOLDOUT_MANIFEST_HASH_MISMATCH",
    )
    qualification_report = validated_evidence(
        "qualification_report",
        "evaluator-qualification-report",
        "report_hash",
        invalid_code="EVALUATOR_QUALIFICATION_REPORT_INVALID",
        hash_code="EVALUATOR_QUALIFICATION_REPORT_HASH_MISMATCH",
    )

    raw_principal_ids = _context_or_spec_gap(
        payload, "holdout_read_principal_ids", gate_id=gate_id
    )
    if not isinstance(raw_principal_ids, Sequence) or isinstance(
        raw_principal_ids, (str, bytes, bytearray)
    ):
        raise EvolutionAuthorityError(
            "HOLDOUT_ACL_INVALID",
            "holdout_read_principal_ids must be a sequence",
        )
    principal_ids = tuple(raw_principal_ids)

    try:
        firewall = VerifierFirewall(
            evaluator_bundle,
            holdout_manifest,
            holdout_read_principal_ids=principal_ids,
        )
        firewall.verify_self()
        firewall.assert_unchanged(evaluator_bundle)
    except (FirewallRefusal, EvaluatorDrift, ContractViolation) as error:
        raise EvolutionAuthorityError(
            "EVALUATOR_HOLDOUT_FIREWALL_REFUSED",
            "the sealed evaluator/holdout evidence does not satisfy the "
            "VerifierFirewall",
        ) from error

    if (
        evaluator_bundle["qualification_report_id"] != qualification_report["report_id"]
        or qualification_report["evaluator_bundle_id"] != firewall.bundle_id
    ):
        raise EvolutionAuthorityError(
            "EVALUATOR_QUALIFICATION_BINDING_INVALID",
            "the EvaluatorBundle and EvaluatorQualificationReport do not bind "
            "each other",
        )

    denial_probe_ids = principal_ids or ("G02-CANDIDATE-ROLE-DENIAL-PROBE",)
    reachable_roles = sorted(
        {
            role
            for principal_id in denial_probe_ids
            for role in CANDIDATE_GENERATING_ROLES
            if firewall.may_read_holdout(principal_id, role)
        }
    )
    if reachable_roles:
        raise EvolutionAuthorityError(
            "HOLDOUT_CANDIDATE_ACCESS_ALLOWED",
            "candidate-generating roles can read the hidden holdout: "
            f"{reachable_roles}",
        )

    evidence_ids = tuple(gate.get("evidence_ids", ()))
    required_evidence_ids = (
        firewall.bundle_id,
        holdout_manifest["holdout_id"],
        qualification_report["report_id"],
    )
    uncited = [
        evidence_id
        for evidence_id in required_evidence_ids
        if evidence_id not in evidence_ids
    ]
    if uncited:
        raise EvolutionAuthorityError(
            "EVALUATOR_HOLDOUT_EVIDENCE_UNCITED",
            "the G02 GateDecision must cite the validated EvaluatorBundle, "
            f"HoldoutManifest, and EvaluatorQualificationReport: {uncited}",
        )

    if gate["status"] == _PASSING_GATE_STATUS and (
        gate["decision"] != _PASSING_GATE_DECISION
        or qualification_report["qualification_status"] != _QUALIFIED_EVALUATOR_STATUS
    ):
        raise EvolutionAuthorityError(
            "EVALUATOR_HOLDOUT_PASS_UNSUPPORTED",
            "the G02 GateDecision claims PASS but the validated qualification "
            "and firewall evidence does not support PASS",
        )
    return gate


def gate_g03_schema_lineage_count(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Verify sealed candidate bodies, lineage closure, and fan-out accounting.

    CandidateGenome and CandidateLineage have no semantic self-hash.  Every body
    is therefore matched one-for-one to a receipt-verified phase-E entry by its
    canonical content hash.  The candidate family schema is the oneOf over the
    four canonical genome schemas; the runtime registry exposes those four
    schemas directly, so exactly one must validate for each body.

    EF4-I60 calls the initial identity set ``proposed``.  For promotion, the
    receipt-backed CandidateGenome bodies are the sealed expected roster, so
    that roster must match ``proposed`` exactly.  W06's separate
    ``expected_candidate_ids`` is a crash-recovery checkpoint concern and is not
    an additional input to this promotion gate.
    """

    gate_id = CANONICAL_GATE_IDS[3]
    gate = _require_gate_decision(gate_id, payload)
    if gate.get("non_waivable") is not True:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} must be non-waivable"
        )

    def required_documents(key: str) -> list[dict[str, Any]]:
        raw_documents = payload.get(key)
        if (
            not isinstance(raw_documents, Sequence)
            or isinstance(raw_documents, (str, bytes, bytearray))
            or not raw_documents
        ):
            raise EvolutionAuthorityError(
                "SCHEMA_LINEAGE_COUNT_INCOMPLETE",
                f"{key} must be a non-empty sequence of sealed objects",
            )
        documents: list[dict[str, Any]] = []
        for position, raw_document in enumerate(raw_documents):
            if not isinstance(raw_document, Mapping):
                raise EvolutionAuthorityError(
                    "SCHEMA_LINEAGE_COUNT_INCOMPLETE",
                    f"{key}[{position}] must be a sealed object",
                )
            documents.append(dict(raw_document))
        return documents

    candidate_schemas = (
        ("challenge-genome", "challenge_genome_id"),
        ("experiment-genome", "experiment_genome_id"),
        ("hypothesis-genome", "genome_id"),
        ("prompt-genome", "prompt_genome_id"),
    )
    candidate_genomes = required_documents("candidate_genomes")
    candidate_ids: list[str] = []
    candidate_lineage_ids: dict[str, str] = {}
    for position, candidate in enumerate(candidate_genomes):
        matching_schemas: list[tuple[str, str]] = []
        for schema_name, identity_field in candidate_schemas:
            try:
                validate_artifact(schema_name, candidate)
            except ContractViolation:
                continue
            matching_schemas.append((schema_name, identity_field))
        if len(matching_schemas) != 1:
            raise EvolutionAuthorityError(
                "CANDIDATE_GENOME_INVALID",
                f"candidate_genomes[{position}] must satisfy exactly one canonical "
                "candidate genome schema",
            )
        schema_name, identity_field = matching_schemas[0]
        candidate_id = str(candidate[identity_field])
        if candidate_id in candidate_ids:
            raise EvolutionAuthorityError(
                "CANDIDATE_GENOME_INVALID",
                f"candidate_genomes names {candidate_id} more than once",
            )
        if schema_name == "hypothesis-genome":
            try:
                require_evolvable(candidate)
            except GenomeIncomplete as error:
                raise EvolutionAuthorityError(
                    "CANDIDATE_GENOME_INCOMPLETE", str(error)
                ) from error
        candidate_ids.append(candidate_id)
        lineage_id = candidate.get("lineage_id")
        if isinstance(lineage_id, str):
            candidate_lineage_ids[candidate_id] = lineage_id

    candidate_lineages = required_documents("candidate_lineages")
    lineage_ids: list[str] = []
    lineage_candidate_ids: list[str] = []
    for position, lineage in enumerate(candidate_lineages):
        try:
            validate_artifact("candidate-lineage", lineage)
        except ContractViolation as error:
            raise EvolutionAuthorityError(
                "CANDIDATE_LINEAGE_INVALID",
                f"candidate_lineages[{position}] does not satisfy the canonical "
                "CandidateLineage schema",
            ) from error
        lineage_id = str(lineage["lineage_id"])
        candidate_id = str(lineage["candidate_id"])
        if lineage_id in lineage_ids or candidate_id in lineage_candidate_ids:
            raise EvolutionAuthorityError(
                "CANDIDATE_LINEAGE_INVALID",
                "candidate_lineages must contain unique lineage and candidate IDs",
            )
        lineage_ids.append(lineage_id)
        lineage_candidate_ids.append(candidate_id)

    raw_phase_artifact_set = payload.get("phase_artifact_set")
    if not isinstance(raw_phase_artifact_set, Mapping):
        raise EvolutionAuthorityError(
            "SCHEMA_LINEAGE_COUNT_INCOMPLETE",
            "phase_artifact_set must be a sealed object",
        )
    promotion_pack = build_promotion_pack(
        {"phase_artifact_set": raw_phase_artifact_set}
    )

    def require_receipt_backed_bodies(
        *, kind: str, documents: Sequence[Mapping[str, Any]], code: str
    ) -> None:
        sealed_hashes = sorted(
            artifact["content_hash"]
            for artifact in promotion_pack["required_artifacts"]
            if artifact["kind"] == kind
        )
        observed_hashes = sorted(
            sha256_hex(canonical_json(document)) for document in documents
        )
        if observed_hashes != sealed_hashes:
            raise EvolutionAuthorityError(
                code,
                f"every {kind} body must reproduce exactly one receipt-verified "
                "phase-E content_hash, with no missing or extra entries",
            )

    require_receipt_backed_bodies(
        kind="CandidateGenome",
        documents=candidate_genomes,
        code="CANDIDATE_GENOME_RECEIPT_BINDING_INVALID",
    )
    require_receipt_backed_bodies(
        kind="CandidateLineage",
        documents=candidate_lineages,
        code="CANDIDATE_LINEAGE_RECEIPT_BINDING_INVALID",
    )

    def required_identities(key: str) -> tuple[str, ...]:
        raw_identities = payload.get(key)
        if not isinstance(raw_identities, Sequence) or isinstance(
            raw_identities, (str, bytes, bytearray)
        ):
            raise EvolutionAuthorityError(
                "SCHEMA_LINEAGE_COUNT_INCOMPLETE",
                f"{key} must be a sequence of candidate identities",
            )
        identities: list[str] = []
        for position, identity in enumerate(raw_identities):
            if not isinstance(identity, str) or not identity.strip():
                raise EvolutionAuthorityError(
                    "CANDIDATE_RECONCILIATION_INPUT_INVALID",
                    f"{key}[{position}] must be a non-empty candidate identity",
                )
            if identity in identities:
                raise EvolutionAuthorityError(
                    "CANDIDATE_RECONCILIATION_INPUT_INVALID",
                    f"{key} names {identity} more than once",
                )
            identities.append(identity)
        return tuple(identities)

    stages = {
        key: required_identities(key)
        for key in (
            "proposed",
            "generated",
            "evaluated",
            "persisted",
            "failed",
            "cancelled",
        )
    }
    if not stages["proposed"]:
        raise EvolutionAuthorityError(
            "SCHEMA_LINEAGE_COUNT_INCOMPLETE",
            "proposed must name at least one candidate for promotion",
        )
    reconciliation = reconcile_candidates(**stages)
    try:
        require_reconciled(reconciliation)
    except ReconciliationFailed as error:
        if reconciliation["unknown_identities"]:
            code = "CANDIDATE_RECONCILIATION_UNKNOWN"
        elif any(gap != "proposed_not_generated" for gap in reconciliation["gaps"]):
            code = "CANDIDATE_RECONCILIATION_GAP"
        elif reconciliation["missing"]:
            code = "CANDIDATE_RECONCILIATION_MISSING"
        else:
            code = "CANDIDATE_RECONCILIATION_GAP"
        raise EvolutionAuthorityError(
            code,
            f"{error}; gaps={reconciliation['gaps']}, "
            f"missing={reconciliation['missing']}, "
            f"unknown={reconciliation['unknown_identities']}",
        ) from error

    candidate_id_set = frozenset(candidate_ids)
    proposed_id_set = frozenset(stages["proposed"])
    if proposed_id_set != candidate_id_set:
        raise EvolutionAuthorityError(
            "CANDIDATE_RECONCILIATION_EXPECTED_MISMATCH",
            "the sealed CandidateGenome roster must match proposed exactly; "
            f"unproposed={sorted(candidate_id_set - proposed_id_set)}, "
            f"unsealed={sorted(proposed_id_set - candidate_id_set)}",
        )
    observed_stage_ids = frozenset(
        identity for identities in stages.values() for identity in identities
    )
    bodies_missing = sorted(observed_stage_ids - candidate_id_set)
    if bodies_missing:
        raise EvolutionAuthorityError(
            "CANDIDATE_GENOME_INCOMPLETE",
            "reconciled candidate identities lack sealed CandidateGenome bodies: "
            f"{bodies_missing}",
        )

    lineage_candidate_id_set = frozenset(lineage_candidate_ids)
    if lineage_candidate_id_set != candidate_id_set:
        raise EvolutionAuthorityError(
            "CANDIDATE_LINEAGE_MISMATCH",
            "CandidateLineage bodies must resolve exactly the sealed candidate "
            f"bodies; missing={sorted(candidate_id_set - lineage_candidate_id_set)}, "
            f"orphan={sorted(lineage_candidate_id_set - candidate_id_set)}",
        )
    lineages_by_candidate = {
        str(lineage["candidate_id"]): lineage for lineage in candidate_lineages
    }
    mismatched_lineage_ids = sorted(
        candidate_id
        for candidate_id, lineage_id in candidate_lineage_ids.items()
        if lineages_by_candidate[candidate_id]["lineage_id"] != lineage_id
    )
    if mismatched_lineage_ids:
        raise EvolutionAuthorityError(
            "CANDIDATE_LINEAGE_MISMATCH",
            "candidate genomes and CandidateLineage bodies disagree on lineage_id "
            f"for {mismatched_lineage_ids}",
        )

    # Crossover parents are ancestry too.  Compose L05's existing closure and
    # cycle checks over the union rather than implementing a second graph walk.
    lineage_closure = []
    for lineage in candidate_lineages:
        closure_record = dict(lineage)
        closure_record["parent_ids"] = sorted(
            set(lineage["parent_ids"]) | set(lineage["crossover_parent_ids"])
        )
        lineage_closure.append(closure_record)
    try:
        LineageMemory(lineage_closure)
    except (EvolutionMemoryError, ContractViolation) as error:
        raise EvolutionAuthorityError(
            "CANDIDATE_LINEAGE_UNRESOLVED",
            "CandidateLineage ancestry does not resolve within the sealed bodies: "
            f"{error}",
        ) from error

    cited_ids = frozenset(gate.get("evidence_ids", ()))
    required_citations = (*candidate_ids, *lineage_ids)
    uncited = sorted(
        evidence_id
        for evidence_id in required_citations
        if evidence_id not in cited_ids
    )
    if uncited:
        raise EvolutionAuthorityError(
            "SCHEMA_LINEAGE_COUNT_EVIDENCE_UNCITED",
            "the G03 GateDecision must cite every validated candidate and lineage "
            f"body: {uncited}",
        )

    if (
        gate["status"] == _PASSING_GATE_STATUS
        and gate["decision"] != _PASSING_GATE_DECISION
    ):
        raise EvolutionAuthorityError(
            "SCHEMA_LINEAGE_COUNT_PASS_UNSUPPORTED",
            "the G03 GateDecision claims PASS but its canonical decision does not",
        )

    # The workflow declares schemas/gate-decision.schema.json as this node's
    # output, so return the validated GateDecision unchanged.
    return gate


def gate_g04_source_provenance(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Verify every provenance relation reachable from the sealed G04 input.

    ``SourceSpan.text_hash`` binds only the verbatim passage, while
    ``SourceIntegrityReport.content_hash`` binds the source document and an
    ``EvidenceNode`` carries no self-hash.  None is therefore a document
    self-hash.  Their canonical bodies are bound through the sealed phase-E
    ``ArtifactReceipts`` aggregate, whose pack entry was already checked
    against D03 by ``verify_promotion_pack_receipts``.

    ``source_document_texts`` carries the already-normalized public source text
    keyed by document id.  Its UTF-8 digest must reproduce the integrity report
    and a source ArtifactReceipt before any span offsets are trusted.  The text
    is verification input only and is never copied into the GateDecision.
    """

    gate = _require_gate_decision(CANONICAL_GATE_IDS[4], payload)
    gate_id = CANONICAL_GATE_IDS[4]
    if gate.get("non_waivable") is not True:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} must be non-waivable"
        )

    def required_sequence(key: str, *, invalid_code: str) -> list[Any]:
        raw_items = _context_or_spec_gap(payload, key, gate_id=gate_id)
        if (
            not isinstance(raw_items, Sequence)
            or isinstance(raw_items, (str, bytes, bytearray))
            or not raw_items
        ):
            raise EvolutionAuthorityError(
                invalid_code, f"{key} must be a non-empty sequence"
            )
        return list(raw_items)

    source_spans: list[dict[str, Any]] = []
    for raw_span in required_sequence(
        "source_spans", invalid_code="SOURCE_SPAN_INVALID"
    ):
        if not isinstance(raw_span, Mapping):
            raise EvolutionAuthorityError(
                "SOURCE_SPAN_INVALID", "each source_spans entry must be an object"
            )
        span = dict(raw_span)
        try:
            validate_artifact("source-span", span)
            rebuilt_span = build_source_span(
                document_id=span["document_id"],
                paper_version_id=span["paper_version_id"],
                page=span["page"],
                section=span["section"],
                semantic_unit=span["semantic_unit"],
                char_start=span["char_start"],
                char_end=span["char_end"],
                verbatim_text=span["verbatim_text"],
                parser_name=span["parser_name"],
                parser_version=span["parser_version"],
                provenance_manifest_id=span["provenance_manifest_id"],
                bbox=span["bbox"],
                coordinate_system=span["coordinate_system"],
                reconciliation_status=span["reconciliation_status"],
                span_id=span["span_id"],
            )
        except (ContractViolation, GroundingFailure) as error:
            raise EvolutionAuthorityError(
                "SOURCE_SPAN_INVALID",
                "a SourceSpan does not satisfy the canonical grounding contract",
            ) from error
        if rebuilt_span != span:
            raise EvolutionAuthorityError(
                "SOURCE_SPAN_INVALID",
                "a SourceSpan text_hash does not bind its exact verbatim text",
            )
        source_spans.append(span)

    span_ids = [span["span_id"] for span in source_spans]
    if len(span_ids) != len(set(span_ids)):
        raise EvolutionAuthorityError(
            "SOURCE_SPAN_INVALID", "SourceSpan IDs must be unique"
        )

    integrity_reports: list[dict[str, Any]] = []
    for raw_report in required_sequence(
        "source_integrity_reports",
        invalid_code="SOURCE_INTEGRITY_REPORT_INVALID",
    ):
        if not isinstance(raw_report, Mapping):
            raise EvolutionAuthorityError(
                "SOURCE_INTEGRITY_REPORT_INVALID",
                "each source_integrity_reports entry must be an object",
            )
        report = dict(raw_report)
        try:
            validate_artifact("source-integrity-report", report)
            rebuilt_report = build_source_integrity_report(
                document_id=report["document_id"],
                content_hash=report["content_hash"],
                checks=report["checks"],
                policy_version=report["policy_version"],
                report_id=report["report_id"],
                evaluated_at=report["evaluated_at"],
            )
        except (ContractViolation, SourceAccessDenied) as error:
            raise EvolutionAuthorityError(
                "SOURCE_INTEGRITY_REPORT_INVALID",
                "a SourceIntegrityReport does not satisfy the canonical trust contract",
            ) from error
        if rebuilt_report != report:
            raise EvolutionAuthorityError(
                "SOURCE_INTEGRITY_REPORT_INVALID",
                "SourceIntegrityReport status and extraction trust must derive from its checks",
            )
        if report["trusted_for_extraction"] is not True:
            raise EvolutionAuthorityError(
                "SOURCE_NOT_TRUSTED_FOR_EXTRACTION",
                f"source {report['document_id']!r} is not trusted for extraction",
            )
        if report["policy_version"] != gate["policy_version"]:
            raise EvolutionAuthorityError(
                "SOURCE_INTEGRITY_REPORT_INVALID",
                "SourceIntegrityReport policy_version does not match the G04 decision",
            )
        integrity_reports.append(report)

    report_ids = [report["report_id"] for report in integrity_reports]
    document_ids = [report["document_id"] for report in integrity_reports]
    if len(report_ids) != len(set(report_ids)) or len(document_ids) != len(
        set(document_ids)
    ):
        raise EvolutionAuthorityError(
            "SOURCE_INTEGRITY_REPORT_INVALID",
            "SourceIntegrityReport report_id and document_id values must be unique",
        )

    raw_source_texts = _context_or_spec_gap(
        payload, "source_document_texts", gate_id=gate_id
    )
    if not isinstance(raw_source_texts, Mapping):
        raise EvolutionAuthorityError(
            "SOURCE_DOCUMENT_TEXT_INVALID",
            "source_document_texts must map document IDs to normalized text",
        )
    source_texts: dict[str, str] = {}
    for raw_document_id, raw_text in raw_source_texts.items():
        if not isinstance(raw_document_id, str) or not raw_document_id.strip():
            raise EvolutionAuthorityError(
                "SOURCE_DOCUMENT_TEXT_INVALID",
                "source_document_texts keys must be non-empty document IDs",
            )
        if not isinstance(raw_text, str) or not raw_text:
            raise EvolutionAuthorityError(
                "SOURCE_DOCUMENT_TEXT_INVALID",
                f"source_document_texts[{raw_document_id!r}] must be non-empty text",
            )
        source_texts[raw_document_id] = raw_text
    expected_document_ids = frozenset(document_ids)
    observed_document_ids = frozenset(source_texts)
    if observed_document_ids != expected_document_ids:
        raise EvolutionAuthorityError(
            "SOURCE_DOCUMENT_TEXT_INVALID",
            "source_document_texts must resolve every and only trusted source; "
            f"missing={sorted(expected_document_ids - observed_document_ids)}, "
            f"orphan={sorted(observed_document_ids - expected_document_ids)}",
        )
    reports_by_document = {
        report["document_id"]: report for report in integrity_reports
    }
    for document_id, text in source_texts.items():
        if sha256_hex(text.encode("utf-8")) != reports_by_document[document_id][
            "content_hash"
        ]:
            raise EvolutionAuthorityError(
                "SOURCE_DOCUMENT_HASH_MISMATCH",
                f"normalized text for {document_id!r} does not reproduce its "
                "SourceIntegrityReport content_hash",
            )

    evidence_nodes: list[dict[str, Any]] = []
    for raw_node in required_sequence(
        "evidence_nodes", invalid_code="EVIDENCE_LINKAGE_INVALID"
    ):
        if not isinstance(raw_node, Mapping):
            raise EvolutionAuthorityError(
                "EVIDENCE_LINKAGE_INVALID",
                "each evidence_nodes entry must be an object",
            )
        node = dict(raw_node)
        try:
            validate_artifact("evidence-node", node)
            rebuilt_node = build_evidence_node(
                claim_ids=node["claim_ids"],
                source_spans=node["source_spans"],
                experiment_id=node["experiment_id"],
                role=node["role"],
                scope=node["scope"],
                method_ids=node["method_ids"],
                dataset_family_id=node["dataset_family_id"],
                quality=node["quality"],
                provenance_manifest_id=node["provenance_manifest_id"],
                evidence_class=node["evidence_class"],
                source_integrity_report_id=node["source_integrity_report_id"],
                dependency_cluster_ids=node["dependency_cluster_ids"],
                bias_flags=node["bias_flags"],
                status=node["status"],
                validity_status=node["validity_status"],
                lifecycle_event_ids=node["lifecycle_event_ids"],
                evidence_id=node["evidence_id"],
            )
        except (ContractViolation, ValueError) as error:
            raise EvolutionAuthorityError(
                "EVIDENCE_LINKAGE_INVALID",
                "an EvidenceNode does not satisfy the canonical claim-to-span contract",
            ) from error
        if rebuilt_node != node:
            raise EvolutionAuthorityError(
                "EVIDENCE_LINKAGE_INVALID",
                "an EvidenceNode does not reproduce from its canonical linkage fields",
            )
        evidence_nodes.append(node)

    evidence_ids = [node["evidence_id"] for node in evidence_nodes]
    if len(evidence_ids) != len(set(evidence_ids)):
        raise EvolutionAuthorityError(
            "EVIDENCE_LINKAGE_INVALID", "EvidenceNode IDs must be unique"
        )

    raw_receipts = required_sequence(
        "artifact_receipts", invalid_code="ARTIFACT_RECEIPT_INVALID"
    )
    artifact_receipts = [
        _validated_artifact_receipt(receipt) for receipt in raw_receipts
    ]
    receipt_ids = [receipt["receipt_id"] for receipt in artifact_receipts]
    if len(receipt_ids) != len(set(receipt_ids)):
        raise EvolutionAuthorityError(
            "ARTIFACT_RECEIPT_INVALID", "ArtifactReceipt IDs must be unique"
        )

    promotion_pack = build_promotion_pack(
        {
            "phase_artifact_set": _context_or_spec_gap(
                payload, "phase_artifact_set", gate_id=gate_id
            )
        }
    )
    receipt_set_entries = [
        artifact
        for artifact in promotion_pack["required_artifacts"]
        if artifact["kind"] == "ArtifactReceipts"
    ]
    if len(receipt_set_entries) != 1:
        raise EvolutionAuthorityError(
            "SOURCE_PROVENANCE_RECEIPT_BINDING_INVALID",
            "the receipt-verified promotion pack must contain exactly one ArtifactReceipts entry",
        )
    if (
        sha256_hex(canonical_json(artifact_receipts))
        != receipt_set_entries[0]["content_hash"]
    ):
        raise EvolutionAuthorityError(
            "SOURCE_PROVENANCE_RECEIPT_BINDING_INVALID",
            "the ArtifactReceipts body does not reproduce its receipt-verified phase-E content hash",
        )

    def require_body_receipt(
        document: Mapping[str, Any], *, label: str
    ) -> dict[str, Any]:
        body = canonical_json(document)
        body_hash = sha256_hex(body)
        matches = [
            receipt
            for receipt in artifact_receipts
            if receipt["content_hash"] == body_hash
            and receipt["byte_size"] == len(body)
        ]
        if not matches:
            raise EvolutionAuthorityError(
                "SOURCE_PROVENANCE_RECEIPT_BINDING_INVALID",
                f"{label} must have an exact-byte ArtifactReceipt",
            )
        return matches[0]

    for span in source_spans:
        require_body_receipt(span, label=f"SourceSpan {span['span_id']!r}")
    for report in integrity_reports:
        require_body_receipt(
            report, label=f"SourceIntegrityReport {report['report_id']!r}"
        )
    for node in evidence_nodes:
        require_body_receipt(node, label=f"EvidenceNode {node['evidence_id']!r}")

    for report in integrity_reports:
        matches = [
            receipt
            for receipt in artifact_receipts
            if receipt["content_hash"] == report["content_hash"]
        ]
        if not matches:
            raise EvolutionAuthorityError(
                "SOURCE_PROVENANCE_RECEIPT_BINDING_INVALID",
                "each SourceIntegrityReport content_hash must resolve through a source ArtifactReceipt",
            )

    reports_by_id = {report["report_id"]: report for report in integrity_reports}
    for span in source_spans:
        if span["document_id"] not in reports_by_document:
            raise EvolutionAuthorityError(
                "EVIDENCE_LINKAGE_INVALID",
                f"SourceSpan {span['span_id']!r} has no trusted SourceIntegrityReport",
            )
        try:
            verify_span_text(span, source_texts[span["document_id"]])
        except GroundingFailure as error:
            raise EvolutionAuthorityError(
                "SOURCE_SPAN_GROUNDING_INVALID",
                f"SourceSpan {span['span_id']!r} does not resolve at its recorded "
                "offsets in the hash-bound source text",
            ) from error

    def locator_matches_span(
        locator: Mapping[str, Any], span: Mapping[str, Any]
    ) -> bool:
        expected = {
            "paper_version_id": span["paper_version_id"],
            "page": span["page"],
            "section": span["section"],
            "bbox": span["bbox"],
            "coordinate_system": span["coordinate_system"],
            "char_start": span["char_start"],
            "char_end": span["char_end"],
            "passage_hash": span["text_hash"],
        }
        return all(expected[field] == value for field, value in locator.items())

    linked_span_ids: set[str] = set()
    linked_report_ids: set[str] = set()
    for node in evidence_nodes:
        report = reports_by_id.get(node["source_integrity_report_id"])
        if report is None:
            raise EvolutionAuthorityError(
                "EVIDENCE_LINKAGE_INVALID",
                f"EvidenceNode {node['evidence_id']!r} cites no supplied SourceIntegrityReport",
            )
        for locator in node["source_spans"]:
            matches = [
                span for span in source_spans if locator_matches_span(locator, span)
            ]
            if len(matches) != 1:
                raise EvolutionAuthorityError(
                    "EVIDENCE_LINKAGE_INVALID",
                    f"EvidenceNode {node['evidence_id']!r} must resolve each source locator to exactly one SourceSpan",
                )
            span = matches[0]
            if (
                span["document_id"] != report["document_id"]
                or span["provenance_manifest_id"] != node["provenance_manifest_id"]
            ):
                raise EvolutionAuthorityError(
                    "EVIDENCE_LINKAGE_INVALID",
                    "EvidenceNode, SourceSpan, and SourceIntegrityReport provenance identities disagree",
                )
            linked_span_ids.add(span["span_id"])
            linked_report_ids.add(report["report_id"])

    unlinked_spans = sorted(set(span_ids) - linked_span_ids)
    unlinked_reports = sorted(set(report_ids) - linked_report_ids)
    if unlinked_spans or unlinked_reports:
        raise EvolutionAuthorityError(
            "EVIDENCE_LINKAGE_INVALID",
            "every supplied SourceSpan and SourceIntegrityReport must resolve through an EvidenceNode; "
            f"unlinked_spans={unlinked_spans}, unlinked_reports={unlinked_reports}",
        )

    cited_ids = frozenset(gate.get("evidence_ids", ()))
    required_citations = (*span_ids, *report_ids, *evidence_ids)
    uncited = [
        evidence_id
        for evidence_id in required_citations
        if evidence_id not in cited_ids
    ]
    if uncited:
        raise EvolutionAuthorityError(
            "SOURCE_PROVENANCE_EVIDENCE_UNCITED",
            "the G04 GateDecision must cite every validated SourceSpan, SourceIntegrityReport, "
            f"and EvidenceNode: {uncited}",
        )

    # Every reachable provenance predicate is positive at this point. G04 is
    # substantive at every promotion level, so NOT_REQUIRED cannot stand in for
    # its evidence even when the GateDecision status is PASS.
    if (
        gate["status"] == _PASSING_GATE_STATUS
        and gate["decision"] != _PASSING_GATE_DECISION
    ):
        raise EvolutionAuthorityError(
            "SOURCE_PROVENANCE_PASS_UNSUPPORTED",
            "the G04 GateDecision claims PASS without a substantive PASS verdict",
        )

    return gate


def gate_g05_search_coverage(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Accept G05 only when sealed search evidence independently earns PASS.

    ``verify_promotion_pack_receipts`` is an upstream workflow prerequisite and
    has already verified every phase-E entry against its D03 ArtifactReceipt.
    Revalidating that sealed PhaseArtifactSet here therefore gives G05 the
    receipt-backed EvidencePack ``content_hash``; a bare hash supplied beside
    the body is never accepted as authority.  The EvidencePack has no semantic
    self-hash, so its canonical bytes must reproduce that outer content hash.
    """

    gate_id = CANONICAL_GATE_IDS[5]
    gate = _require_gate_decision(gate_id, payload)

    raw_certificate = _context_or_spec_gap(
        payload,
        "search_completeness_certificate",
        gate_id=gate_id,
    )
    if not isinstance(raw_certificate, Mapping):
        raise EvolutionAuthorityError(
            "SEARCH_COMPLETENESS_CERTIFICATE_INVALID",
            "search_completeness_certificate must be an object",
        )
    certificate = dict(raw_certificate)
    try:
        validate_artifact("search-completeness-certificate", certificate)
        certificate = require_certificate_identity(certificate)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "SEARCH_COMPLETENESS_CERTIFICATE_INVALID", str(error)
        ) from error
    except SearchIntegrityRefused as error:
        raise EvolutionAuthorityError(
            "SEARCH_COMPLETENESS_CERTIFICATE_INVALID",
            f"{error.code}: {error}",
        ) from error

    raw_evidence_pack = _context_or_spec_gap(
        payload,
        "evidence_pack",
        gate_id=gate_id,
    )
    if not isinstance(raw_evidence_pack, Mapping):
        raise EvolutionAuthorityError(
            "EVIDENCE_PACK_INVALID", "evidence_pack must be an object"
        )
    evidence_pack = dict(raw_evidence_pack)
    try:
        validate_artifact("evidence-pack", evidence_pack)
    except ContractViolation as error:
        raise EvolutionAuthorityError("EVIDENCE_PACK_INVALID", str(error)) from error

    promotion_pack = build_promotion_pack(
        {
            "phase_artifact_set": _context_or_spec_gap(
                payload,
                "phase_artifact_set",
                gate_id=gate_id,
            )
        }
    )
    evidence_pack_entries = [
        artifact
        for artifact in promotion_pack["required_artifacts"]
        if artifact["kind"] == "EvidencePack"
    ]
    if len(evidence_pack_entries) != 1:
        raise EvolutionAuthorityError(
            "EVIDENCE_PACK_RECEIPT_BINDING_INVALID",
            "the receipt-verified promotion pack must contain exactly one "
            "EvidencePack entry",
        )
    evidence_pack_entry = evidence_pack_entries[0]
    sealed_content_hash = evidence_pack_entry["content_hash"]
    observed_content_hash = sha256_hex(canonical_json(evidence_pack))
    if observed_content_hash != sealed_content_hash:
        raise EvolutionAuthorityError(
            "EVIDENCE_PACK_RECEIPT_BINDING_INVALID",
            "the EvidencePack canonical content hash does not match its "
            "receipt-verified promotion-pack entry",
        )

    if evidence_pack["completeness_certificate_hash"] != certificate[
        "certificate_hash"
    ]:
        raise EvolutionAuthorityError(
            "SEARCH_COVERAGE_EVIDENCE_MISMATCH",
            "the EvidencePack cites a different SearchCompletenessCertificate",
        )
    if (
        evidence_pack["retrieval_run_id"] != certificate["run_id"]
        or evidence_pack["insight_id"] != certificate["subject_ref"]
        or tuple(evidence_pack["search_lane_receipt_ids"])
        != tuple(certificate["lane_receipt_ids"])
        or tuple(evidence_pack["unsearched_scopes"])
        != tuple(certificate["unsearched_scope"])
    ):
        raise EvolutionAuthorityError(
            "SEARCH_COVERAGE_EVIDENCE_MISMATCH",
            "the EvidencePack and SearchCompletenessCertificate disagree on "
            "subject, retrieval run, lane receipts, or searched-scope accounting",
        )

    evidence_ids = tuple(gate.get("evidence_ids", ()))
    uncited = [
        evidence_id
        for evidence_id in (evidence_pack["pack_id"], certificate["certificate_id"])
        if evidence_id not in evidence_ids
    ]
    if uncited:
        raise EvolutionAuthorityError(
            "SEARCH_COVERAGE_EVIDENCE_UNCITED",
            "the G05 GateDecision must cite the validated EvidencePack and "
            f"SearchCompletenessCertificate: {uncited}",
        )

    lane_states = {
        str(row["lane"]): coverage_state(str(row["reconciled_state"]))
        for row in certificate["lane_reconciliations"]
    }
    try:
        require_lane_coverage(
            lane_states,
            applicable=tuple(certificate["required_lanes"]),
        )
    except LaneCoverageFailure as error:
        raise EvolutionAuthorityError("SEARCH_COVERAGE_INCOMPLETE", str(error)) from error

    lane_order = canonical_lane_order()
    adversarial_lanes = tuple(
        lane_order[position] for position in ADVERSARIAL_LANE_POSITIONS
    )
    support_lanes = tuple(
        lane
        for position, lane in enumerate(lane_order)
        if position not in {*ADVERSARIAL_LANE_POSITIONS, EXTERNAL_LANE_POSITION}
    )
    completeness_groups = {
        "support_lane_complete": support_lanes,
        "counter_lane_complete": (adversarial_lanes[0],),
        "null_lane_complete": (adversarial_lanes[1],),
        "boundary_lane_complete": (adversarial_lanes[2],),
        "method_lane_complete": (adversarial_lanes[3],),
        "novelty_lane_complete": (lane_order[EXTERNAL_LANE_POSITION],),
    }
    required_lanes = frozenset(certificate["required_lanes"])
    derived_completeness: dict[str, bool] = {}
    for field, group in completeness_groups.items():
        applicable = tuple(lane for lane in group if lane in required_lanes)
        derived_completeness[field] = bool(applicable) and not missing_lanes(
            lane_states,
            applicable=applicable,
        )
    if evidence_pack["completeness"] != derived_completeness:
        raise EvolutionAuthorityError(
            "SEARCH_COVERAGE_EVIDENCE_MISMATCH",
            "EvidencePack completeness flags do not derive from the certificate's "
            "required lane states",
        )

    passing_completion = completion_state_vocabulary()[COMPLETION_PASS_POSITION]
    incomplete_pack_lanes = sorted(
        field
        for field, complete in derived_completeness.items()
        if complete is not True
    )
    if (
        certificate["completion_state"] != passing_completion
        or not certificate_earns_novelty(certificate)
        or incomplete_pack_lanes
        or evidence_pack["stale"] is True
    ):
        raise EvolutionAuthorityError(
            "SEARCH_COVERAGE_INCOMPLETE",
            "G05 requires complete, current support/counter/null/boundary/"
            "method/prior-art coverage; "
            f"completion_state={certificate['completion_state']!r}, "
            f"incomplete_pack_lanes={incomplete_pack_lanes}, "
            f"stale={evidence_pack['stale']!r}",
        )
    return gate


def gate_g06_method_scope_dependency(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Verify measurement comparability and dependency correction, then report
    the one ceiling mapping that is not ratified.

    ``MeasurementCompatibilityReport`` and ``EvidenceDependencyCluster`` each
    carry a semantic self-hash, so each proves its own integrity.  The
    measurement verdict is not re-derived here: R06 already owns that mapping,
    and this node composes it rather than keeping a second copy of the
    comparability ladder.

    Dependency correction is the reason this gate exists (EF4-I08).  Five papers
    reanalyzing one dataset are one independent unit, so ``corrected_support`` is
    recomputed from the sealed clusters and the EvidencePack's
    ``effective_independent_count`` must agree with it.  A pack that counts
    correlated evidence as independent support is refused rather than corrected.

    ScopeVector carries neither an identity field nor a self-hash, so scope
    boundaries are compared through R06's schema-derived field set against the
    body bound by an exact-byte ``ArtifactReceipt`` -- the same carrier G04 uses
    for bodies with no phase-E kind of their own.
    """

    gate_id = CANONICAL_GATE_IDS[6]
    gate = _require_gate_decision(gate_id, payload)
    if gate.get("non_waivable") is not True:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} must be non-waivable"
        )

    def sealed_document(
        key: str, kind: str, hash_field: str, code: str
    ) -> dict[str, Any]:
        raw_document = payload.get(key)
        if not isinstance(raw_document, Mapping):
            raise EvolutionAuthorityError(
                "METHOD_SCOPE_DEPENDENCY_INCOMPLETE",
                f"{key} must be a sealed object",
            )
        document = dict(raw_document)
        try:
            validate_artifact(kind, document)
        except ContractViolation as error:
            raise EvolutionAuthorityError(
                code, f"{key} does not satisfy the canonical {kind} schema"
            ) from error
        if document.get(hash_field) != hash_excluding(document, hash_field):
            raise EvolutionAuthorityError(
                code, f"{key} does not re-derive its own {hash_field}"
            )
        return document

    measurement_report = sealed_document(
        "measurement_compatibility_report",
        "measurement-compatibility-report",
        "report_hash",
        "MEASUREMENT_COMPATIBILITY_REPORT_INVALID",
    )

    raw_clusters = payload.get("dependency_clusters")
    if (
        not isinstance(raw_clusters, Sequence)
        or isinstance(raw_clusters, (str, bytes, bytearray))
        or not raw_clusters
    ):
        raise EvolutionAuthorityError(
            "METHOD_SCOPE_DEPENDENCY_INCOMPLETE",
            "dependency_clusters must be a non-empty sequence of sealed objects",
        )
    dependency_clusters: list[dict[str, Any]] = []
    for position, raw_cluster in enumerate(raw_clusters):
        if not isinstance(raw_cluster, Mapping):
            raise EvolutionAuthorityError(
                "METHOD_SCOPE_DEPENDENCY_INCOMPLETE",
                f"dependency_clusters[{position}] must be a sealed object",
            )
        cluster = dict(raw_cluster)
        try:
            validate_artifact("evidence-dependency-cluster", cluster)
        except ContractViolation as error:
            raise EvolutionAuthorityError(
                "DEPENDENCY_CLUSTER_INVALID",
                f"dependency_clusters[{position}] does not satisfy the canonical "
                "EvidenceDependencyCluster schema",
            ) from error
        if cluster["cluster_hash"] != hash_excluding(cluster, "cluster_hash"):
            raise EvolutionAuthorityError(
                "DEPENDENCY_CLUSTER_INVALID",
                f"dependency_clusters[{position}] does not re-derive its own "
                "cluster_hash",
            )
        dependency_clusters.append(cluster)
    cluster_ids = [str(cluster["cluster_id"]) for cluster in dependency_clusters]
    if len(set(cluster_ids)) != len(cluster_ids):
        raise EvolutionAuthorityError(
            "DEPENDENCY_CLUSTER_INVALID",
            "dependency_clusters must carry unique cluster_id values",
        )

    raw_evidence_pack = payload.get("evidence_pack")
    if not isinstance(raw_evidence_pack, Mapping):
        raise EvolutionAuthorityError(
            "METHOD_SCOPE_DEPENDENCY_INCOMPLETE",
            "evidence_pack must be a sealed object",
        )
    evidence_pack = dict(raw_evidence_pack)
    try:
        validate_artifact("evidence-pack", evidence_pack)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "EVIDENCE_PACK_INVALID", str(error)
        ) from error

    promotion_pack = build_promotion_pack(
        {
            "phase_artifact_set": _context_or_spec_gap(
                payload, "phase_artifact_set", gate_id=gate_id
            )
        }
    )

    def sealed_kind_hashes(kind: str) -> frozenset[str]:
        return frozenset(
            artifact["content_hash"]
            for artifact in promotion_pack["required_artifacts"]
            if artifact["kind"] == kind
        )

    raw_receipts = payload.get("artifact_receipts")
    if (
        not isinstance(raw_receipts, Sequence)
        or isinstance(raw_receipts, (str, bytes, bytearray))
        or not raw_receipts
    ):
        raise EvolutionAuthorityError(
            "METHOD_SCOPE_DEPENDENCY_INCOMPLETE",
            "artifact_receipts must be a non-empty sequence of sealed objects",
        )
    artifact_receipts: list[dict[str, Any]] = []
    for position, raw_receipt in enumerate(raw_receipts):
        if not isinstance(raw_receipt, Mapping):
            raise EvolutionAuthorityError(
                "METHOD_SCOPE_DEPENDENCY_INCOMPLETE",
                f"artifact_receipts[{position}] must be a sealed object",
            )
        receipt = dict(raw_receipt)
        try:
            validate_artifact("artifact-receipt", receipt)
        except ContractViolation as error:
            raise EvolutionAuthorityError(
                "METHOD_SCOPE_DEPENDENCY_RECEIPT_INVALID",
                f"artifact_receipts[{position}] does not satisfy the canonical "
                "ArtifactReceipt schema",
            ) from error
        artifact_receipts.append(receipt)
    if sha256_hex(canonical_json(artifact_receipts)) not in sealed_kind_hashes(
        "ArtifactReceipts"
    ):
        raise EvolutionAuthorityError(
            "METHOD_SCOPE_DEPENDENCY_RECEIPT_BINDING_INVALID",
            "the ArtifactReceipts body does not reproduce its receipt-verified "
            "phase-E content hash",
        )

    if sha256_hex(canonical_json(evidence_pack)) not in sealed_kind_hashes(
        "EvidencePack"
    ):
        raise EvolutionAuthorityError(
            "EVIDENCE_PACK_RECEIPT_BINDING_INVALID",
            "the EvidencePack body does not reproduce a receipt-verified phase-E "
            "content hash",
        )

    # EF4-I08: the corrected count is the sum the clusters themselves declare,
    # not the evidence-item count. A pack that inflates it back toward the raw
    # total is the failure this gate exists to catch.
    declared_cluster_groups = [
        list(group) for group in evidence_pack["dependency_clusters"]
    ]
    grouped_ids = sorted(
        cluster_id for group in declared_cluster_groups for cluster_id in group
    )
    if grouped_ids != sorted(cluster_ids):
        raise EvolutionAuthorityError(
            "DEPENDENCY_CLUSTER_UNRESOLVED",
            "the EvidencePack must enumerate exactly the sealed dependency "
            f"clusters; pack={grouped_ids}, sealed={sorted(cluster_ids)}",
        )
    corrected = corrected_support(dependency_clusters)
    if float(evidence_pack["effective_independent_count"]) != float(corrected):
        raise EvolutionAuthorityError(
            "DEPENDENCY_CORRECTION_INVALID",
            "the EvidencePack effective_independent_count does not equal the "
            "dependency-corrected support the sealed clusters declare; "
            f"declared={evidence_pack['effective_independent_count']!r}, "
            f"corrected={corrected}",
        )
    inflated = sorted(
        str(cluster["cluster_id"])
        for cluster in dependency_clusters
        if float(cluster["support_count_adjusted"])
        > float(cluster["support_count_raw"])
    )
    if inflated:
        raise EvolutionAuthorityError(
            "DEPENDENCY_CORRECTION_INVALID",
            "dependency correction may only reduce support, never increase it; "
            f"inflated={inflated}",
        )

    cited_ids = frozenset(gate.get("evidence_ids", ()))
    required_citations = (
        str(measurement_report["report_id"]),
        *cluster_ids,
        str(evidence_pack["pack_id"]),
    )
    uncited = sorted(
        evidence_id
        for evidence_id in required_citations
        if evidence_id not in cited_ids
    )
    if uncited:
        raise EvolutionAuthorityError(
            "METHOD_SCOPE_DEPENDENCY_EVIDENCE_UNCITED",
            "the G06 GateDecision must cite the validated measurement report, "
            f"dependency clusters, and EvidencePack: {uncited}",
        )

    # A candidate whose ScopeVector declares no boundary at all makes an
    # unbounded claim, and R06 already treats that as an unexamined scope axis
    # rather than a compatible one. The field set is read from the schema through
    # `scope_scalar_fields` so a renamed boundary tracks automatically instead of
    # being restated here.
    raw_scope = payload.get("scope_vector")
    if not isinstance(raw_scope, Mapping):
        raise EvolutionAuthorityError(
            "METHOD_SCOPE_DEPENDENCY_INCOMPLETE",
            "scope_vector must be a sealed object",
        )
    scope_vector = dict(raw_scope)
    try:
        validate_artifact("scope-vector", scope_vector)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "SCOPE_VECTOR_INVALID",
            "scope_vector does not satisfy the canonical ScopeVector schema",
        ) from error
    scope_body = canonical_json(scope_vector)
    scope_body_hash = sha256_hex(scope_body)
    if not any(
        receipt["content_hash"] == scope_body_hash
        and receipt["byte_size"] == len(scope_body)
        for receipt in artifact_receipts
    ):
        raise EvolutionAuthorityError(
            "SCOPE_VECTOR_RECEIPT_BINDING_INVALID",
            "the ScopeVector body must have an exact-byte ArtifactReceipt; it "
            "carries neither an identity field nor a self-hash",
        )
    try:
        scalar_fields = scope_scalar_fields()
    except CrossoverSafetyRefused as error:
        raise EvolutionAuthorityError(
            "SCOPE_VECTOR_INVALID", f"{error.code}: {error}"
        ) from error
    declared_boundaries = sorted(
        field
        for field in scalar_fields
        if scope_vector.get(field) not in (None, "")
    )
    if not declared_boundaries:
        raise EvolutionAuthorityError(
            "SCOPE_VECTOR_UNBOUNDED",
            "a candidate whose ScopeVector declares no scalar boundary makes an "
            "unbounded claim; G06 cannot certify a scope it cannot read",
        )

    # The comparability verdict is the report's own sealed status, read through
    # the schema's vocabulary rather than restated here. NOT_COMPARABLE or a
    # DIFFERENT construct means the two measurements do not measure the same
    # thing, and UNKNOWN means nobody assessed it; neither supports a positive
    # method verdict.
    incomparable_status = schema_enum_token(
        "measurement-compatibility-report", "compatibility_status", "NOT_COMPARABLE"
    )
    unknown_status = schema_enum_token(
        "measurement-compatibility-report", "compatibility_status", "UNKNOWN"
    )
    different_construct = schema_enum_token(
        "measurement-compatibility-report", "construct_equivalence", "DIFFERENT"
    )
    unknown_construct = schema_enum_token(
        "measurement-compatibility-report", "construct_equivalence", "UNKNOWN"
    )
    status = str(measurement_report["compatibility_status"])
    construct = str(measurement_report["construct_equivalence"])
    if status in (incomparable_status, unknown_status) or construct in (
        different_construct,
        unknown_construct,
    ):
        raise EvolutionAuthorityError(
            "MEASUREMENT_COMPATIBILITY_REFUSED",
            "an incomparable or unassessed measurement contract cannot support a "
            f"method/scope PASS; compatibility_status={status!r}, "
            f"construct_equivalence={construct!r}",
        )

    if (
        gate["status"] == _PASSING_GATE_STATUS
        and gate["decision"] != _PASSING_GATE_DECISION
    ):
        raise EvolutionAuthorityError(
            "METHOD_SCOPE_DEPENDENCY_PASS_UNSUPPORTED",
            "the G06 GateDecision claims PASS but its canonical decision does not",
        )

    # MeasurementCompatibilityReport.promotion_ceiling is the sealed
    # aggregation/method disposition, not a PromotionDecision ladder level.
    # Translating one vocabulary into the other here would invent a scientific
    # policy.  G06 verifies the former; G10 and PromotionDecision combine the
    # independently supplied ladder ceilings.
    return gate


def gate_g07_validation_leakage(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Verify the validation cascade, leakage audit, and evaluator qualification.

    Every document here carries a semantic self-hash, so each proves its own
    integrity and none needs the receipt-backed binding used for bodies without
    one.

    The cascade verdict is not re-derived: ``aggregate_cascade_status`` owns the
    stage-order and absent-stage rules, and it already refuses to let an
    unfinished cascade report PASS.  This node composes that verdict and adds the
    binding the aggregation does not do -- every stage result must name this
    candidate and this plan, so a coherent-looking cascade assembled from another
    candidate's stages is refused.

    Leakage is decisive and one-directional.  A detected exposure or similarity
    alert invalidates the run rather than lowering a score (EF4-I29), so any
    LeakageAudit that is not a clean PASS refuses here regardless of what the
    GateDecision claims, and an INCONCLUSIVE or NOT_RUN audit is not evidence of
    absence.

    The evaluator must be qualified for its own metamorphic and adversarial
    checks, since an unqualified evaluator's verdict is not a measurement.  The
    audit the report names must be the audit supplied, which is what stops a
    qualification report from citing some other run's clean audit.
    """

    gate_id = CANONICAL_GATE_IDS[7]
    gate = _require_gate_decision(gate_id, payload)
    if gate.get("non_waivable") is not True:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} must be non-waivable"
        )

    raw_candidate_id = payload.get("candidate_id")
    if not isinstance(raw_candidate_id, str) or not raw_candidate_id.strip():
        raise EvolutionAuthorityError(
            "VALIDATION_LEAKAGE_INCOMPLETE",
            "candidate_id must name the candidate under validation",
        )
    candidate_id = raw_candidate_id

    def sealed_document(
        key: str, kind: str, hash_field: str, code: str
    ) -> dict[str, Any]:
        raw_document = payload.get(key)
        if not isinstance(raw_document, Mapping):
            raise EvolutionAuthorityError(
                "VALIDATION_LEAKAGE_INCOMPLETE", f"{key} must be a sealed object"
            )
        document = dict(raw_document)
        try:
            validate_artifact(kind, document)
        except ContractViolation as error:
            raise EvolutionAuthorityError(
                code, f"{key} does not satisfy the canonical {kind} schema"
            ) from error
        if document.get(hash_field) != hash_excluding(document, hash_field):
            raise EvolutionAuthorityError(
                code, f"{key} does not re-derive its own {hash_field}"
            )
        return document

    cascade_plan = sealed_document(
        "cascade_plan",
        "validation-cascade-plan",
        "plan_hash",
        "VALIDATION_CASCADE_PLAN_INVALID",
    )
    try:
        rebuilt_plan = build_cascade_plan(
            candidate_class=cascade_plan["candidate_class"],
            stages=cascade_plan["stages"],
            max_total_budget=cascade_plan["max_total_budget"],
            early_stop_policy=cascade_plan["early_stop_policy"],
            cascade_plan_id=cascade_plan["cascade_plan_id"],
        )
    except (CascadeViolation, ContractViolation) as error:
        raise EvolutionAuthorityError(
            "VALIDATION_CASCADE_PLAN_INVALID",
            f"cascade_plan violates its executable budget/order contract: {error}",
        ) from error
    if rebuilt_plan != cascade_plan:
        raise EvolutionAuthorityError(
            "VALIDATION_CASCADE_PLAN_INVALID",
            "cascade_plan does not reproduce from its executable contract fields",
        )

    raw_stage_results = payload.get("stage_results")
    if (
        not isinstance(raw_stage_results, Sequence)
        or isinstance(raw_stage_results, (str, bytes, bytearray))
        or not raw_stage_results
    ):
        raise EvolutionAuthorityError(
            "VALIDATION_LEAKAGE_INCOMPLETE",
            "stage_results must be a non-empty sequence of sealed objects",
        )
    stage_results: list[dict[str, Any]] = []
    for position, raw_result in enumerate(raw_stage_results):
        if not isinstance(raw_result, Mapping):
            raise EvolutionAuthorityError(
                "VALIDATION_LEAKAGE_INCOMPLETE",
                f"stage_results[{position}] must be a sealed object",
            )
        result = dict(raw_result)
        try:
            validate_artifact("stage-evaluation-result", result)
        except ContractViolation as error:
            raise EvolutionAuthorityError(
                "STAGE_EVALUATION_RESULT_INVALID",
                f"stage_results[{position}] does not satisfy the canonical "
                "StageEvaluationResult schema",
            ) from error
        if result["result_hash"] != hash_excluding(result, "result_hash"):
            raise EvolutionAuthorityError(
                "STAGE_EVALUATION_RESULT_INVALID",
                f"stage_results[{position}] does not re-derive its own result_hash",
            )
        if str(result["candidate_id"]) != candidate_id:
            raise EvolutionAuthorityError(
                "STAGE_EVALUATION_RESULT_MISBOUND",
                f"stage_results[{position}] describes a different candidate",
            )
        if str(result["cascade_plan_id"]) != str(cascade_plan["cascade_plan_id"]):
            raise EvolutionAuthorityError(
                "STAGE_EVALUATION_RESULT_MISBOUND",
                f"stage_results[{position}] belongs to a different cascade plan",
            )
        stage_results.append(result)
    stage_result_ids = [str(result["stage_result_id"]) for result in stage_results]
    result_stage_ids = [str(result["stage_id"]) for result in stage_results]
    if len(set(stage_result_ids)) != len(stage_result_ids):
        raise EvolutionAuthorityError(
            "STAGE_EVALUATION_RESULT_INVALID",
            "stage_results must carry unique stage_result_id values",
        )
    if len(set(result_stage_ids)) != len(result_stage_ids):
        raise EvolutionAuthorityError(
            "STAGE_EVALUATION_RESULT_INVALID",
            "stage_results must contain at most one result for each stage_id",
        )

    leakage_audit = sealed_document(
        "leakage_audit", "leakage-audit", "audit_hash", "LEAKAGE_AUDIT_INVALID"
    )
    qualification_report = sealed_document(
        "evaluator_qualification_report",
        "evaluator-qualification-report",
        "report_hash",
        "EVALUATOR_QUALIFICATION_REPORT_INVALID",
    )

    cited_ids = frozenset(gate.get("evidence_ids", ()))
    required_citations = (
        str(cascade_plan["cascade_plan_id"]),
        *stage_result_ids,
        str(leakage_audit["leakage_audit_id"]),
        str(qualification_report["report_id"]),
    )
    uncited = sorted(
        evidence_id
        for evidence_id in required_citations
        if evidence_id not in cited_ids
    )
    if uncited:
        raise EvolutionAuthorityError(
            "VALIDATION_LEAKAGE_EVIDENCE_UNCITED",
            "the G07 GateDecision must cite the validated cascade plan, stage "
            f"results, LeakageAudit, and EvaluatorQualificationReport: {uncited}",
        )

    # A qualification report may only speak for the audit actually supplied.
    # Otherwise a report could cite a different run's clean audit and carry its
    # clearance across.
    if str(qualification_report["leakage_audit_id"]) != str(
        leakage_audit["leakage_audit_id"]
    ):
        raise EvolutionAuthorityError(
            "EVALUATOR_QUALIFICATION_MISBOUND",
            "the EvaluatorQualificationReport cites a different LeakageAudit than "
            "the one supplied",
        )

    # Leakage is an invalidation, not a score (EF4-I29). INCONCLUSIVE and NOT_RUN
    # are not evidence of absence, so only a clean PASS clears this gate.
    passing_audit_status = schema_enum_token("leakage-audit", "status", "PASS")
    if str(leakage_audit["status"]) != passing_audit_status:
        raise EvolutionAuthorityError(
            "HOLDOUT_LEAKAGE_UNCLEARED",
            "only a clean PASS LeakageAudit clears G07; an inconclusive or unrun "
            f"audit is not evidence of absence, status={leakage_audit['status']!r}",
        )
    if leakage_audit["detected_exposures"] or leakage_audit["similarity_alerts"]:
        raise EvolutionAuthorityError(
            "HOLDOUT_LEAKAGE_DETECTED",
            "a detected exposure or similarity alert invalidates the run rather "
            "than lowering a score; "
            f"exposures={list(leakage_audit['detected_exposures'])}, "
            f"alerts={list(leakage_audit['similarity_alerts'])}",
        )
    if leakage_audit["required_actions"]:
        raise EvolutionAuthorityError(
            "HOLDOUT_LEAKAGE_UNCLEARED",
            "a LeakageAudit with outstanding required actions has not cleared; "
            f"required_actions={list(leakage_audit['required_actions'])}",
        )

    if (
        str(qualification_report["qualification_status"])
        != _QUALIFIED_EVALUATOR_STATUS
    ):
        raise EvolutionAuthorityError(
            "EVALUATOR_UNQUALIFIED",
            "an unqualified evaluator's verdict is not a measurement; "
            f"qualification_status={qualification_report['qualification_status']!r}",
        )

    # The cascade verdict belongs to the surface that declares the stage-order and
    # absent-stage rules; a second copy here would drift from it.
    try:
        cascade_status = aggregate_cascade_status(cascade_plan, stage_results)
    except CascadeViolation as error:
        raise EvolutionAuthorityError(
            "VALIDATION_CASCADE_VIOLATED",
            f"the sealed stage results violate the cascade contract: {error}",
        ) from error
    if cascade_status != cascade_pass_status():
        raise EvolutionAuthorityError(
            "VALIDATION_CASCADE_INCOMPLETE",
            "G07 requires a fully passing validation cascade; an absent stage "
            f"counts as unrun, aggregate_status={cascade_status!r}",
        )

    # A cascade that omits any required validation surface can pass every stage
    # it declares and still prove nothing about that surface.  Class tokens are
    # read from the schema rather than restated as wire vocabulary (EF4-I22).
    #
    # Only the plan is inspected here. A declared holdout stage whose result is
    # absent is already refused above: the aggregation counts an absent stage as
    # unrun, so it can never report the passing status. Re-checking result
    # presence would be an unreachable branch that reads like a second defense.
    holdout_stage_class = _stage_class_token("holdout")
    holdout_stage_ids = frozenset(
        str(stage["stage_id"])
        for stage in cascade_plan["stages"]
        if str(stage["stage_class"]) == holdout_stage_class
    )
    if not holdout_stage_ids:
        raise EvolutionAuthorityError(
            "VALIDATION_HOLDOUT_ABSENT",
            "a cascade plan that declares no holdout stage cannot establish "
            "held-out performance, whatever its other stages report",
        )
    required_surface_classes = {
        name: _stage_class_token(name)
        for name in ("ood", "adversarial", "metamorphic")
    }
    observed_stage_classes = {
        str(stage["stage_class"]) for stage in cascade_plan["stages"]
    }
    missing_surfaces = sorted(
        name
        for name, token in required_surface_classes.items()
        if token not in observed_stage_classes
    )
    if missing_surfaces:
        raise EvolutionAuthorityError(
            "VALIDATION_REQUIRED_STAGE_ABSENT",
            "a VALIDATION_SCREENED claim requires explicit passing OOD, "
            "adversarial, and metamorphic stages; "
            f"missing={missing_surfaces}",
        )

    if (
        gate["status"] == _PASSING_GATE_STATUS
        and gate["decision"] != _PASSING_GATE_DECISION
    ):
        raise EvolutionAuthorityError(
            "VALIDATION_LEAKAGE_PASS_UNSUPPORTED",
            "the G07 GateDecision claims PASS but its canonical decision does not",
        )

    # Each stage's sealed pass_rule owns its threshold.  The qualification report
    # records the independent evaluator-level determination, so this gate does
    # not reinterpret raw pass rates with a second invented cutoff.
    return gate


def gate_g08_adaptive_statistics(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Verify adaptive statistics and bind native holdout/replication records.

    The three canonical statistical documents are independently self-hashed, so
    they do not need the phase-E receipt-backed binding used for documents with
    no semantic self-hash.  ``build_search_statistics_record`` supplies the
    existing family/candidate and test-count consistency checks; its ad-hoc
    return is never accepted from the caller as evidence.

    Native evolution records concealed verifier consumption as a public-safe
    ``hidden_evaluation``: an opaque verifier-result hash plus a canonical
    StageEvaluationResult, never hidden bytes or raw diagnostics.  V1 records
    replication truthfully as StageEvaluationResult(status=NOT_RUN), not a
    fabricated ReplicationResult.  Both existing runtime records join the
    statistical set here.
    """

    gate_id = CANONICAL_GATE_IDS[8]
    gate = _require_gate_decision(gate_id, payload)
    if gate.get("non_waivable") is not True:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} must be non-waivable"
        )

    def validated_evidence(
        key: str,
        kind: str,
        hash_field: str,
        *,
        invalid_code: str,
        hash_code: str,
    ) -> dict[str, Any]:
        # The three statistical documents are what G08 exists to weigh, so an
        # absent one is incomplete evidence for a decidable question -- not an
        # unratified contract. Only the scalar context below is a SPEC_GAP,
        # because nothing in the node input contract carries it.
        raw_document = payload.get(key)
        if not isinstance(raw_document, Mapping):
            raise EvolutionAuthorityError(
                "ADAPTIVE_STATISTICS_INCOMPLETE",
                f"{key} must be a sealed object",
            )
        document = dict(raw_document)
        try:
            validate_artifact(kind, document)
        except ContractViolation as error:
            raise EvolutionAuthorityError(invalid_code, str(error)) from error
        if document.get(hash_field) != hash_excluding(document, hash_field):
            raise EvolutionAuthorityError(hash_code, f"{hash_field} mismatch")
        return document

    sequential_ledger = validated_evidence(
        "sequential_testing_ledger",
        "sequential-testing-ledger",
        "ledger_hash",
        invalid_code="SEQUENTIAL_TESTING_LEDGER_INVALID",
        hash_code="SEQUENTIAL_TESTING_LEDGER_HASH_MISMATCH",
    )
    multiplicity_adjustment = validated_evidence(
        "multiple_testing_adjustment",
        "multiple-testing-adjustment",
        "adjustment_hash",
        invalid_code="MULTIPLE_TESTING_ADJUSTMENT_INVALID",
        hash_code="MULTIPLE_TESTING_ADJUSTMENT_HASH_MISMATCH",
    )
    selective_report = validated_evidence(
        "selective_inference_report",
        "selective-inference-report",
        "report_hash",
        invalid_code="SELECTIVE_INFERENCE_REPORT_INVALID",
        hash_code="SELECTIVE_INFERENCE_REPORT_HASH_MISMATCH",
    )

    raw_hidden_evaluation = payload.get("hidden_evaluation")
    if not isinstance(raw_hidden_evaluation, Mapping):
        raise EvolutionAuthorityError(
            "ADAPTIVE_STATISTICS_INCOMPLETE",
            "hidden_evaluation must be the public-safe native verifier record",
        )
    hidden_evaluation = dict(raw_hidden_evaluation)
    expected_hidden_fields = {
        "candidate_id",
        "hidden_result_hash",
        "hidden_verifier_passed",
        "public_simulation_fitness_passed",
        "stage_result",
        "status",
    }
    if set(hidden_evaluation) != expected_hidden_fields:
        raise EvolutionAuthorityError(
            "HOLDOUT_CONSUMPTION_INVALID",
            "hidden_evaluation must expose only the native public-safe fields",
        )
    hidden_result_hash = hidden_evaluation.get("hidden_result_hash")
    if not isinstance(hidden_result_hash, str) or not is_schema_digest(
        hidden_result_hash
    ):
        raise EvolutionAuthorityError(
            "HOLDOUT_CONSUMPTION_INVALID",
            "hidden_evaluation carries no valid opaque verifier-result hash",
        )
    raw_hidden_stage = hidden_evaluation.get("stage_result")
    if not isinstance(raw_hidden_stage, Mapping):
        raise EvolutionAuthorityError(
            "HOLDOUT_CONSUMPTION_INVALID",
            "hidden_evaluation carries no StageEvaluationResult",
        )
    hidden_stage = dict(raw_hidden_stage)
    try:
        validate_artifact("stage-evaluation-result", hidden_stage)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "HOLDOUT_CONSUMPTION_INVALID",
            "hidden StageEvaluationResult is not canonical",
        ) from error
    if hidden_stage["result_hash"] != hash_excluding(hidden_stage, "result_hash"):
        raise EvolutionAuthorityError(
            "HOLDOUT_CONSUMPTION_INVALID",
            "hidden StageEvaluationResult does not re-derive its hash",
        )

    raw_replication_stage = payload.get("replication_stage_result")
    if not isinstance(raw_replication_stage, Mapping):
        raise EvolutionAuthorityError(
            "ADAPTIVE_STATISTICS_INCOMPLETE",
            "replication_stage_result must record the v1 replication status",
        )
    replication_stage = dict(raw_replication_stage)
    try:
        validate_artifact("stage-evaluation-result", replication_stage)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "REPLICATION_STATUS_ARTIFACT_INVALID",
            "replication_stage_result is not canonical",
        ) from error
    if replication_stage["result_hash"] != hash_excluding(
        replication_stage, "result_hash"
    ):
        raise EvolutionAuthorityError(
            "REPLICATION_STATUS_ARTIFACT_INVALID",
            "replication_stage_result does not re-derive its hash",
        )

    def required_text(key: str) -> str:
        value = _context_or_spec_gap(payload, key, gate_id=gate_id)
        if not isinstance(value, str) or not value.strip():
            raise EvolutionAuthorityError(
                "ADAPTIVE_STATISTICS_INCOMPLETE",
                f"adaptive-search evidence lacks {key}",
            )
        return value

    family_id = required_text("family_id")
    candidate_id = required_text("candidate_id")
    if (
        hidden_evaluation.get("candidate_id") != candidate_id
        or hidden_stage.get("candidate_id") != candidate_id
        or replication_stage.get("candidate_id") != candidate_id
    ):
        raise EvolutionAuthorityError(
            "ADAPTIVE_STATISTICS_INCONSISTENT",
            "statistical, hidden-verifier, and replication-status evidence must "
            "describe one candidate",
        )
    hidden_metrics = hidden_stage.get("metric_values")
    if (
        hidden_evaluation.get("hidden_verifier_passed") is not True
        or hidden_evaluation.get("public_simulation_fitness_passed") is not True
        or hidden_evaluation.get("status") != WireToken.COMPLETED.value
        or hidden_stage.get("status") != WireToken.PASS.value
        or not str(hidden_stage.get("stage_id", "")).startswith("hidden_")
        or not isinstance(hidden_metrics, Mapping)
        or hidden_metrics.get("verifier_result_hash") != hidden_result_hash
        or not hidden_stage.get("artifact_ids")
    ):
        raise EvolutionAuthorityError(
            "HOLDOUT_CONSUMPTION_INVALID",
            "the native hidden-verifier record does not prove a passing consumed "
            "result for the exact public candidate binding",
        )
    if (
        replication_stage.get("stage_id") != WireToken.LOWER_REPLICATION.value
        or replication_stage.get("status") != WireToken.NOT_RUN.value
        or replication_stage.get("metric_values") != {}
        or replication_stage.get("artifact_ids") != []
        or replication_stage.get("effect_receipt_ids") != []
    ):
        raise EvolutionAuthorityError(
            "REPLICATION_STATUS_ARTIFACT_INVALID",
            "v1 replication must be NOT_RUN without fabricated metrics, "
            "artifacts, effects, or ReplicationResult",
        )

    try:
        search_record = build_search_statistics_record(
            evolution_run_id=gate["run_id"],
            family_id=family_id,
            candidate_id=candidate_id,
            sequential_ledger=sequential_ledger,
            multiplicity_adjustment=multiplicity_adjustment,
            selective_report=selective_report,
            hidden_exposure_log_id=hidden_result_hash,
            candidate_lineage_id=required_text("candidate_lineage_id"),
            replication_status_artifact_id=str(
                replication_stage["stage_result_id"]
            ),
            record_id=f"{gate['gate_id']}-SEARCH-STATISTICS",
            created_at=gate["evaluated_at"],
        )
    except (SearchStatisticsIncomplete, TypeError, ValueError) as error:
        raise EvolutionAuthorityError(
            "ADAPTIVE_STATISTICS_INCONSISTENT",
            "the sealed statistical documents do not describe one candidate/"
            "family with a sufficient multiplicity test count",
        ) from error

    ledger_selection_events = tuple(sequential_ledger["selection_events"])
    report_selection_events = tuple(selective_report["selection_events"])
    ledger_event_iterator = iter(ledger_selection_events)
    selection_path_is_recorded = all(
        any(ledger_event == report_event for ledger_event in ledger_event_iterator)
        for report_event in report_selection_events
    )
    if not selection_path_is_recorded:
        raise EvolutionAuthorityError(
            "ADAPTIVE_STATISTICS_SELECTION_PATH_INVALID",
            "the selected winner's complete selection path must be recorded in "
            "both the sequential ledger and selective-inference report",
        )

    cited_ids = frozenset(gate.get("evidence_ids", ()))
    required_citations = (
        sequential_ledger["ledger_id"],
        multiplicity_adjustment["adjustment_id"],
        selective_report["report_id"],
        hidden_stage["stage_result_id"],
        replication_stage["stage_result_id"],
    )
    uncited = [
        evidence_id
        for evidence_id in required_citations
        if evidence_id not in cited_ids
    ]
    if uncited:
        raise EvolutionAuthorityError(
            "ADAPTIVE_STATISTICS_EVIDENCE_UNCITED",
            "the G08 GateDecision must cite the validated SequentialTestingLedger, "
            "MultipleTestingAdjustment, SelectiveInferenceReport, hidden stage, "
            f"and replication-status stage: {uncited}",
        )

    if gate["status"] == _PASSING_GATE_STATUS and (
        gate["decision"] != _PASSING_GATE_DECISION
        or not search_permits_promotion(search_record)
    ):
        raise EvolutionAuthorityError(
            "ADAPTIVE_STATISTICS_PASS_UNSUPPORTED",
            "the G08 GateDecision claims PASS but the validated multiplicity and "
            "selection-aware evidence does not permit promotion",
        )

    return gate


def gate_g09_red_queen(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Re-derive adversarial survival from sealed challenge bodies.

    ``ChallengeResult`` and ``RedQueenRound`` each carry a semantic self-hash, so
    they prove their own integrity.  ``ChallengeGenome`` does not, and the
    ``RedQueenResult`` phase-E kind does not declare which body it carries, so
    genome bodies are bound by exact-byte ``ArtifactReceipt`` -- the same carrier
    G04 uses for bodies with no phase-E kind of their own -- instead of guessing
    an interpretation of that kind.

    No ordering over ``severity`` is ratified anywhere, and nothing selects one
    result as decisive, so this node does not pick a "strongest" challenge.  It
    requires the candidate to have won every executed match through
    ``survived_challenges``, which is stronger than any ordering could be: a
    verdict that survives all relevant adverse results also survives whichever
    one is later declared strongest.

    An adverse result is not automatically a refutation.  ``refutation_stands``
    owns the replication threshold EF4-I52 requires, so a replicated adverse
    result refuses as an established refutation while a single one refuses as
    owing a rerun.  Neither reads as survival.

    The round is rebuilt through ``build_red_queen_round``, which derives the
    survivor and refuted sets from the results themselves.  A caller-declared
    survivor list therefore cannot enter a candidate that no challenge faced,
    and the rebuild also enforces the overfit-check requirement the schema
    leaves optional.

    Claim relevance (EF4-I52) crosses two identity spaces: a result names
    ``target_candidate_id`` while a genome names ``target_genome_id``.  The
    sealed ``CandidateLineage`` joins them by carrying ``candidate_id`` beside
    the ``lineage_id`` its candidate genome also carries, so the join is
    verified against phase-E bodies rather than assumed from string equality.
    """

    gate_id = CANONICAL_GATE_IDS[9]
    gate = _require_gate_decision(gate_id, payload)
    if gate.get("non_waivable") is not True:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} must be non-waivable"
        )

    raw_target = payload.get("target_candidate_id")
    if not isinstance(raw_target, str) or not raw_target.strip():
        raise EvolutionAuthorityError(
            "RED_QUEEN_INCOMPLETE",
            "target_candidate_id must name the candidate under challenge",
        )
    target_candidate_id = raw_target

    def sealed_bodies(key: str, kind: str, code: str) -> list[dict[str, Any]]:
        raw_documents = payload.get(key)
        if (
            not isinstance(raw_documents, Sequence)
            or isinstance(raw_documents, (str, bytes, bytearray))
            or not raw_documents
        ):
            raise EvolutionAuthorityError(
                "RED_QUEEN_INCOMPLETE",
                f"{key} must be a non-empty sequence of sealed objects",
            )
        documents: list[dict[str, Any]] = []
        for position, raw_document in enumerate(raw_documents):
            if not isinstance(raw_document, Mapping):
                raise EvolutionAuthorityError(
                    "RED_QUEEN_INCOMPLETE",
                    f"{key}[{position}] must be a sealed object",
                )
            document = dict(raw_document)
            try:
                validate_artifact(kind, document)
            except ContractViolation as error:
                raise EvolutionAuthorityError(
                    code,
                    f"{key}[{position}] does not satisfy the canonical {kind} schema",
                ) from error
            documents.append(document)
        return documents

    challenge_results = sealed_bodies(
        "challenge_results", "challenge-result", "CHALLENGE_RESULT_INVALID"
    )
    for position, result in enumerate(challenge_results):
        if result["result_hash"] != hash_excluding(result, "result_hash"):
            raise EvolutionAuthorityError(
                "CHALLENGE_RESULT_INVALID",
                f"challenge_results[{position}] does not re-derive its result_hash",
            )
    result_ids = [str(result["challenge_result_id"]) for result in challenge_results]
    if len(set(result_ids)) != len(result_ids):
        raise EvolutionAuthorityError(
            "CHALLENGE_RESULT_INVALID",
            "challenge_results must carry unique challenge_result_id values",
        )

    # `build_challenge_result` refuses an irreproducible refutation, but these
    # bodies arrive as data rather than through that builder, so the rule is
    # re-checked here on the sealed bytes.
    irreproducible = sorted(
        str(result["challenge_result_id"])
        for result in challenge_results
        if str(result["outcome"]) in ADVERSE_OUTCOMES
        and not result["reproduction_artifact_ids"]
    )
    if irreproducible:
        raise EvolutionAuthorityError(
            "RED_QUEEN_REPRODUCTION_MISSING",
            "an adverse challenge result must carry reproduction evidence; "
            f"irreproducible={irreproducible}",
        )

    challenge_genomes = sealed_bodies(
        "challenge_genomes", "challenge-genome", "CHALLENGE_GENOME_INVALID"
    )
    genome_ids = [str(genome["challenge_genome_id"]) for genome in challenge_genomes]
    if len(set(genome_ids)) != len(genome_ids):
        raise EvolutionAuthorityError(
            "CHALLENGE_GENOME_INVALID",
            "challenge_genomes must carry unique challenge_genome_id values",
        )

    artifact_receipts = sealed_bodies(
        "artifact_receipts", "artifact-receipt", "RED_QUEEN_RECEIPT_INVALID"
    )
    promotion_pack = build_promotion_pack(
        {
            "phase_artifact_set": _context_or_spec_gap(
                payload, "phase_artifact_set", gate_id=gate_id
            )
        }
    )
    receipt_set_entries = [
        artifact
        for artifact in promotion_pack["required_artifacts"]
        if artifact["kind"] == "ArtifactReceipts"
    ]
    if len(receipt_set_entries) != 1:
        raise EvolutionAuthorityError(
            "RED_QUEEN_RECEIPT_BINDING_INVALID",
            "the receipt-verified promotion pack must contain exactly one "
            "ArtifactReceipts entry",
        )
    if (
        sha256_hex(canonical_json(artifact_receipts))
        != receipt_set_entries[0]["content_hash"]
    ):
        raise EvolutionAuthorityError(
            "RED_QUEEN_RECEIPT_BINDING_INVALID",
            "the ArtifactReceipts body does not reproduce its receipt-verified "
            "phase-E content hash",
        )
    for genome in challenge_genomes:
        body = canonical_json(genome)
        body_hash = sha256_hex(body)
        if not any(
            receipt["content_hash"] == body_hash
            and receipt["byte_size"] == len(body)
            for receipt in artifact_receipts
        ):
            raise EvolutionAuthorityError(
                "CHALLENGE_GENOME_RECEIPT_BINDING_INVALID",
                f"ChallengeGenome {genome['challenge_genome_id']!r} must have an "
                "exact-byte ArtifactReceipt",
            )

    unresolved_genome_ids = sorted(
        str(result["challenge_genome_id"])
        for result in challenge_results
        if str(result["challenge_genome_id"]) not in set(genome_ids)
    )
    if unresolved_genome_ids:
        raise EvolutionAuthorityError(
            "CHALLENGE_GENOME_UNRESOLVED",
            "every challenge result must resolve to a sealed ChallengeGenome; "
            f"unresolved={unresolved_genome_ids}",
        )

    raw_round = payload.get("red_queen_round")
    if not isinstance(raw_round, Mapping):
        raise EvolutionAuthorityError(
            "RED_QUEEN_INCOMPLETE", "red_queen_round must be a sealed object"
        )
    red_queen_round = dict(raw_round)
    try:
        validate_artifact("red-queen-round", red_queen_round)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "RED_QUEEN_ROUND_INVALID",
            "red_queen_round does not satisfy the canonical RedQueenRound schema",
        ) from error
    if red_queen_round["round_hash"] != hash_excluding(red_queen_round, "round_hash"):
        raise EvolutionAuthorityError(
            "RED_QUEEN_ROUND_INVALID",
            "red_queen_round does not re-derive its own round_hash",
        )
    if red_queen_round["evolution_run_id"] != gate["run_id"]:
        raise EvolutionAuthorityError(
            "RED_QUEEN_ROUND_MISMATCH",
            "the RedQueenRound records a different evolution run than the "
            "GateDecision",
        )
    if target_candidate_id not in tuple(red_queen_round["hypothesis_candidate_ids"]):
        raise EvolutionAuthorityError(
            "RED_QUEEN_ROUND_MISMATCH",
            "the challenged candidate is not among the round's hypothesis "
            "candidates",
        )
    if set(red_queen_round["match_ids"]) != set(result_ids):
        raise EvolutionAuthorityError(
            "RED_QUEEN_ROUND_MISMATCH",
            "the RedQueenRound must enumerate exactly the supplied challenge "
            "results",
        )
    if set(red_queen_round["challenge_candidate_ids"]) != set(genome_ids):
        raise EvolutionAuthorityError(
            "RED_QUEEN_ROUND_MISMATCH",
            "the RedQueenRound must enumerate exactly the supplied challenge "
            "genomes",
        )

    # Survivor and refuted membership is derived by the owning surface from the
    # results, never accepted from the round body.
    try:
        rebuilt_round = build_red_queen_round(
            evolution_run_id=str(red_queen_round["evolution_run_id"]),
            generation=int(red_queen_round["generation"]),
            hypothesis_candidate_ids=list(red_queen_round["hypothesis_candidate_ids"]),
            challenge_candidate_ids=list(red_queen_round["challenge_candidate_ids"]),
            results=challenge_results,
            challenge_overfit_checks=list(red_queen_round["challenge_overfit_checks"]),
            new_boundary_condition_ids=list(
                red_queen_round["new_boundary_condition_ids"]
            ),
            match_ids=list(red_queen_round["match_ids"]),
            round_id=str(red_queen_round["round_id"]),
        )
    except (ChallengeContractViolation, ContractViolation) as error:
        raise EvolutionAuthorityError(
            "RED_QUEEN_ROUND_INVALID",
            f"the RedQueenRound cannot be rebuilt from its own matches: {error}",
        ) from error
    if rebuilt_round != red_queen_round:
        raise EvolutionAuthorityError(
            "RED_QUEEN_ROUND_MISMATCH",
            "the RedQueenRound survivor and refuted sets do not derive from the "
            "sealed challenge results",
        )

    cited_ids = frozenset(gate.get("evidence_ids", ()))
    required_citations = (
        *result_ids,
        *genome_ids,
        str(red_queen_round["round_id"]),
    )
    uncited = sorted(
        evidence_id
        for evidence_id in required_citations
        if evidence_id not in cited_ids
    )
    if uncited:
        raise EvolutionAuthorityError(
            "RED_QUEEN_EVIDENCE_UNCITED",
            "the G09 GateDecision must cite every validated challenge result, "
            f"challenge genome, and round: {uncited}",
        )

    unresolved = sorted(
        str(result["challenge_result_id"])
        for result in unresolved_matches(challenge_results)
        if str(result["target_candidate_id"]) == target_candidate_id
    )
    if unresolved:
        raise EvolutionAuthorityError(
            "RED_QUEEN_CHALLENGE_UNRESOLVED",
            "a crashed or inconclusive match resolves nothing and may not be "
            f"read as survival; unresolved={unresolved}",
        )

    adverse = partition_adverse_outcomes(challenge_results)
    adverse_genome_ids = sorted(
        {
            str(result["challenge_genome_id"])
            for result in challenge_results
            if str(result["target_candidate_id"]) == target_candidate_id
            and str(result["outcome"]) in ADVERSE_OUTCOMES
        }
    )
    # EF4-I52 requires an apparent failure to replicate before it counts as a
    # refutation, and `refutation_stands` owns that threshold.  A replicated
    # adverse result is an established refutation; a single one is neither that
    # nor survival, so the two get separate codes.  Collapsing them would either
    # let an unreplicated flake retract a hypothesis or let an established
    # refutation read as an open question.
    standing_refutations = sorted(
        genome_id
        for genome_id in adverse_genome_ids
        if refutation_stands(genome_id, target_candidate_id, challenge_results)
    )
    if standing_refutations:
        raise EvolutionAuthorityError(
            "RED_QUEEN_REFUTATION_STANDS",
            "a replicated adverse challenge result is an established refutation "
            "and cannot support a Red Queen PASS; "
            f"refuted={target_candidate_id in adverse['refuted']}, "
            f"scope_restricted={target_candidate_id in adverse['scope_restricted']}, "
            f"replicated_refutations={standing_refutations}",
        )
    if adverse_genome_ids:
        raise EvolutionAuthorityError(
            "RED_QUEEN_REFUTATION_UNREPLICATED",
            "an unreplicated adverse challenge result is neither survival nor an "
            "established refutation; it owes a rerun before either verdict, "
            f"adverse_challenges={adverse_genome_ids}",
        )

    if not survived_challenges(target_candidate_id, challenge_results):
        raise EvolutionAuthorityError(
            "RED_QUEEN_SURVIVAL_UNPROVEN",
            "the candidate must face at least one executed challenge and win "
            "every match; an unchallenged candidate earns no robustness credit",
        )

    # Survival is proven against results that name `target_candidate_id`, but
    # EF4-I52 also requires the challenge to be claim-relevant, and a
    # ChallengeGenome names `target_genome_id` instead.  Those two identity
    # spaces are joined by CandidateLineage, which carries `candidate_id` and
    # `lineage_id`, against a candidate genome that carries the same
    # `lineage_id`.  Both bodies are sealed phase-E kinds, so the join is
    # verified rather than assumed: nothing here presumes that a candidate ID and
    # a genome ID are the same string.
    def receipt_bound_body(key: str, kind: str, schema: str, code: str) -> dict[
        str, Any
    ]:
        raw_document = payload.get(key)
        if not isinstance(raw_document, Mapping):
            raise EvolutionAuthorityError(
                "RED_QUEEN_INCOMPLETE", f"{key} must be a sealed object"
            )
        document = dict(raw_document)
        try:
            validate_artifact(schema, document)
        except ContractViolation as error:
            raise EvolutionAuthorityError(
                code, f"{key} does not satisfy the canonical {schema} schema"
            ) from error
        sealed_hashes = {
            artifact["content_hash"]
            for artifact in promotion_pack["required_artifacts"]
            if artifact["kind"] == kind
        }
        if sha256_hex(canonical_json(document)) not in sealed_hashes:
            raise EvolutionAuthorityError(
                f"{code}_RECEIPT_BINDING_INVALID",
                f"the {key} body does not reproduce a receipt-verified phase-E "
                f"{kind} content hash",
            )
        return document

    candidate_genome = receipt_bound_body(
        "candidate_genome",
        "CandidateGenome",
        "hypothesis-genome",
        "CHALLENGE_TARGET_GENOME_INVALID",
    )
    candidate_lineage = receipt_bound_body(
        "candidate_lineage",
        "CandidateLineage",
        "candidate-lineage",
        "CHALLENGE_TARGET_LINEAGE_INVALID",
    )
    if (
        str(candidate_lineage["candidate_id"]) != target_candidate_id
        or str(candidate_lineage["lineage_id"]) != str(candidate_genome["lineage_id"])
    ):
        raise EvolutionAuthorityError(
            "CHALLENGE_TARGET_UNRESOLVED",
            "the sealed CandidateLineage must resolve the challenged candidate to "
            "the supplied candidate genome",
        )
    target_genome_id = str(candidate_genome["genome_id"])
    genomes_by_id = {
        str(genome["challenge_genome_id"]): genome for genome in challenge_genomes
    }
    irrelevant = sorted(
        {
            str(result["challenge_genome_id"])
            for result in challenge_results
            if str(result["target_candidate_id"]) == target_candidate_id
            and str(genomes_by_id[str(result["challenge_genome_id"])]["target_genome_id"])
            != target_genome_id
        }
    )
    if irrelevant:
        raise EvolutionAuthorityError(
            "RED_QUEEN_CHALLENGE_IRRELEVANT",
            "a challenge that attacks a different genome proves nothing about "
            f"this candidate; irrelevant={irrelevant}",
        )

    if (
        gate["status"] == _PASSING_GATE_STATUS
        and gate["decision"] != _PASSING_GATE_DECISION
    ):
        raise EvolutionAuthorityError(
            "RED_QUEEN_PASS_UNSUPPORTED",
            "the G09 GateDecision claims PASS but its canonical decision does not",
        )

    return gate


def gate_g10_replication_ceiling(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Verify replication evidence integrity before final ceiling derivation.

    ReplicationPlan and ReplicationResult each carry a semantic self-hash.

    The rule this node can enforce is the one the charter states plainly: a
    missing replication result may not be represented by an empty array and then
    read as no restriction.  So a declared status of ``NOT_RUN`` must come with no
    results, any other declared status must come with results that agree with it,
    and ``REPLICATED`` may not be claimed while a result blocks or lowers
    promotion.  V1's truthful no-replication path also requires the native
    ``StageEvaluationResult(status=NOT_RUN)`` and refuses any fabricated metric,
    artifact, effect, or ``ReplicationResult``.  The final PromotionDecision
    derives the actual minimum ceiling; this gate authorizes only the evidence
    used by that derivation.
    """

    gate_id = CANONICAL_GATE_IDS[10]
    gate = _require_gate_decision(gate_id, payload)
    if gate.get("non_waivable") is not True:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} must be non-waivable"
        )

    raw_candidate_id = payload.get("candidate_id")
    if not isinstance(raw_candidate_id, str) or not raw_candidate_id.strip():
        raise EvolutionAuthorityError(
            "REPLICATION_CEILING_INCOMPLETE",
            "candidate_id must name the candidate whose ceiling is computed",
        )
    candidate_id = raw_candidate_id

    declared_status = payload.get("replication_status")
    status_vocabulary = tuple(
        default_registry()
        .document("promotion-decision")
        .get("properties", {})
        .get("replication_status", {})
        .get("enum", ())
    )
    if not status_vocabulary:
        raise EvolutionAuthorityError(
            "VOCABULARY_DRIFT",
            "promotion-decision no longer declares a replication_status vocabulary",
        )
    if declared_status not in status_vocabulary:
        raise EvolutionAuthorityError(
            "REPLICATION_STATUS_INVALID",
            "replication_status must be one of the canonical PromotionDecision "
            f"values {list(status_vocabulary)}",
        )

    raw_plan = payload.get("replication_plan")
    if not isinstance(raw_plan, Mapping):
        raise EvolutionAuthorityError(
            "REPLICATION_CEILING_INCOMPLETE",
            "replication_plan must be a sealed object",
        )
    replication_plan = dict(raw_plan)
    try:
        validate_artifact("replication-plan", replication_plan)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "REPLICATION_PLAN_INVALID",
            "replication_plan does not satisfy the canonical ReplicationPlan schema",
        ) from error
    if replication_plan["plan_hash"] != hash_excluding(replication_plan, "plan_hash"):
        raise EvolutionAuthorityError(
            "REPLICATION_PLAN_INVALID",
            "replication_plan does not re-derive its own plan_hash",
        )
    if str(replication_plan["candidate_id"]) != candidate_id:
        raise EvolutionAuthorityError(
            "REPLICATION_PLAN_MISBOUND",
            "the ReplicationPlan describes a different candidate",
        )

    raw_results = payload.get("replication_results")
    if (
        not isinstance(raw_results, Sequence)
        or isinstance(raw_results, (str, bytes, bytearray))
    ):
        raise EvolutionAuthorityError(
            "REPLICATION_CEILING_INCOMPLETE",
            "replication_results must be a sequence of sealed objects, empty only "
            "when the declared status is NOT_RUN",
        )
    replication_results: list[dict[str, Any]] = []
    for position, raw_result in enumerate(raw_results):
        if not isinstance(raw_result, Mapping):
            raise EvolutionAuthorityError(
                "REPLICATION_CEILING_INCOMPLETE",
                f"replication_results[{position}] must be a sealed object",
            )
        result = dict(raw_result)
        try:
            validate_artifact("replication-result", result)
        except ContractViolation as error:
            raise EvolutionAuthorityError(
                "REPLICATION_RESULT_INVALID",
                f"replication_results[{position}] does not satisfy the canonical "
                "ReplicationResult schema",
            ) from error
        if result["result_hash"] != hash_excluding(result, "result_hash"):
            raise EvolutionAuthorityError(
                "REPLICATION_RESULT_INVALID",
                f"replication_results[{position}] does not re-derive its own "
                "result_hash",
            )
        if str(result["candidate_id"]) != candidate_id:
            raise EvolutionAuthorityError(
                "REPLICATION_RESULT_MISBOUND",
                f"replication_results[{position}] describes a different candidate",
            )
        if str(result["replication_plan_id"]) != str(
            replication_plan["replication_plan_id"]
        ):
            raise EvolutionAuthorityError(
                "REPLICATION_RESULT_MISBOUND",
                f"replication_results[{position}] belongs to a different "
                "ReplicationPlan",
            )
        replication_results.append(result)
    result_ids = [
        str(result["replication_result_id"]) for result in replication_results
    ]
    if len(set(result_ids)) != len(result_ids):
        raise EvolutionAuthorityError(
            "REPLICATION_RESULT_INVALID",
            "replication_results must carry unique replication_result_id values",
        )

    # The charter is explicit that a missing replication result may not be
    # represented by an empty array and then treated as no restriction. NOT_RUN
    # with results, and any other status without them, are both that failure.
    not_run_status = schema_enum_token(
        "promotion-decision", "replication_status", "NOT_RUN"
    )
    if declared_status == not_run_status and replication_results:
        raise EvolutionAuthorityError(
            "REPLICATION_STATUS_CONTRADICTED",
            "a NOT_RUN replication status cannot carry ReplicationResults; "
            f"results={sorted(result_ids)}",
        )
    if declared_status != not_run_status and not replication_results:
        raise EvolutionAuthorityError(
            "REPLICATION_STATUS_UNRESOLVED",
            f"a declared status of {declared_status!r} needs a resolving "
            "ReplicationResult; an empty array is not evidence of replication",
        )

    replication_stage: dict[str, Any] | None = None
    if declared_status == not_run_status:
        raw_replication_stage = payload.get("replication_stage_result")
        if not isinstance(raw_replication_stage, Mapping):
            raise EvolutionAuthorityError(
                "REPLICATION_CEILING_INCOMPLETE",
                "NOT_RUN requires the native replication StageEvaluationResult",
            )
        replication_stage = dict(raw_replication_stage)
        try:
            validate_artifact("stage-evaluation-result", replication_stage)
        except ContractViolation as error:
            raise EvolutionAuthorityError(
                "REPLICATION_STATUS_ARTIFACT_INVALID",
                "replication_stage_result is not canonical",
            ) from error
        if replication_stage["result_hash"] != hash_excluding(
            replication_stage, "result_hash"
        ):
            raise EvolutionAuthorityError(
                "REPLICATION_STATUS_ARTIFACT_INVALID",
                "replication_stage_result does not re-derive its hash",
            )
        if replication_stage.get("candidate_id") != candidate_id:
            raise EvolutionAuthorityError(
                "REPLICATION_RESULT_MISBOUND",
                "replication_stage_result describes a different candidate",
            )
        if (
            replication_stage.get("stage_id") != WireToken.LOWER_REPLICATION.value
            or replication_stage.get("status") != WireToken.NOT_RUN.value
            or replication_stage.get("metric_values") != {}
            or replication_stage.get("artifact_ids") != []
            or replication_stage.get("effect_receipt_ids") != []
        ):
            raise EvolutionAuthorityError(
                "REPLICATION_STATUS_ARTIFACT_INVALID",
                "v1 replication must be NOT_RUN without fabricated metrics, "
                "artifacts, effects, or ReplicationResult",
            )

    observed_statuses = frozenset(
        str(result["status"]) for result in replication_results
    )
    if replication_results and declared_status not in observed_statuses:
        raise EvolutionAuthorityError(
            "REPLICATION_STATUS_CONTRADICTED",
            f"the declared status {declared_status!r} is not reported by any "
            f"sealed ReplicationResult; observed={sorted(observed_statuses)}",
        )

    replicated_status = schema_enum_token(
        "promotion-decision", "replication_status", "REPLICATED"
    )
    blocking_effects = frozenset(
        {
            schema_enum_token("replication-result", "promotion_effect", "BLOCK"),
            schema_enum_token("replication-result", "promotion_effect", "LOWER"),
        }
    )
    obstructing = sorted(
        str(result["replication_result_id"])
        for result in replication_results
        if str(result["promotion_effect"]) in blocking_effects
    )
    if declared_status == replicated_status and obstructing:
        raise EvolutionAuthorityError(
            "REPLICATION_STATUS_CONTRADICTED",
            "REPLICATED cannot be claimed while a sealed ReplicationResult lowers "
            f"or blocks promotion; obstructing={obstructing}",
        )

    cited_ids = frozenset(gate.get("evidence_ids", ()))
    required_citations = [
        str(replication_plan["replication_plan_id"]),
        *result_ids,
    ]
    if replication_stage is not None:
        required_citations.append(str(replication_stage["stage_result_id"]))
    uncited = sorted(
        evidence_id
        for evidence_id in required_citations
        if evidence_id not in cited_ids
    )
    if uncited:
        raise EvolutionAuthorityError(
            "REPLICATION_CEILING_EVIDENCE_UNCITED",
            "the G10 GateDecision must cite the validated ReplicationPlan and "
            f"every ReplicationResult: {uncited}",
        )

    if (
        gate["status"] == _PASSING_GATE_STATUS
        and gate["decision"] != _PASSING_GATE_DECISION
    ):
        raise EvolutionAuthorityError(
            "REPLICATION_CEILING_PASS_UNSUPPORTED",
            "the G10 GateDecision claims PASS but its canonical decision does not",
        )

    return gate


def gate_g11_parliament(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Verify the complete sealed Parliament docket and return its gate.

    Adjudication, CouncilBrief, and MinorityReport each carry a semantic
    self-hash, so each proves its own integrity.

    Three properties are enforced here that a schema cannot state on its own.
    Deliberation is not authority: ``recommendation_is_binding`` is the owning
    surface's always-false predicate, and a Parliament that reported its
    recommendation as binding is refused.  Dissent cannot be dropped: every
    minority report the adjudication references must be supplied exactly once
    for the same run, so fan-in cannot hide dropped or foreign dissent
    (EF4-I26, EF4-I49).  And briefs must actually be blind, because a council
    that read each other's positions produces one correlated opinion rather
    than independent review.

    Majority vote cannot promote, so the adjudication's own recommendation is
    read as deliberation only and never converted into a PASS here.
    """

    gate_id = CANONICAL_GATE_IDS[11]
    gate = _require_gate_decision(gate_id, payload)
    if gate.get("non_waivable") is not True:
        raise EvolutionAuthorityError(
            "GATE_DECISION_INVALID", f"{gate_id} must be non-waivable"
        )

    raw_hypothesis_id = payload.get("hypothesis_id")
    if not isinstance(raw_hypothesis_id, str) or not raw_hypothesis_id.strip():
        raise EvolutionAuthorityError(
            "PARLIAMENT_INCOMPLETE",
            "hypothesis_id must name the subject under adjudication",
        )
    hypothesis_id = raw_hypothesis_id

    raw_adjudication = payload.get("adjudication")
    if not isinstance(raw_adjudication, Mapping):
        raise EvolutionAuthorityError(
            "PARLIAMENT_INCOMPLETE", "adjudication must be a sealed object"
        )
    adjudication = dict(raw_adjudication)
    try:
        validate_artifact("adjudication", adjudication)
    except ContractViolation as error:
        raise EvolutionAuthorityError(
            "ADJUDICATION_INVALID",
            "adjudication does not satisfy the canonical Adjudication schema",
        ) from error
    if adjudication["adjudication_hash"] != hash_excluding(
        adjudication, "adjudication_hash"
    ):
        raise EvolutionAuthorityError(
            "ADJUDICATION_INVALID",
            "adjudication does not re-derive its own adjudication_hash",
        )
    if str(adjudication["hypothesis_id"]) != hypothesis_id:
        raise EvolutionAuthorityError(
            "ADJUDICATION_MISBOUND",
            "the adjudication describes a different subject than the candidate "
            "under promotion",
        )
    if str(adjudication["run_id"]) != str(gate["run_id"]):
        raise EvolutionAuthorityError(
            "ADJUDICATION_MISBOUND",
            "the adjudication records a different run than the GateDecision",
        )

    # The owning surface documents this as an always-false predicate. Composing it
    # means a weakening there is caught here rather than silently inherited.
    if recommendation_is_binding(adjudication) is not False:
        raise EvolutionAuthorityError(
            "PARLIAMENT_RECOMMENDATION_NOT_AUTHORITY",
            "a Parliament recommendation is deliberation, never promotion "
            "authority; majority vote cannot promote",
        )
    if adjudication["deterministic_gate_override_attempted"] is not False:
        raise EvolutionAuthorityError(
            "PARLIAMENT_OVERRIDE_ATTEMPTED",
            "an adjudication that attempted to override a deterministic gate "
            "cannot support a Parliament PASS",
        )

    def sealed_bodies(key: str, kind: str, hash_field: str, code: str) -> list[
        dict[str, Any]
    ]:
        raw_documents = payload.get(key)
        if (
            not isinstance(raw_documents, Sequence)
            or isinstance(raw_documents, (str, bytes, bytearray))
            or not raw_documents
        ):
            raise EvolutionAuthorityError(
                "PARLIAMENT_INCOMPLETE",
                f"{key} must be a non-empty sequence of sealed objects",
            )
        documents: list[dict[str, Any]] = []
        for position, raw_document in enumerate(raw_documents):
            if not isinstance(raw_document, Mapping):
                raise EvolutionAuthorityError(
                    "PARLIAMENT_INCOMPLETE",
                    f"{key}[{position}] must be a sealed object",
                )
            document = dict(raw_document)
            try:
                validate_artifact(kind, document)
            except ContractViolation as error:
                raise EvolutionAuthorityError(
                    code,
                    f"{key}[{position}] does not satisfy the canonical {kind} "
                    "schema",
                ) from error
            if document.get(hash_field) != hash_excluding(document, hash_field):
                raise EvolutionAuthorityError(
                    code,
                    f"{key}[{position}] does not re-derive its own {hash_field}",
                )
            documents.append(document)
        return documents

    council_briefs = sealed_bodies(
        "council_briefs", "council-brief", "brief_hash", "COUNCIL_BRIEF_INVALID"
    )
    brief_ids = [str(brief["brief_id"]) for brief in council_briefs]
    if len(set(brief_ids)) != len(brief_ids):
        raise EvolutionAuthorityError(
            "COUNCIL_BRIEF_INVALID",
            "council_briefs must carry unique brief_id values",
        )
    adjudicated_brief_ids = [
        str(value) for value in adjudication["brief_ids"]
    ]
    if len(set(adjudicated_brief_ids)) != len(adjudicated_brief_ids):
        raise EvolutionAuthorityError(
            "COUNCIL_BRIEF_UNRESOLVED",
            "the adjudication must name each blind brief exactly once; "
            f"adjudication={sorted(adjudicated_brief_ids)}",
        )
    if set(brief_ids) != set(adjudicated_brief_ids):
        raise EvolutionAuthorityError(
            "COUNCIL_BRIEF_UNRESOLVED",
            "the adjudication must resolve exactly the supplied blind briefs; "
            f"adjudication={sorted(adjudicated_brief_ids)}, "
            f"supplied={sorted(brief_ids)}",
        )
    misrun_briefs = sorted(
        str(brief["brief_id"])
        for brief in council_briefs
        if str(brief["run_id"]) != str(adjudication["run_id"])
    )
    if misrun_briefs:
        raise EvolutionAuthorityError(
            "COUNCIL_BRIEF_MISBOUND",
            f"these briefs belong to a different run: {misrun_briefs}",
        )

    # A council that saw each other's positions produces one correlated opinion.
    sighted_briefs = sorted(
        str(brief["brief_id"])
        for brief in council_briefs
        if brief["blind"] is not True
    )
    if sighted_briefs:
        raise EvolutionAuthorityError(
            "COUNCIL_BRIEF_NOT_BLIND",
            "independent review requires blind briefs; these were not blind: "
            f"{sighted_briefs}",
        )

    required_roles = frozenset(
        {
            "prosecutor",
            "method_auditor",
            "scope_auditor",
            "causal_auditor",
            "novelty_examiner",
            "dependency_auditor",
        }
    )
    available_roles = frozenset(str(brief["role"]) for brief in council_briefs)
    missing_roles = sorted(required_roles - available_roles)
    if missing_roles:
        raise EvolutionAuthorityError(
            "COUNCIL_BRIEF_ROLE_INCOMPLETE",
            "the blind Parliament docket lacks required independent roles: "
            f"{missing_roles}",
        )

    raw_counterevidence = payload.get("strongest_counterevidence")
    if not isinstance(raw_counterevidence, Mapping):
        raise EvolutionAuthorityError(
            "PARLIAMENT_INCOMPLETE",
            "strongest_counterevidence must be a canonical EvidenceNode",
        )
    counterevidence = dict(raw_counterevidence)
    try:
        validate_artifact("evidence-node", counterevidence)
        rebuilt_counterevidence = build_evidence_node(
            claim_ids=counterevidence["claim_ids"],
            source_spans=counterevidence["source_spans"],
            experiment_id=counterevidence["experiment_id"],
            role=counterevidence["role"],
            scope=counterevidence["scope"],
            method_ids=counterevidence["method_ids"],
            dataset_family_id=counterevidence["dataset_family_id"],
            quality=counterevidence["quality"],
            provenance_manifest_id=counterevidence["provenance_manifest_id"],
            evidence_class=counterevidence["evidence_class"],
            source_integrity_report_id=counterevidence[
                "source_integrity_report_id"
            ],
            dependency_cluster_ids=counterevidence["dependency_cluster_ids"],
            bias_flags=counterevidence["bias_flags"],
            status=counterevidence["status"],
            validity_status=counterevidence["validity_status"],
            lifecycle_event_ids=counterevidence["lifecycle_event_ids"],
            evidence_id=counterevidence["evidence_id"],
        )
    except (ContractViolation, ValueError) as error:
        raise EvolutionAuthorityError(
            "STRONGEST_COUNTEREVIDENCE_INVALID",
            "strongest_counterevidence is not a canonical EvidenceNode",
        ) from error
    if rebuilt_counterevidence != counterevidence:
        raise EvolutionAuthorityError(
            "STRONGEST_COUNTEREVIDENCE_INVALID",
            "strongest_counterevidence does not reproduce from its canonical "
            "EvidenceNode fields",
        )

    counterevidence_id = adjudication.get("strongest_counterevidence_id")
    if (
        not isinstance(counterevidence_id, str)
        or not counterevidence_id.strip()
        or counterevidence["evidence_id"] != counterevidence_id
    ):
        raise EvolutionAuthorityError(
            "STRONGEST_COUNTEREVIDENCE_UNRESOLVED",
            "the adjudication must resolve its strongest_counterevidence_id to "
            "the supplied EvidenceNode",
        )
    if (
        counterevidence["role"] != "counter"
        or counterevidence["status"] != "verified"
        or counterevidence["validity_status"] != "active"
    ):
        raise EvolutionAuthorityError(
            "STRONGEST_COUNTEREVIDENCE_INVALID",
            "strongest counterevidence must be an active, verified counter "
            "EvidenceNode",
        )
    if not any(
        counterevidence_id in assertion["evidence_ids"]
        for brief in council_briefs
        for assertion in brief["assertions"]
    ):
        raise EvolutionAuthorityError(
            "STRONGEST_COUNTEREVIDENCE_UNREVIEWED",
            "at least one blind CouncilBrief must examine the adjudication's "
            "strongest counterevidence",
        )

    promotion_pack = build_promotion_pack(
        {"phase_artifact_set": payload.get("phase_artifact_set")}
    )
    counterevidence_entries = [
        artifact
        for artifact in promotion_pack["required_artifacts"]
        if artifact["kind"] == "StrongestCounterevidence"
    ]
    if len(counterevidence_entries) != 1:
        raise EvolutionAuthorityError(
            "STRONGEST_COUNTEREVIDENCE_BINDING_INVALID",
            "the phase-E promotion pack must contain exactly one strongest "
            "counterevidence entry",
        )
    counterevidence_entry = counterevidence_entries[0]
    if counterevidence_entry["content_hash"] != sha256_hex(
        canonical_json(counterevidence)
    ):
        raise EvolutionAuthorityError(
            "STRONGEST_COUNTEREVIDENCE_BINDING_INVALID",
            "the strongest counterevidence body does not reproduce its "
            "receipt-verified phase-E content hash",
        )

    # EF4-I26/I49: reconcile dissent exactly and preserve negative memory.
    referenced_dissent = sorted(
        str(value) for value in adjudication["minority_report_ids"]
    )
    # Absent or empty dissent is reported as dropped dissent, not as incomplete
    # input. An adjudication that cites three dissents and supplies none has a
    # specific defect, and naming it "incomplete evidence" would send the reader
    # looking for a malformed body instead of a discarded objection.
    raw_minority_reports = payload.get("minority_reports")
    minority_reports: list[dict[str, Any]] = []
    if isinstance(raw_minority_reports, Sequence) and not isinstance(
        raw_minority_reports, (str, bytes, bytearray)
    ):
        if raw_minority_reports:
            minority_reports = sealed_bodies(
                "minority_reports",
                "minority-report",
                "report_hash",
                "MINORITY_REPORT_INVALID",
            )
    elif raw_minority_reports is not None:
        raise EvolutionAuthorityError(
            "PARLIAMENT_INCOMPLETE",
            "minority_reports must be a sequence of sealed objects",
        )
    minority_ids = [
        str(report["minority_report_id"]) for report in minority_reports
    ]
    if len(set(minority_ids)) != len(minority_ids):
        raise EvolutionAuthorityError(
            "MINORITY_REPORT_INVALID",
            "minority_reports must carry unique minority_report_id values",
        )
    if len(set(referenced_dissent)) != len(referenced_dissent):
        raise EvolutionAuthorityError(
            "MINORITY_REPORT_UNRESOLVED",
            "the adjudication must name each preserved minority report exactly "
            f"once; adjudication={referenced_dissent}",
        )
    dropped_dissent = sorted(
        identifier
        for identifier in referenced_dissent
        if identifier not in set(minority_ids)
    )
    if dropped_dissent:
        raise EvolutionAuthorityError(
            "MINORITY_DISSENT_DROPPED",
            "an adjudication may not cite dissent it does not preserve; "
            f"dropped={dropped_dissent}",
        )
    unreferenced_dissent = sorted(
        identifier
        for identifier in minority_ids
        if identifier not in set(referenced_dissent)
    )
    if unreferenced_dissent:
        raise EvolutionAuthorityError(
            "MINORITY_REPORT_UNRESOLVED",
            "the adjudication must resolve every supplied minority report; "
            f"unreferenced={unreferenced_dissent}",
        )
    misrun_dissent = sorted(
        str(report["minority_report_id"])
        for report in minority_reports
        if str(report["run_id"]) != str(adjudication["run_id"])
    )
    if misrun_dissent:
        raise EvolutionAuthorityError(
            "MINORITY_REPORT_MISBOUND",
            "these minority reports belong to a different run: "
            f"{misrun_dissent}",
        )

    cited_ids = frozenset(gate.get("evidence_ids", ()))
    required_citations = (
        str(adjudication["adjudication_id"]),
        *brief_ids,
        *minority_ids,
        str(counterevidence_id),
        str(counterevidence_entry["artifact_id"]),
    )
    uncited = sorted(
        evidence_id
        for evidence_id in required_citations
        if evidence_id not in cited_ids
    )
    if uncited:
        raise EvolutionAuthorityError(
            "PARLIAMENT_EVIDENCE_UNCITED",
            "the G11 GateDecision must cite the validated adjudication, blind "
            "briefs, strongest counterevidence, its phase-E artifact, and "
            f"preserved minority reports: {uncited}",
        )

    if (
        gate["status"] == _PASSING_GATE_STATUS
        and gate["decision"] != _PASSING_GATE_DECISION
    ):
        raise EvolutionAuthorityError(
            "PARLIAMENT_PASS_UNSUPPORTED",
            "the G11 GateDecision claims PASS but its canonical decision does not",
        )

    return gate


def gate_g13_human_policy_approval(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Verify a sealed approval against the gate's replayable evaluation time.

    ``resolve_human_policy_approval`` already owns the record's canonical
    validation, self-hash, APPROVE requirement, and maker independence, so this
    node composes it rather than keeping a second copy of those rules.  What it
    adds is the binding that resolver does not do: the approval must be issued
    for this run and this subject, and the GateDecision must cite it.

    An approval whose ``expires_at`` is null never expires and is refused as a
    standing waiver.  For a bounded approval, ``GateDecision.evaluated_at`` is
    the decision's sealed, receipt-bound time carrier.  Comparing the approval
    window against that instant makes replay deterministic and avoids silently
    substituting the current process wall clock.
    """

    gate_id = CANONICAL_GATE_IDS[13]
    gate = _require_gate_decision(gate_id, payload)

    record = resolve_human_policy_approval(payload)

    if str(record["run_id"]) != str(gate["run_id"]):
        raise EvolutionAuthorityError(
            "APPROVAL_RECORD_MISBOUND",
            "the ApprovalRecord was issued for a different run than the "
            "GateDecision",
        )

    raw_subject_id = payload.get("subject_id")
    if not isinstance(raw_subject_id, str) or not raw_subject_id.strip():
        raise EvolutionAuthorityError(
            "HUMAN_POLICY_APPROVAL_INCOMPLETE",
            "subject_id must name what the approval authorizes",
        )
    if str(record["subject_id"]) != raw_subject_id:
        raise EvolutionAuthorityError(
            "APPROVAL_RECORD_MISBOUND",
            "the ApprovalRecord authorizes a different subject than the one under "
            "promotion",
        )

    approval_id = str(record["approval_id"])
    if approval_id not in tuple(gate.get("evidence_ids", ())):
        raise EvolutionAuthorityError(
            "HUMAN_POLICY_APPROVAL_EVIDENCE_UNCITED",
            "the G13 GateDecision must cite the validated ApprovalRecord",
        )

    # A record with no expiry is a standing authorization. G13 is conditional at
    # every promotion level, so accepting one would convert a per-request human
    # decision into a permanent waiver.
    if record["expires_at"] is None:
        raise EvolutionAuthorityError(
            "APPROVAL_RECORD_UNBOUNDED",
            "an ApprovalRecord with no expires_at is a standing waiver rather "
            "than an approval of this request",
        )

    def absolute_instant(value: object, *, field: str) -> datetime:
        try:
            moment = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except ValueError as error:
            raise EvolutionAuthorityError(
                "APPROVAL_RECORD_INVALID",
                f"{field} must be an absolute RFC 3339 instant",
            ) from error
        if moment.tzinfo is None or moment.tzinfo.utcoffset(moment) is None:
            raise EvolutionAuthorityError(
                "APPROVAL_RECORD_INVALID",
                f"{field} must carry an explicit UTC offset",
            )
        return moment

    issued_at = absolute_instant(record["issued_at"], field="issued_at")
    expires_at = absolute_instant(record["expires_at"], field="expires_at")
    evaluated_at = absolute_instant(gate["evaluated_at"], field="evaluated_at")
    if expires_at <= issued_at:
        raise EvolutionAuthorityError(
            "APPROVAL_RECORD_WINDOW_INVALID",
            "ApprovalRecord.expires_at must be later than issued_at",
        )
    if evaluated_at < issued_at:
        raise EvolutionAuthorityError(
            "APPROVAL_RECORD_NOT_YET_VALID",
            "the ApprovalRecord had not been issued when G13 was evaluated",
        )
    if evaluated_at >= expires_at:
        raise EvolutionAuthorityError(
            "APPROVAL_RECORD_EXPIRED",
            "the ApprovalRecord had expired when G13 was evaluated",
        )

    if (
        gate["status"] == _PASSING_GATE_STATUS
        and gate["decision"] != _PASSING_GATE_DECISION
    ):
        raise EvolutionAuthorityError(
            "HUMAN_POLICY_APPROVAL_PASS_UNSUPPORTED",
            "the G13 GateDecision claims PASS on a supplied ApprovalRecord but "
            "its canonical decision does not; a NOT_REQUIRED decision must rest "
            "on a sealed policy rule instead of an approval body",
        )

    return gate


def record_promotion_request_intent(payload: Mapping[str, Any]) -> dict[str, Any]:
    intent = dict(_payload(payload, "action_intent"))
    try:
        validate_artifact("action-intent", intent)
    except ContractViolation as error:
        raise EvolutionAuthorityError("ACTION_INTENT_INVALID", str(error)) from error
    if intent.get("action_type") != "request_promotion":
        raise EvolutionAuthorityError(
            "ACTION_INTENT_INVALID",
            "the request node records action_type=request_promotion",
        )
    return intent


def build_promotion_pack(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Validate the sealed, complete phase-E pack and its required kinds."""

    raw_pack = _payload(payload, "phase_artifact_set")
    if not isinstance(raw_pack, Mapping):
        raise EvolutionAuthorityError(
            "PROMOTION_PACK_INVALID", "phase_artifact_set must be an object"
        )
    pack = dict(raw_pack)
    try:
        validate_artifact("phase-artifact-set", pack)
    except ContractViolation as error:
        raise EvolutionAuthorityError("PROMOTION_PACK_INVALID", str(error)) from error
    core_kinds, conditional_kinds, phase_e, valid_status = (
        _phase_e_promotion_pack_contract()
    )
    if pack.get("set_hash") != hash_excluding(pack, "set_hash"):
        raise EvolutionAuthorityError("PROMOTION_PACK_INVALID", "set_hash mismatch")
    if pack.get("phase") != phase_e:
        raise EvolutionAuthorityError(
            "PROMOTION_PACK_INVALID", "promotion pack must be phase E"
        )
    if pack.get("complete") is not True or pack.get("missing_kinds"):
        raise EvolutionAuthorityError(
            "PROMOTION_PACK_INVALID",
            "phase-E promotion pack must be complete with no missing kinds",
        )

    required_artifacts = pack["required_artifacts"]
    actual_kinds = [artifact["kind"] for artifact in required_artifacts]
    missing_core_kinds = [kind for kind in core_kinds if kind not in actual_kinds]
    if missing_core_kinds:
        raise EvolutionAuthorityError(
            "PROMOTION_PACK_INVALID", f"missing core kinds: {missing_core_kinds}"
        )
    unknown_kinds = [
        kind
        for kind in actual_kinds
        if kind not in core_kinds and kind not in conditional_kinds
    ]
    if unknown_kinds:
        raise EvolutionAuthorityError(
            "PROMOTION_PACK_INVALID",
            f"undeclared required kinds: {unknown_kinds}",
        )
    invalid_artifacts = [
        artifact["artifact_id"]
        for artifact in required_artifacts
        if artifact["status"] != valid_status
    ]
    if invalid_artifacts:
        raise EvolutionAuthorityError(
            "PROMOTION_PACK_INVALID",
            f"required artifacts must be VALID: {invalid_artifacts}",
        )
    return pack


def _validated_artifact_receipt(raw_receipt: object) -> dict[str, Any]:
    """Validate one sealed ArtifactReceipt without trusting its source."""

    if not isinstance(raw_receipt, Mapping):
        raise EvolutionAuthorityError(
            "ARTIFACT_RECEIPT_INVALID", "artifact_receipt must be an object"
        )
    receipt = dict(raw_receipt)
    try:
        validate_artifact("artifact-receipt", receipt)
    except ContractViolation as error:
        raise EvolutionAuthorityError("ARTIFACT_RECEIPT_INVALID", str(error)) from error
    if receipt.get("receipt_hash") != hash_excluding(receipt, "receipt_hash"):
        raise EvolutionAuthorityError(
            "ARTIFACT_RECEIPT_INVALID", "receipt_hash mismatch"
        )
    return receipt


def _require_exact_receipt_binding(
    receipt: Mapping[str, Any], artifact: Mapping[str, Any]
) -> None:
    """Refuse a receipt unless it resolves the exact sealed pack entry."""

    if (
        receipt["artifact_id"],
        receipt["receipt_id"],
        receipt["content_hash"],
    ) != (
        artifact["artifact_id"],
        artifact["receipt_id"],
        artifact["content_hash"],
    ):
        raise EvolutionAuthorityError(
            "ARTIFACT_RECEIPT_INVALID",
            "ArtifactReceipt does not exactly resolve a required promotion-pack "
            "artifact by artifact_id, receipt_id, and content_hash",
        )


def verify_promotion_pack_receipts(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Verify every required promotion-pack receipt, not only the supplied one.

    The pack names one receipt per required artifact, and a pack that carries 25
    of them was previously unverifiable: this node checked the single supplied
    ArtifactReceipt and then raised SPEC_GAP for the rest unconditionally, so
    supplying them changed nothing. The remaining receipts are now read from D03
    through an operator-registered port, and every one gets the same schema,
    self-hash, and exact `(artifact_id, receipt_id, content_hash)` checks the
    supplied one gets. Trusted transport is not trusted content.

    Receipt bodies never come from the payload. They are the evidence this node
    exists to check, so accepting them from the caller would only confirm the
    caller's own claims about what D03 holds.

    The return value stays exactly one ArtifactReceipt, because the workflow
    declares `schemas/artifact-receipt.schema.json` as this node's output
    (evolution_promotion.workflow.yaml:101) and that schema is
    `additionalProperties: false`. Measured: attaching the verified closure as
    an `artifact_receipts` field made the output invalid with "Additional
    properties are not allowed ('artifact_receipts' was unexpected)", which
    would have traded an unreachable node for a fail-closed one. The closure is
    a precondition this node enforces, not a document it emits.
    """

    pack = build_promotion_pack(
        {
            "phase_artifact_set": _context_or_spec_gap(
                payload,
                "phase_artifact_set",
                gate_id="verify_promotion_pack_receipts",
            )
        }
    )
    receipt = _validated_artifact_receipt(_payload(payload, "artifact_receipt"))
    required_artifacts = pack["required_artifacts"]
    required_by_receipt_id: dict[str, Mapping[str, Any]] = {}
    for artifact in required_artifacts:
        receipt_id = artifact["receipt_id"]
        if receipt_id in required_by_receipt_id:
            raise EvolutionAuthorityError(
                "PROMOTION_PACK_INVALID",
                "required promotion-pack artifacts must bind unique receipt IDs",
            )
        required_by_receipt_id[receipt_id] = artifact

    primary_receipt_id = receipt["receipt_id"]
    primary_artifact = required_by_receipt_id.get(primary_receipt_id)
    if primary_artifact is None:
        raise EvolutionAuthorityError(
            "ARTIFACT_RECEIPT_INVALID",
            "ArtifactReceipt does not exactly resolve a required promotion-pack "
            "artifact by artifact_id, receipt_id, and content_hash",
        )
    _require_exact_receipt_binding(receipt, primary_artifact)

    unresolved = tuple(
        artifact["receipt_id"]
        for artifact in required_artifacts
        if artifact["receipt_id"] != primary_receipt_id
    )
    verified_by_receipt_id = {primary_receipt_id: receipt}
    if unresolved:
        gate_id = (
            "verify_promotion_pack_receipts for unresolved required receipt IDs "
            f"{list(unresolved)}"
        )
        binding_id = _context_or_spec_gap(payload, "port_binding_id", gate_id=gate_id)
        binding_hash = _context_or_spec_gap(
            payload, "port_binding_hash", gate_id=gate_id
        )
        try:
            port = require_receipt_resolution_port(binding_id, binding_hash)
        except EvolutionAuthorityError as error:
            if error.code != "RECEIPT_PORT_UNBOUND":
                raise
            raise EvolutionAuthorityError(
                "SPEC_GAP",
                "no trusted receipt-resolution port is registered for the named "
                "binding; A05 cannot verify the required D03 receipt closure",
            ) from error

        resolved = port.resolve_receipts(unresolved)
        if not isinstance(resolved, Sequence) or isinstance(
            resolved, (str, bytes, bytearray)
        ):
            raise EvolutionAuthorityError(
                "ARTIFACT_RECEIPT_INVALID",
                "receipt-resolution port must return a sequence of receipt objects",
            )

        unresolved_set = frozenset(unresolved)
        for raw_resolved_receipt in resolved:
            resolved_receipt = _validated_artifact_receipt(raw_resolved_receipt)
            resolved_receipt_id = resolved_receipt["receipt_id"]
            if resolved_receipt_id in verified_by_receipt_id:
                raise EvolutionAuthorityError(
                    "ARTIFACT_RECEIPT_INVALID",
                    "receipt-resolution port returned a duplicate receipt",
                )
            if resolved_receipt_id not in unresolved_set:
                raise EvolutionAuthorityError(
                    "ARTIFACT_RECEIPT_INVALID",
                    "receipt-resolution port returned an unrequested receipt",
                )
            _require_exact_receipt_binding(
                resolved_receipt, required_by_receipt_id[resolved_receipt_id]
            )
            verified_by_receipt_id[resolved_receipt_id] = resolved_receipt

        missing = [
            receipt_id
            for receipt_id in unresolved
            if receipt_id not in verified_by_receipt_id
        ]
        if missing:
            raise EvolutionAuthorityError(
                "ARTIFACT_RECEIPT_INVALID",
                f"receipt-resolution port did not return required receipts: {missing}",
            )

    return receipt


def gate_g00_pin_resolution(payload: Mapping[str, Any]) -> dict[str, Any]:
    resolution = resolve_references(_payload(payload, "resolved_refs"))
    if resolution["status"] != "PASS":
        raise EvolutionAuthorityError(
            f"G00_{resolution['status']}",
            "; ".join(resolution["reasons"]) or "pin resolution failed",
        )
    return _require_gate_decision(CANONICAL_GATE_IDS[0], payload)


def gate_g12_independent_attestation(
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """Accept G12 only with a sealed PASS from an independent attestor."""

    gate = _require_gate_decision(CANONICAL_GATE_IDS[12], payload)
    raw_attestation = _context_or_spec_gap(
        payload, "attestation", gate_id="G12_INDEPENDENT_ATTESTATION"
    )
    if not isinstance(raw_attestation, Mapping):
        raise EvolutionAuthorityError(
            "ATTESTATION_INVALID", "attestation must be an object"
        )
    attestation = dict(raw_attestation)
    try:
        validate_artifact("attestation", attestation)
    except ContractViolation as error:
        raise EvolutionAuthorityError("ATTESTATION_INVALID", str(error)) from error
    if attestation.get("attestation_hash") != hash_excluding(
        attestation, "attestation_hash"
    ):
        raise EvolutionAuthorityError(
            "ATTESTATION_INVALID", "attestation_hash mismatch"
        )
    if attestation.get("overall_status") != _PASSING_ATTESTATION_STATUS:
        raise EvolutionAuthorityError(
            "ATTESTATION_INVALID", "G12 requires a PASS attestation"
        )
    attestation_id = attestation.get("attestation_id")
    if not attestation_id or attestation_id not in tuple(gate.get("evidence_ids", ())):
        raise EvolutionAuthorityError(
            "ATTESTATION_INVALID",
            "the G12 GateDecision must cite the validated attestation",
        )
    verify_attestor_independence(
        attestation.get("attestor_id"),
        _context_or_spec_gap(
            payload,
            "independence_context",
            gate_id="G12_INDEPENDENT_ATTESTATION",
        ),
    )
    return gate


def resolve_human_policy_approval(payload: Mapping[str, Any]) -> dict[str, Any]:
    raw_record = _payload(payload, "approval_record")
    if not isinstance(raw_record, Mapping):
        raise EvolutionAuthorityError(
            "APPROVAL_RECORD_INVALID", "approval_record must be an object"
        )
    record = dict(raw_record)
    try:
        validate_artifact("approval-record", record)
    except ContractViolation as error:
        raise EvolutionAuthorityError("APPROVAL_RECORD_INVALID", str(error)) from error
    if record.get("record_hash") != hash_excluding(record, "record_hash"):
        raise EvolutionAuthorityError(
            "APPROVAL_RECORD_INVALID", "record_hash mismatch"
        )
    if record.get("decision") != _APPROVED_RECORD_DECISION:
        raise EvolutionAuthorityError(
            "APPROVAL_RECORD_INVALID", "promotion requires an APPROVE record"
        )
    maker_ids = payload.get("maker_ids")
    if maker_ids is None:
        raise EvolutionAuthorityError(
            "HUMAN_POLICY_APPROVAL_INCOMPLETE",
            "maker_ids must identify the authors whose approval independence is checked",
        )
    verify_approval_independence(
        record.get("authority_id"),
        maker_ids,
    )
    return record


NODE_ENTRYPOINTS: Final[dict[str, Callable[[Mapping[str, Any]], dict[str, Any]]]] = {
    "record_promotion_request_intent": record_promotion_request_intent,
    "build_promotion_pack": build_promotion_pack,
    "verify_promotion_pack_receipts": verify_promotion_pack_receipts,
    "gate_g00_pin_resolution": gate_g00_pin_resolution,
    "gate_g01_policy_authority": gate_g01_policy_authority,
    "gate_g02_evaluator_holdout_firewall": gate_g02_evaluator_holdout_firewall,
    "gate_g03_schema_lineage_count": gate_g03_schema_lineage_count,
    "gate_g04_source_provenance": gate_g04_source_provenance,
    "gate_g05_search_coverage": gate_g05_search_coverage,
    "gate_g06_method_scope_dependency": gate_g06_method_scope_dependency,
    "gate_g07_validation_leakage": gate_g07_validation_leakage,
    "gate_g08_adaptive_statistics": gate_g08_adaptive_statistics,
    "gate_g09_red_queen": gate_g09_red_queen,
    "gate_g10_replication_ceiling": gate_g10_replication_ceiling,
    "gate_g11_parliament": gate_g11_parliament,
    "gate_g12_independent_attestation": gate_g12_independent_attestation,
    "resolve_human_policy_approval": resolve_human_policy_approval,
    "gate_g13_human_policy_approval": gate_g13_human_policy_approval,
    "acquire_promotion_commit_lease": acquire_promotion_commit_lease,
    "commit_promotion_atomically": commit_promotion_atomically,
    "reconcile_commit_receipts": reconcile_commit_receipts,
}


def resolve_node_executor(
    node_id: str,
) -> Callable[[Mapping[str, Any]], dict[str, Any]]:
    """Return the bounded executor for one canonical promotion node."""

    try:
        return NODE_ENTRYPOINTS[node_id]
    except KeyError:
        raise EvolutionAuthorityError(
            "NODE_UNKNOWN", f"no evolution-authority executor for {node_id!r}"
        ) from None
