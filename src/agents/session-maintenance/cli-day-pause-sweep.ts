import type { GatewayContextResolver } from "../../gateway/server-methods/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { tryBeginGatewayIndependentRootWorkAdmission } from "../../process/gateway-work-admission.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { mayHaveDueCliDayPause, readCliDayPauses } from "./cli-day-pause-store.js";

const log = createSubsystemLogger("agents/cli-day-pause");

// The Gateway checks once a minute; a longer gap means the VM slept.
const MAX_CHECK_GAP_MS = 2 * 60_000;

/**
 * The Gateway's minute check: condenses the pauses that have come due by the wall clock, also
 * those another process began. A check that follows a gap of its own does nothing: the VM has
 * just woken, often for a message, and the summary would only be stopped by it.
 */
export function createCliDayPauseSweep(
  resolveGatewayContext: GatewayContextResolver | undefined,
): () => void {
  const running = new Set<string>();
  let lastCheckMs: number | undefined;
  const condenseNextDue = async (nowMs: number) => {
    // One start a check: each summary first reads a whole conversation into memory.
    const due = [...(await readCliDayPauses())].find(
      ([sessionKey, pause]) => pause.dueAtMs <= nowMs && !running.has(sessionKey),
    );
    if (!due) {
      return;
    }
    const [sessionKey, pause] = due;
    running.add(sessionKey);
    try {
      const { condenseCliDayPause } = await import("./cli-day-pause-condense.js");
      await condenseCliDayPause(sessionKey, pause, resolveGatewayContext);
    } finally {
      running.delete(sessionKey);
    }
  };
  return () => {
    const nowMs = Date.now();
    const awake = lastCheckMs !== undefined && nowMs - lastCheckMs < MAX_CHECK_GAP_MS;
    lastCheckMs = nowMs;
    if (!awake || !mayHaveDueCliDayPause(nowMs)) {
      return;
    }
    // Refused while the Gateway starts, moves or closes; the next check asks again.
    const admission = tryBeginGatewayIndependentRootWorkAdmission("cli-day-memory");
    if (!admission) {
      return;
    }
    // Detached: the next check must not wait for a summary of several minutes.
    void runInDetachedAsyncContext(() => admission.run(() => condenseNextDue(nowMs)))
      .catch((error: unknown) => {
        log.warn(`cli day pause check failed: ${formatErrorMessage(error)}`);
      })
      .finally(() => admission.release());
  };
}
