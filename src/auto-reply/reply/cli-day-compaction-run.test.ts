import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  rememberCliDaySummaryReplay,
  resetCliDaySummaryReplaysForTest,
} from "../../agents/cli-runner/day-summary-replay.js";
import type { RunCliAgentParams } from "../../agents/cli-runner/types.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import type { InternalSessionEntry as SessionEntry } from "../../config/sessions.js";
import { MAX_VISIBLE_MESSAGE_MAX_MESSAGES } from "../../config/sessions/session-accessor.sqlite-visible-cursor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { initializeGlobalHookRunner, resetGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";

const mocks = vi.hoisted(() => ({
  runCliAgent: vi.fn(),
  recordCliCompactionInStore: vi.fn(),
  manager: undefined as SessionManager | undefined,
}));

vi.mock("../../agents/cli-runner.runtime.js", () => ({ runCliAgent: mocks.runCliAgent }));
vi.mock("../../agents/command/session-store.js", () => ({
  recordCliCompactionInStore: mocks.recordCliCompactionInStore,
}));

const { runCliDayCompactionIfDue } = await import("./cli-day-compaction-run.js");

const cfg = { agents: { defaults: { userTimezone: "Europe/Madrid" } } } as OpenClawConfig;
const sessionKey = "agent:main:telegram:direct:1";

function say(manager: SessionManager, iso: string, role: "user" | "assistant", text: string) {
  vi.setSystemTime(new Date(iso));
  return manager.appendMessage(
    role === "user"
      ? { role, content: text, timestamp: Date.parse(iso) }
      : ({
          role,
          content: [{ type: "text", text }],
          api: "cli",
          provider: "claude-cli",
          model: "claude-opus-5-5",
          stopReason: "stop",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          timestamp: Date.parse(iso),
        } as never),
  );
}

function entry(): SessionEntry {
  return {
    sessionId: "s-1",
    updatedAt: 0,
    totalTokens: 900_000,
    cliSessionBindings: { "claude-cli": { sessionId: "claude-1" } },
  } as SessionEntry;
}

function rememberTurn(extra: Partial<RunCliAgentParams> = {}) {
  rememberCliDaySummaryReplay(
    {
      trigger: "user",
      provider: "claude-cli",
      agentId: "main",
      sessionKey,
      sessionId: "s-1",
      sessionFile: sessionKey,
      workspaceDir: "/var/lib/arxi/owner-vault",
      prompt: "OWNER_TEXT",
      runId: "owner-run",
      model: "claude-opus-5-5",
      extraSystemPrompt: "SYSTEM",
      abortSignal: new AbortController().signal,
      onBlockReply: () => {},
      ...extra,
    } as RunCliAgentParams,
    {
      appendSystemContext: "STATE_GUIDANCE",
      prependContext: "PER_TURN",
      hasPendingNonPromptBuildContext: false,
    },
  );
}

function run(nowIso: string, extra: Partial<Parameters<typeof runCliDayCompactionIfDue>[0]> = {}) {
  const current = entry();
  return runCliDayCompactionIfDue({
    cfg,
    agentId: "main",
    sessionKey,
    storePath: "/tmp/store",
    entry: current,
    sessionStore: { [sessionKey]: current },
    isHeartbeat: false,
    assertActive: () => {},
    nowMs: Date.parse(nowIso),
    ...extra,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  resetCliDaySummaryReplaysForTest();
  mocks.runCliAgent.mockReset();
  mocks.recordCliCompactionInStore.mockReset();
  mocks.recordCliCompactionInStore.mockResolvedValue({ sessionId: "s-1", compactionCount: 1 });
  const manager = SessionManager.inMemory();
  mocks.manager = manager;
  vi.spyOn(SessionManager, "openBoundedAsync").mockImplementation(async () => manager);
  say(manager, "2026-11-17T10:00:00Z", "user", "yesterday");
  say(manager, "2026-11-17T10:01:00Z", "assistant", "done");
  say(manager, "2026-11-18T08:00:00Z", "user", "today");
  say(manager, "2026-11-18T08:01:00Z", "assistant", "sure");
});

afterEach(() => {
  resetGlobalHookRunner();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("runCliDayCompactionIfDue", () => {
  it("reads only the bounded window since the latest boundary", async () => {
    rememberTurn();
    mocks.runCliAgent.mockResolvedValue({
      payloads: [{ text: "x" }],
      meta: {
        finalAssistantVisibleText:
          '```json\n{"days":[{"date":"2026-11-17","summary":"Yesterday."}],"turns":[{"id":"t1","note":"none"}]}\n```',
      },
    });
    await run("2026-11-18T08:59:00Z");
    expect(mocks.runCliAgent).toHaveBeenCalledOnce();
    const opens = vi.mocked(SessionManager.openBoundedAsync).mock.calls;
    // The plan's read and the writer's read.
    expect(opens).toHaveLength(2);
    for (const call of opens) {
      expect(call[1]).toMatchObject({ fromLatestBoundary: true });
      const limits = call[1] as { maxBytes: number; maxEvents: number };
      expect(limits.maxBytes).toBeLessThanOrEqual(48 * 1024 * 1024);
      // The bounded readers refuse anything above this.
      expect(limits.maxEvents).toBeLessThanOrEqual(MAX_VISIBLE_MESSAGE_MAX_MESSAGES);
    }
  });

  it("condenses a cut window that still holds the latest boundary", async () => {
    rememberTurn();
    const manager = mocks.manager!;
    vi.mocked(SessionManager.openBoundedAsync).mockImplementation(async (_target, options) => {
      options.onTruncated?.();
      return manager;
    });
    vi.spyOn(manager, "getBoundaryCount").mockReturnValue(1);
    vi.spyOn(manager, "getBranch").mockImplementation(() => [
      {
        type: "compaction",
        id: "boundary",
        parentId: null,
        timestamp: "2026-11-16T10:00:00Z",
        summary: "",
        firstKeptEntryId: "",
        tokensBefore: 0,
      } as never,
      ...SessionManager.prototype.getBranch.call(manager),
    ]);
    mocks.runCliAgent.mockResolvedValue({
      payloads: [{ text: "x" }],
      meta: {
        finalAssistantVisibleText:
          '```json\n{"days":[{"date":"2026-11-17","summary":"Yesterday."}],"turns":[{"id":"t1","note":"none"}]}\n```',
      },
    });
    await run("2026-11-18T08:59:00Z");
    expect(mocks.runCliAgent).toHaveBeenCalledOnce();
  });

  it("keeps the conversation when a cut window lost the latest boundary", async () => {
    rememberTurn();
    const manager = mocks.manager!;
    vi.mocked(SessionManager.openBoundedAsync).mockImplementation(async (_target, options) => {
      options.onTruncated?.();
      return manager;
    });
    vi.spyOn(manager, "getBoundaryCount").mockReturnValue(1);
    await run("2026-11-18T08:59:00Z");
    expect(mocks.runCliAgent).not.toHaveBeenCalled();
    expect(mocks.recordCliCompactionInStore).not.toHaveBeenCalled();
  });

  it("asks the warm session silently, writes the boundary and ends the native session", async () => {
    rememberTurn();
    mocks.runCliAgent.mockResolvedValue({
      payloads: [{ text: "x" }],
      meta: {
        finalAssistantVisibleText:
          '```json\n{"days":[{"date":"2026-11-17","summary":"Yesterday."}],"turns":[{"id":"t1","note":"none"}]}\n```',
      },
    });
    const notDue = vi.fn();
    await run("2026-11-18T08:59:00Z", { onColdCacheNotDue: notDue });
    expect(notDue).not.toHaveBeenCalled();
    const call = mocks.runCliAgent.mock.calls[0]?.[0] as RunCliAgentParams;
    expect(call).toMatchObject({
      controlOperation: "day-summary",
      trigger: "user",
      provider: "claude-cli",
      extraSystemPrompt: "SYSTEM",
      cliSessionId: "claude-1",
      persistAssistantTranscript: false,
      sessionId: "s-1",
    });
    expect(call.prompt).toContain("2026-11-17, Tuesday");
    expect(call.runId).not.toBe("owner-run");
    expect(call).not.toHaveProperty("onBlockReply");
    const boundary = mocks.manager!.getBranch().at(-1);
    expect(boundary).toMatchObject({
      type: "compaction",
      details: { kind: "openclaw.cli-days", days: [{ date: "2026-11-17", summary: "Yesterday." }] },
    });
    expect(mocks.recordCliCompactionInStore).toHaveBeenCalledWith(
      expect.objectContaining({ compactionKind: "context-engine", sessionKey }),
    );
  });

  it("rearms before its time, and still condenses once the cache has expired", async () => {
    rememberTurn();
    mocks.runCliAgent.mockResolvedValue({
      meta: {
        finalAssistantVisibleText:
          '{"days":[{"date":"2026-11-17","summary":"Yesterday."}],"turns":[{"id":"t1","note":"none"}]}',
      },
    });
    const notDue = vi.fn();
    await run("2026-11-18T08:31:00Z", { onColdCacheNotDue: notDue });
    expect(notDue).toHaveBeenCalledExactlyOnceWith(27 * 60_000);
    expect(mocks.runCliAgent).not.toHaveBeenCalled();
    // Sleep took the moment; the background run came after the hour.
    await run("2026-11-18T14:00:00Z", { onColdCacheNotDue: notDue });
    expect(notDue).toHaveBeenCalledOnce();
    expect(mocks.recordCliCompactionInStore).toHaveBeenCalledOnce();
  });

  it("looks again in an hour at a question a restart left without its answer", async () => {
    rememberTurn();
    say(mocks.manager!, "2026-11-18T11:00:00Z", "user", "find me a hotel");
    const notDue = vi.fn();
    await run("2026-11-18T11:06:00Z", { onColdCacheNotDue: notDue });
    expect(notDue).toHaveBeenCalledExactlyOnceWith(51 * 60_000);
    await run("2026-11-18T11:57:00Z", { onColdCacheNotDue: notDue });
    expect(notDue).toHaveBeenCalledOnce();
    expect(mocks.runCliAgent).not.toHaveBeenCalled();
  });

  it("condenses right after a turn near the budget, without waiting for a pause", async () => {
    rememberTurn();
    mocks.runCliAgent.mockResolvedValue({
      meta: {
        finalAssistantVisibleText:
          '{"days":[{"date":"2026-11-17","summary":"Yesterday."}],"turns":[{"id":"t1","note":"none"}]}',
      },
    });
    const notDue = vi.fn();
    await run("2026-11-18T08:01:01Z", { nearContextBudget: true, onColdCacheNotDue: notDue });
    expect(notDue).not.toHaveBeenCalled();
    expect(mocks.runCliAgent).toHaveBeenCalledOnce();
    expect(mocks.recordCliCompactionInStore).toHaveBeenCalledOnce();
  });

  it("condenses what a missed pause left in the next pause, not sooner", async () => {
    rememberTurn();
    // Nothing condensed the pause from 08:01 to 11:00.
    say(mocks.manager!, "2026-11-18T11:00:00Z", "user", "back");
    say(mocks.manager!, "2026-11-18T11:01:00Z", "assistant", "hi");
    mocks.runCliAgent.mockResolvedValue({
      meta: {
        finalAssistantVisibleText:
          '{"days":[{"date":"2026-11-17","summary":"Yesterday."}],"turns":[{"id":"t1","note":"none"},{"id":"t2","note":"none"}]}',
      },
    });
    const notDue = vi.fn();
    await run("2026-11-18T11:06:00Z", { onColdCacheNotDue: notDue });
    expect(notDue).toHaveBeenCalledWith(52 * 60_000);
    expect(mocks.runCliAgent).not.toHaveBeenCalled();
    await run("2026-11-18T11:58:00Z", { onColdCacheNotDue: notDue });
    expect(mocks.runCliAgent).toHaveBeenCalledOnce();
    expect(mocks.recordCliCompactionInStore).toHaveBeenCalledOnce();
  });

  it("keeps the conversation when the summary misses a day", async () => {
    rememberTurn();
    mocks.runCliAgent.mockResolvedValue({ meta: { finalAssistantVisibleText: '{"days":[]}' } });
    const before = mocks.manager!.getBranch().length;
    await run("2026-11-18T08:59:00Z");
    expect(mocks.runCliAgent).toHaveBeenCalledOnce();
    expect(mocks.manager!.getBranch()).toHaveLength(before);
    expect(mocks.recordCliCompactionInStore).not.toHaveBeenCalled();
  });

  it("keeps the last day when the new one has no turn yet", async () => {
    rememberTurn();
    mocks.runCliAgent.mockResolvedValue({
      meta: {
        finalAssistantVisibleText:
          '{"days":[{"date":"2026-11-17","summary":"Yesterday."}],"turns":[{"id":"t1","note":"none"},{"id":"t2","note":"none"}]}',
      },
    });
    const lastDay = mocks.manager!.getBranch()[2]!.id;
    // The Owner's day starts at 04:00 in Madrid; the pause crosses it.
    say(mocks.manager!, "2026-11-19T02:40:00Z", "user", "late");
    say(mocks.manager!, "2026-11-19T02:41:00Z", "assistant", "night");
    await run("2026-11-19T03:10:00Z");
    expect(mocks.manager!.getBranch().at(-1)).toMatchObject({
      type: "compaction",
      // An empty anchor is refused by the transcript (2026-11-20).
      firstKeptEntryId: lastDay,
      details: { today: "2026-11-18", days: [{ date: "2026-11-17", summary: "Yesterday." }] },
    });
    expect(mocks.recordCliCompactionInStore).toHaveBeenCalledOnce();
  });

  it("keeps the conversation when the boundary cannot be written", async () => {
    rememberTurn();
    mocks.runCliAgent.mockResolvedValue({
      meta: {
        finalAssistantVisibleText:
          '{"days":[{"date":"2026-11-17","summary":"Yesterday."}],"turns":[{"id":"t1","note":"none"}]}',
      },
    });
    vi.spyOn(mocks.manager!, "appendCompactionAsync").mockRejectedValue(
      new Error("Invalid session transcript entry: compaction"),
    );
    const current = entry();
    const result = await run("2026-11-18T08:59:00Z");
    expect(mocks.runCliAgent).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ sessionId: current.sessionId });
    expect(mocks.recordCliCompactionInStore).not.toHaveBeenCalled();
  });

  it("keeps the conversation when the transcript cannot be read", async () => {
    rememberTurn();
    vi.mocked(SessionManager.openBoundedAsync).mockRejectedValue(new Error("database busy"));
    const result = await run("2026-11-18T08:59:00Z");
    expect(result).toMatchObject({ sessionId: "s-1" });
    expect(mocks.runCliAgent).not.toHaveBeenCalled();
  });

  it("still stops a run that lost its authority", async () => {
    rememberTurn();
    vi.mocked(SessionManager.openBoundedAsync).mockRejectedValue(new Error("aborted"));
    const stopped = new Error("run no longer active");
    await expect(
      run("2026-11-18T08:59:00Z", {
        assertActive: () => {
          throw stopped;
        },
      }),
    ).rejects.toBe(stopped);
  });

  it("does nothing without a person turn to continue", async () => {
    await run("2026-11-18T08:59:00Z");
    expect(mocks.runCliAgent).not.toHaveBeenCalled();
  });

  it("fires after_compaction hooks once the day-compaction boundary is committed", async () => {
    const afterCompaction = vi.fn();
    const registry = createMockPluginRegistry([]);
    registry.typedHooks.push({
      pluginId: "test-after-compaction",
      hookName: "after_compaction",
      handler: afterCompaction,
    } as never);
    initializeGlobalHookRunner(registry);

    rememberTurn({ messageProvider: "telegram" });
    mocks.runCliAgent.mockResolvedValue({
      meta: {
        finalAssistantVisibleText:
          '{"days":[{"date":"2026-11-17","summary":"Yesterday."}],"turns":[{"id":"t1","note":"checked mail"}]}',
      },
    });
    const recorded = await run("2026-11-18T08:59:00Z");
    expect(recorded).toMatchObject({ sessionId: "s-1", compactionCount: 1 });
    expect(afterCompaction).toHaveBeenCalledOnce();
    expect(afterCompaction).toHaveBeenCalledWith(
      {
        messageCount: 2,
        compactedCount: 2,
        sessionFile: sessionKey,
      },
      expect.objectContaining({
        agentId: "main",
        sessionKey,
        sessionId: "s-1",
        workspaceDir: "/var/lib/arxi/owner-vault",
        messageProvider: "telegram",
      }),
    );
  });

  it("does not fire after_compaction when day compaction fails or is skipped", async () => {
    const afterCompaction = vi.fn();
    const registry = createMockPluginRegistry([]);
    registry.typedHooks.push({
      pluginId: "test-after-compaction",
      hookName: "after_compaction",
      handler: afterCompaction,
    } as never);
    initializeGlobalHookRunner(registry);

    rememberTurn();
    mocks.runCliAgent.mockResolvedValue({ meta: { finalAssistantVisibleText: '{"days":[]}' } });
    await run("2026-11-18T08:59:00Z");
    expect(afterCompaction).not.toHaveBeenCalled();
  });

  it("keeps the committed day compaction if an after_compaction hook throws", async () => {
    const registry = createMockPluginRegistry([]);
    registry.typedHooks.push({
      pluginId: "test-after-compaction",
      hookName: "after_compaction",
      handler: () => {
        throw new Error("plugin cache reset failed");
      },
    } as never);
    initializeGlobalHookRunner(registry);

    rememberTurn();
    mocks.runCliAgent.mockResolvedValue({
      meta: {
        finalAssistantVisibleText:
          '{"days":[{"date":"2026-11-17","summary":"Yesterday."}],"turns":[{"id":"t1","note":"none"}]}',
      },
    });
    const recorded = await run("2026-11-18T08:59:00Z");
    expect(recorded).toMatchObject({ sessionId: "s-1", compactionCount: 1 });
    expect(mocks.recordCliCompactionInStore).toHaveBeenCalledOnce();
  });
});
