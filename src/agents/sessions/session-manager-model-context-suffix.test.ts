import path from "node:path";
import { expect, it } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  appendTranscriptEvent,
  upsertSessionEntryCore,
  type SessionTranscriptRuntimeTarget,
} from "../../config/sessions/session-accessor.js";
import {
  readSessionTranscriptContextMessages,
  readSessionTranscriptModelContext,
} from "../../config/sessions/session-accessor.sqlite-model-context.js";
import { readWorker } from "../../config/sessions/session-model-context-compacted-worker.test-support.js";
import { sessionTranscriptIndexNeedsReconcile } from "../../config/sessions/session-transcript-index.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { SessionManager } from "./session-manager.js";

const LIMITS = [
  { maxBytes: 4_000_000, maxEvents: 10_000 },
  { maxBytes: 4096, maxEvents: 4 },
];

function attempt<T>(read: () => T): T | { error: string } {
  try {
    return read();
  } catch (error) {
    return { error: String(error) };
  }
}

// Main-thread reads retain the whole tree. Workers can now use upstream's
// indexed boundary reader for both model and message projections.
async function expectSameContext(scope: SessionTranscriptRuntimeTarget) {
  const full = [
    ...LIMITS.map((limits) =>
      attempt(() => readSessionTranscriptModelContext(scope, undefined, limits)),
    ),
    attempt(() =>
      readSessionTranscriptContextMessages(scope, (messages, header, version) => ({
        messages: [...messages],
        header,
        version,
      })),
    ),
  ];
  const actual = await readWorker({
    scope,
    requests: [
      ...LIMITS.map((limits) => ({ limits, compareRangeError: true })),
      { mode: "messages" },
    ],
  });
  expect(actual.map(({ json }) => JSON.parse(json))).toStrictEqual(
    JSON.parse(JSON.stringify(full)),
  );
  return actual[0]!.navigationRows;
}

async function withSession(
  label: string,
  run: (scope: SessionTranscriptRuntimeTarget, source: SessionManager) => Promise<void>,
) {
  await withOpenClawTestState({ label }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: label,
      sessionKey: `agent:main:${label}`,
      storePath: path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    await run(scope, SessionManager.open(scope));
  });
}

function turn(source: SessionManager, text: string) {
  source.appendMessage(makeUserMessage(text, 1));
  const call = `call-${text}`;
  source.appendMessage(
    makeAgentAssistantMessage({
      content: [{ type: "toolCall", id: call, name: "read", arguments: { path: `${text}.txt` } }],
      stopReason: "toolUse",
    }),
  );
  source.appendMessage({
    role: "toolResult",
    toolCallId: call,
    toolName: "read",
    content: [{ type: "text", text: `result ${text} `.repeat(40) }],
    isError: false,
    timestamp: 1,
  });
  return source.appendMessage(
    makeAgentAssistantMessage({ content: [{ type: "text", text: `answer ${text}` }] }),
  );
}

it("reads the same context from the newest boundary as from the whole session", async () => {
  await withSession("context-suffix-same", async (scope, source) => {
    await expectSameContext(scope);
    await source.appendThinkingLevelChange("high");
    await source.appendModelChange("openai", "gpt-4.1");
    turn(source, "first");
    turn(source, "second");
    await expectSameContext(scope);

    // Straight after a reset the window holds no model or thinking state of its own.
    source.appendResetBoundary("new");
    await expectSameContext(scope);
    source.appendMessage(makeUserMessage("after the reset", 2));
    await expectSameContext(scope);
    await source.appendModelChange("anthropic", "claude-opus-5-5");
    await source.appendThinkingLevelChange("medium");
    const kept = turn(source, "third");
    turn(source, "fourth");
    await expectSameContext(scope);

    source.appendCompaction("summary of the third turn", kept, 100);
    await expectSameContext(scope);
    const retained = turn(source, "fifth");
    source.appendCustomEntry("test.note", { note: "kept out of context" });
    source.appendCustomMessageEntry("test.message", "shown to the model", false);
    await expectSameContext(scope);

    source.appendResetBoundary("new", retained);
    await expectSameContext(scope);
    const sixth = turn(source, "sixth");
    await expectSameContext(scope);

    // A row the tree treats as opaque keeps the whole-session scan until the next boundary.
    await appendTranscriptEvent(scope, {
      type: "opaque-synthetic",
      id: "opaque-note",
      parentId: sixth,
    });
    source.reloadPersistedTranscript();
    turn(source, "seventh");
    await expectSameContext(scope);
    source.appendResetBoundary("reset");
    turn(source, "eighth");
    const database = openOpenClawAgentDatabase({ agentId: "main", path: scope.storePath });
    // Background reconciliation can already have caught up before this read.
    database.db
      .prepare("UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?")
      .run(scope.sessionId);
    expect(sessionTranscriptIndexNeedsReconcile(database.db, scope.sessionId)).toBe(true);
    await expectSameContext(scope);
    await source.appendThinkingLevelChange("low");
    await expectSameContext(scope);
  });
});

it("reads a long session's context without its history", async () => {
  await withSession("context-suffix-long", async (scope, source) => {
    // State set once at the start stays the newest through compactions.
    await source.appendThinkingLevelChange("high");
    await source.appendModelChange("openai", "gpt-4.1");
    for (let index = 0; index < 750; index++) {
      source.appendMessage(makeUserMessage(`old message ${index}`, index));
      source.appendMessage(
        makeAgentAssistantMessage({ content: [{ type: "text", text: `old answer ${index}` }] }),
      );
    }
    const kept = source.appendMessage(makeUserMessage("kept message", 1500));
    source.appendCompaction("summary of the old messages", kept, 100);
    source.appendMessage(makeUserMessage("new message", 1501));
    expect(await expectSameContext(scope)).toBeLessThan(10);
    const compacted = readSessionTranscriptModelContext(scope, undefined, LIMITS[0]);
    expect(compacted.events.map((event) => (event as { type?: string }).type)).toEqual([
      "session",
      "thinking_level_change",
      "model_change",
      "message",
      "compaction",
      "message",
    ]);

    // After a reset the newest model state is the assistant message before it.
    source.appendMessage(makeAgentAssistantMessage({ content: [{ type: "text", text: "old" }] }));
    source.appendResetBoundary("new");
    source.appendMessage(makeUserMessage("message after the reset", 1502));
    expect(await expectSameContext(scope)).toBeLessThan(10);
    const reset = readSessionTranscriptModelContext(scope, undefined, LIMITS[0]);
    expect(reset.events.map((event) => (event as { type?: string }).type)).toEqual([
      "session",
      "thinking_level_change",
      "model_change",
      "reset",
      "message",
    ]);
  });
});
