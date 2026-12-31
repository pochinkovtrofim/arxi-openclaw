/**
 * Resolves provider/model prompt-cache retention behavior.
 */
import {
  isOpenAIResponsesApi,
  resolveOpenAIPromptCacheKeySupport,
  type AnthropicCacheKeepWarm,
} from "@openclaw/ai/transports";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { parseDurationMs } from "../../cli/parse-duration.js";
import { resolveAnthropicCacheRetentionFamily } from "../../llm/providers/stream-wrappers/anthropic-family-cache-semantics.js";
import type { OpenAICompletionsCompat } from "../../llm/types.js";

export type CacheRetention = "none" | "short" | "long";

/** Anthropic prompt-cache lifetimes for the "short" (5m) and "long" (1h) retentions. */
export const PROMPT_CACHE_TTL_MS = { short: 5 * 60_000, long: 60 * 60_000 } as const;

export function resolveExplicitCachedContent(extraParams: Record<string, unknown> | undefined) {
  const raw =
    typeof extraParams?.cachedContent === "string"
      ? extraParams.cachedContent
      : typeof extraParams?.cached_content === "string"
        ? extraParams.cached_content
        : undefined;
  return raw?.trim() || undefined;
}

/** Keep-warm for a chat turn on a one-hour Anthropic cache, when configured. */
export function resolveCacheKeepWarm(params: {
  keepWarmFor?: boolean | string;
  trigger?: string;
  modelApi?: string;
  retention?: CacheRetention;
  key: string;
}): AnthropicCacheKeepWarm | undefined {
  if (
    typeof params.keepWarmFor !== "string" ||
    !params.keepWarmFor ||
    params.trigger !== "user" ||
    params.modelApi !== "anthropic-messages" ||
    params.retention !== "long"
  ) {
    return undefined;
  }
  try {
    return {
      key: params.key,
      maxIdleMs: parseDurationMs(params.keepWarmFor, { defaultUnit: "h" }),
    };
  } catch {
    return undefined;
  }
}

/**
 * Anthropic runs whose cache nothing reads after an hour write the five-minute
 * cache: their own calls follow each other within minutes. That covers a
 * detached run (such as a skill review), whose session nothing resumes, and a
 * scheduled run in a background session that touched no cache within the last
 * hour. A session that did run within the hour keeps the configured one-hour
 * cache, and so does a conversation, where the person may answer the run's
 * message. `lastCacheTouchAt` is undefined when the session's touches are unknown.
 */
export function resolveRunCacheRetention(params: {
  retention?: CacheRetention;
  trigger?: string;
  modelApi?: string;
  conversation: boolean;
  detached: boolean;
  lastCacheTouchAt?: number | null;
  now: number;
}): CacheRetention | undefined {
  if (params.retention !== "long" || params.modelApi !== "anthropic-messages") {
    return params.retention;
  }
  if (params.detached) {
    return "short";
  }
  if (params.trigger !== "cron" || params.conversation || params.lastCacheTouchAt === undefined) {
    return params.retention;
  }
  return params.lastCacheTouchAt !== null &&
    params.now - params.lastCacheTouchAt < PROMPT_CACHE_TTL_MS.long
    ? "long"
    : "short";
}

/**
 * History checkpoints of a scheduled Anthropic run whose context holds no
 * earlier message serve only the run's own calls, which follow within minutes:
 * a fresh-context session (`cron.freshContextSessions`) clears them before its
 * next run, so they take the five-minute cache while the tool and system
 * checkpoints keep one hour for that run. The first run of a new persistent
 * session pays one history rewrite at its next run. A conversation keeps one
 * hour: the person may answer the run's message.
 */
export function resolveRunMessageCacheRetention(params: {
  retention?: CacheRetention;
  trigger?: string;
  modelApi?: string;
  conversation: boolean;
  earlierMessagesInContext: boolean;
}): "short" | undefined {
  return params.retention === "long" &&
    params.trigger === "cron" &&
    params.modelApi === "anthropic-messages" &&
    !params.conversation &&
    !params.earlierMessagesInContext
    ? "short"
    : undefined;
}

export function parseCacheRetention(value: unknown): CacheRetention | undefined {
  return value === "none" || value === "short" || value === "long" ? value : undefined;
}

export function resolvePromptCacheInputs(extraParams: Record<string, unknown> | undefined) {
  const retention = parseCacheRetention(extraParams?.cacheRetention);
  const promptCacheTtl = extraParams?.promptCacheTtl;
  const streamPromptCacheTtl =
    promptCacheTtl === "30m" || promptCacheTtl === "12h" ? promptCacheTtl : undefined;
  return {
    retention,
    promptCacheTtl,
    streamPromptCacheTtl,
    allowsProfileDefault:
      (extraParams?.cacheRetention === undefined || retention !== undefined) &&
      (promptCacheTtl === undefined || streamPromptCacheTtl !== undefined),
  } as const;
}

export function isGooglePromptCacheEligible(params: {
  modelApi?: string;
  modelId?: string;
}): boolean {
  if (params.modelApi !== "google-generative-ai") {
    return false;
  }
  const normalizedModelId = normalizeLowercaseStringOrEmpty(params.modelId);
  return normalizedModelId.startsWith("gemini-2.5") || normalizedModelId.startsWith("gemini-3");
}

export function resolveCacheRetention(
  extraParams: Record<string, unknown> | undefined,
  provider: string,
  modelApi?: string,
  modelId?: string,
  compat?: Pick<OpenAICompletionsCompat, "supportsPromptCacheKey" | "cacheControlFormat">,
  baseUrl?: string,
): CacheRetention | undefined {
  const hasExplicitCacheConfig =
    extraParams?.cacheRetention !== undefined || extraParams?.cacheControlTtl !== undefined;
  const family = resolveAnthropicCacheRetentionFamily({
    provider,
    modelApi,
    modelId,
    hasExplicitCacheConfig,
  });
  const openAIEligible =
    (isOpenAIResponsesApi(modelApi) || modelApi === "openai-completions") &&
    resolveOpenAIPromptCacheKeySupport({ provider, api: modelApi, baseUrl, compat });
  const googleEligible = isGooglePromptCacheEligible({ modelApi, modelId });
  const compatEligible =
    compat?.supportsPromptCacheKey === true || compat?.cacheControlFormat === "anthropic";

  const bedrockEligible = modelApi === "bedrock-converse-stream";
  if (!family && !googleEligible && !openAIEligible && !compatEligible && !bedrockEligible) {
    return undefined;
  }

  const retention = parseCacheRetention(extraParams?.cacheRetention);
  if (retention) {
    return retention;
  }

  const legacy = extraParams?.cacheControlTtl;
  if (legacy === "5m" && (family || googleEligible)) {
    return "short";
  }
  if (legacy === "1h" && (family || googleEligible)) {
    return "long";
  }

  return family === "anthropic-direct" ? "short" : undefined;
}
