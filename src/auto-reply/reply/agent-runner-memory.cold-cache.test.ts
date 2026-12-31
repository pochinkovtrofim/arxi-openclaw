import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionTranscriptAccountingSnapshot } from "../../config/sessions/session-transcript-accounting.types.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  clearMemoryPluginState,
  registerMemoryCapability,
} from "../../plugins/memory-state.test-fixtures.js";
import { runSessionCompactionIfNeeded } from "./agent-runner-memory.js";
import { createTestFollowupRun, withTestModelContextTokens } from "./agent-runner.test-fixtures.js";

const { accounting, compact, condenseDays, increment } = vi.hoisted(() => ({
  accounting: vi.fn<() => Promise<SessionTranscriptAccountingSnapshot>>(),
  compact: vi.fn(),
  condenseDays: vi.fn(),
  increment: vi.fn(),
}));
vi.mock("../../gateway/session-transcript-readers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-transcript-readers.js")>()),
  readSessionTranscriptAccountingAsync: accounting,
}));
vi.mock("../../agents/embedded-agent-runner/run-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/embedded-agent-runner/run-entry.js")>()),
  runEmbeddedAgentEntry: vi.fn(),
}));
vi.mock("../../agents/embedded-agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/embedded-agent.js")>()),
  compactEmbeddedAgentSession: compact,
}));
vi.mock("./cli-day-compaction-run.js", () => ({ runCliDayCompactionIfDue: condenseDays }));
vi.mock("./session-updates.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-updates.js")>()),
  incrementCompactionCount: increment,
}));

const MINUTE = 60_000;

beforeEach(() => {
  vi.clearAllMocks();
  registerMemoryCapability("memory-core", {
    flushPlanResolver: () => ({
      softThresholdTokens: 4000,
      forceFlushTranscriptBytes: 1_000_000_000,
      reserveTokensFloor: 20000,
      prompt: "Save memory",
      systemPrompt: "Save memory",
      relativePath: "memory/synthetic.md",
    }),
  });
  compact.mockResolvedValue({ ok: true, compacted: true, result: { tokensAfter: 40_000 } });
  increment.mockResolvedValue(1);
});
afterEach(() => clearMemoryPluginState());

async function runAfterIdle(params: {
  idleMs: number;
  promptTokens?: number;
  provider?: string;
  model?: string;
  compaction?: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["compaction"];
  cacheRetention?: "short" | "long";
  coldCacheAhead?: boolean;
  nearContextBudget?: boolean;
  claudeCode?: boolean;
}) {
  const provider = params.provider ?? "anthropic";
  const model = params.model ?? "claude-opus-5-5";
  const promptTokens = params.promptTokens ?? 600_000;
  accounting.mockResolvedValue({
    byteSize: 1000,
    eventCount: 40,
    usage: {
      promptTokens,
      outputTokens: 500,
      observedAt: Date.now() - params.idleMs,
      trailingMessages: [],
    },
  });
  const followupRun = createTestFollowupRun({ provider, model });
  const cfg: OpenClawConfig = {
    agents: {
      defaults: {
        compaction: { memoryFlush: {}, ...params.compaction },
        models: {
          [`${provider}/${model}`]: {
            params: { cacheRetention: params.cacheRetention ?? "long" },
            ...(params.claudeCode ? { agentRuntime: { id: "claude-cli" } } : {}),
          },
        },
      },
    },
  };
  return await runSessionCompactionIfNeeded({
    followupRun,
    defaultModel: `${provider}/${model}`,
    sessionEntry: {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: promptTokens,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      ...(params.claudeCode
        ? { cliSessionBindings: { "claude-cli": { sessionId: "claude-1" } } }
        : {}),
    },
    sessionKey: "main",
    storePath: path.join(followupRun.run.workspaceDir, "sessions.json"),
    coldCacheAhead: params.coldCacheAhead,
    nearContextBudget: params.nearContextBudget,
    cfg: withTestModelContextTokens({
      cfg,
      followupRun,
      defaultModel: `${provider}/${model}`,
      contextTokens: 1_000_000,
    }),
  });
}

it("compacts a large session whose long-retention prompt cache has expired", async () => {
  await runAfterIdle({ idleMs: 61 * MINUTE });
  expect(compact).toHaveBeenCalledOnce();
  expect(compact.mock.calls[0]?.[0]).toMatchObject({ trigger: "budget", force: true });
});

it("keeps a large session whose prompt cache is still warm", async () => {
  await runAfterIdle({ idleMs: 37 * MINUTE });
  expect(compact).not.toHaveBeenCalled();
});

it("dates short retention at five minutes", async () => {
  await runAfterIdle({ idleMs: 9 * MINUTE, cacheRetention: "short" });
  expect(compact).toHaveBeenCalledOnce();
});

it("keeps a session below the cold-cache threshold", async () => {
  await runAfterIdle({ idleMs: 3 * 60 * MINUTE, promptTokens: 120_000 });
  expect(compact).not.toHaveBeenCalled();
});

it("honors a configured threshold and its zero switch", async () => {
  await runAfterIdle({ idleMs: 2 * 60 * MINUTE, compaction: { coldCacheTokens: 0 } });
  expect(compact).not.toHaveBeenCalled();
  await runAfterIdle({
    idleMs: 2 * 60 * MINUTE,
    promptTokens: 120_000,
    compaction: { coldCacheTokens: 100_000 },
  });
  expect(compact).toHaveBeenCalledOnce();
});

it("leaves routes without a known prompt-cache lifetime alone", async () => {
  await runAfterIdle({ idleMs: 2 * 60 * MINUTE, provider: "openrouter", model: "some-model" });
  expect(compact).not.toHaveBeenCalled();
});

it.each([
  ["rejects", () => compact.mockRejectedValue(new Error("provider overloaded"))],
  [
    "reports failure",
    () => compact.mockResolvedValue({ ok: false, compacted: false, reason: "provider overloaded" }),
  ],
] as const)("replies uncompacted when cold-cache compaction %s", async (_name, arrange) => {
  arrange();
  const entry = await runAfterIdle({ idleMs: 2 * 60 * MINUTE });
  expect(compact).toHaveBeenCalledOnce();
  expect(entry).toMatchObject({ sessionId: "session", totalTokens: 600_000 });
});

it.each([
  [56, false],
  [58, true],
  [61, false],
])("background maintenance compacts after %i idle minutes: %s", async (idleMinutes, compacts) => {
  // Before 57 minutes the cache is fresh; from 60 the next turn owns the compaction.
  await runAfterIdle({ idleMs: idleMinutes * MINUTE, coldCacheAhead: true });
  expect(compact).toHaveBeenCalledTimes(compacts ? 1 : 0);
});

it("background maintenance leaves a session below the cold-cache threshold", async () => {
  await runAfterIdle({ idleMs: 55 * MINUTE, promptTokens: 120_000, coldCacheAhead: true });
  expect(compact).not.toHaveBeenCalled();
});

it("background maintenance leaves the five-minute cache to the next turn", async () => {
  await runAfterIdle({ idleMs: 4.5 * MINUTE, cacheRetention: "short", coldCacheAhead: true });
  expect(compact).not.toHaveBeenCalled();
});

it("a Claude Code reply never waits for the day summary; only background maintenance condenses it", async () => {
  condenseDays.mockImplementation(async ({ entry }) => entry);
  const entry = await runAfterIdle({ idleMs: 3 * 60 * MINUTE, claudeCode: true });
  expect(entry).toMatchObject({ sessionId: "session" });
  expect(condenseDays).not.toHaveBeenCalled();
  await runAfterIdle({ idleMs: 58 * MINUTE, claudeCode: true, coldCacheAhead: true });
  expect(condenseDays).toHaveBeenCalledOnce();
  await runAfterIdle({ idleMs: 0, claudeCode: true, nearContextBudget: true });
  expect(condenseDays).toHaveBeenCalledTimes(2);
  expect(condenseDays).toHaveBeenLastCalledWith(
    expect.objectContaining({ nearContextBudget: true }),
  );
  expect(compact).not.toHaveBeenCalled();
});
