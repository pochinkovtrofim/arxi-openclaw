import { assertOutboundHandoffCurrent } from "./deliver-handoff.js";
import { OutboundDeliveryDeferredError, OutboundDeliveryError } from "./deliver-types.js";

type DeferredDeliveryOwner = { defer(retryAtMs: number): Promise<void> };

// Owner projection preserves OutboundDeliveryError instances. Only the executor
// can certify that an admitted adapter deferred before any part was dispatched.
export class RecoveryDeliveryDeferral extends OutboundDeliveryError {
  readonly retryAtMs: number;

  constructor(deferral: OutboundDeliveryDeferredError) {
    super(deferral.message, { cause: deferral, stage: "queue" });
    this.retryAtMs = deferral.retryAtMs;
  }
}

export async function settlePreDispatchDeliveryError(params: {
  error: unknown;
  platformQueueId?: string;
  queueOwner?: DeferredDeliveryOwner;
  platformSendStarted: boolean;
  deliveredResultCount: number;
  dispatchedPayloadCount: number;
  queuedPostSendState?: unknown;
  assertDirectAdapterHandoff?: () => void;
}): Promise<
  | { accepted: true }
  | { accepted: false; propagate: true; error: OutboundDeliveryDeferredError }
  | { accepted: false; propagate: false; error: unknown }
> {
  let error = params.error;
  const hasSendEvidence =
    params.deliveredResultCount > 0 ||
    params.dispatchedPayloadCount > 0 ||
    params.queuedPostSendState !== undefined;
  if (error instanceof OutboundDeliveryDeferredError) {
    if (!hasSendEvidence && params.platformQueueId && params.queueOwner) {
      await params.queueOwner.defer(error.retryAtMs);
      return { accepted: true };
    }
    if (!hasSendEvidence && params.platformQueueId) {
      return { accepted: false, propagate: true, error };
    }
    if (!hasSendEvidence) {
      error = new Error(
        `Not sent: this message is held until ${new Date(error.retryAtMs).toISOString()} and was not queued, so it will not be sent later on its own. ` +
          "Include it in this run's reply instead. Only if this run delivers no reply, send it again after that time.",
        { cause: error },
      );
    } else {
      error = new Error("Adapter deferred a delivery after platform dispatch began", {
        cause: error,
      });
    }
  }
  if (
    !params.platformSendStarted &&
    params.deliveredResultCount === 0 &&
    params.queuedPostSendState === undefined &&
    !(error instanceof OutboundDeliveryError && error.sentBeforeError)
  ) {
    // Initial handler/bootstrap failures precede every adapter handoff.
    try {
      assertOutboundHandoffCurrent(params.assertDirectAdapterHandoff);
    } catch (rejection) {
      error = rejection;
    }
  }
  return { accepted: false, propagate: false, error };
}
