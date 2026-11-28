import type { WorkerOperationContext } from "../state/worker-operation-registry.js";
import {
  readTaskFlowRecord,
  readTaskFlowRegistrySnapshot,
} from "./task-flow-registry.store.kernel.js";

/** Shared-state worker reads of the flow registry; the host consumes them without a write lock. */
export const taskFlowRegistryOperations = {
  "flows.snapshot": (_input: undefined, context: WorkerOperationContext) =>
    readTaskFlowRegistrySnapshot(context.open().db),
  "flows.current": (input: { flowId: string }, context: WorkerOperationContext) =>
    readTaskFlowRecord(context.open().db, input.flowId),
};
