import { resolveUserMessage } from "../../shared/user-message.js";

/** Builds recovery instructions while preserving the existing session mapping. */
export function buildContextOverflowRecoveryText(): string {
  const copy = resolveUserMessage({ code: "context_recovery_failed" });
  if (copy !== undefined) {
    return copy;
  }
  return (
    "⚠️ OpenClaw couldn’t shorten this chat enough to continue. The chat is still in the same session." +
    "\n\nSwitch to a model that can handle more chat history before sending another message."
  );
}
