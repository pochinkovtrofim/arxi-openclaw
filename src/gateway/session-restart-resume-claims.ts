import type { SessionEventOutcome } from "../auto-reply/reply/session-event-contract.js";

const MAX_CLAIMS_PER_GATEWAY = 512;

type RestartResumeClaimHost = {
  dedupe: object;
};

const claimsByDedupe = new WeakMap<object, Map<string, Promise<SessionEventOutcome>>>();

function claimKey(sessionKey: string, sourceRunId: string): string {
  return `${sessionKey}\0${sourceRunId}`;
}

function getClaimsMap(host: RestartResumeClaimHost): Map<string, Promise<SessionEventOutcome>> {
  let map = claimsByDedupe.get(host.dedupe);
  if (!map) {
    map = new Map();
    claimsByDedupe.set(host.dedupe, map);
  }
  return map;
}

/**
 * Record that Gateway restart recovery took over `sourceRunId` on `sessionKey`.
 * A redelivered agent RPC with the same `runId` awaits this claim instead of
 * running the interrupted turn a second time.
 */
export function recordRestartResumeClaim(
  host: RestartResumeClaimHost,
  sessionKey: string,
  sourceRunId: string | undefined,
  settled: Promise<SessionEventOutcome>,
): void {
  const normalizedRunId = sourceRunId?.trim();
  if (!sessionKey || !normalizedRunId) {
    return;
  }
  const map = getClaimsMap(host);
  const key = claimKey(sessionKey, normalizedRunId);
  map.delete(key);
  map.set(key, settled);
  while (map.size > MAX_CLAIMS_PER_GATEWAY) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

/**
 * Wait for an in-flight or settled restart-recovery claim for `(sessionKey, runId)`.
 * Returns `true` only when restart recovery completed or delivered the turn;
 * returns `false` (and drops the claim) when recovery failed without answering
 * so the caller's redelivery still runs and never loses the user's message.
 */
export async function awaitRestartResumeAnswered(
  host: RestartResumeClaimHost,
  sessionKey: string,
  runId: string | undefined,
): Promise<boolean> {
  const normalizedRunId = runId?.trim();
  if (!sessionKey || !normalizedRunId) {
    return false;
  }
  const map = claimsByDedupe.get(host.dedupe);
  if (!map) {
    return false;
  }
  const key = claimKey(sessionKey, normalizedRunId);
  const settled = map.get(key);
  if (!settled) {
    return false;
  }
  try {
    const outcome = await settled;
    const answered =
      outcome.status === "completed" ||
      outcome.delivered === true ||
      outcome.conversationResultCommitted === true;
    if (!answered && map.get(key) === settled) {
      map.delete(key);
    }
    return answered;
  } catch {
    if (map.get(key) === settled) {
      map.delete(key);
    }
    return false;
  }
}
