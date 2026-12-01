import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { getChannelPlugin, normalizeChannelId } from "../../channels/plugins/index.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  mintMessageActionTurnCapability,
  resolveMessageActionTurnCapabilityLifetime,
} from "../message-action-turn-capability.js";
import type { StartAgentRunExecutionParams } from "./agent-run-execution-types.js";

/**
 * A trusted local host names the message a turn answers: a private Owner
 * message in a direct turn, or a group member's message in a host-admitted
 * group turn. Like channel ingress, that turn may act on its current
 * conversation (for example react to the message): the run context gets the
 * conversation and a current-turn action capability. The caller revokes it
 * when the turn ends.
 */
export function admitHostCurrentConversationActions(
  runContext: {
    senderId?: string | null;
    currentChannelId?: string;
    messageActionTurnCapability?: string;
  },
  params: {
    cfg: OpenClawConfig;
    /** The admitted turn's conversation type; no capability without one. */
    currentChatType?: "direct" | "group";
    admittedMessageId?: string;
    agentId?: string;
    runId: string;
    sessionKey?: string;
    sessionId?: string;
    delivery: { resolvedChannel?: string; resolvedTo?: string; resolvedAccountId?: string };
    timeoutSeconds?: number;
  },
): string | undefined {
  const messageId = params.admittedMessageId?.trim();
  const { resolvedChannel, resolvedTo } = params.delivery;
  // A group turn from a member's private chat has no message of its own in
  // the group; it may still act on the group, naming the message itself.
  if (
    !params.currentChatType ||
    (!messageId && params.currentChatType !== "group") ||
    !params.agentId ||
    !params.sessionKey ||
    !resolvedChannel ||
    !resolvedTo
  ) {
    return undefined;
  }
  // Delivery falls back to the channel default account; the action must match it.
  const plugin = getChannelPlugin(normalizeChannelId(resolvedChannel) ?? resolvedChannel);
  const accountId =
    params.delivery.resolvedAccountId ??
    (plugin?.config?.listAccountIds
      ? resolveChannelDefaultAccountId({ plugin, cfg: params.cfg })
      : undefined);
  const capability = mintMessageActionTurnCapability({
    agentId: params.agentId,
    runId: params.runId,
    sessionKey: params.sessionKey,
    sourceReplySessionKey: params.sessionKey,
    sessionId: params.sessionId,
    requesterAccountId: accountId,
    requesterSenderId: runContext.senderId ?? undefined,
    toolContext: {
      currentChannelProvider: resolvedChannel,
      currentChannelId: resolvedTo,
      currentMessagingTarget: resolvedTo,
      currentChatType: params.currentChatType,
      currentMessageId: messageId || undefined,
    },
    ...resolveMessageActionTurnCapabilityLifetime((params.timeoutSeconds ?? 0) * 1000),
  });
  runContext.messageActionTurnCapability = capability;
  runContext.currentChannelId ??= resolvedTo;
  return capability;
}

/** Only a local operator-admin client may name the conversation, sender and message a turn answers. */
export function resolveHostAdmittedConversation(params: StartAgentRunExecutionParams) {
  if (
    params.client?.internal?.isLocalClient !== true ||
    !params.client.connect?.scopes?.includes("operator.admin")
  ) {
    return undefined;
  }
  return {
    senderId: params.request.admittedRequesterSenderId,
    chatId: params.request.admittedConversationId,
    messageId: params.request.admittedMessageId,
    replyOptional: params.request.admittedReplyOptional === true,
  };
}

/** A host-admitted private Owner turn that delivers its reply to that direct conversation. */
export function isHostDirectOwnerReply(
  params: StartAgentRunExecutionParams,
  runContext: { senderId?: string | null; chatId?: string | null },
  input: { hostAdmission: unknown; senderIsOwner?: boolean },
): boolean {
  return Boolean(
    input.hostAdmission &&
    input.senderIsOwner &&
    runContext.senderId &&
    runContext.chatId &&
    !params.groupId &&
    !params.groupChannel &&
    !params.groupSpace &&
    params.delivery.deliver &&
    params.delivery.resolvedChatType === "direct",
  );
}

/**
 * A host-admitted group turn that delivers its reply to that group. The host
 * names the group, its member and their message, so the turn may act on that
 * conversation as a direct Owner turn does on its own.
 */
export function isHostGroupReply(
  params: StartAgentRunExecutionParams,
  runContext: { senderId?: string | null; chatId?: string | null },
  input: { hostAdmission: unknown },
): boolean {
  return Boolean(
    input.hostAdmission &&
    runContext.senderId &&
    runContext.chatId &&
    params.groupId &&
    params.delivery.deliver &&
    params.delivery.resolvedChatType === "group",
  );
}
