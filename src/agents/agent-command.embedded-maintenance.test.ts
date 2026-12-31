import { describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions/types.js";
import {
  agentCommand,
  compactionTestRuntime,
  compactionTestState as state,
  findCompactionSessionEntry as findStoredSessionEntry,
  makeCompactionResult as makeResult,
  readCompactionLifecyclePhases as readLifecyclePhases,
  registerAgentCommandCompactionTestHooks,
  requireCompactionStorePath as requireStorePath,
  COMPACTION_ERROR,
} from "./agent-command.compaction.test-support.js";
import {
  rememberCliDaySummaryReplay,
  resetCliDaySummaryReplaysForTest,
} from "./cli-runner/day-summary-replay.js";
import type { RunCliAgentParams } from "./cli-runner/types.js";
import { runAgentAttempt } from "./command/attempt-execution.js";
import * as embeddedAgent from "./embedded-agent.js";
import { LiveSessionModelSwitchError } from "./live-model-switch-error.js";
import { dropCliDayPause, readCliDayPauses } from "./session-maintenance/cli-day-pause-store.js";
import { waitForSessionMaintenance } from "./session-maintenance/coordinator.js";
import * as sessionMaintenance from "./session-maintenance/run.js";

const {
  createAgentRunRestartAbortError,
  loadSessionEntry,
  patchSessionEntryCore,
  replaceSessionEntry,
  rotateAgentEventLifecycleGeneration,
} = compactionTestRuntime;

registerAgentCommandCompactionTestHooks();

describe("agentCommand embedded maintenance", () => {
  it.each([
    { spawnedBy: "agent:main:parent", profile: "selected-human" },
    { spawnedBy: undefined, profile: undefined },
  ])(
    "hands the successful foreground prompt profile to maintenance (spawnedBy=$spawnedBy)",
    async ({ spawnedBy, profile }) => {
      const sessionId = "maintenance-profile";
      const sessionKey = `agent:main:explicit:${sessionId}`;
      await compactionTestRuntime.replaceSessionEntry(
        { sessionKey, storePath: requireStorePath() },
        {
          sessionId,
          updatedAt: Date.now(),
          createdActor: { type: "human", source: "profile", id: "selected-human" },
          spawnedBy,
        },
      );
      state.runAgentAttemptMock.mockImplementationOnce(runAgentAttempt);
      using foreground = vi
        .spyOn(embeddedAgent, "runEmbeddedAgent")
        .mockImplementationOnce(async (run) => {
          run.onSuccessfulAuthProfile?.("openai:successful");
          return makeResult({
            sessionId,
            text: "answer",
            runner: "embedded",
            agentHarnessId: "openclaw",
          });
        });
      using schedule = vi
        .spyOn(sessionMaintenance, "scheduleTurnEndMaintenance")
        .mockImplementation(() => {});

      await agentCommand({ message: "continue", sessionId, sessionKey });

      expect(foreground.mock.calls[0]?.[0]).toMatchObject({
        bootstrapUserProfileId: undefined,
        sessionUserProfileId: profile,
      });
      expect(schedule.mock.calls[0]?.[0]?.followupRun.run).toMatchObject({
        authProfileId: "openai:successful",
        sessionUserProfileId: profile,
      });
    },
  );

  it.each([
    {
      retry: "model context",
      replaceWriter: false,
      initialTokens: 42,
      currentContextSnapshot: { tokens: 95_000 },
    },
    {
      retry: "model context",
      replaceWriter: true,
      initialTokens: 42,
      currentContextSnapshot: { tokens: 95_000 },
    },
    {
      retry: "custody only after unknown compaction",
      replaceWriter: false,
      initialTokens: undefined,
      currentContextSnapshot: undefined,
    },
  ])(
    "keeps count-zero retry $retry on its retained writer (replacement=$replaceWriter)",
    async ({ replaceWriter, initialTokens, currentContextSnapshot }) => {
      const sessionId = "retry-context-owner";
      const sessionKey = `agent:main:explicit:${sessionId}`;
      const storePath = requireStorePath();
      let retainedWriter: string | undefined;
      state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
        const target = params.sessionTarget;
        const entry = target ? loadSessionEntry(target) : undefined;
        if (!target || !entry) {
          throw new Error("expected the first candidate owner");
        }
        retainedWriter = entry.activeWriterRunId;
        params.onCompactionAccounting?.({
          kind: "durable",
          count: 1,
          currentContextSnapshot: { tokens: initialTokens },
          target: {
            ...target,
            lifecycleRevision: entry.lifecycleRevision,
            activeWriterRunId: entry.activeWriterRunId,
          },
        });
        throw new LiveSessionModelSwitchError({
          provider: params.providerOverride,
          model: params.modelOverride,
          authProfileId: "switched-profile",
          authProfileIdSource: "user",
        });
      });
      state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
        const target = params.sessionTarget;
        if (!target) {
          throw new Error("expected the retry target");
        }
        if (replaceWriter) {
          await patchSessionEntryCore(target, () => ({
            activeWriterRunId: "replacement-writer",
            compactionCount: 7,
            totalTokens: 777,
            totalTokensFresh: true,
            totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
          }));
        }
        const entry = loadSessionEntry(target);
        if (!entry) {
          throw new Error("expected the retry owner");
        }
        params.onCompactionAccounting?.({
          kind: "durable",
          count: 0,
          ...(currentContextSnapshot ? { currentContextSnapshot } : {}),
          target: {
            ...target,
            lifecycleRevision: entry.lifecycleRevision,
            activeWriterRunId: entry.activeWriterRunId,
          },
        });
        const result = makeResult({ sessionId, text: "retry answer", runner: "embedded" });
        if (!currentContextSnapshot) {
          const usage = { input: 95_000, output: 10 };
          result.meta.agentMeta = {
            ...result.meta.agentMeta!,
            promptTokens: 95_000,
            usage,
            lastCallUsage: usage,
          };
        }
        return result;
      });

      await agentCommand({ message: "continue", sessionId, sessionKey });

      expect(state.runAgentAttemptMock).toHaveBeenCalledTimes(2);
      const stored = findStoredSessionEntry(sessionKey);
      expect(stored).toMatchObject({
        sessionId,
        compactionCount: replaceWriter ? 7 : 1,
        totalTokensFresh: replaceWriter || currentContextSnapshot !== undefined,
      });
      expect(stored?.totalTokens).toBe(replaceWriter ? 777 : currentContextSnapshot?.tokens);
      if (!currentContextSnapshot) {
        expect(stored).toMatchObject({ inputTokens: 95_000, outputTokens: 10 });
      }
      expect(loadSessionEntry({ sessionKey, storePath })?.activeWriterRunId).toBe(
        replaceWriter ? "replacement-writer" : retainedWriter,
      );
    },
  );

  it.each(
    (
      [
        ["restart-during-compaction", "reply awaiting transport before restart"],
        ["restart-after-successful-compaction", "reply awaiting transport after compaction"],
        ["stale-during-compaction", "reply retained by its original gateway lifecycle"],
      ] as const
    ).map(([phase, text]) => ({ phase, text })),
  )("does not deliver or clear the pending CLI final for $phase", async ({ phase, text }) => {
    const runner = "cli";
    const sessionId = `${runner}-${phase}`;
    const restart = phase !== "stale-during-compaction";
    const sessionKey = `agent:main:explicit:${sessionId}`;
    const abortController = new AbortController();
    let pendingFinalDelivery: SessionEntry["pendingFinalDelivery"];
    state.runAgentAttemptMock.mockImplementationOnce(async () => {
      return makeResult({ sessionId, text, runner, agentHarnessId: "openclaw" });
    });
    const compact = async (params: { sessionEntry?: SessionEntry }) => {
      pendingFinalDelivery = params.sessionEntry?.pendingFinalDelivery;
      expect(pendingFinalDelivery).toEqual({
        kind: "transport-only",
        intentId: expect.any(String),
        deliveries: [{ id: expect.any(String), state: "prepared" }],
        createdAt: expect.any(Number),
        context: { channel: "discord", to: "discord:dm:123", accountId: "main" },
        sourceRunId: "external:room-message",
      });
      expect(pendingFinalDelivery?.intentId).not.toBe("");
      expect(pendingFinalDelivery?.deliveries?.[0]?.id).not.toBe("");
      if (restart) {
        abortController.abort(createAgentRunRestartAbortError());
      } else {
        rotateAgentEventLifecycleGeneration();
      }
      if (phase === "restart-after-successful-compaction") {
        return params.sessionEntry;
      }
      throw new Error(COMPACTION_ERROR);
    };
    state.runCliTurnCompactionLifecycleMock.mockImplementationOnce(compact);

    await expect(
      agentCommand({
        message: "room message",
        runId: "external:room-message",
        sessionId,
        sessionKey,
        cwd: state.workspaceDir,
        channel: "discord",
        to: "discord:dm:123",
        accountId: "main",
        deliver: true,
        abortSignal: abortController.signal,
      }),
    ).rejects.toThrow("agent run aborted for restart");

    expect(state.runCliTurnCompactionLifecycleMock).toHaveBeenCalledOnce();
    expect(state.deliverAgentCommandResultMock).not.toHaveBeenCalled();
    expect(findStoredSessionEntry(sessionKey)?.pendingFinalDelivery).toEqual(pendingFinalDelivery);
  });

  it("preserves the completed embedded reply when background maintenance loses its lifecycle", async () => {
    const runner = "embedded";
    const sessionId = `${runner}-background-lifecycle`;
    const sessionKey = `agent:main:explicit:${sessionId}`;
    const text = "completed before maintenance retired";
    let entryBeforeRotation: SessionEntry | undefined;
    let maintenanceSignal: AbortSignal | undefined;
    state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
      params.onSuccessfulAuthProfile?.({});
      return makeResult({ sessionId, text, runner, agentHarnessId: "openclaw" });
    });
    const compact = async (params: { sessionEntry?: SessionEntry; abortSignal?: AbortSignal }) => {
      entryBeforeRotation = params.sessionEntry;
      maintenanceSignal = params.abortSignal;
      rotateAgentEventLifecycleGeneration();
      params.abortSignal?.throwIfAborted();
      throw new Error("retired maintenance unexpectedly remained active");
    };
    state.runMemoryFlushIfNeededMock.mockImplementationOnce(compact);

    await agentCommand({
      message: "room message",
      sessionId,
      sessionKey,
      channel: "discord",
      to: "discord:dm:123",
      accountId: "main",
      deliver: true,
    });
    await waitForSessionMaintenance(sessionKey);

    expect(entryBeforeRotation?.pendingFinalDelivery).toBeUndefined();
    expect(maintenanceSignal?.aborted).toBe(true);
    expect(state.deliverAgentCommandResultMock).toHaveBeenCalledWith(
      expect.objectContaining({ payloads: [{ text }] }),
    );
    expect(state.deliverAgentCommandResultMock).toHaveBeenCalledOnce();
    expect(findStoredSessionEntry(sessionKey)?.pendingFinalDelivery).toBeUndefined();
    expect(readLifecyclePhases()).toContain("end");
    expect(readLifecyclePhases()).not.toContain("error");
  });

  it("keeps the pause after a Claude Code answer and runs nothing right after it", async () => {
    const storePath = requireStorePath();
    const agentRunnerMemory = await import("../auto-reply/reply/agent-runner-memory.js");
    using summarize = vi.spyOn(agentRunnerMemory, "runSessionCompactionIfNeeded");
    const sessionId = "claude-code-day-memory";
    const sessionKey = `agent:main:explicit:${sessionId}`;
    await replaceSessionEntry(
      { sessionKey, storePath },
      {
        sessionId,
        updatedAt: Date.now(),
        cliSessionBindings: { "claude-cli": { sessionId: "claude-code-session" } },
      },
    );
    state.runAgentAttemptMock.mockImplementationOnce(async () => {
      // What the Claude Code run leaves for the summary.
      rememberCliDaySummaryReplay(
        { trigger: "user", provider: "claude-cli", sessionId, sessionKey } as RunCliAgentParams,
        undefined,
      );
      return makeResult({ sessionId, text: "claude code answer", runner: "cli" });
    });
    try {
      await agentCommand({ message: "hello", sessionId, sessionKey, json: true, deliver: false });
      await waitForSessionMaintenance(sessionKey);

      // Nothing runs after the turn; the next turn after a pause finds its days condensed.
      expect(summarize).not.toHaveBeenCalled();
      expect(state.runMemoryFlushIfNeededMock).not.toHaveBeenCalled();
      expect((await readCliDayPauses()).get(sessionKey)).toMatchObject({ sessionId, attempts: 0 });
    } finally {
      await dropCliDayPause(sessionKey);
      resetCliDaySummaryReplaysForTest();
    }
  });

  it.each([
    { runner: "cli", expiry: false },
    { runner: "embedded", expiry: false },
    { runner: "cli", expiry: true },
  ] as const)(
    "preserves $runner local maintenance failure policy (expiry: $expiry)",
    async ({ runner, expiry }) => {
      const sessionId = `${runner}-background-failure-${expiry}`;
      const sessionKey = `agent:main:explicit:${sessionId}`;
      if (expiry) {
        vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      }
      try {
        state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
          params.onSuccessfulAuthProfile?.({});
          return makeResult({ sessionId, text: "local final", runner, agentHarnessId: "openclaw" });
        });
        const compact =
          runner === "embedded"
            ? state.runMemoryFlushIfNeededMock
            : state.runCliTurnCompactionLifecycleMock;
        if (expiry) {
          state.runCliTurnCompactionLifecycleMock.mockImplementationOnce(async (params) => {
            await vi.advanceTimersByTimeAsync(1_000);
            params.abortSignal?.throwIfAborted();
            throw new Error(COMPACTION_ERROR);
          });
        } else {
          compact.mockRejectedValueOnce(new Error(COMPACTION_ERROR));
        }

        const command = agentCommand({
          message: "local model run",
          sessionId,
          sessionKey,
          json: true,
          deliver: false,
          ...(expiry ? { timeout: "1" } : {}),
        });
        if (runner === "cli" && !expiry) {
          await expect(command).rejects.toThrow("Summarization failed: Connection error");
          expect(state.deliverAgentCommandResultMock).not.toHaveBeenCalled();
        } else {
          await command;
          await waitForSessionMaintenance(sessionKey);
          expect(state.deliverAgentCommandResultMock).toHaveBeenCalledWith(
            expect.objectContaining({
              opts: expect.objectContaining({ json: true, deliver: false }),
              payloads: [{ text: "local final" }],
            }),
          );
          expect(readLifecyclePhases()).toContain("end");
          expect(readLifecyclePhases()).not.toContain("error");
        }
        expect(compact).toHaveBeenCalledOnce();
        expect(findStoredSessionEntry(sessionKey)?.pendingFinalDelivery).toBeUndefined();
      } finally {
        await waitForSessionMaintenance(sessionKey);
        if (expiry) {
          vi.useRealTimers();
        }
      }
    },
  );
});
