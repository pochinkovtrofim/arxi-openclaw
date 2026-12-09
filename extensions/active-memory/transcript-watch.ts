import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/retry-runtime";
import { rethrowIncognitoSessionError } from "openclaw/plugin-sdk/session-store-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  readMemoryResultFromSessionRecord,
  streamActiveMemoryTranscriptRecords,
} from "./transcript.js";
import {
  TERMINAL_MEMORY_SEARCH_POLL_INTERVAL_MS,
  type ActiveMemorySearchDebug,
  type ActiveMemoryTranscriptSource,
  type TerminalMemorySearchResult,
  type TerminalMemorySearchWatch,
} from "./types.js";

export async function readMergedActiveMemoryTranscriptState(params: {
  sources: readonly ActiveMemoryTranscriptSource[];
  toolsAllow: readonly string[];
}): Promise<{
  searchDebug?: ActiveMemorySearchDebug;
  hasUsableMemoryResult: boolean;
  hasUnavailableMemorySearchResult: boolean;
}> {
  let searchDebug: ActiveMemorySearchDebug | undefined;
  let hasUsableMemoryResult = false;
  let hasUnavailableMemorySearchResult = false;
  for (const source of params.sources) {
    await streamActiveMemoryTranscriptRecords({
      source,
      onRecord: (record) => {
        const result = readMemoryResultFromSessionRecord(record, params.toolsAllow);
        searchDebug = result.searchDebug ?? searchDebug;
        hasUnavailableMemorySearchResult ||= result.hasUnavailableMemorySearchResult;
        hasUsableMemoryResult ||= result.hasUsableMemoryResult;
      },
    });
  }
  return { searchDebug, hasUsableMemoryResult, hasUnavailableMemorySearchResult };
}

type TerminalMemorySearchSourceState = {
  cursor?: string;
  unavailablePathNames: Set<string>;
  hasUsableMemoryResult: boolean;
  searchDebug?: ActiveMemorySearchDebug;
};

function buildTranscriptSourceKey(source: ActiveMemoryTranscriptSource): string {
  return JSON.stringify([
    source.agentId ?? "",
    source.sessionId,
    source.sessionKey,
    source.storePath ?? "",
    source.threadId ?? "",
  ]);
}

function createTerminalMemorySearchSourceState(): TerminalMemorySearchSourceState {
  return {
    unavailablePathNames: new Set<string>(),
    hasUsableMemoryResult: false,
  };
}

function resetTerminalMemorySearchSourceState(
  state: TerminalMemorySearchSourceState,
  cursor?: string,
): void {
  state.cursor = cursor;
  state.unavailablePathNames.clear();
  state.hasUsableMemoryResult = false;
  state.searchDebug = undefined;
}

async function advanceTerminalMemorySearchSourceState(params: {
  source: ActiveMemoryTranscriptSource;
  state: TerminalMemorySearchSourceState;
  toolsAllow: readonly string[];
  recallPathNames: ReadonlySet<string>;
  signal: AbortSignal;
}): Promise<TerminalMemorySearchResult | undefined> {
  let retriedReset = false;
  while (!params.signal.aborted) {
    const previousCursor = params.state.cursor;
    const outcome = await streamActiveMemoryTranscriptRecords({
      source: params.source,
      cursor: previousCursor,
      onRecord: (record) => {
        const result = readMemoryResultFromSessionRecord(record, params.toolsAllow);
        params.state.hasUsableMemoryResult ||= result.hasUsableMemoryResult;
        params.state.searchDebug = result.searchDebug ?? params.state.searchDebug;
        const toolName = result.toolName;
        if (!toolName || !params.recallPathNames.has(toolName)) {
          return false;
        }
        if (result.terminalUnavailable) {
          params.state.unavailablePathNames.add(toolName);
        } else {
          params.state.unavailablePathNames.delete(toolName);
        }
        return false;
      },
    });
    if (params.signal.aborted) {
      return undefined;
    }
    if (outcome.kind === "reset") {
      resetTerminalMemorySearchSourceState(params.state, outcome.cursor);
      if (retriedReset) {
        return undefined;
      }
      retriedReset = true;
      continue;
    }
    if (outcome.kind !== "page") {
      return undefined;
    }
    if (!outcome.stoppedEarly && outcome.cursor !== undefined) {
      params.state.cursor = outcome.cursor;
    }
    const shouldDrainNextPage =
      outcome.hasMore &&
      !outcome.stoppedEarly &&
      outcome.requiredBytes === undefined &&
      outcome.eventCount > 0 &&
      outcome.cursor !== undefined &&
      outcome.cursor !== previousCursor;
    if (!shouldDrainNextPage) {
      break;
    }
  }
  if (params.signal.aborted) {
    return undefined;
  }
  if (params.state.unavailablePathNames.size !== params.recallPathNames.size) {
    return undefined;
  }
  return {
    status: "unavailable",
    hasUsableMemoryResult: params.state.hasUsableMemoryResult,
    searchDebug: params.state.searchDebug,
  };
}

async function pollTerminalMemorySearchResultFromSources(params: {
  sources: readonly ActiveMemoryTranscriptSource[];
  sourceStates: Map<string, TerminalMemorySearchSourceState>;
  toolsAllow: readonly string[];
  recallPathNames: ReadonlySet<string>;
  signal: AbortSignal;
}): Promise<TerminalMemorySearchResult | undefined> {
  const activeSourceKeys = new Set<string>();
  for (const source of params.sources) {
    activeSourceKeys.add(buildTranscriptSourceKey(source));
  }
  for (const key of params.sourceStates.keys()) {
    if (!activeSourceKeys.has(key)) {
      params.sourceStates.delete(key);
    }
  }
  for (const source of params.sources) {
    if (params.signal.aborted) {
      return undefined;
    }
    const key = buildTranscriptSourceKey(source);
    let state = params.sourceStates.get(key);
    if (!state) {
      state = createTerminalMemorySearchSourceState();
      params.sourceStates.set(key, state);
    }
    const result = await advanceTerminalMemorySearchSourceState({
      source,
      state,
      toolsAllow: params.toolsAllow,
      recallPathNames: params.recallPathNames,
      signal: params.signal,
    });
    if (result) {
      return result;
    }
  }
  return undefined;
}

export function watchTerminalMemorySearchResult(params: {
  getTranscriptSources: () => readonly ActiveMemoryTranscriptSource[];
  abortSignal: AbortSignal;
  toolsAllow: readonly string[];
}): TerminalMemorySearchWatch {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, params.abortSignal]);
  const {
    promise,
    resolve: resolveWatch,
    reject: rejectWatch,
  } = createDeferred<TerminalMemorySearchResult>();
  const stop = () => controller.abort();
  // memory_get consumes a path discovered by another tool; it is not an
  // independent fallback that should delay terminal unavailability.
  const recallPathNames = new Set(
    params.toolsAllow
      .map((toolName) => normalizeLowercaseStringOrEmpty(toolName))
      .filter((toolName) => toolName && toolName !== "memory_get"),
  );
  if (recallPathNames.size === 0) {
    return {
      promise,
      stop,
    };
  }
  const sourceStates = new Map<string, TerminalMemorySearchSourceState>();
  const poll = async () => {
    while (!signal.aborted) {
      try {
        const result = await pollTerminalMemorySearchResultFromSources({
          sources: params.getTranscriptSources(),
          sourceStates,
          toolsAllow: params.toolsAllow,
          recallPathNames,
          signal,
        });
        // Execution can settle while this transcript read is still in flight.
        if (signal.aborted) {
          return;
        }
        if (result) {
          stop();
          resolveWatch(result);
          return;
        }
      } catch (error) {
        rethrowIncognitoSessionError(error);
        // Transcript polling is opportunistic; normal timeout handling remains authoritative.
      }
      await sleepWithAbort(TERMINAL_MEMORY_SEARCH_POLL_INTERVAL_MS, signal, { ref: false }).catch(
        () => undefined,
      );
    }
  };
  void poll().catch(rejectWatch);
  return {
    promise,
    stop,
  };
}
