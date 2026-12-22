import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY } from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { writePersistedAuthProfileStateRaw } from "../../agents/auth-profiles/sqlite.js";
import { replacePluginModelCatalogEntriesInDatabase } from "../../agents/plugin-model-catalog.kernel.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { appendTranscriptEvent, appendTranscriptMessage } from "./session-accessor.js";
import { importSqliteSessionRowsBatch } from "./session-accessor.sqlite-import.js";
import { readSessionTranscriptModelContext } from "./session-accessor.sqlite-model-context.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import type { CompactedContextWorkerInput } from "./session-model-context-compacted.test-support.js";
import { readModelContextInWorker as readWorker } from "./session-model-context-worker.test-support.js";
import { readActiveTranscriptEntryAnchorAsync } from "./session-transcript-anchor-read.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";

const timestamp = "2026-01-01T00:00:00.000Z";
const header = { type: "session", version: 3, timestamp, cwd: "/synthetic" };

const cases = [
  "compaction",
  "prefix-rewrite",
  "prior-reset",
  "reset",
  "branch",
  "pending",
  "placed",
  "restart",
  "missing-facts",
  "excluded-prefix",
  "stale",
  "prefix-model",
  "fence",
  "anchor",
  "no-boundary",
] as const;
it.each(cases)("preserves exact model bytes for %s and bounds eligible navigation", (kind) =>
  withOpenClawTestState({ label: `compacted-model-${kind}` }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: kind,
      sessionKey: `agent:main:${kind}`,
      storePath: state.statePath("transcript.sqlite"),
    };
    let rewritePrefix = false;
    const seed = () =>
      importSqliteSessionRowsBatch([
        {
          ...scope,
          entry: { sessionId: kind, updatedAt: 1 },
          transcriptMtimeMs: 1,
          readTranscriptEvents(append) {
            append({ ...header, id: kind });
            let parentId: string | null = null;
            const add = (id: string, event: Record<string, unknown>) => {
              append({ id, parentId, timestamp, ...event });
              parentId = id;
            };
            const message = (id: string, value: Record<string, unknown>) =>
              add(id, { type: "message", message: value });
            add("thinking", { type: "thinking_level_change", thinkingLevel: "high" });
            for (let turn = 0; turn < 80; turn++) {
              message(`user-${turn}`, {
                role: "user",
                content: `Question ${turn}`,
                timestamp: turn,
              });
              message(`assistant-${turn}`, {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                timestamp: turn,
                content: [{ type: "toolCall", id: `call-${turn}`, name: "read", arguments: {} }],
                providerReplay: {
                  type: "openai-responses-compaction",
                  replayIndex: 0,
                  id: "synthetic-checkpoint",
                },
              });
              if (turn === 79) {
                message("synthetic-result", {
                  role: "toolResult",
                  toolCallId: `call-${turn}`,
                  toolName: "read",
                  timestamp: turn,
                  content: [{ type: "text", text: "Missing result" }],
                  isError: true,
                  details: { [SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY]: true },
                });
              }
              message(`result-${turn}`, {
                role: "toolResult",
                toolCallId: `call-${turn}`,
                toolName: "read",
                timestamp: turn,
                content: [
                  { type: "text", text: (turn % 2 ? "synthetic\0" : "synthetic").repeat(2048) },
                  { type: "image", data: "a".repeat(256), mimeType: "image/png" },
                ],
                details: { private: "not-model-input" },
              });
              if (kind === "excluded-prefix" && turn < 70) {
                // Long sessions accumulate excluded rows and settled placements before compaction.
                message(`excluded-${turn}`, {
                  role: "user",
                  content: `Excluded ${turn}`,
                  excludeFromContext: true,
                  timestamp: turn,
                });
              }
              if (turn === 1 && (kind === "pending" || kind === "placed" || rewritePrefix)) {
                message("pending", {
                  role: "assistant",
                  provider: "openclaw",
                  model: "automation-result",
                  excludeFromContext: true,
                  openclawModelPlacement: "pending",
                  content: [{ type: "text", text: "Accepted background result" }],
                  timestamp: 1,
                });
              }
              if (turn === 1 && (kind === "restart" || kind === "excluded-prefix")) {
                add("restart", {
                  type: "custom",
                  customType: "openclaw.system-prompt",
                  data: { restart: true },
                });
              }
              if (turn === 2 && kind === "excluded-prefix") {
                message("settled", {
                  role: "assistant",
                  provider: "openclaw",
                  model: "automation-result",
                  excludeFromContext: true,
                  openclawModelPlacement: "pending",
                  content: [{ type: "text", text: "Settled background result" }],
                  timestamp: 2,
                });
                add("settled-placement", {
                  type: "custom",
                  customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
                  data: { afterEntryId: parentId, resultEntryIds: ["settled"] },
                });
              }
              if (turn === 1 && kind === "branch") {
                append({
                  type: "message",
                  id: "abandoned",
                  parentId,
                  appendMode: "side",
                  timestamp,
                  message: { role: "user", content: "Abandoned branch", timestamp: 1 },
                });
              }
              if (turn === 20 && kind === "prior-reset") {
                add("old-reset", { type: "reset", reason: "new", firstKeptEntryId: "old-reset" });
              }
              if (turn === 40 && kind === "prior-reset") {
                add("old-compaction", {
                  type: "compaction",
                  firstKeptEntryId: "user-40",
                  summary: "Older summary",
                  tokensBefore: 1000,
                });
              }
            }
            if (kind !== "no-boundary") {
              add("boundary", {
                type: kind === "reset" ? "reset" : "compaction",
                firstKeptEntryId: kind === "prefix-model" ? "boundary" : "user-78",
                summary: "Earlier conversation",
                reason: "new",
                tokensBefore: 10000,
              });
            }
            if (kind === "placed") {
              add("placement", {
                type: "custom",
                customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
                data: { afterEntryId: parentId, resultEntryIds: ["pending"] },
              });
            }
            message("latest", { role: "user", content: "Continue", timestamp: 100 });
          },
        },
      ]);
    await seed();
    if (kind === "missing-facts" || kind === "excluded-prefix" || kind === "stale") {
      runOpenClawAgentWriteTransaction(
        ({ db }) => {
          db.prepare(
            kind === "stale"
              ? "UPDATE session_transcript_index_state SET needs_rebuild=1 WHERE session_id=?"
              : "DELETE FROM session_transcript_active_event_facts WHERE session_id=? AND seq=3",
          ).run(kind);
        },
        toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
      );
    }
    const anchor =
      kind === "fence" || kind === "anchor"
        ? await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: "latest" })
        : undefined;
    if (kind === "fence" || kind === "anchor") {
      assert(anchor);
    }
    const admission =
      kind === "fence" && anchor
        ? { ...anchor, role: "user" as const, logicalTurnId: "synthetic-turn" }
        : undefined;
    const requests: CompactedContextWorkerInput["requests"] = [false, true].map((omit) => ({
      limits: {
        maxBytes: omit ? 24_000 : 100_000,
        maxEvents: 100,
        toolResultOverflow: omit ? "omit" : undefined,
      },
      through: kind === "anchor" ? anchor : undefined,
      admission,
    }));
    // The supported synchronous caller retains the original full-navigation implementation.
    const read = (request: CompactedContextWorkerInput["requests"][number]) =>
      JSON.stringify(
        runWithSessionTranscriptReadFence(request.admission, () =>
          readSessionTranscriptModelContext(scope, request.through, request.limits),
        ),
      );
    const expected = requests.map(read);
    const actual = await readWorker({ scope, requests }, async (index) => {
      if (kind === "prefix-rewrite" && index === 0) {
        rewritePrefix = true;
        await seed();
        expected[1] = read(requests[1]!);
      }
    });
    expect(actual.map((result) => result.json)).toEqual(expected);
    if (kind === "prefix-rewrite") {
      expect(actual[0]!.navigationRows).toBeLessThan(20);
      expect(actual[1]!.navigationRows).toBeGreaterThan(0);
    }
    if (
      [
        "compaction",
        "branch",
        "prior-reset",
        "pending",
        "placed",
        "restart",
        "missing-facts",
        "excluded-prefix",
        "fence",
      ].includes(kind)
    ) {
      // The cold read follows the window after the compaction, not the 240+ row prefix.
      expect(actual[0]!.navigationRows).toBeLessThan(20);
      expect(actual[0]!.rows).toBeLessThan(60);
      expect(actual[1]!.navigationRows).toBe(0);
    }
  }),
);

it("keeps discarded-prefix projected costs when there is no semantic boundary", () =>
  withOpenClawTestState({ label: "compacted-cost-counterexample" }, async (state) => {
    const outputs: string[] = [];
    for (const size of [2000, 10000]) {
      const scope = {
        agentId: "main",
        sessionId: `cost-${size}`,
        sessionKey: `agent:main:cost-${size}`,
        storePath: state.statePath("cost.sqlite"),
      };
      await importSqliteSessionRowsBatch([
        {
          ...scope,
          entry: { sessionId: scope.sessionId, updatedAt: 1 },
          transcriptMtimeMs: 1,
          readTranscriptEvents(append) {
            append({ ...header, id: "same-header" });
            let parentId: string | null = null;
            let seq = 0;
            for (let turn = 0; turn < 20; turn++) {
              for (const message of [
                { role: "user", content: `question ${turn}`, timestamp: 1 },
                {
                  role: "assistant",
                  content: [{ type: "toolCall", id: `call${turn}`, name: "read", arguments: {} }],
                  provider: "openai",
                  model: "synthetic",
                  stopReason: "toolUse",
                  timestamp: 1,
                },
                {
                  role: "toolResult",
                  toolCallId: `call${turn}`,
                  toolName: "read",
                  content: [{ type: "text", text: "x".repeat(turn === 0 ? size : 5000) + "\0" }],
                  details: { private: "x".repeat(turn === 0 ? 20000 - size : 100) },
                  isError: false,
                  timestamp: 1,
                },
              ]) {
                const id = `e${++seq}`;
                append({ type: "message", id, parentId, timestamp, message });
                parentId = id;
              }
            }
          },
        },
      ]);
      const request = { limits: { maxBytes: 12127, maxEvents: 10000 } };
      const [actual] = await readWorker({ scope, requests: [request] });
      expect(actual!.json).toBe(
        JSON.stringify(readSessionTranscriptModelContext(scope, undefined, request.limits)),
      );
      const events = (JSON.parse(actual!.json) as { events: Array<{ id: string }> }).events;
      expect(events.some((event) => event.id === "e3")).toBe(false);
      outputs.push(events.map((event) => event.id).join(","));
    }
    expect(outputs).toEqual(["same-header,e58,e59,e60", "same-header,e55,e56,e57,e58,e59,e60"]);
  }));

it("preserves warm navigation pages across auth-profile, catalog writes, and interleaved sessions", () =>
  withOpenClawTestState({ label: "warm-nav-across-writes-and-sessions" }, async (state) => {
    const storePath = state.statePath("transcript.sqlite");
    const mainScope = {
      agentId: "main",
      sessionId: "main-session",
      sessionKey: "agent:main:main-session",
      storePath,
    };
    const sideScope = {
      agentId: "main",
      sessionId: "side-session",
      sessionKey: "agent:main:side-session",
      storePath,
    };
    await importSqliteSessionRowsBatch([
      {
        ...mainScope,
        entry: { sessionId: mainScope.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          append({ ...header, id: mainScope.sessionId });
          let parentId: string | null = null;
          for (let turn = 0; turn < 120; turn++) {
            const userId = `u-${turn}`;
            append({
              type: "message",
              id: userId,
              parentId,
              timestamp,
              message: { role: "user", content: `Q${turn}`, timestamp: turn },
            });
            parentId = userId;
            const asstId = `a-${turn}`;
            append({
              type: "message",
              id: asstId,
              parentId,
              timestamp,
              message: {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                stopReason: "stop",
                content: [{ type: "text", text: `A${turn}` }],
                timestamp: turn,
              },
            });
            parentId = asstId;
          }
          append({
            type: "message",
            id: "turn-1",
            parentId,
            timestamp,
            message: { role: "user", content: "Turn 1", timestamp: 200 },
          });
        },
      },
      {
        ...sideScope,
        entry: { sessionId: sideScope.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          append({ ...header, id: sideScope.sessionId });
          append({
            type: "message",
            id: "side-u1",
            parentId: null,
            timestamp,
            message: { role: "user", content: "Background tick", timestamp: 1 },
          });
        },
      },
    ]);
    const anchor1 = await readActiveTranscriptEntryAnchorAsync({ ...mainScope, entryId: "turn-1" });
    assert(anchor1);
    const admission1 = { ...anchor1, role: "user" as const, logicalTurnId: "turn-1" };
    const limits = { maxBytes: 1_000_000, maxEvents: 10_000 };
    let admission2: typeof admission1 | undefined;
    const workerRequests: CompactedContextWorkerInput["requests"] = [
      { scope: mainScope, limits, admission: admission1 },
      { scope: sideScope, limits },
      { scope: mainScope, limits, admission: admission1 },
    ];
    // Run the second main read after auth-profile + catalog writes, an interleaved session read,
    // and appending a follow-up turn.
    const dbOptions = toDatabaseOptions(resolveSqliteTranscriptScope(mainScope));
    const firstExpected = JSON.stringify(
      runWithSessionTranscriptReadFence(admission1, () =>
        readSessionTranscriptModelContext(mainScope, undefined, limits),
      ),
    );
    const actual = await readWorker({ scope: mainScope, requests: workerRequests }, async (i) => {
      if (i === 0) {
        runOpenClawAgentWriteTransaction((database) => {
          writePersistedAuthProfileStateRaw(
            { usageStats: { "openai:default": { lastUsed: 123 } } },
            undefined,
            database,
          );
          replacePluginModelCatalogEntriesInDatabase({
            database: database.db,
            planned: new Map([["codex", '{"models":[]}']]),
            updatedAt: 123,
          });
        }, dbOptions);
      }
      if (i === 1) {
        await appendTranscriptMessage(mainScope, {
          message: {
            role: "assistant",
            provider: "openai",
            model: "synthetic",
            stopReason: "stop",
            content: [{ type: "text", text: "Reply 1" }],
            timestamp: 201,
          },
        });
        const appended = await appendTranscriptMessage(mainScope, {
          message: {
            role: "user",
            content: "Turn 2",
            timestamp: 202,
          },
        });
        const anchor2 =
          appended.anchor ??
          (await readActiveTranscriptEntryAnchorAsync({
            ...mainScope,
            entryId: appended.messageId,
          }));
        assert(anchor2);
        admission2 = { ...anchor2, role: "user" as const, logicalTurnId: "turn-2" };
      }
    });
    expect(actual[0]!.json).toBe(firstExpected);
    expect(actual[0]!.navigationRows).toBeGreaterThan(200);
    // Re-reading mainScope with the same fence after auth-profile + catalog writes + side session
    // must hit the warm navigation cache with zero row scans.
    const expectedSameFenceAfterAppend = JSON.stringify(
      runWithSessionTranscriptReadFence(admission1, () =>
        readSessionTranscriptModelContext(mainScope, undefined, limits),
      ),
    );
    expect(actual[2]!.json).toBe(expectedSameFenceAfterAppend);
    expect(actual[2]!.navigationRows).toBe(0);
    // And advancing to the newly appended turn-2 fence reads only the newly appended delta.
    assert(admission2);
    const expectedAfterAppend = JSON.stringify(
      runWithSessionTranscriptReadFence(admission2, () =>
        readSessionTranscriptModelContext(mainScope, undefined, limits),
      ),
    );
    const followUp = await readWorker(
      {
        scope: mainScope,
        requests: [
          { scope: mainScope, limits, admission: admission1 },
          { scope: sideScope, limits },
          { scope: mainScope, limits, admission: admission2 },
        ],
      },
      async (i) => {
        if (i === 0) {
          runOpenClawAgentWriteTransaction((database) => {
            writePersistedAuthProfileStateRaw(
              { usageStats: { "openai:default": { lastUsed: 456 } } },
              undefined,
              database,
            );
          }, dbOptions);
        }
      },
    );
    expect(followUp[2]!.json).toBe(expectedAfterAppend);
    expect(followUp[2]!.navigationRows).toBeLessThanOrEqual(4);
  }));

it.each([
  "reset after the admitted turn",
  "admitted turn that leaves the last answer behind",
  "admitted turn that follows an unknown row",
  "admitted turn that follows a side row",
])("reads the fenced history of a compacted session with a %s", (kind) =>
  withOpenClawTestState({ label: "fenced-topology" }, async (state) => {
    const followsUnknownRow = kind === "admitted turn that follows an unknown row";
    const leavesAnswer =
      followsUnknownRow || kind === "admitted turn that leaves the last answer behind";
    const scope = {
      agentId: "main",
      sessionId: "fenced-rewind",
      sessionKey: "agent:main:fenced-rewind",
      storePath: state.statePath("transcript.sqlite"),
    };
    await importSqliteSessionRowsBatch([
      {
        ...scope,
        entry: { sessionId: scope.sessionId, updatedAt: 1 },
        transcriptMtimeMs: 1,
        readTranscriptEvents(append) {
          append({ ...header, id: scope.sessionId });
          let parentId: string | null = null;
          for (let turn = 0; turn < 30; turn++) {
            const u = `u-${turn}`;
            append({
              type: "message",
              id: u,
              parentId,
              timestamp,
              message: { role: "user", content: `Q${turn}`, timestamp: turn },
            });
            parentId = u;
            const a = `a-${turn}`;
            append({
              type: "message",
              id: a,
              parentId,
              timestamp,
              message: {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                stopReason: "stop",
                content: [{ type: "text", text: `A${turn}` }],
                timestamp: turn,
              },
            });
            parentId = a;
          }
          append({
            type: "compaction",
            id: "compact-1",
            parentId,
            firstKeptEntryId: "u-28",
            summary: "Compacted",
            tokensBefore: 1000,
            timestamp,
          });
          const answer = (id: string, text: string, appendMode?: "side") =>
            append({
              type: "message",
              id,
              parentId: "compact-1",
              ...(appendMode ? { appendMode } : {}),
              timestamp,
              message: {
                role: "assistant",
                provider: "openai",
                model: "synthetic",
                stopReason: "stop",
                content: [{ type: "text", text }],
                timestamp: 99,
              },
            });
          if (leavesAnswer) {
            answer("last-answer", "Last answer");
          }
          if (followsUnknownRow) {
            append({ type: "plugin_note", id: "note", parentId: "compact-1", timestamp });
          }
          if (followsUnknownRow || kind === "admitted turn that follows a side row") {
            answer("side-answer", "Side answer", "side");
          }
          append({
            type: "message",
            id: "admitted-user",
            parentId: followsUnknownRow ? "note" : "compact-1",
            timestamp,
            message: { role: "user", content: "Admitted", timestamp: 100 },
          });
        },
      },
    ]);
    const anchor = await readActiveTranscriptEntryAnchorAsync({
      ...scope,
      entryId: "admitted-user",
    });
    assert(anchor);
    const admission = { ...anchor, role: "user" as const, logicalTurnId: "admitted" };
    if (kind === "reset after the admitted turn") {
      await appendTranscriptEvent(scope, {
        type: "reset",
        id: "post-fence-reset",
        parentId: "admitted-user",
        reason: "new",
        firstKeptEntryId: "post-fence-reset",
        timestamp,
      });
    }
    const limits = { maxBytes: 100_000, maxEvents: 100 };
    const expected = JSON.stringify(
      runWithSessionTranscriptReadFence(admission, () =>
        readSessionTranscriptModelContext(scope, undefined, limits),
      ),
    );
    const [actual] = await readWorker({ scope, requests: [{ limits, admission }] });
    expect(actual!.json).toBe(expected);
    // Nothing on the active path names the answer that was the leaf when the turn was admitted.
    expect(expected.includes("Last answer")).toBe(leavesAnswer);
    expect(expected).not.toContain("Side answer");
    if (kind === "admitted turn that follows a side row") {
      expect(actual!.navigationRows).toBeLessThan(20);
    } else {
      expect(actual!.navigationRows).toBeGreaterThan(60);
    }
  }),
);
