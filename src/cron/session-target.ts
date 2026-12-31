const INVALID_CRON_SESSION_TARGET_ID_ERROR = "invalid cron sessionTarget session id";

export function isInvalidCronSessionTargetIdError(error: unknown): boolean {
  return error instanceof Error && error.message === INVALID_CRON_SESSION_TARGET_ID_ERROR;
}

export function assertSafeCronSessionTargetId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    throw new Error(INVALID_CRON_SESSION_TARGET_ID_ERROR);
  }
  if (trimmed.includes("\0")) {
    throw new Error(INVALID_CRON_SESSION_TARGET_ID_ERROR);
  }
  return trimmed;
}

export function resolveCronSessionTargetSessionKey(
  sessionTarget?: string | null,
): string | undefined {
  if (typeof sessionTarget !== "string" || !sessionTarget.startsWith("session:")) {
    return undefined;
  }
  return assertSafeCronSessionTargetId(sessionTarget.slice(8));
}

/** Returns whether `cron.freshContextSessions` starts each run of this target on a cleared context. */
export function isFreshContextCronSessionTarget(
  freshContextSessions: readonly string[] | undefined,
  sessionTarget?: string | null,
): boolean {
  const name =
    typeof sessionTarget === "string" && sessionTarget.startsWith("session:")
      ? sessionTarget.slice(8).trim()
      : "";
  if (name === "" || !freshContextSessions?.length) {
    return false;
  }
  return freshContextSessions.some((entry) =>
    entry.endsWith("*") ? entry.length > 1 && name.startsWith(entry.slice(0, -1)) : entry === name,
  );
}

/**
 * The conversation a job continues in place. Its run starts only after that conversation's own
 * turn ends, even when the job has no captured operator source.
 */
export function resolveCronContinuationSessionKey(job: {
  sessionTarget?: string | null;
}): string | undefined {
  return resolveCronSessionTargetSessionKey(job.sessionTarget);
}

export function isDetachedCronSessionTarget(sessionTarget?: string | null): boolean {
  return sessionTarget === "isolated" || sessionTarget === "current";
}

export function isCronOperatorSourceParent(
  job: {
    sessionTarget?: string | null;
    sourceConversation?: { sessionKey: string };
  },
  sessionKey: string,
): boolean {
  if (job.sessionTarget === `session:${sessionKey}`) {
    return true;
  }
  return (
    isDetachedCronSessionTarget(job.sessionTarget) &&
    job.sourceConversation?.sessionKey === sessionKey
  );
}

export function resolveCronCurrentSessionTarget(params: {
  sessionTarget?: string | null;
  sessionKey?: string | null;
}): string | undefined {
  if (params.sessionTarget !== "current") {
    return params.sessionTarget ?? undefined;
  }
  const sessionKey = params.sessionKey?.trim();
  return sessionKey ? "current" : "isolated";
}

export function resolveCronDeliverySessionKey(job: {
  sessionTarget?: string | null;
  sessionKey?: string | null;
  sourceConversation?: { sessionKey: string };
}): string | undefined {
  const conversationKey = job.sourceConversation?.sessionKey.trim();
  if (conversationKey) {
    return conversationKey;
  }
  const sessionTargetKey = resolveCronSessionTargetSessionKey(job.sessionTarget);
  if (sessionTargetKey) {
    return sessionTargetKey;
  }

  return typeof job.sessionKey === "string" && job.sessionKey.trim()
    ? job.sessionKey.trim()
    : undefined;
}
