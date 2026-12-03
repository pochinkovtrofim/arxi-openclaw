/**
 * A failed run's error identity: what kind of error ended it and where it was
 * thrown, never its text. Run errors can carry model output, tool results or
 * the owner's words, so an operator outside the VM gets only bounded tokens
 * (an error kind, a constructor name, a code, a source file and line). Without
 * them an error no fixed phrase names is "unlisted" and cannot be diagnosed
 * (Ro production 2026-11-20: six messages lost to errors nobody could name).
 */
export type AgentRunErrorIdentity = {
  /** The run result's own error kind, such as compaction_failure. */
  kind?: string;
  /** The thrown value's constructor name, such as TypeError. */
  name?: string;
  /** The error's code, such as ENOENT or a failover code. */
  code?: string;
  /** Where it was thrown: the first stack frame outside node_modules, as file:line. */
  origin?: string;
  /** The same three facts for the error's direct cause. */
  causeName?: string;
  causeCode?: string;
  causeOrigin?: string;
  /** Redacted provider facts the run already observed. */
  failoverReason?: string;
  providerRuntimeFailureKind?: string;
  providerErrorType?: string;
  httpStatus?: number;
  /** When a subscription limit lifts, as epoch milliseconds, if the error knew it. */
  resetAtMs?: number;
  /** True when the run did nothing a second run would repeat (no tool with side effects). */
  replaySafe?: boolean;
};

const TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;
const FIELDS = [
  "kind",
  "name",
  "code",
  "origin",
  "causeName",
  "causeCode",
  "causeOrigin",
  "failoverReason",
  "providerRuntimeFailureKind",
  "providerErrorType",
] as const;

function token(value: unknown): string | undefined {
  return typeof value === "string" && TOKEN.test(value) ? value : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The first stack frame in the program's own code, as basename:line. V8 writes
 * the whole message, newlines included, before the first frame, so only the
 * text after the message is read: a message line must never pass as a frame.
 */
export function errorOrigin(error: unknown): string | undefined {
  if (!(error instanceof Error) || typeof error.stack !== "string") {
    return undefined;
  }
  const stack = error.stack;
  const message = typeof error.message === "string" ? error.message : "";
  const at = message ? stack.indexOf(message) : stack.indexOf("\n");
  if (at < 0) {
    return undefined;
  }
  const frames = stack.slice(at + (message ? message.length : 0)).split("\n");
  for (const raw of frames.slice(0, 40)) {
    const line = raw.trim();
    if (!line.startsWith("at ")) {
      continue;
    }
    // "at fn (/path/file.js:12:3)", "at /path/file.js:12:3", "at file:///path/file.js:12:3"
    const frame = /(?:\(|at )((?:file:\/\/)?[^\s()]+?):(\d+):\d+\)?$/.exec(line);
    const file = frame?.[1];
    const lineNumber = frame?.[2];
    if (!file || !lineNumber) {
      continue;
    }
    if (
      file.startsWith("node:") ||
      file.includes("/node_modules/") ||
      file.includes("\\node_modules\\")
    ) {
      continue;
    }
    const base = file.split(/[\\/]/).pop() ?? "";
    return token(`${base}:${lineNumber}`);
  }
  return undefined;
}

function resetAtMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15
    ? value
    : undefined;
}

function thrownFacts(value: unknown): {
  name?: string;
  code?: string;
  origin?: string;
  resetAtMs?: number;
  replaySafe?: boolean;
} {
  if (!(value instanceof Error)) {
    return {};
  }
  const code = (value as { code?: unknown }).code;
  return {
    name: token(value.name) ?? token(value.constructor?.name),
    code: token(typeof code === "number" ? String(code) : code),
    origin: errorOrigin(value),
    resetAtMs: resetAtMs((value as { resetAtMs?: unknown }).resetAtMs),
    replaySafe: (value as { replaySafe?: unknown }).replaySafe === true ? true : undefined,
  };
}

/**
 * Builds the identity from what a run's lifecycle holds when it fails: the
 * thrown value (if any), the result's error kind and the redacted provider
 * observation. Text is dropped: every field must be a bounded token.
 */
export function describeAgentRunErrorIdentity(params: {
  error?: unknown;
  kind?: unknown;
  failoverCode?: unknown;
  /** The reset a result error carried when no thrown value is at hand. */
  resetAtMs?: unknown;
  replaySafe?: unknown;
  /** The provider status a result error carried when no observation did. */
  httpStatus?: unknown;
  observation?: unknown;
}): AgentRunErrorIdentity | undefined {
  const thrown = thrownFacts(params.error);
  const cause = thrownFacts(params.error instanceof Error ? params.error.cause : undefined);
  const observation = record(params.observation);
  return normalizeAgentRunErrorIdentity({
    kind: params.kind,
    name: thrown.name,
    code: thrown.code ?? params.failoverCode,
    origin: thrown.origin,
    causeName: cause.name,
    causeCode: cause.code,
    causeOrigin: cause.origin,
    failoverReason: observation?.failoverReason,
    providerRuntimeFailureKind: observation?.providerRuntimeFailureKind,
    providerErrorType: observation?.providerErrorType,
    httpStatus: observation?.httpStatus ?? params.httpStatus,
    // A failover wrapper hides the usage-limit error one level down.
    resetAtMs: thrown.resetAtMs ?? cause.resetAtMs ?? params.resetAtMs,
    replaySafe: thrown.replaySafe ?? cause.replaySafe ?? params.replaySafe,
  });
}

/** Rejects malformed lifecycle input and keeps only bounded tokens. */
export function normalizeAgentRunErrorIdentity(value: unknown): AgentRunErrorIdentity | undefined {
  const source = record(value);
  if (!source) {
    return undefined;
  }
  const identity: AgentRunErrorIdentity = {};
  for (const field of FIELDS) {
    const kept = token(source[field]);
    if (kept) {
      identity[field] = kept;
    }
  }
  const status = source.httpStatus;
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
    identity.httpStatus = status;
  }
  const reset = resetAtMs(source.resetAtMs);
  if (reset) {
    identity.resetAtMs = reset;
  }
  if (source.replaySafe === true) {
    identity.replaySafe = true;
  }
  return Object.keys(identity).length > 0 ? identity : undefined;
}
