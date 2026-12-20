import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePostResumeWorkStartDelayMs, suspendHandlers } from "./suspend.js";

const coordinator = vi.hoisted(() => ({
  prepare: vi.fn(),
  status: vi.fn(),
  resume: vi.fn(),
}));
const outbound = vi.hoisted(() => ({ inspect: vi.fn() }));
const agentDatabases = vi.hoisted(() => ({
  closeIdle: vi.fn(),
  closeIdleExecutions: vi.fn(),
  suspendMemory: vi.fn(),
}));
const warmSessionState = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../../sessions/session-state-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-state-events.js")>()),
  warmSessionState,
}));

const runtimeConfig = vi.hoisted(() => ({ agents: {} }));
const connections = vi.hoisted(() => ({ retireProvider: vi.fn(), renewGlobal: vi.fn() }));

vi.mock("../../agents/provider-transport-dispatcher-pool.js", () => ({
  retireProviderTransportConnections: connections.retireProvider,
}));

vi.mock("../../infra/net/undici-global-dispatcher.js", () => ({
  renewGlobalUndiciDispatcherConnections: connections.renewGlobal,
}));

vi.mock("../../infra/gateway-suspend-coordinator.js", () => ({
  prepareGatewaySuspend: coordinator.prepare,
  getGatewaySuspendStatus: coordinator.status,
  resumeGatewaySuspend: coordinator.resume,
}));

vi.mock("../../infra/delivery-queue-sqlite.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/delivery-queue-sqlite.js")>();
  return { ...actual, inspectPendingDeliveryQueueDeferrals: outbound.inspect };
});

vi.mock("../../state/openclaw-agent-db-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/openclaw-agent-db-lifecycle.js")>()),
  closeIdleOpenClawAgentDatabases: agentDatabases.closeIdle,
}));

vi.mock("../../state/openclaw-agent-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/openclaw-agent-execution.js")>()),
  closeIdleOpenClawAgentDatabaseExecutions: agentDatabases.closeIdleExecutions,
}));

vi.mock("../../plugins/memory-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/memory-runtime.js")>()),
  suspendMemorySearchManagersCore: agentDatabases.suspendMemory,
}));

vi.mock("../server-active-work.js", () => ({
  createGatewayServerActiveWorkInspectors: vi.fn(() => ({ getChatRuns: vi.fn(() => 0) })),
}));

async function invoke(method: keyof typeof suspendHandlers, params: unknown) {
  const respond = vi.fn();
  const info = vi.fn();
  const handler = expectDefined(suspendHandlers[method], "suspendHandlers[method] test invariant");
  await handler({
    params,
    respond,
    context: {
      cron: { pauseScheduling: vi.fn(), resumeScheduling: vi.fn() },
      logGateway: { warn: vi.fn(), info },
      getRuntimeConfig: () => runtimeConfig,
    },
  } as unknown as Parameters<typeof handler>[0]);
  return { respond, info };
}

beforeEach(() => {
  vi.clearAllMocks();
  outbound.inspect.mockResolvedValue({ pendingCount: 0, futureDeferredCount: 0 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("gateway suspend handlers", () => {
  it("validates the closed prepare params shape", async () => {
    const { respond } = await invoke("gateway.suspend.prepare", {
      requestId: "request-1",
      extra: true,
    });

    expect(coordinator.prepare).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(false, undefined, {
      code: "INVALID_REQUEST",
      message: "invalid gateway.suspend.prepare params",
    });
  });

  it("maps a competing prepared lease to retryable unavailable", async () => {
    coordinator.prepare.mockReturnValueOnce({ status: "conflict", expiresAtMs: Date.now() + 5000 });
    const { respond } = await invoke("gateway.suspend.prepare", { requestId: "request-2" });

    expect(respond.mock.calls[0]).toMatchObject([
      false,
      undefined,
      {
        code: "UNAVAILABLE",
        details: expect.objectContaining({ reason: "gateway-suspension-conflict" }),
        retryable: true,
      },
    ]);
  });

  it.each([
    ["gateway.suspend.prepare", false],
    ["gateway.suspend.status", true],
  ] as const)("passes through %s draining results (custody=%s)", async (method, held) => {
    const params = held
      ? { suspensionId: "suspension-draining" }
      : { requestId: "request-draining", drain: true };
    const blockers = [{ kind: "terminal-persistence", count: 1, message: "pending write" }];
    const result = {
      status: "draining",
      ...(!held ? { suspensionId: "suspension-draining" } : {}),
      activeCount: blockers.length,
      blockers,
      ...(held ? { writeCustody: [{ phase: "terminal-persistence", count: 1 }] } : {}),
    };
    coordinator[held ? "status" : "prepare"].mockReturnValue(result);
    const { respond } = await invoke(method, params);
    if (!held) {
      expect(coordinator.prepare).toHaveBeenCalledWith(
        expect.objectContaining({ ...params, terminalPolicy: "preserve" }),
      );
    }
    expect(respond).toHaveBeenCalledWith(true, result);
  });

  it("keeps resume idempotent and rejects a mismatched active lease", async () => {
    coordinator.resume.mockReturnValueOnce({ ok: false, reason: "suspension-mismatch" });
    const mismatch = await invoke("gateway.suspend.resume", {
      suspensionId: "suspension-wrong",
    });
    expect(mismatch.respond).toHaveBeenCalledWith(false, undefined, {
      code: "INVALID_REQUEST",
      message: "gateway suspension id does not match",
    });

    const result = { ok: true, status: "running", resumed: false };
    coordinator.resume.mockReturnValueOnce(result);
    const resumed = await invoke("gateway.suspend.resume", { suspensionId: "suspension-1" });
    expect(resumed.respond).toHaveBeenCalledWith(true, result);
  });

  it("holds an empty outbound rollback fence across an idempotent ordinary retry", async () => {
    const ready = {
      status: "ready",
      suspensionId: "suspension-empty-outbound",
      expiresAtMs: Date.now() + 60_000,
      activeCount: 0,
      blockers: [],
      wakeRequirement: { kind: "external-event-only" },
    };
    coordinator.prepare.mockReturnValue(ready);
    coordinator.status.mockReturnValue(ready);

    const fenced = await invoke("gateway.suspend.prepare", {
      requestId: "request-empty-outbound",
      requireEmptyOutbound: true,
    });
    const lifecycleRetry = await invoke("gateway.suspend.prepare", {
      requestId: "request-empty-outbound",
    });

    expect(fenced.respond).toHaveBeenCalledWith(true, ready);
    expect(lifecycleRetry.respond).toHaveBeenCalledWith(true, ready);
    expect(outbound.inspect).toHaveBeenCalledOnce();
    expect(coordinator.resume).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "pending outbound custody",
      arrange: () =>
        outbound.inspect.mockResolvedValue({ pendingCount: 1, futureDeferredCount: 0 }),
    },
    {
      name: "an ambiguous inventory read",
      arrange: () => outbound.inspect.mockRejectedValue(new Error("state worker unavailable")),
    },
  ])("releases the suspension after $name", async ({ arrange }) => {
    const ready = {
      status: "ready",
      suspensionId: "suspension-blocked-outbound",
      expiresAtMs: Date.now() + 60_000,
      activeCount: 0,
      blockers: [],
      wakeRequirement: { kind: "external-event-only" },
    };
    coordinator.prepare.mockReturnValue(ready);
    coordinator.status.mockReturnValue(ready);
    coordinator.resume.mockReturnValue({ ok: true, status: "running", resumed: true });
    arrange();

    const { respond } = await invoke("gateway.suspend.prepare", {
      requestId: "request-blocked-outbound",
      requireEmptyOutbound: true,
    });

    expect(coordinator.resume).toHaveBeenCalledWith(ready.suspensionId);
    expect(respond).toHaveBeenCalledWith(false, undefined, {
      code: "UNAVAILABLE",
      message: "gateway suspension preflight is unavailable",
      retryable: true,
      retryAfterMs: 1_000,
      details: { reason: "gateway-suspension-preflight-failed" },
    });
  });

  it("closes idle agent databases before confirming a ready suspension", async () => {
    const ready = { status: "ready", suspensionId: "suspension-ready", expiresAtMs: 123_000 };
    const order: string[] = [];
    coordinator.status.mockImplementation(() => {
      order.push("status");
      return ready;
    });
    agentDatabases.suspendMemory.mockImplementation(async () => {
      order.push("memory");
      return { resume: vi.fn(), errors: [] };
    });
    agentDatabases.closeIdleExecutions.mockImplementation(async () => {
      order.push("executions");
      return { closed: 1, busy: 0 };
    });
    agentDatabases.closeIdle.mockImplementation(() => {
      order.push("handles");
      return { closed: 1, borrowed: 1, transaction: 0, failed: 0 };
    });

    const { respond, info } = await invoke("gateway.suspend.status", {
      suspensionId: "suspension-ready",
    });

    expect(order).toEqual(["status", "memory", "executions", "handles", "status"]);
    expect(respond).toHaveBeenCalledWith(true, ready);
    expect(info).toHaveBeenCalledWith(
      "idle agent databases closed before suspension: executions closed=1 busy=0; handles closed=1 borrowed=1 transaction=0 failed=0",
    );

    agentDatabases.suspendMemory.mockClear();
    agentDatabases.closeIdleExecutions.mockClear();
    coordinator.status.mockReturnValue({ status: "running" });
    await invoke("gateway.suspend.status", { suspensionId: "suspension-ready" });
    expect(agentDatabases.suspendMemory).not.toHaveBeenCalled();
    expect(agentDatabases.closeIdleExecutions).not.toHaveBeenCalled();
  });

  it("reopens memory closed for a ready suspension when the process resumes", async () => {
    coordinator.prepare.mockReturnValueOnce({ status: "busy", reason: "active-work" });
    await invoke("gateway.suspend.prepare", { requestId: "request-memory" });
    const options = coordinator.prepare.mock.calls[0]?.[0];
    // Drop a resume left by an earlier suspension in this module.
    options.resumeScheduling();
    await Promise.resolve();
    coordinator.status.mockReturnValue({ status: "ready", suspensionId: "s", expiresAtMs: 1 });
    agentDatabases.closeIdleExecutions.mockResolvedValue({ closed: 0, busy: 0 });
    agentDatabases.closeIdle.mockReturnValue({ closed: 0, borrowed: 0, transaction: 0, failed: 0 });
    const resumeMemory = vi.fn();
    let finishSuspend!: (suspension: { resume: typeof resumeMemory; errors: unknown[] }) => void;
    agentDatabases.suspendMemory.mockReturnValueOnce(
      new Promise((resolve) => {
        finishSuspend = resolve;
      }),
    );
    agentDatabases.suspendMemory.mockResolvedValue({ resume: vi.fn(), errors: [] });

    vi.useFakeTimers();
    const status = invoke("gateway.suspend.status", { suspensionId: "s" });
    await vi.advanceTimersByTimeAsync(5_000);
    await status;
    // The ready answer did not wait for memory; a repeated status keeps the first resume.
    await invoke("gateway.suspend.status", { suspensionId: "s" });
    options.resumeScheduling();
    expect(resumeMemory).not.toHaveBeenCalled();

    finishSuspend({ resume: resumeMemory, errors: [] });
    await vi.waitFor(() => expect(resumeMemory).toHaveBeenCalledWith({ cfg: runtimeConfig }));
    options.resumeScheduling();
    expect(resumeMemory).toHaveBeenCalledOnce();
  });

  it("renews pooled HTTP connections before due runs after a ready suspension", async () => {
    coordinator.prepare.mockReturnValueOnce({ status: "busy", reason: "active-work" });
    await invoke("gateway.suspend.prepare", { requestId: "request-connections" });
    const options = coordinator.prepare.mock.calls[0]?.[0];
    // Drop a renewal left by an earlier ready suspension in this module.
    options.resumeScheduling();
    connections.retireProvider.mockClear();
    connections.renewGlobal.mockClear();

    // A suspension that never became ready froze nothing: its sockets stay.
    options.resumeScheduling();
    expect(connections.retireProvider).not.toHaveBeenCalled();
    expect(connections.renewGlobal).not.toHaveBeenCalled();

    coordinator.status.mockReturnValue({ status: "ready", suspensionId: "s", expiresAtMs: 1 });
    agentDatabases.suspendMemory.mockResolvedValue({ resume: vi.fn(), errors: [] });
    agentDatabases.closeIdleExecutions.mockResolvedValue({ closed: 0, busy: 0 });
    agentDatabases.closeIdle.mockReturnValue({ closed: 0, borrowed: 0, transaction: 0, failed: 0 });
    await invoke("gateway.suspend.status", { suspensionId: "s" });
    expect(connections.retireProvider).not.toHaveBeenCalled();

    const order: string[] = [];
    connections.retireProvider.mockImplementation(() => order.push("provider"));
    connections.renewGlobal.mockImplementation(() => order.push("global"));
    const cron = {
      pauseScheduling: vi.fn(),
      resumeScheduling: vi.fn(() => order.push("cron")),
    };
    coordinator.prepare.mockReturnValueOnce({ status: "busy", reason: "active-work" });
    const respond = vi.fn();
    const prepare = expectDefined(suspendHandlers["gateway.suspend.prepare"], "prepare handler");
    await prepare({
      params: { requestId: "request-connections" },
      respond,
      context: {
        cron,
        logGateway: { warn: vi.fn(), info: vi.fn() },
        getRuntimeConfig: () => runtimeConfig,
      },
    } as unknown as Parameters<typeof prepare>[0]);
    coordinator.prepare.mock.calls.at(-1)?.[0].resumeScheduling();
    expect(order).toEqual(["provider", "global", "cron"]);

    // One renewal per ready suspension.
    coordinator.prepare.mock.calls.at(-1)?.[0].resumeScheduling();
    expect(connections.retireProvider).toHaveBeenCalledOnce();
    coordinator.status.mockReset();
  });

  it("warms session state and closed agent databases once on ready resume", async () => {
    coordinator.prepare.mockReturnValueOnce({ status: "busy", reason: "active-work" });
    await invoke("gateway.suspend.prepare", { requestId: "request-warm-init" });
    const initOptions = coordinator.prepare.mock.calls[0]?.[0];
    initOptions.resumeScheduling();
    await Promise.resolve();

    warmSessionState.mockClear();
    const warm = vi.fn().mockResolvedValue(undefined);
    coordinator.status.mockReturnValue({ status: "ready", suspensionId: "s-warm", expiresAtMs: 1 });
    agentDatabases.suspendMemory.mockResolvedValue({ resume: vi.fn(), errors: [] });
    agentDatabases.closeIdleExecutions.mockResolvedValue({ closed: 1, busy: 0, warm });
    agentDatabases.closeIdle.mockReturnValue({ closed: 0, borrowed: 0, transaction: 0, failed: 0 });
    await invoke("gateway.suspend.status", { suspensionId: "s-warm" });
    expect(warm).not.toHaveBeenCalled();
    expect(warmSessionState).not.toHaveBeenCalled();

    initOptions.resumeScheduling();
    await vi.waitFor(() => expect(warm).toHaveBeenCalledOnce());
    initOptions.resumeScheduling();
    await Promise.resolve();
    expect(warm).toHaveBeenCalledOnce();
    expect(warmSessionState).toHaveBeenCalledOnce();
    coordinator.status.mockReset();
  });

  it("defers cron, start hold, and memory resume after a ready suspension when post-resume delay is set", async () => {
    expect(resolvePostResumeWorkStartDelayMs({})).toBe(0);
    expect(
      resolvePostResumeWorkStartDelayMs({ OPENCLAW_GATEWAY_POST_RESUME_WORK_DELAY_MS: "8000" }),
    ).toBe(8_000);
    expect(
      resolvePostResumeWorkStartDelayMs({ OPENCLAW_GATEWAY_POST_RESUME_WORK_DELAY_MS: "600000" }),
    ).toBe(60_000);

    vi.stubEnv("OPENCLAW_GATEWAY_POST_RESUME_WORK_DELAY_MS", "8000");
    vi.useFakeTimers();
    try {
      const warm = vi.fn().mockResolvedValue(undefined);
      const resumeMemory = vi.fn();
      coordinator.status.mockReturnValue({
        status: "ready",
        suspensionId: "s-defer",
        expiresAtMs: 1,
      });
      agentDatabases.suspendMemory.mockResolvedValue({ resume: resumeMemory, errors: [] });
      agentDatabases.closeIdleExecutions.mockResolvedValue({ closed: 1, busy: 0, warm });
      agentDatabases.closeIdle.mockReturnValue({
        closed: 0,
        borrowed: 0,
        transaction: 0,
        failed: 0,
      });
      await invoke("gateway.suspend.status", { suspensionId: "s-defer" });

      const cron = {
        pauseScheduling: vi.fn(),
        resumeScheduling: vi.fn(),
        releaseStartHold: vi.fn(),
      };
      coordinator.prepare.mockReturnValueOnce({ status: "busy", reason: "active-work" });
      const prepare = expectDefined(suspendHandlers["gateway.suspend.prepare"], "prepare handler");
      await prepare({
        params: { requestId: "request-defer" },
        respond: vi.fn(),
        context: {
          cron,
          logGateway: { warn: vi.fn(), info: vi.fn() },
          getRuntimeConfig: () => runtimeConfig,
        },
      } as unknown as Parameters<typeof prepare>[0]);
      const hooks = coordinator.prepare.mock.calls.at(-1)?.[0];

      hooks.resumeScheduling();
      // Connection renewal and DB warm run immediately; cron and memory wait.
      expect(connections.retireProvider).toHaveBeenCalledOnce();
      expect(cron.resumeScheduling).not.toHaveBeenCalled();
      expect(cron.releaseStartHold).not.toHaveBeenCalled();
      expect(resumeMemory).not.toHaveBeenCalled();

      coordinator.resume.mockReturnValueOnce({ ok: true, status: "running", resumed: true });
      const resumeHandler = expectDefined(
        suspendHandlers["gateway.suspend.resume"],
        "resume handler",
      );
      await resumeHandler({
        params: { suspensionId: "s-defer" },
        respond: vi.fn(),
        context: {
          cron,
          logGateway: { warn: vi.fn(), info: vi.fn() },
          getRuntimeConfig: () => runtimeConfig,
        },
      } as unknown as Parameters<typeof resumeHandler>[0]);
      expect(cron.releaseStartHold).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(7_999);
      expect(cron.resumeScheduling).not.toHaveBeenCalled();
      expect(cron.releaseStartHold).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(cron.resumeScheduling).toHaveBeenCalledOnce();
      expect(cron.releaseStartHold).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(resumeMemory).toHaveBeenCalledWith({ cfg: runtimeConfig }));
      await vi.waitFor(() => expect(warm).toHaveBeenCalledOnce());

      // A new pauseScheduling cancels a pending deferred resume before it fires.
      cron.resumeScheduling.mockClear();
      cron.releaseStartHold.mockClear();
      await invoke("gateway.suspend.status", { suspensionId: "s-defer" });
      hooks.resumeScheduling();
      hooks.pauseScheduling();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(cron.resumeScheduling).not.toHaveBeenCalled();
      expect(cron.releaseStartHold).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      coordinator.status.mockReset();
    }
  });
});
