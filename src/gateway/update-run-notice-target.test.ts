import { expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SessionDeliveryRoute } from "../infra/session-delivery-queue.records.js";
import { createUpdateRun, getUpdateRun } from "../infra/update-run-ledger.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import { linkUserChannelIdentity } from "../state/user-channel-identities.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import * as noticeTransport from "./server-restart-sentinel-notice.js";
import { createRestartSentinelSessionFixture } from "./server-restart-sentinel.test-support.js";
import {
  authorizeUpdateRunNoticeTarget,
  resolveUpdateRunNoticeTarget,
} from "./update-run-notice-target.js";
import { createUpdateRunNotifier } from "./update-run-notice.runtime.js";

it("authorizes linked admins through Telegram's direct-recipient grammar and current grant", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.js",
    });
    const previous = captureActivePluginRegistrySnapshot();
    using _ = { [Symbol.dispose]: () => rollbackStagedPluginRegistry(previous) };
    stageActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", plugin: telegramPlugin, source: "test" }]),
      null,
      "default",
    );
    const cfg: OpenClawConfig = {
      channels: { telegram: { defaultAccount: "team", accounts: { team: {} } } },
      gateway: {
        auth: { identityScopes: { "ada@example.test": ["operator.admin"] } },
        roles: {
          default: "member",
          definitions: {
            admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
            member: { scopes: ["operator.read"], agents: "*", sessions: { others: "view" } },
          },
        },
      },
    };
    const senderId = "123456789012345678";
    const profile = ensureProfileForEmail("ada@example.test");
    setUserProfileRole(profile.id, "admin");
    linkUserChannelIdentity(profile.id, { channelId: "telegram", accountId: "team", senderId });
    const target = {
      kind: "route",
      route: {
        channel: "telegram",
        accountId: "team",
        to: `telegram:${senderId}`,
        chatType: "direct",
      },
    } as const;
    const sessionKey = "agent:main:telegram:direct:notice";
    const prepare = (route: SessionDeliveryRoute) =>
      resolveUpdateRunNoticeTarget({
        cfg,
        session: {
          ...createRestartSentinelSessionFixture(sessionKey, {
            sessionId: "notice-probe",
            updatedAt: 1,
            delivery: normalizeSessionDeliveryState({
              context: route,
              origin: { provider: route.channel, chatType: route.chatType },
            }),
          }),
          agentId: "main",
        },
      });
    for (const to of [senderId, `telegram:${senderId}`, `tg:${senderId}`]) {
      const direct = { ...target, route: { ...target.route, to } };
      expect(await prepare(direct.route)).toMatchObject(direct);
    }
    for (const route of [
      { ...target.route, accountId: "another" },
      { ...target.route, to: `-100${senderId}` },
      { ...target.route, chatType: "group" as const },
      { ...target.route, to: senderId, chatType: "channel" as const },
    ]) {
      expect((await prepare(route)).kind).toBe("none");
    }
    const admitted = await prepare(target.route);
    expect(await prepare({ ...target.route, accountId: undefined })).toMatchObject(target);
    const run = createUpdateRun({ trigger: "chat", origin: { sessionKey } });
    const send = vi
      .spyOn(noticeTransport, "sendGatewayLifecycleNotice")
      .mockImplementationOnce(async () => {
        expect(getUpdateRun(run.runId)?.origin.deliveryContext).toEqual({
          channel: "telegram",
          to: target.route.to,
          accountId: "team",
        });
        return true;
      });
    try {
      const notify = await createUpdateRunNotifier(run, () => cfg, {}, admitted);
      expect(await notify(run, "ack")).toEqual({ delivered: true, owned: true });
      expect(send).toHaveBeenCalledOnce();
    } finally {
      send.mockRestore();
    }
    setUserProfileRole(profile.id, "member");
    expect(authorizeUpdateRunNoticeTarget(cfg, admitted).kind).toBe("none");
    expect((await prepare(target.route)).kind).toBe("none");
    setUserProfileRole(profile.id, "admin");
    expect(authorizeUpdateRunNoticeTarget(cfg, admitted).kind).toBe("none");
    expect(await prepare(target.route)).toMatchObject(target);
    cfg.gateway!.auth!.identityScopes = {};
    const restored = await prepare(target.route);
    expect(restored).toMatchObject(target);
    cfg.gateway!.roles!.definitions.admin!.scopes = ["operator.read"];
    expect(authorizeUpdateRunNoticeTarget(cfg, restored).kind).toBe("none");
  });
});

it.each(["42", undefined])("preserves Telegram's acknowledged topic (%s)", async (threadId) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.js",
    });
    const previous = captureActivePluginRegistrySnapshot();
    using _ = { [Symbol.dispose]: () => rollbackStagedPluginRegistry(previous) };
    stageActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", plugin: telegramPlugin, source: "test" }]),
      null,
      "default",
    );
    const cfg: OpenClawConfig = { commands: { ownerAllowFrom: ["telegram:12345678"] } };
    const sessionKey = "agent:main:telegram:direct:12345678";
    const session = {
      ...createRestartSentinelSessionFixture(sessionKey, {
        sessionId: "telegram-notice",
        updatedAt: 1,
      }),
      agentId: "main",
    };
    const target = await resolveUpdateRunNoticeTarget({
      cfg,
      sessionKey,
      session,
      explicitDeliveryContext: { channel: "telegram", to: "12345678", threadId },
    });
    expect(target.kind).toBe("route");
    if (target.kind !== "route") {
      throw new Error("Telegram notice target was not admitted");
    }
    expect(target.route).toMatchObject({ replyToId: undefined, threadId });
    expect(target.deliveryContext.threadId).toBe(threadId);
    const replay = await resolveUpdateRunNoticeTarget({
      cfg,
      sessionKey,
      session,
      explicitDeliveryContext: target.deliveryContext,
    });
    expect(replay).toMatchObject({
      kind: "route",
      route: {
        to: target.route.to,
        accountId: target.route.accountId,
        replyToId: undefined,
        threadId,
      },
    });
  });
});
