import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isAgentDeletionBlocked } from "../../agents/agent-lifecycle-registry.js";
import { requestSessionEntryCurrentAdmission } from "../../config/sessions/session-entry-current-admission.worker.js";
import { operatorApprovalPublication } from "../../gateway/operator-approval-store.publication.js";
import { consumeOperatorApprovalAllowOnceInDatabase } from "../../gateway/operator-approval-store.transitions.worker.js";
import { snapshotFromExecApprovalsDatabase } from "../../infra/exec-approvals-sqlite.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { assertTransactionUsable } from "../../infra/sqlite-transaction.js";
import { deferSqliteWorkerCommitReceipt } from "../../infra/sqlite-worker-operation-admission.js";
import { getSqliteWorkerStateContext } from "../../infra/sqlite-worker-state-context.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { CronAgentDeletionBlockedError } from "../agent-availability.js";
import { captureCronJobConfigRevision, resolveCronJobConfigRevision } from "../config-revision.js";
import { cronSchedulingInputsEqual } from "../schedule-identity.js";
import { isRecurringTimeSchedule } from "../service/jobs-scheduling.js";
import { findCronRunRecoveryInDatabase } from "../service/run-history-recovery.js";
import { cronStreamExecApprovalBinding } from "../stream-exec-authority.js";
import type { CronStoredJob, CronStoreFile } from "../types.js";
import { planCronJobMutation } from "./job-mutations.js";
import type { CronJobMutation, CronJobMutationPlan } from "./job-mutations.types.js";
import { restoreLegacyTimedEnds } from "./legacy-one-shot-receipts.worker.js";
import { readCronJobIdsByDeclarationKey, updateCronRuntimeRow } from "./row-codec.js";
import { recordSkippedCronRequestInDatabase } from "./run-history.kernel.js";
import {
  findActiveCronRunReceiptInDatabase,
  finishCronRunReceiptInDatabase,
} from "./run-receipt-store.js";
import { retireCronRunTriggerStateInDatabase } from "./run-receipt-trigger-state.js";
import { prepareCronRunReceiptWriteSchema } from "./run-receipt-write-admission.js";
import type {
  CronStreamMutationAdmissionFacts,
  CronRuntimeWorkerOperations,
} from "./runtime-worker.types.js";
import { CronJobsStoreChangedError } from "./save-error.js";
import { loadCronStoreForChanges, saveTargetedCronStoreChangesInDatabase } from "./save.kernel.js";
import type { PreparedCronStoreChanges } from "./save.types.js";
import {
  getCronSchedulerSnapshot,
  installCronSchedulerSnapshot,
} from "./scheduler-config.worker.js";
import { projectCronJobStateThroughStorageCodec } from "./state-codec.js";
import type { CronAdmittedStoreTransactionHooks } from "./transaction-hooks.types.js";

type MutationInput = CronRuntimeWorkerOperations["cron.mutateJobs"]["input"];

function retireCronMutationTriggerState(
  db: EngineConnection,
  storeKey: string,
  jobId: string,
  job: CronStoredJob | undefined,
): void {
  const active = findActiveCronRunReceiptInDatabase({ database: db, storePath: storeKey, jobId });
  if (active) {
    retireCronRunTriggerStateInDatabase({ database: db, handle: active });
    return;
  }
  const startedAtMs = job?.state.runningAtMs;
  if (!job || startedAtMs === undefined) {
    return;
  }
  // Legacy running markers have no receipt association; history retains that identity.
  const receiptId =
    job.state.runningReceiptId ??
    findCronRunRecoveryInDatabase({ database: db, jobId, storeKey, startedAt: startedAtMs })
      .receiptId;
  if (receiptId) {
    retireCronRunTriggerStateInDatabase({
      database: db,
      handle: { receiptId, storeKey, jobId, startedAtMs },
    });
  }
}

function applyCronReceiptMutation(
  db: EngineConnection,
  input: MutationInput,
  changes: PreparedCronStoreChanges,
): void {
  const mutation = input.receiptMutation;
  if (!mutation) {
    return;
  }
  if (mutation.scheduleChanged) {
    const nextJob = changes.nextById.get(mutation.jobId);
    if (!nextJob) {
      throw new Error("Cron schedule mutation has no target job");
    }
    const current = changes.previousById.get(mutation.jobId);
    if (current?.state.runningAtMs !== undefined) {
      // Each committed edit must remain distinct when a passive editor observed an older run.
      nextJob.state.runningScheduleChangeId = randomUUID();
    } else if (!isRecurringTimeSchedule(nextJob.schedule)) {
      delete nextJob.state.runningScheduleChangeId;
    }
  }
  if (mutation.triggerStateChanged) {
    retireCronMutationTriggerState(
      db,
      input.storeKey,
      mutation.jobId,
      changes.previousById.get(mutation.jobId),
    );
  }
}

function resolveMutationTargetJobIds(
  db: EngineConnection,
  input: MutationInput,
): ReadonlySet<string> | undefined {
  const mutation = input.jobMutation;
  if (mutation.kind === "add" && mutation.options.pluginCommand !== undefined) {
    // Plugin command schedules enforce MAX_ACTIVE_PLUGIN_COMMAND_SCHEDULES_PER_PARENT across peer rows.
    return undefined;
  }
  const jobIds = new Set<string>();
  if (input.expectedJob?.id !== undefined) {
    jobIds.add(input.expectedJob.id);
  }
  if (input.preconditionJob?.id !== undefined) {
    jobIds.add(input.preconditionJob.id);
  }
  if (input.receiptMutation?.jobId !== undefined) {
    jobIds.add(input.receiptMutation.jobId);
  }
  if (mutation.kind === "update") {
    jobIds.add(mutation.id);
  } else if (mutation.kind === "remove") {
    for (const id of mutation.ids) {
      jobIds.add(id);
    }
  } else {
    if (typeof mutation.input.id === "string") {
      jobIds.add(mutation.input.id);
      const normalizedId = normalizeOptionalString(mutation.input.id);
      if (normalizedId) {
        jobIds.add(normalizedId);
      }
    }
    const declarationKey = normalizeOptionalString(mutation.input.declarationKey);
    if (declarationKey) {
      for (const id of readCronJobIdsByDeclarationKey(db, input.storeKey, declarationKey)) {
        jobIds.add(id);
      }
    }
  }
  return jobIds;
}

function buildTargetedCronStoreChanges(
  previous: CronStoreFile,
  plan: CronJobMutationPlan,
  mutation: CronJobMutation,
): PreparedCronStoreChanges {
  const previousById = new Map(previous.jobs.map((job) => [job.id, job] as const));
  const nextById = new Map<string, CronStoredJob>();
  const changedIds = new Set<string>();
  if (mutation.kind === "remove") {
    for (const id of mutation.ids) {
      if (previousById.has(id)) {
        changedIds.add(id);
      }
    }
  } else if (plan.job) {
    const targetJob = plan.job;
    nextById.set(targetJob.id, targetJob);
    const before = previousById.get(targetJob.id);
    if (mutation.kind === "add") {
      if (
        plan.created === true ||
        (plan.updated === true && !isDeepStrictEqual(before, targetJob))
      ) {
        changedIds.add(targetJob.id);
      }
    } else if (!isDeepStrictEqual(before, targetJob)) {
      changedIds.add(targetJob.id);
    }
  }
  return { previousById, nextById, changedIds };
}

function cancelChangedQueuedRuns(
  db: EngineConnection,
  input: MutationInput,
  changes: PreparedCronStoreChanges,
  upsertedById: ReadonlyMap<string, CronStoredJob>,
  receiptSchema: ReturnType<typeof prepareCronRunReceiptWriteSchema>,
): void {
  for (const jobId of changes.changedIds) {
    const previous = changes.previousById.get(jobId);
    if (!previous || previous.state.queuedAtMs === undefined) {
      continue;
    }
    const current = upsertedById.get(jobId);
    // Re-arming an already consumed exit watch leaves its accepted event intact.
    const rearmedExit =
      current &&
      previous.schedule.kind === "on-exit" &&
      !previous.enabled &&
      current.enabled &&
      cronSchedulingInputsEqual({ ...previous, enabled: true }, current);
    if (current && (cronSchedulingInputsEqual(previous, current) || rearmedExit)) {
      continue;
    }
    const receipt = findActiveCronRunReceiptInDatabase({
      database: db,
      storePath: input.storeKey,
      jobId: previous.id,
    });
    const error = current
      ? "cron: queued job schedule changed or was disabled"
      : "cron: queued job was removed";
    if (receipt && receipt.startedAtMs === previous.state.queuedAtMs) {
      finishCronRunReceiptInDatabase({
        database: db,
        receiptSchema,
        handle: receipt,
        pendingReceiptId:
          current?.state.runningAtMs === undefined
            ? receipt.receiptId
            : current.state.runningReceiptId,
        status: "skipped",
        finishedAtMs: input.snapshot.nowMs,
        error,
      });
      recordSkippedCronRequestInDatabase(db, {
        storeKey: input.storeKey,
        jobId: receipt.jobId,
        receiptId: receipt.receiptId,
        agentId: receipt.agentId,
        startedAt: receipt.startedAtMs,
        endedAt: input.snapshot.nowMs,
        error,
        nextRunAtMs: current?.state.nextRunAtMs,
      });
    }
    if (current?.state.queuedAtMs === previous.state.queuedAtMs) {
      delete current.state.queuedAtMs;
      updateCronRuntimeRow(db, input.storeKey, current);
    }
  }
}

export function mutateCronJobsInWorker(
  database: OpenClawStateDatabase,
  input: MutationInput,
): CronRuntimeWorkerOperations["cron.mutateJobs"]["output"] {
  const scheduler = input.snapshot.scheduler
    ? installCronSchedulerSnapshot(input.storeKey, input.snapshot.scheduler, database.path)
    : getCronSchedulerSnapshot(input.storeKey, database.path);
  const mutationSnapshot = { ...scheduler?.config, nowMs: input.snapshot.nowMs };
  // Runtime postimages retain cleared fields as undefined; compare their persisted
  // state without normalizing the observed definition or private authority.
  const preconditionJob = input.preconditionJob
    ? {
        ...input.preconditionJob,
        state: projectCronJobStateThroughStorageCodec(input.preconditionJob.state),
      }
    : undefined;
  let transactionRefusal: CronJobsStoreChangedError | undefined;
  try {
    return runOpenClawStateWriteTransaction(
      ({ db }) => {
        try {
          const receiptSchema = prepareCronRunReceiptWriteSchema(db);
          const targetJobIds = resolveMutationTargetJobIds(db, input);
          const inventory = loadCronStoreForChanges(db, input.storeKey, targetJobIds);
          const previous = inventory.store;
          if (input.agentId !== undefined && isAgentDeletionBlocked(input.agentId, {}, db)) {
            throw new CronAgentDeletionBlockedError(input.agentId);
          }
          const expected = input.expectedJob;
          const expectedCurrent = expected
            ? previous.jobs.find((job) => job.id === expected.id)
            : undefined;
          if (
            expected &&
            (!expectedCurrent ||
              resolveCronJobConfigRevision(expectedCurrent) !== expected.configRevision)
          ) {
            throw new CronJobsStoreChangedError(input.storeKey);
          }
          // Compare persisted state without rerunning the host precondition.
          // Cloning matches its wire representation: authority payloads use null prototypes.
          if (preconditionJob) {
            const current = previous.jobs.find((job) => job.id === preconditionJob.id);
            if (
              !current ||
              !isDeepStrictEqual(
                {
                  ...structuredClone(current),
                  state: projectCronJobStateThroughStorageCodec(current.state),
                },
                preconditionJob,
              )
            ) {
              throw new CronJobsStoreChangedError(input.storeKey);
            }
          }
          // Before startup recovery, an edit or a declaration upsert can replace the evidence for this job.
          const recoveredEnd =
            expectedCurrent !== undefined &&
            input.jobMutation.kind !== "remove" &&
            restoreLegacyTimedEnds(db, input.storeKey, [expectedCurrent]);
          const plan = planCronJobMutation(previous, input.jobMutation, mutationSnapshot);
          const streamSecurity = input.streamSecurity;
          const unchangedDeclaration =
            input.jobMutation.kind === "add" && plan.created === false && plan.updated === false;
          const streamFacts: CronStreamMutationAdmissionFacts | undefined =
            streamSecurity && plan.job
              ? {
                  mutation: {
                    method: streamSecurity.method,
                    job: plan.job,
                    previousJob: previous.jobs.find((job) => job.id === plan.job?.id),
                  },
                  unchangedDeclaration,
                  ...(streamSecurity.checkExecPolicy && !unchangedDeclaration
                    ? {
                        execApprovals: snapshotFromExecApprovalsDatabase(
                          db,
                          getSqliteWorkerStateContext().environment,
                        ).file,
                      }
                    : {}),
                }
              : undefined;
          if (streamSecurity) {
            if (!streamFacts) {
              throw new Error("Stream mutation has no planned job");
            }
            requestSessionEntryCurrentAdmission(streamSecurity.sessionEntryCurrentSource, {
              stage: "transaction",
              facts: streamFacts,
            });
          }
          const changes = buildTargetedCronStoreChanges(previous, plan, input.jobMutation);
          const hooks: CronAdmittedStoreTransactionHooks = {
            receiptSchema,
            hooks: {
              beforeWrite: () => {
                applyCronReceiptMutation(db, input, changes);
              },
            },
          };
          const committed = saveTargetedCronStoreChangesInDatabase(
            db,
            input.storeKey,
            input.storeKey,
            changes,
            inventory,
            undefined,
            hooks,
          );
          cancelChangedQueuedRuns(db, input, changes, committed.upsertedById, receiptSchema);
          const approval = streamSecurity
            ? operatorApprovalPublication.capture(db, () => {
                if (
                  !streamSecurity.approval ||
                  !streamFacts ||
                  streamFacts.unchangedDeclaration ||
                  streamSecurity.approval.binding !==
                    cronStreamExecApprovalBinding(streamFacts.mutation)
                ) {
                  return undefined;
                }
                const consumption = consumeOperatorApprovalAllowOnceInDatabase({
                  ...streamSecurity.approval.input,
                  databaseOptions: { database },
                });
                if (consumption.outcome !== "consumed") {
                  throw new Error(
                    "Stream approval expired or was already consumed; ask for approval again.",
                  );
                }
                return consumption.record;
              })
            : undefined;
          if (streamSecurity) {
            deferSqliteWorkerCommitReceipt(
              db,
              {
                approvalFacts: operatorApprovalPublication.bound(approval!.receipt),
                consumedStreamApproval: approval?.result,
              },
              "commit",
            );
            requestSessionEntryCurrentAdmission(streamSecurity.sessionEntryCurrentSource, {
              stage: "commit",
              facts: streamFacts,
            });
          }
          const upsertedJobs =
            recoveredEnd && expectedCurrent && !committed.upsertedById.has(expectedCurrent.id)
              ? [...committed.upsertedJobs, expectedCurrent]
              : committed.upsertedJobs;
          return {
            outcome: {
              upsertedJobs,
              removedJobIds: committed.removedJobIds,
              configRevisions: new Map(
                input.includeConfigRevisions
                  ? upsertedJobs.map((job) => [job.id, captureCronJobConfigRevision(job)])
                  : [],
              ),
              ...(approval?.result ? { consumedStreamApproval: approval.result } : {}),
              nameDeltas: committed.nameDeltas,
              changed: changes.changedIds.size > 0 || recoveredEnd,
              notifications: plan.notifications,
              logs: plan.logs,
            },
          };
        } catch (error) {
          if (error instanceof CronJobsStoreChangedError) {
            transactionRefusal = error;
          }
          throw error;
        }
      },
      { database, path: database.path, env: getSqliteWorkerStateContext().environment },
      { operationLabel: "cron.config-mutation" },
    );
  } catch (error) {
    if (!transactionRefusal || error !== transactionRefusal) {
      throw error;
    }
    assertTransactionUsable(database.db);
    if (!database.db.isOpen || database.db.isTransaction) {
      throw error;
    }
    // Typed refusal is safe only after rollback; uncertain commits retain generic failure.
    return {
      mutationRefusal: { kind: "store-changed" },
    };
  }
}
