/** Tests bundled plugin config secret collectors. */
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { resolveSecretRefValues } from "./resolve.js";
import { collectPluginConfigAssignments } from "./runtime-config-collectors-plugins.js";
import { applyResolvedAssignments, createResolverContext } from "./runtime-shared.js";

function envRef(id: string) {
  return { source: "env" as const, provider: "default", id };
}

const isolatedEnv: NodeJS.ProcessEnv = { OPENCLAW_STATE_DIR: process.env.OPENCLAW_TEST_HOME };

function pluginConfig(id: string, config: Record<string, unknown>): OpenClawConfig {
  return {
    agents: { entries: { main: {} } },
    plugins: { entries: { [id]: { enabled: true, config } } },
  };
}

function collect(
  config: OpenClawConfig,
  id: string,
  env: NodeJS.ProcessEnv,
  sourceConfig: OpenClawConfig,
) {
  const context = createResolverContext({ sourceConfig, env });
  collectPluginConfigAssignments({
    config,
    defaults: undefined,
    context,
    loadablePluginOrigins: new Map([[id, "bundled"]]),
  });
  return context;
}

async function resolveAssignments(context: ReturnType<typeof collect>, config: OpenClawConfig) {
  const resolved = await resolveSecretRefValues(
    context.assignments.map((assignment) => assignment.ref),
    { config, env: context.env, cache: context.cache },
  );
  applyResolvedAssignments({ assignments: context.assignments, resolved });
}

describe("collectPluginConfigAssignments bundled plugin manifests", () => {
  it("materializes Codex app-server credentials from the plugin secret contract", async () => {
    const sourceConfig = pluginConfig("codex", {
      appServer: { authToken: envRef("CODEX_APP_SERVER_TOKEN") },
    });
    const runtimeConfig = structuredClone(sourceConfig);
    const context = collect(
      runtimeConfig,
      "codex",
      { ...isolatedEnv, CODEX_APP_SERVER_TOKEN: "resolved-codex-token" },
      sourceConfig,
    );
    expect(context.assignments.map((assignment) => assignment.path)).toEqual([
      "plugins.entries.codex.config.appServer.authToken",
    ]);
    expect(context.assignments).toMatchObject([
      {
        ownerKind: "unknown",
        ownerId: "plugins.entries.codex.config.appServer.authToken",
        requiredForGateway: false,
        disposition: "isolate",
      },
    ]);
    expect(context.assignments[0]?.ownerContractDigest).toBeUndefined();
    await resolveAssignments(context, sourceConfig);
    expect(sourceConfig.plugins?.entries?.codex?.config).toMatchObject({
      appServer: { authToken: envRef("CODEX_APP_SERVER_TOKEN") },
    });
    expect(runtimeConfig.plugins?.entries?.codex?.config).toMatchObject({
      appServer: { authToken: "resolved-codex-token" },
    });
  });
});
