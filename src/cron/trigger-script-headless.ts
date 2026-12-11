import { bindAgentToolSourceExecutionGuard } from "../agents/agent-tool-source-execution-guard.js";
import { wrapToolWithAbortSignal } from "../agents/agent-tools.abort.js";
import {
  rewrapToolWithBeforeToolCallHook,
  type HookContext,
} from "../agents/agent-tools.before-tool-call.js";
import { getBeforeToolCallHookContext } from "../agents/before-tool-call-metadata.js";
import type {
  CodeModeNamespaceDescriptor,
  SerializedCodeModeNamespaceValue,
} from "../agents/code-mode-namespaces.js";
import type { ToolSearchToolContext } from "../agents/tool-search.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { getActiveDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";

export function triggerStateNamespace(
  state: unknown,
  streamBatch?: string,
): CodeModeNamespaceDescriptor {
  const entries: Array<[string, SerializedCodeModeNamespaceValue]> = [
    ["state", { kind: "value", value: state }],
  ];
  if (streamBatch !== undefined) {
    entries.push(["streamBatch", { kind: "value", value: streamBatch }]);
  }
  return { id: "cron:trigger", globalName: "trigger", scope: { kind: "object", entries } };
}

/** Headless tools execute inside the admitted occurrence, including their argument and result hooks. */
export function createCronScriptToolExecutor(
  caller: Parameters<typeof withGatewayToolCallerIdentity>[0],
  assertActive: () => void,
  signal: AbortSignal,
  hookContext?: HookContext,
  invocation?: Pick<HookContext, "runId" | "trigger"> & { jobId?: string },
): NonNullable<ToolSearchToolContext["executeTool"]> {
  return (call) =>
    withGatewayToolCallerIdentity(caller, async () => {
      assertActive();
      const toolContext = getBeforeToolCallHookContext(call.tool as AnyAgentTool);
      // Guard the final wrapper so catalog preparation cannot discard the invocation fence.
      const tool = wrapToolWithAbortSignal(
        rewrapToolWithBeforeToolCallHook(
          // SAFETY: Headless registration and preparation retain AnyAgentTool instances.
          bindAgentToolSourceExecutionGuard(call.tool as AnyAgentTool, assertActive),
          {
            ...(toolContext ?? hookContext),
            ...invocation,
            trace: getActiveDiagnosticTraceContext(),
          },
        ),
        signal,
      );
      const result = await tool.execute(call.toolCallId, call.input, call.signal, call.onUpdate);
      assertActive();
      return await call.acceptResultBeforeProjection(result);
    });
}
