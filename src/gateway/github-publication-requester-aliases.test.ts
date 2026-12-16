// Register shared transport mocks before production publication owners load.
// oxfmt-ignore
import {
    installGitHubPublicationTestHarness,
} from "./github-publication.test-support.js";
import { beforeEach, expect, it, onTestFinished } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import {
  encodeGitHubPublicationRequester,
  matchesGitHubPublicationRequester,
} from "../state/github-publication-requester.js";
import * as userProfileList from "../state/user-profile-list.js";
import { setCanonicalUserProfileRole } from "../state/user-profile-writes.js";
import { GitHubPublicationRequesterUnavailableError } from "./github-publication-failure.js";
import {
  createPublicationMemberFixture as memberFixture,
  restorePublicationMemberRequester as restore,
  memberRetryMismatchCases,
} from "./github-publication-member.test-support.js";
import {
  guestScopes,
  requireVisitorPublicationPolicy,
  createRequesterPolicyFixture,
  publicationGuestEmail as email,
} from "./github-publication-requester.test-support.js";
import { GatewayOperatorAccessUnavailableError } from "./operator-access-policy.js";

installGitHubPublicationTestHarness({
  creatorEmail: email,
  sandbox: "required",
  realWorktree: true,
});
beforeEach(async () => {
  onTestFinished((await userProfileList.prepareUserProfileCatalog()).release);
});

it.each(["removed", "reassigned", "edited", "deleted"] as const)(
  "retains admitted member publication and refuses the next start when membership or profile role is %s",
  async (change) => {
    const f = await memberFixture();
    const source = await f.capture();
    const json = encodeGitHubPublicationRequester(source.requester.snapshot);
    const restored = await restore(json, f);
    expect(restored.assertCurrent).not.toThrow();
    if (change === "removed") {
      f.setMember(undefined);
    } else if (change === "reassigned") {
      f.config.gateway!.roles!.definitions.viewer = {
        scopes: ["operator.sessions.read"],
        agents: "*",
        sessions: { others: "view" },
      };
      await setCanonicalUserProfileRole(f.guestProfile, "viewer");
    } else if (change === "edited") {
      f.config.gateway!.roles!.definitions.operator!.scopes = ["operator.sessions.read"];
    } else {
      delete f.config.gateway!.roles!.definitions.operator;
    }
    setRuntimeConfigSnapshot(f.config);
    expect(source.requester.assertCurrent).not.toThrow();
    expect(restored.assertCurrent).not.toThrow();
    await expect(restore(json, f)).rejects.toThrow(
      change === "deleted"
        ? GatewayOperatorAccessUnavailableError
        : GitHubPublicationRequesterUnavailableError,
    );
    expect(f.externalWrites).toEqual([]);
  },
);

it("retains admitted historical null-grant authorization but refuses the next start without inferring membership", async () => {
  const f = await createRequesterPolicyFixture();
  const json = JSON.stringify({
    version: 1,
    actor: { kind: "operator", profileId: f.guestProfile },
    scopes: guestScopes,
    grant: null,
  });
  expect(
    encodeGitHubPublicationRequester({ ...f.guest.snapshot, authenticationSource: undefined }),
  ).toBe(json);
  const restored = await restore(json, f);
  expect(restored.assertCurrent).not.toThrow();
  requireVisitorPublicationPolicy(f);
  expect(restored.assertCurrent).not.toThrow();
  await expect(restore(json, f)).rejects.toThrow(GatewayOperatorAccessUnavailableError);
});

it.each([{}, { kind: "unknown" }, { kind: "member", peerKey: "invalid" }])(
  "explicitly refuses a malformed principal %j without poisoning the next recovery",
  async (openclawIdPrincipal) => {
    const f = await createRequesterPolicyFixture();
    await expect(
      restore(JSON.stringify({ ...f.guest.snapshot, openclawIdPrincipal }), f),
    ).rejects.toThrow(GitHubPublicationRequesterUnavailableError);
    const restored = await restore(encodeGitHubPublicationRequester(f.guest.snapshot), f);
    expect(restored.assertCurrent).not.toThrow();
  },
);

it.each(memberRetryMismatchCases())(
  "does not normalize a retry with $change",
  ({ original, current }) => {
    expect(matchesGitHubPublicationRequester(original, current)).toBe(false);
  },
);
