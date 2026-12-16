import { describe, expect, it } from "vitest";
import { resolveCronJobToolPolicyContext } from "../../cron/job-tool-policy-context.js";
import { resolveCronRunToolsAllow } from "../../cron/tools-allow.js";
import type { CronStoredJob } from "../../cron/types.js";
import { resolveReplyScheduledToolPolicy } from "./agent-runner-run-params.js";
import type { FollowupRun } from "./queue.js";

const binding = {
  name: "apps__app_call",
  serverName: "apps",
  operation: "tool",
  toolName: "app_call",
} as const;

const job = {
  id: "job-1",
  payload: { kind: "agentTurn", message: "Draft today's post.", toolsAllow: ["apps__app_call"] },
  scheduledToolPolicy: { version: 1, mode: "trusted" },
  toolsAllowProvenance: {
    version: 1,
    source: "authenticated-requester",
    mcpToolBindings: [binding],
  },
} as unknown as CronStoredJob;

describe("a scheduled turn in a named session", () => {
  it("keeps the job's MCP identities, as its detached run does", () => {
    const automation = { job, assertCurrent: () => {} };
    const policy = resolveReplyScheduledToolPolicy({
      scheduledAutomation: automation,
    } as unknown as Pick<FollowupRun["run"], "scheduledAutomation" | "scheduledToolPolicy">);
    expect(policy).toMatchObject({ mcpToolBindings: [binding] });
    expect(policy).toEqual(resolveCronJobToolPolicyContext(job, resolveCronRunToolsAllow(job)));
  });
});
