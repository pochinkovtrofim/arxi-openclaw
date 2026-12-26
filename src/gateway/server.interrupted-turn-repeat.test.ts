import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_MISSING_TOOL_RESULT_TEXT } from "@openclaw/llm-core/types";
import { expect, it, vi } from "vitest";
import { sendModelReply, withKillableGateway } from "./interrupted-turn.test-support.js";

const question = "Check the server and tell me how it went.";
const answer = "I was cut short, so I looked again: all is well.";

it.for([
  { interrupted: "command", end: "died" },
  { interrupted: "answer", end: "died" },
  { interrupted: "command", end: "was stopped" },
  { interrupted: "answer", end: "was stopped" },
] as const)(
  "answers a repeated message once after its process $end in the middle of its $interrupted",
  { timeout: 240_000 },
  async ({ interrupted, end }, context) => {
    let started = "";
    let cut = false;
    const modelRequests: string[] = [];
    await withKillableGateway(
      context,
      async (request, response) => {
        modelRequests.push(request);
        if (cut) {
          sendModelReply(response, answer);
        } else if (interrupted === "answer") {
          await fs.writeFile(started, "");
        } else {
          sendModelReply(response, { command: `touch '${started}' && sleep 100` });
        }
      },
      async ({ gateway, connect, disconnect, signal }) => {
        started = path.join(gateway.state.workspaceDir, "turn-started");
        const sessionKey = "agent:main:external:interrupted-turn";
        const message = {
          agentId: "main",
          sessionKey,
          message: question,
          deliver: false,
          idempotencyKey: "external:interrupted-turn",
        };
        await gateway.startGateway();
        const first = await connect();
        await first.request("agent", message, { signal });
        await vi.waitFor(() => fs.access(started), { timeout: 60_000, interval: 100 });
        cut = true;
        if (end === "died") {
          await gateway.crashGateway(signal);
        } else {
          await gateway.stopGateway();
        }
        await disconnect();

        await gateway.startGateway();
        const second = await connect();
        if (end === "died") {
          await vi.waitFor(
            () => expect(gateway.logs()).toContain(`Skipped restart resume for ${sessionKey}`),
            { timeout: 60_000, interval: 100 },
          );
        }
        const repeated = await second.request<{ runId: string; status: string }>("agent", message, {
          signal,
          timeoutMs: 65_000,
        });
        expect(repeated.runId).toBe(message.idempotencyKey);
        const { status, error } =
          repeated.status === "ok"
            ? { status: "ok", error: undefined }
            : await second.request<{ status: string; error?: string }>(
                "agent.wait",
                { runId: repeated.runId, timeoutMs: 60_000 },
                { signal, timeoutMs: 65_000 },
              );
        expect({ status, error }).toEqual({ status: "ok", error: undefined });
        const { messages } = await second.request<{ messages: { role: string }[] }>(
          "chat.history",
          { sessionKey, limit: 30 },
          { signal },
        );
        const said = (role: string, text: string) =>
          messages.filter((entry) => entry.role === role && JSON.stringify(entry).includes(text));
        expect(said("user", question)).toHaveLength(1);
        expect(said("assistant", answer)).toHaveLength(1);
        expect(said("assistant", "The Gateway restarted")).toEqual([]);
        expect(modelRequests).toHaveLength(2);
        if (end === "died") {
          expect(modelRequests[1]?.includes(DEFAULT_MISSING_TOOL_RESULT_TEXT)).toBe(
            interrupted === "command",
          );
        }
      },
    );
  },
);
