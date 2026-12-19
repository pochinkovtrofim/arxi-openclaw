import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getIndexedHookCount,
  getIndexedHooksForName,
  hasIndexedAuthorizedPromptBuildHooks,
  hasIndexedHooks,
} from "./hook-dispatch-index.js";
import { createLiveHookRegistryFacade } from "./hook-runner-global-state.js";
import { initializeGlobalHookRunner, resetGlobalHookRunner } from "./hook-runner-global.js";
import { createHookRunner } from "./hooks.js";
import { addTestHook, createMockPluginRegistry } from "./hooks.test-helpers.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "./runtime.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";
import { normalizePluginToolMatcher, pluginToolMatcherCoversTool } from "./tool-hook-matcher.js";

afterEach(() => {
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
});

describe("hook-dispatch-index", () => {
  it("sorts hooks by descending priority and preserves registration order for equal priorities", () => {
    const order: string[] = [];
    const registry = createMockPluginRegistry([
      {
        hookName: "before_message_write",
        pluginId: "p-default-1",
        handler: () => {
          order.push("default-1");
          return undefined;
        },
      },
      {
        hookName: "before_message_write",
        pluginId: "p-high-1",
        priority: 10,
        handler: () => {
          order.push("high-1");
          return undefined;
        },
      },
      {
        hookName: "before_message_write",
        pluginId: "p-low",
        priority: -5,
        handler: () => {
          order.push("low");
          return undefined;
        },
      },
      {
        hookName: "before_message_write",
        pluginId: "p-high-2",
        priority: 10,
        handler: () => {
          order.push("high-2");
          return undefined;
        },
      },
      {
        hookName: "before_message_write",
        pluginId: "p-default-2",
        priority: 0,
        handler: () => {
          order.push("default-2");
          return undefined;
        },
      },
      {
        hookName: "message_received",
        pluginId: "unrelated",
        priority: 99,
        handler: vi.fn(),
      },
    ]);

    const hooks = getIndexedHooksForName(registry, "before_message_write");
    expect(hooks.map((hook) => hook.pluginId)).toEqual([
      "p-high-1",
      "p-high-2",
      "p-default-1",
      "p-default-2",
      "p-low",
    ]);
    // Steady-state calls return the exact same pre-sorted bucket reference (zero allocations).
    expect(getIndexedHooksForName(registry, "before_message_write")).toBe(hooks);

    const runner = createHookRunner(registry);
    runner.runBeforeMessageWrite(
      { message: { role: "user", content: "hello", timestamp: 1 } },
      { agentId: "a", sessionKey: "s" },
    );
    expect(order).toEqual(["high-1", "high-2", "default-1", "default-2", "low"]);
  });

  it("merges explicit tool matchers and wildcards in exact priority and registration order", async () => {
    const calls: string[] = [];
    const registry = createMockPluginRegistry([
      {
        hookName: "before_tool_call",
        pluginId: "exec-10-a",
        priority: 10,
        matcher: ["exec"],
        handler: () => {
          calls.push("exec-10-a");
        },
      },
      {
        hookName: "before_tool_call",
        pluginId: "wild-20",
        priority: 20,
        handler: () => {
          calls.push("wild-20");
        },
      },
      {
        hookName: "before_tool_call",
        pluginId: "wild-10",
        priority: 10,
        handler: () => {
          calls.push("wild-10");
        },
      },
      {
        hookName: "before_tool_call",
        pluginId: "exec-10-b",
        priority: 10,
        matcher: ["exec", "read"],
        handler: () => {
          calls.push("exec-10-b");
        },
      },
      {
        hookName: "before_tool_call",
        pluginId: "dispatch-5",
        priority: 5,
        matcher: ["tool_call"],
        handler: () => {
          calls.push("dispatch-5");
        },
      },
    ]);

    const execHooks = getIndexedHooksForName(registry, "before_tool_call", undefined, "EXEC");
    expect(execHooks.map((hook) => hook.pluginId)).toEqual([
      "wild-20",
      "exec-10-a",
      "wild-10",
      "exec-10-b",
    ]);
    // Repeated lookups hit the pre-compiled bucket with zero allocations.
    expect(getIndexedHooksForName(registry, "before_tool_call", undefined, "exec")).toBe(execHooks);

    const unmatchedHooks = getIndexedHooksForName(
      registry,
      "before_tool_call",
      undefined,
      "web_search",
    );
    expect(unmatchedHooks.map((hook) => hook.pluginId)).toEqual(["wild-20", "wild-10"]);
    expect(getIndexedHooksForName(registry, "before_tool_call", undefined, "other_tool")).toBe(
      unmatchedHooks,
    );

    const dispatchActionHooks = getIndexedHooksForName(
      registry,
      "before_tool_call",
      undefined,
      "dispatch_action",
    );
    expect(dispatchActionHooks.map((hook) => hook.pluginId)).toEqual([
      "wild-20",
      "wild-10",
      "dispatch-5",
    ]);

    const runner = createHookRunner(registry);
    await runner.runBeforeToolCall({ toolName: "exec", params: {} }, { toolName: "exec" });
    expect(calls).toEqual(["wild-20", "exec-10-a", "wild-10", "exec-10-b"]);
  });

  it("caches normalized tool matchers in pluginToolMatcherCoversTool without re-reading elements", () => {
    let elementReads = 0;
    const matcher: string[] = [];
    Object.defineProperty(matcher, 0, {
      enumerable: true,
      configurable: true,
      get() {
        elementReads += 1;
        return " EXEC ";
      },
    });
    matcher.length = 1;

    expect(pluginToolMatcherCoversTool(matcher, "exec")).toBe(true);
    expect(elementReads).toBe(1);

    // Subsequent calls hit the WeakMap Set cache without re-normalizing or re-reading the array.
    expect(pluginToolMatcherCoversTool(matcher, "EXEC")).toBe(true);
    expect(pluginToolMatcherCoversTool(matcher, "read")).toBe(false);
    expect(elementReads).toBe(1);

    // Normalized matchers returned by normalizePluginToolMatcher are pre-cached as well.
    const normalized = normalizePluginToolMatcher(["read", "write"]);
    expect(pluginToolMatcherCoversTool(normalized, "read")).toBe(true);
    expect(pluginToolMatcherCoversTool(normalized, "exec")).toBe(false);

    // In-place length mutation invalidates the matcher cache.
    matcher.push("read");
    expect(pluginToolMatcherCoversTool(matcher, "read")).toBe(true);
    expect(elementReads).toBe(2);
  });

  it("preserves tool matcher validation errors on invalid matchers", async () => {
    const registry = createMockPluginRegistry([
      {
        hookName: "before_tool_call",
        pluginId: "bad-matcher",
        matcher: ["*"] as unknown as [string, ...string[]],
        handler: vi.fn(),
      },
      {
        hookName: "message_received",
        pluginId: "ok-plugin",
        handler: vi.fn(),
      },
    ]);

    // Unrelated hooks do not trigger tool matcher compilation.
    expect(hasIndexedHooks(registry, "message_received")).toBe(true);
    expect(getIndexedHookCount(registry, "before_tool_call")).toBe(1);

    // Tool-filtered dispatch still throws the exact validation error.
    expect(() => getIndexedHooksForName(registry, "before_tool_call", undefined, "exec")).toThrow(
      "tool hook matcher wildcard entries are not supported",
    );
    const runner = createHookRunner(registry);
    await expect(
      runner.runBeforeToolCall({ toolName: "exec", params: {} }, { toolName: "exec" }),
    ).rejects.toThrow("tool hook matcher wildcard entries are not supported");
  });

  it("invalidates the index on in-place typedHooks.push() and typedHooks.length = 0", () => {
    const registry = createMockPluginRegistry([
      {
        hookName: "before_tool_call",
        pluginId: "initial",
        priority: 1,
        matcher: ["read"],
        handler: vi.fn(),
      },
    ]);

    expect(hasIndexedHooks(registry, "before_tool_call")).toBe(true);
    expect(hasIndexedHooks(registry, "after_tool_call")).toBe(false);
    expect(getIndexedHookCount(registry, "before_tool_call")).toBe(1);
    expect(
      getIndexedHooksForName(registry, "before_tool_call", undefined, "read").map(
        (hook) => hook.pluginId,
      ),
    ).toEqual(["initial"]);

    addTestHook({
      registry,
      pluginId: "added-higher",
      hookName: "before_tool_call",
      priority: 50,
      matcher: ["read"],
      handler: vi.fn(),
    });
    addTestHook({
      registry,
      pluginId: "added-after",
      hookName: "after_tool_call",
      handler: vi.fn(),
    });

    expect(getIndexedHookCount(registry, "before_tool_call")).toBe(2);
    expect(hasIndexedHooks(registry, "after_tool_call")).toBe(true);
    expect(
      getIndexedHooksForName(registry, "before_tool_call", undefined, "read").map(
        (hook) => hook.pluginId,
      ),
    ).toEqual(["added-higher", "initial"]);

    registry.typedHooks.length = 0;

    expect(hasIndexedHooks(registry, "before_tool_call")).toBe(false);
    expect(hasIndexedHooks(registry, "after_tool_call")).toBe(false);
    expect(getIndexedHookCount(registry, "before_tool_call")).toBe(0);
    expect(getIndexedHooksForName(registry, "before_tool_call", undefined, "read")).toEqual([]);
  });

  it("applies context eligibility only to the matching hook bucket and serves authorized prompt build queries", () => {
    const registry = createMockPluginRegistry([
      {
        hookName: "before_prompt_build",
        pluginId: "plain-prompt",
        handler: vi.fn(),
      },
      {
        hookName: "before_prompt_build",
        pluginId: "auth-prompt",
        requiresToolAuthority: true,
        handler: vi.fn(),
      },
      {
        hookName: "before_agent_reply",
        pluginId: "trigger-user",
        eligibleTriggers: ["user"],
        handler: vi.fn(),
      },
    ]);

    expect(hasIndexedAuthorizedPromptBuildHooks(registry)).toBe(true);
    expect(hasIndexedHooks(registry, "before_agent_reply", { trigger: "user" })).toBe(true);
    expect(hasIndexedHooks(registry, "before_agent_reply", { trigger: "cron" })).toBe(false);
    expect(getIndexedHooksForName(registry, "before_agent_reply", { trigger: "cron" })).toEqual([]);
    expect(
      getIndexedHooksForName(registry, "before_agent_reply", { trigger: "user" }).map(
        (hook) => hook.pluginId,
      ),
    ).toEqual(["trigger-user"]);
  });

  it("memoizes overlaid registries in createLiveHookRegistryFacade and invalidates when base or request registries change", async () => {
    const root = createMockPluginRegistry([
      {
        hookName: "before_tool_call",
        pluginId: "root-plugin",
        matcher: ["read"],
        handler: vi.fn(),
      },
    ]);
    const requestA = createMockPluginRegistry([
      {
        hookName: "before_tool_call",
        pluginId: "request-a",
        matcher: ["exec"],
        handler: vi.fn(),
      },
    ]);
    const requestB = createMockPluginRegistry([
      {
        hookName: "before_tool_call",
        pluginId: "request-b",
        matcher: ["write"],
        handler: vi.fn(),
      },
    ]);

    setActivePluginRegistry(root);
    initializeGlobalHookRunner(root);
    const facade = createLiveHookRegistryFacade();

    // Single-registry state returns stable typedHooks and hits the cached dispatch index.
    const rootTypedHooks1 = facade.typedHooks;
    const rootTypedHooks2 = facade.typedHooks;
    expect(rootTypedHooks1).toBe(rootTypedHooks2);
    const rootBucket1 = getIndexedHooksForName(facade, "before_tool_call", undefined, "read");
    const rootBucket2 = getIndexedHooksForName(facade, "before_tool_call", undefined, "read");
    expect(rootBucket1).toBe(rootBucket2);

    // Overlaid-registry state memoizes the overlay and keeps typedHooks + dispatch index stable.
    await withPluginRuntimeRegistryScope(requestA, async () => {
      const overlayTypedHooks1 = facade.typedHooks;
      const overlayTypedHooks2 = facade.typedHooks;
      expect(overlayTypedHooks1).toBe(overlayTypedHooks2);

      const execBucket1 = getIndexedHooksForName(facade, "before_tool_call", undefined, "exec");
      const execBucket2 = getIndexedHooksForName(facade, "before_tool_call", undefined, "exec");
      expect(execBucket1).toBe(execBucket2);
      expect(execBucket1.map((hook) => hook.pluginId)).toEqual(["request-a"]);

      // Mutating base registry in place invalidates the memoized overlay.
      addTestHook({
        registry: root,
        pluginId: "root-added",
        hookName: "before_tool_call",
        matcher: ["exec"],
        handler: vi.fn(),
      });
      const overlayAfterRootMutation = facade.typedHooks;
      expect(overlayAfterRootMutation).not.toBe(overlayTypedHooks1);
      expect(
        getIndexedHooksForName(facade, "before_tool_call", undefined, "exec").map(
          (hook) => hook.pluginId,
        ),
      ).toEqual(["root-added", "request-a"]);

      // Mutating request registry in place invalidates the memoized overlay.
      addTestHook({
        registry: requestA,
        pluginId: "request-a-added",
        hookName: "before_tool_call",
        matcher: ["exec"],
        priority: 5,
        handler: vi.fn(),
      });
      const overlayAfterRequestMutation = facade.typedHooks;
      expect(overlayAfterRequestMutation).not.toBe(overlayAfterRootMutation);
      expect(
        getIndexedHooksForName(facade, "before_tool_call", undefined, "exec").map(
          (hook) => hook.pluginId,
        ),
      ).toEqual(["request-a-added", "root-added", "request-a"]);
    });

    // Switching to a different request registry returns a distinct overlay.
    await withPluginRuntimeRegistryScope(requestB, async () => {
      expect(
        getIndexedHooksForName(facade, "before_tool_call", undefined, "write").map(
          (hook) => hook.pluginId,
        ),
      ).toEqual(["request-b"]);
      expect(
        getIndexedHooksForName(facade, "before_tool_call", undefined, "exec").map(
          (hook) => hook.pluginId,
        ),
      ).toEqual(["root-added"]);
    });
  });
});
