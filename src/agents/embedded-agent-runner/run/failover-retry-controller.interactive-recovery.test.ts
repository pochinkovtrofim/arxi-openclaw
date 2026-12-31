import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRetryController } from "./failover-retry-controller.test-support.js";

async function settleWithFakeTimers<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  let result!: T;
  let rejection: unknown;
  let rejected = false;
  void promise.then(
    (value) => {
      settled = true;
      result = value;
    },
    (error) => {
      settled = true;
      rejected = true;
      rejection = error;
    },
  );
  for (let step = 0; step < 32 && !settled; step += 1) {
    await Promise.resolve();
    if (settled) {
      break;
    }
    await vi.advanceTimersToNextTimerAsync();
  }
  if (!settled) {
    throw new Error("Promise did not settle under fake timers");
  }
  if (rejected) {
    throw rejection;
  }
  return result;
}

describe("interactive pre-delivery 529/5xx extended retry ladder", () => {
  beforeEach(() => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function drainRetriesUntilExtended(params: {
    reason: "overloaded" | "server_error" | "rate_limit";
    preDeliveryInteractive?: boolean;
    fallbackConfigured?: boolean;
    isFinalFallbackAttempt?: boolean;
    providerRetryMaxRetries?: number;
  }) {
    vi.useFakeTimers();
    const controller = createRetryController({
      fallbackConfigured: params.fallbackConfigured ?? false,
      runParams: {
        isFinalFallbackAttempt: params.isFinalFallbackAttempt,
      },
      runtime: {
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
      },
    });
    if (params.providerRetryMaxRetries !== undefined) {
      controller.observeAttempt({
        providerRetryMaxRetries: params.providerRetryMaxRetries,
        providerRequestTimeoutExplicit: false,
        hasSuccessfulModelResponse: false,
      });
    }

    const delays: number[] = [];
    let keepGoing = true;
    while (keepGoing && delays.length < 15) {
      const promise = controller.maybeRetryTransient({
        reason: params.reason,
        preDeliveryInteractive: params.preDeliveryInteractive,
        failoverEligible: true,
        onRetry: ({ delayMs }) => {
          delays.push(delayMs);
        },
      });
      keepGoing = await settleWithFakeTimers(promise);
    }
    return { controller, delays, keepGoing };
  }

  it.each(["overloaded", "server_error"] as const)(
    "runs [15000, 30000, 60000] extended retries after normal %s exhaustion when preDeliveryInteractive=true and no fallback exists",
    async (reason) => {
      const { delays, keepGoing } = await drainRetriesUntilExtended({
        reason,
        preDeliveryInteractive: true,
        fallbackConfigured: false,
        providerRetryMaxRetries: 1,
      });

      expect(keepGoing).toBe(false);
      // 1 normal transient retry, followed by 3 extended interactive retries [15s, 30s, 60s].
      expect(delays.slice(-3)).toEqual([15_000, 30_000, 60_000]);
      expect(delays).toHaveLength(4);
    },
  );

  it.each([
    { provider: "openrouter", apiKey: "arxi-host-openrouter-v1", elapsed: 160_000, again: false },
    { provider: "openrouter", apiKey: "arxi-host-openrouter-v1", elapsed: 1_000, again: true },
    { provider: "openrouter", apiKey: "personal", elapsed: 160_000, again: true },
    { provider: "other", apiKey: "arxi-host-openrouter-v1", elapsed: 160_000, again: true },
  ])(
    "counts stalled attempts against the outage window only for Ro ($provider, $apiKey, $elapsed)",
    async ({ provider, apiKey, elapsed, again }) => {
      vi.useFakeTimers();
      const controller = createRetryController({
        runtime: {
          provider,
          getApiKeyInfo: () => ({ apiKey, mode: "api-key", source: "fixture" }),
        },
      });
      const timeOut = () => {
        controller.observeAttempt({
          providerRetryMaxRetries: undefined,
          providerRequestTimeoutExplicit: false,
          hasSuccessfulModelResponse: false,
        });
        return settleWithFakeTimers(
          controller.maybeRetryTransient({ reason: "timeout", code: "504" }),
        );
      };
      expect(await timeOut()).toBe(true);
      vi.advanceTimersByTime(elapsed);
      expect(await timeOut()).toBe(again);
    },
  );

  it("activates the 15s/30s/60s ladder when the 90s unstated outage window elapses", async () => {
    vi.useFakeTimers();
    const controller = createRetryController({
      fallbackConfigured: false,
      runtime: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
    });
    const delays: number[] = [];

    // First retry opens the 90s outage window cleanly.
    const first = controller.maybeRetryTransient({
      reason: "overloaded",
      preDeliveryInteractive: true,
      failoverEligible: true,
      onRetry: ({ delayMs }) => {
        delays.push(delayMs);
      },
    });
    // Only the wait itself counts against the outage window. Time spent executing a
    // resumed attempt is excluded when no fallback exists.
    expect(delays).toHaveLength(1);
    vi.advanceTimersByTime(95_000);
    expect(await settleWithFakeTimers(first)).toBe(true);

    for (let i = 0; i < 3; i += 1) {
      const p = controller.maybeRetryTransient({
        reason: "overloaded",
        preDeliveryInteractive: true,
        failoverEligible: true,
        onRetry: ({ delayMs }) => {
          delays.push(delayMs);
        },
      });
      expect(await settleWithFakeTimers(p)).toBe(true);
    }

    // Caps at 3 extended retries.
    expect(
      await settleWithFakeTimers(
        controller.maybeRetryTransient({
          reason: "overloaded",
          preDeliveryInteractive: true,
          failoverEligible: true,
        }),
      ),
    ).toBe(false);
    expect(delays.slice(-3)).toEqual([15_000, 30_000, 60_000]);
  });

  it("does not extend when preDeliveryInteractive is omitted/false, for rate_limit, or when fallback is available", async () => {
    const nonInteractive = await drainRetriesUntilExtended({
      reason: "overloaded",
      preDeliveryInteractive: false,
      fallbackConfigured: false,
      providerRetryMaxRetries: 1,
    });
    expect(nonInteractive.delays).toHaveLength(1);

    const rateLimited = await drainRetriesUntilExtended({
      reason: "rate_limit",
      preDeliveryInteractive: true,
      fallbackConfigured: false,
      providerRetryMaxRetries: 1,
    });
    expect(rateLimited.delays).toHaveLength(1);

    const withFallback = await drainRetriesUntilExtended({
      reason: "overloaded",
      preDeliveryInteractive: true,
      fallbackConfigured: true,
      providerRetryMaxRetries: 1,
    });
    expect(withFallback.delays).toHaveLength(1);

    const onFinalFallback = await drainRetriesUntilExtended({
      reason: "overloaded",
      preDeliveryInteractive: true,
      fallbackConfigured: true,
      isFinalFallbackAttempt: true,
      providerRetryMaxRetries: 1,
    });
    expect(onFinalFallback.delays).toEqual([expect.any(Number), 15_000, 30_000, 60_000]);
  });

  it("aborts immediately during an extended retry wait", async () => {
    vi.useFakeTimers();
    const abortController = new AbortController();
    const controller = createRetryController({
      fallbackConfigured: false,
      runParams: { abortSignal: abortController.signal },
      runtime: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
    });
    controller.observeAttempt({
      providerRetryMaxRetries: 1,
      providerRequestTimeoutExplicit: false,
      hasSuccessfulModelResponse: false,
    });

    const first = controller.maybeRetryTransient({
      reason: "overloaded",
      preDeliveryInteractive: true,
    });
    expect(await settleWithFakeTimers(first)).toBe(true);

    let extendedStarted = false;
    const extended = controller.maybeRetryTransient({
      reason: "overloaded",
      preDeliveryInteractive: true,
      onRetry: ({ delayMs }) => {
        extendedStarted = delayMs === 15_000;
      },
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(extendedStarted).toBe(true);

    abortController.abort(new Error("user interrupted"));
    await expect(extended).rejects.toThrow("user interrupted");
  });
});
