import { describe, expect, it } from "vitest";
import { exactToolGrant } from "../shared/tool-grant.js";
import { createAccountCronScheduledToolPolicy } from "./scheduled-tool-policy.js";
import { assertCronScriptToolScopes } from "./script-activation.js";
import {
  cronJobNeedsCreatorReauthorization,
  readCronFailureRepairToolsAllow,
  resolveCronFailureRepairToolsAllow,
} from "./tools-allow.js";
import type { CronStoredJob } from "./types.js";

describe("cron job creator reauthorization detection", () => {
  const accountPolicy = createAccountCronScheduledToolPolicy({
    ownerSessionKey: "agent:ailybot:telegram:direct:alex",
    ownerAccountId: "ailybot",
  });
  const base = {
    payload: { kind: "agentTurn" as const, toolsAllow: ["exec"] as string[] },
    scheduledToolPolicy: accountPolicy,
    owner: { sessionKey: "agent:ailybot:telegram:direct:alex", accountId: "ailybot" },
  };

  it("flags a DM-key account job with no recorded origin", () => {
    expect(cronJobNeedsCreatorReauthorization({ job: base })).toBe(true);
    expect(
      cronJobNeedsCreatorReauthorization({ job: { ...base, toolsAllowProvenance: undefined } }),
    ).toBe(true);
  });

  it("does not flag a job with a recorded external creator origin", () => {
    expect(
      cronJobNeedsCreatorReauthorization({
        job: {
          ...base,
          toolsAllowProvenance: { callerOrigin: { kind: "external", channel: "telegram" } },
        },
      }),
    ).toBe(false);
  });

  it("does not flag a job with a recorded local creator origin", () => {
    const localOriginJob = {
      ...base,
      toolsAllowProvenance: { callerOrigin: { kind: "local" as const } },
    };
    expect(cronJobNeedsCreatorReauthorization({ job: localOriginJob })).toBe(false);
  });

  it("does not flag a group-key owner (the key resolves a channel)", () => {
    const groupPolicy = createAccountCronScheduledToolPolicy({
      ownerSessionKey: "agent:ailybot:telegram:group:-1004461251264",
      ownerAccountId: "ailybot",
    });
    expect(
      cronJobNeedsCreatorReauthorization({
        job: {
          ...base,
          scheduledToolPolicy: groupPolicy,
          owner: {
            sessionKey: "agent:ailybot:telegram:group:-1004461251264",
            accountId: "ailybot",
          },
        },
      }),
    ).toBe(false);
  });

  it("does not flag trusted-mode jobs or the default account", () => {
    expect(
      cronJobNeedsCreatorReauthorization({
        job: {
          ...base,
          scheduledToolPolicy: { version: 1, mode: "trusted" },
          owner: { sessionKey: "agent:ailybot:telegram:direct:alex", accountId: "ailybot" },
        },
      }),
    ).toBe(false);
    const defaultPolicy = createAccountCronScheduledToolPolicy({
      ownerSessionKey: "agent:main:telegram:direct:alex",
      ownerAccountId: "default",
    });
    expect(
      cronJobNeedsCreatorReauthorization({
        job: {
          ...base,
          scheduledToolPolicy: defaultPolicy,
          owner: { sessionKey: "agent:main:telegram:direct:alex", accountId: "default" },
        },
      }),
    ).toBe(false);
  });

  it("does not flag jobs without a tool cap", () => {
    expect(
      cronJobNeedsCreatorReauthorization({ job: { ...base, payload: { kind: "agentTurn" } } }),
    ).toBe(false);
  });

  it("flags a retained cap only when the job still constructs agent tools", () => {
    const command = { ...base, payload: { kind: "command", argv: ["true"], toolsAllow: ["exec"] } };
    expect(cronJobNeedsCreatorReauthorization({ job: command })).toBe(false);
    expect(
      cronJobNeedsCreatorReauthorization({
        job: { ...command, trigger: { script: "return { fire: false };" } },
      }),
    ).toBe(true);
  });
});

describe("a failing job's own tools for its repair turn", () => {
  const job = (toolsAllow?: string[], extra: Partial<CronStoredJob["payload"]> = {}) =>
    ({
      id: "job-1",
      payload: { kind: "agentTurn", message: "Check.", toolsAllow, ...extra },
    }) as CronStoredJob;

  it("names an unrestricted job as all, never as an empty list", () => {
    expect(resolveCronFailureRepairToolsAllow(job())).toBe("all");
    expect(resolveCronFailureRepairToolsAllow(job(["*"]))).toBe("all");
    expect(resolveCronFailureRepairToolsAllow(job(["ro_agenda", "*"]))).toBe("all");
  });

  it("keeps a finite list as the run's policy reads it", () => {
    expect(resolveCronFailureRepairToolsAllow(job(["ro_device_browser"]))).toEqual([
      "ro_device_browser",
    ]);
    // Older automations keep the old Ro tool names; the run grants the new tools for them.
    expect(resolveCronFailureRepairToolsAllow(job([" Arxi_Device_Browser ", "read"]))).toEqual([
      "ro_device_browser",
      "read",
    ]);
    expect(resolveCronFailureRepairToolsAllow(job([]))).toEqual([]);
  });

  it("reads the stored job when the turn starts, and nothing once it is gone", () => {
    const jobs = new Map([["job-1", job(["ro_agenda"])]]);
    const read = () =>
      readCronFailureRepairToolsAllow(() => ({ cron: { getJob: (id) => jobs.get(id) } }), "job-1");
    jobs.set("job-1", job(["ro_device_browser"]));
    expect(read()).toEqual(["ro_device_browser"]);
    jobs.delete("job-1");
    expect(read()).toBeUndefined();
    expect(readCronFailureRepairToolsAllow(undefined, "job-1")).toBeUndefined();
  });
});

it("admits a read-only condition with an exact session tool grant", () => {
  expect(() =>
    assertCronScriptToolScopes(
      { scopes: ["operator.sessions.read"] },
      exactToolGrant(["sessions_list"]),
    ),
  ).not.toThrow();
});
