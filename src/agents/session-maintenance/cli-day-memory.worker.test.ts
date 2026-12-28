import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestFollowupRun } from "../../auto-reply/reply/agent-runner.test-fixtures.js";
import { captureRuntimeConfigAsyncReader, clearRuntimeConfigSnapshot } from "../../config/io.js";
import { getCliSessionBinding } from "../../config/sessions/cli-session-binding.js";
import type { CliSessionBinding } from "../../config/sessions/cli-session-binding.types.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import { writeSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import { prepareSessionStoreCandidatesInWorker } from "../../config/sessions/session-transcript-worker-resources.js";
import { captureSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prepareAgentRequestPreflight } from "../../gateway/agent-turn/agent-request-preflight.js";
import { createAgentTurnTestContext } from "../../gateway/agent-turn/agent-run-dispatch.test-support.js";
import { registerAgentTurnSourceAdmission } from "../../gateway/agent-turn/agent-turn-source-admission.js";
import type { registerChatAbortController } from "../../gateway/chat-abort.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { preparePluginDoctorContractModules } from "../../plugins/doctor-contract-preparation.js";
import { applyPluginDoctorCompatibilityMigrations } from "../../plugins/doctor-contract-registry.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { getActiveGatewayRootWorkHolders } from "../../process/gateway-work-admission.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { resetGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  rememberCliDaySummaryReplay,
  resetCliDaySummaryReplaysForTest,
} from "../cli-runner/day-summary-replay.js";
import type { RunCliAgentParams } from "../cli-runner/types.js";
import { SessionManager } from "../sessions/session-manager.js";
import { readCliDayPauses } from "./cli-day-pause-store.js";
import { createCliDayPauseSweep } from "./cli-day-pause-sweep.js";
import {
  beginForegroundSessionMaintenance,
  createSessionMaintenanceOwner,
  waitForSessionMaintenance,
} from "./coordinator.js";
import { scheduleTurnEndMaintenance } from "./run.js";

// Real scheduling, Gateway message admission, store, transcript and day compaction; only
// Claude Code is a double.
const runCliAgent = vi.hoisted(() => vi.fn());
vi.mock("../cli-runner.runtime.js", () => ({ runCliAgent }));

const BUDGET = 300_000;
// Claude Code compacts inside the request that crosses this line, before its first byte.
const NATIVE_COMPACTION_LINE = BUDGET - 33_000;
const FRESH_SESSION_TOKENS = 60_000;
const SUMMARY_MS = 30_000;
/** What a summary near the budget leaves to a quick next message. */
const NEXT_MESSAGE_GRACE_MS = 5_000;
/** Only a summary that never starts or ends takes this long; a loaded machine is slow. */
const STARTED = { timeout: 30_000 };
const MINUTE = 60_000;
const sessionKey = "agent:main:telegram:direct:1";
const sessionId = "near-budget";
type Defaults = NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>;
const claudeCfg: OpenClawConfig = {
  agents: {
    defaults: {
      userTimezone: "UTC",
      model: { primary: "anthropic/claude-opus-5-5" },
      models: { "anthropic/claude-opus-5-5": { agentRuntime: { id: "claude-cli" } } },
    },
  },
};
const fallbackCfg: OpenClawConfig = {
  agents: { defaults: { userTimezone: "UTC", model: { primary: "anthropic/claude-opus-5-5" } } },
};
const summaryReply = {
  payloads: [],
  meta: {
    finalAssistantVisibleText:
      '{"days":[],"turns":[{"id":"t1","note":"checked the timetable"},{"id":"t2","note":""}]}',
  },
};

const summaryInASecond = () =>
  new Promise((resolve) => {
    setTimeout(() => resolve(summaryReply), 1_000);
  });

/** Everything a process that ends takes with it; the state database stays. */
async function restart() {
  resetCliDaySummaryReplaysForTest();
  await resetGlobalSingletonLifecycleState(Symbol.for("openclaw.cliDayPauses"));
  await resetGlobalSingletonLifecycleState(Symbol.for("openclaw.sessionMaintenance"));
}

beforeEach(() => {
  setActivePluginRegistry(createEmptyPluginRegistry());
  // Noon, so a pause of some hours stays inside the Owner's day.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date().setUTCHours(12, 0, 0, 0) });
});

afterEach(async () => {
  vi.useRealTimers();
  resetPluginRuntimeStateForTest();
  await restart();
  runCliAgent.mockReset();
});

/** What a person's turn leaves in its process for a later summary. */
function rememberTurn(workspaceDir: string) {
  rememberCliDaySummaryReplay(
    {
      trigger: "user",
      provider: "claude-cli",
      agentId: "main",
      sessionKey,
      sessionId,
      sessionFile: sessionKey,
      workspaceDir,
      prompt: "and the one after it",
      runId: "owner-run",
      model: "claude-opus-5-5",
    } as RunCliAgentParams,
    undefined,
  );
}

async function withClaudeCodeChat(
  totalTokens: number,
  run: (chat: {
    endTurn: () => void;
    /** The chat's own model answers: a run nobody waited on, or the question before it. */
    answer: () => void;
    /** A person's question whose run was stopped after a few words. */
    cutQuestion: () => void;
    message: (tokens: number) => Promise<string[]>;
    nativeSession: () => string | undefined;
    /** What the last message's own turn resumed from. */
    resumedFrom: () => CliSessionBinding | undefined;
    boundaries: () => number;
    /** The settings the next process starts with. */
    startWith: (settings: OpenClawConfig) => Promise<void>;
    /** The last answer waits for its delivery, or has arrived. */
    answerOnItsWay: (waits: boolean) => void;
    workspaceDir: string;
  }) => Promise<void>,
  /** The Claude Code turn stood in for the session's own runtime, which the config still names. */
  asFallback = false,
) {
  const cfg = asFallback ? fallbackCfg : claudeCfg;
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
      ...(asFallback ? { agentHarnessId: "openclaw" } : {}),
      cliSessionBindings: {
        "claude-cli": { sessionId: "claude-1", resumeCheckpointId: "last-answer" },
      },
    };
    writeSessionEntry(database, sessionKey, entry);
    const storePath = path.join(state.sessionsDir("main"), "sessions.json");
    const target = { agentId: "main", sessionId, sessionKey, storePath };
    const manager = SessionManager.open(target, state.workspaceDir);
    const answer = (chat: SessionManager, stopReason: "stop" | "aborted" = "stop") =>
      chat.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "looked it up" }],
        api: "cli",
        provider: "claude-cli",
        model: "claude-opus-5-5",
        stopReason,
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
    for (const text of ["when is the train", "and the one after it"]) {
      manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
      answer(manager);
    }
    await closeOpenClawAgentDatabaseByPathAsync(database.path);
    rememberTurn(state.workspaceDir);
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
              agentHarnessId: "claude-cli",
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
        answer: () => {
          answer(SessionManager.open(target, state.workspaceDir));
        },
        cutQuestion: () => {
          const chat = SessionManager.open(target, state.workspaceDir);
          chat.appendMessage({ role: "user", content: "find me a hotel", timestamp: Date.now() });
          answer(chat, "aborted");
        },
        message,
        nativeSession,
        resumedFrom: () => resumedFrom,
        boundaries,
        startWith: async (settings) => {
          await state.writeConfig(settings);
          clearRuntimeConfigSnapshot();
          await captureRuntimeConfigAsyncReader()();
        },
        answerOnItsWay: (waits) => {
          const { pendingFinalDelivery: _settled, ...current } = expectDefined(stored(), "entry");
          replaceSessionEntrySync(target, {
            ...current,
            ...(waits
              ? { pendingFinalDelivery: { kind: "transport-only", createdAt: Date.now() } }
              : {}),
          });
        },
        workspaceDir: state.workspaceDir,
      });
    } finally {
      // A test that failed must not leave its summary to the next ones.
      await restart();
      await waitForSessionMaintenance(sessionKey);
    }
  });
}

/** Whether the summary after this turn first leaves a moment to a quick next message. */
function leavesGrace(endTurn: () => void): boolean {
  const timers = vi.spyOn(globalThis, "setTimeout");
  try {
    endTurn();
    return timers.mock.calls.some(([, delayMs]) => delayMs === NEXT_MESSAGE_GRACE_MS);
  } finally {
    timers.mockRestore();
  }
}

/** A Gateway's minute checks; each comes `gapMs` after the one before. */
function gatewayChecks() {
  const context: Partial<GatewayRequestContext> = {};
  context.resolveGatewayContext = () => context as GatewayRequestContext;
  const check = createCliDayPauseSweep(context.resolveGatewayContext);
  return (gapMs = MINUTE) => {
    vi.setSystemTime(Date.now() + gapMs);
    check();
  };
}

async function checksDone() {
  await vi.waitFor(
    () => expect(getActiveGatewayRootWorkHolders()).not.toContain("cli-day-memory"),
    STARTED,
  );
}

it("condenses after a turn that ends near the budget, so the next message gets its first byte at once", async () => {
  runCliAgent.mockResolvedValue(summaryReply);
  await withClaudeCodeChat(255_000, async ({ endTurn, message, nativeSession, boundaries }) => {
    expect(leavesGrace(endTurn)).toBe(true);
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
    await vi.waitFor(() => expect(runCliAgent).toHaveBeenCalledOnce(), STARTED);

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
  runCliAgent.mockImplementationOnce(summaryInASecond);
  await withClaudeCodeChat(330_000, async (chat) => {
    const { endTurn, message, nativeSession, resumedFrom, boundaries } = chat;
    expect(leavesGrace(endTurn)).toBe(false);
    await vi.waitFor(() => expect(runCliAgent).toHaveBeenCalledOnce(), STARTED);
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
    await vi.waitFor(() => expect(runCliAgent).toHaveBeenCalledTimes(2), STARTED);
    await message(3_000);
    expect(runCliAgent.mock.calls[1]?.[0].abortSignal.aborted).toBe(true);
    expect(boundaries()).toBe(0);
  });
});

it("still holds a message after a run that found nothing to condense", async () => {
  runCliAgent.mockImplementationOnce(summaryInASecond);
  await withClaudeCodeChat(330_000, async (chat) => {
    const { endTurn, answer, cutQuestion, message, nativeSession, boundaries } = chat;
    // The next message's turn already waits behind this one, and is stopped.
    const endNext = await beginForegroundSessionMaintenance(sessionKey);
    endTurn();
    cutQuestion();
    endNext();
    await waitForSessionMaintenance(sessionKey);
    expect(runCliAgent).not.toHaveBeenCalled();
    expect(nativeSession()).toBe("claude-1");

    answer();
    endTurn();
    await vi.waitFor(() => expect(runCliAgent).toHaveBeenCalledOnce(), STARTED);
    expect(await message(3_000)).toEqual(["first byte"]);
    expect(runCliAgent.mock.calls[0]?.[0].abortSignal.aborted).toBe(false);
    expect(boundaries()).toBe(1);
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

it("condenses a pause that sleep and a restart cut, once awake and only once", async () => {
  runCliAgent.mockResolvedValue(summaryReply);
  await withClaudeCodeChat(200_000, async ({ endTurn, nativeSession, boundaries }) => {
    endTurn();
    await restart();
    const check = gatewayChecks();
    // Just woken, the next morning: a message that woke her is about to arrive.
    check(20 * 60 * MINUTE);
    await checksDone();
    expect(runCliAgent).not.toHaveBeenCalled();
    check();
    await checksDone();
    expect(boundaries()).toBe(1);
    expect(runCliAgent.mock.calls[0]?.[0]).toMatchObject({
      controlOperation: "day-summary",
      cliSessionId: "claude-1",
      model: "claude-opus-5-5",
      sessionKey,
    });
    expect(nativeSession()).toBeUndefined();
    await restart();
    check();
    await checksDone();
    expect((await readCliDayPauses()).size).toBe(0);
    expect(runCliAgent).toHaveBeenCalledOnce();
  });
});

/** The chat's settings with another choice. */
const settings = (primary: string, models: NonNullable<Defaults["models"]>): OpenClawConfig => ({
  agents: { defaults: { ...claudeCfg.agents?.defaults, model: { primary }, models } },
});

it.each([
  {
    // An engine's first start repairs the settings, its next one does not.
    now: "the settings from before the repair",
    next: claudeCfg,
    summaries: 1,
  },
  {
    now: "another model",
    next: settings("anthropic/claude-sonnet-5-5", {
      ...claudeCfg.agents?.defaults?.models,
      "anthropic/claude-sonnet-5-5": { agentRuntime: { id: "claude-cli" } },
    }),
    summaries: 0,
  },
  {
    now: "the same model through another runtime",
    next: settings("anthropic/claude-opus-5-5", {}),
    summaries: 0,
  },
])(
  "after a turn on repaired settings, a restart with $now condenses $summaries times",
  async ({ next, summaries }) => {
    runCliAgent.mockResolvedValue(summaryReply);
    await withClaudeCodeChat(200_000, async ({ endTurn, boundaries, startWith }) => {
      const anthropic = { config: claudeCfg, pluginIds: ["anthropic"] };
      await preparePluginDoctorContractModules({ ...anthropic, surfaces: ["configRepair"] });
      const { config: repaired } = applyPluginDoctorCompatibilityMigrations(claudeCfg, anthropic);
      expect(repaired.agents?.defaults?.models).toHaveProperty(["anthropic/*"]);
      await startWith(repaired);
      endTurn();
      await restart();
      await startWith(next);
      const check = gatewayChecks();
      check(3 * 60 * MINUTE);
      check();
      await checksDone();
      expect(runCliAgent).toHaveBeenCalledTimes(summaries);
      expect(boundaries()).toBe(summaries);
      expect((await readCliDayPauses()).size).toBe(0);
    });
  },
);

it("condenses after a restart by the runtime that answered, not the one it stood in for", async () => {
  runCliAgent.mockResolvedValue(summaryReply);
  await withClaudeCodeChat(
    200_000,
    async ({ endTurn, boundaries }) => {
      endTurn();
      await restart();
      const check = gatewayChecks();
      check(3 * 60 * MINUTE);
      check();
      await checksDone();
      expect(runCliAgent).toHaveBeenCalledOnce();
      expect(boundaries()).toBe(1);
    },
    true,
  );
});

it("leaves the pause to the message that woke her, and starts a new one after its answer", async () => {
  await withClaudeCodeChat(200_000, async ({ endTurn, message, resumedFrom, workspaceDir }) => {
    endTurn();
    await restart();
    const check = gatewayChecks();
    check(3 * 60 * MINUTE);
    expect(await message(3_000)).toEqual(["first byte"]);
    expect(resumedFrom()).toEqual({ sessionId: "claude-1", resumeCheckpointId: "last-answer" });
    rememberTurn(workspaceDir);
    endTurn();
    check();
    await checksDone();
    expect(runCliAgent).not.toHaveBeenCalled();
  });
});

it("leaves a question a restart cut to its repeat, and condenses in the pause after that", async () => {
  runCliAgent.mockResolvedValue(summaryReply);
  await withClaudeCodeChat(200_000, async (chat) => {
    const { endTurn, answer, cutQuestion, message, nativeSession, resumedFrom, boundaries } = chat;
    endTurn();
    vi.setSystemTime(Date.now() + 20 * MINUTE);
    cutQuestion();
    await restart();
    const check = gatewayChecks();
    // Awake for some minutes, hours later, and the message has not come again yet.
    check(3 * 60 * MINUTE);
    for (let minute = 0; minute < 3; minute += 1) {
      check();
      await checksDone();
    }
    expect(runCliAgent).not.toHaveBeenCalled();
    expect(boundaries()).toBe(0);
    expect(nativeSession()).toBe("claude-1");

    expect(await message(3_000)).toEqual(["first byte"]);
    expect(resumedFrom()).toEqual({ sessionId: "claude-1", resumeCheckpointId: "last-answer" });
    answer();
    rememberTurn(chat.workspaceDir);
    endTurn();
    check();
    await checksDone();
    expect(runCliAgent).not.toHaveBeenCalled();
    check(57 * MINUTE);
    check();
    await checksDone();
    expect(runCliAgent).toHaveBeenCalledOnce();
    expect(boundaries()).toBe(1);
  });
});

it("condenses after the Gateway itself went on with a cut question", async () => {
  runCliAgent.mockResolvedValue(summaryReply);
  await withClaudeCodeChat(200_000, async ({ endTurn, answer, cutQuestion, boundaries }) => {
    endTurn();
    vi.setSystemTime(Date.now() + 56 * MINUTE);
    cutQuestion();
    await restart();
    const check = gatewayChecks();
    check();
    check();
    await checksDone();
    // That run is no person's turn, so it starts no pause: the stored one has to stay.
    answer();
    check(57 * MINUTE);
    check();
    await checksDone();
    expect(runCliAgent).toHaveBeenCalledOnce();
    expect(boundaries()).toBe(1);
  });
});

it("keeps the pause while the last answer still waits for its delivery", async () => {
  runCliAgent.mockResolvedValue(summaryReply);
  await withClaudeCodeChat(200_000, async ({ endTurn, answerOnItsWay, boundaries }) => {
    endTurn();
    const check = gatewayChecks();
    answerOnItsWay(true);
    check(60 * MINUTE);
    check();
    await checksDone();
    expect(runCliAgent).not.toHaveBeenCalled();
    answerOnItsWay(false);
    check(10 * MINUTE);
    check();
    await checksDone();
    expect(boundaries()).toBe(1);
  });
});

it("moves the pause after a later run in the chat", async () => {
  runCliAgent.mockResolvedValue(summaryReply);
  await withClaudeCodeChat(200_000, async ({ endTurn, answer, boundaries }) => {
    endTurn();
    vi.setSystemTime(Date.now() + 50 * MINUTE);
    answer();
    const check = gatewayChecks();
    check(8 * MINUTE);
    check();
    await checksDone();
    expect(runCliAgent).not.toHaveBeenCalled();
    check(47 * MINUTE);
    check();
    await checksDone();
    expect(boundaries()).toBe(1);
  });
});

it("gives up on a pause whose summary was stopped three times", async () => {
  runCliAgent.mockImplementation(
    async ({ abortSignal }: RunCliAgentParams) =>
      await new Promise((_resolve, reject) => {
        abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  );
  await withClaudeCodeChat(200_000, async ({ endTurn, message }) => {
    endTurn();
    const check = gatewayChecks();
    for (const started of [1, 2, 3]) {
      check(60 * MINUTE);
      check();
      await vi.waitFor(() => expect(runCliAgent).toHaveBeenCalledTimes(started), STARTED);
      await message(3_000);
      await checksDone();
    }
    check(60 * MINUTE);
    check();
    await checksDone();
    expect((await readCliDayPauses()).size).toBe(0);
    expect(runCliAgent).toHaveBeenCalledTimes(3);
  });
});
