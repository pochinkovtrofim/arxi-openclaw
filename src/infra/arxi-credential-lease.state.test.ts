import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createAuthOwnerTestFixtures } from "../agents/auth-profiles/store-state-owner.test-support.js";
import type { OAuthCredential } from "../agents/auth-profiles/types.js";
import { persistAuthProfileBatch } from "../agents/auth-profiles/upsert-with-lock.js";
import { readConfigMachineState } from "../state/config-machine-state.js";
import { isPersistentOpenClawAgentDatabasePath } from "../state/openclaw-agent-db.paths.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  detectSharedAuthStoreMigration,
  migrateSharedAuthStore,
} from "./state-migrations.shared-auth-store.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
// Its afterEach closes the auth and state databases and clears runtime snapshots.
createAuthOwnerTestFixtures();

/** An Owner VM whose model logins are the host's per-boot credential lease. */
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

const oauthLogin = (): OAuthCredential => ({
  type: "oauth",
  provider: "anthropic",
  access: "lease-access-token",
  refresh: "lease-refresh-token",
  expires: Date.now() + 60 * 60 * 1000,
});

describe("Ro credential lease in durable state", () => {
  it("keeps the lease database out of durable agent database state", () => {
    const { stateDir, leaseDir, env } = leaseRoot();
    const lease = path.join(leaseDir, "openclaw-agent.sqlite");
    expect(isPersistentOpenClawAgentDatabasePath(lease, env)).toBe(false);
    // Doctor's wake repair names the lease by the schema migration directory.
    const repairEnv = {
      ...env,
      ARXI_AUTH_AGENT_DIR: undefined,
      ARXI_AUTH_SCHEMA_MIGRATION_DIR: leaseDir,
    };
    expect(isPersistentOpenClawAgentDatabasePath(lease, repairEnv)).toBe(false);
    const durable = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    expect(isPersistentOpenClawAgentDatabasePath(durable, env)).toBe(true);
  });

  it("never relocates the lease's logins into durable state", async () => {
    const { stateDir, leaseDir, env } = leaseRoot();
    await withEnvAsync(env, async () => {
      await persistAuthProfileBatch({
        stateDir,
        agentDir: leaseDir,
        profiles: [{ profileId: "anthropic:default", credential: oauthLogin() }],
      });
      const detected = await detectSharedAuthStoreMigration({
        stateDir,
        env,
        doctorOnlyStateMigrations: true,
      });
      expect(detected.hasLegacy).toBe(false);
      const forced = await migrateSharedAuthStore({
        detected: { ...detected, hasLegacy: true },
        stateDir,
        env,
      });
      expect(forced.changes).toEqual([]);
      expect(readConfigMachineState("auth.sharedStore", { env })).toBeUndefined();
      expect(readConfigMachineState("authProfiles.store", { env })).toBeUndefined();
    });
  });
});

it("reads the credential lease's location only through its two owners", () => {
  // A reduced worker environment drops ARXI_AUTH_AGENT_DIR; a direct read there sent an
  // OAuth lookup to durable state and refused every turn (2026-11-30). The auth-profile
  // owner reads it in shared-main-dir.ts, the agent database layer in openclaw-agent-db.paths.ts.
  const root = path.resolve(import.meta.dirname, "..");
  const owners = new Set([
    "agents/auth-profiles/shared-main-dir.ts",
    "state/openclaw-agent-db.paths.ts",
  ]);
  const readers: string[] = [];
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const pathname = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(pathname);
      } else if (
        entry.name.endsWith(".ts") &&
        !/\.test(-support)?\.ts$|\.test\./.test(entry.name)
      ) {
        const code = fs
          .readFileSync(pathname, "utf8")
          .split("\n")
          .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
          .join("\n");
        if (/\bARXI_AUTH_AGENT_DIR\b/.test(code)) {
          readers.push(path.relative(root, pathname));
        }
      }
    }
  };
  walk(root);
  expect(readers.filter((reader) => !owners.has(reader))).toEqual([]);
});
