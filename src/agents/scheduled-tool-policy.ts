import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeCronScheduledMcpToolBindings,
  normalizeCronScheduledToolCallerOrigin,
  normalizeCronScheduledToolPolicy,
  type CronScheduledMcpToolBinding,
  type CronScheduledToolCallerOrigin,
  type CronScheduledToolPolicy,
} from "../cron/scheduled-tool-policy.js";
import type { ToolGrant } from "../shared/tool-grant.js";

export type ScheduledToolPolicyContext = (
  | Extract<CronScheduledToolPolicy, { mode: "trusted" }>
  | (Extract<CronScheduledToolPolicy, { mode: "account" }> & {
      ownerOrigin?: CronScheduledToolCallerOrigin;
    })
) & {
  execTarget?: { host: "gateway"; ask?: "always" };
  /** Store-private canonical MCP identities authorized under the persisted names. */
  mcpToolBindings?: readonly CronScheduledMcpToolBinding[];
};

/** Refusal for a listed tool outside a scheduled run's cap, written for the model. */
export function formatToolNotAllowedInAutomation(toolName: string): string {
  return `${toolName || "This tool"} is not allowed in this Automation: it may call only the tools it was created with. Continue with those.`;
}

/** Separates a scheduled creator's authorization identity from its delivery route. */
export function resolveScheduledToolCallerContext(params: {
  scheduledToolPolicy?: ScheduledToolPolicyContext;
  accountId?: string;
  channel?: string;
}): { accountId?: string; channel?: string | null; local?: true; scheduled?: true } {
  const policy = params.scheduledToolPolicy;
  const origin = policy?.mode === "account" ? policy.ownerOrigin : undefined;
  return {
    accountId: policy?.ownerAccountId ?? params.accountId,
    ...(policy ? { scheduled: true as const } : {}),
    ...(origin?.kind === "local" ? { local: true as const } : {}),
    channel:
      origin?.kind === "external"
        ? origin.channel
        : origin?.kind === "local"
          ? undefined
          : policy?.mode === "account"
            ? null
            : params.channel,
  };
}

export function resolveScheduledToolPolicyContext(params: {
  toolsAllow?: ToolGrant<readonly string[]>;
  scheduledToolPolicy?: unknown;
  callerOrigin?: unknown;
  execTarget?: unknown;
  mcpToolBindings?: unknown;
}): ScheduledToolPolicyContext | undefined {
  if (params.toolsAllow === undefined) {
    return undefined;
  }
  const rawPolicy = params.scheduledToolPolicy;
  const policyRecord = isRecord(rawPolicy) ? rawPolicy : undefined;
  const policy = normalizeCronScheduledToolPolicy(
    policyRecord?.mode === "account"
      ? {
          version: policyRecord.version,
          mode: policyRecord.mode,
          ownerSessionKey: policyRecord.ownerSessionKey,
          ownerAccountId: policyRecord.ownerAccountId,
        }
      : policyRecord?.mode === "trusted"
        ? { version: policyRecord.version, mode: policyRecord.mode }
        : rawPolicy,
  );
  if (!policy) {
    return undefined;
  }
  const rawExecTarget = params.execTarget ?? policyRecord?.execTarget;
  const pinned =
    isRecord(rawExecTarget) &&
    rawExecTarget.host === "gateway" &&
    (rawExecTarget.version === undefined || rawExecTarget.version === 1)
      ? {
          execTarget: {
            host: "gateway" as const,
            ...(rawExecTarget.ask === "always" ? { ask: "always" as const } : {}),
          },
        }
      : {};
  const rawMcpToolBindings =
    params.mcpToolBindings ?? (isRecord(rawPolicy) ? rawPolicy.mcpToolBindings : undefined);
  const mcpToolBindings = normalizeCronScheduledMcpToolBindings(rawMcpToolBindings);
  const mcpBindings = mcpToolBindings ? { mcpToolBindings } : {};
  if (policy.mode === "trusted") {
    return { ...policy, ...pinned, ...mcpBindings };
  }
  return {
    ...policy,
    ownerOrigin: normalizeCronScheduledToolCallerOrigin(
      params.callerOrigin ?? policyRecord?.ownerOrigin,
    ),
    ...pinned,
    ...mcpBindings,
  };
}
