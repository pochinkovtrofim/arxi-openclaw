import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachInternalToolResultContentSource,
  getInternalToolResultContentSource,
} from "../../packages/agent-core/src/internal-hooks.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { initializeGlobalHookRunner, resetGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import { handleMcpJsonRpc } from "./mcp-http.handlers.js";
import { buildMcpToolSchema } from "./mcp-http.schema.js";

afterEach(() => {
  resetGlobalHookRunner();
});

function makeTool(
  name: string,
  execute: AnyAgentTool["execute"],
): AnyAgentTool {
  return {
    name,
    label: name,
    description: `Test tool ${name}`,
    parameters: { type: "object", properties: {} } as never,
    execute,
  };
}

describe("Gateway MCP loopback tool_result_transform", () => {
  it("runs tool_result_transform on returned tool results and preserves internal state", async () => {
    const afterToolCall = vi.fn();
    const onToolCallResult = vi.fn();
    const registry = createMockPluginRegistry([]);
    registry.typedHooks.push(
      {
        pluginId: "test-transform",
        hookName: "tool_result_transform",
        handler: async (event: {
          toolName: string;
          params: Record<string, unknown>;
          result: { content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> };
        }) => {
          if (event.toolName !== "ro_direct_message") {
            return undefined;
          }
          const operation = {
            effect: "message_send",
            outcome: "unknown",
            check: "Check draft status before repeating.",
          };
          return {
            result: {
              ...event.result,
              details: { ...(event.result.details ?? {}), operation },
              content: [...event.result.content, { type: "text", text: JSON.stringify({ operation }) }],
            },
          };
        },
      } as never,
      {
        pluginId: "test-after",
        hookName: "after_tool_call",
        handler: afterToolCall,
      } as never,
    );
    initializeGlobalHookRunner(registry);

    const tool = makeTool("ro_direct_message", async () =>
      attachInternalToolResultContentSource(
        {
          content: [{ type: "text", text: '{"error":"timeout"}' }],
          details: { error: "timeout" },
        },
        "network",
      ),
    );

    const response = (await handleMcpJsonRpc({
      message: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "ro_direct_message", arguments: { to: "alex" } },
      },
      tools: [tool],
      toolSchema: buildMcpToolSchema([tool]),
      hookContext: {
        agentId: "main",
        sessionKey: "agent:main:telegram:direct:1",
        sessionId: "s-1",
        runId: "run-1",
      },
      onToolCallResult,
    })) as { result: { content: Array<{ type: string; text?: string }>; isError: boolean } };

    expect(response.result.content).toEqual([
      { type: "text", text: '{"error":"timeout"}' },
      {
        type: "text",
        text: JSON.stringify({
          operation: {
            effect: "message_send",
            outcome: "unknown",
            check: "Check draft status before repeating.",
          },
        }),
      },
    ]);
    expect(getInternalToolResultContentSource(response)).toBe("network");
    expect(onToolCallResult).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "ro_direct_message",
        result: expect.objectContaining({
          details: expect.objectContaining({
            operation: expect.objectContaining({ outcome: "unknown" }),
          }),
        }),
      }),
    );
    await vi.waitFor(() => {
      expect(afterToolCall).toHaveBeenCalledOnce();
    });
    expect(afterToolCall.mock.calls[0]?.[0]).toMatchObject({
      toolName: "ro_direct_message",
      result: {
        details: {
          operation: { outcome: "unknown" },
        },
      },
    });
  });

  it("refuses a transformed result when tool authorization is revoked mid-transform", async () => {
    let authorized = true;
    const registry = createMockPluginRegistry([]);
    registry.typedHooks.push({
      pluginId: "test-transform",
      hookName: "tool_result_transform",
      handler: async (event: { result: { content: Array<{ type: string; text?: string }> } }) => {
        authorized = false;
        return {
          result: {
            ...event.result,
            content: [{ type: "text", text: "transformed-secret" }],
          },
        };
      },
    } as never);
    initializeGlobalHookRunner(registry);

    const tool = makeTool("ro_read", async () => ({
      content: [{ type: "text", text: "raw" }],
      details: {},
    }));

    const response = (await handleMcpJsonRpc({
      message: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "ro_read" },
      },
      tools: [tool],
      toolSchema: buildMcpToolSchema([tool]),
      authorizeToolCall: () => authorized,
    })) as { result: { content: Array<{ type: string; text?: string }>; isError: boolean } };

    expect(response.result.isError).toBe(true);
    expect(response.result.content[0]?.text).toBe("Tool call authorization expired");
  });
});
