import { createHmac, randomBytes } from "node:crypto";
import { resolveClaudeOpusSonnet56ModelIdentity } from "openclaw/plugin-sdk/claude-model-runtime";
import type {
  CliBackendExecuteContext,
  CliBackendPlugin,
  CliBackendPreparedExecution,
} from "openclaw/plugin-sdk/cli-backend";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  CLAUDE_CLI_BACKEND_ID,
  CLAUDE_CLI_COMMAND,
  CLAUDE_CLI_DEFAULT_MODEL_REF,
  CLAUDE_CLI_CLEAR_ENV,
  CLAUDE_CLI_MODEL_ALIASES,
  CLAUDE_CLI_SESSION_ID_FIELDS,
} from "./cli-constants.js";
import {
  classifyClaudeCliErrorCode,
  parseClaudeCliJsonlEvent,
  parseClaudeCliJsonlLifecycleEvent,
  createClaudeCompactionValidator,
} from "./cli-output.js";
import {
  normalizeClaudeBackendConfig,
  resolveClaudeCliAutoCompactEnv,
  resolveClaudeCliExecutionArgs,
  resolveClaudeCliNativeWindow,
  resolveClaudeCliThinkingEnv,
} from "./cli-shared.js";
import { appendClaudeCliToolNamingGuidance } from "./cli-tool-naming.js";

type ClaudeCliAuthCredential =
  | { type: "oauth"; access: string; expires: number }
  | { type: "token"; token: string }
  | { type: "api_key"; key: string }
  | { type: string };

type ClaudeCliPreparedExecution = CliBackendPreparedExecution & {
  isolatedCompletionEnforced?: true;
  secretInput: {
    fd: 3;
    fingerprint: string;
    createData: () => Buffer;
  };
};

const CLAUDE_CLI_CREDENTIAL_FINGERPRINT_KEY = randomBytes(32);
const CLAUDE_CLI_DEFAULT_ARGS = [
  "-p",
  "--output-format",
  "stream-json",
  "--include-partial-messages",
  "--verbose",
  "--setting-sources",
  "user",
  "--allowedTools",
  "mcp__openclaw__*",
  "--disallowedTools",
  "ScheduleWakeup,CronCreate,CronList,Bash(run_in_background:true),Monitor",
] as const;

// Only equivalent bare tools confer general capabilities; Glob and notebook-cell
// edits do not. Bash is foreground-only at launch, so it never grants `process`.
const CLAUDE_NATIVE_TOOL_CAPABILITIES: Readonly<Record<string, string>> = {
  read: "read",
  grep: "read",
  write: "write",
  edit: "edit",
  bash: "exec",
  webfetch: "web_fetch",
  websearch: "web_search",
  askuserquestion: "ask_user",
};

function projectClaudeNativeToolAuthority(nativeTools: readonly string[]): readonly string[] {
  const selected = new Set(nativeTools.map((name) => name.trim().toLowerCase()));
  // Mapping order keeps persisted caps deterministic across native initialization events.
  return [
    ...new Set(
      Object.entries(CLAUDE_NATIVE_TOOL_CAPABILITIES)
        .filter(([name]) => selected.has(name))
        .map(([, capability]) => capability),
    ),
  ];
}

// Orchestration tools whose descendants inherit the parent's tool list, so they confer
// no capability of their own.
const CLAUDE_DELEGATION_NATIVE_TOOLS = ["Agent", "Workflow"] as const;
// Everything an operator may keep on managed turns: orchestration plus Claude Code's
// own file, shell and web tools, each still checked by before_tool_call and exec
// policy; core keeps a tool that confers a capability only while the turn's OpenClaw
// policy allows it. WebSearch runs on Anthropic's servers and confers web_search.
// Scheduling, monitors and background shells stay blocked by the launch args.
// Order is canonical: equivalent selections launch one argv and one cached prefix.
const CLAUDE_MANAGED_NATIVE_TOOLS = [
  ...CLAUDE_DELEGATION_NATIVE_TOOLS,
  "Bash",
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
] as const;
// Used when the operator sets no `default` list; an explicit list (even []) replaces it.
const CLAUDE_DEFAULT_MANAGED_NATIVE_TOOLS: readonly string[] = ["WebSearch"];

/** Claude Code's own loader for tools kept behind its tool search. */
const CLAUDE_TOOL_SEARCH = "ToolSearch";

/** Operator selection under `plugins.entries.anthropic.config.managedNativeTools`. */
function resolveClaudeManagedNativeTools(
  ctx: Parameters<NonNullable<CliBackendPlugin["resolveManagedNativeTools"]>>[0],
): readonly string[] {
  const pluginConfig = ctx.config?.plugins?.entries?.anthropic?.config;
  const configured = isRecord(pluginConfig) ? pluginConfig.managedNativeTools : undefined;
  const selection = isRecord(configured) ? configured : {};
  const agents = isRecord(selection.agents) ? selection.agents : undefined;
  const selected = Object.hasOwn(agents ?? {}, ctx.agentId)
    ? agents?.[ctx.agentId]
    : Object.hasOwn(selection, "default")
      ? selection.default
      : CLAUDE_DEFAULT_MANAGED_NATIVE_TOOLS;
  const kept: readonly string[] =
    selected === "all"
      ? [...CLAUDE_MANAGED_NATIVE_TOOLS]
      : Array.isArray(selected)
        ? CLAUDE_MANAGED_NATIVE_TOOLS.filter((name) => selected.includes(name))
        : [];
  // Deferred OpenClaw tools load only through Claude Code's ToolSearch, which an
  // explicit --tools list otherwise denies, switching tool search off.
  return kept.length > 0 && resolveClaudeDeferredMcpTools(ctx).length > 0
    ? [...kept, CLAUDE_TOOL_SEARCH]
    : kept;
}

/** Operator selection under `plugins.entries.anthropic.config.defaultContextWindow`. */
function resolveClaudeDefaultContextWindow(
  config: OpenClawConfig | undefined,
): "200k" | "1m" | undefined {
  const pluginConfig = config?.plugins?.entries?.anthropic?.config;
  if (!isRecord(pluginConfig) || !Object.hasOwn(pluginConfig, "defaultContextWindow")) {
    return undefined;
  }
  const value = pluginConfig.defaultContextWindow;
  if (value === undefined) {
    return undefined;
  }
  // Fail closed to 200k on an unexpected value so a typo or unknown setting never
  // widens a session back to the 1M window.
  return value === "1m" ? "1m" : "200k";
}

/** Operator token budget cap under `plugins.entries.anthropic.config.contextTokenBudget`. */
function resolveClaudeContextTokenBudget(config: OpenClawConfig | undefined): number | undefined {
  const pluginConfig = config?.plugins?.entries?.anthropic?.config;
  const value = isRecord(pluginConfig) ? pluginConfig.contextTokenBudget : undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  const normalized = Math.floor(value);
  return normalized > 0 ? normalized : undefined;
}

/** Operator selection under `plugins.entries.anthropic.config.deferredTools`. */
function resolveClaudeDeferredMcpTools(
  ctx: Parameters<NonNullable<CliBackendPlugin["resolveDeferredMcpTools"]>>[0],
): readonly string[] {
  const pluginConfig = ctx.config?.plugins?.entries?.anthropic?.config;
  const selection = isRecord(pluginConfig) ? pluginConfig.deferredTools : undefined;
  return Array.isArray(selection)
    ? selection.filter((name): name is string => typeof name === "string" && name.trim() !== "")
    : [];
}

const CLAUDE_CLI_MODEL_ENV = [
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
] as const;

// The program's aliases a subagent may name, each set to its own model by
// `subagentModels`.
const CLAUDE_CLI_SUBAGENT_ALIAS_ENV = {
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
} as const;

function resolveClaudeCliSubagentModelEnv(selection: unknown): Record<string, string> {
  if (!isRecord(selection)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(CLAUDE_CLI_SUBAGENT_ALIAS_ENV).flatMap(([alias, envName]) => {
      const model = selection[alias];
      return typeof model === "string" && model.trim().startsWith("claude-")
        ? [[envName, model.trim()]]
        : [];
    }),
  );
}

/**
 * `plugins.entries.anthropic.config.turnModelOnly`: every model call the program
 * makes on its own (subagents, a subagent's model alias or full id, page
 * summaries, command checks) runs on the turn's model instead of a smaller
 * default, and a refused model is never swapped for another one. Only a full
 * Claude model id is pinned; an alias such as `default` keeps the program's own.
 *
 * `subagentModels` beside it (`{haiku, sonnet}`, full Claude model ids) lets a
 * subagent run on a named smaller model: those aliases then name these models,
 * Claude Code's own small fast utility calls (`ANTHROPIC_SMALL_FAST_MODEL`) use
 * `haiku` (or `sonnet` when only `sonnet` is configured), and a subagent's own
 * model choice stands instead of being forced to the turn's model. A subagent
 * that names no model and every other alias stay on the turn's model.
 */
function resolveClaudeCliTurnModelEnv(
  config: OpenClawConfig | undefined,
  modelId: string,
): Record<string, string> {
  const pluginConfig = config?.plugins?.entries?.anthropic?.config;
  if (
    !isRecord(pluginConfig) ||
    pluginConfig.turnModelOnly !== true ||
    !modelId.trim().startsWith("claude-")
  ) {
    return {};
  }
  const pinned = Object.fromEntries(CLAUDE_CLI_MODEL_ENV.map((name) => [name, modelId]));
  const subagentModels = resolveClaudeCliSubagentModelEnv(pluginConfig.subagentModels);
  if (Object.keys(subagentModels).length > 0) {
    const smallFastModel =
      subagentModels.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? subagentModels.ANTHROPIC_DEFAULT_SONNET_MODEL;
    return {
      ...pinned,
      ...subagentModels,
      ...(smallFastModel ? { ANTHROPIC_SMALL_FAST_MODEL: smallFastModel } : {}),
      CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
    };
  }
  return {
    ...pinned,
    // A subagent's own model choice otherwise outranks the pinned default.
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
    CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
  };
}

function createClaudeCliAuthInput(params: {
  envName: "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR" | "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR";
  value: string;
}): ClaudeCliPreparedExecution | undefined {
  const trimmed = params.value.trim();
  if (!trimmed) {
    return undefined;
  }
  const source = Buffer.from(trimmed, "utf8");
  let destroyed = false;
  return {
    env: { [params.envName]: "3" },
    clearEnv: [...CLAUDE_CLI_CLEAR_ENV],
    secretInput: {
      fd: 3,
      fingerprint: createHmac("sha256", CLAUDE_CLI_CREDENTIAL_FINGERPRINT_KEY)
        .update(source)
        .digest("hex"),
      createData: () => {
        if (destroyed) {
          throw new Error("Claude CLI credential input is no longer available");
        }
        return Buffer.from(source);
      },
    },
    cleanup: async () => {
      destroyed = true;
      source.fill(0);
    },
  };
}

function resolveClaudeCliAuthInput(
  credential: ClaudeCliAuthCredential | undefined,
  isOAuthToken: (value: string) => boolean,
): ClaudeCliPreparedExecution | undefined {
  // Forwarded OAuth here is OpenClaw-managed material (its refresh path is
  // OpenClaw-owned). Native `claude` logins are never forwarded; the current
  // Claude process reads its own config directory. An expired token here is
  // therefore OpenClaw-managed state that must fail loudly.
  if (credential?.type === "oauth" && "access" in credential) {
    const expires = "expires" in credential ? credential.expires : undefined;
    if (typeof expires !== "number" || !Number.isFinite(expires) || expires <= Date.now()) {
      throw new Error(
        "Selected Claude CLI OAuth credential is expired or invalid. Re-authenticate the selected profile and retry. OpenClaw did not start the run.",
      );
    }
    if (typeof credential.access !== "string") {
      return undefined;
    }
    return createClaudeCliAuthInput({
      envName: "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
      value: credential.access,
    });
  }
  if (
    credential?.type === "token" &&
    "token" in credential &&
    typeof credential.token === "string"
  ) {
    return createClaudeCliAuthInput({
      envName: "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
      value: credential.token,
    });
  }
  if (credential?.type === "api_key" && "key" in credential && typeof credential.key === "string") {
    // Claude Code rejects an OAuth token on its API-key descriptor ("Invalid API key").
    // Older imports stored subscription tokens as api_key profiles; send them the way
    // the Anthropic HTTP route already does, by the credential's own shape.
    return createClaudeCliAuthInput({
      envName: isOAuthToken(credential.key)
        ? "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"
        : "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
      value: credential.key,
    });
  }
  return undefined;
}

export function buildAnthropicCliBackend(
  options: {
    ensureDynamicSystemPromptSectionsSupport?: () => Promise<void>;
    supportsDynamicSystemPromptSections?: () => boolean;
  } = {},
): CliBackendPlugin {
  return {
    id: CLAUDE_CLI_BACKEND_ID,
    modelProvider: "anthropic",
    liveTest: {
      defaultModelRef: CLAUDE_CLI_DEFAULT_MODEL_REF,
      defaultImageProbe: true,
      defaultMcpProbe: true,
      docker: {
        npmPackage: "@anthropic-ai/claude-code",
        binaryName: "claude",
      },
    },
    // Current native builds are self-contained; script distributions keep the
    // complete inference implementation in this published package tree.
    runtimeArtifact: {
      kind: "bundled-package-tree",
      packageName: "@anthropic-ai/claude-code",
      entrypoint: "command",
      nativeExecutableNames: ["claude", "claude.exe"],
    },
    bundleMcp: true,
    bundleMcpMode: "claude-config-file",
    nativeToolMode: "selectable",
    hostOwnedTools: ["exec", "process"],
    toolAvailabilityEnforcement: "execution-args",
    transformSystemPrompt: ({ systemPrompt, openClawMcpToolNames }) =>
      appendClaudeCliToolNamingGuidance(systemPrompt, openClawMcpToolNames),
    projectNativeToolAuthority: projectClaudeNativeToolAuthority,
    resolveManagedNativeTools: resolveClaudeManagedNativeTools,
    resolveDeferredMcpTools: resolveClaudeDeferredMcpTools,
    resolveDefaultContextWindow: ({ config }) => resolveClaudeDefaultContextWindow(config),
    resolveContextTokenBudget: ({ config }) => resolveClaudeContextTokenBudget(config),
    capabilityFreeNativeTools: [CLAUDE_TOOL_SEARCH],
    nativeDelegationTools: CLAUDE_DELEGATION_NATIVE_TOOLS,
    nativeToolSearch: CLAUDE_TOOL_SEARCH,
    sideQuestionToolMode: "disabled",
    // Replace Claude Code's coding-agent prompt on isolated one-shot completions
    // so tiny classifiers and side-questions pay only their own system prompt.
    sideQuestionSystemPromptFileArg: "--system-prompt-file",
    ownsNativeCompaction: true,
    manualCompaction: {
      buildPrompt: (customInstructions) => {
        const instructions = customInstructions?.trim();
        return instructions ? `/compact ${instructions}` : "/compact";
      },
      input: "arg",
      // Live turns send OpenClaw's prompt as Claude Code's replacement system prompt;
      // the resumed compaction process must too, or its prefix misses their cache.
      systemPromptFileArg: "--system-prompt-file",
      createJsonlValidator: createClaudeCompactionValidator,
      validateOutput(rawOutput) {
        const validator = createClaudeCompactionValidator();
        for (const line of rawOutput.split("\n")) {
          validator.observeLine(line);
        }
        return validator.finish();
      },
    },
    // Anthropic routes direct anthropic-messages calls on subscription OAuth
    // tokens to metered extra-usage billing (or rejects them without balance);
    // opted-in embedded runs on subscription credentials execute through this
    // backend on plan limits instead.
    subscriptionAuthDispatch: true,
    config: {
      command: CLAUDE_CLI_COMMAND,
      args: [...CLAUDE_CLI_DEFAULT_ARGS],
      resumeArgs: [...CLAUDE_CLI_DEFAULT_ARGS, "--resume", "{sessionId}"],
      forkArg: "--fork-session",
      // Claude Code 2.1.209+ exposes this hidden print-mode flag, and stream-json
      // emits the matching transcript UUID on assistant records.
      resumeAtArg: "--resume-session-at",
      output: "jsonl",
      liveSession: "claude-stdio",
      input: "stdin",
      modelArg: "--model",
      modelAliases: CLAUDE_CLI_MODEL_ALIASES,
      imageArg: "@",
      imagePathScope: "workspace",
      sessionArgs: ["--session-id", "{sessionId}"],
      sessionMode: "always",
      reseedFromRawTranscriptWhenUncompacted: true,
      freshSessionRecovery: "invalidated-only",
      sessionIdFields: [...CLAUDE_CLI_SESSION_ID_FIELDS],
      systemPromptFileArg: "--append-system-prompt-file",
      systemPromptMode: "append",
      systemPromptWhen: "always",
      clearEnv: [...CLAUDE_CLI_CLEAR_ENV],
      serialize: true,
    },
    normalizeConfig: normalizeClaudeBackendConfig,
    // Bare ids keep the CLI default; an explicit 1M selection must override
    // Claude's settings.json 200K limit. The 200K choice is enforced by env below.
    resolveModelId: ({ modelId, contextWindow }) =>
      contextWindow === "1m" ? `${modelId}[1m]` : modelId,
    authEpochMode: "profile-only",
    autoSelectAuthProfile: false,
    prepareExecution: (context) => {
      const credentialContext = context as typeof context & {
        authCredential?: ClaudeCliAuthCredential;
        isolatedCompletionPrompt?: string;
        isolatedCompletionSystemPrompt?: string;
      };
      const prepare = (isOAuthToken: (value: string) => boolean = () => false) => {
        const authInput = resolveClaudeCliAuthInput(credentialContext.authCredential, isOAuthToken);
        const isolatedCompletion = credentialContext.isolatedCompletionPrompt !== undefined;
        const cliExecution =
          !isolatedCompletion && context.executionMode === "agent"
            ? {
                async *execute(executionContext: CliBackendExecuteContext) {
                  const { executeClaudeCli } = await import("./cli.runtime.js");
                  executionContext.assertCurrent?.();
                  yield* executeClaudeCli(executionContext, authInput?.secretInput);
                },
              }
            : undefined;
        const effectiveContextWindow =
          context.contextWindow ?? resolveClaudeDefaultContextWindow(context.config);
        const configuredContextTokenBudget = resolveClaudeContextTokenBudget(context.config);
        let effectiveContextTokenBudget = context.contextTokenBudget;
        if (effectiveContextWindow === "200k") {
          effectiveContextTokenBudget =
            effectiveContextTokenBudget !== undefined
              ? Math.min(effectiveContextTokenBudget, 200_000)
              : 200_000;
        }
        if (configuredContextTokenBudget !== undefined) {
          effectiveContextTokenBudget =
            effectiveContextTokenBudget !== undefined
              ? Math.min(effectiveContextTokenBudget, configuredContextTokenBudget)
              : configuredContextTokenBudget;
        }
        const env = {
          // Claude rebuilds the startup Git snapshot on process resume, rewriting
          // the conversation prefix after workspace edits or commits. OpenClaw
          // supplies workspace instructions; Git state can be read with tools.
          CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
          // `claude -p` stays open after the final reply until every background
          // subagent ends, so the turn never completes in time. Foreground only.
          CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
          ...(isolatedCompletion
            ? {
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
                DISABLE_TELEMETRY: "1",
                DISABLE_ERROR_REPORTING: "1",
              }
            : {}),
          ...(context.toolAvailability
            ? {
                ENABLE_TOOL_SEARCH:
                  context.toolAvailability.discovery?.includes("ToolSearch") ||
                  context.toolAvailability.native.includes("ToolSearch")
                    ? "true"
                    : "false",
              }
            : {}),
          ...resolveClaudeCliAutoCompactEnv(
            resolveClaudeCliNativeWindow(effectiveContextTokenBudget, effectiveContextWindow),
          ),
          ...(effectiveContextWindow === "200k" ? { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" } : {}),
          ...(resolveClaudeOpusSonnet56ModelIdentity({ id: context.modelId })
            ? undefined
            : resolveClaudeCliThinkingEnv(context.thinkingLevel)),
          ...resolveClaudeCliTurnModelEnv(context.config, context.modelId),
          ...authInput?.env,
        };
        return {
          env,
          // The paired side-question argv projection disables settings, memory,
          // hooks, session persistence, and tools before process launch.
          ...(isolatedCompletion ? { isolatedCompletionEnforced: true as const } : {}),
          ...(authInput?.clearEnv ? { clearEnv: authInput.clearEnv } : {}),
          ...(authInput?.secretInput ? { secretInput: authInput.secretInput } : {}),
          ...(authInput?.cleanup ? { cleanup: authInput.cleanup } : {}),
          ...cliExecution,
        };
      };
      const supportProbe = options.ensureDynamicSystemPromptSectionsSupport?.();
      // The setup entry stays light: only API-key profiles need the shared credential classifier.
      const classifier =
        credentialContext.authCredential?.type === "api_key"
          ? import("openclaw/plugin-sdk/provider-stream-shared").then(
              (sdk) => sdk.isAnthropicOAuthApiKey,
            )
          : undefined;
      return supportProbe || classifier
        ? Promise.all([supportProbe, classifier]).then(([, isOAuthToken]) => prepare(isOAuthToken))
        : prepare();
    },
    parseJsonlEvent: parseClaudeCliJsonlEvent,
    classifyErrorCode: classifyClaudeCliErrorCode,
    parseJsonlLifecycleEvent: parseClaudeCliJsonlLifecycleEvent,
    resolveExecutionArgs: (context) =>
      resolveClaudeCliExecutionArgs(context, {
        excludeDynamicSystemPromptSections: options.supportsDynamicSystemPromptSections?.(),
      }),
  };
}
