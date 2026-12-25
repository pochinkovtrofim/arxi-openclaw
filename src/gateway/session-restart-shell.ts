import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import {
  reconcileInterruptedShellCalls,
  recordInterruptedShellNotice,
} from "../config/sessions/session-restart-recovery.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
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
async function acknowledgeInterruptedShellCalls(turn: InterruptedShellTurn): Promise<boolean> {
  const { target, entry, marker, assertCurrent } = turn;
  const pending = (await reconcileInterruptedShellCalls(turn))?.pendingShellCalls;
  if (!pending?.calls.length) {
    return false;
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
  return true;
}

export async function pauseInterruptedShellTurn({
  acknowledgeOnly,
  ...turn
}: InterruptedShellTurn & { acknowledgeOnly?: boolean }): Promise<boolean> {
  if (acknowledgeOnly) {
    return acknowledgeInterruptedShellCalls(turn);
  }
  return recordInterruptedShellNotice({
    ...turn,
    text: notice,
    deliver: async (route, idempotencyKey, check) => {
      const runtime = getGatewayLifecycleRuntime();
      if (!runtime) {
        throw new Error("The original channel notice is awaiting its Gateway delivery owner");
      }
      // The admitted input owns this route. A new session destination cannot receive the notice.
      const { channel, to, accountId, threadId, replyToId } = route;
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
      if (sent.suppressed) {
        const { findDeliveryIntentOwner } =
          await import("../infra/outbound/delivery-queue-storage.js");
        if ((await findDeliveryIntentOwner(idempotencyKey))?.status !== "completed") {
          throw new Error("The original channel has not acknowledged the interrupted shell notice");
        }
      }
    },
  });
}
