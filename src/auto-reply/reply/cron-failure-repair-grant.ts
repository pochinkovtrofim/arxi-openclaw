import type { CronFailureRepairToolsAllowReader } from "../../gateway/cron-creator-authority-grant.types.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";

/**
 * The scheduler's own claim on a repair turn: an opaque handle only the host's session event
 * mints. Reply options from a plugin or client can copy its shape, never hold the handle.
 */
declare const failureRepairGrantBrand: unique symbol;
export type CronFailureRepairGrant = { readonly [failureRepairGrantBrand]: true };

/** The failing job, and the scheduler's reader of its own tools for each turn start. */
export type CronFailureRepairTarget = Readonly<{
  jobId: string;
  readToolsAllow?: CronFailureRepairToolsAllowReader;
}>;

const failureRepairGrants = new WeakMap<object, CronFailureRepairTarget>();

export function mintCronFailureRepairGrant(
  jobId: string | undefined,
  readToolsAllow?: CronFailureRepairToolsAllowReader,
): CronFailureRepairGrant | undefined {
  const repairJobId = jobId?.trim();
  if (!repairJobId) {
    return undefined;
  }
  // SAFETY: This mint registers the fresh handle in the private WeakMap; redemption rejects copies.
  const grant = Object.freeze({}) as CronFailureRepairGrant;
  failureRepairGrants.set(
    grant,
    Object.freeze({ jobId: repairJobId, ...(readToolsAllow ? { readToolsAllow } : {}) }),
  );
  return grant;
}

/**
 * The failing job of the scheduler's own repair input. A forged handle, or a continuation built
 * from that input (stalled-turn recovery, transcript follow-up: another source tool), gets nothing.
 */
export function redeemCronFailureRepairGrant(
  grant: unknown,
  provenance: InputProvenance | undefined,
): CronFailureRepairTarget | undefined {
  return isCronFailureRepairInputProvenance(provenance) && typeof grant === "object" && grant
    ? failureRepairGrants.get(grant)
    : undefined;
}

export function isCronFailureRepairInputProvenance(
  provenance: InputProvenance | undefined,
): boolean {
  return provenance?.kind === "internal_system" && provenance.sourceTool === "cron_failure_repair";
}
