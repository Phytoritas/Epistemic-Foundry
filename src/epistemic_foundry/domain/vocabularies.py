"""Shared wire vocabularies (EF4-I22).

`CLI, MCP, HTTP, persistence and UI models derive from canonical schemas;
duplicated wire literals are forbidden.`

A vocabulary belongs here when two or more components serialize *the same*
schema list. Tokens that merely look alike stay separate: `null` as an evidence
role and `null` as an archive entry class are different vocabularies that happen
to share a spelling, and forcing them to share a constant would invent coupling
the schemas do not have.

What is centralized here is the opposite case — lists that are genuinely one
vocabulary read by several modules, where a second copy would drift the moment
the schema gains a value.
"""

from __future__ import annotations

from enum import Enum


class CandidateContainerRole(str, Enum):
    """Internal lifecycle roles for isolated candidate containers."""

    STAGING = "STAGING"
    EXECUTION = "EXECUTION"


class DockerContainerStatus(str, Enum):
    """Docker states consumed by the never-started staging contract."""

    CREATED = "created"


class EvolutionSandboxClass(str, Enum):
    """Runtime-owned execution classes from the evolution threat model."""

    PURE = "pure"
    BOUNDED_COMPUTE = "bounded_compute"
    CONTROLLED_DATA = "controlled_data"
    EXTERNAL_SERVICE = "external_service"
    RESTRICTED = "restricted"


class WireToken(str, Enum):
    """Canonical schema tokens referenced by cross-cutting runtime modules.

    Members are individually named constants, not one interchangeable domain
    vocabulary.  Centralizing their bytes here prevents adapters and
    coordinators from silently growing parallel spellings while preserving
    the distinct typed contracts that give each token its meaning.
    """

    ALLOW = "ALLOW"
    ASSESSED = "ASSESSED"
    BLOCKED = "BLOCKED"
    TITLE_BONFERRONI = "Bonferroni"
    COMPLETED = "COMPLETED"
    CONDITIONAL = "CONDITIONAL"
    CONTRADICTED = "CONTRADICTED"
    DEGRADED = "DEGRADED"
    DRAFT = "DRAFT"
    E = "E"
    ENTAILED = "ENTAILED"
    ERROR = "ERROR"
    FAIL = "FAIL"
    FAILED = "FAILED"
    HARD_METERED = "HARD_METERED"
    HARD_PREALLOCATED = "HARD_PREALLOCATED"
    INBOX = "INBOX"
    LITERATURE_GROUNDED = "LITERATURE_GROUNDED"
    MIXED = "MIXED"
    NONE = "NONE"
    NOT_REQUIRED = "NOT_REQUIRED"
    NOT_ASSESSED = "NOT_ASSESSED"
    NOT_RUN = "NOT_RUN"
    NOT_STARTED = "NOT_STARTED"
    OBSERVED = "OBSERVED"
    PARTIAL = "PARTIAL"
    PASS = "PASS"
    SEARCHED_NONE = "SEARCHED_NONE"
    SEARCHED_WITH_RESULTS = "SEARCHED_WITH_RESULTS"
    SUCCEEDED = "SUCCEEDED"
    SUPPORTED = "SUPPORTED"
    UNASSESSED = "UNASSESSED"
    UNDERDETERMINED = "UNDERDETERMINED"
    UNRESOLVED = "UNRESOLVED"
    UNSEARCHED = "UNSEARCHED"
    UNTESTABLE = "UNTESTABLE"
    VALIDATION_SCREENED = "VALIDATION_SCREENED"
    WAIVE = "WAIVE"
    LOWER_ABSTRACT = "abstract"
    LOWER_AGENT = "agent"
    LOWER_ALPHA_SPENDING = "alpha_spending"
    LOWER_ALTERNATIVE_EXPLANATION = "alternative_explanation"
    LOWER_ANALYSIS_PIPELINE = "analysis_pipeline"
    LOWER_BENCHMARK = "benchmark"
    LOWER_BENCHMARK_HARNESS = "benchmark_harness"
    LOWER_BLOCKED = "blocked"
    LOWER_BOUNDARY = "boundary"
    LOWER_BUDGET_EXHAUSTED = "budget_exhausted"
    LOWER_CANCELLED = "cancelled"
    LOWER_CANDIDATE = "candidate"
    LOWER_CAPABILITY = "capability"
    LOWER_CAUSE = "cause"
    LOWER_CHALLENGE = "challenge"
    LOWER_CLAUDE = "claude"
    LOWER_CODEX = "codex"
    LOWER_COMPLETED = "completed"
    LOWER_CONCLUSION = "conclusion"
    LOWER_CORRECT = "correct"
    LOWER_COUNTER = "counter"
    LOWER_DISABLED = "disabled"
    LOWER_DISCUSSION = "discussion"
    LOWER_DRY_ROUNDS = "dry_rounds"
    LOWER_EQUATION = "equation"
    LOWER_EXPERIMENT = "experiment"
    LOWER_EXTRACTION_CONFIDENCE = "extraction_confidence"
    LOWER_FAILED = "failed"
    LOWER_FIGURE_CAPTION = "figure_caption"
    LOWER_FIXED = "fixed"
    LOWER_FOOTNOTE = "footnote"
    LOWER_FORMAL_SOLVER = "formal_solver"
    LOWER_HOLDOUT = "holdout"
    LOWER_HUMAN_STOP = "human_stop"
    LOWER_HYPOTHESIS = "hypothesis"
    LOWER_INTRODUCTION = "introduction"
    LOWER_LATEST = "latest"
    LOWER_LEAKAGE = "leakage"
    LOWER_MECHANISM = "mechanism"
    LOWER_METHODS = "methods"
    LOWER_MODEL = "model"
    LOWER_NOT_AVAILABLE = "not_available"
    LOWER_NOVELTY_STATUS = "novelty_status"
    LOWER_NULL = "null"
    LOWER_OBJECTION = "objection"
    LOWER_PARETO_STABILITY = "pareto_stability"
    LOWER_POLICY = "policy"
    LOWER_PUBLIC = "public"
    LOWER_PROPOSED = "proposed"
    LOWER_PROVIDER_SNAPSHOT_PINNED = "provider_snapshot_pinned"
    LOWER_PROVIDER_VERSIONED_NOT_BYTE_PINNED = (
        "provider_versioned_not_byte_pinned"
    )
    LOWER_REFERENCE = "reference"
    LOWER_REPLICATION = "replication"
    LOWER_REQUIRED = "required"
    LOWER_RESTRICTED = "restricted"
    LOWER_RESPONSE = "response"
    LOWER_RESULTS = "results"
    LOWER_SAFETY_STOP = "safety_stop"
    LOWER_SECRET = "secret"
    LOWER_SERVICE = "service"
    LOWER_SIMULATION = "simulation"
    LOWER_SIMULATION_MODEL = "simulation_model"
    LOWER_SINGLE_PARSER = "single_parser"
    LOWER_STRICT = "strict"
    LOWER_SUPPORT = "support"
    LOWER_TABLE_CAPTION = "table_caption"
    LOWER_TABLE_CELL = "table_cell"
    LOWER_TITLE = "title"
    LOWER_UNANSWERED = "unanswered"
    LOWER_UNSAFE = "unsafe"
    LOWER_VERIFIED = "verified"

#: Promotion ladder from `hypothesis-passport.schema.json` promotion_level.
#: Read by the passport (to bound status combinations) and by method
#: comparability (to cap what weak evidence can support).
PROMOTION_LADDER: tuple[str, ...] = (
    "INBOX",
    "CANDIDATE",
    "LITERATURE_GROUNDED",
    "VALIDATION_SCREENED",
    "EMPIRICALLY_TESTED",
    "REPLICATED",
)

#: Evidence classes from `evidence-node.schema.json` evidence_class. Read by
#: method comparability (for promotion ceilings) and by the relabeling guard
#: (to define the empirical boundary).
EVIDENCE_CLASSES: tuple[str, ...] = (
    "primary_empirical",
    "secondary_empirical",
    "modeling",
    "formal",
    "benchmark",
    "review",
    "background",
    "methodological",
    "user_generated",
)

#: Evidence classes recording direct empirical observation.
EMPIRICAL_EVIDENCE_CLASSES: frozenset[str] = frozenset(
    {"primary_empirical", "secondary_empirical"}
)

#: Evidence classes that are derived, simulated, formal, or secondhand.
NON_EMPIRICAL_EVIDENCE_CLASSES: frozenset[str] = frozenset(
    set(EVIDENCE_CLASSES) - EMPIRICAL_EVIDENCE_CLASSES
)


def promotion_rank(level: str) -> int:
    """Position of `level` in the ladder; raises for an unknown level."""
    try:
        return PROMOTION_LADDER.index(level)
    except ValueError as exc:
        raise ValueError(f"unknown promotion level {level!r}") from exc
