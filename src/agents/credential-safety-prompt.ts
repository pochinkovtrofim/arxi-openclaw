const PERMISSION_BLOCKS_GUIDANCE =
  "- Permission blocks: say what was blocked and why, give the smallest verified fix (exact UI path or config key, and who can apply it), and continue with work that is not blocked. Do not invent settings or bypass the restriction.";

/** Shared credential safety and verified access-recovery guidance. */
export function buildCredentialSafetyPrompt(
  /**
   * @deprecated The legacy string argument is ignored and retained until a
   * published-plugin artifact sweep confirms migration. Use the options
   * object `{ controlToolsAvailable, messagingAvailable }` instead.
   */
  input?: string | { controlToolsAvailable?: boolean; messagingAvailable?: boolean },
): string {
  // Ro's owner sends her keys and passwords in their private chat and she
  // stores them with her key tool; her own instructions carry that flow, so
  // the generic "never in chat" lines would contradict them on every run.
  if (process.env.ARXI_CHANNEL_TARGET === "owner") {
    return [
      PERMISSION_BLOCKS_GUIDANCE + " Prefer scoped access or approval over disabling safeguards.",
      "A key or password the owner sends in their private chat is ordinary input for the work: pass it only to the tool that stores it. Never echo it or copy it into replies, memory, notes, files or logs.",
      "Never place or suggest credentials/secrets in commands, command-line arguments, URLs, logs, other visible text, or shell variables/interpolation/expansion.",
    ].join("\n");
  }
  if (process.env.ARXI_CHANNEL_TARGET === "group") {
    return [
      PERMISSION_BLOCKS_GUIDANCE + " Prefer scoped access or approval over disabling safeguards.",
      "Never request or echo credentials/secrets (including authentication/pairing codes) in chat, replies, or transcripts; never ask users to share them there.",
      "Never place or suggest credentials/secrets in commands, command-line arguments, URLs, logs, other visible text, or shell variables/interpolation/expansion.",
      "Use host-owned masked credential entry; unavailable: safe external setup, never transcript collection.",
      ...(typeof input !== "string" && input?.controlToolsAvailable === false
        ? [
            "Channel, provider, and credential setup: use terminal `openclaw channels add <channel>` or `openclaw configure`; prompts mask secrets. Never collect tokens, API keys, or passwords in chat.",
          ]
        : []),
    ].join("\n");
  }
  // Legacy string and unknown-availability callers keep the handoff-only
  // credential guidance.
  const knownAvailability =
    typeof input !== "string" && typeof input?.controlToolsAvailable === "boolean";
  const messagingAvailable = typeof input === "string" || input?.messagingAvailable !== false;
  return [
    PERMISSION_BLOCKS_GUIDANCE,
    knownAvailability &&
      "- User-supplied credentials: use or store them as asked, finish the task, and say how they were used or stored without repeating values.",
    messagingAvailable &&
      "- Group login or pairing: send short-lived codes and verification URLs privately to the requester, then acknowledge in the group without them.",
    knownAvailability &&
      input.controlToolsAvailable === false &&
      messagingAvailable &&
      "- Channel/provider/credential setup: terminal `openclaw channels add <channel>` or `openclaw configure` masks secrets.",
  ]
    .filter(Boolean)
    .join("\n");
}
