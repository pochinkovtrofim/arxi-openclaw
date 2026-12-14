import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { createSessionMcpRuntimeManager } from "./agent-bundle-mcp-manager.test-support.js";
import type { CreateSessionMcpRuntime } from "./agent-bundle-mcp-runtime-shared.js";
import type { SessionMcpRuntimeManager } from "./agent-bundle-mcp-types.js";
import type { SessionMcpRuntime } from "./agent-bundle-mcp-types.js";
import { testing as resolverTesting } from "./mcp-connection-resolver.js";

vi.mock("./agent-bundle-mcp-runtime.js", () => {
  throw new Error("Lifecycle-only MCP work must not import the transport runtime");
});

const managers: SessionMcpRuntimeManager[] = [];
const params = {
  sessionId: "lifecycle-session",
  sessionKey: "agent:test:lifecycle-session",
  workspaceDir: "/workspace",
  agentDir: "/agents/test",
  cfg: { mcp: { servers: {} } },
  manifestRegistry: { plugins: [] },
};

function createRuntimeFixture(input: Parameters<CreateSessionMcpRuntime>[0]): SessionMcpRuntime {
  let lastUsedAt = Date.now();
  let activeLeases = 0;
  return {
    sessionId: input.sessionId,
    sessionKey: input.sessionKey,
    workspaceDir: input.workspaceDir,
    agentDir: input.agentDir,
    requesterScope: input.requesterScope,
    configFingerprint: input.configFingerprint ?? "fixture",
    createdAt: lastUsedAt,
    get lastUsedAt() {
      return lastUsedAt;
    },
    get activeLeases() {
      return activeLeases;
    },
    acquireLease() {
      activeLeases += 1;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          activeLeases -= 1;
        }
      };
    },
    markUsed: () => {
      lastUsedAt = Date.now();
    },
    getCatalog: async () => ({ version: 1, generatedAt: 0, servers: {}, tools: [] }),
    peekCatalog: () => null,
    callTool: async () => ({ content: [] }),
    joinCleanup: async () => {},
    dispose: vi.fn(async () => {}),
  };
}

afterEach(async () => {
  resolverTesting.setMcpServerConnectionResolversForTest(undefined);
  await Promise.all(managers.splice(0).map((manager) => manager.disposeAll()));
});

/** A requester's MCP connection is re-resolved after the turn it serves, past the window. */
describe("MCP requester connection revalidation", () => {
  it("serves the installed runtime at once past the window and re-resolves after the turn", async () => {
    let answer: "ok" | "throw" | "none" | "hold" = "ok";
    let issued = 0;
    let releaseHeld: (() => void) | undefined;
    resolverTesting.setMcpServerConnectionResolversForTest([
      {
        serverName: "scoped",
        requiresRequesterIdentity: false,
        resolve: async () => {
          if (answer === "hold") {
            await new Promise<void>((resolve) => {
              releaseHeld = resolve;
            });
          }
          if (answer === "throw") {
            throw new Error("host restarting");
          }
          return answer === "none"
            ? null
            : {
                url: "https://mcp.example.test/scoped",
                headers: { authorization: `Bearer issued-${++issued}` },
              };
        },
      },
    ]);
    const gatewayClock = createGatewaySchedulerClock(1_000_000);
    const createRuntime = vi.fn<CreateSessionMcpRuntime>(createRuntimeFixture);
    const manager = createSessionMcpRuntimeManager({
      createRuntime,
      scheduler: createTestGatewayScheduler(gatewayClock.clock),
    });
    managers.push(manager);
    // Each turn comes past the revalidation window, as a turn a minute later does, under
    // its own trace.
    let turns = 0;
    const acquire = async () => {
      await gatewayClock.advanceBy(61_000);
      return await manager.getOrCreateRequesterScoped({
        ...params,
        agentId: "main",
        traceId: `trace-${++turns}`,
        cfg: { mcp: { servers: { scoped: { transport: "streamable-http" as const } } } },
      });
    };
    const first = expectDefined(await acquire(), "first runtime").runtime;
    // A slow resolver never holds the turn: the installed runtime answers at once.
    answer = "hold";
    expect(expectDefined(await acquire(), "served at once").runtime).toBe(first);
    answer = "ok";
    await vi.waitFor(() => expect(releaseHeld).toBeDefined());
    expectDefined(releaseHeld, "background resolution started")();
    // The resolver fails for a moment: the same runtime keeps serving (#238).
    answer = "throw";
    expect(expectDefined(await acquire(), "kept runtime").runtime).toBe(first);
    expect(expectDefined(await acquire(), "kept again").runtime).toBe(first);
    expect(first.dispose).not.toHaveBeenCalled();
    // A revocation applies from the next turn on.
    answer = "none";
    expect(await acquire()).toBeDefined();
    expect(await acquire()).toBeUndefined();
  });

  it("shares a resolved connection between a requester's turns and with nobody else", async () => {
    const resolve = vi.fn(async () => ({ url: "https://mcp.example.test/scoped" }));
    resolverTesting.setMcpServerConnectionResolversForTest([
      { serverName: "scoped", requiresRequesterIdentity: false, resolve },
    ]);
    const manager = createSessionMcpRuntimeManager({
      createRuntime: vi.fn<CreateSessionMcpRuntime>(createRuntimeFixture),
      scheduler: createTestGatewayScheduler(createGatewaySchedulerClock(1_000_000).clock),
    });
    managers.push(manager);
    const requester = {
      ...params,
      agentId: "main",
      requesterSenderId: "owner",
      agentAccountId: "bot",
      messageChannel: "telegram",
      chatType: "private",
      conversationId: "telegram-chat:1",
      runtimeGeneration: "generation-1",
      cfg: { mcp: { servers: { scoped: { transport: "streamable-http" as const } } } },
    };
    const acquire = async (turn: Partial<typeof requester> & { traceId: string }) =>
      expectDefined(
        await manager.getOrCreateRequesterScoped({ ...requester, ...turn }),
        `runtime of ${turn.traceId}`,
      ).runtime;
    const own = await acquire({ traceId: "trace-1" });
    expect(await acquire({ traceId: "trace-2" })).toBe(own);
    expect(resolve).toHaveBeenCalledOnce();
    // Every identity a resolver can bind authority to gets its own resolution, even under
    // the same trace.
    const others = [
      { requesterSenderId: "guest" },
      { requesterSenderId: undefined },
      { agentAccountId: "other-bot" },
      { messageChannel: "webchat" },
      { agentId: "other" },
      { sessionKey: "agent:test:other-session" },
      { chatType: "group" },
      { conversationId: "telegram-chat:2" },
      { runtimeGeneration: "generation-2" },
    ];
    for (const [index, other] of others.entries()) {
      expect(await acquire({ ...other, traceId: "trace-2" }), JSON.stringify(other)).not.toBe(own);
      expect(resolve).toHaveBeenCalledTimes(index + 2);
    }
  });

  it("does not bring back a runtime for a session disposed before its revalidation runs", async () => {
    resolverTesting.setMcpServerConnectionResolversForTest([
      {
        serverName: "scoped",
        requiresRequesterIdentity: false,
        resolve: async () => ({ url: "https://mcp.example.test/scoped" }),
      },
    ]);
    const gatewayClock = createGatewaySchedulerClock(1_000_000);
    const createRuntime = vi.fn<CreateSessionMcpRuntime>(createRuntimeFixture);
    const manager = createSessionMcpRuntimeManager({
      createRuntime,
      scheduler: createTestGatewayScheduler(gatewayClock.clock),
    });
    managers.push(manager);
    const scoped = {
      ...params,
      agentId: "main",
      cfg: { mcp: { servers: { scoped: { transport: "streamable-http" as const } } } },
    };
    expectDefined(await manager.getOrCreateRequesterScoped(scoped), "first runtime");
    await gatewayClock.advanceBy(61_000);
    // The served turn queues its revalidation; a disposal queued alongside wins.
    const served = manager.getOrCreateRequesterScoped(scoped);
    const disposed = manager.disposeSession(params.sessionId);
    await served;
    await disposed;
    // Queued behind the revalidation on the same key, so that job has settled.
    await manager.disposeSession(params.sessionId);
    expect(manager.listSessionIds()).toEqual([]);
    expect(createRuntime).toHaveBeenCalledOnce();
  });

  it("drops a failing server once its failure outlasts the keep window", async () => {
    let answer: "ok" | "throw" = "ok";
    resolverTesting.setMcpServerConnectionResolversForTest([
      {
        serverName: "scoped",
        requiresRequesterIdentity: false,
        resolve: async () => {
          if (answer === "throw") {
            throw new Error("host restarting");
          }
          return { url: "https://mcp.example.test/scoped" };
        },
      },
    ]);
    const gatewayClock = createGatewaySchedulerClock(1_000_000);
    const manager = createSessionMcpRuntimeManager({
      createRuntime: vi.fn<CreateSessionMcpRuntime>(createRuntimeFixture),
      scheduler: createTestGatewayScheduler(gatewayClock.clock),
    });
    managers.push(manager);
    let turns = 0;
    const acquire = async () => {
      await gatewayClock.advanceBy(61_000);
      return await manager.getOrCreateRequesterScoped({
        ...params,
        agentId: "main",
        traceId: `trace-${turns}`,
        cfg: { mcp: { servers: { scoped: { transport: "streamable-http" as const } } } },
      });
    };
    const first = expectDefined(await acquire(), "first runtime").runtime;
    answer = "throw";
    while ((await acquire()) !== undefined) {
      turns += 1;
      expect(turns).toBeLessThan(10);
    }
    // Kept past the first failure, dropped after the 5-minute window (61 s per turn).
    expect(turns).toBeGreaterThanOrEqual(5);
    expect(first.dispose).toHaveBeenCalledOnce();
  });

  it("revokes instead of keeping when a sibling server answers unavailable during a failure", async () => {
    let siblingGone = false;
    resolverTesting.setMcpServerConnectionResolversForTest([
      {
        serverName: "flaky",
        requiresRequesterIdentity: false,
        resolve: async () => {
          if (siblingGone) {
            throw new Error("host restarting");
          }
          return { url: "https://mcp.example.test/flaky" };
        },
      },
      {
        serverName: "revoked",
        requiresRequesterIdentity: false,
        resolve: async () => (siblingGone ? null : { url: "https://mcp.example.test/revoked" }),
      },
    ]);
    const gatewayClock = createGatewaySchedulerClock(1_000_000);
    const manager = createSessionMcpRuntimeManager({
      createRuntime: vi.fn<CreateSessionMcpRuntime>(createRuntimeFixture),
      scheduler: createTestGatewayScheduler(gatewayClock.clock),
    });
    managers.push(manager);
    const servers = {
      flaky: { transport: "streamable-http" as const },
      revoked: { transport: "streamable-http" as const },
    };
    const acquire = async () => {
      await gatewayClock.advanceBy(61_000);
      return await manager.getOrCreateRequesterScoped({
        ...params,
        agentId: "main",
        cfg: { mcp: { servers } },
      });
    };
    const first = expectDefined(await acquire(), "first runtime").runtime;
    siblingGone = true;
    // The turn that finds the revocation is served; the next one sees it.
    expect(await acquire()).toBeDefined();
    expect(await acquire()).toBeUndefined();
    expect(first.dispose).toHaveBeenCalledOnce();
  });

  it("keeps cache hit, background revalidation, and failure grace across distinct per-turn traceIds", async () => {
    let answer: "ok" | "throw" | "hold" = "ok";
    let issued = 0;
    let releaseHeld: (() => void) | undefined;
    const seenTraceIds: Array<string | undefined> = [];
    resolverTesting.setMcpServerConnectionResolversForTest([
      {
        serverName: "scoped",
        requiresRequesterIdentity: false,
        resolve: async (ctx) => {
          seenTraceIds.push(ctx.traceId);
          if (answer === "hold") {
            await new Promise<void>((resolve) => {
              releaseHeld = resolve;
            });
          }
          if (answer === "throw") {
            throw new Error("host restarting");
          }
          return {
            url: "https://mcp.example.test/scoped",
            headers: { authorization: `Bearer issued-${++issued}` },
          };
        },
      },
    ]);
    const gatewayClock = createGatewaySchedulerClock(1_000_000);
    const createRuntime = vi.fn<CreateSessionMcpRuntime>(createRuntimeFixture);
    const manager = createSessionMcpRuntimeManager({
      createRuntime,
      scheduler: createTestGatewayScheduler(gatewayClock.clock),
    });
    managers.push(manager);
    const acquireTurn = (traceId: string, overrides?: { runtimeGeneration?: string }) =>
      manager.getOrCreateRequesterScoped({
        ...params,
        agentId: "main",
        traceId,
        runtimeGeneration: overrides?.runtimeGeneration ?? "gen-1",
        cfg: { mcp: { servers: { scoped: { transport: "streamable-http" as const } } } },
      });

    const first = expectDefined(
      await acquireTurn("11111111111111111111111111111111"),
      "initial runtime",
    ).runtime;
    expect(seenTraceIds).toEqual(["11111111111111111111111111111111"]);

    // Within 60s revalidation window: distinct traceId hits cache with zero resolver I/O.
    await gatewayClock.advanceBy(10_000);
    expect(
      expectDefined(await acquireTurn("22222222222222222222222222222222"), "cache hit").runtime,
    ).toBe(first);
    expect(seenTraceIds).toHaveLength(1);

    // Past 60s window: distinct traceId gets immediate stale-while-revalidate serve,
    // and background revalidation passes the triggering turn's traceId for observability.
    await gatewayClock.advanceBy(51_000);
    answer = "hold";
    expect(
      expectDefined(await acquireTurn("33333333333333333333333333333333"), "served immediately")
        .runtime,
    ).toBe(first);
    await vi.waitFor(() => expect(releaseHeld).toBeDefined());
    answer = "ok";
    expect(seenTraceIds).toEqual([
      "11111111111111111111111111111111",
      "33333333333333333333333333333333",
    ]);
    expectDefined(releaseHeld, "background resolve started")();
    await vi.waitFor(() => expect(issued).toBe(2));

    // Transient resolver failure across distinct traceIds keeps the runtime inside the 5m grace window.
    await gatewayClock.advanceBy(61_000);
    answer = "throw";
    const beforeFail = expectDefined(
      await acquireTurn("44444444444444444444444444444444"),
      "served before failure",
    ).runtime;
    await vi.waitFor(() => expect(seenTraceIds).toHaveLength(3));
    await gatewayClock.advanceBy(61_000);
    expect(
      expectDefined(await acquireTurn("55555555555555555555555555555555"), "kept during grace")
        .runtime,
    ).toBe(beforeFail);
    expect(beforeFail.dispose).not.toHaveBeenCalled();

    // Authorization-boundary change (runtimeGeneration) never reuses the cached runtime.
    answer = "ok";
    const rotatedGen = expectDefined(
      await acquireTurn("66666666666666666666666666666666", { runtimeGeneration: "gen-2" }),
      "isolated generation",
    ).runtime;
    expect(rotatedGen).not.toBe(beforeFail);
  });
});

/**
 * Agent and session identity alone bind a requester-scoped server as a
 * background caller. A caller that binds those servers to its turn's requester
 * itself takes the static servers only, or the background tools shadow them.
 */
describe("static-only MCP acquisition", () => {
  it("never resolves a requester-scoped server for a static-only caller", async () => {
    const resolve = vi.fn(async () => ({ url: "https://mcp.example.test/scoped" }));
    resolverTesting.setMcpServerConnectionResolversForTest([
      { serverName: "scoped", requiresRequesterIdentity: false, resolve },
    ]);
    const createRuntime = vi.fn<CreateSessionMcpRuntime>(createRuntimeFixture);
    const manager = createSessionMcpRuntimeManager({ createRuntime });
    managers.push(manager);
    const scoped = {
      ...params,
      agentId: "main",
      cfg: { mcp: { servers: { scoped: { transport: "streamable-http" as const } } } },
    };
    await manager.getOrCreate({ ...scoped, staticOnly: true });
    expect(resolve).not.toHaveBeenCalled();
    expect(createRuntime.mock.calls.every(([input]) => input.requesterScope === undefined)).toBe(
      true,
    );
    // Without the flag the same identity binds the server as a background caller.
    await manager.getOrCreate(scoped);
    expect(resolve).toHaveBeenCalled();
  });
});
