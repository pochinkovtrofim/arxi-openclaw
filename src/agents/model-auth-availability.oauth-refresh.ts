import { normalizeProviderIdForAuth } from "@openclaw/model-catalog-core/provider-id";

// Providers whose stored OAuth refresh token the runtime redeems itself
// (src/llm/utils/oauth), so an expired access token is still runnable.
const RUNTIME_OAUTH_REFRESH_PROVIDER_IDS = new Set(["openai", "anthropic"]);

/**
 * Decides whether an expired OAuth profile with refresh material may stay runnable, mirroring the
 * runtime OAuth manager's refresh owners: core OpenAI and Anthropic, external-CLI profiles, and
 * provider plugins.
 */
export function createOAuthRefreshAuthority(
  externalCliProfiles: readonly { profileId: string }[],
  canRefreshProviderOAuth: ((provider: string) => boolean) | undefined,
): (provider: string, profileId: string) => boolean {
  const externalProfileIds = new Set(externalCliProfiles.map((profile) => profile.profileId));
  const pluginCache = new Map<string, boolean>();
  const canPluginRefresh = (provider: string) => {
    if (!canRefreshProviderOAuth) {
      return false;
    }
    const key = normalizeProviderIdForAuth(provider);
    let allowed = pluginCache.get(key);
    if (allowed === undefined) {
      allowed = canRefreshProviderOAuth(provider);
      pluginCache.set(key, allowed);
    }
    return allowed;
  };
  return (provider, profileId) =>
    RUNTIME_OAUTH_REFRESH_PROVIDER_IDS.has(provider) ||
    externalProfileIds.has(profileId) ||
    canPluginRefresh(provider);
}
