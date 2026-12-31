import type { NativeHookRelayEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import type { CodexAppServerBindingStore } from "./session-binding.js";
import type { CodexAppServerClientFactory } from "./shared-client.js";

export type CodexRunAttemptOptions = {
  bindingStore: CodexAppServerBindingStore;
  runtime?: PluginRuntime;
  pluginConfig?: unknown;
  runtimeModelId?: string;
  startupTimeoutFloorMs?: number;
  /** Wall-clock ms when the harness began loading the app-server runtime for this attempt. */
  runtimeLoadStartedAt?: number;
  nativeHookRelay?: {
    enabled?: boolean;
    events?: readonly NativeHookRelayEvent[];
    ttlMs?: number;
    gatewayTimeoutMs?: number;
    hookTimeoutSec?: number;
  };
  clientFactory?: CodexAppServerClientFactory;
};

export type CodexRunAttemptInput = {
  params: CodexRunAttemptParams;
  options: CodexRunAttemptOptions;
};
