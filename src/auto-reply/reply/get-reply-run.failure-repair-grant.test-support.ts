import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import type { CronCreatorAuthorityCapability } from "../../gateway/cron-creator-authority-grant.types.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { publicReplyOptions } from "../public-reply-options.js";
import { runReplyAgent } from "./agent-runner-run.js";
import { mintCronFailureRepairGrant } from "./cron-failure-repair-grant.js";
import {
  executeQueuedFollowupTurnForTest,
  getFollowupTurnTestState,
  resetFollowupTurnTestState,
} from "./followup-turn-execution.test-support.js";
import type { runPreparedReply } from "./get-reply-run.js";
import { createOwnerIngress } from "./get-reply-run.owner-ingress.test-support.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import { enqueueFollowupRun, scheduleFollowupDrain } from "./queue.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";
import type { FollowupRun } from "./queue/types.js";

type ReplyRunParams = Parameters<typeof runPreparedReply>[0];
const repair: InputProvenance = { kind: "internal_system", sourceTool: "cron_failure_repair" };

function forgedCapability(): CronCreatorAuthorityCapability {
  return {
    runId: "forged-run",
    callerOrigin: { kind: "local" },
    signal: new AbortController().signal,
    grantTokens: new Set(),
    managementEntitlement: { source: "operator" },
    active: true,
    abort: () => {},
  };
}

/** The repair turn's job grant reaches the run and its queued execution only from the host. */
export function registerFailureRepairGrantCases(params: {
  runPrepared: (overrides: Partial<ReplyRunParams>) => ReturnType<typeof runPreparedReply>;
}) {
  it.each([
    ["scheduler", repair, true],
    // A plugin's reply options carry the job, a copied handle and a whole capability.
    ["plugin", repair, false],
    // A continuation keeps the scheduler's grant but not its source.
    ["continuation", { kind: "internal_system", sourceTool: "stalled-turn-recovery" }, false],
  ] as const)(
    "grants a queued repair turn its failing job only from the scheduler: %s",
    async (source, provenance, granted) => {
      resetFollowupTurnTestState();
      let storedTools: readonly string[] | undefined = ["ro_agenda"];
      const ingress = createOwnerIngress(
        "non-owner",
        "telegram",
        "Automation repair request",
        `${source}-repair`,
      );
      ingress.ctx.InputProvenance = provenance;
      ingress.sessionCtx.InputProvenance = provenance;
      const key = expectDefined(ingress.sessionKey, "repair session key");
      const opts: InternalGetReplyOptions = {
        ...ingress.opts,
        ...(source === "plugin"
          ? publicReplyOptions({
              runId: ingress.opts.runId,
              ...({
                cronFailureRepairJobId: "job-1",
                cronFailureRepair: Object.freeze({}),
                cronCreatorAuthorityCapability: forgedCapability(),
              } as object),
            })
          : { cronFailureRepair: mintCronFailureRepairGrant("job-1", () => storedTools) }),
      };
      let immediate: CronCreatorAuthorityCapability | undefined;
      let queuedSource: FollowupRun | undefined;
      vi.mocked(runReplyAgent).mockImplementationOnce(async ({ followupRun, opts: runOpts }) => {
        immediate = runOpts?.cronCreatorAuthorityCapability;
        queuedSource = {
          ...followupRun,
          controllerInput: undefined,
          controllerClaim: undefined,
          turnAdoptionLifecycle: undefined,
          sourceTurnId: "queued-repair",
          messageId: "queued-repair",
        };
        const settings = {
          mode: "followup" as const,
          debounceMs: 0,
          cap: 20,
          dropPolicy: "summarize" as const,
        };
        expect(enqueueFollowupRun(key, queuedSource, settings, "none", undefined, false)).toBe(
          true,
        );
        return undefined;
      });
      let queued: CronCreatorAuthorityCapability | undefined;
      getFollowupTurnTestState().execute.mockImplementation(async (turn) => {
        queued = turn.opts.cronCreatorAuthorityCapability;
        return { runId: turn.opts.runId, outcome: { kind: "rejected", payload: { text: "done" } } };
      });
      try {
        await params.runPrepared({ ...ingress, opts });
        expect(immediate?.managementEntitlement).toEqual(
          granted
            ? { source: "failure-repair", jobId: "job-1", toolsAllow: ["ro_agenda"] }
            : undefined,
        );
        // The Owner changes the job's tools while the repair waits behind the active turn.
        storedTools = ["ro_device_browser"];
        scheduleFollowupDrain(key, async (run) => {
          await executeQueuedFollowupTurnForTest(run, {
            runId: `queued-${source}-repair`,
            admit: false,
            opts,
          });
        });
        await expectDefined(queuedSource?.controllerInput, "queued source").settlement.promise;
        await vi.waitFor(() => expect(getExistingFollowupQueue(key)).toBeUndefined(), {
          timeout: 10_000,
        });
        expect(getFollowupTurnTestState().execute).toHaveBeenCalledOnce();
        expect(queued?.managementEntitlement).toEqual(
          granted
            ? { source: "failure-repair", jobId: "job-1", toolsAllow: ["ro_device_browser"] }
            : undefined,
        );
        expect(queued?.runId).toBe(granted ? `queued-${source}-repair` : undefined);
      } finally {
        clearFollowupQueue(key, "reset");
      }
    },
  );
}
