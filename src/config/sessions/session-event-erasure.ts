import path from "node:path";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { NESTED_TOOL_ACTIVITY_CUSTOM_TYPE } from "../../sessions/nested-tool-activity.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";

export type SessionToolResultRecord = {
  toolName: string;
  input: unknown;
  /** Recorded content and details of the result. */
  result: { content?: unknown; details?: unknown };
  /** When the result was recorded; NaN for a record without a readable time. */
  at: number;
};

export type SessionContentErasure = {
  /** Text left in place of an erased result. */
  notice: string;
  /** Only rows recorded up to this time are looked at in the runtime trajectories. */
  before?: number;
  eraseToolResult: (record: SessionToolResultRecord) => boolean;
  /** Rewrites text put into prompts and tool results; assistant output is never offered. */
  eraseText?: (text: string, at: number) => string;
};

type EventErasure = {
  events: TranscriptEvent[];
  /** True when the session holds erased content, from this pass or an earlier one. */
  touched: boolean;
  erasedResults: number;
  erasedTexts: number;
  spillPaths: string[];
};

const SPILL_FILE = /^openclaw-tool-result-[^/\\]+\.log$/u;

function mapStrings(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === "string") {
    return change(value);
  }
  if (Array.isArray(value)) {
    const next = value.map((item) => mapStrings(item, change));
    return next.some((item, index) => item !== value[index]) ? next : value;
  }
  if (!isRecord(value)) {
    return value;
  }
  let next: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value)) {
    const changed = mapStrings(item, change);
    if (changed !== item) {
      next ??= { ...value };
      next[key] = changed;
    }
  }
  return next ?? value;
}

function recordedAt(event: Record<string, unknown>, message?: Record<string, unknown>): number {
  for (const value of [event.timestamp, message?.timestamp]) {
    const at = typeof value === "number" ? value : Date.parse(String(value));
    if (Number.isFinite(at)) {
      return at;
    }
  }
  return Number.NaN;
}

function toolResults(events: readonly TranscriptEvent[]) {
  const calls = new Map<string, unknown>();
  const results: Array<
    SessionToolResultRecord & {
      index: number;
      toolCallId: string;
      parentToolCallId?: string;
      nested: boolean;
    }
  > = [];
  events.forEach((event, index) => {
    if (!isRecord(event)) {
      return;
    }
    const message = asOptionalRecord(event.message);
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (isRecord(block) && block.type === "toolCall" && typeof block.id === "string") {
          calls.set(block.id, block.arguments);
        }
      }
    }
    const nested = [message, event].find(
      (item) => item?.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE,
    );
    const details = asOptionalRecord(nested?.details);
    const at = recordedAt(event, message);
    if (details && isRecord(details.result) && typeof details.toolCallId === "string") {
      results.push({
        index,
        nested: true,
        toolCallId: details.toolCallId,
        ...(typeof details.parentToolCallId === "string"
          ? { parentToolCallId: details.parentToolCallId }
          : {}),
        toolName: String(details.toolName ?? ""),
        input: details.input,
        result: details.result,
        at,
      });
    } else if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
      results.push({
        index,
        nested: false,
        toolCallId: message.toolCallId,
        toolName: String(message.toolName ?? ""),
        input: calls.get(message.toolCallId),
        result: { content: message.content, details: message.details },
        at,
      });
    }
  });
  return results;
}

/** Record ids and call pairing stay, so the remaining history still replays. */
export function eraseSessionEventContent(
  events: readonly TranscriptEvent[],
  erasure: SessionContentErasure,
): EventErasure {
  const results = toolResults(events);
  const erasedCalls = new Set<string>();
  const spillPaths = new Set<string>();
  const selected = new Set<(typeof results)[number]>();
  const select = (item: (typeof results)[number]) => {
    selected.add(item);
    erasedCalls.add(item.toolCallId);
    if (item.parentToolCallId) {
      erasedCalls.add(item.parentToolCallId);
    }
    const spill = asOptionalRecord(asOptionalRecord(item.result.details)?.spill)?.path;
    if (typeof spill === "string" && SPILL_FILE.test(path.basename(spill))) {
      spillPaths.add(spill);
    }
  };
  const isErased = (item: (typeof results)[number]) =>
    asOptionalRecord(item.result.details)?.contentErased === true;
  let touched = false;
  for (const item of results) {
    if (isErased(item)) {
      touched = true;
    } else if (erasure.eraseToolResult(item)) {
      select(item);
    }
  }
  // A result also returns through the call that made it and through a read of its spill file.
  for (let size = -1; size !== selected.size;) {
    size = selected.size;
    for (const item of results) {
      if (selected.has(item) || isErased(item)) {
        continue;
      }
      const input = spillPaths.size > 0 ? (JSON.stringify(item.input) ?? "") : "";
      if (
        erasedCalls.has(item.toolCallId) ||
        [...spillPaths].some((file) => input.includes(path.basename(file)))
      ) {
        select(item);
      }
    }
  }
  const byIndex = new Map([...selected].map((item) => [item.index, item]));
  const erased = {
    content: [{ type: "text", text: erasure.notice }],
    details: { contentErased: true },
  };
  let erasedTexts = 0;
  const next = events.map((event, index): TranscriptEvent => {
    if (!isRecord(event)) {
      return event;
    }
    const item = byIndex.get(index);
    const message = asOptionalRecord(event.message);
    if (item) {
      if (!item.nested) {
        return { ...event, message: { ...message, ...erased } };
      }
      const nested = (record: Record<string, unknown>) => ({
        ...record,
        details: { ...asOptionalRecord(record.details), result: erased },
      });
      return message?.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE
        ? { ...event, message: nested(message) }
        : nested(event);
    }
    const prompted =
      event.type === "custom_message" ||
      event.type === "custom" ||
      (message !== undefined && message.role !== "assistant");
    if (!erasure.eraseText || !prompted) {
      return event;
    }
    const at = recordedAt(event, message);
    const changed = mapStrings(event, (text) => {
      touched ||= text.includes(erasure.notice);
      return erasure.eraseText!(text, at);
    });
    if (changed === event) {
      return event;
    }
    erasedTexts += 1;
    return changed as TranscriptEvent;
  });
  return {
    events: next,
    touched: touched || selected.size > 0 || erasedTexts > 0,
    erasedResults: selected.size,
    erasedTexts,
    spillPaths: [...spillPaths],
  };
}

export function eraseArchiveContent(content: string, erasure: SessionContentErasure) {
  const lines = content.split("\n");
  const indexes = lines.flatMap((line, index) => (line.trim() ? [index] : []));
  const events: TranscriptEvent[] = indexes.map((index) => JSON.parse(lines[index]!));
  const result = eraseSessionEventContent(events, erasure);
  result.events.forEach((event, position) => {
    if (event !== events[position]) {
      lines[indexes[position]!] = JSON.stringify(event);
    }
  });
  return { content: lines.join("\n"), spillPaths: result.spillPaths };
}
