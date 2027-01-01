import type {
  CliBackendExecuteContextV2,
  CliBackendMessageInjection,
} from "openclaw/plugin-sdk/cli-backend";
import { afterEach, expect, it } from "vitest";
import {
  collectClaudeCli as collect,
  createCliTestHarness,
  withClaudeCliTestDeadline,
} from "./cli-runtime.test-support.js";
import { executeClaudeCli } from "./cli.runtime.js";

const harness = createCliTestHarness();
afterEach(async () => {
  await harness.cleanup();
});

const prelude = String.raw`
import { createInterface } from "node:readline";
const send = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const system = (subtype, fields) => send({ type: "system", subtype, ...fields });
const lifecycle = (state, uuid) => send({ type: "command_lifecycle", state, command_uuid: uuid });
const answer = (id, response = {}) => send({ type: "control_response", response: {
  subtype: "success", request_id: id, response } });
const result = (text, fields = {}) => send({ type: "result", subtype: "success", is_error: false,
  session_id: "fixture-session", result: text, num_turns: 1, stop_reason: "end_turn", ...fields });
const controls = [];
let hooks, rootUuid, steeredUuid;
const hook = (id, callback, input) => send({ type: "control_request", request_id: id, request: {
  subtype: "hook_callback", callback_id: callback, input: { hook_event_name: callback, cwd: process.cwd(), ...input } } });
const agent = { task_id: "helper", run_id: "helper-run", tool_use_id: "toolu_helper", task_type: "local_agent" };
const startAgent = () => system("task_started", { ...agent, is_backgrounded: false });
const finishAgent = () => {
  system("task_updated", { ...agent, patch: { status: "completed" } });
  system("task_notification", { ...agent, status: "completed" });
  system("background_tasks_changed", { tasks: [] });
};
const moveToBackground = () => {
  system("background_tasks_changed", { tasks: [agent] });
  system("task_updated", { ...agent, patch: { is_backgrounded: true } });
};
const readMessage = () => {
  lifecycle("started", steeredUuid);
  result("answer to the message");
  lifecycle("completed", steeredUuid);
  lifecycle("completed", rootUuid);
};
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request" && message.request.subtype === "initialize") {
    hooks = message.request.hooks;
    answer(message.request_id);
    system("init", { capabilities: ["msg_lifecycle_v1"], session_id: "fixture-session" });
  } else if (message.type === "user" && !rootUuid) {
    rootUuid = message.uuid;
    lifecycle("started", rootUuid);
    hook("prompt", hooks.UserPromptSubmit[0].hookCallbackIds[0],
      { hook_event_name: "UserPromptSubmit", prompt: message.message.content });
  } else {
    if (message.type === "user") steeredUuid = message.uuid;
    if (message.type === "control_request") controls.push(message.request);
    await step(message);
  }
}
`;

type TurnInterrupt = Parameters<
  NonNullable<CliBackendExecuteContextV2["registerTurnInterrupt"]>
>[0];

async function steer(fixture: string) {
  const context = await harness.context(fixture, {
    liveSession: harness.liveSession(),
    prompt: "ask a helper",
  });
  let injection: CliBackendMessageInjection | undefined;
  let interrupt: TurnInterrupt | undefined;
  const records: Record<string, unknown>[] = [];
  const awaiting: unknown[] = [];
  for await (const record of executeClaudeCli(
    withClaudeCliTestDeadline({
      ...context,
      registerTurnInterrupt: (value) => {
        interrupt = value;
      },
      registerMessageInjection: (value) => {
        injection = value;
      },
    }),
  )) {
    records.push(record);
    if (record.type === "result" || record.subtype === "ready_for_message") {
      awaiting.push(interrupt?.awaitsBackgroundWork?.());
    }
    if (record.subtype === "ready_for_message") {
      await injection?.queueMessage("what about tomorrow?", async (submit) => submit());
    }
  }
  return { awaiting, results: records.filter((record) => record.type === "result") };
}

it("moves a working subagent to the background when a message arrives, and waits for it", async () => {
  const { awaiting, results } = await steer(String.raw`
${prelude}
async function step(message) {
  if (message.type === "control_response") {
    startAgent();
    system("task_started", { ...agent, task_id: "nested", run_id: "nested-run", tool_use_id: "toolu_nested",
      parent_task_id: "helper", is_backgrounded: false });
    system("ready_for_message");
  } else if (message.type === "control_request") {
    answer(message.request_id, { backgrounded: true });
    moveToBackground();
    readMessage();
    await new Promise((resolve) => setTimeout(resolve, 50));
    finishAgent();
    result(JSON.stringify(controls), { origin: { kind: "task-notification", runId: "helper-run" } });
  }
}
`);
  expect(results.map((record) => record.openclaw_interim_result)).toEqual([true, undefined]);
  expect(awaiting).toEqual([false, true, false]);
  expect(results[0]?.result).toBe("answer to the message");
  expect(JSON.parse(String(results[1]?.result))).toEqual([
    { subtype: "background_tasks", tool_use_id: "toolu_helper" },
  ]);
});

it("moves a subagent that starts while a message still waits to be read", async () => {
  const { results } = await steer(String.raw`
${prelude}
async function step(message) {
  if (message.type === "control_response") {
    system("ready_for_message");
  } else if (message.type === "user") {
    startAgent();
  } else if (message.type === "control_request") {
    answer(message.request_id, { backgrounded: true });
    moveToBackground();
    readMessage();
    finishAgent();
    result("done", { origin: { kind: "task-notification", runId: "helper-run" } });
  }
}
`);
  expect(results.map((record) => record.result)).toEqual(["answer to the message", "done"]);
});

it("leaves the message waiting for the subagent when Claude Code refuses to move it", async () => {
  const { results } = await steer(String.raw`
${prelude}
async function step(message) {
  if (message.type === "control_response") {
    startAgent();
    system("ready_for_message");
  } else if (message.type === "control_request") {
    send({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: "no" } });
    system("task_notification", { ...agent, status: "completed" });
    readMessage();
  }
}
`);
  expect(results.map((record) => record.result)).toEqual(["answer to the message"]);
  expect(results[0]).not.toHaveProperty("openclaw_interim_result");
});

it("does not touch a subagent that already ended", async () => {
  const { results } = await steer(String.raw`
${prelude}
async function step(message) {
  if (message.type === "control_response") {
    startAgent();
    system("task_notification", { ...agent, status: "completed" });
    system("ready_for_message");
  } else if (message.type === "user") {
    await new Promise((resolve) => setTimeout(resolve, 50));
    readMessage();
  } else if (message.type === "control_request") {
    throw new Error("unexpected control request");
  }
}
`);
  expect(results.map((record) => record.result)).toEqual(["answer to the message"]);
});

it.each([undefined, true])("starts a subagent in the foreground (asked: %s)", async (asked) => {
  const fixture = String.raw`
${prelude}
async function step(message) {
  if (message.response.request_id === "prompt") {
    hook("tool", hooks.PreToolUse[0].hookCallbackIds[0], { hook_event_name: "PreToolUse", tool_name: "Agent",
      tool_use_id: "toolu_helper", tool_input: ${JSON.stringify({ prompt: "look", run_in_background: asked })} });
  } else {
    result(JSON.stringify(message.response.response.hookSpecificOutput.updatedInput));
  }
}
`;
  const context = await harness.context(fixture, {
    liveSession: harness.liveSession(),
    requestToolPermission: async ({ toolInput }) => ({
      behavior: "allow",
      updatedInput: toolInput,
    }),
  });
  const records = await collect(context);
  expect(JSON.parse(String(records.at(-1)?.result))).toEqual({
    prompt: "look",
    run_in_background: false,
  });
});
