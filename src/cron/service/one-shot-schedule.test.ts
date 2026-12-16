import { describe, expect, it } from "vitest";
import type { CronJob } from "../types.js";
import { isCronOneShotContinuationJob, pendingOneShotFollowUpAtMs } from "./one-shot-schedule.js";

const oneShot = (sessionTarget: string, kind: "at" | "every" = "at") =>
  ({
    schedule: kind === "at" ? { kind, at: "2026-12-16T18:00:00Z" } : { kind, everyMs: 60_000 },
    payload: { kind: "agentTurn", message: "check whether the refund arrived" },
    sessionTarget,
  }) as Pick<CronJob, "schedule" | "payload" | "sessionTarget">;

describe("one-shot follow-ups", () => {
  it.each([
    ["current", "at", true],
    ["session:agent:main:telegram:direct:1", "at", true],
    ["isolated", "at", false],
    ["main", "at", false],
    ["current", "every", false],
  ] as const)("%s %s may rearm through next_check: %s", (target, kind, expected) => {
    expect(isCronOneShotContinuationJob(oneShot(target, kind))).toBe(expected);
  });

  it("keeps a current follow-up's next check pending after its run", () => {
    const job = {
      ...oneShot("current"),
      state: { lastRunAtMs: 1_000, nextRunAtMs: 61_000, pacedNextRunAtMs: 61_000 },
    } as unknown as CronJob;
    expect(pendingOneShotFollowUpAtMs(job, "ok")).toBe(61_000);
  });
});
