import {
  bootstrapHarnessContextEngine,
  buildAgentHookContextChannelFields,
  buildHarnessContextEngineRuntimeContext,
  CODEX_APP_SERVER_CONTEXT_ENGINE_HOST,
  embeddedAgentLog,
  getAgentHarnessHookRunner,
  isHostScopedAgentToolActive,
  resolveContextEngineOwnerPluginId,
  runHarnessContextEngineMaintenance,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  buildCodexOpenClawPromptContext,
  prepareCodexWatchedSessionsContext,
  readMirroredSessionHistoryMessages,
  renderCodexSkillsInstructions,
} from "./attempt-context.js";
import { buildCodexWorkspaceBootstrapContext } from "./attempt-workspace-context.js";
import {
  resolveCodexContextEngineProjectionMaxChars,
  resolveCodexContinuityProjectionMaxChars,
  type CodexProjectedContextRange,
} from "./context-engine-projection.js";
import { joinPresentSections } from "./developer-instruction-sections.js";
import { isSystemAgentOnlyCodexDynamicToolAllowlist } from "./dynamic-tool-profile.js";
import type { JsonValue } from "./protocol.js";
import type { CodexAttemptConnection } from "./run-attempt-connection.js";
import type { CodexAttemptRuntime } from "./run-attempt-runtime.js";
import type { CodexAttemptTools } from "./run-attempt-tool-setup.js";
import type { CodexContextEngineThreadBootstrapProjection } from "./thread-context-engine.js";
import {
  buildDeveloperInstructions,
  resolveCodexOpenClawBaseInstructions,
} from "./thread-prompt.js";

/** Times one step of context preparation as a stage nested inside the caller's `context` stage. */
type MeasureContextStep = <T>(stage: string, run: () => Promise<T>) => Promise<T>;

type CodexHistoryTarget = {
  agentId: string;
  sessionFile: string;
  sessionId: string;
  sessionKey: string | undefined;
  sessionTarget: CodexAttemptConnection["params"]["sessionTarget"];
};

/** A history read started before context preparation, bound to the target and fence it read. */
export type CodexAttemptHistoryRead = {
  target: CodexHistoryTarget;
  admission: NonNullable<
    ReturnType<
      NonNullable<
        CodexAttemptConnection["params"]["userTurnTranscriptRecorder"]
      >["getAdmissionReceipt"]
    >
  >;
  messages: Promise<Awaited<ReturnType<typeof readMirroredSessionHistoryMessages>>>;
};

/**
 * Starts the turn's history read as soon as the connection names the session. The
 * transcript reader (a worker that may start cold, then a scan of every navigation row)
 * then works while runtime and tools are prepared, instead of after them.
 */
export function startCodexAttemptHistoryRead(
  connection: CodexAttemptConnection,
): CodexAttemptHistoryRead | undefined {
  if (
    !connection.activeContextEngine &&
    connection.initialStartupBindingHadInactiveThreadBootstrap
  ) {
    return undefined;
  }
  const { params } = connection;
  const target: CodexHistoryTarget = {
    agentId: connection.sessionAgentId,
    sessionFile: params.sessionFile,
    sessionId: params.sessionId,
    sessionKey: connection.contextSessionKey,
    sessionTarget: params.sessionTarget,
  };
  // Only a fenced read is fixed before context preparation: it ends before the admitted
  // turn, so later appends cannot change it. Unfenced runs keep reading in context.
  const admission = params.userTurnTranscriptRecorder?.getAdmissionReceipt();
  if (!admission) {
    return undefined;
  }
  const messages = readMirroredSessionHistoryMessages({
    ...target,
    signal: connection.runAbortController.signal,
    admission,
  });
  // Context preparation awaits it; a run that fails before then leaves it unobserved.
  messages.catch(() => {});
  return { target, admission, messages };
}

export async function prepareCodexAttemptContext(
  runtime: CodexAttemptRuntime,
  attemptTools: CodexAttemptTools,
  measureStep: MeasureContextStep = (_stage, run) => run(),
  startedHistoryRead?: CodexAttemptHistoryRead,
) {
  const {
    connection,
    runtimeParams,
    effectiveContextWindowInfo,
    effectiveContextTokenBudget,
    effectiveRuntimeProviderId,
    effectiveRuntimeModelId,
    hookChannelId,
  } = runtime;
  const {
    params,
    sessionAgentId,
    contextSessionKey,
    activeContextEngine,
    initialStartupBindingHadInactiveThreadBootstrap,
    effectiveWorkspace,
    effectiveCwd,
    agentDir,
    usesSupervisionConnection,
    resolvedWorkspace,
    sandbox,
  } = connection;
  const { toolBridge } = attemptTools;
  const activeTranscriptTarget = {
    agentId: sessionAgentId,
    sessionFile: runtimeParams.sessionFile,
    sessionId: runtimeParams.sessionId,
    sessionKey: contextSessionKey,
    sessionTarget: params.sessionTarget,
  };
  const readFencedHistory = async (started?: CodexAttemptHistoryRead) => {
    const transcriptReadFence = params.userTurnTranscriptRecorder?.getAdmissionReceipt();
    const read = () =>
      readMirroredSessionHistoryMessages({
        ...activeTranscriptTarget,
        signal: connection.runAbortController.signal,
        ...(transcriptReadFence ? { admission: transcriptReadFence } : {}),
      });
    // An early read counts only for the same session and fence; any failure reads again here.
    const reusable =
      started !== undefined &&
      started.admission === transcriptReadFence &&
      started.target.agentId === activeTranscriptTarget.agentId &&
      started.target.sessionFile === activeTranscriptTarget.sessionFile &&
      started.target.sessionId === activeTranscriptTarget.sessionId &&
      started.target.sessionKey === activeTranscriptTarget.sessionKey &&
      started.target.sessionTarget === activeTranscriptTarget.sessionTarget;
    const messages = reusable
      ? await started.messages.catch((error: unknown) => {
          connection.runAbortController.signal.throwIfAborted();
          embeddedAgentLog.warn("early codex history read failed; reading again", { error });
          return read();
        })
      : await read();
    connection.runAbortController.signal.throwIfAborted();
    return await connection.withCurrent(() => {
      connection.assertCurrent();
      return messages;
    });
  };
  connection.runAbortController.signal.throwIfAborted();
  const skipsHistory = !activeContextEngine && initialStartupBindingHadInactiveThreadBootstrap;
  const historyRead = skipsHistory
    ? Promise.resolve(undefined)
    : measureStep("context-history", () => readFencedHistory(startedHistoryRead));
  // Workspace files and watched sessions do not depend on history, so they load alongside
  // it. An active context engine bootstraps first: its maintenance may change workspace files.
  const loadWorkspaceBootstrapContext = () =>
    measureStep("context-workspace", () =>
      buildCodexWorkspaceBootstrapContext({
        params: runtimeParams,
        agentWorkspaceDeveloperInstructions:
          connection.mutable.startupBinding?.agentWorkspaceDeveloperInstructions,
        resolvedWorkspace: runtimeParams.bootstrapWorkspaceDir ?? resolvedWorkspace,
        executionWorkspace: resolvedWorkspace,
        effectiveWorkspace,
        sessionKey: contextSessionKey,
        sessionAgentId,
        tools: toolBridge.availableSpecs,
        ringZeroActive:
          isHostScopedAgentToolActive("openclaw") &&
          isSystemAgentOnlyCodexDynamicToolAllowlist(runtimeParams.toolsAllow),
        sandboxed: sandbox?.enabled === true,
      }),
    );
  const earlyWorkspaceBootstrapContext = activeContextEngine
    ? undefined
    : loadWorkspaceBootstrapContext();
  const watchedSessionsRead = measureStep("context-watched", () =>
    prepareCodexWatchedSessionsContext({
      attempt: runtimeParams,
      dynamicTools: toolBridge.availableSpecs,
      sessionKey: contextSessionKey,
      sandboxed: sandbox?.enabled === true,
      assertCurrent: () => {
        connection.runAbortController.signal.throwIfAborted();
        connection.assertCurrent();
      },
    }),
  );
  // A failed history read ends preparation; the parallel reads it leaves are not observed.
  earlyWorkspaceBootstrapContext?.catch(() => {});
  watchedSessionsRead.catch(() => {});
  const historyState = {
    messages: (await historyRead) ?? [],
  };
  const hadSessionTranscriptState = historyState.messages.length > 0;
  const hookContextWindowFields = {
    ...(effectiveContextWindowInfo?.tokens
      ? { contextTokenBudget: effectiveContextWindowInfo.tokens }
      : effectiveContextTokenBudget
        ? { contextTokenBudget: effectiveContextTokenBudget }
        : {}),
    ...(effectiveContextWindowInfo?.source
      ? { contextWindowSource: effectiveContextWindowInfo.source }
      : {}),
    ...(effectiveContextWindowInfo?.referenceTokens
      ? { contextWindowReferenceTokens: effectiveContextWindowInfo.referenceTokens }
      : {}),
  };
  const hookContext = {
    // Source enrichment uses the same admitted trace as dynamic tool calls.
    ...(params.diagnosticTrace ? { trace: params.diagnosticTrace } : {}),
    runId: params.runId,
    ...(params.jobId ? { jobId: params.jobId } : {}),
    config: params.config,
    agentId: sessionAgentId,
    sessionKey: contextSessionKey,
    sessionId: params.sessionId,
    workspaceDir: params.workspaceDir,
    // Native-owned models are confirmed after startup; hooks must not publish
    // stale bindings or private transport overrides as the selected model.
    ...(!usesSupervisionConnection &&
    connection.mutable.startupBinding?.preserveNativeModel !== true
      ? { modelProviderId: params.provider, modelId: params.modelId }
      : {}),
    trigger: params.trigger,
    // Same requester projection as the embedded and CLI runners: owner-only
    // prompt hooks need the admitted sender and the raw conversation id.
    ...(params.trigger === "user" && params.senderId && params.chatId
      ? {
          requester: {
            senderId: params.senderId,
            conversationId: params.chatId,
            ...(params.chatType ? { chatType: params.chatType } : {}),
            ...(params.messageChannel ? { channel: params.messageChannel } : {}),
            ...(params.agentAccountId ? { accountId: params.agentAccountId } : {}),
            ...(params.senderIsOwner !== undefined ? { senderIsOwner: params.senderIsOwner } : {}),
          },
        }
      : {}),
    inputProvenance: params.inputProvenance,
    requesterDeviceId: params.approvalReviewerDeviceId,
    ...buildAgentHookContextChannelFields({
      sessionKey: contextSessionKey,
      messageChannel: params.messageChannel,
      messageProvider: params.messageProvider,
      currentChannelId: hookChannelId,
      messageTo: params.messageTo,
      senderId: params.senderId,
      agentAccountId: params.agentAccountId,
    }),
    channelContext: params.channelContext,
    // Prompt hooks (Active Memory recall) need the turn's host-resolved memory audience,
    // as dynamic tools already receive it; the shared hook builder adds its currency guard.
    ...(params.memoryAudience ? { memoryAudience: params.memoryAudience } : {}),
    sandboxed: sandbox?.enabled === true,
    ...hookContextWindowFields,
  };
  const hookRunner = getAgentHarnessHookRunner();
  const buildActiveContextEngineRuntimeContext = () =>
    buildHarnessContextEngineRuntimeContext({
      attempt: { ...runtimeParams },
      workspaceDir: effectiveWorkspace,
      cwd: effectiveCwd,
      agentDir,
      activeAgentId: sessionAgentId,
      contextEnginePluginId: resolveContextEngineOwnerPluginId(activeContextEngine),
      tokenBudget: effectiveContextTokenBudget,
    });
  if (activeContextEngine) {
    await measureStep("context-engine", () =>
      bootstrapHarnessContextEngine({
        hadSessionFile: hadSessionTranscriptState,
        contextEngine: activeContextEngine,
        ...(runtimeParams.authoredContextTokenCap && effectiveContextTokenBudget
          ? { tokenBudget: effectiveContextTokenBudget }
          : {}),
        sessionId: runtimeParams.sessionId,
        sessionKey: contextSessionKey,
        sessionFile: runtimeParams.sessionFile,
        sessionTarget: params.sessionTarget,
        runtimeContext: buildActiveContextEngineRuntimeContext(),
        transcriptReadFence: params.userTurnTranscriptRecorder?.getAdmissionReceipt(),
        contextEngineHostSupport: CODEX_APP_SERVER_CONTEXT_ENGINE_HOST,
        providerId: effectiveRuntimeProviderId,
        requestedModelId: usesSupervisionConnection ? undefined : params.requestedModelId,
        modelId: effectiveRuntimeModelId,
        fallbackReason: usesSupervisionConnection ? undefined : params.fallbackReason,
        degradedReason: usesSupervisionConnection ? undefined : params.degradedReason,
        runMaintenance: runHarnessContextEngineMaintenance,
        config: params.config,
        warn: (message) => embeddedAgentLog.warn(message),
      }),
    );
    historyState.messages =
      (await measureStep("context-history-reread", () => readFencedHistory())) ??
      historyState.messages;
  }
  // The admission fence intentionally excludes this logical turn's committed results.
  historyState.messages.push(...(params.pluginRuntimeRefreshMessages ?? []));
  const workspaceBootstrapContext = await (earlyWorkspaceBootstrapContext ??
    loadWorkspaceBootstrapContext());
  const agentWorkspaceDeveloperInstructions = workspaceBootstrapContext.threadDeveloperInstructions;
  const skillsInstructions = renderCodexSkillsInstructions({
    attempt: runtimeParams,
    skillsPrompt: params.skillsSnapshot?.prompt,
    dynamicTools: toolBridge.availableSpecs,
    remoteWorkspaceRoot: connection.appServer.remoteWorkspaceRoot,
  });
  // Session-stable context on the native thread carrier, inside the cached prefix and
  // separate from immutable policy. Managed relays add only parent-only text per request.
  const refreshableInstructions =
    joinPresentSections(
      skillsInstructions,
      workspaceBootstrapContext.sharedPersonaInstructions,
      workspaceBootstrapContext.memoryInstructions,
      workspaceBootstrapContext.sessionProjectGuidance,
    ) || undefined;
  const baseDeveloperInstructions = joinPresentSections(
    buildDeveloperInstructions(runtimeParams, {
      // The lifecycle restores this section to creation policy if no relay is selected.
      omitConversationTurnContext: true,
      dynamicTools: toolBridge.specs,
      nativeCodeModeEnabled: runtime.nativeToolSurfaceEnabled,
      nativeCodeModeOnlyEnabled:
        runtime.nativeToolSurfaceEnabled && connection.appServer.codeModeOnly,
    }),
    agentWorkspaceDeveloperInstructions,
  );
  // Pre-startup estimate of the base the thread lifecycle places, for history budgets and
  // early reports. Reports adopt the lifecycle's own render once the thread is ready.
  const startupBinding = connection.mutable.startupBinding;
  const openClawBaseInstructions = resolveCodexOpenClawBaseInstructions(runtimeParams, {
    dynamicTools: toolBridge.specs,
    nativeCodeModeEnabled: runtime.nativeToolSurfaceEnabled,
    nativeModelProvider:
      startupBinding?.connectionScope === "supervision" ? startupBinding.modelProvider : undefined,
  });
  const watchedSessionsContext = await watchedSessionsRead;
  const buildOpenClawPromptContext = (includeWorkspaceReferences: boolean) =>
    buildCodexOpenClawPromptContext({
      params: runtimeParams,
      workspacePromptContext: includeWorkspaceReferences
        ? workspaceBootstrapContext.promptContext
        : undefined,
      watchedSessionsContext,
    });
  const promptState: {
    promptText: string;
    promptContextRange: CodexProjectedContextRange | undefined;
    developerInstructions: string;
    contextEngineProjection: CodexContextEngineThreadBootstrapProjection | undefined;
    historyBootstrapItems:
      | JsonValue[]
      | ((assertCurrent: () => void) => Promise<JsonValue[]>)
      | undefined;
    historyDeltaItems: JsonValue[] | undefined;
    noEngineContinuityProjectionApplied: boolean;
  } = {
    promptText: params.prompt,
    promptContextRange: undefined,
    developerInstructions: baseDeveloperInstructions,
    contextEngineProjection: undefined,
    historyBootstrapItems: undefined,
    historyDeltaItems: undefined,
    // Set by the no-engine continuity appliers; gates calibration recording so a
    // dense direct or active-engine prompt can never persist a density sample
    // that later shrinks continuity history it did not measure.
    noEngineContinuityProjectionApplied: false,
  };
  const codexContextProjectionMaxChars = resolveCodexContextEngineProjectionMaxChars({
    contextTokenBudget: effectiveContextTokenBudget,
  });
  const codexContinuityProjectionMaxChars = resolveCodexContinuityProjectionMaxChars({
    contextTokenBudget: effectiveContextTokenBudget,
    calibration: connection.mutable.continuityCalibration,
  });
  return {
    runtime,
    attemptTools,
    activeTranscriptTarget,
    historyState,
    hookContext,
    hookContextWindowFields,
    hookRunner,
    buildActiveContextEngineRuntimeContext,
    workspaceBootstrapContext,
    agentWorkspaceDeveloperInstructions,
    baseDeveloperInstructions,
    openClawBaseInstructions,
    buildOpenClawPromptContext,
    skillsInstructions,
    refreshableInstructions,
    promptState,
    codexContextProjectionMaxChars,
    codexContinuityProjectionMaxChars,
  };
}

export type CodexAttemptContext = Awaited<ReturnType<typeof prepareCodexAttemptContext>>;
