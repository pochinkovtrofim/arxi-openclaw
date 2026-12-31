// The scheduler's repair turn through a real Gateway: its request, its owner route and its grant.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { bindCronManagementGrant } from "../agents/cron-creator-authority-context.js";
import { withPreparedEmbeddedGatewayTools } from "../agents/embedded-agent-runner/run/attempt-gateway-tools.js";
import * as routedReplies from "../auto-reply/reply/route-reply.js";
import { resetConfigRuntimeState } from "../config/config.js";
import type * as CronDelivery from "../cron/delivery.js";
import {
  cleanupCronTestRun,
  makeCronJob,
  runCronJobAndWaitForFinished,
} from "./server-cron.events.test-support.js";
import { installCronRepairTurn } from "./server.cron-repair-turn.test-support.js";
import { registerCronRepairCases } from "./server.cron-repair.cases.js";
import { expectCronJobIdFromResponse } from "./server.cron.assertions.test-support.js";
import {
  connectOk,
  cronIsolatedRun,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  rpcReq,
  startServerWithClient,
  testState,
  writeSessionStore,
} from "./test-helpers.js";
import { gatewayReplyMock } from "./test-helpers.runtime-state.js";

// mock-isolation: Synthetic model only; repair turns keep real session-event admission.
vi.mock("../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));

const sendCronAnnouncePayloadStrictMock = vi.hoisted(() =>
  vi.fn<typeof CronDelivery.sendCronAnnouncePayloadStrict>(async ({ payload }) => ({
    status: "sent",
    payloads: Array.isArray(payload) ? payload : [payload],
  })),
);

vi.mock("../cron/delivery.js", async () => {
  const actual = await vi.importActual<typeof CronDelivery>("../cron/delivery.js");
  return { ...actual, sendCronAnnouncePayloadStrict: sendCronAnnouncePayloadStrictMock };
});

installGatewayTestHooks({ scope: "suite" });
let suiteRoot: string;
let caseId = 0;
let caseDir: string;
let activeCronRun: Parameters<typeof cleanupCronTestRun>[0] | undefined;

async function startCronClient() {
  const { server, ws } = await startServerWithClient();
  Object.assign(expectDefined(activeCronRun, "cron setup"), { server, ws });
  await connectOk(ws);
  return {
    request: (method: string, params: Record<string, unknown>, timeoutMs?: number) =>
      rpcReq(ws, method, params, timeoutMs),
    run: (jobId: string) => runCronJobAndWaitForFinished(ws, jobId),
  };
}

describe("gateway cron failure repair", () => {
  beforeAll(async () => {
    suiteRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gw-cron-repair-"));
    await Promise.all([
      import("../config/config.js"),
      import("./server-cron.js"),
      import("./server-methods/cron.js"),
    ]);
  });

  afterAll(async () => {
    await fs.rm(suiteRoot, { recursive: true, force: true, maxRetries: 10 });
  });

  beforeEach(async () => {
    vi.useRealTimers();
    sendCronAnnouncePayloadStrictMock.mockClear();
    activeCronRun = { prevSkipCron: process.env.OPENCLAW_SKIP_CRON };
    process.env.OPENCLAW_SKIP_CRON = "0";
    caseDir = path.join(suiteRoot, `case-${caseId++}`);
    const storePath = path.join(caseDir, "cron", "jobs.json");
    await fs.mkdir(path.dirname(storePath), { recursive: true });
    testState.cronStorePath = storePath;
    testState.sessionConfig = undefined;
    testState.cronEnabled = false;
    testState.cronTriggersEnabled = undefined;
  });

  afterEach(async () => {
    const run = activeCronRun;
    activeCronRun = undefined;
    if (run) {
      await cleanupCronTestRun(run);
    }
    testState.sessionStorePath = undefined;
    testState.sessionConfig = undefined;
    resetConfigRuntimeState();
  });

  registerCronRepairCases(() => caseDir, startCronClient, sendCronAnnouncePayloadStrictMock);

  test.for(["success", "error", "help"] as const)(
    "sends an owner-topic failure notice once while the same failure repeats (turn %s)",
    { timeout: 45_000 },
    async (outcome, { signal }) => {
      testState.cronEnabled = true;
      const group = "-100155462274";
      const ownerSessionKey = `agent:main:telegram:group:${group}:topic:42`;
      const hour = new Date().getUTCHours();
      testState.sessionStorePath = path.join(caseDir, "sessions.json");
      await writeSessionStore({
        agentId: "main",
        entries: {
          [ownerSessionKey]: {
            sessionId: "owner-topic-session",
            updatedAt: Date.now(),
            chatType: "group",
            deliveryContext: { channel: "telegram", to: group, threadId: 42 },
            lastChannel: "telegram",
            lastTo: group,
            lastThreadId: 42,
          },
        },
      });
      const { request, run } = await startCronClient();
      // The retired heartbeat is an ordinary automation; its window and target must
      // not constrain an independent repair turn in the owner's conversation.
      const proactive = await request(
        "cron.add",
        makeCronJob("Independent periodic check", {
          schedule: { kind: "every", everyMs: 3_600_000 },
          sessionTarget: "isolated",
          payload: { kind: "agentTurn", message: "Check pending work." },
          delivery: { mode: "none" },
          activeHours: {
            start: `${String((hour + 2) % 24).padStart(2, "0")}:00`,
            end: `${String((hour + 3) % 24).padStart(2, "0")}:00`,
            timezone: "UTC",
          },
          idleOnly: true,
        }),
      );
      expect(proactive.ok, JSON.stringify(proactive.error ?? null)).toBe(true);
      await prepareGatewayReplyRuntimeForTest({ force: true });
      const repairTurnStarted = createDeferred();
      const finishRepairTurn = createDeferred();
      const help = "Where can I find the meeting sync instructions?";
      using chatDelivery = vi.spyOn(routedReplies, "routePreparedReply").mockResolvedValue({
        ok: true,
        delivered: true,
      });
      using blockDelivery = vi.spyOn(routedReplies, "routeReply").mockResolvedValue({
        ok: true,
        delivered: true,
      });
      let repairAuthority: unknown;
      const repairTurn = installCronRepairTurn(async (params, admittedRunContext) => {
        // Internal events share the queue policy with followups but already own this run id.
        expect(params.cronCreatorAuthorityCapability?.runId).toBe(params.runId);
        // The automations tool this turn builds manages only its failing job (#1291).
        repairAuthority = {
          capability: params.cronCreatorAuthorityCapability,
          toolGrantJobId: await withPreparedEmbeddedGatewayTools(
            {
              admittedRunContext,
              agentId: "main",
              sessionKey: params.sessionKey ?? "",
              sessionId: params.sessionId,
              agentHarnessId: "pi",
            },
            async () => bindCronManagementGrant(params.runId)?.repairJobId,
          ),
        };
        await params.onAgentEvent?.({
          stream: "compaction",
          data: { phase: "end", completed: true, qualityDegraded: true },
        });
        await params.onAgentEvent?.({ stream: "compaction", data: { phase: "context_bounded" } });
        repairTurnStarted.resolve();
        await finishRepairTurn.promise;
        if (outcome === "help") {
          return help;
        }
        return outcome === "error" ? { error: "The model provider timed out." } : "NO_REPLY";
      });
      cronIsolatedRun.mockResolvedValue({ status: "error", error: "scripts/sync.md is missing" });
      const added = await request(
        "cron.add",
        makeCronJob("meeting sync", {
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "agentTurn",
            message: "Follow scripts/sync.md.",
            toolsAllow: ["read", "arxi_device_browser"],
          },
          delivery: { mode: "announce", channel: "telegram", to: group, threadId: 42 },
          owner: { agentId: "main", sessionKey: ownerSessionKey },
        }),
      );
      expect(added.ok, JSON.stringify(added.error ?? null)).toBe(true);
      const jobId = expectCronJobIdFromResponse(added);

      try {
        await run(jobId);
        await withinTest(repairTurnStarted.promise, signal);
        expect(sendCronAnnouncePayloadStrictMock).not.toHaveBeenCalled();
        expect(gatewayReplyMock).toHaveBeenCalledOnce();
        // The owner topic's own session and route, as a host system turn: no periodic-job session.
        expect(repairTurn.context()).toMatchObject({
          SessionKey: ownerSessionKey,
          InternalTurnSource: "event",
          InputProvenance: { kind: "internal_system", sourceTool: "cron_failure_repair" },
          OriginatingChannel: "telegram",
          OriginatingTo: group,
          MessageThreadId: 42,
          BodyForAgent: expect.stringContaining("Automation repair request from the scheduler"),
        });
        expect(repairAuthority).toMatchObject({
          // The job's own tools as its store holds them when the turn starts.
          capability: {
            managementEntitlement: {
              source: "failure-repair",
              jobId,
              toolsAllow: ["read", "ro_device_browser"],
            },
          },
          toolGrantJobId: jobId,
        });

        // A subsequent failure while the repair runs alerts its owner once in the same topic.
        await run(jobId);
        await vi.waitFor(() => expect(sendCronAnnouncePayloadStrictMock).toHaveBeenCalledOnce());
        expect(sendCronAnnouncePayloadStrictMock.mock.calls[0]?.[0]).toMatchObject({
          jobId,
          target: { channel: "telegram", to: group, threadId: 42 },
          nativeDeliveryPurpose: "cron_failure_alert",
        });
        await run(jobId);
        const pending = await request("cron.get", { id: jobId });
        expect(pending.ok).toBe(true);
        expect(pending.payload).toMatchObject({
          state: { consecutiveErrors: 3, lastFailureNotificationDeliveryStatus: "not-requested" },
        });
        expect(sendCronAnnouncePayloadStrictMock).toHaveBeenCalledOnce();
        expect(gatewayReplyMock).toHaveBeenCalledOnce();
        expect(cronIsolatedRun).toHaveBeenCalledTimes(3);
        expect(blockDelivery).not.toHaveBeenCalled();
      } finally {
        finishRepairTurn.resolve();
      }
      if (outcome === "help") {
        await vi.waitFor(() => expect(chatDelivery).toHaveBeenCalledOnce());
        expect(chatDelivery.mock.calls[0]?.[0]).toMatchObject({
          channel: "telegram",
          to: group,
          threadId: 42,
          plan: { payload: { text: help } },
        });
      } else {
        expect(chatDelivery).not.toHaveBeenCalled();
      }
      // Completion of the repair cannot cause a second alert for the same failure.
      await run(jobId);
      expect(sendCronAnnouncePayloadStrictMock).toHaveBeenCalledOnce();
      expect(gatewayReplyMock).toHaveBeenCalledOnce();
    },
  );
});
