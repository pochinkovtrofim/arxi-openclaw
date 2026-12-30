import fs from "node:fs/promises";
import { hasErrnoCode } from "../../infra/errno.js";
import { isSessionRunActive } from "../../sessions/session-controller.queries.js";
import type {
  AgentDatabaseExecutionScope,
  OpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution-contract.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import { invalidateTrajectoryRuntimeWindowFacts } from "../../trajectory/runtime-window-facts.js";
import { publishSessionStateArchives } from "./session-accessor.sqlite-archive-store.js";
import {
  resolveSqliteTranscriptArchiveDirectory,
  resolveSqliteTranscriptReadScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { runWithoutSessionColdArchival } from "./session-cold-storage.js";
import {
  eraseArchiveContent,
  eraseSessionEventContent,
  type SessionContentErasure,
} from "./session-event-erasure.js";
import { withPreparedTranscriptCorrection } from "./session-transcript-correction.js";
import { createSessionWorkerExecutionSource } from "./session-worker-execution-source.js";

export type SessionContentErasureResult = {
  erasedResults: number;
  erasedTexts: number;
  archives: number;
  /** Sessions left untouched because a run was writing them; call again later. */
  busySessions: number;
};

/** A transcript is the only pointer to its spill files, so they go before it changes. */
async function removeSpillFiles(files: readonly string[]): Promise<void> {
  for (const file of files) {
    await fs.unlink(file).catch((error: unknown) => {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
    });
  }
}

/**
 * Erases recorded tool results and prompt text from every transcript of one agent: live windows,
 * cold storage, deleted and reset archives, and the runtime trajectories that copy them.
 * Safe to repeat: a pass that stopped halfway is finished by the next one.
 */
export async function eraseSessionContent(
  scope: { agentId: string; env?: NodeJS.ProcessEnv; storePath?: string },
  erasure: SessionContentErasure,
  signal?: AbortSignal,
  /** Starts the native conversation of a changed session anew: the harness holds its own copy. */
  forgetNative?: (session: {
    agentId: string;
    sessionId: string;
    sessionKey: string;
  }) => Promise<void>,
): Promise<SessionContentErasureResult> {
  const resolved = resolveSqliteTranscriptReadScope({ ...scope, sessionId: "" });
  const options = toDatabaseOptions(resolved);
  const archiveDirectory = resolveSqliteTranscriptArchiveDirectory(resolved);
  const source = createSessionWorkerExecutionSource(
    () => signal?.throwIfAborted(),
    "Session content erasure stopped",
  );
  const run = async <T>(
    operation: (
      worker: AgentDatabaseExecutionScope,
      execution: OpenClawAgentDatabaseExecution,
    ) => Promise<T>,
  ): Promise<T | undefined> => {
    const execution = await captureOpenClawAgentDatabaseExecutionAsync(options);
    try {
      return await runOpenClawAgentWorkerWrite(
        options,
        () => execution.runExisting(source, (worker) => operation(worker, execution)),
        undefined,
        signal,
        "background",
      );
    } finally {
      await execution.release();
    }
  };
  const result: SessionContentErasureResult = {
    erasedResults: 0,
    erasedTexts: 0,
    archives: 0,
    busySessions: 0,
  };
  const targets = await run((worker) =>
    worker.execute({ type: "session.contentErasure.list", input: undefined }),
  );
  if (!targets) {
    return result;
  }
  const touched = new Set<string>();
  for (const { sessionId, sessionKey } of targets.sessions) {
    signal?.throwIfAborted();
    if (isSessionRunActive(sessionId)) {
      result.busySessions += 1;
      continue;
    }
    const native = { agentId: scope.agentId, sessionId, sessionKey };
    let changed = false;
    const correct = (write: boolean) =>
      withPreparedTranscriptCorrection({ ...scope, sessionId, sessionKey }, async (transcript) => {
        const events = await transcript.readEvents();
        const erased = eraseSessionEventContent(events, erasure);
        if (erased.touched) {
          touched.add(sessionId);
        }
        if (erased.erasedResults + erased.erasedTexts === 0) {
          return;
        }
        changed = true;
        if (!write) {
          return;
        }
        await removeSpillFiles(erased.spillPaths);
        await transcript.replaceEvents(erased.events);
        result.erasedResults += erased.erasedResults;
        result.erasedTexts += erased.erasedTexts;
      });
    await correct(false);
    // Also when a former pass has already rewritten the transcript: it may have stopped before this.
    if (touched.has(sessionId)) {
      await forgetNative?.(native);
    }
    if (changed) {
      await correct(true);
      // Once more: a turn that began meanwhile was built from the old transcript.
      await forgetNative?.(native);
    }
  }
  await runWithoutSessionColdArchival(options, () =>
    run((worker) =>
      worker.execute({ type: "session.contentErasure.removeColdFiles", input: undefined }),
    ),
  );
  for (const target of targets.archives) {
    signal?.throwIfAborted();
    const content = await run((worker) =>
      worker.execute({ type: "session.contentErasure.readArchive", input: target }),
    );
    if (typeof content !== "string") {
      continue;
    }
    const next = eraseArchiveContent(content, erasure);
    if (next.content === content) {
      continue;
    }
    await removeSpillFiles(next.spillPaths);
    await run((worker) =>
      worker.execute({
        type: "session.contentErasure.replaceArchive",
        input: { target, content: next.content, archiveDirectory },
      }),
    );
    result.archives += 1;
  }
  await publishSessionStateArchives(resolved, []);
  const before = Math.min(erasure.before ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  for (const sessionId of touched) {
    await run(async (worker, execution) => {
      if (execution.fileIdentity) {
        invalidateTrajectoryRuntimeWindowFacts(execution.fileIdentity);
      }
      return worker.execute({
        type: "session.contentErasure.deleteTrajectories",
        input: { sessionId, before },
      });
    });
  }
  return result;
}
