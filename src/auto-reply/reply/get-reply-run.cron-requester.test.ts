import { describe, expect, it } from "vitest";
import {
  mintCronFailureRepairGrant,
  redeemCronFailureRepairGrant,
} from "./cron-failure-repair-grant.js";
import { createFailureRepairCronAuthority } from "./get-reply-run.cron-requester.js";

const repair = { kind: "internal_system", sourceTool: "cron_failure_repair" } as const;

describe("failure-repair automation grant", () => {
  it("belongs only to the scheduler's own repair input", () => {
    const grant = mintCronFailureRepairGrant(" job-1 ");
    expect(redeemCronFailureRepairGrant(grant, repair)).toBe("job-1");
    expect(redeemCronFailureRepairGrant(grant, undefined)).toBeUndefined();
    expect(mintCronFailureRepairGrant(" ")).toBeUndefined();
    // A continuation built from the repair turn keeps the grant but not its source.
    expect(
      redeemCronFailureRepairGrant(grant, {
        kind: "internal_system",
        sourceTool: "stalled-turn-recovery",
      }),
    ).toBeUndefined();
    expect(
      redeemCronFailureRepairGrant(grant, {
        kind: "external_user",
        sourceTool: "cron_failure_repair",
      }),
    ).toBeUndefined();
    // Reply options from a plugin or client can carry a job id or a copy, never the grant.
    for (const forged of ["job-1", {}, Object.freeze({ ...grant }), { jobId: "job-1" }, null]) {
      expect(redeemCronFailureRepairGrant(forged, repair)).toBeUndefined();
    }
  });

  it("manages only the failing job on the exact run", () => {
    expect(createFailureRepairCronAuthority("run-1", "job-1", repair)).toMatchObject({
      runId: "run-1",
      callerOrigin: { kind: "unknown" },
      managementEntitlement: { source: "failure-repair", jobId: "job-1" },
    });
    expect(
      createFailureRepairCronAuthority("run-1", "job-1", { kind: "external_user" }),
    ).toBeUndefined();
  });
});
