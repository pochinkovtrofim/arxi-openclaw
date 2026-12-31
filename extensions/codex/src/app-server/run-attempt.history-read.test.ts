import path from "node:path";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import * as diagnostics from "openclaw/plugin-sdk/diagnostic-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import {
  createMockPluginRegistry,
  loadUserTurnTranscriptRecorderFactoryForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { awaitGateBeforeSettlement } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assistantMessage,
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
  userMessage,
} from "./run-attempt-test-harness.js";
import { attachSqliteSessionTarget } from "./sqlite-session.test-helpers.js";

const order = vi.hoisted(() => ({
  events: [] as string[],
  historyGate: undefined as Promise<void> | undefined,
  workspaceStarted: undefined as (() => void) | undefined,
  failFirstRead: false,
}));

vi.mock(import("./attempt-context.js"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    async readMirroredSessionHistoryMessages(...args) {
      order.events.push("history-read:start");
      if (order.failFirstRead) {
        order.failFirstRead = false;
        throw new Error("transcript changed during the early read");
      }
      await order.historyGate;
      const messages = await actual.readMirroredSessionHistoryMessages(...args);
      order.events.push("history-read:end");
      return messages;
    },
  } satisfies typeof actual;
});

vi.mock(import("./run-attempt-tool-setup.js"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    async prepareCodexAttemptTools(...args) {
      order.events.push("tools:start");
      return await actual.prepareCodexAttemptTools(...args);
    },
  } satisfies typeof actual;
});

vi.mock(import("./attempt-workspace-context.js"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    async buildCodexWorkspaceBootstrapContext(...args) {
      order.events.push("workspace-bootstrap:start");
      order.workspaceStarted?.();
      return await actual.buildCodexWorkspaceBootstrapContext(...args);
    },
  } satisfies typeof actual;
});

setupRunAttemptTestHooks({ sessionOwner: null });

afterEach(() => {
  order.events.length = 0;
  order.historyGate = undefined;
  order.workspaceStarted = undefined;
  order.failFirstRead = false;
  vi.restoreAllMocks();
});

type AttemptParams = ReturnType<typeof createTestParams>;

async function completeTurn(params: AttemptParams) {
  const harness = createStartedThreadHarness();
  const run = runCodexAppServerAttempt(params);
  await awaitGateBeforeSettlement(
    harness.waitForMethod("turn/start"),
    run,
    "Codex attempt settled before turn/start",
  );
  await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  return await run;
}

let sessionIndex = 0;

async function runParams({ admitted = true } = {}) {
  const params = createTestParams();
  params.agentId = "main";
  const sessionId = `history-read-${++sessionIndex}`;
  await attachSqliteSessionTarget(params, path.join(tempDir, `${sessionId}.sqlite`), sessionId);
  const target = {
    agentId: "main",
    sessionId: params.sessionId,
    sessionKey: params.sessionKey!,
    storePath: params.sessionTarget!.storePath!,
  };
  const manager = await SessionManager.openAsync(target, params.workspaceDir);
  await manager.appendMessageAsync(userMessage("Plan the garden beds.", 1));
  await manager.appendMessageAsync(assistantMessage("Three beds along the fence.", 2));
  if (admitted) {
    const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
    const recorder = createRecorder({
      input: { text: params.prompt, idempotencyKey: `${params.runId}:user` },
      target: { ...target, sessionEntry: undefined },
    });
    await recorder.persistApproved();
    params.userTurnTranscriptRecorder = recorder;
    params.suppressNextUserMessagePersistence = true;
  }
  return params;
}

describe("Codex attempt history read", () => {
  it("starts an admitted turn's read once, before tool preparation, and reports each context step", async () => {
    vi.spyOn(diagnostics, "areDiagnosticsEnabledForProcess").mockReturnValue(true);
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_prompt_build",
          pluginId: "probe",
          registrationId: "probe-read",
          requiresToolAuthority: true,
          handler: async () => undefined,
        },
      ]),
    );
    const reported: string[][] = [];
    const unsubscribe = diagnostics.onInternalDiagnosticEvent((event) => {
      if (event.type === "context.stages") {
        reported.push(event.stages.map((stage) => stage.name));
      }
    });
    try {
      await completeTurn(await runParams());
      await diagnostics.waitForDiagnosticEventsDrained();
    } finally {
      unsubscribe();
    }

    expect(order.events.filter((event) => event === "history-read:start")).toHaveLength(1);
    expect(order.events.indexOf("history-read:start")).toBeLessThan(
      order.events.indexOf("tools:start"),
    );
    const preparation = reported.find((stages) => stages.includes("context"));
    expect(preparation).toEqual(
      expect.arrayContaining([
        "context-history",
        "context-workspace",
        "context-watched",
        "hook-probe-probe-read",
      ]),
    );
  });

  it("loads workspace files while the history read is still running", async () => {
    const gate = createDeferred<void>();
    const workspace = createDeferred<void>();
    order.historyGate = gate.promise;
    order.workspaceStarted = workspace.resolve;
    const run = completeTurn(await runParams());
    try {
      await awaitGateBeforeSettlement(
        workspace.promise,
        run,
        "Codex attempt settled before workspace bootstrap",
      );
      expect(order.events).toContain("history-read:start");
      expect(order.events).not.toContain("history-read:end");
    } finally {
      gate.resolve();
      await run;
    }
    expect(order.events).toContain("history-read:end");
  });

  it("reads again in context preparation when the early read fails", async () => {
    order.failFirstRead = true;
    const result = await completeTurn(await runParams());
    expect(result.promptError).toBeFalsy();
    expect(order.events.filter((event) => event === "history-read:start")).toHaveLength(2);
    expect(order.events).toContain("history-read:end");
  });

  it("reads an unadmitted turn's history only in context preparation", async () => {
    await completeTurn(await runParams({ admitted: false }));
    expect(order.events.filter((event) => event === "history-read:start")).toHaveLength(1);
    expect(order.events.indexOf("tools:start")).toBeLessThan(
      order.events.indexOf("history-read:start"),
    );
  });
});
