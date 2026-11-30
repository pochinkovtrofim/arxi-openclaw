import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { threadId } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getFileLockProcessStartTime } from "../../shared/pid-alive.js";
import { captureEnv, setTestEnvValue } from "../../test-utils/env.js";
import { withOAuthProfileLock } from "./oauth-profile-lock.js";
import { resolveOAuthRefreshLockPath } from "./paths.js";

describe.runIf(process.platform === "linux")("withOAuthProfileLock", () => {
  const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);
  let stateDir = "";

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-oauth-profile-lock-"));
    setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
  });

  afterEach(async () => {
    envSnapshot.restore();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  // Production 2026-11-27: a Gateway killed while it held this lock left the
  // sidecar on the Owner's state disk. Every later wake restored the Gateway
  // from the same VM snapshot, with the same pid and start time, so the sidecar
  // named a live owner and each refresh waited out its retries and failed as
  // refresh_contention. The Owner's turns failed for 50 minutes.
  it("takes over a refresh lock left by an earlier incarnation of this Gateway", async () => {
    const key = { provider: "anthropic", profileId: "anthropic:default" };
    const lockPath = `${resolveOAuthRefreshLockPath(key.provider, key.profileId)}.lock`;
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        createdAt: "2000-01-01T00:00:00Z",
        starttime: getFileLockProcessStartTime(process.pid),
        threadId,
      }),
    );

    const started = Date.now();
    await expect(withOAuthProfileLock(key, async () => "refreshed")).resolves.toBe("refreshed");
    // Taken at once, not after the retry budget a live holder gets.
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
