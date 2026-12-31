import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { isExactToolGrant, type ToolGrant } from "../../shared/tool-grant.js";
import { materializeRequesterScopedMcpToolsForHarnessRunCore } from "../agent-bundle-mcp-harness.js";
import { setBundleMcpToolServerInstructions } from "../agent-bundle-mcp-instructions.js";
import { getAdvertisedScopedMcpCatalog } from "../agent-bundle-mcp-manager-api.js";
import {
  listSessionMcpNamespaces,
  loadSessionMcpConfig,
} from "../agent-bundle-mcp-runtime-config.js";
import {
  acquireSessionMcpRuntime,
  materializeBundleMcpToolsForRun,
} from "../agent-bundle-mcp-tools.js";
import type { BundleMcpToolRuntime } from "../agent-bundle-mcp-types.js";
import { applyFinalEffectiveToolPolicy } from "../embedded-agent-runner/effective-tool-policy.js";
import {
  applyEmbeddedToolGrant,
  shouldCreateBundleMcpRuntimeForGrant,
} from "../embedded-agent-runner/run/attempt-tool-grant.js";
import { resolveToolHookRequesterIdentity } from "../tool-hook-requester.js";
import type { AnyAgentTool } from "../tools/common.js";
import { cliBackendLog } from "./log.js";
import { cliRunToolHookRequesterSource } from "./mcp-grant-context.js";
import type { resolveCliNativeMcpPolicy } from "./prepare-mcp.js";
import type { RunCliAgentParams } from "./types.js";

type CliCapabilityProfile = Awaited<ReturnType<typeof resolveCliNativeMcpPolicy>>;

export type CliLoopbackBundleMcp = {
  tools: readonly AnyAgentTool[];
  takeCleanup: () => () => Promise<void>;
  [Symbol.asyncDispose]: () => Promise<void>;
};

export async function prepareCliLoopbackBundleMcp(params: {
  run: RunCliAgentParams;
  storeAdmission?: object;
  config: OpenClawConfig;
  workspaceDir: string;
  agentId: string;
  agentDir: string;
  resolveCapabilityProfile: () => Promise<CliCapabilityProfile>;
  runtimeToolsAllow?: ToolGrant;
}): Promise<CliLoopbackBundleMcp | undefined> {
  const { run } = params;
  if (!run.sessionId) {
    return undefined;
  }
  const configuredServers = loadSessionMcpConfig({
    workspaceDir: params.workspaceDir,
    cfg: params.config,
    toolOverrides: run.toolOverrides,
    logDiagnostics: false,
  });
  if (Object.keys(configuredServers.loaded.mcpServers).length === 0) {
    return undefined;
  }
  const capabilityProfile = await params.resolveCapabilityProfile();
  const mcpConfig = {
    workspaceDir: params.workspaceDir,
    cfg: params.config,
    toolOverrides: run.toolOverrides,
    toolDenylist: capabilityProfile.policy.explicitToolDenylist,
  };
  const resolved = loadSessionMcpConfig({
    ...mcpConfig,
    logDiagnostics: false,
  });
  if (Object.keys(resolved.loaded.mcpServers).length === 0) {
    return undefined;
  }
  const toolsAllow = params.runtimeToolsAllow ?? run.cliToolAvailability?.openClaw;
  const enabled = shouldCreateBundleMcpRuntimeForGrant({
    toolsEnabled: true,
    disableTools: run.disableTools,
    toolsAllow,
    resolveConfiguredMcpNamespaces: () =>
      listSessionMcpNamespaces(
        resolved,
        isExactToolGrant(toolsAllow) ? undefined : Object.keys(params.config.mcp?.servers ?? {}),
      ),
  });
  if (!enabled) {
    return undefined;
  }
  // Requester-scoped servers bind to the turn's conversation and verified sender, the
  // same ones its tool hooks see: a server that binds authority to the conversation
  // (an approved email, say) must get the call from the chat that approved it.
  // Completions and automations have no sender and stay background. The shared
  // runtime below stays turn-independent, so a session's turns keep one warm runtime.
  const requester = resolveToolHookRequesterIdentity(cliRunToolHookRequesterSource(run));
  let materialized: BundleMcpToolRuntime;
  let requesterScoped: Awaited<
    ReturnType<typeof materializeRequesterScopedMcpToolsForHarnessRunCore>
  >;
  try {
    const acquisition = await acquireSessionMcpRuntime({
      ...mcpConfig,
      storeAdmission: params.storeAdmission,
      sessionId: run.sessionId,
      sessionKey: run.sessionKey,
      agentId: params.agentId,
      agentDir: params.agentDir,
      // Shared servers only; requester-scoped servers follow below, bound to
      // this turn's requester.
      requesterSenderId: undefined,
      staticOnly: true,
      agentAccountId: run.agentAccountId,
      messageChannel: run.messageChannel ?? run.messageProvider,
    });
    materialized = await materializeBundleMcpToolsForRun({
      ...acquisition,
      agentId: params.agentId,
    });
    try {
      // The listed catalog must not depend on which turn asks for it, so
      // requester-scoped tools come from the session's advertised catalog.
      // Calls bind to this turn's verified sender. A senderless turn
      // (completion, automation, child run) binds the servers that accept agent
      // and session identity as a background caller; the others refuse calls.
      requesterScoped = await materializeRequesterScopedMcpToolsForHarnessRunCore({
        storeAdmission: params.storeAdmission,
        workspaceDir: params.workspaceDir,
        cfg: params.config,
        toolOverrides: run.toolOverrides,
        sessionId: run.sessionId,
        sessionKey: run.sessionKey,
        agentId: params.agentId,
        agentDir: params.agentDir,
        requesterSenderId: requester.senderId,
        agentAccountId: run.agentAccountId,
        messageChannel: run.messageChannel ?? run.messageProvider,
        chatType: requester.chatType,
        conversationId: requester.conversationId,
        reservedToolNames: materialized.tools.map((tool) => tool.name),
      });
    } catch (error) {
      await materialized.dispose();
      throw error;
    }
    const refusedServers = requester.senderId
      ? []
      : [
          ...new Set(
            (requesterScoped?.tools ?? []).flatMap(
              (tool) => getPluginToolMeta(tool)?.mcp?.serverName ?? [],
            ),
          ),
        ];
    if (refusedServers.length > 0) {
      cliBackendLog.info(
        `requester-scoped MCP servers on a turn without a verified sender (background identity, or refused where a sender is required): ${refusedServers.toSorted().join(", ")}`,
      );
    }
    const servers = {
      ...getAdvertisedScopedMcpCatalog(run.sessionId)?.servers,
      ...acquisition.runtime.peekCatalog()?.servers,
    };
    for (const tool of [...materialized.tools, ...(requesterScoped?.tools ?? [])]) {
      const serverName = getPluginToolMeta(tool)?.mcp?.serverName;
      if (serverName && Object.hasOwn(servers, serverName)) {
        setBundleMcpToolServerInstructions(tool, serverName, servers[serverName]?.instructions);
      }
    }
  } catch (error) {
    cliBackendLog.warn(`configured MCP servers unavailable for this CLI run: ${String(error)}`);
    return undefined;
  }
  if (materialized.restrictAppTools) {
    materialized.restrictAppTools(
      applyFinalEffectiveToolPolicy({
        bundledTools: applyEmbeddedToolGrant(
          materialized.appTools ?? materialized.tools,
          toolsAllow,
          { toolMeta: (tool) => getPluginToolMeta(tool) },
        ),
        config: params.config,
        workspaceDir: params.workspaceDir,
        conversationCapabilityProfile: capabilityProfile,
        warn: (message) => cliBackendLog.warn(message),
      }),
    );
  }
  let owned = true;
  const dispose = async () => {
    await Promise.all([materialized.dispose(), requesterScoped?.dispose()]);
  };
  return {
    tools: [...materialized.tools, ...(requesterScoped?.tools ?? [])],
    takeCleanup: () => {
      owned = false;
      return dispose;
    },
    [Symbol.asyncDispose]: async () => {
      if (owned) {
        owned = false;
        await dispose();
      }
    },
  };
}
