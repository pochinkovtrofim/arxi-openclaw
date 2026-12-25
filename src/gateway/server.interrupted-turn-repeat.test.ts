import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { DEFAULT_MISSING_TOOL_RESULT_TEXT } from "@openclaw/llm-core/types";
import { expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
} from "../../test/helpers/gateway-integration-fixtures.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../test/helpers/openclaw-test-instance.js";
import { runQaGatewayTestFixture } from "../../test/helpers/qa-gateway-test-lifetime.js";
import { modelDefinition } from "../agents/model-auth.fixtures.test-support.js";
import { cliRecoveryEntrypoints } from "../cli/cli-entrypoint.test-support.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";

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
    const provider = createServer((request, response) => {
      void (async () => {
        modelRequests.push(await readRequestText(request));
        if (!cut && interrupted === "answer") {
          await fs.writeFile(started, "");
          return;
        }
        const command = !cut;
        const block = command
          ? { type: "tool_use", id: "toolu_long_command", name: "exec", input: {} }
          : { type: "text", text: "" };
        const delta = command
          ? {
              type: "input_json_delta",
              partial_json: JSON.stringify({ command: `touch '${started}' && sleep 100` }),
            }
          : { type: "text_delta", text: answer };
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          [
            {
              type: "message_start",
              message: {
                id: `msg_${modelRequests.length}`,
                type: "message",
                role: "assistant",
                model: "turn-fixture",
                content: [],
                stop_reason: null,
                usage: { input_tokens: 10, output_tokens: 0 },
              },
            },
            { type: "content_block_start", index: 0, content_block: block },
            { type: "content_block_delta", index: 0, delta },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: command ? "tool_use" : "end_turn" },
              usage: { output_tokens: 4 },
            },
            { type: "message_stop" },
          ]
            .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
            .join(""),
        );
      })().catch((error: unknown) => response.writeHead(500).end(String(error)));
    });
    let gateway: OpenClawTestInstance | undefined;
    let client: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
    await runQaGatewayTestFixture(
      context,
      async ({ signal, verifyCleanup }) => {
        const nodeExecutable = resolveTestNodeExecPath();
        gateway = await createOpenClawTestInstance({
          name: "interrupted-turn",
          entrypoint: resolveRuntimeWorkerArgv(
            resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli),
            nodeExecutable,
          ),
          gatewayCommandPrefix: [nodeExecutable],
          signal,
          verifyCleanup,
          env: {
            OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
            OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
            OPENCLAW_NO_RESPAWN: "1",
            NODE_DISABLE_COMPILE_CACHE: "1",
          },
        });
        const instance = gateway;
        delete instance.env.VITEST;
        delete instance.env.NODE_ENV;
        const workspace = instance.state.workspaceDir;
        await fs.mkdir(workspace, { recursive: true });
        started = path.join(workspace, "turn-started");
        await instance.state.writeConfig({
          agents: {
            defaults: {
              workspace,
              skipBootstrap: true,
              utilityModel: "",
              model: { primary: "turn-fixture/turn-fixture" },
            },
            entries: { main: {} },
          },
          models: {
            mode: "replace",
            providers: {
              "turn-fixture": {
                baseUrl: await listenLoopback(provider),
                apiKey: "local-fixture-key",
                api: "anthropic-messages",
                models: [
                  modelDefinition("turn-fixture", {
                    name: "Turn fixture",
                    api: "anthropic-messages",
                    reasoning: false,
                    contextWindow: 200_000,
                    maxTokens: 4096,
                  }),
                ],
              },
            },
          },
          tools: { exec: { host: "gateway", security: "full", ask: "off" } },
          gateway: { mode: "local", auth: { mode: "token", token: instance.gatewayToken } },
        });
        const connect = async () => {
          client = await connectGatewayClient({
            url: instance.url,
            token: instance.gatewayToken,
            clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
            mode: GATEWAY_CLIENT_MODES.BACKEND,
            deviceIdentity: null,
            signal,
            verifyCleanup,
          });
          return client;
        };
        const sessionKey = "agent:main:external:interrupted-turn";
        const message = {
          agentId: "main",
          sessionKey,
          message: question,
          deliver: false,
          idempotencyKey: "external:interrupted-turn",
        };
        await instance.startGateway();
        const first = await connect();
        await first.request("agent", message, { signal });
        await vi.waitFor(() => fs.access(started), { timeout: 60_000, interval: 100 });
        cut = true;
        if (end === "died") {
          await instance.crashGateway(signal);
        } else {
          await instance.stopGateway();
        }
        await disconnectGatewayClient(first);

        await instance.startGateway();
        const second = await connect();
        if (end === "died") {
          await vi.waitFor(
            () => expect(instance.logs()).toContain(`Skipped restart resume for ${sessionKey}`),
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
      async () => {
        if (client) {
          await disconnectGatewayClient(client);
        }
      },
      async () => {
        await gateway?.cleanup();
      },
      async () => {
        if (provider.listening) {
          await closeHttpServer(provider);
        }
      },
    );
  },
);
