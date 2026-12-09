import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  asNullableRecord,
  asOptionalObjectRecord,
  readNonBlankString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { RecallPruneOperations } from "../recall-operation-api.js";
import {
  SHORT_TERM_META_NAMESPACE,
  SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
  SHORT_TERM_RECALL_NAMESPACE,
  deleteMemoryCoreWorkspaceEntry,
  memoryCoreStateReference,
  memoryCoreWorkspaceEntryKey,
  openWorkspaceStore,
  readMemoryCoreWorkspaceEntries,
  writeMemoryCoreWorkspaceEntries,
  writeMemoryCoreWorkspaceEntry,
} from "./dreaming-state.js";
import type {
  ShortTermPhaseSignalEntry,
  ShortTermPhaseSignalStore,
  ShortTermRecallStore,
  ShortTermStoreMeta,
} from "./short-term-promotion-types.js";
import {
  enforceShortTermRecallSnippetCap,
  enforceShortTermRecallStoreRetention,
  normalizeShortTermRecallStore,
  toFiniteNonNegativeInt,
  truncateShortTermSnippet,
} from "./short-term-promotion-utils.js";

const RECALL_DELTA_YIELD_EVERY = 10;

type RecallStoreReadSnapshot = {
  persistedKeys: Set<string>;
  normalizedKeys: Set<string>;
};

const recallStoreReadSnapshots = new WeakMap<ShortTermRecallStore, RecallStoreReadSnapshot>();

const SHORT_TERM_STORE_NAMESPACES = {
  recall: SHORT_TERM_RECALL_NAMESPACE,
  phase: SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
};

// The workspace mutation lock covers source inspection and this atomic cleanup.
export async function pruneShortTermStore(workspaceDir: string, keys: string[]): Promise<void> {
  if (keys.length === 0) {
    return;
  }
  const stores = [SHORT_TERM_RECALL_NAMESPACE, SHORT_TERM_PHASE_SIGNAL_NAMESPACE].map(
    openWorkspaceStore,
  );
  await stores[0]!.createOperation!<RecallPruneOperations>(stores, {
    moduleName: "recall-operation-api.js",
    exportName: "pruneRecallEntries",
  }).execute(
    {
      type: "prune",
      input: { keys: keys.map((key) => memoryCoreWorkspaceEntryKey(workspaceDir, key)) },
    },
    { writeStores: [0, 1] },
  );
}

export async function readShortTermStore(
  workspaceDir: string,
  kind: keyof typeof SHORT_TERM_STORE_NAMESPACES,
  nowIso: string,
) {
  const [entryRows, metaRows] = await Promise.all([
    readMemoryCoreWorkspaceEntries<unknown>({
      namespace: SHORT_TERM_STORE_NAMESPACES[kind],
      workspaceDir,
    }),
    readMemoryCoreWorkspaceEntries<ShortTermStoreMeta>({
      namespace: SHORT_TERM_META_NAMESPACE,
      workspaceDir,
    }),
  ]);
  return {
    version: 1,
    updatedAt: metaRows.find((entry) => entry.key === kind)?.value?.updatedAt ?? nowIso,
    entries: Object.fromEntries(entryRows.map((entry) => [entry.key, entry.value])),
  };
}

async function writeShortTermStore(
  workspaceDir: string,
  kind: keyof typeof SHORT_TERM_STORE_NAMESPACES,
  store: ShortTermRecallStore | ShortTermPhaseSignalStore,
): Promise<void> {
  // Settle row mutations before metadata can fail and release the caller's
  // workspace lock; an unfinished replacement could delete a later writer's rows.
  await writeMemoryCoreWorkspaceEntries({
    namespace: SHORT_TERM_STORE_NAMESPACES[kind],
    workspaceDir,
    entries: Object.entries(store.entries).map(([key, value]) => ({ key, value })),
  });
  await writeMemoryCoreWorkspaceEntry({
    namespace: SHORT_TERM_META_NAMESPACE,
    workspaceDir,
    key: kind,
    value: { updatedAt: store.updatedAt },
  });
}

export function resolveStorePath(workspaceDir: string): string {
  return memoryCoreStateReference(SHORT_TERM_RECALL_NAMESPACE, workspaceDir);
}

export function resolvePhaseSignalPath(workspaceDir: string): string {
  return memoryCoreStateReference(SHORT_TERM_PHASE_SIGNAL_NAMESPACE, workspaceDir);
}

export async function readStore(
  workspaceDir: string,
  nowIso: string,
): Promise<ShortTermRecallStore> {
  const raw = await readShortTermStore(workspaceDir, "recall", nowIso);
  const persistedKeys = new Set(Object.keys(raw.entries));
  const store = normalizeShortTermRecallStore(raw, nowIso);
  enforceShortTermRecallStoreRetention(store);
  const normalizedKeys = new Set<string>();
  for (const [key, entry] of Object.entries(store.entries)) {
    const rawEntry = asOptionalObjectRecord(raw.entries[key]);
    if (
      !persistedKeys.has(key) ||
      (typeof rawEntry?.snippet === "string" && rawEntry.snippet !== entry.snippet)
    ) {
      normalizedKeys.add(key);
    }
  }
  recallStoreReadSnapshots.set(store, { persistedKeys, normalizedKeys });
  return store;
}

export function emptyPhaseSignalStore(nowIso: string): ShortTermPhaseSignalStore {
  return {
    version: 1,
    updatedAt: nowIso,
    entries: {},
  };
}

export async function readPhaseSignalStore(
  workspaceDir: string,
  nowIso: string,
): Promise<ShortTermPhaseSignalStore> {
  const record = await readShortTermStore(workspaceDir, "phase", nowIso);
  const entries: Record<string, ShortTermPhaseSignalEntry> = {};
  for (const [mapKey, value] of Object.entries(record.entries)) {
    const entry = asNullableRecord(value);
    if (!entry) {
      continue;
    }
    const key = readNonBlankString(entry.key) ?? mapKey;
    const lightHits = toFiniteNonNegativeInt(entry.lightHits, 0);
    const remHits = toFiniteNonNegativeInt(entry.remHits, 0);
    if (lightHits === 0 && remHits === 0) {
      continue;
    }
    const lastLightAt = readNonBlankString(entry.lastLightAt);
    const lastRemAt = readNonBlankString(entry.lastRemAt);
    const lastRemConsideredAt = readNonBlankString(entry.lastRemConsideredAt);
    entries[key] = {
      key,
      lightHits,
      remHits,
      ...(lastLightAt ? { lastLightAt } : {}),
      ...(lastRemAt ? { lastRemAt } : {}),
      ...(lastRemConsideredAt ? { lastRemConsideredAt } : {}),
    };
  }
  return {
    version: 1,
    updatedAt: readNonBlankString(record.updatedAt) ?? nowIso,
    entries,
  };
}

export async function writePhaseSignalStore(
  workspaceDir: string,
  store: ShortTermPhaseSignalStore,
): Promise<void> {
  await writeShortTermStore(workspaceDir, "phase", store);
}

export async function writeStore(workspaceDir: string, store: ShortTermRecallStore): Promise<void> {
  enforceShortTermRecallSnippetCap(store);
  enforceShortTermRecallStoreRetention(store);
  await writeShortTermStore(workspaceDir, "recall", store);
}

export async function writeRecallStoreDelta(
  workspaceDir: string,
  store: ShortTermRecallStore,
  mutatedKeys: ReadonlySet<string>,
): Promise<void> {
  const dirtyKeys = new Set<string>(mutatedKeys);
  for (const [key, entry] of Object.entries(store.entries)) {
    const capped = truncateShortTermSnippet(entry.snippet);
    if (capped !== entry.snippet) {
      entry.snippet = capped;
      dirtyKeys.add(key);
    }
  }
  enforceShortTermRecallStoreRetention(store);
  const snapshot = recallStoreReadSnapshots.get(store);
  if (!snapshot) {
    await writeShortTermStore(workspaceDir, "recall", store);
    return;
  }
  for (const key of snapshot.normalizedKeys) {
    dirtyKeys.add(key);
  }
  const keysToWrite = [...dirtyKeys].filter((key) => Object.hasOwn(store.entries, key));
  const keysToDelete = [...snapshot.persistedKeys].filter(
    (key) => !Object.hasOwn(store.entries, key),
  );
  // Settle entry upserts before deleting evicted rows or updating metadata.
  let completed = 0;
  for (const key of keysToWrite) {
    await writeMemoryCoreWorkspaceEntry({
      namespace: SHORT_TERM_RECALL_NAMESPACE,
      workspaceDir,
      key,
      value: store.entries[key],
    });
    if (++completed % RECALL_DELTA_YIELD_EVERY === 0) {
      await yieldToEventLoop();
    }
  }
  for (const key of keysToDelete) {
    await deleteMemoryCoreWorkspaceEntry({
      namespace: SHORT_TERM_RECALL_NAMESPACE,
      workspaceDir,
      key,
    });
    if (++completed % RECALL_DELTA_YIELD_EVERY === 0) {
      await yieldToEventLoop();
    }
  }
  await writeMemoryCoreWorkspaceEntry({
    namespace: SHORT_TERM_META_NAMESPACE,
    workspaceDir,
    key: "recall",
    value: { updatedAt: store.updatedAt },
  });
  snapshot.persistedKeys = new Set(Object.keys(store.entries));
  snapshot.normalizedKeys.clear();
}
