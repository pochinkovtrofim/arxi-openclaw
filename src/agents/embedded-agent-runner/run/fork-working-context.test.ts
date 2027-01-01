import { expect, it } from "vitest";
import { projectTranscriptForModel } from "../../../shared/transcript-model-context.js";
import type { AgentMessage } from "../../runtime/index.js";
import { createCompactionRequestBudget } from "../../sessions/compaction/request-budget.js";
import { boundForkWorkingContext, projectCopiedForkMessages } from "./fork-working-context.js";

const user = (text: string, timestamp: number) =>
  ({ role: "user", content: text, timestamp }) as AgentMessage;
const assistant = (text: string, timestamp: number, extra: Record<string, unknown> = {}) =>
  ({
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: "gpt",
    content: [{ type: "text", text }],
    stopReason: "stop",
    timestamp,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    ...extra,
  }) as AgentMessage;

it("drops an inherited prefix that holds a quoted scheduler notice", () => {
  const notice = assistant("PAUSED_FLEET_JOB was paused.", 1_000, {
    api: "openclaw-transcript",
    provider: "openclaw",
    model: "delivery-mirror",
    openclawDeliveryMirror: { kind: "plugin-notice", pluginId: "cron", type: "system-notice" },
  });
  const inherited = [
    notice,
    user("Fix it", 2_000),
    ...Array.from({ length: 6 }, (_, index) => [
      user(`INHERITED_${index} ${"word ".repeat(2_000)}`, 3_000 + index * 2),
      assistant(`ANSWER_${index} ${"word ".repeat(2_000)}`, 3_001 + index * 2),
    ]).flat(),
  ];
  const own = [user("CHILD_REQUEST", 9_000), assistant("CHILD_ANSWER", 9_001)];
  const messages = projectCopiedForkMessages([...inherited, ...own], new WeakSet(inherited));
  const bounded = boundForkWorkingContext(
    messages,
    createCompactionRequestBudget({ contextWindow: 16_000, reserveTokens: 1_000 }),
    1_000,
    [...projectTranscriptForModel(messages)],
  );
  const text = JSON.stringify(bounded);
  expect(bounded.length).toBeLessThan(messages.length);
  expect(text).not.toContain("PAUSED_FLEET_JOB");
  expect(text).toContain("CHILD_REQUEST");
  expect(text).toContain("CHILD_ANSWER");
});

it.each([false, true])(
  "omits a bulky result before trimming review evidence (error %s)",
  (isError) => {
    const request = user("start " + "instructions ".repeat(120) + "stop", 1);
    const call = assistant("", 2, {
      content: [{ type: "toolCall", name: "read", id: "read1", arguments: {} }],
      stopReason: "toolUse",
    });
    const result: AgentMessage = {
      role: "toolResult",
      toolName: "read",
      toolCallId: "read1",
      content: [{ type: "text", text: "private report ".repeat(4_000) }],
      isError,
      timestamp: 3,
    };
    const earlier = [request, call, result, assistant("Earlier reply.", 4)];
    const latest = [user("Check again.", 5), assistant("Verified.", 6)];
    const source = [...earlier, ...latest];
    const saved = structuredClone(source);
    const inherited = new WeakSet(earlier);
    const review = projectCopiedForkMessages(source, inherited, 2_000);

    expect(review).toHaveLength(source.length);
    expect(review[0]).toMatchObject(request);
    expect(review[1]).toMatchObject(call);
    expect(review[2]).toMatchObject({
      role: "toolResult",
      toolName: "read",
      toolCallId: "read1",
      isError,
      content: [
        { type: "text", text: expect.stringContaining(isError ? "reported an error" : "returned") },
      ],
    });
    expect(JSON.stringify(review)).not.toContain("private report");
    expect(review.slice(-2)).toEqual(latest);
    expect(projectCopiedForkMessages(source, inherited, 100_000)[2]).toMatchObject(result);
    expect(projectCopiedForkMessages(source, inherited)[2]).toMatchObject(result);
    expect(source).toEqual(saved);
  },
);

it("keeps the edges of a pasted text block and the full latest exchange in a review", () => {
  const paste = "a".repeat(511) + "😅" + "middle".repeat(3_000) + "🌍" + "z".repeat(511);
  const earlier: AgentMessage = {
    role: "user",
    content: [{ type: "text", text: paste }],
    timestamp: 1,
  };
  const latest = [user(paste, 2), assistant("Verified.", 3)];
  const review = projectCopiedForkMessages([earlier, ...latest], new WeakSet([earlier]), 1_000);

  expect(review[0]).toMatchObject({
    content: [
      { type: "text", text: "a".repeat(511) + "\n[Middle omitted for review]\n" + "z".repeat(511) },
    ],
  });
  expect(review.slice(1)).toEqual(latest);
});

it("drops whole older exchanges when excerpts still exceed the review budget", () => {
  const earlier = [
    user("First.", 1),
    assistant("Large reply. ".repeat(4_000), 2),
    user("Earlier correction.", 3),
    assistant("Applied.", 4),
  ];
  const latest = [user("Verify.", 5), assistant("Done.", 6)];
  const review = projectCopiedForkMessages([...earlier, ...latest], new WeakSet(earlier), 1_000);

  expect(review).toMatchObject([...earlier.slice(2), ...latest]);
});
