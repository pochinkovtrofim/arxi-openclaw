import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import {
  captureSqliteDatabaseAdmissions,
  trackSqliteDatabaseAdmissionWorker,
} from "../../infra/sqlite-database-admission.js";
import { createSqliteDatabaseAdmissionRelay } from "../../infra/sqlite-worker-operation-admission.js";
import {
  toDatabaseOptions,
  resolveSqliteTranscriptScope,
} from "./session-accessor.sqlite-scope.js";
import type {
  CompactedContextWorkerInput,
  CompactedContextWorkerResult,
} from "./session-model-context-compacted.test-support.js";

export async function readWorker(
  input: CompactedContextWorkerInput,
  afterRead?: (index: number) => Promise<void>,
  afterNavigationPinned?: () => void,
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
  const navigationPause = afterNavigationPinned
    ? new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    : undefined;
  const register = `import { register } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))}; register();`;
  const worker = new Worker(
    new URL("./session-model-context-compacted.test-support.ts", import.meta.url),
    {
      workerData: { ...input, admissionPort: relay.port, navigationPause: navigationPause?.buffer },
      transferList: [relay.port],
      execArgv: ["--import", `data:text/javascript,${encodeURIComponent(register)}`],
    },
  );
  trackSqliteDatabaseAdmissionWorker(worker);
  const exited = once(worker, "exit");
  exited.catch(() => {});
  try {
    const results: CompactedContextWorkerResult = [];
    for (let index = 0; index < input.requests.length; index++) {
      let [result] = await once(worker, "message");
      if (result === "navigation-pinned") {
        assert(navigationPause && afterNavigationPinned);
        afterNavigationPinned();
        const finished = once(worker, "message");
        Atomics.store(navigationPause, 0, 1);
        Atomics.notify(navigationPause, 0);
        [result] = await finished;
      }
      results.push(result as CompactedContextWorkerResult[number]);
      await afterRead?.(index);
      worker.postMessage(undefined, []);
    }
    await exited;
    return results;
  } finally {
    await worker.terminate();
    await relay.finish();
  }
}
