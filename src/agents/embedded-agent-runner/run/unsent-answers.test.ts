import { expect, it } from "vitest";
import {
  createAssistant,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import type { SessionEntry } from "../../sessions/session-manager-types.js";
import { readUnsentAnswers } from "./unsent-answers.js";

const runId = "external:run";
const own = { __openclaw: { runId } };
const text = (words: string) => [{ type: "text" as const, text: words }];
const asked = (words: string) => ({
  role: "user",
  content: words,
  timestamp: 1,
  idempotencyKey: `${runId}:user`,
});
const joined = (words: string, target = runId) => ({
  role: "user",
  content: words,
  timestamp: 2,
  idempotencyKey: `external:${words}:user`,
  __openclaw: { steerTargetRunId: target },
});
const answered = (words: string) => ({ ...createAssistant(testModel, text(words)), ...own });
const working = (words: string) => ({
  ...createAssistant(
    testModel,
    [...text(words), { type: "toolCall", id: "call", name: "read", arguments: {} }],
    "toolUse",
  ),
  ...own,
});
const sentWithTool = (words: string) => ({
  ...createAssistant(testModel, text(words)),
  provider: "openclaw",
  model: "delivery-mirror",
  openclawDeliveryMirror: { kind: "message-tool-source-reply", final: true },
});

function read(messages: object[]) {
  const branch = messages.map((message, index) => ({
    type: "message",
    id: `entry-${index}`,
    parentId: index ? `entry-${index - 1}` : null,
    timestamp: new Date(index).toISOString(),
    message,
  })) as unknown as SessionEntry[];
  return readUnsentAnswers(branch, runId).map((message) => message.content);
}

it.each<[string, object[], string[]]>([
  [
    "every answer that a joined message followed",
    [
      asked("one"),
      answered("First."),
      joined("two"),
      answered("Second."),
      joined("three"),
      answered("Third."),
      joined("four"),
    ],
    ["First.", "Second.", "Third."],
  ],
  [
    "an answer that came after work with tools",
    [asked("one"), working("Looking."), answered("First."), joined("two"), working("Again.")],
    ["First."],
  ],
  ["no line said on the way", [asked("one"), working("Looking."), joined("two")], []],
  ["no last answer, which the run is sending", [asked("one"), answered("First.")], []],
  [
    "no answer that broke off",
    [asked("one"), { ...createAssistant(testModel, text("Fir"), "error"), ...own }, joined("two")],
    [],
  ],
  ["no silence", [asked("one"), answered("NO_REPLY"), joined("two")], []],
  [
    "no answer the message tool had sent",
    [asked("one"), working("Sending."), sentWithTool("First."), answered("First."), joined("two")],
    [],
  ],
  [
    "no answer of another run",
    [
      asked("one"),
      { ...createAssistant(testModel, text("First.")), __openclaw: { runId: "external:other" } },
      joined("two", "external:other"),
      joined("three"),
    ],
    [],
  ],
])("finds %s", (_name, messages, unsent) => {
  expect(read(messages)).toEqual(unsent.map((words) => text(words)));
});
