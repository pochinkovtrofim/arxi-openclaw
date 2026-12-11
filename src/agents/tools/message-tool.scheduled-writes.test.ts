import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PreparedMessageToolCatalog } from "../../channels/plugins/message-action-discovery.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as turns from "../../gateway/message-action-turn-capability.js";
import * as messageActionRunner from "../../infra/outbound/message-action-runner.js";
import * as plugins from "../../plugins/runtime.js";
import * as fixtures from "../../test-utils/channel-plugins.js";
import { createMessageTool, createMessageToolAsync } from "./message-tool-execution.js";

const target = "channel:100000000000000001";
const identity = { agentId: "main", runId: "scheduled-message-run" };
const sessionKey = "agent:main:cron:scheduled-message:run:fixture";
const grants: string[] = [];
const catalog = (channels: PreparedMessageToolCatalog["channels"]): PreparedMessageToolCatalog => ({
  version: 1,
  channels,
  getChannel: (id) => channels.find((channel) => channel.id === id),
});
let registry: ReturnType<typeof plugins.captureActivePluginRegistrySnapshot>;
beforeEach(() => {
  registry = plugins.captureActivePluginRegistrySnapshot();
});
afterEach(() => {
  vi.restoreAllMocks();
  grants.splice(0).forEach(turns.revokeMessageActionTurnCapability);
  plugins.restoreActivePluginRegistrySnapshot(registry);
  clearRuntimeConfigSnapshot();
});
function grant(
  scheduled: NonNullable<Parameters<typeof turns.mintMessageActionTurnCapability>[0]["scheduled"]>,
) {
  const capability = turns.mintMessageActionTurnCapability({ ...identity, sessionKey, scheduled });
  grants.push(capability);
  return capability;
}
function toolOptions(config: OpenClawConfig, capability: string | undefined) {
  setRuntimeConfigSnapshot(config);
  return {
    config,
    ...identity,
    agentSessionKey: sessionKey,
    messageActionTurnCapability: capability,
    admitScheduledInvocation: () => config,
  };
}

function registerDiscord(
  actions: Array<"send" | "read" | "edit">,
  config?: Partial<ChannelPlugin["config"]>,
) {
  const plugin: ChannelPlugin = {
    ...fixtures.createChannelTestPluginBase({ id: "discord", config }),
    actions: { describeMessageTool: () => ({ actions }) },
  };
  plugins.setActivePluginRegistry(
    fixtures.createTestRegistry([{ pluginId: "discord", source: "test", plugin }]),
  );
}

function authority(message: string) {
  const permission = new AbortController();
  return {
    assertCurrent: vi.fn(() => permission.signal.throwIfAborted()),
    revoke: () => permission.abort(new Error(message)),
  };
}

it.each([true, false])(
  "keeps scheduled-session schema independent of authority: %s",
  async (scheduled) => {
    const channels: PreparedMessageToolCatalog["channels"] = ["signal", "discord"].map((id) => ({
      id,
      reconcilesUnknownSend: false,
      actions: {
        describeMessageTool: () => ({ actions: id === "signal" ? ["send"] : ["send", "poll"] }),
      },
    }));
    const config: OpenClawConfig = {
      bindings: [{ agentId: "main", match: { channel: "signal" } }],
      channels: { signal: { enabled: true }, discord: { enabled: true } },
    };
    const capability = scheduled
      ? grant({ policy: { version: 1, mode: "trusted" }, assertCurrent() {} })
      : undefined;
    const tool = await createMessageToolAsync({
      ...toolOptions(config, capability),
      currentChannelProvider: scheduled ? "signal" : undefined,
      preparedMessageToolCatalog: catalog(channels),
    });
    expect(tool.parameters).toHaveProperty("properties.action.enum", ["broadcast", "poll", "send"]);
    for (const property of ["pollQuestion", "pollOption", "pollMulti"]) {
      expect(tool.parameters).toHaveProperty(`properties.${property}`);
    }
  },
);

it("separates generic sends, source reads, and simulated writes", async () => {
  const message = authority("message authority expired");
  const source = authority("source authorization expired");
  const capability = grant({
    policy: { version: 1, mode: "trusted" },
    assertCurrent: message.assertCurrent,
    assertSourceCurrent: source.assertCurrent,
  });
  const boundary = new Error("generic send reached outbound dispatch");
  registerDiscord(["send", "read"]);
  const config: OpenClawConfig = { channels: { discord: { token: "fixture-token" } } };
  vi.spyOn(messageActionRunner, "runMessageAction").mockImplementation(async (input) => {
    if (input.params.dryRun === true) {
      message.revoke();
      return {
        kind: "send",
        channel: "discord",
        action: "send",
        to: target,
        handledBy: "plugin",
        payload: { ok: true },
        dryRun: true,
      };
    }
    throw boundary;
  });
  const tool = createMessageTool(toolOptions(config, capability));

  const execute = (callId: string, params: Record<string, unknown>) =>
    tool.execute(callId, { channel: "discord", target, ...params });
  source.revoke();
  await expect(execute("send", { action: "send", message: "Hello" })).rejects.toBe(boundary);
  await expect(execute("read", { action: "read" })).rejects.toThrow("source authorization expired");
  expect(message.assertCurrent).toHaveBeenCalled();
  expect(source.assertCurrent).toHaveBeenCalledOnce();
  await expect(
    execute("dry-run", { action: "send", message: "Hello", dryRun: true }),
  ).rejects.toThrow("message authority expired");
});
