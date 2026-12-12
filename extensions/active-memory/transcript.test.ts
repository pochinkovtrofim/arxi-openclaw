import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { readDelta } = vi.hoisted(() => ({ readDelta: vi.fn() }));
vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/session-transcript-runtime")>()),
  readSessionTranscriptRawDelta: readDelta,
}));

import { watchTerminalMemorySearchResult } from "./transcript-watch.js";
import { streamActiveMemoryTranscriptRecords } from "./transcript.js";
import { TERMINAL_MEMORY_SEARCH_POLL_INTERVAL_MS } from "./types.js";

const TEST_SOURCE = {
  agentId: "main",
  sessionId: "synthetic",
  sessionKey: "agent:main:synthetic",
} as const;

function makeToolResultEvent(params: {
  toolName: string;
  details?: Record<string, unknown>;
  isError?: boolean;
}) {
  return {
    event: {
      message: {
        role: "toolResult",
        toolName: params.toolName,
        isError: params.isError ?? false,
        details: params.details,
      },
    },
  };
}

describe("active-memory transcript consumers", () => {
  beforeEach(() => {
    readDelta.mockReset();
    readDelta.mockResolvedValue({
      kind: "page",
      cursor: "c1",
      hasMore: false,
      serializedBytes: 64,
      events: [{ event: { role: "assistant" } }, { event: { role: "toolResult" } }],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("propagates consumer failures instead of reporting a complete scan", async () => {
    const failure = new Error("consumer failed");
    const onRecord = vi.fn(() => {
      throw failure;
    });
    await expect(
      streamActiveMemoryTranscriptRecords({
        source: TEST_SOURCE,
        onRecord,
      }),
    ).rejects.toBe(failure);
    expect(onRecord).toHaveBeenCalledTimes(1);
  });

  it("stops when its consumer has found the requested record", async () => {
    const onRecord = vi.fn(() => true);
    const outcome = await streamActiveMemoryTranscriptRecords({
      source: TEST_SOURCE,
      onRecord,
    });
    expect(onRecord).toHaveBeenCalledExactlyOnceWith({ role: "assistant" });
    expect(outcome).toEqual({
      kind: "page",
      cursor: "c1",
      hasMore: false,
      eventCount: 2,
      stoppedEarly: true,
    });
  });

  it("forwards cursor and returns page, reset, and missing outcomes", async () => {
    const onRecord = vi.fn(() => false);
    const pageOutcome = await streamActiveMemoryTranscriptRecords({
      source: TEST_SOURCE,
      cursor: "prev-cursor",
      onRecord,
    });
    expect(readDelta).toHaveBeenCalledWith(
      expect.objectContaining({
        ...TEST_SOURCE,
        cursor: "prev-cursor",
      }),
    );
    expect(pageOutcome).toEqual({
      kind: "page",
      cursor: "c1",
      hasMore: false,
      eventCount: 2,
      stoppedEarly: false,
    });

    readDelta.mockResolvedValueOnce({
      kind: "reset",
      cursor: "gen2:-1",
      reason: "generation_mismatch",
    });
    expect(
      await streamActiveMemoryTranscriptRecords({
        source: TEST_SOURCE,
        cursor: "c1",
        onRecord,
      }),
    ).toEqual({ kind: "reset", cursor: "gen2:-1" });

    readDelta.mockResolvedValueOnce({ kind: "missing" });
    expect(
      await streamActiveMemoryTranscriptRecords({
        source: TEST_SOURCE,
        onRecord,
      }),
    ).toEqual({ kind: "missing" });
  });

  it("folds incremental deltas across ticks and avoids re-reads on idle polls", async () => {
    vi.useFakeTimers();
    let yieldedEvents = 0;
    const pages = [
      {
        kind: "page",
        cursor: "c1",
        hasMore: false,
        serializedBytes: 100,
        events: [
          makeToolResultEvent({
            toolName: "memory_search",
            details: {
              unavailable: true,
              debug: { backend: "qmd" },
              error: "search backend down",
            },
          }),
        ],
      },
      { kind: "page", cursor: "c1", hasMore: false, serializedBytes: 0, events: [] },
      { kind: "page", cursor: "c1", hasMore: false, serializedBytes: 0, events: [] },
      {
        kind: "page",
        cursor: "c2",
        hasMore: false,
        serializedBytes: 80,
        events: [
          makeToolResultEvent({
            toolName: "memory_recall",
            details: { status: "unavailable" },
          }),
        ],
      },
    ];
    let callIndex = 0;
    readDelta.mockImplementation(async () => {
      const next = pages[Math.min(callIndex, pages.length - 1)];
      callIndex += 1;
      yieldedEvents += next.events.length;
      return next;
    });

    const controller = new AbortController();
    const watch = watchTerminalMemorySearchResult({
      getTranscriptSources: () => [{ ...TEST_SOURCE }],
      abortSignal: controller.signal,
      toolsAllow: ["memory_search", "memory_recall", "memory_get"],
    });

    // Tick 1 (memory_search unavailable) + Ticks 2-3 (idle) + Tick 4 (memory_recall unavailable)
    await vi.advanceTimersByTimeAsync(TERMINAL_MEMORY_SEARCH_POLL_INTERVAL_MS * 3);
    const result = await watch.promise;

    expect(result).toEqual({
      status: "unavailable",
      hasUsableMemoryResult: false,
      searchDebug: {
        backend: "qmd",
        configuredMode: undefined,
        effectiveMode: undefined,
        fallback: undefined,
        searchMs: undefined,
        hits: undefined,
        warning: undefined,
        action: undefined,
        error: "search backend down",
      },
    });
    expect(readDelta.mock.calls.map((call) => call[0].cursor)).toEqual([
      undefined,
      "c1",
      "c1",
      "c1",
    ]);
    // Only the 2 new events were ever yielded across 4 poll ticks (0 on idle ticks).
    expect(yieldedEvents).toBe(2);
  });

  it("clears accumulated state and retries once on the current tick on transcript reset", async () => {
    vi.useFakeTimers();
    const responses = [
      // Tick 1: memory_search is unavailable and a usable memory_get result was recorded
      {
        kind: "page",
        cursor: "gen1:2",
        hasMore: false,
        serializedBytes: 120,
        events: [
          makeToolResultEvent({
            toolName: "memory_get",
            details: { text: "stale usable result" },
          }),
          makeToolResultEvent({
            toolName: "memory_search",
            details: {
              unavailable: true,
              debug: { backend: "stale-backend" },
              error: "stale error",
            },
          }),
        ],
      },
      // Tick 2 (call 1): transcript rotated -> reset
      {
        kind: "reset",
        cursor: "gen2:-1",
        reason: "generation_mismatch",
      },
      // Tick 2 (immediate retry): only memory_recall is unavailable in gen2
      {
        kind: "page",
        cursor: "gen2:0",
        hasMore: false,
        serializedBytes: 80,
        events: [
          makeToolResultEvent({
            toolName: "memory_recall",
            details: { unavailable: true },
          }),
        ],
      },
      // Tick 3: memory_search becomes unavailable in gen2
      {
        kind: "page",
        cursor: "gen2:1",
        hasMore: false,
        serializedBytes: 90,
        events: [
          makeToolResultEvent({
            toolName: "memory_search",
            details: {
              unavailable: true,
              debug: { backend: "fresh-backend" },
              error: "fresh error",
            },
          }),
        ],
      },
    ];
    let idx = 0;
    readDelta.mockImplementation(async () => responses[idx++]);

    const controller = new AbortController();
    const watch = watchTerminalMemorySearchResult({
      getTranscriptSources: () => [TEST_SOURCE],
      abortSignal: controller.signal,
      toolsAllow: ["memory_search", "memory_recall", "memory_get"],
    });
    let settled = false;
    void watch.promise.then(() => {
      settled = true;
    });

    // Tick 1 completes
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(readDelta).toHaveBeenCalledTimes(1);

    // Tick 2 sees reset + immediate retry on same tick; must NOT settle because memory_search was cleared
    await vi.advanceTimersByTimeAsync(TERMINAL_MEMORY_SEARCH_POLL_INTERVAL_MS);
    expect(settled).toBe(false);
    expect(readDelta).toHaveBeenCalledTimes(3);
    expect(readDelta.mock.calls.map((call) => call[0].cursor)).toEqual([
      undefined,
      "gen1:2",
      "gen2:-1",
    ]);

    // Tick 3 completes with fresh gen2 state
    await vi.advanceTimersByTimeAsync(TERMINAL_MEMORY_SEARCH_POLL_INTERVAL_MS);
    const result = await watch.promise;
    expect(result).toEqual({
      status: "unavailable",
      hasUsableMemoryResult: false,
      searchDebug: {
        backend: "fresh-backend",
        configuredMode: undefined,
        effectiveMode: undefined,
        fallback: undefined,
        searchMs: undefined,
        hits: undefined,
        warning: undefined,
        action: undefined,
        error: "fresh error",
      },
    });
  });

  it("drains multi-page deltas when hasMore is true and stops if aborted between pages", async () => {
    vi.useFakeTimers();
    readDelta
      .mockResolvedValueOnce({
        kind: "page",
        cursor: "p1",
        hasMore: true,
        serializedBytes: 100,
        events: [
          makeToolResultEvent({
            toolName: "memory_search",
            details: { unavailable: true },
          }),
        ],
      })
      .mockResolvedValueOnce({
        kind: "page",
        cursor: "p2",
        hasMore: false,
        serializedBytes: 100,
        events: [
          makeToolResultEvent({
            toolName: "memory_recall",
            details: { unavailable: true },
          }),
        ],
      });

    const controller = new AbortController();
    const watch = watchTerminalMemorySearchResult({
      getTranscriptSources: () => [TEST_SOURCE],
      abortSignal: controller.signal,
      toolsAllow: ["memory_search", "memory_recall"],
    });

    // Both pages drain within the first tick without needing timer advancement
    const result = await watch.promise;
    expect(result).toEqual({
      status: "unavailable",
      hasUsableMemoryResult: false,
      searchDebug: undefined,
    });
    expect(readDelta.mock.calls.map((call) => call[0].cursor)).toEqual([undefined, "p1"]);

    // Verify abort between pages prevents reading the next page
    readDelta.mockReset();
    const abortController = new AbortController();
    readDelta.mockImplementationOnce(async () => {
      abortController.abort();
      return {
        kind: "page",
        cursor: "p1",
        hasMore: true,
        serializedBytes: 100,
        events: [
          makeToolResultEvent({
            toolName: "memory_search",
            details: { unavailable: true },
          }),
        ],
      };
    });
    watchTerminalMemorySearchResult({
      getTranscriptSources: () => [TEST_SOURCE],
      abortSignal: abortController.signal,
      toolsAllow: ["memory_search", "memory_recall"],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(readDelta).toHaveBeenCalledTimes(1);
  });

  it("stops draining for the current tick when an oversized event returns hasMore with zero events", async () => {
    vi.useFakeTimers();
    readDelta.mockResolvedValue({
      kind: "page",
      cursor: "c0",
      hasMore: true,
      requiredBytes: 60_000_000,
      serializedBytes: 0,
      events: [],
    });

    const controller = new AbortController();
    const watch = watchTerminalMemorySearchResult({
      getTranscriptSources: () => [TEST_SOURCE],
      abortSignal: controller.signal,
      toolsAllow: ["memory_search"],
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(readDelta).toHaveBeenCalledTimes(1);
    expect(readDelta.mock.calls[0]?.[0].cursor).toBeUndefined();

    await vi.advanceTimersByTimeAsync(TERMINAL_MEMORY_SEARCH_POLL_INTERVAL_MS);
    expect(readDelta).toHaveBeenCalledTimes(2);
    expect(readDelta.mock.calls[1]?.[0].cursor).toBe("c0");

    watch.stop();
  });

  it("prunes cached cursor state for sources no longer returned by getTranscriptSources", async () => {
    vi.useFakeTimers();
    let activeSources: (typeof TEST_SOURCE)[] = [TEST_SOURCE];
    readDelta.mockResolvedValue({
      kind: "page",
      cursor: "c1",
      hasMore: false,
      serializedBytes: 64,
      events: [
        makeToolResultEvent({
          toolName: "memory_search",
          details: { unavailable: true },
        }),
      ],
    });

    const controller = new AbortController();
    const watch = watchTerminalMemorySearchResult({
      getTranscriptSources: () => activeSources,
      abortSignal: controller.signal,
      toolsAllow: ["memory_search", "memory_recall"],
    });

    // Tick 1: reads TEST_SOURCE without cursor and stores "c1"
    await vi.advanceTimersByTimeAsync(0);
    expect(readDelta).toHaveBeenCalledTimes(1);
    expect(readDelta.mock.calls[0]?.[0].cursor).toBeUndefined();

    // Tick 2: TEST_SOURCE removed -> pruned from watcher state
    activeSources = [];
    await vi.advanceTimersByTimeAsync(TERMINAL_MEMORY_SEARCH_POLL_INTERVAL_MS);
    expect(readDelta).toHaveBeenCalledTimes(1);

    // Tick 3: TEST_SOURCE returns -> starts fresh without stale cursor "c1"
    activeSources = [TEST_SOURCE];
    await vi.advanceTimersByTimeAsync(TERMINAL_MEMORY_SEARCH_POLL_INTERVAL_MS);
    expect(readDelta).toHaveBeenCalledTimes(2);
    expect(readDelta.mock.calls[1]?.[0].cursor).toBeUndefined();

    watch.stop();
  });
});
