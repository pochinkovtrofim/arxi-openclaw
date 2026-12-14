import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { compactionWatchdogs } from "../context-engine/compaction-watchdog.js";
import type { CompactResult, ContextEngine } from "../context-engine/types.js";
import { monotonicDeadlineAfter } from "../shared/monotonic-time.js";
import {
  compactContextEngineWithSafetyTimeout as compactEngine,
  compactWithSafetyTimeout,
  resolveCompactionTimeoutMs,
} from "./embedded-agent-runner/compaction-safety-timeout.js";

type CompactFn = ContextEngine["compact"];
const baseParams = { sessionId: "session-1", sessionKey: "agent:main:session-1" };
const result: CompactResult = { ok: true, compacted: true };
function startCompaction(acceptedHostParams?: string[], abortSignal?: AbortSignal) {
  const completion = createDeferred<CompactResult>();
  const compact = vi.fn<CompactFn>(() => completion.promise);
  const engine = {
    compact,
    info: { id: "test", name: "Test", ownsCompaction: false, acceptedHostParams },
  };
  const pending = compactEngine(engine, baseParams, 30, abortSignal);
  return { completion, compact, pending, params: () => compact.mock.calls[0]?.[0] };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  const timers = vi.getTimerCount();
  vi.clearAllTimers();
  vi.useRealTimers();
  expect(timers).toBe(0);
});

it.each([true, false, undefined])("keeps progress opt-in (capability=%s)", async (reporting) => {
  const acceptedHostParams = reporting === undefined ? undefined : reporting ? ["onProgress"] : [];
  const { compact, completion, pending, params } = startCompaction(acceptedHostParams);
  const signal = params()?.abortSignal;
  expect(compact).toHaveBeenCalledOnce();
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(signal?.aborted).toBe(false);
  if (reporting) {
    expect(params()?.onProgress).toBeTypeOf("function");
  } else {
    expect(params()).not.toHaveProperty("onProgress");
  }
  const assertion = reporting
    ? expect(pending).resolves.toBe(result)
    : expect(pending).rejects.toThrow("Compaction timed out");

  for (let tick = 0; tick < 2; tick++) {
    await vi.advanceTimersByTimeAsync(20);
    params()?.onProgress?.();
  }
  await vi.advanceTimersByTimeAsync(20);
  completion.resolve(result);
  await assertion;
  expect(signal?.aborted).toBe(!reporting);
  if (!reporting) {
    expect(signal?.reason).toEqual(new Error("Compaction timed out"));
  }
});

it("bounds reporting plugins at three windows overall", async () => {
  const { pending, params } = startCompaction(["onProgress"]);
  const signal = params()?.abortSignal;
  const assertion = expect(pending).rejects.toThrow("Compaction timed out");
  for (let elapsed = 0; elapsed < 80; elapsed += 20) {
    await vi.advanceTimersByTimeAsync(20);
    params()?.onProgress?.();
  }
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(10);
  await assertion;
  expect(signal?.aborted).toBe(true);
  params()?.onProgress?.();
});

it("enforces a caller-supplied deadlineAt below the window", async () => {
  let signal: AbortSignal | undefined;
  const pending = compactWithSafetyTimeout(
    (abortSignal) => {
      signal = abortSignal;
      return new Promise<never>(() => {});
    },
    30,
    { monotonicDeadline: monotonicDeadlineAfter(20) },
  );
  const assertion = expect(pending).rejects.toThrow("Compaction timed out");
  await vi.advanceTimersByTimeAsync(20);
  expect(signal?.aborted).toBe(true);
  await assertion;
});

it("keeps legacy epoch deadlineAt backward-compatible for external SDK callers", async () => {
  let signal: AbortSignal | undefined;
  const pending = compactWithSafetyTimeout(
    (abortSignal) => {
      signal = abortSignal;
      return new Promise<never>(() => {});
    },
    30,
    { deadlineAt: Date.now() + 20 },
  );
  const assertion = expect(pending).rejects.toThrow("Compaction timed out");
  await vi.advanceTimersByTimeAsync(20);
  expect(signal?.aborted).toBe(true);
  await assertion;
});

it.each([
  { jump: "forward", wallClockJumpMs: 3_600_000 },
  { jump: "back", wallClockJumpMs: -3_600_000 },
])("keeps a delegated summary's budget when the wall clock jumps $jump", async (testCase) => {
  const { completion, pending, params } = startCompaction();
  const hostSignal = params()?.abortSignal;
  const watchdog = hostSignal && compactionWatchdogs.get(hostSignal);
  if (!watchdog) {
    throw new Error("host watchdog was not shared");
  }
  vi.setSystemTime(Date.now() + testCase.wallClockJumpMs);

  let summarySignal: AbortSignal | undefined;
  let refreshSummary = () => {};
  const summary = compactWithSafetyTimeout(
    (abortSignal, resetTimeout) => {
      summarySignal = abortSignal;
      refreshSummary = resetTimeout;
      return new Promise<never>(() => {});
    },
    30,
    { monotonicDeadline: watchdog.monotonicDeadline - 30 },
  );
  const assertion = expect(summary).rejects.toThrow("Compaction timed out");
  // Two of the host's three windows belong to the summary, whatever the clock says.
  for (let elapsed = 0; elapsed < 50; elapsed += 25) {
    await vi.advanceTimersByTimeAsync(25);
    watchdog.reset();
    refreshSummary();
  }
  expect(summarySignal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(10);
  await assertion;
  expect(hostSignal?.aborted).toBe(false);
  completion.resolve(result);
  await expect(pending).resolves.toBe(result);
});

it("retains the default timeout when cancellation cleanup throws", async () => {
  const onCancel = vi.fn(() => {
    throw new Error("abortCompaction failed");
  });
  const pending = compactWithSafetyTimeout(() => new Promise<never>(() => {}), undefined, {
    onCancel,
  });
  const assertion = expect(pending).rejects.toThrow("Compaction timed out");
  await vi.advanceTimersByTimeAsync(180_000);
  await assertion;
  expect(onCancel).toHaveBeenCalledOnce();
});

it.each([
  [undefined, 180_000],
  [1800.7, 1_800_000],
])("resolves configured timeout seconds %s", (seconds, expected) => {
  const config =
    seconds === undefined
      ? undefined
      : { agents: { defaults: { compaction: { timeoutSeconds: seconds } } } };
  expect(resolveCompactionTimeoutMs(config)).toBe(expected);
});

it("does not start an engine after caller cancellation", async () => {
  const controller = new AbortController();
  const reason = new Error("run aborted before compaction");
  controller.abort(reason);
  const { compact, pending } = startCompaction(undefined, controller.signal);
  await expect(pending).rejects.toBe(reason);
  expect(compact).not.toHaveBeenCalled();
});

it("threads caller cancellation into the plugin compactor", async () => {
  const controller = new AbortController();
  const reason = new Error("run aborted");
  const { compact, pending, params } = startCompaction(undefined, controller.signal);
  const signal = params()?.abortSignal;
  const assertion = expect(pending).rejects.toBe(reason);
  expect(compact).toHaveBeenCalledOnce();
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(signal?.aborted).toBe(false);
  controller.abort(reason);
  await assertion;
  expect(signal?.aborted).toBe(true);
  expect(signal?.reason).toBe(reason);
});
