import { AsyncLocalStorage } from "node:async_hooks";
import { runOutsideOperatorToolGatewayAuthority } from "../../gateway/operator-tool-gateway-authority.js";
import { createAbortError, racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import {
  assertAgentRunLifecycleGenerationCurrent,
  getAgentEventLifecycleGeneration,
  registerAgentEventLifecycleRotationHandler,
} from "../../infra/agent-events.js";
import { getGatewayRestartDrainSignal } from "../../process/gateway-work-admission.js";
import { getCurrentSessionControllerOwner } from "../../sessions/session-controller.context.js";
import {
  getSessionControllerEntryForOperation,
  isCurrentSessionControllerOperation,
} from "../../sessions/session-controller.identity.js";
import {
  sessionTargetOwnersMatch,
  type SessionTarget,
} from "../../sessions/session-controller.target.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { withoutGatewayToolCallerIdentity } from "../tools/gateway-caller-context.js";

type MaintenanceOwner = {
  controller: AbortController;
  done: Promise<void>;
  writesDone: Promise<void>;
  writesReleased: boolean;
  predecessors: readonly MaintenanceOwner[];
  preemptible: boolean;
  yieldsToMessage: boolean;
  holdsMessages: boolean;
  running: boolean;
  /** Ends the wait of the first message this work holds. */
  holdLimit?: ReturnType<typeof setTimeout>;
  target?: SessionTarget;
};
type SessionMaintenance = {
  owners: Set<MaintenanceOwner>;
  foreground: number;
  wake: Set<() => void>;
};
const state = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionMaintenance"),
  () => ({
    sessions: new Map<string, SessionMaintenance>(),
    current: new AsyncLocalStorage<ReadonlySet<MaintenanceOwner>>(),
    /** When waiting for work in this session last gained a message nothing. */
    heldInVainAt: new Map<string, number>(),
  }),
  (current) => {
    for (const session of current.sessions.values()) {
      for (const owner of session.owners) {
        owner.controller.abort(createAbortError("Session maintenance stopped with its host"));
      }
    }
    current.heldInVainAt.clear();
  },
);

function sessionState(key: string): SessionMaintenance {
  let session = state.sessions.get(key);
  if (!session) {
    session = { owners: new Set(), foreground: 0, wake: new Set() };
    state.sessions.set(key, session);
  }
  return session;
}

function releaseSessionState(key: string, session: SessionMaintenance): void {
  if (!session.foreground && !session.owners.size && state.sessions.get(key) === session) {
    state.sessions.delete(key);
  }
}

function independentOwners(
  session: SessionMaintenance | undefined,
  current: ReadonlySet<MaintenanceOwner> | undefined,
): MaintenanceOwner[] {
  const blocked = new Set(current);
  // Owners are registered in dependency order. Work waiting on an active ancestor
  // cannot precede its child; released writes no longer propagate that dependency.
  return [...(session?.owners ?? [])].filter((owner) => {
    if (
      blocked.has(owner) ||
      owner.predecessors.some(
        (predecessor) => !predecessor.writesReleased && blocked.has(predecessor),
      )
    ) {
      blocked.add(owner);
      return false;
    }
    return true;
  });
}

registerAgentEventLifecycleRotationHandler("session-maintenance", () => {
  for (const session of state.sessions.values()) {
    for (const owner of session.owners) {
      owner.controller.abort(createAbortError("Session maintenance retired with its lifecycle"));
    }
  }
});

function waitsForCurrentTurn(owner: MaintenanceOwner): boolean {
  if (owner.running || !owner.target) {
    return false;
  }
  const operation = getCurrentSessionControllerOwner();
  if (!operation || !isCurrentSessionControllerOperation(operation)) {
    return false;
  }
  const entry = getSessionControllerEntryForOperation(operation);
  return Boolean(
    entry.target &&
    entry.aliases.has(owner.target.sessionKey) &&
    sessionTargetOwnersMatch(entry.target, owner.target),
  );
}

// A day summary takes about 45 s, 51 s at most (2026-12).
export const HELD_MESSAGE_MAX_MS = 90_000;
// One message waits in vain for work that hangs or fails, not every message after it.
const HELD_IN_VAIN_PAUSE_MS = 60 * 60_000;

/** Tracks a producer's real completion; cancellation never releases a writer early. */
export function createSessionMaintenanceOwner(params: {
  sessionKey: string;
  preemptible?: boolean;
  /** Stops as soon as a person's message is registered, not only once its turn begins. */
  yieldsToMessage?: boolean;
  /** Once running, a message waits for this work (at most `HELD_MESSAGE_MAX_MS`) instead of stopping it. */
  holdsMessages?: boolean;
  target?: SessionTarget;
  abortSignal?: AbortSignal;
}) {
  const key = params.sessionKey.trim();
  const session = sessionState(key);
  const generation = getAgentEventLifecycleGeneration();
  const ancestors = state.current.getStore() ?? new Set<MaintenanceOwner>();
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    getGatewayRestartDrainSignal(),
    ...(params.abortSignal ? [params.abortSignal] : []),
  ]);
  const { promise: done, resolve: finish } = createDeferredCore();
  const { promise: writesDone, resolve: finishWrites } = createDeferredCore();
  const releaseWrites = () => {
    owner.writesReleased = true;
    owner.predecessors = [];
    finishWrites();
  };
  const owner: MaintenanceOwner = {
    controller,
    done,
    writesDone,
    writesReleased: false,
    predecessors: independentOwners(session, ancestors),
    preemptible: params.preemptible === true,
    yieldsToMessage: params.yieldsToMessage === true,
    holdsMessages:
      params.holdsMessages === true &&
      Date.now() - (state.heldInVainAt.get(key) ?? 0) > HELD_IN_VAIN_PAUSE_MS,
    running: params.preemptible !== true,
    target: params.target,
  };
  session.owners.add(owner);
  const assertCurrent = () => {
    signal.throwIfAborted();
    assertAgentRunLifecycleGenerationCurrent(generation);
    if (owner.writesReleased || !session.owners.has(owner)) {
      throw createAbortError("Session maintenance owner is closed");
    }
  };
  // Maintenance owns this session's work, never its launching turn's tool grants.
  // Nested model reads must not wait on their own maintenance parent.
  const enter = <T>(execute: () => Promise<T>) =>
    withoutGatewayToolCallerIdentity(() =>
      runOutsideOperatorToolGatewayAuthority(() =>
        state.current.run(new Set([...ancestors, owner]), execute),
      ),
    );
  return {
    signal,
    done,
    assertCurrent,
    releaseWrites,
    /** The work gained nothing: messages stop its next attempts for a while. */
    heldInVain: () => void state.heldInVainAt.set(key, Date.now()),
    run: async <T>(
      work:
        | (() => Promise<T>)
        | { admit: (run: (work: () => Promise<T>) => Promise<T>) => Promise<T> },
    ): Promise<T> => {
      // Waiting on successors would make nested model reads mutually await sibling work.
      await Promise.all(owner.predecessors.map((predecessor) => predecessor.writesDone));
      if (owner.preemptible) {
        while (session.foreground > 0) {
          const { promise: available, resolve: wake } = createDeferredCore();
          session.wake.add(wake);
          try {
            await racePromiseWithAbortSignal(available, signal);
          } finally {
            session.wake.delete(wake);
          }
        }
        assertCurrent();
      }
      const run = (execute: () => Promise<T>) => {
        if (owner.preemptible) {
          assertCurrent();
          // Queued controller admission is not a writer that its current turn must drain.
          owner.running = true;
        }
        return enter(execute);
      };
      return typeof work === "function" ? run(work) : work.admit(run);
    },
    // Cleanup retains ordering and ownership but must remain enterable after abort.
    // It grants no write authority: publication still requires assertCurrent().
    runCleanup: async <T>(run: () => Promise<T>): Promise<T> => {
      await Promise.all(owner.predecessors.map((predecessor) => predecessor.writesDone));
      return enter(run);
    },
    track: <T>(work: Promise<T>): Promise<T> =>
      work.finally(() => {
        clearTimeout(owner.holdLimit);
        releaseWrites();
        session.owners.delete(owner);
        finish();
        releaseSessionState(key, session);
      }),
  };
}

/**
 * Stops the work for a message, unless the message waits for it. That wait counts from the
 * message's arrival: its turn queues behind this work and begins only when the work has ended.
 */
function yieldOrHold(key: string, owner: MaintenanceOwner, reason: string): void {
  const stop = () => owner.controller.abort(createAbortError(reason));
  if (!owner.holdsMessages || !owner.running) {
    stop();
    return;
  }
  owner.holdLimit ??= setTimeout(() => {
    state.heldInVainAt.set(key, Date.now());
    stop();
  }, HELD_MESSAGE_MAX_MS);
}

/** Reserve foreground priority before queueing so optional work cannot seize its lane. */
export async function beginForegroundSessionMaintenance(sessionKey?: string): Promise<() => void> {
  const key = sessionKey?.trim();
  if (!key) {
    return () => {};
  }
  const session = sessionState(key);
  session.foreground += 1;
  let released = false;
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    session.foreground -= 1;
    if (!session.foreground) {
      for (const wake of session.wake) {
        wake();
      }
    }
    releaseSessionState(key, session);
  };
  const current = state.current.getStore();
  const existing = independentOwners(session, current);
  for (const owner of existing) {
    if (owner.preemptible) {
      yieldOrHold(key, owner, "Session maintenance yielded to a foreground turn");
    }
  }
  await Promise.all(existing.map((owner) => owner.done));
  return release;
}

/**
 * Upkeep holds the session like a turn does, so a message waits for all of it: 13 s of a day
 * summary for one Owner (2026-12-22). Only upkeep whose work the reply never needs stops here;
 * a message's turn would have to do the rest itself.
 */
export function yieldSessionMaintenanceToMessage(sessionKey: string): void {
  const key = sessionKey.trim();
  for (const owner of state.sessions.get(key)?.owners ?? []) {
    if (owner.yieldsToMessage) {
      yieldOrHold(key, owner, "Session maintenance yielded to a message");
    }
  }
}

/** Read checkpoint shared by foreground and nested maintenance inference. */
export async function waitForSessionMaintenance(sessionKey?: string): Promise<void> {
  const session = sessionKey ? state.sessions.get(sessionKey.trim()) : undefined;
  const current = state.current.getStore();
  const blocked = new Set(current);
  for (const owner of session?.owners ?? []) {
    if (waitsForCurrentTurn(owner)) {
      blocked.add(owner);
    }
  }
  await Promise.all(
    independentOwners(session, blocked)
      .filter((owner) => owner.running || session?.foreground === 0)
      .map((owner) => (current?.size ? owner.writesDone : owner.done)),
  );
}
