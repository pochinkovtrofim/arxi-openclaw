import type { FollowupRun } from "../../auto-reply/reply/queue.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createCorePluginStateKeyedStore } from "../../plugin-state/plugin-state-store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { DurableCliDayTurn } from "../cli-runner/day-summary-replay.js";

const log = createSubsystemLogger("agents/cli-day-pause");

/** A person's pause in a Claude Code conversation, to be condensed at `dueAtMs`. No chat text. */
export type CliDayPause = {
  dueAtMs: number;
  /** Runs started so far. Counted before each one, so a run that ends the process is not repeated for good. */
  attempts: number;
  storePath: string;
  sessionId: string;
  lifecycleRevision?: SessionEntry["lifecycleRevision"];
  modelInputs: string;
  timeoutMs: number;
  /** The runtime that answered; the session entry may still name the one chosen before it. */
  agentHarnessId?: string;
  run: Pick<
    FollowupRun["run"],
    | "agentId"
    | "agentDir"
    | "workspaceDir"
    | "cwd"
    | "messageProvider"
    | "chatType"
    | "provider"
    | "model"
    | "authProfileId"
    | "authProfileIdSource"
    | "thinkLevel"
    | "timeoutMs"
  >;
  turn: DurableCliDayTurn;
};

/**
 * Most long pauses end in another process: the host puts a quiet Owner's VM to sleep and
 * moves it to the next release meanwhile. So a pause is kept in the state database, and
 * read back by the Gateway that starts next.
 */
const state = resolveGlobalSingleton(
  Symbol.for("openclaw.cliDayPauses"),
  () => ({ pauses: new Map<string, CliDayPause>(), loaded: false, writes: Promise.resolve() }),
  async (current) => {
    await current.writes;
    current.pauses.clear();
    current.loaded = false;
  },
);

function openPauseStore() {
  return createCorePluginStateKeyedStore<CliDayPause>({
    ownerId: "core:cli-day-memory",
    namespace: "pauses",
    maxEntries: 64,
    defaultTtlMs: 7 * 24 * 60 * 60_000,
  });
}

function writeInOrder(write: () => Promise<unknown>): Promise<void> {
  state.writes = state.writes.then(write).then(
    () => {},
    (error: unknown) => {
      // The pause still holds in this process; only a restart would lose it.
      log.warn(`cli day pause not stored: ${formatErrorMessage(error)}`);
    },
  );
  return state.writes;
}

export function putCliDayPause(sessionKey: string, pause: CliDayPause): Promise<void> {
  state.pauses.set(sessionKey, pause);
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- The store refuses undefined fields; JSON drops them.
  const row = JSON.parse(JSON.stringify(pause)) as CliDayPause;
  return writeInOrder(() => openPauseStore().register(sessionKey, row));
}

export function dropCliDayPause(sessionKey: string): Promise<void> {
  state.pauses.delete(sessionKey);
  return writeInOrder(() => openPauseStore().delete(sessionKey));
}

/** Cheap enough for every check; also true until the stored pauses have been read. */
export function mayHaveDueCliDayPause(nowMs: number): boolean {
  return !state.loaded || [...state.pauses.values()].some((pause) => pause.dueAtMs <= nowMs);
}

/** The pauses of this process and those an earlier one left; a newer turn's own pause wins. */
export async function readCliDayPauses(): Promise<ReadonlyMap<string, CliDayPause>> {
  if (!state.loaded) {
    const stored = await openPauseStore().entries();
    for (const { key, value } of stored) {
      if (!state.pauses.has(key)) {
        state.pauses.set(key, value);
      }
    }
    state.loaded = true;
  }
  return state.pauses;
}
