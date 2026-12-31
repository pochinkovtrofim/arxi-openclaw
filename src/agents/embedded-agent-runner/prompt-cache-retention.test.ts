import { describe, expect, it } from "vitest";
import {
  resolveCacheKeepWarm,
  resolveCacheRetention,
  resolvePromptCacheInputs,
  resolveRunCacheRetention,
  resolveRunMessageCacheRetention,
} from "./prompt-cache-retention.js";

describe("prompt cache retention", () => {
  it.each([
    { name: "an idle background session", expected: "short" },
    { name: "a session cached within the hour", touchAgeMs: 59 * 60_000, expected: "long" },
    { name: "another provider API", modelApi: "openai-responses", expected: "long" },
    { name: "the five-minute setting", retention: "short", expected: "short" },
    { name: "a detached chat-triggered run", trigger: "user", detached: true, expected: "short" },
  ] as const)("writes the cache for $name with $expected retention", (params) => {
    const now = 10 * 3_600_000;
    expect(
      resolveRunCacheRetention({
        retention: "long",
        trigger: "cron",
        modelApi: "anthropic-messages",
        conversation: false,
        detached: false,
        ...params,
        lastCacheTouchAt: now - (params.touchAgeMs ?? 60 * 60_000),
        now,
      }),
    ).toBe(params.expected);
  });

  it.each([
    { name: "a scheduled run with no earlier message", expected: "short" },
    {
      name: "a scheduled run after earlier ones",
      earlierMessagesInContext: true,
      expected: undefined,
    },
    { name: "a chat turn", trigger: "user", expected: undefined },
    { name: "a scheduled run into a new chat", conversation: true, expected: undefined },
    { name: "the five-minute setting", retention: "short", expected: undefined },
    { name: "another provider API", modelApi: "openai-responses", expected: undefined },
  ] as const)("sets history checkpoint retention for $name", (params) => {
    expect(
      resolveRunMessageCacheRetention({
        retention: "long",
        trigger: "cron",
        modelApi: "anthropic-messages",
        conversation: false,
        earlierMessagesInContext: false,
        ...params,
      }),
    ).toBe(params.expected);
  });

  it.each([
    { name: "a chat turn on the one-hour cache", keepWarmFor: "12h", expected: 12 * 3_600_000 },
    { name: "a scheduled run", keepWarmFor: "12h", trigger: "cron", expected: undefined },
    { name: "the five-minute cache", keepWarmFor: "12h", retention: "short", expected: undefined },
    {
      name: "another provider API",
      keepWarmFor: "12h",
      modelApi: "openai-responses",
      expected: undefined,
    },
    { name: "an invalid span", keepWarmFor: "soon", expected: undefined },
    { name: "no setting", keepWarmFor: undefined, expected: undefined },
  ] as const)("keeps the cache warm for $name only when configured", (params) => {
    const keepWarm = resolveCacheKeepWarm({
      trigger: "user",
      modelApi: "anthropic-messages",
      retention: "long",
      key: "agent:main:main",
      ...params,
    });
    expect(keepWarm?.maxIdleMs).toBe(params.expected);
    if (keepWarm) {
      expect(keepWarm).toEqual({ key: "agent:main:main", maxIdleMs: params.expected });
    }
  });
  it.each([undefined, {}, { fastMode: false }, { cacheRetention: undefined }])(
    "keeps omitted retention separate from route defaults for %j",
    (params) => {
      expect(resolvePromptCacheInputs(params).retention).toBeUndefined();
      expect(resolvePromptCacheInputs(params).allowsProfileDefault).toBe(true);
      expect(resolveCacheRetention(params, "anthropic", "anthropic-messages")).toBe("short");
      expect(resolveCacheRetention(params, "anthropic-vertex", "anthropic-messages")).toBe("short");
      expect(
        resolveCacheRetention(params, "amazon-bedrock-mantle", "anthropic-messages"),
      ).toBeUndefined();
    },
  );

  it.each(["none", "short", "long"] as const)(
    "keeps explicit %s above legacy TTL without rewriting input",
    (cacheRetention) => {
      const params = Object.freeze({
        cacheRetention,
        cacheControlTtl: "1h",
        promptCacheTtl: "bad",
      });
      const inputs = resolvePromptCacheInputs(params);
      expect(inputs.retention).toBe(cacheRetention);
      expect(inputs.promptCacheTtl).toBe("bad");
      expect(inputs.streamPromptCacheTtl).toBeUndefined();
      expect(inputs.allowsProfileDefault).toBe(false);
      for (const provider of ["anthropic", "anthropic-vertex", "amazon-bedrock-mantle"]) {
        expect(resolveCacheRetention(params, provider, "anthropic-messages")).toBe(cacheRetention);
      }
      expect(params).toEqual({ cacheRetention, cacheControlTtl: "1h", promptCacheTtl: "bad" });
    },
  );

  it("forwards native ChatGPT retention", () => {
    expect(
      resolveCacheRetention(
        { cacheRetention: "long" },
        "openai",
        "openai-chatgpt-responses",
        "gpt-5.6-sol",
        undefined,
        "https://chatgpt.com/backend-api/codex",
      ),
    ).toBe("long");
  });

  it.each([undefined, "none"] as const)(
    "honors explicit retention %s for Anthropic-marker completions without cache keys",
    (cacheRetention) => {
      expect(
        resolveCacheRetention({ cacheRetention }, "custom", "openai-completions", "qwen-plus", {
          cacheControlFormat: "anthropic",
        }),
      ).toBe(cacheRetention);
    },
  );

  it("passes explicit cacheRetention through for direct Google models", () => {
    expect(
      resolveCacheRetention(
        { cacheRetention: "long" },
        "google",
        "google-generative-ai",
        "gemini-3.1-pro-preview",
      ),
    ).toBe("long");
  });

  it("maps legacy cacheControlTtl for direct Google models", () => {
    expect(
      resolveCacheRetention(
        { cacheControlTtl: "5m" },
        "google",
        "google-generative-ai",
        "gemini-2.5-flash",
      ),
    ).toBe("short");
  });

  it("does not default cacheRetention for direct Google models without explicit config", () => {
    expect(
      resolveCacheRetention(undefined, "google", "google-generative-ai", "gemini-3.1-pro-preview"),
    ).toBeUndefined();
  });

  it("passes explicit cacheRetention through for openai-completions providers when supportsPromptCacheKey (issue #81281)", () => {
    expect(
      resolveCacheRetention(
        { cacheRetention: "long" },
        "omlx-local",
        "openai-completions",
        "local_model",
        { supportsPromptCacheKey: true },
      ),
    ).toBe("long");
    expect(
      resolveCacheRetention(
        { cacheRetention: "short" },
        "omlx-local",
        "openai-completions",
        "local_model",
        { supportsPromptCacheKey: true },
      ),
    ).toBe("short");
    expect(
      resolveCacheRetention(
        { cacheRetention: "none" },
        "omlx-local",
        "openai-completions",
        "local_model",
        { supportsPromptCacheKey: true },
      ),
    ).toBe("none");
  });

  it("keeps undocumented cacheRetention values outside the Bedrock runtime contract", () => {
    expect(
      resolveCacheRetention(
        { cacheRetention: "standard" },
        "amazon-bedrock",
        "openai-completions",
        "us.anthropic.claude-sonnet-4-6",
      ),
    ).toBeUndefined();
  });

  it("does not honor explicit cacheRetention for openai-completions without supportsPromptCacheKey", () => {
    expect(
      resolveCacheRetention(
        { cacheRetention: "long" },
        "amazon-bedrock",
        "openai-completions",
        "amazon.nova-micro-v1:0",
      ),
    ).toBeUndefined();
    expect(
      resolveCacheRetention(
        { cacheRetention: "long" },
        "omlx-local",
        "openai-completions",
        "local_model",
        { supportsPromptCacheKey: false },
      ),
    ).toBeUndefined();
  });

  it("returns undefined for openai-completions without explicit cacheRetention", () => {
    expect(
      resolveCacheRetention(undefined, "omlx-local", "openai-completions", "local_model", {
        supportsPromptCacheKey: true,
      }),
    ).toBeUndefined();
    expect(
      resolveCacheRetention({}, "omlx-local", "openai-completions", "local_model", {
        supportsPromptCacheKey: true,
      }),
    ).toBeUndefined();
  });

  it("does not map legacy cacheControlTtl for openai-completions prompt-cache-key providers", () => {
    expect(
      resolveCacheRetention(
        { cacheControlTtl: "1h" },
        "omlx-local",
        "openai-completions",
        "local_model",
        { supportsPromptCacheKey: true },
      ),
    ).toBeUndefined();
    expect(
      resolveCacheRetention(
        { cacheControlTtl: "5m" },
        "omlx-local",
        "openai-completions",
        "local_model",
        { supportsPromptCacheKey: true },
      ),
    ).toBeUndefined();
  });
});
