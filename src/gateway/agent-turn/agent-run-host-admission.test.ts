import { describe, expect, it } from "vitest";
import {
  resolveMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../message-action-turn-capability.js";
import type { StartAgentRunExecutionParams } from "./agent-run-execution-types.js";
import {
  admitHostCurrentConversationActions,
  isHostGroupReply,
} from "./agent-run-host-admission.js";

const admit = (currentChatType: "direct" | "group" | undefined, admittedMessageId = "31") => {
  const runContext: {
    senderId?: string;
    currentChannelId?: string;
    messageActionTurnCapability?: string;
  } = { senderId: "telegram:66" };
  const capability = admitHostCurrentConversationActions(runContext, {
    cfg: {},
    currentChatType,
    admittedMessageId,
    agentId: "main",
    runId: "run-1",
    sessionKey: "agent:main:arxi:group:grp_1:topic:0",
    delivery: { resolvedChannel: "arxi", resolvedTo: "group", resolvedAccountId: "default" },
  });
  return { runContext, capability };
};

const groupParams = (
  overrides: Partial<{ groupId: string; deliver: boolean; chatType: string }> = {},
) =>
  ({
    groupId: overrides.groupId ?? "grp_1",
    delivery: {
      deliver: overrides.deliver ?? true,
      resolvedChatType: overrides.chatType ?? "group",
    },
  }) as unknown as StartAgentRunExecutionParams;

describe("host-admitted current conversation actions", () => {
  it("lets a host-admitted group turn act on its own group message", () => {
    const { runContext, capability } = admit("group");
    expect(capability).toBeTruthy();
    expect(runContext.messageActionTurnCapability).toBe(capability);
    expect(runContext.currentChannelId).toBe("group");
    const resolved = resolveMessageActionTurnCapability({
      token: capability,
      agentId: "main",
      runId: "run-1",
      sessionKey: "agent:main:arxi:group:grp_1:topic:0",
    });
    expect(resolved?.toolContext).toMatchObject({
      currentChatType: "group",
      currentMessageId: "31",
    });
    expect(resolved?.requesterAccountId).toBe("default");
    expect(resolved?.requesterSenderId).toBe("telegram:66");
    revokeMessageActionTurnCapability(capability);
  });

  it("lets a group turn from a member's private chat act on the group without a message", () => {
    const { capability } = admit("group", "");
    expect(capability).toBeTruthy();
    const resolved = resolveMessageActionTurnCapability({
      token: capability,
      agentId: "main",
      runId: "run-1",
      sessionKey: "agent:main:arxi:group:grp_1:topic:0",
    });
    expect(resolved?.toolContext?.currentChannelId).toBe("group");
    expect(resolved?.toolContext?.currentMessageId).toBeUndefined();
    revokeMessageActionTurnCapability(capability);
  });

  it("mints nothing for a turn the host did not admit as direct or group", () => {
    expect(admit(undefined).capability).toBeUndefined();
    expect(admit("direct", "").capability).toBeUndefined();
  });

  it("treats only a delivering, host-admitted group turn as a group reply", () => {
    const admitted = { senderId: "telegram:66", chatId: "telegram-isolated:grp_1" };
    expect(isHostGroupReply(groupParams(), admitted, { hostAdmission: {} })).toBe(true);
    expect(isHostGroupReply(groupParams(), admitted, { hostAdmission: undefined })).toBe(false);
    for (const [params, context] of [
      [groupParams({ groupId: "" }), admitted],
      [groupParams({ deliver: false }), admitted],
      [groupParams({ chatType: "direct" }), admitted],
      [groupParams(), { chatId: admitted.chatId }],
    ] as const) {
      expect(isHostGroupReply(params, context, { hostAdmission: {} })).toBe(false);
    }
  });
});
