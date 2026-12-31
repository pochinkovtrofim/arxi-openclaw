import { describe, expect, it } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import { collectSecurityAuditFindings } from "./audit.test-support.js";

const accounts = {
  clickclack: { token: "synthetic-fixture", baseUrl: "https://example.test", workspace: "audit" },
  twitch: {
    username: "auditbot",
    accessToken: "oauth:synthetic-fixture",
    clientId: "synthetic-fixture",
    channel: "auditroom",
  },
};

type GroupSettings = {
  enabled?: boolean;
  allowFrom?: readonly string[];
  allowedRoles?: readonly string[];
};

// The audit must honor access reported by a plugin even without a raw groupPolicy field.
function auditPlugin(id: keyof typeof accounts): ChannelPlugin {
  return {
    ...createChannelTestPluginBase({
      id,
      capabilities: { chatTypes: ["group"] },
      config: {
        resolveAccount: (cfg) => {
          const settings = cfg.channels?.[id] as GroupSettings | undefined;
          return { ...settings, configured: true, enabled: settings?.enabled !== false };
        },
      },
    }),
    security: {
      resolveOpenGroupAccess: ({ account }) => {
        const { allowFrom, allowedRoles } = account as GroupSettings;
        const open = allowFrom
          ? allowFrom.some((entry) => entry.trim() === "*")
          : !allowedRoles?.length || allowedRoles.includes("all");
        return open ? { detail: "Any sender can post", remediation: "Limit senders" } : null;
      },
    },
  };
}

const exposureIds = [
  "security.exposure.open_channels_with_exec",
  "security.exposure.open_groups_with_elevated",
  "security.exposure.open_groups_with_runtime_or_fs",
  "security.exposure.open_groups_with_control_plane_tools",
];

describe("security audit resolved group access", () => {
  it.each([
    { channel: "clickclack", settings: {}, open: true },
    { channel: "clickclack", settings: { allowFrom: [" * "] }, open: true },
    { channel: "clickclack", settings: { allowFrom: ["usr_1"] }, open: false },
    { channel: "clickclack", settings: { enabled: false }, open: false },
    { channel: "twitch", settings: {}, open: true },
    { channel: "twitch", settings: { allowFrom: [], allowedRoles: ["all"] }, open: false },
    { channel: "twitch", settings: { allowedRoles: ["moderator"] }, open: false },
    { channel: "twitch", settings: { allowedRoles: ["all"] }, open: true },
    { channel: "twitch", settings: { allowFrom: ["*"] }, open: true },
    { channel: "twitch", settings: { allowFrom: [" * "] }, open: true },
    { channel: "twitch", settings: { allowFrom: [" 12345 "] }, open: false },
  ] as const)("reports $channel $settings as open=$open", async ({ channel, settings, open }) => {
    const findings = await collectSecurityAuditFindings(
      { channels: { [channel]: { ...accounts[channel], ...settings } } },
      { plugins: [auditPlugin(channel)] },
    );
    const byId = new Map(findings.map((finding) => [finding.checkId, finding]));
    expect(byId.get("summary.attack_surface")?.detail).toContain(`groups: open=${open ? 1 : 0},`);
    expect(byId.has(`channels.${channel}.group.open`)).toBe(open);
    for (const checkId of exposureIds) {
      const exposure = byId.get(checkId);
      if (open) {
        expect(exposure).toMatchObject({
          severity: "critical",
          detail: expect.stringContaining(`channels.${channel}`),
        });
      } else {
        expect(exposure).toBeUndefined();
      }
    }
  });
});
