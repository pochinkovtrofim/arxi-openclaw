import { expectDefined } from "@openclaw/normalization-core";
import { assert, afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveCronAgentSessionKey,
  resolveCronRunSessionKeys,
} from "../cron/isolated-agent/session-key.js";
import {
  isFreshContextCronSessionTarget,
  resolveCronSessionTargetSessionKey,
} from "../cron/session-target.js";
import type { CronJob } from "../cron/types.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission.js";
import * as cronNotifications from "./server-cron-notifications.js";
import {
  addAgentTurnJob,
  createCronConfig,
  loadCronService,
  resetGatewayCronMocks,
  runCronIsolatedAgentTurnMock,
  runCronSessionTurnMock,
} from "./server-cron.test-support.js";

let state: ReturnType<typeof loadCronService>;
let cfg: ReturnType<typeof createCronConfig>;
beforeEach(({ task }) => {
  resetGatewayCronMocks();
  cfg = createCronConfig(`server-cron-session-target-${task.id}`);
  cfg.agents = { defaults: { systemAgent: { agentId: "main" } }, entries: { main: {}, ops: {} } };
  state = loadCronService(cfg);
});
afterEach(async () => {
  assert(typeof state.cron.stopAndDrain === "function", "Gateway cron drain is unavailable");
  await state.cron.stopAndDrain();
  // A refused run's failure alert is detached Gateway work that the cron drain does not join, and
  // it lazy-loads channel selection only after the test is over. This file must not end under it:
  // Vitest rejects a module fetch still pending at file end, and the failed modules stay cached
  // for the next file in this shared worker, which then fails at import.
  await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0), {
    timeout: 30_000,
    interval: 10,
  });
});

const opaqueKey = "agent:main:dingtalk:group:cid3tmd4xb19xjfk/wogxwy2a==";
it.each([
  [undefined, opaqueKey, "main", opaqueKey, "per-sender"],
  ["ops", "agent:main:main", "ops", "agent:ops:main", "per-sender"],
  ["main", "global", "main", "global", "global"],
  ["ops", "global", "ops", "global", "global"],
  ["main", "main", "main", "global", "global"],
  ["main", "global", "main", "agent:main:global", "per-sender"],
  ["main", "agent:main:global", "main", "agent:main:global", "global"],
] as const)(
  "routes agent=%s session=%s to %s/%s under %s scope",
  async (agentId, sessionKey, expectedAgentId, expectedSessionKey, scope) => {
    cfg.session = { ...cfg.session, scope };
    const job = await addAgentTurnJob(state, "custom-session", "hello", {
      agentId,
      sessionTarget: `session:${sessionKey}`,
    });

    await state.cron.run(job.id, "force");

    expect(runCronIsolatedAgentTurnMock).not.toHaveBeenCalled();
    const [options] = expectDefined(runCronSessionTurnMock.mock.calls[0], "session turn");
    expect(options).toMatchObject({
      agentId: expectedAgentId,
      sessionKey: expectedSessionKey,
      cronStorePath: state.storePath,
    });
  },
);

it("refuses a stored job whose explicit session belongs to another agent", async () => {
  onTestFinished(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
  const failureAlert = vi.spyOn(cronNotifications, "sendGatewayCronFailureAlert");
  try {
    const job = await addAgentTurnJob(state, "mismatched-session", "hello", {
      agentId: "main",
      sessionTarget: "session:agent:ops:scheduled-report",
      deleteAfterRun: false,
    });

    await state.cron.run(job.id, "force");

    expect(state.cron.getJob(job.id)?.state).toMatchObject({
      lastRunStatus: "error",
      lastError: expect.stringMatching(/session target belongs to another agent/i),
    });
    expect(runCronSessionTurnMock).not.toHaveBeenCalled();
    expect(runCronIsolatedAgentTurnMock).not.toHaveBeenCalled();
    expect(failureAlert).toHaveBeenCalledOnce();
  } finally {
    await Promise.allSettled(failureAlert.mock.results.map(({ value }) => value));
  }
});

it("runs a declared job in its named session on detached execution", async () => {
  cfg.cron = { ...cfg.cron, freshContextSessions: ["arxi-proactive-steward"] };
  const job = await addAgentTurnJob(state, "declared-session", "hello", {
    sessionTarget: "session:arxi-proactive-steward",
    declarationKey: "arxi:proactive-steward:main",
  });
  await state.cron.run(job.id, "force");
  // The detached run owns fresh context, held runs and conversation-owned failures.
  expect(runCronSessionTurnMock).not.toHaveBeenCalled();
  const options = expectDefined(
    runCronIsolatedAgentTurnMock.mock.calls[0],
    "declared turn",
  )[0] as unknown as { cfg: OpenClawConfig; job: CronJob };
  expect(options).toMatchObject({ sessionKey: "arxi-proactive-steward", job: { id: job.id } });
  expect(
    isFreshContextCronSessionTarget(
      options.cfg.cron?.freshContextSessions,
      options.job.sessionTarget,
    ),
  ).toBe(true);
});

// The isolated turn refuses a declared job before it starts unless its run key is the session its
// target names ("Bound automation session is mismatched."): Ro's agenda reminders and background
// jobs carry the Owner's main session as their result lane, never as their run session.
it.each([
  ["agenda reminder", "session:arxi-agenda", { kind: "at", at: new Date(1).toISOString() }],
  ["steward", "session:arxi-proactive-steward", { kind: "every", everyMs: 60_000 }],
] as const)(
  "runs a declared %s under the key its workspace binding accepts",
  async (_, target, schedule) => {
    const job = await addAgentTurnJob(state, "declared-reminder", "hello", {
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionTarget: target,
      schedule,
      declarationKey: `arxi:test:${target}`,
    });
    await state.cron.run(job.id, "force");
    const options = expectDefined(
      runCronIsolatedAgentTurnMock.mock.calls[0],
      "declared turn",
    )[0] as unknown as { cfg: OpenClawConfig; job: CronJob; agentId: string; sessionKey: string };
    const { agentSessionKey } = resolveCronRunSessionKeys({
      job: options.job,
      sessionKey: options.sessionKey,
      agentId: options.agentId,
      cfg: options.cfg,
    });
    expect(agentSessionKey).toBe(
      resolveCronAgentSessionKey({
        sessionKey: expectDefined(resolveCronSessionTargetSessionKey(target), "target"),
        agentId: options.agentId,
        cfg: options.cfg,
        mainKey: options.cfg.session?.mainKey,
      }),
    );
    expect(agentSessionKey).toBe(`agent:main:${target.slice("session:".length)}`);
  },
);

it.each(["current", "isolated"] as const)(
  "keeps %s turns on detached execution despite a captured result conversation",
  async (sessionTarget) => {
    const job = await addAgentTurnJob(state, "detached", "hello", {
      sessionTarget,
      sessionKey: "agent:main:captured-result",
    });
    await state.cron.run(job.id, "force");
    expect(runCronSessionTurnMock).not.toHaveBeenCalled();
    const [options] = expectDefined(runCronIsolatedAgentTurnMock.mock.calls[0], "detached turn");
    expect(options).toMatchObject({ trigger: "cron", sessionKey: `cron:${job.id}` });
  },
);
