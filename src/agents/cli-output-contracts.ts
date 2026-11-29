import type {
  CliBackendConfig,
  CliBackendJsonlUsage,
  CliBackendParseJsonlEvent,
  CliBackendParseJsonlLifecycleEvent,
  CliCompactionMeasurement,
} from "../plugins/cli-backend.types.js";
import type { AcceptedSessionSpawn } from "./accepted-session-spawn.js";
import type { LiveEditDiffProgress } from "./embedded-agent-live-edit-diff.js";
import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "./embedded-agent-messaging.types.js";
import type { ToolSummaryTrace } from "./embedded-agent-runner/types.js";

export type CliUsage = CliBackendJsonlUsage;

export type CliTerminalFailure =
  | {
      reason: "max_turns";
      limit?: number;
    }
  | { reason: "synthetic_no_response" }
  // The backend ended the turn on purpose without a reply (hook stop, aborted
  // tools, budget). Keeping the CLI's own `terminal_reason` here is what lets
  // consumers name the cause instead of reporting a transport-shaped failure.
  | { reason: "turn_stopped"; terminalReason: string; stopReason?: string };

export type CliTerminalInterruption = {
  reason: "aborted" | "timeout";
};

/** Normalized result from a CLI-backed model provider turn. */
export type CliOutput = {
  text: string;
  /** Completed result boundaries, retained for independent delivery and retry. */
  textParts?: string[];
  /** Completed held answers, excluding narration, mirrored by native identity in canonical history. */
  interimNativeReplies?: Array<{ text: string; cliSessionId: string; externalId: string }>;
  rawText?: string;
  /**
   * Raw text of the model's final message when it differs from the cumulative
   * `text` (earlier results or pre-tool narration); empty when the final message
   * had no text. Never plugin-transformed.
   */
  rawFinalText?: string;
  sessionId?: string;
  /** Backend-owned assistant boundary that can safely anchor a later resumed fork. */
  resumeCheckpointId?: string;
  usage?: CliUsage;
  /**
   * Terminal cumulative turn usage for persisted transcript accounting and turn diagnostics;
   * live reply and context accounting keep using `usage`.
   */
  diagnosticUsage?: CliUsage;
  toolSummary?: ToolSummaryTrace;
  /** Completed native compactions this run observed, with the latest one's sizes. */
  nativeCompaction?: {
    compactionCount: number;
    compactionTokensBefore?: number;
    compactionTokensAfter?: number;
  };
  errorText?: string;
  terminalFailure?: CliTerminalFailure;
  /** A caller interruption that ended the turn after usable assistant text was streamed. */
  terminalInterruption?: CliTerminalInterruption;
  diagnostics?: {
    process?: {
      backendId: string;
      processReason: string;
      exitCode: number | null;
      exitSignal: NodeJS.Signals | number | null;
      durationMs: number;
      stdoutBytes: number;
      stdoutHash: string;
      stderrBytes: number;
      stderrHash: string;
      useResume: boolean;
    };
  };
  finalPromptText?: string;
  didSendViaMessagingTool?: boolean;
  didDeliverSourceReplyViaMessageTool?: boolean;
  sourceReplyDelivered?: true;
  /** A completed source reply was the last tool action; later model text is redundant. */
  terminalSourceReplyDelivered?: true;
  messagingToolSentTexts?: string[];
  messagingToolSentMediaUrls?: string[];
  messagingToolSentTargets?: MessagingToolSend[];
  messagingToolSourceReplyPayloads?: MessagingToolSourceReplyPayload[];
  /** Trust-filtered explicit outbound media captured before CLI result normalization. */
  toolMediaUrls?: string[];
  toolAudioAsVoice?: boolean;
  toolTrustedLocalMedia?: boolean;
  /** Child sessions accepted by the turn-scoped loopback tool capture. */
  acceptedSessionSpawns?: AcceptedSessionSpawn[];
  yielded?: true;
  yieldAcknowledgment?: string;
};

export type CliStreamingDelta = Pick<CliOutput, "text" | "sessionId" | "usage"> & {
  delta: string;
};

/** Incremental thinking text emitted while parsing a streaming CLI response. */
export type CliThinkingDelta = Pick<CliStreamingDelta, "text" | "delta"> & {
  isReasoningSnapshot?: boolean;
  /** New parser-owned content, not a replay; absence permits display but no watchdog credit. */
  modelProgress?: true;
};

export type CliThinkingProgress = {
  progressTokens: number;
  /** Positive parser-owned token evidence; absence permits display but no watchdog credit. */
  modelProgress?: true;
};

export type CliCompactionDelta =
  | { phase: "start" }
  | ({ phase: "end"; completed: boolean } & CliCompactionMeasurement);

/** Tool-call start event reconstructed from CLI stream output. */
export type CliToolUseStartDelta = {
  toolCallId: string;
  name: string;
  // Preserve the producer kind: a server-native start without its result is not a failed local call.
  kind: "tool_use" | "server_tool_use" | "mcp_tool_use";
  args: Record<string, unknown>;
};

/** Counts-only progress while CLI tool arguments are still being generated. */
export type CliToolInputDelta = LiveEditDiffProgress;

/** Tool-call result event reconstructed from CLI stream output. */
export type CliToolResultDelta = Pick<CliToolUseStartDelta, "toolCallId" | "name"> & {
  isError: boolean;
  result?: unknown;
};

/**
 * Content-free API-step boundaries of one Claude turn, read from the main
 * agent's stream records. Subagent records never produce one.
 */
export type CliStepEvent =
  | { kind: "message_start"; messageId?: string; usage?: CliUsage }
  /** The first content block (text, thinking or tool call) of the current message. */
  | { kind: "content" }
  | { kind: "message_delta"; usage?: CliUsage }
  | { kind: "message_stop" }
  /** A tool result went back to the model, so the next step's request is being sent. */
  | { kind: "tool_result" };

export type CliJsonlStreamingParserOptions = {
  backend: CliBackendConfig;
  providerId: string;
  parseJsonlEvent?: CliBackendParseJsonlEvent;
  parseJsonlLifecycleEvent?: CliBackendParseJsonlLifecycleEvent;
  onAssistantDelta: (delta: CliStreamingDelta) => void;
  onCompletedReply?: (text: string, assistantMessageIndex: number) => void;
  onThinkingDelta?: (delta: CliThinkingDelta) => void;
  onThinkingProgress?: (progress: CliThinkingProgress) => void;
  onCompaction?: (delta: CliCompactionDelta) => void;
  onToolUseStart?: (delta: CliToolUseStartDelta) => void;
  onToolInputDelta?: (delta: CliToolInputDelta) => void;
  onToolResult?: (delta: CliToolResultDelta) => void;
  onDisplayToolUseStart?: (delta: CliToolUseStartDelta) => void;
  onDisplayToolResult?: (delta: CliToolResultDelta) => void;
  onCommentaryText?: (text: string) => void;
  /**
   * Observes the text written since the last tool boundary when a tool call
   * starts, without taking it out of the streamed assistant text: the stream
   * keeps every delta live, and only the observer learns the text came before a
   * tool. Unused while onCommentaryText reroutes that text.
   */
  onPreToolText?: (text: string) => void;
  /**
   * The caller delivers once, after the turn, so the reply is the final
   * message: text written before a tool call is working notes and stays out of
   * it. An empty final message still falls back to the streamed text.
   */
  finalMessageIsReply?: boolean;
  /** Sizes only: the pre-tool text `finalMessageIsReply` left out of a reply. */
  onPreToolTextOmitted?: (chars: { omitted: number; reply: number }) => void;
  onSessionId?: (sessionId: string) => void;
  /** Parent initialization fact; its authority owner validates the raw tool list. */
  onNativeTools?: (tools: unknown) => void;
  /** The CLI finished starting up (its `system`/`init` record), so it now serves the turn request. */
  onSystemInit?: () => void;
  onAssistantMessage?: (message: unknown) => void;
  onUsage?: (usage: CliUsage, terminal: boolean) => void;
  /** Claude's `rate_limit_info`: its plan's limit for one window, as the program reports it. */
  onRateLimitInfo?: (info: unknown) => void;
  /** API-step boundaries of the main agent, for per-request timing. */
  onStep?: (event: CliStepEvent) => void;
  /** Semantic subagent work for an active parent Agent call. Not a parent-lane event. */
  onAttributedSubagentProgress?: (parentToolUseId: string) => void;
};
