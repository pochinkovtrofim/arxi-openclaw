// Only the configuration contract from extensions/voice-call/doctor-contract-api.ts.
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { asOptionalRecord, readNonBlankString } from "openclaw/plugin-sdk/string-coerce-runtime";

const VOICE_CALL_IDS = ["voice-call", "@openclaw/voice-call"];
const SPEAKER_ALIASES = ["voice", "voiceId", "voiceName"] as const;
const SPEAKER_KEYS = [...SPEAKER_ALIASES, "speakerVoice", "speakerVoiceId"];

function speakerRepair(provider: string, record: Record<string, unknown>) {
  const byId = "voiceId" in record;
  if (
    "speakerVoice" in record ||
    "speakerVoiceId" in record ||
    "voiceName" in record ||
    (byId
      ? "voice" in record || provider === "openai" || provider === "microsoft"
      : provider === "elevenlabs")
  ) {
    return undefined;
  }
  const value = readNonBlankString(byId ? record.voiceId : record.voice);
  return value ? { [byId ? "speakerVoiceId" : "speakerVoice"]: value } : undefined;
}

function legacySpeakerSettings(value: unknown, root: unknown) {
  const config = asOptionalRecord(value);
  if (!config) {
    return [];
  }
  const shared = new Set<string>();
  const layered = new Set<string>();
  const candidates = [];
  const numbers = asOptionalRecord(config.numbers);
  for (const scope of [root, config, ...Object.values(numbers ?? {})]) {
    const seen = new Set<string>();
    const collisions = new Set<string>();
    const tts = asOptionalRecord(asOptionalRecord(scope)?.tts);
    for (const [id, settings] of Object.entries(asOptionalRecord(tts?.providers) ?? {})) {
      const record = asOptionalRecord(settings);
      if (!record || !SPEAKER_KEYS.some((key) => key in record)) {
        continue;
      }
      const name = id.trim().toLowerCase();
      const provider = name === "edge" ? "microsoft" : name;
      if (shared.has(provider)) {
        layered.add(provider);
      }
      if (scope === root || scope === config) {
        shared.add(provider);
      } else if (seen.has(provider)) {
        collisions.add(provider);
      }
      seen.add(provider);
      if (scope !== root && SPEAKER_ALIASES.some((key) => typeof record[key] === "string")) {
        candidates.push({ provider, record, collisions });
      }
    }
  }
  return candidates.map(({ provider, record, collisions }) => ({
    record,
    repair:
      layered.has(provider) || collisions.has(provider)
        ? undefined
        : speakerRepair(provider, record),
  }));
}

export const legacyConfigRules = VOICE_CALL_IDS.flatMap((id) =>
  [false, true].map((reviewOnly) => ({
    path: ["plugins", "entries", id, "config"],
    match: (value: unknown, root: unknown) =>
      legacySpeakerSettings(value, root).some(
        ({ repair }) => (repair === undefined) === reviewOnly,
      ),
    reviewOnly: reviewOnly ? (true as const) : undefined,
    message: reviewOnly
      ? "Check Voice Call TTS defaults, numbers and global TTS together. Choose speakerVoice or speakerVoiceId for each provider after comparing native and streaming playback."
      : 'Voice Call TTS settings use legacy speaker fields. Run "openclaw doctor --fix".',
  })),
);

export function normalizeCompatibilityConfig({ cfg }: { cfg: OpenClawConfig }) {
  const config = structuredClone(cfg);
  let repaired = false;
  for (const id of VOICE_CALL_IDS) {
    const plugin = config.plugins?.entries?.[id]?.config;
    for (const { record, repair } of legacySpeakerSettings(plugin, cfg)) {
      if (!repair) {
        continue;
      }
      Object.assign(record, repair);
      delete record.voice;
      delete record.voiceId;
      repaired = true;
    }
  }
  return repaired
    ? {
        config,
        changes: ["Normalized Voice Call TTS speaker settings for defaults and number routes."],
      }
    : { config: cfg, changes: [] };
}
