import fs from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, vi, type Mock } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { decodeGitHubPublicationRequester } from "../state/github-publication-requester.js";
import { readGitHubPublicationSessionLifecycle } from "../state/github-publication-session-lifecycles.worker.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import {
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { currentGitHubPublicationConfig } from "./github-publication-availability.js";
import { admitGitHubPublicationRequester } from "./github-publication-requester.js";
import { readRepositoryGitHubPublicationFixture as readRepositoryGitHubPublication } from "./github-publication-store.test-support.js";
import { readGitHubPublicationRequest } from "./github-publication-store.worker.js";
import {
  BRANCH,
  NEW_HEAD,
  commandResult,
  createRealPublicationWorkspace,
  createTestGitHubPublicationCoordinator,
  overrideCommands,
  persistPublicationTestSession,
  SESSION_ID,
  SESSION_KEY,
} from "./github-publication.test-support.js";
import { repositoryGitHubPublicationDigest } from "./github-repository-publication-store.js";
import { createRepositoryPublicationFixture } from "./github-repository-publication.test-support.js";
import type { OpenClawIdTunnelPrincipal } from "./openclaw-id/tunnel-principal.js";
import { invalidateOperatorRolePolicy } from "./operator-role-policy.js";
import { SESSION_READ_SCOPE, SESSION_WRITE_SCOPE } from "./operator-scopes.js";
import {
  REQUEST,
  seedActivePlacement,
} from "./worker-environments/placement-dispatch-test-fixtures.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";
import { seedAttachedPlacementEnvironment } from "./worker-environments/placement-test-fixtures.js";

type Backend = "local" | "repository";
type Coordinator = ReturnType<typeof createTestGitHubPublicationCoordinator>;
type Requester = NonNullable<Parameters<Coordinator["requestForSessionV2"]>[0]["requester"]>;
export const guestScopes = [SESSION_READ_SCOPE, SESSION_WRITE_SCOPE];
export const publicationGuestEmail = "publication-guest@example.test";
export const publicationBackends = ["local", "repository"] as const;
export const forPublicationBackends = <T extends string>(changes: readonly T[]) =>
  publicationBackends.flatMap((backend) => changes.map((change) => ({ backend, change })));

export const publicationPullRequest = (
  overrides: Partial<{
    url: string;
    state: string;
    body: string;
    headSha: string;
    baseRef: string;
  }> = {},
  backend: Backend = "local",
) => ({
  url: `https://github.com/${backend === "local" ? "openclaw/openclaw/pull/125200" : "owner/repository/pull/1"}`,
  userId: 42,
  state: "open",
  body: "",
  headSha: NEW_HEAD,
  headRef: BRANCH,
  baseRef: "main",
  ...overrides,
});

export function publicationContributors(headRefOid: string, accountIds: number[]) {
  const pageInfo = { hasNextPage: false, endCursor: null };
  const commit = {
    id: "commit-node",
    authors: { nodes: accountIds.map((databaseId) => ({ user: { databaseId } })), pageInfo },
    committer: { user: { databaseId: 42 } },
  };
  const pullRequest = { headRefOid, commits: { nodes: [{ commit }], pageInfo } };
  return commandResult(JSON.stringify({ data: { repository: { pullRequest } } }));
}

export function createPublicationRepositories(fork = false) {
  const baseRepo = {
    id: 10,
    full_name: "openclaw/openclaw",
    private: false,
    archived: false,
    owner: { type: "Organization" },
    permissions: { push: true },
  };
  const headRepo = fork
    ? {
        ...baseRepo,
        id: 20,
        full_name: "contributor/openclaw",
        owner: { type: "User" },
        permissions: { push: false },
      }
    : baseRepo;
  return { baseRepo, headRepo };
}

export function capturePublicationGuest(
  f: Awaited<ReturnType<typeof createRequesterPolicyFixture>>,
) {
  return createGitHubPublicationRequesterFixture({
    profileId: f.guestProfile,
    scopes: guestScopes,
    ...f.guestSource.session,
  });
}

export async function resumePublicationFixture(
  f: Awaited<ReturnType<typeof createRequesterPublicationFixture>>,
) {
  const restarted = f.restart();
  await restarted.resumeSessionRequests();
  return restarted;
}

export async function createGitHubPublicationRequesterFixture(params: {
  profileId: string;
  scopes: readonly string[];
  sessionKey: string;
  agentId: string;
  getCommittedRuntimeConfig?: () => OpenClawConfig;
  openclawIdPrincipal?: OpenClawIdTunnelPrincipal;
}) {
  const [{ createOperatorWsClient }, { prepareGatewayConnectOperatorAccess }] = await Promise.all([
    import("./server/ws-connection/authenticated-request-dispatch.test-support.js"),
    import("./server/ws-connection/connect-operator-access.js"),
  ]);
  const client = createOperatorWsClient({
    connId: params.profileId,
    scopes: [...params.scopes],
  });
  client.authenticatedUserProfile = {
    profileId: params.profileId,
    displayName: null,
    avatarRevision: "fixture",
    hasAvatar: false,
    updatedAt: 1,
  };
  if (params.openclawIdPrincipal) {
    client.internal = { ...client.internal, openclawIdPrincipal: params.openclawIdPrincipal };
    if (params.openclawIdPrincipal.kind === "owner") {
      client.internal.authenticatedOperator = true;
      client.internal.operatorRoleActor = { kind: "system" };
    }
  }
  onTestFinished((await prepareUserProfileCatalog()).release);
  prepareGatewayConnectOperatorAccess(client);
  const context = {
    getRuntimeConfig: currentGitHubPublicationConfig,
    getCommittedRuntimeConfig: params.getCommittedRuntimeConfig ?? currentGitHubPublicationConfig,
  };
  const session = { sessionKey: params.sessionKey, agentId: params.agentId };
  const captured = await admitGitHubPublicationRequester(session, { request: { client, context } });
  onTestFinished(captured.release);
  return { ...captured, client, context, session };
}

async function createRequesterPolicySources(
  session: { sessionId: string; sessionKey: string },
  workspace: string,
) {
  const guestProfile = (await ensureCanonicalUserProfileForEmail(publicationGuestEmail)).id;
  const maintainerProfile = (
    await ensureCanonicalUserProfileForEmail("publication-maintainer@example.test")
  ).id;
  await setCanonicalUserProfileRole(maintainerProfile, "maintainer");
  invalidateOperatorRolePolicy(maintainerProfile);
  const config: OpenClawConfig = {
    agents: { entries: { main: { workspace } } },
    session: { maintenance: { mode: "warn" } },
    gateway: {
      roles: {
        default: "guest",
        definitions: {
          guest: { sessions: { others: "view" }, agents: ["main"], scopes: guestScopes },
          maintainer: { sessions: { others: "write" }, agents: "*", scopes: ["operator.admin"] },
          revoked: { sessions: { others: "none" }, agents: [], scopes: [] },
        },
      },
    },
  };
  setRuntimeConfigSnapshot(config);
  expect(
    loadSessionEntryReadOnly({ agentId: "main", sessionKey: session.sessionKey }),
  ).toMatchObject({
    createdActor: { type: "human", source: "profile", id: guestProfile },
  });
  const capture = (profileId: string, scopes: readonly string[]) =>
    createGitHubPublicationRequesterFixture({
      profileId,
      scopes,
      sessionKey: session.sessionKey,
      agentId: "main",
    });
  const guestSource = await capture(guestProfile, guestScopes);
  const maintainerSource = await capture(maintainerProfile, ["operator.admin"]);
  const database = openOpenClawStateDatabase();
  const publishedTitles: string[] = [];
  const publishedBodies: string[] = [];
  const externalWrites: string[] = [];
  const hooks: { onCommand?: (argv: readonly string[]) => void } = {};
  overrideCommands((argv, input) => {
    hooks.onCommand?.(argv);
    if (argv.includes("push") || argv.includes("POST") || argv.includes("graphql")) {
      externalWrites.push(argv.join(" "));
    }
    if (argv.includes("POST") && argv.some((arg) => arg.endsWith("/pulls"))) {
      const { title, body } = JSON.parse(input!);
      publishedTitles.push(title);
      publishedBodies.push(body);
    }
  });
  return {
    config,
    session,
    database,
    guest: guestSource.requester,
    guestSource,
    guestProfile,
    maintainer: maintainerSource.requester,
    maintainerSource,
    maintainerProfile,
    publishedTitles,
    publishedBodies,
    externalWrites,
    hooks,
    async revoke() {
      await setCanonicalUserProfileRole(guestProfile, "revoked");
      invalidateOperatorRolePolicy(guestProfile);
    },
  };
}

export async function createRequesterPolicyFixture(
  session: { sessionId: string; sessionKey: string } = REQUEST,
) {
  await persistPublicationTestSession(session.sessionKey);
  return await createRequesterPolicySources(session, "/repo/worktree");
}

export const createLocalPublicationFixture = () =>
  createRequesterPublicationFixture(vi.fn(), "local", {
    sessionId: SESSION_ID,
    sessionKey: SESSION_KEY,
  });

export async function useRealSessionReads() {
  const actual = await vi.importActual<typeof import("./session-utils-store-worker.js")>(
    "./session-utils-store-worker.js",
  );
  const store = await import("./session-utils-store-worker.js");
  const read = vi
    .spyOn(store, "loadGatewaySessionEntryReadOnlyInWorker")
    .mockImplementation(actual.loadGatewaySessionEntryReadOnlyInWorker);
  onTestFinished(() => read.mockRestore());
}

export async function readPublicationWorktreeState(
  workspace: Awaited<ReturnType<typeof createRealPublicationWorkspace>>,
) {
  return {
    head: await workspace.git("rev-parse", "HEAD"),
    index: await fs.readFile(path.join(workspace.cwd, ".git/index")),
    diff: await workspace.git("diff", "HEAD"),
  };
}

export async function createRequesterPublicationFixture(
  checkpoint: Mock,
  backend: Backend,
  session: { sessionId: string; sessionKey: string } = REQUEST,
  options: {
    requestedRef?: Parameters<typeof createRepositoryPublicationFixture>[1];
    baseFiles?: Record<string, string>;
    sourceHistory?: Parameters<typeof createRepositoryPublicationFixture>[5];
    initialCheckpoint?: boolean;
    initialLocalChanges?: boolean;
  } = {},
) {
  const repository =
    backend === "repository"
      ? await createRepositoryPublicationFixture(
          checkpoint,
          options.requestedRef,
          session,
          options.baseFiles,
          options.initialCheckpoint,
          options.sourceHistory,
        )
      : undefined;
  await persistPublicationTestSession(session.sessionKey);
  const local =
    backend === "local"
      ? await createRealPublicationWorkspace(
          undefined,
          session.sessionKey,
          options.initialLocalChanges,
        )
      : undefined;
  const policy = await createRequesterPolicySources(session, local?.cwd ?? "/repo/worktree");
  const placements =
    repository?.placements ?? createWorkerSessionPlacementStore({ database: policy.database });
  const coordinator = createTestGitHubPublicationCoordinator({ placements });
  const request = (idempotencyKey: string, requester: Requester, title = idempotencyKey) => ({
    sessionKey: session.sessionKey,
    agentId: "main",
    idempotencyKey,
    title,
    requester,
  });
  return {
    ...policy,
    backend,
    local,
    repository,
    placements,
    coordinator,
    request,
    restart() {
      return createTestGitHubPublicationCoordinator({
        placements: createWorkerSessionPlacementStore({ database: openOpenClawStateDatabase() }),
      });
    },
    readReceipt(requestId: string) {
      return backend === "repository"
        ? readRepositoryGitHubPublication(requestId)
        : readGitHubPublicationRequest(openOpenClawStateDatabase().db, { requestId });
    },
    readRequester(requestId: string) {
      return decodeGitHubPublicationRequester(
        backend === "repository"
          ? readRepositoryGitHubPublication(requestId)?.requester_authority_json
          : readGitHubPublicationSessionLifecycle(
              { publicationKind: "shared", requestId },
              openOpenClawStateDatabase().db,
            )?.requester_authority_json,
      );
    },
    removeRequesterSnapshot(requestId: string) {
      this.replaceRequesterSnapshot(requestId, null);
    },
    replaceRequesterSnapshot(requestId: string, json: string | null) {
      runOpenClawStateWriteTransaction(({ db }) => {
        if (backend === "repository") {
          const row = readRepositoryGitHubPublication(requestId)!;
          db.prepare(
            "UPDATE github_repository_publication_requests SET requester_authority_json = ?, request_digest = ? WHERE request_id = ?",
          ).run(
            json,
            repositoryGitHubPublicationDigest({ ...row, requester_authority_json: json }),
            requestId,
          );
          return;
        }
        db.prepare(
          "UPDATE github_publication_session_lifecycles SET requester_authority_json = ? WHERE publication_kind = 'shared' AND request_id = ?",
        ).run(json, requestId);
      });
    },
  };
}

export async function holdWorkerTurn(
  f: Awaited<ReturnType<typeof createRequesterPublicationFixture>>,
) {
  const owner = { environmentId: "requester-worker", ownerEpoch: 2 };
  seedAttachedPlacementEnvironment(f.database, { ...owner, sessionId: REQUEST.sessionId });
  await seedActivePlacement(f.placements, owner);
  return f.placements.claimTurn({
    sessionId: REQUEST.sessionId,
    sessionKey: REQUEST.sessionKey,
    agentId: "main",
    claimId: "requester-claim",
    runId: "requester-run",
    owner: { kind: "worker", ...owner },
  });
}

export function requireVisitorPublicationPolicy(f: { config: OpenClawConfig }): OpenClawConfig {
  const config = withPublicationGuestRole(f.config, {
    sandbox: "required" as const,
    accessPolicyPlugin: "visitor-access",
    modelPolicy: {},
  });
  setRuntimeConfigSnapshot(config);
  return config;
}

export function withPublicationGuestRole(
  config: OpenClawConfig,
  overrides: Partial<GatewayOperatorRoleDefinition>,
): OpenClawConfig {
  const roles = config.gateway!.roles!;
  return {
    ...config,
    gateway: {
      ...config.gateway,
      roles: {
        ...roles,
        definitions: { ...roles.definitions, guest: { ...roles.definitions.guest!, ...overrides } },
      },
    },
  };
}
