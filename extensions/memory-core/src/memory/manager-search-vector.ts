import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { runSqliteReadSnapshotSync } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import type { VectorKnnRequest, VectorKnnResponse } from "./manager-search-knn.js";
import { createEmbeddingScorer } from "./manager-search-scorer.js";
import {
  buildMemoryModelFilter,
  projectMemorySearchRow,
  resolveSnippetProjection,
  type MemorySearchRow,
  type SearchRowResult,
} from "./manager-search-shared.js";
import type { MemoryVectorWorkerQuery } from "./manager-search-types.js";
import { buildSqliteMemorySourceFilter, type MemorySourceFilter } from "./source-filter.js";

// Bound scan batches so worker cancellation can interrupt large vectorless indexes.
const FALLBACK_VECTOR_BATCH_SIZE = 256;

function resolveProviderModels(primary: string, aliases: string[] | undefined): string[] {
  return Array.from(new Set([primary, ...(aliases ?? []).filter(Boolean)]));
}

export async function searchVector(params: {
  providerModel: string;
  providerModelAliases?: string[];
  queryVec: number[];
  limit: number;
  snippetMaxChars: number;
  signal?: AbortSignal;
  ensureVectorReady: (dimensions: number) => Promise<boolean>;
  runVectorKnn?: (request: VectorKnnRequest, signal?: AbortSignal) => Promise<VectorKnnResponse>;
  runFallback: () => Promise<SearchRowResult[]>;
  sourceFilterVec: MemorySourceFilter;
}): Promise<SearchRowResult[]> {
  if (params.queryVec.length === 0 || params.limit <= 0) {
    return [];
  }
  params.signal?.throwIfAborted();
  const providerModels = resolveProviderModels(params.providerModel, params.providerModelAliases);
  const vectorReady = await params.ensureVectorReady(params.queryVec.length);
  params.signal?.throwIfAborted();
  if (vectorReady) {
    if (!params.runVectorKnn) {
      throw new Error("memory vector KNN subprocess is unavailable");
    }
    const response = await params.runVectorKnn(
      {
        providerModels,
        queryVec: params.queryVec,
        limit: params.limit,
        snippetMaxChars: params.snippetMaxChars,
        sourceFilter: params.sourceFilterVec,
      },
      params.signal,
    );
    if (!response.fallbackScanRequired) {
      return response.rows.map((row) =>
        projectMemorySearchRow(row, params.snippetMaxChars, 1 - row.dist),
      );
    }
  }

  return await params.runFallback();
}

type Contender = { rowid: bigint; score: number; result?: SearchRowResult };

/** A lower score loses; among equal scores the later row does. */
function ranksBelow(a: Contender, b: Contender): boolean {
  return a.score < b.score || (a.score === b.score && a.rowid > b.rowid);
}

/** Sinks the entry at `index` until the lowest-ranked contender leads its subtree again. */
function siftDown(heap: Contender[], index: number): void {
  const entry = heap[index];
  if (!entry) {
    return;
  }
  let slot = index;
  while (true) {
    let childSlot = 2 * slot + 1;
    let child = heap[childSlot];
    const sibling = heap[childSlot + 1];
    if (child && sibling && ranksBelow(sibling, child)) {
      child = sibling;
      childSlot += 1;
    }
    if (!child || !ranksBelow(child, entry)) {
      break;
    }
    heap[slot] = child;
    slot = childSlot;
  }
  heap[slot] = entry;
}

export async function searchChunksByEmbedding(
  params: MemoryVectorWorkerQuery & { db: DatabaseSync; signal?: AbortSignal },
): Promise<SearchRowResult[]> {
  if (params.limit <= 0 || params.candidateIds?.length === 0) {
    return [];
  }
  const providerModels = resolveProviderModels(params.providerModel, params.providerModelAliases);
  const modelFilter = buildMemoryModelFilter("model", providerModels);
  const candidateFilter = params.candidateIds
    ? ` AND id IN (${params.candidateIds.map(() => "?").join(", ")})`
    : "";
  // Keep batches bounded instead of calling `.all()` across the entire chunks
  // table, and do not hold a sqlite iterator open across the setImmediate yield
  // below. The rowid cursor keeps memory bounded without OFFSET rescans.
  const projection = `SELECT rowid AS rowid, embedding
  FROM memory_index_chunks
 WHERE ${modelFilter}${candidateFilter}`;
  const sourceFilter = buildSqliteMemorySourceFilter(params.sourceFilter);
  const ordering = `${sourceFilter.sql}\n ORDER BY rowid ASC\n LIMIT ?`;
  // The first batch includes zero and negative identities, including INT64_MIN;
  // later batches retain an indexed range predicate and the exact native cursor.
  const firstStmt = params.db.prepare(`${projection}${ordering}`);
  const stmt = params.db.prepare(`${projection} AND rowid > ?${ordering}`);
  firstStmt.setReadBigInts(true);
  stmt.setReadBigInts(true);
  type ChunkEmbeddingRow = {
    rowid: bigint;
    embedding: Uint8Array;
  };
  const snippet = resolveSnippetProjection("text", params.snippetMaxChars);
  const payloadStmt = params.db.prepare(
    `SELECT id, path, start_line, end_line, ${snippet.sql} AS text, source FROM memory_index_chunks WHERE rowid = ?`,
  );
  const scoreEmbedding = createEmbeddingScorer(params.queryVec);
  // Unordered until it holds `limit` entries, then a heap led by the lowest-ranked one.
  const contenders: Contender[] = [];
  let lastRowid: bigint | undefined;

  const scanBatch = (): number => {
    const rows = (lastRowid === undefined ? firstStmt : stmt).iterate(
      ...providerModels,
      ...(params.candidateIds ?? []),
      ...(lastRowid === undefined ? [] : [lastRowid]),
      ...sourceFilter.params,
      FALLBACK_VECTOR_BATCH_SIZE,
    );
    // SAFETY: Both scans read INTEGER rowids as bigint and embeddings from a STRICT BLOB column.
    const batch = rows as IterableIterator<ChunkEmbeddingRow>;
    let batchSize = 0;
    for (const row of batch) {
      batchSize += 1;
      lastRowid = row.rowid;
      const score = scoreEmbedding(row.embedding);
      if (!Number.isFinite(score)) {
        continue;
      }
      if (contenders.length < params.limit) {
        contenders.push({ rowid: row.rowid, score });
        if (contenders.length === params.limit) {
          for (let index = Math.floor(params.limit / 2) - 1; index >= 0; index -= 1) {
            siftDown(contenders, index);
          }
        }
      } else if (contenders[0] && score > contenders[0].score) {
        contenders[0] = { rowid: row.rowid, score };
        siftDown(contenders, 0);
      }
    }
    for (const contender of contenders) {
      if (!contender.result) {
        // SAFETY: these schema-defined columns belong to this rowid in the active read snapshot.
        const payload = payloadStmt.get(...snippet.params, contender.rowid) as MemorySearchRow;
        contender.result = projectMemorySearchRow(payload, params.snippetMaxChars, contender.score);
      }
    }
    return batchSize;
  };

  // One snapshot covers a batch's scores and the payloads of those that survive it, so an
  // old score cannot acquire a replacement chunk's payload. It ends before the yield.
  while (runSqliteReadSnapshotSync(params.db, scanBatch) === FALLBACK_VECTOR_BATCH_SIZE) {
    await yieldToEventLoop();
    params.signal?.throwIfAborted();
  }
  return contenders
    .toSorted((a, b) => (ranksBelow(a, b) ? 1 : -1))
    .flatMap(({ result }) => (result ? [result] : []));
}
