import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { FileLogIORequest, FileLogIOResults } from "./logger-file-io.js";

type FileLogWorkerState = {
  pool?: WorkerTaskPool<FileLogIORequest, FileLogIOResults[keyof FileLogIOResults]>;
  flush?: () => Promise<void>;
  retainForRestartCount: number;
  pendingClose: boolean;
};

function resolveFileLogWorkerState(): FileLogWorkerState {
  return resolveGlobalSingleton<FileLogWorkerState>(
    Symbol.for("openclaw.fileLogWorker"),
    () => ({ retainForRestartCount: 0, pendingClose: false }),
    async (owned) => {
      await owned.flush?.();
      if (owned.retainForRestartCount > 0) {
        owned.pendingClose = true;
        return;
      }
      owned.pendingClose = false;
      await owned.pool?.close();
      owned.pool = undefined;
    },
  );
}

/** Keep the file-log worker pool warm across in-process restarts while still flushing on reset. */
export function retainFileLogWorkerForRestart(): () => Promise<void> {
  const state = resolveFileLogWorkerState();
  state.retainForRestartCount += 1;
  let released = false;
  return async () => {
    if (released) {
      return;
    }
    released = true;
    state.retainForRestartCount = Math.max(0, state.retainForRestartCount - 1);
    if (state.retainForRestartCount === 0 && state.pendingClose) {
      state.pendingClose = false;
      await state.flush?.();
      await state.pool?.close();
      state.pool = undefined;
    }
  };
}

export async function runFileLogIOInWorker<Request extends FileLogIORequest>(
  request: Request,
  flush: () => Promise<void>,
): Promise<FileLogIOResults[Request["type"]]> {
  const state = resolveFileLogWorkerState();
  state.flush = flush;
  state.pendingClose = false;
  const pool = (state.pool ??= new WorkerTaskPool<
    FileLogIORequest,
    FileLogIOResults[keyof FileLogIOResults]
  >({
    workerUrl: resolveRuntimeProcessEntrypointUrl("fileLog"),
    workerClass: "writer",
  }));
  const result = await pool.run(request, {
    inputBytes:
      Buffer.byteLength(request.file) +
      (request.type === "append" ? Buffer.byteLength(request.payload) : 0),
  });
  // SAFETY: The registered logging worker executes the same discriminated filesystem unit.
  return result as FileLogIOResults[Request["type"]];
}
