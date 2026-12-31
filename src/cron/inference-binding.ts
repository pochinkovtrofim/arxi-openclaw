import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveRuntimeAuthLeaseDir } from "../agents/auth-profiles/shared-main-dir.js";
import { FailoverError } from "../agents/failover/error.js";
import type { CronStoredJob } from "./types.js";

export type CronInferenceBinding = Readonly<Record<string, unknown>>;

export function normalizeCronInferenceBinding(value: unknown): CronInferenceBinding | undefined {
  return isRecord(value) ? value : undefined;
}

export function resolveCronLegacyPinnedProfileId(
  job: Pick<CronStoredJob, "inferenceBinding"> | undefined,
  provider: string,
): string | undefined {
  const binding = job?.inferenceBinding;
  // Ro's host supplies the owner's current account on every boot. A
  // scheduler snapshot from an older account must not override that lease.
  if (resolveRuntimeAuthLeaseDir(process.env)) {
    return undefined;
  }
  return binding?.source === "user" &&
    binding.provider === provider &&
    typeof binding.profileId === "string" &&
    binding.profileId.trim()
    ? binding.profileId
    : undefined;
}

export function isMissingCronPinnedProfile(error: unknown, profileId: string | undefined): boolean {
  return (
    profileId !== undefined &&
    error instanceof FailoverError &&
    error.code === "selected_auth_profile_unavailable" &&
    error.profileId === profileId
  );
}
