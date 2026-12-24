import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../../test/helpers/temp-dir.js";
import { appendTranscriptMessages } from "../config/sessions/session-accessor.js";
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
  [
    "the reply never reached delivery",
    ({ original, joined, reply }) => [original, joined, reply],
    {
      pendingFinalDelivery: {
        kind: "transport-only",
        intentId: "intent",
        createdAt: 3_050,
        deliveries: [{ id: "delivery", state: "prepared" }],
      },
    },
  ],
])("runs a joined message again when %s", async (_name, messages, entry) => {
  const turn = createTurn();
  await restore(messages(turn), { ...turn.finished, ...entry });
  const started = nextRequest();

  const accepted = await sendAgain(turn.joinedKey, turn.joined.content);

  expect(accepted.payload).toMatchObject({ runId: turn.joinedKey });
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
