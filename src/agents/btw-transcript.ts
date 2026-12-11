/**
 * Reads prior session transcript context for `/btw` side-question handoffs.
 */
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  resolveSessionFilePathCore,
  resolveSessionFilePathOptions,
  type SessionEntry as StoredSessionEntry,
} from "../config/sessions.js";
import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import {
  readSessionEntryInWorker,
  readSessionEntrySummariesInWorker,
} from "../config/sessions/session-entry-read-runtime.js";
import { withSessionTranscriptHydrationCaller } from "../config/sessions/session-transcript-hydration-caller.js";
import {
  scanSessionTranscriptTree,
  type SessionTranscriptTree,
} from "../config/sessions/transcript-tree.js";
import { diagnosticLogger as diag } from "../logging/diagnostic.js";
import { resolvePreferredSessionKeyForSessionIdMatches } from "../sessions/session-id-resolution.js";
import {
  buildSessionContext,
  migrateSessionEntries,
  type FileEntry,
  type SessionEntry as AgentSessionEntry,
} from "./sessions/session-manager.js";
import { parseSystemPromptRouteKey } from "./embedded-agent-runner/session-prompt-state.js";
import type { AnyAgentTool } from "./tools/common.js";

export type BtwPromptPin = {
  provider: string;
  model: string;
  systemPrompt: string;
  tools: Array<Pick<AnyAgentTool, "name" | "description" | "parameters">>;
  boundaryCount?: number;
};

function readBtwPromptPin(entries: readonly AgentSessionEntry[]): BtwPromptPin | undefined {
  const index = entries.findLastIndex(
    (entry) => entry.type === "custom" && entry.customType === "openclaw.system-prompt",
  );
  if (index < 0 || entries.slice(index + 1).some((entry) => entry.type === "model_change")) {
    return undefined;
  }
  const checkpoint = entries[index];
  const data = checkpoint?.type === "custom" ? checkpoint.data : undefined;
  const route = isRecord(data) ? parseSystemPromptRouteKey(data.routeKey) : undefined;
  const historyId =
    entries.findLast((entry) => entry.type === "compaction" || entry.type === "reset")?.id ?? null;
  if (
    !isRecord(data) ||
    typeof data.prefix !== "string" ||
    (typeof data.hash === "string" && data.hash !== sha256Hex(data.prefix)) ||
    !Array.isArray(data.tools) ||
    data.historyId !== historyId ||
    typeof route?.provider !== "string" ||
    !route.provider ||
    typeof route?.model !== "string" ||
    !route.model
  ) {
    return undefined;
  }
  const boundaryCount =
    typeof data.boundaryCount === "number"
      ? data.boundaryCount
      : entries.filter((entry) => entry.type === "compaction" || entry.type === "reset").length;
  return {
    provider: route.provider,
    model: route.model,
    systemPrompt: data.prefix,
    tools: data.tools as BtwPromptPin["tools"],
    boundaryCount,
  };
}

export function normalizeBtwContentBlocks(content: unknown): unknown[] | undefined {
  if (Array.isArray(content)) {
    return content;
  }
  if (content && typeof content === "object") {
    return [content];
  }
  return undefined;
}

/** Resolves the persisted transcript file for a BTW session handoff. */
export function resolveBtwSessionTranscriptPath(params: {
  sessionId: string;
  sessionEntry?: StoredSessionEntry;
  sessionKey?: string;
  storePath?: string;
}): string | undefined {
  try {
    const agentId = params.sessionKey?.split(":")[1];
    const pathOpts = resolveSessionFilePathOptions({
      agentId,
      storePath: params.storePath,
    });
    return resolveSessionFilePathCore(params.sessionId, params.sessionEntry, pathOpts);
  } catch (error) {
    diag.debug(
      `resolveSessionTranscriptPath failed: sessionId=${params.sessionId} err=${String(error)}`,
    );
    return undefined;
  }
}

// Session entries can come from older transcript formats, so id fields are
// narrowed at this boundary before branch reconstruction trusts them.
function readSessionEntryId(entry: AgentSessionEntry): string | undefined {
  const id = (entry as { id?: unknown }).id;
  return typeof id === "string" && id.trim().length > 0 ? id : undefined;
}

// Reconstructs the selected branch from leaf to root. Missing links or cycles
// mean the snapshot cannot be trusted, so callers fall back to a safe branch.
function buildSessionBranchEntries(
  tree: SessionTranscriptTree<AgentSessionEntry>,
  leafId: string | null | undefined,
): AgentSessionEntry[] | undefined {
  if (leafId === null) {
    return [];
  }
  if (!leafId) {
    return undefined;
  }
  const branch: AgentSessionEntry[] = [];
  const seen = new Set<string>();
  let currentId: string | undefined = leafId;
  while (currentId) {
    if (seen.has(currentId)) {
      return undefined;
    }
    seen.add(currentId);
    const node = tree.byId.get(currentId);
    if (!node) {
      return undefined;
    }
    if ((node.entry as { type?: unknown }).type !== "leaf") {
      branch.push(
        node.entry.parentId === node.parentId
          ? node.entry
          : ({ ...node.entry, parentId: node.parentId } as AgentSessionEntry),
      );
    }
    currentId = node.parentId ?? undefined;
  }
  return branch.toReversed();
}

function isTrailingUserMessage(entry: AgentSessionEntry | undefined): boolean {
  return (
    entry?.type === "message" &&
    (entry as { message?: { role?: unknown } }).message?.role === "user"
  );
}

/**
 * Reads prior messages for BTW continuation.
 *
 * When a transcript has fork links, this returns the selected snapshot branch
 * instead of the full file so a resumed agent does not inherit sibling-branch
 * messages.
 */
export async function readBtwTranscriptContext(params: {
  agentId?: string;
  sessionFile: string;
  sessionId: string;
  sessionKey?: string;
  storePath?: string;
  snapshotLeafId?: string | null;
}): Promise<{ messages: unknown[]; promptPin?: BtwPromptPin }> {
  try {
    const marker = parseSqliteSessionFileMarker(params.sessionFile);
    const completeTarget = Boolean(
      params.agentId?.trim() &&
      params.sessionId.trim() &&
      params.sessionKey?.trim() &&
      params.storePath?.trim(),
    );
    const agentId = completeTarget ? params.agentId : (params.agentId ?? marker?.agentId);
    const sessionId = completeTarget ? params.sessionId : (marker?.sessionId ?? params.sessionId);
    const storePath = completeTarget ? params.storePath : (params.storePath ?? marker?.storePath);
    const markerMatches =
      marker && !completeTarget
        ? (
            await readSessionEntrySummariesInWorker({
              agentId: marker.agentId,
              storePath: marker.storePath,
            })
          ).filter(({ entry }) => entry.sessionId === marker.sessionId)
        : [];
    const suppliedEntry =
      marker && params.sessionKey && !completeTarget
        ? await readSessionEntryInWorker({
            agentId: marker.agentId,
            sessionKey: params.sessionKey,
            storePath: marker.storePath,
          })
        : undefined;
    if (
      marker &&
      !completeTarget &&
      params.sessionKey &&
      ((suppliedEntry && suppliedEntry.sessionId !== marker.sessionId) ||
        (!suppliedEntry && markerMatches.length > 0))
    ) {
      return { messages: [] };
    }
    const sessionKey = completeTarget
      ? params.sessionKey
      : marker
        ? suppliedEntry?.sessionId === marker.sessionId
          ? params.sessionKey
          : (resolvePreferredSessionKeyForSessionIdMatches(
              markerMatches.map(({ sessionKey: mappedKey, entry }) => [mappedKey, entry]),
              marker.sessionId,
            ) ?? (markerMatches.length === 0 ? params.sessionKey : undefined))
        : params.sessionKey;
    if (!sessionKey || !storePath) {
      return { messages: [] };
    }
    const entries = (await withSessionTranscriptHydrationCaller("btw", () =>
      loadTranscriptEvents({
        agentId,
        sessionId,
        sessionKey,
        storePath,
      }),
    )) as FileEntry[];
    migrateSessionEntries(entries);
    const sessionEntries = entries.filter(
      (entry): entry is AgentSessionEntry => entry.type !== "session",
    );
    const tree = scanSessionTranscriptTree(sessionEntries);
    if (!tree.hasLeafUpdate) {
      return {
        messages: buildSessionContext(sessionEntries).messages,
        promptPin: readBtwPromptPin(sessionEntries),
      };
    }

    const hasSnapshotLeaf = params.snapshotLeafId !== undefined;
    let branchEntries = hasSnapshotLeaf
      ? buildSessionBranchEntries(tree, params.snapshotLeafId)
      : undefined;
    if (hasSnapshotLeaf && branchEntries === undefined) {
      diag.debug(
        `btw snapshot leaf unavailable: sessionId=${sessionId} leaf=${params.snapshotLeafId}`,
      );
    }
    branchEntries ??= buildSessionBranchEntries(tree, tree.leafId);
    if (!hasSnapshotLeaf && isTrailingUserMessage(branchEntries?.at(-1))) {
      // Auto-selecting the newest branch must not include the current user turn
      // that triggered BTW handoff; the subagent should continue from its parent.
      const trailingId = readSessionEntryId(branchEntries!.at(-1)!);
      const parentId = trailingId ? tree.byId.get(trailingId)?.parentId : null;
      branchEntries = parentId ? (buildSessionBranchEntries(tree, parentId) ?? []) : [];
    }
    const resolvedEntries = branchEntries ?? sessionEntries;
    return {
      messages: buildSessionContext(resolvedEntries).messages,
      promptPin: readBtwPromptPin(resolvedEntries),
    };
  } catch {
    // Transcript context is optional; the caller uses the live prompt or reports no active context.
    return { messages: [] };
  }
}

export async function readBtwTranscriptMessages(
  params: Parameters<typeof readBtwTranscriptContext>[0],
): Promise<unknown[]> {
  return (await readBtwTranscriptContext(params)).messages;
}
