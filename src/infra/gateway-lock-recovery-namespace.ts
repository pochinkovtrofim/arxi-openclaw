import fs from "node:fs";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";
import {
  classifyGatewayOwnerProcessNamespace,
  GATEWAY_OWNER_HEARTBEAT_STALE_MS,
  GatewayProcessNamespaceSchema,
  readGatewayLockProcessNamespace,
  readLockHeartbeat,
} from "./gateway-lock-payload.js";
import { isLockOwnerDefinitelyStale } from "./stale-lock-file.js";

/**
 * File-lock recovery also covers pre-namespace (before 2026.10.1) records from supported
 * upgrades on hosts whose PIDs are kernel-global. Linux PID namespaces keep them unknown.
 */
export function classifyGatewayLockProcessNamespace(
  holder:
    | {
        processNamespace?: unknown;
        machineIdentity?: unknown;
        pid?: unknown;
        startTime?: unknown;
      }
    | null
    | undefined,
  lockPath?: string,
): "same" | "dead" | "unknown" {
  if (isThisLinuxProcess(holder)) {
    return "same";
  }
  if (
    (process.platform === "win32" || process.platform === "darwin") &&
    holder &&
    holder.processNamespace === undefined &&
    lockPath
  ) {
    try {
      // A missing namespace never grants local authority. Only an expired heartbeat
      // plus native proof of process death can retire this legacy file owner.
      if (
        Date.now() - fs.statSync(lockPath).mtimeMs > GATEWAY_OWNER_HEARTBEAT_STALE_MS &&
        isLockOwnerDefinitelyStale({ payload: { pid: holder.pid, starttime: holder.startTime } })
      ) {
        return "dead";
      }
    } catch {
      // Unavailable heartbeat or process observations preserve the owner.
    }
    return "unknown";
  }
  return classifyGatewayOwnerProcessNamespace(holder?.processNamespace, {
    machineIdentity: holder?.machineIdentity,
    readGatewayHeartbeat: lockPath ? () => readLockHeartbeat(lockPath) : undefined,
  });
}

/**
 * A VM snapshot clone renames the host under running processes (see
 * readGatewayLockProcessNamespace). A lock that names this very process, its PID
 * and start time in this boot and PID namespace, is its own whatever host it was
 * written under: no other namespace can take that inode while this process lives
 * in it. Every other record keeps the host check.
 */
function isThisLinuxProcess(
  holder: { processNamespace?: unknown; pid?: unknown; startTime?: unknown } | null | undefined,
): boolean {
  if (holder?.pid !== process.pid || typeof holder.startTime !== "number") {
    return false;
  }
  const owner = GatewayProcessNamespaceSchema.safeParse(holder.processNamespace).data;
  const current = readGatewayLockProcessNamespace();
  return (
    owner?.platform === "linux" &&
    current?.platform === "linux" &&
    owner.identity === current.identity &&
    owner.pidNsInode === current.pidNsInode &&
    getFileLockProcessStartTime(process.pid) === holder.startTime
  );
}
