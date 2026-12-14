import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { compactionWatchdogs } from "../../context-engine/compaction-watchdog.js";
import type { CompactResult, ContextEngine } from "../../context-engine/types.js";
import { createAbortError, racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { runAbortableTimeout } from "../../node-host/with-timeout.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { monotonicDeadlineAfter, remainingMonotonicMs } from "../../shared/monotonic-time.js";

const EMBEDDED_COMPACTION_TIMEOUT_MS = 180_000;
// Progress resets keep a streaming request alive, so the whole operation also has a
// hard ceiling: a person waits for this turn, so a stream that only trickles must end.
// A delegated summary stops one window early, which leaves it two of the three windows
// and its own timeout outcome the last one.
const COMPACTION_CEILING_WINDOWS = 3;

export function resolveCompactionTimeoutMs(cfg?: OpenClawConfig): number {
  return (
    finiteSecondsToTimerSafeMilliseconds(cfg?.agents?.defaults?.compaction?.timeoutSeconds, {
      floorSeconds: true,
    }) ?? EMBEDDED_COMPACTION_TIMEOUT_MS
  );
}

export async function compactWithSafetyTimeout<T>(
  compact: (abortSignal: AbortSignal | undefined, resetTimeout: () => void) => Promise<T>,
  timeoutMs: number = EMBEDDED_COMPACTION_TIMEOUT_MS,
  opts?: {
    abortSignal?: AbortSignal;
    onCancel?: () => void;
    /** Monotonic ms ceiling; defaults to COMPACTION_CEILING_WINDOWS windows from now. */
    monotonicDeadline?: number;
    /**
     * Deprecated epoch ms ceiling kept for external SDK callers; prefer `monotonicDeadline`.
     */
    deadlineAt?: number;
  },
): Promise<T> {
  const maxDurationMs =
    opts?.monotonicDeadline !== undefined
      ? remainingMonotonicMs(opts.monotonicDeadline)
      : opts?.deadlineAt !== undefined
        ? Math.max(0, opts.deadlineAt - Date.now())
        : timeoutMs * COMPACTION_CEILING_WINDOWS;
  let canceled = false;
  const cancel = () => {
    if (canceled) {
      return;
    }
    canceled = true;
    try {
      opts?.onCancel?.();
    } catch {
      // Best-effort cancellation hook. Keep the timeout/abort path intact even
      // if the underlying compaction cancel operation throws.
    }
  };

  return await runAbortableTimeout(
    async (timeoutSignal, resetTimeout) => {
      const abortSignal = opts?.abortSignal;
      const composedAbortSignal =
        timeoutSignal && abortSignal
          ? AbortSignal.any([timeoutSignal, abortSignal])
          : (timeoutSignal ?? abortSignal);

      timeoutSignal?.addEventListener("abort", cancel, { once: true });

      try {
        return await racePromiseWithAbortSignal(
          () => trackAsyncWork(() => compact(composedAbortSignal, resetTimeout)),
          abortSignal,
          (signal) => {
            cancel();
            const reason = signal.reason;
            return reason instanceof Error
              ? reason
              : createAbortError("aborted", reason ? { cause: reason } : undefined);
          },
        );
      } finally {
        timeoutSignal?.removeEventListener("abort", cancel);
      }
    },
    timeoutMs,
    "Compaction",
    maxDurationMs,
  );
}

type ContextEngineCompactParams = Parameters<ContextEngine["compact"]>[0];

/**
 * Built-in delegation and engines declaring onProgress may refresh the host
 * window. Both share the composed cancellation signal and finite ceiling.
 */
export function compactContextEngineWithSafetyTimeout(
  contextEngine: Pick<ContextEngine, "compact" | "info">,
  params: ContextEngineCompactParams,
  timeoutMs: number = EMBEDDED_COMPACTION_TIMEOUT_MS,
  abortSignal?: AbortSignal,
): Promise<CompactResult> {
  const monotonicDeadline = monotonicDeadlineAfter(timeoutMs * COMPACTION_CEILING_WINDOWS);
  return compactWithSafetyTimeout(
    (compactionAbortSignal, resetTimeout) => {
      if (!compactionAbortSignal) {
        return contextEngine.compact(params);
      }
      compactionWatchdogs.set(compactionAbortSignal, {
        reset: resetTimeout,
        monotonicDeadline,
      });
      return contextEngine.compact({
        ...params,
        abortSignal: compactionAbortSignal,
        ...(contextEngine.info.acceptedHostParams?.includes("onProgress")
          ? { onProgress: resetTimeout }
          : {}),
      });
    },
    timeoutMs,
    abortSignal ? { abortSignal, monotonicDeadline } : { monotonicDeadline },
  );
}
