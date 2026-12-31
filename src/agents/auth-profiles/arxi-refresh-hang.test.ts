import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resetFileLockStateForTest } from "../../plugin-sdk/file-lock.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { reclaimArxiHostRefresh } from "./arxi-host-refresh.js";
import { getOAuthProviderRuntimeMocks } from "./oauth-common-mocks.test-support.js";
import { createFailedOAuthRefreshFence, createOAuthRefreshFence } from "./oauth-refresh-marker.js";
import {
  createExpiredOauthStore,
  resetOAuthProviderRuntimeMocks,
  resolveApiKeyForProfileInTest,
} from "./oauth-test-utils.js";
import { loadPersistedAuthProfileStore } from "./persisted.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./runtime-snapshots.js";
import { ensureAuthProfileStoreAsync, saveAuthProfileStore } from "./store-runtime.js";
import type { OAuthCredential } from "./types.js";

const mocks = getOAuthProviderRuntimeMocks();
const refreshMock = mocks.refreshProviderOAuthCredentialWithPluginMock;
const profileId = "openai:default";
const provider = "openai";
const HOST_PLACEHOLDER = "arxi-host-refresh-v1";
const limits = vi.hoisted(() => ({ deadlineMs: 60_000 }));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let work = new AsyncWorkScope();

// mock-isolation: Synthetic credentials must not enter real provider discovery or network OAuth.
vi.mock("../../llm/oauth.js", () => ({
  getOAuthApiKey: vi.fn(async () => null),
  getOAuthProviders: () => [{ id: "openai" }],
}));

vi.mock("./arxi-host-refresh.constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./arxi-host-refresh.constants.js")>()),
  get ARXI_HOST_REFRESH_DEADLINE_MS() {
    return limits.deadlineMs;
  },
  ARXI_HOST_REFRESH_RECLAIM_MS: 2_000,
}));

beforeEach(() => {
  limits.deadlineMs = 60_000;
  work = new AsyncWorkScope();
  resetFileLockStateForTest();
  resetOAuthProviderRuntimeMocks(mocks);
  clearRuntimeAuthProfileStoreSnapshots();
});
afterEach(() => {
  vi.restoreAllMocks();
  resetFileLockStateForTest();
  resetOAuthProviderRuntimeMocks(mocks);
  clearRuntimeAuthProfileStoreSnapshots();
});

async function inLease(run: (dirs: { lease: string; main: string }) => Promise<void>) {
  const stateDir = tempDirs.make("arxi-refresh-hang-state-");
  const lease = tempDirs.make("arxi-refresh-hang-lease-");
  const main = path.join(stateDir, "agents", "main", "agent");
  await fs.mkdir(main, { recursive: true });
  await withEnvAsync(
    { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_AGENT_DIR: undefined, ARXI_AUTH_AGENT_DIR: lease },
    async () => {
      saveAuthProfileStore(
        createExpiredOauthStore({
          profileId,
          provider,
          refresh: HOST_PLACEHOLDER,
          accountId: "acct-1",
        }),
        lease,
      );
      try {
        await run({ lease, main });
      } finally {
        // A settlement outlives its caller and resolves the lease from the environment.
        await work.drain();
        await cleanupSessionStateForTest({ stateDir });
      }
    },
  );
}
const rotated = () => ({
  type: "oauth" as const,
  provider,
  access: "rotated-access",
  refresh: HOST_PLACEHOLDER,
  accountId: "acct-1",
  expires: Date.now() + 10 * 24 * 3600 * 1000,
});
async function resolve(agentDir: string, signal?: AbortSignal, forceRefresh?: boolean) {
  const { resolveApiKeyForProfile } = await import("./oauth.js");
  const store = await ensureAuthProfileStoreAsync(agentDir, { allowKeychainPrompt: false });
  return await work.track(() =>
    resolveApiKeyForProfileInTest(resolveApiKeyForProfile, {
      store,
      profileId,
      agentDir,
      signal,
      forceRefresh,
    }),
  );
}
const outcome = (turn: Promise<{ apiKey?: string } | null>) =>
  turn.then(
    (value) => value?.apiKey ?? "null",
    (error: unknown) => `error: ${String(error)}`,
  );

it("one refresh, then a later turn", { timeout: 60_000 }, async () => {
  await inLease(async ({ main }) => {
    refreshMock.mockImplementation(async () => rotated());
    expect(await outcome(resolve(main))).toBe("rotated-access");
    expect(await outcome(resolve(main))).toBe("rotated-access");
  });
});

it("six turns at once", { timeout: 60_000 }, async () => {
  await inLease(async ({ main }) => {
    refreshMock.mockImplementation(async () => rotated());
    const all = await Promise.all(Array.from({ length: 6 }, () => outcome(resolve(main))));
    expect(all).toEqual(Array.from({ length: 6 }, () => "rotated-access"));
  });
});

it("the first caller gives up mid-refresh", { timeout: 60_000 }, async () => {
  await inLease(async ({ main }) => {
    const started = Promise.withResolvers<void>();
    refreshMock.mockImplementation(async () => {
      started.resolve();
      await new Promise((done) => {
        setTimeout(done, 300);
      });
      return rotated();
    });
    const controller = new AbortController();
    const first = outcome(resolve(main, controller.signal));
    await started.promise;
    controller.abort(new Error("caller left"));
    await first;
    expect(await outcome(resolve(main))).toBe("rotated-access");
  });
});

it(
  "a turn refreshes by itself when the claim it waits for rolls back",
  {
    timeout: 60_000,
  },
  async () => {
    await inLease(async ({ main }) => {
      limits.deadlineMs = 1_000;
      const started = Promise.withResolvers<void>();
      refreshMock.mockImplementation(async () => rotated());
      refreshMock.mockImplementationOnce(async () => {
        limits.deadlineMs = 60_000;
        started.resolve();
        return await new Promise<never>(() => {});
      });
      const controller = new AbortController();
      const first = outcome(resolve(main, controller.signal));
      expect(await Promise.race([started.promise.then(() => "started"), first])).toBe("started");
      controller.abort(new Error("caller left"));
      await first;
      expect(await outcome(resolve(main))).toBe("rotated-access");
    });
  },
);

it("a refresh whose answer never comes frees the login", { timeout: 60_000 }, async () => {
  await inLease(async ({ main }) => {
    limits.deadlineMs = 1_000;
    const started = Promise.withResolvers<void>();
    refreshMock.mockImplementation(async () => rotated());
    refreshMock.mockImplementationOnce(async () => {
      limits.deadlineMs = 60_000;
      started.resolve();
      return await new Promise<never>(() => {});
    });
    const first = outcome(resolve(main));
    expect(await Promise.race([started.promise.then(() => "started"), first])).toBe("started");
    const waiting = outcome(resolve(main));
    expect(await first).toContain("did not answer the refresh in time");
    // On a slow machine the second turn can arrive after the rollback and refresh by itself.
    expect(await waiting).toMatch(/did not answer the refresh in time|^rotated-access$/);
    expect(await outcome(resolve(main))).toBe("rotated-access");
  });
});

it.each([
  ["the placeholder", HOST_PLACEHOLDER, undefined],
  ["the facade URL", "own-refresh", "http://127.0.0.1:18080/openai/oauth/token"],
])("a direct runtime refresh is bounded by %s", { timeout: 60_000 }, async (_by, refresh, url) => {
  await withEnvAsync({ ARXI_OPENAI_OAUTH_TOKEN_URL: url }, async () => {
    limits.deadlineMs = 1_000;
    const { refreshOAuthCredentialForRuntime } = await import("./oauth.js");
    refreshMock.mockImplementation(async () => await new Promise<never>(() => {}));
    await expect(
      refreshOAuthCredentialForRuntime({ credential: { ...rotated(), refresh } }),
    ).rejects.toThrow("did not answer the refresh in time");
  });
});

it("a turn takes over a claim whose owner is gone", { timeout: 60_000 }, async () => {
  await inLease(async ({ lease, main }) => {
    const credential = { ...rotated(), access: "expired-access", expires: Date.now() - 60_000 };
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { [profileId]: createOAuthRefreshFence({ profileId, credential }) },
      },
      lease,
    );
    refreshMock.mockImplementation(async () => rotated());
    expect(await outcome(resolve(main))).toBe("rotated-access");
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(refreshMock.mock.calls[0]?.[0]?.context).toMatchObject({ refresh: HOST_PLACEHOLDER });
  });
});

it("only a pending claim made from the host placeholder can be taken over", async () => {
  await withEnvAsync({ ARXI_OPENAI_OAUTH_TOKEN_URL: "http://127.0.0.1:18080/x" }, async () => {
    const fence = (fields: Partial<OAuthCredential>) =>
      createOAuthRefreshFence({ profileId, credential: { ...rotated(), ...fields } });
    expect(reclaimArxiHostRefresh(profileId, fence({}))).toMatchObject({
      refresh: HOST_PLACEHOLDER,
      expires: 1,
    });
    expect(reclaimArxiHostRefresh(profileId, fence({ refresh: "own-refresh" }))).toBeUndefined();
    expect(
      reclaimArxiHostRefresh(profileId, fence({ authFlow: "chatgpt-token-sharing" })),
    ).toBeUndefined();
    expect(reclaimArxiHostRefresh(profileId, fence({ provider: "anthropic" }))).toBeUndefined();
    expect(
      reclaimArxiHostRefresh(profileId, createFailedOAuthRefreshFence(fence({}))),
    ).toBeUndefined();
  });
});

it("a sign-in that rotates its own grant is not cut off", { timeout: 60_000 }, async () => {
  await withEnvAsync({ ARXI_OPENAI_OAUTH_TOKEN_URL: "http://127.0.0.1:18080/x" }, async () => {
    limits.deadlineMs = 1_000;
    const { refreshOAuthCredentialForRuntime } = await import("./oauth.js");
    refreshMock.mockImplementation(async () => {
      await new Promise((done) => {
        setTimeout(done, 1_500);
      });
      return rotated();
    });
    const credential = { ...rotated(), refresh: "own", authFlow: "chatgpt-token-sharing" };
    await expect(refreshOAuthCredentialForRuntime({ credential })).resolves.toMatchObject({
      access: "rotated-access",
    });
  });
});

it.each(["signed in", "signing in"])(
  "a takeover leaves another account alone that is %s",
  { timeout: 60_000 },
  async (state) => {
    await inLease(async ({ lease, main }) => {
      // The resolver is imported after the module reset, so its log and store come from there too.
      const { authProfilesLog } = await import("./constants.js");
      const store = await import("./store-runtime.js");
      const save = (credential: OAuthCredential) =>
        store.saveAuthProfileStore({ version: 1, profiles: { [profileId]: credential } }, lease);
      const other = { ...rotated(), access: "other-access", accountId: "acct-2" };
      save(createOAuthRefreshFence({ profileId, credential: rotated() }));
      const warn = vi.spyOn(authProfilesLog, "warn").mockImplementation((message) => {
        if (message.startsWith("taking over")) {
          save(
            state === "signed in"
              ? other
              : createOAuthRefreshFence({ profileId, credential: other }),
          );
        }
      });
      refreshMock.mockImplementation(async () => rotated());
      expect(await outcome(resolve(main))).not.toMatch(/^(?:rotated|other)-access$/);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^taking over/), expect.anything());
      expect(refreshMock).not.toHaveBeenCalled();
    });
  },
);

it(
  "a copy of the abandoned claim does not block later refreshes",
  { timeout: 60_000 },
  async () => {
    await inLease(async ({ lease, main }) => {
      const peer = path.join(path.dirname(path.dirname(main)), "peer", "agent");
      await fs.mkdir(peer, { recursive: true });
      const fence = createOAuthRefreshFence({ profileId, credential: rotated() });
      for (const dir of [lease, peer]) {
        saveAuthProfileStore({ version: 1, profiles: { [profileId]: fence } }, dir);
      }
      expect(loadPersistedAuthProfileStore(peer)?.profiles[profileId]).toMatchObject(fence);
      refreshMock.mockImplementation(async () => rotated());
      expect(await outcome(resolve(main))).toBe("rotated-access");
      refreshMock.mockImplementation(async () => ({ ...rotated(), access: "second-access" }));
      expect(await outcome(resolve(main, undefined, true))).toBe("second-access");
      expect(await outcome(resolve(peer))).toBe("second-access");
    });
  },
);
