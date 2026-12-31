import { availableParallelism } from "node:os";
import { isMainThread } from "node:worker_threads";
import { createWorkerComputeCapacity } from "@openclaw/worker-runtime";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { emitInternalDiagnosticEvent } from "./diagnostic-events.js";

type WorkerComputePermit = NonNullable<
  ReturnType<ReturnType<typeof createWorkerComputeCapacity>["acquire"]>
>;

export type WorkerComputeSlotLease = {
  parentPermitCount: number;
  granted: number;
  release: () => Promise<void>;
};

type WorkerComputeSlotAcquirer = (requested: number) => Promise<WorkerComputeSlotLease | undefined>;

const slotAcquirers = resolveGlobalSingleton(
  Symbol.for("openclaw.workerComputeSlotAcquirers"),
  () => new Set<WorkerComputeSlotAcquirer>(),
);

export function registerWorkerComputeSlotAcquirer(acquirer: WorkerComputeSlotAcquirer): void {
  slotAcquirers.add(acquirer);
}

export async function acquireWorkerComputeSlots(
  desiredWorkers: number,
): Promise<WorkerComputeSlotLease> {
  if (desiredWorkers <= 0) {
    return { parentPermitCount: 0, granted: 0, release: async () => {} };
  }
  for (const acquire of slotAcquirers) {
    const lease = await acquire(desiredWorkers);
    if (lease) {
      return lease;
    }
  }
  if (isMainThread) {
    const grant = tryAcquireWorkerComputePermits(desiredWorkers);
    return {
      parentPermitCount: 0,
      granted: grant.count,
      async release() {
        grant.release();
      },
    };
  }
  return { parentPermitCount: 0, granted: 0, release: async () => {} };
}

export {
  DEFAULT_WORKER_PENDING_TASKS,
  DEFAULT_WORKER_PENDING_BYTES,
  workerComputeLane,
  type WorkerComputeClass,
  type WorkerComputeLane,
  type WorkerComputePermit,
} from "@openclaw/worker-runtime";

/** Hosts at or below this parallelism keep one permit that only interactive pools may occupy. */
const INTERACTIVE_WORKER_COMPUTE_RESERVE_MAX_PARALLELISM = 2;

/** All runtime chunks share the same host-owned computation budget. */
export function getWorkerComputeCapacity() {
  return resolveGlobalSingleton(Symbol.for("openclaw.workerComputeCapacity"), () =>
    createHostWorkerComputeCapacity(availableParallelism()),
  );
}

/**
 * Batch work leaves one core to the event loop. On small hosts that leaves a single permit,
 * so interactive work gets one reserved permit on top (2 workers on 2 cores); larger hosts
 * keep their limit and only reorder admission.
 */
export function createHostWorkerComputeCapacity(parallelism: number) {
  const limit = Math.max(1, parallelism - 1);
  return createWorkerComputeCapacity(limit, {
    interactiveLimit:
      limit + Number(parallelism <= INTERACTIVE_WORKER_COMPUTE_RESERVE_MAX_PARALLELISM),
    onDequeue: (event) => emitInternalDiagnosticEvent({ type: "queue.lane.dequeue", ...event }),
  });
}

export function tryAcquireWorkerComputePermits(requested: number): {
  count: number;
  release: () => void;
} {
  const limit = Math.max(0, Math.floor(requested));
  const capacity = getWorkerComputeCapacity();
  const permits: WorkerComputePermit[] = [];
  const noopResume = () => {};
  for (let index = 0; index < limit; index++) {
    const snapshot = capacity.getSnapshot();
    if (snapshot.active >= snapshot.limit || snapshot.waitingPools > 0) {
      break;
    }
    const permit = capacity.acquire(noopResume, () => false);
    if (!permit) {
      capacity.remove(noopResume);
      break;
    }
    permits.push(permit);
  }
  let released = false;
  return {
    count: permits.length,
    release() {
      if (released) {
        return;
      }
      released = true;
      for (const permit of permits) {
        capacity.release(permit);
      }
    },
  };
}
