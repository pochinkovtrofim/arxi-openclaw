// Memory Core plugin module owns persisted recall reconciliation watermarks and cached exclusions.
import type { EngineConnection } from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { MEMORY_INDEX_META_TABLE } from "openclaw/plugin-sdk/memory-core-host-engine-schema";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import type { MemorySourceFileStateRow } from "./manager-source-state.js";

export const RECALL_RECONCILIATION_META_KEY = "memory_recall_reconciliation_v1";

export type MemoryRecallReconciliationWatermark = {
  revision: number;
  sessionSourceCount: number;
};

type RecallReconciliationDatabase = {
  memory_index_meta: { key: string; value: string };
  memory_index_state: { id: number; revision: number };
  memory_index_sources: { source: string };
};

export type RecallReconciliationCleanSnapshot = {
  revision: number;
  clean: boolean;
};

const MAX_EXCLUSION_CACHE_ENTRIES = 64;

type CachedRecallExclusionsEntry = {
  revision: number;
  sessionSourceCount: number;
  excluded: readonly MemorySourceFileStateRow[];
};

const recallExclusionCache = new Map<string, CachedRecallExclusionsEntry>();

function exclusionCacheKey(databasePath: string, agentId: string): string {
  return `${databasePath}\0${agentId}`;
}

export function parseRecallReconciliationWatermark(
  value: unknown,
): MemoryRecallReconciliationWatermark | null {
  if (typeof value !== "string" || !value) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as { revision?: unknown; sessionSourceCount?: unknown } | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.revision !== "number" ||
      !Number.isSafeInteger(parsed.revision) ||
      parsed.revision < 0 ||
      typeof parsed.sessionSourceCount !== "number" ||
      !Number.isSafeInteger(parsed.sessionSourceCount) ||
      parsed.sessionSourceCount < 0
    ) {
      return null;
    }
    return {
      revision: parsed.revision,
      sessionSourceCount: parsed.sessionSourceCount,
    };
  } catch {
    return null;
  }
}

export function isRecallReconciliationClean(params: {
  watermark: MemoryRecallReconciliationWatermark | null;
  revision: number;
  sessionSourceCount: number;
}): boolean {
  return (
    params.watermark !== null &&
    params.watermark.revision === params.revision &&
    params.watermark.sessionSourceCount === params.sessionSourceCount
  );
}

export function readSessionSourceCount(db: EngineConnection): number {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<RecallReconciliationDatabase>(db)
      .selectFrom("memory_index_sources")
      .select((eb) => eb.fn.count<number>("source").as("count"))
      .where("source", "=", "sessions"),
  );
  return Number(row?.count ?? 0);
}

export function readRecallReconciliationWatermark(
  db: EngineConnection,
): MemoryRecallReconciliationWatermark | null {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<RecallReconciliationDatabase>(db)
      .selectFrom("memory_index_meta")
      .select("value")
      .where("key", "=", RECALL_RECONCILIATION_META_KEY),
  );
  return parseRecallReconciliationWatermark(row?.value);
}

export function writeRecallReconciliationWatermark(
  db: EngineConnection,
  watermark: MemoryRecallReconciliationWatermark,
): void {
  const value = JSON.stringify(watermark);
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<RecallReconciliationDatabase>(db)
      .insertInto(MEMORY_INDEX_META_TABLE)
      .values({ key: RECALL_RECONCILIATION_META_KEY, value })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value })),
  );
}

export function clearRecallReconciliationWatermark(db: EngineConnection): void {
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<RecallReconciliationDatabase>(db)
      .deleteFrom(MEMORY_INDEX_META_TABLE)
      .where("key", "=", RECALL_RECONCILIATION_META_KEY),
  );
}

function readCurrentIndexRevision(db: EngineConnection): number | null {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<RecallReconciliationDatabase>(db)
      .selectFrom("memory_index_state")
      .select("revision")
      .where("id", "=", 1),
  );
  return typeof row?.revision === "number" && Number.isSafeInteger(row.revision)
    ? row.revision
    : null;
}

/** Persist the watermark only when the database still matches the verified snapshot. */
export function writeRecallReconciliationWatermarkIfCurrent(
  db: EngineConnection,
  expected: MemoryRecallReconciliationWatermark,
): boolean {
  const revision = readCurrentIndexRevision(db);
  if (revision !== expected.revision) {
    return false;
  }
  const sessionSourceCount = readSessionSourceCount(db);
  if (sessionSourceCount !== expected.sessionSourceCount) {
    return false;
  }
  writeRecallReconciliationWatermark(db, { revision, sessionSourceCount });
  return true;
}

/** Capture clean watermark state inside a write transaction before modifying sources or revision. */
export function captureRecallReconciliationCleanState(
  db: EngineConnection,
): RecallReconciliationCleanSnapshot {
  const revision = readCurrentIndexRevision(db);
  if (revision === null) {
    return { revision: 0, clean: false };
  }
  const watermark = readRecallReconciliationWatermark(db);
  if (!watermark || watermark.revision !== revision) {
    return { revision, clean: false };
  }
  const sessionSourceCount = readSessionSourceCount(db);
  return {
    revision,
    clean: watermark.sessionSourceCount === sessionSourceCount,
  };
}

/** Advance a clean watermark after normal source indexing bumps the index revision. */
export function advanceRecallReconciliationWatermarkIfWasClean(
  db: EngineConnection,
  before: RecallReconciliationCleanSnapshot,
): void {
  if (!before.clean) {
    return;
  }
  writeRecallReconciliationWatermark(db, {
    revision: before.revision + 1,
    sessionSourceCount: readSessionSourceCount(db),
  });
}

export function getCachedRecallExclusions(params: {
  databasePath: string;
  agentId: string;
  revision: number;
  sessionSourceCount: number;
}): readonly MemorySourceFileStateRow[] | undefined {
  const entry = recallExclusionCache.get(exclusionCacheKey(params.databasePath, params.agentId));
  if (
    !entry ||
    entry.revision !== params.revision ||
    entry.sessionSourceCount !== params.sessionSourceCount
  ) {
    return undefined;
  }
  return entry.excluded;
}

export function setCachedRecallExclusions(params: {
  databasePath: string;
  agentId: string;
  revision: number;
  sessionSourceCount: number;
  excluded: readonly MemorySourceFileStateRow[];
}): void {
  const key = exclusionCacheKey(params.databasePath, params.agentId);
  if (!recallExclusionCache.has(key) && recallExclusionCache.size >= MAX_EXCLUSION_CACHE_ENTRIES) {
    const oldestKey = recallExclusionCache.keys().next().value;
    if (oldestKey !== undefined) {
      recallExclusionCache.delete(oldestKey);
    }
  }
  recallExclusionCache.set(key, {
    revision: params.revision,
    sessionSourceCount: params.sessionSourceCount,
    excluded: params.excluded.map((row) => ({ ...row })),
  });
}

export function clearCachedRecallExclusions(databasePath: string, agentId: string): void {
  recallExclusionCache.delete(exclusionCacheKey(databasePath, agentId));
}
