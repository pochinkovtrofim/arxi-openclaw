import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { readAnthropicCacheKeepWarmTouch } from "@openclaw/ai/transports";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  anthropicModel,
  context as anthropicContext,
  anthropicEvents,
  createAnthropicResponse,
} from "../../../../packages/ai/src/provider-transport-parity.test-support.js";
import { bindStreamLlmRuntime } from "../../../llm/model-runtime-binding.js";
import "../../ai-transport-runtime-host.js";
import { createOperationalRunInstanceRef } from "../../admitted-run-context.js";
import type { StreamFn } from "../../runtime/index.js";
import { testing as extraParamsTesting } from "../extra-params.test-support.js";
import { prepareEmbeddedAttemptTransport } from "./attempt-stream-settle.js";

const registerProviderStreamForModel = vi.hoisted(() => vi.fn());

// These cases run the Anthropic transport itself, not a provider plugin's stream.
vi.mock("../../provider-stream.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../provider-stream.js")>()),
  registerProviderStreamForModel,
}));

type PrepareTransportInput = Parameters<typeof prepareEmbeddedAttemptTransport>[0];
const admittedRunContext = {
  operationalRunInstance: createOperationalRunInstanceRef("test-run"),
};

function createTransportFixture(testCase: {
  compaction?: boolean;
  pruning: boolean;
  apiKey: string;
  baseUrl?: string;
}) {
  const streamFn = vi.fn<StreamFn>();
  bindStreamLlmRuntime(streamFn, {
    streamSimple: streamFn,
    registry: { getApiProvider: () => undefined },
  } as never);
  const session = {
    agent: {
      streamFn,
      transport: "auto",
    },
  };
  const input = {
    attempt: {
      config: {
        agents: {
          defaults: { contextPruning: { mode: testCase.pruning ? "cache-ttl" : "off" } },
        },
      },
      model: {
        api: "anthropic-messages",
        provider: "anthropic",
        id: "claude-sonnet-4-6",
        baseUrl: testCase.baseUrl ?? "https://api.anthropic.com",
      },
      modelId: "claude-sonnet-4-6",
      provider: "anthropic",
      promptCacheKey: undefined,
      resolvedApiKey: undefined,
      authStorage: { getApiKey: async () => testCase.apiKey },
      runId: "run-transport-1",
      admittedRunContext,
      runtimePlan: {
        auth: { forwardedAuthProfileId: undefined },
        transport: {
          resolveExtraParams: ({
            extraParamsOverride,
          }: {
            extraParamsOverride?: Record<string, unknown>;
          }) => ({
            transport: "sse",
            anthropicServerCompaction: testCase.compaction,
            ...extraParamsOverride,
          }),
        },
      },
      sessionId: "sess-transport-1",
    },
    session,
    settingsManager: {
      getGlobalSettings: () => ({}),
      getProjectSettings: () => ({}),
    },
    providerThinkingLevel: undefined,
    sessionAgentId: "main",
    workspaceDir: "/workspace",
    workspaceOnly: false,
    agentDir: "/agent",
    abortSignal: new AbortController().signal,
    getProviderRuntimeHandle: () => ({
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
    }),
    sandboxSessionKey: "agent:main:test",
    codeModeControlsEnabled: false,
    providerPromptState: {
      state: {},
      effectiveContextTokenBudget: 128_000,
    },
  } as unknown as PrepareTransportInput;
  return { input, session, streamFn };
}

describe("prepareEmbeddedAttemptTransport prompt cache writes", () => {
  beforeEach(() => {
    // These cases own prepared auth/config, not runtime plugin discovery.
    extraParamsTesting.setProviderRuntimeDepsForTest({ wrapProviderStreamFn: () => undefined });
  });
  afterEach(() => {
    extraParamsTesting.resetProviderRuntimeDepsForTest();
    registerProviderStreamForModel.mockReset();
  });

  it.each([
    { name: "a scheduled run after an hour idle", trigger: "cron", touchAgeMs: 60, ttl: undefined },
    { name: "a first scheduled run", trigger: "cron", touchAgeMs: null, ttl: undefined },
    { name: "a scheduled run within the hour", trigger: "cron", touchAgeMs: 30, ttl: "1h" },
    { name: "a chat turn after an hour idle", trigger: "user", touchAgeMs: 60, ttl: "1h" },
    { name: "a session without cache touches", trigger: "cron", touchAgeMs: undefined, ttl: "1h" },
    {
      name: "a scheduled turn in the main chat",
      trigger: "cron",
      touchAgeMs: 60,
      sessionKey: "agent:main:main",
      ttl: "1h",
    },
    {
      name: "a scheduled turn in a direct chat",
      trigger: "cron",
      touchAgeMs: 60,
      sessionKey: "agent:main:telegram:default:direct:42",
      ttl: "1h",
    },
  ] as const)("writes the cache for $name with ttl $ttl", async (testCase) => {
    const { trigger, touchAgeMs, ttl } = testCase;
    const previousHost = getAiTransportHost();
    const payloads: string[] = [];
    configureAiTransportHost({
      ...previousHost,
      buildModelFetch: () => async (_input, init) => {
        // The transport sends its encoded request body as bytes.
        if (!(init?.body instanceof Uint8Array)) {
          throw new Error("expected a JSON Anthropic request body");
        }
        payloads.push(new TextDecoder().decode(init.body));
        return createAnthropicResponse(anthropicEvents);
      },
    });
    const { input, session } = createTransportFixture({
      pruning: false,
      apiKey: "sk-ant-api-test",
    });
    input.attempt.model = anthropicModel;
    input.attempt.trigger = trigger;
    input.attempt.sessionKey =
      "sessionKey" in testCase ? testCase.sessionKey : "agent:main:arxi-agenda";
    input.attempt.runtimePlan!.transport.resolveExtraParams = () => ({ cacheRetention: "long" });
    input.lastCacheTouchAt =
      typeof touchAgeMs === "number" ? Date.now() - touchAgeMs * 60_000 : touchAgeMs;

    try {
      const result = await prepareEmbeddedAttemptTransport(input);
      const stream = await session.agent.streamFn(anthropicModel, anthropicContext, {});
      await stream.result();
      expect(result.effectivePromptCacheRetention).toBe(ttl ? "long" : "short");
    } finally {
      configureAiTransportHost(previousHost);
    }

    expect(payloads).toHaveLength(1);
    const payload = JSON.parse(payloads[0] ?? "{}") as { system?: unknown[] };
    expect(payload.system).toContainEqual(
      expect.objectContaining({ cache_control: { type: "ephemeral", ...(ttl ? { ttl } : {}) } }),
    );
  });

  it.each([
    { name: "a scheduled run on a cleared context", earlier: false, historyTtl: undefined },
    { name: "a scheduled run after earlier runs", earlier: true, historyTtl: "1h" },
  ] as const)("keeps one-hour system checkpoints for $name", async ({ earlier, historyTtl }) => {
    const previousHost = getAiTransportHost();
    const payloads: string[] = [];
    configureAiTransportHost({
      ...previousHost,
      buildModelFetch: () => async (_input, init) => {
        // The transport sends its encoded request body as bytes.
        if (!(init?.body instanceof Uint8Array)) {
          throw new Error("expected a JSON Anthropic request body");
        }
        payloads.push(new TextDecoder().decode(init.body));
        return createAnthropicResponse(anthropicEvents);
      },
    });
    const { input, session } = createTransportFixture({
      pruning: false,
      apiKey: "sk-ant-api-test",
    });
    const startedAtMs = Date.now();
    input.attempt.model = anthropicModel;
    input.attempt.trigger = "cron";
    input.attempt.sessionKey = "agent:main:arxi-proactive-steward";
    input.attempt.startedAtMs = startedAtMs;
    input.attempt.runtimePlan!.transport.resolveExtraParams = () => ({ cacheRetention: "long" });
    input.lastCacheTouchAt = startedAtMs - 30 * 60_000;
    Object.assign(session, {
      messages: earlier
        ? [{ role: "user", content: "earlier run", timestamp: startedAtMs - 1 }]
        : [],
    });

    try {
      await prepareEmbeddedAttemptTransport(input);
      const stream = await session.agent.streamFn(anthropicModel, anthropicContext, {});
      await stream.result();
    } finally {
      configureAiTransportHost(previousHost);
    }

    const payload = JSON.parse(payloads[0] ?? "{}") as {
      system?: Array<{ cache_control?: unknown }>;
      messages?: Array<{ content?: unknown }>;
    };
    const historyMarkers = JSON.stringify(payload.messages)
      .match(/"cache_control":\{[^}]*\}/g)
      ?.map((marker) => JSON.parse(`{${marker}}`).cache_control);
    expect(payload.system).toContainEqual(
      expect.objectContaining({ cache_control: { type: "ephemeral", ttl: "1h" } }),
    );
    expect(historyMarkers).toEqual([
      { type: "ephemeral", ...(historyTtl ? { ttl: historyTtl } : {}) },
    ]);
  });

  it.each([
    { name: "a chat turn", detached: false, ttl: "1h" },
    { name: "a detached review of it", detached: true, ttl: undefined },
  ] as const)("keeps $name warm only with the one-hour cache", async ({ detached, ttl }) => {
    const previousHost = getAiTransportHost();
    const payloads: string[] = [];
    configureAiTransportHost({
      ...previousHost,
      buildModelFetch: () => async (_input, init) => {
        // The transport sends its encoded request body as bytes.
        if (!(init?.body instanceof Uint8Array)) {
          throw new Error("expected a JSON Anthropic request body");
        }
        payloads.push(new TextDecoder().decode(init.body));
        return createAnthropicResponse(anthropicEvents);
      },
    });
    const { input, session } = createTransportFixture({
      pruning: false,
      apiKey: "sk-ant-api-test",
    });
    const sessionKey = `agent:main:keep-warm-${String(detached)}`;
    input.attempt.model = anthropicModel;
    input.attempt.trigger = "user";
    input.attempt.sessionKey = sessionKey;
    input.attempt.sessionPersistence = detached ? "detached" : "durable";
    input.attempt.config = {
      agents: { defaults: { contextPruning: { mode: "off" }, promptCacheKeepWarm: "12h" } },
    };
    input.attempt.runtimePlan!.transport.resolveExtraParams = () => ({ cacheRetention: "long" });

    try {
      await prepareEmbeddedAttemptTransport(input);
      const stream = await session.agent.streamFn(anthropicModel, anthropicContext, {});
      await stream.result();
    } finally {
      configureAiTransportHost(previousHost);
    }

    const payload = JSON.parse(payloads[0] ?? "{}") as { system?: unknown[] };
    expect(payload.system).toContainEqual(
      expect.objectContaining({ cache_control: { type: "ephemeral", ...(ttl ? { ttl } : {}) } }),
    );
    expect(readAnthropicCacheKeepWarmTouch(sessionKey, anthropicModel.id) !== undefined).toBe(
      !detached,
    );
  });
});
