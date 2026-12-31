import { expect, it } from "vitest";
import { makeCronJob } from "../delivery.test-helpers.js";
import { makeCronStreamSandboxTarget } from "../stream-sandbox.test-support.js";
import type { CronSchedule, CronToolsAllowProvenance } from "../types.js";
import { projectCronJobThroughStorageCodec as project, rowToCronJob } from "./row-codec.js";

const stream: CronSchedule = {
  kind: "stream",
  command: ["node", "events.mjs"],
  cwd: "/repo",
  mode: "match",
  match: "^ready:",
  batchMs: 100,
  maxBatchBytes: 2_048,
};
const operator = { profileId: "profile-ada", scopes: ["operator.write"], assignedRole: null };
const target = makeCronStreamSandboxTarget();

function decode(job: Record<string, unknown> & { id: string }) {
  return rowToCronJob(
    { job_id: job.id, state_json: "{}", updated_at: 1, runtime_updated_at_ms: 1 },
    job,
  );
}

it.each([
  ["missing target", undefined],
  ["unsupported backend", { ...target, backendId: "ssh" }],
  ["missing session identity", { ...target, sessionId: "" }],
  [
    "missing grant observation",
    { ...target, operatorSource: { kind: "gateway", snapshot: operator } },
  ],
  [
    "malformed grant",
    { ...target, operatorSource: { kind: "gateway", snapshot: { ...operator, grant: {} } } },
  ],
])("rejects a persisted sandbox stream with %s", (_, streamSandbox) => {
  expect(
    decode({ ...makeCronJob({}), schedule: { ...stream, kind: "sandbox-stream" }, streamSandbox }),
  ).toBeNull();
});

it("requires the persisted sandbox discriminator and preserves the private target", () => {
  const job = { ...makeCronJob({ schedule: structuredClone(stream) }), streamSandbox: target };
  expect(decode(job)).toBeNull();
  expect(decode({ ...job, schedule: { ...job.schedule, kind: "sandbox-stream" } })).toMatchObject({
    schedule: job.schedule,
    streamSandbox: target,
  });
  const projected = project(job);
  expect(projected.streamSandbox).toEqual(target);
  expect(projected.streamSandbox).not.toBe(target);
  expect(projected.streamSandbox?.operatorSource).not.toBe(target.operatorSource);
});

it("round-trips a paced stream without aliasing input config or runtime state", () => {
  const triggerState = { cursor: { position: 7 }, items: ["first"] };
  const input = makeCronJob({
    schedule: structuredClone(stream),
    pacing: { min: "15m", max: "4h" },
    state: { lastStatus: "ok", triggerState, nextRunAtMs: 123_000 },
  });
  const before = structuredClone(input);
  const projected = project(input);

  expect(projected.schedule).toStrictEqual(stream);
  expect(projected.pacing).toStrictEqual(input.pacing);
  expect(projected.state).toStrictEqual({ ...input.state, lastRunStatus: "ok" });
  expect(input).toStrictEqual(before);
  expect(Object.is(projected.schedule, input.schedule)).toBe(false);
  expect(Object.is(projected.pacing, input.pacing)).toBe(false);
  expect(Object.is(projected.state, input.state)).toBe(false);
  expect(Object.is(projected.state.triggerState, triggerState)).toBe(false);
  triggerState.cursor.position = 9;
  triggerState.items.push("second");
  expect(projected.state.triggerState).toStrictEqual(before.state.triggerState);
});

it("quarantines malformed native process authority rather than dropping its private fence", () => {
  const native = {
    ...makeCronJob({ schedule: structuredClone(stream) }),
    streamOperatorSource: {},
  };
  expect(decode(native)).toBeNull();
});

it("round-trips the creator account and scheduled authority through canonical job JSON", () => {
  const owner = {
    agentId: "main",
    sessionKey: "agent:main:discord:group:ops",
    accountId: "work",
  };
  const scheduledToolPolicy = {
    version: 1 as const,
    mode: "account" as const,
    ownerSessionKey: owner.sessionKey,
    ownerAccountId: owner.accountId,
  };
  const job = project(
    makeCronJob({
      owner,
      payload: { kind: "agentTurn", message: "run", toolsAllow: ["write"] },
      scheduledToolPolicy,
    }),
  );
  expect(job.owner).toEqual(owner);
  expect(job.scheduledToolPolicy).toEqual(scheduledToolPolicy);
});

it("round-trips store-private scheduled caller origin and MCP identities without a column", () => {
  const mcpToolBindings = [
    { name: "mail__read", serverName: "mail", operation: "tool" as const, toolName: "read" },
  ];
  const job = project({
    ...makeCronJob({}),
    toolsAllowProvenance: {
      version: 1,
      source: "final-executable-surface",
      callerOrigin: { kind: "local" },
      mcpToolBindings,
    },
  });
  expect(job.toolsAllowProvenance?.callerOrigin).toEqual({ kind: "local" });
  expect(job.toolsAllowProvenance?.mcpToolBindings).toEqual(mcpToolBindings);
});

it.each(["final-executable-surface", "authenticated-requester"] as const)(
  "round-trips private %s provenance through canonical job JSON",
  (source) => {
    const channelRequester = {
      version: 1 as const,
      channel: "discord",
      accountId: "work",
      senderId: "123456789012345678",
    };
    const provenance: CronToolsAllowProvenance =
      source === "final-executable-surface"
        ? { version: 1, source, callerOrigin: { kind: "local" }, channelRequester }
        : { version: 1, source, channelRequester };
    const job = project({ ...makeCronJob({}), toolsAllowProvenance: provenance });
    expect(job.toolsAllowProvenance).toEqual(provenance);
  },
);
