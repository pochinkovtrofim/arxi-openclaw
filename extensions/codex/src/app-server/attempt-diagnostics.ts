import {
  emitTrustedDiagnosticEventWithPrivateData,
  type DiagnosticModelCallContent,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import type { CodexUsageProjection } from "./event-projector-usage.js";
import type { CodexRelayTransportCounts } from "./inference-upstream.js";

type TrustedDiagnosticEventInput = Parameters<typeof emitTrustedDiagnosticEventWithPrivateData>[0];
type ModelCallDiagnosticBase = Omit<
  Extract<TrustedDiagnosticEventInput, { type: "model.call.started" }>,
  "type"
>;

export function utf8JsonByteLength(value: unknown): number | undefined {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return undefined;
  }
}

function fingerprintCodexLogValue(namespace: string, value: string): string {
  return `sha256:${sha256Hex(`${namespace}\0${value}`).slice(0, 16)}`;
}

type CodexModelCallFailureKind = "aborted" | "timeout";

type CodexModelCallDiagnosticCapture = Partial<Record<keyof DiagnosticModelCallContent, boolean>>;

type CodexModelCallDiagnosticTool = {
  name: string;
  description: string;
  inputSchema?: unknown;
  parameters?: unknown;
};

function jsonCharLength(value: unknown): number | undefined {
  try {
    return JSON.stringify(value)?.length;
  } catch {
    return undefined;
  }
}

function buildCodexModelCallPromptStats(params: {
  tools: readonly CodexModelCallDiagnosticTool[];
  buildInputMessages: () => unknown;
  buildSystemPrompt: () => string | undefined;
}) {
  let inputMessages: unknown;
  let systemPrompt: string | undefined;
  try {
    inputMessages = params.buildInputMessages();
  } catch {
    // Diagnostics must never prevent the model request.
  }
  try {
    systemPrompt = params.buildSystemPrompt();
  } catch {
    // Diagnostics must never prevent the model request.
  }
  const definitions = params.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema ?? tool.parameters,
  }));
  const inputMessagesChars = jsonCharLength(inputMessages);
  const systemPromptChars = systemPrompt?.length;
  const toolDefinitionsChars = jsonCharLength(definitions);
  const measuredChars = [inputMessagesChars, systemPromptChars, toolDefinitionsChars].filter(
    (value): value is number => value !== undefined,
  );
  return {
    ...(Array.isArray(inputMessages) ? { inputMessagesCount: inputMessages.length } : {}),
    ...(inputMessagesChars !== undefined ? { inputMessagesChars } : {}),
    ...(systemPromptChars !== undefined ? { systemPromptChars } : {}),
    toolDefinitionsCount: definitions.length,
    ...(toolDefinitionsChars !== undefined ? { toolDefinitionsChars } : {}),
    ...(measuredChars.length > 0
      ? { totalChars: measuredChars.reduce((sum, value) => sum + value, 0) }
      : {}),
  };
}

export function createCodexModelCallDiagnosticEmitter(params: {
  baseFields: ModelCallDiagnosticBase;
  capture: CodexModelCallDiagnosticCapture;
  tools: readonly CodexModelCallDiagnosticTool[];
  buildInputMessages: () => unknown;
  buildSystemPrompt: () => string | undefined;
  onErrorDiagnostic?: (error: unknown) => void;
}) {
  const promptStats = buildCodexModelCallPromptStats(params);
  const toolDefinitions = params.capture.toolDefinitions
    ? params.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema ?? tool.parameters,
      }))
    : undefined;
  let startedAt = Date.now();
  let started = false;
  let terminalEmitted = false;
  let requestPayloadBytes: number | undefined;
  let readRelayCounts: (() => CodexRelayTransportCounts) | undefined;
  let relayCountsAtStart: CodexRelayTransportCounts | undefined;
  // Relay counts are per owner route; concurrent turns on one route share them.
  const inferenceTransport = () => {
    const start = relayCountsAtStart;
    if (!readRelayCounts || !start) {
      return {};
    }
    const current = readRelayCounts();
    const delta = (key: keyof CodexRelayTransportCounts) => Math.max(0, current[key] - start[key]);
    const httpRequests = delta("http");
    const webSocketRequests = delta("websocket");
    return {
      inferenceTransport: {
        kind: (httpRequests > 0
          ? webSocketRequests > 0
            ? "mixed"
            : "http"
          : webSocketRequests > 0
            ? "websocket"
            : "none") as "http" | "websocket" | "mixed" | "none",
        httpRequests,
        webSocketRequests,
        upgradeAttempts: delta("upgrades"),
        upgradeRefusals: delta("refusals"),
      },
    };
  };

  const buildPrivateData = (
    terminalOutput?: Pick<DiagnosticModelCallContent, "outputMessages">,
  ) => {
    const modelContent: DiagnosticModelCallContent = {
      ...(params.capture.inputMessages ? { inputMessages: params.buildInputMessages() } : {}),
      ...(params.capture.systemPrompt ? { systemPrompt: params.buildSystemPrompt() } : {}),
      ...(toolDefinitions ? { toolDefinitions } : {}),
      ...(terminalOutput && params.capture.outputMessages ? terminalOutput : {}),
    };
    return Object.keys(modelContent).length > 0 ? { modelContent } : undefined;
  };
  const emitTerminal = (
    type: "model.call.completed" | "model.call.error",
    outputMessages: unknown,
    fields: { errorCategory?: string; failureKind?: CodexModelCallFailureKind } = {},
  ): boolean => {
    if (!started || terminalEmitted) {
      return false;
    }
    terminalEmitted = true;
    const event = {
      ...params.baseFields,
      durationMs: Math.max(0, Date.now() - startedAt),
      promptStats,
      ...fields,
      ...(requestPayloadBytes !== undefined ? { requestPayloadBytes } : {}),
      ...inferenceTransport(),
    };
    emitTrustedDiagnosticEventWithPrivateData(
      type === "model.call.error"
        ? { ...event, type, errorCategory: fields.errorCategory ?? "error" }
        : { ...event, type },
      buildPrivateData({ outputMessages }),
    );
    return true;
  };

  return {
    setRequestPayloadBytes(bytes: number | undefined): void {
      requestPayloadBytes = bytes;
    },
    /** Count how native Codex reaches the relay from now until this call ends. */
    observeInferenceTransport(read: (() => CodexRelayTransportCounts) | undefined): void {
      readRelayCounts = read;
      relayCountsAtStart = read?.();
    },
    emitStarted(): void {
      startedAt = Date.now();
      started = true;
      emitTrustedDiagnosticEventWithPrivateData(
        {
          type: "model.call.started",
          ...params.baseFields,
          promptStats,
        },
        buildPrivateData(),
      );
    },
    emitCompleted(result: { assistantTexts?: unknown; lastAssistant?: unknown }): void {
      emitTerminal(
        "model.call.completed",
        result.lastAssistant ? [result.lastAssistant] : result.assistantTexts,
      );
    },
    emitResponseObserved(
      this: void,
      response: NonNullable<ReturnType<CodexUsageProjection["record"]>>,
    ): void {
      if (!started || terminalEmitted) {
        return;
      }
      const { observationUnit: _unit, promptStats: _stats, ...baseFields } = params.baseFields;
      const usage = response.usage;
      emitTrustedDiagnosticEventWithPrivateData({
        ...baseFields,
        type: "model.response.observed",
        timestampSource: "receipt",
        usageSource: "native-normalized",
        usageScope: "response",
        upstreamRequestIdHash: fingerprintCodexLogValue(
          "openclaw:codex:response-id:v1",
          response.responseId,
        ),
        ...(usage ? { usage } : {}),
      });
    },
    emitError(error: unknown, fields: { failureKind?: CodexModelCallFailureKind } = {}): void {
      if (
        emitTerminal("model.call.error", [], {
          errorCategory: fields.failureKind ?? "error",
          ...(fields.failureKind ? { failureKind: fields.failureKind } : {}),
        })
      ) {
        params.onErrorDiagnostic?.(error);
      }
    },
  };
}

export function classifyCodexModelCallFailureKind(params: {
  error: unknown;
  timedOut: boolean;
  runAborted: boolean;
  abortReason: unknown;
  clientClosedAbort: boolean;
  formatError: (error: unknown) => string;
}): CodexModelCallFailureKind | undefined {
  if (params.timedOut) {
    return "timeout";
  }
  const errorMessage = params.error ? params.formatError(params.error).toLowerCase() : "";
  if (errorMessage.includes("timed out") || errorMessage.includes("timeout")) {
    return "timeout";
  }
  if (params.runAborted && !params.clientClosedAbort) {
    const abortReason =
      typeof params.abortReason === "string"
        ? params.abortReason.toLowerCase()
        : params.abortReason
          ? params.formatError(params.abortReason).toLowerCase()
          : "";
    return abortReason.includes("timeout") ? "timeout" : "aborted";
  }
  return errorMessage.includes("aborted") ? "aborted" : undefined;
}
