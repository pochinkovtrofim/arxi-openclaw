/** Trusted turn-level model-call diagnostics for the Claude Code CLI runtime. */
import crypto from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  diagnosticErrorCategory,
  diagnosticErrorFailureKind,
  diagnosticErrorMessage,
} from "../../infra/diagnostic-error-metadata.js";
import { hasInternalDiagnosticEventListeners } from "../../infra/diagnostic-event-listener-presence.js";
import {
  areDiagnosticsEnabledForProcess,
  emitTrustedDiagnosticEvent,
  emitTrustedDiagnosticEventWithPrivateData,
  type DiagnosticEventPrivateData,
  type DiagnosticModelCallContent,
} from "../../infra/diagnostic-events.js";
import { resolveDiagnosticModelContentCapturePolicy } from "../../infra/diagnostic-llm-content.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContextFromActiveScope,
  freezeDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import type { CliOutput, CliStepEvent, CliUsage } from "../cli-output-contracts.js";
import { isClaudeToolUseBlockType } from "../cli-output-records.js";
import { isFailoverError } from "../failover-error.js";
import { getCliLiveSessionStartReason } from "./cli-live-session-registry.js";
import { clearCliTurnEnd, noteCliTurnEnded } from "./turn-end-marks.js";
import type { PreparedCliRunContext } from "./types.js";

const MAX_CAPTURED_CONTENT_BYTES = 128 * 1024;
const FALLBACK_RESPONSE_RESERVE_BYTES = 16 * 1024;
const MAX_CAPTURED_OUTPUT_MESSAGES = 200;
const MAX_CAPTURED_OUTPUT_BLOCKS = 200;
const TRUNCATED_CONTENT_SUFFIX = "...(truncated)";
// One maximal tool-call block per envelope plus stopReason is the largest
// structure possible under the shared 200-envelope/item caps.
const MAX_CAPTURED_OUTPUT_STRUCTURE_BYTES = Buffer.byteLength(
  JSON.stringify(
    Array.from({ length: MAX_CAPTURED_OUTPUT_MESSAGES }, () => ({
      role: "assistant",
      content: [{ type: "tool_call", name: "", id: "" }],
      stopReason: "",
    })),
  ),
  "utf8",
);

type DiagnosticContentBudget = {
  remainingBytes: number;
  remainingItems: number;
  fallbackReserveBytes: number;
  fallbackReserveItems: number;
  truncated: boolean;
};

type DiagnosticAssistantBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_call"; name: string; id?: string };
type DiagnosticAssistantMessage = {
  role: "assistant";
  content: DiagnosticAssistantBlock[];
  stopReason?: string;
};
type ParsedAssistantMessage = {
  content: (DiagnosticAssistantBlock | undefined)[];
  truncated: boolean;
  stopReason?: string;
};

function serializedStringContentBytes(value: string): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8") - 2;
}

const TRUNCATED_CONTENT_SUFFIX_BYTES = serializedStringContentBytes(TRUNCATED_CONTENT_SUFFIX);

function truncateSerializedStringSafe(value: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  const prefix = truncateUtf16Safe(value, maxBytes);
  if (serializedStringContentBytes(prefix) <= maxBytes) {
    return prefix;
  }
  let low = 0;
  let high = prefix.length - 1;
  let captured = "";
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = truncateUtf16Safe(value, middle);
    if (serializedStringContentBytes(candidate) <= maxBytes) {
      captured = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return captured;
}

function releaseFallbackReserve(budget: DiagnosticContentBudget): void {
  budget.remainingBytes += budget.fallbackReserveBytes;
  budget.remainingItems += budget.fallbackReserveItems;
  budget.fallbackReserveBytes = 0;
  budget.fallbackReserveItems = 0;
}

function captureTextWithinBudget(
  value: string,
  budget: DiagnosticContentBudget,
): string | undefined {
  if (budget.remainingBytes <= 0) {
    budget.truncated = true;
    return undefined;
  }
  // Escaped UTF-8 needs at least one byte per UTF-16 code unit. A value
  // longer than the budget cannot fit, so only serialize its bounded prefix.
  if (value.length <= budget.remainingBytes) {
    const valueBytes = serializedStringContentBytes(value);
    if (valueBytes <= budget.remainingBytes) {
      budget.remainingBytes -= valueBytes;
      return value;
    }
  }
  const suffix = truncateSerializedStringSafe(TRUNCATED_CONTENT_SUFFIX, budget.remainingBytes);
  const prefixBudget = Math.max(0, budget.remainingBytes - serializedStringContentBytes(suffix));
  const captured = `${truncateSerializedStringSafe(value, prefixBudget)}${suffix}`;
  budget.remainingBytes -= serializedStringContentBytes(captured);
  budget.truncated = true;
  return captured;
}

function captureBoundedText(value: string): string {
  const budget = {
    remainingBytes: MAX_CAPTURED_CONTENT_BYTES,
    remainingItems: 1,
    fallbackReserveBytes: 0,
    fallbackReserveItems: 0,
    truncated: false,
  };
  return captureTextWithinBudget(value, budget) ?? "";
}

function parseAssistantContentBlock(block: unknown): DiagnosticAssistantBlock | undefined {
  if (!isRecord(block)) {
    return undefined;
  }
  if (block.type === "text" && typeof block.text === "string") {
    return { type: "text", text: block.text };
  }
  if (block.type === "thinking" && typeof block.thinking === "string") {
    return { type: "thinking", thinking: block.thinking };
  }
  if (isClaudeToolUseBlockType(block.type) && typeof block.name === "string") {
    return {
      type: "tool_call",
      name: block.name,
      ...(typeof block.id === "string" ? { id: block.id } : {}),
    };
  }
  return undefined;
}

function assistantMessageHasText(message: Pick<ParsedAssistantMessage, "content">): boolean {
  return message.content.some((block) => block?.type === "text" && block.text.length > 0);
}

// Claude's assistant envelopes can contain native tool arguments and opaque
// thinking signatures. Keep only the visible response blocks OpenClaw can
// represent accurately; external harness tool spans stay metadata-only.
function parseClaudeAssistantMessage(message: unknown): ParsedAssistantMessage | undefined {
  if (!isRecord(message) || message.content === "") {
    return undefined;
  }
  const rawContent = message.content;
  const blocks = Array.isArray(rawContent) ? rawContent : undefined;
  return {
    content:
      typeof rawContent === "string"
        ? [{ type: "text", text: rawContent }]
        : (blocks?.slice(0, MAX_CAPTURED_OUTPUT_BLOCKS).map(parseAssistantContentBlock) ?? []),
    truncated: (blocks?.length ?? 0) > MAX_CAPTURED_OUTPUT_BLOCKS,
    ...(typeof message.stop_reason === "string" ? { stopReason: message.stop_reason } : {}),
  };
}

function normalizeClaudeAssistantMessage(
  message: ParsedAssistantMessage,
  budget: DiagnosticContentBudget,
): DiagnosticAssistantMessage | undefined {
  const content: DiagnosticAssistantBlock[] = [];
  budget.truncated ||= message.truncated;
  for (const [index, sourceBlock] of message.content.entries()) {
    let block: DiagnosticAssistantBlock | undefined;
    if (sourceBlock?.type === "text" && sourceBlock.text.length > 0) {
      releaseFallbackReserve(budget);
      const text = captureTextWithinBudget(sourceBlock.text, budget);
      block = text === undefined ? undefined : { type: "text", text };
    } else if (sourceBlock?.type === "thinking") {
      const thinking = captureTextWithinBudget(sourceBlock.thinking, budget);
      block = thinking === undefined ? undefined : { type: "thinking", thinking };
    } else if (sourceBlock?.type === "tool_call") {
      const name = captureTextWithinBudget(sourceBlock.name, budget);
      if (name !== undefined) {
        const id =
          sourceBlock.id !== undefined
            ? captureTextWithinBudget(sourceBlock.id, budget)
            : undefined;
        block = { type: "tool_call", name, ...(id !== undefined ? { id } : {}) };
      }
    }
    if (block) {
      if (budget.remainingItems > 0) {
        content.push(block);
        budget.remainingItems -= 1;
      } else {
        budget.truncated = true;
      }
    }
    if (budget.remainingBytes <= 0 || budget.remainingItems <= 0) {
      if (message.content.slice(index + 1).some((entry) => entry !== undefined)) {
        budget.truncated = true;
      }
      break;
    }
  }
  if (content.length === 0) {
    return undefined;
  }
  const stopReason =
    message.stopReason !== undefined
      ? captureTextWithinBudget(message.stopReason, budget)
      : undefined;
  return {
    role: "assistant",
    content,
    ...(stopReason !== undefined ? { stopReason } : {}),
  };
}

function appendOutputTruncationMarker(messages: DiagnosticAssistantMessage[]): void {
  const marker: DiagnosticAssistantBlock = { type: "text", text: TRUNCATED_CONTENT_SUFFIX };
  if (messages.length < MAX_CAPTURED_OUTPUT_MESSAGES) {
    messages.push({ role: "assistant", content: [marker] });
    return;
  }
  const lastIndex = messages.length - 1;
  const lastMessage = messages[lastIndex]!;
  messages[lastIndex] = {
    ...lastMessage,
    content: [...lastMessage.content, marker],
  };
}

function privateData(params: {
  modelContent?: DiagnosticModelCallContent;
  errorMessage?: string;
}): DiagnosticEventPrivateData | undefined {
  if (!params.modelContent && !params.errorMessage) {
    return undefined;
  }
  return {
    ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
    ...(params.modelContent ? { modelContent: params.modelContent } : {}),
  };
}

function usageField(usage: CliUsage | undefined): { usage?: CliUsage } {
  return usage ? { usage } : {};
}

/** Fixed label of the stage between taking the turn and the CLI accepting its request. */
export const CLI_PROCESS_START_STAGE = "cli-process-start";
/** Fixed label of the wait from the prepared prompt to the turn taking its CLI lane. */
export const CLI_LANE_QUEUE_STAGE = "cli-lane-queue";

type CliStepState = {
  callId: string;
  trace: DiagnosticTraceContext;
  startedAt: number;
  firstContentAt?: number;
  startUsage?: CliUsage;
  deltaUsage?: CliUsage;
};

function addTokens(...values: (number | undefined)[]): number | undefined {
  const present = values.filter((value): value is number => typeof value === "number");
  return present.length > 0 ? present.reduce((sum, value) => sum + value, 0) : undefined;
}

/**
 * One API request's usage: the input side is fixed at `message_start`, the
 * output grows through `message_delta`, and a later report wins per field.
 */
function mergeStepUsage(start?: CliUsage, delta?: CliUsage): CliUsage | undefined {
  if (!start && !delta) {
    return undefined;
  }
  const input = delta?.input ?? start?.input;
  const output = delta?.output ?? start?.output;
  const cacheRead = delta?.cacheRead ?? start?.cacheRead;
  const cacheWrite = delta?.cacheWrite ?? start?.cacheWrite;
  const total = addTokens(input, output, cacheRead, cacheWrite);
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(total !== undefined ? { total } : {}),
  };
}

/** Creates one exactly-once Claude CLI model-call lifecycle for a prepared turn. */
export function createClaudeCliModelCallDiagnostics(params: {
  context: PreparedCliRunContext;
  prompt: string;
  systemPrompt?: string;
  transport: "paired-node-cli" | "stdio" | "stdio-live";
  now?: () => number;
}) {
  // Listener registration is process-stable after plugin startup. This attempt-local
  // snapshot avoids trace ids, capture buffers, and byte accounting when nobody consumes them.
  if (
    params.context.backendResolved.id !== "claude-cli" ||
    !areDiagnosticsEnabledForProcess() ||
    !hasInternalDiagnosticEventListeners()
  ) {
    return undefined;
  }

  const now = params.now ?? (() => Date.now());
  // The prompt is prepared when this lifecycle is created; the turn may then
  // wait for its CLI lane before it starts.
  const preparedAt = now();
  const capture = resolveDiagnosticModelContentCapturePolicy(
    params.context.params.config ?? params.context.contextEngineConfig,
  );
  const contextWindow = params.context.contextWindowInfo;
  // The run span encloses the turn; the turn encloses its API steps and their tools.
  const runTrace = getActiveDiagnosticTraceContext();
  const trace = freezeDiagnosticTraceContext(createDiagnosticTraceContextFromActiveScope());
  const baseFields = {
    runId: params.context.params.runId,
    ...(params.context.params.agentId ? { agentId: params.context.params.agentId } : {}),
    callId: `${params.context.params.runId}:claude-cli:${crypto.randomUUID()}`,
    ...(params.context.params.sessionKey ? { sessionKey: params.context.params.sessionKey } : {}),
    sessionId: params.context.params.sessionId,
    provider:
      params.context.backendResolved.modelProvider ??
      params.context.params.modelProvider ??
      "anthropic",
    model: params.context.normalizedModel,
    api: "claude-code",
    transport: params.transport,
    observationUnit: "turn" as const,
    ...(contextWindow
      ? {
          contextTokenBudget: contextWindow.tokens,
          contextWindowSource: contextWindow.source,
          ...(contextWindow.referenceTokens
            ? { contextWindowReferenceTokens: contextWindow.referenceTokens }
            : {}),
        }
      : {}),
    promptStats: {
      inputMessagesCount: 1,
      inputMessagesChars: params.prompt.length,
      ...(params.systemPrompt ? { systemPromptChars: params.systemPrompt.length } : {}),
      totalChars: params.prompt.length + (params.systemPrompt?.length ?? 0),
    },
    trace,
  };
  const capturedAssistantMessages: DiagnosticAssistantMessage[] = [];
  const outputContentBudget: DiagnosticContentBudget = {
    remainingBytes:
      MAX_CAPTURED_CONTENT_BYTES -
      MAX_CAPTURED_OUTPUT_STRUCTURE_BYTES -
      TRUNCATED_CONTENT_SUFFIX_BYTES -
      FALLBACK_RESPONSE_RESERVE_BYTES,
    // One item stays available for the truncation marker; one more is held
    // separately for the final visible fallback until normal text arrives.
    remainingItems: MAX_CAPTURED_OUTPUT_BLOCKS - 2,
    fallbackReserveBytes: FALLBACK_RESPONSE_RESERVE_BYTES,
    fallbackReserveItems: 1,
    truncated: false,
  };
  let started = false;
  let terminalEmitted = false;
  let startedAt = 0;
  let requestPayloadBytes: number | undefined;
  let responseStreamBytes = 0;
  let firstCliOutputAt: number | undefined;
  let observedUsage: CliUsage | undefined;
  let observedTerminalUsage: CliUsage | undefined;
  let requestSentAt: number | undefined;
  const startupStages: Array<{ name: string; startedAt: number; endedAt: number }> = [];
  const reportedPostSendStages = new Set<string>();
  let step: CliStepState | undefined;
  let stepsSeen = false;
  // When the next step's request went out: the turn request for step 1, then the
  // last tool result before the next message. Unset means "when it starts".
  let nextStepStartAt: number | undefined;

  const stepFields = (current: CliStepState) => {
    const { promptStats: _promptStats, ...turnFields } = baseFields;
    return {
      ...turnFields,
      callId: current.callId,
      observationUnit: "request" as const,
      trace: current.trace,
    };
  };
  const closeStep = (failure?: { error: unknown }): void => {
    const current = step;
    if (!current) {
      return;
    }
    step = undefined;
    const usage = mergeStepUsage(current.startUsage, current.deltaUsage);
    const ended = {
      ...stepFields(current),
      durationMs: Math.max(0, now() - current.startedAt),
      ...(current.firstContentAt !== undefined
        ? { timeToFirstByteMs: Math.max(0, current.firstContentAt - current.startedAt) }
        : {}),
      ...usageField(usage),
    };
    if (!failure) {
      emitTrustedDiagnosticEvent({ type: "model.call.completed", ...ended });
      return;
    }
    const failureKind =
      isFailoverError(failure.error) && failure.error.reason === "timeout"
        ? "timeout"
        : (diagnosticErrorFailureKind(failure.error) ??
          (params.context.params.abortSignal?.aborted ? "aborted" : undefined));
    emitTrustedDiagnosticEvent({
      type: "model.call.error",
      ...ended,
      errorCategory:
        (isFailoverError(failure.error) ? failure.error.reason : undefined) ??
        failureKind ??
        diagnosticErrorCategory(failure.error),
      ...(failureKind ? { failureKind } : {}),
    });
  };
  const openStep = (): void => {
    closeStep();
    stepsSeen = true;
    const startedAtStep = nextStepStartAt ?? now();
    nextStepStartAt = undefined;
    step = {
      callId: `${params.context.params.runId}:claude-cli:${crypto.randomUUID()}`,
      trace: freezeDiagnosticTraceContext(createChildDiagnosticTraceContext(trace)),
      startedAt: startedAtStep,
    };
    // The step began when its request went out (the request mark or the last tool
    // result), not when its first stream record arrived.
    emitTrustedDiagnosticEvent({
      type: "model.call.started",
      ...stepFields(step),
      startedAt: step.startedAt,
    });
  };

  const baseModelContent = (): DiagnosticModelCallContent | undefined => {
    if (!capture.anyModelContent) {
      return undefined;
    }
    const content: DiagnosticModelCallContent = {
      ...(capture.inputMessages
        ? {
            inputMessages: [
              {
                role: "user",
                content: [{ type: "text", text: captureBoundedText(params.prompt) }],
              },
            ],
          }
        : {}),
      ...(capture.systemPrompt && params.systemPrompt
        ? { systemPrompt: captureBoundedText(params.systemPrompt) }
        : {}),
    };
    return Object.keys(content).length > 0 ? content : undefined;
  };
  const outputMessages = (output?: CliOutput): unknown => {
    const messages = capturedAssistantMessages.slice();
    const responseText = output?.rawText ?? output?.text;
    if (
      !messages.some(assistantMessageHasText) &&
      responseText &&
      messages.length < MAX_CAPTURED_OUTPUT_MESSAGES
    ) {
      const fallback = normalizeClaudeAssistantMessage(
        { content: [{ type: "text", text: responseText }], truncated: false },
        outputContentBudget,
      );
      if (fallback) {
        messages.push(fallback);
      }
    }
    if (outputContentBudget.truncated) {
      appendOutputTruncationMarker(messages);
    }
    return messages;
  };
  const completedModelContent = (output?: CliOutput): DiagnosticModelCallContent | undefined => {
    const base = baseModelContent();
    if (!capture.outputMessages) {
      return base;
    }
    return {
      ...base,
      outputMessages: outputMessages(output),
    };
  };
  const sizeTimingFields = () => ({
    ...(requestPayloadBytes !== undefined ? { requestPayloadBytes } : {}),
    ...(responseStreamBytes > 0 ? { responseStreamBytes } : {}),
    ...(firstCliOutputAt !== undefined
      ? { timeToFirstByteMs: Math.max(0, firstCliOutputAt - startedAt) }
      : {}),
  });

  return {
    /** Parent of a tool call that starts now: the open API step, else the run. */
    currentParentTrace: (): DiagnosticTraceContext | undefined => step?.trace ?? runTrace,
    /**
     * Records one closed backend startup or input-acceptance phase. Phases reported
     * before `observeRequestSent` attach to the process-start stage event; later phases
     * (such as input acceptance before step 1) emit once on their own.
     */
    observeStartupStage: (stage: { name: string; startedAt: number; endedAt: number }): void => {
      if (!started || terminalEmitted || stage.endedAt < stage.startedAt) {
        return;
      }
      if (requestSentAt === undefined) {
        startupStages.push({
          name: stage.name,
          startedAt: Math.max(startedAt, stage.startedAt),
          endedAt: stage.endedAt,
        });
        return;
      }
      if (reportedPostSendStages.has(stage.name)) {
        return;
      }
      reportedPostSendStages.add(stage.name);
      emitTrustedDiagnosticEvent({
        type: "context.stages",
        runId: params.context.params.runId,
        ...(params.context.params.sessionKey
          ? { sessionKey: params.context.params.sessionKey }
          : {}),
        sessionId: params.context.params.sessionId,
        stages: [{ name: stage.name, startedAt: stage.startedAt, endedAt: stage.endedAt }],
        trace: freezeDiagnosticTraceContext(createChildDiagnosticTraceContext(runTrace ?? trace)),
      });
    },
    /**
     * The CLI accepted the turn's request (the process is up, or the warm one
     * was reused). Spawn time is reported as its own stage, not as step time.
     */
    observeRequestSent: (): void => {
      if (!started || terminalEmitted || stepsSeen || requestSentAt !== undefined) {
        return;
      }
      requestSentAt = now();
      nextStepStartAt = requestSentAt;
      const liveStartReason = getCliLiveSessionStartReason(params.context);
      const boundedStartupStages = startupStages.map((stage) => ({
        name: stage.name,
        startedAt: Math.min(stage.startedAt, requestSentAt!),
        endedAt: Math.min(Math.max(stage.startedAt, stage.endedAt), requestSentAt!),
      }));
      startupStages.length = 0;
      emitTrustedDiagnosticEvent({
        type: "context.stages",
        runId: params.context.params.runId,
        ...(params.context.params.sessionKey
          ? { sessionKey: params.context.params.sessionKey }
          : {}),
        sessionId: params.context.params.sessionId,
        stages: [
          ...(startedAt > preparedAt
            ? [{ name: CLI_LANE_QUEUE_STAGE, startedAt: preparedAt, endedAt: startedAt }]
            : []),
          { name: CLI_PROCESS_START_STAGE, startedAt, endedAt: requestSentAt },
          ...boundedStartupStages,
          // Why the process was reused or started: a zero-length mark.
          ...(liveStartReason
            ? [
                {
                  name: `cli-live-${liveStartReason}`,
                  startedAt: requestSentAt,
                  endedAt: requestSentAt,
                },
              ]
            : []),
        ],
        trace: freezeDiagnosticTraceContext(createChildDiagnosticTraceContext(runTrace ?? trace)),
      });
    },
    observeStep: (event: CliStepEvent): void => {
      if (!started || terminalEmitted) {
        return;
      }
      switch (event.kind) {
        case "message_start":
          openStep();
          if (step && event.usage) {
            step.startUsage = event.usage;
          }
          break;
        case "content":
          if (step) {
            step.firstContentAt ??= now();
          }
          break;
        case "message_delta":
          if (step && event.usage) {
            step.deltaUsage = event.usage;
          }
          break;
        case "message_stop":
          closeStep();
          break;
        case "tool_result":
          if (!step) {
            nextStepStartAt = now();
          }
          break;
      }
    },
    emitStarted: (): void => {
      if (started) {
        return;
      }
      started = true;
      startedAt = now();
      // A new model turn: an earlier attempt's end no longer marks where the run settles.
      clearCliTurnEnd(params.context.params.runId);
      emitTrustedDiagnosticEventWithPrivateData(
        {
          type: "model.call.started",
          ...baseFields,
        },
        privateData({ modelContent: baseModelContent() }),
      );
    },
    observeRequestPayload: (payload: string): void => {
      requestPayloadBytes = Buffer.byteLength(payload, "utf8");
    },
    observeCliOutput: (
      chunk: string,
      stream: "stderr" | "stdout",
      knownByteLength?: number,
    ): void => {
      if (!chunk) {
        return;
      }
      firstCliOutputAt ??= now();
      if (stream === "stdout") {
        responseStreamBytes += knownByteLength ?? Buffer.byteLength(chunk, "utf8");
      }
    },
    observeAssistantMessage: (message: unknown): void => {
      if (!capture.outputMessages) {
        return;
      }
      if (
        capturedAssistantMessages.length >= MAX_CAPTURED_OUTPUT_MESSAGES - 1 ||
        ((outputContentBudget.remainingBytes <= 0 || outputContentBudget.remainingItems <= 0) &&
          outputContentBudget.fallbackReserveItems <= 0)
      ) {
        outputContentBudget.truncated = true;
        return;
      }
      const parsed = parseClaudeAssistantMessage(message);
      if (
        (outputContentBudget.remainingBytes <= 0 || outputContentBudget.remainingItems <= 0) &&
        !(outputContentBudget.fallbackReserveItems > 0 && parsed && assistantMessageHasText(parsed))
      ) {
        outputContentBudget.truncated = true;
        return;
      }
      const normalized = parsed && normalizeClaudeAssistantMessage(parsed, outputContentBudget);
      if (normalized) {
        capturedAssistantMessages.push(normalized);
      }
    },
    observeUsage: (usage: CliUsage, terminal: boolean): void => {
      observedUsage = usage;
      if (terminal) {
        observedTerminalUsage = usage;
      }
    },
    emitCompleted: (output: CliOutput): void => {
      if (!started || terminalEmitted) {
        return;
      }
      closeStep();
      terminalEmitted = true;
      noteCliTurnEnded(params.context.params.runId, now());
      emitTrustedDiagnosticEventWithPrivateData(
        {
          type: "model.call.completed",
          ...baseFields,
          durationMs: Math.max(0, now() - startedAt),
          ...sizeTimingFields(),
          ...usageField(
            output.diagnosticUsage ?? observedTerminalUsage ?? output.usage ?? observedUsage,
          ),
        },
        privateData({ modelContent: completedModelContent(output) }),
      );
    },
    emitError: (error: unknown): void => {
      if (!started || terminalEmitted) {
        return;
      }
      closeStep({ error });
      terminalEmitted = true;
      clearCliTurnEnd(params.context.params.runId);
      const failureKind =
        isFailoverError(error) && error.reason === "timeout"
          ? "timeout"
          : (diagnosticErrorFailureKind(error) ??
            (params.context.params.abortSignal?.aborted ? "aborted" : undefined));
      emitTrustedDiagnosticEventWithPrivateData(
        {
          type: "model.call.error",
          ...baseFields,
          durationMs: Math.max(0, now() - startedAt),
          errorCategory:
            (isFailoverError(error) ? error.reason : undefined) ??
            failureKind ??
            diagnosticErrorCategory(error),
          ...(failureKind ? { failureKind } : {}),
          ...sizeTimingFields(),
          ...usageField(observedTerminalUsage ?? observedUsage),
        },
        privateData({
          modelContent: completedModelContent(),
          errorMessage: diagnosticErrorMessage(error),
        }),
      );
    },
  };
}
