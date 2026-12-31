import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type { CronJob } from "../../packages/gateway-protocol/src/schema/cron.types.js";

export type CronAgentScope = {
  agentId?: string | null;
  sessionKey?: string | null;
};

/**
 * Host wake policy for a suspended gateway. "never" keeps a due run out of the
 * suspend wake deadline; the job still runs once at the first scheduler pass
 * after any other wake. Omitted means "always".
 */
type CronSuspendWake = "always" | "never" | "batched";
/** Invalid config-backed cron job captured for quarantine instead of runtime load. */
export type QuarantinedCronConfigJob = {
  sourceIndex: number;
  reason: string;
  job?: Record<string, unknown>;
  raw?: unknown;
  state?: Record<string, unknown>;
  updatedAtMs?: number;
  scheduleIdentity?: string;
};

export type CronQuarantinedJob = QuarantinedCronConfigJob & { quarantinedAtMs: number };

export type CronPacing = SchemaContract<NonNullable<CronJob["pacing"]>>;

export type CronActiveHours = {
  start: string;
  end: string;
  timezone?: string;
};

export type CronJobBase<TSchedule, TSessionTarget, TWakeMode, TPayload, TDelivery, TFailureAlert> =
  {
    id: string;
    agentId?: string;
    sessionKey?: string;
    name: string;
    description?: string;
    enabled: boolean;
    deleteAfterRun?: boolean;
    createdAtMs: number;
    updatedAtMs: number;
    schedule: TSchedule;
    pacing?: CronPacing;
    activeHours?: CronActiveHours;
    idleOnly?: boolean;
    cyberAccessProgram?: CronJob["cyberAccessProgram"];
    sessionTarget: TSessionTarget;
    /** @deprecated The schedule controls job timing. Both values are kept for compatibility. */
    wakeMode: TWakeMode;
    suspendWake?: CronSuspendWake;
    payload: TPayload;
    delivery?: TDelivery;
    failureAlert?: TFailureAlert;
  };
