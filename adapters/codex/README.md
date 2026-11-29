# Codex adapter

The production adapter packages the Foundry skills and optional MCP in a native plugin. Canonical roles are compiled into built-in Codex subagent types because host role registration may be narrower than the Foundry role vocabulary. The adapter injects only the selected RoleSpec, ContextCapsule and schemas, then validates ResultEnvelope and expected count.

The adapter checks the hook files listed in the plugin manifest and reports unregistered events as `UNOBSERVED`. It reports `DEGRADED` when a declared runtime target is missing. The Foundry Kernel applies its own gates.
