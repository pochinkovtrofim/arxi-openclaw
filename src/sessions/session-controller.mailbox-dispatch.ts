import {
  prepareNextDeliveryGroup,
  resolveFollowupDeliveryStorageKey,
} from "../auto-reply/reply/queue/delivery-context.js";
import { runOutsideAdmittedTurnScopes } from "../auto-reply/reply/queue/drain-admission-scope.js";
import { requiresIndividualCollectDrain } from "../auto-reply/reply/queue/envelope.js";
import { updateFollowupRetryHeartbeatsWithCustody } from "../auto-reply/reply/queue/pre-adoption-heartbeat.js";
import {
  FollowupRunDeferredError,
  isFollowupRunAborted,
  type FollowupRun,
} from "../auto-reply/reply/queue/types.js";
import { captureGatewayScopeMatcher } from "../gateway/session-runtime-scope.js";
import { computeBackoff, type BackoffPolicy } from "../infra/backoff.js";
import { notifyGatewayWorkMetricsChanged } from "../infra/gateway-work-metrics-events.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  isGatewayRestartDrainError,
  isGatewayRestartDraining,
  runWithGatewayDetachedWorkContinuation,
  waitForGatewayRestartFenceSettlement,
} from "../process/gateway-work-admission.js";
import { defaultRuntime } from "../runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { AgentDatabaseExecutionAdmissionClosedError } from "../state/agent-database-admission-error.js";
import { evaluateTurnAdmission, isMutationOwnedTurn } from "./session-controller.admission-rule.js";
import {
  holdsSessionControllerTurnOrder,
  type SessionControllerInput,
  type SessionControllerMailboxClaim,
  type SessionControllerMailbox,
} from "./session-controller.contracts.js";
import { logSessionControllerSourceClaim } from "./session-controller.diagnostics.js";
import {
  captureSessionControllerMailboxSummarySources as summaryCandidates,
  detachSessionControllerSummarySources,
} from "./session-controller.mailbox-cleanup.js";
import {
  settleSessionControllerSourceInjectionOrder,
  retireSessionControllerInput,
} from "./session-controller.mailbox-source.js";
import { sessionControllers, pruneSessionControllerEntry } from "./session-controller.state.js";

// Grouping only merges queued inputs into one turn. An input that cannot be grouped is
// prepared alone, which reads no capabilities, before its preparation is given up on.
const GROUPED_PREPARATION_ATTEMPTS = 3;
const PREPARATION_ATTEMPTS = 6;
const PREPARATION_BACKOFF_FLOOR_MS = 250;
const PREPARATION_BACKOFF: BackoffPolicy = {
  initialMs: 500,
  maxMs: 10_000,
  factor: 2,
  jitter: 0,
};

type MailboxSelection = {
  first: SessionControllerInput;
  priority: SessionControllerInput | undefined;
  sources: FollowupRun[];
  isSummary: boolean;
  prepareDelivery: boolean;
};

function readSelectionRefusal(
  mailbox: SessionControllerMailbox,
  first: SessionControllerInput,
  eligible: readonly SessionControllerInput[],
  admission: ReturnType<typeof evaluateTurnAdmission>,
): string | undefined {
  if (!admission.admitted) {
    return admission.reason;
  }
  if (first.retirementRequested) {
    return "retirement-requested";
  }
  if (first.phase !== "waiting") {
    return `input-${first.phase}`;
  }
  if (first.injection) {
    return "injection-pending";
  }
  if (first.withdrawalHolds > 0) {
    return "withdrawal-hold";
  }
  // Settled predecessors yield to the next steer before fallback dispatch;
  // an unresolved raw reservation still needs its earlier turn selected.
  if (eligible.find((input) => !input.claim && !input.injectionOrder.resolved)?.injection) {
    return "earlier-injection-pending";
  }
  if (
    eligible.some(
      (input) =>
        input.injection?.admitted || (input.policy.mode === "interrupt" && input.injection),
    )
  ) {
    return "injection-admitted";
  }
  if (first.ready || first.task) {
    return undefined;
  }
  if (first.payload === "unbound") {
    return "unbound-payload";
  }
  if (!mailbox.dispatchEnabled) {
    return "dispatch-disabled";
  }
  if (!mailbox.dispatch) {
    return "no-dispatch";
  }
  return first.source ? undefined : "no-source";
}

const resolveInputTurnKind = (input: SessionControllerInput) =>
  input.taskTurnKind ?? (input.custody.enqueued ? "queued_followup" : "visible");

/** People run before waiting results; after five in a row, the oldest input that can start goes. */
function selectNextInTurnOrder(
  mailbox: SessionControllerMailbox,
  eligible: readonly SessionControllerInput[],
): SessionControllerInput | undefined {
  // Only an input that can start now may pass; a held one must not stop the inputs before it.
  const canStart = (input?: SessionControllerInput) =>
    input?.phase === "waiting" &&
    !input.injection &&
    !input.withdrawalHolds &&
    !(mailbox.owner.followupBarrier && resolveInputTurnKind(input) === "queued_followup") &&
    (input.ready ||
      input.task ||
      // A pending restart holds queued inputs back, but not live ones.
      (input.source &&
        input.payload !== "unbound" &&
        mailbox.dispatchEnabled &&
        mailbox.dispatch &&
        !isGatewayRestartDraining()));
  const head = eligible[0];
  let index = eligible.findIndex((input) => input.fromPerson);
  const person = eligible[index];
  // An earlier input still being prepared may turn out to be a person's message; keep the old order.
  const unknownBefore = eligible
    .slice(0, index)
    .some((input) => input.phase === "preparing" && input.fromPerson === undefined);
  if (head?.phase !== "waiting" || !person || !canStart(person) || unknownBefore) {
    return head;
  }
  if (mailbox.personStreak >= 5) {
    return eligible.find(canStart);
  }
  // A collected turn still starts with the messages before this one that share its turn.
  const collectKey = (input?: SessionControllerInput) =>
    input?.source &&
    input.policy.mode === "collect" &&
    !input.ready &&
    !input.task &&
    canStart(input) &&
    !requiresIndividualCollectDrain(input.source)
      ? resolveFollowupDeliveryStorageKey(input.source)
      : undefined;
  const key = collectKey(person);
  if (!key) {
    return person;
  }
  while (collectKey(eligible[index - 1]) === key) {
    index--;
  }
  return eligible[index];
}

/** A restart can still be called off; then the mailbox picks again by itself. One wait per mailbox. */
function wakeMailboxAfterRestartFence(mailbox: SessionControllerMailbox): void {
  if (mailbox.restartWait) {
    return;
  }
  mailbox.restartWait = true;
  void runInDetachedAsyncContext(waitForGatewayRestartFenceSettlement)
    .then(() => {
      mailbox.restartWait = false;
      if (!isGatewayRestartDraining()) {
        mailbox.wake();
      }
    })
    .catch((error: unknown) => {
      defaultRuntime.error?.(
        "mailbox wake after restart failed for " + mailbox.key + ": " + String(error),
      );
    });
}

function selectSessionControllerMailbox(
  mailbox: SessionControllerMailbox,
): MailboxSelection | undefined {
  const { owner } = mailbox;
  const summaries = summaryCandidates(mailbox);
  const eligible = mailbox.entries.filter(
    (input) => input.phase !== "consumed" && holdsSessionControllerTurnOrder(input),
  );
  let priority = mailbox.priority;
  if (!priority) {
    for (const input of eligible) {
      const order = input.steer?.requestedAtSequence;
      if (order !== undefined && order < (priority?.steer?.requestedAtSequence ?? Infinity)) {
        priority = input;
      }
      if (!input.claim && !input.injectionOrder.resolved) {
        break;
      }
    }
  }
  const first =
    eligible.find((input) => isMutationOwnedTurn(owner, input)) ??
    priority ??
    selectNextInTurnOrder(mailbox, eligible);
  mailbox.selectionRefusal = undefined;
  if (!first) {
    return undefined;
  }
  if (!first.ready && !first.task && isGatewayRestartDraining()) {
    wakeMailboxAfterRestartFence(mailbox);
    mailbox.selectionRefusal = { reason: "gateway-draining", input: first };
    return undefined;
  }
  const admission = evaluateTurnAdmission(owner, {
    kind: resolveInputTurnKind(first),
    sessionKey: owner.key,
    registeredEntry: sessionControllers.get(owner.id),
    selectedInput: first,
  });
  const refusal = readSelectionRefusal(mailbox, first, eligible, admission);
  if (refusal) {
    mailbox.selectionRefusal = { reason: refusal, input: first };
    return undefined;
  }
  let sources = first.source ? [first.source] : [];
  const isSummary = !priority && first.source !== undefined && summaries.includes(first.source);
  const prepareDelivery = Boolean(
    !priority &&
    first.source &&
    !first.ready &&
    !first.task &&
    !requiresIndividualCollectDrain(first.source) &&
    (isSummary || first.policy.mode === "collect"),
  );
  if (prepareDelivery && first.source) {
    const context = resolveFollowupDeliveryStorageKey(first.source);
    const matchesGateway = captureGatewayScopeMatcher(getGatewayContextResolver(first));
    const candidates = isSummary ? summaries : mailbox.items;
    const start = candidates.indexOf(first.source);
    const firstIndex = eligible.indexOf(first);
    for (const candidate of candidates.slice(start + 1)) {
      const input = candidate.controllerInput;
      if (
        !input ||
        eligible[firstIndex + sources.length] !== input ||
        input.retirementRequested ||
        input.phase !== "waiting" ||
        input.injection ||
        input.ready ||
        input.task ||
        input.policy.mode !== first.policy.mode ||
        input.withdrawalHolds ||
        !matchesGateway(input) ||
        requiresIndividualCollectDrain(candidate) ||
        resolveFollowupDeliveryStorageKey(candidate) !== context
      ) {
        break;
      }
      sources.push(candidate);
    }
  }
  sources = sources.filter((source) => !isFollowupRunAborted(source));
  return { first, priority, sources, isSummary, prepareDelivery };
}

function clearDispatchTimer(mailbox: SessionControllerMailbox): void {
  if (mailbox.dispatchTimer !== undefined) {
    clearTimeout(mailbox.dispatchTimer);
    mailbox.dispatchTimer = undefined;
  }
}

function scheduleSessionControllerMailboxWake(
  mailbox: SessionControllerMailbox,
  delayMs: number,
): ReturnType<typeof setTimeout> {
  clearDispatchTimer(mailbox);
  mailbox.dispatchTimer = setTimeout(() => {
    mailbox.dispatchTimer = undefined;
    mailbox.wake();
  }, delayMs);
  return mailbox.dispatchTimer;
}

/** The only successor selector; capability preparation finishes before it creates a claim. */
export function pumpSessionControllerMailbox(mailbox: SessionControllerMailbox): void {
  if (mailbox.preparing) {
    return;
  }
  const selection = selectSessionControllerMailbox(mailbox);
  if (!selection) {
    clearDispatchTimer(mailbox);
    disposeSessionControllerMailbox(mailbox);
    return;
  }
  const { first, priority, sources } = selection;
  const delay =
    first.ready || first.task || priority
      ? 0
      : Math.max(0, mailbox.lastEnqueuedAt + mailbox.debounceMs - performance.now());
  if (delay > 0) {
    scheduleSessionControllerMailboxWake(mailbox, delay);
    return;
  }
  clearDispatchTimer(mailbox);
  if (first.source && sources.length === 0) {
    first.payload = "unbound";
    retireSessionControllerInput(first);
    return;
  }
  mailbox.stalled = false;
  if (selection.prepareDelivery) {
    const failures = countPreparationFailures(mailbox, first);
    void prepareSessionControllerMailboxSelection(
      mailbox,
      failures < GROUPED_PREPARATION_ATTEMPTS
        ? selection
        : { ...selection, sources: sources.slice(0, 1) },
    );
  } else {
    claimSessionControllerMailboxSelection(mailbox, selection);
  }
}

function countPreparationFailures(
  mailbox: SessionControllerMailbox,
  input: SessionControllerInput,
): number {
  return mailbox.preparationFailures?.input === input ? mailbox.preparationFailures.count : 0;
}

async function prepareSessionControllerMailboxSelection(
  mailbox: SessionControllerMailbox,
  selection: MailboxSelection,
): Promise<void> {
  mailbox.preparing = true;
  const generation = mailbox.abortController;
  const matchesGateway = captureGatewayScopeMatcher(getGatewayContextResolver(selection.first));
  let currentSelection = selection;
  const assertCurrent = () => {
    const current = selectSessionControllerMailbox(mailbox);
    if (
      generation !== mailbox.abortController ||
      generation.signal.aborted ||
      mailbox.owner.mailbox !== mailbox ||
      !matchesGateway(selection.first) ||
      !current ||
      current.first !== selection.first ||
      current.priority !== selection.priority ||
      current.isSummary !== selection.isSummary ||
      current.prepareDelivery !== selection.prepareDelivery ||
      selection.sources.some((source, index) => current.sources[index] !== source)
    ) {
      throw new FollowupRunDeferredError("Mailbox selection changed during delivery preparation");
    }
    for (const source of selection.sources) {
      source.controllerInput?.abortSignal.throwIfAborted();
      source.controllerInput?.sourceAdapter?.authority?.assertCurrent?.();
    }
    currentSelection = current;
  };
  const { first } = selection;
  let retry = true;
  let deferred = false;
  let failure: unknown;
  let preparedSelection: MailboxSelection | undefined;
  let abandonFirst = false;
  let retryDelayMs: number | undefined;
  try {
    const prepared = await withPluginRuntimeGatewayContextResolver(
      getGatewayContextResolver(selection.first),
      () =>
        runWithGatewayDetachedWorkContinuation(
          () =>
            runOutsideAdmittedTurnScopes(() =>
              prepareNextDeliveryGroup(() => selection.sources, assertCurrent),
            ),
          "session:mailbox-preparation",
        ),
      { inheritRequestScope: false },
    );
    prepared.assertCurrent();
    preparedSelection = { ...currentSelection, sources: prepared.items };
  } catch (error) {
    failure = error;
    deferred = error instanceof FollowupRunDeferredError;
    updateFollowupRetryHeartbeatsWithCustody(
      error,
      selection.sources,
      (source) => source.controllerClaim?.custody ?? source.controllerInput!.custody,
    );
    mailbox.lastEnqueuedAt = performance.now();
    retry = !(error instanceof AgentDatabaseExecutionAdmissionClosedError);
    if (!deferred) {
      if (isGatewayRestartDrainError(error)) {
        mailbox.dispatchEnabled = false;
        retry = false;
      } else {
        defaultRuntime.error?.(
          "mailbox delivery preparation failed for " + mailbox.key + ": " + String(error),
        );
      }
    }
    if (retry && mailbox.owner.mailbox === mailbox && !mailbox.claim) {
      if (deferred) {
        retryDelayMs = Math.max(1, mailbox.debounceMs);
      } else {
        const count = countPreparationFailures(mailbox, first) + 1;
        if (count < PREPARATION_ATTEMPTS) {
          mailbox.preparationFailures = { input: first, count };
          const backoffMs = computeBackoff(PREPARATION_BACKOFF, count);
          retryDelayMs = Math.max(PREPARATION_BACKOFF_FLOOR_MS, backoffMs, mailbox.debounceMs);
        } else {
          defaultRuntime.error?.(
            `mailbox input abandoned for ${mailbox.key} after ${count} failed delivery preparations: ${String(failure)}`,
          );
          mailbox.preparationFailures = undefined;
          abandonFirst = true;
        }
      }
    }
  } finally {
    if (abandonFirst && mailbox.owner.mailbox === mailbox && !mailbox.claim) {
      clearDispatchTimer(mailbox);
      // Keep mailbox.preparing and mailbox.clearing set while retiring `first` so
      // retirement's synchronous wake() cannot re-enter mid-settlement.
      const wasClearing = mailbox.clearing;
      mailbox.clearing = true;
      try {
        if (
          first.mailbox === mailbox &&
          mailbox.entries.includes(first) &&
          first.phase !== "consumed" &&
          (!first.claim || first.claim.released)
        ) {
          detachSessionControllerSummarySources(mailbox, (source) => source === first.source);
          for (const [key, record] of mailbox.recentSources) {
            if (record.inputInstance === first.instance && !first.custody.adopted) {
              mailbox.recentSources.delete(key);
            }
          }
          // Abandonment returns a durable input to its ingress, which owns replay and dead-lettering.
          first.custody.failure ??= failure;
          retireSessionControllerInput(first);
        }
      } finally {
        mailbox.clearing = wasClearing;
      }
    }
    mailbox.preparing = false;
  }
  if (preparedSelection) {
    claimSessionControllerMailboxSelection(mailbox, preparedSelection);
  } else if (abandonFirst) {
    mailbox.wake();
  } else if (retryDelayMs !== undefined && mailbox.owner.mailbox === mailbox && !mailbox.claim) {
    scheduleSessionControllerMailboxWake(mailbox, retryDelayMs).unref?.();
  }
}

function claimSessionControllerMailboxSelection(
  mailbox: SessionControllerMailbox,
  { first, sources, isSummary }: MailboxSelection,
): void {
  const inputs = sources.length ? sources.map((source) => source.controllerInput!) : [first];
  const claim: SessionControllerMailboxClaim = {
    mailbox,
    inputs,
    sources,
    summary: isSummary,
    custody: {},
    released: false,
    settlement: createDeferredCore(),
    abortController: new AbortController(),
  };
  bindGatewayContextResolver(claim, getGatewayContextResolver(first));
  mailbox.claim = claim;
  mailbox.preparationFailures = undefined;
  const otherWaits = mailbox.entries.some(
    (input) => !input.fromPerson && input.phase === "waiting" && !inputs.includes(input),
  );
  const people = inputs.filter((input) => input.fromPerson).length;
  // One put-back is free; inputs that keep failing to start must let others run.
  if (!inputs.some((input) => input.putBack)) {
    claim.personStreakBefore = mailbox.personStreak;
  }
  mailbox.personStreak = people && otherWaits ? mailbox.personStreak + people : 0;
  if (mailbox.priority === first) {
    mailbox.priority = undefined;
  }
  for (const input of inputs) {
    settleSessionControllerSourceInjectionOrder(input, false);
    input.phase = "claimed";
    input.claim = claim;
    logSessionControllerSourceClaim(input, "selected");
  }
  notifyGatewayWorkMetricsChanged(first.mailbox.owner.aliases);
  if (first.ready) {
    first.ready(claim);
  } else if (first.task) {
    first.task(claim);
  } else {
    void mailbox.dispatch!(claim);
  }
}

function disposeSessionControllerMailbox(mailbox: SessionControllerMailbox): void {
  const now = Date.now();
  for (const [key, value] of mailbox.recentSources) {
    if (value.expires <= now) {
      mailbox.recentSources.delete(key);
    }
  }
  if (mailbox.entries.length || mailbox.claim || mailbox.priority || mailbox.droppedCount) {
    return;
  }
  mailbox.dispatch = undefined;
  mailbox.dispatchEnabled = false;
  mailbox.lastRun = undefined;
  mailbox.preparationFailures = undefined;
  clearTimeout(mailbox.dispatchTimer);
  mailbox.dispatchTimer = undefined;
  clearTimeout(mailbox.dedupeTimer);
  mailbox.dedupeTimer = undefined;
  if (mailbox.recentSources.size) {
    const expires = Math.min(...[...mailbox.recentSources.values()].map((value) => value.expires));
    // Receipt maintenance outlives the completed turn and must not retain its async context.
    mailbox.dedupeTimer = runInDetachedAsyncContext(() =>
      setTimeout(
        () => {
          mailbox.dedupeTimer = undefined;
          disposeSessionControllerMailbox(mailbox);
        },
        Math.max(1, expires - now),
      ),
    );
    mailbox.dedupeTimer.unref?.();
    return;
  }
  if (mailbox.owner.mailbox === mailbox) {
    mailbox.owner.mailbox = undefined;
  }
  pruneSessionControllerEntry(mailbox.owner);
}
