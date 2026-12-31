import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isPendingBackgroundResultMessage } from "../../../../packages/agent-core/src/harness/session/background-result-placement.js";
import type { AgentMessage } from "../../../../packages/agent-core/src/types.js";
import { matchCliTranscriptRun } from "../../../config/sessions/cli-session-binding.js";
import {
  prepareForeignLiveSessionPendingInputEntries,
  readSessionSubmittedInput,
} from "../../../config/sessions/session-accessor.pending-inputs.js";
import type { SessionTranscriptWriteScope } from "../../../config/sessions/session-accessor.sqlite-contract.js";
import type { SessionTranscriptRuntimeTarget } from "../../../config/sessions/session-accessor.types.js";
import { runWithSessionActorStorage } from "../../../config/sessions/session-actor-storage-binding.js";
import { readSessionTranscriptAnchorsAsync } from "../../../config/sessions/session-transcript-anchor-read.js";
import { isNextSessionTranscriptWatermark } from "../../../config/sessions/session-transcript-context-version.js";
import type { SessionTranscriptWatermark } from "../../../config/sessions/session-transcript-context-version.types.js";
import { SessionTranscriptReadFenceError } from "../../../config/sessions/session-transcript-read-fence-error.js";
import { resolveSessionTranscriptReadFence } from "../../../config/sessions/session-transcript-read-fence.js";
import { withSessionTranscriptReadSource } from "../../../config/sessions/session-transcript-read-source.js";
import { isContextExcludedForeignFailureReceipt } from "../../../config/sessions/session-transcript-report-policy.js";
import {
  sameTranscriptEntryAnchor,
  type TranscriptEntryAnchor,
} from "../../../config/sessions/transcript-entry-anchor.js";
import { messagesMatchForIdempotentReplay } from "../../../config/sessions/transcript-message-equality.js";
import { sameSessionTranscriptTargetBinding } from "../../../config/sessions/transcript-target-binding.js";
import {
  captureOwnedTranscriptWriteAssertion,
  getOwnedSessionTranscriptInitialWriter,
  getOwnedSessionTranscriptReader,
  type InitialSessionTranscriptWriter,
  SessionTranscriptWriterClaimReboundError,
  withOwnedSessionTranscriptWriterFence,
} from "../../../config/sessions/transcript-write-context.js";
import {
  isSessionWorkStartInvalidatedError,
  SessionReplayAdmissionConflictError,
} from "../../../config/sessions/work-start-error.js";
import { WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE } from "../../../gateway/worker-environments/workspace-conflicts.js";
import { readOwnNestedToolActivity } from "../../../sessions/nested-tool-activity.js";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-input.types.js";
import type { UserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.types.js";
import { MODEL_FALLBACK_NOTICE_KIND } from "../../../shared/model-fallback-notice.js";
import {
  isOpenClawDeliveryMirrorAssistantMessage,
  PLUGIN_NOTICE_KIND,
} from "../../../shared/transcript-only-openclaw-assistant.js";
import {
  AGENT_RUN_RESTART_ABORT_ERROR,
  AGENT_RUN_RESTART_ABORT_ERROR_CODE,
} from "../../run-termination.js";
import type { AgentSession } from "../../sessions/index.js";
import { sessionManagerReloadTranscriptCohort } from "../../sessions/session-manager-core.js";
import {
  sessionManagerPrepareCurrentTurnReplay,
  sessionManagerReadTranscriptStart,
  type CurrentTurnReplaySelection,
} from "../../sessions/session-manager-current-turn.js";
import { withSessionManagerMemoryActor } from "../../sessions/session-manager-incognito-scope.js";
import { prepareSessionManagerHydration } from "../../sessions/session-manager-incognito.js";
import type { SessionEntry } from "../../sessions/session-manager-types.js";
import type {
  PreparedSessionTranscriptReload,
  SessionManagerPersistenceTarget,
  SessionManagerTranscriptCohort,
} from "../../sessions/session-manager-view-types.js";
import type { SessionManager } from "../../sessions/session-manager.js";

export type InitialUserTurnReplayPreparation = (
  signal?: AbortSignal,
) => Promise<((onAdmitted: () => void) => Promise<void>) | undefined>;

type CurrentTurnReplayWitness = CurrentTurnReplaySelection & { anchor: TranscriptEntryAnchor };
type InitialPersistedUserTurn = {
  anchor: TranscriptEntryAnchor | undefined;
  reuse?: SessionManagerTranscriptCohort["reuse"];
};
type TurnOwner = {
  runId: string;
  /** The run was cut short and owes a reply, also to messages that had joined it. */
  rejoined?: boolean;
};

function isInterruptedTurnEntry(entry: SessionEntry, runId: string): boolean {
  if (entry.type === "custom_message") {
    return (
      entry.customType === "openclaw:turn-aborted" ||
      (entry.customType === WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE &&
        entry.excludeFromContext === true)
    );
  }
  if (entry.type !== "message") {
    return false;
  }
  const message = entry.message;
  if (message.role === "custom") {
    return readOwnNestedToolActivity(message)?.details.runId === runId;
  }
  if (
    (message.role === "user" || message.role === "assistant") &&
    Reflect.get(message, "excludeFromContext") === true &&
    asOptionalRecord(Reflect.get(message, "__openclaw"))?.contextFreeCommand === true
  ) {
    return true;
  }
  const delivery = isOpenClawDeliveryMirrorAssistantMessage(message)
    ? asOptionalRecord(Reflect.get(message, "openclawDeliveryMirror"))
    : undefined;
  if (
    isPendingBackgroundResultMessage(message) ||
    delivery?.kind === PLUGIN_NOTICE_KIND ||
    delivery?.kind === MODEL_FALLBACK_NOTICE_KIND
  ) {
    return true;
  }
  if (matchCliTranscriptRun(message, runId) !== "turn") {
    return false;
  }
  if (message.role !== "assistant") {
    return message.role === "toolResult";
  }
  if (isOpenClawDeliveryMirrorAssistantMessage(message)) {
    return delivery?.kind === "message-tool-source-reply" && delivery.final === false;
  }
  return (
    message.stopReason === "toolUse" ||
    ((message.stopReason === "aborted" || message.stopReason === "error") &&
      (message.errorCode === AGENT_RUN_RESTART_ABORT_ERROR_CODE ||
        (message.stopReason === "aborted" &&
          message.errorCode === undefined &&
          message.errorMessage === AGENT_RUN_RESTART_ABORT_ERROR &&
          message.content.every((part) => part.type === "text" && part.text === ""))))
  );
}

/**
 * Matches what lies between the leaf and the message that opened the run's turn. The Gateway
 * found that a rejoined run owes a reply, so only a message of another turn closes this one.
 */
function createTurnMatcher(
  { runId, rejoined }: TurnOwner,
  receipts: "existing" | "none" | "foreign" = "existing",
): (entry: SessionEntry) => boolean {
  return (entry) => {
    if (entry.type === "custom_message" && entry.customType === "run-failed-before-reply") {
      // A failure already present at preparation leaves this run's question open after a
      // restart. A new failure for that run invalidates the prepared reply instead.
      const id = asOptionalRecord(entry.details)?.runId;
      if (receipts === "existing") {
        return rejoined === true || id === runId || id === `restart-resume:${runId}`;
      }
      return (
        receipts === "foreign" &&
        id !== `restart-resume:${runId}` &&
        isContextExcludedForeignFailureReceipt(entry, runId)
      );
    }
    return (
      isInterruptedTurnEntry(entry, runId) ||
      (rejoined === true &&
        entry.type !== "reset" &&
        (entry.type !== "message" ||
          entry.message.role !== "user" ||
          matchCliTranscriptRun(entry.message, runId) === "steer"))
    );
  };
}

function selectCurrentUserTurnFromCohort(params: {
  sessionManager: SessionManager;
  message: PersistedUserTurnMessage;
  owner: TurnOwner;
  freshReplay?: boolean;
  prepared: PreparedSessionTranscriptReload;
  assertView: () => void;
  allowInitial: boolean;
  initialWriter: InitialSessionTranscriptWriter | undefined;
}): { current: CurrentTurnReplayWitness | undefined } | undefined {
  const { sessionManager, prepared, assertView } = params;
  assertView();
  const facts = prepared.kind === "bounded" ? prepared.transcript : undefined;
  if (
    !facts ||
    (facts.replayValidated !== "current" &&
      !(
        facts.replayValidated === "initial" &&
        params.allowInitial &&
        !params.initialWriter?.committedFence
      ))
  ) {
    throw new SessionTranscriptWriterClaimReboundError();
  }
  const entryId = sessionManager.resolveCurrentTurnEntryId(
    createTurnMatcher(params.owner, params.freshReplay ? "none" : "existing"),
  );
  const entry = entryId ? sessionManager.getEntry(entryId) : undefined;
  if (entryId && !entry) {
    return undefined;
  }
  const matchesUser =
    entry?.type === "message" &&
    entry.message.role === "user" &&
    isDeepStrictEqual(entry.message, params.message);
  const anchor = facts.anchors.find((candidate) => candidate.entryId === entryId);
  if (matchesUser && !anchor) {
    return undefined;
  }
  return {
    current:
      matchesUser && anchor
        ? {
            entryId: anchor.entryId,
            anchor,
            version: prepared.snapshot.version,
            assertCurrent: assertView,
          }
        : undefined,
  };
}

export function prepareInitialPersistedUserTurnCohort(params: {
  target: SessionTranscriptRuntimeTarget;
  message: PersistedUserTurnMessage | undefined;
  recorder: UserTurnTranscriptRecorder | undefined;
  turn: TurnOwner;
  includeMessagePresence: boolean;
}) {
  const { message, recorder } = params;
  const hint = recorder?.getAdmissionReceipt()?.entryId;
  if (!message?.idempotencyKey || !recorder || !hint) {
    return undefined;
  }
  const scope: SessionTranscriptRuntimeTarget & SessionTranscriptWriteScope =
    withOwnedSessionTranscriptWriterFence(params.target);
  const owner = getOwnedSessionTranscriptReader(scope);
  if (!owner) {
    return undefined;
  }
  const assertOwned = captureOwnedTranscriptWriteAssertion(scope);
  const initialWriter = getOwnedSessionTranscriptInitialWriter({ sessionTarget: scope });
  const allowInitial = Boolean(initialWriter) && !initialWriter?.committedFence;
  const selection: SessionManagerTranscriptCohort["selection"] = {
    sessionKey: scope.sessionKey,
    entryIds: [hint],
    includeMessagePresence: params.includeMessagePresence,
    replayValidation: {
      expectedLifecycleRevision: scope.expectedLifecycleRevision,
      expectedWriterRunId: scope.expectedWriterRunId,
      allowInitial,
      admission: resolveSessionTranscriptReadFence(scope),
    },
  };
  let initial: InitialPersistedUserTurn | undefined;
  return {
    selection,
    consume(
      sessionManager: SessionManager,
      prepared: PreparedSessionTranscriptReload,
      assertView: () => void,
    ) {
      assertOwned();
      owner.assertCurrent();
      const selected = selectCurrentUserTurnFromCohort({
        sessionManager,
        message,
        owner: params.turn,
        prepared,
        assertView,
        allowInitial,
        initialWriter,
      });
      if (selected) {
        if (selected.current) {
          recorder.markRuntimePersisted(message, selected.current.anchor, { appended: false });
        }
        const target = sessionManager.getSessionTarget();
        initial = {
          anchor: selected.current?.anchor,
          reuse:
            selected.current && target && prepared.kind === "bounded"
              ? {
                  target,
                  identity: owner.identity,
                  admission: selection.replayValidation?.admission,
                  snapshot: prepared.snapshot,
                }
              : undefined,
        };
      }
    },
    readInitial: () => initial,
  };
}

export async function preparePersistedCurrentUserTurn(params: {
  sessionManager: SessionManager;
  message: PersistedUserTurnMessage | undefined;
  recorder: UserTurnTranscriptRecorder | undefined;
  turn: TurnOwner;
  fallbackReason?: string | null;
  signal?: AbortSignal;
  initial?: InitialPersistedUserTurn;
}): Promise<InitialUserTurnReplayPreparation | "already-delivered" | undefined> {
  const { sessionManager, message, recorder, turn } = params;
  const { runId } = turn;
  const sessionTarget = sessionManager.getSessionTarget();
  if (!sessionTarget || !message?.idempotencyKey || !recorder) {
    return undefined;
  }
  const scope: typeof sessionTarget & SessionTranscriptWriteScope =
    withOwnedSessionTranscriptWriterFence(sessionTarget);
  const assertOwned = captureOwnedTranscriptWriteAssertion(scope);
  const initialWriter = getOwnedSessionTranscriptInitialWriter({ sessionTarget: scope });
  const reader = prepareSessionManagerHydration(scope, {
    signal: params.signal,
    manager: sessionManager,
  });
  const assertCurrent = () => {
    assertOwned();
    reader.assertCurrent();
  };
  const binding = reader.incognitoBinding;
  const withSource = <T>(
    signal: AbortSignal | undefined,
    operation: (target: typeof scope, assertSource: () => void) => Promise<T>,
  ): Promise<T> => {
    assertCurrent();
    return binding
      ? withSessionManagerMemoryActor(binding, false, async (selected) => {
          if (!selected) {
            throw new Error("Persisted user turn memory session is closed");
          }
          return runWithSessionActorStorage(
            {
              actor: selected.actor,
              authority: selected.authority,
              agentId: selected.database.agentId,
              path: selected.database.path,
            },
            () => operation(scope, assertCurrent),
          );
        })
      : withSessionTranscriptReadSource(
          scope,
          ({ scope: captured, assertCurrent: assertSource }) =>
            operation(
              { ...scope, agentId: captured.agentId, storePath: captured.storePath },
              assertSource,
            ),
          signal,
        );
  };
  const validate = async (
    target: typeof scope,
    assertSource: () => void,
    prepared: CurrentTurnReplaySelection | undefined,
    signal: AbortSignal | undefined,
    consume: (witness: CurrentTurnReplayWitness | undefined) => void,
  ) => {
    signal?.throwIfAborted();
    assertCurrent();
    const allowInitial = !prepared && Boolean(initialWriter) && !initialWriter?.committedFence;
    let accepted = false;
    await readSessionTranscriptAnchorsAsync(
      target,
      {
        entryIds: prepared ? [prepared.entryId] : [],
        replayValidation: {
          expectedLifecycleRevision: scope.expectedLifecycleRevision,
          expectedWriterRunId: scope.expectedWriterRunId,
          allowInitial,
          admission: resolveSessionTranscriptReadFence(target),
        },
        ...(prepared ? { contextValidation: { version: prepared.version } } : {}),
      },
      signal,
      (facts) => {
        assertSource();
        assertCurrent();
        prepared?.assertCurrent();
        if (
          facts.replayValidated !== "current" &&
          !(facts.replayValidated === "initial" && allowInitial && !initialWriter?.committedFence)
        ) {
          throw new SessionTranscriptWriterClaimReboundError();
        }
        if (prepared && !facts.contextValidated) {
          throw new SessionReplayAdmissionConflictError();
        }
        const anchor = facts.anchors[0];
        consume(prepared && anchor ? { ...prepared, anchor } : undefined);
        accepted = true;
      },
    );
    assertCurrent();
    if (!accepted) {
      throw new SessionReplayAdmissionConflictError();
    }
  };
  const readCurrentTurn = async (
    signal: AbortSignal | undefined,
    consume: (prepared: CurrentTurnReplayWitness | undefined) => void,
    initial?: TranscriptEntryAnchor,
    replayStart?: SessionTranscriptWatermark | null,
    reuse?: InitialPersistedUserTurn["reuse"],
  ) => {
    let selection: { entryId: string; generation: string | null } | undefined = initial;
    let consumed = false;
    const read = (refresh = false) =>
      withSource(signal, async (target, assertSource) => {
        const matchesUser = (entry: SessionEntry | undefined) =>
          entry?.type === "message" &&
          entry.message.role === "user" &&
          isDeepStrictEqual(entry.message, message);
        let witness: CurrentTurnReplayWitness | undefined;
        const accept = (current: CurrentTurnReplayWitness | undefined) => {
          if (
            selection &&
            (!current ||
              current.anchor.entryId !== selection.entryId ||
              current.anchor.generation !== selection.generation ||
              (initial && !sameTranscriptEntryAnchor(initial, current.anchor)))
          ) {
            throw new SessionReplayAdmissionConflictError();
          }
          witness = current;
          consumed = true;
          consume(current);
        };
        if (refresh || getOwnedSessionTranscriptReader(target)) {
          const allowInitial = Boolean(initialWriter) && !initialWriter?.committedFence;
          const hint =
            (refresh ? selection?.entryId : undefined) ??
            sessionManager.resolveCurrentTurnEntryId(createTurnMatcher(turn));
          await sessionManager[sessionManagerReloadTranscriptCohort](
            {
              sessionKey: scope.sessionKey,
              entryIds: hint ? [hint] : [],
              replayValidation: {
                expectedLifecycleRevision: scope.expectedLifecycleRevision,
                expectedWriterRunId: scope.expectedWriterRunId,
                allowInitial,
                admission: resolveSessionTranscriptReadFence(target),
              },
            },
            (prepared, assertView) => {
              assertSource();
              assertCurrent();
              const selected = selectCurrentUserTurnFromCohort({
                sessionManager,
                message,
                owner: turn,
                freshReplay: Boolean(replayStart),
                prepared,
                assertView,
                allowInitial,
                initialWriter,
              });
              if (selected && (selected.current || !refresh || !replayStart)) {
                accept(selected.current);
              }
            },
            signal,
            initial !== undefined && !refresh,
            refresh ? undefined : reuse,
          );
          if (consumed) {
            return witness;
          }
        }
        await sessionManager.reloadPersistedTranscriptAsync(signal);
        assertSource();
        assertCurrent();
        const reloaded =
          refresh && replayStart ? sessionManager[sessionManagerReadTranscriptStart]() : undefined;
        // The checked read may cross one foreign failure receipt, not a new turn or branch change.
        const allowForeignFailureReceipt = isNextSessionTranscriptWatermark(replayStart, reloaded);
        const prepared = await sessionManager[sessionManagerPrepareCurrentTurnReplay](
          createTurnMatcher(
            turn,
            !replayStart ? "existing" : allowForeignFailureReceipt ? "foreign" : "none",
          ),
          matchesUser,
          signal,
        );
        if (prepared) {
          selection ??= { entryId: prepared.entryId, generation: prepared.version.generation };
        }
        await validate(target, assertSource, prepared, signal, accept);
        return witness;
      });
    try {
      return await read();
    } catch (error) {
      if (
        consumed ||
        (!isSessionWorkStartInvalidatedError(error) &&
          !(error instanceof SessionTranscriptReadFenceError))
      ) {
        throw error;
      }
      return await read(true);
    }
  };
  const initial = params.initial
    ? params.initial.anchor
    : (
        await readCurrentTurn(params.signal, (prepared) => {
          if (prepared) {
            recorder.markRuntimePersisted(message, prepared.anchor, { appended: false });
          }
        })
      )?.anchor;
  if (!initial) {
    if (turn.rejoined) {
      return undefined;
    }
    const currentId = sessionManager.resolveCurrentTurnEntryId(createTurnMatcher(turn));
    const current = currentId ? sessionManager.getEntry(currentId) : undefined;
    if (
      current?.type === "message" &&
      ((current.message.role === "user" &&
        Reflect.get(current.message, "idempotencyKey") === message.idempotencyKey) ||
        (current.message.role === "assistant" &&
          Reflect.get(current.message, "__openclaw")?.runId === runId &&
          (current.message.stopReason === "error" ||
            (params.fallbackReason === "timeout" && current.message.stopReason === "aborted") ||
            (params.fallbackReason === "format" && current.message.stopReason === "length"))))
    ) {
      return undefined;
    }
    if (
      recorder.getPendingInputMessage?.() &&
      !recorder.validateCommittedReplay &&
      !recorder.hasPersisted()
    ) {
      return undefined;
    }
    await recorder.validateCommittedReplay?.();
    const submitted = await withSource(params.signal, async (target, assertSource) => {
      const result = await readSessionSubmittedInput(target, message.idempotencyKey!, {
        includeSource: true,
      });
      assertSource();
      assertCurrent();
      return result;
    });
    params.signal?.throwIfAborted();
    return submitted?.messageSeq !== undefined &&
      messagesMatchForIdempotentReplay(submitted.message, message)
      ? "already-delivered"
      : undefined;
  }
  let pending = true;
  return async (signal = params.signal) => {
    if (!pending) {
      return undefined;
    }
    const replaySignal =
      signal && params.signal && signal !== params.signal
        ? AbortSignal.any([signal, params.signal])
        : signal;
    replaySignal?.throwIfAborted();
    assertCurrent();
    const replayStart =
      !params.fallbackReason && sessionManager.resolveCurrentTurnEntryId() === initial.entryId
        ? sessionManager[sessionManagerReadTranscriptStart]()
        : undefined;
    return async (onAdmitted) => {
      const reuse = params.initial?.reuse;
      if (params.initial) {
        params.initial.reuse = undefined;
      }
      await readCurrentTurn(
        replaySignal,
        () => {
          if (!pending) {
            throw new Error("Persisted user turn replay was already consumed");
          }
          pending = false;
          onAdmitted();
        },
        initial,
        replayStart,
        reuse,
      );
    };
  };
}

export function sessionMessagesContainIdempotencyKey(
  messages: AgentMessage[],
  idempotencyKey: string,
): boolean {
  return messages.some(
    (message) => "idempotencyKey" in message && message.idempotencyKey === idempotencyKey,
  );
}

export function reconcilePrePersistedCurrentUserTurn(params: {
  activeSession: { agent: { state: { messages: AgentMessage[] } } };
  currentUserTurnMessage: PersistedUserTurnMessage | undefined;
  durableUserTurnMessage: PersistedUserTurnMessage | undefined;
  userTurnAlreadyPersisted: boolean;
}): boolean {
  const idempotencyKey = params.currentUserTurnMessage?.idempotencyKey;
  if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
    return false;
  }
  const durableTurnMatches = params.durableUserTurnMessage?.idempotencyKey === idempotencyKey;
  if (!params.userTurnAlreadyPersisted && !durableTurnMatches) {
    return false;
  }
  const messages = params.activeSession.agent.state.messages;
  const tail = messages.at(-1);
  const activeTailMatches =
    tail?.role === "user" && "idempotencyKey" in tail && tail.idempotencyKey === idempotencyKey;
  if (activeTailMatches) {
    params.activeSession.agent.state.messages = messages.slice(0, -1);
  }
  return (
    activeTailMatches ||
    durableTurnMatches ||
    params.currentUserTurnMessage?.excludeFromContext === true
  );
}

type ForeignPendingUserTurns = {
  ownsEntry: (entryId: string) => boolean;
  omitInput: (messages: AgentMessage[]) => AgentMessage[];
};

type ForeignPendingUserTurnSession = {
  agent: { state: { messages: AgentMessage[] } };
  subscribe: AgentSession["subscribe"];
};

function readUserIdempotencyKey(message: AgentMessage): string | undefined {
  return message.role === "user" &&
    "idempotencyKey" in message &&
    typeof message.idempotencyKey === "string"
    ? message.idempotencyKey
    : undefined;
}

export async function prepareForeignPendingUserTurns(
  sessionManager: { getSessionTarget: () => SessionManagerPersistenceTarget | undefined },
  signal?: AbortSignal,
): Promise<
  | ((
      activeSession: ForeignPendingUserTurnSession,
      currentUserIdempotencyKey: string | undefined,
    ) => Promise<ForeignPendingUserTurns | undefined>)
  | undefined
> {
  const target = sessionManager.getSessionTarget();
  if (!target) {
    return undefined;
  }
  const assertOwned = captureOwnedTranscriptWriteAssertion(target);
  const assertPrepared = () => {
    signal?.throwIfAborted();
    assertOwned();
    if (!sameSessionTranscriptTargetBinding(target, sessionManager.getSessionTarget())) {
      throw new Error("Session manager target changed during live input preparation");
    }
  };
  assertPrepared();
  const readEntries = await prepareForeignLiveSessionPendingInputEntries(target, signal);
  assertPrepared();
  const entries = new Map<string, string>();
  const adopted = new Set<string>();
  let observing = false;
  return async (activeSession, currentUserIdempotencyKey) => {
    assertPrepared();
    const liveEntries = await readEntries();
    assertPrepared();
    for (const [id, key] of liveEntries) {
      entries.set(id, key);
    }
    if (!entries.size) {
      return undefined;
    }
    if (!observing) {
      observing = true;
      activeSession.subscribe((event) => {
        const key =
          event.type === "message_end" ? readUserIdempotencyKey(event.message) : undefined;
        if (key) {
          adopted.add(key);
        }
      });
    }
    const keys = new Set([...entries.values()].filter((key) => key !== currentUserIdempotencyKey));
    const omitInput = (messages: AgentMessage[]) =>
      messages.filter((message) => {
        const key = readUserIdempotencyKey(message);
        return !key || !keys.has(key) || adopted.has(key);
      });
    activeSession.agent.state.messages = omitInput(activeSession.agent.state.messages);
    return { ownsEntry: (entryId) => entries.has(entryId), omitInput };
  };
}
