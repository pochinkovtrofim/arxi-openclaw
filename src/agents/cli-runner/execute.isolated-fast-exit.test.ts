import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { executePreparedCliRun } from "./execute.js";
import {
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";

const TERMINAL_RESULT =
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 1,
    result: "checking your mail",
    usage: { input_tokens: 100, output_tokens: 5 },
  }) + "\n";

function buildIsolatedContext(isolatedCompletion: boolean) {
  const context = buildPreparedCliRunContext({
    provider: "claude-cli",
    runId: isolatedCompletion ? "isolated-fast-exit" : "normal-exit",
    backend: {
      command: "claude",
      args: ["-p", "--output-format", "stream-json"],
      output: "jsonl",
      input: "stdin",
      systemPromptFileArg: undefined,
    },
  });
  context.backendResolved.bundleMcp = false;
  context.params.isolatedCompletion = isolatedCompletion || undefined;
  return context;
}

afterEach(() => {
  supervisorSpawnMock.mockReset();
});

it("finishes isolated Claude stream-json completions promptly after the terminal result", async () => {
  const context = buildIsolatedContext(true);
  let resolveExit!: (exit: {
    reason: "exit" | "manual-cancel";
    exitCode: number | null;
    exitSignal: NodeJS.Signals | null;
    durationMs: number;
    timedOut: boolean;
    noOutputTimedOut: boolean;
    stdout: string;
    stderr: string;
  }) => void;
  const cancel = vi.fn((reason?: string) => {
    resolveExit({
      reason: reason === "manual-cancel" ? "manual-cancel" : "exit",
      exitCode: null,
      exitSignal: "SIGTERM",
      durationMs: 30,
      timedOut: false,
      noOutputTimedOut: false,
      stdout: "",
      stderr: "",
    });
  });
  let resultEmittedAt = 0;
  supervisorSpawnMock.mockImplementationOnce(async (params) => {
    queueMicrotask(() => {
      resultEmittedAt = Date.now();
      params.onStdout?.(TERMINAL_RESULT);
    });
    return {
      runId: "isolated-fast-exit",
      pid: 4242,
      startedAtMs: Date.now(),
      stdin: undefined,
      activity: { resultSettled: false, lastOutputAtMs: Date.now() },
      cancel,
      wait: () =>
        new Promise((resolve) => {
          resolveExit = resolve;
        }),
    };
  });

  const output = await wrapPreparedCliRunWithTestAdmission(executePreparedCliRun)(context);
  const elapsedMs = Date.now() - resultEmittedAt;

  expect(cancel).toHaveBeenCalledWith("manual-cancel");
  expect(output.text).toBe("checking your mail");
  expect(output.usage).toMatchObject({ input: 100, output: 5 });
  expect(elapsedMs).toBeLessThan(500);
});

it("waits for process exit on non-isolated Claude runs after a terminal result", async () => {
  const context = buildIsolatedContext(false);
  let resolveExit!: (exit: {
    reason: "exit";
    exitCode: number;
    exitSignal: null;
    durationMs: number;
    timedOut: boolean;
    noOutputTimedOut: boolean;
    stdout: string;
    stderr: string;
  }) => void;
  const cancel = vi.fn();
  supervisorSpawnMock.mockImplementationOnce(async (params) => {
    queueMicrotask(() => params.onStdout?.(TERMINAL_RESULT));
    setTimeout(() => {
      resolveExit({
        reason: "exit",
        exitCode: 0,
        exitSignal: null,
        durationMs: 80,
        timedOut: false,
        noOutputTimedOut: false,
        stdout: "",
        stderr: "",
      });
    }, 80);
    return {
      runId: "normal-exit",
      pid: 4243,
      startedAtMs: Date.now(),
      stdin: undefined,
      activity: { resultSettled: false, lastOutputAtMs: Date.now() },
      cancel,
      wait: () =>
        new Promise((resolve) => {
          resolveExit = resolve;
        }),
    };
  });

  const output = await wrapPreparedCliRunWithTestAdmission(executePreparedCliRun)(context);

  expect(cancel).not.toHaveBeenCalled();
  expect(output.text).toBe("checking your mail");
});

it("does not cancel isolated Claude runs early on an error result record", async () => {
  const context = buildIsolatedContext(true);
  const errorResult =
    JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 1,
    }) + "\n";
  let resolveExit!: (exit: {
    reason: "exit";
    exitCode: number;
    exitSignal: null;
    durationMs: number;
    timedOut: boolean;
    noOutputTimedOut: boolean;
    stdout: string;
    stderr: string;
  }) => void;
  const cancel = vi.fn();
  supervisorSpawnMock.mockImplementationOnce(async (params) => {
    queueMicrotask(() => params.onStdout?.(errorResult));
    setTimeout(() => {
      resolveExit({
        reason: "exit",
        exitCode: 1,
        exitSignal: null,
        durationMs: 70,
        timedOut: false,
        noOutputTimedOut: false,
        stdout: "",
        stderr: "Failed to authenticate. API Error: 401 unauthorized",
      });
    }, 70);
    return {
      runId: "isolated-fast-exit",
      pid: 4244,
      startedAtMs: Date.now(),
      stdin: undefined,
      activity: { resultSettled: false, lastOutputAtMs: Date.now() },
      cancel,
      wait: () =>
        new Promise((resolve) => {
          resolveExit = resolve;
        }),
    };
  });

  await expect(wrapPreparedCliRunWithTestAdmission(executePreparedCliRun)(context)).rejects.toThrow(
    /error_during_execution/i,
  );
  expect(cancel).not.toHaveBeenCalled();
});

it("uses sideQuestionSystemPromptFileArg instead of append-system-prompt-file on side-question runs", async () => {
  const context = buildIsolatedContext(true);
  context.params.executionMode = "side-question";
  context.preparedBackend.backend.systemPromptFileArg = "--append-system-prompt-file";
  context.backendResolved.sideQuestionSystemPromptFileArg = "--system-prompt-file";
  context.systemPrompt = "Return JSON only.";
  let capturedArgv: readonly string[] = [];
  let capturedSystemPrompt = "";
  supervisorSpawnMock.mockImplementationOnce(async (params) => {
    capturedArgv = params.mode === "child" ? params.argv : [];
    const fileIndex = capturedArgv.indexOf("--system-prompt-file");
    if (fileIndex >= 0 && capturedArgv[fileIndex + 1]) {
      capturedSystemPrompt = fs.readFileSync(capturedArgv[fileIndex + 1]!, "utf8");
    }
    queueMicrotask(() => params.onStdout?.(TERMINAL_RESULT));
    return {
      runId: "isolated-fast-exit",
      pid: 4245,
      startedAtMs: Date.now(),
      stdin: undefined,
      activity: { resultSettled: false, lastOutputAtMs: Date.now() },
      cancel: vi.fn(),
      wait: async () => ({
        reason: "exit" as const,
        exitCode: 0,
        exitSignal: null,
        durationMs: 10,
        timedOut: false,
        noOutputTimedOut: false,
        stdout: "",
        stderr: "",
      }),
    };
  });

  await wrapPreparedCliRunWithTestAdmission(executePreparedCliRun)(context);

  expect(capturedArgv).toContain("--system-prompt-file");
  expect(capturedArgv).not.toContain("--append-system-prompt-file");
  expect(capturedSystemPrompt).toBe("Return JSON only.");
});
