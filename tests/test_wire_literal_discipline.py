"""No duplicated wire literals (EF4-I22).

`CLI, MCP, HTTP, persistence and UI models derive from canonical schemas;
duplicated wire literals are forbidden.`

This is the one invariant that can be checked against this repository directly:
if an enum value from `schemas/*.schema.json` appears as a bare string literal in
more than one runtime module, the second copy will eventually drift from the
schema. So the test scans the shipped source for schema enum values and requires
each one to be either absent or centralized in a single declaring module.

The rule is enforced on *enum vocabularies* rather than on every string, because
enums are the values a wire format actually pins.
"""

from __future__ import annotations

import ast
from collections import defaultdict
from pathlib import Path

from epistemic_foundry.contracts import default_registry, repo_root

SRC = repo_root() / "src" / "epistemic_foundry"

#: Modules allowed to declare a shared vocabulary. Each owns one concern, so a
#: value living here is the single source the rest of the runtime imports.
DECLARING_MODULES: frozenset[str] = frozenset(
    {
        "domain/status.py",
        "domain/vocabularies.py",
        "application/mcp_common/contracts.py",
        "governance/evolution_authority/nodes.py",
        "governance/evolution_authority/registry.py",
        # G14 promotion is one typed concern split across its provider-neutral
        # request/result model, A05 decision boundary, E05 transport adapter,
        # and post-commit reconciliation.  The package initializer only
        # re-exports that vocabulary; it does not introduce another spelling.
        "governance/evolution_authority/__init__.py",
        "governance/evolution_authority/models.py",
        "governance/evolution_authority/promotion.py",
        "governance/evolution_authority/reconciliation.py",
        "effects/v4_e05/promotion_commit_adapter.py",
        "application/mcp_common/transport.py",
        "application/mcp_planning/handlers.py",
        # T02 mutating surface (HD-EF4-T02-SCOPE-20260801-001): ports.py owns
        # the effect-status vocabulary, service.py the T02 catalog field names,
        # and handler_factory.py the read-model state it reports.
        "application/mcp_mutating/ports.py",
        "application/mcp_mutating/service.py",
        "application/mcp_mutating/handler_factory.py",
        "retrieval/search_state.py",
        "observability/result_state.py",
        "observability/ranking.py",
        "memory/policy.py",
        "budgets/envelope.py",
        "ingest/comparability.py",
        "ingest/registry/service.py",
        "evolution_chamber/mutation.py",
        "evolution_chamber/genome.py",
        "evolution_chamber/crossover.py",
        "evolution_chamber/checkpoint.py",
        "evolution_chamber/reconciliation.py",
        "epistemic_species_archive/archive.py",
        "epistemic_species_archive/islands.py",
        "red_queen_lab/challenges.py",
        "evidence_parliament/adjudication.py",
        "validation_bay/cascade.py",
        "governance/promotion.py",
        "governance/separation.py",
        "governance/approvals.py",
        "governance/quarantine.py",
        "shinka_adapter/backend.py",
        "shinka_adapter/isolation.py",
        "security/skills.py",
        "security/dispatch.py",
        "security/sandbox.py",
        "providers/neutrality.py",
        "epistemic_atlas/lifecycle.py",
        "hypothesis_passport/passport.py",
        "claim_forge/evidence.py",
        "claim_forge/grounding.py",
        "updates/impact.py",
        "updates/migration.py",
        "evaluation/novelty.py",
        "evaluation/novelty_layers.py",
        "evaluation/fitness.py",
        "evaluation/bandits.py",
        "evaluation/surrogate.py",
        "validation_bay/replication.py",
        "validation/v4_v05/cascade_gate.py",
        "statistics/sequential.py",
        "statistics/selective.py",
        "statistics/search_record.py",
        "release/replay.py",
        "release/integrity.py",
        "release/provenance.py",
        "verifier_firewall/firewall.py",
        "aporia_engine/argument.py",
        "plugin_shell/capabilities.py",
        "noetic_ledger/receipts.py",
        "foundry_kernel/gates.py",
        "cli/main.py",
    }
)

#: Enum values too generic to attribute to a wire contract. Treating these as
#: schema vocabulary would flag ordinary English rather than a drifting literal.
GENERIC_VALUES: frozenset[str] = frozenset(
    {
        "none",
        "other",
        "all",
        "any",
        "auto",
        "default",
        "unknown",
        "UNKNOWN",
        "read",
        "write",
        "text",
        "json",
        "yaml",
        "high",
        "low",
        "medium",
        "critical",
        "major",
        "minor",
        "safe",
        "active",
        "stale",
        "run",
        "project",
        "workflow",
        # These collide with schema *field* names rather than wire values, so a
        # match indicates the scan hit an identifier, not a serialized literal.
        "scope",
        "max_generations",
        "method",
    }
)


# These strings are real fields or values in their own formats. Their
# spelling also appears in a canonical enum, but the values are independent.
# Keep each allowance limited to the exact module and spelling.
DISTINCT_LITERAL_USES: dict[str, dict[str, str]] = {
    "adapters/v4_t05/literature_actions.py": {
        "FAILED": "A saved literature planner attempt ended with an error.",
        "PARTIAL": "The working document paused before the requested rounds finished.",
        "SUCCEEDED": "A validated planner response is saved and can be reused on resume.",
        "response": "The saved planner message field, distinct from an argument edge type.",
        "unresolved": "An array of questions the planner leaves open.",
    },
    "adapters/v4_t05/literature_context_cards.py": {
        "unresolved": "An array of gaps left after rereading source passages.",
    },
    "adapters/v4_t05/literature_documents.py": {
        "title": "Bibliographic metadata, distinct from a document section classification.",
        "tool": "An NCBI identifier converter query parameter, distinct from a caller role.",
    },
    "adapters/v4_t05/literature_experiments.py": {
        "CONTRADICTED": "The stated prediction conflicts with the observations in one source comparison.",
        "MIXED": "Preserves the display priority of mixed outcomes in existing comparison rows.",
        "NOT_TESTED": "The report contains no comparable observation for this prediction.",
        "PARTIAL": "Some conditions align with the comparison scope, with others unresolved.",
        "UNASSESSED": "The comparison did not assess whether the result separates predictions.",
        "UNRESOLVED": "The proposed connection still lacks an explanation in the cited context.",
        "limitation": "The model's qualification on a source comparison or proposed connection.",
        "outcome": "The result field of an individual source comparison, distinct from a claim class.",
    },
    "adapters/v4_t05/literature_reread.py": {
        "COMPLETED": "The working document finished its reading batch or its requested rounds.",
        "FAILED": "A saved rereading attempt ended with an error.",
        "PARTIAL": "The working document paused before rereading finished.",
        "SUCCEEDED": "A validated source reader response is saved and can be reused on resume.",
        "response": "The saved source reader message field, distinct from an argument edge type.",
        "title": "Bibliographic metadata copied from a source record.",
        "unresolved": "An array of gaps left after rereading source passages.",
    },
    "adapters/v4_t05/literature_research.py": {
        "COMPLETED": "The working document finished the requested rounds or one planning phase.",
        "PARTIAL": "The working document paused before the requested rounds finished.",
        "limitation": "The report prints the qualification stored with a source comparison or insight.",
        "outcome": "The report prints the finding for the focal expectation in one source comparison.",
        "title": "An optional bibliographic title in the standalone source packet.",
        "unresolved": "The report prints the questions left open after planning or rereading.",
    },
    "adapters/v4_t05/research_monitor.py": {
        "COMPLETED": "A legacy single-proposal document has a saved result for display.",
        "FAILED": "The monitor displays a failed step or legacy single-proposal attempt.",
        "SUCCEEDED": "A legacy single-proposal document contains a saved response.",
        "response": "The model message field read from a legacy single-proposal document.",
        "unresolved": "Projection of saved questions from the standalone literature document.",
    },
    "adapters/v4_t05/search_feedback.py": {
        "outcome": "The ChallengeResult field copied into model context, distinct from a claim class.",
    },
}


def _schema_enum_values() -> set[str]:
    """Every enum value declared by the canonical schemas."""
    values: set[str] = set()

    def walk(node: object) -> None:
        if isinstance(node, dict):
            enum = node.get("enum")
            if isinstance(enum, list):
                values.update(item for item in enum if isinstance(item, str))
            for child in node.values():
                walk(child)
        elif isinstance(node, list):
            for child in node:
                walk(child)

    registry = default_registry()
    for name in registry.names():
        walk(registry.document(name))
    return {value for value in values if value and value not in GENERIC_VALUES}


def _string_literals(path: Path) -> set[str]:
    """String constants appearing in a module, excluding docstrings."""
    tree = ast.parse(path.read_text(encoding="utf-8"))
    docstrings: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            body = getattr(node, "body", [])
            if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant):
                if isinstance(body[0].value.value, str):
                    docstrings.add(id(body[0].value))
    return {
        node.value
        for node in ast.walk(tree)
        if isinstance(node, ast.Constant)
        and isinstance(node.value, str)
        and id(node) not in docstrings
    }


#: Vocabularies that are genuinely one schema list read by several components.
#: A module holding three or more members of one of these is re-declaring the
#: vocabulary rather than referring to a single value, which is the drift this
#: invariant forbids. Tokens that merely coincide across unrelated enums (`null`
#: as an evidence role and as an archive class) are deliberately not treated as
#: one vocabulary: forcing them to share a constant would invent coupling the
#: schemas do not have.
SHARED_VOCABULARIES: dict[str, tuple[str, ...]] = {
    "promotion_ladder": (
        "INBOX",
        "CANDIDATE",
        "LITERATURE_GROUNDED",
        "VALIDATION_SCREENED",
        "EMPIRICALLY_TESTED",
        "REPLICATED",
    ),
    "evidence_class": (
        "primary_empirical",
        "secondary_empirical",
        "modeling",
        "formal",
        "benchmark",
        "review",
        "background",
        "methodological",
        "user_generated",
    ),
    "actor_type": ("human", "agent", "service", "tool"),
}

#: The single module permitted to enumerate each shared vocabulary.
VOCABULARY_OWNERS: dict[str, frozenset[str]] = {
    "promotion_ladder": frozenset({"domain/vocabularies.py"}),
    "evidence_class": frozenset({"domain/vocabularies.py"}),
    # `receipts.py` restates the actor vocabulary only as a typing `Literal`,
    # which cannot reference an enum at runtime. It is pinned to the enum by
    # `test_receipt_actor_literal_matches_the_enum` below.
    "actor_type": frozenset({"domain/status.py", "noetic_ledger/receipts.py"}),
}

#: Below this many members, a module is referring to specific values rather than
#: re-declaring the list.
REDECLARATION_THRESHOLD = 3


def test_shared_vocabularies_are_declared_in_exactly_one_module() -> None:
    """A vocabulary read by several components must have one declaring site.

    A second enumeration is a wire literal that will drift: the schema gains a
    value, one copy is updated, and the other keeps accepting or emitting a set
    the contract no longer matches.
    """
    violations: dict[str, dict[str, list[str]]] = defaultdict(dict)

    for path in sorted(SRC.rglob("*.py")):
        relative = path.relative_to(SRC).as_posix()
        literals = _string_literals(path)
        for name, members in SHARED_VOCABULARIES.items():
            held = sorted(set(members) & literals)
            if len(held) < REDECLARATION_THRESHOLD:
                continue
            if relative in VOCABULARY_OWNERS[name]:
                continue
            violations[name][relative] = held

    assert not violations, (
        "shared schema vocabulary re-declared outside its owning module; import it instead: "
        f"{ {name: dict(sites) for name, sites in violations.items()} }"
    )


def test_each_shared_vocabulary_is_actually_declared_somewhere() -> None:
    """Guard against an owner list pointing at a module that dropped the values."""
    for name, members in SHARED_VOCABULARIES.items():
        found = False
        for owner in VOCABULARY_OWNERS[name]:
            literals = _string_literals(SRC / owner)
            if len(set(members) & literals) >= REDECLARATION_THRESHOLD:
                found = True
        assert found, f"vocabulary {name} is not declared by any of its owners"


def test_receipt_actor_literal_matches_the_enum() -> None:
    """The typing alias must not drift from the runtime vocabulary.

    A `Literal` cannot be built from an enum at runtime, so the alias is the one
    permitted restatement. This test is what keeps it honest.
    """
    import typing

    from epistemic_foundry.domain.status import ActorType
    from epistemic_foundry.noetic_ledger import receipts

    literal_values = set(typing.get_args(receipts.ArtifactActorType))
    assert literal_values == {member.value for member in ActorType}


def test_every_module_holding_schema_vocabulary_is_a_declared_owner() -> None:
    """Vocabulary may only live in a module registered as its owner.

    This keeps the allowlist honest: adding schema strings to a new module fails
    until that module is acknowledged as a declaring site.
    """
    enum_values = _schema_enum_values()
    unexpected: dict[str, list[str]] = {}
    unused = {
        module: set(reasons) for module, reasons in DISTINCT_LITERAL_USES.items()
    }

    for path in sorted(SRC.rglob("*.py")):
        relative = path.relative_to(SRC).as_posix()
        if relative in DECLARING_MODULES:
            continue
        found = _string_literals(path) & enum_values
        collisions = DISTINCT_LITERAL_USES.get(relative, {})
        held = sorted(found - collisions.keys())
        if held:
            unexpected[relative] = held
        if relative in unused:
            unused[relative].difference_update(found)

    assert not unexpected, (
        "module(s) hold canonical schema vocabulary without being declared owners: "
        f"{unexpected}"
    )
    unused = {module: sorted(values) for module, values in unused.items() if values}
    assert not unused, f"remove unused declarations for distinct literal uses: {unused}"


def test_the_scan_actually_finds_schema_vocabulary() -> None:
    """Guard against a vacuous pass.

    If the enum extraction or the literal scan silently returned nothing, both
    tests above would pass while checking nothing at all.
    """
    enum_values = _schema_enum_values()
    assert len(enum_values) > 100, f"expected a substantial enum vocabulary, got {len(enum_values)}"

    status_literals = _string_literals(SRC / "domain" / "status.py")
    assert status_literals & enum_values, "status.py should hold canonical status vocabulary"
