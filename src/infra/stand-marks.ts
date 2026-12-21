import { appendFileSync } from "node:fs";
import { getActiveDiagnosticTraceContext } from "./diagnostic-trace-context.js";

type StandMark = Record<string, string | number | boolean | undefined>;

// Resolved at each write: the owner disk replaces the placeholder's under the same path.
const marksPath = () =>
  process.env.OPENCLAW_STATE_DIR ? `${process.env.OPENCLAW_STATE_DIR}/arxi-stand-marks.jsonl` : "";
let pending = "";
let scheduled = false;

function flush() {
  scheduled = false;
  const batch = pending;
  pending = "";
  try {
    appendFileSync(marksPath(), batch);
  } catch {
    // A lost mark must not change the run.
  }
}

/** Stand measurements only: names, times and closed reasons, never content. */
export function standMark(name: string, startedAt: number, attributes?: StandMark) {
  if (!marksPath()) {
    return;
  }
  const endedAt = performance.timeOrigin + performance.now();
  pending += `${JSON.stringify({
    name,
    start: Math.round(startedAt * 10) / 10,
    end: Math.round(endedAt * 10) / 10,
    trace: getActiveDiagnosticTraceContext()?.traceId,
    ...attributes,
  })}\n`;
  if (!scheduled) {
    scheduled = true;
    setImmediate(flush);
  }
}

export const standNow = () => performance.timeOrigin + performance.now();
