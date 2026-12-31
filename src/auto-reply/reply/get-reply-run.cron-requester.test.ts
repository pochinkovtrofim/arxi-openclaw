import { describe, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../../channels/message-access/host-ingress.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { bindCommandOwnerAuthority, getCommandOwnerAuthority } from "../command-owner-authority.js";
import {
  mintCronFailureRepairGrant,
  redeemCronFailureRepairGrant,
} from "./cron-failure-repair-grant.js";
import { createFailureRepairCronAuthority } from "./get-reply-run.cron-requester.js";
import {
  bindQueuedPersonalCronEditor,
  createReplyCronAuthorityFactory,
  logReplyCronOwnerWithoutAuthority,
  resolveReplyCronChannelRequester,
} from "./get-reply-run.cron-requester.js";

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

const logInfo = vi.hoisted(() => vi.fn());
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => ({
      ...actual.createSubsystemLogger(name),
      info: logInfo,
    }),
  };
});
const recordedReason = (context: object, params: { channel: string; accountId?: string }) => {
  logInfo.mockClear();
  logReplyCronOwnerWithoutAuthority(context, params);
  expect(logInfo).toHaveBeenCalledOnce();
  const [message, fields] = logInfo.mock.calls[0] ?? [];
  expect(message).toBe("cron: owner turn without management authority");
  expect(fields).toMatchObject({ channel: params.channel });
  return (fields as { reason?: string } | undefined)?.reason;
};

it.each(
  ["telegram", "discord", "slack"].flatMap((channel) =>
    ["default", "work"].map((accountId) => ({ channel, accountId })),
  ),
)(
  "captures a configured $channel owner through the real host ingress ($accountId)",
  ({ channel, accountId }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const host = createHostIngressFixture(channel, {
        commands: { ownerAllowFrom: [`${channel}:123`] },
      });
      try {
        const message = ingressMessage(channel, `agent:main:${channel}:direct:123`, "123", {
          accountId: accountId === "default" ? undefined : accountId,
        });
        const channelIngress = await host.ingress.resolveStable(
          ingressInput(message, { identity: { authentication: "verified" } }),
        );
        const context = host.buildContext({ ...message, channelIngress });
        const authority = getCommandOwnerAuthority(context);
        expect(authority?.isCurrent()).toBe(true);
        expect(authority?.channelPrincipal).toEqual({
          channelId: channel,
          accountId,
          senderId: "123",
        });
        const params = {
          channel,
          senderId: "123",
          accountId: accountId === "default" ? undefined : accountId,
          replyAccountId: "other",
        };
        expect(resolveReplyCronChannelRequester(context, params)).toEqual({
          version: 1,
          channel,
          accountId,
          senderId: "123",
        });
        expect(
          resolveReplyCronChannelRequester(context, { ...params, accountId: "other" }),
        ).toBeUndefined();
        expect(
          resolveReplyCronChannelRequester(context, { ...params, senderId: "other" }),
        ).toBeUndefined();
        expect(
          resolveReplyCronChannelRequester(context, { ...params, channel: "other" }),
        ).toBeUndefined();
        expect(recordedReason(context, { channel: "other" })).toBe("ingress-identity-mismatch");
        host.retire();
        expect(resolveReplyCronChannelRequester(context, params)).toBeUndefined();
        expect(recordedReason(context, params)).toBe("owner-revoked");
      } finally {
        host.retire();
      }
    }),
);

it("restores only the original verified human’s personal edits on a queued run", () => {
  const source = (id: string, scopes: string[]) =>
    createTestOperatorAuthority({ profileId: id, canonicalIdentity: { profileId: id }, scopes });
  const resume = bindQueuedPersonalCronEditor("alice");
  expect(resume?.("queued", source("alice", ["operator.write"]))).toMatchObject({
    personalProfileId: "alice",
    personalEditsOnly: true,
  });
  expect(resume?.("queued", source("bob", ["operator.admin"]))).toBeUndefined();
  expect(resume?.("queued", source("alice", ["operator.read"]))).toBeUndefined();
  expect(resume?.("queued")).toBeUndefined();
});

it.each([undefined, "", "   ", "123"])("rejects an unbound Telegram sender %s", (senderId) => {
  expect(
    resolveReplyCronChannelRequester({}, { channel: "telegram", accountId: "work", senderId }),
  ).toBeUndefined();
});

it.each(["telegram", "discord", "slack"])("rejects an unbound %s owner", (channel) => {
  expect(
    resolveReplyCronChannelRequester({}, { channel, senderId: "123", accountId: "work" }),
  ).toBeUndefined();
  expect(recordedReason({}, { channel, accountId: "work" })).toBe("ingress-identity-unbound");
});

it.each([
  ["linked to a non-admin profile", ["operator.write"], false],
  ["admitted as the owner principal", ["operator.admin"], true],
  ["on an asserted channel (no admitted grant)", undefined, true],
] as const)("mints channel-owner management for an owner %s: %s", (_label, scopes, mints) => {
  const context = {};
  bindCommandOwnerAuthority(context, {
    channelPrincipal: { channelId: "discord", accountId: "default", senderId: "123" },
    ...(scopes
      ? {
          operatorAuthority: createTestOperatorAuthority({
            profileId: "person",
            scopes: [...scopes],
          }),
        }
      : {}),
    isCurrent: () => true,
  });
  const params = { channel: "discord", senderId: "123" };
  const factory = createReplyCronAuthorityFactory(context, params);
  expect(factory?.("run-1")?.managementEntitlement).toEqual(
    mints ? { source: "channel-owner" } : undefined,
  );
  if (!mints) {
    expect(recordedReason(context, params)).toBe("grant-without-manage");
  }
});
