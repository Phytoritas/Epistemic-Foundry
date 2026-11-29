#!/usr/bin/env node
// Issue one LOCAL_STDIO_READ_V1 binding for an existing PLUGIN_DATA root.
//
// A binding is bound to the exact G03 root identities of its workspace root
// and its PLUGIN_DATA root, so a copied store needs its own binding before it
// can be read.  This helper derives the grant with the same canonical rule the
// loader verifies; it cannot mint authority for roots that do not exist.

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  LOCAL_STDIO_BINDING_FILENAME,
  LOCAL_STDIO_BINDING_VERSION,
  deriveLocalStdioBindingGrantHash,
} from "../packages/plugin-host/src/mcp/read/local-stdio-binding.mjs";
import {
  PATH_BOUNDARY,
  readRootIdentity,
  resolvePluginPaths,
} from "../packages/plugin-host/src/paths/path-resolution.mjs";

const [pluginRoot, pluginData, workspaceRoot, workspaceId] = process.argv.slice(2);
if (!pluginRoot || !pluginData || !workspaceRoot || !workspaceId) {
  process.stderr.write(
    "usage: issue_local_stdio_binding.mjs <pluginRoot> <pluginData> <workspaceRoot> <workspaceId>\n",
  );
  process.exit(2);
}

const resolution = resolvePluginPaths({ pluginRoot, pluginData, workspaceRoot });
const binding = {
  binding_version: LOCAL_STDIO_BINDING_VERSION,
  protocol_version: "2026-07-28",
  principal_id: "SVC-LOCAL-BENCHMARK-READ-BINDING",
  principal_type: "service",
  workspace_id: workspaceId,
  workspace_root: resolution.workspaceRoot,
  workspace_root_identity: readRootIdentity(resolution, PATH_BOUNDARY.WORKSPACE_ROOT),
  plugin_data_root_identity: readRootIdentity(resolution, PATH_BOUNDARY.PLUGIN_DATA),
  capabilities: ["mcp.read.session"],
  issued_at: "2026-01-01T00:00:00Z",
  expires_at: "2099-01-01T00:00:00Z",
};
binding.grant_hash = deriveLocalStdioBindingGrantHash(binding);
const target = join(resolution.pluginData, LOCAL_STDIO_BINDING_FILENAME);
writeFileSync(target, `${JSON.stringify(binding)}\n`, "utf8");
process.stdout.write(
  `${JSON.stringify({ path: target, workspace_id: workspaceId })}\n`,
);
