import { raceWithTimeout } from "@openclaw/retry";
import { createOAuthRefreshError } from "../../shared/oauth-refresh-outcome.js";
import {
  ARXI_HOST_REFRESH_DEADLINE_MS,
  ARXI_HOST_REFRESH_PLACEHOLDER,
} from "./arxi-host-refresh.constants.js";
import {
  isPendingOAuthRefreshFence,
  isSameOAuthRefreshGeneration,
} from "./oauth-refresh-marker.js";
import type { OAuthCredential } from "./types.js";

/** Sign in with ChatGPT flows carry an authFlow, rotate their own grant and never reach the host. */
export function isArxiHostRefresh(credential: {
  provider?: unknown;
  refresh?: string;
  authFlow?: unknown;
}): boolean {
  return (
    credential.provider === "openai" &&
    !credential.authFlow &&
    (credential.refresh === ARXI_HOST_REFRESH_PLACEHOLDER ||
      Boolean(process.env.ARXI_OPENAI_OAUTH_TOKEN_URL?.trim()))
  );
}

/** The host refreshes with its own login, so abandoning a late call spends no grant of the VM. */
export async function boundArxiHostRefresh<T>(
  credential: Parameters<typeof isArxiHostRefresh>[0],
  refresh: () => Promise<T>,
): Promise<T> {
  if (!isArxiHostRefresh(credential)) {
    return await refresh();
  }
  return await raceWithTimeout(refresh, ARXI_HOST_REFRESH_DEADLINE_MS, () => {
    throw createOAuthRefreshError("The Arxi host did not answer the refresh in time.", {
      version: 1,
      phase: "token-response",
      outcome: "unchanged",
      recovery: { kind: "later", evidence: "documented-reusable-grant" },
    });
  });
}

/**
 * The credential to refresh again when the owner of a pending fence is gone. Only a fence made from
 * the host placeholder qualifies: its digest proves the claim holds no grant that could be spent.
 */
export function reclaimArxiHostRefresh(
  profileId: string,
  fence: OAuthCredential,
): OAuthCredential | undefined {
  const credential = { ...fence, refresh: ARXI_HOST_REFRESH_PLACEHOLDER };
  return isPendingOAuthRefreshFence(fence) &&
    isArxiHostRefresh(credential) &&
    isSameOAuthRefreshGeneration({ profileId, left: fence, right: credential })
    ? credential
    : undefined;
}
