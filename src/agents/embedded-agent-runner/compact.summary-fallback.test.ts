import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, onTestFinished } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { closePreparedModelRuntimeSnapshots } from "../prepared-model-runtime.lifecycle.js";
import {
  beginForegroundSessionMaintenance,
  createSessionMaintenanceOwner,
} from "../session-maintenance/coordinator.js";
import { SessionManager } from "../sessions/session-manager.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import { compactQueuedEmbeddedAgentSession } from "./compact.queued.js";

it("stops a stalled background summary request when the foreground turn is admitted", async () => {
  const summaryArrived = createDeferred();
  const requestClosed = createDeferred();
  const server = http.createServer((request) => {
    request.socket.once("close", () => requestClosed.resolve());
    request.once("end", () => summaryArrived.resolve());
    request.resume();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  });
  const baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1";
  const state = await createOpenClawTestState({ prefix: "openclaw-summary-fallback-" });
  onTestFinished(async () => {
    await closePreparedModelRuntimeSnapshots();
    await state.cleanup();
  });
  const model = (id: string) => ({
    id,
    name: id,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_000,
    maxTokens: 1024,
  });
  const config: OpenClawConfig = {
    agents: {
      defaults: {
        workspace: state.workspaceDir,
        model: {
          primary: "fixture/model",
        },
        compaction: {
          timeoutSeconds: 60,
          keepRecentTokens: 300,
        },
      },
    },
    models: {
      providers: {
        fixture: {
          api: "openai-completions",
          apiKey: "synthetic-fixture",
          baseUrl,
          models: [model("model")],
        },
      },
    },
    plugins: { enabled: false, slots: { memory: "none" } },
  };
  await state.writeConfig(config);
  const target = {
    agentId: "main",
    sessionId: "summary-fallback",
    sessionKey: "agent:main:summary-fallback",
    storePath: state.path("sessions.sqlite"),
  };
  await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: 1 });
  const manager = await SessionManager.openAsync(target, state.workspaceDir);
  const FILLER = "older context ".repeat(200);
  for (let turn = 0; turn < 8; turn += 1) {
    await manager.appendMessageAsync({
      role: "user",
      content: `ask ${turn}: ${FILLER}`,
      timestamp: turn * 10 + 1,
    });
    await manager.appendMessageAsync({
      role: "assistant",
      content: [{ type: "toolCall", id: `call-${turn}`, name: "read", arguments: {} }],
      api: "openai-completions",
      provider: "fixture",
      model: "model",
      usage: createZeroUsageFixture(),
      stopReason: "toolUse",
      timestamp: turn * 10 + 2,
    });
    await manager.appendMessageAsync({
      role: "toolResult",
      toolCallId: `call-${turn}`,
      toolName: "read",
      content: [{ type: "text", text: `result ${turn}: ${FILLER}` }],
      isError: false,
      timestamp: turn * 10 + 3,
    });
  }
  const sessionKey = target.sessionKey;
  const owner = createSessionMaintenanceOwner({ sessionKey, preemptible: true });
  const background = owner.track(
    owner.run(() =>
      compactQueuedEmbeddedAgentSession(
        {
          ...target,
          sessionTarget: target,
          sessionFile: sessionKey,
          workspaceDir: state.workspaceDir,
          agentDir: state.agentDir(),
          config,
          provider: "fixture",
          model: "model",
          trigger: "budget",
          force: true,
          abortSignal: owner.signal,
          enqueue: async (task) => await task(),
        },
        { sourceAuthority: { assertActive: () => {}, operatorAuthority: undefined } },
      ),
    ),
  );
  await Promise.race([
    summaryArrived.promise,
    background.then((result) => {
      throw new Error(
        `Compaction did not request a summary: ${result.reason ?? result.failure?.reason ?? "finished"}`,
      );
    }),
  ]);
  const startedAt = performance.now();
  const release = await beginForegroundSessionMaintenance(sessionKey);
  const waitedMs = performance.now() - startedAt;
  release();

  expect(waitedMs).toBeLessThan(2_000);
  // Cancellation either reports a failed compaction or rejects as aborted.
  const outcome = await background.catch((error: unknown) => error);
  expect(
    String(
      outcome instanceof Error ? outcome.name : (outcome as { compacted?: boolean }).compacted,
    ),
  ).toMatch(/^(AbortError|false)$/);
  // The abort reached the provider request, not only the awaiting promise.
  await requestClosed.promise;
});
