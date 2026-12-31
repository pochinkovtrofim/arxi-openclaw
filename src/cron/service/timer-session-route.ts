import { STARTUP_INTERRUPTED_ERROR } from "../execution-error-constants.js";
import { isPluginCommandCronJob } from "../plugin-command-schedule.js";
import type { CronStoredJob } from "../types.js";
import { isTimeScheduledJob } from "./jobs-scheduling.js";

export function noticeExposureThroughMs(job: CronStoredJob): number | undefined {
  return (
    job.state.exposedNoticeThroughMs ??
    (job.state.lastError === STARTUP_INTERRUPTED_ERROR &&
    job.state.unreadNoticeThroughMs === undefined
      ? job.state.lastRunAtMs
      : undefined)
  );
}

export function canReceiveDeferredSessionEvents(job: CronStoredJob): boolean {
  return (
    isTimeScheduledJob(job) &&
    preparesCronSessionEvents(job) &&
    (job.payload.kind !== "systemEvent" || job.sessionTarget === "main")
  );
}

// A declared job (`declarationKey`, every Ro background job) owns its named session and runs
// detached there instead of in the session's turn queue: fresh-context sessions, held runs and
// conversation-owned failure reports live only on the detached path.
// PR automation declarations (`session-pr:`) are upstream's, and their runs continue the bound
// session itself, so they keep the session route.
const PR_AUTOMATION_DECLARATION_PREFIX = "session-pr:";

function runsDetachedInNamedSession(job: CronStoredJob): boolean {
  return (
    job.sessionTarget.startsWith("session:") &&
    Boolean(job.declarationKey) &&
    !job.declarationKey?.startsWith(PR_AUTOMATION_DECLARATION_PREFIX)
  );
}

/** Whether an occurrence prepares its target session's pending automation notices. */
export function preparesCronSessionEvents(job: CronStoredJob): boolean {
  return (
    !isPluginCommandCronJob(job) &&
    (job.payload.kind === "agentTurn" || job.payload.kind === "systemEvent") &&
    !runsDetachedInNamedSession(job) &&
    (job.sessionTarget === "main" || job.sessionTarget.startsWith("session:"))
  );
}

export function runsCronMainSessionRoute(
  effectiveJob: CronStoredJob,
  scheduledJob: CronStoredJob,
): boolean {
  return (
    !isPluginCommandCronJob(scheduledJob) &&
    (effectiveJob.sessionTarget === "main" ||
      (effectiveJob.sessionTarget.startsWith("session:") &&
        effectiveJob.payload.kind === "agentTurn" &&
        !runsDetachedInNamedSession(effectiveJob)))
  );
}
