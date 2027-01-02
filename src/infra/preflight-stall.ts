/** Names what a slow stage before a reply's agent run was waiting for. Content-free. */
import { readFileSync, statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { resolveStateDir } from "../config/state-dir.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { areDiagnosticsEnabledForProcess } from "./diagnostic-events.js";
import { onWorkerRequestMetrics } from "./worker-request-diagnostics.js";

const SLOW_STAGE_MS = 1_000;
const NAMED_CAUSE_MS = 500;
const NAMED_CAUSE_SHARE = 1 / 4;
// A stage's edge and the counters read at it are taken in the same turn of the loop.
const SAME_MOMENT_MS = 100;
const KEPT = 128;

/** Running totals of this process at one moment (epoch ms). */
type Counters = { at: number; mainThreadMs: number; diskMs?: number };
type DatabaseWork = { requestClass: string; startedAt: number; endedAt: number };

export type PreflightStall = { step: string; durationMs: number };

const state = resolveGlobalSingleton(Symbol.for("openclaw.preflightStall"), () => ({
  counters: [] as Counters[],
  databaseWork: [] as DatabaseWork[],
  listening: false,
  stateDevice: undefined as string | null | undefined,
  diskStatsDevice: undefined as string | undefined,
  diskStatsPattern: undefined as RegExp | undefined,
}));

function keep<T>(list: T[], item: T): void {
  list.push(item);
  if (list.length > KEPT) {
    list.shift();
  }
}

function resolveStateDevice(): string | null {
  try {
    const { dev } = statSync(resolveStateDir(), { bigint: true });
    const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
    const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
    return `${major} ${minor}`;
  } catch {
    return null;
  }
}

function resolveDiskStatsPattern(stateDevice: string): RegExp | undefined {
  if (state.diskStatsDevice === stateDevice && state.diskStatsPattern) {
    return state.diskStatsPattern;
  }
  const space = stateDevice.indexOf(" ");
  if (space <= 0) {
    return undefined;
  }
  const major = stateDevice.slice(0, space);
  const minor = stateDevice.slice(space + 1);
  const pattern = new RegExp(
    `(?:^|\\n)[ \\t]*${major}[ \\t]+${minor}[ \\t]+\\S+(?:[ \\t]+\\d+){9}[ \\t]+(\\d+)`,
  );
  state.diskStatsDevice = stateDevice;
  state.diskStatsPattern = pattern;
  return pattern;
}

/** Milliseconds the volume holding Ro's state has spent on I/O since boot. */
function readDiskMs(): number | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  if (state.stateDevice === undefined) {
    state.stateDevice = resolveStateDevice();
  }
  if (state.stateDevice === null) {
    return undefined;
  }
  const pattern = resolveDiskStatsPattern(state.stateDevice);
  if (!pattern) {
    return undefined;
  }
  try {
    const match = pattern.exec(readFileSync("/proc/diskstats", "utf8"));
    if (match) {
      const busyMs = Number(match[1]);
      return Number.isFinite(busyMs) ? busyMs : undefined;
    }
  } catch {
    // Without the kernel's counters the other causes are still named.
  }
  return undefined;
}

function listenToDatabaseWork(): void {
  if (state.listening) {
    return;
  }
  state.listening = true;
  onWorkerRequestMetrics((kind, requestClass, phase, _depth, _waitMs, durationMs, timing) => {
    if (phase !== "completed" || !kind.startsWith("sqlite_") || durationMs === undefined) {
      return;
    }
    // Time spent waiting for a worker is another request's: count only the execution.
    const now = performance.now();
    const endedAgoMs = timing?.executeFinished === undefined ? 0 : now - timing.executeFinished;
    const ranMs =
      timing?.executeStarted === undefined || timing.executeFinished === undefined
        ? durationMs
        : timing.executeFinished - timing.executeStarted;
    if (ranMs < NAMED_CAUSE_MS) {
      return;
    }
    const endedAt = Date.now() - endedAgoMs;
    keep(state.databaseWork, { requestClass, startedAt: endedAt - ranMs, endedAt });
  });
}

/** Reads the process's counters at the edge of a stage. */
export function notePreflightMoment(): void {
  if (!areDiagnosticsEnabledForProcess()) {
    return;
  }
  listenToDatabaseWork();
  keep(state.counters, {
    at: Date.now(),
    mainThreadMs: performance.eventLoopUtilization().active,
    diskMs: readDiskMs(),
  });
}

function countersAt(at: number): Counters | undefined {
  let nearest: Counters | undefined;
  for (const counters of state.counters) {
    if (!nearest || Math.abs(counters.at - at) < Math.abs(nearest.at - at)) {
      nearest = counters;
    }
  }
  return nearest && Math.abs(nearest.at - at) <= SAME_MOMENT_MS ? nearest : undefined;
}

/** The long database request that ended first: those after it may have waited for it. */
function findHoldingRequest(window: { startedAt: number; endedAt: number }) {
  const inWindow = state.databaseWork.map(({ requestClass, startedAt, endedAt }) => ({
    requestClass,
    endedAt,
    durationMs: Math.min(endedAt, window.endedAt) - Math.max(startedAt, window.startedAt),
  }));
  const longestMs = Math.max(0, ...inWindow.map(({ durationMs }) => durationMs));
  return inWindow
    .filter(({ durationMs }) => durationMs > 0 && durationMs >= longestMs / 2)
    .toSorted((a, b) => a.endedAt - b.endedAt)[0];
}

/**
 * What a slow stage waited for, each as a step with its share of the stage: the database
 * request that held it (its own or another's), the state volume being busy, and the main
 * thread being busy. A slow stage with none of them waited for something else.
 */
export function readPreflightStalls(window: {
  startedAt: number;
  endedAt: number;
}): PreflightStall[] {
  const stageMs = window.endedAt - window.startedAt;
  if (stageMs < SLOW_STAGE_MS) {
    return [];
  }
  const stalls: PreflightStall[] = [];
  const holding = findHoldingRequest(window);
  if (holding) {
    const label = holding.requestClass.toLowerCase().replace(/[^a-z0-9]+/g, "_");
    stalls.push({ step: `stall_db_${label}`.slice(0, 40), durationMs: holding.durationMs });
  }
  const from = countersAt(window.startedAt);
  const to = countersAt(window.endedAt);
  if (from && to) {
    if (from.diskMs !== undefined && to.diskMs !== undefined) {
      stalls.push({ step: "stall_disk", durationMs: to.diskMs - from.diskMs });
    }
    stalls.push({ step: "stall_main_thread", durationMs: to.mainThreadMs - from.mainThreadMs });
  }
  const namedMs = Math.max(NAMED_CAUSE_MS, stageMs * NAMED_CAUSE_SHARE);
  return stalls
    .filter(({ durationMs }) => durationMs >= namedMs)
    .map(({ step, durationMs }) => ({
      step,
      durationMs: Math.min(Math.round(durationMs), stageMs),
    }));
}
