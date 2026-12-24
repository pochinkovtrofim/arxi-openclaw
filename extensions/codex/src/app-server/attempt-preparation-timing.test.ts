import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import * as diagnostics from "openclaw/plugin-sdk/diagnostic-runtime";
import { runWithDiagnosticTraceContext } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodexAttemptPreparationTiming } from "./attempt-preparation-timing.js";

afterEach(() => {
  vi.restoreAllMocks();
  diagnostics.resetDiagnosticEventsForTest();
});

describe("Codex attempt preparation timing", () => {
  it("records steps inside a checkpoint only when the checkpoint scopes them", async () => {
    let nowMs = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.spyOn(diagnostics, "areDiagnosticsEnabledForProcess").mockReturnValue(true);
    const reported: Extract<diagnostics.DiagnosticEventPayload, { type: "context.stages" }>[] = [];
    const unsubscribe = diagnostics.onInternalDiagnosticEvent((event) => {
      if (event.type === "context.stages") {
        reported.push(event);
      }
    });
    const preparation = createCodexAttemptPreparationTiming({ runId: "run-1", sessionId: "s-1" });
    await preparation.measure("runtime", () =>
      diagnostics.measurePrepStage("unscoped-step", async () => {
        nowMs += 10;
      }),
    );
    await preparation.measure(
      "prompt",
      async () => {
        nowMs += 5;
        await diagnostics.measurePrepStage("hook-probe", async () => {
          nowMs += 40;
        });
      },
      { steps: true },
    );
    preparation.ready();
    await diagnostics.waitForDiagnosticEventsDrained();
    unsubscribe();
    expect(reported).toHaveLength(1);
    expect(reported[0]?.stages).toEqual([
      { name: "runtime", startedAt: 1_000, endedAt: 1_010 },
      { name: "hook-probe", startedAt: 1_015, endedAt: 1_055 },
      { name: "prompt", startedAt: 1_010, endedAt: 1_055 },
      { name: "native-turn-handoff", startedAt: 1_055, endedAt: 1_055 },
    ]);
  });

  it("times a compaction that a notification reports outside the run's scope", async () => {
    let nowMs = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.spyOn(diagnostics, "areDiagnosticsEnabledForProcess").mockReturnValue(true);
    const reported: Extract<diagnostics.DiagnosticEventPayload, { type: "context.stages" }>[] = [];
    const unsubscribe = diagnostics.onInternalDiagnosticEvent((event) => {
      if (event.type === "context.stages") {
        reported.push(event);
      }
    });
    const runTrace = diagnostics.createDiagnosticTraceContext();
    const { timeCompaction } = runWithDiagnosticTraceContext(runTrace, () =>
      createCodexAttemptPreparationTiming({ runId: "run-1", sessionId: "s-1" }),
    );
    nowMs += 50;
    const report = timeCompaction();
    nowMs += 9_000;
    report("native-compaction-done");
    await diagnostics.waitForDiagnosticEventsDrained();
    unsubscribe();
    expect(reported.map(({ stages }) => stages)).toEqual([
      [{ name: "native-compaction-done", startedAt: 1_050, endedAt: 10_050 }],
    ]);
    expect(reported[0]?.trace?.parentSpanId).toBe(runTrace.spanId);
  });

  it("reports the run's tail after the native turn, contiguous, on the run's span", async () => {
    let nowMs = 5_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.spyOn(diagnostics, "areDiagnosticsEnabledForProcess").mockReturnValue(true);
    const reported: Extract<diagnostics.DiagnosticEventPayload, { type: "context.stages" }>[] = [];
    const unsubscribe = diagnostics.onInternalDiagnosticEvent((event) => {
      if (event.type === "context.stages") {
        reported.push(event);
      }
    });
    const runTrace = diagnostics.createDiagnosticTraceContext();
    const settle = runWithDiagnosticTraceContext(runTrace, () =>
      createCodexAttemptPreparationTiming({
        runId: "run-1",
        sessionId: "session-1",
      }).turnSettle(),
    );
    nowMs += 70;
    settle.mark("native-turn-finalize");
    nowMs += 25;
    settle.mark("native-turn-cleanup");
    nowMs += 10;
    settle.done();
    settle.done();
    await diagnostics.waitForDiagnosticEventsDrained();
    unsubscribe();
    expect(reported).toHaveLength(1);
    expect(reported[0]?.stages).toEqual([
      { name: "native-turn-finalize", startedAt: 5_000, endedAt: 5_070 },
      { name: "native-turn-cleanup", startedAt: 5_070, endedAt: 5_095 },
      { name: "native-turn-release", startedAt: 5_095, endedAt: 5_105 },
    ]);
    expect(reported[0]?.trace?.parentSpanId).toBe(runTrace.spanId);
  });

  it.each([
    { flags: [], stageMs: 5_000, totalMs: 11_000 },
    { flags: ["codex.profiler"], stageMs: 500, totalMs: 1_100 },
  ])(
    "reports slow stages and the native handoff with flags=$flags",
    async ({ flags, stageMs, totalMs }) => {
      let nowMs = 0;
      vi.spyOn(Date, "now").mockImplementation(() => nowMs);
      const warn = vi.spyOn(embeddedAgentLog, "warn").mockImplementation(() => {});
      const params = {
        runId: "run-1",
        sessionId: "session-1",
        sessionKey: "agent:main:test",
        prompt: "private prompt",
        config: { diagnostics: { flags } },
      };
      const preparation = createCodexAttemptPreparationTiming(params);

      await preparation.measure("connection", async () => {
        nowMs += stageMs;
      });
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]?.[1]).toEqual({
        runId: "run-1",
        sessionId: "session-1",
        sessionKey: "agent:main:test",
        stage: "connection",
        outcome: "completed",
        totalMs: stageMs,
        stages: [{ name: "connection", durationMs: stageMs, elapsedMs: stageMs }],
      });

      for (const stage of ["tools", "prompt"]) {
        await preparation.measure(stage, async () => {
          nowMs += (totalMs - stageMs) / 2;
        });
      }
      expect(warn).toHaveBeenCalledOnce();
      preparation.ready();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[1]?.[1]).toMatchObject({
        stage: "native-turn-handoff",
        outcome: "ready",
        totalMs,
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(params.prompt);
    },
  );

  it.each([
    { precedingMs: 0, failingMs: 7_000 },
    { precedingMs: 4_000, failingMs: 4_000 },
  ])(
    "retains slow failed preparation ($precedingMs/$failingMs) without replacing its error",
    async ({ precedingMs, failingMs }) => {
      let nowMs = 0;
      vi.spyOn(Date, "now").mockImplementation(() => nowMs);
      const warn = vi.spyOn(embeddedAgentLog, "warn").mockImplementation(() => {});
      const preparation = createCodexAttemptPreparationTiming({
        runId: "run-1",
        sessionId: "session-1",
      });
      const failure = new Error("private failure detail");
      for (const stage of ["connection", "runtime"]) {
        await preparation.measure(stage, () => {
          nowMs += precedingMs;
        });
      }

      await expect(
        preparation.measure("tools", async () => {
          nowMs += failingMs;
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect((failure as Error & { providerStarted?: boolean }).providerStarted).toBe(false);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]?.[1]).toMatchObject({
        stage: "tools",
        outcome: "error",
        totalMs: precedingMs * 2 + failingMs,
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(failure.message);
    },
  );

  it("does not annotate a shared error once the attempt abort signal has fired", async () => {
    const controller = new AbortController();
    const sharedReason = new Error("shutdown");
    controller.abort(sharedReason);
    const preparation = createCodexAttemptPreparationTiming({
      runId: "run-1",
      sessionId: "session-1",
      abortSignal: controller.signal,
    });
    await expect(
      preparation.measure("runtime-start", async () => {
        throw sharedReason;
      }),
    ).rejects.toBe(sharedReason);
    expect("providerStarted" in sharedReason).toBe(false);
  });

  it("starts the clock where the harness began loading the runtime", async () => {
    let nowMs = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.spyOn(diagnostics, "areDiagnosticsEnabledForProcess").mockReturnValue(true);
    const reported: Extract<diagnostics.DiagnosticEventPayload, { type: "context.stages" }>[] = [];
    const unsubscribe = diagnostics.onInternalDiagnosticEvent((event) => {
      if (event.type === "context.stages") {
        reported.push(event);
      }
    });
    const runTrace = diagnostics.createDiagnosticTraceContext();
    const preparation = runWithDiagnosticTraceContext(runTrace, () =>
      createCodexAttemptPreparationTiming({ runId: "run-1", sessionId: "session-1" }, 345),
    );
    await preparation.measure("connection", () => {
      nowMs += 40;
    });
    preparation.ready();
    await diagnostics.waitForDiagnosticEventsDrained();
    unsubscribe();

    expect(reported[0]?.stages).toEqual([
      { name: "runtime-load", startedAt: 345, endedAt: 1_000 },
      { name: "connection", startedAt: 1_000, endedAt: 1_040 },
      { name: "native-turn-handoff", startedAt: 1_040, endedAt: 1_040 },
    ]);
  });

  it("reports contiguous preparation stages, then the native turn start, with the run's trace", async () => {
    let nowMs = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.spyOn(diagnostics, "areDiagnosticsEnabledForProcess").mockReturnValue(true);
    const reported: Extract<diagnostics.DiagnosticEventPayload, { type: "context.stages" }>[] = [];
    const unsubscribe = diagnostics.onInternalDiagnosticEvent((event) => {
      if (event.type === "context.stages") {
        reported.push(event);
      }
    });
    // The command's attempt trace is not exported until the turn ends; the
    // harness run's span is the active scope while the run prepares.
    const commandTrace = diagnostics.createDiagnosticTraceContext();
    const runTrace = diagnostics.createChildDiagnosticTraceContext(commandTrace);
    const attemptParams = {
      runId: "run-1",
      sessionId: "session-1",
      sessionKey: "agent:main:test",
      diagnosticTrace: commandTrace,
    };
    const preparation = runWithDiagnosticTraceContext(runTrace, () =>
      createCodexAttemptPreparationTiming(attemptParams),
    );
    const durations = {
      connection: 40,
      runtime: 10,
      tools: 300,
      context: 20,
      prompt: 30,
      "runtime-start": 500,
      "thread-route": 60,
      "turn-request": 5,
    };
    for (const [stage, ms] of Object.entries(durations)) {
      await preparation.measure(stage, () => {
        nowMs += ms;
      });
    }
    nowMs += 2;
    preparation.ready();
    const startTurn = vi.fn(async () => {
      nowMs += 600;
      return "started";
    });
    const timedStart = runWithDiagnosticTraceContext(runTrace, () =>
      preparation.timeNativeTurnStart(startTurn),
    );
    await expect(timedStart()).resolves.toBe("started");
    const turnStartEndedAt = nowMs;
    // A retried turn start must not report a second time.
    await timedStart();
    await diagnostics.waitForDiagnosticEventsDrained();
    unsubscribe();

    expect(reported).toHaveLength(2);
    const [prepared, turnStart] = reported;
    expect(prepared?.stages.map((stage) => stage.name)).toEqual([
      ...Object.keys(durations),
      "native-turn-handoff",
    ]);
    // Contiguous: each stage starts where the previous one ended, no gap.
    const spans = prepared?.stages ?? [];
    expect(spans[0]?.startedAt).toBe(1_000);
    for (let index = 1; index < spans.length; index += 1) {
      expect(spans[index]?.startedAt).toBe(spans[index - 1]?.endedAt);
    }
    expect(spans.at(-1)?.endedAt).toBe(1_000 + 40 + 10 + 300 + 20 + 30 + 500 + 60 + 5 + 2);
    expect(turnStart?.stages).toEqual([
      { name: "native-turn-start", startedAt: spans.at(-1)?.endedAt, endedAt: turnStartEndedAt },
    ]);
    for (const event of reported) {
      expect(event.runId).toBe("run-1");
      expect(event.trace?.traceId).toBe(runTrace.traceId);
      expect(event.trace?.parentSpanId).toBe(runTrace.spanId);
      for (const stage of event.stages) {
        expect(stage.name).toMatch(/^[a-z0-9][a-z0-9-]{0,47}$/u);
      }
    }
  });

  it("reports context steps nested inside the whole context stage", async () => {
    let nowMs = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.spyOn(diagnostics, "areDiagnosticsEnabledForProcess").mockReturnValue(true);
    const reported: Extract<diagnostics.DiagnosticEventPayload, { type: "context.stages" }>[] = [];
    const unsubscribe = diagnostics.onInternalDiagnosticEvent((event) => {
      if (event.type === "context.stages") {
        reported.push(event);
      }
    });
    const runTrace = diagnostics.createDiagnosticTraceContext();
    const preparation = runWithDiagnosticTraceContext(runTrace, () =>
      createCodexAttemptPreparationTiming({ runId: "run-1", sessionId: "session-1" }),
    );
    await preparation.measure("tools", () => {
      nowMs += 10;
    });
    await preparation.measure("context", async () => {
      nowMs += 1;
      await preparation.measureStep("context-history", async () => {
        nowMs += 200;
      });
      await preparation.measureStep("context-workspace", async () => {
        nowMs += 300;
      });
      nowMs += 4;
    });
    preparation.ready();
    await diagnostics.waitForDiagnosticEventsDrained();
    unsubscribe();

    const stages = reported[0]?.stages ?? [];
    expect(stages.map((stage) => [stage.name, stage.startedAt, stage.endedAt])).toEqual([
      ["tools", 1_000, 1_010],
      ["context-history", 1_011, 1_211],
      ["context-workspace", 1_211, 1_511],
      ["context", 1_010, 1_515],
      ["native-turn-handoff", 1_515, 1_515],
    ]);
  });
});
