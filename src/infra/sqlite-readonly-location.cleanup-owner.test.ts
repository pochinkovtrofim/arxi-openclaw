import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "./node-sqlite.js";
import {
  hasSqliteDatabaseSchemaAdmissionForPath,
  retainSqliteDatabaseAdmissionLocation,
} from "./sqlite-database-admission.js";
import { startSqliteReadOnlyLocationAsync } from "./sqlite-snapshot-source.js";

let root: string;

function createDatabase(location: string, sql: string): void {
  const database = new (requireNodeSqlite().DatabaseSync)(location);
  try {
    database.exec(sql);
  } finally {
    database.close();
  }
}

beforeEach(async () => {
  root = await fs.promises.realpath(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), "snapshot-cleanup-owner-")),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.promises.rm(root, { recursive: true, force: true });
});

it.runIf(process.platform === "linux")(
  "releases this host's admission descriptors when a worker-owned snapshot is removed",
  async () => {
    const source = path.join(root, "admitted-source.sqlite");
    createDatabase(source, "CREATE TABLE probe(value TEXT); INSERT INTO probe VALUES('kept');");
    vi.stubEnv("XDG_CACHE_HOME", root);
    const preparation = startSqliteReadOnlyLocationAsync(source, { preserveSourceArtifacts: true });
    try {
      const snapshot = await preparation.result;
      const cleanupRoot = snapshot.cleanupRoot!;
      const pinned = () =>
        fs.readdirSync("/proc/self/fd").flatMap((descriptor) => {
          try {
            const target = fs.readlinkSync(`/proc/self/fd/${descriptor}`);
            return target.startsWith(cleanupRoot) ? [target] : [];
          } catch {
            return [];
          }
        });
      // A shared-state read admits the copy and its reader token from the host thread.
      hasSqliteDatabaseSchemaAdmissionForPath(snapshot.location);
      retainSqliteDatabaseAdmissionLocation(path.join(cleanupRoot, "owner.sqlite"));
      expect(pinned()).toHaveLength(2);

      expect(await snapshot.cleanupAsync()).toBe(true);

      expect(fs.existsSync(cleanupRoot)).toBe(false);
      // A suspended Gateway must not carry deleted placeholder copies into an owner rebind.
      expect(pinned()).toEqual([]);
    } finally {
      await preparation.startClose().result;
    }
  },
);
