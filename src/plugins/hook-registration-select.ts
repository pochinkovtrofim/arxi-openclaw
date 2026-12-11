import { getIndexedHooksForName } from "./hook-dispatch-index.js";
import type { HookRunnerRegistry } from "./hook-registry.types.js";
import type { PluginHookName, PluginHookRegistration } from "./hook-types.js";
import { createPluginToolMatcherScope, type PluginToolMatcherScope } from "./tool-hook-matcher.js";

/** Get hooks for a specific hook name, sorted by priority (higher first). */
export function getHooksForName<K extends PluginHookName>(
  registry: HookRunnerRegistry,
  hookName: K,
  ctx?: unknown,
  toolName?: string,
): readonly PluginHookRegistration<K>[] {
  return getIndexedHooksForName(registry, hookName, ctx, toolName);
}

export function getToolHookMatcherScope(
  registry: HookRunnerRegistry,
  hookName: "before_tool_call" | "after_tool_call",
): PluginToolMatcherScope | undefined {
  return createPluginToolMatcherScope(
    getHooksForName(registry, hookName).map((registration) => registration.matcher),
  );
}

export function getHooksForNameAndPlugin<K extends PluginHookName>(
  registry: HookRunnerRegistry,
  hookName: K,
  pluginId: string,
): PluginHookRegistration<K>[] {
  return getHooksForName(registry, hookName).filter((hook) => hook.pluginId === pluginId);
}
