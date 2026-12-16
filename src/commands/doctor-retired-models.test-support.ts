import { afterEach, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState as createState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";

const retirementRules = vi.hoisted(() =>
  (
    [
      ["gpt-5.4", "current-model", "route"],
      ["retired-with-successor", "current-model", "route"],
      ["retired-without-successor", undefined, "route"],
      ["retired-with-slash", "family/current-model", "route"],
      ["retired-chain-to-retired", "retired-without-successor", "route"],
      ["retired-incompat-chain", "CHAT-LATEST", "route"],
      ["retired-global-parent", "retired-route-child", "global"],
      ["retired-runtime-parent", "gpt-5.5", "global"],
      ["retired-route-child", "current-model", "route"],
      ["retired-global-without-successor", undefined, "global"],
      ["retired-api-conditioned", "current-model", "api"],
    ] as const
  ).map(([model, replacedBy, scope]) => ({
    provider: "openai",
    model,
    when:
      scope === "global"
        ? undefined
        : {
            baseUrlHosts: ["chatgpt.com"],
            ...(scope === "api" ? { providerConfigApiIn: ["openai-chatgpt-responses"] } : {}),
          },
    retirement: replacedBy === undefined ? {} : { replacedBy },
  })),
);

vi.mock(import("../plugins/manifest-contract-eligibility.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadManifestMetadataSnapshot(
      params: Parameters<typeof actual.loadManifestMetadataSnapshot>[0],
    ) {
      const snapshot = actual.loadManifestMetadataSnapshot(params);
      const plugins = snapshot.plugins.map((plugin) =>
        plugin.id === "openai"
          ? { ...plugin, modelCatalog: { ...plugin.modelCatalog, suppressions: retirementRules } }
          : plugin,
      );
      return { ...snapshot, plugins };
    },
  };
});

vi.mock(import("../agents/openai-model-routes.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createOpenAIModelRoutesResolver: () => () => ({
      kind: "routes",
      defaultRuntimeId: "codex",
      routes: [
        {
          api: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          authRequirement: "api-key",
          requestTransportOverrides: "none",
          runtimePolicy: { compatibleIds: ["openclaw", "codex"] },
        },
        {
          api: "openai-chatgpt-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authRequirement: "subscription",
          requestTransportOverrides: "none",
          runtimePolicy: { compatibleIds: ["openclaw", "codex"] },
        },
      ],
    }),
  };
});

const states: OpenClawTestState[] = [];
afterEach(async () => {
  closeOpenClawAgentDatabasesForTest();
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  for (const state of states.splice(0)) {
    await state.cleanup();
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

export async function createRetiredModelFixture(
  auth: "oauth" | "api-key" = "oauth",
  cooldownUntil?: number,
) {
  const state = await createState({ layout: "state-only", prefix: "doctor-retired-model-" });
  states.push(state);
  vi.stubEnv("OPENAI_API_KEY", undefined);
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      chatgpt: {
        provider: "openai",
        type: "oauth",
        access: "synthetic-access",
        refresh: "synthetic-refresh",
        expires: 9_999_999_999_999,
      },
      platform: { provider: "openai", type: "api_key", key: "synthetic-key" },
    },
    ...(cooldownUntil === undefined ? {} : { usageStats: { chatgpt: { cooldownUntil } } }),
  });
  const cfg: OpenClawConfig = {
    agents: { entries: { main: {} }, defaults: { model: "openai/current-model" } },
    auth: { order: { openai: [auth === "oauth" ? "chatgpt" : "platform"] } },
    models: { providers: { openai: { baseUrl: "https://api.openai.com/v1", models: [] } } },
  };
  return { state, cfg };
}
