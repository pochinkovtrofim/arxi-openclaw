import { expect, it } from "vitest";
import "./runtime-telegram.test-support.ts";
import { getPath } from "./path-utils.js";
import {
  asConfig,
  loadAuthStoreWithProfiles,
  setupSecretsRuntimeSnapshotTestHooks,
} from "./runtime.test-support.ts";

const { prepareSecretsRuntimeSnapshot } = setupSecretsRuntimeSnapshotTestHooks();
const ref = (id = "KEY") => ({ source: "env", provider: "default", id }) as const;
const missing = ref("MISSING");
function prepare(channel: string, config: Record<string, unknown>, env = {}) {
  return prepareSecretsRuntimeSnapshot({
    config: asConfig({ channels: { [channel]: config } }),
    env,
    agentDirs: ["/tmp/openclaw-agent-main"],
    loadAuthStore: () => loadAuthStoreWithProfiles({}),
  });
}
function expectInactive(
  snapshot: Awaited<ReturnType<typeof prepare>>,
  channel: string,
  field: string,
  value = missing,
) {
  const path = `channels.${channel}.${field}`;
  expect(getPath(snapshot.config, path.split("."))).toEqual(value);
  expect(snapshot.warnings).toContainEqual(
    expect.objectContaining({ code: "SECRETS_REF_IGNORED_INACTIVE_SURFACE", path }),
  );
}

it.each([
  ["slack", { botToken: ref(), appToken: ref("APP"), signingSecret: ref("SIGNING") }],
  ["mattermost", { botToken: ref() }],
  ["googlechat", { serviceAccount: ref() }],
  ["irc", { nickserv: { enabled: false, password: ref() } }],
  ["x", { clientSecret: ref(), refreshToken: ref("TOKEN") }],
] as const)("keeps %s secrets unresolved without its plugin", async (channel, fields) => {
  const snapshot = await prepare(
    channel,
    { enabled: false, ...fields },
    { KEY: "unused", APP: "unused", SIGNING: "unused", TOKEN: "unused" },
  );
  expect(getPath(snapshot.config, ["channels", channel])).toMatchObject(fields);
});

it.each(["channel", "account"])("ignores disabled Telegram %s credentials", async (scope) => {
  const disabled = {
    enabled: false,
    botToken: missing,
    webhookUrl: "https://example.invalid/inbox",
    webhookSecret: missing,
  };
  const config = scope === "channel" ? disabled : { accounts: { work: disabled } };
  const snapshot = await prepare("telegram", config);
  const prefix = scope === "channel" ? "" : "accounts.work.";
  expectInactive(snapshot, "telegram", prefix + "botToken");
  expectInactive(snapshot, "telegram", prefix + "webhookSecret");
});

it("resolves only the Telegram account that receives webhooks", async () => {
  const snapshot = await prepare(
    "telegram",
    {
      botToken: "bot",
      webhookUrl: "https://example.invalid/inbox",
      webhookSecret: missing,
      accounts: {
        default: { webhookSecret: ref() },
        work: { webhookUrl: "", webhookSecret: missing },
      },
    },
    { KEY: "resolved" },
  );
  expect(snapshot.config.channels?.telegram?.accounts?.default?.webhookSecret).toBe("resolved");
  expectInactive(snapshot, "telegram", "webhookSecret");
  expectInactive(snapshot, "telegram", "accounts.work.webhookSecret");
});

it("requires a Telegram webhook secret once the account activates its endpoint", async () => {
  await expect(
    prepare("telegram", {
      accounts: {
        work: { webhookUrl: "https://example.invalid/inbox", webhookSecret: missing },
      },
    }),
  ).rejects.toThrow('Environment variable "MISSING" is missing or empty.');
});
