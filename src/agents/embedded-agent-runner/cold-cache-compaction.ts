import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveModelExtraParamSources } from "../model-extra-params.js";
import { PROMPT_CACHE_TTL_MS, resolveCacheRetention } from "./prompt-cache-retention.js";

const DEFAULT_COLD_CACHE_COMPACTION_TOKENS = 150_000;
// A memory flush and compaction take up to about 90 s; the early run starts this long before
// the cache expires, so it rarely precedes a turn that would have found the cache warm.
const COLD_CACHE_AHEAD_LEAD_MS = 3 * 60_000;

/**
 * Once a session's prompt cache has expired, its next request rewrites the whole history
 * at the cache-write rate. Compacting first makes that rewrite the summary instead.
 * For the 1 h retention, `aheadMs` is the idle time at which background maintenance does
 * that compaction instead, just before the cache expires, so a returning person never waits
 * for it. The 5 min cache gets no early run.
 */
export function resolveColdCacheCompaction(params: {
  cfg?: OpenClawConfig;
  provider: string;
  modelId: string;
  agentId?: string;
}): { minTokens: number; ttlMs: number; aheadMs?: number } | undefined {
  const { cfg, provider, modelId, agentId } = params;
  const minTokens =
    cfg?.agents?.defaults?.compaction?.coldCacheTokens ?? DEFAULT_COLD_CACHE_COMPACTION_TOKENS;
  if (minTokens <= 0) {
    return undefined;
  }
  const sources = resolveModelExtraParamSources({ config: cfg, provider, modelId, agentId });
  const retention = resolveCacheRetention(
    Object.assign(
      {},
      sources.defaultParams,
      sources.modelParams,
      sources.agentModelParams,
      sources.agentParams,
    ),
    provider,
    undefined,
    modelId,
  );
  if (retention !== "short" && retention !== "long") {
    return undefined;
  }
  const ttlMs = PROMPT_CACHE_TTL_MS[retention];
  return {
    minTokens,
    ttlMs,
    ...(retention === "long" ? { aheadMs: ttlMs - COLD_CACHE_AHEAD_LEAD_MS } : {}),
  };
}
/** A persistent scheduled session can stop paying to rewrite an expired, long prefix. */
export function shouldCompactColdCache(
  policy: ReturnType<typeof resolveColdCacheCompaction>,
  contextTokens: number,
  messages: readonly { role: string; timestamp?: number }[],
  now = Date.now(),
) {
  if (!policy || contextTokens < policy.minTokens) {
    return false;
  }
  const last = messages.findLast((message) => message.role === "assistant");
  return typeof last?.timestamp === "number" && now - last.timestamp >= policy.ttlMs;
}
