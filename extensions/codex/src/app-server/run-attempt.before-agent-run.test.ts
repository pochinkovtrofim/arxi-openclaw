import {
  AgentRunBlockedError,
  agentHarnessAttemptTerminal,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { createMockPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTestParams,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks();
afterEach(() => clearRuntimeConfigSnapshot());

function installGate(decision: unknown) {
  const handler = vi.fn<(event: unknown, context: unknown) => unknown>(() => decision);
  initializeGlobalHookRunner(createMockPluginRegistry([{ hookName: "before_agent_run", handler }]));
  return handler;
}

describe("runCodexAppServerAttempt before_agent_run gate", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  });

  it("ends a blocked scheduled run before Codex starts a model turn", async () => {
    const gate = installGate({
      outcome: "block",
      reason: "threads_root_only",
      message: "Ro's thread check skipped without spending tokens",
      hold: true,
    });
    const harness = createStartedThreadHarness();
    const params = Object.assign(createTestParams(), { jobId: "job-threads" });
    setRuntimeConfigSnapshot(params.config ?? {});

    const result = await runCodexAppServerAttempt(params);

    expect(gate).toHaveBeenCalledOnce();
    expect(gate.mock.calls[0]?.[1]).toMatchObject({ runId: params.runId, jobId: "job-threads" });
    expect(harness.requests.map(({ method }) => method)).not.toContain("turn/start");
    const terminal = agentHarnessAttemptTerminal.project(result.terminal);
    expect(terminal.promptErrorSource).toBe("hook:before_agent_run");
    expect(terminal.promptError).toBeInstanceOf(AgentRunBlockedError);
    expect((terminal.promptError as AgentRunBlockedError).heldReason).toMatch(
      /^Ro.s thread check skipped without spending tokens/,
    );
    expect(result.assistantTexts).toEqual([]);
  });

  it("starts the model turn when the gate lets the run through", async () => {
    const gate = installGate(undefined);
    const harness = createStartedThreadHarness();
    const params = createTestParams();
    setRuntimeConfigSnapshot(params.config ?? {});

    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });

    expect((await run).terminal).toEqual({ kind: "ok" });
    expect(gate).toHaveBeenCalledOnce();
    expect(harness.requests.map(({ method }) => method)).toContain("turn/start");
  });
});
