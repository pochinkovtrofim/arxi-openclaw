import type { gitHubPublicApi } from "./github-public-api.js";

type GitHubPublicApi = typeof gitHubPublicApi;

/**
 * The fork ships no GitHub library, so restricted requesters cannot verify repository
 * visibility in production. Suites that exercise that recheck answer only the repository
 * read; every other GitHub read keeps the build's explicit unavailable answer.
 */
export const repositoryVisibility: { current: string | undefined; requested: string[] } = {
  current: undefined,
  requested: [],
};

export function resetRepositoryVisibility(): void {
  repositoryVisibility.current = undefined;
  repositoryVisibility.requested = [];
}

/** Wrap the real API inside a `vi.mock` factory that spreads the real module. */
export function withRepositoryVisibility(api: GitHubPublicApi): GitHubPublicApi {
  const fetchGitHubJson: GitHubPublicApi["fetchGitHubJson"] = async (...args) => {
    const repository = /^\/repos\/([^/]+\/[^/]+)$/u.exec(new URL(String(args[0])).pathname)?.[1];
    if (repositoryVisibility.current === undefined || !repository) {
      return await api.fetchGitHubJson(...args);
    }
    repositoryVisibility.requested.push(repository);
    return { visibility: repositoryVisibility.current };
  };
  return new Proxy(api, {
    get: (target, key) => (key === "fetchGitHubJson" ? fetchGitHubJson : Reflect.get(target, key)),
  });
}
