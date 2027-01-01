import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { selectBoundedContextStart } from "../../../config/sessions/session-bounded-context-selection.js";
import { resolveEffectiveCompactionReserveTokens } from "../../agent-compaction-constants.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { CompactionRequestBudget } from "../../sessions/compaction/preparation.types.js";
import {
  estimateCompactionHistoryTokens,
  estimateMessageTokenPressure,
  SAFETY_MARGIN,
} from "../../sessions/context-token-pressure.js";
import { makeZeroUsageSnapshot } from "../../usage.js";

const copied = Symbol("fork-working-context");

function isConversationRow(message: AgentMessage) {
  return (
    (message.role === "user" && !message.operatorMessage) ||
    message.role === "assistant" ||
    message.role === "toolResult"
  );
}

function reviewExcerpt(text: string): string {
  return text.length <= 1_024
    ? text
    : `${sliceUtf16Safe(text, 0, 512)}\n[Middle omitted for review]\n${sliceUtf16Safe(text, -512)}`;
}

function excerptReview(messages: AgentMessage[], tokens: number): AgentMessage[] {
  const fits = (rows: AgentMessage[]) =>
    estimateCompactionHistoryTokens(rows.filter((row) => copied in row)) <= tokens;
  if (fits(messages)) {
    return messages;
  }

  // Keep the call and its actual outcome together. Prefer the user's full
  // instructions over old tool output, then shorten large pastes before cutting turns.
  const withoutResults = messages.map((message): AgentMessage => {
    if (!(copied in message) || message.role !== "toolResult") {
      return message;
    }
    const status = message.isError ? "reported an error" : "returned";
    const text = `[${message.toolName} ${status}. Result omitted for review.]`;
    return { ...message, content: [{ type: "text", text }] };
  });
  if (fits(withoutResults)) {
    return withoutResults;
  }
  const compact = withoutResults.map((message): AgentMessage => {
    if (!(copied in message) || message.role !== "user") {
      return message;
    }
    return {
      ...message,
      content:
        typeof message.content === "string"
          ? reviewExcerpt(message.content)
          : message.content.map((block) =>
              block.type === "text" ? { ...block, text: reviewExcerpt(block.text) } : block,
            ),
    };
  });
  return fitCopiedHistory(compact, compact, Math.floor(tokens / SAFETY_MARGIN));
}

export function projectCopiedForkMessages(
  messages: AgentMessage[],
  inherited: WeakSet<AgentMessage>,
  reviewTokens?: number,
) {
  const projected = messages.map((message, index) =>
    inherited.has(message) && isConversationRow(message)
      ? {
          ...message,
          [copied]: index,
          ...(message.role === "assistant" ? { usage: makeZeroUsageSnapshot() } : {}),
        }
      : message,
  );
  return reviewTokens === undefined ? projected : excerptReview(projected, reviewTokens);
}

export function boundForkWorkingContext(
  messages: AgentMessage[],
  budget: CompactionRequestBudget,
  outputTokens: number,
  projected = messages,
) {
  const protectedMessages = projected.filter((message) => !(copied in message));
  const reserve = resolveEffectiveCompactionReserveTokens({
    contextTokenBudget: budget.contextWindow,
    reserveTokens: budget.reserveTokens,
  });
  const available =
    budget.contextWindow -
    Math.max(outputTokens, reserve) -
    budget.fixedTokens -
    budget.pendingTokens -
    estimateCompactionHistoryTokens(protectedMessages, budget);
  return fitCopiedHistory(messages, projected, Math.max(0, Math.floor(available / SAFETY_MARGIN)));
}

function fitCopiedHistory(messages: AgentMessage[], projected: AgentMessage[], tokens: number) {
  const history = projected.filter(isConversationRow);
  const protectedStart = history.findIndex((message) => !(copied in message));
  if (protectedStart === 0 || !history.length) {
    return messages;
  }
  const cut = selectBoundedContextStart(history, undefined, tokens, (index) => ({
    bytes: 0,
    tokens: copied in history[index]! ? estimateMessageTokenPressure(history[index]!) : 0,
  }));
  if (!cut || (protectedStart >= 0 && cut > protectedStart)) {
    return messages;
  }
  const omitted = new Set(
    history.slice(0, cut).flatMap((message) => (copied in message ? [message[copied]] : [])),
  );
  return messages.filter((message) => !(copied in message) || !omitted.has(message[copied]));
}
