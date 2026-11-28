import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { resolveSkillWorkshopConfig } from "./config.js";

/** Workshop settings at the plugin's own config path. */
const workshopPluginConfig = (settings: Record<string, unknown>): OpenClawConfig => ({
  plugins: { entries: { "skill-workshop": { config: settings } } },
});

describe("resolveSkillWorkshopConfig", () => {
  it("defaults autonomous learning to auto with channel notices off", () => {
    expect(resolveSkillWorkshopConfig().autonomous).toEqual({
      mode: "auto",
      models: new Map(),
      channelNotices: false,
    });
  });

  it.each([false, true])("reads channel notices %s", (channelNotices) => {
    expect(
      resolveSkillWorkshopConfig(workshopPluginConfig({ autonomous: { channelNotices } }))
        .autonomous.channelNotices,
    ).toBe(channelNotices);
  });

  it.each(["off", "propose", "auto"] as const)("reads autonomous mode %s", (mode) => {
    expect(
      resolveSkillWorkshopConfig(workshopPluginConfig({ autonomous: { mode } })).autonomous.mode,
    ).toBe(mode);
  });

  it("keeps review model mappings within one provider", () => {
    const { models } = resolveSkillWorkshopConfig(
      workshopPluginConfig({
        autonomous: {
          models: {
            " anthropic/claude-opus-5-5 ": "anthropic/claude-sonnet-5-5",
            "anthropic/claude-haiku-5-5": "openai/gpt-review",
            "claude-opus-5-5": "anthropic/claude-sonnet-5-5",
          },
        },
      }),
    ).autonomous;
    expect([...models]).toEqual([
      ["anthropic/claude-opus-5-5", { provider: "anthropic", model: "claude-sonnet-5-5" }],
    ]);
  });

  it("does not read the retired core key at runtime", () => {
    expect(
      resolveSkillWorkshopConfig({
        skills: { workshop: { autonomous: { mode: "off" } } },
      } as never).autonomous.mode,
    ).toBe("auto");
  });
});
