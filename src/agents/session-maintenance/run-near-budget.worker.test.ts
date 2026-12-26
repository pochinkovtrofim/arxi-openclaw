import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestFollowupRun } from "../../auto-reply/reply/agent-runner.test-fixtures.js";
import { captureRuntimeConfigAsyncReader } from "../../config/io.js";
import { getCliSessionBinding } from "../../config/sessions/cli-session-binding.js";
import type { CliSessionBinding } from "../../config/sessions/cli-session-binding.types.js";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import { writeSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import { prepareSessionStoreCandidatesInWorker } from "../../config/sessions/session-transcript-worker-resources.js";
import { captureSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prepareAgentRequestPreflight } from "../../gateway/agent-turn/agent-request-preflight.js";
import { createAgentTurnTestContext } from "../../gateway/agent-turn/agent-run-dispatch.test-support.js";
import { registerAgentTurnSourceAdmission } from "../../gateway/agent-turn/agent-turn-source-admission.js";
import type { registerChatAbortController } from "../../gateway/chat-abort.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  rememberCliDaySummaryReplay,
  resetCliDaySummaryReplaysForTest,
} from "../cli-runner/day-summary-replay.js";
import type { RunCliAgentParams } from "../cli-runner/types.js";
import { SessionManager } from "../sessions/session-manager.js";
import { createSessionMaintenanceOwner, waitForSessionMaintenance } from "./coordinator.js";
import { scheduleTurnEndMaintenance } from "./run.js";

// Real scheduling, Gateway message admission, store, transcript and day compaction; only
// Claude Code is a double.
const runCliAgent = vi.hoisted(() => vi.fn());
vi.mock("../cli-runner.runtime.js", () => ({ runCliAgent }));

const BUDGET = 300_000;
// Claude Code compacts inside the request that crosses this line, before its first byte.
const NATIVE_COMPACTION_LINE = BUDGET - 33_000;
const FRESH_SESSION_TOKENS = 60_000;
const SUMMARY_MS = 5_000;
const sessionKey = "agent:main:telegram:direct:1";
const sessionId = "near-budget";
const cfg: OpenClawConfig = {
  agents: {
    defaults: {
      model: { primary: "anthropic/claude-opus-5-5" },
      models: { "anthropic/claude-opus-5-5": { agentRuntime: { id: "claude-cli" } } },
    },
  },
};
const summaryReply = {
  payloads: [],
  meta: {
    finalAssistantVisibleText:
      '{"days":[],"turns":[{"id":"t1","note":"checked the timetable"},{"id":"t2","note":""}]}',
  },
};

beforeEach(() => {
  setActivePluginRegistry(createEmptyPluginRegistry());
});

afterEach(() => {
  resetPluginRuntimeStateForTest();
  resetCliDaySummaryReplaysForTest();
  runCliAgent.mockReset();
});

async function withClaudeCodeChat(
  totalTokens: number,
  run: (chat: {
    endTurn: () => void;
    message: (tokens: number) => Promise<string[]>;
    nativeSession: () => string | undefined;
    /** What the last message's own turn resumed from. */
    resumedFrom: () => CliSessionBinding | undefined;
    boundaries: () => number;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ label: "near-budget" }, async (state) => {
    await state.writeConfig(cfg);
    await captureRuntimeConfigAsyncReader()();
    const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const entry: SessionEntry = {
      sessionId,
      lifecycleRevision: "initial",
      updatedAt: Date.now(),
      totalTokens,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      contextTokens: BUDGET,
      cliSessionBindings: {
        "claude-cli": { sessionId: "claude-1", resumeCheckpointId: "last-answer" },
      },
    };
    writeSessionEntry(database, sessionKey, entry);
    const storePath = path.join(state.sessionsDir("main"), "sessions.json");
    const target = { agentId: "main", sessionId, sessionKey, storePath };
    const manager = SessionManager.open(target, state.workspaceDir);
    for (const text of ["when is the train", "and the one after it"]) {
      manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
      manager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "looked it up" }],
        api: "cli",
        provider: "claude-cli",
        model: "claude-opus-5-5",
        stopReason: "stop",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp: Date.now(),
      });
    }
    await closeOpenClawAgentDatabaseByPathAsync(database.path);
    rememberCliDaySummaryReplay(
      {
        trigger: "user",
        provider: "claude-cli",
        agentId: "main",
        sessionKey,
        sessionId,
        sessionFile: sessionKey,
        workspaceDir: state.workspaceDir,
        prompt: "and the one after it",
        runId: "owner-run",
        model: "claude-opus-5-5",
      } as RunCliAgentParams,
      undefined,
    );
    const sourceTarget = captureSessionTranscriptTargetBinding({ ...target, env: state.env });
    const { write } = await prepareSessionStoreCandidatesInWorker({
      write: { storePath: sourceTarget.storePath },
    });
    if (!write) {
      throw new Error("Near-budget fixture source inventory is unavailable");
    }
    const stored = () => loadSessionEntry(target);
    const nativeSession = () => getCliSessionBinding(stored(), "claude-cli")?.sessionId;
    const endTurn = () => {
      withPluginRuntimeGatewayRequestScope(
        { pluginRegistry: createEmptyPluginRegistry(), isWebchatConnect: () => false },
        () =>
          scheduleTurnEndMaintenance(
            {
              sourceTarget,
              sourceIdentities: write.identities,
              prepared: {
                cfg,
                sessionKey,
                storePath,
                timeoutMs: MAX_TIMER_TIMEOUT_MS,
              },
              followupRun: createTestFollowupRun({
                sessionKey,
                sessionId,
                provider: "anthropic",
                model: "claude-opus-5-5",
              }),
              sessionId,
              lifecycleRevision: entry.lifecycleRevision,
              lifecycleGeneration: getAgentEventLifecycleGeneration(),
              startedAt: Date.now(),
              cliDayMemory: true,
            },
            stored(),
            true,
          ),
      );
    };
    let messages = 0;
    let resumedFrom: CliSessionBinding | undefined;
    // An Owner's message as the Gateway admits it: its source is registered, then its turn
    // waits for the session.
    const message = async (tokens: number) => {
      const context = createAgentTurnTestContext();
      context.getRuntimeConfig = () => cfg;
      const io = { emitAcceptance: vi.fn(), emitFinal: vi.fn() };
      const preflight = await prepareAgentRequestPreflight({
        request: { message: "hello", sessionKey, idempotencyKey: `message-${(messages += 1)}` },
        context,
        client: null,
        io,
      });
      const sourceWork = createDeferred();
      let registration: ReturnType<typeof registerChatAbortController> | undefined;
      await registerAgentTurnSourceAdmission({
        preflight: expectDefined(preflight, "message preflight"),
        io,
        sourceWork: sourceWork.promise,
        lifecycleGeneration: getAgentEventLifecycleGeneration(),
        isSourcePreparationComplete: () => true,
        onCancelled: vi.fn(),
        onRegistered: (registered) => {
          registration = registered;
        },
        principal: null,
        sessionKey,
        agentId: "main",
        assertRequestCurrent: () => {},
      });
      const { input } = expectDefined(registration?.entry, "message source");
      try {
        return await withSessionTurn({ ...target, controllerInput: input }, async () => {
          resumedFrom = getCliSessionBinding(stored(), "claude-cli");
          const held = resumedFrom ? totalTokens : FRESH_SESSION_TOKENS;
          return held + tokens >= NATIVE_COMPACTION_LINE
            ? ["Claude Code compacts", "first byte"]
            : ["first byte"];
        });
      } finally {
        sourceWork.resolve();
        registration?.cleanup();
        await input.settlement.promise;
      }
    };
    const boundaries = () =>
      SessionManager.open(target, state.workspaceDir)
        .getBranch()
        .filter((row) => row.type === "compaction").length;
    try {
      await run({
        endTurn,
        message,
        nativeSession,
        resumedFrom: () => resumedFrom,
        boundaries,
      });
    } finally {
      const timers = (globalThis as Record<PropertyKey, unknown>)[
        Symbol.for("openclaw.coldCacheAheadMaintenance")
      ] as Map<string, ReturnType<typeof setTimeout>> | undefined;
      clearTimeout(timers?.get(sessionKey));
      timers?.delete(sessionKey);
      await waitForSessionMaintenance(sessionKey);
    }
  });
}

it("condenses after a turn that ends near the budget, so the next message gets its first byte at once", async () => {
  runCliAgent.mockResolvedValue(summaryReply);
  await withClaudeCodeChat(255_000, async ({ endTurn, message, nativeSession, boundaries }) => {
    endTurn();
    await waitForSessionMaintenance(sessionKey);
    expect(await message(15_000)).toEqual(["first byte"]);
    expect(runCliAgent).toHaveBeenCalledOnce();
    expect(runCliAgent.mock.calls[0]?.[0]).toMatchObject({
      controlOperation: "day-summary",
      cliSessionId: "claude-1",
    });
    expect(nativeSession()).toBeUndefined();
    expect(boundaries()).toBe(1);
  });
});

it("leaves a turn that ends well below the budget to the next pause", async () => {
  await withClaudeCodeChat(200_000, async ({ endTurn, message, nativeSession }) => {
    endTurn();
    await waitForSessionMaintenance(sessionKey);
    expect(await message(15_000)).toEqual(["first byte"]);
    expect(runCliAgent).not.toHaveBeenCalled();
    expect(nativeSession()).toBe("claude-1");
  });
});

it("leaves the warm process to a message that follows the answer at once", async () => {
  await withClaudeCodeChat(255_000, async ({ endTurn, message, resumedFrom }) => {
    endTurn();
    expect(await message(3_000)).toEqual(["first byte"]);
    await waitForSessionMaintenance(sessionKey);
    expect(runCliAgent).not.toHaveBeenCalled();
    expect(resumedFrom()).toEqual({ sessionId: "claude-1", resumeCheckpointId: "last-answer" });
  });
});

it("yields to a message that arrives during the summary, and condenses once after its turn", async () => {
  runCliAgent.mockImplementationOnce(
    async ({ abortSignal }: RunCliAgentParams) =>
      await new Promise((resolve, reject) => {
        abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        setTimeout(() => resolve(summaryReply), SUMMARY_MS);
      }),
  );
  runCliAgent.mockResolvedValue(summaryReply);
  await withClaudeCodeChat(255_000, async (chat) => {
    const { endTurn, message, nativeSession, resumedFrom, boundaries } = chat;
    endTurn();
    await vi.waitFor(() => expect(runCliAgent).toHaveBeenCalledOnce(), { timeout: 15_000 });

    expect(await message(3_000)).toEqual(["first byte"]);
    expect(runCliAgent.mock.calls[0]?.[0].abortSignal.aborted).toBe(true);
    // The cut request is still in the native conversation: this turn leaves it behind.
    expect(resumedFrom()).toEqual({
      sessionId: "claude-1",
      resumeCheckpointId: "last-answer",
      forkNextResume: true,
    });
    expect(boundaries()).toBe(0);

    endTurn();
    endTurn();
    await waitForSessionMaintenance(sessionKey);
    expect(runCliAgent).toHaveBeenCalledTimes(2);
    expect(nativeSession()).toBeUndefined();
    expect(boundaries()).toBe(1);
  });
});

it("holds a message until the summary is done when the turn grew past the budget", async () => {
  runCliAgent.mockImplementationOnce(
    async () => await new Promise((resolve) => setTimeout(() => resolve(summaryReply), 1_000)),
  );
  await withClaudeCodeChat(330_000, async (chat) => {
    const { endTurn, message, nativeSession, resumedFrom, boundaries } = chat;
    endTurn();
    await vi.waitFor(() => expect(runCliAgent).toHaveBeenCalledOnce(), { timeout: 4_000 });
    expect(await message(3_000)).toEqual(["first byte"]);
    expect(runCliAgent.mock.calls[0]?.[0].abortSignal.aborted).toBe(false);
    expect(resumedFrom()).toBeUndefined();
    expect(nativeSession()).toBeUndefined();
    expect(boundaries()).toBe(1);
  });
});

it("holds the next message no more after a summary that failed", async () => {
  runCliAgent.mockResolvedValueOnce({
    payloads: [],
    meta: { finalAssistantVisibleText: "no summary" },
  });
  runCliAgent.mockImplementationOnce(
    async ({ abortSignal }: RunCliAgentParams) =>
      await new Promise((_resolve, reject) => {
        abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  );
  await withClaudeCodeChat(330_000, async ({ endTurn, message, nativeSession, boundaries }) => {
    endTurn();
    await waitForSessionMaintenance(sessionKey);
    expect(nativeSession()).toBe("claude-1");
    endTurn();
    await vi.waitFor(() => expect(runCliAgent).toHaveBeenCalledTimes(2), { timeout: 4_000 });
    await message(3_000);
    expect(runCliAgent.mock.calls[1]?.[0].abortSignal.aborted).toBe(true);
    expect(boundaries()).toBe(0);
  });
});

it("does not cut short upkeep that the message's own turn would have to do", async () => {
  await withClaudeCodeChat(200_000, async ({ message }) => {
    // The memory flush and compaction after a turn of any other model.
    const upkeep = createSessionMaintenanceOwner({ sessionKey, preemptible: true });
    const working = createDeferred();
    const finished = upkeep.track(upkeep.run(() => working.promise));
    expect(await message(3_000)).toEqual(["first byte"]);
    const cut = upkeep.signal.aborted;
    working.resolve();
    expect(cut).toBe(false);
    await finished;
  });
});
