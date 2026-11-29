// Codex tests cover attempt model-call diagnostics.
import {
  onInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { describe, expect, it } from "vitest";
import { createCodexModelCallDiagnosticEmitter } from "./attempt-diagnostics.js";

describe("Codex app-server attempt diagnostics", () => {
  it("reports how native Codex reached the relay during the model call", async () => {
    const events: DiagnosticEventPayload[] = [];
    const unsubscribe = onInternalDiagnosticEvent((event) => events.push(event));
    const counts = { http: 3, websocket: 2, upgrades: 4, refusals: 4 };
    try {
      for (const [http, websocket] of [
        [2, 0],
        [0, 1],
        [1, 1],
        [0, 0],
      ] as const) {
        const emitter = createCodexModelCallDiagnosticEmitter({
          baseFields: {
            runId: "run-transport",
            callId: `call-transport-${http}-${websocket}`,
            provider: "openai",
            model: "gpt-5.6-sol",
          },
          capture: {},
          tools: [],
          buildInputMessages: () => [],
          buildSystemPrompt: () => undefined,
        });
        emitter.observeInferenceTransport(() => ({ ...counts }));
        emitter.emitStarted();
        counts.http += http;
        counts.websocket += websocket;
        counts.upgrades += 1;
        counts.refusals += websocket > 0 ? 0 : 1;
        emitter.emitCompleted({ assistantTexts: [] });
      }
      await waitForDiagnosticEventsDrained();
    } finally {
      unsubscribe();
    }
    const completed = events.filter(
      (event): event is Extract<DiagnosticEventPayload, { type: "model.call.completed" }> =>
        event.type === "model.call.completed",
    );
    expect(completed.map((event) => event.inferenceTransport)).toEqual([
      {
        kind: "http",
        httpRequests: 2,
        webSocketRequests: 0,
        upgradeAttempts: 1,
        upgradeRefusals: 1,
      },
      {
        kind: "websocket",
        httpRequests: 0,
        webSocketRequests: 1,
        upgradeAttempts: 1,
        upgradeRefusals: 0,
      },
      {
        kind: "mixed",
        httpRequests: 1,
        webSocketRequests: 1,
        upgradeAttempts: 1,
        upgradeRefusals: 0,
      },
      {
        kind: "none",
        httpRequests: 0,
        webSocketRequests: 0,
        upgradeAttempts: 1,
        upgradeRefusals: 1,
      },
    ]);
  });

  it("omits the relay transport when the call has no relay route", async () => {
    const events: DiagnosticEventPayload[] = [];
    const unsubscribe = onInternalDiagnosticEvent((event) => events.push(event));
    try {
      const emitter = createCodexModelCallDiagnosticEmitter({
        baseFields: {
          runId: "run-no-route",
          callId: "call-no-route",
          provider: "openai",
          model: "m",
        },
        capture: {},
        tools: [],
        buildInputMessages: () => [],
        buildSystemPrompt: () => undefined,
      });
      emitter.observeInferenceTransport(undefined);
      emitter.emitStarted();
      emitter.emitError(new Error("synthetic"));
      await waitForDiagnosticEventsDrained();
    } finally {
      unsubscribe();
    }
    const terminal = events.find((event) => event.type === "model.call.error");
    expect(terminal && "inferenceTransport" in terminal).toBe(false);
  });

  it("emits content-free prompt size attribution on model-call lifecycle events", async () => {
    const inputMessages = [{ role: "user", content: "sensitive user prompt" }];
    const systemPrompt = "sensitive system prompt";
    const tools = [
      {
        name: "memory_search",
        description: "sensitive tool description",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
        },
      },
    ];
    const diagnosticToolDefinitions = tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    }));
    const events: DiagnosticEventPayload[] = [];
    const unsubscribe = onInternalDiagnosticEvent((event) => events.push(event));

    try {
      const emitter = createCodexModelCallDiagnosticEmitter({
        baseFields: {
          runId: "run-prompt-stats",
          callId: "call-prompt-stats",
          provider: "openai",
          model: "gpt-5.6-sol",
        },
        capture: {},
        tools,
        buildInputMessages: () => inputMessages,
        buildSystemPrompt: () => systemPrompt,
      });
      emitter.emitStarted();
      emitter.emitCompleted({ assistantTexts: ["sensitive answer"] });
      await waitForDiagnosticEventsDrained();
    } finally {
      unsubscribe();
    }

    const expectedPromptStats = {
      inputMessagesCount: 1,
      inputMessagesChars: JSON.stringify(inputMessages).length,
      systemPromptChars: systemPrompt.length,
      toolDefinitionsCount: 1,
      toolDefinitionsChars: JSON.stringify(diagnosticToolDefinitions).length,
      totalChars:
        JSON.stringify(inputMessages).length +
        systemPrompt.length +
        JSON.stringify(diagnosticToolDefinitions).length,
    };
    expect(
      events
        .filter(
          (
            event,
          ): event is Extract<
            DiagnosticEventPayload,
            { type: "model.call.started" | "model.call.completed" }
          > =>
            (event.type === "model.call.started" || event.type === "model.call.completed") &&
            event.callId === "call-prompt-stats",
        )
        .map((event) => ({ type: event.type, promptStats: event.promptStats })),
    ).toEqual([
      { type: "model.call.started", promptStats: expectedPromptStats },
      { type: "model.call.completed", promptStats: expectedPromptStats },
    ]);
    expect(JSON.stringify(events)).not.toContain("sensitive");
  });
});
