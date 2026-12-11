import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveRuntimeAuthLeaseDir } from "../agents/auth-profiles/shared-main-dir.js";
import type { ProviderModelRouteAuthRequirement } from "../plugin-sdk/provider-model-types.js";
import type { CronStoredJob } from "./types.js";

export function followsSessionInferenceAccount(job: CronStoredJob | undefined): boolean {
  return (
    job?.systemEventAccount === "session" &&
    job.payload.kind === "systemEvent" &&
    job.sessionTarget === "main" &&
    !job.inferenceBinding &&
    !job.runtimeAuthority &&
    !job.runtimeAuthorityRecoveryRequired
  );
}

export function cronInferenceMigrationPayload(
  job: Pick<CronStoredJob, "payload" | "sessionTarget" | "systemEventAccount">,
) {
  const payload = job.payload;
  return (payload.kind === "systemEvent" && job.systemEventAccount !== "session") ||
    (payload.kind === "agentTurn" && job.sessionTarget !== "main")
    ? payload
    : undefined;
}

/** Scheduler-owned identity, not a user model pin or a copy of credential material. */
export type CronInferenceBinding = {
  version: 1;
  provider: string;
  profileId: string;
  authorizationId: string;
  authRequirement: ProviderModelRouteAuthRequirement;
  source: "auto" | "user";
  /**
   * The runtime the account was captured for. Runs execute on it instead of re-deriving one
   * from the cron session entry; bindings captured before it existed keep that derivation.
   */
  runtime?: string;
};

/**
 * Ro's host owns every model login in an Owner's VM (`ARXI_AUTH_AGENT_DIR`) and replaces it
 * whenever the Owner reconnects or changes their model. One Owner owns every job there, so a
 * job follows the Owner's current account as their chat does: it records no account, needs
 * none to run, and a recorded one is not consulted. Without this every job that existed
 * before the account check stopped at "no recorded inference account" (2026-11-12): Doctor
 * repairs with the Gateway's logins withheld, so it could adopt none.
 */
export function cronJobsFollowOwnerAccount(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(resolveRuntimeAuthLeaseDir(env));
}

/** The account a run is held to; none where jobs follow the Owner's current account. */
export function resolveCronRunInferenceBinding(
  job: { inferenceBinding?: CronInferenceBinding } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): CronInferenceBinding | undefined {
  return cronJobsFollowOwnerAccount(env) ? undefined : job?.inferenceBinding;
}

/** The recorded account as a run's auth selection, when the run is held to one. */
export function resolveCronRunBoundSelection(
  job: { inferenceBinding?: CronInferenceBinding } | undefined,
): Pick<CronInferenceBinding, "profileId" | "source"> | undefined {
  const binding = resolveCronRunInferenceBinding(job);
  return binding ? { profileId: binding.profileId, source: binding.source } : undefined;
}

/** Stored bindings are private scheduler state, never accepted from public job input. */
export function normalizeCronInferenceBinding(value: unknown): CronInferenceBinding | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error("Invalid automation inference binding.");
  }
  const binding = value;
  if (
    binding.version !== 1 ||
    typeof binding.provider !== "string" ||
    !binding.provider.trim() ||
    typeof binding.profileId !== "string" ||
    !binding.profileId.trim() ||
    typeof binding.authorizationId !== "string" ||
    !/^[a-f0-9]{64}$/.test(binding.authorizationId) ||
    (binding.authRequirement !== "api-key" && binding.authRequirement !== "subscription") ||
    (binding.source !== "auto" && binding.source !== "user") ||
    (binding.runtime !== undefined &&
      (typeof binding.runtime !== "string" || !binding.runtime.trim()))
  ) {
    throw new Error("Invalid automation inference binding; explicitly select an account again.");
  }
  return {
    version: 1,
    provider: binding.provider,
    profileId: binding.profileId,
    authorizationId: binding.authorizationId,
    authRequirement: binding.authRequirement,
    source: binding.source,
    ...(binding.runtime !== undefined ? { runtime: binding.runtime } : {}),
  };
}

/**
 * The session runtime fields a candidate on `provider` resolves its runtime from. A binding
 * with a captured runtime supplies it for its own provider, so a runtime override copied into
 * the cron session entry cannot move the job onto a runtime its account was not captured for.
 * Other providers select live and keep the session entry.
 */
export function resolveCronRuntimeSessionEntry<
  T extends { agentRuntimeOverride?: string; agentHarnessId?: string },
>(
  binding: CronInferenceBinding | undefined,
  entry: T,
  provider: string,
): T | { agentRuntimeOverride: string } {
  return binding?.runtime && binding.provider === provider
    ? { agentRuntimeOverride: binding.runtime }
    : entry;
}

/** Names a binding's account and captured runtime for scheduled-run errors. */
export function describeCronInferenceBinding(binding: CronInferenceBinding): string {
  return binding.runtime
    ? `account ${binding.profileId} on runtime ${binding.runtime}`
    : `account ${binding.profileId}`;
}
