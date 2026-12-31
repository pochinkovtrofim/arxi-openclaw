import type { CliBackendExecuteContextV2 } from "openclaw/plugin-sdk/cli-backend";

// Claude Code caps each hook's additionalContext at 10,000 UTF-16 code units.
const HOOK_CONTEXT_MAX_CHARS = 10_000;
// Claude Code sanitizes `<system-reminder` / `</system-reminder` and trailing `<` / `</`
// when rendering hook additionalContext. Plain-text slots avoid that hazard.
const REMINDER_TAG_HAZARD = /<\s*(?:\/\s*)?system-reminder\b|<\s*(?:\/\s*)?$/iu;
// A 160,000-unit result can expand sevenfold through runtime and transport JSON
// encoding. 128 hooks leave room for that expansion, labels, and safe cuts.
// Text beyond the last segment still uses Claude's existing file fallback.
export const PROMPT_CONTEXT_HOOK_IDS = Array.from({ length: 128 }, (_, slot) =>
  slot === 0 ? "UserPromptSubmit" : `UserPromptSubmit:${slot}`,
);

type CachedSlots = {
  prepend: string;
  append: string;
  slots: readonly string[];
};

const slotCache = new WeakMap<
  NonNullable<CliBackendExecuteContextV2["promptContext"]>,
  CachedSlots
>();

/** The prompt-context segment a UserPromptSubmit callback carries, or -1 for other callbacks. */
export function promptContextHookSlot(callbackId: unknown): number {
  return typeof callbackId === "string" ? PROMPT_CONTEXT_HOOK_IDS.indexOf(callbackId) : -1;
}

function packPlainUnits(
  units: readonly string[],
  separator: string,
  maxSlots: number,
): string[] | undefined {
  const chunks: string[] = [];
  let current = "";
  for (const unit of units) {
    if (unit.length > HOOK_CONTEXT_MAX_CHARS) {
      return undefined;
    }
    const next = current ? `${current}${separator}${unit}` : unit;
    if (next.length <= HOOK_CONTEXT_MAX_CHARS) {
      current = next;
      continue;
    }
    if (current) {
      chunks.push(current);
      if (chunks.length >= maxSlots) {
        return undefined;
      }
    }
    current = unit;
  }
  if (current) {
    chunks.push(current);
  }
  return chunks.length <= maxSlots ? chunks : undefined;
}

function packPlainText(text: string, maxSlots: number): string[] | undefined {
  if (maxSlots <= 0 || REMINDER_TAG_HAZARD.test(text)) {
    return undefined;
  }
  if (text.length <= HOOK_CONTEXT_MAX_CHARS) {
    return [text];
  }
  const sections = text.split("\n\n");
  const pieces: string[] = [];
  for (const section of sections) {
    if (section.length <= HOOK_CONTEXT_MAX_CHARS) {
      pieces.push(section);
      continue;
    }
    const lineChunks = packPlainUnits(section.split("\n"), "\n", maxSlots);
    if (!lineChunks) {
      return undefined;
    }
    pieces.push(...lineChunks);
  }
  const chunks = packPlainUnits(pieces, "\n\n", maxSlots);
  if (!chunks || chunks.some((chunk) => REMINDER_TAG_HAZARD.test(chunk))) {
    return undefined;
  }
  return chunks;
}

function encodeJsonSegments(text: string, maxSlots: number): string[] {
  if (maxSlots <= 0) {
    return [];
  }
  // Native renders separate hook-named reminders, not contiguous text. Give each
  // segment a complete JSON string rather than exposing a raw data continuation.
  // Escaping '<' also keeps native reminder-tag sanitization from changing data.
  const encoded = JSON.stringify(text).slice(1, -1).replaceAll("<", "\\u003c");
  const segments: string[] = [];
  for (let index = 0, start = 0; start < encoded.length && index < maxSlots; index++) {
    const prefix = `OpenClaw private context segment ${index + 1} (JSON string; concatenate decoded segments in order without separators, preserving original instruction/data labels):\n`;
    const last = index === maxSlots - 1;
    let end = last
      ? encoded.length
      : Math.min(start + HOOK_CONTEXT_MAX_CHARS - prefix.length - 2, encoded.length);
    // Keep a JSON escape (including \uXXXX) wholly inside one quoted segment.
    const escape = encoded.lastIndexOf("\\", end - 1);
    if (escape >= start && escape >= end - 5) {
      let first = escape;
      while (first > start && encoded[first - 1] === "\\") {
        first--;
      }
      if (
        (escape - first) % 2 === 0 &&
        (escape === end - 1 || (encoded[escape + 1] === "u" && escape + 6 > end))
      ) {
        end = escape;
      }
    }
    const code = encoded.charCodeAt(end - 1);
    if (end < encoded.length && code >= 0xd800 && code <= 0xdbff) {
      end--;
    }
    segments.push(`${prefix}"${encoded.slice(start, end)}"`);
    start = end;
  }
  return segments;
}

function buildContextSlots(text: string, maxSlots: number): string[] {
  if (!text || maxSlots <= 0) {
    return [];
  }
  return packPlainText(text, maxSlots) ?? encodeJsonSegments(text, maxSlots);
}

function resolvePromptContextSlots(
  promptContext: CliBackendExecuteContextV2["promptContext"],
): readonly string[] {
  if (!promptContext) {
    return [];
  }
  const prepend = promptContext.prependContext || "";
  const append = promptContext.appendContext || "";
  if (!prepend && !append) {
    return [];
  }
  const cached = slotCache.get(promptContext);
  if (cached && cached.prepend === prepend && cached.append === append) {
    return cached.slots;
  }
  const totalMaxSlots = PROMPT_CONTEXT_HOOK_IDS.length;
  const combined = [prepend, append].filter(Boolean).join("\n\n");
  let slots: readonly string[];
  if (combined.length <= HOOK_CONTEXT_MAX_CHARS && !REMINDER_TAG_HAZARD.test(combined)) {
    slots = [combined];
  } else {
    // Keep prependContext (unseen recent chat messages from other runs) readable and
    // independent from oversized appendContext blocks, and place it in the final
    // hook slot(s) closest to the model's reply.
    const prependBudget = append ? Math.max(1, totalMaxSlots - 1) : totalMaxSlots;
    const prependSlots = buildContextSlots(prepend, prependBudget);
    const appendBudget = totalMaxSlots - prependSlots.length;
    const appendSlots = buildContextSlots(append, appendBudget);
    slots = [...appendSlots, ...prependSlots];
  }
  slotCache.set(promptContext, { prepend, append, slots });
  return slots;
}

/** One callback's part of the turn's private context; empty when the context is shorter. */
export function promptContextHookValue(
  promptContext: CliBackendExecuteContextV2["promptContext"],
  slot: number,
): string {
  if (slot < 0) {
    return "";
  }
  return resolvePromptContextSlots(promptContext)[slot] ?? "";
}
