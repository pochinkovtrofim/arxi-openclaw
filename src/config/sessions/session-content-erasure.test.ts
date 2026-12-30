import nativeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readSessionArchiveText } from "../../../test/helpers/session-archive.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import * as sessionQueries from "../../sessions/session-controller.queries.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import {
  deleteSessionEntryLifecycle,
  loadTranscriptEvents,
  replaceSessionEntrySync,
} from "./session-accessor.js";
import {
  getSessionKysely,
  resolveSqliteTranscriptArchiveDirectory,
} from "./session-accessor.sqlite-scope.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { resolveSessionColdArchivePath } from "./session-cold-storage-codec.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { runSessionColdStorageMaintenance } from "./session-cold-storage.js";
import { maintenanceConfig } from "./session-cold-storage.test-support.js";
import { eraseSessionContent } from "./session-content-erasure.js";
import { eraseSessionEventContent, type SessionContentErasure } from "./session-event-erasure.js";
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import { CURRENT_SESSION_VERSION } from "./version.js";

const tempDirs = createTempDirTracker();
afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawAgentDatabasesAsync();
  tempDirs.cleanup();
});

const SECRET = "Letter from the bank";
const at = Date.parse("2026-12-20T10:00:00Z");
const erasure: SessionContentErasure = {
  notice: "Erased",
  eraseToolResult: ({ toolName, input }) =>
    toolName === "mail_read" ||
    (toolName === "dispatch" && (input as { id?: string } | undefined)?.id === "mail_read"),
  eraseText: (text) => text.replaceAll(/<mail>.*?<\/mail>/gu, "<mail>erased</mail>"),
};

const event = (id: string, message: Record<string, unknown>) => ({
  type: "message",
  id,
  parentId: null,
  timestamp: new Date(at).toISOString(),
  message: { timestamp: at, ...message },
});
const call = (id: string, name: string, args: unknown) =>
  event(`call-${id}`, {
    role: "assistant",
    content: [
      { type: "text", text: `About: ${SECRET}` },
      { type: "toolCall", id, name, arguments: args },
    ],
  });
const answer = (id: string, toolName: string, text: string, details: unknown = { text }) =>
  event(`result-${id}`, {
    role: "toolResult",
    toolCallId: id,
    toolName,
    content: [{ type: "text", text }],
    details,
    isError: false,
  });
const nested = (id: string, parentToolCallId: string, toolName: string, text: string) =>
  event(`nested-${id}`, {
    role: "custom",
    customType: "openclaw.nested-tool.v1",
    display: true,
    excludeFromContext: true,
    content: "",
    details: {
      runId: "run",
      scopeId: "scope",
      afterEntryId: null,
      startOrder: 0,
      parentToolCallId,
      toolCallId: id,
      toolName,
      input: {},
      result: { content: [{ type: "text", text }], details: { text } },
      isError: false,
      startedAt: at,
      timestamp: at,
    },
  });
const history = (sessionId: string) => [
  { type: "session", id: sessionId, version: CURRENT_SESSION_VERSION },
  event("ask", { role: "user", content: `Look <mail>${SECRET}</mail> please` }),
  call("a", "dispatch", { id: "mail_read" }),
  answer("a", "dispatch", SECRET),
  call("b", "weather", {}),
  answer("b", "weather", "Sunny"),
];
const withoutAssistant = (events: readonly unknown[]) =>
  JSON.stringify(
    events.filter(
      (item) => (item as { message?: { role?: string } }).message?.role !== "assistant",
    ),
  );

describe("eraseSessionEventContent", () => {
  it("keeps call pairing, other results and the assistant's words", () => {
    const events = history("s");
    const result = eraseSessionEventContent(events, erasure);
    expect(result).toMatchObject({ touched: true, erasedResults: 1, erasedTexts: 1 });
    expect(withoutAssistant(result.events)).not.toContain(SECRET);
    expect(result.events[2]).toBe(events[2]);
    expect(result.events[5]).toBe(events[5]);
    expect(result.events[3]).toMatchObject({
      id: "result-a",
      message: {
        role: "toolResult",
        toolCallId: "a",
        content: [{ type: "text", text: "Erased" }],
        details: { contentErased: true },
      },
    });
  });

  it("reaches the outer call of a nested one and a later read of its spill file", () => {
    const spill = path.join(os.tmpdir(), "openclaw-tool-result-abc.log");
    const result = eraseSessionEventContent(
      [
        call("outer", "script", { code: "mail" }),
        nested("inner", "outer", "mail_read", SECRET),
        answer("outer", "script", SECRET, { spill: { path: spill } }),
        call("later", "read", { path: spill }),
        answer("later", "read", SECRET),
      ],
      erasure,
    );
    expect(result.erasedResults).toBe(3);
    expect(result.spillPaths).toEqual([spill]);
    expect(withoutAssistant(result.events)).not.toContain(SECRET);
  });

  it("changes nothing on a second pass and still reports the session", () => {
    const first = eraseSessionEventContent(history("s"), erasure);
    const second = eraseSessionEventContent(first.events, erasure);
    expect(second).toMatchObject({ touched: true, erasedResults: 0, erasedTexts: 0 });
    expect(second.events.every((item, index) => item === first.events[index])).toBe(true);
    const prompt = eraseSessionEventContent([event("ask", { content: "<mail>x</mail>" })], {
      ...erasure,
      eraseText: (text) => text.replace("<mail>x</mail>", "Erased"),
    });
    expect(eraseSessionEventContent(prompt.events, erasure)).toMatchObject({
      touched: true,
      erasedTexts: 0,
    });
  });
});

describe("eraseSessionContent", () => {
  async function seed() {
    const storePath = path.join(
      nativeFs.realpathSync(tempDirs.make("content-erasure-")),
      "openclaw-agent.sqlite",
    );
    const options = { agentId: "main", path: storePath };
    const scope = (name: string, sessionId = name) => ({
      agentId: "main",
      storePath,
      sessionKey: `agent:main:${name}`,
      sessionId,
    });
    const write = async (name: string, sessionId = name) => {
      const target = scope(name, sessionId);
      replaceSessionEntrySync(target, { sessionId, updatedAt: 1 });
      await replaceTranscriptEvents(target, history(sessionId));
      await waitForSessionTranscriptIndexReconcile(options);
      return target;
    };
    const live = await write("live");
    const gone = await write("gone");
    const database = () => openOpenClawAgentDatabase(options);
    const insertTrajectory = (sessionId: string, created: number) =>
      executeSqliteQuerySync(
        database().db,
        getSessionKysely(database().db)
          .insertInto("trajectory_runtime_events")
          .values({
            session_id: sessionId,
            seq: created,
            run_id: "run",
            event_json: JSON.stringify({ text: SECRET }),
            created_at: created,
          }),
      );
    const trajectories = () =>
      executeSqliteQuerySync(
        database().db,
        getSessionKysely(database().db)
          .selectFrom("trajectory_runtime_events")
          .select(["session_id", "created_at"])
          .orderBy("created_at"),
      ).rows;
    return {
      storePath,
      options,
      scope,
      write,
      live,
      gone,
      database,
      insertTrajectory,
      trajectories,
    };
  }

  it("erases live, cold and archived transcripts with the trajectories that copy them", async () => {
    const store = await seed();
    await store.write("history", "old-window");
    replaceSessionEntrySync(store.scope("history", "new-window"), {
      sessionId: "new-window",
      updatedAt: 1,
    });
    store.database().db.exec(`UPDATE session_windows SET previous_session_id = NULL;
      UPDATE session_windows SET updated_at = 1, transcript_updated_at = 1
      WHERE session_id = 'old-window';`);
    await expect(
      runSessionColdStorageMaintenance({ config: maintenanceConfig(store.storePath) }),
    ).resolves.toMatchObject({ archivedTranscripts: 1 });
    const cold = readSessionColdTranscript(store.database().db, "old-window")!;
    const coldFile = resolveSessionColdArchivePath(store.storePath, cold.archive_name);
    expect(nativeFs.existsSync(coldFile)).toBe(true);
    await deleteSessionEntryLifecycle({
      agentId: "main",
      storePath: store.storePath,
      archiveTranscript: true,
      target: { canonicalKey: store.gone.sessionKey, storeKeys: [store.gone.sessionKey] },
    });
    store.insertTrajectory("live", 5);
    store.insertTrajectory("live", 50);
    const archives = resolveSqliteTranscriptArchiveDirectory(store.options);
    const archiveFile = path.join(
      archives,
      nativeFs.readdirSync(archives).find((name) => name.startsWith("gone.jsonl.deleted"))!,
    );
    expect(readSessionArchiveText(archiveFile)).toContain(SECRET);

    const result = await eraseSessionContent(store.live, { ...erasure, before: 10 });

    expect(result).toEqual({ erasedResults: 2, erasedTexts: 2, archives: 1, busySessions: 0 });
    for (const target of [store.live, store.scope("history", "old-window")]) {
      expect(withoutAssistant(await loadTranscriptEvents(target))).not.toContain(SECRET);
    }
    expect(nativeFs.existsSync(coldFile)).toBe(false);
    const archived = readSessionArchiveText(archiveFile)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(archived).toHaveLength(6);
    expect(withoutAssistant(archived)).not.toContain(SECRET);
    expect(store.trajectories()).toEqual([{ session_id: "live", created_at: 50 }]);
    expect(await eraseSessionContent(store.live, erasure)).toEqual({
      erasedResults: 0,
      erasedTexts: 0,
      archives: 0,
      busySessions: 0,
    });
  });

  it("leaves a session with a running turn for the next call", async () => {
    const store = await seed();
    const active = vi
      .spyOn(sessionQueries, "isSessionRunActive")
      .mockImplementation((sessionId) => sessionId === "live");
    expect(await eraseSessionContent(store.live, erasure)).toMatchObject({
      erasedResults: 1,
      busySessions: 1,
    });
    expect(withoutAssistant(await loadTranscriptEvents(store.live))).toContain(SECRET);
    active.mockReturnValue(false);
    expect(await eraseSessionContent(store.live, erasure)).toMatchObject({
      erasedResults: 1,
      busySessions: 0,
    });
  });

  it("removes the spill file of an erased result", async () => {
    const store = await seed();
    const directory = nativeFs.realpathSync(tempDirs.make("content-erasure-spill-"));
    const spill = path.join(directory, "openclaw-tool-result-live.log");
    await fs.writeFile(spill, SECRET);
    await replaceTranscriptEvents(store.live, [
      { type: "session", id: "live", version: CURRENT_SESSION_VERSION },
      call("a", "mail_read", {}),
      answer("a", "mail_read", SECRET, { spill: { path: spill } }),
    ]);
    await eraseSessionContent(store.live, erasure);
    expect(nativeFs.existsSync(spill)).toBe(false);
  });

  it("removes the spill file that only a deleted session's archive points to", async () => {
    const store = await seed();
    const directory = nativeFs.realpathSync(tempDirs.make("content-erasure-spill-"));
    const spill = path.join(directory, "openclaw-tool-result-gone.log");
    await fs.writeFile(spill, SECRET);
    await replaceTranscriptEvents(store.gone, [
      { type: "session", id: "gone", version: CURRENT_SESSION_VERSION },
      call("a", "mail_read", {}),
      answer("a", "mail_read", SECRET, { spill: { path: spill } }),
    ]);
    await deleteSessionEntryLifecycle({
      agentId: "main",
      storePath: store.storePath,
      archiveTranscript: true,
      target: { canonicalKey: store.gone.sessionKey, storeKeys: [store.gone.sessionKey] },
    });
    expect(await eraseSessionContent(store.live, erasure)).toMatchObject({ archives: 1 });
    expect(nativeFs.existsSync(spill)).toBe(false);
  });

  it("forgets the native conversation before and after the rewrite", async () => {
    const store = await seed();
    const transcript = async () => withoutAssistant(await loadTranscriptEvents(store.live));
    await expect(
      eraseSessionContent(store.live, erasure, undefined, async () => {
        throw new Error("stopped here");
      }),
    ).rejects.toThrow("stopped here");
    expect(await transcript()).toContain(SECRET);

    let calls = 0;
    await expect(
      eraseSessionContent(store.live, erasure, undefined, async () => {
        calls += 1;
        if (calls === 2) {
          throw new Error("stopped after the rewrite");
        }
      }),
    ).rejects.toThrow("stopped after the rewrite");
    const again: string[] = [];
    await eraseSessionContent(store.live, erasure, undefined, async ({ sessionId }) => {
      again.push(sessionId);
    });
    expect(again).toContain("live");
    await store.write("live");

    const held: boolean[] = [];
    await eraseSessionContent(store.live, erasure, undefined, async ({ sessionId }) => {
      if (sessionId === "live") {
        held.push((await transcript()).includes(SECRET));
      }
    });
    expect(held).toEqual([true, false]);
  });
});
