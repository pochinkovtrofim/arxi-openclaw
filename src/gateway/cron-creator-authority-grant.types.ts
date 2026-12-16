import type { CronScheduledToolCallerOrigin } from "../cron/scheduled-tool-policy.js";

export type CronCreatorAuthorityGrant = Readonly<{
  runId: string;
  token: string;
}>;

/** Private native sender fact shared by creator grants and the stored job envelope. */
export type CronAuthenticatedChannelRequester = {
  version: 1;
  channel: string;
  accountId: string;
  senderId: string;
};

/**
 * The failing job's own tools, read from its stored job when its repair turn starts: `"all"`
 * when the job is unrestricted, otherwise its normalized allowlist entries.
 */
export type CronFailureRepairToolsAllow = "all" | readonly string[];

/** Reads the failing job's own tools from its store now; undefined once the job is gone. */
export type CronFailureRepairToolsAllowReader = () => CronFailureRepairToolsAllow | undefined;

/** A `manage` grant, checked once at run start; an authorized yield can transfer it. */
export type CronManagementEntitlement =
  | Readonly<{ source: "operator" | "channel-owner" }>
  /**
   * The scheduler's repair turn: only its failing job, only its tools and on/off state.
   * `toolsAllow` is the job's own tool list; without it the turn gets no job tools.
   */
  | Readonly<{ source: "failure-repair"; jobId: string; toolsAllow?: CronFailureRepairToolsAllow }>;

export type CronCreatorAuthorityRunScope = {
  readonly runId: string;
  readonly callerOrigin: CronScheduledToolCallerOrigin;
  readonly signal: AbortSignal;
  readonly grantTokens: Set<string>;
  readonly managementEntitlement?: CronManagementEntitlement;
  /** Fresh admission only; never transferred with a management continuation. */
  readonly callerScopedCreation?: true;
  readonly isCurrent?: () => boolean;
  active: boolean;
  abort: () => void;
};

/** Opaque in-process capability minted only by an admitted exact run. */
export type CronCreatorAuthorityCapability = CronCreatorAuthorityRunScope;
