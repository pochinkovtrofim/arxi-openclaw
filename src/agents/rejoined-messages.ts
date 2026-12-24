const CUT_SHORT =
  "Your work on this turn was cut short before its reply reached the person. " +
  "What you had already sent on the way did arrive.";

/** For a model that reads the joined messages where they arrived in its transcript. */
export const RESUMED_TURN_NOTE =
  `${CUT_SHORT} Answer every message of the turn now, ` +
  "also the ones that arrived while you were working.";

/** Names the joined messages to a model that may not see them in its history. */
export function nameRejoinedMessages(messages: readonly string[]): string {
  return [
    `[${CUT_SHORT} The messages below arrived while you were working on it. Answer all of them now.]`,
    ...messages,
  ].join("\n\n");
}
