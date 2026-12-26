const CUT_SHORT = "Your work on this turn was cut short before its reply reached the person.";
const WHAT_ARRIVED =
  "The short lines you sent while working did arrive, an answer you had finished did not.";

/** For a model that reads the joined messages where they arrived in its transcript. */
export const RESUMED_TURN_NOTE =
  `${CUT_SHORT} ${WHAT_ARRIVED} Answer every message of the turn now, ` +
  "also the ones that arrived while you were working.";

/** For the same model when the turn holds answers that this run sends word for word. */
export const RESUMED_TURN_WITH_ANSWERS_NOTE =
  `${CUT_SHORT} The answers you had finished above are being sent to them now, word for word. ` +
  "Your reply covers the messages after the last of those answers.";

/** Names the joined messages to a model that may not see them in its history. */
export function nameRejoinedMessages(messages: readonly string[]): string {
  return [
    `[${CUT_SHORT} ${WHAT_ARRIVED} The messages below arrived while you were working on it. ` +
      "Answer the message above and all of them now.]",
    ...messages,
  ].join("\n\n");
}
