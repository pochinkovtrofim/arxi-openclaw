import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type CompactionWatchdog = {
  reset: () => void;
  /** Monotonic ms of the operation ceiling; resets never extend the window past it. */
  monotonicDeadline: number;
};

export const compactionWatchdogs = resolveGlobalSingleton<WeakMap<AbortSignal, CompactionWatchdog>>(
  Symbol.for("openclaw.compactionWatchdogs"),
  () => new WeakMap(),
);
