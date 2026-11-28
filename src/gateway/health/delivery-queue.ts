import {
  countChannelIngressQueueHealth,
  type ChannelIngressQueueHealth,
} from "../../channels/message/ingress-queue-health.js";
import {
  captureDeliveryQueueStateContext,
  countFailedDeliveryQueueEntries,
  inspectPendingDeliveryQueueDeferrals,
  type DeliveryQueueStateContext,
} from "../../infra/delivery-queue-sqlite.js";
import { isDiagnosticFlagEnabled } from "../../infra/diagnostic-flags.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "../../infra/outbound/delivery-queue-namespaces.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const healthLog = createSubsystemLogger("health");

function logQueueHealthReadFailure(message: string, error: unknown): void {
  if (isDiagnosticFlagEnabled("health")) {
    healthLog.info(message, { error: formatErrorMessage(error) });
  }
}

async function readQueueHealth<T>(
  message: string,
  read: () => T | Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    logQueueHealthReadFailure(message, error);
    return fallback;
  }
}

type DeliveryQueueHealthContext = { stateContext: DeliveryQueueStateContext } | { error: unknown };

export function captureDeliveryQueueHealthContext(): DeliveryQueueHealthContext {
  try {
    return { stateContext: captureDeliveryQueueStateContext() };
  } catch (error) {
    return { error };
  }
}

/** Builds redacted inbound pressure and dead-letter health for gateway snapshots. */
export async function buildDeliveryQueueHealthSummary(
  context: DeliveryQueueHealthContext = captureDeliveryQueueHealthContext(),
) {
  // Queue health reads are diagnostic; a storage failure must not take the
  // gateway health endpoint down with it.
  const stateContext = "stateContext" in context ? context.stateContext : undefined;
  const [failed, ingress] = await Promise.all([
    readQueueHealth(
      "outbound delivery queue health read failed",
      () => {
        if ("error" in context) {
          throw context.error;
        }
        return countFailedDeliveryQueueEntries(undefined, context.stateContext);
      },
      [],
    ),
    readQueueHealth<ChannelIngressQueueHealth>(
      "channel ingress queue health read failed",
      () => countChannelIngressQueueHealth(stateContext?.stateDir, stateContext?.workerContext),
      { failed: [], pressure: [] },
    ),
  ]);
  if (ingress.errors?.failed) {
    logQueueHealthReadFailure(
      "channel ingress failed queue health read failed",
      ingress.errors.failed,
    );
  }
  if (ingress.errors?.pressure) {
    logQueueHealthReadFailure(
      "channel ingress pressure health read failed",
      ingress.errors.pressure,
    );
  }
  const { failed: ingressFailed, pressure: ingressPressure } = ingress;
  const outbound = await (async () => {
    try {
      if ("error" in context) {
        throw context.error;
      }
      return {
        complete: true as const,
        ...(await inspectPendingDeliveryQueueDeferrals(
          OUTBOUND_DELIVERY_QUEUE_NAME,
          Date.now(),
          undefined,
          context.stateContext,
        )),
      };
    } catch (error) {
      logQueueHealthReadFailure("outbound delivery queue rollback inventory read failed", error);
      return { complete: false as const };
    }
  })();

  return {
    failed,
    outbound,
    ...(ingressFailed.length > 0 ? { ingressFailed } : {}),
    ...(ingressPressure.length > 0 ? { ingressPressure } : {}),
  };
}
