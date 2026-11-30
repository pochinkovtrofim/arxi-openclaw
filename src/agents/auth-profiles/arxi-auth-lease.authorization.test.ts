import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { writeConfigMachineState } from "../../state/config-machine-state-write.js";
import { readConfigMachineState } from "../../state/config-machine-state.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { captureAuthProfileAuthorization } from "./authorization.js";
import { createAuthOwnerTestFixtures } from "./store-state-owner.test-support.js";
import type { OAuthCredential } from "./types.js";
import { persistAuthProfileBatch } from "./upsert-with-lock.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
// Its afterEach closes the auth and state databases and clears runtime snapshots.
createAuthOwnerTestFixtures();

/**
 * An Owner VM whose model login is the host's credential lease (ARXI_AUTH_AGENT_DIR). Before
 * 2026-11-30 a first login write could record "state-db" in durable state; OpenClaw 2026.11.10
 * then looked for the OAuth login there and refused every turn as retired.
 */
function leaseRoot() {
  const stateDir = tempDirs.make("openclaw-shared-auth-store-");
  const leaseDir = tempDirs.make("openclaw-runtime-auth-");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_AGENT_DIR: undefined,
    ARXI_AUTH_AGENT_DIR: leaseDir,
  };
  return { stateDir, leaseDir, env };
}

function oauthLogin(): OAuthCredential {
  return {
    type: "oauth",
    provider: "anthropic",
    access: "lease-access-token",
    refresh: "lease-refresh-token",
    expires: Date.now() + 60 * 60 * 1000,
  };
}

describe("Ro credential lease authorization", () => {
  it("authorizes an OAuth login from the lease where durable state recorded state-db", async () => {
    const { stateDir, leaseDir, env } = leaseRoot();
    writeConfigMachineState("auth.sharedStore", { location: "state-db" }, { env });
    await withEnvAsync(env, async () => {
      await persistAuthProfileBatch({
        stateDir,
        agentDir: leaseDir,
        profiles: [{ profileId: "anthropic:default", credential: oauthLogin() }],
      });
      const authority = await captureAuthProfileAuthorization({
        profileId: "anthropic:default",
        agentDir: leaseDir,
        assertCurrent: () => {},
      });
      try {
        expect(authority.authorizationId).toMatch(/^[0-9a-f]{64}$/);
        expect(() => authority.assertCurrent()).not.toThrow();
        await expect(authority.revalidate()).resolves.toBeUndefined();
      } finally {
        authority.dispose();
      }
    });
  });

  it("keeps a first login write in the lease instead of moving the shared store to state", async () => {
    const { stateDir, leaseDir, env } = leaseRoot();
    await withEnvAsync(env, async () => {
      await persistAuthProfileBatch({
        stateDir,
        agentDir: undefined,
        profiles: [{ profileId: "anthropic:default", credential: oauthLogin() }],
      });
      expect(readConfigMachineState("auth.sharedStore", { env })).toBeUndefined();
      expect(readConfigMachineState("authProfiles.store", { env })).toBeUndefined();
      const authority = await captureAuthProfileAuthorization({
        profileId: "anthropic:default",
        agentDir: leaseDir,
        assertCurrent: () => {},
      });
      authority.dispose();
    });
  });
});
