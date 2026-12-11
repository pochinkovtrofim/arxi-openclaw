import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

/** How background reviews may change Workshop skills. */
type SkillsWorkshopAutonomousMode = "off" | "propose" | "auto";

/** Runtime configuration for Skill Workshop. */
type SkillWorkshopConfig = {
  autonomous: {
    mode: SkillsWorkshopAutonomousMode;
    /** Review route per reviewed turn's provider/model ref, kept within one provider. */
    models: ReadonlyMap<string, { provider: string; model: string }>;
    channelNotices: boolean;
  };
  maxSkillBytes: number;
};

function isMode(value: unknown): value is SkillsWorkshopAutonomousMode {
  return value === "off" || value === "propose" || value === "auto";
}

/**
 * Reads the bundled plugin's own settings (`plugins.entries.skill-workshop.config`); its manifest
 * schema validates them. Doctor moves the retired core `skills.workshop` key here.
 */
export function resolveSkillWorkshopConfig(
  config?: ReturnType<PluginRuntime["config"]["current"]>,
): SkillWorkshopConfig {
  const raw = config?.plugins?.entries?.["skill-workshop"]?.config;
  const autonomous = isRecord(raw?.autonomous) ? raw.autonomous : undefined;
  const models = new Map<string, { provider: string; model: string }>();
  for (const [from, to] of Object.entries(isRecord(autonomous?.models) ? autonomous.models : {})) {
    const source = splitModelRef(from);
    const target = typeof to === "string" ? splitModelRef(to) : undefined;
    if (source && target && source.provider === target.provider) {
      models.set(`${source.provider}/${source.model}`, target);
    }
  }
  const maxSkillBytes = typeof raw?.maxSkillBytes === "number" ? raw.maxSkillBytes : 40_000;
  return {
    autonomous: {
      mode: isMode(autonomous?.mode) ? autonomous.mode : "auto",
      models,
      channelNotices: autonomous?.channelNotices === true,
    },
    maxSkillBytes: Math.min(Math.max(maxSkillBytes, 1024), 200_000),
  };
}

function splitModelRef(ref: string): { provider: string; model: string } | undefined {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf("/");
  return slash > 0 && slash < trimmed.length - 1
    ? { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) }
    : undefined;
}
