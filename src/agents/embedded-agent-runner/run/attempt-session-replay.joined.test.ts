import { expect, it } from "vitest";
import { createFailureMessage } from "../../../../packages/agent-core/src/turn-interruption.js";
import type { Context } from "../../../llm/types.js";
import {
  createAssistant,
  holdAssistantResponse,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import type { AgentSession } from "../../sessions/agent-session.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { withInterruptedTurn, withReplaySession } from "./attempt-session-replay.test-support.js";

registerAgentSessionLoopTestLifecycle();

const joined = "And only with breakfast";
const cutShort = "cut short before its reply reached the person";

/** What the model was asked, message by message. */
async function askAgain(session: AgentSession, submit: () => Promise<void>) {
  const requests: Context["messages"][] = [];
  streamMocks.streamSimple.mockImplementation((_model, request) => {
    requests.push(structuredClone(request.messages));
    const answer = holdAssistantResponse("One answer to both.");
    answer.release();
    return answer.response;
  });
  await submit();
  expect(requests).toHaveLength(1);
  expect(session.getLastAssistantText()).toBe("One answer to both.");
  return JSON.stringify(requests[0]);
}

async function readUserMessages(target: Parameters<typeof SessionManager.openAsync>[0]) {
  const kept = await SessionManager.openAsync(target);
  return kept
    .getBranch()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "user" ? [entry.message] : [],
    );
}

function expectOnceInOrder(asked: string, parts: string[]) {
  expect(parts.map((part) => asked.split(part).length - 1)).toEqual(parts.map(() => 1));
  const places = parts.map((part) => asked.indexOf(part));
  expect(places).toEqual(places.toSorted((left, right) => left - right));
}

it.each<[string, Parameters<typeof withInterruptedTurn>[2], boolean?]>([
  ["died with its VM", { toolProgress: true, interruptedTurn: false }],
  ["was aborted by a restart", { toolProgress: true, interruptedTurn: true }],
  ["had finished a reply before it", { finishedReply: "Hotel Ciutat", interruptedTurn: false }],
  ["kept its first context", { toolProgress: true, interruptedTurn: false }, true],
  [
    "had waited too long for its model",
    {
      interruptedTurn: false,
      afterJoined: createFailureMessage(testModel, new Error("The model went silent"), true),
    },
  ],
  [
    "had got nothing from its model",
    { interruptedTurn: false, afterJoined: createAssistant(testModel, []) },
  ],
])("a run that took a second message and %s asks the model again", async (_name, cut, context) => {
  await withInterruptedTurn(
    context === true,
    async (fixture) => {
      await withReplaySession(fixture, async (session, submit) => {
        const asked = await askAgain(session, submit);

        expectOnceInOrder(asked, [fixture.attempt.prompt, joined, cutShort]);
        const said = await readUserMessages(fixture.target);
        expect(said.map((message) => message.content)).toEqual([fixture.attempt.prompt, joined]);
        expect(JSON.stringify(said[0])).not.toContain(joined);
      });
    },
    { ...cut, joined },
  );
});

it("sends an answer it had finished and asks only for the rest", async () => {
  await withInterruptedTurn(
    false,
    async (fixture) => {
      await withReplaySession(fixture, async (session, submit) => {
        const asked = await askAgain(session, submit);

        expect(fixture.attempt.unsentAnswers?.map(({ content }) => content)).toEqual([
          [{ type: "text", text: "Hotel Ciutat" }],
        ]);
        expectOnceInOrder(asked, ["Hotel Ciutat", joined, cutShort, "sent to them now"]);
      });
    },
    { finishedReply: "Hotel Ciutat", interruptedTurn: false, joined },
  );
});

it("sends no earlier answer when it asks the whole request again", async () => {
  await withInterruptedTurn(
    false,
    async (fixture) => {
      fixture.attempt.rejoinedMessages = undefined;
      await withReplaySession(fixture, async (session, submit) => {
        const asked = await askAgain(session, submit);

        expect(fixture.attempt.unsentAnswers).toBeUndefined();
        expect(asked.lastIndexOf(fixture.attempt.prompt)).toBeGreaterThan(asked.indexOf(joined));
      });
    },
    {
      finishedReply: "Hotel Ciutat",
      interruptedTurn: false,
      joined,
      afterJoined: createFailureMessage(testModel, new Error("The model went silent"), false),
    },
  );
});

it("repeats the request after a message of another turn", async () => {
  const other = "A question of another turn";
  await withInterruptedTurn(
    false,
    async (fixture) => {
      await withReplaySession(fixture, async (session, submit) => {
        const asked = await askAgain(session, submit);

        const { prompt } = fixture.attempt;
        expect(fixture.attempt.unsentAnswers).toBeUndefined();
        expectOnceInOrder(asked, [joined, other, cutShort]);
        expect(asked.lastIndexOf(prompt)).toBeGreaterThan(asked.indexOf(other));
        const said = await readUserMessages(fixture.target);
        expect(said.map((message) => message.content)).toEqual([prompt, joined, other]);
      });
    },
    {
      finishedReply: "Hotel Ciutat",
      interruptedTurn: false,
      joined,
      afterJoined: { role: "user", content: other, timestamp: 6 },
    },
  );
});

it("names a joined message that the history no longer holds", async () => {
  await withInterruptedTurn(
    false,
    async (fixture) => {
      fixture.attempt.rejoinedMessages = [joined];
      await withReplaySession(fixture, async (session, submit) => {
        const asked = await askAgain(session, submit);

        expectOnceInOrder(asked, [fixture.attempt.prompt, cutShort, joined]);
      });
    },
    { toolProgress: true, interruptedTurn: false },
  );
});
