import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadCronJobsStore } from "../cron/store.js";
import { runWriteConfigHealth } from "../flows/doctor-health-contribution-runners.config.js";
import { runCodexSessionRouteHealth } from "../flows/doctor-health-contribution-runners.state.js";
import type { DoctorHealthFlowContext } from "../flows/doctor-health-contribution-types.js";
import {
  currentModel,
  noSuccessor,
  readSession,
  repairConfig,
  repairPersistedRoutes,
  retiredModel,
  seedCronModel,
  writeSession,
} from "./doctor-model-repair.test-support.js";
import { createDoctorPrompter } from "./doctor-prompter.js";
import { createRetiredModelFixture as fixture } from "./doctor-retired-models.test-support.js";

function expectRouteWarning(warnings: string[], model: string, detail: string) {
  for (const expected of [
    model,
    'agent "main"',
    detail,
    "allowed model override",
    "doctor --fix",
  ]) {
    expect.soft(warnings.join("\n")).toContain(expected);
  }
}

describe("doctor retirement repair ordering", () => {
  it("retains a pinned session when clearing would keep the exact retired model account", async () => {
    const { cfg, state } = await fixture("api-key");
    const retiredRef = noSuccessor;
    cfg.agents!.defaults!.model = retiredRef;
    cfg.agents!.defaults!.models = { [retiredRef]: { alias: "retired-alias" } };
    const selections = [
      { source: "user", model: "retired-without-successor", provider: "openai" },
      { source: "user-link", model: "retired-alias", provider: undefined },
    ] as const;
    for (const selection of selections) {
      await writeSession(state, `agent:main:no-op-${selection.source}`, {
        providerOverride: selection.provider,
        modelOverride: selection.model,
        authProfileOverride: "chatgpt",
        authProfileOverrideSource: selection.source,
      });
    }
    const cronStore = await seedCronModel("clear-cron-pin", `${retiredRef}@chatgpt`);
    const configRepair = repairConfig(cfg, state.env);
    expect(configRepair.changes).toEqual([]);
    const { sessions: result, cron: cronRepair } = await repairPersistedRoutes(
      configRepair.config,
      state,
    );
    expect.soft(result.changes).toEqual([]);
    for (const selection of selections) {
      const entry = readSession(state, `agent:main:no-op-${selection.source}`);
      expect.soft(entry).toMatchObject({
        modelOverride: selection.model,
        authProfileOverride: "chatgpt",
        authProfileOverrideSource: selection.source,
      });
      expect.soft(entry?.providerOverride).toBe(selection.provider);
    }
    expect.soft(result.warnings).toHaveLength(1);
    expectRouteWarning(result.warnings, retiredRef, "supported default");
    const payload = (await loadCronJobsStore(cronStore)).jobs[0]?.payload;
    expect(payload?.kind === "agentTurn" ? payload.model : undefined).toBeUndefined();
    expect(cronRepair.warnings).toEqual([]);
  });

  it.each(["blocked", "unrestricted", "already allowed"])(
    "checks pinned subscription successors against %s owner policy",
    async (policy) => {
      const { cfg, state } = await fixture("api-key");
      const retiredRef = retiredModel;
      const successor = currentModel;
      cfg.agents!.defaults!.model = retiredRef;
      if (policy !== "unrestricted") {
        cfg.agents!.entries!.main!.modelPolicy = {
          allow: policy === "blocked" ? [retiredRef] : [retiredRef, successor],
        };
      }
      for (const source of ["user", "user-link"] as const) {
        await writeSession(state, `agent:main:pinned-${source}`, {
          providerOverride: "openai",
          modelOverride: "retired-with-successor",
          authProfileOverride: "chatgpt",
          authProfileOverrideSource: source,
        });
      }
      const cronStore = await seedCronModel("pinned-policy", `${retiredRef}@chatgpt`);
      const repair = repairConfig(cfg, state.env);
      expect(repair.config).toEqual(cfg);
      const { sessions: sessionRepair, cron: cronRepair } = await repairPersistedRoutes(
        repair.config,
        state,
      );
      for (const source of ["user", "user-link"] as const) {
        expect.soft(readSession(state, `agent:main:pinned-${source}`)).toMatchObject({
          providerOverride: "openai",
          modelOverride: policy === "blocked" ? "retired-with-successor" : "current-model",
          authProfileOverride: "chatgpt",
          authProfileOverrideSource: source,
        });
      }
      const payload = (await loadCronJobsStore(cronStore)).jobs[0]?.payload;
      expect
        .soft(payload?.kind === "agentTurn" ? payload.model : undefined)
        .toBe(`${policy === "blocked" ? retiredRef : successor}@chatgpt`);
      for (const result of [sessionRepair, cronRepair]) {
        if (policy === "blocked") {
          expectRouteWarning(result.warnings, successor, "agents.entries.main.modelPolicy.allow");
        } else {
          expect(result.warnings).toEqual([]);
        }
      }
      expect(repair.config).toEqual(cfg);
    },
  );

  it.each([
    { scenario: "shared alias", profile: "chatgpt" },
    { scenario: "changed default provider", profile: "chatgpt" },
    { scenario: "shared alias", profile: "platform" },
    { scenario: "changed default provider", profile: "platform" },
    { scenario: "provider-wide alias", profile: "chatgpt" },
    { scenario: "successor alias policy", profile: "platform" },
  ])("preserves $profile refs after config changes $scenario", async ({ scenario, profile }) => {
    const { cfg, state } = await fixture();
    const providerWide = scenario === "provider-wide alias";
    const sharedAlias = scenario === "shared alias" || scenario === "successor alias policy";
    const retiredRef = providerWide
      ? "openai/retired-global-without-successor"
      : scenario === "successor alias policy"
        ? retiredModel
        : noSuccessor;
    const rawRef = scenario === "changed default provider" ? "retired-without-successor" : "daily";
    const settings = {
      alias: "daily",
      agentRuntime: { id: "openclaw" },
      params: { temperature: 0.25, maxTokens: 128 },
    };
    cfg.agents!.entries!.main!.models = { [retiredRef]: settings };
    const policyRef = scenario === "successor alias policy" ? "daily" : retiredRef;
    cfg.agents!.entries!.main!.modelPolicy = { allow: [policyRef] };
    if (scenario === "changed default provider") {
      cfg.agents!.defaults!.model = "anthropic/current-model";
      cfg.agents!.entries!.main!.model = retiredRef;
    }
    const sessionKey = "agent:main:retired-ordering";
    await writeSession(state, sessionKey, {
      modelOverride: rawRef,
      authProfileOverride: profile,
      authProfileOverrideSource: "user",
    });
    const cronStorePath = await seedCronModel(
      "retired-ordering",
      profile === "platform" ? `${rawRef}@platform` : rawRef,
    );
    const repair = repairConfig(cfg, state.env, ["openai", "anthropic"]);
    const updatedMain = repair.config.agents?.entries?.main;
    expect.soft(updatedMain?.models?.[retiredRef]).toEqual(providerWide ? undefined : settings);
    const defaultRef =
      scenario === "changed default provider" ? "anthropic/current-model" : currentModel;
    expect
      .soft(updatedMain?.modelPolicy?.allow)
      .toEqual(providerWide ? [defaultRef] : [policyRef, defaultRef]);
    if (scenario === "successor alias policy") {
      const { alias: _alias, ...successorSettings } = settings;
      expect.soft(updatedMain?.models?.[defaultRef]).toEqual(successorSettings);
    }
    expect(updatedMain?.model).toBeUndefined();
    await state.writeConfig(repair.config);
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    const options = { repair: true, nonInteractive: true };
    const ctx: DoctorHealthFlowContext = {
      cfg: repair.config,
      cfgForPersistence: structuredClone(repair.config),
      configResult: { ...repair, cfg: repair.config },
      configPath: state.configPath,
      sourceConfigValid: true,
      env: state.env,
      runtime,
      options,
      prompter: createDoctorPrompter({ runtime, options }),
    };
    await runCodexSessionRouteHealth(ctx);
    await runWriteConfigHealth(ctx);
    const savedSession = readSession(state, sessionKey);
    expect
      .soft(savedSession?.modelOverride)
      .toBe(
        profile === "platform" ? (sharedAlias ? "daily" : "retired-without-successor") : undefined,
      );
    if (profile === "platform") {
      expect
        .soft(savedSession)
        .toMatchObject({ authProfileOverride: "platform", authProfileOverrideSource: "user" });
      expect.soft(savedSession?.providerOverride).toBe(sharedAlias ? undefined : "openai");
    }
    const payload = (await loadCronJobsStore(cronStorePath)).jobs[0]?.payload;
    expect(payload?.kind === "agentTurn" ? payload.model : undefined).toBe(
      profile === "platform" ? `${sharedAlias ? rawRef : retiredRef}@platform` : undefined,
    );
  });
});

describe("doctor retirement owner scope", () => {
  it("preserves a shared alias when another physical route still accepts its old model", async () => {
    const { cfg, state } = await fixture();
    cfg.agents!.defaults!.model = "retired-alias";
    cfg.agents!.defaults!.models = {
      [retiredModel]: { alias: "retired-alias", params: { temperature: 0.25 } },
    };
    cfg.agents!.defaults!.modelPolicy = { allow: [retiredModel] };
    const repair = (config: OpenClawConfig) => repairConfig(config, state.env);
    const result = repair(cfg);
    const updated = result.config.agents?.defaults;

    expect(updated?.model).toBe(currentModel);
    expect(updated?.models).toEqual({
      [retiredModel]: { alias: "retired-alias", params: { temperature: 0.25 } },
      [currentModel]: { params: { temperature: 0.25 } },
    });
    expect(updated?.modelPolicy?.allow).toEqual([retiredModel, currentModel]);
    expect(result.warnings.join("\n")).toContain("do not share a verified successor");
  });
});
