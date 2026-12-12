import { expect, it } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SessionDeliveryRoute } from "../infra/session-delivery-queue.records.js";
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
import { createRestartSentinelSessionFixture } from "./server-restart-sentinel.test-support.js";
import {
  authorizeUpdateRunNoticeTarget,
  resolveUpdateRunNoticeTarget,
} from "./update-run-notice-target.js";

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
