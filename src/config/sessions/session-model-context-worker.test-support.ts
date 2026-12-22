import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import {
  captureSqliteDatabaseAdmissions,
  trackSqliteDatabaseAdmissionWorker,
} from "../../infra/sqlite-database-admission.js";
import { createSqliteDatabaseAdmissionRelay } from "../../infra/sqlite-worker-operation-admission.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import type {
  CompactedContextWorkerInput,
  CompactedContextWorkerResult,
} from "./session-model-context-compacted.test-support.js";

/** Reads a session through a real worker isolate, whose navigation cache spans the requests. */
export async function readModelContextInWorker(
  input: CompactedContextWorkerInput,
  /** Runs between reads; a returned request is read next by the same worker. */
  afterRead?: (
    index: number,
    result: CompactedContextWorkerResult[number],
  ) => Promise<CompactedContextWorkerInput["requests"][number] | undefined | void>,
): Promise<CompactedContextWorkerResult> {
  const options = toDatabaseOptions(resolveSqliteTranscriptScope(input.scope));
  const record = captureSqliteDatabaseAdmissions().find((entry) => entry.location === options.path);
  assert(record);
  const relay = createSqliteDatabaseAdmissionRelay(() => {});
  relay.bindDatabaseAuthority({
    databasePath: record.location,
    databaseIdentity: { ...record.physicalIdentity, databasePath: record.location },
    assertAccess() {},
    acquireSchema() {
      throw new Error("Read-only fixture must not acquire schema custody");
    },
  });
  const register = `import { register } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))}; register();`;
  const worker = new Worker(
    new URL("./session-model-context-compacted.test-support.ts", import.meta.url),
    {
      workerData: { ...input, admissionPort: relay.port },
      transferList: [relay.port],
      execArgv: ["--import", `data:text/javascript,${encodeURIComponent(register)}`],
    },
  );
  trackSqliteDatabaseAdmissionWorker(worker);
  const exited = once(worker, "exit");
  try {
    const results: CompactedContextWorkerResult = [];
    let remaining = input.requests.length;
    for (let index = 0; remaining > 0; index++) {
      const [message] = await once(worker, "message");
      const result = message as CompactedContextWorkerResult[number];
      results.push(result);
      const next = await afterRead?.(index, result);
      remaining += next ? 0 : -1;
      worker.postMessage(next ?? undefined, []);
    }
    await exited;
    return results;
  } finally {
    await worker.terminate();
    await relay.finish();
  }
}
