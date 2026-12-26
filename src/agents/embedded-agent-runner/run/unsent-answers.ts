import { matchCliTranscriptRun } from "../../../config/sessions/cli-session-binding.js";
import type { AssistantHistoryMessage } from "../../../llm/types.js";
import {
  isFinalToolReplyMessage,
  isFinishedReplyEventForRun,
} from "../../../sessions/transcript-visible-record.js";
import type { SessionEntry } from "../../sessions/session-manager-types.js";

/**
 * A run sends all its answers when it ends. Until then the answer it finished before another
 * message joined it is only in the transcript, where the model takes it for said. An attempt
 * that goes on with the turn hands these answers over together with its own.
 */
export function readUnsentAnswers(
  branch: readonly SessionEntry[],
  runId: string,
): AssistantHistoryMessage[] {
  const unsent: AssistantHistoryMessage[] = [];
  let answer: AssistantHistoryMessage | undefined;
  let repliedWithTool = false;
  for (const entry of branch) {
    if (entry.type !== "message") {
      continue;
    }
    const { message } = entry;
    if (message.role === "user") {
      if (answer && !repliedWithTool && matchCliTranscriptRun(message, runId) === "steer") {
        unsent.push(answer);
      }
      answer = undefined;
      repliedWithTool = false;
    } else if (message.role === "assistant") {
      repliedWithTool ||= isFinalToolReplyMessage(message);
      if (isFinishedReplyEventForRun({ message }, runId)) {
        answer = message;
      }
    }
  }
  return unsent;
}
