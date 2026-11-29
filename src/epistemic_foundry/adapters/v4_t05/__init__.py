"""Evolution backend adapter surface (T05).

The package pins and qualifies an optional external evolution backend, binds
that qualification to an S05 execution qualification, bounds imported runs on
both sides of EF4-I63, and refuses to register an executor for a command no
sealed G05 runtime surface exposes.

The provider-neutral coordinator owns native search and may invoke the pinned
Shinka compatibility backend for eligible implementation-only targets. It
routes all execution through S05 and all terminal concealed evaluation through
Q05; neither the adapter nor Shinka releases or promotes a candidate.
"""

from __future__ import annotations

from .backend_adapter import (
    COMMIT_DIGEST,
    CONTENT_DIGEST,
    EXACT_RELEASE,
    EXECUTION_FIELDS,
    QUALIFICATION_ARTIFACT,
    assert_backend_pinned,
    import_shinka_run,
    pin_backend,
    qualification_statuses,
    qualify_backend_adapter,
    require_no_imported_authority,
)
from .findings import (
    FINDING_CODES,
    AdapterGateError,
    assert_hash_rederives,
)
from .tool_surface import (
    EVOLUTION_SURFACE_PATH,
    build_executor_registry,
    command_projection,
    load_evolution_surface,
    registrable_commands,
    tool_descriptors,
)
from .runtime import (
    INSTALLED_EXECUTION_CAPABILITY,
    INSTALLED_SERVICE_PRINCIPAL_ID,
    INSTALLED_SERVICE_PRINCIPAL_TYPE,
    MAX_RUNTIME_ARTIFACT_BYTES,
    execute_qualified_run,
    load_evaluator_bundle,
    load_qualified_run_spec,
)
from .local_ports import (
    LOCAL_PORTS_CONFIG_ENV,
    LOCAL_PORTS_CONFIG_HASH_ENV,
    LOCAL_PORTS_CONFIG_VERSION,
    LocalPortConfigurationError,
    LocalRunPorts,
    create_installed_local_run_ports,
)
from .evidence_bridge import EvidenceProjectionError, prepare_research_snapshot
from .native_driver import EvolutionDriverError, drive_native_evolution
from .provider_cli import ProviderInvocationError, invoke_provider_cli
from .shinka_bridge import (
    SHINKA_COMMIT,
    SHINKA_VERSION,
    ShinkaGenerationFailed,
    ShinkaUnavailable,
    eligible_execution_target,
    run_shinka_generation,
)

__all__ = [
    "COMMIT_DIGEST",
    "CONTENT_DIGEST",
    "EVOLUTION_SURFACE_PATH",
    "EXACT_RELEASE",
    "EXECUTION_FIELDS",
    "FINDING_CODES",
    "INSTALLED_EXECUTION_CAPABILITY",
    "INSTALLED_SERVICE_PRINCIPAL_ID",
    "INSTALLED_SERVICE_PRINCIPAL_TYPE",
    "LOCAL_PORTS_CONFIG_ENV",
    "LOCAL_PORTS_CONFIG_HASH_ENV",
    "LOCAL_PORTS_CONFIG_VERSION",
    "LocalPortConfigurationError",
    "LocalRunPorts",
    "MAX_RUNTIME_ARTIFACT_BYTES",
    "QUALIFICATION_ARTIFACT",
    "AdapterGateError",
    "EvidenceProjectionError",
    "EvolutionDriverError",
    "ProviderInvocationError",
    "SHINKA_COMMIT",
    "SHINKA_VERSION",
    "ShinkaGenerationFailed",
    "ShinkaUnavailable",
    "assert_backend_pinned",
    "assert_hash_rederives",
    "build_executor_registry",
    "command_projection",
    "create_installed_local_run_ports",
    "execute_qualified_run",
    "drive_native_evolution",
    "eligible_execution_target",
    "import_shinka_run",
    "load_evolution_surface",
    "load_evaluator_bundle",
    "load_qualified_run_spec",
    "invoke_provider_cli",
    "pin_backend",
    "qualification_statuses",
    "prepare_research_snapshot",
    "qualify_backend_adapter",
    "registrable_commands",
    "require_no_imported_authority",
    "tool_descriptors",
    "run_shinka_generation",
]
