import { performance } from "node:perf_hooks";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { describe, expect, it } from "vitest";
import { isHookContextEligible } from "./hook-context-eligibility.js";
import {
  getIndexedHookCount,
  getIndexedHooksForName,
  hasIndexedHooks,
} from "./hook-dispatch-index.js";
import type { HookRunnerRegistry } from "./hook-registry.types.js";
import type { PluginHookName, PluginHookRegistration } from "./hook-types.js";
import { createHookRunner } from "./hooks.js";
import { createMockPluginRegistry } from "./hooks.test-helpers.js";
import { normalizePluginToolMatcher } from "./tool-hook-matcher.js";

const MIXED_HOOK_NAMES: readonly PluginHookName[] = [
  "before_model_resolve",
  "agent_turn_prepare",
  "before_prompt_build",
  "before_agent_reply",
  "model_call_started",
  "model_call_ended",
  "llm_input",
  "llm_output",
  "before_agent_finalize",
  "agent_end",
  "before_compaction",
  "after_compaction",
  "before_reset",
  "message_received",
  "message_sending",
  "message_sent",
  "before_tool_call",
  "after_tool_call",
  "tool_result_transform",
  "tool_result_persist",
  "before_message_write",
  "session_start",
  "session_end",
];

const TOOL_NAMES = ["exec", "read", "write", "edit", "web_search", "apply_patch"] as const;

/** Baseline pre-index lookup: full linear scan, repeated matcher normalization, and re-sort. */
function baselineGetHooksForName<K extends PluginHookName>(
  registry: HookRunnerRegistry,
  hookName: K,
  ctx?: unknown,
  toolName?: string,
): PluginHookRegistration<K>[] {
  return (registry.typedHooks as PluginHookRegistration<K>[])
    .filter((hook) => hook.hookName === hookName && isHookContextEligible(hook, ctx))
    .filter((hook) => {
      if (toolName === undefined) {
        return true;
      }
      const normalized = normalizePluginToolMatcher(hook.matcher);
      return (
        normalized === undefined || normalized.includes(normalizeLowercaseStringOrEmpty(toolName))
      );
    })
    .toSorted((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}

function baselineHasHooks(registry: HookRunnerRegistry, hookName: PluginHookName): boolean {
  return registry.typedHooks.some((hook) => hook.hookName === hookName);
}

function baselineGetHookCount(registry: HookRunnerRegistry, hookName: PluginHookName): number {
  return registry.typedHooks.filter((hook) => hook.hookName === hookName).length;
}

function createMixedRegistry(totalHooks: number) {
  const hooks: Parameters<typeof createMockPluginRegistry>[0] = [];
  for (let i = 0; i < totalHooks; i += 1) {
    const hookName = MIXED_HOOK_NAMES[i % MIXED_HOOK_NAMES.length]!;
    const isToolHook =
      hookName === "before_tool_call" ||
      hookName === "after_tool_call" ||
      hookName === "tool_result_transform";
    const matcher =
      isToolHook && i % 4 !== 0
        ? ([TOOL_NAMES[i % TOOL_NAMES.length]!] as [string, ...string[]])
        : undefined;
    hooks.push({
      hookName,
      pluginId: `plugin-${i}`,
      priority: (i * 7) % 31,
      ...(matcher ? { matcher } : {}),
      ...(hookName === "before_prompt_build" && i % 3 === 0 ? { requiresToolAuthority: true } : {}),
      handler: () => undefined,
    });
  }
  return createMockPluginRegistry(hooks);
}

function measureMs(iterations: number, fn: () => void): number {
  const start = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    fn();
  }
  return performance.now() - start;
}

describe("hook-dispatch-index benchmark", () => {
  it("achieves at least 5x speedup over linear scan across 150+ mixed registrations with zero steady-state allocations", async () => {
    const registry = createMixedRegistry(180);
    const runner = createHookRunner(registry);

    // Warm up JIT and populate lazy indexes.
    for (let i = 0; i < 200; i += 1) {
      baselineGetHooksForName(registry, "before_tool_call", undefined, "exec");
      getIndexedHooksForName(registry, "before_tool_call", undefined, "exec");
      baselineHasHooks(registry, "before_message_write");
      hasIndexedHooks(registry, "before_message_write");
      baselineGetHookCount(registry, "before_prompt_build");
      getIndexedHookCount(registry, "before_prompt_build");
    }

    // Verify exact parity before benchmarking.
    expect(getIndexedHooksForName(registry, "before_tool_call", undefined, "exec")).toEqual(
      baselineGetHooksForName(registry, "before_tool_call", undefined, "exec"),
    );
    expect(getIndexedHooksForName(registry, "before_message_write")).toEqual(
      baselineGetHooksForName(registry, "before_message_write"),
    );
    expect(getIndexedHooksForName(registry, "before_prompt_build")).toEqual(
      baselineGetHooksForName(registry, "before_prompt_build"),
    );

    // Verify zero intermediate array allocations via reference stability on steady-state lookups.
    const toolBucketA = getIndexedHooksForName(registry, "before_tool_call", undefined, "exec");
    const toolBucketB = getIndexedHooksForName(registry, "before_tool_call", undefined, "exec");
    expect(toolBucketA).toBe(toolBucketB);

    const syncBucketA = getIndexedHooksForName(registry, "before_message_write");
    const syncBucketB = getIndexedHooksForName(registry, "before_message_write");
    expect(syncBucketA).toBe(syncBucketB);

    const promptBucketA = getIndexedHooksForName(registry, "before_prompt_build");
    const promptBucketB = getIndexedHooksForName(registry, "before_prompt_build");
    expect(promptBucketA).toBe(promptBucketB);

    const iterations = 5_000;
    const baselineMs = measureMs(iterations, () => {
      baselineGetHooksForName(registry, "before_tool_call", undefined, "exec");
      baselineHasHooks(registry, "before_message_write");
      baselineGetHookCount(registry, "before_prompt_build");
      baselineGetHooksForName(registry, "before_message_write");
      baselineGetHooksForName(registry, "before_prompt_build");
    });

    const indexedMs = measureMs(iterations, () => {
      getIndexedHooksForName(registry, "before_tool_call", undefined, "exec");
      hasIndexedHooks(registry, "before_message_write");
      getIndexedHookCount(registry, "before_prompt_build");
      getIndexedHooksForName(registry, "before_message_write");
      getIndexedHooksForName(registry, "before_prompt_build");
    });

    const speedup = baselineMs / Math.max(indexedMs, 0.001);
    expect(speedup).toBeGreaterThanOrEqual(5);

    // Also exercise end-to-end tool-hook, sync-message, and prompt-build dispatch through HookRunner.
    const syncMsg = { role: "user", content: "hello", timestamp: 1 } as const;
    await runner.runBeforeToolCall({ toolName: "exec", params: {} }, { toolName: "exec" });
    runner.runBeforeMessageWrite({ message: syncMsg }, { agentId: "bench", sessionKey: "s" });
    await runner.runBeforePromptBuild({ prompt: "hi", messages: [] }, { agentId: "bench" });
  });

  it("stays O(1) as unrelated hook registrations grow from 100 to 2000", () => {
    const buildRegistryWithUnrelated = (unrelatedCount: number) => {
      const hooks: Parameters<typeof createMockPluginRegistry>[0] = [
        {
          hookName: "before_tool_call",
          pluginId: "target-exec",
          priority: 10,
          matcher: ["exec"],
          handler: () => undefined,
        },
        {
          hookName: "before_message_write",
          pluginId: "target-sync",
          priority: 5,
          handler: () => undefined,
        },
      ];
      for (let i = 0; i < unrelatedCount; i += 1) {
        hooks.push({
          hookName: "message_received",
          pluginId: `unrelated-${i}`,
          priority: i % 10,
          handler: () => undefined,
        });
      }
      return createMockPluginRegistry(hooks);
    };

    const smallRegistry = buildRegistryWithUnrelated(100);
    const largeRegistry = buildRegistryWithUnrelated(2_000);

    // Warm up both indexes.
    for (let i = 0; i < 500; i += 1) {
      getIndexedHooksForName(smallRegistry, "before_tool_call", undefined, "exec");
      getIndexedHooksForName(largeRegistry, "before_tool_call", undefined, "exec");
      hasIndexedHooks(smallRegistry, "before_message_write");
      hasIndexedHooks(largeRegistry, "before_message_write");
      getIndexedHookCount(smallRegistry, "before_message_write");
      getIndexedHookCount(largeRegistry, "before_message_write");
    }

    const iterations = 20_000;
    const smallMs = measureMs(iterations, () => {
      getIndexedHooksForName(smallRegistry, "before_tool_call", undefined, "exec");
      hasIndexedHooks(smallRegistry, "before_message_write");
      getIndexedHookCount(smallRegistry, "before_message_write");
    });
    const largeMs = measureMs(iterations, () => {
      getIndexedHooksForName(largeRegistry, "before_tool_call", undefined, "exec");
      hasIndexedHooks(largeRegistry, "before_message_write");
      getIndexedHookCount(largeRegistry, "before_message_write");
    });

    // A 20x increase in unrelated hooks must not cause linear slowdown.
    // Guard against sub-millisecond timer noise with a small floor.
    const ratio = largeMs / Math.max(smallMs, 0.5);
    expect(ratio).toBeLessThan(3);
  });
});
