import type { DiagnosticBaseEvent } from "./diagnostic-event-snapshot.js";
import type { DiagnosticMemoryUsage } from "./diagnostic-process-types.js";
import type { DiagnosticRunScopeFields } from "./diagnostic-run-types.js";

type DiagnosticModelCallPromptStats = Readonly<{
  inputMessagesCount?: number;
  inputMessagesChars?: number;
  systemPromptChars?: number;
  toolDefinitionsCount?: number;
  toolDefinitionsChars?: number;
  totalChars?: number;
}>;

export type DiagnosticModelCallUsage = Readonly<{
  usageReport?: { state: "available" | "unavailable" };
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  cacheWrite5m?: number;
  reasoningTokens?: number;
  promptTokens?: number;
  total?: number;
}>;

/**
 * Content-free counts of how a native harness reached its local inference relay
 * during one model call: requests over HTTP, request frames over WebSocket,
 * WebSocket upgrade attempts, and upgrades an HTTP-only relay refused (426).
 */
type DiagnosticInferenceTransport = Readonly<{
  kind: "http" | "websocket" | "mixed" | "none";
  httpRequests: number;
  webSocketRequests: number;
  upgradeAttempts: number;
  upgradeRefusals: number;
}>;

type DiagnosticModelCallTerminalFields = {
  inferenceTransport?: DiagnosticInferenceTransport;
  durationMs: number;
  providerProcessingMs?: number;
  providerWaitEstimateMs?: number;
  requestPayloadBytes?: number;
  responseStreamBytes?: number;
  timeToFirstByteMs?: number;
  usage?: DiagnosticModelCallUsage;
  /** Provider-reported model from the terminal message; `model` stays the requested id, never synthesized. */
  responseModel?: string;
};
type DiagnosticModelCallBaseEvent = DiagnosticBaseEvent &
  Pick<DiagnosticRunScopeFields, "sessionKey" | "sessionId"> & {
    runId: string;
    agentId?: string;
    callId: string;
    provider: string;
    model: string;
    api?: string;
    transport?: string;
    /** Defaults to request for emitters created before turn-level CLI diagnostics. */
    observationUnit?: "request" | "turn";
    contextTokenBudget?: number;
    contextWindowSource?: "model" | "modelsConfig" | "agentContextTokens" | "default";
    contextWindowReferenceTokens?: number;
    upstreamRequestIdHash?: string;
    promptStats?: DiagnosticModelCallPromptStats;
  };

export type DiagnosticModelCallStartedEvent = DiagnosticModelCallBaseEvent & {
  type: "model.call.started";
  /**
   * When the request began (epoch ms), if before this event: a request whose start
   * is only known once its first stream record arrives reports its real start here.
   */
  startedAt?: number;
};

type DiagnosticModelCallEndedEvent = DiagnosticModelCallBaseEvent &
  DiagnosticModelCallTerminalFields;

// A completion whose request timing is unknown omits durationMs instead of inventing it.
export type DiagnosticModelCallCompletedEvent = Omit<
  DiagnosticModelCallEndedEvent,
  "durationMs"
> & {
  type: "model.call.completed";
  durationMs?: number;
};

export type DiagnosticModelCallErrorEvent = DiagnosticModelCallEndedEvent & {
  type: "model.call.error";
  errorCategory: string;
  failureKind?: "aborted" | "connection_closed" | "connection_reset" | "terminated" | "timeout";
  memory?: DiagnosticMemoryUsage;
};

export type DiagnosticModelResponseObservedEvent = Omit<
  DiagnosticModelCallBaseEvent,
  "observationUnit" | "promptStats" | "upstreamRequestIdHash"
> & {
  type: "model.response.observed";
  upstreamRequestIdHash: string;
  /** The event timestamp is receipt time, not a provider completion boundary. */
  timestampSource: "receipt";
  usageSource: "native-normalized";
  usageScope: "response";
  usage?: DiagnosticModelCallUsage;
};
