import { describe, expect, it } from "vitest";
import {
  createPublication,
  publicationReplacement,
} from "./manager-publication-fixture.test-support.js";
import {
  clearCachedRecallExclusions,
  clearRecallReconciliationWatermark,
  getCachedRecallExclusions,
  isRecallReconciliationClean,
  parseRecallReconciliationWatermark,
  RECALL_RECONCILIATION_META_KEY,
  readRecallReconciliationWatermark,
  setCachedRecallExclusions,
  writeRecallReconciliationWatermark,
  writeRecallReconciliationWatermarkIfCurrent,
} from "./manager-recall-reconciliation-state.js";
import {
  readMemoryDatabaseFacts,
  readMemoryRetrievalIndexState,
} from "./manager-retrieval-read.js";

function sessionReplacement(path: string, hash: string) {
  const input = publicationReplacement(hash);
  input.state = { ...input.state, fts: { enabled: false, available: false } };
  input.sources = input.sources.slice(0, 1).map((entry) => ({
    ...entry,
    header: {
      ...entry.header,
      source: "sessions" as const,
      agentId: "main",
      sessionId: "ordinary-session",
      model: "fts-only",
      entry: { ...entry.header.entry, path, hash },
    },
  }));
  return input;
}

describe("manager-recall-reconciliation-state", () => {
  it("parses valid watermarks and rejects malformed values", () => {
    expect(
      parseRecallReconciliationWatermark(JSON.stringify({ revision: 3, sessionSourceCount: 12 })),
    ).toEqual({
      revision: 3,
      sessionSourceCount: 12,
    });
    expect(parseRecallReconciliationWatermark(null)).toBeNull();
    expect(parseRecallReconciliationWatermark("")).toBeNull();
    expect(parseRecallReconciliationWatermark("not-json")).toBeNull();
    expect(
      parseRecallReconciliationWatermark(JSON.stringify({ revision: -1, sessionSourceCount: 0 })),
    ).toBeNull();
    expect(
      parseRecallReconciliationWatermark(JSON.stringify({ revision: 1.5, sessionSourceCount: 0 })),
    ).toBeNull();
    expect(
      parseRecallReconciliationWatermark(JSON.stringify({ revision: 1, sessionSourceCount: -2 })),
    ).toBeNull();
  });

  it("checks clean watermark against exact revision and session source count", () => {
    const watermark = { revision: 4, sessionSourceCount: 10 };
    expect(isRecallReconciliationClean({ watermark, revision: 4, sessionSourceCount: 10 })).toBe(
      true,
    );
    expect(isRecallReconciliationClean({ watermark, revision: 5, sessionSourceCount: 10 })).toBe(
      false,
    );
    expect(isRecallReconciliationClean({ watermark, revision: 4, sessionSourceCount: 11 })).toBe(
      false,
    );
    expect(
      isRecallReconciliationClean({ watermark: null, revision: 4, sessionSourceCount: 10 }),
    ).toBe(false);
  });

  it("writes watermark conditionally and detects direct row count drift", () => {
    using fixture = createPublication();
    const { db } = fixture;
    expect(readRecallReconciliationWatermark(db)).toBeNull();
    expect(
      writeRecallReconciliationWatermarkIfCurrent(db, { revision: 99, sessionSourceCount: 0 }),
    ).toBe(false);
    expect(
      writeRecallReconciliationWatermarkIfCurrent(db, { revision: 0, sessionSourceCount: 1 }),
    ).toBe(false);
    expect(
      writeRecallReconciliationWatermarkIfCurrent(db, { revision: 0, sessionSourceCount: 0 }),
    ).toBe(true);
    expect(readRecallReconciliationWatermark(db)).toEqual({ revision: 0, sessionSourceCount: 0 });

    const stateBefore = readMemoryRetrievalIndexState(db);
    expect(
      isRecallReconciliationClean({
        watermark: stateBefore.recallReconciliation,
        revision: stateBefore.revision,
        sessionSourceCount: stateBefore.sessionSourceCount,
      }),
    ).toBe(true);

    // Direct SQL insertion without bumping revision causes sessionSourceCount drift.
    db.prepare(
      "INSERT INTO memory_index_sources (path, source, hash, mtime, size) VALUES (?, 'sessions', ?, 0, 10)",
    ).run("sessions/main/direct-insert.jsonl", "hash-1");
    const stateAfter = readMemoryRetrievalIndexState(db);
    expect(stateAfter.revision).toBe(0);
    expect(stateAfter.sessionSourceCount).toBe(1);
    expect(
      isRecallReconciliationClean({
        watermark: stateAfter.recallReconciliation,
        revision: stateAfter.revision,
        sessionSourceCount: stateAfter.sessionSourceCount,
      }),
    ).toBe(false);

    clearRecallReconciliationWatermark(db);
    expect(readRecallReconciliationWatermark(db)).toBeNull();
  });

  it("advances clean watermark automatically on normal source writes and leaves dirty indexes unverified", () => {
    using fixture = createPublication();
    const { db, backend } = fixture;

    // Without a clean watermark, normal source writes must not create one.
    fixture.expectResult({
      type: "source.replace.group",
      input: sessionReplacement("sessions/main/s1.jsonl", "h1"),
    });
    expect(readMemoryDatabaseFacts(db).recallReconciliation).toBeNull();

    // Persist clean watermark for current revision & sessionSourceCount.
    const facts = readMemoryDatabaseFacts(db);
    const marked = backend.execute({
      type: "index.writeRecallWatermark",
      input: { revision: facts.revision, sessionSourceCount: facts.sessionSourceCount },
    });
    expect(marked).toMatchObject({ ok: true, value: true });

    // Adding a new indexable session automatically advances the watermark.
    fixture.expectResult({
      type: "source.replace.group",
      input: sessionReplacement("sessions/main/s2.jsonl", "h2"),
    });
    const afterAdd = readMemoryDatabaseFacts(db);
    expect(afterAdd.revision).toBe(facts.revision + 1);
    expect(afterAdd.sessionSourceCount).toBe(2);
    expect(afterAdd.recallReconciliation).toEqual({
      revision: afterAdd.revision,
      sessionSourceCount: 2,
    });

    // Deleting a session also keeps the clean watermark synchronized.
    const deleted = backend.execute({
      type: "source.delete",
      input: {
        path: "sessions/main/s2.jsonl",
        source: "sessions",
        expectedHash: "h2",
        state: {
          vector: { enabled: false, available: false },
          fts: { enabled: false, available: false },
        },
      },
    });
    expect(deleted).toMatchObject({ ok: true, value: true });
    const afterDelete = readMemoryDatabaseFacts(db);
    expect(afterDelete.sessionSourceCount).toBe(1);
    expect(afterDelete.recallReconciliation).toEqual({
      revision: afterDelete.revision,
      sessionSourceCount: 1,
    });

    // Direct watermark write verifies storage key name.
    writeRecallReconciliationWatermark(db, { revision: 42, sessionSourceCount: 7 });
    const row = db
      .prepare("SELECT value FROM memory_index_meta WHERE key = ?")
      .get(RECALL_RECONCILIATION_META_KEY) as { value?: string } | undefined;
    expect(row?.value).toBe(JSON.stringify({ revision: 42, sessionSourceCount: 7 }));
  });

  it("caches resolved exclusions per database path, revision, and session row count", () => {
    const dbPath = "/tmp/test-recall-cache-a.sqlite";
    const excluded = [{ path: "sessions/main/active-memory-abc.jsonl", hash: "h1" }];
    clearCachedRecallExclusions(dbPath, "main");
    expect(
      getCachedRecallExclusions({
        databasePath: dbPath,
        agentId: "main",
        revision: 2,
        sessionSourceCount: 5,
      }),
    ).toBeUndefined();

    setCachedRecallExclusions({
      databasePath: dbPath,
      agentId: "main",
      revision: 2,
      sessionSourceCount: 5,
      excluded,
    });

    expect(
      getCachedRecallExclusions({
        databasePath: dbPath,
        agentId: "main",
        revision: 2,
        sessionSourceCount: 5,
      }),
    ).toEqual(excluded);
    // Revision or session count drift misses the cache.
    expect(
      getCachedRecallExclusions({
        databasePath: dbPath,
        agentId: "main",
        revision: 3,
        sessionSourceCount: 5,
      }),
    ).toBeUndefined();
    expect(
      getCachedRecallExclusions({
        databasePath: dbPath,
        agentId: "main",
        revision: 2,
        sessionSourceCount: 6,
      }),
    ).toBeUndefined();

    clearCachedRecallExclusions(dbPath, "main");
    expect(
      getCachedRecallExclusions({
        databasePath: dbPath,
        agentId: "main",
        revision: 2,
        sessionSourceCount: 5,
      }),
    ).toBeUndefined();
  });
});
