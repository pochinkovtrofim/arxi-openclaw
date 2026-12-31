import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveThinkingProfile } from "../auto-reply/thinking.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveEffortThinkingProfile } from "../plugin-sdk/provider-thinking-runtime.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import * as thinkingPolicy from "../plugins/provider-thinking.js";
import * as staticCatalog from "./embedded-agent-runner/model.static-catalog.js";
import { providerConfig } from "./model-catalog-fixtures.test-support.js";
import { buildThinkingCatalog, resolveThinkingDefaultCore } from "./model-thinking-default-core.js";
import { resolveThinkingDefaultWithRuntimeCatalogCore } from "./model-thinking-default.js";

function savedRow(id: string) {
  return {
    id,
    name: id,
    reasoning: true,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 32_000,
  };
}

// These are catalog inputs, not executable providers. Exercise the core merge and
// selection rules even in a build without these providers' discovery plugins.
const catalogRows: Record<string, Pick<ProviderRuntimeModel, "compat" | "thinkingLevelMap">> = {
  "deepseek/deepseek-v4-pro": {
    thinkingLevelMap: { xhigh: "high", max: "max" },
    compat: { defaultThinkingLevel: "high" },
  },
  "moonshot/kimi-k3": {
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: null,
      xhigh: null,
      max: "max",
    },
    compat: {
      supportedReasoningEfforts: ["max"],
      thinkingRequired: true,
      defaultThinkingLevel: "max",
    },
  },
  "moonshot/kimi-k2.7-code": {
    thinkingLevelMap: { off: null, minimal: null, medium: null, high: null },
    compat: {
      defaultThinkingLevel: "low",
      thinkingRequired: true,
      thinkingLevelLabels: { low: "on" },
    },
  },
  "kimi/k3": { compat: { defaultThinkingLevel: "high" } },
  "mistral/mistral-small-latest": {
    thinkingLevelMap: {
      off: "none",
      minimal: "none",
      low: "high",
      medium: "high",
      high: "high",
      xhigh: "high",
      max: "high",
    },
    compat: { defaultThinkingLevel: "off", adaptiveThinking: true },
  },
  "mistral/zai-glm-5-4": {
    thinkingLevelMap: { low: "low", high: "high", max: "max" },
    compat: { thinkingRequired: true },
  },
  "mistral/deepseek-v4-1-flash-1017": {
    thinkingLevelMap: { off: "none", low: "low", high: "high", xhigh: "xhigh", max: "max" },
  },
  "xai/grok-4.3": {
    compat: {
      thinkingLevels: ["off", "minimal", "low", "medium", "high"],
      defaultThinkingLevel: "low",
    },
  },
};

beforeEach(() => {
  // Model policy hooks live in optional plugins. Feed their public inputs to the shared resolver.
  vi.spyOn(thinkingPolicy, "resolveEffectiveThinkingProfile").mockImplementation(
    ({ provider, context }) => {
      if (provider === "xai")
        return resolveEffortThinkingProfile(context.compat?.supportedReasoningEfforts);
      if (provider !== "mistral" || !context.thinkingLevelMap) return undefined;
      const profile = resolveEffortThinkingProfile(Object.keys(context.thinkingLevelMap));
      if (!profile || !context.compat?.thinkingRequired) return profile;
      return { levels: profile.levels.filter(({ id }) => id !== "off"), defaultLevel: "high" };
    },
  );
  vi.spyOn(staticCatalog, "createBundledStaticCatalogModelResolver").mockImplementation(
    () =>
      ({ provider, modelId }) => {
        const row = catalogRows[provider + "/" + modelId];
        if (!row) return undefined;
        return {
          ...savedRow(modelId),
          provider,
          api: "openai-completions",
          baseUrl: "https://example.test/v1",
          ...row,
        };
      },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

function configuredProfile(cfg: OpenClawConfig, provider: string, model: string) {
  return resolveThinkingProfile({
    provider,
    model,
    catalog: buildThinkingCatalog({ cfg, provider, model }),
  });
}

it.each([
  ["deepseek", "deepseek-v4-pro", "high"],
  ["moonshot", "kimi-k3", "max"],
  ["moonshot", "kimi-k2.7-code", "low"],
  ["kimi", "k3", "high"],
] as const)("resolves the %s/%s default without a caller catalog", (provider, model, level) => {
  expect(resolveThinkingDefaultCore({ cfg: {}, provider, model })).toBe(level);
});

it("fills thinking facts a saved configured row omits, keeping its explicit values", () => {
  const cfg = providerConfig("deepseek", {
    baseUrl: "https://api.deepseek.com",
    models: [savedRow("deepseek-v4-pro")],
  });
  expect(resolveThinkingDefaultCore({ cfg, provider: "deepseek", model: "deepseek-v4-pro" })).toBe(
    "high",
  );
  const overridden = providerConfig("deepseek", {
    baseUrl: "https://api.deepseek.com",
    models: [{ ...savedRow("deepseek-v4-pro"), compat: { defaultThinkingLevel: "low" } }],
  });
  expect(
    resolveThinkingDefaultCore({ cfg: overridden, provider: "deepseek", model: "deepseek-v4-pro" }),
  ).toBe("low");
});

it("keeps the Mistral reasoning profile for a configured proxy row without a map", () => {
  const cfg = providerConfig("mistral", {
    api: "openai-completions",
    baseUrl: "https://proxy.example/v1",
    models: [savedRow("mistral-small-latest")],
  });
  const params = { provider: "mistral", model: "mistral-small-latest" };
  expect(resolveThinkingDefaultCore({ cfg, ...params })).toBe("off");
  const profile = resolveThinkingProfile({
    ...params,
    catalog: buildThinkingCatalog({ cfg, ...params }),
  });
  expect(profile.levels.map(({ id }) => id)).toEqual(
    expect.arrayContaining(["adaptive", "xhigh", "max"]),
  );
});

it.each([
  {
    model: "zai-glm-5-4",
    overrides: { thinkingLevelMap: { medium: "max" } },
    levels: ["low", "medium", "high", "max"],
  },
  {
    model: "deepseek-v4-1-flash-1017",
    overrides: { compat: { reasoningEffortMap: { off: "none" } } },
    levels: ["off", "low", "high", "xhigh", "max"],
  },
  {
    model: "deepseek-v4-1-flash-1017",
    overrides: { thinkingLevelMap: { off: "none" } },
    levels: ["off", "low", "high", "xhigh", "max"],
  },
])("preserves configured Mistral choices for $model", ({ model, overrides, levels }) => {
  const cfg = providerConfig("mistral", {
    api: "openai-completions",
    baseUrl: "https://api.mistral.ai/v1",
    models: [{ ...savedRow(model), ...overrides }],
  });
  const params = { cfg, provider: "mistral", model };
  const catalog = buildThinkingCatalog(params);
  const profile = resolveThinkingProfile({ ...params, catalog });
  expect(profile.defaultLevel).toBe("high");
  expect(profile.levels.map(({ id }) => id).filter((id) => id !== "ultra")).toEqual(levels);
  if (overrides.thinkingLevelMap) {
    expect(catalog.find((row) => row.id === model)?.thinkingLevelMap).toMatchObject(
      overrides.thinkingLevelMap,
    );
  }
});

it("keeps an explicit DeepSeek default off when bundled efforts are available", () => {
  const model = "deepseek-v4-1-flash-1017";
  const cfg: OpenClawConfig = {
    agents: { defaults: { models: { [`mistral/${model}`]: { params: { thinking: "off" } } } } },
  };
  expect(resolveThinkingDefaultCore({ cfg, provider: "mistral", model })).toBe("off");
});

it("lets the selected runtime row win over the bundled fallback", async () => {
  const loadRuntimeCatalog = async () => [
    { provider: "deepseek", id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", reasoning: false },
  ];
  await expect(
    resolveThinkingDefaultWithRuntimeCatalogCore({
      cfg: {},
      provider: "deepseek",
      model: "deepseek-v4-pro",
      loadRuntimeCatalog,
    }),
  ).resolves.toBe("off");
});

it.each([
  [
    "mistral",
    "mistral-small-latest",
    { max: "high" },
    ["off", "minimal", "low", "medium", "adaptive", "high", "xhigh", "max"],
    "off",
  ],
  ["moonshot", "kimi-k3", { max: "max" }, ["max"], "max"],
] as const)(
  "merges a partial %s/%s map with the bundled row",
  (provider, model, map, levels, level) => {
    const cfg = providerConfig(provider, {
      baseUrl: "https://example.test/v1",
      models: [{ ...savedRow(model), thinkingLevelMap: map }],
    });
    const profile = configuredProfile(cfg, provider, model);
    expect(profile.levels.map(({ id }) => id).filter((id) => id !== "ultra")).toEqual(levels);
    expect(resolveThinkingDefaultCore({ cfg, provider, model })).toBe(level);
  },
);

it("keeps Moonshot K3 max-only for a configured map written for the earlier hook", () => {
  const thinkingLevelMap = {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: "max",
    max: "max",
  };
  const cfg = providerConfig("moonshot", {
    baseUrl: "https://api.moonshot.ai/v1",
    models: [{ ...savedRow("kimi-k3"), thinkingLevelMap }],
  });
  const profile = configuredProfile(cfg, "moonshot", "kimi-k3");
  expect(profile.levels.map(({ id }) => id).filter((id) => id !== "ultra")).toEqual(["max"]);
});

it("lets a configured effort list replace the profile a bundled Grok row owns", () => {
  const cfg = providerConfig("xai", {
    baseUrl: "https://api.x.ai/v1",
    models: [{ ...savedRow("grok-4.3"), compat: { supportedReasoningEfforts: ["none", "high"] } }],
  });
  const profile = configuredProfile(cfg, "xai", "grok-4.3");
  expect(profile.levels.map(({ id }) => id).filter((id) => id !== "ultra")).toEqual([
    "off",
    "high",
  ]);
  expect(profile.defaultLevel).toBe("high");
});
