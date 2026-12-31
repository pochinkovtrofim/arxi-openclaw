import { channelDisabledReason } from "../channels/account-config-enabled.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { reconcileInterruptedShellCalls } from "../config/sessions/session-restart-recovery.js";
import { recordInterruptedShellNotice } from "../config/sessions/session-restart-recovery.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { getGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import { getGatewayLifecycleRuntime } from "./server-lifecycle-runtime-context.js";
const notice =
  "The Gateway restarted before it could verify the result of a shell command. Its effect is unknown. I paused this turn without retrying the command. Check its outcome before sending a new request.";

type InterruptedShellTurn = {
  target: { agentId: string; sessionKey: string; storePath: string; env?: NodeJS.ProcessEnv };
  entry: InternalSessionEntry;
  marker: NonNullable<InternalSessionEntry["resumeAfterRestart"]>;
  assertCurrent: () => void;
};

// Without a requester to tell, the caller repeats the turn. A notice in the transcript
// would stand there as that turn's answer and refuse the repeat.
async function acknowledgeInterruptedShellCalls(turn: InterruptedShellTurn): Promise<number> {
  const { target, entry, marker, assertCurrent } = turn;
  const pending = (await reconcileInterruptedShellCalls(turn))?.pendingShellCalls;
  if (!pending?.calls.length) {
    return 0;
  }
  const expected = { sessionId: entry.sessionId, lifecycleRevision: entry.lifecycleRevision };
  const acknowledged = await applySessionEntryOperation(
    target,
    { kind: "shell-call", runId: pending.runId, expected, acknowledged: { marker, pending } },
    {
      skipMaintenance: true,
      preserveActivity: true,
      requireWriteSuccess: true,
      assertCommitAllowed: assertCurrent,
    },
  );
  if (
    !acknowledged ||
    acknowledged.sessionId !== expected.sessionId ||
    acknowledged.lifecycleRevision !== expected.lifecycleRevision ||
    acknowledged.resumeAfterRestart ||
    acknowledged.pendingShellCalls
  ) {
    throw new Error("The interrupted turn no longer owns its acknowledgement");
  }
  return pending.calls.length;
}

export async function pauseInterruptedShellTurn(
  params: InterruptedShellTurn & {
    acknowledgeOnly?: boolean;
    transcriptOnly?: boolean;
  },
): Promise<number> {
  if (params.acknowledgeOnly) {
    return await acknowledgeInterruptedShellCalls(params);
  }
  return recordInterruptedShellNotice({
    ...params,
    text: notice,
    deliver: params.transcriptOnly
      ? undefined
      : async (route, idempotencyKey, check) => {
          const runtime = getGatewayLifecycleRuntime();
          if (!runtime) {
            throw new Error("The original channel notice is awaiting its Gateway delivery owner");
          }
          const completed = async () => {
            const { findDeliveryIntentOwner } =
              await import("../infra/outbound/delivery-queue-storage.js");
            const owner = await findDeliveryIntentOwner(idempotencyKey);
            return owner?.namespace === "prepared" && owner.status === "completed";
          };
          const { channel, to, accountId, threadId, replyToId } = route;
          const cfg = getGatewayContextResolver(runtime)?.()?.getRuntimeConfig();
          if (cfg && channelDisabledReason(cfg, normalizeMessageChannel(channel) ?? channel)) {
            if (await completed()) {
              return;
            }
            check();
          }
          const sent = await runtime.sendNotice({
            channel,
            to,
            accountId,
            threadId,
            replyToId,
            text: notice,
            idempotencyKey,
            isCurrent: () => {
              check();
              return true;
            },
          });
          if (sent.suppressed && !(await completed())) {
            throw new Error(
              "The original channel has not acknowledged the interrupted shell notice",
            );
          }
        },
  });
}
