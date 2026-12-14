import { getActiveDiagnosticTraceContext } from "../../infra/diagnostic-trace-context.js";
import { buildAgentHookContextChannelFields } from "../../plugins/hook-agent-context.js";
import type { PluginHookAgentContext } from "../../plugins/hook-types.js";
import type { HookContext } from "../agent-tools.before-tool-call.types.js";
import type { RunCliAgentParams } from "./types.js";

export function buildCliPromptBuildHookContext(
  params: RunCliAgentParams,
  prepared: { agentId: string; workspaceDir: string; modelId: string },
): PluginHookAgentContext {
  return {
    runId: params.runId,
    ...buildCliTurnOriginFields(params),
    agentId: prepared.agentId,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    workspaceDir: prepared.workspaceDir,
    modelId: prepared.modelId,
    trigger: params.trigger,
    ...buildAgentHookContextChannelFields(params),
  };
}

/**
 * Who a CLI turn answers, from where and on which provider. Every agent hook of the run
 * takes these from here: a gate that checks them (the Owner's own chat, say) must see in
 * before_agent_run what the prompt hooks saw.
 */
export function buildCliTurnOriginFields(
  params: RunCliAgentParams,
): Pick<PluginHookAgentContext, "trace" | "inputProvenance" | "modelProviderId" | "requester"> {
  return {
    // Reuses the host-owned run trace. A new trace here would break source proofs.
    ...buildCliRunOrigin(params),
    modelProviderId: params.provider,
    ...(params.trigger === "user" && params.senderId && params.chatId
      ? {
          requester: {
            senderId: params.senderId,
            conversationId: params.chatId,
            ...(params.chatType ? { chatType: params.chatType } : {}),
            ...(params.messageChannel ? { channel: params.messageChannel } : {}),
            ...(params.agentAccountId ? { accountId: params.agentAccountId } : {}),
            ...(params.senderIsOwner !== undefined ? { senderIsOwner: params.senderIsOwner } : {}),
          },
        }
      : {}),
  };
}

/** The run's trace and the origin of its input, as embedded runs give them to tools. */
export type CliRunOrigin = Pick<HookContext, "trace" | "inputProvenance">;

/**
 * Prompt hooks and the tool calls the program makes over the loopback MCP
 * server both take the run's origin from here, so a tool that checks it (a
 * permission proof by trace, a steward-only tool by input origin) sees what
 * the prompt hooks saw. Reads the active run trace: call it in the run's scope.
 */
export function buildCliRunOrigin(params: RunCliAgentParams): CliRunOrigin {
  const trace = getActiveDiagnosticTraceContext();
  return {
    ...(trace ? { trace } : {}),
    ...(params.inputProvenance ? { inputProvenance: params.inputProvenance } : {}),
  };
}
