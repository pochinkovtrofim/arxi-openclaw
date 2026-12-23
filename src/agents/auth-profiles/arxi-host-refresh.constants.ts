/** Arxi's host keeps the real refresh token; the VM's credential carries this placeholder. */
export const ARXI_HOST_REFRESH_PLACEHOLDER = "arxi-host-refresh-v1";

/** Bound on one refresh at the Arxi host. An abandoned call spends no grant, so the claim rolls back. */
export const ARXI_HOST_REFRESH_DEADLINE_MS = 60_000;

/** How long a claim on a host refresh may stay pending before the next turn takes it over. */
export const ARXI_HOST_REFRESH_RECLAIM_MS = 90_000;
