import type { ReplyPayload } from "../auto-reply/reply-payload.js";
import { normalizeThinkLevel } from "../auto-reply/thinking.shared.js";
import {
  buildReplyUsageState,
  recordReplyUsageState,
} from "../auto-reply/reply/reply-usage-state.js";
import { emitTrustedDiagnosticEvent, isDiagnosticsEnabled } from "../infra/diagnostic-events.js";
import { streamWithPayloadPatch } from "../llm/providers/stream-wrappers/stream-payload-utils.js";
import type { AssistantMessageEvent, Message, Model, Tool } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveModelCostConfig } from "../model-catalog/usage-pricing.js";
import {
  buildAgentHookContextChannelFields,
  buildAgentHookContextIdentityFields,
} from "../plugins/hook-agent-context.js";
import { isContractToolCallBlock } from "../shared/tool-block-contract.js";
import { estimateAggregateUsageCostAsync } from "../utils/usage-format.js";
import { assertOperatorModelAllowed } from "./admitted-run-context.js";
import { buildBtwQuestionPrompt, buildBtwSystemPrompt } from "./btw-prompts.js";
import type { RunBtwSideQuestionParams } from "./btw-runtime.js";
import type { BtwPromptPin } from "./btw-transcript.js";
import { collectTextContentBlocks } from "./content-blocks.js";
import { EmbeddedBlockChunker } from "./embedded-agent-block-chunker.js";
import { wrapStreamFnWithModelRequestGate } from "./embedded-agent-runner/model-request-hook.js";
import { wrapStreamFnSanitizeMalformedToolCalls } from "./embedded-agent-runner/run/attempt-tool-call-replay-sanitization.js";
import { resolveSessionBoundaryPromptCacheKey } from "./embedded-agent-runner/run/session-boundary-prompt-cache-key.js";
import {
  applyBtwLiveRequest,
  applyToolChoiceNoneForBtw,
  canApplyBtwLiveRequest,
  canDisableToolsForBtw,
  readLiveSessionForkRequest,
} from "./embedded-agent-runner/session-fork-request.js";
import { resolveEmbeddedAgentStream } from "./embedded-agent-runner/stream-resolution.js";
import { mapThinkingLevel, mapThinkingLevelForProvider } from "./embedded-agent-runner/utils.js";
import type { ImageSanitizationLimits } from "./image-sanitization.js";
import { registerProviderStreamForModel } from "./provider-stream.js";
import { getModelRegistryRuntime } from "./sessions/model-registry-runtime.js";
import { sanitizeImageBlocks } from "./tool-images.js";
import { resolveTranscriptPolicy } from "./transcript-policy.js";
import {
  hasBillableUsage,
  normalizeUsage,
  toDiagnosticUsage,
  type NormalizedUsage,
} from "./usage.js";

const log = createSubsystemLogger("agents/btw");

type SideQuestionStreamInput = {
  params: RunBtwSideQuestionParams;
  modelRegistry: Parameters<typeof getModelRegistryRuntime>[0];
  runtimeModel: Model;
  auth: Parameters<typeof registerProviderStreamForModel>[0]["auth"];
  apiKey?: string;
  resolvedAuthProfileId?: string;
  sessionId: string;
  workspaceDir: string;
  promptCacheKey?: string;
};

export async function recordBtwUsage(
  input: Pick<SideQuestionStreamInput, "params" | "runtimeModel" | "sessionId"> & {
    agentId: string;
  },
  usage?: NormalizedUsage,
): Promise<void> {
  const { params, runtimeModel, sessionId, agentId } = input;
  params.onUsage?.(usage);
  if (params.onUsage) {
    return;
  }
  if (!hasBillableUsage(usage)) {
    return;
  }
  const usageState = buildReplyUsageState({
    config: params.cfg,
    turnUsd: await estimateAggregateUsageCostAsync({
      usage,
      prepareCost: () =>
        resolveModelCostConfig({
          provider: runtimeModel.provider,
          model: runtimeModel.id,
          config: params.cfg,
          agentDir: params.agentDir,
        }),
    }),
    agentId,
    sessionId,
    provider: runtimeModel.provider,
    model: runtimeModel.id,
    chatType: params.chatType,
    usage,
  });
  // Delivery hooks use the reply correlation ID, not the side run's authority ID.
  recordReplyUsageState(params.opts?.runId, usageState);
  if (isDiagnosticsEnabled(params.cfg)) {
    emitTrustedDiagnosticEvent({
      type: "model.usage",
      sessionKey: params.sessionKey,
      sessionId,
      channel: params.messageChannel,
      agentId,
      provider: runtimeModel.provider,
      model: runtimeModel.id,
      usage: toDiagnosticUsage(usage),
      costUsd: usageState.turnUsd,
    });
  }
}

async function resolveSideQuestionStream(input: SideQuestionStreamInput & { agentId?: string }) {
  const {
    params,
    modelRegistry,
    runtimeModel,
    auth,
    apiKey,
    resolvedAuthProfileId,
    sessionId,
    workspaceDir,
  } = input;
  const modelRegistryRuntime = getModelRegistryRuntime(modelRegistry);

  // Use the provider's own stream fn so providers like Ollama (which build
  // `/api/chat` or `/v1/chat/completions` paths based on api mode) construct
  // URLs correctly. Without this, streamSimple hits the provider's baseUrl
  // directly and 404s on endpoints like Ollama Cloud.
  const providerStreamFn = registerProviderStreamForModel({
    model: runtimeModel,
    cfg: params.cfg,
    agentDir: params.agentDir,
    workspaceDir,
    env: process.env,
    wrapProviderStream: true,
    auth,
    apiRegistry: modelRegistryRuntime.apiRegistry,
  });
  const resolved = resolveEmbeddedAgentStream({
    llmRuntime: modelRegistryRuntime.llmRuntime,
    currentStreamFn: modelRegistryRuntime.llmRuntime.streamSimple,
    providerStreamFn,
    sessionId,
    signal: params.opts?.abortSignal,
    model: runtimeModel,
    resolvedApiKey: apiKey,
    authProfileId: resolvedAuthProfileId,
    ...(input.promptCacheKey ? { promptCacheKey: input.promptCacheKey } : {}),
  });
  return wrapStreamFnWithModelRequestGate(
    resolved.streamFn,
    {
      runId: params.authorityRunId,
      agentId: input.agentId ?? params.agentId,
      sessionKey: params.sessionKey,
      sessionId,
      workspaceDir,
      modelProviderId: runtimeModel.provider,
      modelId: runtimeModel.id,
      ...buildAgentHookContextChannelFields(params),
      ...buildAgentHookContextIdentityFields(params),
    },
    "side_question",
  );
}

export async function runLightweightBtwStream(
  input: SideQuestionStreamInput & {
    imageLimits: ImageSanitizationLimits;
    messages: Message[];
    rawMessages?: Message[];
    promptPin?: BtwPromptPin;
    inFlightPrompt?: string;
    agentId: string;
  },
): Promise<ReplyPayload | undefined> {
  const { params, runtimeModel, apiKey, imageLimits, messages, inFlightPrompt } = input;
  const liveFork = params.sessionKey
    ? readLiveSessionForkRequest({
        sessionKey: params.sessionKey,
        model: { provider: runtimeModel.provider, model: runtimeModel.id },
      })
    : undefined;
  const livePrepared = liveFork?.preparedRequest;
  const useLivePrepared = Boolean(
    livePrepared && canApplyBtwLiveRequest(livePrepared, runtimeModel.api),
  );
  const matchedPin =
    !useLivePrepared &&
    input.promptPin &&
    input.promptPin.provider === runtimeModel.provider &&
    input.promptPin.model === runtimeModel.id &&
    canDisableToolsForBtw(input.promptPin.tools, runtimeModel.api)
      ? input.promptPin
      : undefined;
  const cacheParity = useLivePrepared || Boolean(matchedPin);
  const promptCacheKey = useLivePrepared
    ? liveFork?.promptCacheKey
    : matchedPin
      ? resolveSessionBoundaryPromptCacheKey({
          api: runtimeModel.api,
          boundaryCount: matchedPin.boundaryCount ?? 0,
          sessionId: input.sessionId,
          agentId: input.agentId,
          modelId: runtimeModel.id,
        })
      : undefined;
  const rawThink = matchedPin ? normalizeThinkLevel(params.sessionEntry?.thinkingLevel) : undefined;
  const mappedReasoning =
    rawThink && rawThink !== "off"
      ? mapThinkingLevel(mapThinkingLevelForProvider(rawThink, runtimeModel))
      : undefined;
  const reasoning = mappedReasoning && mappedReasoning !== "off" ? mappedReasoning : undefined;
  const contextTools: Tool[] | undefined =
    matchedPin && matchedPin.tools.length > 0
      ? matchedPin.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters as Tool["parameters"],
        }))
      : undefined;
  const contextMessages = matchedPin ? (input.rawMessages ?? messages) : messages;
  const systemPrompt = matchedPin ? matchedPin.systemPrompt : buildBtwSystemPrompt();

  const streamFn = wrapStreamFnSanitizeMalformedToolCalls(
    await resolveSideQuestionStream({ ...input, promptCacheKey }),
    undefined,
    resolveTranscriptPolicy({
      provider: runtimeModel.provider,
      modelId: runtimeModel.id,
      modelApi: runtimeModel.api,
      model: runtimeModel,
      config: params.cfg,
      workspaceDir: input.workspaceDir,
    }),
    runtimeModel.provider,
  );

  const chunker =
    params.opts?.onBlockReply && params.blockReplyChunking
      ? new EmbeddedBlockChunker(params.blockReplyChunking)
      : undefined;
  let emittedBlocks = 0;
  let blockEmitChain: Promise<void> = Promise.resolve();
  let blockEmitFailed = false;
  let answerText = "";
  let reasoningText = "";
  let assistantStarted = false;
  let sawTextEvent = false;
  const flushAtTextEnd = params.resolvedBlockStreamingBreak === "text_end";

  const emitBlockChunk = (text: string) => {
    if (!text.trim() || !params.opts?.onBlockReply) {
      return;
    }
    emittedBlocks += 1;
    blockEmitChain = blockEmitChain
      .then(() =>
        params.opts?.onBlockReply?.({
          text,
          btw: { question: params.question },
        }),
      )
      .catch((error: unknown) => {
        blockEmitFailed = true;
        log.warn(`Block reply delivery failed: ${String(error)}`);
      });
  };

  const { images } = await sanitizeImageBlocks(params.images ?? [], "btw:question", imageLimits);
  const stream = await streamWithPayloadPatch(
    streamFn,
    runtimeModel,
    {
      systemPrompt,
      messages: [
        ...contextMessages,
        {
          role: "user",
          content: [
            {
              type: "text",
              text: buildBtwQuestionPrompt(params.question, inFlightPrompt, { cacheParity }),
            },
            ...images,
          ],
          timestamp: Date.now(),
        },
      ],
      ...(contextTools ? { tools: contextTools } : {}),
    },
    {
      apiKey,
      reasoning,
      ...(promptCacheKey ? { promptCacheKey } : {}),
      signal: params.opts?.abortSignal,
    },
    (payloadObj) => {
      if (useLivePrepared && livePrepared) {
        applyBtwLiveRequest(payloadObj, livePrepared, runtimeModel.api);
        return;
      }
      if (matchedPin) {
        applyToolChoiceNoneForBtw(payloadObj, runtimeModel.api);
        return;
      }
      // BTW is intentionally tool-less. Some OpenAI-compatible providers reject
      // the empty tools arrays injected for generic tool-history replay.
      if (Array.isArray(payloadObj.tools) && payloadObj.tools.length === 0) {
        delete payloadObj.tools;
      }
    },
  );

  let finalEvent:
    | Extract<AssistantMessageEvent, { type: "done" }>
    | Extract<AssistantMessageEvent, { type: "error" }>
    | undefined;

  try {
    for await (const event of stream) {
      finalEvent = event.type === "done" || event.type === "error" ? event : finalEvent;

      if (!assistantStarted && (event.type === "text_start" || event.type === "start")) {
        assistantStarted = true;
        await params.opts?.onAssistantMessageStart?.();
      }

      if (event.type === "text_delta") {
        sawTextEvent = true;
        answerText += event.delta;
        chunker?.append(event.delta);
        if (chunker && flushAtTextEnd) {
          chunker.drain({ force: false, emit: emitBlockChunk });
        }
        continue;
      }

      if (event.type === "text_end" && chunker && flushAtTextEnd) {
        chunker.drain({ force: true, emit: emitBlockChunk });
        continue;
      }

      if (event.type === "thinking_delta") {
        if (params.resolvedReasoningLevel !== "off") {
          reasoningText += event.delta;
          await params.opts?.onReasoningStream?.({ text: reasoningText, isReasoning: true });
        }
        continue;
      }

      if (event.type === "thinking_end" && params.resolvedReasoningLevel !== "off") {
        await params.opts?.onReasoningEnd?.();
      }
    }

    if (chunker && params.resolvedBlockStreamingBreak !== "text_end" && chunker.hasBuffered()) {
      chunker.drain({ force: true, emit: emitBlockChunk });
    }
  } finally {
    // A stream or hook failure must not release the turn's resources while an
    // already-started block callback is still using them.
    await blockEmitChain;
  }
  if (finalEvent?.type === "error") {
    const message = collectTextContentBlocks(finalEvent.error.content).join("");
    throw new Error(message || finalEvent.error.errorMessage || "BTW failed.");
  }

  const finalMessage = finalEvent?.type === "done" ? finalEvent.message : undefined;
  const hasToolCalls = Boolean(finalMessage?.content.some((block) => isContractToolCallBlock(block)));
  if (finalMessage && !sawTextEvent) {
    answerText = collectTextContentBlocks(finalMessage.content).join("");
  }

  const answer = answerText.trim();
  if (!answer) {
    if (hasToolCalls) {
      throw new Error("BTW side question attempted a tool call without an answer.");
    }
    throw new Error("No BTW response generated.");
  }

  await recordBtwUsage(input, normalizeUsage(finalMessage?.usage));
  params.assertCurrent?.();
  params.opts?.abortSignal?.throwIfAborted();
  assertOperatorModelAllowed(params.operatorAuthority, {
    provider: runtimeModel.provider,
    model: runtimeModel.id,
  });

  // Preserve the complete answer when streaming could not deliver every block.
  if (emittedBlocks > 0 && !blockEmitFailed) {
    return undefined;
  }

  return { text: answer };
}
