import { clearAllCliSessions } from "../../agents/cli-session.js";
import { getRuntimeConfig } from "../../config/config.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import {
  eraseSessionContent,
  type SessionContentErasureResult,
} from "../../config/sessions/session-content-erasure.js";
import type { SessionContentErasure } from "../../config/sessions/session-event-erasure.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resetSessionAgentHarnesses } from "../../gateway/session-lifecycle-cleanup.js";

export async function eraseRuntimeSessionContent(
  scope: { agentId: string; env?: NodeJS.ProcessEnv; storePath?: string },
  erasure: SessionContentErasure,
  signal?: AbortSignal,
): Promise<SessionContentErasureResult> {
  return await eraseSessionContent(
    scope,
    erasure,
    signal,
    async ({ agentId, sessionId, sessionKey }) => {
      let owner: SessionEntry | undefined;
      await patchSessionEntryCore(
        { ...scope, sessionKey },
        (current) => {
          if (current.sessionId !== sessionId) {
            return null;
          }
          owner = current;
          if (
            !(current.cliSessionBindings || current.cliSessionIds || current.claudeCliSessionId)
          ) {
            return null;
          }
          const next = { ...current };
          clearAllCliSessions(next);
          return {
            cliSessionBindings: next.cliSessionBindings,
            cliSessionIds: next.cliSessionIds,
            claudeCliSessionId: next.claudeCliSessionId,
          };
        },
        { preserveActivity: true },
      );
      if (owner) {
        await resetSessionAgentHarnesses({
          cfg: getRuntimeConfig(),
          target: { agentId, canonicalKey: sessionKey },
          entry: owner,
          reason: "reset",
        });
      }
    },
  );
}
