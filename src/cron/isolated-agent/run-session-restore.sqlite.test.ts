import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import { restoreMaintenanceArchivedCronSession } from "./run-session-restore.js";
import { prepareCronSession } from "./session.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    vi.unstubAllEnvs();
    cleanup();
  }),
);

const sessionKey = "agent:main:arxi-interest-watch-abc";

async function archivedRow(archiveReason: SessionEntry["archiveReason"]) {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-cron-restore-"));
  const database = openOpenClawAgentDatabase({ agentId: "main", env: process.env });
  const scope = { agentId: "main", storePath: database.path, sessionKey };
  const now = Date.now();
  await replaceSessionEntry(scope, {
    sessionId: "watch-session",
    lifecycleRevision: "watch-revision",
    updatedAt: now - 40 * 24 * 60 * 60 * 1000,
    sessionStartedAt: now - 41 * 24 * 60 * 60 * 1000,
    archivedAt: now - 10 * 24 * 60 * 60 * 1000,
    archiveReason,
  });
  return scope;
}

function prepare(storePath: string) {
  return prepareCronSession({
    agentId: "main",
    cfg: { session: { store: storePath } },
    sessionKey,
    nowMs: Date.now(),
  });
}

describe("a job's named session archived while quiet", () => {
  it.each(["age-retention", "active-session-cap"] as const)(
    "is restored before the run when maintenance archived it (%s)",
    async (reason) => {
      const scope = await archivedRow(reason);
      await expect(prepare(scope.storePath)).rejects.toThrow("is archived");
      await restoreMaintenanceArchivedCronSession({ ...scope, assertCurrent: () => {} });
      const restored = await readSessionEntryReadOnlyInWorker(scope);
      expect(restored?.archivedAt).toBeUndefined();
      expect(restored?.sessionId).toBe("watch-session");
      await expect(prepare(scope.storePath)).resolves.toBeDefined();
    },
  );

  it("stays archived when a person archived it", async () => {
    const scope = await archivedRow("manual");
    await restoreMaintenanceArchivedCronSession({ ...scope, assertCurrent: () => {} });
    expect((await readSessionEntryReadOnlyInWorker(scope))?.archivedAt).toEqual(expect.any(Number));
    await expect(prepare(scope.storePath)).rejects.toThrow("is archived");
  });
});
