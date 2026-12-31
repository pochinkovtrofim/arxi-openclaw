import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  isKnownCliHistoryBoundary,
  type CliHistoryBoundary,
} from "../../config/sessions/cli-history-boundary.js";
import {
  patchSessionEntryCore,
  resolveSessionTranscriptDatabasePath,
} from "../../config/sessions/session-accessor.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.types.js";
import type { SessionEntryWithForkRequesterInput } from "../../config/sessions/session-entry-lineage.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { resolveAdmittedRunActiveAssertion } from "../admitted-run-context.js";
import type { AuthProfileCredential } from "../auth-profiles/types.js";
import {
  isNativeCliLoginAttestationEnabled,
  isSingleOwnerNativeCliHistoryTrusted,
  resolveNativeCliLoginOwner,
} from "../cli-credentials.js";
import { readLiveCliForkRequester, type LiveCliForkRequester } from "../cli-fork-requester.js";
import { resolveCliChildEnv } from "./execution-env.js";
import { resolveCliExecutionTarget } from "./execution-target.js";
import type { PreparedCliRunContext } from "./types.js";

export const CLI_FORK_HISTORY_REFUSAL =
  "The current Claude account cannot read the selected conversation. Ask the user to share the needed message or attachment in a new conversation.";

export type CliHistoryAdmission = {
  replaysHistory: boolean;
  target?: SessionTranscriptRuntimeTarget;
  forkRequesterUserEntryId?: string;
  liveForkRequester?: LiveCliForkRequester;
  accountFingerprint?: string;
  bindsNativeLogin: boolean;
};

function cliHistoryAccountDecision(
  entry: Pick<SessionEntryWithForkRequesterInput, "sessionId" | "cliHistoryBoundary">,
  accountFingerprint: string | undefined,
  trustSingleOwnerHost: boolean,
) {
  const boundary =
    entry.cliHistoryBoundary?.sessionId === entry.sessionId ? entry.cliHistoryBoundary : undefined;
  // Only hosts that explicitly attest single-owner isolation may adopt an old unknown boundary.
  const stored = trustSingleOwnerHost && boundary?.state === "unknown" ? undefined : boundary;
  const known = isKnownCliHistoryBoundary(stored);
  const replaysHistory = !stored || (known && stored.authFingerprint === accountFingerprint);
  const next: CliHistoryBoundary | undefined =
    !stored && accountFingerprint
      ? {
          version: 1,
          sessionId: entry.sessionId,
          state: "known",
          authFingerprint: accountFingerprint,
        }
      : known && !replaysHistory
        ? { version: 1, sessionId: entry.sessionId, state: "mixed" }
        : undefined;
  return { replaysHistory, next };
}

export async function admitCliHistoryAccount(
  params: PreparedCliRunContext["params"],
  identity: {
    credential?: AuthProfileCredential;
    preparedBackend?: Parameters<typeof resolveCliChildEnv>[0];
  },
  forkSource?: PreparedCliRunContext["params"]["cliForkHistorySource"],
): Promise<CliHistoryAdmission | undefined> {
  if (!resolveAdmittedRunActiveAssertion(params.admittedRunContext, params.abortSignal)) {
    return undefined;
  }
  const source = params.sessionTarget;
  const target =
    !params.sessionManager &&
    source &&
    source.sessionId === params.sessionId &&
    (params.sessionKey === undefined || params.sessionKey === source.sessionKey)
      ? { ...source, storePath: resolveSessionTranscriptDatabasePath(source) }
      : undefined;
  if (!target && !forkSource) {
    return undefined;
  }
  const provider = normalizeProviderId(params.provider);
  const { credential, preparedBackend } = identity;
  const executionKind = resolveCliExecutionTarget({ params, backendId: provider }).kind;
  const trustSingleOwnerHost =
    !credential &&
    executionKind !== "node" &&
    isSingleOwnerNativeCliHistoryTrusted(provider, params.config);
  // A forwarded credential decides which account runs. Without one, the CLI runs under the
  // native login its own environment selects; that login has an owner only when the operator
  // opted in to attesting it and the run is not node-placed.
  // On a dedicated single-owner host (trustSingleOwnerHost), the host isolates accounts
  // outside OpenClaw, so local history is trusted without reading or attesting the CLI token.
  const nativeLoginOwner =
    credential ||
    trustSingleOwnerHost ||
    !preparedBackend ||
    !isNativeCliLoginAttestationEnabled(provider, params.config) ||
    executionKind === "node"
      ? undefined
      : (await resolveNativeCliLoginOwner(provider, resolveCliChildEnv(preparedBackend).env)).owner;
  const owner =
    credential?.type === "oauth"
      ? credential.accountId?.trim() || credential.email?.trim()
        ? [
            "oauth",
            credential.provider,
            credential.accountId,
            credential.email,
            credential.clientId,
            credential.enterpriseUrl,
            credential.projectId,
          ]
        : undefined
      : credential?.type === "api_key" && credential.key?.trim()
        ? ["api_key", credential.provider, credential.key]
        : credential?.type === "token" && credential.token?.trim()
          ? ["token", credential.provider, credential.token]
          : nativeLoginOwner
            ? ["native-login", nativeLoginOwner]
            : trustSingleOwnerHost
              ? ["single-owner-host"]
              : undefined;
  const accountFingerprint = owner
    ? sha256Hex(JSON.stringify(["cli-history-v1", provider, owner]))
    : undefined;
  const account = {
    ...(accountFingerprint ? { accountFingerprint } : {}),
    bindsNativeLogin: nativeLoginOwner !== undefined,
  };
  if (!target) {
    const replaysHistory = Boolean(
      forkSource &&
      cliHistoryAccountDecision(forkSource, accountFingerprint, trustSingleOwnerHost)
        .replaysHistory,
    );
    const anchor = replaysHistory ? params.sessionManager?.getLeafEntry() : undefined;
    return {
      ...account,
      replaysHistory,
      forkRequesterUserEntryId:
        anchor?.type === "message" && anchor.message.role === "user" ? anchor.id : undefined,
    };
  }
  let replaysHistory = false;
  let forkRequesterUserEntryId: string | undefined;
  await patchSessionEntryCore(
    target,
    (current: SessionEntryWithForkRequesterInput) => {
      if (current.sessionId !== target.sessionId) {
        return {};
      }
      const decision = cliHistoryAccountDecision(current, accountFingerprint, trustSingleOwnerHost);
      replaysHistory = decision.replaysHistory;
      forkRequesterUserEntryId = current.forkRequesterUserEntryId;
      return decision.next ? { cliHistoryBoundary: decision.next } : {};
    },
    { preserveActivity: true, skipMaintenance: true },
  );
  return {
    ...account,
    replaysHistory,
    ...(replaysHistory
      ? {
          target: source,
          forkRequesterUserEntryId,
          liveForkRequester: forkRequesterUserEntryId
            ? readLiveCliForkRequester(target, provider, forkRequesterUserEntryId)
            : undefined,
        }
      : {}),
  };
}
