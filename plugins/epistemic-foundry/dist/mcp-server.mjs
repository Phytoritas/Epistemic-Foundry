#!/usr/bin/env node
// Installed stdio composition for the canonical T01 + T02 surface.

import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  LOCAL_INSTALLED_SERVICE_CAPABILITIES,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
  LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
} from "./foundry-kernel/capabilities/local-installed-service-profile.mjs";
import { serveStdio } from "./plugin-host/mcp/write/adapter.mjs";

import { createInstalledMcpRuntime } from "./installed-mcp-runtime.mjs";
import { observePluginIdentity } from "./runtime-observation.mjs";
import {
  adoptInstalledPersistedWorkspaceBinding,
  createInstalledLocalServiceContext,
} from "./installed-service-authority.mjs";
import {
  applyInstalledPluginDataBinding,
  applyInstalledResearchWorkspaceBinding,
  applyInstalledRuntimeQualificationBinding,
  isManagedCodexPluginRoot,
} from "./installed-workspace-binding.mjs";

const MAX_JSON_FRAME_BYTES = 1024 * 1024;
const OVERSIZED_FRAME_SENTINEL = "\u0000";
const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const isExactInstalledEntrypoint = () => {
  if (import.meta.main !== true) return false;
  try {
    return (
      realpathSync.native(fileURLToPath(import.meta.url)) ===
      realpathSync.native(join(PLUGIN_ROOT, "dist", "mcp-server.mjs"))
    );
  } catch {
    return false;
  }
};

if (
  isExactInstalledEntrypoint() &&
  process.platform === "win32" &&
  isManagedCodexPluginRoot(PLUGIN_ROOT)
) {
  applyInstalledResearchWorkspaceBinding(process.env);
  applyInstalledPluginDataBinding(process.env, PLUGIN_ROOT);
  adoptInstalledPersistedWorkspaceBinding(process.env);
  applyInstalledRuntimeQualificationBinding(process.env);
}

const createEntrypointCallerAuthorityPort = () => {
  if (!isExactInstalledEntrypoint()) return null;
  try {
    const context = createInstalledLocalServiceContext();
    if (context === null) return null;
    const profileAuthority = Object.freeze({
      authenticate: Object.freeze(() =>
        Object.freeze({
          principal_id: LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID,
          principal_type: LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE,
          workspace_id: context.workspaceId,
          capabilities: Object.freeze([
            ...LOCAL_INSTALLED_SERVICE_CAPABILITIES,
          ]),
        })),
    });
    if (!context.qualifyAuthentication(profileAuthority.authenticate())) {
      return null;
    }
    return Object.freeze({
      authenticate: Object.freeze((_admission) => {
        context.authorizeCurrent();
        return profileAuthority.authenticate();
      }),
      authenticateRead: context.authenticateRead,
      authorizeRead: context.authorizeRead,
      authorizeResolution: context.authorizeResolution,
    });
  } catch {
    return null;
  }
};

const installedLocalServiceAuthorityPort =
  createEntrypointCallerAuthorityPort();
const callerAuthorityPort = installedLocalServiceAuthorityPort;
const configuredWorkspaceId = process.env.EFOUNDRY_WORKSPACE_ID;

const installedMcpRuntime = createInstalledMcpRuntime({
  pluginRoot: PLUGIN_ROOT,
  pluginData: process.env.PLUGIN_DATA,
  workspaceRoot: process.env.EFOUNDRY_WORKSPACE_ROOT,
  boundWorkspaceId:
    typeof configuredWorkspaceId === "string" && configuredWorkspaceId.length > 0
      ? configuredWorkspaceId
      : null,
  callerAuthorityPort,
});

let closeAttempted = false;
const closeInstalledRuntimeOnce = () => {
  if (closeAttempted) return;
  closeAttempted = true;
  try {
    installedMcpRuntime.close();
  } catch {
    process.stderr.write("installed MCP runtime close failed\n");
    process.exitCode = 1;
  }
};

/**
 * Bound byte-to-line adapter for canonical T01 stdio framing.
 *
 * It retains at most one 1 MiB frame. Oversized input is discarded through
 * the next delimiter and represented by invalid JSON so T01 remains the only
 * parser and JSON-RPC error mapper.
 */
async function* boundedDecodedLines(input) {
  const frame = Buffer.alloc(MAX_JSON_FRAME_BYTES + 1);
  let frameLength = 0;
  let frameTooLarge = false;

  for await (const rawChunk of input) {
    const chunk = Buffer.isBuffer(rawChunk)
      ? rawChunk
      : Buffer.from(rawChunk, "utf8");
    let offset = 0;

    while (offset < chunk.length) {
      const newline = chunk.indexOf(0x0a, offset);
      const segmentEnd = newline === -1 ? chunk.length : newline;
      const segmentLength = segmentEnd - offset;

      if (!frameTooLarge && segmentLength > 0) {
        const remaining = frame.length - frameLength;
        if (segmentLength > remaining) {
          frameTooLarge = true;
        } else {
          chunk.copy(frame, frameLength, offset, segmentEnd);
          frameLength += segmentLength;
          if (
            frameLength > MAX_JSON_FRAME_BYTES &&
            frame[frameLength - 1] !== 0x0d
          ) {
            frameTooLarge = true;
          }
        }
      }

      if (newline === -1) break;

      if (frameTooLarge) {
        yield OVERSIZED_FRAME_SENTINEL;
      } else {
        const lineLength =
          frameLength > 0 && frame[frameLength - 1] === 0x0d
            ? frameLength - 1
            : frameLength;
        yield frame.subarray(0, lineLength).toString("utf8");
      }
      frameLength = 0;
      frameTooLarge = false;
      offset = newline + 1;
    }
  }

  if (frameTooLarge) {
    yield OVERSIZED_FRAME_SENTINEL;
  } else if (frameLength > 0) {
    const lineLength =
      frame[frameLength - 1] === 0x0d ? frameLength - 1 : frameLength;
    yield frame.subarray(0, lineLength).toString("utf8");
  }
}

const onSignal = (signal) => {
  closeInstalledRuntimeOnce();
  process.exit(signal === "SIGINT" ? 130 : 143);
};

process.once("exit", closeInstalledRuntimeOnce);
process.once("uncaughtExceptionMonitor", closeInstalledRuntimeOnce);
process.once("SIGINT", () => onSignal("SIGINT"));
process.once("SIGTERM", () => onSignal("SIGTERM"));

try {
  await serveStdio(
    boundedDecodedLines(process.stdin),
    (payload) => process.stdout.write(payload),
    installedMcpRuntime.handlerPort,
    { serverVersion: observePluginIdentity(PLUGIN_ROOT).plugin_version },
  );
} catch {
  process.stderr.write("installed stdio MCP service failed\n");
  process.exitCode = 1;
} finally {
  closeInstalledRuntimeOnce();
}
