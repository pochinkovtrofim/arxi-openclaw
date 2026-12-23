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

function nextRun() {
  return new Promise<void>((resolve) => {
    agentCommandMock.mockImplementationOnce(async () => resolve());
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
  const started = nextRun();

  const accepted = await sendAgain(turn.joinedKey, turn.joined.content);

  expect(accepted.payload).toMatchObject({ runId: turn.joinedKey });
  await started;
});

test("runs a joined message again when this Gateway repeated the run", async () => {
  const { originalRun, joinedKey, original, joined, reply } = createTurn();
  await restore([original, joined, reply], {});
  const repeated = nextRun();
  await sendAgain(originalRun, original.content);
  await repeated;
  const started = nextRun();

  const accepted = await sendAgain(joinedKey, joined.content);

  expect(accepted.payload).toMatchObject({ runId: joinedKey });
  await started;
});
