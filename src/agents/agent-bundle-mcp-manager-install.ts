import { measurePrepStage, outsidePrepStages } from "../infra/run-prep-stages.js";
import { logWarn } from "../logger.js";
import type { BundleMcpServerConfig } from "../plugins/bundle-mcp.types.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type {
  SessionMcpConfigPublication,
  SessionMcpRuntimeManagerLifecycle,
} from "./agent-bundle-mcp-manager-lifecycle.js";
import { createRequesterMcpConnect } from "./agent-bundle-mcp-requester-connect.js";
import { loadSessionMcpConfig } from "./agent-bundle-mcp-runtime-config.js";
import { sessionMcpRuntimeOwners } from "./agent-bundle-mcp-runtime-owner.js";
import {
  resolveSessionMcpRuntimeIdleTtlMs,
  SessionMcpRuntimeCapacityError,
  type CreateSessionMcpRuntime,
} from "./agent-bundle-mcp-runtime-shared.js";
import type {
  McpResolverUnavailableDiagnostic,
  RequesterMcpConnect,
  SessionMcpRequesterScope,
  SessionMcpRuntime,
} from "./agent-bundle-mcp-types.js";
import { allowMcpAppModelContext, revokeMcpAppModelContext } from "./mcp-app-model-context.js";
import {
  resolveMcpConnectionRevalidateMs,
  hashMcpResolvedConnections,
  resolveRequesterScopedMcpConnections,
  type McpServerConnectionResolved,
} from "./mcp-connection-resolver.js";

type RuntimeEntryParams = Omit<Parameters<CreateSessionMcpRuntime>[0], "configFingerprint"> & {
  configReloadAtAdmission?: SessionMcpConfigPublication;
  runtimeKey: string;
  /**
   * The re-resolution that runs after a served turn: it resolves in this call and is
   * not a use of the runtime, so it neither extends idle time nor settles retirement.
   */
  background?: boolean;
  recordOwnedResource: () => void;
};

type RequesterRuntimeParams = RuntimeEntryParams & {
  oauthRequesterNameSet: ReadonlySet<string>;
  mcpServers: Record<string, BundleMcpServerConfig>;
  resolverRequesterServerNames: readonly string[];
  safeServerNamesByServer: ReadonlyMap<string, string>;
  fullScopedFingerprint: string;
  requesterSenderId?: string;
  agentId?: string;
  chatType?: string | null;
  conversationId?: string | null;
  runtimeGeneration?: string | null;
  traceId?: string | null;
  onResolverUnavailable?: (diagnostic: McpResolverUnavailableDiagnostic) => void;
  agentAccountId?: string | null;
  messageChannel?: string | null;
  requesterScope: SessionMcpRequesterScope;
  onCapacityRefusal: (
    error: SessionMcpRuntimeCapacityError,
    requesterConnect: RequesterMcpConnect | undefined,
  ) => SessionMcpRuntime;
};

const matchesRuntime = (
  runtime: SessionMcpRuntime,
  params: Pick<RuntimeEntryParams, "workspaceDir" | "agentDir">,
  fingerprint: string,
): boolean =>
  sessionMcpRuntimeOwners.get(runtime)?.isCurrent() !== false &&
  runtime.workspaceDir === params.workspaceDir &&
  runtime.agentDir === params.agentDir &&
  runtime.configFingerprint === fingerprint;

function requesterRuntimeFingerprint(
  configFingerprint: string,
  requesterConnect?: RequesterMcpConnect,
): string {
  return requesterConnect
    ? `${configFingerprint}:${requesterConnect.configFingerprint}`
    : configFingerprint;
}

/** How long a runtime outlives its resolver failing; then the server drops as before. */
const MCP_RESOLVER_FAILURE_KEEP_MS = 5 * 60_000;

export function createSessionMcpRuntimeManagerInstall(
  lifecycle: SessionMcpRuntimeManagerLifecycle,
) {
  const { store } = lifecycle;
  const reconcileReusableRetirement = (params: RuntimeEntryParams, runtime: SessionMcpRuntime) => {
    const { sessionId } = params;
    const owner = sessionMcpRuntimeOwners.get(runtime);
    if (owner && params.agentId) {
      owner.agentId = params.agentId;
    }
    const slot = store.runtimeSlots.get(runtime);
    if (slot) {
      slot.idleTtlMs = resolveSessionMcpRuntimeIdleTtlMs(store.configReload?.cfg ?? params.cfg);
    }
    lifecycle.ensureIdleSweepTimer();
    if (slot && store.liveRuntimeSlots.has(slot)) {
      params.recordOwnedResource();
      lifecycle.catalogs.observeCatalog(runtime, params.runtimeKey, {
        sessionId,
        sessionKey: params.sessionKey,
        agentId: params.agentId ?? parseAgentSessionKey(params.sessionKey ?? "")?.agentId,
        workspaceDir: params.workspaceDir,
        agentDir: params.agentDir,
        configFingerprint: runtime.configFingerprint,
      });
    }
    if (store.requiredRetirementSessionIds.has(sessionId)) {
      // Reset/delete retirement deliberately survives late creation and reuse;
      // otherwise a racing run could escape the required session teardown.
      store.deferredRetirementSessionIds.add(sessionId);
      revokeMcpAppModelContext(runtime);
      return;
    }
    store.deferredRetirementSessionIds.delete(sessionId);
    allowMcpAppModelContext(runtime);
  };

  /** A real use of the runtime; the background re-resolution is not one. */
  const markReused = (params: RuntimeEntryParams, runtime: SessionMcpRuntime) => {
    if (!params.background) {
      reconcileReusableRetirement(params, runtime);
      runtime.markUsed();
    }
  };

  /** Install under the runtime-key queue shared by acquisition and disposal. */
  const getOrCreateRuntimeEntry = async (
    params: RuntimeEntryParams,
    config: ReturnType<typeof loadSessionMcpConfig>,
  ): Promise<SessionMcpRuntime> => {
    const nextFingerprint = requesterRuntimeFingerprint(
      config.fingerprint,
      params.requesterConnect,
    );
    const hasServers = Object.keys(config.loaded.mcpServers).length > 0;
    const {
      runtimeKey,
      configReloadAtAdmission,
      background,
      recordOwnedResource: _recordOwnedResource,
      ...input
    } = params;
    const runtimeParams = {
      ...input,
      serverCatalogs: store.serverCatalogs,
    };
    const catalogBinding = {
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      agentId: params.agentId ?? parseAgentSessionKey(params.sessionKey ?? "")?.agentId,
      workspaceDir: params.workspaceDir,
      agentDir: params.agentDir,
      configFingerprint: nextFingerprint,
    };
    lifecycle.catalogs.reconcileCatalog(runtimeKey, catalogBinding);
    const existing = store.runtimesBySessionId.get(runtimeKey);
    const connectionMatches =
      !params.connectionOverrides ||
      store.connectionMetaByRuntimeKey.get(runtimeKey)?.connectionHash ===
        hashMcpResolvedConnections(params.connectionOverrides);
    if (existing && connectionMatches && matchesRuntime(existing, params, nextFingerprint)) {
      markReused(params, existing);
      return existing;
    }
    const slot = await lifecycle.reserveRuntimeSlot(runtimeKey, existing, hasServers);
    store.connectionMetaByRuntimeKey.delete(runtimeKey);
    let runtime: SessionMcpRuntime | undefined;
    let previousCleanup: Promise<void> | undefined;
    try {
      runtime =
        existing &&
        sessionMcpRuntimeOwners.get(existing)?.replace({
          ...runtimeParams,
          configFingerprint: nextFingerprint,
        });
      // Transfer ownership before cleanup yields so publication can immediately
      // revoke changed servers, including calls still using the previous facade.
      store.runtimesBySessionId.delete(runtimeKey);
      if (runtime) {
        store.runtimesBySessionId.set(runtimeKey, runtime);
      }
      if (existing) {
        previousCleanup = lifecycle.disposeRuntime(runtimeKey, existing, false);
        await previousCleanup;
      }
      runtime ??= await store.createRuntime({
        ...runtimeParams,
        configFingerprint: nextFingerprint,
      });
      store.runtimeSlots.set(runtime, slot);
      store.runtimesBySessionId.set(runtimeKey, runtime);
      const next = store.configReload;
      // Catch up once after creation; published runtimes receive later reloads directly.
      if (next && next !== configReloadAtAdmission) {
        await sessionMcpRuntimeOwners.get(runtime)?.reload({
          ...next,
          reloadPlugins: next.pluginGeneration !== (configReloadAtAdmission?.pluginGeneration ?? 0),
        });
      }
      if (!(sessionMcpRuntimeOwners.get(runtime)?.hasServers() ?? hasServers)) {
        await lifecycle.releaseEmptyRuntimeSlot(runtimeKey, runtime);
      }
      reconcileReusableRetirement(params, runtime);
      if (!background) {
        runtime.markUsed();
      }
      return runtime;
    } catch (error) {
      store.runtimesBySessionId.delete(runtimeKey);
      // A transferred slot covers both owners until every cleanup is confirmed.
      const cleanup = await Promise.allSettled([
        previousCleanup ?? (existing && lifecycle.disposeRuntime(runtimeKey, existing, false)),
        runtime && lifecycle.disposeRuntime(runtimeKey, runtime, false),
      ]);
      const failed = cleanup.find((result) => result.status === "rejected");
      if (failed) {
        throw failed.reason;
      }
      store.liveRuntimeSlots.delete(slot);
      lifecycle.ensureIdleSweepTimer();
      throw error;
    }
  };

  /** Install or reuse one requester runtime. Must run under its runtime-key lock. */
  const installRequesterRuntime = async (
    params: RuntimeEntryParams & {
      connectionOverrides: Map<string, McpServerConnectionResolved>;
    },
  ): Promise<SessionMcpRuntime> => {
    const connectionHash = hashMcpResolvedConnections(params.connectionOverrides);
    const runtime = await getOrCreateRuntimeEntry(
      params,
      loadSessionMcpConfig({ ...params, logDiagnostics: false }),
    );
    if (store.runtimesBySessionId.get(params.runtimeKey) === runtime) {
      store.connectionMetaByRuntimeKey.set(params.runtimeKey, {
        connectionHash,
        resolutionContextKey: params.resolutionContextKey ?? "",
        resolvedAt: store.scheduler.now(),
      });
    }
    return runtime;
  };

  /**
   * Full requester section for one runtimeKey: reuse / resolve / install / revoke.
   * Always invoked under runExclusiveOnRuntimeKey.
   */
  const resolveAndInstallRequesterRuntime = async (
    params: RequesterRuntimeParams,
  ): Promise<SessionMcpRuntime | undefined> => {
    const requesterConnect = await measurePrepStage("mcp-requester-connect", () =>
      createRequesterMcpConnect({
        serverNames: params.oauthRequesterNameSet,
        mcpServers: params.mcpServers,
        safeServerNamesByServer: params.safeServerNamesByServer,
        requesterScope: params.requesterScope,
        cfg: params.cfg,
        configFingerprint: params.fullScopedFingerprint,
      }),
    );
    const expectedLiveNameSet = new Set([
      ...(requesterConnect?.authorizedServerNames ?? []),
      ...params.resolverRequesterServerNames,
    ]);
    const { fingerprint: expectedLiveFingerprint } = loadSessionMcpConfig({
      ...params,
      logDiagnostics: false,
      includeServerNames: expectedLiveNameSet,
      redactConnectionServerNames: new Set(params.resolverRequesterServerNames),
    });
    const scopedFingerprint = requesterRuntimeFingerprint(
      expectedLiveFingerprint,
      requesterConnect,
    );
    const existing = store.runtimesBySessionId.get(params.runtimeKey);
    const meta = store.connectionMetaByRuntimeKey.get(params.runtimeKey);
    const resolutionContextKey = params.traceId ?? "";
    // Full-set + within revalidation window: skip resolver I/O.
    // Revocation/rotation takes effect within MCP_CONNECTION_REVALIDATE_MS even for
    // continuously active requesters (markUsed does not extend this clock alone).
    const withinRevalidateWindow =
      meta !== undefined &&
      meta.resolutionContextKey === resolutionContextKey &&
      store.scheduler.now() - meta.resolvedAt < resolveMcpConnectionRevalidateMs();
    if (withinRevalidateWindow && existing && matchesRuntime(existing, params, scopedFingerprint)) {
      markReused(params, existing);
      return existing;
    }
    // Past the window, the installed runtime serves this turn at once and the
    // re-resolution runs right after it, on this runtime key's queue: a turn never
    // waits on a resolver's round trip (about 0.4 s for a host bearer). A revocation
    // the re-resolution finds applies from the next turn on; calls already renew
    // their credential before each request and fail once it is revoked.
    if (
      !params.background &&
      meta !== undefined &&
      meta.resolutionContextKey === resolutionContextKey &&
      existing &&
      store.runtimesBySessionId.get(params.runtimeKey) === existing &&
      matchesRuntime(existing, params, scopedFingerprint)
    ) {
      if (!meta.revalidating) {
        meta.revalidating = true;
        // The turn does not wait for it, so it is not one of the turn's preparation stages.
        const revalidation = outsidePrepStages(() =>
          lifecycle.runExclusiveOnRuntimeKeys([params.runtimeKey], async () => {
            store.scheduler.signal.throwIfAborted();
            // Only the runtime this turn was served still needs it: a disposal,
            // retirement or config publication queued meanwhile wins, and the next
            // real turn resolves with current inputs.
            if (
              store.runtimesBySessionId.get(params.runtimeKey) !== existing ||
              store.requiredRetirementSessionIds.has(params.sessionId) ||
              store.deferredRetirementSessionIds.has(params.sessionId) ||
              store.configReload !== params.configReloadAtAdmission
            ) {
              return;
            }
            // The turn's own diagnostics sink has been read by now.
            const { onResolverUnavailable: _turnSink, ...current } = params;
            await resolveAndInstallRequesterRuntime({ ...current, background: true });
          }),
        );
        void revalidation
          .catch((error: unknown) => {
            logWarn(`bundle-mcp: background connection revalidation failed: ${String(error)}`);
          })
          .finally(() => {
            const current = store.connectionMetaByRuntimeKey.get(params.runtimeKey);
            if (current) {
              current.revalidating = false;
            }
          });
      }
      reconcileReusableRetirement(params, existing);
      existing.markUsed();
      return existing;
    }

    const failedForAMoment: string[] = [];
    let anyUnavailable = false;
    const connectionOverrides = await measurePrepStage("mcp-requester-resolve", () =>
      resolveRequesterScopedMcpConnections({
        serverNames: params.resolverRequesterServerNames,
        requesterSenderId: params.requesterSenderId,
        agentAccountId: params.agentAccountId,
        messageChannel: params.messageChannel,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        chatType: params.chatType,
        conversationId: params.conversationId,
        runtimeGeneration: params.runtimeGeneration,
        traceId: params.traceId,
        onUnavailable: (diagnostic) => {
          if (diagnostic.reason === "error" || diagnostic.reason === "timeout") {
            failedForAMoment.push(diagnostic.serverName);
          } else {
            anyUnavailable = true;
          }
          params.onResolverUnavailable?.(diagnostic);
        },
      }),
    );
    // A resolver failing for a moment (its host restarting, say) keeps the runtime
    // installed for this requester and configuration: dropping its server would change
    // the tool list, which resets a Claude Code session's conversation. The resolution
    // time stays, so the next turn resolves again. Any server answering "unavailable"
    // still revokes below, and a failure lasting past the window installs as before.
    const now = store.scheduler.now();
    const failingSince = meta?.failingSince ?? now;
    if (
      failedForAMoment.length > 0 &&
      !anyUnavailable &&
      now - failingSince < MCP_RESOLVER_FAILURE_KEEP_MS &&
      existing &&
      meta !== undefined &&
      meta.resolutionContextKey === resolutionContextKey &&
      store.runtimesBySessionId.get(params.runtimeKey) === existing &&
      matchesRuntime(existing, params, scopedFingerprint)
    ) {
      meta.failingSince = failingSince;
      markReused(params, existing);
      return existing;
    }
    const activeNameSet = new Set([
      ...(requesterConnect?.authorizedServerNames ?? []),
      ...connectionOverrides.keys(),
    ]);
    if (activeNameSet.size === 0 && !requesterConnect) {
      // Empty re-resolution revokes cached scoped credentials.
      // Leases do not block: this is an authorization boundary.
      if (store.runtimesBySessionId.has(params.runtimeKey)) {
        await lifecycle.disposeRuntimeKeyNow(params.runtimeKey);
      }
      return undefined;
    }
    return await measurePrepStage("mcp-requester-install", () =>
      installRequesterRuntime({
        runtimeKey: params.runtimeKey,
        recordOwnedResource: params.recordOwnedResource,
        configReloadAtAdmission: params.configReloadAtAdmission,
        background: params.background,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        agentId: params.agentId,
        workspaceDir: params.workspaceDir,
        agentDir: params.agentDir,
        cfg: params.cfg,
        manifestRegistry: params.manifestRegistry,
        safeServerNamesByServer: params.safeServerNamesByServer,
        includeServerNames: activeNameSet,
        requesterConnect,
        connectionOverrides,
        redactConnectionServerNames: new Set(params.resolverRequesterServerNames),
        requesterScope: params.requesterScope,
        resolutionContextKey,
        toolOverrides: params.toolOverrides,
        toolDenylist: params.toolDenylist,
      }),
    ).catch((error: unknown) => {
      if (error instanceof SessionMcpRuntimeCapacityError) {
        return params.onCapacityRefusal(error, requesterConnect);
      }
      throw error;
    });
  };

  return {
    getOrCreateRuntimeEntry,
    resolveAndInstallRequesterRuntime,
  };
}
