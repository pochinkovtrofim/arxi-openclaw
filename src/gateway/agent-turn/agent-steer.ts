import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  GatewayErrorDetailCodes,
  type AgentSteerParams,
  type AgentSteerResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { getRuntimeConfig } from "../../config/io.js";
import { matchCliTranscriptRun } from "../../config/sessions/cli-session-binding.js";
import {
  resolveExplicitSessionStorePathForScope,
  resolveSessionStorePathCore,
} from "../../config/sessions/paths.js";
import { readSessionSubmittedInput } from "../../config/sessions/session-pending-input-source.js";
import type { PendingInputScope } from "../../config/sessions/session-pending-input-store.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { readPersistedMediaFacts } from "../../media/media-facts.js";
import { replyMessageInjectionTargetOwner } from "../../sessions/session-controller.contracts.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { captureReplyMessageInjectionTarget } from "../../sessions/session-controller.message-injection.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.state.js";
import { steerSessionControllerOperation } from "../../sessions/session-controller.steer.js";
import {
  isFinalToolReplyMessage,
  isFinishedReplyEventForRun,
} from "../../sessions/transcript-visible-record.js";
import {
  buildRunUserTurnIdempotencyKey,
  createUserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import {
  normalizePersistedSteerTargetRunId,
  readRunOfUserTurnKey,
} from "../../sessions/user-turn-transcript.metadata.js";
import { extractFirstTextBlock } from "../../shared/chat-message-content.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { resolveSessionRuntimeCwd } from "../server-methods/agent-session-reset.js";
import { expirePluginApprovalsForOwnerInput } from "../server-methods/approval-run-cancellation.js";
import { gatewayClientSenderFields } from "../server-methods/gateway-client-identity.js";
import type { GatewayClient, GatewayRequestContext } from "../server-methods/shared-types.js";
import { readSessionTranscriptBoundedMessageTailPageAsync } from "../session-transcript-readers.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils.js";
import { formatForLog } from "../ws-log.js";
import { prepareAgentSteerContent, type AgentSteerContentContext } from "./agent-steer-content.js";
import type { AgentTurnIo } from "./types.js";

const DEDUPE_PREFIX = "steer:";
const inFlight = new Map<string, { identity: string; result: Promise<AgentSteerResult> }>();

export class AgentSteerRequestError extends Error {}

type AgentSteerContext = AgentSteerContentContext &
  Pick<GatewayRequestContext, "dedupe" | "pluginApprovalManager">;

/**
 * A message the run confirmed reading is answered by that run. When the host
 * lost the steer receipt and falls back to `agent` with the same key, it gets
 * the steered run back instead of a second turn; a steer still settling makes
 * the fallback retry later. An unconfirmed steer runs again as its own turn.
 */
export function replaySteeredAgentTurn(params: {
  idempotencyKey: string;
  context: Pick<GatewayRequestContext, "dedupe">;
  io: Pick<AgentTurnIo, "emitAcceptance">;
}): boolean {
  if (inFlight.has(params.idempotencyKey)) {
    params.io.emitAcceptance([
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, "agent.steer for this message is still settling", {
        retryable: true,
      }),
    ]);
    return true;
  }
  const steered = params.context.dedupe.get(DEDUPE_PREFIX + params.idempotencyKey)?.payload as
    | AgentSteerResult
    | undefined;
  if (steered?.status !== "steered" || steered.transcriptCommit === "unconfirmed") {
    return false;
  }
  params.io.emitAcceptance(
    [true, { runId: steered.runId, status: "ok", steered: true }, undefined],
    {
      cached: true,
      runId: steered.runId,
    },
  );
  return true;
}

type AnsweredMessage = {
  idempotencyKey: string;
  scope: PendingInputScope;
  entry: InternalSessionEntry;
  context: Pick<GatewayRequestContext, "dedupe" | "logGateway">;
};

/** The run that answers a message, and whether its reply has reached the host yet. */
type FinishedAnswer = { runId: string; arrived: boolean };

/**
 * A restart forgets the receipt above and every finished run, but the transcript keeps
 * the joined message and the reply, and the session keeps the delivery of the last reply.
 * An answer that arrived is `settled`: this Gateway never ran that run, so nobody can
 * wait for it. While the delivery queue still holds it, the caller keeps the message and
 * asks again; the detail code says that this wait is not a stuck Gateway. On any doubt the message runs, since a repeat beats a loss.
 */
export async function replayAnsweredMessage(
  params: AnsweredMessage & { io: Pick<AgentTurnIo, "emitAcceptance"> },
): Promise<boolean> {
  const answer = await findFinishedAnswer(params).catch((error: unknown) => {
    params.context.logGateway.warn(
      `agent replay from the transcript failed: ${formatForLog(error)}`,
    );
    return undefined;
  });
  if (!answer) {
    return false;
  }
  const { runId, arrived } = answer;
  if (!arrived) {
    params.io.emitAcceptance([
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, "the reply to this message is still being delivered", {
        retryable: true,
        retryAfterMs: 1000,
        details: { code: GatewayErrorDetailCodes.OUTBOUND_DELIVERY_QUEUED },
      }),
    ]);
    return true;
  }
  const steered = runId === params.idempotencyKey ? {} : { steered: true };
  params.io.emitAcceptance([true, { runId, status: "ok", ...steered, settled: true }, undefined], {
    cached: true,
    runId,
  });
  return true;
}

type RejoinedMessages = {
  texts: string[];
  /** Gives the senders of those messages this run back instead of a second turn. */
  confirm: () => void;
};

/**
 * A run cut short by a restart starts again under the same id, while the messages that
 * joined it are only in the transcript. This is the one place that decides whether the
 * run still owes them a reply; every harness then puts them to its model in its own way.
 */
export async function rejoinSteeredMessages(params: {
  runId: string;
  scope: PendingInputScope;
  entry: InternalSessionEntry;
  context: Pick<GatewayRequestContext, "dedupe" | "logGateway">;
}): Promise<RejoinedMessages | undefined> {
  const { runId, scope, entry, context } = params;
  if (lastStartedRun(entry) !== runId) {
    return undefined;
  }
  const waiting = await readUnansweredSteers(scope, runId).catch((error: unknown) => {
    context.logGateway.warn(
      `agent.steer rejoin from the transcript failed: ${formatForLog(error)}`,
    );
    return [];
  });
  const joined = waiting.filter(({ key }) => !context.dedupe.has(`agent:${key}`));
  if (joined.length === 0) {
    return undefined;
  }
  return {
    texts: joined.map(({ text }) => text),
    confirm: () => {
      const payload: AgentSteerResult = { status: "steered", runId };
      for (const { key } of joined) {
        context.dedupe.set(DEDUPE_PREFIX + key, { ts: Date.now(), ok: true, payload });
      }
    },
  };
}

/**
 * Every message that joined the run, unless a finished reply of the run follows the last one.
 * The transcript gives back only text, so from the first message with files on they stay with
 * the host, which sends them again in order.
 * A run that had sent its reply with a tool owes nothing more: those messages run on their own.
 */
async function readUnansweredSteers(scope: PendingInputScope, runId: string) {
  // The run may have worked for long after the message joined, and it starts again only once.
  const tail = await readSessionTranscriptBoundedMessageTailPageAsync(scope, {
    offset: 0,
    maxMessages: 2_000,
    maxBytes: 4 * 1024 * 1024,
    readOnly: true,
  });
  const steers: { key: string; text: string }[] = [];
  const opening = buildRunUserTurnIdempotencyKey(runId);
  let repliedWithTool = false;
  let answered = false;
  let withFiles = false;
  for (const { event } of tail.events) {
    const message = asOptionalRecord(asOptionalRecord(event)?.message);
    if (!message) {
      continue;
    }
    if (message.idempotencyKey === opening) {
      repliedWithTool = false;
    }
    repliedWithTool ||= isFinalToolReplyMessage(message);
    if (matchCliTranscriptRun(message, runId) === "steer") {
      const key = readRunOfUserTurnKey(message.idempotencyKey);
      const text = extractFirstTextBlock(message)?.trim();
      if (key && text) {
        withFiles ||= Boolean(readPersistedMediaFacts(message)?.length);
        if (!withFiles) {
          steers.push({ key, text });
        }
        answered = false;
      }
    } else {
      answered ||= isFinishedReplyEventForRun(event, runId);
    }
  }
  return answered || repliedWithTool ? [] : steers;
}

/** Nothing vouches for a reply that never reached the queue or whose delivery failed. */
function readReplyDelivery(
  { deliveries = [] }: NonNullable<InternalSessionEntry["pendingFinalDelivery"]>,
  runId: string,
): FinishedAnswer | undefined {
  if (deliveries.some(({ state }) => state === "queued")) {
    return { runId, arrived: false };
  }
  const arrived = deliveries.length > 0 && deliveries.every(({ state }) => state === "delivered");
  return arrived ? { runId, arrived } : undefined;
}

function lastStartedRun(entry: InternalSessionEntry): string | undefined {
  return entry.lifecycleRunId ?? entry.lastRunId;
}

async function findFinishedAnswer({
  idempotencyKey,
  scope,
  entry,
  context,
}: AnsweredMessage): Promise<FinishedAnswer | undefined> {
  const lastReply = entry.pendingFinalDelivery;
  if (lastReply?.sourceRunId === idempotencyKey) {
    return readReplyDelivery(lastReply, idempotencyKey);
  }
  const joined = await readSessionSubmittedInput(
    scope,
    buildRunUserTurnIdempotencyKey(idempotencyKey),
    { includeSource: true },
  );
  const joinedSeq = joined?.messageSeq;
  const runId = normalizePersistedSteerTargetRunId(joined?.message["__openclaw"]?.steerTargetRunId);
  if (!joined || joinedSeq === undefined || !runId) {
    return undefined;
  }
  // A cut-short run starts again under the same id, and nothing proves that it read the message.
  const ranAgain =
    context.dedupe.has(`agent:${runId}`) ||
    (lastStartedRun(entry) === runId &&
      entry.startedAt !== undefined &&
      entry.startedAt > joined.message.timestamp);
  if (ranAgain) {
    return undefined;
  }
  const tail = await readSessionTranscriptBoundedMessageTailPageAsync(scope, {
    offset: 0,
    maxMessages: 64,
    maxBytes: 256 * 1024,
    readOnly: true,
  });
  const answered = tail.events.some(
    ({ event, seq }) => seq > joinedSeq && isFinishedReplyEventForRun(event, runId),
  );
  if (!answered) {
    return undefined;
  }
  // A message with files and those behind it stay out of a run that starts again. Once one of
  // them has run on its own, the reply of that run proves nothing for any of them.
  const messages = tail.events.flatMap(({ event, seq }) => {
    const message = asOptionalRecord(asOptionalRecord(event)?.message);
    return message ? [{ message, seq }] : [];
  });
  const upToHere = new Set([idempotencyKey]);
  for (const { message, seq } of messages) {
    const key = readRunOfUserTurnKey(message.idempotencyKey);
    if (key && seq < joinedSeq && matchCliTranscriptRun(message, runId) === "steer") {
      upToHere.add(key);
    }
  }
  const ranOnItsOwn = [...upToHere].some(
    (key) =>
      lastStartedRun(entry) === key ||
      messages.some(
        ({ message }) =>
          message.role === "assistant" && matchCliTranscriptRun(message, key) === "turn",
      ),
  );
  if (ranOnItsOwn) {
    return undefined;
  }
  // A run clears the mark of its own delivered reply; an older mark does not name its run.
  return lastReply && (lastReply.sourceRunId ?? runId) === runId
    ? readReplyDelivery(lastReply, runId)
    : { runId, arrived: true };
}

function notSteerable(reason: string, extra?: { activeRunId?: string }): AgentSteerResult {
  return { status: "not_steerable", reason, ...extra };
}

/**
 * Adds a follow-up message to the active run the host is already waiting on,
 * so that run produces one answer to both messages. Anything that cannot be
 * steered returns `not_steerable` without starting a run or writing the
 * transcript; the host then sends the message through `agent` as usual.
 */
export async function steerActiveAgentRun(params: {
  request: AgentSteerParams;
  client: GatewayClient | null;
  context: AgentSteerContext;
}): Promise<AgentSteerResult> {
  const { request, client, context } = params;
  // Only the local host that started the run may continue it. Internal runtime
  // clients (plugin subagents, nested runs) never hold this authority.
  if (
    client?.internal?.isLocalClient !== true ||
    !hasGatewayAdminScope(client) ||
    client.internal.agentRunTracking !== undefined ||
    client.internal.agentRuntimeIdentity !== undefined
  ) {
    throw new AgentSteerRequestError("agent.steer requires the trusted local host");
  }
  const identity = sha256Hex(
    JSON.stringify([
      request.sessionKey,
      request.agentId ?? "",
      request.expectedRunId,
      request.message,
      ...(request.attachments?.length ? [sha256Hex(JSON.stringify(request.attachments))] : []),
    ]),
  );
  const done = context.dedupe.get(DEDUPE_PREFIX + request.idempotencyKey);
  if (done) {
    const answer = done.payload as AgentSteerResult;
    // A message that rejoined its run came from the transcript, without the original request.
    const sameRequest = done.requestIdentity
      ? done.requestIdentity === identity
      : answer.status === "steered" && answer.runId === request.expectedRunId;
    if (!sameRequest) {
      throw new AgentSteerRequestError("agent.steer idempotencyKey was reused for another message");
    }
    return answer;
  }
  // A message that already started its own run is not a follow-up anymore.
  if (context.dedupe.get(`agent:${request.idempotencyKey}`)) {
    return notSteerable("idempotency_key_dispatched");
  }
  const pending = inFlight.get(request.idempotencyKey);
  if (pending) {
    if (pending.identity !== identity) {
      throw new AgentSteerRequestError("agent.steer idempotencyKey was reused for another message");
    }
    return pending.result;
  }
  const result = steer(request, client, context, identity);
  inFlight.set(request.idempotencyKey, { identity, result });
  try {
    return await result;
  } finally {
    inFlight.delete(request.idempotencyKey);
  }
}

async function steer(
  request: AgentSteerParams,
  client: GatewayClient,
  context: AgentSteerContext,
  identity: string,
): Promise<AgentSteerResult> {
  const cfg = getRuntimeConfig();
  const loaded = await loadGatewaySessionEntryReadOnlyInWorker({
    cfg,
    key: request.sessionKey,
    ...(request.agentId ? { agentId: request.agentId } : {}),
    excludeInternalEffects: true,
  });
  const sessionKey = loaded.canonicalKey;
  const sessionId = normalizeOptionalString(loaded.entry?.sessionId);
  if (!sessionKey || !sessionId || !loaded.entry) {
    return notSteerable("no_session");
  }
  const agentId = loaded.agentId;
  const senderIsOwner = hasGatewayAdminScope(client);
  const findTarget = () => {
    const operation = getSessionControllerOperation(
      sessionKey,
      captureSessionTarget({
        storeScope:
          resolveExplicitSessionStorePathForScope({ agentId, sessionKey }) ??
          resolveSessionStorePathCore(cfg.session?.store, { agentId }),
        sessionKey,
        agentId,
      }),
    );
    const target = captureReplyMessageInjectionTarget(operation);
    if (!operation || !target?.runId) {
      return { refusal: notSteerable("no_active_run") };
    }
    // The host names the run it is waiting on. A scheduled or background run in
    // the same session never absorbs the Owner's message.
    if (target.runId !== request.expectedRunId) {
      return { refusal: notSteerable("run_mismatch", { activeRunId: target.runId }) };
    }
    return { operation, target, steeredRunId: target.runId };
  };
  if (request.attachments?.length) {
    const { refusal } = findTarget();
    if (refusal) {
      return refusal;
    }
  }
  const content = await prepareAgentSteerContent({
    request,
    cfg,
    context,
    sessionKey,
    agentId,
    entry: loaded.entry,
  });
  if ("refused" in content) {
    return notSteerable(content.refused, { activeRunId: request.expectedRunId });
  }
  const recorder = createUserTurnTranscriptRecorder({
    input: {
      ...content.transcript,
      timestamp: Date.now(),
      idempotencyKey: buildRunUserTurnIdempotencyKey(request.idempotencyKey),
      ...gatewayClientSenderFields(client),
      senderIsOwner,
    },
    target: async () => {
      const latest = await loadGatewaySessionEntryReadOnlyInWorker({
        cfg,
        key: sessionKey,
        agentId,
        excludeInternalEffects: true,
      });
      if (!latest.entry || latest.entry.sessionId?.trim() !== sessionId) {
        return undefined;
      }
      return {
        sessionId,
        expectedSessionId: sessionId,
        sessionKey,
        sessionEntry: latest.entry,
        sessionStore: latest.store,
        storePath: latest.storePath,
        agentId,
        cwd: resolveSessionRuntimeCwd({ sessionEntry: latest.entry }),
        config: latest.cfg,
      };
    },
    errorContext: "gateway agent steer transcript",
    beforeMessageWrite: runAgentHarnessBeforeMessageWriteHook,
    onPersistenceError: (error) => {
      context.logGateway.warn(
        `gateway agent steer transcript persistence failed: ${formatForLog(error)}`,
      );
    },
  });
  // Operation lookup, target capture and the steer call share one synchronous
  // turn, so the run checked below is exactly the run that is steered.
  const found = findTarget();
  if (found.refusal) {
    await content.discard();
    return found.refusal;
  }
  const { operation, target, steeredRunId } = found;
  // The follow-up continues the turn under that turn's own authority: the host
  // admitted both messages for the same requester and conversation, and the
  // expected run id above binds the steer to exactly that turn.
  const activeFingerprint = normalizeOptionalString(
    target[replyMessageInjectionTargetOwner].toolAuthorityFingerprint,
  );
  if (!activeFingerprint) {
    await content.discard();
    return notSteerable("injection_unavailable", { activeRunId: steeredRunId });
  }
  // The run may sit in an approval wait and read the message only after it (Claude
  // Code reads queued input between tool rounds). Once the run holds the message,
  // waits that opted in end as their timeout would, so the Owner is answered now.
  const endOwnerInputApprovals = () => {
    const manager = context.pluginApprovalManager;
    if (!manager) {
      return;
    }
    const expired = expirePluginApprovalsForOwnerInput({ manager, runId: steeredRunId });
    void expired.catch((error: unknown) => {
      context.logGateway.warn(`agent.steer owner-input approvals failed: ${formatForLog(error)}`);
    });
  };
  // An uncertain receipt is indeterminate: the run keeps its answer and the host reports the gap.
  const finalized = await steerSessionControllerOperation({
    operation,
    text: content.message,
    abortOnUnconfirmedTranscript: false,
    options: {
      isInboundUserMessage: true,
      hostAdmitted: true,
      ...(content.images ? { images: content.images } : {}),
      ...(content.imageOrder ? { imageOrder: content.imageOrder } : {}),
      ...(content.media?.length ? { media: content.media } : {}),
      steeringMode: "all",
      toolAuthorityFingerprint: activeFingerprint,
      waitForTranscriptCommit: true,
      userTurnTranscriptRecorder: recorder,
      debounceMs: 0,
      // An own property like a user turn; the agent RPC never negotiates gateway suggestions.
      taskSuggestionDeliveryMode: undefined,
      onQueueSubmitted: endOwnerInputApprovals,
    },
  });
  if (finalized.status === "rejected") {
    context.logGateway.info(
      `agent.steer not steerable: reason=${finalized.reason} runId=${steeredRunId}`,
    );
    await content.discard();
    return notSteerable(finalized.reason, { activeRunId: steeredRunId });
  }
  const runId = normalizeOptionalString(finalized.targetRunId) ?? steeredRunId;
  // The run answers what it has read even when the transcript lost it: run again, the message
  // could send or order the same thing twice.
  const unconfirmed = finalized.status === "indeterminate" && !finalized.inputRead;
  const payload: AgentSteerResult = {
    status: "steered",
    runId,
    ...(unconfirmed ? { transcriptCommit: "unconfirmed" as const } : {}),
  };
  context.dedupe.set(DEDUPE_PREFIX + request.idempotencyKey, {
    ts: Date.now(),
    ok: true,
    payload,
    requestIdentity: identity,
  });
  return payload;
}
