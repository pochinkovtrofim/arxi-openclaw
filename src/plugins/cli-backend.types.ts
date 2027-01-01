import type { ModelThinkingLevel } from "@openclaw/llm-core/types";
import type { NormalizedUsage } from "../agents/usage.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ContextEngineHostCapability } from "../context-engine/types.js";
import type { CliBackendTurnStatus } from "./cli-backend-turn-status.types.js";

type CliBackendNoOutputWatchdog = {
  noOutputTimeoutRatio?: number;
  minMs?: number;
  maxMs?: number;
};

export type CliBackendConfig = {
  command: string;
  args?: string[];
  output?: "json" | "text" | "jsonl";
  resumeOutput?: "json" | "text" | "jsonl";
  jsonlDialect?: "claude-stream-json" | "gemini-stream-json";
  liveSession?: "claude-stdio";
  input?: "arg" | "stdin";
  maxPromptArgChars?: number;
  env?: Record<string, string>;
  clearEnv?: string[];
  modelArg?: string;
  modelAliases?: Record<string, string>;
  sessionArgs?: string[];
  resumeArgs?: string[];
  forkArg?: string;
  resumeAtArg?: string;
  sessionMode?: "always" | "existing" | "none";
  sessionIdFields?: string[];
  systemPromptArg?: string;
  systemPromptFileArg?: string;
  systemPromptFileConfigArg?: string;
  systemPromptFileConfigKey?: string;
  systemPromptMode?: "append" | "replace";
  systemPromptWhen?: "first" | "always" | "never";
  imageArg?: string;
  imageMode?: "repeat" | "list";
  imagePathScope?: "temp" | "workspace";
  serialize?: boolean;
  reseedFromRawTranscriptWhenUncompacted?: boolean;
  freshSessionRecovery?: "replace-binding" | "invalidated-only";
  reliability?: {
    watchdog?: {
      fresh?: CliBackendNoOutputWatchdog;
      resume?: CliBackendNoOutputWatchdog;
    };
  };
};

export type PluginTextReplacement = {
  from: string | RegExp;
  to: string;
};

export type PluginTextTransforms = {
  input?: PluginTextReplacement[];
  output?: PluginTextReplacement[];
};

export type CliBundleMcpMode =
  | "claude-config-file"
  | "codex-config-overrides"
  | "gemini-system-settings";

export type CliBackendPrepareExecutionContext = {
  config?: OpenClawConfig;
  workspaceDir: string;
  agentDir?: string;
  provider: string;
  modelId: string;
  contextWindow?: string;
  contextTokenBudget?: number;
  thinkingLevel?: CliBackendThinkingLevel;
  authProfileId?: string;
  executionMode?: CliBackendExecutionMode;
  toolAvailability?: CliBackendToolAvailability;
  env?: Readonly<Record<string, string>>;
};

export type CliBackendPreparedExecution = {
  env?: Record<string, string>;
  clearEnv?: string[];
  beforeExecution?: () => Promise<void>;
  cleanup?: () => Promise<void>;
  toolAvailabilityEnforced?: true;
  singleUseSession?: boolean;
  /** @deprecated Use executeV2 to receive host-owned native worktree admission. */
  execute?: CliBackendExecute;
  executeV2?: CliBackendExecuteV2;
};

export type CliBackendThinkingLevel = ModelThinkingLevel | "adaptive";

export type CliBackendExecutionMode = "agent" | "side-question";

export type CliBackendToolAvailability = {
  native: readonly string[];
  discovery?: readonly string[];
  openClaw: readonly string[];
};

export type CliBackendToolPermissionRequest = {
  cwd?: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  toolCallId?: string;
  abortSignal?: AbortSignal;
};

export type CliBackendToolPermissionResult =
  | { behavior: "allow"; updatedInput: Record<string, unknown> }
  | { behavior: "deny"; message: string };

export type CliBackendUserInputOption = {
  label: string;
  description?: string;
};

export type CliBackendUserInputQuestion = {
  id: string;
  header: string;
  question: string;
  multiSelect?: boolean;
  isOther?: boolean;
  options?: readonly CliBackendUserInputOption[] | null;
};

export type CliBackendUserInputRequest = {
  toolName: string;
  questions: readonly CliBackendUserInputQuestion[];
  intro?: string;
  toolCallId?: string;
  abortSignal?: AbortSignal;
};

export type CliBackendUserInputResult =
  | { status: "answered"; answers: Record<string, string[]> }
  | { status: "cancelled"; message: string };

export type CliBackendLiveSessionCloseReason =
  | "idle"
  | "restart"
  | "abort"
  | "mcp-capture-rotation";

export type CliBackendLiveSessionHandle = {
  generation: string;
  fingerprint: string;
  isIdle(): boolean;
  close(reason: CliBackendLiveSessionCloseReason, error?: unknown): void;
  waitForExit(): Promise<void>;
};

export type CliBackendLiveSessionCapability = {
  fingerprint: string;
  /**
   * How long the host wants this process kept between turns. Unset, the backend
   * keeps its own default.
   */
  idleTimeoutMs?: number;
  current(): CliBackendLiveSessionHandle | undefined;
  restart(): Promise<void>;
  register(handle: CliBackendLiveSessionHandle): void;
  /**
   * Keeps the registered process for this turn when only its skill contents changed
   * and its native skills plugin still links the same skill sources: `reload` makes
   * the process rescan them. On true the handle's fingerprint is this turn's; false
   * (not eligible, or `reload` failed) means the process must be restarted.
   */
  reloadSkills(handle: CliBackendLiveSessionHandle, reload: () => Promise<void>): Promise<boolean>;
  /** Rebinds this exact admitted turn to the registered process's stable capture. */
  activate(handle: CliBackendLiveSessionHandle): void;
  /** `cause` names why the process ended, for the next turn's start reason in the trace. */
  remove(handle: CliBackendLiveSessionHandle, cause?: CliBackendLiveSessionEndCause): void;
};

/** Why a reusable execution process ended; a closed list, never content. */
export type CliBackendLiveSessionEndCause =
  | "idle"
  | "restart"
  | "evicted"
  | "background-tasks"
  | "orphaned-input"
  | "aborted"
  | "cancelled"
  | "error"
  | "mcp-capture-rotation"
  | "unspecified";

/** Plugin-owned input sink for the admitted turn; the host revalidates authority at each effect. */
export type CliBackendMessageInjection = {
  isAvailable(): boolean;
  acceptsImages?: boolean;
  queueMessage(
    text: string,
    withCurrent: (submit: () => void) => Promise<void>,
    options?: Pick<CliBackendExecuteContext, "promptOrigin" | "promptContext"> & {
      /** Call once the native process holds the input, before it starts reading it. */
      onSubmitted?: () => void;
      /** Prepared base64 images, in order; passed only when `acceptsImages` is true. */
      images?: readonly CliBackendInputImage[];
      onInputWritten?: () => void;
    },
  ): Promise<void | { cliSessionId: string; externalId: string }>;
};

export type CliBackendInputImage = {
  data: string;
  mimeType: string;
};

export type CliBackendTurnInterrupt = {
  interrupt(reason: "yield" | "source_reply"): Promise<void>;
  /** True while background work of this turn still owes it a result, so nothing may end it early. */
  awaitsBackgroundWork?: () => boolean;
};

export type CliBackendPromptContext = {
  prependContext?: string;
  appendContext?: string;
  forkInputImages?: readonly CliBackendInputImage[];
};

/** @deprecated Register executeV2 and accept CliBackendExecuteContextV2. */
export type CliBackendExecuteContext = {
  command: string;
  argv0?: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  prompt: string;
  images?: readonly CliBackendInputImage[];
  promptContext?: CliBackendPromptContext;
  promptOrigin?: "host";
  modelId: string;
  systemPrompt: string;
  sessionId?: string;
  useResume: boolean;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  timeoutMs: number;
  executionMode?: CliBackendExecutionMode;
  toolAvailability?: CliBackendToolAvailability;
  liveSession?: CliBackendLiveSessionCapability;
  /** Called once the backend process has accepted this turn's request, for timing only. */
  onRequestSent?: () => void;
  /**
   * Called with one closed backend startup or input-acceptance phase, for timing only.
   * Closed stage labels only; never content.
   */
  onStartupStage?: (stage: {
    name:
      | "cli-live-restart-wait"
      | "cli-process-spawn"
      | "cli-process-init"
      | "cli-process-init-hung"
      | "cli-credential-prepare"
      | "cli-input-accepted";
    startedAt: number;
    endedAt: number;
  }) => void;
  /**
   * Tell the host the exact stdout line a yielded record was parsed from, so it
   * can skip serializing and parsing that record again. Call with the exact
   * object yielded unchanged; records without a noted line still work.
   */
  noteRecordLine?: (record: Record<string, unknown>, line: string) => void;
  /** Offers same-turn input for this run; the host drops it when the run closes. */
  registerMessageInjection?: (injection: CliBackendMessageInjection) => void;
  registerTurnInterrupt?: (interrupt: CliBackendTurnInterrupt) => void;
  registerTurnStatus?: (status: CliBackendTurnStatus) => void;
  requestToolPermission: (
    request: CliBackendToolPermissionRequest,
  ) => Promise<CliBackendToolPermissionResult>;
  requestUserInput: (request: CliBackendUserInputRequest) => Promise<CliBackendUserInputResult>;
};

export type CliBackendWorktreeCapability = Readonly<{
  create(request: {
    name: string;
    repository: string;
    signal?: AbortSignal;
  }): Promise<{ path: string }>;
  remove(request: { path: string; signal?: AbortSignal }): Promise<{ removed: boolean }>;
  bindMcpToolCall(request: {
    cwd: string;
    input: Record<string, unknown>;
  }): Promise<Record<string, unknown>>;
}>;

export type CliBackendExecuteContextV2 = CliBackendExecuteContext & {
  worktrees: CliBackendWorktreeCapability;
};

export type CliBackendExecuteV2 = (
  context: CliBackendExecuteContextV2,
) => AsyncIterable<Record<string, unknown>>;

/** @deprecated Register executeV2 and accept CliBackendExecuteContextV2. */
export type CliBackendExecute = (
  context: CliBackendExecuteContext,
) => AsyncIterable<Record<string, unknown>>;

export type CliBackendResolveExecutionArgsContext = Omit<
  CliBackendPrepareExecutionContext,
  "agentDir" | "contextWindow" | "contextTokenBudget" | "env"
> & {
  agentId?: string;
  fastMode?: boolean;
  hostOwnedTools?: readonly string[];
  useResume: boolean;
  controlOperation?: "compact";
  baseArgs: readonly string[];
};

export type CliBackendResolveExecutionArgs = (
  ctx: CliBackendResolveExecutionArgsContext,
) => readonly string[] | null | undefined;

type CliBackendResolveModelIdContext = {
  modelId: string;
  contextWindow?: string;
};

export type CliBackendJsonlUsage = Pick<
  NormalizedUsage,
  "input" | "output" | "cacheRead" | "cacheWrite" | "cacheWrite1h" | "total"
>;

export type CliBackendParsedJsonlEvent =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | {
      kind: "toolStart";
      toolCallId: string;
      name: string;
      args?: Record<string, unknown>;
    }
  | {
      kind: "toolResult";
      toolCallId: string;
      name?: string;
      isError?: boolean;
      result?: unknown;
    }
  | {
      kind: "result";
      text?: string;
      sessionId?: string;
      usage?: CliBackendJsonlUsage;
      errorText?: string;
    }
  | { kind: "sessionId"; sessionId: string };

export type CliBackendParseJsonlEventContext = {
  backendId: string;
  backend: Readonly<CliBackendConfig>;
};

export type CliBackendParseJsonlEvent = (
  line: string,
  ctx: CliBackendParseJsonlEventContext,
) => CliBackendParsedJsonlEvent | readonly CliBackendParsedJsonlEvent[] | null | undefined;

export type CliCompactionMeasurement = {
  trigger?: "auto" | "manual";
  tokensBefore?: number;
  tokensAfter?: number;
};

export type CliBackendParsedJsonlLifecycleEvent =
  | { kind: "compaction"; phase: "start" }
  | ({ kind: "compaction"; phase: "end"; completed: boolean } & CliCompactionMeasurement);

export type CliBackendParseJsonlLifecycleEvent = (
  line: string,
  ctx: CliBackendParseJsonlEventContext,
) =>
  | CliBackendParsedJsonlLifecycleEvent
  | readonly CliBackendParsedJsonlLifecycleEvent[]
  | null
  | undefined;

export type CliBackendAuthEpochMode = "combined" | "profile-only";

export type CliBackendNativeToolMode = "none" | "always-on" | "selectable";

export type CliBackendToolAvailabilityEnforcement = "execution-args" | "prepare-execution";

export type CliBackendSideQuestionToolMode = "disabled";

type CliBackendExactToolAvailabilityVersionPolicy = Readonly<{
  stableMinimum: string;
  prereleaseMinimums?: Readonly<Record<string, string>>;
}>;

export type CliBackendNormalizeConfigContext = {
  config?: OpenClawConfig;
  backendId: string;
  agentId?: string;
};

export type CliBackendRuntimeArtifactPolicy = Readonly<{
  kind: "bundled-package-tree";
  packageName: string;
  entrypoint: "command";
  exactToolAvailabilityVersionPolicy?: CliBackendExactToolAvailabilityVersionPolicy;
  nativeExecutableNames?: readonly string[];
}>;

type CliCompactionValidation =
  | { ok: true; compacted?: boolean; resumeCheckpointId?: string | null; reason?: string }
  | { ok: false; reason: string };

type CliBackendManualCompaction = Readonly<{
  buildPrompt: (customInstructions?: string) => string;
  input: "arg" | "stdin";
  systemPromptFileArg?: string;
  validateOutput: (rawOutput: string) => CliCompactionValidation;
  createJsonlValidator?: () => {
    observeLine: (line: string) => void;
    finish: () => CliCompactionValidation;
  };
}>;

type CliBackendPluginBase = {
  id: string;
  modelProvider?: string;
  config: CliBackendConfig;
  contextEngineHostCapabilities?: readonly ContextEngineHostCapability[];
  subscriptionAuthDispatch?: boolean;
  liveTest?: {
    defaultModelRef?: string;
    defaultImageProbe?: boolean;
    defaultMcpProbe?: boolean;
    docker?: {
      npmPackage?: string;
      binaryName?: string;
    };
  };
  runtimeArtifact?: CliBackendRuntimeArtifactPolicy;
  bundleMcp?: boolean;
  bundleMcpMode?: CliBundleMcpMode;
  normalizeConfig?: (
    config: CliBackendConfig,
    context?: CliBackendNormalizeConfigContext,
  ) => CliBackendConfig;
  transformSystemPrompt?: (ctx: {
    config?: OpenClawConfig;
    workspaceDir?: string;
    provider: string;
    modelId: string;
    modelDisplay: string;
    agentId?: string;
    systemPrompt: string;
    openClawMcpToolNames?: readonly string[];
  }) => string | null | undefined;
  textTransforms?: PluginTextTransforms;
  defaultAuthProfileId?: string;
  authEpochMode?: CliBackendAuthEpochMode;
  autoSelectAuthProfile?: boolean;
  prepareExecution?: (
    ctx: CliBackendPrepareExecutionContext,
  ) =>
    | Promise<CliBackendPreparedExecution | null | undefined>
    | CliBackendPreparedExecution
    | null
    | undefined;
  resolveExecutionArgs?: CliBackendResolveExecutionArgs;
  encodeInput?: (input: { prompt: string; images: readonly CliBackendInputImage[] }) =>
    | {
        stdin: string;
        args: readonly string[];
        output?: CliBackendConfig["output"];
      }
    | undefined;
  validateExecution?: (input: {
    command: string;
    leadingArgv: readonly string[];
    args?: readonly string[];
    cwd: string;
    env: Record<string, string | undefined>;
    abortSignal?: AbortSignal;
  }) => Promise<void>;
  resolveModelId?: (ctx: CliBackendResolveModelIdContext) => string;
  toolAvailabilityEnforcement?: CliBackendToolAvailabilityEnforcement;
  projectNativeToolAuthority?: (nativeTools: readonly string[]) => readonly string[];
  nativeToolSearch?: string;
  resolveManagedNativeTools?: (ctx: {
    config?: OpenClawConfig;
    agentId: string;
  }) => readonly string[];
  /**
   * Operator-selected OpenClaw tool names (exact, or a prefix ending in `*`)
   * that the CLI loads only on demand through its own tool search. The loopback
   * server marks them in `tools/list`; they stay callable, and the grant still
   * decides which tools are listed at all. Unset keeps every tool loaded.
   */
  resolveDeferredMcpTools?: (ctx: {
    config?: OpenClawConfig;
    agentId: string;
  }) => readonly string[];
  /**
   * Optional operator-configured default selectable context-window id (for
   * example `"200k"`) when a session has not explicitly chosen one.
   */
  resolveDefaultContextWindow?: (ctx: {
    config?: OpenClawConfig;
    modelId: string;
  }) => string | undefined;
  /**
   * Optional operator-configured upper bound (in tokens) on the effective
   * context budget for CLI runs (for example `300_000` or `400_000` inside a
   * `1m` window so auto-compaction, reseed sizing, and context budgets stay
   * bounded below the model's hard limit).
   */
  resolveContextTokenBudget?: (ctx: {
    config?: OpenClawConfig;
    modelId: string;
  }) => number | undefined;
  /**
   * Native tools that confer no capability of their own, such as Claude Code's
   * `ToolSearch`, which only loads listed tools. A scheduled run whose cap lists
   * the uncapped surface may call these and no other native tool.
   */
  capabilityFreeNativeTools?: readonly string[];
  /**
   * Native tools that hand work to descendant agents, such as Claude Code's
   * `Agent`. Kept ones are named in the run's delegation guidance.
   */
  nativeDelegationTools?: readonly string[];
  /**
   * Backend-owned JSONL line parser for provider-specific stream formats.
   *
   * Tool events report execution already performed by the backend. OpenClaw
   * renders them but does not treat them as host tool execution or delivery evidence.
   */
  parseJsonlEvent?: CliBackendParseJsonlEvent;
  classifyErrorCode?: (message: string) => string | undefined;
  parseJsonlLifecycleEvent?: CliBackendParseJsonlLifecycleEvent;
  nativeToolMode?: CliBackendNativeToolMode;
  hostOwnedTools?: readonly string[];
  sideQuestionToolMode?: CliBackendSideQuestionToolMode;
  /**
   * System-prompt file flag for `executionMode: "side-question"` when replacing
   * the CLI's default system prompt avoids prepending a coding-agent prompt onto
   * isolated one-shot completions.
   */
  sideQuestionSystemPromptFileArg?: string;
};

type CliBackendNativeCompactionContract =
  | {
      ownsNativeCompaction: true;
      manualCompaction?: CliBackendManualCompaction;
    }
  | {
      ownsNativeCompaction?: boolean;
      manualCompaction?: never;
    };

export type CliBackendPlugin = CliBackendPluginBase & CliBackendNativeCompactionContract;
