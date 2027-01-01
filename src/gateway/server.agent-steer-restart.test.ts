import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../../test/helpers/temp-dir.js";
import {
  appendTranscriptMessages,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import {
  agentCommandMock,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  rpcReq,
  startConnectedServerWithClient,
  testState,
  writeSessionStore,
} from "./test-helpers.js";
import { releaseGatewaySessionStoreFixture } from "./test/server-sessions-resources.test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const sessionKey = "agent:main:main";
const joinedAt = 2_000;

let gateway: Awaited<ReturnType<typeof startConnectedServerWithClient>>;
const tempDirs: string[] = [];

beforeAll(async () => {
  gateway = await startConnectedServerWithClient();
});

afterAll(async () => {
  gateway.ws.close();
  await gateway.server.close();
});

beforeEach(async () => {
  testState.sessionStorePath = path.join(makeTempDir(tempDirs, "openclaw-gw-"), "sessions.json");
  await prepareGatewayReplyRuntimeForTest();
});

afterEach(async () => {
  for (const dir of tempDirs) {
    await releaseGatewaySessionStoreFixture(dir);
  }
  cleanupTempDirs(tempDirs);
});

/** A run and the message that joined it, under ids this Gateway has never seen. */
function createTurn() {
  const id = randomUUID();
  const originalRun = `external:original-${id}`;
  const joinedKey = `external:joined-${id}`;
  const ownTurn = {
    role: "user",
    content: "Under 120 euros, please.",
    timestamp: joinedAt,
    idempotencyKey: `${joinedKey}:user`,
  };
  return {
    originalRun,
    joinedKey,
    original: {
      role: "user",
      content: "Find me a hotel in Girona for Friday.",
      timestamp: 1_000,
      idempotencyKey: `${originalRun}:user`,
    },
    ownTurn,
    joined: { ...ownTurn, __openclaw: { steerTargetRunId: originalRun } },
    reply: {
      role: "assistant",
      content: [{ type: "text", text: "Hotel Ciutat has a room for 98 euros." }],
      stopReason: "stop",
      timestamp: 3_000,
      __openclaw: { runId: originalRun },
    },
    finished: {
      lastRunId: originalRun,
      status: "done",
      startedAt: 1_500,
      endedAt: 3_100,
    } satisfies Partial<InternalSessionEntry>,
  };
}

type Turn = ReturnType<typeof createTurn>;

type DeliveryState = "prepared" | "queued" | "delivered" | "suppressed" | "unknown";

/** What the session keeps of the last finished reply; before `sourceRunId` it did not name its run. */
function replyMark(
  state: DeliveryState,
  sourceRunId?: string,
): Pick<InternalSessionEntry, "pendingFinalDelivery"> {
  return {
    pendingFinalDelivery: {
      kind: "transport-only",
      intentId: "intent",
      createdAt: 3_050,
      ...(sourceRunId ? { sourceRunId } : {}),
      deliveries: [{ id: "delivery", state }],
    },
  };
}

/** The copy that a final reply sent with the message tool leaves behind. */
const toolReply = {
  role: "assistant",
  provider: "openclaw",
  model: "delivery-mirror",
  content: [{ type: "text", text: "Hotel Ciutat has a room for 98 euros." }],
  stopReason: "stop",
  timestamp: 1_900,
  openclawDeliveryMirror: { kind: "message-tool-source-reply", final: true },
};

/** Leaves on disk what the previous Gateway had written when it was killed. */
async function restore(messages: object[], entry: Partial<InternalSessionEntry>) {
  const sessionId = "steer-restart";
  await writeSessionStore({
    entries: { [sessionKey]: { sessionId, updatedAt: Date.now(), ...entry } },
  });
  await appendTranscriptMessages(
    { agentId: "main", sessionKey, sessionId, storePath: testState.sessionStorePath! },
    { messages: messages.map((message) => ({ message })) },
  );
}

function sendAgain(idempotencyKey: string, message: string) {
  return rpcReq(gateway.ws, "agent", { sessionKey, message, deliver: false, idempotencyKey });
}

type StartedRun = { message: string; rejoinedMessages?: readonly string[] };

function nextRequest() {
  return new Promise<StartedRun>((resolve) => {
    agentCommandMock.mockImplementationOnce(async (request: StartedRun) => resolve(request));
  });
}

test("gives back the run that answered a joined message before the restart", async () => {
  const { originalRun, joinedKey, original, joined, reply, finished } = createTurn();
  await restore([original, joined, reply], finished);

  const replayed = await sendAgain(joinedKey, joined.content);

  expect(replayed.payload).toEqual({
    runId: originalRun,
    status: "ok",
    steered: true,
    settled: true,
  });
  expect(agentCommandMock).not.toHaveBeenCalled();
});

test.each<[string, (turn: Turn) => object[], Partial<InternalSessionEntry>?]>([
  ["no reply follows it", ({ original, joined }) => [original, joined]],
  ["the reply came before it", ({ original, joined, reply }) => [original, reply, joined]],
  [
    "the reply stopped for a tool",
    ({ original, joined, reply }) => [original, joined, { ...reply, stopReason: "toolUse" }],
  ],
  [
    "the reply failed",
    ({ original, joined, reply }) => [original, joined, { ...reply, stopReason: "error" }],
  ],
  [
    "the reply was aborted",
    ({ original, joined, reply }) => [original, joined, { ...reply, stopReason: "aborted" }],
  ],
  [
    "the reply belongs to another run",
    ({ original, joined, reply }) => [
      original,
      joined,
      { ...reply, __openclaw: { runId: "external:other" } },
    ],
  ],
  ["it was its own turn", ({ original, ownTurn, reply }) => [original, ownTurn, reply]],
  [
    "the run started again after it",
    ({ original, joined, reply }) => [original, joined, reply],
    { startedAt: joinedAt + 1 },
  ],
  ...(["prepared", "suppressed", "unknown"] as const).map(
    (state): [string, (turn: Turn) => object[], Partial<InternalSessionEntry>] => [
      `the delivery of the reply is ${state}`,
      ({ original, joined, reply }) => [original, joined, reply],
      replyMark(state),
    ],
  ),
])("runs a joined message again when %s", async (_name, messages, entry) => {
  const turn = createTurn();
  await restore(messages(turn), { ...turn.finished, ...entry });
  const started = nextRequest();

  const accepted = await sendAgain(turn.joinedKey, turn.joined.content);

  expect(accepted.payload).toMatchObject({ runId: turn.joinedKey });
  await started;
});

test.each([true, false])(
  "a reply still in the delivery queue is waited for, then answers (names its run: %s)",
  async (namesItsRun) => {
    const { originalRun, joinedKey, original, joined, reply } = createTurn();
    const markOf = (state: DeliveryState) =>
      replyMark(state, namesItsRun ? originalRun : undefined);
    await restore([original, joined, reply], {
      lifecycleRunId: originalRun,
      startedAt: 1_500,
      ...markOf("queued"),
    });
    const offers = namesItsRun
      ? [
          { key: originalRun, text: original.content, answer: { runId: originalRun } },
          { key: joinedKey, text: joined.content, answer: { runId: originalRun, steered: true } },
        ]
      : [{ key: joinedKey, text: joined.content, answer: { runId: originalRun, steered: true } }];

    for (const { key, text } of offers) {
      expect((await sendAgain(key, text)).error).toMatchObject({
        code: "UNAVAILABLE",
        retryable: true,
        details: { code: "OUTBOUND_DELIVERY_QUEUED" },
      });
    }
    await patchSessionEntryCore(
      { agentId: "main", sessionKey, storePath: testState.sessionStorePath! },
      () => markOf("delivered"),
    );
    for (const { key, text, answer } of offers) {
      expect((await sendAgain(key, text)).payload).toEqual({
        ...answer,
        status: "ok",
        settled: true,
      });
    }
    expect(agentCommandMock).not.toHaveBeenCalled();
  },
);

test.each<[string, (turn: Turn) => ReturnType<typeof replyMark>]>([
  ...(["prepared", "suppressed", "unknown"] as const).map(
    (state): [string, (turn: Turn) => ReturnType<typeof replyMark>] => [
      `${state}`,
      ({ originalRun }) => replyMark(state, originalRun),
    ],
  ),
  ["delivered for another run", () => replyMark("delivered", "external:other")],
  ["delivered for a run it does not name", () => replyMark("delivered")],
])("a run starts again when the last reply was %s", async (_name, mark) => {
  const turn = createTurn();
  const { originalRun, original, reply } = turn;
  await restore([original, reply], {
    lifecycleRunId: originalRun,
    startedAt: 1_500,
    ...mark(turn),
  });
  const started = nextRequest();

  const accepted = await sendAgain(originalRun, original.content);

  expect(accepted.payload).toMatchObject({ runId: originalRun, status: "accepted" });
  await started;
});

test("a run that starts again answers the messages that had joined it", async () => {
  const { originalRun, joinedKey, original, joined } = createTurn();
  const workAfter = Array.from({ length: 80 }, (_, index) => ({
    role: "toolResult",
    toolCallId: `read-${index}`,
    toolName: "read",
    content: [{ type: "text", text: "A page of hotels." }],
    isError: false,
    timestamp: joinedAt + index + 1,
    __openclaw: { runId: originalRun },
  }));
  const earlierTurn = [{ role: "user", content: "Hello", timestamp: 500 }, toolReply];
  await restore([...earlierTurn, original, joined, ...workAfter], {
    lifecycleRunId: originalRun,
    startedAt: 1_500,
  });
  const request = nextRequest();

  await sendAgain(originalRun, original.content);
  const { message, rejoinedMessages } = await request;
  const offer = (expectedRunId: string) =>
    rpcReq(gateway.ws, "agent.steer", {
      sessionKey,
      expectedRunId,
      message: joined.content,
      idempotencyKey: joinedKey,
    });
  const offered = await offer(originalRun);
  const offeredToAnother = await offer(`${originalRun}:fresh`);
  const sent = await sendAgain(joinedKey, joined.content);

  expect(message).toBe(original.content);
  expect(rejoinedMessages).toEqual([joined.content]);
  expect(offered.payload).toEqual({ status: "steered", runId: originalRun });
  expect(offeredToAnother.ok).toBe(false);
  expect(sent.payload).toEqual({ runId: originalRun, status: "ok", steered: true });
  expect(agentCommandMock).toHaveBeenCalledTimes(1);
});

test("a run that starts again leaves a message with files and what came after it to the host", async () => {
  const { originalRun, joinedKey, original, joined } = createTurn();
  const joinedWithFiles = {
    ...joined,
    content: "Closer to this square.",
    timestamp: joinedAt + 1,
    idempotencyKey: `${joinedKey}-photo:user`,
    __openclaw: {
      ...joined["__openclaw"],
      media: [{ url: "media://inbound/square.png", contentType: "image/png", kind: "image" }],
    },
  };
  const joinedAfter = {
    ...joined,
    content: "Is it far from there?",
    timestamp: joinedAt + 2,
    idempotencyKey: `${joinedKey}-after:user`,
  };
  await restore([original, joined, joinedWithFiles, joinedAfter], {
    lifecycleRunId: originalRun,
    startedAt: 1_500,
  });
  const request = nextRequest();

  await sendAgain(originalRun, original.content);

  expect((await request).rejoinedMessages).toEqual([joined.content]);
  const started = nextRequest();
  const sent = await sendAgain(`${joinedKey}-after`, joinedAfter.content);
  expect(sent.payload).toMatchObject({ runId: `${joinedKey}-after`, status: "accepted" });
  await started;
});

test.each(["the message with files is cut short", "a text behind it has not run yet"])(
  "the reply of a run that started again settles nothing it left to the host: %s",
  async (name) => {
    const { joinedKey, original, joined, reply } = createTurn();
    const withFiles = {
      ...joined,
      __openclaw: {
        ...joined["__openclaw"],
        media: [{ url: "media://inbound/square.png", contentType: "image/png", kind: "image" }],
      },
    };
    const behind = {
      ...joined,
      content: "Is it far from there?",
      timestamp: joinedAt + 1,
      idempotencyKey: `${joinedKey}-after:user`,
    };
    const text = name.startsWith("a text");
    const itsReply = { ...reply, timestamp: 3_500, __openclaw: { runId: joinedKey } };
    await restore([original, withFiles, behind, reply, ...(text ? [itsReply] : [])], {
      lifecycleRunId: text ? "heartbeat" : joinedKey,
      startedAt: 3_200,
    });
    const started = nextRequest();
    const key = text ? `${joinedKey}-after` : joinedKey;

    const sent = await sendAgain(key, text ? behind.content : withFiles.content);

    expect(sent.payload).toMatchObject({ runId: key, status: "accepted" });
    await started;
  },
);

test.each<[string, (turn: Turn) => object[]]>([
  ["answered its joined messages", ({ original, joined, reply }) => [original, joined, reply]],
  [
    "sent its reply with a tool to its own chat",
    ({ original, originalRun, joined }) => [
      original,
      { ...toolReply, __openclaw: { runId: originalRun } },
      joined,
    ],
  ],
  [
    "sent its reply with a tool to an outside channel",
    ({ original, joined }) => [original, toolReply, joined],
  ],
])("a run that had %s is not given joined messages again", async (_name, messages) => {
  const turn = createTurn();
  const { originalRun, joinedKey, original, joined, finished } = turn;
  await restore(messages(turn), finished);
  const repeated = nextRequest();
  await sendAgain(originalRun, original.content);
  expect((await repeated).rejoinedMessages).toBeUndefined();
  const started = nextRequest();

  const accepted = await sendAgain(joinedKey, joined.content);

  expect(accepted.payload).toMatchObject({ runId: joinedKey });
  await started;
});
