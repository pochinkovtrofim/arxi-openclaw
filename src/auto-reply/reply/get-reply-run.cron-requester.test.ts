import { describe, expect, it, vi } from "vitest";
import {
  mintCronFailureRepairGrant,
  redeemCronFailureRepairGrant,
} from "./cron-failure-repair-grant.js";
import { createFailureRepairCronAuthority } from "./get-reply-run.cron-requester.js";

const repair = { kind: "internal_system", sourceTool: "cron_failure_repair" } as const;

describe("failure-repair automation grant", () => {
  it("belongs only to the scheduler's own repair input", () => {
    const grant = mintCronFailureRepairGrant(" job-1 ");
    expect(redeemCronFailureRepairGrant(grant, repair)).toEqual({ jobId: "job-1" });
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

  it("reads the failing job's own tools when the turn starts, not when it was queued", () => {
    const store = new Map<string, string[] | "all">([["job-1", ["ro_agenda"]]]);
    const reader = vi.fn(() => {
      const value = store.get("job-1");
      return Array.isArray(value) ? [...value] : value;
    });
    const target = redeemCronFailureRepairGrant(
      mintCronFailureRepairGrant("job-1", reader),
      repair,
    );
    expect(target).toEqual({ jobId: "job-1", readToolsAllow: reader });
    expect(reader).not.toHaveBeenCalled();
    const start = () =>
      createFailureRepairCronAuthority("run-1", target?.jobId, repair, target?.readToolsAllow)
        ?.managementEntitlement;
    // The Owner edits the job while the repair waits behind another turn.
    store.set("job-1", ["ro_device_browser"]);
    const entitlement = start();
    expect(entitlement).toEqual({
      source: "failure-repair",
      jobId: "job-1",
      toolsAllow: ["ro_device_browser"],
    });
    expect(
      entitlement?.source === "failure-repair" && Object.isFrozen(entitlement.toolsAllow),
    ).toBe(true);
    store.set("job-1", "all");
    expect(start()).toEqual({ source: "failure-repair", jobId: "job-1", toolsAllow: "all" });
    // A job deleted before the turn starts leaves the repair its job id and no job tools.
    store.delete("job-1");
    expect(start()).toEqual({ source: "failure-repair", jobId: "job-1" });
    // A turn that is not the scheduler's repair never reads the job.
    reader.mockClear();
    expect(createFailureRepairCronAuthority("run-1", "job-1", undefined, reader)).toBeUndefined();
    expect(reader).not.toHaveBeenCalled();
  });
});
