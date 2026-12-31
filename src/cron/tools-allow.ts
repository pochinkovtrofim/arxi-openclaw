import { resolveEmbeddedAttemptToolConstructionPlan } from "../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { expandToolGroups } from "../agents/tool-policy-shared.js";
import type { CronFailureRepairToolsAllow } from "../gateway/cron-creator-authority-grant.types.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "../routing/account-id.js";
import { parseRawSessionConversationRef } from "../sessions/session-key-utils.js";
import {
  normalizeCronScheduledToolCallerOrigin,
  resolveCronScheduledToolPolicy,
} from "./scheduled-tool-policy.js";
import type { CronJob, CronStoredJob, CronToolsAllowProvenance } from "./types.js";

type CronToolRuntimeSpec = Pick<CronJob, "payload" | "trigger">;

export function cronJobUsesToolRuntime(job: {
  payload?: { kind?: unknown };
  trigger?: { script?: unknown };
}): boolean {
  return (
    job.payload?.kind === "agentTurn" ||
    job.payload?.kind === "script" ||
    (typeof job.trigger?.script === "string" && job.trigger.script.trim().length > 0)
  );
}

export function applyDefaultCronToolsAllow(job: CronToolRuntimeSpec): void {
  if (cronJobUsesToolRuntime(job) && job.payload.toolsAllow === undefined) {
    job.payload.toolsAllow = ["*"];
  }
}

/**
 * Older builds froze an automatic snapshot of the creator's tools, which could miss
 * tools the creator had. Such an agent turn runs like a `*` job, with its owner
 * conversation's tools. Condition triggers keep their list (scripts reach MCP only
 * through named servers), as do jobs without a valid owner policy or whose Codex app
 * authority is bound to the captured list. Ro background MCP grants are bound to
 * the exact captured MCP bindings, so jobs carrying them keep their list as well.
 */
export function resolveCronRunToolsAllow(
  job: Pick<
    CronStoredJob,
    | "payload"
    | "trigger"
    | "owner"
    | "scheduledToolPolicy"
    | "runtimeAuthority"
    | "runtimeAuthorityRecoveryRequired"
  > & { toolsAllowProvenance?: CronToolsAllowProvenance },
): string[] | undefined {
  return job.payload.kind === "agentTurn" &&
    job.payload.toolsAllowIsDefault === true &&
    !job.trigger?.script.trim() &&
    !job.runtimeAuthority &&
    !job.runtimeAuthorityRecoveryRequired &&
    !job.toolsAllowProvenance?.mcpToolBindings?.length &&
    resolveCronScheduledToolPolicy({
      toolsAllow: job.payload.toolsAllow,
      scheduledToolPolicy: job.scheduledToolPolicy,
      owner: job.owner,
    })
    ? ["*"]
    : job.payload.toolsAllow;
}

/**
 * The tools a failing job's repair turn may use: the job's own run cap, `"all"` when the job
 * runs unrestricted. Core groups expand; names normalize as the run's policy does.
 */
export function resolveCronFailureRepairToolsAllow(
  job: Parameters<typeof resolveCronRunToolsAllow>[0],
): CronFailureRepairToolsAllow {
  const toolsAllow = resolveCronRunToolsAllow(job);
  if (toolsAllow === undefined) {
    return "all";
  }
  const entries = expandToolGroups(toolsAllow);
  return entries.includes("*") ? "all" : Object.freeze(entries);
}

/** Reads the stored job now; a job deleted since the failure gives its repair turn no tools. */
export function readCronFailureRepairToolsAllow(
  resolveGatewayContext:
    | (() => { cron: { getJob(id: string): CronStoredJob | undefined } } | undefined)
    | undefined,
  jobId: string,
): CronFailureRepairToolsAllow | undefined {
  const job = resolveGatewayContext?.()?.cron.getJob(jobId);
  return job ? resolveCronFailureRepairToolsAllow(job) : undefined;
}

/** A script that never names `MCP` cannot reach it, so its evaluation starts no MCP server. */
export function cronScriptReferencesMcp(script: string): boolean {
  return /\bMCP\b/.test(script);
}

type CronCreatorReauthorizationJob = {
  openClawIdSuspension?: CronStoredJob["openClawIdSuspension"];
  payload?: { kind?: unknown; toolsAllow?: string[] | undefined; script?: unknown };
  trigger?: { script?: unknown };
  scheduledToolPolicy?: unknown;
  owner?: { sessionKey?: string; accountId?: string };
  toolsAllowProvenance?: { callerOrigin?: unknown };
};

function cronJobRunAdmitsScheduledAccount(job: CronCreatorReauthorizationJob): boolean {
  if (!cronJobUsesToolRuntime(job)) {
    return false;
  }
  if (job.payload?.kind === "agentTurn") {
    return true;
  }
  const { constructTools } = resolveEmbeddedAttemptToolConstructionPlan({
    toolsEnabled: true,
    toolsAllow: job.payload?.toolsAllow,
  });
  return (
    constructTools ||
    [job.trigger?.script, job.payload?.kind === "script" ? job.payload.script : undefined].some(
      (script) => typeof script === "string" && cronScriptReferencesMcp(script),
    )
  );
}

export function cronJobNeedsCreatorReauthorization(params: {
  job: CronCreatorReauthorizationJob;
}): boolean {
  const { job } = params;
  if (job.openClawIdSuspension) {
    return true;
  }
  if (job.payload?.toolsAllow === undefined || !cronJobRunAdmitsScheduledAccount(job)) {
    return false;
  }
  const policy = resolveCronScheduledToolPolicy({
    toolsAllow: job.payload.toolsAllow,
    scheduledToolPolicy: job.scheduledToolPolicy,
    owner: job.owner,
  });
  if (policy?.mode !== "account") {
    return false;
  }
  if (normalizeAccountId(job.owner?.accountId) === DEFAULT_ACCOUNT_ID) {
    return false;
  }
  const origin = normalizeCronScheduledToolCallerOrigin(job.toolsAllowProvenance?.callerOrigin);
  if (origin.kind !== "unknown") {
    return false;
  }
  return parseRawSessionConversationRef(job.owner?.sessionKey)?.channel === undefined;
}
