import { spawnSync } from "node:child_process";
import { resolveTestNodeExecPath } from "openclaw/plugin-sdk/test-fixtures";
import { expect, it } from "vitest";

it("releases a finished tool call's caller state while its operation signal keeps the reason", () => {
  const fixture = `
    import assert from "node:assert/strict";
    import { setImmediate } from "node:timers/promises";
    import { handleDynamicToolCallWithTimeout } from ${JSON.stringify(new URL("./dynamic-tool-execution.ts", import.meta.url).href)};
    let operationSignal;
    const attempt = await (async () => {
      const state = { messages: ["synthetic"] };
      await handleDynamicToolCallWithTimeout({
        call: { threadId: "thread-1", turnId: "turn-1", callId: "call-1", namespace: null, tool: "session_status", arguments: {} },
        signal: new AbortController().signal,
        timeoutMs: 1_000,
        toolBridge: {
          consumeToolExecutionSnapshot: () => undefined,
          handleToolCall: async (_call, options) => {
            operationSignal = options.signal;
            return { success: true, contentItems: [{ type: "inputText", text: String(state.messages.length) }] };
          },
        },
      });
      return new WeakRef(state);
    })();
    for (let i = 0; i < 5; i++) {
      await setImmediate();
      globalThis.gc();
    }
    assert.equal(attempt.deref(), undefined);
    assert.equal(operationSignal.reason.message, "OpenClaw dynamic tool call finished.");
    console.log("Caller state released");
  `;
  const result = spawnSync(
    resolveTestNodeExecPath(),
    [
      "--expose-gc",
      "--import",
      import.meta.resolve("tsx"),
      "--input-type=module",
      "--eval",
      fixture,
    ],
    // Loading the TypeScript harness in a fresh process can take longer than
    // the tool call itself on a shared build host. The call still has its own cap.
    { encoding: "utf8", timeout: 120_000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("Caller state released");
}, 125_000);
