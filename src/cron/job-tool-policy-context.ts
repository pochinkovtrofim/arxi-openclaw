import { resolveScheduledToolPolicyContext } from "../agents/scheduled-tool-policy.js";
import { resolveCronScheduledToolPolicy } from "./scheduled-tool-policy.js";
import type { CronStoredJob } from "./types.js";

/** Every scheduled run of a job, detached or in a session, gets its tool policy from here. */
export function resolveCronJobToolPolicyContext(
  job: Pick<
    CronStoredJob,
    "scheduledToolPolicy" | "owner" | "toolsAllowProvenance" | "toolsAllowExecTarget"
  >,
  toolsAllow: string[] | undefined,
) {
  return resolveScheduledToolPolicyContext({
    toolsAllow,
    scheduledToolPolicy: resolveCronScheduledToolPolicy({
      toolsAllow,
      scheduledToolPolicy: job.scheduledToolPolicy,
      owner: job.owner,
    }),
    callerOrigin: job.toolsAllowProvenance?.callerOrigin,
    execTarget: job.toolsAllowExecTarget,
    mcpToolBindings: job.toolsAllowProvenance?.mcpToolBindings,
  });
}
