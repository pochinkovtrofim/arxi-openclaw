// Gateway RPC handlers for cooperative, host-neutral process suspension.
import {
  clampTimerTimeoutMs,
  parseStrictPositiveInteger,
} from "@openclaw/normalization-core/number-coercion";
import {
  ErrorCodes,
  errorShape,
  validateGatewaySuspendPrepareParams,
  validateGatewaySuspendResumeParams,
  validateGatewaySuspendStatusParams,
  validateGatewaySuspendHandoffParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { retireProviderTransportConnections } from "../../agents/provider-transport-dispatcher-pool.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CronSuspendWakeSnapshot } from "../../cron/service-contract.js";
import { inspectPendingDeliveryQueueDeferrals } from "../../infra/delivery-queue-sqlite.js";
import {
  requestGatewaySuspendHandoff,
  getGatewaySuspendStatus,
  prepareGatewaySuspend,
  resumeGatewaySuspend,
} from "../../infra/gateway-suspend-coordinator.js";
import { renewGlobalUndiciDispatcherConnections } from "../../infra/net/undici-global-dispatcher.js";
import { getNextDeferredOutboundDeliveryAtMs } from "../../infra/outbound/delivery-queue-deferred-wake.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "../../infra/outbound/delivery-queue-namespaces.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { suspendMemorySearchManagersCore } from "../../plugins/memory-runtime.js";
import { getGatewayShutdownCleanupSignal } from "../../process/gateway-work-admission.js";
import { warmSessionState } from "../../sessions/session-state-events.js";
import { closeIdleOpenClawAgentDatabases } from "../../state/openclaw-agent-db-lifecycle.js";
import { closeIdleOpenClawAgentDatabaseExecutions } from "../../state/openclaw-agent-execution.js";
import { getGatewayProcessInstanceId } from "../process-instance.js";
import { createGatewayServerActiveWorkInspectors } from "../server-active-work.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestContext } from "./shared-types.js";
import type { GatewayClient, GatewayRequestHandlers, RespondFn } from "./types.js";

const suspendLog = createSubsystemLogger("gateway/suspension");

function callerDescription(client: GatewayClient | null) {
  return JSON.stringify({ client: client?.connect.client.id, connection: client?.connId });
}

function invalidParams(method: string) {
  return errorShape(ErrorCodes.INVALID_REQUEST, `invalid ${method} params`);
}

function outboundRollbackPreflightError() {
  return errorShape(ErrorCodes.UNAVAILABLE, "gateway suspension preflight is unavailable", {
    retryable: true,
    retryAfterMs: 1_000,
    details: { reason: "gateway-suspension-preflight-failed" },
  });
}

export function combineGatewaySuspendWakeSnapshot(
  cron: CronSuspendWakeSnapshot,
  inspectDeferredDelivery = getNextDeferredOutboundDeliveryAtMs,
): CronSuspendWakeSnapshot {
  if (!cron.complete) {
    return cron;
  }
  try {
    const deliveryWakeAtMs = inspectDeferredDelivery();
    return {
      ...cron,
      nextWakeAtMs:
        deliveryWakeAtMs === null
          ? cron.nextWakeAtMs
          : cron.nextWakeAtMs === null
            ? deliveryWakeAtMs
            : Math.min(cron.nextWakeAtMs, deliveryWakeAtMs),
    };
  } catch {
    // A missing queue snapshot must not turn durable timed work into external-event-only sleep.
    return { complete: false };
  }
}

function respondSuspendStatus(
  result: ReturnType<typeof prepareGatewaySuspend> | ReturnType<typeof getGatewaySuspendStatus>,
  context: GatewayRequestContext,
  respond: RespondFn,
  conflictMessage: string,
) {
  if (result.status === "conflict") {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, conflictMessage, {
        retryable: true,
        retryAfterMs: Math.max(0, result.expiresAtMs - Date.now()),
        details: { reason: "gateway-suspension-conflict", expiresAtMs: result.expiresAtMs },
      }),
    );
  } else {
    if (result.status === "draining") {
      context.logGateway.info(
        `DRAINING activeCount=${result.activeCount} blockers=${result.blockers.map(({ kind, count }) => `${kind}:${count}`).join(",")} holders=${JSON.stringify(result.blockers.map(({ message }) => message))} custody=${result.writeCustody?.some(({ count }) => count > 0) ? "held" : "clear"}`,
      );
    }
    respond(true, result);
  }
}

const SUSPEND_AGENT_DATABASE_CLOSE_TIMEOUT_MS = 5_000;
const MAX_POST_RESUME_WORK_START_DELAY_MS = 60_000;

/** A host that resumes a paused Gateway for an Owner turn can hold background cron behind it. */
export function resolvePostResumeWorkStartDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const delayMs = clampTimerTimeoutMs(
    parseStrictPositiveInteger(env.OPENCLAW_GATEWAY_POST_RESUME_WORK_DELAY_MS?.trim()),
  );
  return delayMs === undefined ? 0 : Math.min(delayMs, MAX_POST_RESUME_WORK_START_DELAY_MS);
}

// Memory indexes closed for a ready suspension reopen when this process resumes.
let pendingMemoryResume:
  | Promise<((params: { cfg: OpenClawConfig }) => void) | undefined>
  | undefined;

// Idle agent DB worker executions closed for a ready suspension warm again on resume.
let pendingAgentDatabaseWarm: Promise<(() => Promise<void>) | undefined> | undefined;

// Deferred background work (cron + memory) after a ready suspension resumes.
let pendingPostResumeTimer: ReturnType<typeof setTimeout> | undefined;

function clearPendingPostResumeTimer(): void {
  if (pendingPostResumeTimer !== undefined) {
    clearTimeout(pendingPostResumeTimer);
    pendingPostResumeTimer = undefined;
  }
}

function resumeMemoryAfterSuspension(context: GatewayRequestContext): void {
  const pending = pendingMemoryResume;
  pendingMemoryResume = undefined;
  void pending
    ?.then((resume) => resume?.({ cfg: context.getRuntimeConfig() }))
    .catch((error: unknown) => {
      context.logGateway.warn(`memory resume after suspension failed: ${String(error)}`);
    });
}

function warmAgentDatabasesAfterSuspension(context: GatewayRequestContext): void {
  const pending = pendingAgentDatabaseWarm;
  pendingAgentDatabaseWarm = undefined;
  void pending
    ?.then((warm) => warm?.())
    .catch((error: unknown) => {
      context.logGateway.warn(`agent database warm after suspension failed: ${String(error)}`);
    });
}

// A ready suspension may freeze this process while its host replaces the
// services behind pooled sockets: Ro's host restarts the egress behind every
// guest connection on each wake. A socket pooled before then may be dead after,
// and the first scheduled run would spend its one MCP connect on it.
let connectionsMayBeStale = false;

function renewConnectionsAfterSuspension(context: GatewayRequestContext): boolean {
  if (!connectionsMayBeStale) {
    return false;
  }
  connectionsMayBeStale = false;
  try {
    retireProviderTransportConnections();
    renewGlobalUndiciDispatcherConnections();
    suspendLog.info("pooled HTTP connections renewed after suspension");
  } catch (error) {
    context.logGateway.warn(
      `pooled HTTP connection renewal after suspension failed: ${String(error)}`,
    );
  }
  return true;
}

function resumeBackgroundAfterSuspension(context: GatewayRequestContext, wasReady: boolean): void {
  clearPendingPostResumeTimer();
  const finish = () => {
    pendingPostResumeTimer = undefined;
    context.cron.resumeScheduling();
    context.cron.releaseStartHold?.();
    resumeMemoryAfterSuspension(context);
  };
  const delayMs = wasReady ? resolvePostResumeWorkStartDelayMs() : 0;
  if (delayMs <= 0) {
    context.cron.resumeScheduling();
    resumeMemoryAfterSuspension(context);
    return;
  }
  suspendLog.info(`deferring post-resume background scheduling delayMs=${delayMs}`);
  pendingPostResumeTimer = setTimeout(finish, delayMs);
  pendingPostResumeTimer.unref?.();
}

/**
 * A ready suspension may end in VM eviction without exit hooks. Closing idle
 * agent databases first leaves clean-close receipts, so the next process skips
 * dead-owner WAL recovery and its full integrity check. Memory managers borrow
 * their agent database for their whole life, so they close first.
 */
async function closeIdleAgentDatabasesForSuspend(context: GatewayRequestContext): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = (async () => {
    const memory = suspendMemorySearchManagersCore();
    pendingMemoryResume ??= memory.then(({ resume }) => resume);
    for (const error of (await memory).errors) {
      context.logGateway.warn(`memory close before suspension failed: ${String(error)}`);
    }
    const executionsPromise = closeIdleOpenClawAgentDatabaseExecutions();
    pendingAgentDatabaseWarm ??= executionsPromise.then(
      ({ warm }) => warm,
      () => undefined,
    );
    const executions = await executionsPromise;
    const handles = closeIdleOpenClawAgentDatabases();
    // Busy or borrowed owners keep their leases; the next process sees them as dirty.
    context.logGateway.info(
      `idle agent databases closed before suspension: executions closed=${executions.closed} busy=${executions.busy}; handles closed=${handles.closed} borrowed=${handles.borrowed} transaction=${handles.transaction} failed=${handles.failed}`,
    );
  })();
  try {
    await Promise.race([
      close,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          context.logGateway.warn("idle agent database close before suspension is still running");
          resolve();
        }, SUSPEND_AGENT_DATABASE_CLOSE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    context.logGateway.warn(`idle agent database close before suspension failed: ${String(error)}`);
  } finally {
    clearTimeout(timer);
  }
  void close.catch(() => {});
}

export const suspendHandlers: GatewayRequestHandlers = {
  "gateway.suspend.handoff": async (options) => {
    const { respond, params, context, client } = options;
    if (!validateGatewaySuspendHandoffParams(params)) {
      respond(false, undefined, invalidParams("gateway.suspend.handoff"));
      return;
    }
    if (
      params.target.pid !== process.pid ||
      params.target.processInstanceId !== getGatewayProcessInstanceId()
    ) {
      respondError(respond, ErrorCodes.UNAVAILABLE, "gateway process changed after preflight");
      return;
    }
    const owner = context.hostLifecycle?.externalRestart;
    if (!owner) {
      respondError(respond, ErrorCodes.UNAVAILABLE, "gateway host does not own process exit");
      return;
    }
    const result = await requestGatewaySuspendHandoff({
      suspensionId: params.suspensionId.trim(),
      owner,
      commit: params.commit,
      assertCurrent: readGatewayRequestMutationAuthority(options).assertCurrent,
    });
    if (!result.ok) {
      context.logGateway.warn(`gateway.suspend.handoff refused: ${result.error.message}`);
      respondError(respond, ErrorCodes.UNAVAILABLE, result.error.message, {
        details: result.error.details,
      });
      return;
    }
    suspendLog.info(
      `gateway.suspend.handoff leaseId=${JSON.stringify(params.suspensionId)} caller=${callerDescription(client)} result=${result.value.status}`,
    );
    respond(true, result.value);
  },
  "gateway.suspend.prepare": async ({ respond, params, context, client }) => {
    if (!validateGatewaySuspendPrepareParams(params)) {
      respond(false, undefined, invalidParams("gateway.suspend.prepare"));
      return;
    }
    const requestId = params.requestId.trim();
    const result = prepareGatewaySuspend({
      requestId,
      caller: `gateway.suspend.prepare ${callerDescription(client)}`,
      terminalPolicy: params.terminalPolicy ?? "preserve",
      ...(params.drain === true ? { drain: true } : {}),
      pauseScheduling: () => {
        clearPendingPostResumeTimer();
        context.cron.pauseScheduling();
      },
      resumeScheduling: () => {
        // Before scheduling resumes, so due runs connect afresh and agent DBs warm in parallel.
        const wasReady = renewConnectionsAfterSuspension(context);
        if (wasReady) {
          void warmSessionState(getGatewayShutdownCleanupSignal()).catch((error: unknown) => {
            context.logGateway.warn(`session state warm after suspension failed: ${String(error)}`);
          });
        }
        warmAgentDatabasesAfterSuspension(context);
        resumeBackgroundAfterSuspension(context, wasReady);
      },
      inspect: createGatewayServerActiveWorkInspectors(context),
      inspectWakeRequirement: () =>
        combineGatewaySuspendWakeSnapshot(context.cron.getSuspendWakeSnapshot()),
      warn: (message) => context.logGateway.warn(message),
    });
    if (result.status === "ready") {
      connectionsMayBeStale = true;
    }
    if (result.status === "ready" && params.requireEmptyOutbound === true) {
      let outboundEmpty: boolean;
      try {
        const inventory = await inspectPendingDeliveryQueueDeferrals(
          OUTBOUND_DELIVERY_QUEUE_NAME,
          Date.now(),
        );
        const status = getGatewaySuspendStatus(result.suspensionId);
        outboundEmpty =
          inventory.pendingCount === 0 &&
          status.status === "ready" &&
          status.expiresAtMs > Date.now();
      } catch {
        outboundEmpty = false;
      }
      if (!outboundEmpty) {
        resumeGatewaySuspend(result.suspensionId);
        respond(false, undefined, outboundRollbackPreflightError());
        return;
      }
    }
    respondSuspendStatus(
      result,
      context,
      respond,
      "another gateway suspension is already prepared",
    );
  },
  "gateway.suspend.status": async ({ respond, params, context }) => {
    if (!validateGatewaySuspendStatusParams(params)) {
      respond(false, undefined, invalidParams("gateway.suspend.status"));
      return;
    }
    const suspensionId = params.suspensionId.trim();
    // Polling reports custody; only the handoff owner decides whether it can stop.
    let result = getGatewaySuspendStatus(suspensionId, params.includeLifecycle === true);
    if (result.status === "ready") {
      connectionsMayBeStale = true;
      await closeIdleAgentDatabasesForSuspend(context);
      // Lease expiry, replacement, and new writes can race the awaited close.
      result = getGatewaySuspendStatus(suspensionId, params.includeLifecycle === true);
    }
    respondSuspendStatus(result, context, respond, "a different gateway suspension is prepared");
  },
  "gateway.suspend.resume": async ({ respond, params, client, context }) => {
    if (!validateGatewaySuspendResumeParams(params)) {
      respond(false, undefined, invalidParams("gateway.suspend.resume"));
      return;
    }
    const suspensionId = params.suspensionId.trim();
    const result = resumeGatewaySuspend(suspensionId);
    if (!result.ok) {
      if (result.reason === "gateway-restarting") {
        respondError(respond, ErrorCodes.UNAVAILABLE, "gateway shutdown is committed");
        return;
      }
      respondError(respond, ErrorCodes.INVALID_REQUEST, "gateway suspension id does not match");
      return;
    }
    suspendLog.info(
      `gateway.suspend.resume leaseId=${JSON.stringify(suspensionId)} caller=${callerDescription(client)} resumed=${result.resumed}`,
    );
    if (pendingPostResumeTimer === undefined) {
      context.cron.releaseStartHold?.();
    }
    respond(true, result);
  },
};
