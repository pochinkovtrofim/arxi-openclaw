// Internal state and live registry view for the global hook runner.
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { GlobalHookRunnerRegistry } from "./hook-registry.types.js";
import type { HookRunner } from "./hooks.js";
import { isPluginRegistryRetired } from "./registry-lifecycle.js";
import type {
  PluginRegistry,
  PluginTrustedToolPolicyRegistryRegistration,
} from "./registry-types.js";
import { getActivePluginRegistry } from "./runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "./runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "./runtime/generation-state.js";

type TrustedPolicyHookRunnerRegistry = GlobalHookRunnerRegistry & {
  trustedToolPolicies?: PluginTrustedToolPolicyRegistryRegistration[];
};

type HookRunnerGlobalState = {
  hookRunner: HookRunner | null;
  registry: TrustedPolicyHookRunnerRegistry | null;
};

const hookRunnerGlobalStateKey = Symbol.for("openclaw.plugins.hook-runner-global-state");

// Lifecycle resets mutate this shared slot in place, including across source/built copies.
export const hookRunnerGlobalState = resolveGlobalSingleton<HookRunnerGlobalState>(
  hookRunnerGlobalStateKey,
  () => ({
    hookRunner: null,
    registry: null,
  }),
  (state) => {
    state.registry = null;
  },
  "plugin-registry",
);

function resolveRootHookRegistry(
  state: HookRunnerGlobalState,
): TrustedPolicyHookRunnerRegistry | null {
  const activeRegistry = getActivePluginRegistry();
  const initializedRegistry =
    state.registry && !isPluginRegistryRetired(state.registry as PluginRegistry)
      ? state.registry
      : null;
  if (!initializedRegistry || initializedRegistry === activeRegistry) {
    return activeRegistry ?? initializedRegistry;
  }
  // SDK consumers can initialize an isolated hook registry while a process root
  // exists. Preserve both sources, with the explicit initialization on top.
  return overlayHookRegistries(activeRegistry, initializedRegistry);
}

type OverlayCacheEntry = {
  baseHooksRef: TrustedPolicyHookRunnerRegistry["hooks"];
  baseHooksLength: number;
  baseTypedHooksRef: TrustedPolicyHookRunnerRegistry["typedHooks"];
  baseTypedHooksLength: number;
  basePluginsRef: TrustedPolicyHookRunnerRegistry["plugins"];
  basePluginsLength: number;
  baseTrustedPoliciesRef: TrustedPolicyHookRunnerRegistry["trustedToolPolicies"];
  baseTrustedPoliciesLength: number;
  overlayHooksRef: TrustedPolicyHookRunnerRegistry["hooks"];
  overlayHooksLength: number;
  overlayTypedHooksRef: TrustedPolicyHookRunnerRegistry["typedHooks"];
  overlayTypedHooksLength: number;
  overlayPluginsRef: TrustedPolicyHookRunnerRegistry["plugins"];
  overlayPluginsLength: number;
  overlayTrustedPoliciesRef: TrustedPolicyHookRunnerRegistry["trustedToolPolicies"];
  overlayTrustedPoliciesLength: number;
  result: TrustedPolicyHookRunnerRegistry;
};

const overlayRegistryCache = new WeakMap<
  TrustedPolicyHookRunnerRegistry,
  WeakMap<TrustedPolicyHookRunnerRegistry, OverlayCacheEntry>
>();

const EMPTY_HOOKS: TrustedPolicyHookRunnerRegistry["hooks"] = [];
const EMPTY_TYPED_HOOKS: TrustedPolicyHookRunnerRegistry["typedHooks"] = [];
const EMPTY_PLUGINS: TrustedPolicyHookRunnerRegistry["plugins"] = [];
const EMPTY_TRUSTED_TOOL_POLICIES: NonNullable<
  TrustedPolicyHookRunnerRegistry["trustedToolPolicies"]
> = [];

function isOverlayCacheEntryFresh(
  entry: OverlayCacheEntry,
  baseRegistry: TrustedPolicyHookRunnerRegistry,
  overlayRegistry: TrustedPolicyHookRunnerRegistry,
): boolean {
  return (
    entry.baseHooksRef === baseRegistry.hooks &&
    entry.baseHooksLength === baseRegistry.hooks.length &&
    entry.baseTypedHooksRef === baseRegistry.typedHooks &&
    entry.baseTypedHooksLength === baseRegistry.typedHooks.length &&
    entry.basePluginsRef === baseRegistry.plugins &&
    entry.basePluginsLength === baseRegistry.plugins.length &&
    entry.baseTrustedPoliciesRef === baseRegistry.trustedToolPolicies &&
    entry.baseTrustedPoliciesLength === (baseRegistry.trustedToolPolicies?.length ?? 0) &&
    entry.overlayHooksRef === overlayRegistry.hooks &&
    entry.overlayHooksLength === overlayRegistry.hooks.length &&
    entry.overlayTypedHooksRef === overlayRegistry.typedHooks &&
    entry.overlayTypedHooksLength === overlayRegistry.typedHooks.length &&
    entry.overlayPluginsRef === overlayRegistry.plugins &&
    entry.overlayPluginsLength === overlayRegistry.plugins.length &&
    entry.overlayTrustedPoliciesRef === overlayRegistry.trustedToolPolicies &&
    entry.overlayTrustedPoliciesLength === (overlayRegistry.trustedToolPolicies?.length ?? 0)
  );
}

function overlayHookRegistries(
  baseRegistry: TrustedPolicyHookRunnerRegistry | null,
  overlayRegistry: TrustedPolicyHookRunnerRegistry | null,
): TrustedPolicyHookRunnerRegistry | null {
  if (!overlayRegistry || overlayRegistry === baseRegistry) {
    return baseRegistry;
  }
  if (!baseRegistry) {
    return overlayRegistry;
  }

  let byOverlay = overlayRegistryCache.get(baseRegistry);
  const cached = byOverlay?.get(overlayRegistry);
  if (cached && isOverlayCacheEntryFresh(cached, baseRegistry, overlayRegistry)) {
    return cached.result;
  }

  // Each higher-precedence source overlays only the contributions it carries. A
  // partial or failed source must not hide unrelated fail-closed hooks or policy.
  const overlayPluginIds = new Set(overlayRegistry.plugins.map((plugin) => plugin.id));
  const overlayLegacyHookEvents = new Map<string, Set<string>>();
  for (const hook of overlayRegistry.hooks) {
    if (!Array.isArray(hook.events)) {
      continue;
    }
    const events = overlayLegacyHookEvents.get(hook.pluginId) ?? new Set<string>();
    for (const event of hook.events) {
      events.add(event);
    }
    overlayLegacyHookEvents.set(hook.pluginId, events);
  }
  const overlayTypedHooks = new Set(
    overlayRegistry.typedHooks.map((hook) => `${hook.pluginId}\0${hook.hookName}`),
  );
  const overlayTrustedPolicies = new Set(
    (overlayRegistry.trustedToolPolicies ?? []).map(
      (entry) => `${entry.pluginId}\0${entry.policy.id}`,
    ),
  );
  const trustedToolPolicies = [
    ...(baseRegistry.trustedToolPolicies ?? []).filter(
      (entry) => !overlayTrustedPolicies.has(`${entry.pluginId}\0${entry.policy.id}`),
    ),
    ...(overlayRegistry.trustedToolPolicies ?? []),
  ].toSorted((left, right) => {
    const leftRank = left.origin === "bundled" ? 0 : 1;
    const rightRank = right.origin === "bundled" ? 0 : 1;
    return leftRank - rightRank;
  });
  const result: TrustedPolicyHookRunnerRegistry = {
    hooks: [
      ...baseRegistry.hooks.flatMap((hook) => {
        const overlayEvents = overlayLegacyHookEvents.get(hook.pluginId);
        if (!overlayEvents || !Array.isArray(hook.events)) {
          return hook;
        }
        const events = hook.events.filter((event) => !overlayEvents.has(event));
        return events.length === 0 ? [] : [{ ...hook, events }];
      }),
      ...overlayRegistry.hooks,
    ],
    typedHooks: [
      ...baseRegistry.typedHooks.filter(
        (hook) => !overlayTypedHooks.has(`${hook.pluginId}\0${hook.hookName}`),
      ),
      ...overlayRegistry.typedHooks,
    ],
    plugins: [
      ...baseRegistry.plugins.filter((plugin) => !overlayPluginIds.has(plugin.id)),
      ...overlayRegistry.plugins,
    ],
    trustedToolPolicies,
  };

  if (!byOverlay) {
    byOverlay = new WeakMap();
    overlayRegistryCache.set(baseRegistry, byOverlay);
  }
  byOverlay.set(overlayRegistry, {
    baseHooksRef: baseRegistry.hooks,
    baseHooksLength: baseRegistry.hooks.length,
    baseTypedHooksRef: baseRegistry.typedHooks,
    baseTypedHooksLength: baseRegistry.typedHooks.length,
    basePluginsRef: baseRegistry.plugins,
    basePluginsLength: baseRegistry.plugins.length,
    baseTrustedPoliciesRef: baseRegistry.trustedToolPolicies,
    baseTrustedPoliciesLength: baseRegistry.trustedToolPolicies?.length ?? 0,
    overlayHooksRef: overlayRegistry.hooks,
    overlayHooksLength: overlayRegistry.hooks.length,
    overlayTypedHooksRef: overlayRegistry.typedHooks,
    overlayTypedHooksLength: overlayRegistry.typedHooks.length,
    overlayPluginsRef: overlayRegistry.plugins,
    overlayPluginsLength: overlayRegistry.plugins.length,
    overlayTrustedPoliciesRef: overlayRegistry.trustedToolPolicies,
    overlayTrustedPoliciesLength: overlayRegistry.trustedToolPolicies?.length ?? 0,
    result,
  });
  return result;
}

function resolveHookRegistry(state: HookRunnerGlobalState): TrustedPolicyHookRunnerRegistry | null {
  const generationRegistry = getPluginRuntimeGenerationRegistry();
  if (generationRegistry && !isPluginRegistryRetired(generationRegistry)) {
    return generationRegistry;
  }
  const requestRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry ?? null;
  return overlayHookRegistries(
    resolveRootHookRegistry(state),
    requestRegistry && !isPluginRegistryRetired(requestRegistry) ? requestRegistry : null,
  );
}

export function createLiveHookRegistryFacade(): TrustedPolicyHookRunnerRegistry {
  // The runner object stays stable while these getters select the current request
  // handle or process root on every dispatch.
  return {
    get hooks() {
      return resolveHookRegistry(hookRunnerGlobalState)?.hooks ?? EMPTY_HOOKS;
    },
    get typedHooks() {
      return resolveHookRegistry(hookRunnerGlobalState)?.typedHooks ?? EMPTY_TYPED_HOOKS;
    },
    get plugins() {
      return resolveHookRegistry(hookRunnerGlobalState)?.plugins ?? EMPTY_PLUGINS;
    },
    get trustedToolPolicies() {
      return (
        resolveHookRegistry(hookRunnerGlobalState)?.trustedToolPolicies ??
        EMPTY_TRUSTED_TOOL_POLICIES
      );
    },
  };
}

/** Get the registry view that backs global hook dispatch. */
export function getGlobalHookRunnerRegistry(): TrustedPolicyHookRunnerRegistry | null {
  return resolveHookRegistry(hookRunnerGlobalState) ? createLiveHookRegistryFacade() : null;
}
