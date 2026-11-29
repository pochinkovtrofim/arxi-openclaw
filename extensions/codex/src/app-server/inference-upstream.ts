import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import { generateSecureToken } from "openclaw/plugin-sdk/secure-random-runtime";
import {
  createEnvProxyTunnelPool,
  fetchWithSsrFGuard,
  type SsrFPolicy,
} from "openclaw/plugin-sdk/ssrf-runtime";
import type { CodexResponsesOAuth } from "./responses-oauth.js";

// One upstream tunnel and TLS session serves sequential model requests. Egress closes a
// tunnel 10 min after it opens, so a pooled socket takes new requests for its first
// 2 min only, leaving each stream at least 8 min. A busy pool falls back to a fresh
// tunnel per request rather than queueing behind a stream.
const UPSTREAM_IDLE_MS = 60_000;
const UPSTREAM_MAX_REUSE_AGE_MS = 120_000;
const UPSTREAM_POOLED_CONNECTIONS = 4;
const upstreamLog = createSubsystemLogger("codex/inference");

type GuardedUpstream = Awaited<ReturnType<typeof fetchWithSsrFGuard>>;

/**
 * Content-free counts of how native Codex reached this relay: model requests over
 * HTTP, response.create frames over WebSocket, WebSocket upgrade attempts, and the
 * attempts the HTTP-only relay refused with 426.
 */
export type CodexRelayTransportCounts = {
  http: number;
  websocket: number;
  upgrades: number;
  refusals: number;
};

/** The relay's guarded upstream fetch, with a tunnel pool private to one relay. */
export function createCodexUpstreamTransport(policy?: SsrFPolicy) {
  const pool = createEnvProxyTunnelPool({
    maxEntries: 2,
    idleTtlMs: UPSTREAM_IDLE_MS,
    maxAgeMs: UPSTREAM_MAX_REUSE_AGE_MS,
    maxActiveLeases: UPSTREAM_POOLED_CONNECTIONS,
  });
  const counts: CodexRelayTransportCounts = { http: 0, websocket: 0, upgrades: 0, refusals: 0 };
  return {
    counts: (): CodexRelayTransportCounts => ({ ...counts }),
    count(kind: keyof CodexRelayTransportCounts): void {
      counts[kind] += 1;
    },
    async fetch(
      target: URL,
      init: RequestInit & { duplex: "half" },
      signal: AbortSignal,
      beforeRequest: () => void,
    ): Promise<GuardedUpstream> {
      const startedAt = performance.now();
      const guarded = await fetchWithSsrFGuard({
        url: target.toString(),
        init,
        signal,
        beforeRequest,
        requireHttps: true,
        maxRedirects: 0,
        capture: false,
        mode: "trusted_env_proxy",
        ...(policy ? { policy } : {}),
        auditContext: "codex-parent-local-inference",
        dispatcherPool: pool,
      });
      logUpstreamRequest(guarded, performance.now() - startedAt);
      return guarded;
    },
    close(): void {
      void pool.closeAll();
    },
  };
}

/** Content-free upstream transport timing: no URL, headers, identity or body. */
function logUpstreamRequest(guarded: GuardedUpstream, ttfbMs: number): void {
  const connection = guarded.connection;
  upstreamLog.debug("upstream request", {
    // An unpooled request (no proxy, or a busy pool) opened its own connection.
    pooled: connection !== undefined,
    reused: connection?.reused ?? false,
    ...(connection?.connectMs !== undefined ? { connect_ms: connection.connectMs } : {}),
    ttfb_ms: Math.round(ttfbMs),
    status_class: `${Math.floor(guarded.response.status / 100)}xx`,
  });
}

export type CodexInferenceUpstreamOptions = {
  upstream: URL;
  oauth?: CodexResponsesOAuth;
  preserveAzureUrlFeatures?: boolean;
  preserveCodexBackendRoutes?: boolean;
};

/** Freeze the provider destination and its authenticated private route together. */
export function createCodexInferenceUpstream(params: CodexInferenceUpstreamOptions) {
  const upstream = new URL(params.upstream);
  if (upstream.protocol !== "https:" || upstream.username || upstream.password || upstream.hash) {
    throw new Error("Codex inference requires a credential-free HTTPS upstream URL");
  }
  if (params.oauth && upstream.href.replace(/\/$/, "") !== "https://api.openai.com/v1") {
    throw new Error("ChatGPT subscription sharing requires the public Responses endpoint");
  }
  // Match provider fake-IP routing without allowing other private destinations.
  const policy = {
    allowRfc2544BenchmarkRange: true,
    allowIpv6UniqueLocalRange: true,
    hostnameAllowlist: [upstream.hostname],
  } satisfies SsrFPolicy;
  const upstreamPath = upstream.pathname.replace(/\/+$/, "");
  // Preserve native Azure feature detection and the Guardian backend suffix through loopback.
  const pathPrefix =
    "/" +
    generateSecureToken({ bytes: 32, redact: true }) +
    (params.preserveAzureUrlFeatures ? "/azure-api." : "") +
    upstreamPath +
    (params.preserveCodexBackendRoutes && !upstreamPath.endsWith("/backend-api/codex")
      ? "/backend-api/codex"
      : params.preserveCodexBackendRoutes === false && upstreamPath.endsWith("/backend-api/codex")
        ? "/native-responses"
        : "");
  return { upstream, upstreamPath, pathPrefix, policy };
}
