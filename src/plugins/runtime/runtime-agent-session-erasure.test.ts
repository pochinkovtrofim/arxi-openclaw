import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { CURRENT_SESSION_VERSION } from "../../config/sessions/version.js";
import * as lifecycle from "../../gateway/session-lifecycle-cleanup.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { eraseRuntimeSessionContent } from "./runtime-agent-session-erasure.js";

const tempDirs = createTempDirTracker();
afterEach(async () => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
  await closeOpenClawAgentDatabasesAsync();
  tempDirs.cleanup();
});

it("starts the native conversation of a changed session anew and leaves the others", async () => {
  const root = tempDirs.make("session-erasure-native-");
  setRuntimeConfigSnapshot({});
  const scope = {
    agentId: "main",
    env: { ...process.env, OPENCLAW_STATE_DIR: root },
    storePath: path.join(root, "openclaw-agent.sqlite"),
  };
  const reset = vi.spyOn(lifecycle, "resetSessionAgentHarnesses").mockResolvedValue();
  for (const [sessionId, toolName] of [
    ["with-mail", "mail_read"],
    ["without-mail", "weather"],
  ] as const) {
    const sessionKey = `agent:main:${sessionId}`;
    replaceSessionEntrySync(
      { ...scope, sessionKey },
      {
        sessionId,
        updatedAt: 1,
        cliSessionBindings: { "claude-cli": { sessionId: `native-${sessionId}` } },
        cliSessionIds: { "claude-cli": `native-${sessionId}` },
        claudeCliSessionId: `native-${sessionId}`,
      },
    );
    await replaceTranscriptEvents({ ...scope, sessionId, sessionKey }, [
      { type: "session", id: sessionId, version: CURRENT_SESSION_VERSION },
      {
        type: "message",
        id: "result",
        parentId: null,
        timestamp: new Date(1).toISOString(),
        message: {
          role: "toolResult",
          toolCallId: "call",
          toolName,
          content: [{ type: "text", text: "text" }],
          isError: false,
          timestamp: 1,
        },
      },
    ]);
  }
  const erase = () =>
    eraseRuntimeSessionContent(scope, {
      notice: "Erased",
      eraseToolResult: ({ toolName }) => toolName === "mail_read",
    });

  expect((await erase()).erasedResults).toBe(1);
  await erase();

  const entry = (id: string) => loadSessionEntry({ ...scope, sessionKey: `agent:main:${id}` });
  expect(entry("with-mail")).toMatchObject({ sessionId: "with-mail", updatedAt: 1 });
  expect(entry("with-mail")?.cliSessionBindings).toBeUndefined();
  expect(entry("with-mail")?.claudeCliSessionId).toBeUndefined();
  expect(entry("without-mail")?.claudeCliSessionId).toBe("native-without-mail");
  // Around the rewrite, and once more on the repeat.
  expect(reset.mock.calls.map(([params]) => params.target.canonicalKey)).toEqual(
    Array.from({ length: 3 }, () => "agent:main:with-mail"),
  );
});
