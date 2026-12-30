import fs from "node:fs";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { hasErrnoCode } from "../../infra/errno.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { encodeSessionArchiveContent } from "./archive-compression.js";
import { resolveSessionArtifactDirectory } from "./paths.js";
import { hashSessionArchiveBytes } from "./session-accessor.sqlite-archive-artifact.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import { findSiblingColdFiles } from "./session-cold-storage-reset-siblings.js";

export type SessionErasureArchive = { sessionId: string; generation: string; sha256: string };

export function listSessionErasureTargetsInDatabase(database: OpenClawAgentDatabase) {
  const db = getSessionKysely(database.db);
  const sessions = executeSqliteQuerySync(
    database.db,
    db
      .selectFrom("session_windows")
      .select(["session_id as sessionId", "session_key as sessionKey"])
      .orderBy("session_id"),
  ).rows.map((row) => Object.assign({}, row));
  const archives: SessionErasureArchive[] = tableExists(database.db, "session_transcript_archives")
    ? executeSqliteQuerySync(
        database.db,
        db
          .selectFrom("session_transcript_archives")
          .select(["session_id as sessionId", "generation", "archive_sha256 as sha256"])
          .orderBy("session_id")
          .orderBy("generation"),
      ).rows.map((row) => Object.assign({}, row))
    : [];
  return { sessions, archives };
}

export function readSessionErasureArchiveInDatabase(
  database: OpenClawAgentDatabase,
  target: SessionErasureArchive,
): string | null {
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("session_transcript_archives")
      .select(["archive_blob", "encoding"])
      .where("session_id", "=", target.sessionId)
      .where("generation", "=", target.generation)
      .where("archive_sha256", "=", target.sha256),
  );
  if (!row) {
    return null;
  }
  const bytes = Buffer.from(row.archive_blob);
  return (row.encoding === "zstd" ? zstdDecompressSync(bytes) : bytes).toString("utf8");
}

/** Archive bytes are prepared before the transaction; the row keeps its name and encoding. */
export function prepareSessionErasureArchive(
  database: OpenClawAgentDatabase,
  input: { target: SessionErasureArchive; content: string },
) {
  const { target } = input;
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("session_transcript_archives")
      .select(["archive_name", "encoding"])
      .where("session_id", "=", target.sessionId)
      .where("generation", "=", target.generation)
      .where("archive_sha256", "=", target.sha256),
  );
  if (!row) {
    throw new Error("Session archive changed during content erasure; retry");
  }
  const bytes =
    row.encoding === "zstd"
      ? encodeSessionArchiveContent(input.content).bytes
      : Buffer.from(input.content, "utf8");
  return { target, archiveName: row.archive_name, bytes, sha256: hashSessionArchiveBytes(bytes) };
}

export function replaceSessionErasureArchiveInTransaction(
  database: OpenClawAgentDatabase,
  prepared: ReturnType<typeof prepareSessionErasureArchive>,
  archiveDirectory: string,
  admitCommit: () => void,
): void {
  const { target, archiveName } = prepared;
  const archivePath = path.resolve(archiveDirectory, archiveName);
  if (
    path.dirname(archivePath) !== path.resolve(archiveDirectory) ||
    path.basename(archivePath) !== archiveName
  ) {
    throw new Error(`Invalid canonical session archive name for ${target.sessionId}`);
  }
  const updated = withSqliteDatabaseWriteScope(
    database.db,
    [sqliteSessionIdWriteScope(target.sessionId)],
    () =>
      executeSqliteQuerySync(
        database.db,
        getSessionKysely(database.db)
          .updateTable("session_transcript_archives")
          .set({
            archive_blob: prepared.bytes,
            archive_sha256: prepared.sha256,
            published_at: null,
          })
          .where("session_id", "=", target.sessionId)
          .where("generation", "=", target.generation)
          .where("archive_sha256", "=", target.sha256),
      ),
  );
  if (updated.numAffectedRows !== 1n) {
    throw new Error("Session archive changed during content erasure; retry");
  }
  admitCommit();
  // Publication refuses a file whose bytes differ from the row. Removing the old file before
  // the commit leaves either the old row to retry or a new row whose file is written again.
  try {
    fs.unlinkSync(archivePath);
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
  }
}

/** Runtime trajectories copy tool results in several shapes, so the session's rows go whole. */
export function deleteSessionErasureTrajectoriesInTransaction(
  database: OpenClawAgentDatabase,
  input: { sessionId: string; before: number },
): number {
  const deleted = withSqliteDatabaseWriteScope(database.db, [], () =>
    executeSqliteQuerySync(
      database.db,
      getSessionKysely(database.db)
        .deleteFrom("trajectory_runtime_events")
        .where("session_id", "=", input.sessionId)
        .where("created_at", "<=", input.before),
    ),
  );
  return Number(deleted.numAffectedRows ?? 0n);
}

/**
 * Restoring a cold transcript leaves its file behind for a full reset to remove, and a reset
 * tolerates a file that is already gone. The caller excludes cold publication.
 */
export function removeUnreferencedColdFilesInDatabase(database: OpenClawAgentDatabase): number {
  const directory = path.join(resolveSessionArtifactDirectory(database.path), "cold");
  let files: string[];
  try {
    files = fs.readdirSync(directory).filter((name) => /^[a-f0-9]{64}\.jsonl\.zst$/u.test(name));
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return 0;
    }
    throw error;
  }
  const db = getNodeSqliteKysely<DB>(database.db);
  const referenced = new Set(
    [
      ...executeSqliteQuerySync(
        database.db,
        db.selectFrom("session_transcript_cold_archives").select("archive_name"),
      ).rows,
      ...(tableExists(database.db, "session_transcript_cold_archive_chunks")
        ? executeSqliteQuerySync(
            database.db,
            db.selectFrom("session_transcript_cold_archive_chunks").select("archive_name"),
          ).rows
        : []),
    ].map((row) => row.archive_name),
  );
  const orphans = files.filter((name) => !referenced.has(name));
  const siblings = findSiblingColdFiles(database.path, orphans);
  if (siblings.unverifiedSibling) {
    throw new Error(`Cold session files were kept for retry. ${siblings.unverifiedSibling}`);
  }
  const removable = orphans.filter((name) => !siblings.protectedNames.has(name));
  for (const name of removable) {
    fs.rmSync(path.join(directory, name), { force: true });
  }
  return removable.length;
}
