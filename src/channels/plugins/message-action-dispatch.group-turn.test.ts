import { afterEach, describe, expect, it, vi } from "vitest";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { dispatchChannelMessageAction } from "./message-action-dispatch.js";

const receipt = { content: [{ type: "text" as const, text: "reacted" }], details: { ok: true } };

afterEach(() => {
  resetPluginRuntimeStateForTest();
  vi.restoreAllMocks();
});

// Ro in a group reacts through an external channel plugin. Its turn context
// comes from the host-admitted group turn (agent-run-host-admission.ts);
// without it the exact-current-conversation gate refuses the reaction.
describe("a host-admitted group turn", () => {
  it("reaches an external plugin's react only with the turn's own group context", async () => {
    const base = createChannelTestPluginBase({ id: "group-channel" });
    const handleAction = vi.fn(async () => receipt);
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "external",
          source: "config",
          origin: "config",
          plugin: { ...base, actions: { handleAction } },
        },
      ]),
    );
    const react = (turn: object) =>
      dispatchChannelMessageAction({
        cfg: {},
        channel: base.id,
        action: "react",
        params: { to: "group", messageId: "31", emoji: "👍" },
        accountId: "default",
        conversationReadOrigin: "delegated",
        ...turn,
      });
    await expect(
      react({
        requesterAccountId: "default",
        toolContext: {
          currentChannelProvider: base.id,
          currentChannelId: "group",
          currentChatType: "group",
          currentMessageId: "31",
        },
      }),
    ).resolves.toBe(receipt);
    expect(handleAction).toHaveBeenCalledOnce();
    await expect(react({ requesterAccountId: undefined, toolContext: undefined })).rejects.toThrow(
      "exact current conversation",
    );
    expect(handleAction).toHaveBeenCalledOnce();
  });
});
