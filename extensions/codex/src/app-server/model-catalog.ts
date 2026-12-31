import {
  embeddedAgentLog,
  type AgentHarnessModelCatalogParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { ModelCatalogEntry } from "openclaw/plugin-sdk/agent-runtime";
import { measurePrepStage } from "openclaw/plugin-sdk/diagnostic-runtime";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import {
  resolveOpenAICodexAuthIdentity,
  type AuthProfileStore,
} from "openclaw/plugin-sdk/provider-auth";
import type { ProviderCatalogOutcome } from "openclaw/plugin-sdk/provider-catalog-shared";
import { resolveCodexChatgptUserId } from "openclaw/plugin-sdk/provider-oauth-runtime";
import { rememberCodexAccessProgramCatalog } from "./access-program.js";
import {
  resolveCodexAppServerAuthProfileId,
  resolveCodexAppServerAuthProfileStore,
} from "./auth-profile.js";
import {
  isCodexAppServerIndeterminateRequestCancellationError,
  type CodexAppServerClient,
} from "./client.js";
import { readCodexPluginConfig } from "./config-parsing.js";
import { resolveCodexAppServerRuntimeOptions } from "./config-runtime.js";
import { ownsCodexAppServerProcess, readCodexAppServerConfigOptions } from "./launch-args.js";
import { buildCodexRuntimeModelParams } from "./model-runtime.js";
import {
  CODEX_MODEL_CACHE_TTL_MS,
  DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS,
  listAllCodexAppServerModels,
  startCodexModelListing,
  type CodexModelListing,
  type CodexAppServerModel,
} from "./models.js";
import { probeCodexNativeAuth } from "./native-auth.js";
import {
  isJsonObject,
  type CodexConfigReadResponse,
  type CodexGetAccountResponse,
} from "./protocol.js";
import { withCodexAppServerJsonClient, type CodexAppServerScopedRequest } from "./request.js";
import { isCodexResponsesOAuthCredential } from "./responses-oauth.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import {
  captureSharedCodexAppServerCatalogLifetime,
  retireSharedCodexAppServerClientIfCurrent,
} from "./shared-client.js";

type ModelInputType = NonNullable<ModelCatalogEntry["input"]>[number];
const INPUT_TYPES: ReadonlySet<string> = new Set(["text", "image", "audio", "video", "document"]);

function isModelInputType(value: string): value is ModelInputType {
  return INPUT_TYPES.has(value);
}

function resolveSharedCatalogProfileId(
  store: AuthProfileStore | undefined,
  accountId: string | undefined,
  userId: string | undefined,
): string | undefined {
  if (!store || !accountId) {
    return undefined;
  }
  let match: string | undefined;
  for (const [profileId, credential] of Object.entries(store.profiles)) {
    if (credential.provider !== "openai" || credential.type === "api_key") {
      continue;
    }
    const identity = resolveOpenAICodexAuthIdentity(
      credential.type === "oauth" ? credential : { access: credential.token ?? "" },
    );
    const access = credential.type === "oauth" ? credential.access : (credential.token ?? "");
    if (identity.accountId === accountId && resolveCodexChatgptUserId(access) === userId) {
      if (match) {
        return undefined;
      }
      match = profileId;
    }
  }
  return match;
}

type CatalogScope = "account" | "pinned" | "unknown";

async function readCatalogScope(
  request: CodexAppServerScopedRequest,
  localArgs?: readonly string[],
): Promise<CatalogScope> {
  try {
    const response = await request<CodexConfigReadResponse>({
      method: "config/read",
      requestParams: { includeLayers: false, cwd: "." },
    });
    if (isJsonObject(response?.config)) {
      return typeof response.config.model_catalog_json === "string" ? "pinned" : "account";
    }
  } catch (error) {
    if (!(error instanceof CodexAppServerRpcError && error.method === "config/read")) {
      throw error;
    }
  }
  const pinned =
    localArgs &&
    readCodexAppServerConfigOptions(localArgs).some(
      ({ name, value }) =>
        (name === "-c" || name === "--config") && /^\s*model_catalog_json\s*=/u.test(value ?? ""),
    );
  return pinned ? "pinned" : "unknown";
}

function codexAppServerModelsToCatalogEntries(
  models: readonly CodexAppServerModel[],
  runtime: string,
  scope: CatalogScope,
  authProfileId: string | undefined,
  accountKey: string | null | undefined,
): ModelCatalogEntry[] {
  return models.map((model, providerOrder) => {
    const input = model.inputModalities.filter(isModelInputType);
    const runtimeParams = buildCodexRuntimeModelParams(model.id, model.model);
    return {
      provider: "openai",
      id: model.id,
      name: model.displayName ?? model.id,
      providerOrder,
      nativeRuntime: runtime,
      ...(scope === "account" &&
        authProfileId && {
          [Symbol.for("openclaw.internal.native-catalog-profile.v1")]: authProfileId,
        }),
      ...(scope === "account" &&
        accountKey !== undefined && {
          [Symbol.for("openclaw.internal.native-catalog-account.v1")]: accountKey,
        }),
      reasoning: model.supportedReasoningEfforts.length > 0,
      ...(input.length > 0 ? { input } : {}),
      ...(runtimeParams ? { params: runtimeParams } : {}),
      compat: {
        ...(scope === "pinned" &&
          model.serviceTiers && { supportedServiceTiers: model.serviceTiers }),
        supportsReasoningEffort: model.supportedReasoningEfforts.length > 0,
        supportedReasoningEfforts: model.supportedReasoningEfforts,
      },
    };
  });
}

export function createCodexAppServerModelCatalog(runtime: string) {
  type Discovery = CodexModelListing & {
    models: CodexAppServerModel[];
    scope: CatalogScope;
    chatgptAccountId?: string;
    chatgptUserId?: string;
    client: CodexAppServerClient;
    account: string;
    isCurrent: () => boolean;
    accountType?: "apiKey" | "chatgpt";
  };
  const catalogScopes = new WeakMap<
    CodexAppServerClient,
    Pick<Discovery, "account" | "isCurrent" | "scope">
  >();
  type Observation = {
    pluginConfig: unknown;
    authProfileId?: string;
    discovery?: Discovery;
    models?: ReadonlySet<string>;
    accountType?: "apiKey" | "chatgpt";
    authMode?: string;
    isCurrent?: () => boolean;
  };
  const scopes = new WeakMap<AgentHarnessModelCatalogParams["config"], Map<string, Observation>>();
  const scopeKey = (params: AgentHarnessModelCatalogParams) =>
    JSON.stringify([params.agentId, params.agentDir, params.workspaceDir]);
  const refreshes = new WeakMap<Map<string, Observation>, Set<string>>();
  // Scopes listed under any config: a new config object drops every observation of the last one.
  const listedScopes = new Set<string>();
  let disposed = false;
  return {
    dispose() {
      disposed = true;
    },
    read(
      params: AgentHarnessModelCatalogParams & { provider: string; modelId: string },
      pluginConfig: unknown,
    ) {
      const observation = scopes.get(params.config)?.get(scopeKey(params));
      return !disposed &&
        params.provider === "openai" &&
        observation !== undefined &&
        observation.pluginConfig === pluginConfig &&
        observation.models?.has(params.modelId) &&
        observation.accountType &&
        observation.isCurrent?.()
        ? {
            accountType: observation.accountType,
            ...(observation.authMode ? { authMode: observation.authMode } : {}),
          }
        : undefined;
    },
    async load(
      params: AgentHarnessModelCatalogParams,
      pluginConfig: unknown,
    ): Promise<{ entries: ModelCatalogEntry[]; outcomes?: ProviderCatalogOutcome[] }> {
      if (disposed) {
        return { entries: [] };
      }
      let observations = scopes.get(params.config);
      if (!observations) {
        observations = new Map();
        scopes.set(params.config, observations);
      }
      const key = scopeKey(params);
      const previous = observations.get(key);
      const observation: Observation = { pluginConfig };
      observations.set(key, observation);
      const configured = readCodexPluginConfig(pluginConfig);
      const discovery = configured.discovery;
      if (discovery?.enabled === false) {
        return { entries: [] };
      }
      const options = resolveCodexAppServerRuntimeOptions({ pluginConfig: configured });
      const ownsLocalProcess = ownsCodexAppServerProcess(options.start);
      const authProfileStore =
        options.start.homeScope === "agent"
          ? await resolveCodexAppServerAuthProfileStore({
              agentDir: params.agentDir,
              config: params.config,
            })
          : undefined;
      const authProfileId = authProfileStore
        ? resolveCodexAppServerAuthProfileId({ store: authProfileStore, config: params.config })
        : undefined;
      observation.authProfileId = authProfileId;
      const reusable =
        previous &&
        previous.pluginConfig === pluginConfig &&
        previous.authProfileId === authProfileId
          ? previous.discovery
          : undefined;
      if (isCodexResponsesOAuthCredential(authProfileStore?.profiles[authProfileId ?? ""])) {
        return { entries: [] };
      }
      const usesNativeHome = ownsLocalProcess && options.start.homeScope === "user";
      const native = usesNativeHome
        ? await probeCodexNativeAuth({ pluginConfig: configured })
        : undefined;
      if ((usesNativeHome && !native) || disposed || observations.get(key) !== observation) {
        return { entries: [] };
      }
      const { start } = options;
      const timeoutMs = discovery?.timeoutMs ?? DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS;
      let staleServed = false;
      const discover = (allowStale: boolean): Promise<Discovery> =>
        withCodexAppServerJsonClient(
          {
            startOptions: start,
            pluginConfig: configured,
            config: params.config,
            agentDir: params.agentDir,
            timeoutMs,
            ...(authProfileStore ? { authProfileStore, authProfileId } : {}),
            ...(ownsLocalProcess && start.homeScope === "agent" && !authProfileId
              ? { authRequirement: "environment-api-key" as const }
              : {}),
          },
          async (request, client): Promise<Discovery> => {
            const readSnapshot = async (): Promise<Discovery> => {
              // Codex serializes this read after login's delayed account/updated.
              // Drain startup before pinning the account revision for discovery.
              const startupIsCurrent = captureSharedCodexAppServerCatalogLifetime(client);
              let current = await request<CodexGetAccountResponse>({
                method: "account/read",
                requestParams: { refreshToken: false },
              });
              if (!startupIsCurrent()) {
                current = await request<CodexGetAccountResponse>({
                  method: "account/read",
                  requestParams: { refreshToken: false },
                });
              }
              // Codex refetches an uncached /models on every model/list and remembers no failure,
              // so an unreachable endpoint costs its full timeout per call. Reuse an earlier
              // discovery only on the same client and account revision, for the account Codex
              // reports now: an app-server not owned here can switch accounts without notifying.
              const account = JSON.stringify(current);
              if (
                reusable?.client === client &&
                reusable.account === account &&
                reusable.isCurrent()
              ) {
                if (performance.now() - reusable.listedAt < CODEX_MODEL_CACHE_TTL_MS) {
                  return await measurePrepStage("codex-list-reused", async () => reusable);
                }
                // A turn waited 0.7-2.4 s on the expired catalog's network refetch. Serve the
                // same client's and account's last list now and refetch it off the turn.
                if (allowStale) {
                  staleServed = true;
                  return await measurePrepStage("codex-list-reused-stale", async () => reusable);
                }
              }
              // The turn's trace names why the last list was refused, so the cause can be fixed.
              const refused = !previous
                ? listedScopes.has(key)
                  ? "config"
                  : "first"
                : !previous.discovery
                  ? "unsettled"
                  : previous.pluginConfig !== pluginConfig
                    ? "plugin-config"
                    : !reusable
                      ? "profile"
                      : reusable.client !== client
                        ? "client"
                        : reusable.account !== account
                          ? "account"
                          : reusable.isCurrent()
                            ? "expired"
                            : "revision";
              const isCurrent = captureSharedCodexAppServerCatalogLifetime(client);
              const retained = catalogScopes.get(client);
              const scope =
                retained?.account === account && retained.isCurrent()
                  ? retained.scope
                  : await readCatalogScope(request, ownsLocalProcess ? start.args : undefined);
              const listing = startCodexModelListing();
              const { listed, settled } = await measurePrepStage(
                `codex-list-${refused}`,
                async () => ({
                  listed: await listAllCodexAppServerModels({
                    request,
                    limit: 100,
                    includeHidden: true,
                  }),
                  settled: await request<CodexGetAccountResponse>({
                    method: "account/read",
                    requestParams: { refreshToken: false },
                  }),
                }),
              );
              listedScopes.add(key);
              const observedType = settled.account?.type;
              const accountType = settled.requiresOpenaiAuth
                ? observedType === "apiKey" || observedType === "chatgpt"
                  ? observedType
                  : undefined
                : undefined;
              const sameAccount = account === JSON.stringify(settled);
              return {
                models: listed.models,
                scope,
                chatgptUserId: settled.userId ?? undefined,
                chatgptAccountId:
                  accountType === "chatgpt"
                    ? settled.workspaceRouting?.chatgptAccountId
                    : undefined,
                client,
                account,
                isCurrent: () => sameAccount && isCurrent(),
                ...listing,
                accountType,
              };
            };
            try {
              let snapshot = await readSnapshot();
              // Login can publish its generation while model/list is in flight.
              // Retry once on that same observation; replaced catalogs still fail closed.
              if (!snapshot.isCurrent() && !disposed && observations.get(key) === observation) {
                snapshot = await readSnapshot();
              }
              return snapshot;
            } catch (error) {
              // Discovery owns its deadline; retire unanswered work without aborting sibling leases.
              if (isCodexAppServerIndeterminateRequestCancellationError(error)) {
                retireSharedCodexAppServerClientIfCurrent(client);
              }
              throw error;
            }
          },
        );
      const updates = observations;
      const refreshInBackground = () => {
        let inFlight = refreshes.get(updates);
        if (!inFlight) {
          inFlight = new Set();
          refreshes.set(updates, inFlight);
        }
        if (inFlight.has(key)) {
          return;
        }
        inFlight.add(key);
        void discover(false)
          .then((fresh) => {
            const latest = updates.get(key);
            if (
              latest !== undefined &&
              !disposed &&
              fresh.isCurrent() &&
              latest.pluginConfig === pluginConfig &&
              latest.authProfileId === authProfileId &&
              (latest.discovery?.listedAt ?? -1) < fresh.listedAt
            ) {
              latest.discovery = fresh;
              rememberCodexAccessProgramCatalog(fresh.client, fresh);
            }
          })
          .catch((error: unknown) => {
            embeddedAgentLog.warn("codex model catalog background refresh failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          })
          .finally(() => inFlight.delete(key));
      };
      const result = await discover(true);
      if (staleServed) {
        refreshInBackground();
      }
      // Publish only after the bounded operation settles; a late timed-out callback cannot publish.
      if (disposed || observations.get(key) !== observation || !result.isCurrent()) {
        return { entries: [] };
      }
      if ((observation.discovery?.listedAt ?? -1) < result.listedAt) {
        const { account, isCurrent, scope } = result;
        if (scope !== "unknown") {
          catalogScopes.set(result.client, { account, isCurrent, scope });
        }
        observation.discovery = result;
        rememberCodexAccessProgramCatalog(result.client, result);
      }
      const models = result.models.filter(
        (model) =>
          !model.hidden ||
          params.configuredModelRefs?.some(
            (ref) => ref.provider === "openai" && ref.model === model.id,
          ),
      );
      observation.models = new Set(models.map((model) => model.id));
      observation.accountType =
        !usesNativeHome ||
        (native?.mode === "api-key" && result.accountType === "apiKey") ||
        ((native?.mode === "oauth" || native?.mode === "token") && result.accountType === "chatgpt")
          ? result.accountType
          : undefined;
      observation.isCurrent = result.isCurrent;
      observation.authMode =
        observation.accountType === "apiKey"
          ? "api_key"
          : observation.accountType === "chatgpt" &&
              (native?.mode === "oauth" || native?.mode === "token")
            ? native.mode
            : undefined;
      const catalogProfile = ownsLocalProcess
        ? authProfileId
        : resolveSharedCatalogProfileId(
            authProfileStore,
            result.chatgptAccountId,
            result.chatgptUserId,
          );
      return {
        entries: codexAppServerModelsToCatalogEntries(
          models,
          runtime,
          result.scope,
          catalogProfile,
          result.chatgptUserId && result.chatgptAccountId
            ? sha256Hex(JSON.stringify([result.chatgptUserId, result.chatgptAccountId]))
            : result.accountType === "apiKey"
              ? undefined
              : null,
        ),
        outcomes: [
          {
            provider: "openai",
            status: observation.accountType ? "ready" : "unavailable",
            ...(observation.accountType
              ? {
                  modelAccessPrograms: models.flatMap((model) =>
                    model.availableAccessPrograms
                      ? [
                          {
                            modelId: model.id,
                            runtimeId: runtime,
                            cyber: model.availableAccessPrograms.cyber,
                          },
                        ]
                      : [],
                  ),
                }
              : {}),
          },
        ],
      };
    },
  };
}
