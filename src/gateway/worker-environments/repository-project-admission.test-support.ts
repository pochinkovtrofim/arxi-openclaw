import { expect } from "vitest";
import type { gitHubPublicApi } from "../github-public-api.js";

// The fork omits the GitHub transport. Hand requests to each suite's repository fixture.
export function repositoryReadFixture(expectedToken?: () => string) {
  return {
    GITHUB_API_BASE_URL: "https://api.github.test",
    GITHUB_GRAPHQL_URL: "https://api.github.test/graphql",
    fetchGitHubApi: async (url, send, token, _redirect, identity, _etag, signal, graphql) => {
      expect(token).toBe(expectedToken?.());
      identity?.assertSelected();
      signal?.throwIfAborted();
      return graphql
        ? send(url, { method: "POST", body: JSON.stringify(graphql), signal })
        : send(url);
    },
    readGitHubJsonResponse: async (response) => response.json(),
    readGitHubGraphQLResponse: async (response) => response.json(),
    discardResponse: async (response) => {
      if (!response.bodyUsed) {
        await response.body?.cancel();
      }
    },
  } satisfies Partial<typeof gitHubPublicApi>;
}
