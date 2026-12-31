import crypto from "node:crypto";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { resolveDefaultAgentId } from "../../agents/agent-scope-config.js";
import { MemoryFlushToolsUnavailableError } from "../../agents/agent-tools.memory-flush.js";
import { resolveBootstrapWarningSignaturesSeen } from "../../agents/bootstrap-budget.js";
import { usesCliDayMemory } from "../../agents/cli-runner/day-compaction.js";
import { resolveColdCacheCompaction } from "../../agents/embedded-agent-runner/cold-cache-compaction.js";
import { runEmbeddedAgentEntry } from "../../agents/embedded-agent-runner/run-entry.js";
import { createDeferredEmbeddedRunLifecycleManager } from "../../agents/embedded-agent-runner/run/deferred-lifecycle-owner.js";
import { combineMemoryCheckpointSignal } from "../../agents/embedded-agent-runner/run/memory-checkpoint.js";
import { emitInternalRunUsageDiagnostic } from "../../agents/internal-run-usage.js";
import {
  resolveCompatibleAgentRuntimeForProvider,
  resolveSessionRuntimeOverrideForProvider,
} from "../../agents/session-runtime-compat.js";
import type { InternalSessionEntry as SessionEntry } from "../../config/sessions.js";
import {
  resolveAgentIdFromSessionKey,
  resolveFreshSessionTotalTokens,
} from "../../config/sessions.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { emitAgentRunStatusEvent } from "../../infra/agent-run-status-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isMemoryFlushPlanNativeProviderOwned } from "../../plugins/memory-state.js";
import { CommandLane } from "../../process/lanes.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import type { ReplyPayload } from "../types.js";
import {
  followupOwnsNativeCompaction,
  followupUsesCliRuntime,
  resolveFollowupAgentRuntimeId,
  resolveFollowupContextTokens,
  resolveMemoryFlushSandbox,
  shouldEstimatePreflightTranscript,
} from "./agent-runner-memory-runtime.js";
import { resolveSessionCompactionTarget } from "./agent-runner-memory-target.js";
import {
  estimateContextTokensFromSessionTranscript,
  readSessionLogSnapshot,
} from "./agent-runner-memory-transcript-context.js";
import type { SessionCompactionRunParams } from "./agent-runner-memory.types.js";
import type { MemoryFlushResult, MemoryFlushRunParams } from "./agent-runner-memory.types.js";
import { buildRunEntrySelection } from "./agent-runner-run-params.js";
import {
  buildEmbeddedRunExecutionParams,
  buildModelResolveContext,
  buildRunEntryThinking,
} from "./agent-runner-utils.js";
import { runCliDayCompactionIfDue } from "./cli-day-compaction-run.js";
import {
  buildVisibleMemoryFlushFailure,
  resolveVisibleMemoryFlushErrorPayloads,
} from "./memory-flush-errors.js";
import { recordMemoryFlushFailure, recordMemoryFlushSuccess } from "./memory-flush-outcome.js";
import {
  isToolsMemoryFlushPlan,
  memoryFlushResultIsSilent,
  resolveMemoryFlushPlanForRun,
  type MemoryFlushPlanForRunResolution,
} from "./memory-flush-plan.js";
import {
  estimatePromptTokensForMemoryFlush,
  hasAlreadyFlushedForCurrentCompaction,
  resolveCompactionThreshold,
  resolveProjectedPromptTokens,
  shouldRunPreflightCompaction,
} from "./memory-flush.js";
import { startMemoryFlushStallGuard } from "./preflight-stall.js";
import { startFollowupRunPreAdoptionHeartbeat } from "./queue/lifecycle.js";
import { resolveFollowupAbortSignal } from "./queue/types.js";
import { incrementCompactionCount } from "./session-updates.js";

const memoryFlushLog = createSubsystemLogger("auto-reply/memory-flush");

const embeddedAgentRuntimeLoader = createLazyImportLoader(
  () => import("../../agents/embedded-agent.js"),
);
const memoryFlushPreparationLoader = createLazyImportLoader(
  () => import("./memory-flush-prepare.js"),
);

// Ordinary preflight is owned by the request boundary. Only optional background
// maintenance can condense completed days or summarize a prefix ahead of expiry.
export async function runSessionCompactionIfNeeded(
  params: SessionCompactionRunParams,
): Promise<SessionEntry | undefined> {
  const assertActive = () => {
    params.abortSignal?.throwIfAborted();
    if (params.authorize?.() === false) {
      throw new Error("Session compaction maintenance is no longer active");
    }
  };
  if (!params.sessionKey) {
    return params.sessionEntry;
  }

  let entry = params.sessionEntry ?? params.sessionStore?.[params.sessionKey];
  if (!entry?.sessionId) {
    return entry;
  }

  const runtimeParams = { ...params, sessionEntry: entry };
  assertActive();
  const compactionSessionKey = params.sessionKey;
  const { compactionStore, compactionTarget } = resolveSessionCompactionTarget({
    ...params,
    sessionKey: compactionSessionKey,
    entry,
  });
  const runtimeId = resolveFollowupAgentRuntimeId(runtimeParams);
  const isCli = followupUsesCliRuntime(runtimeParams, runtimeId);
  const ownsNativeCompaction = followupOwnsNativeCompaction(runtimeParams, runtimeId);
  if (isCli && usesCliDayMemory(entry)) {
    // A Claude Code conversation keeps today verbatim and earlier days as summaries. Only
    // background maintenance condenses it; a reply waits for that only when the last turn
    // ended above the budget (`holdsMessages`).
    if (!params.coldCacheAhead && !params.nearContextBudget) {
      return entry;
    }
    return await runCliDayCompactionIfDue({
      cfg: params.cfg,
      agentId: compactionTarget.agentId,
      sessionKey: params.sessionKey,
      storePath: compactionTarget.storePath,
      entry,
      sessionStore: compactionStore,
      // Heartbeat turns are Automations now; their runs never reach this reply path.
      isHeartbeat: false,
      nearContextBudget: params.nearContextBudget,
      onColdCacheNotDue: params.onColdCacheNotDue,
      onCompactionStart: params.onCompactionStart,
      abortSignal: params.abortSignal,
      assertActive,
    });
  }
  if (isCli || ownsNativeCompaction || runtimeId?.toLowerCase() === "codex") {
    return entry;
  }

  const contextWindowTokens = resolveFollowupContextTokens(runtimeParams, runtimeId);
  const freshPersistedTokens = resolveFreshSessionTotalTokens(entry);
  const coldCache = resolveColdCacheCompaction({
    cfg: params.cfg,
    provider: params.followupRun.run.provider,
    modelId: params.followupRun.run.model ?? params.defaultModel,
    agentId: compactionTarget.agentId,
  });
  if (
    !coldCache ||
    (freshPersistedTokens !== undefined && freshPersistedTokens < coldCache.minTokens)
  ) {
    return entry;
  }
  const transcriptUsageTokens = await estimateContextTokensFromSessionTranscript({
    ...compactionTarget,
    abortSignal: params.abortSignal,
    sessionId: entry.sessionId,
    contextWindowTokens,
  });
  assertActive();
  const tokenCountForCompaction = resolveProjectedPromptTokens(
    freshPersistedTokens,
    undefined,
    transcriptUsageTokens,
  );
  const lastModelCallAt = transcriptUsageTokens?.lastModelCallAt;
  const cacheIdleMs = lastModelCallAt === undefined ? undefined : Date.now() - lastModelCallAt;
  const cacheIdleDue =
    cacheIdleMs !== undefined &&
    coldCache !== undefined &&
    (params.coldCacheAhead
      ? coldCache.aheadMs !== undefined &&
        cacheIdleMs >= coldCache.aheadMs &&
        cacheIdleMs < coldCache.ttlMs
      : cacheIdleMs >= coldCache.ttlMs);
  const shouldCompactColdCache =
    coldCache !== undefined &&
    cacheIdleDue &&
    (tokenCountForCompaction ?? 0) >= coldCache.minTokens;

  if (params.coldCacheAhead && !shouldCompactColdCache) {
    if (
      coldCache?.aheadMs !== undefined &&
      cacheIdleMs !== undefined &&
      cacheIdleMs < coldCache.aheadMs &&
      (tokenCountForCompaction ?? 0) >= coldCache.minTokens
    ) {
      // A guest clock stepped back can make the idle time negative; stay within one lead.
      params.onColdCacheNotDue?.(
        Math.min(coldCache.aheadMs, Math.max(1, coldCache.aheadMs - cacheIdleMs)),
      );
    } else if (coldCache && cacheIdleMs !== undefined && cacheIdleMs >= coldCache.ttlMs) {
      // A paused VM wakes after the cache expired; the next turn compacts as before.
      memoryFlushLog.info("cold-cache early compaction skipped: fired after the cache expired");
    }
    return entry;
  }
  if (!shouldCompactColdCache || params.cfg.agents?.defaults?.compaction?.enabled === false) {
    return entry;
  }
  if (params.beforeCompaction) {
    const refreshed = await params.beforeCompaction(entry);
    assertActive();
    if (refreshed && refreshed.sessionId !== entry.sessionId) {
      return refreshed;
    }
    entry = refreshed ?? entry;
  }
  const stopHeartbeat = startFollowupRunPreAdoptionHeartbeat(
    params.followupRun,
    params.abortSignal,
  );
  try {
    params.onCompactionStart?.();
    assertActive();
    let expectedSession = entry;
    const runtime = await embeddedAgentRuntimeLoader.load();
    const result = await runtime.compactEmbeddedAgentSession(
      {
        sessionId: entry.sessionId,
        sessionKey: compactionSessionKey,
        sessionTarget: { ...compactionTarget, sessionId: entry.sessionId },
        sandboxSessionKey: params.runtimePolicySessionKey,
        allowGatewaySubagentBinding: true,
        messageChannel: params.followupRun.run.messageProvider,
        clientCaps: params.followupRun.run.clientCaps,
        conversationToolPolicy: params.followupRun.run.conversationToolPolicy,
        requesterOrigin: params.followupRun.run.requesterOrigin,
        conversationId: params.followupRun.run.conversationId,
        messageThreadId: params.followupRun.run.messageThreadId,
        operatorProfileId: params.followupRun.run.operatorProfileId,
        senderIsOwner: params.followupRun.run.senderIsOwner,
        groupId: entry.groupId ?? params.followupRun.run.groupId,
        groupChannel: entry.groupChannel ?? params.followupRun.run.groupChannel,
        groupSpace: entry.space ?? params.followupRun.run.groupSpace,
        senderId: params.followupRun.run.senderId,
        senderName: params.followupRun.run.senderName,
        senderUsername: params.followupRun.run.senderUsername,
        senderE164: params.followupRun.run.senderE164,
        inputProvenance: params.followupRun.run.inputProvenance,
        sessionFile: compactionSessionKey,
        workspaceDir: params.followupRun.run.workspaceDir,
        cwd: params.followupRun.run.cwd,
        agentDir: params.followupRun.run.agentDir,
        config: params.cfg,
        // Group session keys do not encode account identity, so without this the
        // preflight path resolves the root history limit after prompt preparation
        // already used the account limit.
        agentAccountId: params.followupRun.run.agentAccountId,
        conversationRoutePeerId: params.followupRun.run.conversationRoutePeerId,
        chatType: params.followupRun.run.chatType,
        // The session projection omits runtime catalogs; reuse this turn's hydrated selection.
        skillsSnapshot: params.followupRun.run.skillsSnapshot ?? entry.skillsSnapshot,
        provider: params.followupRun.run.provider,
        model: params.followupRun.run.model,
        authProfileId: params.followupRun.run.authProfileId,
        authProfileIdSource: params.followupRun.run.authProfileIdSource,
        sessionEntry: entry,
        agentHarnessId: params.agentHarnessId ?? runtimeId,
        modelSelectionLocked: entry.modelSelectionLocked === true,
        thinkLevel: params.followupRun.run.thinkLevel,
        bashElevated: params.followupRun.run.bashElevated,
        trigger: "budget",
        force: true,
        contextTokenBudget: contextWindowTokens,
        currentTokenCount: tokenCountForCompaction,
        ownerNumbers: params.followupRun.run.ownerNumbers,
        abortSignal: params.abortSignal,
      },
      {
        assertActive,
        sourceAuthority: { assertActive, operatorAuthority: params.followupRun.operatorAuthority },
        requestBudget: params.compactionRequestBudget,
        onCommitted: ({ entry: accepted }) => {
          expectedSession = accepted;
          compactionStore[compactionSessionKey] = accepted;
        },
      },
    );
    if (result.ok && result.compacted) {
      assertActive();
      await incrementCompactionCount({
        ...compactionTarget,
        sessionEntry: expectedSession,
        expectedSession,
        sessionStore: compactionStore,
        authorize: params.authorize,
        tokensAfter: result.result?.tokensAfter,
        compactionKind: result.compactionKind,
        transcriptByteCompactionLatch:
          result.compactionKind === "native-harness" ? undefined : null,
      });
    }
  } catch (error) {
    assertActive();
    memoryFlushLog.warn(
      "Cold-cache maintenance kept the conversation: " + formatErrorMessage(error),
    );
  } finally {
    stopHeartbeat?.();
  }
  return compactionStore[compactionSessionKey] ?? entry;
}

export async function runMemoryFlushIfNeeded(
  params: MemoryFlushRunParams,
): Promise<MemoryFlushResult> {
  const abortSignal = combineMemoryCheckpointSignal(
    resolveFollowupAbortSignal({
      abortSignal: params.replyOperation?.abortSignal ?? params.abortSignal,
      operatorAuthority: params.followupRun.operatorAuthority,
    }),
    params.attemptSignal,
  );
  const assertMemoryFlushCurrent = () => abortSignal?.throwIfAborted();
  const { writable: memoryFlushWritable, toolPolicy: sandboxToolPolicy } =
    await resolveMemoryFlushSandbox(params, assertMemoryFlushCurrent);

  const entry =
    params.sessionEntry ??
    (params.sessionKey ? params.sessionStore?.[params.sessionKey] : undefined);
  if (entry?.incognito === true || isIncognitoSessionKey(params.sessionKey)) {
    return { sessionEntry: entry, outcome: "skipped" };
  }
  const runtimeParams = { ...params, sessionEntry: entry };
  const runtimeId = resolveFollowupAgentRuntimeId(runtimeParams);
  const isCli =
    followupUsesCliRuntime(runtimeParams, runtimeId) ||
    followupOwnsNativeCompaction(runtimeParams, runtimeId);
  const canAttemptFlush = (memoryFlushWritable || isMemoryFlushPlanNativeProviderOwned()) && !isCli;
  if (!canAttemptFlush) {
    return { sessionEntry: entry, outcome: "skipped" };
  }

  const flushRunId = crypto.randomUUID();
  let flushRunRegistered = false;
  const recordFailure = (error: unknown) => recordMemoryFlushFailure(error, params, entry);
  const contextWindowTokens = Math.min(
    resolveFollowupContextTokens(runtimeParams, runtimeId),
    params.recoveryContextTokenBudget ?? Number.POSITIVE_INFINITY,
  );
  let memoryFlushResolution: MemoryFlushPlanForRunResolution | null;
  try {
    memoryFlushResolution = resolveMemoryFlushPlanForRun({ cfg: params.cfg, contextWindowTokens });
  } catch (error) {
    return await recordFailure(error);
  }
  if (!memoryFlushResolution) {
    return { sessionEntry: entry, outcome: "skipped" };
  }
  const memoryFlushPlan = memoryFlushResolution.plan;
  if (!isToolsMemoryFlushPlan(memoryFlushPlan) && !memoryFlushWritable) {
    return { sessionEntry: entry, outcome: "skipped" };
  }

  if (!entry || hasAlreadyFlushedForCurrentCompaction(entry)) {
    assertMemoryFlushCurrent();
    return { sessionEntry: entry, outcome: "skipped" };
  }
  const promptTokenEstimate = estimatePromptTokensForMemoryFlush(
    params.promptForEstimate ?? params.followupRun.prompt,
  );
  const persistedPromptTokens = resolveFreshSessionTotalTokens(entry);

  const flushThreshold = Math.max(
    0,
    resolveCompactionThreshold({
      contextWindowTokens,
      reserveTokensFloor: memoryFlushPlan.reserveTokensFloor,
    }) - Math.max(0, Math.floor(memoryFlushPlan.softThresholdTokens)),
  );

  const shouldReadTranscript = shouldEstimatePreflightTranscript(
    entry,
    params.sessionKey ?? params.followupRun.run.sessionKey,
    runtimeId,
    persistedPromptTokens,
  );

  const forceFlushTranscriptBytes = memoryFlushPlan.forceFlushTranscriptBytes;
  const sessionLogSnapshot = await readSessionLogSnapshot({
    agentId: params.followupRun.run.agentId,
    sessionId: params.followupRun.run.sessionId,
    sessionKey: params.sessionKey ?? params.followupRun.run.sessionKey,
    storePath: params.storePath,
    includeByteSize: asPositiveFiniteNumber(forceFlushTranscriptBytes) !== undefined,
    includeTurnTaint: true,
    includeUsage: shouldReadTranscript,
    abortSignal,
  });
  assertMemoryFlushCurrent();
  const transcriptByteSize = sessionLogSnapshot.byteSize;
  const shouldForceFlushByTranscriptSize =
    transcriptByteSize !== undefined && transcriptByteSize >= forceFlushTranscriptBytes;

  const transcriptUsageTokens = shouldReadTranscript
    ? await estimateContextTokensFromSessionTranscript(
        {
          agentId:
            params.followupRun.run.agentId ??
            resolveAgentIdFromSessionKey(params.sessionKey ?? params.followupRun.run.sessionKey),
          sessionId: entry.sessionId,
          sessionKey: params.sessionKey ?? params.followupRun.run.sessionKey,
          storePath: params.storePath,
          contextWindowTokens,
          abortSignal,
        },
        sessionLogSnapshot,
      )
    : undefined;
  assertMemoryFlushCurrent();
  const projectedTokenCount = resolveProjectedPromptTokens(
    asPositiveFiniteNumber(persistedPromptTokens),
    promptTokenEstimate,
    transcriptUsageTokens,
  );
  const tokenCountForFlush = asPositiveFiniteNumber(projectedTokenCount);

  const shouldFlushMemory =
    params.recoveryContextTokenBudget !== undefined ||
    params.compactionPending === true ||
    shouldRunPreflightCompaction({
      entry,
      tokenCount: tokenCountForFlush,
      threshold: flushThreshold,
    }) ||
    shouldForceFlushByTranscriptSize;

  if (!shouldFlushMemory) {
    return { sessionEntry: entry, outcome: "skipped" };
  }
  await params.beforeFlush?.();
  assertMemoryFlushCurrent();

  let bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
    entry?.systemPromptReport ??
      (params.sessionKey
        ? params.sessionStore?.[params.sessionKey]?.systemPromptReport
        : undefined),
  );
  let persistenceToolCallSucceeded = false;
  let preparedAttempt: Awaited<
    ReturnType<typeof import("./memory-flush-prepare.js").prepareMemoryFlushAttempt>
  >;
  try {
    assertMemoryFlushCurrent();
    const runtime = await memoryFlushPreparationLoader.load();
    preparedAttempt = await runtime.prepareMemoryFlushAttempt({
      ...params,
      sessionEntry: entry,
      flushRunId,
      resolution: memoryFlushResolution,
      sandboxToolPolicy,
      abortSignal,
      assertCurrent: assertMemoryFlushCurrent,
      recordPersistenceToolSuccess: () => {
        persistenceToolCallSucceeded = true;
      },
    });
  } catch (error) {
    return await recordFailure(error);
  }
  if (!preparedAttempt) {
    return { sessionEntry: entry, outcome: "skipped" };
  }
  const {
    writePath: memoryFlushWritePath,
    systemPrompt: flushSystemPrompt,
    selection,
    preparedRunAdmission,
    memorySession,
    memoryAudience: flushMemoryAudience,
    memoryFlushTools,
    maintenanceRun,
    sourcePolicySessionKey,
  } = preparedAttempt;
  const stallGuard = startMemoryFlushStallGuard(params, selection, abortSignal);
  const deferredLifecycle = createDeferredEmbeddedRunLifecycleManager({
    runId: flushRunId,
    sessionId: memorySession.sessionId,
    sessionKey: memorySession.sessionKey,
    sessionFile: memorySession.sessionFile,
    abortSignal: stallGuard?.signal ?? abortSignal,
  });
  const flushedCompactionCount = entry?.compactionCount ?? 0;
  let visibleErrorPayloads: ReplyPayload[] = [];
  const parentRunId = params.opts?.runId;
  if (parentRunId) {
    emitAgentRunStatusEvent({
      runId: parentRunId,
      sessionKey: params.sessionKey,
      phase: "memory_flushing",
    });
  }
  const stopHeartbeat = startFollowupRunPreAdoptionHeartbeat(params.followupRun, abortSignal);
  const replyOperationPhaseBeforeFlush = params.replyOperation?.phase;
  params.replyOperation?.setPhase("memory_flushing");
  try {
    if (params.sessionKey) {
      registerAgentRunContext(flushRunId, {
        sessionKey: memorySession.sessionKey,
        sessionId: memorySession.sessionId,
        verboseLevel: params.resolvedVerboseLevel,
        isControlUiVisible: false,
        projectSessionActive: false,
        projectSessionLifecycle: false,
        projectSessionMessages: false,
      });
      flushRunRegistered = true;
    }
    memoryFlushLog.debug("memory flush dispatched", {
      event: "memory_flush_dispatched",
      runId: flushRunId,
      sessionKey: memorySession.sessionKey,
      sessionId: memorySession.sessionId,
      sourceSessionKey: params.sessionKey,
      sourceSessionId: entry?.sessionId,
    });
    const pinnedHarnessId = resolveSessionPinnedHarnessId(entry);
    const flushExecution = await runEmbeddedAgentEntry({
      preparedRunAdmission,
      modelResolve: {
        prompt: memoryFlushPlan.prompt,
        awaitSessionDiffBaseline: params.followupRun.runObservers?.awaitSessionDiffBaseline,
        cwd: maintenanceRun.cwd,
        modelSelectionLocked: maintenanceRun.modelSelectionLocked,
        context: buildModelResolveContext({
          run: maintenanceRun,
          sessionCtx: {},
          hasRepliedRef: undefined,
          trigger: "memory",
        }),
      },
      selection: buildRunEntrySelection(selection, params.followupRun.run),
      identity: {
        runId: flushRunId,
        agentId: params.followupRun.run.agentId,
        sessionId: memorySession.sessionId,
        sessionKey: memorySession.sessionKey,
        lane: CommandLane.Main,
      },
      harness: {
        workspaceDir: params.followupRun.run.workspaceDir,
        sessionKey: sourcePolicySessionKey,
        preparation: { kind: "direct" },
        resolveRuntimeOverride: (provider) =>
          resolveSessionRuntimeOverrideForProvider({
            provider,
            entry: { agentRuntimeOverride: entry?.agentRuntimeOverride },
            cfg: params.cfg,
          }),
      },
      thinking: {
        ...buildRunEntryThinking(params.followupRun.run, entry?.thinkingLevel),
        runtimeSessionEntry: entry,
      },
      behavior: { kind: "maintenance" },
      sessionOverride: { kind: "preserve" },
      abortSignal: deferredLifecycle.signal,
      runCandidate: async (provider, model, runOptions) => {
        stallGuard?.setModel(provider, model);
        const sessionRuntimeOverride = runOptions.agentHarnessRuntimeOverride;
        const keepPin =
          !sessionRuntimeOverride ||
          (sessionRuntimeOverride === pinnedHarnessId && sessionRuntimeOverride !== "openclaw");
        const runBaseParams = await buildEmbeddedRunExecutionParams({
          run: {
            ...maintenanceRun,
            thinkLevel: runOptions.plan.thinkLevel,
            thinkingExplicit: runOptions.plan.thinkingExplicit,
          },
          sessionCtx: {},
          hasRepliedRef: undefined,
          provider,
          model,
          runId: flushRunId,
          promptCacheKey: params.opts?.promptCacheKey,
          cooldownProbe: runOptions,
        });
        const runtime = await embeddedAgentRuntimeLoader.load();
        const result = await runtime.runEmbeddedAgent({
          preparedRunAdmission,
          ...runBaseParams,
          requestedThinkLevel: runOptions.plan.requestedThinkLevel,
          awaitSessionDiffBaseline: params.followupRun.runObservers?.awaitSessionDiffBaseline,
          ...memorySession,
          ...stallGuard?.runObservers(deferredLifecycle.signal),
          agentHarnessId: keepPin
            ? resolveCompatibleAgentRuntimeForProvider({
                provider,
                runtime: pinnedHarnessId,
                cfg: params.cfg,
              })
            : undefined,
          agentHarnessRuntimeOverride: sessionRuntimeOverride,
          sandboxSessionKey: sourcePolicySessionKey,
          memoryAudience: flushMemoryAudience,
          allowGatewaySubagentBinding: true,
          silentExpected: true,
          allowEmptyAssistantReplyAsSilent: true,
          terminalReplyExpectation: "optional",
          trigger: "memory",
          contextTokenBudget: contextWindowTokens,
          memoryFlushWritePath,
          memoryFlushTools,
          initialTurnTainted:
            !params.followupRun.run.senderIsOwner || sessionLogSnapshot?.turnTainted === true,
          prompt: memoryFlushPlan.prompt,
          extraSystemPrompt: flushSystemPrompt,
          isFinalFallbackAttempt: runOptions.isFinalFallbackAttempt,
          resolvedModelSelection: runOptions.resolvedModelSelection,
          modelFallbacksOverride: runOptions.modelFallbacksOverride,
          bootstrapPromptWarningSignaturesSeen,
          bootstrapPromptWarningSignature: bootstrapPromptWarningSignaturesSeen.at(-1),
          abortSignal: deferredLifecycle.signal,
          onDeferredLifecycleOwner: deferredLifecycle.adopt,
          onDeferredLifecycleAbort: deferredLifecycle.abort,
          onRetryWait: deferredLifecycle.beginRetryWait,
          assistantErrorTranscript: runOptions.assistantErrorTranscript,
          authProfileFailurePolicy: runOptions.authProfileFailurePolicy,
          modelWorkState: runOptions.modelWorkState,
          onExecutionPhase: (info) => runOptions.observeMeteredPhase?.(info.phase),
          contextEngineLogicalTurnLease: runOptions.contextEngineLogicalTurnLease,
          onContextEngineTurnCandidate: runOptions.onContextEngineTurnCandidate,
        });
        visibleErrorPayloads = resolveVisibleMemoryFlushErrorPayloads(result.payloads);
        bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
          result.meta?.systemPromptReport,
        );
        return result;
      },
    });
    await emitInternalRunUsageDiagnostic(flushExecution.result, {
      config: params.cfg,
      agentId: params.followupRun.run.agentId ?? resolveDefaultAgentId(params.cfg),
      agentDir: params.followupRun.run.agentDir,
      sessionId: memorySession.sessionId,
      sessionKey: memorySession.sessionKey,
      provider: flushExecution.provider,
      model: flushExecution.model,
    });
    deferredLifecycle.signal.throwIfAborted();
    if (visibleErrorPayloads.length > 0) {
      throw buildVisibleMemoryFlushFailure(visibleErrorPayloads);
    }
    if (
      memoryFlushTools &&
      !persistenceToolCallSucceeded &&
      !memoryFlushResultIsSilent(flushExecution.result)
    ) {
      throw new Error("no persistence tool call succeeded");
    }
    return params.compactionPending
      ? { sessionEntry: entry, outcome: "completed" }
      : await recordMemoryFlushSuccess(params, flushedCompactionCount, entry);
  } catch (error) {
    if (error instanceof MemoryFlushToolsUnavailableError) {
      memoryFlushLog.debug(error.message);
      return { sessionEntry: entry, outcome: "skipped" };
    }
    return await recordFailure(stallGuard?.stall ?? error);
  } finally {
    stallGuard?.stop();
    stopHeartbeat?.();
    if (
      replyOperationPhaseBeforeFlush === "running" &&
      params.replyOperation?.phase === "memory_flushing"
    ) {
      params.replyOperation.setPhase("running");
    }
    if (parentRunId && !abortSignal?.aborted) {
      emitAgentRunStatusEvent({
        runId: parentRunId,
        sessionKey: params.sessionKey,
        phase: "preparing_context",
      });
    }
    await deferredLifecycle.complete();
    if (flushRunRegistered) {
      clearAgentRunContext(flushRunId);
    }
    preparedRunAdmission.close();
    preparedAttempt.release();
  }
}
