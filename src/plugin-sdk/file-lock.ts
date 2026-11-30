import fs from "node:fs/promises";
import path from "node:path";
import { threadId } from "node:worker_threads";
import {
  acquireFileLock as acquireFsSafeFileLock,
  createFileLockManager,
  drainFileLockManagerForTest,
  resetFileLockManagerForTest,
} from "@openclaw/fs-safe/file-lock";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  inspectStaleLockOwner,
  isLockOwnerDefinitelyStale,
  shouldRemoveDeadOwnerOrExpiredLock,
} from "../infra/stale-lock-file.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";

/** Retry and stale-recovery policy for acquiring a filesystem lock. */
export type FileLockOptions = {
  /** Retry policy used while waiting for another process or logical holder to release. */
  retries: {
    retries: number;
    factor: number;
    minTimeout: number;
    maxTimeout: number;
    randomize?: boolean;
  };
  /** Milliseconds used to classify contended sidecars as stale. */
  stale: number;
  /** Fail closed for security-sensitive state; generic locks retain shipped stale recovery.
   * Definite-only recovery additionally refuses ownerless/invalid-age payloads. */
  staleRecovery?: "fail-closed" | "remove-if-unchanged" | "remove-if-definitely-stale";
  /**
   * Logical operation identity for intentional nested acquisition.
   * Reuse one key only within that call chain; omit it for ordinary contention.
   */
  reentrantOwner?: string;
  /** Restrictive host guard, checked again at stale removal and release. It can
   * only refuse, never authorize reclamation that the provider would reject. */
  assertResourceUnborrowed?: (targetPath: string) => void;
};

/** Live file-lock handle returned after successful acquisition. */
export type FileLockHandle = {
  /** Absolute path to the `.lock` sidecar held for this file path. */
  lockPath: string;
  /** Releases one held reference; callers must await it before assuming peers can proceed. */
  release: () => Promise<void>;
};

/** Stable error code used when lock acquisition retries are exhausted. */
export const FILE_LOCK_TIMEOUT_ERROR_CODE = "file_lock_timeout";
/** Stable error code used when stale lock recovery cannot proceed safely. */
export const FILE_LOCK_STALE_ERROR_CODE = "file_lock_stale";

/** Typed error thrown when a lock cannot be acquired before timeout. */
export type FileLockTimeoutError = Error & {
  /** Stable error discriminator for lock acquisition timeout handling. */
  code: typeof FILE_LOCK_TIMEOUT_ERROR_CODE;
  /** Lock sidecar path that could not be acquired before retries were exhausted. */
  lockPath: string;
};

/** Typed error thrown when a stale lock sidecar cannot be reclaimed safely. */
export type FileLockStaleError = Error & {
  /** Stable error discriminator for stale-lock reclaim failures. */
  code: typeof FILE_LOCK_STALE_ERROR_CODE;
  /** Lock sidecar path that could not be safely reclaimed. */
  lockPath: string;
};

const FILE_LOCK_MANAGER_KEY = "openclaw.plugin-sdk.file-lock";
const STALE_FILE_LOCK_RECLAIM_MANAGER_KEY = "openclaw.plugin-sdk.stale-file-lock-reclaim";
let currentProcessStartTime: number | null | undefined;
const fileLockLog = createSubsystemLogger("infra/file-lock");
const reportedTakeovers = new Set<string>();

function getCurrentProcessStartTime(): number | null {
  if (currentProcessStartTime === undefined) {
    currentProcessStartTime = getFileLockProcessStartTime(process.pid);
  }
  return currentProcessStartTime;
}

function createCurrentProcessLockPayload(): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    pid: process.pid,
    // Each worker has its own lock manager; the thread says whose it is.
    threadId,
    createdAt: new Date().toISOString(),
  };
  const starttime = getCurrentProcessStartTime();
  if (starttime !== null) {
    payload.starttime = starttime;
  }
  return payload;
}

// A VM snapshot restore or a deterministic boot resumes the same pid and start
// time, so a sidecar left by an earlier incarnation of this process looks live
// forever. Every sidecar this module writes is taken through this manager, one
// per thread, and names its thread (a sidecar from before the thread was
// recorded was written on the main thread), so one naming this exact process
// and thread that the manager does not hold was abandoned by that incarnation.
// The manager never shows a sibling acquirer its own sidecar outside its held
// map: fs-safe reserves the path's admission before it creates the sidecar and
// frees it only once the lock is held, and a release unlinks the sidecar
// before it drops the entry (fs-safe 0.27.1, sidecar-lock-acquire.js). This
// assumes no two VMs restored from one snapshot share a state disk at once:
// they would name the same process.
function isAbandonedByThisProcess(payload: unknown, normalizedTargetPath: string): boolean {
  const owner = asNullableRecord(payload);
  const starttime = getCurrentProcessStartTime();
  const abandoned =
    owner?.pid === process.pid &&
    starttime !== null &&
    owner.starttime === starttime &&
    (owner.threadId ?? 0) === threadId &&
    !createFileLockManager(FILE_LOCK_MANAGER_KEY)
      .heldEntries()
      .some((entry) => entry.normalizedTargetPath === normalizedTargetPath);
  if (abandoned && !reportedTakeovers.has(normalizedTargetPath)) {
    // Which lock a killed process left is otherwise invisible once it is taken.
    reportedTakeovers.add(normalizedTargetPath);
    fileLockLog.warn("taking over a lock left by an earlier incarnation of this process", {
      lock: path.basename(normalizedTargetPath),
    });
  }
  return abandoned;
}

function sameStatValue(left: number | bigint, right: number | bigint): boolean {
  return typeof left === typeof right ? left === right : BigInt(left) === BigInt(right);
}

function sameFileIdentity(
  left: { dev: number | bigint; ino: number | bigint },
  right: { dev: number | bigint; ino: number | bigint },
): boolean {
  if (!sameStatValue(left.ino, right.ino)) {
    return false;
  }
  if (sameStatValue(left.dev, right.dev)) {
    return true;
  }
  // Windows path stats may report dev=0 while fd stats know the volume id.
  return (
    process.platform === "win32" &&
    (left.dev === 0 || left.dev === 0n || right.dev === 0 || right.dev === 0n)
  );
}

async function isSameRegularFile(
  filePath: string,
  observed: { dev: number | bigint; ino: number | bigint },
): Promise<boolean> {
  try {
    const current = await fs.lstat(filePath, { bigint: true });
    return current.isFile() && sameFileIdentity(current, observed);
  } catch {
    return false;
  }
}

function normalizeLockError(
  err: unknown,
  staleOwner: ReturnType<typeof inspectStaleLockOwner> = null,
): never {
  if ((err as { code?: unknown }).code === FILE_LOCK_TIMEOUT_ERROR_CODE) {
    throw Object.assign(new Error((err as Error).message), {
      code: FILE_LOCK_TIMEOUT_ERROR_CODE,
      lockPath: (err as { lockPath?: string }).lockPath ?? "",
    }) as FileLockTimeoutError;
  }
  if ((err as { code?: unknown }).code === FILE_LOCK_STALE_ERROR_CODE) {
    const detail = staleOwner
      ? ` [${staleOwner.reason} pid=${staleOwner.pid} recorded-start=${staleOwner.recordedStarttime ?? "unknown"} observed-start=${staleOwner.observedStarttime ?? "unknown"}]`
      : "";
    throw Object.assign(new Error(`${(err as Error).message}${detail}`), {
      code: FILE_LOCK_STALE_ERROR_CODE,
      lockPath: (err as { lockPath?: string }).lockPath ?? "",
    }) as FileLockStaleError;
  }
  throw err;
}

/** Reset process-local file-lock state for tests that isolate lock managers. */
export function resetFileLockStateForTest(): void {
  resetFileLockManagerForTest(FILE_LOCK_MANAGER_KEY, FILE_LOCK_MANAGER_KEY);
}

/** Wait for process-local file-lock state to drain before test teardown. */
export async function drainFileLockStateForTest(): Promise<void> {
  await drainFileLockManagerForTest(FILE_LOCK_MANAGER_KEY, FILE_LOCK_MANAGER_KEY);
}

/** Acquire an owner-scoped process-local file lock backed by a `.lock` sidecar file. */
export async function acquireFileLock(
  filePath: string,
  options: FileLockOptions,
): Promise<FileLockHandle> {
  options.assertResourceUnborrowed?.(filePath);
  const staleRecovery = options.staleRecovery ?? "remove-if-unchanged";
  let staleOwner: ReturnType<typeof inspectStaleLockOwner> = null;
  try {
    const lock = await acquireFsSafeFileLock(filePath, {
      managerKey: FILE_LOCK_MANAGER_KEY,
      staleMs: options.stale,
      retry: options.retries,
      staleRecovery:
        staleRecovery === "remove-if-definitely-stale" ? "remove-if-unchanged" : staleRecovery,
      reentrantOwner: options.reentrantOwner,
      payload: () => {
        options.assertResourceUnborrowed?.(filePath);
        return createCurrentProcessLockPayload();
      },
      shouldReclaim: (params) => {
        if (staleRecovery === "fail-closed") {
          staleOwner = inspectStaleLockOwner({ payload: asNullableRecord(params.payload) });
          return staleOwner !== null;
        }
        if (staleRecovery === "remove-if-definitely-stale") {
          return (
            isLockOwnerDefinitelyStale({ payload: asNullableRecord(params.payload) }) ||
            (!params.heldByThisProcess &&
              isAbandonedByThisProcess(params.payload, params.normalizedTargetPath))
          );
        }
        return (
          shouldRemoveDeadOwnerOrExpiredLock({
            payload: asNullableRecord(params.payload),
            staleMs: params.staleMs,
            nowMs: params.nowMs,
          }) ||
          (!params.heldByThisProcess &&
            isAbandonedByThisProcess(params.payload, params.normalizedTargetPath))
        );
      },
      ...(staleRecovery === "remove-if-unchanged" || staleRecovery === "remove-if-definitely-stale"
        ? {
            shouldRemoveStaleLock: (snapshot: {
              payload: unknown;
              normalizedTargetPath: string;
            }) => {
              options.assertResourceUnborrowed?.(snapshot.normalizedTargetPath);
              if (staleRecovery === "remove-if-definitely-stale") {
                return (
                  isLockOwnerDefinitelyStale({ payload: asNullableRecord(snapshot.payload) }) ||
                  isAbandonedByThisProcess(snapshot.payload, snapshot.normalizedTargetPath)
                );
              }
              return (
                shouldRemoveDeadOwnerOrExpiredLock({
                  payload: asNullableRecord(snapshot.payload),
                  staleMs: options.stale,
                }) || isAbandonedByThisProcess(snapshot.payload, snapshot.normalizedTargetPath)
              );
            },
          }
        : {}),
    });
    // Pin the release guard to the provider-owned target, not a mutable alias.
    const targetPath = lock.lockPath.slice(0, -".lock".length);
    try {
      options.assertResourceUnborrowed?.(targetPath);
    } catch (error) {
      // A rejected handoff still owns cleanup; the guarded public handle was never delivered.
      await lock.release();
      throw error;
    }
    return {
      lockPath: lock.lockPath,
      release: async () => {
        options.assertResourceUnborrowed?.(targetPath);
        await lock.release();
      },
    };
  } catch (err) {
    return normalizeLockError(err, staleOwner);
  }
}

/** Result of a doctor-owned attempt to remove one retired file-lock sidecar. */
export type StaleFileLockReclaimResult = "missing" | "removed" | "retained";

/** Remove one definitely stale, unchanged regular lock sidecar; retain every ambiguous owner. */
export async function reclaimDefinitelyStaleFileLock(
  lockPath: string,
): Promise<StaleFileLockReclaimResult> {
  let observed: { dev: number | bigint; ino: number | bigint; isFile: () => boolean };
  try {
    observed = await fs.lstat(lockPath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return "missing";
    }
    throw err;
  }
  if (!observed.isFile()) {
    return "retained";
  }

  // Pin approval to the regular-file identity first observed. fs-safe then
  // rechecks that identity and raw payload immediately before path removal.
  const ownerIsDefinitelyStale = async (payload: unknown) =>
    (await isSameRegularFile(lockPath, observed)) &&
    isLockOwnerDefinitelyStale({ payload: asNullableRecord(payload) });
  const targetPath = lockPath.endsWith(".lock") ? lockPath.slice(0, -".lock".length) : lockPath;
  try {
    const reclaimed = await acquireFsSafeFileLock(targetPath, {
      managerKey: STALE_FILE_LOCK_RECLAIM_MANAGER_KEY,
      lockPath,
      staleMs: 0,
      retry: { retries: 0 },
      staleRecovery: "remove-if-unchanged",
      payload: createCurrentProcessLockPayload,
      shouldReclaim: ({ payload }) => ownerIsDefinitelyStale(payload),
      shouldRemoveStaleLock: ({ payload }) => ownerIsDefinitelyStale(payload),
    });
    await reclaimed.release();
    return "removed";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === FILE_LOCK_TIMEOUT_ERROR_CODE || code === FILE_LOCK_STALE_ERROR_CODE) {
      return "retained";
    }
    throw err;
  }
}

/** Run an async callback while holding a file lock, always releasing the lock afterward. */
export async function withFileLock<T>(
  filePath: string,
  options: FileLockOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const lock = await acquireFileLock(filePath, options);
  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: await fn() };
  } catch (error) {
    outcome = { error };
  }
  try {
    await lock.release();
  } catch (error) {
    if ("error" in outcome) {
      throw new AggregateError(
        [outcome.error, error],
        "File operation failed and lock release is unresolved",
        { cause: error },
      );
    }
    throw error;
  }
  if ("error" in outcome) {
    throw outcome.error;
  }
  return outcome.value;
}
