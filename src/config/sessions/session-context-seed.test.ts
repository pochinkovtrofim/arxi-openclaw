import { expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { estimateCompactionHistoryTokens } from "../../agents/sessions/context-token-pressure.js";
import { withSessionState } from "../../agents/sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { toolResult } from "../../agents/sessions/session-message-fixtures.test-support.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { boundContextEngineAssembly } from "../../context-engine/bounded-context.js";
import { readDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { readSessionTranscriptContextSeed } from "./session-accessor.sqlite-model-context.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { readSessionContextSeed } from "./session-context-seed.js";
import { prepareSessionHistoryReadOperation } from "./session-history-read-operation.worker.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { createTranscriptEventInserter } from "./transcript-payload.js";

it("bounds full payload hydration at the native seed worker operation, not its output", async () => {
  await withSessionState("native-seed-read-boundary", async ({ scope }) => {
    const manager = SessionManager.open(scope);
    for (let index = 0; index < 16; index++) {
      manager.appendMessage(
        makeUserMessage("seed-payload-" + index + ":" + "x".repeat(16_384), index),
      );
    }
    manager.appendMessage(makeUserMessage("recent seed request", 20));
    const full = manager.buildSessionContext().messages;
    const request = { maxBytes: 4096, tokenBudget: 1024, beforeAdmittedUser: false };
    const expectedIdentity = readDatabasePathIdentitySync(scope.storePath);
    const bounded = await prepareSessionHistoryReadOperation({
      kind: "context-messages",
      target: scope,
      expectedIdentity,
      seed: request,
    });
    const unbounded = await prepareSessionHistoryReadOperation({
      kind: "context-messages",
      target: scope,
      expectedIdentity,
    });
    const measure = (run: () => unknown) => {
      const parse = JSON.parse;
      let count = 0;
      let bytes = 0;
      const spy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
        if (text.includes("seed-payload-")) {
          count++;
          bytes += Buffer.byteLength(text);
        }
        return parse(text, reviver);
      });
      try {
        const result = run();
        return { result, count, bytes };
      } finally {
        spy.mockRestore();
      }
    };
    const baseline = measure(unbounded);
    const candidate = measure(bounded);
    expect(baseline.count).toBe(16);
    expect(candidate.count).toBe(1); // Only the first overflowing row, not all omitted bodies.
    expect(candidate.bytes).toBeLessThan(baseline.bytes / 8);
    expect(candidate.result).toMatchObject({
      messages: boundContextEngineAssembly({ messages: full, estimatedTokens: 0 }, 4096, 1024)
        .messages,
      seed: { omittedCount: 16, omittedNonSummary: true, retainedInputTokens: 0 },
    });
    expect(baseline.result).toMatchObject({ messages: full });
  });
});

it("preserves full-fidelity seed selection, tool pairs, summary and admitted-tail accounting", async () => {
  await withSessionState("native-seed-selection", async ({ scope }) => {
    const manager = SessionManager.open(scope);
    const first = manager.appendMessage(makeUserMessage("old request " + "x".repeat(8192), 1));
    manager.appendMessage(
      makeAgentAssistantMessage({
        content: [
          { type: "toolCall", id: "read", name: "read", arguments: { path: "synthetic.txt" } },
        ],
      }),
    );
    manager.appendMessage(makeUserMessage("interleaved request", 2));
    manager.appendMessage({
      ...toolResult("full result", "read", 3),
      details: { evidence: "retained detail" },
    });
    manager.appendCompaction("preserve this summary", first, 100);
    const branch = manager.branchWithSummary(manager.getLeafId(), "preserve this branch summary");
    manager.branchWithSummary(branch, "");
    manager.appendMessage(makeUserMessage("recent request", 4));
    const admitted: PersistedUserTurnMessage = {
      ...makeUserMessage("admitted request", 5),
      idempotencyKey: "current:user",
    };
    manager.appendMessage(admitted);
    manager.appendMessage(
      makeAgentAssistantMessage({ content: [{ type: "text", text: "current answer" }] }),
    );
    const full = manager.buildSessionContext().messages;
    const current = full.findIndex(
      (message) =>
        message.role === "user" && Reflect.get(message, "idempotencyKey") === "current:user",
    );
    expect(current).toBeGreaterThan(0);
    for (const beforeAdmittedUser of [false, true]) {
      for (const maxBytes of [512, 4096, 32768]) {
        const seed = {
          maxBytes,
          tokenBudget: 8192,
          admittedKey: "current:user",
          beforeAdmittedUser,
        };
        const run = await prepareSessionHistoryReadOperation({
          kind: "context-messages",
          target: scope,
          expectedIdentity: readDatabasePathIdentitySync(scope.storePath),
          seed,
        });
        const result = run();
        const history = beforeAdmittedUser
          ? full.slice(0, current)
          : full.filter((_, index) => index !== current);
        const expected = boundContextEngineAssembly(
          { messages: history, estimatedTokens: 0 },
          maxBytes,
          8192,
        ).messages;
        expect(result.messages).toEqual(expected);
        expect(result.seed).toMatchObject({
          omittedCount: history.length - expected.length,
          retainedInputTokens: estimateCompactionHistoryTokens(full.slice(current)),
          summary: history.findLast((message) => message.role === "compactionSummary"),
        });
        expect(result.seed?.admittedUser).toEqual(beforeAdmittedUser ? full[current] : undefined);
        // Resident memory shares the exact same projection/selection owner.
        expect(readSessionContextSeed(manager.getBranch(), seed)).toEqual({
          messages: result.messages,
          seed: result.seed,
        });
      }
    }
  });
});

it("handles indexed admitted-key hits, misses, fences, owner collisions, and unindexed duplicate JSON keys", async () => {
  await withSessionState("native-seed-admitted-key-paths", async ({ scope }) => {
    const manager = SessionManager.open(scope);
    manager.appendMessage(makeUserMessage("earlier request", 1));
    const admittedId = manager.appendMessage({
      ...makeUserMessage("admitted request \udc00", 2),
      idempotencyKey: "indexed:user",
    } as PersistedUserTurnMessage);
    manager.appendMessage(
      makeAgentAssistantMessage({ content: [{ type: "text", text: "reply" }] }),
    );

    // Indexed hit (including lone surrogate content) and miss.
    const hit = readSessionTranscriptContextSeed(scope, {
      maxBytes: 32_768,
      tokenBudget: 8192,
      admittedKey: "indexed:user",
      beforeAdmittedUser: true,
    });
    expect(hit.seed?.admittedUser).toMatchObject({
      role: "user",
      content: "admitted request \udc00",
      idempotencyKey: "indexed:user",
    });
    expect(hit.messages).toHaveLength(1);

    const miss = readSessionTranscriptContextSeed(scope, {
      maxBytes: 32_768,
      tokenBudget: 8192,
      admittedKey: "absent:user",
      beforeAdmittedUser: true,
    });
    expect(miss.seed?.admittedUser).toBeUndefined();
    expect(miss.messages).toHaveLength(3);

    // Fenced read excludes the admitted turn without falling back to a full scan.
    const resolved = resolveSqliteTranscriptScope(scope);
    const fencedAnchor = runOpenClawAgentWriteTransaction(({ db }) => {
      const row = db
        .prepare(
          "SELECT seq FROM transcript_event_identities WHERE session_id = ? AND event_id = ?",
        )
        .get(scope.sessionId, admittedId) as { seq: number };
      const wm = db
        .prepare("SELECT generation FROM transcript_rewrite_watermarks WHERE session_id = ?")
        .get(scope.sessionId) as { generation: string };
      return { rawSeq: row.seq, generation: wm.generation };
    }, toDatabaseOptions(resolved));
    const fenced = runWithSessionTranscriptReadFence(
      {
        ...scope,
        entryId: admittedId!,
        rawSeq: fencedAnchor.rawSeq,
        activeMessagePosition: 1,
        generation: fencedAnchor.generation,
        idempotencyKey: "indexed:user",
        logicalTurnId: "fence-seed",
        role: "user",
      },
      () =>
        readSessionTranscriptContextSeed(scope, {
          maxBytes: 32_768,
          tokenBudget: 8192,
          admittedKey: "indexed:user",
          beforeAdmittedUser: true,
        }),
    );
    expect(fenced.seed?.admittedUser).toBeUndefined();
    expect(fenced.messages).toHaveLength(1);

    // Owner collision: identity table assigns the key to an assistant row while a user row carries it.
    runOpenClawAgentWriteTransaction(({ db }) => {
      db.prepare(
        "UPDATE transcript_event_identities SET message_idempotency_key = NULL WHERE session_id = ? AND message_idempotency_key = ?",
      ).run(scope.sessionId, "indexed:user");
      db.prepare(
        "UPDATE transcript_event_identities SET message_idempotency_key = ? WHERE session_id = ? AND seq = ?",
      ).run("indexed:user", scope.sessionId, fencedAnchor.rawSeq + 1);
    }, toDatabaseOptions(resolved));
    const collisionHit = readSessionTranscriptContextSeed(scope, {
      maxBytes: 32_768,
      tokenBudget: 8192,
      admittedKey: "indexed:user",
      beforeAdmittedUser: true,
    });
    expect(collisionHit.seed?.admittedUser).toMatchObject({
      role: "user",
      idempotencyKey: "indexed:user",
    });

    // Unindexed prefix + duplicate JSON keys fall back to exact last-member semantics.
    runOpenClawAgentWriteTransaction(({ db }) => {
      db.prepare("DELETE FROM transcript_event_identities WHERE session_id = ?").run(
        scope.sessionId,
      );
      const insert = createTranscriptEventInserter(db, scope.sessionId);
      const nextSeq = (
        db
          .prepare(
            "SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM transcript_events WHERE session_id = ?",
          )
          .get(scope.sessionId) as { next: number }
      ).next;
      insert({
        seq: nextSeq,
        createdAt: 100,
        eventJson:
          `{"type":"message","id":"dup-admitted","parentId":"${admittedId}","message":` +
          '{"role":"assistant","role":"user","content":"dup","idempotencyKey":"wrong","idempotencyKey":"dup:user","timestamp":10}}',
      });
    }, toDatabaseOptions(resolved));
    const dupHit = readSessionTranscriptContextSeed(scope, {
      maxBytes: 32_768,
      tokenBudget: 8192,
      admittedKey: "dup:user",
      beforeAdmittedUser: true,
    });
    expect(dupHit.seed?.admittedUser).toMatchObject({
      role: "user",
      content: "dup",
      idempotencyKey: "dup:user",
    });
  });
});
