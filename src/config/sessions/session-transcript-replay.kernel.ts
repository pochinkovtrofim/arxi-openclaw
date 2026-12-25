import { RUNTIME_CONTEXT_CUSTOM_TYPE } from "@openclaw/llm-core/types";
import { sql } from "kysely";
import { projectSessionEntryMessage } from "../../../packages/agent-core/src/harness/session/session.js";
import {
  isSystemPromptUpdateBoundary,
  SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE,
} from "../../../packages/agent-core/src/operator-messages.js";
import { jsonPathValue } from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { chunkItems } from "../../utils/chunk-items.js";
import { withCurrentProjectionSnapshot } from "./session-accessor.sqlite-active-projection.js";
import { getActiveTranscriptKysely } from "./session-accessor.sqlite-projection-read.js";
import type { ResolvedTranscriptReadScope } from "./session-accessor.sqlite-scope.js";
import type { SessionTranscriptReadScope } from "./session-accessor.types.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { SessionTranscriptReadFenceError } from "./session-transcript-read-fence-error.js";
import { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import {
  isSessionTranscriptReplayMetadataType,
  validateSessionTranscriptReplaySelection,
  type SessionTranscriptReplayGroup,
  type SessionTranscriptReplaySelection,
} from "./session-transcript-replay.types.js";
import { readTranscriptPayload, transcriptEventNavigationSql } from "./transcript-payload.js";

const REPLAY_BATCH_SIZE = 400;
const INITIAL_CARRIER_WINDOW = 4;
const MAX_CARRIER_WINDOW = 64;

type ReplayMetadataRow = {
  active_position: number;
  event_seq: number;
  context_eligible: number | null;
  bytes: number;
  type: string | null;
  role: string | null;
  customType: string | null;
  operatorKind: string | null;
};

type ReplayPayloadRow = {
  event_json: string | null;
  event_zstd: Uint8Array | null;
  event_utf8_bytes: number | null;
};

function isReplayCarrierRow(row: Pick<ReplayMetadataRow, "type" | "customType">): boolean {
  return (
    row.type === "custom_message" &&
    (row.customType === RUNTIME_CONTEXT_CUSTOM_TYPE ||
      row.customType === SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE)
  );
}

/** Read requested active users and their model-adjacent carriers in one admitted snapshot. */
export function readSessionTranscriptReplayGroupsCore(
  scope: SessionTranscriptReadScope,
  selection: SessionTranscriptReplaySelection,
  options: { resolvedScope?: ResolvedTranscriptReadScope } = {},
): SessionTranscriptReplayGroup[] {
  const maxBytes = validateSessionTranscriptReplaySelection(selection);
  const uniqueEntryIds = [...new Set(selection.entryIds)];
  return withCurrentProjectionSnapshot(
    scope,
    (projection) => {
      const { database, resolved } = projection;
      const db = getActiveTranscriptKysely(database);
      const fence = resolveSqliteSessionTranscriptReadFence({ database, ...resolved });
      if (fence && projection.generation !== fence.admission.generation) {
        throw new SessionTranscriptReadFenceError(
          "Current-turn transcript admission generation changed",
        );
      }
      if (uniqueEntryIds.length === 0) {
        return [];
      }
      const navigation = transcriptEventNavigationSql(database.db, "event");
      // Direct extraction avoids expanding the full model-navigation SQL projection on every row.
      const operatorKind = /* kysely-allow-raw: inline rows read $.details.kind directly; compressed rows read the stored model navigation envelope. */ sql<
        string | null
      >`CASE WHEN event.navigation_json IS NULL
        THEN ${jsonPathValue(database.db, sql.ref("event.event_json"), sql.lit("$.details.kind"))}
        ELSE ${jsonPathValue(database.db, sql.ref("event.navigation_json"), sql.lit("$.model.details.kind"))} END`;
      const boundaryEntry = /* kysely-allow-raw: inline rows parse raw event JSON directly; compressed rows parse the stored model navigation envelope. */ sql<string>`CASE WHEN event.navigation_json IS NULL
        THEN event.event_json
        ELSE ${jsonPathValue(database.db, sql.ref("event.navigation_json"), sql.lit("$.model"), "json")} END`;
      const activeEvents = db
        .selectFrom("session_transcript_active_events as active")
        .innerJoin("transcript_events as event", (join) =>
          join
            .onRef("event.session_id", "=", "active.session_id")
            .onRef("event.seq", "=", "active.event_seq"),
        )
        .where("active.session_id", "=", resolved.sessionId);
      const metadataColumns = [
        "active.active_position",
        "active.event_seq",
        "active.context_eligible",
        transcriptEventReadBytesSql("event").as("bytes"),
        jsonPathValue(database.db, navigation, sql.lit("$.type")).as("type"),
        jsonPathValue(database.db, navigation, sql.lit("$.message.role")).as("role"),
        jsonPathValue(database.db, navigation, sql.lit("$.customType")).as("customType"),
        operatorKind.as("operatorKind"),
      ] as const;

      // Only prompt overrides need the boundary lookup; retain its fact within this read snapshot.
      let hasNullEventType: boolean | undefined;
      const canUseIndexedBoundary = () => {
        if (projection.hasUnindexedPrefix) {
          return false;
        }
        hasNullEventType ??= Boolean(
          executeSqliteQueryTakeFirstSync(
            database.db,
            db
              .selectFrom("transcript_event_identities")
              .select("seq")
              .where("session_id", "=", resolved.sessionId)
              .where("event_type", "is", null)
              .limit(1),
          ),
        );
        return !hasNullEventType;
      };
      const readOperatorBoundary = (beforeRawSeq: number | undefined): number => {
        if (canUseIndexedBoundary()) {
          // Indexed sessions drive boundary lookup through idx_agent_transcript_event_sequence
          // so ordinary messages are never scanned.
          let boundaryPos = -1;
          for (const row of iterateSqliteQuerySync(
            database.db,
            db
              .selectFrom("transcript_event_identities as identity")
              .crossJoin("session_transcript_active_events as active")
              .crossJoin("transcript_events as event")
              .select([
                "active.active_position",
                jsonPathValue(database.db, navigation, sql.lit("$.type")).as("type"),
              ])
              .where("identity.session_id", "=", resolved.sessionId)
              .where("identity.event_type", "in", ["reset", "compaction"])
              .$if(beforeRawSeq !== undefined, (query) =>
                query.where("identity.seq", "<", beforeRawSeq!),
              )
              .whereRef("active.session_id", "=", "identity.session_id")
              .whereRef("active.event_seq", "=", "identity.seq")
              .whereRef("event.session_id", "=", "active.session_id")
              .whereRef("event.seq", "=", "active.event_seq")
              .orderBy("active.active_position", "desc"),
          )) {
            if (row.type === "reset" || row.type === "compaction") {
              boundaryPos = row.active_position;
              break;
            }
          }
          for (const row of iterateSqliteQuerySync(
            database.db,
            db
              .selectFrom("transcript_event_identities as identity")
              .crossJoin("session_transcript_active_events as active")
              .crossJoin("transcript_events as event")
              .select(["active.active_position", boundaryEntry.as("entry")])
              .where("identity.session_id", "=", resolved.sessionId)
              .where("identity.event_type", "=", "custom")
              .$if(beforeRawSeq !== undefined, (query) =>
                query.where("identity.seq", "<", beforeRawSeq!),
              )
              .whereRef("active.session_id", "=", "identity.session_id")
              .whereRef("active.event_seq", "=", "identity.seq")
              .where("active.active_position", ">", boundaryPos)
              .whereRef("event.session_id", "=", "active.session_id")
              .whereRef("event.seq", "=", "active.event_seq")
              .where(
                jsonPathValue(database.db, navigation, sql.lit("$.customType")),
                "=",
                "openclaw.system-prompt",
              )
              .orderBy("active.active_position", "desc"),
          )) {
            if (isSystemPromptUpdateBoundary(JSON.parse(row.entry))) {
              return row.active_position;
            }
          }
          return boundaryPos;
        }
        for (const row of iterateSqliteQuerySync(
          database.db,
          activeEvents
            .$if(beforeRawSeq !== undefined, (query) =>
              query.where("active.event_seq", "<", beforeRawSeq!),
            )
            .select(["active.active_position", boundaryEntry.as("entry")])
            .where((eb) =>
              eb.or([
                eb(jsonPathValue(database.db, navigation, sql.lit("$.type")), "in", [
                  "reset",
                  "compaction",
                ]),
                eb.and([
                  eb(jsonPathValue(database.db, navigation, sql.lit("$.type")), "=", "custom"),
                  eb(
                    jsonPathValue(database.db, navigation, sql.lit("$.customType")),
                    "=",
                    "openclaw.system-prompt",
                  ),
                ]),
              ]),
            )
            .orderBy("active.active_position", "desc"),
        )) {
          if (isSystemPromptUpdateBoundary(JSON.parse(row.entry))) {
            return row.active_position;
          }
        }
        return -1;
      };
      let fencedBoundary: number | undefined;
      let admittedBoundary: number | undefined;
      const getOperatorBoundary = (isAdmitted: boolean) =>
        isAdmitted && fence
          ? (admittedBoundary ??= readOperatorBoundary(undefined))
          : (fencedBoundary ??= readOperatorBoundary(fence?.beforeRawSeq));

      // Batch-resolve all requested entry IDs against the active projection before touching payloads.
      const usersById = new Map<string, ReplayMetadataRow>();
      const byPosition = new Map<number, ReplayMetadataRow>();
      for (const batch of chunkItems(uniqueEntryIds, REPLAY_BATCH_SIZE)) {
        for (const row of iterateSqliteQuerySync(
          database.db,
          db
            .selectFrom("transcript_event_identities as identity")
            .innerJoin("session_transcript_active_events as active", (join) =>
              join
                .onRef("active.session_id", "=", "identity.session_id")
                .onRef("active.event_seq", "=", "identity.seq"),
            )
            .innerJoin("transcript_events as event", (join) =>
              join
                .onRef("event.session_id", "=", "active.session_id")
                .onRef("event.seq", "=", "active.event_seq"),
            )
            .select([...metadataColumns, "identity.event_id"])
            .where("identity.session_id", "=", resolved.sessionId)
            .where("identity.event_id", "in", batch),
        )) {
          usersById.set(row.event_id, row);
          byPosition.set(row.active_position, row);
        }
      }

      type SelectedUser = {
        entryId: string;
        user: ReplayMetadataRow;
        isAdmitted: boolean;
        bound: number;
        carriers: ReplayMetadataRow[];
      };
      const selectedUsers: SelectedUser[] = [];
      for (const entryId of uniqueEntryIds) {
        // The fence hides the admitted turn from imports. A context engine that already holds it
        // (for example after compacting mid-turn) may still request that one entry by ID.
        const isAdmitted = entryId === fence?.admission.entryId;
        const bound = isAdmitted
          ? Number.MAX_SAFE_INTEGER
          : (fence?.beforeRawSeq ?? Number.MAX_SAFE_INTEGER);
        const user = usersById.get(entryId);
        if (!user || user.event_seq >= bound || user.type !== "message" || user.role !== "user") {
          continue;
        }
        selectedUsers.push({ entryId, user, isAdmitted, bound, carriers: [] });
      }
      if (selectedUsers.length === 0) {
        return [];
      }

      // Seek adjacent carriers by active position in batched windows so abandoned branches
      // cannot supply carriers and typical runs resolve in one query.
      const maxActivePosition = projection.state.activeEventCount - 1;
      let pending = selectedUsers
        .filter((selected) => selected.user.active_position < maxActivePosition)
        .map((selected) => ({ selected, nextPos: selected.user.active_position + 1 }));
      let windowSize = INITIAL_CARRIER_WINDOW;
      while (pending.length > 0) {
        const neededPositions = new Set<number>();
        for (const cursor of pending) {
          const endPos = Math.min(maxActivePosition, cursor.nextPos + windowSize - 1);
          for (let pos = cursor.nextPos; pos <= endPos; pos += 1) {
            const known = byPosition.get(pos);
            if (known) {
              if (
                known.event_seq >= cursor.selected.bound ||
                (!isSessionTranscriptReplayMetadataType(known.type, known.customType) &&
                  !isReplayCarrierRow(known))
              ) {
                break;
              }
              continue;
            }
            neededPositions.add(pos);
          }
        }
        if (neededPositions.size > 0) {
          for (const batch of chunkItems([...neededPositions], REPLAY_BATCH_SIZE)) {
            for (const row of iterateSqliteQuerySync(
              database.db,
              activeEvents.select(metadataColumns).where("active.active_position", "in", batch),
            )) {
              byPosition.set(row.active_position, row);
            }
          }
        }
        const stillPending: typeof pending = [];
        for (const cursor of pending) {
          const endPos = Math.min(maxActivePosition, cursor.nextPos + windowSize - 1);
          let done = false;
          let pos = cursor.nextPos;
          for (; pos <= endPos; pos += 1) {
            const next = byPosition.get(pos);
            if (!next || next.event_seq >= cursor.selected.bound) {
              done = true;
              break;
            }
            // Thinking/model snapshots do not change carrier ownership or enter model context.
            if (isSessionTranscriptReplayMetadataType(next.type, next.customType)) {
              continue;
            }
            if (!isReplayCarrierRow(next)) {
              done = true;
              break;
            }
            cursor.selected.carriers.push(next);
          }
          if (!done && pos <= maxActivePosition) {
            cursor.nextPos = pos;
            stillPending.push(cursor);
          }
        }
        pending = stillPending;
        windowSize = Math.min(MAX_CARRIER_WINDOW, windowSize * 2);
      }

      for (const selected of selectedUsers) {
        if (selected.carriers.length === 0) {
          continue;
        }
        selected.carriers = selected.carriers.filter(
          (carrier) =>
            !(
              carrier.operatorKind === "prompt-update" &&
              carrier.customType === SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE &&
              carrier.active_position < getOperatorBoundary(selected.isAdmitted)
            ),
        );
      }

      // Metadata and payload reads share this snapshot; no decompression precedes the budget check.
      let bytes = 0;
      const chargeBytes = (row: Pick<ReplayMetadataRow, "bytes">) => {
        bytes += row.bytes + 1;
        if (bytes > maxBytes) {
          throw new RangeError(`Session transcript replay exceeds maxBytes (${maxBytes})`);
        }
      };
      const readPayloadsBySeq = (seqs: readonly number[]) => {
        const payloads = new Map<number, ReplayPayloadRow>();
        for (const batch of chunkItems(seqs, REPLAY_BATCH_SIZE)) {
          for (const row of iterateSqliteQuerySync(
            database.db,
            db
              .selectFrom("transcript_events")
              .select(["seq", "event_json", "event_zstd", "event_utf8_bytes"])
              .where("session_id", "=", resolved.sessionId)
              .where("seq", "in", batch),
          )) {
            payloads.set(row.seq, row);
          }
        }
        return payloads;
      };
      const decodeEntry = (payload: ReplayPayloadRow | undefined) => {
        if (!payload) {
          throw new Error("Selected replay entry disappeared inside its snapshot");
        }
        const entry: unknown = JSON.parse(readTranscriptPayload(payload));
        if (!isIndexedSessionEntry(entry)) {
          throw new Error("Selected replay entry is not a readable session entry");
        }
        return projectSessionEntryMessage(entry);
      };

      const hasIneligibleUser = selectedUsers.some((s) => s.user.context_eligible !== 1);
      if (!hasIneligibleUser) {
        const seqsToFetch = new Set<number>();
        for (const selected of selectedUsers) {
          chargeBytes(selected.user);
          seqsToFetch.add(selected.user.event_seq);
          for (const carrier of selected.carriers) {
            chargeBytes(carrier);
            seqsToFetch.add(carrier.event_seq);
          }
        }
        const payloads = readPayloadsBySeq([...seqsToFetch]);
        const groups: SessionTranscriptReplayGroup[] = [];
        for (const selected of selectedUsers) {
          const message = decodeEntry(payloads.get(selected.user.event_seq));
          if (!message) {
            continue;
          }
          const group: SessionTranscriptReplayGroup = {
            entryId: selected.entryId,
            message,
            carriers: [],
          };
          for (const carrier of selected.carriers) {
            const projected = decodeEntry(payloads.get(carrier.event_seq));
            if (projected) {
              group.carriers.push(projected);
            }
          }
          groups.push(group);
        }
        return groups;
      }

      // When a selected user may project to undefined (excludeFromContext: true), check and
      // hydrate it before charging its carriers against maxBytes.
      const groups: SessionTranscriptReplayGroup[] = [];
      for (const selected of selectedUsers) {
        chargeBytes(selected.user);
        const userPayloads = readPayloadsBySeq([selected.user.event_seq]);
        const message = decodeEntry(userPayloads.get(selected.user.event_seq));
        if (!message) {
          continue;
        }
        const group: SessionTranscriptReplayGroup = {
          entryId: selected.entryId,
          message,
          carriers: [],
        };
        if (selected.carriers.length > 0) {
          const carrierSeqs: number[] = [];
          for (const carrier of selected.carriers) {
            chargeBytes(carrier);
            carrierSeqs.push(carrier.event_seq);
          }
          const carrierPayloads = readPayloadsBySeq(carrierSeqs);
          for (const carrier of selected.carriers) {
            const projected = decodeEntry(carrierPayloads.get(carrier.event_seq));
            if (projected) {
              group.carriers.push(projected);
            }
          }
        }
        groups.push(group);
      }
      return groups;
    },
    { ...options, readOnly: true },
  );
}
