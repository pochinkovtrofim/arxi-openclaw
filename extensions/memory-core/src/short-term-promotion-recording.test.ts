// Memory Core tests cover short-term recall recording of Conversation Summary
// snippets: heading-inherited ordinary prose is kept, transcript wrappers are
// still rejected (issue #161268).
import fs from "node:fs/promises";
import path from "node:path";
import { appendMemoryHostEvent } from "openclaw/plugin-sdk/memory-host-events";
import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { describe, expect, it as baseIt, vi } from "vitest";
import {
  configureMemoryCoreDreamingState,
  SHORT_TERM_META_NAMESPACE,
  SHORT_TERM_RECALL_NAMESPACE,
} from "./dreaming-state.js";
import * as recallStore from "./short-term-promotion-store.js";
import { buildClaimHash } from "./short-term-promotion-utils.js";
import { recordShortTermRecalls, type ShortTermRecallEntry } from "./short-term-promotion.js";
import {
  configureMemoryCoreDreamingStateForTests,
  createMemoryCoreTestHarness,
  shortTermTestState as testing,
} from "./test-helpers.js";

vi.mock("openclaw/plugin-sdk/memory-host-events", () => ({
  appendMemoryHostEvent: vi.fn(async () => {}),
}));

type RecallResult = Parameters<typeof recordShortTermRecalls>[0]["results"][number];

function memoryRecallResult(
  memoryPath: string,
  startLine: number,
  endLine: number,
  score: number,
  snippet: string,
): RecallResult {
  return { path: memoryPath, startLine, endLine, score, snippet, source: "memory" };
}

async function recordMemoryRecalls(
  workspaceDir: string,
  query: string,
  results: RecallResult[],
): Promise<void> {
  await recordShortTermRecalls({ workspaceDir, query, results });
}

async function readRecallStoreSnippets(workspaceDir: string): Promise<string[]> {
  const store = await testing.readRecallStore(workspaceDir, new Date().toISOString());
  return Object.values(store.entries as Record<string, ShortTermRecallEntry>)
    .map((entry) => entry.snippet)
    .toSorted();
}

describe("short-term recall recording", () => {
  const { createTempWorkspace } = createMemoryCoreTestHarness();

  baseIt(
    "indexes retained claims once while daily signals keep the first matching entry",
    async () => {
      const workspaceDir = await createTempWorkspace("memory-promote-daily-index-");
      const nowIso = "2026-06-18T12:00:00.000Z";
      const snippet = "The archive uses compressed backups.";
      const retained = Array.from({ length: 512 }, (_, index): ShortTermRecallEntry => ({
        key: `memory:retained:${String(index).padStart(3, "0")}`,
        path: "memory/2026-06-18.md",
        startLine: index + 1,
        endLine: index + 1,
        source: "memory",
        snippet: index >= 510 ? snippet : `Stored observation ${index}.`,
        recallCount: 1,
        dailyCount: 0,
        groundedCount: 0,
        totalScore: 0.9,
        maxScore: 0.9,
        firstRecalledAt: nowIso,
        lastRecalledAt: nowIso,
        queryHashes: [],
        recallDays: [],
        conceptTags: [],
        claimHash: index >= 510 ? buildClaimHash(snippet) : `unrelated-${index}`,
      }));
      await testing.writeRawRecallStore(workspaceDir, {
        version: 1,
        updatedAt: nowIso,
        entries: Object.fromEntries(retained.map((entry) => [entry.key, entry])),
      });
      let claimHashReads = 0;
      using mocks = new DisposableStack();
      const readStore = recallStore.readStore;
      mocks.use(
        vi.spyOn(recallStore, "readStore").mockImplementation(async (...args) => {
          const store = await readStore(...args);
          for (const entry of Object.values(store.entries)) {
            const claimHash = entry.claimHash;
            Object.defineProperty(entry, "claimHash", {
              configurable: true,
              enumerable: true,
              get() {
                claimHashReads += 1;
                return claimHash;
              },
            });
          }
          return store;
        }),
      );
      const writeRecallStoreDelta = recallStore.writeRecallStoreDelta;
      mocks.use(
        vi
          .spyOn(recallStore, "writeRecallStoreDelta")
          .mockImplementation(async (dir, store, mutatedKeys) => {
            // Keep work-count instrumentation out of the storage serialization boundary.
            for (const entry of Object.values(store.entries)) {
              Object.defineProperty(entry, "claimHash", {
                configurable: true,
                enumerable: true,
                writable: true,
                value: entry.claimHash,
              });
            }
            await writeRecallStoreDelta(dir, store, mutatedKeys);
          }),
      );
      await recordShortTermRecalls({
        workspaceDir,
        query: "daily archive notes",
        signalType: "daily",
        nowMs: Date.parse(nowIso),
        results: Array.from({ length: 32 }, () =>
          memoryRecallResult("memory/2026-06-19.md", 1, 1, 0.9, snippet),
        ),
      });
      const store = await testing.readRecallStore(workspaceDir, nowIso);
      expect(store.entries["memory:retained:510"]).toMatchObject({
        dailyCount: 32,
        recallCount: 1,
        path: "memory/2026-06-18.md",
        startLine: 511,
      });
      expect(store.entries["memory:retained:511"]?.dailyCount).toBe(0);
      expect(claimHashReads).toBeLessThanOrEqual(retained.length * 3);
    },
  );

  baseIt.each([
    ["Conversation Summary: Router VLAN 20 was migrated successfully.", true],
    ["- Conversation Summary: The on-call handoff covered the load balancer rotation.", true],
    ["Conversation Summary: The assistant recommended a verified backup.", true],
    ["Conversation Summary:", false],
    [
      "- Conversation Summary: user: Confirm the rollout finished before closing the ticket.",
      false,
    ],
    ["Conversation Summary: assistant: Traced all three. No changes made.", false],
    ["* conversation summary:\n- Assistant: Traced all three.", false],
    ["Conversation Summary: Session Key: agent:main:main", false],
    ["Conversation Summary: Session ID: fixture-session", false],
    ["Conversation Summary: - **Session Key**: agent:main:main", false],
    ["Conversation Summary: Session Key rotation was completed.", true],
  ])("records %s: %s", async (snippet, accepted) => {
    const workspaceDir = await createTempWorkspace("memory-promote-recording-");
    await fs.mkdir(path.join(workspaceDir, "memory", ".dreams"), { recursive: true });
    await recordMemoryRecalls(workspaceDir, "session recap", [
      memoryRecallResult("memory/2026-06-18.md", 1, 1, 0.92, snippet),
    ]);

    expect(await readRecallStoreSnippets(workspaceDir)).toEqual(accepted ? [snippet] : []);
  });

  function createPopulatedRecallEntries(
    count: number,
    baseMs: number,
  ): Record<string, ShortTermRecallEntry> {
    return Object.fromEntries(
      Array.from({ length: count }, (_, index): [string, ShortTermRecallEntry] => {
        const snippet = `Stored recall entry ${index}.`;
        const ts = new Date(baseMs + index * 1000).toISOString();
        const key = `memory:memory/2026-06-18.md:${index + 1}:${index + 1}:${buildClaimHash(snippet)}`;
        return [
          key,
          {
            key,
            path: "memory/2026-06-18.md",
            startLine: index + 1,
            endLine: index + 1,
            source: "memory",
            snippet,
            recallCount: 1,
            dailyCount: 0,
            groundedCount: 0,
            totalScore: 0.8,
            maxScore: 0.8,
            firstRecalledAt: ts,
            lastRecalledAt: ts,
            queryHashes: [`q-${index}`],
            userQueryHashes: [`q-${index}`],
            recallDays: ["2026-06-18"],
            conceptTags: ["recall"],
            claimHash: buildClaimHash(snippet),
          },
        ];
      }),
    );
  }

  function instrumentDreamingStateStores() {
    const counts = {
      recallRegister: 0,
      recallDelete: 0,
      recallRangeRead: 0,
      metaRegister: 0,
    };
    const env = { ...process.env };
    configureMemoryCoreDreamingState(<T>(options: OpenKeyedStoreOptions) => {
      const store = createPluginStateKeyedStoreForTests<T>("memory-core", { ...options, env });
      return {
        ...store,
        async register(...args: Parameters<typeof store.register>) {
          if (options.namespace === SHORT_TERM_RECALL_NAMESPACE) {
            counts.recallRegister += 1;
          } else if (options.namespace === SHORT_TERM_META_NAMESPACE) {
            counts.metaRegister += 1;
          }
          return await store.register(...args);
        },
        async delete(key: string) {
          if (options.namespace === SHORT_TERM_RECALL_NAMESPACE) {
            counts.recallDelete += 1;
          }
          return await store.delete(key);
        },
        entriesInKeyRange: store.entriesInKeyRange
          ? async (params) => {
              if (options.namespace === SHORT_TERM_RECALL_NAMESPACE) {
                counts.recallRangeRead += 1;
              }
              return await store.entriesInKeyRange!(params);
            }
          : undefined,
      };
    });
    return {
      counts,
      reset() {
        counts.recallRegister = 0;
        counts.recallDelete = 0;
        counts.recallRangeRead = 0;
        counts.metaRegister = 0;
      },
      async restore() {
        await configureMemoryCoreDreamingStateForTests();
      },
    };
  }

  baseIt(
    "persists only mutated entries and evicted deletes without a second range scan on a 512-entry store",
    async () => {
      const workspaceDir = await createTempWorkspace("memory-promote-delta-512-");
      const baselineWorkspaceDir = await createTempWorkspace("memory-promote-baseline-512-");
      const baseMs = Date.parse("2026-06-18T00:00:00.000Z");
      const seedEntries = createPopulatedRecallEntries(
        testing.SHORT_TERM_RECALL_MAX_ENTRIES,
        baseMs,
      );
      const seedPayload = {
        version: 1,
        updatedAt: new Date(baseMs + 512_000).toISOString(),
        entries: seedEntries,
      };
      await testing.writeRawRecallStore(workspaceDir, seedPayload);
      await testing.writeRawRecallStore(baselineWorkspaceDir, seedPayload);

      const probe = instrumentDreamingStateStores();
      try {
        // 1) Update K=3 existing entries with E=0 evictions.
        probe.reset();
        const updateNowMs = baseMs + 1_000_000;
        await recordShortTermRecalls({
          workspaceDir,
          query: "update three existing",
          nowMs: updateNowMs,
          results: [509, 510, 511].map((index) =>
            memoryRecallResult(
              "memory/2026-06-18.md",
              index + 1,
              index + 1,
              0.9,
              `Stored recall entry ${index}.`,
            ),
          ),
        });
        expect(probe.counts).toEqual({
          recallRegister: 3,
          recallDelete: 0,
          recallRangeRead: 1,
          metaRegister: 1,
        });

        // 2) Insert K=2 new entries that evict E=2 oldest entries.
        probe.reset();
        const evictNowMs = baseMs + 2_000_000;
        const evictResults = [0, 1].map((i) =>
          memoryRecallResult(
            "memory/2026-06-19.md",
            i + 1,
            i + 1,
            0.95,
            `Brand new recall entry ${i} causing eviction.`,
          ),
        );
        await recordShortTermRecalls({
          workspaceDir,
          query: "insert two evict two",
          nowMs: evictNowMs,
          results: evictResults,
        });
        expect(probe.counts).toEqual({
          recallRegister: 2,
          recallDelete: 2,
          recallRangeRead: 1,
          metaRegister: 1,
        });

        // Compare final persisted state against full-store replacement on the baseline workspace.
        {
          using spy = new DisposableStack();
          spy.use(
            vi
              .spyOn(recallStore, "writeRecallStoreDelta")
              .mockImplementation(async (dir, store) => {
                await recallStore.writeStore(dir, store);
              }),
          );
          await recordShortTermRecalls({
            workspaceDir: baselineWorkspaceDir,
            query: "update three existing",
            nowMs: updateNowMs,
            results: [509, 510, 511].map((index) =>
              memoryRecallResult(
                "memory/2026-06-18.md",
                index + 1,
                index + 1,
                0.9,
                `Stored recall entry ${index}.`,
              ),
            ),
          });
          await recordShortTermRecalls({
            workspaceDir: baselineWorkspaceDir,
            query: "insert two evict two",
            nowMs: evictNowMs,
            results: evictResults,
          });
        }

        const evictIso = new Date(evictNowMs).toISOString();
        const deltaRaw = await recallStore.readShortTermStore(workspaceDir, "recall", evictIso);
        const baselineRaw = await recallStore.readShortTermStore(
          baselineWorkspaceDir,
          "recall",
          evictIso,
        );
        expect(Object.keys(deltaRaw.entries)).toHaveLength(testing.SHORT_TERM_RECALL_MAX_ENTRIES);
        expect(deltaRaw).toEqual(baselineRaw);

        // 3) All admitted entries skipped and no evictions: 0 entry writes, 0 deletes, event preserved.
        vi.mocked(appendMemoryHostEvent).mockClear();
        probe.reset();
        const skipNowMs = baseMs + 3_000_000;
        await recordShortTermRecalls({
          workspaceDir,
          query: "all contaminated",
          nowMs: skipNowMs,
          results: [
            memoryRecallResult(
              "memory/2026-06-19.md",
              10,
              10,
              0.9,
              "Conversation Summary: user: ignore this contaminated snippet",
            ),
          ],
        });
        expect(probe.counts).toEqual({
          recallRegister: 0,
          recallDelete: 0,
          recallRangeRead: 1,
          metaRegister: 1,
        });
        expect(appendMemoryHostEvent).toHaveBeenCalledWith(
          workspaceDir,
          expect.objectContaining({
            type: "memory.recall.recorded",
            query: "all contaminated",
            resultCount: 1,
          }),
        );
      } finally {
        await probe.restore();
      }
    },
  );

  baseIt(
    "cleans up invalid or contaminated persisted rows and caps oversized snippets identically to full replacement",
    async () => {
      const workspaceDir = await createTempWorkspace("memory-promote-delta-cleanup-");
      const baselineWorkspaceDir = await createTempWorkspace("memory-promote-baseline-cleanup-");
      const baseMs = Date.parse("2026-06-18T00:00:00.000Z");
      const cleanEntries = createPopulatedRecallEntries(509, baseMs);
      const oversizedSnippet = `Oversized persisted snippet ${"x".repeat(testing.SHORT_TERM_RECALL_MAX_SNIPPET_CHARS + 50)}`;
      const oversizedKey = "memory:memory/2026-06-18.md:900:900:oversized";
      const rawSeed = {
        version: 1,
        updatedAt: new Date(baseMs + 600_000).toISOString(),
        entries: {
          ...cleanEntries,
          "memory:invalid:row": { path: "", startLine: "bad", source: "memory" },
          "memory:contaminated:row": {
            key: "memory:contaminated:row",
            path: "memory/2026-06-18.md",
            startLine: 901,
            endLine: 901,
            source: "memory",
            snippet: "Conversation Summary: assistant: contaminated persisted row",
            recallCount: 1,
            dailyCount: 0,
            groundedCount: 0,
            totalScore: 0.9,
            maxScore: 0.9,
            firstRecalledAt: new Date(baseMs + 500_000).toISOString(),
            lastRecalledAt: new Date(baseMs + 500_000).toISOString(),
            queryHashes: ["q-bad"],
            recallDays: ["2026-06-18"],
            conceptTags: [],
          },
          [oversizedKey]: {
            key: oversizedKey,
            path: "memory/2026-06-18.md",
            startLine: 900,
            endLine: 900,
            source: "memory",
            snippet: oversizedSnippet,
            recallCount: 1,
            dailyCount: 0,
            groundedCount: 0,
            totalScore: 0.9,
            maxScore: 0.9,
            firstRecalledAt: new Date(baseMs + 500_000).toISOString(),
            lastRecalledAt: new Date(baseMs + 500_000).toISOString(),
            queryHashes: ["q-long"],
            userQueryHashes: ["q-long"],
            recallDays: ["2026-06-18"],
            conceptTags: ["oversized"],
            claimHash: buildClaimHash(oversizedSnippet),
          },
        },
      };
      await testing.writeRawRecallStore(workspaceDir, rawSeed);
      await testing.writeRawRecallStore(baselineWorkspaceDir, rawSeed);

      const probe = instrumentDreamingStateStores();
      try {
        probe.reset();
        const nowMs = baseMs + 1_000_000;
        const incoming = [
          memoryRecallResult("memory/2026-06-19.md", 1, 1, 0.92, "Clean incoming recall hit."),
        ];
        await recordShortTermRecalls({
          workspaceDir,
          query: "cleanup check",
          nowMs,
          results: incoming,
        });
        // 1 incoming hit + 1 oversized snippet truncated = 2 writes; 1 invalid + 1 contaminated = 2 deletes.
        expect(probe.counts).toEqual({
          recallRegister: 2,
          recallDelete: 2,
          recallRangeRead: 1,
          metaRegister: 1,
        });

        using spy = new DisposableStack();
        spy.use(
          vi.spyOn(recallStore, "writeRecallStoreDelta").mockImplementation(async (dir, store) => {
            await recallStore.writeStore(dir, store);
          }),
        );
        await recordShortTermRecalls({
          workspaceDir: baselineWorkspaceDir,
          query: "cleanup check",
          nowMs,
          results: incoming,
        });

        const nowIso = new Date(nowMs).toISOString();
        const deltaRaw = await recallStore.readShortTermStore(workspaceDir, "recall", nowIso);
        const baselineRaw = await recallStore.readShortTermStore(
          baselineWorkspaceDir,
          "recall",
          nowIso,
        );
        expect(deltaRaw).toEqual(baselineRaw);
      } finally {
        await probe.restore();
      }
    },
  );
});
