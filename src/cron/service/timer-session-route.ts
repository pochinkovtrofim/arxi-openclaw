import { isPluginCommandCronJob } from "../plugin-command-schedule.js";
import type { CronStoredJob } from "../types.js";

// Plugin command schedules never take a session route: their reserved runner owns them, and these
// routes would prompt the model with the stored payload.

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

/**
 * Whether an occurrence runs through the main-session route. `scheduledJob` is the stored job;
 * `effectiveJob` may carry appended trigger or stream text.
 */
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
