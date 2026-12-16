import { afterEach, expect, it, vi } from "vitest";
import type { ControlUiSessionPullRequest } from "./control-ui-contract.js";
import { GitHubSupportUnavailableError } from "./github-public-api.js";
import { isGitHubPublicationSuperseded } from "./github-publication-relevance.js";

const source = "1".repeat(40);
const tree = "2".repeat(40);
const head = "3".repeat(40);
const snapshot = {
  repository: "owner/repo",
  branch: "feature",
  source_head_commit: source,
  workspace_tree: tree,
};
const pr: ControlUiSessionPullRequest = {
  owner: "owner",
  repo: "repo",
  number: 1,
  branch: "feature",
  title: "Work",
  url: "https://github.com/owner/repo/pull/1",
  state: "merged",
  headSha: head,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

type Accepted = Partial<Parameters<typeof isGitHubPublicationSuperseded>[0]>;
const check = (
  accepted: Accepted = {},
  pullRequests: ControlUiSessionPullRequest[] = [pr],
) => {
  const fetchImpl = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchImpl);
  return {
    fetchImpl,
    superseded: isGitHubPublicationSuperseded({ ...snapshot, ...accepted }, async () => ({
      pullRequests,
      assertCurrent: () => {},
    })),
  };
};

// The fork ships no GitHub library, so checking a matching PR fails with that explicit error.
it.each<[name: string, accepted: Accepted]>([
  ["committed merged history", {}],
  ["uncommitted exact tree", { source_head_commit: null }],
  ["newer unpublished snapshot", { workspace_tree: "5".repeat(40) }],
])("says GitHub support is missing when checking %s", async (_name, accepted) => {
  const { fetchImpl, superseded } = check(accepted);
  await expect(superseded).rejects.toBeInstanceOf(GitHubSupportUnavailableError);
  expect(fetchImpl).not.toHaveBeenCalled();
});

it.each<[name: string, change: Partial<ControlUiSessionPullRequest>]>([
  ["another branch", { branch: "another-branch" }],
  ["another repository", { repo: "another-repo" }],
  ["closed PR", { state: "closed" }],
  ["unpublished PR", { headSha: undefined }],
])("ignores %s before any GitHub read", async (_name, change) => {
  const { fetchImpl, superseded } = check({}, [{ ...pr, ...change }]);
  expect(await superseded).toBe(false);
  expect(fetchImpl).not.toHaveBeenCalled();
});
