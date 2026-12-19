// Lazy per-typedHooks-array dispatch index with pre-sorted buckets and compiled tool matchers.
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isHookContextEligible } from "./hook-context-eligibility.js";
import type { HookRunnerRegistry } from "./hook-registry.types.js";
import type { PluginHookName, PluginHookRegistration } from "./hook-types.js";
import { normalizePluginToolMatcher } from "./tool-hook-matcher.js";

type ToolHookIndex = {
  byToolName: Map<string, readonly PluginHookRegistration[]>;
  wildcard: readonly PluginHookRegistration[];
};

type HookDispatchIndex = {
  length: number;
  byHookName: Map<PluginHookName, readonly PluginHookRegistration[]>;
  toolIndexes: Map<PluginHookName, ToolHookIndex>;
};

const EMPTY_HOOKS: readonly PluginHookRegistration[] = Object.freeze([]);
const dispatchIndexCache = new WeakMap<readonly PluginHookRegistration[], HookDispatchIndex>();

function buildHookDispatchIndex(typedHooks: readonly PluginHookRegistration[]): HookDispatchIndex {
  const mutableBuckets = new Map<PluginHookName, PluginHookRegistration[]>();
  for (const hook of typedHooks) {
    let bucket = mutableBuckets.get(hook.hookName);
    if (!bucket) {
      bucket = [];
      mutableBuckets.set(hook.hookName, bucket);
    }
    bucket.push(hook);
  }

  const byHookName = new Map<PluginHookName, readonly PluginHookRegistration[]>();
  for (const [hookName, bucket] of mutableBuckets) {
    if (bucket.length > 1) {
      bucket.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    }
    byHookName.set(hookName, bucket);
  }

  return {
    length: typedHooks.length,
    byHookName,
    toolIndexes: new Map(),
  };
}

function getHookDispatchIndex(typedHooks: readonly PluginHookRegistration[]): HookDispatchIndex {
  const cached = dispatchIndexCache.get(typedHooks);
  if (cached && cached.length === typedHooks.length) {
    return cached;
  }
  const built = buildHookDispatchIndex(typedHooks);
  dispatchIndexCache.set(typedHooks, built);
  return built;
}

function mergeSortedIndexLists(
  bucket: readonly PluginHookRegistration[],
  leftIndices: readonly number[],
  rightIndices: readonly number[],
): readonly PluginHookRegistration[] {
  const merged: PluginHookRegistration[] = [];
  let left = 0;
  let right = 0;
  while (left < leftIndices.length && right < rightIndices.length) {
    const leftIndex = leftIndices[left]!;
    const rightIndex = rightIndices[right]!;
    if (leftIndex < rightIndex) {
      merged.push(bucket[leftIndex]!);
      left += 1;
    } else {
      merged.push(bucket[rightIndex]!);
      right += 1;
    }
  }
  while (left < leftIndices.length) {
    merged.push(bucket[leftIndices[left]!]!);
    left += 1;
  }
  while (right < rightIndices.length) {
    merged.push(bucket[rightIndices[right]!]!);
    right += 1;
  }
  return merged;
}

function getToolHookIndex(
  index: HookDispatchIndex,
  hookName: PluginHookName,
  bucket: readonly PluginHookRegistration[],
): ToolHookIndex {
  const cached = index.toolIndexes.get(hookName);
  if (cached) {
    return cached;
  }

  const wildcardIndices: number[] = [];
  const toolIndices = new Map<string, number[]>();
  for (let i = 0; i < bucket.length; i += 1) {
    const hook = bucket[i]!;
    const normalizedMatcher = normalizePluginToolMatcher(hook.matcher);
    if (normalizedMatcher === undefined) {
      wildcardIndices.push(i);
      continue;
    }
    for (const toolName of normalizedMatcher) {
      let indices = toolIndices.get(toolName);
      if (!indices) {
        indices = [];
        toolIndices.set(toolName, indices);
      }
      indices.push(i);
    }
  }

  const wildcard: readonly PluginHookRegistration[] =
    wildcardIndices.length === 0 ? EMPTY_HOOKS : wildcardIndices.map((i) => bucket[i]!);
  const byToolName = new Map<string, readonly PluginHookRegistration[]>();
  for (const [toolName, indices] of toolIndices) {
    byToolName.set(
      toolName,
      wildcardIndices.length === 0
        ? indices.map((i) => bucket[i]!)
        : mergeSortedIndexLists(bucket, indices, wildcardIndices),
    );
  }

  const compiled: ToolHookIndex = { byToolName, wildcard };
  index.toolIndexes.set(hookName, compiled);
  return compiled;
}

/** Get pre-sorted hooks for a specific hook name from the lazy WeakMap dispatch index. */
export function getIndexedHooksForName<K extends PluginHookName>(
  registry: HookRunnerRegistry,
  hookName: K,
  ctx?: unknown,
  toolName?: string,
): readonly PluginHookRegistration<K>[] {
  const index = getHookDispatchIndex(registry.typedHooks);
  const bucket = index.byHookName.get(hookName);
  if (!bucket || bucket.length === 0) {
    return EMPTY_HOOKS as readonly PluginHookRegistration<K>[];
  }

  let matched = bucket;
  if (toolName !== undefined) {
    const toolIndex = getToolHookIndex(index, hookName, bucket);
    matched =
      toolIndex.byToolName.get(normalizeLowercaseStringOrEmpty(toolName)) ?? toolIndex.wildcard;
    if (matched.length === 0) {
      return EMPTY_HOOKS as readonly PluginHookRegistration<K>[];
    }
  }

  if (ctx === undefined) {
    return matched as readonly PluginHookRegistration<K>[];
  }
  return matched.filter((hook) => isHookContextEligible(hook, ctx)) as PluginHookRegistration<K>[];
}

/** Check whether any eligible hooks exist for a hook name without scanning unrelated hooks. */
export function hasIndexedHooks(
  registry: HookRunnerRegistry,
  hookName: PluginHookName,
  ctx?: unknown,
): boolean {
  const bucket = getHookDispatchIndex(registry.typedHooks).byHookName.get(hookName);
  if (!bucket || bucket.length === 0) {
    return false;
  }
  if (ctx === undefined) {
    return true;
  }
  return bucket.some((hook) => isHookContextEligible(hook, ctx));
}

/** Count registered hooks for a hook name in O(1) time with zero allocations. */
export function getIndexedHookCount(
  registry: HookRunnerRegistry,
  hookName: PluginHookName,
): number {
  return getHookDispatchIndex(registry.typedHooks).byHookName.get(hookName)?.length ?? 0;
}

/** Check whether any eligible tool-authorized before_prompt_build hooks are registered. */
export function hasIndexedAuthorizedPromptBuildHooks(
  registry: HookRunnerRegistry,
  ctx?: unknown,
): boolean {
  const bucket = getHookDispatchIndex(registry.typedHooks).byHookName.get("before_prompt_build");
  if (!bucket || bucket.length === 0) {
    return false;
  }
  return bucket.some(
    (hook) =>
      hook.requiresToolAuthority === true &&
      (ctx === undefined || isHookContextEligible(hook, ctx)),
  );
}
