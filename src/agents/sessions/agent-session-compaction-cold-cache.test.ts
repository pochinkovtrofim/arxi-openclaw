import type { Context, Model } from "openclaw/plugin-sdk/llm";
import { describe, expect, it } from "vitest";
import {
  collectCompactionEnds,
  createAssistant,
  createAssistantResultStream,
  createAutoCompactionSettings,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import {
  createCompactionHandlers,
  createResourceLoader,
} from "./agent-session-loop-resource-loader.test-support.js";
import { SessionManager } from "./session-manager.js";

registerAgentSessionLoopTestLifecycle();

function createResultHandlers(summary: string) {
  const handlers = createCompactionHandlers();
  handlers.set("session_before_compact", [
    async (event: unknown) => {
      const preparation = (
        event as { preparation: { firstKeptEntryId: string; tokensBefore: number } }
      ).preparation;
      return {
        compaction: {
          summary,
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
        },
      };
    },
  ]);
  return handlers;
}

describe("cold prompt cache", () => {
  const runPrompt = async (params: {
    ageMs: number;
    contextTokens: number;
    summaryFails?: boolean;
  }) => {
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage({ role: "user", content: "old prompt", timestamp: 1 });
    sessionManager.appendMessage({
      ...createAssistant(
        testModel,
        [{ type: "text", text: "old answer" }],
        "stop",
        params.contextTokens,
      ),
      timestamp: Date.now() - params.ageMs,
    });
    const settingsManager = createAutoCompactionSettings();
    settingsManager.applyOverrides({
      compaction: { coldCache: { minTokens: 1_000, ttlMs: 60_000 } },
    });
    streamMocks.streamSimple.mockImplementation((activeModel: Model, context: Context) => {
      // The summary request is the only one that does not carry the new prompt yet.
      if (params.summaryFails && !JSON.stringify(context.messages).includes("current question")) {
        throw new Error("summary failed");
      }
      return createAssistantResultStream(
        createAssistant(activeModel, [{ type: "text", text: "complete answer" }]),
      );
    });
    const { session } = await createTestSession({
      sessionManager,
      settingsManager,
      resourceLoader: createResourceLoader(
        params.summaryFails ? new Map() : createResultHandlers("condensed history"),
      ),
    });
    const compactionEvents = collectCompactionEnds(session);
    await session.prompt("current question");
    return { compactionEvents, answer: session.getLastAssistantText() };
  };

  it("compacts before the prompt once the cache has expired", async () => {
    const { compactionEvents, answer } = await runPrompt({ ageMs: 120_000, contextTokens: 1_000 });

    expect(compactionEvents).toHaveLength(1);
    expect(compactionEvents[0]).toMatchObject({
      reason: "threshold",
      outcome: { status: "completed" },
    });
    expect(answer).toBe("complete answer");
  });

  it("still answers when the summary fails", async () => {
    const { compactionEvents, answer } = await runPrompt({
      ageMs: 120_000,
      contextTokens: 1_000,
      summaryFails: true,
    });

    expect(compactionEvents).toHaveLength(1);
    expect(compactionEvents[0]).toMatchObject({ outcome: { status: "failed" } });
    expect(answer).toBe("complete answer");
  });

  it.each([
    ["the cache is warm", { ageMs: 1_000, contextTokens: 1_000 }],
    ["the session is small", { ageMs: 120_000, contextTokens: 500 }],
  ])("keeps the history while %s", async (_name, params) => {
    expect((await runPrompt(params)).compactionEvents).toEqual([]);
  });
});
