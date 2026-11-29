# Pinned ShinkaEvolve backend assets

These scripts prepare an optional, isolated ShinkaEvolve v0.0.7 backend. They
never install Shinka into the repository or host Python environment.

The immutable upstream identity is:

- repository: `https://github.com/SakanaAI/ShinkaEvolve`
- commit: `c4568adde253cacf185be3a8412c3c2142761ebe`
- package: `shinka-evolve==0.0.7`
- license: `Apache-2.0`

Run the stages explicitly in this order:

1. `fetch_source.py` creates a detached clean checkout and a sorted Git-blob
   SHA-256 inventory.
2. `lock_backend.py` uses an explicitly selected `uv` executable to resolve a
   universal, version-pinned, hash-locked dependency file and records the
   resolver executable digest.
3. `build_backend.py` builds one wheel with the pinned commit timestamp as
   `SOURCE_DATE_EPOCH` and emits a complete wheel-entry inventory. Before this
   step, `inventory_compatibility_patch.py` records the exact compatibility
   runner digest; the wheel inventory binds both the clean source inventory
   and that compatibility inventory.
4. `create_runtime.py` creates a new private venv, installs only the locked
   dependencies and pinned wheel, and emits a canonical backend manifest that
   binds the venv Python, compatibility runner, wheel, lock, and source
   inventory, wheel inventory, and compatibility inventory by SHA-256.

The resulting backend is enabled only when the installed coordinator receives
absolute paths through these variables:

- `EFOUNDRY_SHINKA_BACKEND_COMMAND`
- `EFOUNDRY_SHINKA_COMPAT_RUNNER`
- `EFOUNDRY_SHINKA_WHEEL`
- `EFOUNDRY_SHINKA_WHEEL_INVENTORY`
- `EFOUNDRY_SHINKA_DEPENDENCY_LOCK`
- `EFOUNDRY_SHINKA_SOURCE_INVENTORY`
- `EFOUNDRY_SHINKA_COMPATIBILITY_PATCH_INVENTORY`
- `EFOUNDRY_SHINKA_RUNTIME_MANIFEST`

The D03 `external_backend_manifest.content_hash` must equal the exact runtime
manifest byte hash, and `source_pin.immutable_package_digest` must equal the
wheel hash. Startup fails closed if any file or digest differs.

The runner imports the pinned upstream `PromptSampler`, `Program`,
`ProgramDatabase`, `DatabaseConfig`, `FixedSampler`, `apply_diff_patch`, and
`apply_full_patch` APIs. It restores only the checkpoint's compressed SQLite
bytes into its fresh working directory, runs upstream archive/island
maintenance, performs a WAL `TRUNCATE` checkpoint, and exports the database,
result, crosswalk, and high-water mark together. It has no provider credentials,
evaluator implementation, execution token, or hidden material. Model calls,
pre-evaluation admission, and S05 execution are parent-owned JSONL callbacks;
generation state is exported only after all callbacks quiesce. Foundry then
independently verifies immutable source regions and protected source-span hashes.
After the seed round, the runner deterministically selects the best restored
same-target program (correct first, then public `combined_score`, generation,
and ID), supplies bounded archive/top-k inspirations to `PromptSampler`, and
patches that exact parent source. The exported crosswalk binds backend parent,
Foundry parent, inspirations, root parent, and parent/evolved source hashes.
Archive membership, island assignment, fixed-bandit observations,
`combined_score`, and the explicit `UNASSESSED` novelty status are search-only
observations. Fitness is recomputed from the candidate-bound public
`raw_evaluator_output`; no container telemetry or backend aggregate is a
scientific metric.
