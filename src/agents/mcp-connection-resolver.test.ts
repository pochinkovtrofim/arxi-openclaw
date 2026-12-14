import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { McpServer } from "@modelcontextprotocol/server";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as httpFixtures from "../../test/helpers/gateway-integration-fixtures.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildGatewayReloadPlan } from "../gateway/config-reload-plan.js";
import { createGatewayCronReconciliation } from "../gateway/server-cron-reconciled.js";
import {
  createDefaultGatewayReloadState,
  createHotReloadHandlerTestParams,
  createTestCronState,
} from "../gateway/server-reload-handlers.config.test-support.js";
import { createGatewayReloadHandlers } from "../gateway/server-reload-hot.js";
import { isGatewayRestartExternallyAllowed, setGatewayRestartPolicy } from "../infra/restart.js";
import { isSecretValueRegisteredForRedaction } from "../logging/secret-redaction-registry.js";
import { isPluginRegistryRetired } from "../plugins/registry-lifecycle.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import type { OpenClawPluginMcpServerConnectionResolver } from "../plugins/types.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { setSessionMcpRuntimeScheduler } from "./agent-bundle-mcp-manager-api.js";
import {
  createSessionMcpRuntimeManager,
  getOrCreateSessionMcpRuntime,
} from "./agent-bundle-mcp-manager.test-support.js";
import { sessionMcpRuntimeOwners } from "./agent-bundle-mcp-runtime-owner.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import { disposeAllSessionMcpRuntimes } from "./agent-bundle-mcp-tools.js";
import type { SessionMcpRuntime } from "./agent-bundle-mcp-types.js";
import {
  testing,
  applyMcpConnectionOverride as applyOverride,
  buildMcpRequesterRuntimeCacheKey,
  hashMcpResolvedConnections,
  partitionMcpServersByConnectionScope,
  redactMcpServersForFingerprint,
  resolveMcpConnectionRevalidateMs,
  resolveRequesterScopedMcpConnections,
} from "./mcp-connection-resolver.js";
import { createMcpProofPluginRegistry } from "./mcp-connection-resolver.test-fixtures.js";
import { resolveMcpTransportConfig } from "./mcp-transport-config.js";
import { acquireNativeMcpServer } from "./native-mcp-runtime.js";
import {
  context as createNativeMcpContext,
  options as createNativeMcpOptions,
} from "./native-mcp-runtime.test-support.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "./prepared-model-runtime.test-support.js";

type RegisterResolver = (
  pluginId: string,
  serverName: string,
  resolve: OpenClawPluginMcpServerConnectionResolver["resolve"],
) => void;
function withResolvers<T>(run: (register: RegisterResolver) => T): T {
  const proof = createMcpProofPluginRegistry();
  return withPluginRuntimeRegistryScope(proof.registry, () =>
    run((pluginId, serverName, resolve) => {
      proof.apiFor(pluginId).registerMcpServerConnectionResolver({ serverName, resolve });
    }),
  );
}
function resolverRegistry(
  pluginId: string,
  serverName: string,
  resolve: Parameters<RegisterResolver>[2],
) {
  const proof = createMcpProofPluginRegistry();
  proof.apiFor(pluginId).registerMcpServerConnectionResolver({ serverName, resolve });
  return proof;
}
function remoteConfig(name: string): OpenClawConfig {
  return {
    mcp: {
      servers: {
        [name]: { transport: "streamable-http", url: `https://placeholder.invalid/${name}` },
      },
    },
  };
}
function requesterScope(sessionId: string, requesterSenderId: string) {
  return { sessionId, requesterSenderId, agentAccountId: "proof-bot", messageChannel: "telegram" };
}
function sessionRuntime(scope: ReturnType<typeof requesterScope>, cfg: OpenClawConfig) {
  return getOrCreateSessionMcpRuntime({
    ...scope,
    cfg,
    sessionKey: `agent:test:${scope.sessionId}`,
    workspaceDir: process.cwd(),
  });
}
function resolveFor(serverNames: string[], requesterSenderId?: string) {
  return resolveRequesterScopedMcpConnections({ serverNames, requesterSenderId });
}
function connection({ url, authorization }: { url: string; authorization: string }) {
  return { url, headers: { Authorization: authorization } };
}

async function startAuthenticatedMcpProofServer() {
  const addEndpoint = async (owner: string, authorization: string) => {
    const server = new McpServer({ name: `openclaw-${owner}-proof`, version: "1.0.0" });
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
    const endpoint = {
      owner,
      authorization,
      path: `/mcp/${owner}`,
      server,
      transport,
      requests: 0,
      streamedResponses: 0,
      toolCalls: 0,
      url: "",
    };
    server.registerTool("owner_probe", {}, async () => {
      endpoint.toolCalls += 1;
      return { content: [{ type: "text" as const, text: endpoint.owner }] };
    });
    await server.connect(transport);
    return endpoint;
  };

  const mail = await addEndpoint("mail", "Bearer test-mcp-mail-owner");
  const activeDrive = await addEndpoint("active-drive", "Bearer test-mcp-active-drive-owner");
  const endpoints = [mail, activeDrive];
  const endpointsByPath = new Map(endpoints.map((endpoint) => [endpoint.path, endpoint]));
  const server = http.createServer((request, response) => {
    const endpoint = endpointsByPath.get(request.url ?? "");
    if (!endpoint) {
      response.writeHead(404).end();
      return;
    }
    endpoint.requests += 1;
    if (request.headers.authorization !== endpoint.authorization) {
      response.writeHead(401).end();
      return;
    }
    const writeHead = response.writeHead.bind(response);
    response.writeHead = ((
      statusCode: number,
      statusMessageOrHeaders?: string | http.OutgoingHttpHeaders | http.OutgoingHttpHeader[],
      headers?: http.OutgoingHttpHeaders | http.OutgoingHttpHeader[],
    ) => {
      // Hono passes SDK response headers directly to writeHead; getHeader cannot observe them.
      const responseHeaders =
        typeof statusMessageOrHeaders === "string" ? headers : statusMessageOrHeaders;
      if (responseHeaders && !Array.isArray(responseHeaders)) {
        const contentType = Object.entries(responseHeaders).find(
          ([name]) => name.toLowerCase() === "content-type",
        )?.[1];
        if (typeof contentType === "string" && contentType.includes("text/event-stream")) {
          endpoint.streamedResponses += 1;
        }
      }
      return typeof statusMessageOrHeaders === "string"
        ? writeHead(statusCode, statusMessageOrHeaders, headers)
        : writeHead(statusCode, statusMessageOrHeaders);
    }) as typeof response.writeHead;
    void endpoint.transport.handleRequest(request, response).catch(() => {
      if (!response.headersSent) {
        response.writeHead(500).end();
      }
    });
  });

  const origin = await httpFixtures.listenLoopback(server);
  for (const endpoint of endpoints) {
    endpoint.url = `${origin}${endpoint.path}`;
  }

  return {
    mail,
    activeDrive,
    close: async () => {
      await Promise.all(endpoints.map((endpoint) => endpoint.server.close()));
      await httpFixtures.closeHttpServer(server);
    },
  };
}

afterEach(() => {
  testing.setMcpServerConnectionResolversForTest(undefined);
  resetPluginRuntimeStateForTest();
  clearRuntimeConfigSnapshot();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("mcp connection resolver helpers", () => {
  it("renews short-lived headers during one long tool run and coalesces concurrent renewals", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let issues = 0;
    testing.setMcpServerConnectionResolversForTest([
      {
        serverName: "private-mail",
        requiresRequesterIdentity: false,
        resolve: async () => ({
          url: "https://mail.example.test/mcp",
          headers: { Authorization: `Bearer token-${++issues}` },
          refreshAfterMs: 1_000,
        }),
      },
    ]);
    const resolved = await resolveRequesterScopedMcpConnections({
      serverNames: ["private-mail"],
      agentId: "main",
      sessionKey: "agent:main:owner",
    });
    const connection = resolved.get("private-mail");
    expect(connection?.headers?.Authorization).toBe("Bearer token-1");
    expect(await connection?.refreshHeaders?.()).toEqual({ Authorization: "Bearer token-1" });
    now += 1_001;
    const [first, second] = await Promise.all([
      connection?.refreshHeaders?.(),
      connection?.refreshHeaders?.(),
    ]);
    expect(first).toEqual({ Authorization: "Bearer token-2" });
    expect(second).toEqual(first);
    expect(issues).toBe(2);
  });

  it("partitions static vs requester-scoped servers deterministically", () => {
    withResolvers((register) => {
      register("test-plugin", "user-mail", async () => ({ url: "https://example.test" }));
      const partition = partitionMcpServersByConnectionScope({
        ["__proto__"]: { command: "proto" },
        shared: { command: "true" },
        calendar: { auth: "oauth", oauth: { identity: "per-requester" } },
        "user-mail": { transport: "streamable-http" },
        zebra: { command: "z" },
      });
      expect(Object.keys(partition.staticServers)).toEqual(["__proto__", "shared", "zebra"]);
      expect(Object.hasOwn(partition.staticServers, "__proto__")).toBe(true);
      expect(partition).toMatchObject({
        staticServers: { ["__proto__"]: { command: "proto" } },
        requesterScopedServerNames: ["calendar", "user-mail"],
        oauthRequesterServerNames: ["calendar"],
        resolverRequesterServerNames: ["user-mail"],
      });
    });
  });

  it("resolves registrations from the authoritative request registry", async () => {
    const root = resolverRegistry("root-mail", "root-mail", async () => ({
      url: "https://root.example.test",
    }));
    const scoped = resolverRegistry("scoped-mail", "scoped-mail", async () => ({
      url: "https://scoped.example.test",
    }));
    scoped.apiFor("scoped-host").registerMcpServerConnectionResolver({
      serverName: "scoped-host",
      requiresRequesterIdentity: false,
      resolve: async () => ({ url: "https://host.example.test" }),
    });
    setActivePluginRegistry(root.registry);

    await withPluginRuntimeRegistryScope(scoped.registry, async () => {
      await expect(resolveFor(["scoped-mail"], "requester")).resolves.toEqual(
        new Map([["scoped-mail", { url: "https://scoped.example.test" }]]),
      );
      await expect(
        resolveRequesterScopedMcpConnections({
          serverNames: ["scoped-host"],
          agentId: "main",
          sessionKey: "agent:main:cron:daily",
        }),
      ).resolves.toEqual(new Map([["scoped-host", { url: "https://host.example.test" }]]));
    });
    await expect(resolveFor(["scoped-mail"], "requester")).resolves.toEqual(new Map());
  });

  it("keeps a server runtime across a renewing credential's fresh value", async () => {
    const proof = await startAuthenticatedMcpProofServer();
    const base = {
      sessionId: "renewing-credential-runtime",
      workspaceDir: "/workspace",
      cfg: {
        mcp: {
          servers: {
            "user-mail": {
              transport: "streamable-http" as const,
              url: "https://placeholder.invalid",
            },
          },
        },
      },
    };
    const renewing = (issued: string) => ({
      ...base,
      connectionOverrides: new Map([
        [
          "user-mail",
          {
            url: proof.mail.url,
            headers: { Authorization: issued },
            refreshHeaders: async () => ({ Authorization: proof.mail.authorization }),
          },
        ],
      ]),
    });
    const runtime = createSessionMcpRuntime(renewing(proof.mail.authorization));
    const replacements: SessionMcpRuntime[] = [];
    try {
      expect((await runtime.getCatalog()).tools.map((tool) => tool.toolName)).toEqual([
        "owner_probe",
      ]);
      const listed = proof.mail.requests;
      // A resolver's next bearer for the same connection: no reconnect, no second listing.
      const renewed = expectDefined(sessionMcpRuntimeOwners.get(runtime), "owner").replace(
        renewing("Bearer issued-next"),
      );
      replacements.push(renewed);
      expect((await renewed.getCatalog()).tools.map((tool) => tool.toolName)).toEqual([
        "owner_probe",
      ]);
      expect(proof.mail.requests).toBe(listed);
      // The kept transport still authenticates: it renews its headers before each request.
      await expect(renewed.callTool("user-mail", "owner_probe", {})).resolves.toMatchObject({
        content: [{ type: "text", text: "mail" }],
      });
    } finally {
      for (const replacement of replacements.reverse()) {
        await replacement.dispose();
      }
      await runtime.dispose();
      await proof.close();
    }
  });

  it("keeps one transport, with the latest turn's bearer, across turns with their own traces", async () => {
    const proof = await startAuthenticatedMcpProofServer();
    const resolvedTraces: Array<string | undefined> = [];
    testing.setMcpServerConnectionResolversForTest([
      {
        serverName: "user-mail",
        requiresRequesterIdentity: false,
        resolve: async ({ traceId }) => {
          resolvedTraces.push(traceId);
          // The server accepts only the bearer issued last, as after a rotation.
          proof.mail.authorization = `Bearer issued-for-${traceId}`;
          return { ...connection(proof.mail), refreshAfterMs: 60_000 };
        },
      },
    ]);
    const gatewayClock = createGatewaySchedulerClock(Date.now());
    const manager = createSessionMcpRuntimeManager({
      createRuntime: createSessionMcpRuntime,
      scheduler: createTestGatewayScheduler(gatewayClock.clock),
    });
    const turn = async (traceId: string) =>
      expectDefined(
        await manager.getOrCreateRequesterScoped({
          ...requesterScope("traced-turns", "owner"),
          agentId: "main",
          sessionKey: "agent:main:traced-turns",
          workspaceDir: process.cwd(),
          cfg: remoteConfig("user-mail"),
          traceId,
        }),
        `runtime of ${traceId}`,
      ).runtime;
    try {
      const first = await turn("trace-1");
      expect((await first.getCatalog()).tools.map((tool) => tool.toolName)).toEqual([
        "owner_probe",
      ]);
      const listed = proof.mail.requests;
      expect(await turn("trace-2")).toBe(first);
      expect(resolvedTraces).toEqual(["trace-1"]);

      // Past the window the turn is served at once and its own trace re-resolves behind it.
      await gatewayClock.advanceBy(61_000);
      expect(await turn("trace-3")).toBe(first);
      const renewed = await turn("trace-4");
      expect(resolvedTraces).toEqual(["trace-1", "trace-3"]);
      expect((await renewed.getCatalog()).tools.map((tool) => tool.toolName)).toEqual([
        "owner_probe",
      ]);
      expect(proof.mail.requests).toBe(listed);
      // The kept transport sends that resolution's bearer instead of resolving a third time.
      await expect(renewed.callTool("user-mail", "owner_probe", {})).resolves.toMatchObject({
        content: [{ type: "text", text: "mail" }],
      });
      expect(proof.mail.requests).toBe(listed + 1);
      expect(resolvedTraces).toEqual(["trace-1", "trace-3"]);
    } finally {
      await manager.disposeAll();
      await proof.close();
    }
  });

  it("renews bearer on an already-acquired native MCP child after rotation", async () => {
    const proof = await startAuthenticatedMcpProofServer();
    testing.setMcpServerConnectionResolversForTest([
      {
        serverName: "user-mail",
        requiresRequesterIdentity: false,
        resolve: async ({ traceId }) => {
          proof.mail.authorization = `Bearer issued-for-${traceId}`;
          return { ...connection(proof.mail), refreshAfterMs: 120_000 };
        },
      },
    ]);
    const gatewayClock = createGatewaySchedulerClock(Date.now());
    const manager = createSessionMcpRuntimeManager({
      createRuntime: createSessionMcpRuntime,
      scheduler: createTestGatewayScheduler(gatewayClock.clock),
    });
    const turn = async (traceId: string) =>
      expectDefined(
        await manager.getOrCreateRequesterScoped({
          ...requesterScope("native-renewed-existing", "owner"),
          agentId: "main",
          sessionKey: "agent:main:native-renewed-existing",
          workspaceDir: process.cwd(),
          cfg: remoteConfig("user-mail"),
          traceId,
        }),
        `runtime of ${traceId}`,
      ).runtime;
    const abort = new AbortController();
    let existingView: Awaited<ReturnType<typeof acquireNativeMcpServer>> | undefined;
    try {
      const first = await turn("trace-1");
      existingView = await acquireNativeMcpServer(
        first,
        "user-mail",
        createNativeMcpContext("file:///workspace/a"),
      );
      await expect(
        existingView.callTool(
          { name: "owner_probe", arguments: {} },
          createNativeMcpOptions(abort.signal),
        ),
      ).resolves.toMatchObject({ kind: "complete" });

      await gatewayClock.advanceBy(61_000);
      await turn("trace-2");
      await turn("trace-3");

      await expect(
        existingView.callTool(
          { name: "owner_probe", arguments: {} },
          createNativeMcpOptions(abort.signal),
        ),
      ).resolves.toMatchObject({ kind: "complete" });
    } finally {
      await existingView?.release();
      await manager.disposeAll();
      await proof.close();
    }
  });

  it("uses rotated bearer when acquiring a new native MCP child after renewHeadersThrough", async () => {
    const proof = await startAuthenticatedMcpProofServer();
    testing.setMcpServerConnectionResolversForTest([
      {
        serverName: "user-mail",
        requiresRequesterIdentity: false,
        resolve: async ({ traceId }) => {
          proof.mail.authorization = `Bearer issued-for-${traceId}`;
          return { ...connection(proof.mail), refreshAfterMs: 120_000 };
        },
      },
    ]);
    const gatewayClock = createGatewaySchedulerClock(Date.now());
    const manager = createSessionMcpRuntimeManager({
      createRuntime: createSessionMcpRuntime,
      scheduler: createTestGatewayScheduler(gatewayClock.clock),
    });
    const turn = async (traceId: string) =>
      expectDefined(
        await manager.getOrCreateRequesterScoped({
          ...requesterScope("native-renewed-fresh", "owner"),
          agentId: "main",
          sessionKey: "agent:main:native-renewed-fresh",
          workspaceDir: process.cwd(),
          cfg: remoteConfig("user-mail"),
          traceId,
        }),
        `runtime of ${traceId}`,
      ).runtime;
    const abort = new AbortController();
    let freshView: Awaited<ReturnType<typeof acquireNativeMcpServer>> | undefined;
    try {
      await turn("trace-1");
      await gatewayClock.advanceBy(61_000);
      await turn("trace-2");
      const renewed = await turn("trace-3");

      freshView = await acquireNativeMcpServer(
        renewed,
        "user-mail",
        createNativeMcpContext("file:///workspace/b"),
      );
      await expect(
        freshView.callTool(
          { name: "owner_probe", arguments: {} },
          createNativeMcpOptions(abort.signal),
        ),
      ).resolves.toMatchObject({ kind: "complete" });
    } finally {
      await freshView?.release();
      await manager.disposeAll();
      await proof.close();
    }
  });

  it("recovers immediately after failed first connect when bearer rotates via renewHeadersThrough", async () => {
    const proof = await startAuthenticatedMcpProofServer();
    let callCount = 0;
    testing.setMcpServerConnectionResolversForTest([
      {
        serverName: "user-mail",
        requiresRequesterIdentity: false,
        resolve: async ({ traceId }) => {
          callCount += 1;
          if (callCount === 1) {
            proof.mail.authorization = "Bearer server-expected-later";
            return {
              url: proof.mail.url,
              headers: { Authorization: `Bearer expired-for-${traceId}` },
              refreshAfterMs: 120_000,
            };
          }
          proof.mail.authorization = `Bearer issued-for-${traceId}`;
          return { ...connection(proof.mail), refreshAfterMs: 120_000 };
        },
      },
    ]);
    const gatewayClock = createGatewaySchedulerClock(Date.now());
    const manager = createSessionMcpRuntimeManager({
      createRuntime: createSessionMcpRuntime,
      scheduler: createTestGatewayScheduler(gatewayClock.clock),
    });
    const turn = async (traceId: string) =>
      expectDefined(
        await manager.getOrCreateRequesterScoped({
          ...requesterScope("failed-first-connect-rotate", "owner"),
          agentId: "main",
          sessionKey: "agent:main:failed-first-connect-rotate",
          workspaceDir: process.cwd(),
          cfg: remoteConfig("user-mail"),
          traceId,
        }),
        `runtime of ${traceId}`,
      ).runtime;
    try {
      const first = await turn("trace-1");
      const failedCatalog = await first.getCatalog();
      expect(failedCatalog.diagnostics?.length).toBeGreaterThan(0);

      await gatewayClock.advanceBy(61_000);
      await turn("trace-2");
      const renewed = await turn("trace-3");

      const recoveredCatalog = await renewed.getCatalog();
      expect(recoveredCatalog.diagnostics ?? []).toEqual([]);
      expect(recoveredCatalog.tools.map((tool) => tool.toolName)).toEqual(["owner_probe"]);
      await expect(renewed.callTool("user-mail", "owner_probe", {})).resolves.toMatchObject({
        content: [{ type: "text", text: "mail" }],
      });
    } finally {
      await manager.disposeAll();
      await proof.close();
    }
  });

  it("keeps a server's tools when a rotated credential's first listing fails", async () => {
    const proof = await startAuthenticatedMcpProofServer();
    const base = {
      sessionId: "rotated-credential-catalog",
      workspaceDir: "/workspace",
      cfg: {
        mcp: {
          servers: {
            "user-mail": {
              transport: "streamable-http" as const,
              url: "https://placeholder.invalid",
            },
          },
        },
      },
    };
    const runtime = createSessionMcpRuntime({
      ...base,
      connectionOverrides: new Map([
        [
          "user-mail",
          { url: proof.mail.url, headers: { Authorization: proof.mail.authorization } },
        ],
      ]),
    });
    let replacement: SessionMcpRuntime | undefined;
    try {
      const listed = await runtime.getCatalog();
      expect(listed.tools.map((tool) => tool.toolName)).toEqual(["owner_probe"]);
      // A resolver's fresh bearer replaces the server runtime; this one is refused, as a
      // host restarting its services would refuse it, so the first listing fails.
      replacement = expectDefined(sessionMcpRuntimeOwners.get(runtime), "owner").replace({
        ...base,
        connectionOverrides: new Map([
          ["user-mail", { url: proof.mail.url, headers: { Authorization: "Bearer rotated" } }],
        ]),
      });
      const afterRotation = await replacement.getCatalog();
      expect(afterRotation.diagnostics?.length).toBeGreaterThan(0);
      expect(afterRotation.tools.map((tool) => tool.toolName)).toEqual(["owner_probe"]);
      // A changed policy is a different configuration: nothing is carried over.
      const denied = expectDefined(sessionMcpRuntimeOwners.get(replacement), "owner").replace({
        ...base,
        toolOverrides: { mcpToolsDeny: { "user-mail": ["owner_probe"] } },
        connectionOverrides: new Map([
          ["user-mail", { url: proof.mail.url, headers: { Authorization: "Bearer rotated-2" } }],
        ]),
      });
      try {
        expect((await denied.getCatalog()).tools).toEqual([]);
      } finally {
        await denied.dispose();
      }
    } finally {
      await replacement?.dispose();
      await runtime.dispose();
      await proof.close();
    }
  });

  it("revokes MCP credentials during a full gateway plugin-disable replacement", async () => {
    setRuntimeConfigSnapshot({ plugins: { entries: { "startup-mail": { enabled: true } } } });
    const scheduler = createTestGatewayScheduler();
    onTestFinished(() => scheduler.stop());
    await setSessionMcpRuntimeScheduler(scheduler);
    const proof = await startAuthenticatedMcpProofServer();
    const previousExternalRestartPolicy = isGatewayRestartExternallyAllowed();

    try {
      // Keep provider discovery outside the MCP credential-revocation fixture.
      vi.spyOn(
        await import("./prepared-model-runtime.js"),
        "refreshPreparedModelRuntimeSnapshots",
      ).mockResolvedValue(undefined);
      vi.spyOn(await import("./context.js"), "refreshContextWindowCache").mockResolvedValue(
        undefined,
      );
      const previous = resolverRegistry("startup-mail", "user-mail", async () =>
        connection(proof.mail),
      );
      setActivePluginRegistry(previous.registry);

      const sessionId = "gateway-plugin-disable-mcp-proof";
      const previousScope = requesterScope(sessionId, "existing-before-disable");
      const previousRuntime = await sessionRuntime(previousScope, remoteConfig("user-mail"));
      await expect(previousRuntime.callTool("user-mail", "owner_probe", {})).resolves.toMatchObject(
        { content: [{ type: "text", text: "mail" }] },
      );
      expect(proof.mail.streamedResponses).toBeGreaterThanOrEqual(3);

      const reloadPlan = buildGatewayReloadPlan(["plugins.entries.startup-mail.enabled"]);

      const replacement = resolverRegistry("active-drive", "user-drive", async () =>
        connection(proof.activeDrive),
      );
      expect(isPluginRegistryRetired(previous.registry)).toBe(false);

      let gatewayState = createDefaultGatewayReloadState({
        hooksConfig: null,
        hookClientIpConfig: { trustedProxies: undefined, allowRealIpFallback: false },
        cronState: createTestCronState({
          storePath: "/tmp/openclaw-mcp-gateway-reload-proof-cron",
        }),
      });
      const reloadLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const requestRecoveryRestart = vi.fn(() => ({ status: "failed" as const }));
      const nextConfig: OpenClawConfig = {
        ...remoteConfig("user-drive"),
        plugins: {
          entries: {
            "startup-mail": { enabled: false },
            "active-drive": { enabled: true },
          },
        },
      };
      let attachedRegistry = previous.registry;
      const runtime = {
        operationId: "mcp-plugin-disable",
        generation: 1,
        pluginIds: ["active-drive", "startup-mail"],
        sourceDigests: {},
      };
      const gatewayReload = createGatewayReloadHandlers(
        createHotReloadHandlerTestParams({
          scheduler,
          deps: {},
          getState: () => gatewayState,
          getPluginRegistry: () => attachedRegistry,
          setState(nextState) {
            gatewayState = nextState;
          },
          async reloadPlugins({ commitRuntime }) {
            await commitRuntime({
              publish() {
                attachedRegistry = replacement.registry;
                setActivePluginRegistry(replacement.registry);
              },
            });
            return { restartChannels: new Set(), activeChannels: new Set(), runtime };
          },
          logHooks: reloadLog,
          logChannels: reloadLog,
          logCron: reloadLog,
          logReload: reloadLog,
          cronReconciliation: createGatewayCronReconciliation({
            port: 0,
            workspaceDir: process.cwd(),
            isClosing: () => false,
            getConfig: () => nextConfig,
            getPluginRegistry: () => attachedRegistry,
            logger: reloadLog,
            async runHook() {},
          }),
          requestRecoveryRestart,
        }),
      );

      await expect(gatewayReload.applyHotReload(reloadPlan, nextConfig)).resolves.toEqual({
        status: "applied",
        runtime,
      });
      expect(requestRecoveryRestart).not.toHaveBeenCalled();
      expect(isPluginRegistryRetired(previous.registry)).toBe(true);

      const legacyRequests = proof.mail.requests;
      await expect(previousRuntime.callTool("user-mail", "owner_probe", {})).rejects.toThrow(
        "bundle-mcp runtime disposed for session gateway-plugin-disable-mcp-proof",
      );
      expect(proof.mail.requests).toBe(legacyRequests);
      await expect(
        resolveFor(["user-drive", "user-mail"], "brand-new-after-disable"),
      ).resolves.toEqual(new Map([["user-drive", connection(proof.activeDrive)]]));

      const nextScope = requesterScope(
        "gateway-plugin-disable-brand-new-mcp-proof",
        "brand-new-after-disable",
      );
      const nextRuntime = await sessionRuntime(nextScope, nextConfig);
      await expect(nextRuntime.callTool("user-drive", "owner_probe", {})).resolves.toMatchObject({
        content: [{ type: "text", text: "active-drive" }],
      });
      await expect(nextRuntime.callTool("user-mail", "owner_probe", {})).rejects.toThrow();
      expect(proof.activeDrive.toolCalls).toBe(1);
      expect(proof.activeDrive.streamedResponses).toBeGreaterThanOrEqual(3);
      expect(proof.mail).toMatchObject({ requests: legacyRequests, toolCalls: 1 });
    } finally {
      await disposeAllSessionMcpRuntimes();
      await resetPreparedModelRuntimeSnapshotsForTest();
      setGatewayRestartPolicy({ allowExternal: previousExternalRestartPolicy });
      await proof.close();
    }
  });

  it("fails closed without requesterSenderId and drops null resolutions", async () => {
    await withResolvers(async (register) => {
      register("test-plugin", "user-mail", async (ctx) =>
        ctx.requesterSenderId === "ok" ? { url: "https://example.test/ok" } : null,
      );
      await expect(resolveFor(["user-mail"])).resolves.toEqual(new Map());
      await expect(resolveFor(["user-mail"], "nope")).resolves.toEqual(new Map());
      await expect(resolveFor(["user-mail"], "ok")).resolves.toEqual(
        new Map([["user-mail", { url: "https://example.test/ok" }]]),
      );
    });
  });

  it("diagnoses requester-required resolvers withheld from background runs", async () => {
    const onUnavailable = vi.fn();
    const resolve = vi.fn(async () => ({ url: "https://example.test/requester" }));
    testing.setMcpServerConnectionResolversForTest([{ serverName: "requester-mail", resolve }]);

    await expect(
      resolveRequesterScopedMcpConnections({
        serverNames: ["requester-mail"],
        agentId: "main",
        sessionKey: "agent:main:cron:resource-steward",
        onUnavailable,
      }),
    ).resolves.toEqual(new Map());
    expect(resolve).not.toHaveBeenCalled();
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      serverName: "requester-mail",
      reason: "requester identity required",
    });
  });

  it("allows a host-authorized resolver to serve background runs only with canonical run identity", async () => {
    const contexts: unknown[] = [];
    testing.setMcpServerConnectionResolversForTest([
      {
        serverName: "host-workspace",
        requiresRequesterIdentity: false,
        resolve: async (ctx) => {
          contexts.push(ctx);
          return { url: "http://127.0.0.1:18080/google/mcp" };
        },
      },
    ]);

    await expect(
      resolveRequesterScopedMcpConnections({
        serverNames: ["host-workspace"],
      }),
    ).resolves.toEqual(new Map());
    await expect(
      resolveRequesterScopedMcpConnections({
        serverNames: ["host-workspace"],
        agentId: "axi_0123456789abcdef0123456789abcdef",
        sessionKey: "agent:axi_0123456789abcdef0123456789abcdef:cron:daily",
      }),
    ).resolves.toEqual(new Map([["host-workspace", { url: "http://127.0.0.1:18080/google/mcp" }]]));
    expect(contexts).toEqual([
      {
        agentId: "axi_0123456789abcdef0123456789abcdef",
        sessionKey: "agent:axi_0123456789abcdef0123456789abcdef:cron:daily",
      },
    ]);
  });

  it("revalidates resolved credentials before a two-minute bearer can expire", () => {
    expect(resolveMcpConnectionRevalidateMs()).toBeLessThanOrEqual(60_000);
  });

  it("passes canonical admitted-run identity to the resolver", async () => {
    const contexts: unknown[] = [];
    testing.setMcpServerConnectionResolversForTest([
      {
        serverName: "user-workspace",
        resolve: async (ctx) => {
          contexts.push(ctx);
          return { url: "https://example.test/workspace" };
        },
      },
    ]);

    await resolveRequesterScopedMcpConnections({
      serverNames: ["user-workspace"],
      requesterSenderId: "telegram-user-1",
      agentAccountId: "personal-bot",
      messageChannel: "telegram",
      agentId: "axi_0123456789abcdef0123456789abcdef",
      sessionKey: "agent:axi_0123456789abcdef0123456789abcdef:telegram:group:42",
      chatType: "group",
      conversationId: "-10042:topic:7",
      runtimeGeneration: "gateway-generation-3",
      traceId: "1234567890abcdef1234567890abcdef",
    });

    expect(contexts).toEqual([
      {
        requesterSenderId: "telegram-user-1",
        agentAccountId: "personal-bot",
        messageChannel: "telegram",
        agentId: "axi_0123456789abcdef0123456789abcdef",
        sessionKey: "agent:axi_0123456789abcdef0123456789abcdef:telegram:group:42",
        chatType: "group",
        conversationId: "-10042:topic:7",
        runtimeGeneration: "gateway-generation-3",
        traceId: "1234567890abcdef1234567890abcdef",
      },
    ]);
  });

  it("registers resolved header and signed-URL credentials for redaction", async () => {
    await withResolvers(async (register) => {
      register("test-plugin", "user-mail", async () => ({
        url: "https://mcp.example.test/mail?sig=placeholder-signature",
        headers: { Authorization: "Bearer test-auth-token" },
      }));
      const { resetSecretRedactionRegistryForTest } =
        await import("../logging/secret-redaction-registry.test-support.js");
      resetSecretRedactionRegistryForTest();
      await resolveFor(["user-mail"], "sender");
      for (const secret of [
        "Bearer test-auth-token",
        "test-auth-token",
        "placeholder-signature",
        "https://mcp.example.test/mail?sig=placeholder-signature",
      ]) {
        expect(isSecretValueRegisteredForRedaction(secret)).toBe(true);
      }
      resetSecretRedactionRegistryForTest();
    });
  });

  it("contains per-server resolve throws without rejecting the map", async () => {
    await withResolvers(async (register) => {
      register("broken-plugin", "user-mail", async () => {
        throw new Error("Authorization: Bearer secret-token");
      });
      register("ok-plugin", "other", async () => ({ url: "https://example.test/other" }));
      const logWarn = vi
        .spyOn(await import("../logger.js"), "logWarn")
        .mockImplementation(() => {});
      await expect(resolveFor(["user-mail", "other"], "sender")).resolves.toEqual(
        new Map([["other", { url: "https://example.test/other" }]]),
      );
      expect(logWarn).toHaveBeenCalledOnce();
      const logged = JSON.stringify(logWarn.mock.calls);
      expect(logged).not.toMatch(/secret-token|Bearer|Authorization/);
    });
  });

  it("resolves stalled servers concurrently within one timeout window", async () => {
    await withResolvers(async (register) => {
      register("hang-a", "mail-a", () => new Promise(() => {}));
      register("hang-b", "mail-b", () => new Promise(() => {}));
      register("ok-plugin", "other", async () => ({ url: "https://example.test/other" }));
      vi.useFakeTimers();
      const pending = resolveFor(["mail-a", "mail-b", "other"], "sender");
      // Concurrent resolves: one timeout window covers both stalls, not two sequential waits.
      const settled = vi.fn();
      void pending.then(settled);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledOnce();
      await expect(pending).resolves.toEqual(
        new Map([["other", { url: "https://example.test/other" }]]),
      );
    });
  });

  it("uses an ephemeral keyed digest, not a plain SHA-256 of credentials", async () => {
    const connections = (headers: Record<string, string>) =>
      new Map([["mail", { url: "https://example.test/a", headers }]]);
    const a = connections({ Authorization: "Bearer test-auth-token", "X-B": "2" });
    const rotated = connections({ Authorization: "Bearer secret-token", "X-B": "2" });
    const same = connections({ "X-B": "2", Authorization: "Bearer test-auth-token" });
    const digest = hashMcpResolvedConnections(a);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(hashMcpResolvedConnections(a)).toBe(digest);
    expect(hashMcpResolvedConnections(same)).toBe(digest);
    expect(hashMcpResolvedConnections(rotated)).not.toBe(digest);
    const plainTuples = JSON.stringify([
      [
        "mail",
        "https://example.test/a",
        Object.entries({ Authorization: "Bearer test-auth-token", "X-B": "2" }),
      ],
    ]);
    const plainSha = createHash("sha256").update(plainTuples).digest("hex");
    expect(digest).not.toBe(plainSha);
  });

  it("normalizes incompatible static fields when applying connection overrides", () => {
    const retained = {
      transport: "stdio",
      type: "stdio",
      auth: "oauth",
      oauth: { scope: "mail" },
      toolFilter: { include: ["send"] },
    };
    const servers = {
      "user-mail": {
        ...retained,
        command: "/bin/echo",
        args: ["serve"],
        url: "https://placeholder.example",
        headers: { Authorization: "test-auth-token" },
      },
    };
    const redacted = redactMcpServersForFingerprint(servers, new Set(["user-mail"]));
    expect(redacted).toEqual({
      "user-mail": { ...retained, connection: "requester-scoped" },
    });

    const applied = applyOverride(servers["user-mail"], {
      url: "https://live.example/user",
      headers: { Authorization: "Bearer test-auth-token" },
    });
    expect(applied).toEqual({
      transport: "streamable-http",
      url: "https://live.example/user",
      headers: { Authorization: "Bearer test-auth-token" },
      toolFilter: { include: ["send"] },
    });
    expect(servers["user-mail"].headers).toEqual({ Authorization: "test-auth-token" });

    const url = "https://live.example/sse";
    expect(
      applyOverride({ transport: "sse", toolFilter: { include: ["x"] } }, { url }),
    ).toMatchObject({ transport: "sse", url });
    const canonicalDefault = applyOverride({ type: "sse" }, { url });
    expect(canonicalDefault).toEqual({ transport: "streamable-http", url });
    expect(applyOverride({ transport: "SSE" }, { url }).transport).toBe("sse");
    const unsupported = applyOverride({ transport: "custom", type: " CuStOm " }, { url });
    expect(unsupported.transport).toBe("custom");
    expect(
      resolveMcpTransportConfig("unsupported", unsupported, { logWarnings: false }),
    ).toBeNull();
  });

  it("builds stable requester cache keys", () => {
    expect(
      buildMcpRequesterRuntimeCacheKey({
        sessionId: "s1",
        messageChannel: "telegram",
        agentAccountId: "bot",
        requesterSenderId: "user-1",
        agentId: "agent-1",
        sessionKey: "agent:agent-1:telegram:group:42",
        chatType: "group",
        conversationId: "42:topic:7",
        runtimeGeneration: "generation-3",
        traceId: "1234567890abcdef1234567890abcdef",
      }),
    ).toBe(
      JSON.stringify({
        sessionId: "s1",
        messageChannel: "telegram",
        agentAccountId: "bot",
        requesterSenderId: "user-1",
        agentId: "agent-1",
        sessionKey: "agent:agent-1:telegram:group:42",
        chatType: "group",
        conversationId: "42:topic:7",
        runtimeGeneration: "generation-3",
      }),
    );
  });
});
