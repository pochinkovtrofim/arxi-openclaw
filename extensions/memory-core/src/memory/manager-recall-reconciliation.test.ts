import * as sessionMetadata from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import {
  encodeMemoryEmbedding,
  loadSqliteVecExtension,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryIndexDatabase } from "./manager-database-context.js";
import {
  createManagerIndexFixture,
  memoryIndexFixtureWriter,
} from "./manager-index.test-support.js";
import {
  clearRecallReconciliationWatermark,
  readRecallReconciliationWatermark,
} from "./manager-recall-reconciliation-state.js";
import * as knn from "./manager-search-knn.js";
import { insertKeywordFixture } from "./manager-search.test-support.js";

const fixture = createManagerIndexFixture(await import("./index.js"));

const helperId = "active-memory-mabc123-1a2b3c4d";
const helperPath = `sessions/main/${helperId}.jsonl`;
const ordinaryId = "ordinary-conversation";
const ordinaryPath = `sessions/main/${ordinaryId}.jsonl`;

afterEach(() => vi.restoreAllMocks());

const seedTranscript = (sessionId: string, sessionKey: string, content: string) =>
  fixture.seedSessionTranscript({
    sessionId,
    sessionKey,
    messages: [{ role: "user", timestamp: Date.now(), content }],
  });

const managerConfig = (overrides: Parameters<typeof fixture.createConfig>[0] = {}) =>
  fixture.createConfig({
    provider: "none",
    sources: ["sessions"],
    rememberAcrossConversations: true,
    vectorEnabled: false,
    minScore: 0,
    ...overrides,
  });

it("persists watermark on sync and skips session source scans on steady-state searches", async () => {
  await seedTranscript(ordinaryId, "agent:main:explicit:ordinary", "Alpha steady state fact.");
  const manager = await fixture.getFreshManager(managerConfig(), "default");
  await manager.sync({ reason: "initial", force: true });

  const writer = memoryIndexFixtureWriter(manager);
  const watermark = readRecallReconciliationWatermark(writer);
  expect(watermark).toEqual({ revision: expect.any(Number), sessionSourceCount: 1 });

  const readSourceState = vi.spyOn(MemoryIndexDatabase.prototype, "readSourceState");
  const loadLiveMeta = vi.spyOn(sessionMetadata, "loadMemorySessionMetadataBatchAsync");
  const loadArchiveMeta = vi.spyOn(sessionMetadata, "loadArchivedSessionsAsync");

  const results = await manager.search("alpha", { lexicalOnly: true });
  expect(results.map((entry) => entry.path)).toEqual([ordinaryPath]);
  expect(readSourceState).not.toHaveBeenCalled();
  expect(loadLiveMeta).not.toHaveBeenCalled();
  expect(loadArchiveMeta).not.toHaveBeenCalled();

  // Normal incremental session indexing automatically advances the clean watermark.
  await seedTranscript(
    "ordinary-second",
    "agent:main:explicit:second",
    "Alpha second ordinary conversation.",
  );
  await manager.sync({ reason: "cli" });
  const advancedWatermark = readRecallReconciliationWatermark(writer);
  expect(advancedWatermark?.sessionSourceCount).toBe(2);
  expect(advancedWatermark?.revision).toBeGreaterThan(watermark!.revision);

  readSourceState.mockClear();
  loadLiveMeta.mockClear();
  loadArchiveMeta.mockClear();

  const secondResults = await manager.search("alpha", { lexicalOnly: true });
  expect(secondResults.map((entry) => entry.path).toSorted()).toEqual(
    [ordinaryPath, "sessions/main/ordinary-second.jsonl"].toSorted(),
  );
  expect(readSourceState).not.toHaveBeenCalled();
  expect(loadLiveMeta).not.toHaveBeenCalled();
  expect(loadArchiveMeta).not.toHaveBeenCalled();
  await manager.close();
});

it("re-enables SQLite vector KNN and skips source scans after post-search cleanup persists watermark", async () => {
  await seedTranscript(ordinaryId, "agent:main:explicit:ordinary", "Alpha ordinary fact.");
  const cfg = managerConfig({
    provider: "openai",
    sources: ["sessions"],
    vectorEnabled: true,
    minScore: 0,
  });
  const manager = await fixture.getFreshManager(cfg, "default");
  await manager.sync({ reason: "prepare-knn", force: true });

  const writer = memoryIndexFixtureWriter(manager);
  const loaded = await loadSqliteVecExtension({ db: writer });
  expect(loaded.ok, loaded.error).toBe(true);

  for (let index = 0; index < 201; index++) {
    const id = `legacy-helper-${index}`;
    insertKeywordFixture(writer, {
      id,
      path: helperPath,
      source: "sessions",
      model: "mock-embed",
      text: "Alpha alpha alpha internal recall helper.",
      startLine: index + 1,
      endLine: index + 1,
    });
    writer
      .prepare("UPDATE memory_index_chunks SET embedding = ? WHERE id = ?")
      .run(encodeMemoryEmbedding([1, 0, 0, 0]), id);
    writer
      .prepare("INSERT INTO memory_index_chunks_vec (id, embedding) VALUES (?, ?)")
      .run(id, Buffer.from(new Float32Array([1, 0, 0, 0]).buffer));
  }

  const nativeKnn = vi.spyOn(knn, "searchMemoryVectorIndex");
  const firstResults = await manager.search("alpha", { maxResults: 3, minScore: 0 });
  expect(firstResults.map((entry) => entry.path)).toEqual([ordinaryPath]);
  expect(nativeKnn).not.toHaveBeenCalled();

  // Wait for post-search background cleanup to prune helpers and persist watermark.
  const backgroundCleanup = Reflect.get(manager, "activeBackgroundCleanup") as Set<Promise<void>>;
  while (backgroundCleanup.size > 0) {
    await Promise.all(Array.from(backgroundCleanup));
  }
  expect(readRecallReconciliationWatermark(writer)).toEqual({
    revision: expect.any(Number),
    sessionSourceCount: 1,
  });

  // Subsequent search on the cleaned index uses SQLite vector KNN with zero source scans.
  const readSourceState = vi.spyOn(MemoryIndexDatabase.prototype, "readSourceState");
  const loadLiveMeta = vi.spyOn(sessionMetadata, "loadMemorySessionMetadataBatchAsync");
  nativeKnn.mockClear();

  const secondResults = await manager.search("alpha", { maxResults: 3, minScore: 0 });
  expect(secondResults.map((entry) => entry.path)).toEqual([ordinaryPath]);
  expect(readSourceState).not.toHaveBeenCalled();
  expect(loadLiveMeta).not.toHaveBeenCalled();
  expect(nativeKnn).toHaveBeenCalled();
  await manager.close();
});

it("caches excludedSessionPaths per revision on read-only databases without repeating worker queries", async () => {
  await seedTranscript(ordinaryId, "agent:main:explicit:ordinary", "Alpha readonly fact.");
  const cfg = managerConfig();
  const writerManager = await fixture.getFreshManager(cfg, "default");
  await writerManager.sync({ reason: "prepare-readonly", force: true });
  const writer = memoryIndexFixtureWriter(writerManager);
  clearRecallReconciliationWatermark(writer);
  insertKeywordFixture(writer, {
    id: "readonly-helper-1",
    path: helperPath,
    source: "sessions",
    model: "fts-only",
    text: "Alpha internal recall helper on readonly db.",
  });
  await writerManager.close();

  const readOnlyManager = await fixture.getFreshManager(cfg, "status");
  const readSourceState = vi.spyOn(MemoryIndexDatabase.prototype, "readSourceState");
  const loadLiveMeta = vi.spyOn(sessionMetadata, "loadMemorySessionMetadataBatchAsync");

  let readTiming: (() => { indexReadMs: number }) | undefined;
  const firstResults = await readOnlyManager.search("alpha", {
    lexicalOnly: true,
    onTiming: (read) => {
      readTiming = read;
    },
  });
  expect(firstResults.map((entry) => entry.path)).toEqual([ordinaryPath]);
  expect(readSourceState).toHaveBeenCalledTimes(1);
  expect(loadLiveMeta).toHaveBeenCalledTimes(1);
  expect(readTiming?.().indexReadMs).toBeGreaterThanOrEqual(0);

  // Second search at the same revision reuses cached exclusions with zero worker reads.
  readSourceState.mockClear();
  loadLiveMeta.mockClear();
  const secondResults = await readOnlyManager.search("alpha", { lexicalOnly: true });
  expect(secondResults.map((entry) => entry.path)).toEqual([ordinaryPath]);
  expect(readSourceState).not.toHaveBeenCalled();
  expect(loadLiveMeta).not.toHaveBeenCalled();
  await readOnlyManager.close();
});

it("invalidates watermark and reconciles when a sessions row is inserted directly", async () => {
  await seedTranscript(ordinaryId, "agent:main:explicit:ordinary", "Alpha direct insert test.");
  const manager = await fixture.getFreshManager(managerConfig(), "default");
  await manager.sync({ reason: "prepare-clean", force: true });

  const readSourceState = vi.spyOn(MemoryIndexDatabase.prototype, "readSourceState");
  expect((await manager.search("alpha", { lexicalOnly: true })).map((r) => r.path)).toEqual([
    ordinaryPath,
  ]);
  expect(readSourceState).not.toHaveBeenCalled();

  // Directly insert a helper row into memory_index_sources without bumping revision.
  const writer = memoryIndexFixtureWriter(manager);
  insertKeywordFixture(writer, {
    id: "direct-helper-1",
    path: helperPath,
    source: "sessions",
    model: "fts-only",
    text: "Alpha directly inserted recall helper.",
  });

  const results = await manager.search("alpha", { lexicalOnly: true });
  expect(results.map((r) => r.path)).toEqual([ordinaryPath]);
  expect(readSourceState).toHaveBeenCalledTimes(1);
  await manager.close();
});
