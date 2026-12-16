/** Lifts automatic maintenance archiving from a job's own named session before its run. */
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { restoreArchivedSession } from "../../sessions/session-archive-restore.js";

const MAINTENANCE_ARCHIVE_REASONS: ReadonlySet<SessionEntry["archiveReason"]> = new Set([
  "age-retention",
  "active-session-cap",
]);

/**
 * A `session:<name>` job owns its conversation, and maintenance archives it only because it
 * stayed quiet. The run restores that row; a row archived by a person stays archived.
 */
export async function restoreMaintenanceArchivedCronSession(params: {
  agentId: string;
  storePath: string;
  sessionKey: string;
  assertCurrent: () => void;
}): Promise<void> {
  const scope = {
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
  };
  const entry = await readSessionEntryReadOnlyInWorker(scope, params.assertCurrent);
  if (entry?.archivedAt === undefined || !MAINTENANCE_ARCHIVE_REASONS.has(entry.archiveReason)) {
    return;
  }
  await restoreArchivedSession({ ...scope, entry, assertCurrent: params.assertCurrent });
}
