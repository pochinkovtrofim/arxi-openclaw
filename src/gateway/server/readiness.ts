import { isFutureDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import type { ChannelAccountSnapshot } from "../../channels/plugins/types.public.js";
import {
  prepareChildRuntimeViability,
  getRecordedChildRuntimeViability,
  type ChildRuntimeViability,
} from "../../infra/child-runtime-viability.js";
import type { AgentDatabaseAdmissionRefusal } from "../../state/agent-database-admission.js";
import {
  DEFAULT_CHANNEL_CONNECT_GRACE_MS,
  DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS,
  evaluateChannelHealth,
  type ChannelHealthPolicy,
} from "../channel-health-policy.js";
import type { PreparedReadinessChecker, ReadinessResult } from "../health/types.js";
import type { ChannelManager } from "../server-channels.js";
import type { GatewayPluginReloadStatus } from "../server-plugin-reload-status.types.js";
import type { GatewayEventLoopHealth } from "./event-loop-health.js";

export type StartupResult =
  | { ok: true; status: "started"; uptimeMs: number; gatewayBootId?: string }
  | { ok: false; status: "starting"; uptimeMs: number; pendingReason: string }
  | { ok: false; status: "draining"; uptimeMs: number };

export type StartupChecker = () => StartupResult;

type GatewayStartupStateDeps = {
  startedAt: number;
  getStartupPending?: () => boolean;
  getStartupPendingReason?: () => string | undefined;
  getGatewayDraining?: () => boolean;
};

const CHANNEL_READINESS_CACHE_TTL_MS = 30_000;

export function createStartupChecker(
  deps: GatewayStartupStateDeps & { gatewayBootId?: string },
  getAgentDatabaseAdmissionRefusals?: () => readonly AgentDatabaseAdmissionRefusal[],
): StartupChecker {
  const { gatewayBootId } = deps;
  return (): StartupResult => {
    const uptimeMs = Date.now() - deps.startedAt;
    if (deps.getGatewayDraining?.()) {
      return { ok: false, status: "draining", uptimeMs };
    }
    const pendingReason = deps.getStartupPending?.()
      ? (deps.getStartupPendingReason?.() ?? "startup-sidecars")
      : getAgentDatabaseAdmissionRefusals?.().some(
            (refusal) => refusal.code === "agent-database-inspection-pending",
          )
        ? "agent-database-inspection"
        : undefined;
    if (pendingReason !== undefined) {
      return {
        ok: false,
        status: "starting",
        uptimeMs,
        pendingReason,
      };
    }
    return {
      ok: true,
      status: "started",
      uptimeMs,
      ...(gatewayBootId === undefined ? {} : { gatewayBootId }),
    };
  };
}

function shouldIgnoreReadinessFailure(
  accountSnapshot: ChannelAccountSnapshot,
  health: ReturnType<typeof evaluateChannelHealth>,
): boolean {
  if (health.reason === "unmanaged" || health.reason === "stale-socket") {
    return true;
  }
  const restartableReason =
    health.reason === "not-running" || health.reason === "ingress-unavailable";
  const inRestartHandoff =
    accountSnapshot.restartPending === true && accountSnapshot.running !== true;
  return restartableReason && inRestartHandoff;
}

export function createReadinessChecker(
  deps: GatewayStartupStateDeps & {
    channelManager: Pick<
      ChannelManager,
      | "getReadinessRevision"
      | "getRuntimeSnapshot"
      | "getAutostartSuppression"
      | "isAmbientAutostartSuppressed"
    >;
    getEventLoopHealth?: () => GatewayEventLoopHealth | undefined;
    getStateDatabaseFailure?: () => Error | undefined;
    getAgentDatabaseAdmissionRefusals?: () => readonly AgentDatabaseAdmissionRefusal[];
    getPluginReloadStatus?: () => GatewayPluginReloadStatus | undefined;
    isChatSendAvailable?: () => boolean;
    shouldSkipChannelReadiness?: () => boolean;
  },
): PreparedReadinessChecker {
  const { channelManager, startedAt } = deps;
  const getStartup = createStartupChecker(deps);
  let cachedAt = 0;
  let cachedRevision: number | undefined;
  let cachedState: Omit<ReadinessResult, "uptimeMs"> | null = null;

  const readReadiness = (
    agentDatabases: readonly AgentDatabaseAdmissionRefusal[] | undefined,
    childRuntime: ChildRuntimeViability | undefined,
    startup: StartupResult,
    coreOnly?: boolean,
  ): ReadinessResult => {
    const uptimeMs = startup.uptimeMs;
    const now = startedAt + uptimeMs;
    if (startup.status === "starting") {
      return { ready: false, coreReady: false, failing: [startup.pendingReason], uptimeMs };
    }
    if (startup.status === "draining") {
      return { ready: false, coreReady: false, failing: ["gateway-draining"], uptimeMs };
    }
    if (!(childRuntime ?? getRecordedChildRuntimeViability()).available) {
      return { ready: false, coreReady: false, failing: ["child-runtime"], uptimeMs };
    }
    const stateDatabaseFailure = deps.getStateDatabaseFailure?.();
    if (stateDatabaseFailure) {
      cachedState = null;
      return {
        ready: false,
        coreReady: false,
        failing: ["state-database"],
        stateDatabase: { reason: stateDatabaseFailure.message },
        uptimeMs,
      };
    }
    if (agentDatabases?.length) {
      cachedState = null;
      return {
        ready: false,
        coreReady: false,
        failing: agentDatabases.map(({ agentId }) => `agent-database:${agentId}`),
        uptimeMs,
      };
    }
    const pluginReload = deps.getPluginReloadStatus?.();
    if (pluginReload && pluginReload.phase !== "reloading") {
      cachedState = null;
      return { ready: false, coreReady: false, failing: ["plugin-reload"], pluginReload, uptimeMs };
    }
    if (deps.isChatSendAvailable?.() === false) {
      cachedState = null;
      return { ready: false, coreReady: false, failing: ["chat-startup"], uptimeMs };
    }
    if (coreOnly || deps.shouldSkipChannelReadiness?.()) {
      return { ready: true, coreReady: true, failing: [], uptimeMs };
    }
    const revision = channelManager.getReadinessRevision?.();
    if (
      cachedState &&
      cachedRevision === revision &&
      !isFutureDateTimestampMs(cachedAt, { nowMs: now }) &&
      now - cachedAt < (revision === undefined ? 1_000 : CHANNEL_READINESS_CACHE_TTL_MS)
    ) {
      return { ...cachedState, uptimeMs };
    }

    const snapshot = channelManager.getRuntimeSnapshot();
    let timeSensitive = false;
    const globallyAutostartSuppressed = channelManager.getAutostartSuppression() !== null;
    const failing: string[] = [];
    const degraded: string[] = [];
    const suppressed: string[] = [];

    for (const [channelId, accounts] of Object.entries(snapshot.channelAccounts)) {
      if (!accounts) {
        continue;
      }
      const autostartSuppressed =
        globallyAutostartSuppressed || channelManager.isAmbientAutostartSuppressed(channelId);
      for (const accountSnapshot of Object.values(accounts)) {
        if (!accountSnapshot) {
          continue;
        }
        const policy: ChannelHealthPolicy = {
          now,
          staleEventThresholdMs: DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS,
          channelConnectGraceMs: DEFAULT_CHANNEL_CONNECT_GRACE_MS,
          channelId,
        };
        const health = evaluateChannelHealth(accountSnapshot, policy);
        // These verdicts can become failures just by crossing a clock deadline.
        timeSensitive ||=
          health.reason === "startup-connect-grace" ||
          health.reason === "reconnect-grace" ||
          health.reason === "busy";
        if (health.reason === "reconnect-grace" && !degraded.includes(channelId)) {
          degraded.push(channelId);
        }
        if (!health.healthy && autostartSuppressed && health.reason === "not-running") {
          if (!suppressed.includes(channelId)) {
            suppressed.push(channelId);
          }
          continue;
        }
        if (!health.healthy && !shouldIgnoreReadinessFailure(accountSnapshot, health)) {
          failing.push(channelId);
          break;
        }
      }
    }

    cachedAt = now;
    cachedRevision = revision;
    const state = {
      ready: failing.length === 0,
      coreReady: true,
      failing,
      ...(degraded.length > 0 ? { degraded } : {}),
      ...(suppressed.length > 0 ? { suppressed } : {}),
    };
    cachedState = timeSensitive ? null : state;
    return { ...state, uptimeMs };
  };
  const read = (
    childRuntime?: ChildRuntimeViability,
    options?: { coreOnly?: boolean },
    startup = getStartup(),
  ) => {
    const refusals = deps.getAgentDatabaseAdmissionRefusals?.();
    const agentDatabases = refusals?.length
      ? refusals.filter(({ code }) => code !== "agent-deletion")
      : undefined;
    const agentDeletions = refusals?.length
      ? refusals.filter(({ code }) => code === "agent-deletion")
      : undefined;
    const result = readReadiness(agentDatabases, childRuntime, startup, options?.coreOnly);
    const getEventLoopHealth = deps.getEventLoopHealth;
    const eventLoop = getEventLoopHealth?.();
    if (!agentDatabases?.length && !agentDeletions?.length && !eventLoop) {
      return result;
    }
    return {
      ...result,
      ...(agentDatabases?.length ? { agentDatabases } : {}),
      ...(agentDeletions?.length ? { agentDeletions } : {}),
      ...(eventLoop ? { eventLoop } : {}),
    };
  };
  return Object.assign(read, {
    prepare: async () => {
      const startup = getStartup();
      if (startup.status !== "started") {
        return {
          publish: () => {
            const current = getStartup();
            return read(undefined, undefined, current.status === "started" ? startup : current);
          },
        };
      }
      const childRuntime = await prepareChildRuntimeViability();
      return { publish: () => read(childRuntime.publish()) };
    },
  });
}
