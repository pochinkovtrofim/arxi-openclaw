import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { sendModelReply, withKillableGateway } from "./interrupted-turn.test-support.js";

const sessionKey = "agent:main:external:joined-turn";
const runId = "external:joined-turn";
const questions = ["Is it raining?", "Is the shop open?", "Is the train late?", "Is Anna home?"];
const answers = ["No, it is dry.", "Yes, until nine.", "No, it is on time.", "Yes, since noon."];

it.for([
  { joined: 1, cut: "its process died" },
  { joined: 3, cut: "its process died" },
  { joined: 1, cut: "its model failed" },
  { joined: 3, cut: "its model failed" },
] as const)(
  "sends every answer once when $joined messages joined the run and $cut during the last answer",
  { timeout: 240_000 },
  async ({ joined, cut }, context) => {
    const asked = questions.slice(0, joined + 1);
    const heard = asked.map(() => createDeferred<void>());
    const steered = asked.slice(1).map(() => createDeferred<void>());
    let requests = 0;
    await withKillableGateway(
      context,
      async (request, response) => {
        requests += 1;
        const places = asked.map((question) => request.lastIndexOf(question));
        const last = places.indexOf(Math.max(...places));
        const again = requests > asked.length;
        heard[last]!.resolve();
        if (last < joined) {
          await steered[last]!.promise;
        } else if (!again) {
          if (cut === "its model failed") {
            response.writeHead(529, { "content-type": "application/json" });
            response.end(
              JSON.stringify({
                type: "error",
                error: { type: "overloaded_error", message: "Overloaded" },
              }),
            );
          }
          return;
        }
        sendModelReply(response, answers[last]!);
      },
      async ({ gateway, connect, disconnect, signal }) => {
        const first = {
          agentId: "main",
          sessionKey,
          message: asked[0],
          deliver: false,
          idempotencyKey: runId,
        };
        await gateway.startGateway();
        let client = await connect();
        await client.request("agent", first, { signal });
        for (const [index, message] of asked.slice(1).entries()) {
          await heard[index]!.promise;
          const steer = (expectedRunId: string) =>
            client.request(
              "agent.steer",
              { sessionKey, expectedRunId, message, idempotencyKey: `external:joined-${index}` },
              { signal, timeoutMs: 65_000 },
            );
          const joining = steer(runId);
          // Both take the same way in, so the first is in the run's queue when the second is refused.
          await client.request(
            "agent.steer",
            {
              sessionKey,
              expectedRunId: "external:none",
              message,
              idempotencyKey: `probe-${index}`,
            },
            { signal, timeoutMs: 65_000 },
          );
          steered[index]!.resolve();
          await expect(joining).resolves.toEqual({ status: "steered", runId });
        }
        await heard[joined]!.promise;
        if (cut === "its process died") {
          await gateway.crashGateway(signal);
          await disconnect();
          await gateway.startGateway();
          client = await connect();
          await vi.waitFor(
            () => expect(gateway.logs()).toContain(`Skipped restart resume for ${sessionKey}`),
            { timeout: 60_000, interval: 100 },
          );
          await client.request("agent", first, { signal, timeoutMs: 65_000 });
        }

        const { status, payloads } = await client.request<{
          status: string;
          payloads?: { text?: string }[];
        }>("agent.wait", { runId, timeoutMs: 60_000 }, { signal, timeoutMs: 65_000 });

        expect(status).toBe("ok");
        expect(payloads?.map(({ text }) => text)).toEqual(answers.slice(0, joined + 1));
        expect(requests).toBe(asked.length + 1);
      },
    );
  },
);

it(
  "sends no answer again that went out with its own run before the process died",
  { timeout: 240_000 },
  async (context) => {
    const [first, second] = questions.slice(0, 2).map((message, index) => ({
      agentId: "main",
      sessionKey,
      message,
      deliver: false,
      idempotencyKey: `external:own-turn-${index}`,
    }));
    const working = createDeferred<void>();
    let requests = 0;
    await withKillableGateway(
      context,
      async (request, response) => {
        requests += 1;
        if (requests === 2) {
          working.resolve();
          return;
        }
        sendModelReply(response, answers[request.includes(second!.message!) ? 1 : 0]!);
      },
      async ({ gateway, connect, disconnect, signal }) => {
        await gateway.startGateway();
        let client = await connect();
        const answersTo = async (turn: typeof first) => {
          const { payloads } = await client.request<{ payloads?: { text?: string }[] }>(
            "agent.wait",
            { runId: turn!.idempotencyKey, timeoutMs: 60_000 },
            { signal, timeoutMs: 65_000 },
          );
          return payloads?.map(({ text }) => text);
        };
        await client.request("agent", first, { signal });
        expect(await answersTo(first)).toEqual([answers[0]]);
        await client.request("agent", second, { signal });
        await working.promise;
        await gateway.crashGateway(signal);
        await disconnect();
        await gateway.startGateway();
        client = await connect();
        await vi.waitFor(
          () => expect(gateway.logs()).toContain(`Skipped restart resume for ${sessionKey}`),
          { timeout: 60_000, interval: 100 },
        );
        await client.request("agent", second, { signal, timeoutMs: 65_000 });

        expect(await answersTo(second)).toEqual([answers[1]]);
        expect(requests).toBe(3);
      },
    );
  },
);
