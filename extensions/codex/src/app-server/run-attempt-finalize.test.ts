import path from "node:path";
import { createAdmittedHostCapabilityTestFixture } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it, onTestFinished } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { createDynamicToolCall, textToolResult } from "./dynamic-tools.test-support.js";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import { collabItem } from "./native-subagent-monitor.test-support.js";
import type { CodexDynamicToolCallParams, CodexServerNotification } from "./protocol.js";
import { hasCodexIntentionalNonTextCompletion } from "./run-attempt-finalize.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createCodexRuntimePlanFixture,
  createRuntimeDynamicTool,
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";
import { attachSqliteSessionTarget } from "./sqlite-session.test-helpers.js";

setupRunAttemptTestHooks();

function baseCompletionInput() {
  return {
    result: {
      didSendViaMessagingTool: false,
      messagingToolSentTexts: [],
      messagingToolSentMediaUrls: [],
      messagingToolSentTargets: [],
      messagingToolSourceReplyPayloads: [],
      preparedTerminalReply: {
        text: "",
        terminalReply: { disposition: "empty" as const },
      },
    },
    telemetry: {
      didSendViaMessagingTool: false,
      messagingToolSentTexts: [],
      messagingToolSentMediaUrls: [],
      messagingToolSentTargets: [],
      messagingToolSourceReplyPayloads: [],
    },
    yieldDetected: false,
  };
}

function callTool(
  harness: ReturnType<typeof createStartedThreadHarness>,
  tool: string,
  callId: string,
  args: CodexDynamicToolCallParams["arguments"] = {},
) {
  return harness.handleServerRequest({
    id: `req-${callId}`,
    method: "item/tool/call",
    params: createDynamicToolCall(tool, args, callId),
  });
}

async function startAttempt(
  tools: ReturnType<typeof createRuntimeDynamicTool>[],
  overrides: Partial<ReturnType<typeof createTestParams>> = {},
) {
  const harness = createStartedThreadHarness();
  const params = Object.assign(
    createTestParams(),
    { runtimePlan: createCodexRuntimePlanFixture(), disableTools: false },
    overrides,
  );
  await attachSqliteSessionTarget(
    params,
    path.join(tempDir, `${params.sessionId}-sessions.json`),
    params.sessionId,
  );
  if (tools.length > 0) {
    setCodexTestToolFactory(params, () => tools);
  }
  setCodexTestModelSupportsTools(params, true);
  onTestFinished(await bindProductionHarnessHostCapabilitiesForTest(params));
  return { harness, run: runCodexAppServerAttempt(params) };
}

describe("hasCodexIntentionalNonTextCompletion", () => {
  it("clears empty classification for yields, silent replies, terminal tools, and side-effect tools", () => {
    expect(
      hasCodexIntentionalNonTextCompletion({
        ...baseCompletionInput(),
        endedByTerminalTool: true,
      }),
    ).toBe(true);

    expect(
      hasCodexIntentionalNonTextCompletion({
        ...baseCompletionInput(),
        yieldDetected: true,
      }),
    ).toBe(true);

    expect(
      hasCodexIntentionalNonTextCompletion({
        ...baseCompletionInput(),
        result: {
          ...baseCompletionInput().result,
          preparedTerminalReply: { text: "", terminalReply: { disposition: "silent" } },
        },
      }),
    ).toBe(true);

    expect(
      hasCodexIntentionalNonTextCompletion({
        ...baseCompletionInput(),
        telemetry: {
          ...baseCompletionInput().telemetry,
          didSendViaMessagingTool: true,
          messagingToolSentTexts: ["Sent to another chat"],
          messagingToolSentTargets: [{ tool: "message", provider: "telegram", to: "other-chat" }],
        },
      }),
    ).toBe(true);

    expect(
      hasCodexIntentionalNonTextCompletion({
        ...baseCompletionInput(),
        telemetry: {
          ...baseCompletionInput().telemetry,
          successfulCronAdds: 1,
        },
      }),
    ).toBe(true);

    expect(
      hasCodexIntentionalNonTextCompletion({
        ...baseCompletionInput(),
        telemetry: {
          ...baseCompletionInput().telemetry,
          acceptedSessionSpawns: [{ runId: "child-run", childSessionKey: "agent:main:sub:1" }],
        },
      }),
    ).toBe(true);

    expect(
      hasCodexIntentionalNonTextCompletion({
        ...baseCompletionInput(),
        telemetry: {
          ...baseCompletionInput().telemetry,
          toolAutoDeliveryMediaUrls: ["/tmp/voice.ogg"],
        },
      }),
    ).toBe(true);

    expect(
      hasCodexIntentionalNonTextCompletion({
        ...baseCompletionInput(),
        result: {
          ...baseCompletionInput().result,
          hostOwnedToolMediaUrls: ["/tmp/generated.png"],
        },
      }),
    ).toBe(true);
  });

  it("preserves empty classification for blank, progress-only (even with cron), and steered-missing turns", () => {
    expect(hasCodexIntentionalNonTextCompletion(baseCompletionInput())).toBe(false);

    expect(
      hasCodexIntentionalNonTextCompletion({
        ...baseCompletionInput(),
        telemetry: {
          ...baseCompletionInput().telemetry,
          didSendViaMessagingTool: true,
          messagingToolSentTexts: ["Still working..."],
          messagingToolSentTargets: [
            { tool: "message", provider: "telegram", to: "source-chat", sourceReplyFinal: false },
          ],
          successfulCronAdds: 1,
        },
      }),
    ).toBe(false);

    expect(
      hasCodexIntentionalNonTextCompletion({
        ...baseCompletionInput(),
        result: {
          ...baseCompletionInput().result,
          sourceReplyDeliveryState: "missing",
        },
        telemetry: {
          ...baseCompletionInput().telemetry,
          didSendViaMessagingTool: true,
          messagingToolSentTexts: ["Earlier turn answer"],
        },
      }),
    ).toBe(false);

    expect(
      hasCodexIntentionalNonTextCompletion({
        ...baseCompletionInput(),
        result: {
          ...baseCompletionInput().result,
          sourceReplyDeliveryState: "missing",
        },
        endedByTerminalTool: true,
      }),
    ).toBe(false);
  });
});

describe("finalizeCodexAttempt empty result classification", () => {
  it("does not classify a yielded turn as empty", async () => {
    const harness = createStartedThreadHarness();
    const params = Object.assign(createTestParams(), {
      runtimePlan: createCodexRuntimePlanFixture(),
      disableTools: false,
      // The first native child loads its tool policy before the parent can yield.
      timeoutMs: 30_000,
    });
    await attachSqliteSessionTarget(
      params,
      path.join(tempDir, `${params.sessionId}-yield-sessions.json`),
      params.sessionId,
    );
    setCodexTestModelSupportsTools(params, true);
    const host = await createAdmittedHostCapabilityTestFixture(params, {
      nativeModelPolicySupport: "exact",
    });
    params.hostCapabilities = host.hostCapabilities;
    params.agentHarnessCompletionScope = host.agentHarnessCompletionScope;
    onTestFinished(() => {
      try {
        host.closeHost();
      } finally {
        host.closeAdmission();
      }
    });

    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    await harness.notify({
      method: "thread/started",
      params: {
        thread: {
          id: "child-1",
          parentThreadId: "thread-1",
          source: { subAgent: { thread_spawn: { parent_thread_id: "thread-1", depth: 1 } } },
        },
      },
    } as CodexServerNotification);
    await harness.notify({
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: collabItem("spawnAgent", ["child-1"], {
          id: "spawn-child-1",
          senderThreadId: "thread-1",
        }),
      },
    } as CodexServerNotification);
    await harness.notify({
      method: "turn/started",
      params: {
        threadId: "child-1",
        turn: { id: "child-turn-1", status: "inProgress", error: null, items: [] },
      },
    } as CodexServerNotification);

    const yieldResponse = await callTool(harness, "sessions_yield", "call-yield", {
      message: "Waiting on subagent",
    });
    expect(yieldResponse, JSON.stringify(yieldResponse)).toMatchObject({
      success: true,
      contentItems: [{ type: "inputText", text: expect.stringContaining('"yielded"') }],
    });
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });

    const result = await run;
    expect(readAttemptTerminal(result)).toMatchObject({
      aborted: false,
      timedOut: false,
      promptError: null,
    });
    expect(result.yieldDetected).toBe(true);
    expect(result.agentHarnessResultClassification).toBeUndefined();
  });

  it.each([
    { action: "add", expectEmpty: false },
    { action: "status", expectEmpty: true },
  ])(
    "classifies cron.$action terminal outcome cleanly (expectEmpty=$expectEmpty)",
    async ({ action, expectEmpty }) => {
      const cronTool = {
        ...createRuntimeDynamicTool("cron"),
        parameters: {
          type: "object",
          properties: { action: { type: "string" } },
          required: ["action"],
          additionalProperties: false,
        },
        execute: async (_id: string, params: unknown) =>
          textToolResult(`cron:${String((params as { action?: string }).action)}`, { ok: true }),
      };

      const { harness, run } = await startAttempt([cronTool]);
      await run.waitForTurnAccepted();
      const cronResponse = await callTool(harness, "cron", `call-cron-${action}`, { action });
      expect(cronResponse).toMatchObject({ success: true });
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      const result = await run;
      if (expectEmpty) {
        expect(result.successfulCronAdds).toBeUndefined();
        expect(result.agentHarnessResultClassification).toBe("empty");
      } else {
        expect(result.successfulCronAdds).toBe(1);
        expect(result.agentHarnessResultClassification).toBeUndefined();
      }
    },
  );

  it("keeps empty classification for a blank unanswered turn", async () => {
    const { harness, run } = await startAttempt([]);
    await run.waitForTurnAccepted();
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });

    const result = await run;
    expect(result.assistantTexts).toEqual([]);
    expect(result.agentHarnessResultClassification).toBe("empty");
  });
});
