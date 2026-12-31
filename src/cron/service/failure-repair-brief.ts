import type { FailoverReason } from "../../agents/failover/signal.js";
import { wrapPromptDataBlock } from "../../agents/sanitize-for-prompt.js";
import { SILENT_REPLY_TOKEN } from "../../auto-reply/tokens.js";
import type { CronJob } from "../types.js";

const REPAIR_DEFINITION_MAX_CHARS = 6_000;
const REPAIR_ERROR_MAX_CHARS = 3_000;
const REPAIR_TOOLS_MAX_CHARS = 1_500;

/** What the automations tool does on a repair turn; the tool and the Gateway enforce it. */
export const CRON_FAILURE_REPAIR_SCOPE =
  "On this turn automations works on this automation only: get it, update its payload.toolsAllow or pause it (enabled:false), and run it. It cannot change its schedule or payload text, or turn it back on.";

// The conversation, not the scheduler, knows the user's language and what they already heard.
const USER_MESSAGE_RULE =
  "Whatever you tell the user, write as yourself, to them, in the language you speak with them in this conversation: what the automation already found or did, one plain sentence on what is missing, and one action they can take. No lists of steps, tools or errors.";

function describeToolCeiling(job: CronJob): string | undefined {
  const payload = job.payload;
  if (payload.kind !== "agentTurn" && payload.kind !== "script") {
    return undefined;
  }
  const tools = payload.toolsAllow;
  if (!Array.isArray(tools) || tools.includes("*")) {
    return "Tools its runs get: every tool of its creator's conversation.";
  }
  if (tools.length === 0) {
    return "Tools its runs get: none.";
  }
  const list = tools.join(", ");
  return `Tools its runs get (payload.toolsAllow): ${
    list.length > REPAIR_TOOLS_MAX_CHARS
      ? `${list.slice(0, REPAIR_TOOLS_MAX_CHARS)} [truncated]`
      : list
  }.`;
}

export function buildCronFailureRepairBrief(params: {
  job: CronJob;
  consecutiveErrors: number;
  error?: string;
  errorReason?: FailoverReason;
  runAtMs: number;
  terminal?: boolean;
  /** The last run reported AUTOMATION_FAILED itself rather than hitting a runtime fault. */
  reportedByAgent?: boolean;
  checkIds?: string[];
}): string {
  const { job } = params;
  const error = [params.errorReason ? `cause: ${params.errorReason}` : "", params.error?.trim()]
    .filter(Boolean)
    .join("\n");
  const reported = params.reportedByAgent
    ? "; its last run reported that it could not do its work"
    : "";
  const fixSteps = `Fixable by you: a tool or access its runs lack that you have in this conversation (add it with automations update jobId ${JSON.stringify(job.id)}, giving payload.toolsAllow as the current list plus the missing tool names exactly as you see them), or the helper script or instructions file the payload follows. ${CRON_FAILURE_REPAIR_SCOPE}`;
  const runNow = `fix it, run it now with automations run (runMode "force") so the user still gets this run's result, and reply with exactly ${SILENT_REPLY_TOKEN} as the entire final answer`;
  const toolCeiling = describeToolCeiling(job);
  const definition = JSON.stringify(
    {
      schedule: job.schedule,
      sessionTarget: job.sessionTarget,
      ...(job.trigger ? { trigger: job.trigger } : {}),
      payload: job.payload,
    },
    null,
    1,
  );
  return [
    `Automation repair request from the scheduler, not a user message. Do not relay it; follow the steps below.`,
    params.checkIds
      ? `An automation (id ${job.id}), created in this conversation, completed with broken checks at ${new Date(params.runAtMs).toISOString()}. ${params.terminal ? "It will not run again. " : ""}Preserve completed work and checkpoints. Only the broken checks need repair.`
      : params.terminal
        ? `A one-time automation (id ${job.id}), created in this conversation, failed and will not run again (now disabled)${reported}. The user was not alerted; you are their notice.`
        : `An automation (id ${job.id}), created in this conversation, failed${params.consecutiveErrors > 1 ? ` ${params.consecutiveErrors} runs in a row` : ""}${reported}. The user was not alerted. This is the only repair request for this failure streak. Another failed run will alert the user.`,
    ...(toolCeiling ? [toolCeiling] : []),
    wrapPromptDataBlock({ label: "Automation name", text: job.name, maxChars: 200 }),
    wrapPromptDataBlock({
      label: "Job definition",
      text: definition,
      maxChars: REPAIR_DEFINITION_MAX_CHARS,
      truncationMarker: " [truncated]",
    }),
    ...(params.checkIds
      ? [wrapPromptDataBlock({ label: "Broken checks", text: params.checkIds.join(", ") })]
      : []),
    wrapPromptDataBlock({
      label: "Last error",
      text: error || "No error text recorded.",
      maxChars: REPAIR_ERROR_MAX_CHARS,
      truncationMarker: " [truncated]",
    }),
    "",
    "Diagnose the failure, then do exactly one:",
    ...(params.terminal
      ? [
          "1. If its work is still needed and you can do it now, do it; the failed automation stays disabled.",
          `2. If the work is no longer needed, reply with exactly ${SILENT_REPLY_TOKEN} as the entire final answer.`,
          "3. Otherwise, ask the user for what you need to continue.",
          CRON_FAILURE_REPAIR_SCOPE,
          USER_MESSAGE_RULE,
        ]
      : [
          `1. Transient (provider outage, network, rate limit, or temporary upstream error): change nothing and reply with exactly ${SILENT_REPLY_TOKEN} as the entire final answer.`,
          `2. ${fixSteps} Then ${params.checkIds ? "preserve completed work and verify only the failed checks. Do not rerun the entire job" : runNow}.`,
          "3. Otherwise (access that is not connected, or a choice only the user can make): tell the user once what you need.",
          USER_MESSAGE_RULE,
        ]),
    `${SILENT_REPLY_TOKEN} discards anything written this turn that was not sent, so send confirmations before ending silently.`,
  ].join("\n");
}
