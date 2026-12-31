import { readFileSync } from "node:fs";
import path from "node:path";
import { isMainThread, threadId } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import { RUN_ADMISSION_STEPS } from "../../../infra/diagnostic-events.js";
import { createDiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import {
  createRunPrepStageReporter as createFirstModelRequestStageReporter,
  placeStageTimings,
} from "../../../infra/run-prep-stages.js";
import { createStageTimingTracker } from "../../../shared/stage-timing.js";
import {
  createEmbeddedRunStageSummaryEmitter,
  EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE,
  logEmbeddedRunStageSummary,
  startupStageMoments,
} from "./attempt-stage-timing.js";

const emitted = vi.hoisted(() => ({ events: [] as unknown[] }));
vi.mock("../../../infra/diagnostic-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/diagnostic-events.js")>()),
  emitTrustedDiagnosticEvent: (event: unknown) => emitted.events.push(event),
}));

function timedStages(stages: readonly (readonly [string, number])[], start: number, end: number) {
  let clock = start;
  const tracker = createStageTimingTracker(() => clock);
  for (const [name, time] of stages) {
    clock = time;
    tracker.mark(name);
  }
  clock = end;
  return tracker.snapshot();
}
const createLog = (trace = false) => ({ isEnabled: () => trace, warn: vi.fn(), trace: vi.fn() });

it.each([
  [9_999, 4_999, false, undefined],
  [10_000, 0, true, undefined],
  [10, 5_000, true, undefined],
  [2_000, 10, true, { totalThresholdMs: 2_000, stageThresholdMs: 1_000 }],
] as const)(
  "warns for slow summaries (total=%s, stage=%s)",
  (totalMs, durationMs, warn, thresholds) => {
    const log = createLog();
    logEmbeddedRunStageSummary(
      { totalMs, stages: [{ name: "auth", durationMs, elapsedMs: durationMs }] },
      log,
      () => "startup",
      thresholds,
    );
    expect(log.warn).toHaveBeenCalledTimes(warn ? 1 : 0);
    expect(log.trace).not.toHaveBeenCalled();
  },
);

it.each([
  [
    "orchestration",
    10,
    36,
    [
      ["workspace", 12],
      ["harness-selection", 17],
      ["prepared-runtime", 28],
      ["runtime-context", 31],
      ["runtime-plugins", 31],
    ],
    "totalMs=26 stages=workspace:2ms@2ms,harness-selection:5ms@7ms,prepared-runtime:11ms@18ms,runtime-context:3ms@21ms,runtime-plugins:0ms@21ms",
  ],
  [
    "first-attempt dispatch",
    0,
    91,
    [
      [EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE.workspace, 10],
      [EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE.prompt, 40],
      [EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE.runtimePlan, 90],
      [EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE.dispatch, 91],
    ],
    "totalMs=91 stages=attempt-workspace:10ms@10ms,attempt-prompt:30ms@40ms,attempt-runtime-plan:50ms@90ms,attempt-dispatch:1ms@91ms",
  ],
] as const)("keeps %s stages ordered and cumulative", (_name, start, end, stages, expected) => {
  const log = createLog(true);
  logEmbeddedRunStageSummary(timedStages(stages, start, end), log, () => "startup");
  expect(log.trace).toHaveBeenCalledExactlyOnceWith(
    `startup pid=${process.pid} threadId=${threadId} isMainThread=${isMainThread} ${expected}`,
  );
});

it("adds wait durations to the same line without using them to trigger warnings", () => {
  let clock = 0;
  const log = createLog();
  const tracker = createStageTimingTracker(() => clock);
  const emit = createEmbeddedRunStageSummaryEmitter({
    label: "prep stages",
    log,
    runId: "first-call",
    tracker,
    waits: new Map([
      ["system-prompt.transcript-inputs", 2_000],
      ["model-dispatch.context-accounting", 5_100],
    ]),
  });
  clock = 2_000;
  tracker.mark("system-prompt");
  emit("before-dispatch");
  expect(log.warn).not.toHaveBeenCalled();
  expect(log.trace).not.toHaveBeenCalled();

  clock = 8_000;
  tracker.mark("model-dispatch");
  emit("model-dispatch");
  expect(log.warn).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(
      "totalMs=8000 stages=system-prompt:2000ms@2000ms,model-dispatch:6000ms@8000ms waits=system-prompt.transcript-inputs:2000ms,model-dispatch.context-accounting:5100ms",
    ),
  );
});

describe("embedded run stage placement", () => {
  it("places checkpoints and nested spans on the wall clock", () => {
    let clock = 1_000;
    const tracker = createStageTimingTracker(() => clock);
    clock = 1_040;
    tracker.mark("skills");
    tracker.measureSync("bundle-tools", () => {
      clock = 1_100;
    });
    clock = 1_130;
    tracker.mark("tool-preparation");

    expect(placeStageTimings(tracker.snapshot(), clock)).toEqual([
      { name: "skills", startedAt: 1_000, endedAt: 1_040 },
      { name: "bundle-tools", startedAt: 1_040, endedAt: 1_100 },
      { name: "tool-preparation", startedAt: 1_040, endedAt: 1_130 },
    ]);
  });

  it("reports the stages once, at the primary model request, ending with that request", () => {
    // Later requests of the same run (tool rounds) would only stretch the last stage.
    emitted.events.length = 0;
    let clock = 5_000;
    const tracker = createStageTimingTracker(() => clock);
    clock = 5_200;
    tracker.mark("prompt-assembly");
    clock = 5_900;
    const runTrace = createDiagnosticTraceContext();
    const report = createFirstModelRequestStageReporter({
      tracker,
      runId: "run-1",
      sessionKey: "agent:main:main",
      runTrace,
      now: () => clock,
    });

    report();
    clock = 9_000;
    report();

    expect(emitted.events).toHaveLength(1);
    expect(emitted.events[0]).toMatchObject({
      type: "context.stages",
      runId: "run-1",
      sessionKey: "agent:main:main",
      stages: [
        { name: "prompt-assembly", startedAt: 5_000, endedAt: 5_200 },
        { name: "model-request", startedAt: 5_200, endedAt: 5_900 },
      ],
      trace: { traceId: runTrace.traceId, parentSpanId: runTrace.spanId },
    });
  });
});

describe("startup checkpoints as run_admission steps", () => {
  it("places each closed checkpoint on the wall clock and leaves measured spans out", () => {
    let clock = 0;
    const tracker = createStageTimingTracker(() => clock);
    clock = 30;
    tracker.mark("workspace");
    clock = 50;
    tracker.mark("harness-selection");
    clock = 90;
    void tracker.measureSync("bundle-tools", () => {});
    tracker.mark("prepared-runtime");
    clock = 100;
    // Wall clock 1_100 at snapshot: the tracker began at 1_000.
    expect(startupStageMoments(tracker, 1_100)).toEqual([
      { step: "session_admission", at: 1_000 },
      { step: "workspace", at: 1_030 },
      { step: "harness_selection", at: 1_050 },
      { step: "prepared_runtime", at: 1_090 },
    ]);
  });

  // A checkpoint outside the closed step list would silently fold into the next step,
  // so every name the embedded startup marks must have its step.
  it("has a step for every startup checkpoint the runner marks", () => {
    const root = path.resolve(import.meta.dirname, "../../../..");
    const sources = [
      "src/agents/embedded-agent-runner/run-orchestrator.ts",
      "src/agents/embedded-agent-runner/run-loop.ts",
      "src/agents/embedded-agent-runner/run/runtime-preparation.ts",
    ].map((file) => readFileSync(path.join(root, file), "utf8"));
    const marked = sources.flatMap((source) =>
      [...source.matchAll(/(?:startupStages\.mark|markStartupStage)\("([a-z-]+)"\)/gu)].flatMap(
        (match) => match[1] ?? [],
      ),
    );
    expect(marked.length).toBeGreaterThan(5);
    const names = [...marked, ...Object.values(EMBEDDED_RUN_ATTEMPT_DISPATCH_STAGE)];
    for (const name of names) {
      expect(RUN_ADMISSION_STEPS).toContain(name.replaceAll("-", "_"));
    }
  });
});
