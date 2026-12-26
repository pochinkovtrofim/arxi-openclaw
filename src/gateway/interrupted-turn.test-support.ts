import fs from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { TestContext } from "vitest";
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

export function sendModelReply(response: ServerResponse, reply: { command: string } | string) {
  const command = typeof reply === "string" ? undefined : reply.command;
  const block =
    command === undefined
      ? { type: "text", text: "" }
      : { type: "tool_use", id: "toolu_long_command", name: "exec", input: {} };
  const delta =
    command === undefined
      ? { type: "text_delta", text: reply }
      : { type: "input_json_delta", partial_json: JSON.stringify({ command }) };
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(
    [
      {
        type: "message_start",
        message: {
          id: "msg_fixture",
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
        delta: { stop_reason: command === undefined ? "end_turn" : "tool_use" },
        usage: { output_tokens: 4 },
      },
      { type: "message_stop" },
    ]
      .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
      .join(""),
  );
}

/** A Gateway in a process of its own, so a test can kill it in the middle of a turn. */
export async function withKillableGateway(
  context: TestContext,
  answerModelRequest: (request: string, response: ServerResponse) => Promise<void>,
  run: (fixture: {
    gateway: OpenClawTestInstance;
    connect: () => ReturnType<typeof connectGatewayClient>;
    disconnect: () => Promise<void>;
    signal: AbortSignal;
  }) => Promise<void>,
) {
  const provider = createServer((request, response) => {
    void readRequestText(request)
      .then((body) => answerModelRequest(body, response))
      .catch((error: unknown) => response.writeHead(500).end(String(error)));
  });
  let gateway: OpenClawTestInstance | undefined;
  let client: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
  const disconnect = async () => {
    const connected = client;
    client = undefined;
    if (connected) {
      await disconnectGatewayClient(connected);
    }
  };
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
      await run({ gateway: instance, connect, disconnect, signal });
    },
    disconnect,
    async () => {
      await gateway?.cleanup();
    },
    async () => {
      if (provider.listening) {
        await closeHttpServer(provider);
      }
    },
  );
}
