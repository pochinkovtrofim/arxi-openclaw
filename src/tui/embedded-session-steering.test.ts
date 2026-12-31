import { afterEach, expect, it } from "vitest";
import { createSteeredCliMessageInjection } from "../agents/cli-runner/execute-plugin.steered-transcript.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  EmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../infra/embedded-plugin-approval-broker.js";
import type {
  ReplyBackendMessageInjectionV2,
  ReplyToolAuthorityPreparation,
} from "../sessions/session-controller.contracts.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { steerSessionControllerOperation } from "../sessions/session-controller.steer.js";
import { testing } from "../sessions/session-controller.test-support.js";
import { createDeferredCore } from "../shared/deferred.js";
import { steerEmbeddedSessionInput } from "./embedded-session-steering.js";
import { attachLocalSteeringBackend } from "./embedded-session-steering.test-support.js";

const senderId = "local-client";
const sessionEntry: SessionEntry = {
  sessionId: "local-session",
  updatedAt: 0,
  permissionMode: "full",
};

async function createLocalTurn(
  beforeAdmission?: (preparation: ReplyToolAuthorityPreparation) => Promise<void>,
  messageInjectionV2?: ReplyBackendMessageInjectionV2,
) {
  const operation = createReplyOperation({
    sessionKey: "agent:main:tui-steering",
    sessionId: "local-session",
    resetTriggered: false,
    turnKind: "direct",
  });
  const queue = await attachLocalSteeringBackend(operation, senderId, {
    sessionId: "local-session",
    sessionFile: "/tmp/local-steering-session.jsonl",
    runId: "local-run",
    beforeAdmission,
    messageInjectionV2,
  });
  function steer(changes: Partial<Parameters<typeof steerEmbeddedSessionInput>[0]> = {}) {
    return steerEmbeddedSessionInput({
      operation,
      text: "use the release branch",
      senderId,
      debounceMs: 0,
      abortSignal: new AbortController().signal,
      sessionEntry,
      ...changes,
    });
  }
  return { operation, queue, steer };
}

afterEach(() => {
  setEmbeddedPluginApprovalBroker(null);
  testing.resetSessionControllerForTest();
});

it("steers a local user turn through prepared controller admission", async () => {
  const { operation, queue, steer } = await createLocalTurn();
  await expect(
    steerSessionControllerOperation({
      operation,
      text: "unprepared input",
      options: { steeringMode: "all", isInboundUserMessage: true },
    }),
  ).resolves.toMatchObject({ status: "rejected", reason: "tool_authority_mismatch" });
  expect(queue).not.toHaveBeenCalled();

  await expect(steer()).resolves.toMatchObject({ status: "accepted", targetRunId: "local-run" });
  expect(queue.mock.calls.map(([text]) => text)).toEqual(["use the release branch"]);
});

it.each([
  { sessionEntry: { ...sessionEntry, permissionMode: "guarded" } },
  { sessionEntry: { ...sessionEntry, toolOverrides: { webSearch: false } } },
  { senderId: "other-local-client" },
] satisfies { sessionEntry?: SessionEntry; senderId?: string }[])(
  "rejects changed local authority: %j",
  async (changed) => {
    const { queue, steer } = await createLocalTurn();
    await expect(steer(changed)).resolves.toMatchObject({
      status: "rejected",
      reason: "tool_authority_mismatch",
    });
    expect(queue).not.toHaveBeenCalled();
  },
);

it("propagates source cancellation before native enqueue", async () => {
  const entered = createDeferredCore();
  const resume = createDeferredCore();
  const source = new AbortController();
  const { queue, steer } = await createLocalTurn(async (preparation) => {
    await preparation.prepareCurrent();
    entered.resolve();
    await resume.promise;
  });
  const pending = steer({ text: "do not execute after stop", abortSignal: source.signal });
  await expect(
    Promise.race([entered.promise.then(() => "preparing"), pending.then(() => "settled")]),
  ).resolves.toBe("preparing");
  source.abort(new Error("Local TUI stopped"));
  resume.resolve();
  await expect(pending).rejects.toThrow("Local TUI stopped");
  expect(queue).not.toHaveBeenCalled();
});

it("ends the run's opted-in approval wait once the run accepts the Owner's input", async () => {
  const broker = new EmbeddedPluginApprovalBroker();
  setEmbeddedPluginApprovalBroker(broker);
  const request = { title: "Send the email", description: "Email to the team" };
  const optedIn = broker.request({
    request: { ...request, runId: "local-run", endOnOwnerInput: true },
    timeoutMs: 60_000,
  });
  const plain = broker.request({ request: { ...request, runId: "local-run" }, timeoutMs: 60_000 });
  const plainId = broker.listPending()[1]?.id;
  const { steer } = await createLocalTurn();

  await expect(steer()).resolves.toMatchObject({ status: "accepted" });

  await expect(optedIn).resolves.toMatchObject({ decision: null });
  expect(broker.listPending().map((pending) => pending.id)).toEqual([plainId]);
  broker.stop();
  await expect(plain).rejects.toThrow("embedded plugin approval broker stopped");
});

it("ends the wait once a CLI run holds input it reads only after its blocked tool", async () => {
  const broker = new EmbeddedPluginApprovalBroker();
  setEmbeddedPluginApprovalBroker(broker);
  const optedIn = broker.request({
    request: {
      title: "Send the email",
      description: "Email to the team",
      runId: "local-run",
      endOnOwnerInput: true,
    },
    timeoutMs: 60_000,
  });
  // Claude Code starts queued input only after the tool that waits on the approval returns.
  const started = createDeferredCore();
  const { steer } = await createLocalTurn(
    undefined,
    createSteeredCliMessageInjection({
      getInjection: () => ({
        isAvailable: () => true,
        queueMessage: async (_text, withCurrent, options) => {
          await withCurrent(() => {});
          options?.onSubmitted?.();
          await started.promise;
        },
      }),
      signal: new AbortController().signal,
      context: {
        params: { cwd: "/tmp", workspaceDir: "/tmp", runId: "local-run" },
        backendResolved: { id: "claude-cli" },
      },
    }),
  );

  const steering = steer();

  await expect(optedIn).resolves.toMatchObject({ decision: null });
  started.resolve();
  await expect(steering).resolves.toMatchObject({ status: "accepted" });
});
