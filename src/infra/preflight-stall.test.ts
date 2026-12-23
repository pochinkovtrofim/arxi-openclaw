import { performance as processPerformance } from "node:perf_hooks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createReplyPreflightStages } from "../auto-reply/reply/reply-preflight-stages.js";
import {
  runWithGatewayFrameReceipt,
  takeGatewayFrameReceipt,
} from "../gateway/server/ws-connection/frame-receipt.js";
import { REPLY_PREFLIGHT_STEP_PATTERN } from "./diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "./diagnostic-trace-context.js";
import { notePreflightMoment } from "./preflight-stall.js";
import { trackWorkerRequest } from "./worker-request-diagnostics.js";

const KEPT_STATE = Symbol.for("openclaw.preflightStall");
const host = vi.hoisted(() => ({ diskMs: 0, loopMs: 0 }));
const emitTrustedDiagnosticEvent = vi.hoisted(() => vi.fn());
vi.mock("./diagnostic-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./diagnostic-events.js")>()),
  emitTrustedDiagnosticEvent,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    statSync: (path: string, options: never) =>
      path === "/ro-state" ? { dev: (254n << 8n) | 16n } : fs.statSync(path, options),
    readFileSync: (path: string, options: never) =>
      path === "/proc/diskstats"
        ? ` 254       0 vda 9 0 9 9 9 0 9 9 0 777777 9\n 254      16 vdb 9 0 9 9 9 0 9 9 0 ${host.diskMs} 9\n`
        : fs.readFileSync(path, options),
  };
});

beforeEach(() => {
  Object.assign((globalThis as Record<symbol, unknown>)[KEPT_STATE] as object, {
    counters: [],
    databaseWork: [],
    stateDevice: undefined,
  });
  vi.stubEnv("OPENCLAW_STATE_DIR", "/ro-state");
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  vi.spyOn(processPerformance, "now").mockImplementation(() => performance.now());
  vi.spyOn(processPerformance, "eventLoopUtilization").mockImplementation(() => ({
    active: host.loopMs,
    idle: 0,
    utilization: 0,
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  emitTrustedDiagnosticEvent.mockClear();
});

/** A traced turn whose session write takes `ms`, with `during` happening inside it. */
function slowSessionWrite(ms: number, during: () => void): Array<[string, number]> {
  const receivedAt = Date.now();
  notePreflightMoment();
  runWithDiagnosticTraceContext(createDiagnosticTraceContext(), () => {
    const stages = createReplyPreflightStages({ startedAt: receivedAt });
    during();
    vi.setSystemTime(receivedAt + ms);
    notePreflightMoment();
    stages.markAt("gateway_session_write", receivedAt + ms);
    vi.advanceTimersByTime(200);
    stages.mark("gateway_rpc");
  });
  return emitTrustedDiagnosticEvent.mock.calls
    .map(([event]) => event)
    .filter((event) => event.type === "reply.preflight.stage")
    .map((event) => [event.stage, event.durationMs]);
}

it("names the database request that held a slow stage, and how long the disk was busy", () => {
  expect(
    slowSessionWrite(14_000, () => {
      const holder = trackWorkerRequest("sqlite_writer", "transcript-projection.sweep");
      const waiting = trackWorkerRequest("sqlite_writer", "session.entry.patch.commit");
      holder.started();
      vi.advanceTimersByTime(13_000);
      holder.completed();
      waiting.started();
      vi.advanceTimersByTime(600);
      waiting.completed();
      host.diskMs += 12_500;
    }),
  ).toEqual([
    ["gateway_session_write", 14_000],
    ["gateway_session_write.stall_db_transcript_projection_sweep", 13_000],
    ["gateway_session_write.stall_disk", 12_500],
    ["gateway_rpc", 200],
  ]);
});

it("names the request that held the database, not one that waited for it while running", () => {
  const now = performance.now();
  const stages = slowSessionWrite(14_000, () => {
    const holder = trackWorkerRequest("sqlite_writer", "transcript-projection.sweep");
    const waiting = trackWorkerRequest("sqlite_writer", "session.entry.patch.commit");
    holder.started();
    waiting.started();
    vi.advanceTimersByTime(13_000);
    Object.assign(holder.timing!, { executeStarted: now + 200, executeFinished: now + 13_000 });
    holder.completed();
    vi.advanceTimersByTime(600);
    Object.assign(waiting.timing!, { executeStarted: now, executeFinished: now + 13_600 });
    waiting.completed();
  });
  expect(stages[1]).toEqual(["gateway_session_write.stall_db_transcript_projection_sweep", 12_800]);
});

it("counts a write that waited inside its worker as the work it did itself", () => {
  const now = performance.now();
  const stages = slowSessionWrite(9_000, () => {
    const waiting = trackWorkerRequest("sqlite_writer", "session.entry.patch.commit");
    waiting.started();
    vi.advanceTimersByTime(8_500);
    Object.assign(waiting.timing!, { executeStarted: now + 8_400, executeFinished: now + 8_500 });
    waiting.completed();
  });
  expect(stages).toEqual([
    ["gateway_session_write", 9_000],
    ["gateway_rpc", 200],
  ]);
});

it("still knows a slow stage's start after many other requests to the Gateway", () => {
  const stages = slowSessionWrite(5_000, () => {
    for (let index = 0; index < 500; index += 1) {
      vi.advanceTimersByTime(9);
      runWithGatewayFrameReceipt(Date.now(), () => takeGatewayFrameReceipt("health"));
    }
    host.diskMs += 4_800;
  });
  expect(stages[1]).toEqual(["gateway_session_write.stall_disk", 4_800]);
});

it("names a busy main thread", () => {
  expect(
    slowSessionWrite(5_000, () => {
      host.loopMs += 4_800;
    }),
  ).toEqual([
    ["gateway_session_write", 5_000],
    ["gateway_session_write.stall_main_thread", 4_800],
    ["gateway_rpc", 200],
  ]);
});

it("does not name what took a small part of a slow stage", () => {
  expect(
    slowSessionWrite(40_000, () => {
      host.loopMs += 900;
      host.diskMs += 9_000;
    }),
  ).toEqual([
    ["gateway_session_write", 40_000],
    ["gateway_rpc", 200],
  ]);
});

it("says nothing about a stage that was not slow", () => {
  expect(
    slowSessionWrite(900, () => {
      host.loopMs += 800;
      host.diskMs += 800;
    }),
  ).toEqual([
    ["gateway_session_write", 900],
    ["gateway_rpc", 200],
  ]);
});

it("keeps step names inside the pattern the guest and the host accept", () => {
  const steps = slowSessionWrite(3_000, () => {
    const request = trackWorkerRequest("sqlite_writer", "session.archives.preparePublication");
    request.started();
    vi.advanceTimersByTime(2_900);
    request.completed();
  })
    .map(([stage]) => stage.split(".")[1])
    .filter((step) => step !== undefined);
  expect(steps).toEqual(["stall_db_session_archives_preparepublica"]);
  expect(steps.every((step) => REPLY_PREFLIGHT_STEP_PATTERN.test(step))).toBe(true);
});
