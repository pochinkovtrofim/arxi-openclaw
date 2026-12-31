import type { OpenClawConfig } from "../config/types.openclaw.js";
import { finalizeAgentToolAvailability } from "./agent-tool-availability.js";
import { bindAssembledAgentToolActionDescriptor } from "./agent-tool-metadata.js";
import {
  type HookContext,
  isToolWrappedWithBeforeToolCallHook,
  wrapToolWithBeforeToolCallHook,
} from "./agent-tools.before-tool-call.js";
import { applyGatewayToolPolicy } from "./gateway-tool-policy.js";
import { gateToolsByClientCaps } from "./openclaw-tools.client-caps.js";
import type { OpenClawToolsOptions } from "./openclaw-tools.types.js";
import { guardScheduledOwnerOnlyTools } from "./scheduled-owner-tool-guard.js";
import {
  resolveSessionReadInvocationPolicy,
  wrapToolWithSessionReadInvocationPolicy,
} from "./session-read-invocation-policy.js";
import { listsFixedToolSet } from "./tool-search-config.js";
import type { AnyAgentTool } from "./tools/common.js";
import { createGatewayToolCallerWrapper } from "./tools/gateway-caller-context.js";

/** Apply the final tool policy and bind each tool's action descriptor. */
export function assembleOpenClawTools(params: {
  tools: AnyAgentTool[];
  options: OpenClawToolsOptions | undefined;
  config: OpenClawConfig | undefined;
}): AnyAgentTool[] {
  const { options, config } = params;
  const sessionKey = options?.runSessionKey ?? options?.agentSessionKey;
  const allTools = guardScheduledOwnerOnlyTools(
    finalizeAgentToolAvailability(
      applyGatewayToolPolicy(
        gateToolsByClientCaps(
          params.tools,
          options?.clientCaps,
          listsFixedToolSet(sessionKey)
            ? undefined
            : (options?.listingClientCaps ?? options?.clientCaps ?? []),
        ),
        config,
      ),
    ),
    options?.scheduledToolTargets?.assertOwnerCurrent,
  );
  for (const tool of allTools) {
    bindAssembledAgentToolActionDescriptor(tool);
  }
  return allTools;
}

/** Bind caller identity and invocation hooks to an assembled tool list, one for one. */
export function wrapOpenClawTools(params: {
  tools: AnyAgentTool[];
  options: OpenClawToolsOptions | undefined;
  config: OpenClawConfig | undefined;
  hookAgentId: string;
  gatewayCallerAccountId: string | undefined;
}): AnyAgentTool[] {
  const { options, config, hookAgentId, gatewayCallerAccountId, tools: allTools } = params;
  const wrapGatewayCallerIdentity = createGatewayToolCallerWrapper(
    hookAgentId,
    options ? { ...options, agentAccountId: gatewayCallerAccountId } : options,
  );
  const sessionReadPolicy = resolveSessionReadInvocationPolicy(options);
  const wrapExecutionContext = (tool: AnyAgentTool) =>
    wrapGatewayCallerIdentity(wrapToolWithSessionReadInvocationPolicy(tool, sessionReadPolicy));

  if (options?.wrapBeforeToolCallHook === false) {
    return allTools.map(wrapExecutionContext);
  }
  const defaultHookContext: HookContext = {
    ...(hookAgentId ? { agentId: hookAgentId } : {}),
    ...(config ? { config } : {}),
    ...(options?.agentSessionKey ? { sessionKey: options.agentSessionKey } : {}),
    ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options?.currentChannelId ? { channelId: options.currentChannelId } : {}),
  };
  const hookContext = { ...defaultHookContext, ...options?.beforeToolCallHookContext };
  return allTools
    .map((tool) =>
      isToolWrappedWithBeforeToolCallHook(tool)
        ? tool
        : wrapToolWithBeforeToolCallHook(tool, hookContext),
    )
    .map(wrapExecutionContext);
}

/** Apply the final policy before binding caller identity and invocation hooks. */
export function finalizeOpenClawTools(params: {
  tools: AnyAgentTool[];
  options: OpenClawToolsOptions | undefined;
  config: OpenClawConfig | undefined;
  hookAgentId: string;
  gatewayCallerAccountId: string | undefined;
}): AnyAgentTool[] {
  const { options } = params;
  const assembled = assembleOpenClawTools(params);
  options?.recordToolPrepStage?.("openclaw-tools:client-capabilities");
  if (options?.wrapBeforeToolCallHook !== false) {
    options?.recordToolPrepStage?.("openclaw-tools:tool-hooks");
  }
  return wrapOpenClawTools({ ...params, tools: assembled });
}
