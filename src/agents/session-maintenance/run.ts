import { isMainThread } from "node:worker_threads";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import type { FollowupRun } from "../../auto-reply/reply/queue.js";
import { getRuntimeConfig } from "../../config/config.js";
import type { CapturedSessionEntryCurrentRead } from "../../config/sessions/session-entry-current.types.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../../config/sessions/session-sqlite-target-paths.js";
import {
  captureSessionTranscriptTargetBinding,
  type CapturedSessionTranscriptTargetBinding,
} from "../../config/sessions/transcript-target-binding.js";
import { resolveFreshSessionTotalTokens, type SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { fenceScheduledGatewayContextResolver } from "../../gateway/scheduled-run-gateway-context.js";
import type { GatewayContextResolver } from "../../gateway/server-methods/types.js";
import {
  createAbortError,
  isAbortError,
  racePromiseWithAbortSignal,
} from "../../infra/abort-signal.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  getSqliteDatabaseAdmissionSourceForPath,
  hasSqliteDatabaseSchemaAdmissionForIdentity,
} from "../../infra/sqlite-database-admission.js";
import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPluginRegistryGatewayOwner } from "../../plugins/registry-lifecycle.js";
import {
  getPluginRegistryForContext,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import {
  runWithGatewayDetachedWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import {
  beginSessionEffect,
  bindSessionControllerTarget,
  captureSessionTarget,
} from "../../sessions/session-controller.lifecycle.js";
import { runWithSessionControllerCleanup } from "../../sessions/session-controller.owner-context.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  isCliDayContextNearBudget,
  isCliDayContextOverBudget,
  resolveCliDayMemoryAheadMs,
  usesCliDayMemory,
} from "../cli-runner/day-compaction.js";
import { readDurableCliDayTurn } from "../cli-runner/day-summary-replay.js";
import { createCommandBudget } from "../command/maintenance-budget.js";
import {
  loadAgentRunnerMemoryRuntime,
  loadSessionStoreRuntime,
} from "../command/runtime-loaders.js";
import { resolveColdCacheCompaction } from "../embedded-agent-runner/cold-cache-compaction.js";
import { resolveAgentHarnessPolicy } from "../harness/policy.js";
import { resolveDefaultModelForAgent } from "../model-selection-config.js";
import { resolvePersistedOverrideModelRef } from "../model-selection-persisted.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../prepared-model-runtime-generation-scope.js";
import type { CompactionRequestBudget } from "../sessions/compaction/preparation.types.js";
import { putCliDayPause } from "./cli-day-pause-store.js";
import { createSessionMaintenanceOwner } from "./coordinator.js";

const log = createSubsystemLogger("agents/session-maintenance");
export type SessionMaintenanceRequest = {
  sourceTarget: Omit<CapturedSessionTranscriptTargetBinding, "agentId"> &
    Pick<FollowupRun["run"], "agentId">;
  sourceIdentities: readonly DatabasePathIdentity[];
  prepared: {
    cfg: OpenClawConfig;
    sessionKey?: string;
    storePath: string;
    timeoutMs: number;
    runtimePolicySessionKey?: string;
  };
  followupRun: FollowupRun;
  sessionId: string;
  lifecycleRevision: SessionEntry["lifecycleRevision"];
  lifecycleGeneration: string;
  startedAt: number;
  oneShotCliRun?: boolean;
  agentHarnessId?: string;
  compactionRequestBudget?: CompactionRequestBudget;
  /** A Claude Code conversation: its only step is the day compaction, ahead or near the budget. */
  cliDayMemory?: boolean;
};

/** Prepare the original complete source cohort before handing data to the synchronous scheduler. */
export async function prepareSessionMaintenanceRequest(
  request: Omit<SessionMaintenanceRequest, "sourceTarget" | "sourceIdentities">,
): Promise<SessionMaintenanceRequest | undefined> {
  const sessionKey = request.prepared.sessionKey;
  if (!sessionKey || request.oneShotCliRun) {
    return undefined;
  }
  try {
    const sourceTarget = captureSessionTranscriptTargetBinding({
      agentId: request.followupRun.run.agentId,
      sessionId: request.sessionId,
      storePath: request.prepared.storePath,
      sessionKey,
    });
    const target = resolveUnsuffixedSqliteTargetFromSessionStorePath(sourceTarget.storePath);
    const admitted =
      isMainThread && (target.agentId || target.shared)
        ? getSqliteDatabaseAdmissionSourceForPath(target.path)
        : undefined;
    if (admitted && hasSqliteDatabaseSchemaAdmissionForIdentity(admitted.identity)) {
      return {
        ...request,
        sourceTarget,
        sourceIdentities: [{ ...admitted.identity, canonicalPath: admitted.canonicalPath }],
      };
    }
    const { prepareSessionStoreCandidatesInWorker } = await loadSessionStoreRuntime();
    const { write } = await prepareSessionStoreCandidatesInWorker({
      write: { storePath: sourceTarget.storePath },
    });
    if (
      !write ||
      (write.candidates.some((candidate) => candidate.scope) && !write.familyListingComplete)
    ) {
      throw new Error("Session maintenance source inventory is incomplete");
    }
    return { ...request, sourceTarget, sourceIdentities: write.identities };
  } catch (error) {
    log.warn(`Optional session maintenance source unavailable: ${formatErrorMessage(error)}`);
    return undefined;
  }
}

/** Copy data only: turn callbacks, tool grants, delivery context and writer custody stay behind. */
export function createSessionMaintenanceFollowup(params: {
  run: Pick<
    FollowupRun["run"],
    | "agentId"
    | "agentDir"
    | "workspaceDir"
    | "cwd"
    | "messageProvider"
    | "agentAccountId"
    | "chatType"
    | "conversationRoutePeerId"
    | "conversationToolPolicy"
    | "requesterOrigin"
    | "operatorProfileId"
    | "conversationId"
    | "messageThreadId"
    | "groupId"
    | "groupChannel"
    | "groupSpace"
    | "skillsSnapshot"
    | "thinkingCatalog"
    | "skipProviderRuntimeHints"
    | "thinkLevel"
    | "verboseLevel"
    | "timeoutMs"
    | "senderIsOwner"
  >;
  sessionEntry: Pick<SessionEntry, "sessionId">;
  cfg: OpenClawConfig;
  sessionKey?: string;
  runtimePolicySessionKey?: string;
  provider: string;
  model: string;
  auth: Pick<FollowupRun["run"], "authProfileId" | "authProfileIdSource">;
}): FollowupRun {
  const { run, sessionEntry } = params;
  return {
    prompt: "",
    enqueuedAt: Date.now(),
    run: {
      agentId: run.agentId,
      agentDir: run.agentDir,
      sessionId: sessionEntry.sessionId,
      sessionKey: params.sessionKey,
      sessionFile: params.sessionKey ?? sessionEntry.sessionId,
      workspaceDir: run.workspaceDir,
      cwd: run.cwd ?? run.workspaceDir,
      runtimePolicySessionKey: params.runtimePolicySessionKey ?? params.sessionKey,
      config: params.cfg,
      messageProvider: run.messageProvider,
      agentAccountId: run.agentAccountId,
      chatType: run.chatType,
      conversationRoutePeerId: run.conversationRoutePeerId,
      conversationToolPolicy: run.conversationToolPolicy,
      requesterOrigin: run.requesterOrigin,
      operatorProfileId: run.operatorProfileId,
      conversationId: run.conversationId,
      messageThreadId: run.messageThreadId,
      groupId: run.groupId,
      groupChannel: run.groupChannel,
      groupSpace: run.groupSpace,
      provider: params.provider,
      model: params.model,
      authProfileId: params.auth.authProfileId,
      authProfileIdSource: params.auth.authProfileIdSource,
      blockReplyBreak: "message_end",
      skillsSnapshot: run.skillsSnapshot,
      thinkingCatalog: run.thinkingCatalog,
      skipProviderRuntimeHints: run.skipProviderRuntimeHints,
      thinkLevel: run.thinkLevel,
      verboseLevel: run.verboseLevel ?? "off",
      timeoutMs: run.timeoutMs,
      senderIsOwner: false,
    },
    // A pre-compaction flush resolves the source turn's audience from this, not the run's grant.
    memoryAudienceSenderIsOwner: run.senderIsOwner === true,
  };
}

/**
 * Optional work has a fresh root and writer admission after the foreground owner closes.
 * The returned promise settles when that work has ended, whatever its outcome.
 */
export function scheduleSessionMaintenance(
  request: SessionMaintenanceRequest,
  afterOwnerSettles?: Promise<boolean>,
): Promise<void> {
  return startSessionMaintenance(request, { kind: "after_turn" }, afterOwnerSettles).then(() => {});
}

const coldCacheAheadTimers = resolveGlobalSingleton(
  Symbol.for("openclaw.coldCacheAheadMaintenance"),
  () => new Map<string, ReturnType<typeof setTimeout>>(),
  (timers) => {
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    timers.clear();
  },
);

// Later model activity (a background run in the same session, a failed turn) moves the early
// run back; it follows such activity at most this many times per person's turn, then leaves the
// session to the next turn's own check.
const MAX_COLD_CACHE_AHEAD_REARMS = 3;

type ColdCacheAheadMode = {
  kind: "cold_cache_ahead";
  /** The turn's model selection inputs; the early run skips if they changed since. */
  modelInputs: string;
  /** The session had model activity after the timer was set; due again after `delayMs`. */
  notDue: (delayMs: number) => void;
};

/**
 * What decides the model and credential a session's next turn starts with. Content-free.
 * The model list counts only by what it resolves to: a Gateway may start with a repaired
 * config, the next one without the repair, while the owner chose nothing new.
 */
function captureModelSelectionInputs(
  cfg: OpenClawConfig,
  agentId: string,
  entry: SessionEntry,
): string {
  const configured = resolveDefaultModelForAgent({ cfg, agentId });
  const selected =
    resolvePersistedOverrideModelRef({
      defaultProvider: configured?.provider,
      overrideProvider: entry.providerOverride,
      overrideModel: entry.modelOverride,
      routeResolution: entry.modelOverrideRouteResolution,
    }) ?? configured;
  return stableStringify([
    selected,
    selected &&
      resolveAgentHarnessPolicy({
        provider: selected.provider,
        modelId: selected.model,
        config: cfg,
        agentId,
      }).runtime,
    cfg.agents?.defaults?.model,
    cfg.agents?.entries?.[agentId]?.model,
    cfg.channels?.modelByChannel,
    entry.providerOverride,
    entry.modelOverride,
    entry.modelOverrideSource,
    entry.modelOverrideRouteResolution,
    entry.modelOverrideFallbackOriginProvider,
    entry.modelOverrideFallbackOriginModel,
    entry.modelFallback,
    entry.agentRuntimeOverride,
    entry.authProfileOverride,
    entry.authProfileOverrideSource,
    entry.liveModelSwitchPending,
    entry.modelSelectionLocked,
    entry.agentHarnessId,
  ]);
}

/**
 * Maintenance that outlives the finished turn's request keeps only its live Gateway resolver,
 * never the request's work scope, admission, trace or plugin registry.
 */
export function startDetachedSessionMaintenance(
  resolveGatewayContext: GatewayContextResolver | undefined,
  ...start: Parameters<typeof startSessionMaintenance>
): Promise<boolean> {
  return runInDetachedAsyncContext(() => {
    const pluginRegistry = getPluginRegistryForContext();
    if (!pluginRegistry) {
      log.info("Detached session maintenance skipped: no active plugin registry.");
      return Promise.resolve(false);
    }
    return withPluginRuntimeGatewayRequestScope(
      { pluginRegistry, resolveGatewayContext, isWebchatConnect: () => false },
      () => startSessionMaintenance(...start),
    );
  });
}

/**
 * After a turn a person waits on, runs the cold-cache compaction shortly before the prompt
 * cache expires, so the next turn does not wait for it. The clock starts once the turn and
 * its after-turn maintenance have settled. One timer per session: a later person's turn
 * replaces it. Its maintenance owner is preemptible, so a turn arriving meanwhile cancels it
 * and runs on the still-warm cache. Paused VMs, restarts, a changed model selection and
 * failures leave the next turn's own check in place.
 */
export function scheduleColdCacheAheadMaintenance(
  request: SessionMaintenanceRequest,
  sessionEntry: SessionEntry,
  afterTurn: Promise<boolean>,
): void {
  const sessionKey = request.prepared.sessionKey;
  const coldCache = resolveColdCacheCompaction({
    cfg: request.prepared.cfg,
    provider: request.followupRun.run.provider,
    modelId: request.followupRun.run.model,
    agentId: request.followupRun.run.agentId,
  });
  const freshTokens = resolveFreshSessionTotalTokens(sessionEntry);
  const aheadMs = coldCache?.aheadMs;
  if (
    !sessionKey ||
    !coldCache ||
    aheadMs === undefined ||
    (freshTokens !== undefined && freshTokens < coldCache.minTokens)
  ) {
    return;
  }
  const resolveGatewayContext = getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
  const modelInputs = captureModelSelectionInputs(
    getRuntimeConfig(),
    request.followupRun.run.agentId,
    sessionEntry,
  );
  // The after-turn run mutates its own followup; this one keeps the turn's facts.
  const delayed = {
    ...request,
    followupRun: { ...request.followupRun, run: { ...request.followupRun.run } },
  };
  const arm = (delayMs: number, rearmsLeft: number) => {
    clearTimeout(coldCacheAheadTimers.get(sessionKey));
    const timer = runInDetachedAsyncContext(() =>
      setTimeout(() => {
        if (coldCacheAheadTimers.get(sessionKey) !== timer) {
          return;
        }
        coldCacheAheadTimers.delete(sessionKey);
        void startDetachedSessionMaintenance(
          resolveGatewayContext,
          { ...delayed, startedAt: Date.now() },
          {
            kind: "cold_cache_ahead",
            modelInputs,
            notDue: (nextDelayMs) => {
              if (rearmsLeft === 0) {
                log.info("Cold-cache early compaction dropped: later activity kept moving it.");
                return;
              }
              log.info("Cold-cache early compaction moved after later activity.");
              arm(nextDelayMs, rearmsLeft - 1);
            },
          },
        );
      }, delayMs),
    );
    timer.unref?.();
    coldCacheAheadTimers.set(sessionKey, timer);
  };
  void afterTurn.then(
    (completed) => {
      if (completed) {
        arm(aheadMs, MAX_COLD_CACHE_AHEAD_REARMS);
      }
    },
    () => {},
  );
}

// Stopping the summary costs a message Claude Code's warm process. Of 803 messages that came
// within 20 s of the last answer, 626 came within five (2026-12): those never meet the summary.
const NEXT_MESSAGE_GRACE_MS = 5_000;

/** Resolves true once the work has ended by itself, false when it was stopped or could not start. */
function startSessionMaintenance(
  request: SessionMaintenanceRequest,
  mode:
    | { kind: "after_turn" }
    | { kind: "near_context_budget"; overBudget: boolean }
    | ColdCacheAheadMode,
  afterOwnerSettles?: Promise<boolean>,
): Promise<boolean> {
  const { prepared, followupRun, sourceTarget, sourceIdentities } = request;
  const sessionKey = sourceTarget.sessionKey;
  const sessionReadScope = { ...sourceTarget, readConsistency: "latest" as const };
  if (request.oneShotCliRun) {
    log.debug("Optional session maintenance skipped: one-shot CLI owns no post-return runtime.");
    return Promise.resolve(false);
  }
  const pluginRegistry = getPluginRegistryForContext();
  if (!pluginRegistry) {
    log.warn("Optional session maintenance skipped: no active plugin registry.");
    return Promise.resolve(false);
  }
  const gatewayOwner = getPluginRegistryGatewayOwner(pluginRegistry);
  const resolveGatewayContext = fenceScheduledGatewayContextResolver(
    getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
  );
  const budget = createCommandBudget(request.startedAt, prepared.timeoutMs);
  if (budget.remainingMs() === 0) {
    budget.dispose();
    return Promise.resolve(false);
  }
  let readSource: CapturedSessionEntryCurrentRead | undefined;
  const interrupted = new AbortController();
  const target = captureSessionTarget({
    storeScope: prepared.storePath,
    sessionKey,
    incarnation: request.sessionId,
    agentId: followupRun.run.agentId,
  });
  const owner = createSessionMaintenanceOwner({
    sessionKey,
    target,
    preemptible: true,
    // A reply never condenses a Claude Code conversation, so it loses nothing to a stopped summary.
    yieldsToMessage: request.cliDayMemory === true,
    // Above the budget a stopped summary would only let the context grow to Claude Code's own
    // compaction inside an answer: the next message waits for this one instead.
    holdsMessages: mode.kind === "near_context_budget" && mode.overBudget,
    abortSignal: AbortSignal.any([interrupted.signal, budget.signal]),
  });
  const assertCurrent = () => {
    owner.assertCurrent();
    assertAgentRunLifecycleGenerationCurrent(request.lifecycleGeneration);
    if (resolveGatewayContext && !resolveGatewayContext()) {
      throw createAbortError("Optional maintenance Gateway instance retired");
    }
    readSource?.assertSourceCurrent();
  };
  // A detached run must not keep the finished request's root or work scope.
  const admitRoot =
    mode.kind === "after_turn"
      ? runWithGatewayIndependentRootWorkAdmission
      : runWithGatewayDetachedWorkAdmission;
  // Maintenance leaves the completed turn's controller and plugin custody.
  // Its original Gateway selects the generation when this work becomes eligible.
  const run = runOutsidePreparedModelRuntimePluginGenerationScope(() =>
    runOutsidePluginRuntimeGenerationScope(() =>
      runWithSessionControllerCleanup(async () => {
        if (
          afterOwnerSettles &&
          !(await racePromiseWithAbortSignal(afterOwnerSettles, owner.signal))
        ) {
          log.debug(
            "Optional session maintenance skipped: foreground owner did not complete successfully.",
          );
          return;
        }
        const currentRegistry = gatewayOwner ? gatewayOwner.current() : pluginRegistry;
        if (!currentRegistry) {
          throw createAbortError("Optional maintenance plugin runtime retired");
        }
        await withPluginRuntimeGatewayRequestScope(
          {
            pluginRegistry: currentRegistry,
            resolveGatewayContext,
            isWebchatConnect: () => false,
          },
          () =>
            owner.run({
              admit: (runAdmitted) =>
                admitRoot(
                  async () =>
                    await withSessionTurn(
                      {
                        sessionKey,
                        storePath: prepared.storePath,
                        sessionId: request.sessionId,
                        agentId: followupRun.run.agentId,
                        abortSignal: owner.signal,
                        // Post-turn upkeep must not look like the finished turn restarting.
                        projectSessionActive: false,
                      },
                      async (operation, operationSignal) => {
                        if (!operation) {
                          throw new Error("Maintenance requires a session controller owner");
                        }
                        bindSessionControllerTarget(operation, target);
                        const assertTurnCurrent = () => {
                          operationSignal.throwIfAborted();
                          assertCurrent();
                        };
                        return await runAdmitted(async () => {
                          assertTurnCurrent();
                          const {
                            captureSessionEntryCurrentRead,
                            withSessionEntryReadOnlyInWorker,
                          } = await loadSessionStoreRuntime();
                          let entry: SessionEntry | undefined;
                          const admission = await beginSessionEffect({
                            agentId: followupRun.run.agentId,
                            scope: prepared.storePath,
                            identities: [sessionKey, request.sessionId],
                            signal: operationSignal,
                            operation,
                            onInterrupt: () =>
                              interrupted.abort(
                                createAbortError(
                                  "Session maintenance writer admission interrupted",
                                ),
                              ),
                            assertAllowed: async () => {
                              assertTurnCurrent();
                              entry = await withSessionEntryReadOnlyInWorker(
                                sessionReadScope,
                                assertTurnCurrent,
                                async (read, source) => {
                                  if (!read.ok) {
                                    throw read.error;
                                  }
                                  const captured = captureSessionEntryCurrentRead(
                                    sessionReadScope,
                                    source,
                                  );
                                  if (
                                    (readSource &&
                                      (captured.kind !== readSource.kind ||
                                        (captured.kind === "file" &&
                                          readSource.kind === "file" &&
                                          (captured.source.agentId !== readSource.source.agentId ||
                                            captured.source.path !== readSource.source.path ||
                                            captured.source.databaseIdentity !==
                                              readSource.source.databaseIdentity ||
                                            captured.source.databaseBirthtime !==
                                              readSource.source.databaseBirthtime)))) ||
                                    (captured.kind === "file" &&
                                      !sourceIdentities.some(
                                        (identity) =>
                                          identity.canonicalPath === captured.source.path &&
                                          identity.key ===
                                            `file:${captured.source.databaseIdentity}` &&
                                          identity.birthtime === captured.source.databaseBirthtime,
                                      ))
                                  ) {
                                    throw createAbortError(
                                      "Session maintenance database changed before admission",
                                    );
                                  }
                                  readSource ??= captured;
                                  return read.value;
                                },
                              );
                              assertTurnCurrent();
                              if (
                                !entry ||
                                entry.sessionId !== request.sessionId ||
                                entry.lifecycleRevision !== request.lifecycleRevision
                              ) {
                                throw createAbortError(
                                  "Session changed before optional maintenance admission",
                                );
                              }
                              if (entry.pendingFinalDelivery) {
                                throw createAbortError(
                                  "Optional maintenance skipped while final delivery is pending",
                                );
                              }
                            },
                          });
                          try {
                            await admission.run(async () => {
                              assertTurnCurrent();
                              if (!entry) {
                                throw createAbortError(
                                  "Session maintenance has no admitted session",
                                );
                              }
                              const sessionStore = { [sessionKey]: entry };
                              const memory = await loadAgentRunnerMemoryRuntime();
                              followupRun.run.timeoutMs = budget.remainingMs();
                              assertTurnCurrent();
                              const maintenanceParams = (current: SessionEntry) => ({
                                cfg: prepared.cfg,
                                followupRun,
                                promptForEstimate: "",
                                defaultModel: followupRun.run.model,
                                sessionEntry: current,
                                sessionStore,
                                sessionKey,
                                runtimePolicySessionKey:
                                  prepared.runtimePolicySessionKey ?? sessionKey,
                                storePath: prepared.storePath,
                                replyOperation: operation,
                                abortSignal: operationSignal,
                              });
                              const flushMemory = (current: SessionEntry) =>
                                memory.runMemoryFlushIfNeeded({
                                  ...maintenanceParams(current),
                                  resolvedVerboseLevel: followupRun.run.verboseLevel ?? "off",
                                });
                              if (mode.kind === "cold_cache_ahead") {
                                // Only the model the owner chose: the same selection inputs as the turn's.
                                if (
                                  captureModelSelectionInputs(
                                    getRuntimeConfig(),
                                    followupRun.run.agentId,
                                    entry,
                                  ) !== mode.modelInputs
                                ) {
                                  log.info(
                                    "Cold-cache early compaction skipped: the model selection changed.",
                                  );
                                  return;
                                }
                                // The reply path's cold-cache step: flush memory only when compaction follows.
                                await memory.runSessionCompactionIfNeeded({
                                  ...maintenanceParams(entry),
                                  coldCacheAhead: true,
                                  onColdCacheNotDue: mode.notDue,
                                  compactionRequestBudget: request.compactionRequestBudget
                                    ? { ...request.compactionRequestBudget, pendingTokens: 0 }
                                    : undefined,
                                  agentHarnessId: request.agentHarnessId,
                                  authorize: () => {
                                    assertTurnCurrent();
                                    return true;
                                  },
                                  beforeCompaction: async (current) => {
                                    const flushed = await flushMemory(current);
                                    assertTurnCurrent();
                                    entry = flushed.sessionEntry ?? current;
                                    followupRun.run.sessionId = entry.sessionId;
                                    followupRun.run.timeoutMs = budget.remainingMs();
                                    return flushed.sessionEntry;
                                  },
                                });
                                return;
                              }
                              if (mode.kind === "near_context_budget") {
                                let summaryStarted = false;
                                const condensed = await memory.runSessionCompactionIfNeeded({
                                  ...maintenanceParams(entry),
                                  nearContextBudget: true,
                                  onCompactionStart: () => {
                                    summaryStarted = true;
                                  },
                                  agentHarnessId: request.agentHarnessId,
                                  authorize: () => {
                                    assertTurnCurrent();
                                    return true;
                                  },
                                });
                                assertTurnCurrent();
                                // Condensing ends the native conversation: a summary that began and
                                // left it failed. One with nothing to condense held nobody.
                                if (
                                  mode.overBudget &&
                                  summaryStarted &&
                                  usesCliDayMemory(condensed)
                                ) {
                                  owner.heldInVain();
                                }
                                return;
                              }
                              const flushed = await flushMemory(entry);
                              // Flush reports aborted attempts as failed outcomes; cancellation still forbids compaction.
                              assertTurnCurrent();
                              entry = flushed.sessionEntry ?? entry;
                              followupRun.run.sessionId = entry.sessionId;
                              followupRun.run.timeoutMs = budget.remainingMs();
                              assertTurnCurrent();
                              await memory.runSessionCompactionIfNeeded({
                                ...maintenanceParams(entry),
                                // The completed user is canonical history; do not reserve its input twice.
                                compactionRequestBudget: request.compactionRequestBudget
                                  ? { ...request.compactionRequestBudget, pendingTokens: 0 }
                                  : undefined,
                                agentHarnessId: request.agentHarnessId,
                                authorize: () => {
                                  assertTurnCurrent();
                                  return true;
                                },
                              });
                            });
                          } finally {
                            admission.release();
                          }
                        });
                      },
                    ),
                  "session-maintenance",
                  owner.signal,
                ),
            }),
        );
      }),
    ),
  );
  return owner
    .track(run)
    .then(() => true)
    .catch((error: unknown) => {
      if (owner.signal.aborted) {
        // Yielded to a turn, a deadline or a Gateway restart.
        log.debug(`Optional session maintenance cancelled: ${formatErrorMessage(error)}`);
        return false;
      }
      if (isAbortError(error)) {
        // Its own admission refused it: the session changed or a final delivery is pending.
        log.info(`Optional session maintenance skipped: ${formatErrorMessage(error)}`);
        return false;
      }
      log.warn(`Optional session maintenance failed: ${formatErrorMessage(error)}`);
      return true;
    })
    .finally(() => budget.dispose());
}

/** Keeps the pause that starts with this turn; the Gateway's minute check condenses it when due. */
function rememberCliDayPause(request: SessionMaintenanceRequest, sessionEntry: SessionEntry): void {
  const { sessionKey, storePath, timeoutMs, cfg } = request.prepared;
  const turn = readDurableCliDayTurn({ sessionKey });
  if (!sessionKey || !turn || !usesCliDayMemory(sessionEntry)) {
    return;
  }
  const { run } = request.followupRun;
  void putCliDayPause(sessionKey, {
    dueAtMs: Date.now() + resolveCliDayMemoryAheadMs(cfg),
    attempts: 0,
    storePath,
    sessionId: request.sessionId,
    ...(request.lifecycleRevision ? { lifecycleRevision: request.lifecycleRevision } : {}),
    modelInputs: captureModelSelectionInputs(getRuntimeConfig(), run.agentId, sessionEntry),
    timeoutMs,
    ...(request.agentHarnessId ? { agentHarnessId: request.agentHarnessId } : {}),
    run: {
      agentId: run.agentId,
      agentDir: run.agentDir,
      workspaceDir: run.workspaceDir,
      cwd: run.cwd,
      messageProvider: run.messageProvider,
      chatType: run.chatType,
      provider: run.provider,
      model: run.model,
      authProfileId: run.authProfileId,
      authProfileIdSource: run.authProfileIdSource,
      thinkLevel: run.thinkLevel,
      timeoutMs: run.timeoutMs,
    },
    turn,
  });
}

/**
 * After-turn maintenance; a turn a person waited on also arms the cold-cache run ahead.
 * A Claude Code conversation only condenses by day: in its next pause, or right away when the
 * turn left its context near the budget, where Claude Code would compact before the next answer.
 */
export function scheduleTurnEndMaintenance(
  request: SessionMaintenanceRequest | undefined,
  sessionEntry: SessionEntry | undefined,
  personWaiting: boolean,
): void {
  if (!request) {
    return;
  }
  if (request.cliDayMemory) {
    if (!sessionEntry) {
      return;
    }
    if (personWaiting) {
      rememberCliDayPause(request, sessionEntry);
    }
    // A finished subagent's context is never read again; a background turn in a person's
    // conversation fills the same context their next message continues.
    if (
      isCliDayContextNearBudget(sessionEntry) &&
      !isSubagentSessionKey(request.prepared.sessionKey)
    ) {
      const overBudget = isCliDayContextOverBudget(sessionEntry);
      const quiet = overBudget
        ? Promise.resolve(true)
        : new Promise<boolean>((resolve) => {
            setTimeout(() => resolve(true), NEXT_MESSAGE_GRACE_MS).unref?.();
          });
      void startDetachedSessionMaintenance(
        getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
        { ...request, startedAt: Date.now() },
        { kind: "near_context_budget", overBudget },
        quiet,
      );
    }
    return;
  }
  const afterTurn = scheduleSessionMaintenance(request);
  if (personWaiting && sessionEntry) {
    scheduleColdCacheAheadMaintenance(
      request,
      sessionEntry,
      afterTurn.then(() => true),
    );
  }
}
