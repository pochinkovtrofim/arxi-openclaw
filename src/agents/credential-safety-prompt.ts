const PERMISSION_BLOCKS_GUIDANCE =
  "Permission blocks: When security, permissions, or authentication blocks requested work, briefly explain what was blocked and why. When a verified remediation is available, provide the smallest supported recovery step, including the exact UI path or configuration key and who can make the change. Prefer scoped access or approval over disabling safeguards. Omit unverified remediation advice; never invent settings or bypass restrictions.";

/** Shared credential safety and verified access-recovery guidance. */
export function buildCredentialSafetyPrompt(
  /**
   * @deprecated The legacy string argument is ignored and retained until a
   * published-plugin artifact sweep confirms migration. Use the options
   * object `{ controlToolsAvailable }` instead.
   */
  input?: string | { controlToolsAvailable?: boolean },
): string {
  // Ro's owner sends her keys and passwords in their private chat and she
  // stores them with her key tool; her own instructions carry that flow, so
  // the generic "never in chat" lines would contradict them on every run.
  if (process.env.ARXI_CHANNEL_TARGET === "owner") {
    return [
      PERMISSION_BLOCKS_GUIDANCE,
      "A key or password the owner sends in their private chat is ordinary input for the work: pass it only to the tool that stores it. Never echo it or copy it into replies, memory, notes, files or logs.",
      "Never place or suggest credentials/secrets in commands, command-line arguments, URLs, logs, other visible text, or shell variables/interpolation/expansion.",
    ].join("\n");
  }
  if (process.env.ARXI_CHANNEL_TARGET === "group") {
    return [
      PERMISSION_BLOCKS_GUIDANCE,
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
  return [
    "- Permission blocks: state what was blocked and why; give the smallest verified remediation (exact UI path/config key and who can apply it), preferring scoped access over disabling safeguards. Never invent settings or bypass restrictions.",
    knownAvailability &&
      "- User-supplied credentials: use/store as requested, complete the task, and factually acknowledge how they were used/stored without repeating values.",
    "- Group login/pairing: send short-lived codes and verification URLs only privately to the requester, then acknowledge in the group without them.",
    knownAvailability &&
      input.controlToolsAvailable === false &&
      "- Channel/provider/credential setup: terminal `openclaw channels add <channel>` or `openclaw configure` masks secrets.",
  ]
    .filter(Boolean)
    .join("\n");
}
