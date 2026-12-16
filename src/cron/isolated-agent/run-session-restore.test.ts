import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";

const read = vi.hoisted(() => vi.fn<() => Promise<SessionEntry | undefined>>());
const restore = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../config/sessions/session-entry-read-runtime.js", () => ({
  readSessionEntryReadOnlyInWorker: read,
}));
vi.mock("../../sessions/session-archive-restore.js", () => ({ restoreArchivedSession: restore }));

const { restoreMaintenanceArchivedCronSession } = await import("./run-session-restore.js");

const params = {
  agentId: "main",
  storePath: "/tmp/sessions.sqlite",
  sessionKey: "agent:main:arxi-interest-watch-abc",
  assertCurrent: () => {},
};

describe("restoreMaintenanceArchivedCronSession", () => {
  beforeEach(() => {
    read.mockReset();
    restore.mockClear();
  });

  it.each(["age-retention", "active-session-cap"] as const)(
    "restores a row maintenance archived for %s",
    async (archiveReason) => {
      const entry: SessionEntry = { sessionId: "s", updatedAt: 1, archivedAt: 2, archiveReason };
      read.mockResolvedValue(entry);
      await restoreMaintenanceArchivedCronSession(params);
      expect(restore).toHaveBeenCalledWith(
        expect.objectContaining({ entry, sessionKey: params.sessionKey, agentId: "main" }),
      );
    },
  );

  it.each([
    ["a person archived", { archivedAt: 2, archiveReason: "manual" }],
    ["an unknown reason", { archivedAt: 2 }],
    ["not archived", {}],
  ] as const)("leaves a row that %s", async (_label, fields) => {
    read.mockResolvedValue({ sessionId: "s", updatedAt: 1, ...fields } as SessionEntry);
    await restoreMaintenanceArchivedCronSession(params);
    expect(restore).not.toHaveBeenCalled();
  });

  it("does nothing for a missing row", async () => {
    read.mockResolvedValue(undefined);
    await restoreMaintenanceArchivedCronSession(params);
    expect(restore).not.toHaveBeenCalled();
  });
});
